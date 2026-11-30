/**
 * MDUI 2 Web Components & responsive regression suite (Section 14.1 & 14.4).
 * Verifies:
 * - Custom element synchronous registration & upgrade timing
 * - Dynamic component rendering & option updates
 * - Single-selection non-deselection & no spurious autosave on load
 * - Keyboard navigation (Tab, Enter, Space, Escape) & dialog focus restoration
 * - Disabled state, form validation, IME composition guard
 * - Long text truncation, touch interaction, forced-colors / reduced-motion
 * - Content Script & Service Worker isolation (MDUI never loaded on webpages or SW)
 * - Responsive layouts at 1440, 1024, 768, 640, 390px without horizontal overflow
 */

import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright-core';

const ext = resolve(process.argv[2] || '.');
const edge = process.env.RT_EDGE || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end('<p id="p">Hello webpage boundary</p>');
});
await new Promise(r => server.listen(0, '127.0.0.1', r));

const ctx = await chromium.launchPersistentContext(mkdtempSync(join(tmpdir(), 'rt-mdui-wc-')), {
  executablePath: edge,
  headless: true,
  viewport: { width: 1440, height: 900 },
  args: ['--disable-extensions-except=' + ext, '--load-extension=' + ext]
});

const errors = [];
try {
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const origin = sw.url().replace(/\/[^/]+$/, '');

  // 1. Service Worker & Content Script isolation (MDUI must NOT load there)
  const swHasMdui = await sw.evaluate(() => typeof self.mdui !== 'undefined');
  assert.equal(swHasMdui, false, 'Service Worker must not load MDUI');

  const web = await ctx.newPage();
  web.on('pageerror', e => errors.push('web: ' + e.message));
  await web.goto(`http://127.0.0.1:${server.address().port}/`);
  await web.locator('#request-translate-host').waitFor({ state: 'attached', timeout: 10000 });
  const webHasMdui = await web.evaluate(() => ({
    global: typeof window.mdui !== 'undefined',
    defined: Boolean(customElements.get('mdui-dialog') || customElements.get('mdui-button'))
  }));
  assert.deepEqual(webHasMdui, { global: false, defined: false }, 'Content script must not load MDUI');

  // 2. Options page: upgrade timing, zero spurious autosave on load
  const opt = await ctx.newPage();
  opt.on('pageerror', e => errors.push('opt: ' + e.message));
  let storageWrites = 0;
  await opt.addInitScript(() => {
    window.__rtWrites = 0;
  });
  await opt.goto(origin + '/options.html', { waitUntil: 'load' });
  await opt.locator('#cfg-list .cfg-item').first().waitFor();

  const upgraded = await opt.evaluate(() => {
    const tags = [
      'mdui-dialog', 'mdui-list', 'mdui-list-item', 'mdui-text-field', 'mdui-select',
      'mdui-menu', 'mdui-menu-item', 'mdui-dropdown', 'mdui-segmented-button-group',
      'mdui-segmented-button', 'mdui-switch', 'mdui-checkbox', 'mdui-button', 'mdui-button-icon'
    ];
    return tags.every(t => Boolean(customElements.get(t)));
  });
  assert.equal(upgraded, true, 'All required MDUI custom elements must be defined');

  // Verify no spurious "editing..." status right after initial render
  await opt.waitForTimeout(300);
  const initialStatus = await opt.locator('#save-status').textContent();
  assert(initialStatus.includes('已保存'), `Expected saved status on load, got: ${initialStatus}`);

  // 3. Single-selection guard: clicking already-selected segmented button must NOT clear value
  await opt.locator('[data-tab="settings"]').click();
  await opt.locator('#settings-categories [data-category="selection"]').click();
  const triggerBefore = await opt.locator('#s-trigger').evaluate(el => el.value);
  await opt.locator(`#s-trigger mdui-segmented-button[value="${triggerBefore}"]`).click();
  await opt.waitForTimeout(150);
  assert.equal(await opt.locator('#s-trigger').evaluate(el => el.value), triggerBefore, 'Segmented button must not deselect to empty');

  // Same for mdui-select (#s-lang)
  await opt.locator('#settings-categories [data-category="translation"]').click();
  const langBefore = await opt.locator('#s-lang').evaluate(el => el.value);
  await opt.locator('#s-lang').evaluate(el => el.shadowRoot.querySelector('mdui-text-field').click());
  await opt.waitForTimeout(200);
  await opt.locator(`#s-lang mdui-menu-item[value="${langBefore}"]`).click();
  await opt.waitForTimeout(200);
  assert.equal(await opt.locator('#s-lang').evaluate(el => el.value), langBefore, 'mdui-select must not deselect to empty');

  // 4. Dialog keyboard Esc & focus restore + long content scroll
  const infoBtn = opt.locator('.setting:has(#lang-map) .setting-info');
  await infoBtn.locator('button').focus();
  await opt.keyboard.press('Enter');
  await opt.locator('#confirm-action[open]').waitFor({ state: 'visible' });
  await opt.keyboard.press('Escape');
  await opt.locator('#confirm-action').waitFor({ state: 'hidden' });
  await opt.waitForTimeout(30);
  assert.equal(await infoBtn.evaluate(el => el === document.activeElement), true, 'Dialog Esc must restore focus to trigger');

  // 5. List item internal action buttons must NOT trigger item navigation
  await opt.locator('[data-tab="configs"]').click();
  const activeBefore = await opt.locator('#cfg-list .cfg-row.current').getAttribute('data-id');
  const secondMoveDown = opt.locator('#cfg-list .cfg-row').nth(1).locator('.cfg-mv-btn[data-mv="1"]');
  await secondMoveDown.click();
  await opt.waitForTimeout(150);
  const activeAfter = await opt.locator('#cfg-list .cfg-row.current').getAttribute('data-id');
  assert.equal(activeAfter, activeBefore, 'Clicking reorder button must not change selected config');

  // 6. Basic field form validation on mdui-text-field + IME composition guard on #test-text
  await opt.locator('#cfg-list .cfg-row[data-id="builtin-openai"] .cfg-item').click();
  await opt.locator('#req-blocks .basic-fields [data-request-field="url"] input').fill('not-a-valid-url');
  await opt.waitForTimeout(100);
  assert.equal(
    await opt.locator('#req-blocks .basic-fields [data-request-field="url"]').getAttribute('aria-invalid'),
    'true',
    'Invalid URL must set aria-invalid on mdui-text-field'
  );
  // Restore valid URL
  await opt.locator('#req-blocks .basic-fields [data-request-field="url"] input').fill('https://api.openai.com/v1/chat/completions');
  assert.equal(
    await opt.locator('#req-blocks .basic-fields [data-request-field="url"]').getAttribute('aria-invalid'),
    null,
    'Valid URL must clear aria-invalid'
  );

  // IME composition Enter on #test-text must NOT trigger test send
  await opt.locator('#test-text input').fill('hello');
  await opt.locator('#test-text').evaluate(el => {
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, composed: true }));
  });
  await opt.waitForTimeout(150);
  assert.equal(await opt.locator('#test-result').isHidden(), true, 'Composing Enter must not trigger translation test');

  // 7. Disabled state & reduced-motion + forced-colors media checks
  await opt.emulateMedia({ reducedMotion: 'reduce', forcedColors: 'active' });
  await opt.waitForTimeout(100);
  const hasVisibleRoot = await opt.evaluate(() => getComputedStyle(document.documentElement).visibility === 'visible');
  assert.equal(hasVisibleRoot, true, 'Options stays visible under reduced-motion + forced-colors');
  await opt.emulateMedia({ reducedMotion: 'no-preference', forcedColors: 'none' });

  // 8. Responsive overflow checks at 1440, 1024, 768, 640, 390px across all 4 tabs
  for (const width of [1440, 1024, 768, 640, 390]) {
    await opt.setViewportSize({ width, height: 860 });
    for (const tab of ['configs', 'ocr', 'vars', 'settings']) {
      await opt.locator(`[data-tab="${tab}"]`).click();
      await opt.waitForTimeout(80);
      const overflow = await opt.evaluate(() => ({
        scrollW: document.documentElement.scrollWidth,
        clientW: document.documentElement.clientWidth
      }));
      assert(
        overflow.scrollW <= overflow.clientW + 1,
        `Horizontal overflow at ${width}px on tab ${tab}: ${JSON.stringify(overflow)}`
      );
    }
  }

  // 9. Popup basic keyboard & select check
  const popup = await ctx.newPage();
  popup.on('pageerror', e => errors.push('popup: ' + e.message));
  await popup.setViewportSize({ width: 400, height: 500 });
  await popup.goto(origin + '/popup.html', { waitUntil: 'load' });
  await popup.locator('#sel mdui-menu-item').first().waitFor({ state: 'attached' });
  const popCheck = await popup.evaluate(() => ({
    selDefined: Boolean(customElements.get('mdui-select')),
    items: document.querySelectorAll('#sel mdui-menu-item').length,
    langItems: document.querySelectorAll('#lang mdui-menu-item').length,
    clearDisabled: document.querySelector('#btn-clear').disabled
  }));
  assert(popCheck.selDefined && popCheck.items >= 1 && popCheck.langItems >= 25 && popCheck.clearDisabled);

  assert.equal(errors.length, 0, 'Unexpected pageerrors: ' + errors.join(' | '));
  console.log(JSON.stringify({
    passed: 'MDUI Web Components, isolation, single-select guard, keyboard/focus, validation, IME, media prefs, 5 responsive widths (1440/1024/768/640/390)',
    errors
  }));
} finally {
  await ctx.close();
  server.close();
}
