import { createRequire } from 'module';
import { mkdtempSync, readFileSync, rmSync, mkdirSync } from 'fs';
import { createServer } from 'http';
import { once } from 'events';
import { tmpdir } from 'os';
import { resolve, join } from 'path';
import assert from 'assert/strict';

const require = createRequire(new URL('../package.json', import.meta.url));
const { chromium } = require('playwright-core');

const extension = resolve(new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const browserPath = process.env.RT_EDGE || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const enPack = readFileSync(resolve(extension, 'i18n/en.json'), 'utf8');
const i18nIndex = readFileSync(resolve(extension, 'i18n/index.json'), 'utf8');
const evidenceDir = process.env.RT_PANEL_EVIDENCE || '';
if (evidenceDir) mkdirSync(evidenceDir, { recursive: true });

function parseCssRgb(str) {
  const m = String(str || '').match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/i);
  if (!m) return null;
  return [+m[1], +m[2], +m[3]];
}
function hexToRgb(hex) {
  const h = String(hex || '').trim().replace(/^#/, '');
  if (h.length !== 6) return null;
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
}

const server = createServer((req, res) => {
  if (req.url === '/i18n/index.json') { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(i18nIndex); return; }
  if (req.url === '/i18n/en.json') { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(enPack); return; }
  if (req.url?.startsWith('/page')) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html><body style="margin:0;padding:40px;font:16px sans-serif;background:#f5f5f7;color:#111">
      <h1 id="sel-text" style="margin:0 0 16px">Panel Upgrade Test Headline</h1>
      <p id="short-text">Hello world</p>
      <div style="display:flex;gap:16px;align-items:flex-start">
        <canvas id="shot-src" width="360" height="440"></canvas>
        <div id="shot-box" style="width:280px;height:140px;background:linear-gradient(135deg,#0ea5e9,#22c55e);color:#fff;display:flex;align-items:center;justify-content:center;font:bold 22px sans-serif;border-radius:8px">REGION SHOT TARGET</div>
      </div>
      <script>
        const c=document.getElementById("shot-src"),x=c.getContext("2d");
        const g=x.createLinearGradient(0,0,360,440);g.addColorStop(0,"#3b82f6");g.addColorStop(1,"#9333ea");
        x.fillStyle=g;x.fillRect(0,0,360,440);x.fillStyle="#fff";x.font="bold 24px sans-serif";
        x.fillText("TOP EDGE CHECK",32,48);x.fillText("MIDDLE CONTENT",32,220);x.fillText("BOTTOM EDGE CHECK",32,412);
      </script>
    </body></html>`);
    return;
  }
  if (req.url === '/ocr') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ text: 'OCR recognized text from screenshot' }));
    return;
  }
  if (req.url === '/sse') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: 'Stream chunk 1 ' } }] }) + '\n\n');
    setTimeout(() => {
      res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: 'Stream chunk 2 complete.' } }] }) + '\n\n');
      res.write('data: [DONE]\n\n');
      res.end();
    }, 60);
    return;
  }
  let body = '';
  req.on('data', (d) => { body += d; });
  req.on('end', () => {
    const isSlow = req.url?.includes('slow');
    const isShort = req.url?.includes('short');
    const delay = isSlow ? 300 : 0;
    const text = isShort
      ? 'Short translated line.'
      : Array.from({ length: 18 }, (_, i) => `Line ${i + 1}: Sample translated output for evaluating image preview vs output vs diagnostics balance.`).join('\n');
    setTimeout(() => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: text } }], model: 'gpt-4o-mini-long-identifier' }));
    }, delay);
  });
});

server.listen(0, '127.0.0.1');
await once(server, 'listening');
const port = server.address().port;

const profile = mkdtempSync(join(tmpdir(), 'rt-panel-upg-'));
let browser;
const report = {};
try {
  browser = await chromium.launchPersistentContext(profile, {
    executablePath: browserPath,
    headless: false,
    viewport: { width: 1000, height: 720 },
    permissions: ['clipboard-read', 'clipboard-write'],
    args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`, '--no-first-run', '--no-default-browser-check']
  });
  const worker = browser.serviceWorkers()[0] || await browser.waitForEvent('serviceworker');
  const baseUrl = worker.url().replace(/[^/]+$/, '');

  const opt = browser.pages()[0];
  await opt.goto(baseUrl + 'options.html');
  await opt.locator('#cfg-list .cfg-item').first().waitFor();

  // Switch to Settings tab so #panel-preview builds, and check tooltips & select menus
  await opt.locator('mdui-tab[value="settings"]').click();
  await opt.waitForFunction(() => Boolean(document.getElementById('panel-preview')?.shadowRoot?.querySelector('.rt-panel')));
  const previewOk = await opt.evaluate(async () => {
    const host = document.getElementById('panel-preview');
    const sr = host?.shadowRoot;
    const tip = sr?.querySelector('.rt-tooltip');
    const langBtn = sr?.querySelector('.rt-select-language .rt-select-button');
    langBtn?.click();
    const checkSvg = sr?.querySelector('.rt-select-option .rt-select-check svg');
    langBtn?.click();
    return Boolean(sr && tip && checkSvg);
  });
  assert.ok(previewOk, 'options #panel-preview should mount tooltips & select checks');

  // Seed configs for direct image, external OCR, SSE, compare
  await opt.evaluate(async (p) => {
    const { loadState, saveState } = await import(chrome.runtime.getURL('lib/store.js'));
    const st = await loadState();
    const imgCfg = {
      id: 'vis-img',
      name: 'Multimodal Very Long Config Name For Menu Fit',
      request: `POST http://127.0.0.1:${p}/translate\nContent-Type: application/json\n\n{"q":"{{text}}"}`,
      imageRequest: `POST http://127.0.0.1:${p}/translate\nContent-Type: application/json\n\n{"image":"{{image}}"}`,
      path: 'choices[0].message.content',
      responseMode: 'json'
    };
    const sseCfg = {
      id: 'vis-sse',
      name: 'SSE Stream Config',
      request: `POST http://127.0.0.1:${p}/sse\nContent-Type: application/json\n\n{"q":"{{text}}"}`,
      path: 'choices[0].delta.content',
      responseMode: 'sse'
    };
    const slowCfg = {
      id: 'vis-slow',
      name: 'Slow Compare Slot',
      request: `POST http://127.0.0.1:${p}/slow\nContent-Type: application/json\n\n{"q":"{{text}}"}`,
      path: 'choices[0].message.content',
      responseMode: 'json'
    };
    st.configs = [imgCfg, sseCfg, slowCfg];
    st.activeConfigId = 'vis-img';
    st.compareConfigIds = ['vis-img', 'vis-slow'];
    st.ocr = {
      disabled: true,
      imageConfigId: 'vis-img',
      activeId: 'vis-ocr',
      providers: [{
        id: 'vis-ocr',
        name: 'Mock OCR Provider',
        request: `POST http://127.0.0.1:${p}/ocr\nContent-Type: application/json\n\n{"image":"{{image}}"}`,
        responsePath: 'text'
      }]
    };
    Object.assign(st.settings, { panelWidth: 320, fontSize: 16, theme: 'dark', themeColor: 'purple', showOriginal: true, uiLang: 'zh_CN', panelCss: '' });
    await saveState(st);
  }, port);

  const web = await browser.newPage();
  await web.goto(`http://127.0.0.1:${port}/page`);
  await web.bringToFront();

  async function writeClipboardCanvas(w, h) {
    await web.bringToFront();
    await web.evaluate(async ([cw, ch]) => {
      const c = document.createElement('canvas');
      c.width = cw; c.height = ch;
      const x = c.getContext('2d');
      const g = x.createLinearGradient(0, 0, cw, ch);
      g.addColorStop(0, '#3b82f6'); g.addColorStop(1, '#9333ea');
      x.fillStyle = g; x.fillRect(0, 0, cw, ch);
      x.fillStyle = '#fff'; x.fillRect(4, 4, cw - 8, 6); x.fillRect(4, ch - 10, cw - 8, 6);
      const blob = await new Promise((r) => c.toBlob(r, 'image/png'));
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
    }, [w, h]);
    await web.waitForTimeout(80);
  }

  async function triggerClipboardOcr() {
    await web.bringToFront();
    await worker.evaluate(async (p) => {
      const [tab] = await chrome.tabs.query({ url: `http://127.0.0.1:${p}/page*` });
      await chrome.tabs.sendMessage(tab.id, { type: 'rt-ocr-clipboard' });
    }, port);
  }

  // 1. Portrait 360x440 image + Direct Image + Diag + Select Menu + After Screenshots
  await web.evaluate(async () => {
    const c = document.getElementById('shot-src');
    const blob = await new Promise((r) => c.toBlob(r, 'image/png'));
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
  });
  await triggerClipboardOcr();
  await web.waitForFunction(() => {
    const sr = document.getElementById('request-translate-host')?.shadowRoot;
    const img = sr?.querySelector('.rt-src .rt-srcimg');
    const detail = sr?.querySelector('.rt-slot [data-act="detail-one"]');
    return Boolean(sr?.querySelector('.rt-panel.show') && img?.complete && img.naturalWidth === 360 && sr.textContent.includes('Line 18') && detail && !detail.disabled);
  });

  const beforeDiagMetrics = await web.evaluate(() => {
    const sr = document.getElementById('request-translate-host').shadowRoot;
    const src = sr.querySelector('.rt-src');
    const img = sr.querySelector('.rt-srcimg');
    const r = img.getBoundingClientRect();
    return {
      srcText: src.textContent.trim(),
      srcScrollH: src.scrollHeight,
      srcClientH: src.clientHeight,
      srcScrollW: src.scrollWidth,
      srcClientW: src.clientWidth,
      srcBoxH: Math.round(src.getBoundingClientRect().height),
      imgW: r.width,
      imgH: r.height,
      natW: img.naturalWidth,
      natH: img.naturalHeight,
      ratioDiff: Math.abs((r.width / r.height) - (img.naturalWidth / img.naturalHeight)),
      outText: sr.querySelector('.rt-out').innerText,
      vh: window.innerHeight
    };
  });
  assert.equal(beforeDiagMetrics.srcText, '', 'persistent direct OCR note must be removed from .rt-src');
  assert.ok(!beforeDiagMetrics.outText.includes('went straight') && !beforeDiagMetrics.outText.includes('没有走 OCR'), 'processing note must not mix into output');
  assert.ok(beforeDiagMetrics.srcScrollW <= beforeDiagMetrics.srcClientW + 1, 'portrait image must not cause horizontal scrollbar in .rt-src');
  assert.ok(beforeDiagMetrics.srcBoxH <= Math.ceil(beforeDiagMetrics.vh * 0.33) + 2, `portrait .rt-src exceeded 33vh: ${beforeDiagMetrics.srcBoxH}`);
  assert.ok(beforeDiagMetrics.srcScrollH > beforeDiagMetrics.srcClientH, 'tall portrait image over 33vh must scroll vertically inside .rt-src');
  assert.ok(beforeDiagMetrics.ratioDiff < 0.05, `portrait ratio distorted: ${beforeDiagMetrics.ratioDiff}`);
  assert.ok(beforeDiagMetrics.imgH >= 150, `portrait image squished too small: ${beforeDiagMetrics.imgH}`);

  await web.evaluate(() => document.getElementById('request-translate-host').shadowRoot.querySelector('.rt-slot [data-act="detail-one"]').click());
  await web.waitForTimeout(220);

  const afterDiagMetrics = await web.evaluate(() => {
    const sr = document.getElementById('request-translate-host').shadowRoot;
    const src = sr.querySelector('.rt-src');
    const img = sr.querySelector('.rt-srcimg');
    const out = sr.querySelector('.rt-out');
    const diag = sr.querySelector('.rt-diag');
    const ir = img.getBoundingClientRect();
    const pr = sr.querySelector('.rt-panel').getBoundingClientRect();
    return {
      imgW: ir.width, imgH: ir.height,
      srcScrollH: src.scrollHeight, srcClientH: src.clientHeight,
      outH: out.getBoundingClientRect().height, outScrollH: out.scrollHeight,
      diagText: diag.innerText,
      panelRect: { top: pr.top, bottom: pr.bottom, height: pr.height },
      vh: window.innerHeight
    };
  });
  assert.ok(Math.abs(afterDiagMetrics.imgH - beforeDiagMetrics.imgH) <= 1.5, `diag squeezed image height: ${beforeDiagMetrics.imgH} -> ${afterDiagMetrics.imgH}`);
  assert.ok(afterDiagMetrics.outScrollH > afterDiagMetrics.outH, '.rt-out should absorb compression & scroll internally when diag opens');
  assert.ok(afterDiagMetrics.diagText.includes('处理方式') && afterDiagMetrics.diagText.includes('图片直传'), `diag missing zh mode: ${afterDiagMetrics.diagText}`);
  assert.ok(afterDiagMetrics.panelRect.bottom <= afterDiagMetrics.vh, 'panel overflows bottom of viewport');
  if (evidenceDir) await web.locator('.rt-panel').screenshot({ path: join(evidenceDir, 'after-image-diag.png') });
  report.portraitDirectDiag = { beforeImgH: beforeDiagMetrics.imgH, afterImgH: afterDiagMetrics.imgH, panelH: afterDiagMetrics.panelRect.height };

  // Open language select menu & test M3 menu + keyboard navigation
  const langBtn = web.locator('#request-translate-host').locator('.rt-select-language .rt-select-button');
  await langBtn.click();
  await web.waitForTimeout(220);
  if (evidenceDir) await web.screenshot({ path: join(evidenceDir, 'after-menu.png') });

  const menuCheck = await web.evaluate(() => {
    const sr = document.getElementById('request-translate-host').shadowRoot;
    const langWrap = sr.querySelector('.rt-select-language');
    const btn = langWrap.querySelector('.rt-select-button');
    const menu = sr.querySelector('#rt-language-listbox');
    const chevron = btn.querySelector('svg');
    const selOpt = menu.querySelector('.rt-select-option[aria-selected="true"]');
    const selCheck = selOpt?.querySelector('.rt-select-check svg');
    const mr = menu.getBoundingClientRect();
    const csBtn = getComputedStyle(btn);
    const csChev = getComputedStyle(chevron);
    return {
      expanded: btn.getAttribute('aria-expanded'),
      caretColor: csBtn.caretColor,
      cursor: csBtn.cursor,
      chevTransform: csChev.transform,
      menuHidden: menu.hidden,
      menuInViewport: mr.left >= 0 && mr.right <= window.innerWidth && mr.bottom <= window.innerHeight,
      hasCheckSvg: Boolean(selCheck && parseFloat(getComputedStyle(selCheck.parentElement).opacity) > 0.9),
      optPadLeft: selOpt ? getComputedStyle(selOpt).paddingLeft : ''
    };
  });
  assert.equal(menuCheck.expanded, 'true');
  assert.ok(menuCheck.caretColor === 'rgba(0, 0, 0, 0)' || menuCheck.caretColor === 'transparent', `unexpected caretColor: ${menuCheck.caretColor}`);
  assert.equal(menuCheck.cursor, 'pointer');
  assert.ok(menuCheck.chevTransform.startsWith('matrix(-1'), `chevron did not rotate 180deg: ${menuCheck.chevTransform}`);
  assert.equal(menuCheck.menuHidden, false);
  assert.ok(menuCheck.menuInViewport, 'select menu overflowed viewport');
  assert.ok(menuCheck.hasCheckSvg, 'selected option missing check SVG');
  assert.equal(menuCheck.optPadLeft, '30px');

  // Keyboard navigation inside menu: ArrowDown + Escape
  await web.keyboard.press('ArrowDown');
  const keyNavFocus = await web.evaluate(() => {
    const sr = document.getElementById('request-translate-host').shadowRoot;
    const el = sr.activeElement;
    return el?.classList.contains('rt-select-option') ? el.textContent.trim() : '';
  });
  assert.ok(keyNavFocus.length > 0, 'ArrowDown should focus an option');
  await web.keyboard.press('Escape');
  const closedAfterEsc = await web.evaluate(() => {
    const sr = document.getElementById('request-translate-host').shadowRoot;
    return sr.querySelector('#rt-language-listbox').hidden;
  });
  assert.equal(closedAfterEsc, true);

  // Also test config select menu adaptive width for very long config name
  await web.locator('#request-translate-host').locator('.rt-select-config .rt-select-button').click();
  await web.waitForTimeout(160);
  const cfgMenuCheck = await web.evaluate(() => {
    const sr = document.getElementById('request-translate-host').shadowRoot;
    const menu = sr.querySelector('#rt-config-listbox');
    const opt = menu.querySelector('.rt-select-option');
    const mr = menu.getBoundingClientRect();
    return {
      menuW: mr.width,
      btnW: sr.querySelector('.rt-select-config .rt-select-button').getBoundingClientRect().width,
      optText: opt?.textContent || '',
      inViewport: mr.left >= 0 && mr.right <= window.innerWidth
    };
  });
  assert.ok(cfgMenuCheck.menuW >= cfgMenuCheck.btnW, 'config menu should expand beyond small trigger width when needed');
  assert.ok(cfgMenuCheck.inViewport);
  await web.keyboard.press('Escape');

  // Hide & restore [data-act="src"] (must genuinely hide image DOM box, not just toggle class)
  await web.locator('#request-translate-host').locator('[data-act="src"]').click();
  const hiddenSrc = await web.evaluate(() => {
    const sr = document.getElementById('request-translate-host').shadowRoot;
    const src = sr.querySelector('.rt-src');
    const img = sr.querySelector('.rt-srcimg');
    return {
      hasClass: src.classList.contains('hidden'),
      display: getComputedStyle(src).display,
      srcH: src.getBoundingClientRect().height,
      imgH: img ? img.getBoundingClientRect().height : -1
    };
  });
  assert.equal(hiddenSrc.hasClass, true);
  assert.equal(hiddenSrc.display, 'none', `hidden image .rt-src should have display:none, got ${hiddenSrc.display}`);
  assert.equal(hiddenSrc.srcH, 0, 'hidden image .rt-src should collapse to 0px height');
  assert.equal(hiddenSrc.imgH, 0, 'hidden image .rt-srcimg should collapse to 0px height');
  await web.locator('#request-translate-host').locator('[data-act="src"]').click();
  const shownSrc = await web.evaluate(() => {
    const sr = document.getElementById('request-translate-host').shadowRoot;
    const src = sr.querySelector('.rt-src');
    const img = sr.querySelector('.rt-srcimg');
    return {
      hasClass: src.classList.contains('hidden'),
      display: getComputedStyle(src).display,
      imgH: img ? img.getBoundingClientRect().height : 0
    };
  });
  assert.equal(shownSrc.hasClass, false);
  assert.equal(shownSrc.display, 'block');
  assert.ok(shownSrc.imgH >= 150, `restored image height too small: ${shownSrc.imgH}`);

  // 2. Small (96x48) not upscaled, Ultra-tall (160x960) & Ultra-wide (1200x160) contained
  for (const [label, cw, ch] of [['small', 96, 48], ['tall', 160, 960], ['wide', 1200, 160]]) {
    await writeClipboardCanvas(cw, ch);
    await triggerClipboardOcr();
    await web.waitForFunction(([w, h]) => {
      const sr = document.getElementById('request-translate-host')?.shadowRoot;
      const img = sr?.querySelector('.rt-src .rt-srcimg');
      return Boolean(img?.complete && img.naturalWidth === w && img.naturalHeight === h && !sr.querySelector('.rt-slot [data-act="detail-one"]')?.disabled);
    }, [cw, ch]);
    const m = await web.evaluate(() => {
      const sr = document.getElementById('request-translate-host').shadowRoot;
      const src = sr.querySelector('.rt-src');
      const img = sr.querySelector('.rt-srcimg');
      const ir = img.getBoundingClientRect();
      const srr = src.getBoundingClientRect();
      return {
        w: ir.width, h: ir.height, natW: img.naturalWidth, natH: img.naturalHeight,
        srcScrollH: src.scrollHeight, srcClientH: src.clientHeight,
        srcScrollW: src.scrollWidth, srcClientW: src.clientWidth,
        srcBoxH: srr.height, vh: window.innerHeight,
        fitsSrcW: ir.width <= srr.width + 1,
        ratioDiff: Math.abs((ir.width / ir.height) - (img.naturalWidth / img.naturalHeight))
      };
    });
    assert.ok(m.w <= cw + 0.5 && m.h <= ch + 0.5, `${label} upscaled: ${m.w}x${m.h} vs ${cw}x${ch}`);
    assert.ok(m.fitsSrcW, `${label} overflowed .rt-src width`);
    assert.ok(m.srcScrollW <= m.srcClientW + 1, `${label} caused horizontal scrollbar inside .rt-src`);
    assert.ok(m.srcBoxH <= Math.ceil(m.vh * 0.33) + 2, `${label} .rt-src exceeded 33vh: ${m.srcBoxH}`);
    if (label === 'tall') {
      assert.ok(m.srcScrollH > m.srcClientH, 'tall image exceeding 33vh must scroll vertically without vertical compression');
    } else {
      assert.ok(m.srcScrollH <= m.srcClientH + 1, `${label} image under 33vh must not cause vertical scrollbar`);
    }
    assert.ok(m.ratioDiff < 0.06, `${label} aspect ratio skewed: ${m.ratioDiff}`);
    report[label] = { w: Math.round(m.w), h: Math.round(m.h) };
  }

  // 3. External OCR mode + live EN switch
  await opt.evaluate(async () => {
    const { loadState, saveState } = await import(chrome.runtime.getURL('lib/store.js'));
    const st = await loadState();
    st.ocr.disabled = false;
    await saveState(st);
  });
  await writeClipboardCanvas(440, 180);
  await triggerClipboardOcr();
  await web.waitForFunction(() => {
    const sr = document.getElementById('request-translate-host')?.shadowRoot;
    const src = sr?.querySelector('.rt-src');
    const detail = sr?.querySelector('.rt-slot [data-act="detail-one"]');
    return Boolean(src?.textContent.includes('OCR recognized text') && sr.textContent.includes('Line 18') && detail && !detail.disabled);
  });
  const diagClosedNow = await web.evaluate(() => document.getElementById('request-translate-host').shadowRoot.querySelector('.rt-diag').hidden);
  if (diagClosedNow) {
    await web.locator('#request-translate-host').locator('.rt-slot [data-act="detail-one"]').click();
    await web.waitForTimeout(180);
  }
  const ocrDiagZh = await web.evaluate(() => document.getElementById('request-translate-host').shadowRoot.querySelector('.rt-diag').innerText);
  assert.ok(ocrDiagZh.includes('处理方式') && ocrDiagZh.includes('外置 OCR'), `expected external OCR zh diag, got: ${ocrDiagZh}`);
  if (evidenceDir) await web.locator('.rt-panel').screenshot({ path: join(evidenceDir, 'after-ocr-external.png') });

  // Switch live to English via rt_i18n storage pack
  await opt.evaluate(async (rawEn) => {
    const parsed = JSON.parse(rawEn);
    const strings = parsed.strings || parsed;
    await chrome.storage.local.set({ rt_i18n: { lang: 'en', strings, fetchedAt: Date.now() } });
  }, enPack);
  await web.waitForFunction(() => {
    const sr = document.getElementById('request-translate-host')?.shadowRoot;
    const t = sr?.querySelector('.rt-diag')?.innerText || '';
    return t.includes('External OCR') && t.includes('First token');
  });
  const ocrDiagEn = await web.evaluate(() => document.getElementById('request-translate-host').shadowRoot.querySelector('.rt-diag').innerText);
  assert.ok(ocrDiagEn.includes('Processing') && ocrDiagEn.includes('External OCR') && ocrDiagEn.includes('First token'), `live i18n EN diag mismatch: ${ocrDiagEn}`);
  if (evidenceDir) await web.locator('.rt-panel').screenshot({ path: join(evidenceDir, 'after-english-diag.png') });

  // 4. Region Shot flow via overlay drag (Direct Image mode so image preview renders for light/clamp checks)
  await opt.evaluate(async () => {
    const { loadState, saveState } = await import(chrome.runtime.getURL('lib/store.js'));
    const st = await loadState();
    st.ocr.disabled = true;
    await saveState(st);
  });
  await web.bringToFront();
  await worker.evaluate(async (p) => {
    const [tab] = await chrome.tabs.query({ url: `http://127.0.0.1:${p}/page*` });
    const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
    await chrome.tabs.sendMessage(tab.id, { type: 'rt-shot-translate', dataUrl });
  }, port);
  await web.waitForFunction(() => Boolean(document.querySelector('[data-rt-shot]')));
  await web.mouse.move(100, 120);
  await web.mouse.down();
  await web.mouse.move(360, 260, { steps: 6 });
  await web.mouse.up();
  await web.waitForFunction(() => {
    const sr = document.getElementById('request-translate-host')?.shadowRoot;
    const img = sr?.querySelector('.rt-src .rt-srcimg');
    const detail = sr?.querySelector('.rt-slot [data-act="detail-one"]');
    return Boolean(sr?.querySelector('.rt-panel.show') && img?.complete && img.naturalWidth >= 100 && detail && !detail.disabled);
  });
  report.regionShotVerified = true;

  // 5. Tooltip theme adaptation (dark vs light), single-line, zero double native title, circular icon buttons
  async function checkTooltipAndButtons(expectedMode) {
    const pinBtn = web.locator('#request-translate-host').locator('.rt-pin');
    const box = await pinBtn.boundingBox();
    await web.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await web.waitForTimeout(180);
    const tipState = await web.evaluate(() => {
      const host = document.getElementById('request-translate-host');
      const sr = host.shadowRoot;
      const tip = sr.querySelector('.rt-tooltip');
      const pin = sr.querySelector('.rt-pin');
      const tr = tip.getBoundingClientRect();
      const iconRadii = [...sr.querySelectorAll('.rt-btn, .rt-act')].map((el) => getComputedStyle(el).borderRadius);
      return {
        shown: tip.classList.contains('show') && !tip.hidden,
        text: tip.textContent.trim(),
        tipH: tr.height,
        inViewport: tr.left >= 4 && tr.right <= window.innerWidth - 4 && tr.top >= 4 && tr.bottom <= window.innerHeight - 4,
        pinNativeTitleWhileHovered: pin.getAttribute('title'),
        tipBg: getComputedStyle(tip).backgroundColor,
        tipFg: getComputedStyle(tip).color,
        hostOnSurface: getComputedStyle(host).getPropertyValue('--m3-on-surface').trim(),
        hostSurface: getComputedStyle(host).getPropertyValue('--m3-surface').trim(),
        iconRadii
      };
    });
    assert.equal(tipState.shown, true, `${expectedMode}: tooltip did not show`);
    assert.ok(tipState.tipH <= 32, `${expectedMode}: tooltip wrapped tall: ${tipState.tipH}`);
    assert.ok(tipState.inViewport, `${expectedMode}: tooltip clipped outside viewport`);
    assert.equal(tipState.pinNativeTitleWhileHovered, null, `${expectedMode}: double native title still present while hovered`);
    assert.deepEqual(parseCssRgb(tipState.tipBg), hexToRgb(tipState.hostOnSurface), `${expectedMode}: tooltip bg mismatch`);
    assert.deepEqual(parseCssRgb(tipState.tipFg), hexToRgb(tipState.hostSurface), `${expectedMode}: tooltip fg mismatch`);
    assert.ok(tipState.iconRadii.every((r) => r === '50%' || r === '16px'), `non-circular icon buttons: ${tipState.iconRadii}`);
    return tipState;
  }

  await checkTooltipAndButtons('dark-purple');

  await opt.evaluate(async () => {
    const { loadState, saveState } = await import(chrome.runtime.getURL('lib/store.js'));
    const st = await loadState();
    st.settings.theme = 'light';
    st.settings.themeColor = 'blue';
    await saveState(st);
  });
  await web.waitForTimeout(150);
  const lightTip = await checkTooltipAndButtons('light-blue');
  if (evidenceDir) await web.locator('.rt-panel').screenshot({ path: join(evidenceDir, 'after-light-tooltip.png') });
  await web.mouse.move(10, 10);
  await web.waitForTimeout(100);
  const restoredTitle = await web.evaluate(() => document.getElementById('request-translate-host').shadowRoot.querySelector('.rt-pin').getAttribute('title'));
  assert.ok(restoredTitle && restoredTitle.length > 0, 'title attribute should restore after pointerleave');

  // 6. Viewport height clamping (720 -> 440) + custom width 420 + Custom CSS
  await web.setViewportSize({ width: 1000, height: 440 });
  await opt.evaluate(async () => {
    const { loadState, saveState } = await import(chrome.runtime.getURL('lib/store.js'));
    const st = await loadState();
    st.settings.panelWidth = 420;
    st.settings.panelCss = '.rt-cfg { border-color: rgb(255, 0, 0) !important; }';
    await saveState(st);
  });
  await web.waitForFunction(() => getComputedStyle(document.getElementById('request-translate-host').shadowRoot.querySelector('.rt-select-button.rt-cfg')).borderTopColor === 'rgb(255, 0, 0)');
  const clamped = await web.evaluate(() => {
    const sr = document.getElementById('request-translate-host').shadowRoot;
    const panel = sr.querySelector('.rt-panel');
    const pr = panel.getBoundingClientRect();
    const img = sr.querySelector('.rt-srcimg');
    const ir = img.getBoundingClientRect();
    return {
      panelW: pr.width,
      panelH: pr.height,
      vh: window.innerHeight,
      inVh: pr.bottom <= window.innerHeight && pr.top >= 0,
      imgVisible: ir.height > 40,
      customCfgBorder: getComputedStyle(sr.querySelector('.rt-select-button.rt-cfg')).borderTopColor
    };
  });
  assert.ok(Math.abs(clamped.panelW - 420) <= 2, `width expected 420, got ${clamped.panelW}`);
  assert.ok(clamped.panelH <= clamped.vh - 10, `panel taller than 440px viewport: ${clamped.panelH}`);
  assert.ok(clamped.inVh, 'clamped panel outside viewport');
  assert.ok(clamped.imgVisible, 'image hidden in small viewport');
  assert.equal(clamped.customCfgBorder, 'rgb(255, 0, 0)', 'custom CSS should continue overriding .rt-cfg');

  // 7. Reset viewport & test normal text SSE + Multi-slot compare (`detail-one`, `rt-slot-x`, `busy`)
  await web.setViewportSize({ width: 1000, height: 720 });
  await opt.evaluate(async () => {
    const { loadState, saveState } = await import(chrome.runtime.getURL('lib/store.js'));
    const st = await loadState();
    st.settings.panelWidth = 320;
    st.settings.panelCss = '';
    st.settings.panelSlots = 2;
    st.settings.slotConfigs = ['vis-sse', 'vis-slow'];
    await saveState(st);
    await chrome.storage.local.remove('rt_i18n');
  });
  await web.reload();
  await web.waitForSelector('#request-translate-host', { state: 'attached' });
  await web.waitForTimeout(300);
  await web.bringToFront();
  await web.evaluate(() => {
    const el = document.getElementById('sel-text');
    const r = document.createRange();
    r.selectNodeContents(el);
    const s = window.getSelection();
    s.removeAllRanges(); s.addRange(r);
  });
  await worker.evaluate(async (p) => {
    const [tab] = await chrome.tabs.query({ url: `http://127.0.0.1:${p}/page*` });
    await chrome.tabs.sendMessage(tab.id, { type: 'rt-translate-selection', text: 'Panel Upgrade Test Headline' });
  }, port);
  await web.waitForFunction(() => {
    const sr = document.getElementById('request-translate-host')?.shadowRoot;
    const slots = sr?.querySelectorAll('.rt-slot') || [];
    return slots.length === 2 && [...slots].every((s) => s.dataset.state === 'done');
  });
  // Verify SSE chunk + second slot text rendered cleanly
  const sseText = await web.evaluate(() => document.getElementById('request-translate-host').shadowRoot.querySelector('.rt-slot').innerText);
  assert.ok(sseText.includes('Stream chunk 2 complete.'), `SSE output mismatch: ${sseText}`);
  // Test detail-one and rt-slot-x
  await web.locator('#request-translate-host').locator('.rt-slot [data-act="detail-one"]').first().click();
  await web.waitForTimeout(150);
  const multiDiagText = await web.evaluate(() => document.getElementById('request-translate-host').shadowRoot.querySelector('.rt-diag').innerText);
  assert.ok(!multiDiagText.includes('处理方式'), 'text translation diagnostics must not include image processing mode');
  await web.locator('#request-translate-host').locator('.rt-slot .rt-slot-x').first().click();
  await web.waitForTimeout(100);
  const slotCountAfterRemove = await web.evaluate(() => document.getElementById('request-translate-host').shadowRoot.querySelectorAll('.rt-slot').length);
  assert.equal(slotCountAfterRemove, 1);

  // 8. Unified src/out maxHeight rules: defaults 33/50, odd numbers (33/45/97), 0-limit, sum > 100, fixed-h, hide/restore & EN/ZH UI
  await opt.bringToFront();
  await opt.locator('[data-tab="settings"]').click();
  await opt.locator('.settings-entry').filter({ hasText: '面板' }).first().click();
  await opt.locator('#s-src-maxh').waitFor({ state: 'visible' });
  await opt.locator('#btn-pv-open').click();
  await opt.waitForFunction(() => Boolean(document.querySelector('#panel-preview')?.shadowRoot?.querySelector('.rt-panel.show')));

  const fieldCheck = await opt.evaluate(() => {
    const sSrc = document.getElementById('s-src-maxh');
    const sOut = document.getElementById('s-maxh');
    return {
      srcStep: sSrc.getAttribute('step'),
      outStep: sOut.getAttribute('step'),
      srcHelp: (sSrc.closest('.param-field') || sSrc.closest('.setting')).querySelector('.card-label').dataset.settingHelp,
      outHelp: (sOut.closest('.param-field') || sOut.closest('.setting')).querySelector('.card-label').dataset.settingHelp
    };
  });
  assert.equal(fieldCheck.srcStep, '1');
  assert.equal(fieldCheck.outStep, '1');
  assert.equal(fieldCheck.srcHelp, 'opt_hint_src_maxh');
  assert.equal(fieldCheck.outHelp, 'opt_hint_maxh');

  // Verify odd integers (45 / 97) validate cleanly, update preview CSS vars & sync live to webpage panel
  await opt.evaluate(() => {
    const setVal = (id, v) => {
      const el = document.getElementById(id);
      el.value = String(v);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    };
    setVal('s-src-maxh', 45);
    setVal('s-maxh', 97);
  });
  await opt.waitForFunction(() => {
    const pv = document.querySelector('#panel-preview')?.shadowRoot?.querySelector('.rt-panel');
    return pv?.style.getPropertyValue('--rt-src-max-h') === '45vh' && pv?.style.getPropertyValue('--rt-max-h') === '97vh';
  });
  const oddValid = await opt.evaluate(() => ({
    srcValid: document.getElementById('s-src-maxh').checkValidity?.() ?? true,
    outValid: document.getElementById('s-maxh').checkValidity?.() ?? true
  }));
  assert.equal(oddValid.srcValid, true);
  assert.equal(oddValid.outValid, true);

  // Sum > 100 in 520px viewport with long source & long result must stay within viewport & keep action bar accessible
  await web.bringToFront();
  await web.setViewportSize({ width: 960, height: 520 });
  await opt.evaluate(async () => {
    const { loadState, saveState } = await import(chrome.runtime.getURL('lib/store.js'));
    const st = await loadState();
    st.settings.panelSlots = 1;
    st.settings.slotConfigs = [];
    st.settings.panelWidth = 420;
    st.settings.panelHeight = 0;
    st.settings.srcMaxHeight = 80;
    st.settings.panelMaxHeight = 80;
    await saveState(st);
  });
  const longText = Array.from({ length: 30 }, (_, i) => `Source paragraph ${i + 1}: verifying long content allocation`).join('\n');
  await worker.evaluate(async ([p, txt]) => {
    const [tab] = await chrome.tabs.query({ url: `http://127.0.0.1:${p}/page*` });
    await chrome.tabs.sendMessage(tab.id, { type: 'rt-translate-selection', text: txt });
  }, [port, longText]);
  await web.waitForFunction(() => {
    const sr = document.getElementById('request-translate-host')?.shadowRoot;
    return sr?.querySelector('.rt-panel')?.style.getPropertyValue('--rt-src-max-h') === '80vh' && sr?.querySelector('.rt-slot')?.dataset.state === 'done';
  });
  const overSum = await web.evaluate(() => {
    const sr = document.getElementById('request-translate-host').shadowRoot;
    const p = sr.querySelector('.rt-panel');
    const src = sr.querySelector('.rt-src');
    const out = sr.querySelector('.rt-out');
    const acts = sr.querySelector('.rt-slot .rt-acts');
    return {
      panelBottom: Math.round(p.getBoundingClientRect().bottom),
      vh: window.innerHeight,
      srcScrollH: src.scrollHeight, srcClientH: src.clientHeight,
      outClientH: out.clientHeight,
      actsH: Math.round(acts.getBoundingClientRect().height)
    };
  });
  assert.ok(overSum.panelBottom <= overSum.vh, `panel overflowed 520px viewport: ${JSON.stringify(overSum)}`);
  assert.ok(overSum.srcScrollH > overSum.srcClientH, 'long source should scroll when constrained by viewport');
  assert.ok(overSum.outClientH >= 60 && overSum.actsH >= 28, `output/actions crowded out by source: ${JSON.stringify(overSum)}`);

  // srcMaxHeight = 0 live sync on open panel (no re-translate), and fixed panelHeight ignores vh caps
  await opt.evaluate(async () => {
    const { loadState, saveState } = await import(chrome.runtime.getURL('lib/store.js'));
    const st = await loadState();
    st.settings.srcMaxHeight = 0;
    st.settings.panelMaxHeight = 33;
    await saveState(st);
  });
  await web.waitForFunction(() => document.getElementById('request-translate-host').shadowRoot.querySelector('.rt-panel').classList.contains('no-src-max-h'));
  const zeroSrc = await web.evaluate(() => {
    const sr = document.getElementById('request-translate-host').shadowRoot;
    return {
      srcMax: getComputedStyle(sr.querySelector('.rt-src')).maxHeight,
      outClientH: sr.querySelector('.rt-out').clientHeight
    };
  });
  assert.equal(zeroSrc.srcMax, 'none');
  assert.ok(zeroSrc.outClientH >= 60, 'srcMaxHeight=0 must not starve translation output');

  await opt.evaluate(async () => {
    const { loadState, saveState } = await import(chrome.runtime.getURL('lib/store.js'));
    const st = await loadState();
    st.settings.panelHeight = 420;
    st.settings.srcMaxHeight = 12;
    st.settings.panelMaxHeight = 15;
    await saveState(st);
  });
  await web.waitForFunction(() => document.getElementById('request-translate-host').shadowRoot.querySelector('.rt-panel').classList.contains('fixed-h'));
  const fixedCheck = await web.evaluate(() => {
    const sr = document.getElementById('request-translate-host').shadowRoot;
    const p = sr.querySelector('.rt-panel');
    return {
      panelH: Math.round(p.getBoundingClientRect().height),
      srcH: Math.round(sr.querySelector('.rt-src').getBoundingClientRect().height),
      outH: Math.round(sr.querySelector('.rt-out').getBoundingClientRect().height)
    };
  });
  assert.ok(fixedCheck.panelH >= 400 && fixedCheck.srcH > Math.round(520 * 0.12) + 15 && fixedCheck.outH >= 150, `fixed-h should override 12vh/15vh limits: ${JSON.stringify(fixedCheck)}`);

  // Restore defaults via backup subpage #btn-reset and verify 33 / 50 + EN UI strings
  await opt.bringToFront();
  await opt.locator('.settings-entry').filter({ hasText: '备份' }).first().click();
  await opt.locator('#btn-reset').waitFor({ state: 'visible' });
  await opt.locator('#btn-reset').click();
  await opt.locator('#confirm-ok').waitFor({ state: 'visible' });
  await opt.locator('#confirm-ok').click();
  await opt.locator('.settings-entry').filter({ hasText: '面板' }).first().click();
  await opt.waitForFunction(() => document.getElementById('s-src-maxh').value === '33' && document.getElementById('s-maxh').value === '50');
  await opt.evaluate(async (rawEn) => {
    const parsed = JSON.parse(rawEn);
    await chrome.storage.local.set({ rt_i18n: { lang: 'en', strings: parsed.strings || parsed, fetchedAt: Date.now() } });
  }, enPack);
  await opt.waitForFunction(() => document.querySelector('label[for="s-src-maxh"]')?.textContent.includes('Maximum source height'));

  console.log('E2E_PANEL_UPGRADE_OK', JSON.stringify({ ...report, lightTipBg: lightTip.tipBg, clampedPanelH: Math.round(clamped.panelH), oddValid, overSum, fixedCheck }));
} finally {
  if (browser) await browser.close().catch(() => {});
  server.close();
  rmSync(profile, { recursive: true, force: true });
}
