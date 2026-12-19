import { chromium } from 'playwright-core';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import http from 'node:http';
import assert from 'node:assert/strict';

const edge = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const ext = resolve(process.argv[2] || '.');

const server = http.createServer((req, res) => {
  if (req.url === '/en.json') {
    import('node:fs').then(({ readFileSync }) => {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(readFileSync(resolve('i18n/en.json'), 'utf8'));
    });
    return;
  }
  if (req.url === '/redo') {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ choices: [{ message: { content: '重新翻译后的完整结果\n第二行保留换行。' } }] }));
    return;
  }
  res.writeHead(200, { 'content-type': 'text/plain' });
  res.end('ok');
});

await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
const profile = mkdtempSync(join(tmpdir(), 'rt-history-e2e-'));
const errors = [];
let ctx;

try {
  ctx = await chromium.launchPersistentContext(profile, {
    executablePath: edge,
    headless: true,
    viewport: { width: 1280, height: 800 },
    args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`]
  });
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const origin = sw.url().replace(/\/[^/]+$/, '');

  const page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push(e.stack || e.message));
  await page.goto(`${origin}/options.html`);
  await page.waitForSelector('#cfg-list .cfg-item');

  // 1. Empty state: clear button disabled & count = 0
  await page.evaluate(async () => {
    const { state } = await chrome.storage.local.get('state');
    state.settings.historyMax = 20;
    state.history = [];
    await chrome.storage.local.set({ state });
  });
  await page.reload();
  await page.waitForSelector('#cfg-list .cfg-item');
  await page.locator('[data-tab="settings"]').click();
  await page.locator('#settings-categories [data-category="history"]').click();
  await page.locator('#btn-clear-history').waitFor({ state: 'visible' });
  const clearDisabled = await page.locator('#btn-clear-history').evaluate((el) => Boolean(el.disabled && el.hasAttribute('disabled')));
  assert.equal(clearDisabled, true, 'empty history must disable clear button');
  assert.equal((await page.locator('#history-count').textContent()).trim(), '0 条');
  assert.equal(await page.locator('#history-title + .counts#history-count').count(), 1);
  assert.equal(await page.locator('#s-historydays > [slot="suffix"]').textContent(), '天');
  const measureLimits = () => page.locator('.history-limits-grid').evaluate((group) => {
    const [first, second] = group.children;
    const left = first.getBoundingClientRect();
    const right = second.getBoundingClientRect();
    const firstStyle = getComputedStyle(first);
    const secondStyle = getComputedStyle(second);
    return {
      sameRow: Math.abs(left.top - right.top) < 1,
      horizontalGap: right.left - left.right,
      verticalGap: right.top - left.bottom,
      background: getComputedStyle(group).backgroundColor,
      cardBackgrounds: [firstStyle.backgroundColor, secondStyle.backgroundColor],
      corners: [firstStyle.borderTopLeftRadius, firstStyle.borderBottomLeftRadius,
        secondStyle.borderTopLeftRadius, secondStyle.borderBottomLeftRadius],
    };
  });
  const transparent = 'rgba(0, 0, 0, 0)';
  const desktopLimits = await measureLimits();
  assert.ok(desktopLimits.sameRow && Math.abs(desktopLimits.horizontalGap) < 1);
  assert.notEqual(desktopLimits.background, transparent);
  assert.deepEqual(desktopLimits.cardBackgrounds, [transparent, transparent]);
  await page.locator('#settings-search input').fill('无法导出');
  await page.locator('#settings-results .settings-entry').filter({ hasText: '加密历史记录' }).click();
  const encryptionInfo = page.locator('[data-setting-help="opt_hist_encrypt_help"] .setting-info');
  await encryptionInfo.click();
  await page.locator('#confirm-action[open]').waitFor();
  const encryptionHelp = await page.locator('#confirm-description').textContent();
  assert.match(encryptionHelp, /AES-GCM/);
  assert.match(encryptionHelp, /可能仍以明文保存/);
  await page.locator('#confirm-cancel').click();
  await page.locator('#confirm-action').waitFor({ state: 'hidden' });
  await page.locator('#settings-search-clear').click();

  // 2. Single item + legacy record without src
  await page.evaluate(async () => {
    const { state } = await chrome.storage.local.get('state');
    state.history = [{ ts: Date.now(), configName: 'bilibili (free)', lang: 'EN', src: '', dst: 'Legacy only translation' }];
    await chrome.storage.local.set({ state });
  });
  await page.reload();
  await page.waitForSelector('#cfg-list .cfg-item');
  await page.locator('[data-tab="settings"]').click();
  await page.locator('#settings-categories [data-category="history"]').click();
  await page.locator('#history-list .history-item').first().waitFor({ state: 'visible' });
  assert.equal(await page.locator('#history-list .h-src').count(), 0, 'legacy entry missing src must not render empty .h-src');
  assert.equal(await page.locator('#btn-clear-history').evaluate((el) => !el.disabled), true);
  assert.equal((await page.locator('#history-count').textContent()).trim(), '1 条');
  const encryptionSwitch = page.locator('#s-historyencryption');
  await encryptionSwitch.click();
  await page.waitForFunction(async () => {
    const { state } = await chrome.storage.local.get('state');
    return state.settings.historyEncryption && state.history[0]?.__rtEnc === 1;
  });
  assert.match(await page.locator('#history-list .history-item').first().textContent(), /Legacy only translation/);
  await encryptionSwitch.click();
  await page.waitForFunction(async () => {
    const { state } = await chrome.storage.local.get('state');
    return !state.settings.historyEncryption && state.history[0]?.dst === 'Legacy only translation';
  });

  // 3. Multi-item responsive desktop filling, item hierarchy, expand/collapse, full copy/redo & search
  const longSrc = 'Line1 超长原文第一行\nLine2 第二行保留换行\nLine3 第三行继续延长用于触发折叠开关\nLine4 第四行完整内容务必在搜索和重翻时完整保留';
  const longDst = 'Dst1 超长译文第一行\nDst2 第二行保留换行\nDst3 第三行继续延长用于触发折叠开关\nDst4 第四行完整译文务必在复制时完整写入剪贴板';
  await page.evaluate(async ([p, lSrc, lDst]) => {
    const { state } = await chrome.storage.local.get('state');
    const now = Date.now();
    state.configs.unshift({
      id: 'hist-redo-cfg',
      name: 'Redo Gateway',
      request: `curl http://127.0.0.1:${p}/redo`,
      path: 'choices[0].message.content',
      responseMode: 'json'
    });
    state.activeConfigId = 'hist-redo-cfg';
    state.settings.historyMax = 20;
    state.history = Array.from({ length: 12 }, (_, i) => ({
      ts: now - i * 60_000,
      configName: i === 1 ? 'OpenAI-compatible-very-long-gateway-name-that-must-truncate-cleanly-v9' : 'bilibili (free)',
      lang: i % 2 === 0 ? 'ZH-HANS' : 'EN',
      src: i === 2 ? lSrc : `Short source ${i + 1}`,
      dst: i === 2 ? lDst : `Short translation ${i + 1}`
    }));
    await chrome.storage.local.set({ state });
  }, [port, longSrc, longDst]);

  await page.reload();
  await page.waitForSelector('#cfg-list .cfg-item');
  await page.locator('[data-tab="settings"]').click();
  await page.locator('#settings-categories [data-category="history"]').click();
  await page.locator('#history-list .history-item').first().waitFor({ state: 'visible' });
  await page.waitForTimeout(200);

  async function measureDesktop(w, h) {
    await page.setViewportSize({ width: w, height: h });
    await page.waitForTimeout(180);
    return page.evaluate(() => {
      const detail = document.querySelector('.settings-detail');
      const card = document.querySelector('.history-card');
      const list = document.querySelector('#history-list');
      const toolbar = document.querySelector('.history-toolbar');
      const cr = card.getBoundingClientRect();
      const lr = list.getBoundingClientRect();
      const tr = toolbar.getBoundingClientRect();
      const items = [...list.querySelectorAll('.history-item')];
      list.scrollTop = list.scrollHeight;
      const lastBottom = items.at(-1).getBoundingClientRect().bottom;
      list.scrollTop = 0;
      const fullyVisible = items.filter((el) => {
        const r = el.getBoundingClientRect();
        return r.top >= lr.top - 1 && r.bottom <= lr.bottom + 1;
      }).length;
      return {
        vh: window.innerHeight,
        cardH: Math.round(cr.height),
        cardBottom: Math.round(cr.bottom),
        listH: Math.round(lr.height),
        listToCardBottom: cr.bottom - lr.bottom,
        lastRecordInset: lr.bottom - lastBottom,
        toolbarTop: Math.round(tr.top),
        detailScrollOverflow: Math.round(detail.scrollHeight - detail.clientHeight),
        fullyVisible
      };
    });
  }

  const m800 = await measureDesktop(1280, 800);
  const m960 = await measureDesktop(1440, 960);
  const m680 = await measureDesktop(1000, 680);
  assert.ok(m800.listH > 380 && m800.cardBottom >= m800.vh - 48, `1280x800 should fill remaining space: ${JSON.stringify(m800)}`);
  assert.ok(m960.listH > m800.listH + 100, `list height must grow with viewport: ${m800.listH} -> ${m960.listH}`);
  assert.ok(m680.detailScrollOverflow <= 1 && m800.detailScrollOverflow <= 1 && m960.detailScrollOverflow <= 1, 'must avoid double scrollbars on desktop');
  for (const metrics of [m680, m800, m960]) {
    assert.ok(Math.abs(metrics.listToCardBottom) <= 1 && metrics.lastRecordInset >= 15,
      'scrollport should reach the card edge and leave room below the last record: ' + JSON.stringify(metrics));
  }

  // Search toolbar & clear button stay fixed while list scrolls
  await page.locator('#history-list').evaluate((el) => { el.scrollTop = 400; });
  const toolbarAfterScroll = await page.locator('.history-toolbar').boundingBox();
  assert.ok(Math.abs(toolbarAfterScroll.y - m680.toolbarTop) <= 1, 'toolbar moved while scrolling list');

  // Verify item hierarchy: no overlap between long config name and right icon buttons, colors & short/long expanders
  const layoutCheck = await page.evaluate(() => {
    const items = [...document.querySelectorAll('#history-list .history-item')];
    const shortItem = items[0];
    const longNameItem = items[1];
    const longTextItem = items[2];
    const metaRect = longNameItem.querySelector('.h-meta').getBoundingClientRect();
    const actsRect = longNameItem.querySelector('.h-acts').getBoundingClientRect();
    const copyR = longNameItem.querySelector('[data-act="copy"]').getBoundingClientRect();
    const redoR = longNameItem.querySelector('[data-act="redo"]').getBoundingClientRect();
    return {
      metaActsNoOverlap: metaRect.right <= actsRect.left + 1,
      sameIconRow: Math.abs(copyR.top - redoR.top) < 2 && copyR.width === 32 && redoR.width === 32,
      shortExpandHidden: [...shortItem.querySelectorAll('.h-more')].every((b) => b.hidden),
      longSrcExpandVisible: !longTextItem.querySelector('.h-src-block .h-more').hidden,
      longDstExpandVisible: !longTextItem.querySelector('.h-dst-block .h-more').hidden,
      srcColorDiffers: getComputedStyle(shortItem.querySelector('.h-src')).color !== getComputedStyle(shortItem.querySelector('.h-dst')).color
    };
  });
  assert.deepEqual(layoutCheck, {
    metaActsNoOverlap: true,
    sameIconRow: true,
    shortExpandHidden: true,
    longSrcExpandVisible: true,
    longDstExpandVisible: true,
    srcColorDiffers: true
  });

  // Expand long dst, verify full multiline text, then copy BEFORE collapsing & redo with full original src
  const longItem = page.locator('#history-list .history-item').nth(2);
  await longItem.locator('.h-dst-block .h-more').click();
  assert.equal(await longItem.locator('.h-dst-block').evaluate((el) => el.classList.contains('is-expanded')), true);
  assert.equal((await longItem.locator('.h-dst-block .h-more').textContent()).trim(), '收起');
  await page.evaluate(() => {
    window.__copied = '';
    const orig = navigator.clipboard.writeText.bind(navigator.clipboard);
    navigator.clipboard.writeText = async (t) => {
      window.__copied = t;
      try { return await orig(t); } catch { return undefined; }
    };
  });
  await longItem.locator('[data-act="copy"]').click();
  await page.waitForFunction(() => Boolean(window.__copied));
  const clip = await page.evaluate(() => window.__copied);
  assert.equal(clip, longDst, 'copy must write full stored dst with newlines');
  await longItem.locator('.h-dst-block .h-more').click();
  assert.equal(await longItem.locator('.h-dst-block').evaluate((el) => el.classList.contains('is-expanded')), false);

  await longItem.locator('[data-act="redo"]').click();
  await page.waitForFunction(() => document.querySelectorAll('#history-list .history-item')[2]?.querySelector('.h-dst')?.textContent.includes('重新翻译后的完整结果'));

  // Search matching & no-match keep clear button enabled
  await page.evaluate(() => {
    const el = document.getElementById('history-search');
    el.value = '第四行完整内容';
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
  assert.equal(await page.locator('#history-list .history-item').count(), 1, 'search should match full unexpanded source text');
  assert.equal((await page.locator('#history-count').textContent()).trim(), '匹配 1 / 共 12 条');
  assert.equal(await page.locator('#btn-clear-history').evaluate((el) => !el.disabled), true);

  await page.evaluate(() => {
    const el = document.getElementById('history-search');
    el.value = 'nonexistent-query-xyz';
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
  assert.equal(await page.locator('#history-list .history-item').count(), 0);
  assert.equal((await page.locator('#history-count').textContent()).trim(), '匹配 0 / 共 12 条');
  assert.equal(await page.locator('#btn-clear-history').evaluate((el) => !el.disabled), true, 'no-match search must still allow clearing all stored entries');

  // Clear cancel then confirm
  await page.locator('#btn-clear-history').click();
  await page.locator('#confirm-cancel').waitFor({ state: 'visible' });
  await page.locator('#confirm-cancel').click();
  assert.equal((await page.locator('#history-count').textContent()).trim(), '匹配 0 / 共 12 条');

  await page.evaluate(() => {
    const el = document.getElementById('history-search');
    el.value = '';
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await page.locator('#btn-clear-history').click();
  await page.locator('#confirm-ok').waitFor({ state: 'visible' });
  await page.locator('#confirm-ok').click();
  await page.waitForFunction(() => document.getElementById('btn-clear-history').disabled === true);
  assert.equal((await page.locator('#history-count').textContent()).trim(), '0 条');

  // Verify other settings subpages keep natural document flow & light/EN + mobile 390px
  await page.locator('#settings-categories [data-category="panel"]').click();
  const otherDetailDisplay = await page.locator('.settings-detail').evaluate((el) => getComputedStyle(el).display);
  assert.notEqual(otherDetailDisplay, 'flex', 'non-history settings pages must keep natural block flow');

  await page.locator('#settings-categories [data-category="history"]').click();
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.locator('#theme-toggle').click();
  await page.waitForFunction(() => document.getElementById('theme-toggle').dataset.themeMode === 'light' &&
    document.documentElement.dataset.theme === 'light');
  await page.evaluate(async (p) => {
    const res = await fetch(`http://127.0.0.1:${p}/en.json`);
    const enPack = await res.json();
    await chrome.storage.local.set({ rt_i18n: { lang: 'en', strings: enPack.strings || enPack, fetchedAt: Date.now() } });
  }, port);
  await page.waitForFunction(() => (document.getElementById('history-count')?.textContent || '').includes('entries'));
  assert.equal(await page.locator('#btn-clear-history').getAttribute('aria-label'), 'Clear history');
  assert.equal(await page.locator('#s-historydays > [slot="suffix"]').textContent(), 'days');

  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(150);
  await page.locator('#history-list').waitFor({ state: 'visible' });
  const mobileLimits = await measureLimits();
  assert.ok(!mobileLimits.sameRow && Math.abs(mobileLimits.verticalGap - 3) < 1);
  assert.deepEqual(mobileLimits.corners, ['16px', '5px', '5px', '16px']);
  assert.notEqual(mobileLimits.cardBackgrounds[0], transparent);
  const mobileOverflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  assert.ok(mobileOverflow <= 1, `mobile horizontal overflow: ${mobileOverflow}`);
  assert.equal(errors.length, 0, `unexpected page errors: ${errors.join('; ')}`);
  console.log('E2E_HISTORY_OK', JSON.stringify({ m680, m800, m960, layoutCheck }));
} finally {
  if (ctx) await ctx.close().catch(() => {});
  server.close();
  rmSync(profile, { recursive: true, force: true });
}
