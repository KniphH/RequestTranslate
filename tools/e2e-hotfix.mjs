import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { chromium } from 'playwright-core';

const extension = resolve('.');
const browserPath = process.env.RT_POPUP_BROWSER || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const enPack = readFileSync(resolve('i18n/en.json'), 'utf8');
const i18nIndex = readFileSync(resolve('i18n/index.json'), 'utf8');

let lastOcrSeen = '';
const server = createServer((req, res) => {
  if (req.url === '/i18n/index.json') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(i18nIndex);
    return;
  }
  if (req.url === '/i18n/en.json') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(enPack);
    return;
  }
  if (req.url?.startsWith('/page')) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><body style="min-height:1200px;margin:0;padding:40px;font:16px sans-serif"><h1>Hotfix Test Page</h1><p id="sel-target">Select this English sample sentence for floating panel sync test.</p></body></html>');
    return;
  }
  if (req.url?.startsWith('/ocr')) {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      lastOcrSeen = body;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ text: 'Real OCR Text From Image' }));
    });
    return;
  }
  if (req.url?.startsWith('/translate-long')) {
    const lines = Array.from({ length: 40 }, (_, i) => `第 ${i + 1} 行长译文内容，用于验证悬浮窗在浏览器视口内的最大高度约束与内部滚动行为。`).join('\n');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ translation: lines }));
    return;
  }
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ translation: '真实图像翻译结果' }));
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const port = server.address().port;

