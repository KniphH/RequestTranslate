import { chromium } from 'playwright-core';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import http from 'node:http';
import assert from 'node:assert/strict';

const edge = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const ext = resolve(process.argv[2] || '.');
const shotDir = process.env.RT_SCREENSHOT_DIR || '';
if (shotDir) mkdirSync(shotDir, { recursive: true });

let longMode = false;
const server = http.createServer((req, res) => {
  if (req.url.startsWith('/t1')) {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    const txt = longMode
      ? Array.from({ length: 18 }, (_, i) => `第 ${i + 1} 段长译文：用于验证纵向滚动条出现时，正文与操作栏图标的水平位置保持绝对一致。`).join('\n')
      : '短译文结果';
    res.end(JSON.stringify({ choices: [{ message: { content: txt } }] }));
    return;
  }
  if (req.url.startsWith('/t2')) {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ choices: [{ message: { content: '第二条对比译文内容展示。' } }] }));
    return;
  }
  if (req.url.startsWith('/t3')) {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ choices: [{ message: { content: '第三条对比译文（末尾条）。' } }] }));
    return;
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end('<!doctype html><meta charset="utf-8"><p id="src-text" style="font-size:16px">Short source text for panel layout verification.</p>');
});

await new Promise(r => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
const profile = mkdtempSync(join(tmpdir(), 'rt-panel-cons-'));
const errors = [];
let ctx;

async function shotPanel(page, name) {
  if (!shotDir) return;
  await page.locator('#request-translate-host').locator('.rt-panel').screenshot({ path: join(shotDir, `${name}.png`) });
}

async function triggerSelection(page) {
  await page.evaluate(() => {
    const node = document.getElementById('src-text').firstChild;
    const range = document.createRange();
    range.selectNodeContents(node);
    const sel = getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    const r = range.getBoundingClientRect();
    document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, clientX: r.right - 1, clientY: r.top + 4 }));
  });
  await page.locator('.rt-trigger').waitFor({ state: 'visible' });
  await page.locator('.rt-trigger').click({ force: true });
}

async function measureLayout(page) {
  // 结果落定时面板会有一段 160ms 的高度过渡；布局断言量的是最终几何，
  // 先等过渡结束，避免量到动画中间值。
  await page.waitForFunction(() => {
    const sr = document.getElementById('request-translate-host')?.shadowRoot;
    const panel = sr?.querySelector('.rt-panel');
    return !panel || !panel.classList.contains('rt-height-anim');
  }, null, { timeout: 1500 }).catch(() => {});
  return page.evaluate(() => {
    const sr = document.getElementById('request-translate-host').shadowRoot;
    const panel = sr.querySelector('.rt-panel');
    const head = sr.querySelector('.rt-head');
    const src = sr.querySelector('.rt-src');
    const out = sr.querySelector('.rt-out');
    const foot = sr.querySelector('.rt-foot');
    const diag = sr.querySelector('.rt-diag');
    const slots = [...sr.querySelectorAll('.rt-slot')];
    const lastSlot = slots[slots.length - 1];
    const lastActs = lastSlot.querySelector('.rt-acts');
    const copySvg = lastActs.querySelector('[data-act="copy"] svg');
    const detailBtn = lastActs.querySelector('[data-act="detail-one"]');
    const detailSvg = detailBtn.querySelector('svg');
    const closeSvg = sr.querySelector('.rt-head [data-act="close"] svg');
    const cfgVal = sr.querySelector('.rt-select-config .rt-select-value');
    const bodyEl = lastSlot.querySelector('.rt-slot-b');
    const pRect = panel.getBoundingClientRect();
    const oRect = out.getBoundingClientRect();
    const sRect = src.getBoundingClientRect();
    const dRect = diag.getBoundingClientRect();
    const copySvgRect = copySvg.getBoundingClientRect();
    const detailBtnRect = detailBtn.getBoundingClientRect();
    const detailSvgRect = detailSvg.getBoundingClientRect();
    const closeSvgRect = closeSvg.getBoundingClientRect();
    const bRect = bodyEl.getBoundingClientRect();
    const actsRect = lastActs.getBoundingClientRect();
    const cfgRect = cfgVal.getBoundingClientRect();
    const srcPadLeft = parseFloat(getComputedStyle(src).paddingLeft);
    const outcs = getComputedStyle(out);
    const textLeft = (node) => {
      if (!node) return null;
      const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
      const t = walker.nextNode();
      if (t && t.textContent.trim()) {
        const r = document.createRange();
        r.selectNodeContents(t);
        return Math.round(r.getBoundingClientRect().left - pRect.left - 1);
      }
      return Math.round(node.getBoundingClientRect().left - pRect.left - 1 + parseFloat(getComputedStyle(node).paddingLeft));
    };
    return {
      panelW: Math.round(pRect.width),
      panelH: Math.round(pRect.height),
      slotCount: slots.length,
      footHidden: foot.hidden,
      footH: Math.round(foot.getBoundingClientRect().height),
      msgText: sr.querySelector('.rt-msg')?.textContent || '',
      diagHidden: diag.hidden,
      srcVisible: !src.classList.contains('hidden'),
      outScrollable: out.scrollHeight > out.clientHeight,
      // Horizontal rails relative to panel inner edge (excluding 1px panel border):
      cfgTextLeft: Math.round(cfgRect.left - pRect.left - 1),
      closeIconRight: Math.round(pRect.right - 1 - closeSvgRect.right),
      srcTextLeft: Math.round(srcPadLeft),
      slotTextLeft: textLeft(bodyEl),
      copyIconLeft: Math.round(copySvgRect.left - pRect.left - 1),
      detailIconRight: Math.round(pRect.right - 1 - detailSvgRect.right),
      detailBtnRight: Math.round(pRect.right - 1 - detailBtnRect.right),
      diagTextLeft: diag.hidden ? null : Math.round(diag.querySelector('.d-k').getBoundingClientRect().left - pRect.left - 1),
      outRightBorderOverlap: detailBtnRect.right > pRect.right - 1 - 8,
      // Bottom gap between last .rt-acts icon & button vs panel bottom inner border:
      bottomBtnGap: Math.round(pRect.bottom - 1 - actsRect.bottom),
      bottomIconGap: Math.round(pRect.bottom - 1 - detailSvgRect.bottom),
      outPadBottom: parseFloat(outcs.paddingBottom)
    };
  });
}

