import assert from 'node:assert/strict';
import {mkdtempSync, writeFileSync} from 'node:fs';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {chromium} from 'playwright-core';

const extension = resolve(process.argv[2] || '.');
const browserPath = process.env.RT_POPUP_BROWSER || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const evidence = process.env.RT_POPUP_EVIDENCE;
const name = process.env.RT_POPUP_NAME || 'edge';
const scale = process.env.RT_POPUP_DPR;
const palette = process.env.RT_POPUP_COLOR || '';
let responseMode = 'success';
let responseDelay = evidence ? 950 : 350;
const longText = Array.from({length: 80}, (_, index) => `第 ${index + 1} 行译文`).join('\n');
const fixture = createServer((request, response) => {
  if (request.url?.startsWith('/page')) {
    response.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
    response.end('<!doctype html><html><body style="min-height:1400px;margin:0;padding:40px;font:16px sans-serif"><h1>RequestTranslate Fixture Page</h1><p>Selectable region sample text for popup capture &amp; clipboard test.</p></body></html>');
    return;
  }
  if (request.url?.startsWith('/ocr')) {
    response.writeHead(200, {'Content-Type': 'application/json'});
    response.end(JSON.stringify({text: 'Captured region text'}));
    return;
  }
  setTimeout(() => {
    if (responseMode === 'error') {
      response.writeHead(401, {'Content-Type': 'application/json'});
      response.end(JSON.stringify({error: 'fixture authentication failure'}));
    } else {
      response.writeHead(200, {'Content-Type': 'application/json'});
      response.end(JSON.stringify({translation: longText}));
    }
  }, responseDelay);
});
fixture.listen(0, '127.0.0.1');
await once(fixture, 'listening');

