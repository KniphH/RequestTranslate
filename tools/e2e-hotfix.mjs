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
    clipTip: document.getElementById('btn-ocr-clipboard').closest('mdui-tooltip').content,
    shotTip: document.getElementById('btn-shot-translate').closest('mdui-tooltip').content,
    settingsTip: document.getElementById('link-options').closest('mdui-tooltip').content,
    goLabel: document.getElementById('go-label').textContent.trim(),
    txtVal: document.getElementById('txt').value,
    langVal: document.getElementById('lang').value
  }));
  assert.equal(popEn.tab, 'Text translation');
  assert.equal(popEn.clipTip, 'Translate clipboard image');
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
      moreTitle: sr.querySelector('.rt-more').title,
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
    await evalGhPop(`document.querySelector(${JSON.stringify(btnSel)}).click()`);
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
    await evalGhPop("document.querySelector('#btn-ocr-clipboard').click()");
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

  assert.deepEqual(errors, [], `Unexpected page errors: ${errors.join('; ')}`);
  console.log('Hotfix E2E passed: Options tooltips, live zh<->en sync across 4 surfaces, pre-reload injection, GitHub real PNG clipboard OCR+translate, empty clipboard diagnostic.');
} finally {
  try { await browser?.close(); }
  finally { server.close(); }
}