try {
  ctx = await chromium.launchPersistentContext(profile, {
    executablePath: edge,
    headless: true,
    viewport: { width: 1000, height: 760 },
    args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`]
  });
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const origin = sw.url().replace(/\/[^/]+$/, '');

  const opt = await ctx.newPage();
  await opt.goto(`${origin}/options.html`, { waitUntil: 'load' });
  await opt.waitForSelector('#cfg-list .cfg-item');
  await opt.evaluate(async (p) => {
    const { state } = await chrome.storage.local.get('state');
    const c1 = { id: 'c1', name: '配置一 (短名称)', request: `curl http://127.0.0.1:${p}/t1`, path: 'choices[0].message.content', responseMode: 'json', fallbacks: [] };
    const c2 = { id: 'c2', name: '超长对比接口配置名称需要稳妥截断不挤压移除按钮', request: `curl http://127.0.0.1:${p}/t2`, path: 'choices[0].message.content', responseMode: 'json', fallbacks: [] };
    const c3 = { id: 'c3', name: '配置三 (末条)', request: `curl http://127.0.0.1:${p}/t3`, path: 'choices[0].message.content', responseMode: 'json', fallbacks: [] };
    state.configs = [c1, c2, c3];
    state.activeConfigId = 'c1';
    Object.assign(state.settings, {
      panelWidth: 320, panelHeight: 0, srcMaxHeight: 33, panelMaxHeight: 50,
      fontSize: 16, theme: 'dark', showOriginal: true, panelSlots: 1, slotConfigs: []
    });
    await chrome.storage.local.set({ state });
  }, port);

  const page = await ctx.newPage();
  page.on('pageerror', e => errors.push(`pageerror: ${e.message}`));
  await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'load' });
  await page.waitForSelector('#request-translate-host', { state: 'attached' });
  await page.waitForTimeout(400);

  // 1. Initial single-result mode (short result)
  await triggerSelection(page);
  await page.waitForFunction(() => document.getElementById('request-translate-host')?.shadowRoot?.querySelector('.rt-slot[data-state="done"]'));
  const singleDark = await measureLayout(page);
  assert.equal(singleDark.panelW, 320);
  assert.equal(singleDark.slotCount, 1);
  assert.equal(singleDark.footHidden, true);
  assert.equal(singleDark.footH, 0);
  assert.ok(singleDark.bottomBtnGap <= 10, `Single-result bottom gap should be compact (<=10px), got ${singleDark.bottomBtnGap}`);
  assert.ok(Math.abs(singleDark.copyIconLeft - singleDark.slotTextLeft) <= 1, `copy icon (${singleDark.copyIconLeft}) vs text (${singleDark.slotTextLeft})`);
  assert.ok(Math.abs(singleDark.copyIconLeft - singleDark.srcTextLeft) <= 1, `copy icon (${singleDark.copyIconLeft}) vs src (${singleDark.srcTextLeft})`);
  assert.ok(Math.abs(singleDark.detailIconRight - singleDark.copyIconLeft) <= 1, `detail icon right (${singleDark.detailIconRight}) vs copy left (${singleDark.copyIconLeft})`);
  assert.equal(singleDark.outRightBorderOverlap, false, 'Info button hit area must stay clear of 8px scrollbar track');
  await shotPanel(page, 'single-dark-320');

  // Toggle diagnostics expand & collapse
  await page.locator('#request-translate-host .rt-slot [data-act="detail-one"]').click();
  await page.waitForFunction(() => !document.getElementById('request-translate-host').shadowRoot.querySelector('.rt-diag').hidden);
  const diagOpenMetrics = await measureLayout(page);
  assert.equal(diagOpenMetrics.diagHidden, false);
  assert.ok(Math.abs(diagOpenMetrics.diagTextLeft - diagOpenMetrics.slotTextLeft) <= 1, `diag left (${diagOpenMetrics.diagTextLeft}) vs slot text (${diagOpenMetrics.slotTextLeft})`);
  await shotPanel(page, 'single-diag-dark-320');
  await page.locator('#request-translate-host .rt-slot [data-act="detail-one"]').click();
  await page.waitForFunction(() => document.getElementById('request-translate-host').shadowRoot.querySelector('.rt-diag').hidden);
  const diagClosedMetrics = await measureLayout(page);
  assert.equal(diagClosedMetrics.panelH, singleDark.panelH, 'Panel height must return identically after closing diagnostics');

  // Toggle Show/Hide Original
  await page.locator('#request-translate-host [data-act="src"]').click();
  await page.waitForFunction(() => document.getElementById('request-translate-host').shadowRoot.querySelector('.rt-src').classList.contains('hidden'));
  const srcHiddenMetrics = await measureLayout(page);
  assert.equal(srcHiddenMetrics.srcVisible, false);
  assert.equal(srcHiddenMetrics.bottomBtnGap, singleDark.bottomBtnGap);
  await page.locator('#request-translate-host [data-act="src"]').click();
  await page.waitForFunction(() => !document.getElementById('request-translate-host').shadowRoot.querySelector('.rt-src').classList.contains('hidden'));

  // Long translation triggering internal vertical scrollbar: zero horizontal icon shift!
  longMode = true;
  await page.locator('#request-translate-host [data-act="retry-one"]').click();
  await page.waitForFunction(() => {
    const sr = document.getElementById('request-translate-host').shadowRoot;
    return sr.querySelector('.rt-slot')?.dataset.state === 'done' && sr.querySelector('.rt-out').scrollHeight > sr.querySelector('.rt-out').clientHeight;
  });
  const longScrollMetrics = await measureLayout(page);
  assert.equal(longScrollMetrics.outScrollable, true);
  assert.equal(longScrollMetrics.copyIconLeft, singleDark.copyIconLeft, 'Long scroll must not shift copy icon horizontally');
  assert.equal(longScrollMetrics.detailIconRight, singleDark.detailIconRight, 'Long scroll must not shift detail icon horizontally');
  assert.equal(longScrollMetrics.outRightBorderOverlap, false);
  await shotPanel(page, 'single-long-scroll-320');
  longMode = false;

  // 2. Multi-result mode (3 slots)
  await opt.evaluate(async () => {
    const { state } = await chrome.storage.local.get('state');
    state.settings.panelSlots = 3;
    state.settings.slotConfigs = ['c1', 'c2', 'c3'];
    await chrome.storage.local.set({ state });
  });
  await page.reload({ waitUntil: 'load' });
  await page.waitForSelector('#request-translate-host', { state: 'attached' });
  await page.waitForTimeout(350);
  await triggerSelection(page);
  await page.waitForFunction(() => document.getElementById('request-translate-host').shadowRoot.querySelectorAll('.rt-slot[data-state="done"]').length === 3);
  const multiDark = await measureLayout(page);
  assert.equal(multiDark.panelW, 320);
  assert.equal(multiDark.slotCount, 3);
  assert.equal(multiDark.footHidden, true);
  assert.equal(multiDark.bottomBtnGap, singleDark.bottomBtnGap, `Multi last slot bottom gap (${multiDark.bottomBtnGap}) must equal single (${singleDark.bottomBtnGap})`);
  assert.equal(multiDark.copyIconLeft, singleDark.copyIconLeft, 'Multi copy icon must align identically with single mode');
  assert.equal(multiDark.detailIconRight, singleDark.detailIconRight, 'Multi detail icon must align identically with single mode');
  // Verify long slot name in c2 does not overflow slot header
  const slotHeadOverflow = await page.evaluate(() => {
    const sr = document.getElementById('request-translate-host').shadowRoot;
    const h = sr.querySelector('.rt-slot[data-cid="c2"] .rt-slot-h');
    const x = sr.querySelector('.rt-slot[data-cid="c2"] .rt-slot-x');
    return { overflow: h.scrollWidth > h.clientWidth + 1, xRight: x.getBoundingClientRect().right, hRight: h.getBoundingClientRect().right };
  });
  assert.equal(slotHeadOverflow.overflow, false, `Long multi-slot name must truncate without overflowing: ${JSON.stringify(slotHeadOverflow)}`);
  await shotPanel(page, 'multi-dark-320');

  // 3. Remove slots step-by-step (3 -> 2 -> 1): NO collapsed toast & storage defaults unchanged
  await page.locator('#request-translate-host .rt-slot[data-cid="c1"] .rt-slot-x').click();
  await page.waitForFunction(() => document.getElementById('request-translate-host').shadowRoot.querySelectorAll('.rt-slot').length === 2);
  const afterDel3to2 = await measureLayout(page);
  assert.equal(afterDel3to2.msgText, '');
  assert.equal(afterDel3to2.footHidden, true);
  assert.equal(afterDel3to2.footH, 0);

  await page.locator('#request-translate-host .rt-slot[data-cid="c2"] .rt-slot-x').click();
  await page.waitForFunction(() => document.getElementById('request-translate-host').shadowRoot.querySelectorAll('.rt-slot').length === 1);
  const afterDel2to1 = await measureLayout(page);
  assert.equal(afterDel2to1.msgText, '');
  assert.equal(afterDel2to1.footHidden, true);
  assert.equal(afterDel2to1.footH, 0);
  assert.equal(afterDel2to1.bottomBtnGap, singleDark.bottomBtnGap);
  assert.equal(afterDel2to1.copyIconLeft, singleDark.copyIconLeft);
  assert.equal(afterDel2to1.detailIconRight, singleDark.detailIconRight);
  const storedAfterDel = await opt.evaluate(async () => {
    const { state } = await chrome.storage.local.get('state');
    return { panelSlots: state.settings.panelSlots, slotConfigs: state.settings.slotConfigs };
  });
  assert.deepEqual(storedAfterDel, { panelSlots: 3, slotConfigs: ['c1', 'c2', 'c3'] }, 'Removing slots in session must NOT alter saved default settings');
  await shotPanel(page, 'after-remove-to-single-320');

  // 4. Re-expand single-result back to multi-result via topbar config select
  await page.locator('#request-translate-host .rt-select-config .rt-select-button').click();
  await page.locator('#request-translate-host #rt-config-listbox [role="option"]').filter({ hasText: '配置一' }).click();
  await page.waitForFunction(() => document.getElementById('request-translate-host').shadowRoot.querySelectorAll('.rt-slot[data-state="done"]').length === 2);
  const reExpanded = await measureLayout(page);
  assert.equal(reExpanded.slotCount, 2);
  assert.equal(reExpanded.bottomBtnGap, singleDark.bottomBtnGap);

  // 5. Light theme multi & single check
  await opt.evaluate(async () => {
    const { state } = await chrome.storage.local.get('state');
    state.settings.theme = 'light';
    await chrome.storage.local.set({ state });
  });
  await page.waitForFunction(() => document.getElementById('request-translate-host').shadowRoot.querySelector('.rt-panel').dataset.rtTheme === 'light');
  await shotPanel(page, 'multi-light-320');
  await page.locator('#request-translate-host .rt-slot .rt-slot-x').first().click();
  await page.waitForFunction(() => document.getElementById('request-translate-host').shadowRoot.querySelectorAll('.rt-slot').length === 1);
  const singleLight = await measureLayout(page);
  assert.equal(singleLight.footHidden, true);
  assert.equal(singleLight.bottomBtnGap, singleDark.bottomBtnGap);
  await shotPanel(page, 'single-light-320');

  assert.deepEqual(errors, []);
  console.log('E2E_PANEL_CONSISTENCY_OK', JSON.stringify({ singleDark, multiDark, afterDel2to1, longScrollMetrics, singleLight }));
} finally {
  if (ctx) await ctx.close().catch(() => {});
  server.close();
  rmSync(profile, { recursive: true, force: true });
}