let browser;
try {
  browser = await chromium.launchPersistentContext(mkdtempSync(join(tmpdir(), 'rt-toolbar-')), {
    executablePath: browserPath,
    headless: false,
    viewport: null,
    args: [
      `--disable-extensions-except=${extension}`,
      `--load-extension=${extension}`,
      '--no-first-run',
      '--no-default-browser-check',
      ...(scale ? [`--force-device-scale-factor=${scale}`] : [])
    ]
  });
  const worker = browser.serviceWorkers()[0] || await browser.waitForEvent('serviceworker');
  const page = browser.pages()[0];
  const url = worker.url().replace(/[^/]+$/, 'options.html');
  await page.goto(url);
  const userAgent = await page.evaluate(() => navigator.userAgent);
  await page.locator('#cfg-list .cfg-item').first().waitFor();
  const port = fixture.address().port;
  await page.evaluate(async ({fixturePort, palette}) => {
    const {loadState, saveState} = await import(chrome.runtime.getURL('lib/store.js'));
    const state = await loadState();
    state.activeConfigId = 'toolbar-test';
    state.configs = [{
      id: state.activeConfigId,
      name: '一条非常长的翻译配置'.repeat(16),
      request: `GET http://127.0.0.1:${fixturePort}/translate`,
      path: 'translation',
      responseMode: 'json'
    }];
    state.settings.theme = 'light';
    if (palette) state.settings.themeColor = palette;
    await saveState(state);
  }, {fixturePort: port, palette});

  // openPopup creates the same native toolbar surface as clicking the extension icon.
  const cdp = await browser.newCDPSession(page);
  await cdp.send('Target.setDiscoverTargets', {discover: true, filter: [{}]});
  await page.bringToFront();
  await worker.evaluate(() => chrome.action.openPopup());
  const {targetInfos} = await cdp.send('Target.getTargets', {filter: [{}]});
  const target = targetInfos.find(info => info.type === 'page' && info.url === url.replace('options.html', 'popup.html'));
  assert(target, 'Native toolbar popup target was not created');
  const {sessionId} = await cdp.send('Target.attachToTarget', {targetId: target.targetId, flatten: false});
  let nextId = 0;
  const callbacks = new Map();
  cdp.on('Target.receivedMessageFromTarget', event => {
    if (event.sessionId !== sessionId) return;
    const data = JSON.parse(event.message);
    callbacks.get(data.id)?.(data);
  });
  async function send(method, params = {}) {
    const id = ++nextId;
    const caller = new Error(method + ' timed out');
    const result = new Promise((resolveResult, reject) => {
      const timer = setTimeout(() => reject(caller), method === 'Page.captureScreenshot' ? 20000 : 8000);
      callbacks.set(id, data => {
        clearTimeout(timer);
        callbacks.delete(id);
        if (data.error) reject(new Error(data.error.message));
        else resolveResult(data.result);
      });
    });
    await cdp.send('Target.sendMessageToTarget', {sessionId, message: JSON.stringify({id, method, params})});
    return result;
  }
  async function evaluate(expression) {
    const result = await send('Runtime.evaluate', {expression, returnByValue: true, awaitPromise: true, userGesture: true});
    assert(!result.exceptionDetails, result.exceptionDetails?.exception?.description);
    return result.result.value;
  }
  async function waitFor(selector, visible = true) {
    const deadline = Date.now() + 12000;
    while (Date.now() < deadline) {
      const ready = await evaluate('(() => { const node = document.querySelector(' + JSON.stringify(selector)
        + '); return Boolean(node && (' + !visible + ' || node.getClientRects().length)); })()');
      if (ready) return;
      await new Promise(resolveResult => setTimeout(resolveResult, 35));
    }
    throw new Error('Native toolbar popup did not reach ' + selector);
  }
  await waitFor('#sel mdui-menu-item', false);
  if (palette) {
    const actual = await evaluate("document.documentElement.style.getPropertyValue('--m3-primary')");
    const expected = await evaluate('window.RTM3Palettes[' + JSON.stringify(palette) + '].light.primary');
    assert.equal(actual, expected, 'native popup must use the saved palette');
  }
  const measurements = {userAgent};
  const popupErrors = [];
  await send('Runtime.enable');
  cdp.on('Target.receivedMessageFromTarget', event => {
    if (event.sessionId !== sessionId) return;
    const data = JSON.parse(event.message);
    if (data.method === 'Runtime.exceptionThrown') {
      popupErrors.push(data.params?.exceptionDetails?.text || 'exceptionThrown');
    }
  });
  async function checkLayout(state) {
    const geometry = await evaluate(`(() => {
      const rects = {};
      for (const selector of ['html','body','.popup-frame','#popup-top-bar','#popup-tabs','#tab-text','.popup-top-actions','#btn-file-translate','#btn-shot-translate','#link-options','.popup','.popup-controls','#sel','#lang','#txt','#btn-go']) {
        const element = document.querySelector(selector);
        const {x,y,width,height,right,bottom} = element.getBoundingClientRect();
        rects[selector] = {x,y,width,height,right,bottom,scrollWidth:element.scrollWidth};
      }
      const out=document.querySelector('#out');
      const bodyBg = getComputedStyle(document.body).backgroundColor;
      const composeBg = getComputedStyle(document.getElementById('compose-card')).backgroundColor;
      const resultEl = document.querySelector('#translation:not([hidden]), #failure:not([hidden])');
      const resultBg = resultEl ? getComputedStyle(resultEl).backgroundColor : null;
      return {width:innerWidth,height:innerHeight,dpr:devicePixelRatio,rects,theme:document.documentElement.dataset.theme,
        bodyPaddingTop:getComputedStyle(document.body).paddingTop,
        bodyBg,composeBg,resultBg,
        translationHeight:out.clientHeight,translationScroll:out.scrollHeight};
    })()`);
    assert.equal(geometry.width, 400, `${state}: container shrank`);
    if (scale) assert.equal(geometry.dpr, Number(scale));
    const r = geometry.rects;
    assert.equal(r.html.scrollWidth, geometry.width, `${state}: document overflows`);
    assert.equal(r.body.width, r['.popup-frame'].width);
    assert.equal(geometry.bodyPaddingTop, '0px', `${state}: mdui-top-app-bar injected extra body padding`);
    assert.equal(r['#popup-top-bar'].width, geometry.width, `${state}: top bar must span popup width`);
    assert(r['.popup'].y >= r['#popup-top-bar'].bottom - 0.5, `${state}: popup body overlaps top bar`);
    assert(r['#popup-tabs'].right < r['.popup-top-actions'].x - 4, `${state}: tabs overlap right shortcut actions`);
    assert(r['#btn-file-translate'].right <= r['#btn-shot-translate'].x + 0.5 && r['#btn-shot-translate'].right <= r['#link-options'].x + 0.5, `${state}: shortcut order mismatch`);
    for (const id of ['#btn-file-translate', '#btn-shot-translate', '#link-options']) {
      assert.equal(Math.round(r[id].width), 40, `${state}: ${id} width`);
      assert.equal(Math.round(r[id].height), 40, `${state}: ${id} height`);
      assert(Math.abs((r[id].y + r[id].height / 2) - (r['#popup-top-bar'].y + r['#popup-top-bar'].height / 2)) <= 2, `${state}: ${id} vertical alignment`);
    }
    assert.notEqual(geometry.composeBg, 'rgba(0, 0, 0, 0)', `${state}: compose card background transparent`);
    assert.notEqual(geometry.composeBg, geometry.bodyBg, `${state}: compose card matches body background`);
    if (geometry.resultBg) {
      assert.notEqual(geometry.resultBg, 'rgba(0, 0, 0, 0)', `${state}: result card background transparent`);
      assert.notEqual(geometry.resultBg, geometry.bodyBg, `${state}: result card matches body background`);
    }
    assert(r['#sel'].width > r['#lang'].width && r['#lang'].width > 0, `${state}: configuration should have the wider selector`);
    assert.equal(r['#lang'].x - r['#sel'].right, 8);
    assert.equal(r['#btn-go'].x - r['#lang'].right, 8);
    assert.equal(r['#sel'].height, 46);
    assert.equal(r['#lang'].height, 46);
    assert.equal(r['#btn-go'].width, 40);
    assert.equal(r['#btn-go'].height, 40);
    assert.equal(r['#sel'].y + r['#sel'].height / 2, r['#btn-go'].y + r['#btn-go'].height / 2);
    assert.equal(r['#sel'].y, r['#lang'].y);
    for (const selector of ['#lang','#txt','#btn-go']) assert(r[selector].right < r['.popup'].right);
    if (state === 'success') {
      assert(geometry.translationHeight > 0 && geometry.translationScroll > geometry.translationHeight);
      assert(r['.popup-frame'].bottom <= geometry.height + 0.5, 'Long translation must fit the toolbar viewport');
    }
    measurements[state] = geometry;
    if (evidence && process.env.RT_POPUP_SKIP_SCREENSHOTS !== '1' && state !== 'loading') {
      const shot = await send('Page.captureScreenshot', {format: 'png'});
      writeFileSync(join(evidence, `toolbar-${name}-${state}.png`), Buffer.from(shot.data, 'base64'));
    }
  }

  await checkLayout('idle');
  if (evidence) {
    writeFileSync(join(evidence, 'toolbar-' + name + '-geometry.json'), JSON.stringify(measurements, null, 2) + '\n');
  }
  if (process.env.RT_POPUP_GEOMETRY_ONLY === '1') {
    console.log(name + ': native toolbar geometry passed at DPR ' + measurements.idle.dpr);
  } else {
    const selection = await evaluate(`(() => {
      const sel = document.querySelector('#sel');
      const tf = sel.shadowRoot.querySelector('mdui-text-field');
      const input = tf.shadowRoot.querySelector('input');
      return {overflow: getComputedStyle(input).textOverflow, clipped: input.scrollWidth > input.clientWidth};
    })()`);
    assert.deepEqual(selection, {overflow: 'ellipsis', clipped: true});
    await evaluate(`document.querySelector('#sel').shadowRoot.querySelector('mdui-text-field').click()`);
    const waitDropdown = async (wantOpen) => {
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline) {
        if (await evaluate(`document.querySelector('#sel').shadowRoot.querySelector('mdui-dropdown').open`) === wantOpen) return;
        await new Promise(r => setTimeout(r, 25));
      }
      throw new Error('Popup select dropdown did not reach open=' + wantOpen);
    };
    await waitDropdown(true);
    const menuFit = await evaluate(`(() => {
      const menu = document.querySelector('#sel').shadowRoot.querySelector('mdui-menu');
      const r = menu.getBoundingClientRect();
      return {left: r.left, right: r.right, top: r.top, bottom: r.bottom, innerWidth, innerHeight};
    })()`);
    assert(menuFit.left >= 0 && menuFit.right <= menuFit.innerWidth + 1, `Popup select menu overflowed horizontally: ${JSON.stringify(menuFit)}`);
    await send('Input.dispatchKeyEvent', {type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27});
    await send('Input.dispatchKeyEvent', {type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27});
    await waitDropdown(false);
    const singleLineTips = await evaluate(`(async () => {
      const results = [];
      for (const tip of document.querySelectorAll('mdui-tooltip')) {
        const trigger = tip.firstElementChild;
        if (!trigger?.matches('mdui-button-icon') || !trigger.getClientRects().length) continue;
        const wasDisabled = Boolean(trigger.disabled);
        if (wasDisabled) trigger.disabled = false;
        tip.open = true;
        await tip.updateComplete;
        await new Promise(r => setTimeout(r, 60));
        const popup = tip.shadowRoot.querySelector('.popup');
        const content = tip.shadowRoot.querySelector('.content');
        const r = popup.getBoundingClientRect();
        const cs = getComputedStyle(content);
        const lh = parseFloat(cs.lineHeight) || 16;
        results.push({
          id: trigger.id,
          content: tip.content,
          height: r.height,
          left: r.left,
          right: r.right,
          whiteSpace: cs.whiteSpace,
          singleLine: r.height <= lh + 14 && r.left >= 0 && r.right <= innerWidth + 0.5
        });
        tip.open = false;
        await tip.updateComplete;
        if (wasDisabled) trigger.disabled = true;
      }
      return results;
    })()`);
    assert(singleLineTips.length === 4 && singleLineTips.every(t => t.singleLine && t.whiteSpace === 'nowrap'),
      `Popup tooltips must stay single-line inside viewport: ${JSON.stringify(singleLineTips)}`);
    const pickerEnhanced = true;
    await evaluate(`document.querySelector('#btn-go').click()`);
    await waitFor('#empty-input:not([hidden])');
    await checkLayout('empty');
    await evaluate(`(() => {
      const field=document.querySelector('#txt');
      field.value='Toolbar translation test';
      field.dispatchEvent(new Event('input',{bubbles:true}));
      document.querySelector('#btn-go').click();
    })()`);
    await waitFor('#loading:not([hidden])');
    await checkLayout('loading');
    await waitFor('#translation:not([hidden])');
    await checkLayout('success');
    const copyTip = await evaluate(`(async () => {
      const tip = document.querySelector('#btn-copy')?.closest('mdui-tooltip');
      tip.open = true;
      await tip.updateComplete;
      await new Promise(r => setTimeout(r, 60));
      const popup = tip.shadowRoot.querySelector('.popup');
      const content = tip.shadowRoot.querySelector('.content');
      const r = popup.getBoundingClientRect();
      const cs = getComputedStyle(content);
      const lh = parseFloat(cs.lineHeight) || 16;
      tip.open = false;
      await tip.updateComplete;
      return {height: r.height, left: r.left, right: r.right, whiteSpace: cs.whiteSpace, singleLine: r.height <= lh + 14 && r.left >= 0 && r.right <= innerWidth + 0.5};
    })()`);
    assert(copyTip.singleLine && copyTip.whiteSpace === 'nowrap', `Copy tooltip wrapped/clipped: ${JSON.stringify(copyTip)}`);
    await evaluate("document.querySelector('#btn-request-details').click()");
    assert.equal(await evaluate("document.querySelector('#btn-request-details').getAttribute('aria-expanded')"), 'true');
    assert.match(await evaluate("document.querySelector('#request-details').textContent"), /200/);
    const cardParity = await evaluate(`(() => {
      const compose = document.getElementById('compose-card');
      const trans = document.getElementById('translation');
      const cr = compose.getBoundingClientRect();
      const tr = trans.getBoundingClientRect();
      const go = document.getElementById('btn-go').getBoundingClientRect();
      const txt = document.getElementById('txt');
      const field = txt.getBoundingClientRect();
      const clr = document.getElementById('btn-clear').getBoundingClientRect();
      const label = document.getElementById('popup-source-label').getBoundingClientRect();
      return {
        variantsMatch: compose.variant === 'filled' && trans.variant === 'filled',
        cardsAligned: Math.abs(cr.left - tr.left) <= 0.5 && Math.abs(cr.right - tr.right) <= 0.5,
        actionInsideCompose: go.top >= field.bottom && go.bottom <= cr.bottom && tr.top >= cr.bottom,
        clearInsideField: clr.width > 0 && clr.top >= field.top && clr.right <= field.right,
        sourceUsesFloatingLabel: label.top < field.top && label.bottom > field.top && !compose.querySelector('h3')
      };
    })()`);
    assert.deepEqual(cardParity, {
      variantsMatch: true,
      cardsAligned: true,
      actionInsideCompose: true,
      clearInsideField: true,
      sourceUsesFloatingLabel: true
    });
    async function waitTargetClosed(targetId) {
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const {targetInfos: infos} = await cdp.send('Target.getTargets', {filter: [{}]});
        if (!infos.some(i => i.targetId === targetId)) return;
        await new Promise(r => setTimeout(r, 30));
      }
      throw new Error('Popup did not close');
    }

    await evaluate('setTimeout(() => window.close(), 0)').catch(() => {});
    await waitTargetClosed(target.targetId);

    await worker.evaluate(async () => {
      const {state} = await chrome.storage.local.get('state');
      state.settings.theme = 'dark';
      await chrome.storage.local.set({state});
    });

    async function openFreshPopup() {
      const before = new Set((await cdp.send('Target.getTargets', {filter: [{}]})).targetInfos.map(t => t.targetId));
      await worker.evaluate(() => chrome.action.openPopup());
      const {targetInfos: afterInfos} = await cdp.send('Target.getTargets', {filter: [{}]});
      const t = afterInfos.find(info => !before.has(info.targetId) && info.type === 'page' && info.url === url.replace('options.html', 'popup.html'))
        || afterInfos.find(info => info.type === 'page' && info.url === url.replace('options.html', 'popup.html'));
      assert(t, 'Fresh toolbar popup target not created');
      const {sessionId: sid} = await cdp.send('Target.attachToTarget', {targetId: t.targetId, flatten: false});
      const sendPopup = async (method, params = {}) => {
        const mid = ++nextId;
        const waitRes = new Promise((res, rej) => {
          const timer = setTimeout(() => rej(new Error(method + ' timed out')), method === 'Page.captureScreenshot' ? 20000 : 8000);
          const onMsg = ev => {
            if (ev.sessionId !== sid) return;
            const d = JSON.parse(ev.message);
            if (d.id !== mid) return;
            cdp.off('Target.receivedMessageFromTarget', onMsg);
            clearTimeout(timer);
            if (d.error) rej(new Error(d.error.message));
            else res(d.result);
          };
          cdp.on('Target.receivedMessageFromTarget', onMsg);
        });
        await cdp.send('Target.sendMessageToTarget', {sessionId: sid, message: JSON.stringify({id: mid, method, params})});
        return waitRes;
      };
      const evalPopup = async (expr) => {
        const res = await sendPopup('Runtime.evaluate', {expression: expr, returnByValue: true, awaitPromise: true, userGesture: true});
        assert(!res.exceptionDetails, res.exceptionDetails?.exception?.description);
        return res.result.value;
      };
      const waitPopup = async (selector) => {
        const deadline = Date.now() + 8000;
        while (Date.now() < deadline) {
          if (await evalPopup(`Boolean(document.querySelector(${JSON.stringify(selector)})?.getClientRects().length)`)) return;
          await new Promise(r => setTimeout(r, 30));
        }
        throw new Error('Fresh popup did not reach ' + selector);
      };
      await waitPopup('#btn-shot-translate');
      await sendPopup('Runtime.enable');
      cdp.on('Target.receivedMessageFromTarget', ev => {
        if (ev.sessionId !== sid) return;
        const d = JSON.parse(ev.message);
        if (d.method === 'Runtime.exceptionThrown') popupErrors.push(d.params?.exceptionDetails?.text || 'exceptionThrown');
      });
      return {targetId: t.targetId, sendPopup, evalPopup, waitPopup};
    }

    await page.bringToFront();
    const darkPop = await openFreshPopup();
    assert.equal(await darkPop.evalPopup("document.documentElement.dataset.theme"), 'dark');
    responseMode = 'error';
    responseDelay = 120;
    await darkPop.evalPopup("const f=document.querySelector('#txt');f.value='Dark error test';f.dispatchEvent(new Event('input',{bubbles:true}));document.querySelector('#btn-go').click();");
    await darkPop.waitPopup('#failure:not([hidden])');
    const darkMetrics = await darkPop.evalPopup(`(() => {
      const bodyBg = getComputedStyle(document.body).backgroundColor;
      const composeBg = getComputedStyle(document.getElementById('compose-card')).backgroundColor;
      const failureBg = getComputedStyle(document.getElementById('failure')).backgroundColor;
      return {width: innerWidth, theme: document.documentElement.dataset.theme, bodyBg, composeBg, failureBg};
    })()`);
    assert.equal(darkMetrics.width, 400);
    assert.equal(darkMetrics.theme, 'dark');
    assert.notEqual(darkMetrics.composeBg, darkMetrics.bodyBg);
    assert.notEqual(darkMetrics.failureBg, darkMetrics.bodyBg);
    measurements.error = darkMetrics;
    if (evidence && process.env.RT_POPUP_SKIP_SCREENSHOTS !== '1') {
      const shot = await darkPop.sendPopup('Page.captureScreenshot', {format: 'png'});
      writeFileSync(join(evidence, `toolbar-${name}-error.png`), Buffer.from(shot.data, 'base64'));
    }
    responseMode = 'success';
    await darkPop.evalPopup("document.querySelector('#btn-retry').click()");
    await darkPop.waitPopup('#translation:not([hidden])');

    // Unsupported tab (options.html has no content script): shortcuts keep Popup open and surface failure cleanly.
    await darkPop.evalPopup("document.querySelector('#btn-shot-translate').click()");
    await darkPop.waitPopup('#failure:not([hidden])');
    assert.match(await darkPop.evalPopup("document.querySelector('#error-message').textContent"), /受限页面|不支持|restricted page/);
    await darkPop.evalPopup("document.querySelector('#btn-file-translate').click()");
    await darkPop.waitPopup('#btn-ocr-clipboard');
    // MDUI's .click() on an unfocused menu item is suppressed by its roving focus.
    await darkPop.evalPopup("HTMLElement.prototype.click.call(document.querySelector('#btn-ocr-clipboard'))");
    await darkPop.waitPopup('#failure:not([hidden])');
    assert.deepEqual(popupErrors, [], `Popup runtime exceptions: ${popupErrors.join('; ')}`);
    await darkPop.evalPopup('setTimeout(() => window.close(), 0)').catch(() => {});
    await waitTargetClosed(darkPop.targetId);

    // Switch back to light theme & open real webpage tab to verify shot/clipboard handoff + auto-close + options open.
    await worker.evaluate(async (fixturePort) => {
      const {state} = await chrome.storage.local.get('state');
      state.settings.theme = 'light';
      state.ocr = {
        disabled: false,
        activeId: 'toolbar-mock-ocr',
        providers: [{
          id: 'toolbar-mock-ocr',
          name: 'ToolbarMockOCR',
          request: `GET http://127.0.0.1:${fixturePort}/ocr`,
          path: 'text',
          responseMode: 'json'
        }]
      };
      await chrome.storage.local.set({state});
    }, port);
    const webPage = await browser.newPage();
    const webErrors = [];
    webPage.on('pageerror', err => webErrors.push(err.message));
    await webPage.goto(`http://127.0.0.1:${port}/page`);
    await webPage.bringToFront();

    // 1. Region screenshot translate handoff: popup closes, user drags region, OCR + translate complete on webpage.
    const shotPop = await openFreshPopup();
    await shotPop.evalPopup("document.querySelector('#btn-shot-translate').click()");
    await waitTargetClosed(shotPop.targetId);
    await webPage.locator('[data-rt-shot]').waitFor();
    await webPage.mouse.move(40, 30);
    await webPage.mouse.down();
    await webPage.mouse.move(320, 160, {steps: 5});
    await webPage.mouse.up();
    await webPage.locator('[data-rt-shot]').waitFor({state: 'detached'});
    await webPage.waitForFunction(() => {
      const h = document.getElementById('request-translate-host');
      const txt = h?.shadowRoot?.textContent || '';
      return Boolean(h?.shadowRoot?.querySelector('.rt-panel.show') && txt.includes('Captured region text') && txt.includes('第 1 行译文'));
    }, {timeout: 8000});

    // 2. Clipboard image translate handoff: popup closes and webpage floating panel handles clipboard workflow.
    await webPage.bringToFront();
    const clipPop = await openFreshPopup();
    await clipPop.evalPopup("document.querySelector('#btn-file-translate').click()");
    await clipPop.waitPopup('#btn-ocr-clipboard');
    await clipPop.evalPopup("HTMLElement.prototype.click.call(document.querySelector('#btn-ocr-clipboard'))");
    await waitTargetClosed(clipPop.targetId);
    await webPage.waitForFunction(() => {
      const h = document.getElementById('request-translate-host');
      const p = h?.shadowRoot?.querySelector('.rt-panel.show');
      const txt = h?.shadowRoot?.textContent || '';
      return Boolean(p && /剪切板|OCR|clipboard/i.test(txt));
    }, {timeout: 8000});
    assert.deepEqual(webErrors, [], `Webpage runtime exceptions: ${webErrors.join('; ')}`);

    // 3. Settings shortcut from top app bar opens Options tab cleanly.
    await webPage.bringToFront();
    const optPop = await openFreshPopup();
    await optPop.evalPopup("document.querySelector('#link-options').click()");
    await page.waitForFunction(() => document.visibilityState === 'visible', {timeout: 5000});

    if (evidence) writeFileSync(join(evidence, `toolbar-${name}-regression.json`), JSON.stringify(measurements, null, 2) + '\n');
    console.log(`${name}: native toolbar popup passed at DPR ${measurements.idle.dpr}; enhanced picker ${pickerEnhanced ? 'verified' : 'unavailable'}.`);
  }
} finally {
  try { await browser?.close(); }
  finally { fixture.close(); }
}