let browser;
try {
  browser = await chromium.launchPersistentContext(mkdtempSync(tmpdir() + '/rt-hotfix-'), {
    executablePath: browserPath,
    headless: false,
    viewport: null,
    permissions: ['clipboard-read', 'clipboard-write'],
    args: [
      `--disable-extensions-except=${extension}`,
      `--load-extension=${extension}`,
      '--no-first-run',
      '--no-default-browser-check'
    ]
  });

  const errors = [];
  let worker = browser.serviceWorkers()[0] || await browser.waitForEvent('serviceworker');
  const baseUrl = worker.url().replace(/[^/]+$/, '');

  const opt1 = browser.pages()[0];
  opt1.on('pageerror', e => errors.push('opt1: ' + e.message));
  await opt1.goto(baseUrl + 'options.html');
  await opt1.locator('#cfg-list .cfg-item').first().waitFor();

  await opt1.evaluate(async (p) => {
    const { loadState, saveState } = await import(chrome.runtime.getURL('lib/store.js'));
    const state = await loadState();
    state.activeConfigId = 'hotfix-cfg';
    state.configs = [{
      id: 'hotfix-cfg',
      name: 'Hotfix Translate',
      request: `GET http://127.0.0.1:${p}/translate`,
      path: 'translation',
      responseMode: 'json'
    }];
    state.ocr = {
      disabled: false,
      activeId: 'hotfix-ocr',
      providers: [{
        id: 'hotfix-ocr',
        name: 'HotfixOCR',
        request: `POST http://127.0.0.1:${p}/ocr\nContent-Type: application/json\n\n{"img":"{{image}}"}`,
        path: 'text',
        responseMode: 'json'
      }]
    };
    state.settings.targetLang = 'JA';
    await saveState(state);
    await chrome.storage.local.remove('rt_i18n');
  }, port);
  await opt1.reload();
  await opt1.locator('#cfg-list .cfg-item').first().waitFor();

  // --- 1. Options Top App Bar Tooltip Unification & Dropdown Guard ---
  await opt1.evaluate((p) => { window.RTI18n.setBaseUrl(`http://127.0.0.1:${p}/`); }, port);
  const topTipAudit = await opt1.evaluate(async () => {
    const ids = ['theme-toggle', 'palette-toggle', 'ui-lang-toggle'];
    const github = document.querySelector('.top .end .github-link');
    const btns = [github, ...ids.map(id => document.getElementById(id))];
    const info = [];
    for (const btn of btns) {
      const tip = btn?.closest('mdui-tooltip');
      if (tip) {
        tip.open = true;
        await tip.updateComplete;
        await new Promise(r => setTimeout(r, 40));
      }
      const popup = tip?.shadowRoot?.querySelector('.popup');
      const content = tip?.shadowRoot?.querySelector('.content');
      const r = popup ? popup.getBoundingClientRect() : null;
      const cs = content ? getComputedStyle(content) : null;
      const lh = cs ? (parseFloat(cs.lineHeight) || 16) : 16;
      info.push({
        id: btn?.id || 'github',
        hasTooltip: Boolean(tip),
        placement: tip?.getAttribute('placement'),
        content: tip?.content,
        nativeTitle: btn?.getAttribute('title'),
        ariaLabel: btn?.getAttribute('aria-label'),
        singleLine: r ? r.height <= lh + 14 : false,
        whiteSpace: cs?.whiteSpace
      });
      if (tip) {
        tip.open = false;
        await tip.updateComplete;
      }
    }
    return info;
  });
  assert.equal(topTipAudit.length, 4);
  for (const item of topTipAudit) {
    assert.equal(item.hasTooltip, true, `${item.id} must use mdui-tooltip`);
    assert.equal(item.placement, 'bottom', `${item.id} placement`);
    assert.equal(item.nativeTitle, null, `${item.id} must not retain native title`);
    assert(item.ariaLabel && item.content === item.ariaLabel, `${item.id} tooltip/aria mismatch`);
    assert.equal(item.singleLine, true, `${item.id} tooltip wrapped`);
    assert.equal(item.whiteSpace, 'nowrap', `${item.id} tooltip nowrap`);
  }

  for (const [btnSel, dropSel] of [['#palette-toggle', '#palette-dropdown'], ['#ui-lang-toggle', '#ui-lang-dropdown']]) {
    await opt1.evaluate((bSel) => {
      const tip = document.querySelector(bSel)?.closest('mdui-tooltip');
      if (tip) tip.open = true;
    }, btnSel);
    await opt1.locator(btnSel).click();
    await opt1.waitForFunction(sel => {
      const dd = document.querySelector(sel);
      const tip = dd?.querySelector('mdui-tooltip');
      return dd?.open === true && tip?.disabled === true && tip?.open === false;
    }, dropSel);
    await opt1.keyboard.press('Escape');
    await opt1.waitForFunction(sel => {
      const dd = document.querySelector(sel);
      const tip = dd?.querySelector('mdui-tooltip');
      return dd?.open === false && tip?.disabled === false;
    }, dropSel);
  }

  // --- 2. Bidirectional zh_CN <-> en Live Cross-Page Sync ---
  const opt2 = await browser.newPage();
  opt2.on('pageerror', e => errors.push('opt2: ' + e.message));
  await opt2.goto(baseUrl + 'options.html');
  await opt2.locator('#cfg-list .cfg-item').first().waitFor();
  await opt2.locator('#tab-settings').click();
  await opt2.locator('#settings-categories .settings-entry').first().waitFor();

  const pop = await browser.newPage();
  pop.on('pageerror', e => errors.push('pop: ' + e.message));
  await pop.setViewportSize({ width: 400, height: 600 });
  await pop.goto(baseUrl + 'popup.html');
  await pop.locator('#sel mdui-menu-item').first().waitFor({ state: 'attached' });
  await pop.evaluate(() => {
    const f = document.getElementById('txt');
    f.value = 'Keep popup draft intact';
    f.dispatchEvent(new Event('input', { bubbles: true }));
  });

  const web = await browser.newPage();
  web.on('pageerror', e => errors.push('web: ' + e.message));
  await web.goto(`http://127.0.0.1:${port}/page`);
  await web.evaluate(() => {
    const p = document.getElementById('sel-target');
    const r = document.createRange();
    r.selectNodeContents(p);
    const s = window.getSelection();
    s.removeAllRanges();
    s.addRange(r);
  });
  await web.mouse.up();
  await web.waitForFunction(() => Boolean(document.getElementById('request-translate-host')?.shadowRoot?.querySelector('.rt-trigger.show')));
  await web.evaluate(() => document.getElementById('request-translate-host').shadowRoot.querySelector('.rt-trigger').click());
  await web.waitForFunction(() => {
    const h = document.getElementById('request-translate-host');
    return Boolean(h?.shadowRoot?.querySelector('.rt-panel.show') && h.shadowRoot.textContent.includes('真实图像翻译结果'));
  });

  // Prepare opt1 dirty draft + open collapse before switching language via UI
  await opt1.bringToFront();
  await opt1.evaluate((p) => {
    window.RTI18n.setBaseUrl(`http://127.0.0.1:${p}/`);
    document.getElementById('test-text').value = 'Unsaved test draft';
    document.querySelector('#panel-configs .preview-collapse .collapse-trigger').click();
  }, port);

  await opt1.locator('#ui-lang-toggle').click();
  await opt1.locator('#s-ui-lang mdui-menu-item[value="en"]').waitFor({ timeout: 5000 });
  await opt1.locator('#s-ui-lang mdui-menu-item[value="en"]').click();

  await opt1.waitForFunction(() => document.getElementById('tab-configs')?.textContent?.includes('Config'));
  const opt1En = await opt1.evaluate(() => ({
    tabConfigs: document.getElementById('tab-configs').textContent.trim(),
    btnTest: document.getElementById('btn-test').textContent.trim(),
    testText: document.getElementById('test-text').value,
    previewOpen: document.querySelector('#panel-configs .preview-collapse').value,
    paletteTip: document.getElementById('palette-toggle').closest('mdui-tooltip').content,
    targetLang: document.documentElement.lang
  }));
  assert.equal(opt1En.tabConfigs, 'Config');
  assert.equal(opt1En.btnTest, 'Send');
  assert.equal(opt1En.testText, 'Unsaved test draft');
  assert.equal(opt1En.previewOpen, 'open');
  assert.equal(opt1En.paletteTip, 'Color palette');
  assert.equal(opt1En.targetLang, 'en');

  await opt2.waitForFunction(() => document.getElementById('tab-settings')?.textContent?.includes('Settings'));
  const opt2DesktopCat = await opt2.evaluate(() => document.querySelector('#settings-categories .settings-entry-title')?.textContent?.trim());
  assert.ok(opt2DesktopCat && !/[\u4e00-\u9fff]/.test(opt2DesktopCat), `opt2 settings category still Chinese: ${opt2DesktopCat}`);
  await opt2.setViewportSize({ width: 390, height: 844 });
  await opt2.waitForFunction(() => document.querySelector('#mobile-nav [data-tab="settings"]')?.textContent?.trim() === 'Settings');
  await opt2.setViewportSize({ width: 1024, height: 760 });

  await pop.waitForFunction(() => document.getElementById('tab-text')?.textContent?.includes('Text translation'));
  const popEn = await pop.evaluate(() => ({
    tab: document.getElementById('tab-text').textContent.trim(),
    fileTip: document.getElementById('btn-file-translate').closest('mdui-tooltip').content,
    clipLabel: document.getElementById('btn-ocr-clipboard').textContent.trim(),
    shotTip: document.getElementById('btn-shot-translate').closest('mdui-tooltip').content,
    settingsTip: document.getElementById('link-options').closest('mdui-tooltip').content,
    goLabel: document.getElementById('go-label').textContent.trim(),
    txtVal: document.getElementById('txt').value,
    langVal: document.getElementById('lang').value
  }));
  assert.equal(popEn.tab, 'Text translation');
  assert.equal(popEn.fileTip, 'File translation');
  assert.equal(popEn.clipLabel, 'Translate clipboard image');
  assert.equal(popEn.shotTip, 'Region translation');
  assert.equal(popEn.settingsTip, 'Open full settings');
  assert.equal(popEn.goLabel, 'Translate');
  assert.equal(popEn.txtVal, 'Keep popup draft intact');
  assert.equal(popEn.langVal, 'JA');

  await web.waitForFunction(() => {
    const sr = document.getElementById('request-translate-host')?.shadowRoot;
    return sr?.querySelector('[data-act="close"]')?.title === 'Close (Esc)';
  });
  const webEn = await web.evaluate(() => {
    const sr = document.getElementById('request-translate-host').shadowRoot;
    return {
      closeTitle: sr.querySelector('[data-act="close"]').title,
      moreTitle: sr.querySelector('.rt-slot [data-act="detail-one"]').title,
      diagText: sr.querySelector('.rt-diag').textContent,
      bodyText: sr.querySelector('.rt-out').textContent,
      langVal: sr.querySelector('.rt-lang').value
    };
  });
  assert.equal(webEn.closeTitle, 'Close (Esc)');
  assert.equal(webEn.moreTitle, 'Details');
  assert.match(webEn.diagText, /First token.*Total.*Response format/);
  assert.match(webEn.bodyText, /真实图像翻译结果/);
  assert.equal(webEn.langVal, 'JA');

  // Switch back en -> zh_CN cleanly
  await opt1.locator('#ui-lang-toggle').click();
  await opt1.locator('#s-ui-lang mdui-menu-item[value="__builtin__"]').click();
  await opt1.waitForFunction(() => document.getElementById('tab-configs')?.textContent?.includes('配置'));
  await opt2.waitForFunction(() => document.getElementById('tab-settings')?.textContent?.includes('设置'));
  await pop.waitForFunction(() => document.getElementById('tab-text')?.textContent?.includes('文本翻译'));
  await web.waitForFunction(() => {
    const sr = document.getElementById('request-translate-host')?.shadowRoot;
    return sr?.querySelector('[data-act="close"]')?.title?.includes('关闭');
  });
  assert.equal(await opt1.evaluate(() => document.getElementById('test-text').value), 'Unsaved test draft');
  assert.equal(await pop.evaluate(() => document.getElementById('txt').value), 'Keep popup draft intact');
  assert.equal(await web.evaluate(() => document.getElementById('request-translate-host').shadowRoot.querySelector('.rt-lang').value), 'JA');

  await opt2.close();
  await pop.close();

  // --- 3. Real Clipboard PNG Image & Empty Clipboard via Native Toolbar Popup on Pre-Reload Tab & GitHub ---
  // Keep `web` open, reload extension runtime, then invoke Popup on the ALREADY OPEN `web` tab WITHOUT refreshing it!
  await worker.evaluate(() => setTimeout(() => chrome.runtime.reload(), 0));
  worker = await browser.waitForEvent('serviceworker');

  const cdp = await browser.newCDPSession(web);
  async function triggerNativePopupAction(btnSelector) {
    await web.bringToFront();
    const before = new Set((await cdp.send('Target.getTargets', { filter: [{}] })).targetInfos.map(t => t.targetId));
    await worker.evaluate(() => chrome.action.openPopup());
    const { targetInfos } = await cdp.send('Target.getTargets', { filter: [{}] });
    const t = targetInfos.find(i => !before.has(i.targetId) && i.type === 'page' && i.url.endsWith('popup.html'))
      || targetInfos.find(i => i.type === 'page' && i.url.endsWith('popup.html'));
    assert(t, 'Native popup target not found');
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId: t.targetId, flatten: false });
    const evalPop = async (expr) => {
      const mid = Math.floor(Math.random() * 1e9);
      const wait = new Promise((res, rej) => {
        const timer = setTimeout(() => rej(new Error('evalPop timeout')), 8000);
        const onMsg = ev => {
          if (ev.sessionId !== sessionId) return;
          const d = JSON.parse(ev.message);
          if (d.id !== mid) return;
          cdp.off('Target.receivedMessageFromTarget', onMsg);
          clearTimeout(timer);
          d.error ? rej(new Error(d.error.message)) : res(d.result);
        };
        cdp.on('Target.receivedMessageFromTarget', onMsg);
      });
      await cdp.send('Target.sendMessageToTarget', { sessionId, message: JSON.stringify({ id: mid, method: 'Runtime.evaluate', params: { expression: expr, returnByValue: true, awaitPromise: true, userGesture: true } }) });
      const r = await wait;
      assert(!r.exceptionDetails, r.exceptionDetails?.exception?.description);
      return r.result.value;
    };
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      if (await evalPop(`Boolean(document.querySelector(${JSON.stringify(btnSelector)}))`)) break;
      await new Promise(r => setTimeout(r, 25));
    }
    await evalPop(`document.querySelector(${JSON.stringify(btnSelector)}).click()`);
    const closeDeadline = Date.now() + 6000;
    while (Date.now() < closeDeadline) {
      const infos = (await cdp.send('Target.getTargets', { filter: [{}] })).targetInfos;
      if (!infos.some(i => i.targetId === t.targetId)) return true;
      await new Promise(r => setTimeout(r, 30));
    }
    return false;
  }

  // 3a. Pre-reload already-open `web` tab MUST recover cleanly via on-demand injection and mount [data-rt-shot]!
  const closedOnPreReload = await triggerNativePopupAction('#btn-shot-translate');
  assert.equal(closedOnPreReload, true, 'Popup should close cleanly after on-demand injection on pre-reload tab');
  await web.locator('[data-rt-shot]').waitFor({ timeout: 5000 });
  await web.mouse.move(40, 30);
  await web.mouse.down();
  await web.mouse.move(220, 140, { steps: 4 });
  await web.mouse.up();
  await web.locator('[data-rt-shot]').waitFor({ state: 'detached' });
  await web.waitForFunction(() => {
    const sr = document.getElementById('request-translate-host')?.shadowRoot;
    return Boolean(sr?.querySelector('.rt-panel.show') && sr.textContent.includes('Real OCR Text From Image') && sr.textContent.includes('真实图像翻译结果'));
  }, { timeout: 8000 });
  assert.match(lastOcrSeen, /"img":"data:image\/png;base64,/);

  // 3b. Real HTTPS website (https://github.com/ayyyyano) with omitted Tab.url (On-click / no "tabs" perm) + shot + clipboard PNG + empty clipboard!
  const gh = await browser.newPage();
  gh.on('pageerror', e => errors.push('gh: ' + e.message));
  await gh.goto('https://github.com/ayyyyano', { waitUntil: 'domcontentloaded', timeout: 20000 });
  await gh.waitForTimeout(800);

  // Simulate Chromium omitting Tab.url (exact Edge "On click" / restricted-tab-url condition):
  // both shot and clipboard shortcuts must still work via activeTab instead of pre-failing!
  await worker.evaluate(() => {
    const origGet = chrome.tabs.get.bind(chrome.tabs);
    chrome.tabs.get = async (id) => {
      const t = await origGet(id);
      return { ...t, url: undefined, pendingUrl: undefined };
    };
  });
  const cdpGh = await browser.newCDPSession(gh);
  async function runGhPopup(btnSel) {
    await gh.bringToFront();
    const before = new Set((await cdpGh.send('Target.getTargets', { filter: [{}] })).targetInfos.map(t => t.targetId));
    await worker.evaluate(() => chrome.action.openPopup());
    const { targetInfos } = await cdpGh.send('Target.getTargets', { filter: [{}] });
    const t = targetInfos.find(i => !before.has(i.targetId) && i.type === 'page' && i.url.endsWith('popup.html'))
      || targetInfos.find(i => i.type === 'page' && i.url.endsWith('popup.html'));
    assert(t, 'GitHub popup target not found');
    const { sessionId } = await cdpGh.send('Target.attachToTarget', { targetId: t.targetId, flatten: false });
    const evalGhPop = async (expr) => {
      const mid = Math.floor(Math.random() * 1e9);
      const wait = new Promise((res, rej) => {
        const timer = setTimeout(() => rej(new Error('gh eval timeout')), 8000);
        const onMsg = ev => {
          if (ev.sessionId !== sessionId) return;
          const d = JSON.parse(ev.message);
          if (d.id !== mid) return;
          cdpGh.off('Target.receivedMessageFromTarget', onMsg);
          clearTimeout(timer);
          d.error ? rej(new Error(d.error.message)) : res(d.result);
        };
        cdpGh.on('Target.receivedMessageFromTarget', onMsg);
      });
      await cdpGh.send('Target.sendMessageToTarget', { sessionId, message: JSON.stringify({ id: mid, method: 'Runtime.evaluate', params: { expression: expr, returnByValue: true, awaitPromise: true, userGesture: true } }) });
      return (await wait).result.value;
    };
    while (!(await evalGhPop(`Boolean(document.querySelector(${JSON.stringify(btnSel)}))`))) {
      await new Promise(r => setTimeout(r, 25));
    }
    if (btnSel === '#btn-ocr-clipboard') await evalGhPop("document.querySelector('#btn-file-translate').click()");
    await evalGhPop(`HTMLElement.prototype.click.call(document.querySelector(${JSON.stringify(btnSel)}))`);
    const dl = Date.now() + 5000;
    while (Date.now() < dl) {
      if (!(await cdpGh.send('Target.getTargets', { filter: [{}] })).targetInfos.some(i => i.targetId === t.targetId)) return true;
      await new Promise(r => setTimeout(r, 30));
    }
    return false;
  }

  lastOcrSeen = '';
  assert.equal(await runGhPopup('#btn-shot-translate'), true, 'GitHub shot translate with omitted Tab.url must hand off and close popup');
  await gh.locator('[data-rt-shot]').waitFor({ timeout: 5000 });
  await gh.mouse.move(40, 30);
  await gh.mouse.down();
  await gh.mouse.move(260, 160, { steps: 5 });
  await gh.mouse.up();
  await gh.locator('[data-rt-shot]').waitFor({ state: 'detached' });
  await gh.waitForFunction(() => {
    const sr = document.getElementById('request-translate-host')?.shadowRoot;
    return Boolean(sr?.querySelector('.rt-panel.show') && sr.textContent.includes('Real OCR Text From Image') && sr.textContent.includes('真实图像翻译结果'));
  }, { timeout: 8000 });
  assert.match(lastOcrSeen, /"img":"data:image\/png;base64,/);
  await gh.evaluate(() => document.getElementById('request-translate-host')?.shadowRoot?.querySelector('[data-act="close"]')?.click());

  // Write real canvas-encoded PNG blob to system clipboard from focused web context
  await web.bringToFront();
  await web.evaluate(async () => {
    const c = document.createElement('canvas');
    c.width = 48;
    c.height = 24;
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#6750A4';
    ctx.fillRect(0, 0, 48, 24);
    const blob = await new Promise(resolveBlob => c.toBlob(resolveBlob, 'image/png'));
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
  });
  lastOcrSeen = '';
  assert.equal(await runGhPopup('#btn-ocr-clipboard'), true, 'GitHub clipboard OCR with omitted Tab.url must hand off and close popup');

  await gh.waitForFunction(() => {
    const sr = document.getElementById('request-translate-host')?.shadowRoot;
    return Boolean(sr?.querySelector('.rt-panel.show') && sr.textContent.includes('Real OCR Text From Image') && sr.textContent.includes('真实图像翻译结果'));
  }, { timeout: 8000 });
  assert.match(lastOcrSeen, /"img":"data:image\/png;base64,/);

  // Overwrite clipboard with plain text (no image) -> must accurately report no-image!
  await web.bringToFront();
  await web.evaluate(() => navigator.clipboard.writeText('plain text not an image'));
  await gh.bringToFront();
  await gh.evaluate(() => document.getElementById('request-translate-host')?.shadowRoot?.querySelector('[data-act="close"]')?.click());
  await (async () => {
    const before = new Set((await cdpGh.send('Target.getTargets', { filter: [{}] })).targetInfos.map(t => t.targetId));
    await worker.evaluate(() => chrome.action.openPopup());
    const { targetInfos } = await cdpGh.send('Target.getTargets', { filter: [{}] });
    const t = targetInfos.find(i => !before.has(i.targetId) && i.type === 'page' && i.url.endsWith('popup.html'))
      || targetInfos.find(i => i.type === 'page' && i.url.endsWith('popup.html'));
    const { sessionId } = await cdpGh.send('Target.attachToTarget', { targetId: t.targetId, flatten: false });
    const evalGhPop = async (expr) => {
      const mid = Math.floor(Math.random() * 1e9);
      const wait = new Promise((res) => {
        const onMsg = ev => {
          if (ev.sessionId !== sessionId) return;
          const d = JSON.parse(ev.message);
          if (d.id === mid) { cdpGh.off('Target.receivedMessageFromTarget', onMsg); res(d.result); }
        };
        cdpGh.on('Target.receivedMessageFromTarget', onMsg);
      });
      await cdpGh.send('Target.sendMessageToTarget', { sessionId, message: JSON.stringify({ id: mid, method: 'Runtime.evaluate', params: { expression: expr, returnByValue: true, awaitPromise: true, userGesture: true } }) });
      return (await wait).result.value;
    };
    while (!(await evalGhPop("Boolean(document.querySelector('#btn-ocr-clipboard'))"))) await new Promise(r => setTimeout(r, 25));
    await evalGhPop("document.querySelector('#btn-file-translate').click()");
    await evalGhPop("HTMLElement.prototype.click.call(document.querySelector('#btn-ocr-clipboard'))");
    const dl = Date.now() + 5000;
    while (Date.now() < dl) {
      if (!(await cdpGh.send('Target.getTargets', { filter: [{}] })).targetInfos.some(i => i.targetId === t.targetId)) break;
      await new Promise(r => setTimeout(r, 30));
    }
  })();
  await gh.waitForFunction(() => {
    const sr = document.getElementById('request-translate-host')?.shadowRoot;
    return Boolean(sr?.querySelector('.rt-panel.show') && sr.textContent.includes('剪切板里没有图片'));
  }, { timeout: 8000 });

  // Undefined response fallback: must retry once, NOT claim restricted page, and always populate #diagnostic
  const noRespDiag = await (async () => {
    const before = new Set((await cdpGh.send('Target.getTargets', { filter: [{}] })).targetInfos.map(t => t.targetId));
    await worker.evaluate(() => chrome.action.openPopup());
    const { targetInfos } = await cdpGh.send('Target.getTargets', { filter: [{}] });
    const t = targetInfos.find(i => !before.has(i.targetId) && i.type === 'page' && i.url.endsWith('popup.html'))
      || targetInfos.find(i => i.type === 'page' && i.url.endsWith('popup.html'));
    const { sessionId } = await cdpGh.send('Target.attachToTarget', { targetId: t.targetId, flatten: false });
    const evalPop = async (expr) => {
      const mid = Math.floor(Math.random() * 1e9);
      const wait = new Promise((res) => {
        const onMsg = ev => {
          if (ev.sessionId !== sessionId) return;
          const d = JSON.parse(ev.message);
          if (d.id === mid) { cdpGh.off('Target.receivedMessageFromTarget', onMsg); res(d.result); }
        };
        cdpGh.on('Target.receivedMessageFromTarget', onMsg);
      });
      await cdpGh.send('Target.sendMessageToTarget', { sessionId, message: JSON.stringify({ id: mid, method: 'Runtime.evaluate', params: { expression: expr, returnByValue: true, awaitPromise: true, userGesture: true } }) });
      return (await wait).result.value;
    };
    while (!(await evalPop("Boolean(document.querySelector('#btn-shot-translate'))"))) await new Promise(r => setTimeout(r, 25));
    await evalPop(`(() => {
      window.__sendCalls = 0;
      chrome.runtime.sendMessage = async () => { window.__sendCalls += 1; return undefined; };
    })()`);
    await evalPop("document.querySelector('#btn-shot-translate').click()");
    const dl = Date.now() + 3000;
    while (Date.now() < dl) {
      const visible = await evalPop("!document.querySelector('#failure').hidden");
      if (visible) break;
      await new Promise(r => setTimeout(r, 30));
    }
    return evalPop(`({
      calls: window.__sendCalls,
      failureHidden: document.querySelector('#failure').hidden,
      errorMsg: document.querySelector('#error-message').textContent,
      diagHidden: document.querySelector('#diagnostic').hidden,
      diagText: document.querySelector('#diagnostic-text').textContent
    })`);
  })();
  assert.equal(noRespDiag.calls, 2, 'Popup must retry sendMessage once when response is undefined');
  assert.equal(noRespDiag.failureHidden, false);
  assert.ok(!noRespDiag.errorMsg.includes('浏览器内部页或受限页面'), 'Undefined response must NOT blame restricted page: ' + noRespDiag.errorMsg);
  assert.equal(noRespDiag.diagHidden, false, 'Diagnostic collapse must remain visible when sendMessage returns undefined');
  assert.match(noRespDiag.diagText, /res=undefined/);

  // Floating panel maxHeight must dynamically track actual browser viewport (normal, long + diag, no-max-h, fixed-h, resize)
  const opt3 = await browser.newPage();
  opt3.on('pageerror', e => errors.push('opt3: ' + e.message));
  await opt3.goto(baseUrl + 'options.html');
  await opt3.locator('#cfg-list .cfg-item').first().waitFor();

  const vpPage = await browser.newPage();
  vpPage.on('pageerror', e => errors.push('vpPage: ' + e.message));
  await opt3.evaluate(async (p) => {
    const { loadState, saveState } = await import(chrome.runtime.getURL('lib/store.js'));
    const st = await loadState();
    st.configs = [{
      id: 'hotfix-cfg',
      name: 'Hotfix Long',
      request: `GET http://127.0.0.1:${p}/translate-long`,
      path: 'translation',
      responseMode: 'json'
    }];
    st.settings.panelMaxHeight = 0; // unlimited result maxHeight + expanded diag must still never overflow viewport!
    st.settings.panelHeight = 0;
    st.settings.showOriginal = true;
    await saveState(st);
  }, port);
  const vpCdp = await vpPage.context().newCDPSession(vpPage);
  await vpPage.goto(`http://127.0.0.1:${port}/page`);
  await vpPage.bringToFront();
  await vpPage.locator('#sel-target').waitFor();
  await vpCdp.send('Emulation.setDeviceMetricsOverride', { width: 1100, height: 640, deviceScaleFactor: 1, mobile: false });
  await vpPage.waitForTimeout(150);

  // Select text via mouse drag to trigger translation + long output + expanded .rt-diag
  await vpPage.evaluate(() => {
    const p = document.getElementById('sel-target');
    const r = document.createRange();
    r.selectNodeContents(p);
    const s = window.getSelection();
    s.removeAllRanges();
    s.addRange(r);
  });
  await vpPage.mouse.up();
  await vpPage.waitForFunction(() => Boolean(document.getElementById('request-translate-host')?.shadowRoot?.querySelector('.rt-trigger.show')), { timeout: 5000 });
  await vpPage.evaluate(() => document.getElementById('request-translate-host').shadowRoot.querySelector('.rt-trigger').click());
  await vpPage.waitForFunction(() => {
    const sr = document.getElementById('request-translate-host')?.shadowRoot;
    const detail = sr?.querySelector('.rt-slot [data-act="detail-one"]');
    return Boolean(sr?.querySelector('.rt-panel.show') && sr.textContent.includes('第 40 行') && detail && !detail.disabled);
  }, { timeout: 8000 });
  await vpPage.evaluate(() => document.getElementById('request-translate-host').shadowRoot.querySelector('.rt-slot [data-act="detail-one"]').click());
  await vpPage.waitForTimeout(120);

  const measurePanel = () => vpPage.evaluate(() => {
    const sr = document.getElementById('request-translate-host').shadowRoot;
    const p = sr.querySelector('.rt-panel');
    const head = sr.querySelector('.rt-head');
    const foot = sr.querySelector('.rt-foot');
    const acts = sr.querySelector('.rt-slot .rt-acts');
    const out = sr.querySelector('.rt-out');
    const diag = sr.querySelector('.rt-diag');
    const pr = p.getBoundingClientRect();
    return {
      vh: window.innerHeight,
      maxHeight: p.style.maxHeight,
      panelTop: Math.round(pr.top),
      panelBottom: Math.round(pr.bottom),
      panelHeight: Math.round(pr.height),
      headH: Math.round(head.getBoundingClientRect().height),
      footHidden: foot.hidden,
      actsH: Math.round(acts.getBoundingClientRect().height),
      outClientH: out.clientHeight,
      outScrollH: out.scrollHeight,
      outMaxH: getComputedStyle(out).maxHeight,
      diagHidden: diag.hidden,
      inlineDiag: diag.parentElement.matches('.rt-slot') && out.contains(diag),
      diagOverflow: getComputedStyle(diag).overflowY
    };
  });

  const m640 = await measurePanel();
  assert.equal(m640.outMaxH, 'none', 'panelMaxHeight=0 must still keep .rt-out max-height none');
  assert.ok(m640.panelTop >= 11, `panelTop (${m640.panelTop}) must respect EDGE at 640px height`);
  assert.ok(m640.panelBottom <= m640.vh - 11, `panelBottom (${m640.panelBottom}) overflowed viewport (${m640.vh}): ${JSON.stringify(m640)}`);
  assert.ok(!m640.diagHidden && m640.inlineDiag && m640.diagOverflow === 'visible', 'Expanded details must scroll with their result');
  assert.ok(m640.headH >= 32 && m640.actsH >= 28 && m640.footHidden === true, 'Header/slot actions must not be squished and empty foot stays hidden');
  assert.ok(m640.outScrollH > m640.outClientH, 'Overflowing translation must scroll inside .rt-out');

  // Shrink viewport height dynamically while panel is open -> panel maxHeight & position adapt immediately!
  await vpCdp.send('Emulation.setDeviceMetricsOverride', { width: 1100, height: 420, deviceScaleFactor: 1, mobile: false });
  await vpPage.waitForTimeout(150);
  const m420 = await measurePanel();
  assert.ok(m420.panelTop >= 11 && m420.panelBottom <= 420 - 11, `At 420px height panel must re-clamp: ${JSON.stringify(m420)}`);
  assert.ok(m420.panelHeight < m640.panelHeight - 100, `Panel height must shrink dynamically (${m640.panelHeight} -> ${m420.panelHeight})`);

  // Switch to fixed-h = 700 on a 420px tall window -> fixed-h must cap to viewport, then expand to 700 when window grows to 900px!
  await opt3.evaluate(async () => {
    const { loadState, saveState } = await import(chrome.runtime.getURL('lib/store.js'));
    const st = await loadState();
    st.settings.panelHeight = 700;
    await saveState(st);
  });
  await vpPage.waitForTimeout(200);
  const mFixed420 = await measurePanel();
  assert.ok(mFixed420.panelBottom <= 420 - 11, `fixed-h=700 on 420px viewport must stay inside viewport: ${JSON.stringify(mFixed420)}`);
  await vpCdp.send('Emulation.setDeviceMetricsOverride', { width: 1100, height: 900, deviceScaleFactor: 1, mobile: false });
  await vpPage.waitForTimeout(150);
  const mFixed900 = await measurePanel();
  assert.ok(mFixed900.panelHeight >= 680 && mFixed900.panelHeight <= 702 && mFixed900.panelBottom <= 900 - 11,
    `fixed-h=700 must restore on 900px viewport: ${JSON.stringify(mFixed900)}`);
  await vpCdp.send('Emulation.clearDeviceMetricsOverride');
  await vpPage.close();

  // Select caret/cursor/keyboard semantics (Options + Popup) & English Popup label/menu leftward expansion
  await opt3.bringToFront();
  const optSelectAudit = await opt3.evaluate(() => {
    const selects = [...document.querySelectorAll('mdui-select')];
    const items = selects.map((s) => {
      const tf = s.shadowRoot?.querySelector('mdui-text-field');
      const input = tf?.shadowRoot?.querySelector('input');
      const cs = input ? getComputedStyle(input) : null;
      return {
        id: s.id || s.className || s.dataset.requestField || 'select',
        caretColor: cs?.caretColor,
        cursor: cs?.cursor,
        userSelect: cs?.userSelect,
        disabled: s.disabled
      };
    });
    const textField = document.querySelector('mdui-text-field:not([readonly])');
    const tfInput = textField?.shadowRoot?.querySelector('input, textarea');
    const tfCs = tfInput ? getComputedStyle(tfInput) : null;
    return {
      selectCount: items.length,
      items,
      tfCaret: tfCs?.caretColor,
      tfCursor: tfCs?.cursor
    };
  });
  assert.ok(optSelectAudit.selectCount >= 3, 'Options page must have MDUI selects');
  for (const item of optSelectAudit.items) {
    assert.equal(item.caretColor, 'rgba(0, 0, 0, 0)', `Options select (${item.id}) caretColor must be transparent`);
    if (!item.disabled) assert.equal(item.cursor, 'pointer', `Options select (${item.id}) cursor must be pointer`);
  }
  assert.notEqual(optSelectAudit.tfCaret, 'rgba(0, 0, 0, 0)', 'Options editable text field must preserve caret');

  // Switch i18n pack to English via real Options UI control (updates both rt_i18n and targetNames)
  await opt3.evaluate((p) => {
    window.RTI18n.setBaseUrl(`http://127.0.0.1:${p}/`);
  }, port);
  await opt3.locator('#ui-lang-toggle').click();
  await opt3.locator('#s-ui-lang mdui-menu-item[value="en"]').waitFor({ timeout: 5000 });
  await opt3.locator('#s-ui-lang mdui-menu-item[value="en"]').click();
  await opt3.waitForFunction(() => document.getElementById('tab-configs')?.textContent?.includes('Config'), { timeout: 5000 });

  const pop3 = await browser.newPage();
  pop3.on('pageerror', e => errors.push('pop3: ' + e.message));
  await pop3.setViewportSize({ width: 400, height: 600 });
  await pop3.goto(baseUrl + 'popup.html');
  await pop3.waitForFunction(() => document.querySelector('#lang')?.getAttribute('label') === 'Target language' && document.querySelector('#lang')?.textContent?.includes('Simplified Chinese'), { timeout: 5000 });
  await pop3.waitForTimeout(100);

  const popSelectAudit = await pop3.evaluate(async () => {
    const sel = document.querySelector('#sel');
    const lang = document.querySelector('#lang');
    const txt = document.querySelector('#txt');
    const inspectSelect = (s) => {
      const tf = s.shadowRoot?.querySelector('mdui-text-field');
      const input = tf?.shadowRoot?.querySelector('input');
      const label = tf?.shadowRoot?.querySelector('.label');
      const cs = input ? getComputedStyle(input) : null;
      return {
        labelText: label?.textContent?.trim(),
        labelRectW: Math.round(label?.getBoundingClientRect().width || 0),
        labelScrollW: label?.scrollWidth || 0,
        labelClientW: label?.clientWidth || 0,
        caretColor: cs?.caretColor,
        cursor: cs?.cursor,
        userSelect: cs?.userSelect,
        rect: s.getBoundingClientRect().toJSON()
      };
    };
    const txtArea = txt.shadowRoot?.querySelector('textarea');
    const txtCs = getComputedStyle(txtArea);

    // Keyboard navigation & focus retention check on #lang
    lang.focus();
    await new Promise((r) => setTimeout(r, 40));
    const focusedTag = document.activeElement?.id;

    // Open #lang menu via click and measure menu bounds & option truncation
    lang.shadowRoot.querySelector('mdui-text-field').click();
    await new Promise((r) => setTimeout(r, 320));
    const dropdown = lang.shadowRoot.querySelector('mdui-dropdown');
    const menu = lang.shadowRoot.querySelector('[part="menu"]');
    const menuRect = menu.getBoundingClientRect().toJSON();
    const itemAudit = [...lang.querySelectorAll('mdui-menu-item')].map((mi) => {
      const lbl = mi.shadowRoot?.querySelector('.label');
      return {
        text: mi.textContent.trim(),
        scrollW: lbl?.scrollWidth || 0,
        clientW: lbl?.clientWidth || 0
      };
    });
    // Close via Escape and wait for close transition to settle cleanly
    await new Promise((resolve) => {
      dropdown.addEventListener('closed', resolve, { once: true });
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      setTimeout(resolve, 400);
    });

    return {
      vw: window.innerWidth,
      sel: inspectSelect(sel),
      lang: inspectSelect(lang),
      txtCaret: txtCs.caretColor,
      txtCursor: txtCs.cursor,
      focusedTag,
      dropdownOpen: dropdown.open,
      dropdownPlacement: dropdown.placement,
      menuRect,
      itemAudit
    };
  });

  assert.equal(popSelectAudit.sel.caretColor, 'rgba(0, 0, 0, 0)', 'Popup #sel caret must be transparent');
  assert.equal(popSelectAudit.sel.cursor, 'pointer', 'Popup #sel cursor must be pointer');
  assert.equal(popSelectAudit.lang.caretColor, 'rgba(0, 0, 0, 0)', 'Popup #lang caret must be transparent');
  assert.equal(popSelectAudit.lang.cursor, 'pointer', 'Popup #lang cursor must be pointer');
  assert.notEqual(popSelectAudit.txtCaret, 'rgba(0, 0, 0, 0)', 'Popup #txt textarea must keep normal caret');
  assert.equal(popSelectAudit.focusedTag, 'lang', 'Popup #lang must stay focusable for keyboard navigation');
  assert.equal(popSelectAudit.sel.labelText, 'Translation config');
  assert.ok(popSelectAudit.sel.labelScrollW <= popSelectAudit.sel.labelClientW + 1, `Config label truncated: ${JSON.stringify(popSelectAudit.sel)}`);
  assert.equal(popSelectAudit.lang.labelText, 'Target language');
  assert.ok(popSelectAudit.lang.labelScrollW <= popSelectAudit.lang.labelClientW + 1, `Target language label truncated: ${JSON.stringify(popSelectAudit.lang)}`);
  assert.ok(popSelectAudit.menuRect.width > popSelectAudit.lang.rect.width, `Language menu width (${popSelectAudit.menuRect.width}) should expand past narrow trigger (${popSelectAudit.lang.rect.width})`);
  assert.ok(popSelectAudit.menuRect.left >= 8 && popSelectAudit.menuRect.right <= popSelectAudit.vw - 8,
    `Language menu must stay inside Popup (${popSelectAudit.vw}px): ${JSON.stringify(popSelectAudit.menuRect)}`);
  for (const opt of popSelectAudit.itemAudit) {
    assert.ok(opt.scrollW <= opt.clientW + 1, `Language option truncated: ${JSON.stringify(opt)}`);
  }

  // Verify a long language label (> remaining right space) flips placement to bottom-end and expands leftward without clipping
  const leftExpandAudit = await pop3.evaluate(async () => {
    const lang = document.querySelector('#lang');
    const dropdown = lang.shadowRoot.querySelector('mdui-dropdown');
    const menu = lang.shadowRoot.querySelector('[part="menu"]');
    const longItem = document.createElement('mdui-menu-item');
    longItem.value = 'CUSTOM_LONG';
    longItem.textContent = 'Portuguese (Brazilian Regional Variant)';
    lang.appendChild(longItem);
    await new Promise((r) => setTimeout(r, 50));
    await new Promise((resolve) => {
      dropdown.addEventListener('opened', resolve, { once: true });
      lang.shadowRoot.querySelector('mdui-text-field').click();
      setTimeout(resolve, 600);
    });
    const rect = menu.getBoundingClientRect().toJSON();
    await new Promise((resolve) => {
      dropdown.addEventListener('closed', resolve, { once: true });
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      setTimeout(resolve, 400);
    });
    return {
      placement: dropdown.placement,
      menuRect: rect,
      triggerRect: lang.getBoundingClientRect().toJSON(),
      vw: window.innerWidth
    };
  });
  assert.equal(leftExpandAudit.placement, 'bottom-end', `Wide right-column menu must flip to bottom-end: ${JSON.stringify(leftExpandAudit)}`);
  assert.ok(leftExpandAudit.menuRect.left < leftExpandAudit.triggerRect.left, `Menu must expand leftward: ${JSON.stringify(leftExpandAudit)}`);
  assert.ok(leftExpandAudit.menuRect.left >= 8 && leftExpandAudit.menuRect.right <= leftExpandAudit.vw - 8,
    `Leftward-expanded menu must stay inside Popup (${leftExpandAudit.vw}px): ${JSON.stringify(leftExpandAudit.menuRect)}`);

  // Verify ALL static UI chrome in English Popup (top tab, action tooltips, card headings, button, placeholder) has zero leftover CJK
  const popEnChrome = await pop3.evaluate(() => ({
    tabText: document.querySelector('#tab-text [data-i18n="popup_tab_text"]')?.textContent?.trim(),
    fileTip: document.querySelector('#btn-file-translate')?.closest('mdui-tooltip')?.getAttribute('content'),
    clipLabel: document.querySelector('#btn-ocr-clipboard')?.textContent.trim(),
    shotTip: document.querySelector('#btn-shot-translate')?.closest('mdui-tooltip')?.getAttribute('content'),
    optTip: document.querySelector('#link-options')?.closest('mdui-tooltip')?.getAttribute('content'),
    goText: document.querySelector('#go-label')?.textContent?.trim(),
    srcLabel: document.querySelector('#popup-source-label')?.textContent,
    bodyText: document.body.innerText
  }));
  assert.equal(popEnChrome.tabText, 'Text translation');
  assert.equal(popEnChrome.fileTip, 'File translation');
  assert.equal(popEnChrome.clipLabel, 'Translate clipboard image');
  assert.equal(popEnChrome.shotTip, 'Region translation');
  assert.equal(popEnChrome.optTip, 'Open full settings');
  assert.equal(popEnChrome.goText, 'Translate');
  assert.equal(popEnChrome.srcLabel, 'Source text');
  assert.ok(!/[\u4e00-\u9fff]/.test(popEnChrome.bodyText), 'English Popup body still contains Chinese text: ' + popEnChrome.bodyText);

  // Older downloaded language packs must still localize the new Popup controls.
  await opt3.evaluate(async () => {
    const { rt_i18n } = await chrome.storage.local.get('rt_i18n');
    const slim = { ...rt_i18n, strings: { ...rt_i18n.strings } };
    for (const k of [
      'opt_ui_rename', 'popup_tab_text', 'popup_file_translate', 'popup_clipboard_image', 'popup_region_translate',
      'popup_page_unsupported', 'popup_page_capture_failed', 'popup_page_refresh',
      'popup_tab_unavailable', 'popup_shortcut_no_response'
    ]) {
      delete slim.strings[k];
    }
    await chrome.storage.local.set({ rt_i18n: slim });
  });
  await pop3.waitForTimeout(80);
  const popPreMergeCompat = await pop3.evaluate(() => ({
    tabText: document.querySelector('#tab-text [data-i18n="popup_tab_text"]')?.textContent?.trim(),
    fileTip: document.querySelector('#btn-file-translate')?.closest('mdui-tooltip')?.getAttribute('content'),
    clipLabel: document.querySelector('#btn-ocr-clipboard')?.textContent.trim(),
    shotTip: document.querySelector('#btn-shot-translate')?.closest('mdui-tooltip')?.getAttribute('content')
  }));
  assert.equal(popPreMergeCompat.tabText, 'Text translation');
  assert.equal(popPreMergeCompat.fileTip, 'File translation');
  assert.equal(popPreMergeCompat.clipLabel, 'Translate clipboard image');
  assert.equal(popPreMergeCompat.shotTip, 'Region translation');

  await pop3.close();
  await opt3.close();

  assert.deepEqual(errors, [], `Unexpected page errors: ${errors.join('; ')}`);
  console.log('Hotfix E2E passed: Options tooltips, live zh<->en sync across 4 surfaces, pre-reload injection, GitHub real PNG clipboard OCR+translate, empty clipboard diagnostic.');
} finally {
  try { await browser?.close(); }
  finally { server.close(); }
}
