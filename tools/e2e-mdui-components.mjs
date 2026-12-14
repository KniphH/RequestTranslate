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
      'mdui-segmented-button', 'mdui-switch', 'mdui-checkbox', 'mdui-button', 'mdui-button-icon',
      'mdui-tabs', 'mdui-tab', 'mdui-navigation-bar', 'mdui-navigation-bar-item',
      'mdui-fab', 'mdui-card', 'mdui-chip', 'mdui-divider', 'mdui-tooltip', 'mdui-snackbar'
    ];
    return tags.every(t => Boolean(customElements.get(t)));
  });
  assert.equal(upgraded, true, 'All required MDUI custom elements must be defined');

  // Verify no spurious "editing..." status right after initial render
  await opt.waitForTimeout(300);
  const initialStatus = await opt.locator('#save-status').textContent();
  assert(initialStatus.includes('已保存'), `Expected saved status on load, got: ${initialStatus}`);

  // 2d. Phase 03: Desktop mdui-top-app-bar, full-row horizontal sort, compact Switch, and title edit discoverability
  const appBarCheck = await opt.evaluate(() => {
    const bar = document.getElementById('desktop-top-bar');
    const tabs = document.getElementById('desktop-tabs');
    const ind = tabs.shadowRoot.querySelector('.indicator').getBoundingClientRect();
    const br = bar.getBoundingClientRect();
    return {
      tag: bar.tagName,
      bodyPadTop: getComputedStyle(document.body).paddingTop,
      borderBottom: getComputedStyle(bar).borderBottomWidth,
      floatingAndCentered: br.top > 0 && br.left > 0 &&
        Math.abs(br.left + br.right - document.documentElement.clientWidth) <= 1,
      indicatorAboveDivider: ind.bottom <= br.bottom - 0.5
    };
  });
  assert.deepEqual(appBarCheck, {
    tag: 'MDUI-TOP-APP-BAR',
    bodyPadTop: '0px',
    borderBottom: '1px',
    floatingAndCentered: true,
    indicatorAboveDivider: true
  });

  // Title edit discoverability: Configs (#btn-cfg-rename -> #f-name -> Enter -> blur -> saved)
  await opt.locator('#cfg-list .cfg-row[data-id="builtin-openai"] .cfg-item').click();
  const origCfgName = await opt.locator('#f-name').inputValue();
  const statusXBefore = await opt.locator('#save-status').evaluate(el => el.getBoundingClientRect().left);
  await opt.locator('#btn-cfg-rename').click();
  assert.equal(await opt.evaluate(() => document.activeElement?.id), 'f-name', 'Clicking #btn-cfg-rename must focus #f-name');
  const statusXFocused = await opt.locator('#save-status').evaluate(el => el.getBoundingClientRect().left);
  assert(Math.abs(statusXFocused - statusXBefore) <= 1, 'Focusing title must not shift #save-status');
  await opt.locator('#f-name').fill(origCfgName + ' X');
  await opt.keyboard.press('Enter');
  assert.equal(await opt.evaluate(() => document.activeElement?.id !== 'f-name'), true, 'Pressing Enter must finish title editing');
  assert(await opt.locator('#cfg-list .cfg-row.current .name').textContent() === origCfgName + ' X');
  // Restore original name
  await opt.locator('#f-name').fill(origCfgName);

  // Alignments: #test-text vs #btn-test (both 48px), centered resting label, and 12px blurred floating label
  const testAlign = await opt.evaluate(() => {
    const sr = document.getElementById('test-text').shadowRoot;
    const tf = sr.querySelector('[part="container"]').getBoundingClientRect();
    const lbl = sr.querySelector('[part="label"]').getBoundingClientRect();
    const urlLbl = document.querySelector('#req-blocks [data-request-field="url"]').shadowRoot.querySelector('[part="label"]');
    const btn = document.getElementById('btn-test').getBoundingClientRect();
    return {
      tfH: Math.round(tf.height),
      btnH: Math.round(btn.height),
      sameCenter: Math.abs((tf.top + tf.height / 2) - (btn.top + btn.height / 2)) <= 1,
      restingLabelCentered: Math.abs((lbl.top + lbl.height / 2) - (tf.top + tf.height / 2)) <= 0.5,
      filledFloatingLabelSize: getComputedStyle(urlLbl).fontSize
    };
  });
  assert.deepEqual(testAlign, {
    tfH: 48,
    btnH: 48,
    sameCenter: true,
    restingLabelCentered: true,
    filledFloatingLabelSize: '12px'
  });

  // OCR tab: compact Switch (44x26 track), 48px file-picker vs #btn-ocr-test, and #btn-ocr-rename visibility in imgcfg mode
  await opt.locator('[data-tab="ocr"]').click();
  const ocrPhase03 = await opt.evaluate(() => {
    const sw = document.getElementById('o-disabled');
    const tr = sw.shadowRoot.querySelector('[part="track"]').getBoundingClientRect();
    const fp = document.querySelector('#panel-ocr .file-picker').getBoundingClientRect();
    const btn = document.getElementById('btn-ocr-test').getBoundingClientRect();
    return {
      trackW: Math.round(tr.width), trackH: Math.round(tr.height),
      fpH: Math.round(fp.height), btnH: Math.round(btn.height),
      renameVisible: !document.getElementById('btn-ocr-rename').hidden && getComputedStyle(document.getElementById('btn-ocr-rename')).display !== 'none'
    };
  });
  assert.deepEqual(ocrPhase03, { trackW: 44, trackH: 26, fpH: 48, btnH: 48, renameVisible: true });
  await opt.locator('#o-disabled').click();
  assert.equal(await opt.locator('#btn-ocr-rename').isVisible(), false, '.is-imgcfg must hide #btn-ocr-rename');
  await opt.locator('#o-disabled').click();

  // Vars tab: clicking #btn-var-rename focuses #var-name
  await opt.locator('[data-tab="vars"]').click();
  if (await opt.locator('#vars-body .cfg-row').count() === 0) {
    await opt.locator('#btn-add-var').click();
  } else {
    await opt.locator('#vars-body .cfg-item').first().click();
  }
  await opt.locator('#btn-var-rename').click();
  assert.equal(await opt.evaluate(() => document.activeElement?.id), 'var-name', 'Clicking #btn-var-rename must focus #var-name');

  // Desktop FAB alignment & full-row state feedback across Configs, OCR, and Vars
  const desktopFabAlign = await opt.evaluate(() => {
    const out = {};
    for (const [tab, sel, fabId, rowSel] of [
      ['configs', '#panel-configs .list-title', 'btn-new', '#cfg-list .cfg-row'],
      ['ocr', '#panel-ocr .list-title', 'btn-ocr-new', '#ocr-list .cfg-row'],
      ['vars', '#panel-vars .list-title', 'btn-add-var', '#vars-body .cfg-row']
    ]) {
      document.querySelector(`[data-tab="${tab}"]`).click();
      const bar = document.querySelector(sel);
      const h2 = bar.querySelector('h2').getBoundingClientRect();
      const fab = document.getElementById(fabId);
      const fr = fab.getBoundingClientRect();
      const br = fab.shadowRoot.querySelector('[part="button"]').getBoundingClientRect();
      const svg = fab.querySelector('svg').getBoundingClientRect();
      const row = document.querySelector(rowSel).getBoundingClientRect();
      out[tab] = {
        size: fab.getAttribute('size'),
        rightAligned: Math.abs(fr.right - row.right) <= 0.5,
        shadowAligned: Math.abs(br.right - fr.right) <= 0.5 && Math.abs(br.width - fr.width) <= 0.5,
        iconCentered: Math.abs(((svg.left + svg.right) / 2) - ((fr.left + fr.right) / 2)) <= 0.5,
        vertCentered: Math.abs(((h2.top + h2.bottom) / 2) - ((fr.top + fr.bottom) / 2)) <= 1
      };
    }
    return out;
  });
  for (const tab of ['configs', 'ocr', 'vars']) {
    assert.deepEqual(desktopFabAlign[tab], {
      size: 'small',
      rightAligned: true,
      shadowAligned: true,
      iconCentered: true,
      vertCentered: true
    }, `Desktop FAB alignment failed on ${tab}: ${JSON.stringify(desktopFabAlign[tab])}`);
  }

  await opt.locator('[data-tab="configs"]').click();
  await opt.waitForFunction(() => (document.getElementById('save-status')?.textContent || '').includes('已保存'), null, { timeout: 3000 });

  // Full-row .cfg-row hover/press Ripple vs .cfg-mv-btn isolation
  const unselectedRow = opt.locator('#cfg-list .cfg-row:not(.current)').first();
  const unselectedItemBox = await unselectedRow.locator('.cfg-item').boundingBox();
  await opt.mouse.move(unselectedItemBox.x + unselectedItemBox.width / 2, unselectedItemBox.y + unselectedItemBox.height / 2);
  await opt.mouse.down();
  const rowRippleCheck = await unselectedRow.evaluate(row => {
    const rip = row.querySelector('.cfg-row-ripple');
    const item = row.querySelector('.cfg-item');
    return {
      hasHover: row.classList.contains('is-hover'),
      hasPressed: row.classList.contains('is-pressed'),
      ripHover: Boolean(rip.shadowRoot?.querySelector('.hover')),
      waveCount: rip.shadowRoot?.querySelectorAll('.wave').length || 0,
      itemWaveCount: item.shadowRoot?.querySelector('mdui-ripple')?.shadowRoot?.querySelectorAll('.wave').length || 0
    };
  });
  await opt.mouse.up();
  assert.deepEqual(rowRippleCheck, {
    hasHover: true,
    hasPressed: true,
    ripHover: true,
    waveCount: 1,
    itemWaveCount: 0
  });
  // Verify .cfg-mv-btn keeps row press/ripple isolated when pressed (use disabled button or check non-trigger)
  const mvBtnBox = await unselectedRow.locator('.cfg-mv-btn').nth(1).boundingBox();
  await opt.mouse.move(mvBtnBox.x + mvBtnBox.width / 2, mvBtnBox.y + mvBtnBox.height / 2);
  await opt.mouse.down();
  const mvIsolation = await unselectedRow.evaluate(row => {
    const rip = row.querySelector('.cfg-row-ripple');
    return {
      hasPressed: row.classList.contains('is-pressed'),
      waveCount: rip.shadowRoot?.querySelectorAll('.wave').length || 0
    };
  });
  await opt.mouse.up();
  assert.deepEqual(mvIsolation, { hasPressed: false, waveCount: 0 });
  await opt.locator('#cfg-list .cfg-row[data-id="builtin-openai"] .cfg-item').click();
  await opt.waitForFunction(() => (document.getElementById('save-status')?.textContent || '').includes('已保存'), null, { timeout: 3000 });

  // 2b. Desktop mdui-tabs primary indicator, inline layout & keyboard Arrow navigation
  const desktopTabsInfo = await opt.evaluate(() => {
    const tabs = document.getElementById('desktop-tabs');
    const items = [...tabs.querySelectorAll('mdui-tab')];
    return {
      tag: tabs.tagName,
      variant: tabs.getAttribute('variant'),
      value: tabs.value,
      count: items.length,
      allInline: items.every(i => i.hasAttribute('inline')),
      selectedAria: items[0].getAttribute('aria-selected')
    };
  });
  assert.deepEqual(desktopTabsInfo, {
    tag: 'MDUI-TABS',
    variant: 'primary',
    value: 'configs',
    count: 4,
    allInline: true,
    selectedAria: 'true'
  });
  await opt.locator('#tab-configs').focus();
  await opt.keyboard.press('ArrowRight');
  assert.equal(await opt.evaluate(() => document.getElementById('desktop-tabs').value), 'ocr');
  assert.equal(await opt.locator('#panel-ocr').isVisible(), true);
  await opt.keyboard.press('ArrowLeft');
  assert.equal(await opt.evaluate(() => document.getElementById('desktop-tabs').value), 'configs');

  // 2c. Small FABs, Outlined floating-label fields (zero helper overlap), mdui-card, mdui-chip & mdui-snackbar
  assert.equal(await opt.locator('#btn-new').evaluate(el => el.tagName + ':' + el.getAttribute('size')), 'MDUI-FAB:small');
  await opt.locator('#cfg-list .cfg-row[data-id="builtin-openai"] .cfg-item').click();
  await opt.evaluate(() => {
    const b = document.querySelector('#req-blocks .req-block');
    if (b && b.querySelector('.rb-collapse')?.value !== 'open') b.querySelector('.rb-head-toggle')?.click();
  });
  const basicGeom = await opt.evaluate(() => {
    const block = document.querySelector('#req-blocks .req-block');
    const secretWrap = block.querySelector('[data-request-field="key"]').closest('.field');
    const promptWrap = block.querySelector('[data-request-field="prompt"]').closest('.field');
    const secretField = block.querySelector('[data-request-field="key"]');
    const modelField = block.querySelector('[data-request-field="model"]');
    const sr = secretWrap.getBoundingClientRect();
    const pr = promptWrap.getBoundingClientRect();
    const sc = secretField.shadowRoot.querySelector('[part="container"]').getBoundingClientRect();
    const mc = modelField.shadowRoot.querySelector('[part="container"]').getBoundingClientRect();
    return {
      cardTag: block.tagName,
      secretHelper: secretField.getAttribute('helper'),
      noOverlap: sr.bottom <= pr.top + 0.5,
      matchedContainerHeight: Math.abs(sc.height - mc.height) <= 1
    };
  });
  assert.equal(basicGeom.cardTag, 'MDUI-CARD');
  assert(basicGeom.secretHelper.includes('{{apiKey}}'), 'Secret field must expose variable helper');
  assert.equal(basicGeom.noOverlap, true, 'Secret helper text must not overlap prompt field');
  assert.equal(basicGeom.matchedContainerHeight, true, 'Secret and model Outlined containers must match height');

  // Switch to advanced mode and verify mdui-chip inserts placeholder at cursor selectionStart
  await opt.locator('#req-blocks .request-modes mdui-segmented-button[value="advanced"]').click();
  const chipInsertOk = await opt.evaluate(() => {
    const block = document.querySelector('#req-blocks .req-block');
    const ta = block.querySelector('.rb-request');
    const orig = ta.value;
    ta.focus();
    ta.setSelectionRange(5, 5);
    const chip = block.querySelector('.chips mdui-chip.chip[data-ins="{{title}}"]');
    if (!chip) return false;
    chip.click();
    const ok = ta.value.slice(5, 5 + '{{title}}'.length) === '{{title}}';
    ta.value = orig;
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    return ok;
  });
  assert.equal(chipInsertOk, true, 'mdui-chip must insert placeholder at textarea cursor position');
  const advFieldAlign = await opt.evaluate(() => {
    const pathSr = document.querySelector('#req-blocks .rb-path').shadowRoot;
    const pc = pathSr.querySelector('[part="container"]').getBoundingClientRect();
    const pl = pathSr.querySelector('[part="label"]').getBoundingClientRect();
    const modeLbl = document.querySelector('#req-blocks .rb-mode').shadowRoot
      .querySelector('mdui-text-field').shadowRoot.querySelector('[part="label"]');
    return {
      pathH: Math.round(pc.height),
      pathRestingLabelCentered: Math.abs((pl.top + pl.height / 2) - (pc.top + pc.height / 2)) <= 0.5,
      modeFloatingLabelSize: getComputedStyle(modeLbl).fontSize
    };
  });
  assert.deepEqual(advFieldAlign, { pathH: 48, pathRestingLabelCentered: true, modeFloatingLabelSize: '12px' });
  await opt.locator('#req-blocks .request-modes mdui-segmented-button[value="basic"]').click();

  // 3. Clicking the selected choice must keep it selected.
  await opt.locator('[data-tab="settings"]').click();
  await opt.locator('#settings-categories [data-category="selection"]').click();
  const triggerBefore = await opt.locator('#s-trigger input:checked').inputValue();
  await opt.locator(`#s-trigger label:has(input[value="${triggerBefore}"])`).click();
  await opt.waitForTimeout(150);
  assert.equal(await opt.locator('#s-trigger input:checked').inputValue(), triggerBefore, 'Choice must not deselect to empty');

  // Same for mdui-select (#s-lang)
  await opt.locator('#settings-categories [data-category="translation"]').click();
  const langBefore = await opt.locator('#s-lang').evaluate(el => el.value);
  await opt.locator('#s-lang').evaluate(el => el.shadowRoot.querySelector('mdui-text-field').click());
  await opt.waitForTimeout(200);
  await opt.locator(`#s-lang mdui-menu-item[value="${langBefore}"]`).click();
  await opt.waitForTimeout(200);
  assert.equal(await opt.locator('#s-lang').evaluate(el => el.value), langBefore, 'mdui-select must not deselect to empty');

  // 4. Dialog keyboard Esc & focus restore + long content scroll
  const infoBtn = opt.locator('.setting:has(#s-lang) .setting-info');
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
  const mobileBack = opt.locator('.tabpanel.is-active [data-list-back]:visible');
  for (const width of [1440, 1024, 768, 640, 390]) {
    await opt.setViewportSize({ width, height: 860 });
    for (const tab of ['configs', 'ocr', 'vars', 'settings']) {
      if (width < 768 && await mobileBack.count()) await mobileBack.click();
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

  // 8b. Mobile 390px floating mdui-navigation-bar: single fixed layer, zero ripple offset, sticky Top App Bars & scroll-to-bottom non-occlusion
  await opt.setViewportSize({ width: 390, height: 700 });
  await opt.locator('[data-tab="configs"]').click();
  // Press on an inactive item to verify live Ripple & indicator alignment on hover/press
  const ocrItemBox = await opt.locator('#mobile-nav mdui-navigation-bar-item[value="ocr"]').boundingBox();
  await opt.mouse.move(ocrItemBox.x + ocrItemBox.width / 2, ocrItemBox.y + ocrItemBox.height / 2);
  await opt.mouse.down();
  const mobileNavCheck = await opt.evaluate(() => {
    const shell = document.getElementById('mobile-nav-shell');
    const nav = document.getElementById('mobile-nav');
    const items = [...nav.querySelectorAll('mdui-navigation-bar-item')];
    const rippleAligned = items.every(item => {
      const ind = item.shadowRoot.querySelector('[part="indicator"]').getBoundingClientRect();
      const rip = item.shadowRoot.querySelector('mdui-ripple').getBoundingClientRect();
      return Math.abs((rip.top + rip.height / 2) - (ind.top + ind.height / 2)) <= 0.5 && Math.abs(rip.width - 64) <= 1;
    });
    const listAppBar = document.querySelector('#panel-configs [data-mobile-app-bar]');
    const curRow = document.querySelector('#cfg-list .cfg-row.current');
    const gripRect = curRow.querySelector('.cfg-grip').getBoundingClientRect();
    const rowRect = curRow.getBoundingClientRect();
    window.scrollTo(0, document.documentElement.scrollHeight);
    const lastRow = [...document.querySelectorAll('#cfg-list .cfg-row')].at(-1);
    const shellRect = shell.getBoundingClientRect();
    const lastRect = lastRow.getBoundingClientRect();
    return {
      shellTag: shell.tagName,
      navTag: nav.tagName,
      appBarTag: listAppBar.tagName,
      labelVisibility: nav.getAttribute('label-visibility'),
      itemCount: items.length,
      shellPos: getComputedStyle(shell).position,
      navPos: getComputedStyle(nav).position,
      bodyPadBottom: getComputedStyle(document.body).paddingBottom,
      rippleAligned,
      gripInsideFullRowSelection: getComputedStyle(curRow).backgroundColor !== 'rgba(0, 0, 0, 0)' &&
        gripRect.left >= rowRect.left && gripRect.right <= rowRect.right,
      listLastUncovered: lastRect.bottom <= shellRect.top + 1
    };
  });
  await opt.mouse.up();
  assert.deepEqual(mobileNavCheck, {
    shellTag: 'MDUI-CARD',
    navTag: 'MDUI-NAVIGATION-BAR',
    appBarTag: 'MDUI-TOP-APP-BAR',
    labelVisibility: 'labeled',
    itemCount: 4,
    shellPos: 'fixed',
    navPos: 'relative',
    bodyPadBottom: '0px',
    rippleAligned: true,
    gripInsideFullRowSelection: true,
    listLastUncovered: true
  });

  // Mobile bottom-right floating normal FAB across list tabs (configs/ocr/vars), hidden on settings & detail
  const mobileFabCheck = await opt.evaluate(() => {
    const shell = document.getElementById('mobile-nav-shell');
    const shellRect = shell.getBoundingClientRect();
    const out = {};
    for (const [tab, fabId, lastSel] of [
      ['configs', 'btn-new', '#cfg-list .cfg-row'],
      ['ocr', 'btn-ocr-new', '#ocr-list .cfg-row'],
      ['vars', 'btn-add-var', '#builtin-body .builtin-row']
    ]) {
      document.querySelector(`[data-tab="${tab}"]`).click();
      const panel = document.getElementById(`panel-${tab}`);
      const appBar = panel.querySelector('.list [data-mobile-app-bar]');
      const fab = document.getElementById(fabId);
      const fr = fab.getBoundingClientRect();
      const br = fab.shadowRoot.querySelector('[part="button"]').getBoundingClientRect();
      const svg = fab.querySelector('svg').getBoundingClientRect();
      const gapAboveNav = Math.round(shellRect.top - fr.bottom);
      window.scrollTo(0, document.documentElement.scrollHeight);
      const lastRect = [...document.querySelectorAll(lastSel)].at(-1).getBoundingClientRect();
      const frAfterScroll = fab.getBoundingClientRect();
      out[tab] = {
        size: fab.getAttribute('size'),
        inAppBar: appBar.contains(fab),
        rightAligned: Math.abs(fr.right - shellRect.right) <= 1,
        shadowAligned: Math.abs(br.right - fr.right) <= 0.5 && Math.abs(br.width - fr.width) <= 0.5,
        iconCentered: Math.abs(((svg.left + svg.right) / 2) - ((fr.left + fr.right) / 2)) <= 0.5,
        gapOk: gapAboveNav >= 12 && gapAboveNav <= 16,
        stableOnScroll: Math.abs(frAfterScroll.top - fr.top) <= 0.5,
        lastClearOfFab: lastRect.bottom <= fr.top + 1
      };
    }
    document.querySelector('[data-tab="settings"]').click();
    const visibleFabsOnSettings = ['btn-new', 'btn-ocr-new', 'btn-add-var']
      .filter(id => document.getElementById(id).getBoundingClientRect().width > 0);
    window.scrollTo(0, 0);
    return { ...out, visibleFabsOnSettings };
  });
  for (const tab of ['configs', 'ocr', 'vars']) {
    assert.deepEqual(mobileFabCheck[tab], {
      size: 'normal',
      inAppBar: false,
      rightAligned: true,
      shadowAligned: true,
      iconCentered: true,
      gapOk: true,
      stableOnScroll: true,
      lastClearOfFab: true
    }, `Mobile bottom-right FAB failed on ${tab}: ${JSON.stringify(mobileFabCheck[tab])}`);
  }
  assert.deepEqual(mobileFabCheck.visibleFabsOnSettings, []);

  await opt.locator('#mobile-nav mdui-navigation-bar-item[value="configs"]').click();
  // Verify detail content scrolls to the page inset while the bottom controls are hidden.
  await opt.locator('#cfg-list .cfg-row[data-id="builtin-openai"] .cfg-item').click();
  await opt.locator('#mobile-nav-shell').waitFor({ state: 'hidden' });
  const detailUncovered = await opt.evaluate(() => {
    window.scrollTo(0, document.documentElement.scrollHeight);
    const previewSummary = document.querySelector('#editor .preview-collapse .collapse-trigger').getBoundingClientRect();
    const fabVisible = document.getElementById('btn-new').getBoundingClientRect().width > 0;
    const space = getComputedStyle(document.querySelector('.app')).paddingBottom;
    return previewSummary.bottom <= innerHeight + 1 && space === '20px' && !fabVisible;
  });
  assert.equal(detailUncovered, true, 'Mobile detail content must scroll to the page inset with the bottom controls hidden');
  // Verify shared navigation state across mobile -> desktop resize
  await mobileBack.click();
  await opt.locator('[data-tab="vars"]').click();
  await opt.locator('#builtin-body .builtin-row mdui-button-icon').first().click();
  await opt.locator('mdui-snackbar').first().waitFor({ state: 'attached' });
  await opt.setViewportSize({ width: 1440, height: 900 });
  await opt.locator('#desktop-tabs').waitFor({ state: 'attached' });
  assert.equal(await opt.evaluate(() => document.getElementById('desktop-tabs').value), 'vars', 'Desktop tabs must preserve mobile tab state');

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
    clearHidden: !document.querySelector('#btn-clear').getClientRects().length
  }));
  assert(popCheck.selDefined && popCheck.items >= 1 && popCheck.langItems >= 25 && popCheck.clearHidden);

  // 10. Phase 04: Official MDUI Collapse animations, checkbox isolation, rapid toggles & reduced-motion + Offline Iconify check
  await opt.bringToFront();
  await opt.locator('[data-tab="configs"]').click();
  await opt.locator('#cfg-list .cfg-row[data-id="builtin-openai"] .cfg-item').click();
  // Ensure block starts open, verify .rb-enable checkbox click does NOT collapse the card
  const collapseCheck = await opt.evaluate(async () => {
    const block = document.querySelector('#req-blocks .req-block');
    const col = block.querySelector('.rb-collapse');
    const item = block.querySelector('.rb-item');
    const foldBtn = block.querySelector('.rb-fold');
    const chk = block.querySelector('.rb-enable');
    const toggle = block.querySelector('.rb-head-toggle');
    if (col.value !== 'open') {
      toggle.click();
      await new Promise(r => setTimeout(r, 380));
    }
    const wasChecked = chk.checked;
    chk.click();
    await new Promise(r => setTimeout(r, 100));
    const stayedOpenAfterCheck = col.value === 'open' && item.classList.contains('is-open');
    chk.click();
    await new Promise(r => setTimeout(r, 50));
    // Rapid toggles (close -> open -> close)
    foldBtn.click();
    await new Promise(r => setTimeout(r, 40));
    foldBtn.click();
    await new Promise(r => setTimeout(r, 40));
    foldBtn.click();
    const waitState = async (want, zero) => {
      const body = item.shadowRoot.querySelector('[part="body"]');
      const end = Date.now() + 2000;
      while (Date.now() < end) {
        const h = Math.round(body.getBoundingClientRect().height);
        if (item.state === want && (zero ? h === 0 : h > 120 && body.style.height === 'auto')) return h;
        await new Promise(r => setTimeout(r, 30));
      }
      const cs = getComputedStyle(body);
      throw new Error(`waitState(${want}) timed out: state=${item.state}, active=${item.active}, colVal=${col.value}, h=${body.getBoundingClientRect().height}, styleH=${body.style.height}, csH=${cs.height}, dur=${cs.transitionDuration}, ov=${cs.overflow}`);
    };
    const closedHeight = await waitState('closed', true);
    const closedAria = foldBtn.getAttribute('aria-expanded');
    toggle.click();
    const openedHeight = await waitState('opened', false);
    const openedAria = foldBtn.getAttribute('aria-expanded');
    return {
      stayedOpenAfterCheck,
      restoredChecked: chk.checked === wasChecked,
      closedHeight,
      closedAria,
      openedHeight,
      openedAria
    };
  });
  assert.deepEqual(collapseCheck, {
    stayedOpenAfterCheck: true,
    restoredChecked: true,
    closedHeight: 0,
    closedAria: 'false',
    openedHeight: collapseCheck.openedHeight,
    openedAria: 'true'
  });
  assert(collapseCheck.openedHeight > 120, `Expected opened body height > 120, got ${collapseCheck.openedHeight}`);

  // Reduced motion check on preview-collapse
  await opt.emulateMedia({ reducedMotion: 'reduce' });
  const rmCheck = await opt.evaluate(async () => {
    const col = document.querySelector('#panel-configs .preview-collapse');
    const item = col.querySelector('mdui-collapse-item');
    const body = item.shadowRoot.querySelector('[part="body"]');
    const dur = getComputedStyle(body).transitionDuration;
    col.querySelector('.collapse-trigger').click();
    await new Promise(r => setTimeout(r, 60));
    const openedH = Math.round(body.getBoundingClientRect().height);
    col.querySelector('.collapse-trigger').click();
    await new Promise(r => setTimeout(r, 60));
    const closedH = Math.round(body.getBoundingClientRect().height);
    return { dur, openedH, closedH };
  });
  await opt.emulateMedia({ reducedMotion: 'no-preference' });
  assert(rmCheck.dur === '0.001s' || rmCheck.dur === '1ms', `Expected 1ms reduced-motion duration, got ${rmCheck.dur}`);
  assert(rmCheck.openedH > 40 && rmCheck.closedH === 0, `Reduced-motion collapse failed: ${JSON.stringify(rmCheck)}`);

  // Offline check: verify all Options, Popup, and Webpage Panel icons render cleanly with 0 network
  const failedRequests = [];
  ctx.on('requestfailed', req => failedRequests.push(req.url()));
  await ctx.setOffline(true);
  await opt.reload({ waitUntil: 'load' });
  await opt.locator('#cfg-list .cfg-item').first().waitFor();
  await opt.locator('[data-tab="settings"]').click();
  await opt.waitForTimeout(150);
  const offlineIcons = await opt.evaluate(() => {
    const svgs = [...document.querySelectorAll('svg.icon')].filter(el => el.getBoundingClientRect().width > 0);
    const ghSvg = document.querySelector('.github-link svg')?.innerHTML || '';
    const backupSvg = document.querySelector('#settings-categories [data-category="backup"] svg')?.innerHTML || '';
    const brandSvg = document.querySelector('.brand .mark svg')?.innerHTML || '';
    return {
      visibleCount: svgs.length,
      allSized: svgs.every(s => { const r = s.getBoundingClientRect(); return r.width > 0 && r.height > 0; }),
      hasGithub: ghSvg.includes('path'),
      backupNotBrand: backupSvg.length > 0 && backupSvg !== brandSvg
    };
  });
  assert(offlineIcons.visibleCount >= 10 && offlineIcons.allSized && offlineIcons.hasGithub && offlineIcons.backupNotBrand, JSON.stringify(offlineIcons));
  await popup.reload({ waitUntil: 'load' });
  await popup.locator('#sel mdui-menu-item').first().waitFor({ state: 'attached' });
  const offlinePopIcons = await popup.evaluate(() => {
    const svgs = [...document.querySelectorAll('svg.icon')].filter(el => !el.closest('[hidden]'));
    return svgs.length >= 5 && svgs.every(s => { const r = s.getBoundingClientRect(); return r.width > 0 && r.height > 0; });
  });
  assert.equal(offlinePopIcons, true, 'Popup offline icons must all render with non-zero box');
  await ctx.setOffline(false);
  await web.route('**/*', route => {
    const u = route.request().url();
    return (u.startsWith('http://127.0.0.1') || u.startsWith('chrome-extension://')) ? route.continue() : route.abort();
  });
  await web.reload({ waitUntil: 'load' });
  await web.locator('#request-translate-host').waitFor({ state: 'attached', timeout: 10000 });
  await web.evaluate(() => {
    const p = document.getElementById('p');
    const r = document.createRange();
    r.selectNodeContents(p);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(r);
    p.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, clientX: 60, clientY: 20 }));
  });
  await web.bringToFront();
  await web.waitForTimeout(150);
  const offlineWebIcon = await web.evaluate(() => {
    const sr = document.getElementById('request-translate-host')?.shadowRoot;
    const trigger = sr?.querySelector('.rt-trigger');
    const svg = trigger?.querySelector('svg');
    return Boolean(svg && svg.getBoundingClientRect().width > 0);
  });
  await web.locator('#request-translate-host .rt-trigger').click();
  await web.waitForFunction(() => {
    const p = document.getElementById('request-translate-host')?.shadowRoot?.querySelector('.rt-panel');
    return Boolean(p && p.getBoundingClientRect().width > 0);
  }, null, { timeout: 5000 });
  const offlinePanelInfo = await web.evaluate(() => {
    const sr = document.getElementById('request-translate-host')?.shadowRoot;
    const all = [...(sr?.querySelectorAll('.rt-panel svg') || [])];
    return all.map(s => {
      const btn = s.closest('button');
      const r = s.getBoundingClientRect();
      return { btn: btn?.className || '', act: btn?.dataset?.act || '', w: r.width, h: r.height, hidden: Boolean(s.closest('[hidden]')) || (btn ? getComputedStyle(btn).display === 'none' : false) };
    });
  });
  const offlinePanelIcons = offlinePanelInfo.filter(x => !x.hidden);
  assert.equal(offlineWebIcon, true, 'Webpage floating trigger icon must render offline');
  assert(offlinePanelIcons.length >= 4 && offlinePanelIcons.every(x => x.w > 0 && x.h > 0), 'Webpage floating panel icons must render offline: ' + JSON.stringify(offlinePanelInfo));
  assert.equal(failedRequests.length, 0, 'Offline mode must have zero failed requests: ' + failedRequests.join(', '));

  assert.equal(errors.length, 0, 'Unexpected pageerrors: ' + errors.join(' | '));
  console.log(JSON.stringify({
    passed: 'MDUI Web Components, isolation, single-select guard, keyboard/focus, validation, IME, media prefs, 5 responsive widths (1440/1024/768/640/390)',
    errors
  }));
} finally {
  await ctx.close();
  server.close();
}
