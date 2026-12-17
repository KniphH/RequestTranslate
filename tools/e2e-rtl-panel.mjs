// RTL 面板 shadow root 内自定义下拉菜单 .rt-select-menu 与自定义气泡 .rt-tooltip 的
// 方向继承 / 几何定位回归测试。
//
// 独立可运行：node tools/e2e-rtl-panel.mjs [扩展目录，默认当前目录]
// 做法：无头 Edge + playwright-core 持久化【临时】profile 加载本扩展；本地 http 服务
// 提供 /rtl（整页 RTL）、/mixed（LTR 页面里的 RTL 段落，最尖锐的继承场景）、/ltr 三个
// 页面与 /translate 假接口；不依赖外网。结束自动关闭浏览器、删除临时 profile。
//
// 覆盖：
//  a) menu/tooltip 与 .rt-panel 的兄弟关系、root.querySelector('.rt-panel') 可取到；
//  b) 打开菜单 / tooltip 时 computed direction；关闭后切回 LTR 是否更新；
//  c) 菜单宽度测量（阿拉伯/希伯来/中文混排）、left/top 夹取、勾选与文字是否重叠、
//     tooltip 水平居中夹取与 320px 窄屏越界；
//  d) 语言包热切换为 ja 时，:lang(ja) ~ 兄弟选择器对 menu/tooltip 字体仍生效；
//  e) RTL 段落选区打开面板、配置/语言下拉、hover/focus 按钮 tooltip、窄屏边界；
//  f) 极矮视口（200–260px 高 / 320–360px 宽，含面板低位上翻）菜单/tooltip 纵向夹取；
//  g) 跨字体混排像素矩阵：canvas 测量 vs DOM 宽度（Ar/He/中/拉/emoji × 多字号），
//     以及真实菜单在多面板宽度下的夹取 / 勾选不重叠 / 无横向滚动；
//  h) options.html 预览面板 #panel-preview 内 RTL 下拉与 tooltip（预览无原生 RTL 入口，
//     测试直接写 panel.dir=rtl 覆盖共享代码路径）。
//
// 退出码：全部通过 0，有失败 1。

import { chromium } from 'playwright-core';
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import http from 'node:http';

const extDir = resolve(process.argv[2] || '.');
const edgeCandidates = [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
];
const edgePath = edgeCandidates.find((p) => existsSync(p));
if (!edgePath) {
  console.error('FAIL  未找到无头 Edge（msedge.exe），无法运行 e2e-rtl-panel');
  process.exit(1);
}

const RTL_PARAGRAPH =
  'هذا نص عربي طويل جداً للاختبار <span lang="he">זהו טקסט עברי ארוך מאוד לבדיקה</span> 中文混排测试文本';
const LTR_PARAGRAPH =
  'This is an English LTR paragraph used to verify direction switches back after closing the panel.';

const server = http.createServer((req, res) => {
  if (req.url.startsWith('/translate')) {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ choices: [{ message: { content: '译文结果 translation result' } }] }));
    return;
  }
  let body;
  if (req.url.startsWith('/rtl')) {
    body = `<!doctype html><html dir="rtl" lang="ar"><head><meta charset="utf-8"><title>rtl</title>
<style>body{margin:0;padding:24px;font-size:18px}p{width:640px;line-height:1.8}</style></head>
<body><p id="src-text">${RTL_PARAGRAPH}</p></body></html>`;
  } else if (req.url.startsWith('/ltr')) {
    body = `<!doctype html><html dir="ltr" lang="en"><head><meta charset="utf-8"><title>ltr</title>
<style>body{margin:0;padding:24px;font-size:18px}p{width:640px;line-height:1.8}</style></head>
<body><p id="src-text">${LTR_PARAGRAPH}</p></body></html>`;
  } else {
    body = `<!doctype html><html dir="ltr" lang="en"><head><meta charset="utf-8"><title>mixed</title>
<style>body{margin:0;padding:24px;font-size:18px}p{width:640px;line-height:1.8}</style></head>
<body>
<p id="src-rtl" dir="rtl">${RTL_PARAGRAPH}</p>
<p id="src-ltr" dir="ltr">${LTR_PARAGRAPH}</p>
</body></html>`;
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(body);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
const base = `http://127.0.0.1:${port}`;

const profileDir = mkdtempSync(join(tmpdir(), 'rt-e2e-rtl-panel-'));
const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: !!ok, detail: detail === undefined ? '' : String(detail) });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `  -- ${detail}`}`);
}
function approx(a, b, tol = 1) { return Math.abs(a - b) <= tol; }
function withinX(rect, vw, margin = 8) {
  return rect && rect.l >= margin - 1 && rect.r <= vw - margin + 1;
}

let ctx;
try {
  ctx = await chromium.launchPersistentContext(profileDir, {
    executablePath: edgePath,
    headless: true,
    viewport: { width: 1000, height: 760 },
    args: [
      `--disable-extensions-except=${extDir}`,
      `--load-extension=${extDir}`,
      '--no-first-run',
      '--no-default-browser-check',
    ],
  });
  const sw = ctx.serviceWorkers()[0] || (await ctx.waitForEvent('serviceworker', { timeout: 15000 }));
  const origin = sw.url().replace(/\/[^/]+$/, '');

  // ---- 配置本地翻译接口（避免外网），并准备 ja 语言包热切换素材 ----
  const jaPack = JSON.parse(readFileSync(join(extDir, 'i18n', 'ja.json'), 'utf8'));
  const optPage = await ctx.newPage();
  await optPage.goto(`${origin}/options.html`, { waitUntil: 'load' });
  await optPage.waitForSelector('#cfg-list .cfg-item', { timeout: 15000 });
  await optPage.evaluate(async (p) => {
    const { state } = await chrome.storage.local.get('state');
    const mk = (id, name) => ({
      id, name,
      request: `curl http://127.0.0.1:${p}/translate`,
      path: 'choices[0].message.content',
      responseMode: 'json',
      fallbacks: [],
    });
    state.configs = [
      mk('c1', '配置一 (短名称)'),
      mk('c2', '这是特别长而且需要在菜单中完整展示的示例配置名称阿拉伯文تكوينعربيعبريתצורה中文'),
      mk('c3', 'تكوين عربي طويل جداً جداً جداً جداً'),
    ];
    state.activeConfigId = 'c1';
    Object.assign(state.settings, {
      panelWidth: 320, panelHeight: 0, srcMaxHeight: 33, panelMaxHeight: 50,
      fontSize: 16, theme: 'dark', showOriginal: true, panelSlots: 1, slotConfigs: [],
    });
    await chrome.storage.local.set({ state });
  }, port);

  const pageErrors = [];
  const page = await ctx.newPage();
  page.on('pageerror', (e) => pageErrors.push(e.message));

  // ---- 通用辅助 ----
  async function selectText(id) {
    await page.evaluate((id) => {
      const node = document.getElementById(id).firstChild;
      const range = document.createRange();
      range.selectNodeContents(node);
      const sel = getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      const r = range.getBoundingClientRect();
      document.dispatchEvent(new MouseEvent('mouseup', {
        bubbles: true, clientX: r.right - 1, clientY: r.top + 4,
      }));
    }, id);
    await page.locator('.rt-trigger').waitFor({ state: 'visible', timeout: 5000 });
  }
  async function openPanel(id) {
    await selectText(id);
    await page.locator('.rt-trigger').click({ force: true });
    await page.waitForSelector('.rt-panel.show', { state: 'visible', timeout: 8000 });
    // 翻译结果不影响方向/几何断言，等不到 done 也继续（本地接口正常时会很快完成）
    await page.waitForFunction(
      () => document.getElementById('request-translate-host')
        ?.shadowRoot?.querySelector('.rt-slot[data-state="done"]'),
      { timeout: 8000 },
    ).catch(() => {});
    await page.waitForTimeout(150);
  }
  async function openConfigMenu() {
    await page.locator('#request-translate-host .rt-select-config .rt-select-button').click();
    await page.waitForSelector('#request-translate-host .rt-select-menu:not([hidden])', { state: 'visible', timeout: 5000 });
    await page.waitForTimeout(120);
  }
  async function closeMenu() {
    await page.keyboard.press('Escape');
    await page.waitForTimeout(120);
  }
  async function hoverSelector(selector) {
    await page.locator(selector).first().hover();
    await page.waitForSelector('#request-translate-host .rt-tooltip.show', { state: 'visible', timeout: 5000 });
    await page.waitForTimeout(120);
  }
  async function readState() {
    return page.evaluate(() => {
      const host = document.getElementById('request-translate-host');
      if (!host || !host.shadowRoot) return { missing: true };
      const sr = host.shadowRoot;
      const panel = sr.querySelector('.rt-panel');
      const menu = sr.querySelector('.rt-select-menu:not([hidden])');
      const tip = sr.querySelector('.rt-tooltip:not([hidden])');
      const dirOf = (el) => (el ? { attr: el.getAttribute('dir'), cs: getComputedStyle(el).direction } : null);
      const rectOf = (el) => {
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { l: r.left, t: r.top, r: r.right, b: r.bottom, w: r.width, h: r.height };
      };
      let option = null;
      if (menu) {
        const opt = menu.querySelector('[role=option][aria-selected="true"]') || menu.querySelector('[role=option]');
        if (opt) {
          const chk = opt.querySelector('.rt-select-check');
          const walker = document.createTreeWalker(opt, NodeFilter.SHOW_TEXT);
          const tn = walker.nextNode();
          const range = document.createRange();
          if (tn) range.selectNodeContents(tn);
          const tr = tn ? range.getBoundingClientRect() : null;
          const cr = chk.getBoundingClientRect();
          const or = opt.getBoundingClientRect();
          option = {
            textAlign: getComputedStyle(opt).textAlign,
            check: rectOf(chk),
            text: tr ? { l: tr.left, r: tr.right } : null,
            opt: rectOf(opt),
            overlap: tr ? !(tr.right <= cr.left + 1 || tr.left >= cr.right - 1) : null,
            checkInsetInlineStart: getComputedStyle(chk).insetInlineStart,
            scrollW: opt.scrollWidth,
            clientW: opt.clientWidth,
          };
        }
      }
      return {
        vw: innerWidth, vh: innerHeight,
        host: { attr: host.getAttribute('dir'), cs: getComputedStyle(host).direction },
        panel: dirOf(panel),
        panelLang: panel ? panel.getAttribute('lang') : null,
        menu: menu ? { ...dirOf(menu), rect: rectOf(menu) } : null,
        tip: tip ? { ...dirOf(tip), rect: rectOf(tip), text: tip.textContent } : null,
        option,
      };
    });
  }
  async function readStructure() {
    return page.evaluate(() => {
      const host = document.getElementById('request-translate-host');
      const sr = host.shadowRoot;
      const panel = sr.querySelector('.rt-panel');
      const menu = sr.querySelector('.rt-select-menu');
      const tip = sr.querySelector('.rt-tooltip');
      return {
        panelFound: !!panel,
        menuFound: !!menu,
        tipFound: !!tip,
        // shadow root 不是 Element，直接子节点的 parentElement 为 null，要用 parentNode
        menuParentIsShadow: !!(menu && menu.parentNode === sr),
        tipParentIsShadow: !!(tip && tip.parentNode === sr),
        menuSiblingOfPanel: !!(menu && panel && menu.parentNode === panel.parentNode),
        tipSiblingOfPanel: !!(tip && panel && tip.parentNode === panel.parentNode),
        querySelectorPanel: !!sr.querySelector('.rt-panel'),
      };
    });
  }
  async function measureMixedScripts() {
    return page.evaluate(() => {
      const sr = document.getElementById('request-translate-host').shadowRoot;
      const menu = sr.querySelector('.rt-select-menu');
      const ctx = document.createElement('canvas').getContext('2d');
      const cs = getComputedStyle(menu);
      ctx.font = `${cs.fontSize} ${cs.fontFamily}`;
      const samples = {
        arabic: 'تكوين عربي طويل جداً',
        hebrew: 'תצורה עברית ארוכה מאוד',
        chinese: '中文混排测试配置名称',
      };
      const out = {};
      for (const k of Object.keys(samples)) out[k] = ctx.measureText(samples[k]).width;
      return out;
    });
  }

  // ============ 1. 结构：menu/tooltip 是 .rt-panel 的 shadow 兄弟节点 ============
  await page.goto(`${base}/rtl`, { waitUntil: 'load' });
  await page.waitForSelector('#request-translate-host', { state: 'attached', timeout: 10000 });
  await page.waitForTimeout(300);
  const struct = await readStructure();
  check('a) .rt-panel 可由 root.querySelector(".rt-panel") 取到', struct.querySelectorPanel && struct.panelFound);
  check('a) .rt-select-menu 挂在 shadow root 下、是 .rt-panel 的兄弟节点',
    struct.menuFound && struct.menuParentIsShadow && struct.menuSiblingOfPanel,
    JSON.stringify(struct));
  check('a) .rt-tooltip 挂在 shadow root 下、是 .rt-panel 的兄弟节点',
    struct.tipFound && struct.tipParentIsShadow && struct.tipSiblingOfPanel,
    JSON.stringify(struct));

  // ============ 2. 整页 RTL：host/panel/menu/tooltip 方向 + 几何 ============
  await openPanel('src-text');
  let s = await readState();
  check('b) RTL 面板打开后 shadow host dir=rtl（属性与 computed）',
    s.host.attr === 'rtl' && s.host.cs === 'rtl', JSON.stringify(s.host));
  check('b) .rt-panel dir=rtl（属性与 computed）',
    s.panel && s.panel.attr === 'rtl' && s.panel.cs === 'rtl', JSON.stringify(s.panel));

  await openConfigMenu();
  s = await readState();
  check('b) RTL 菜单 computed direction=rtl',
    s.menu && s.menu.attr === 'rtl' && s.menu.cs === 'rtl', JSON.stringify(s.menu));
  check('c) RTL 菜单不溢出视口（左右各留 8px 夹取边距）',
    s.menu && withinX(s.menu.rect, s.vw) && s.menu.rect.w <= Math.min(360, s.vw - 16) + 1,
    s.menu ? JSON.stringify(s.menu.rect) : 'menu missing');
  check('c) RTL 菜单选项 text-align=start（逻辑属性，非物理 left）',
    s.option && s.option.textAlign === 'start', s.option && s.option.textAlign);
  check('c) RTL 勾选标记落在 inline-start（右侧）且与文字不重叠',
    s.option && s.option.overlap === false &&
      s.option.check && s.option.opt &&
      (s.option.opt.r - s.option.check.r) <= 24 &&
      s.option.checkInsetInlineStart === '8px',
    JSON.stringify(s.option));
  check('c) RTL 选中项短文本未被不必要省略（scrollWidth<=clientWidth）',
    s.option && s.option.scrollW <= s.option.clientW + 1,
    s.option && `${s.option.scrollW}/${s.option.clientW}`);

  const measures = await measureMixedScripts();
  check('c) canvas measureText 对阿拉伯/希伯来/中文混排均得到正宽度',
    Object.values(measures).every((w) => Number.isFinite(w) && w > 0), JSON.stringify(measures));

  // 菜单内长选项 → 兄弟节点 tooltip（RTL）
  await page.locator('#request-translate-host .rt-select-menu [role=option]')
    .filter({ hasText: '这是特别长' }).first().hover();
  await page.waitForSelector('#request-translate-host .rt-tooltip.show', { state: 'visible', timeout: 5000 });
  await page.waitForTimeout(120);
  s = await readState();
  check('b) RTL 菜单选项 tooltip（.rt-panel 外的兄弟目标）direction=rtl',
    s.tip && s.tip.attr === 'rtl' && s.tip.cs === 'rtl', JSON.stringify(s.tip));
  check('c) RTL 菜单选项 tooltip 不溢出视口',
    s.tip && withinX(s.tip.rect, s.vw), s.tip ? JSON.stringify(s.tip.rect) : 'tip missing');
  await closeMenu();

  // 语言下拉走同一套 mountSelects，单独断言一次方向与夹取
  await page.locator('#request-translate-host .rt-select-language .rt-select-button').click();
  await page.waitForSelector('#request-translate-host .rt-select-menu:not([hidden])', { state: 'visible', timeout: 5000 });
  await page.waitForTimeout(120);
  s = await readState();
  check('b) RTL 语言下拉菜单 direction=rtl 且不溢出视口',
    s.menu && s.menu.attr === 'rtl' && s.menu.cs === 'rtl' && withinX(s.menu.rect, s.vw),
    s.menu ? JSON.stringify({ dir: s.menu.cs, rect: s.menu.rect }) : 'menu missing');
  await closeMenu();

  // 面板内按钮 hover tooltip
  await hoverSelector('#request-translate-host .rt-head [data-act="close"]');
  s = await readState();
  check('b) RTL 面板按钮 hover tooltip direction=rtl',
    s.tip && s.tip.attr === 'rtl' && s.tip.cs === 'rtl', JSON.stringify(s.tip));
  check('c) RTL 面板按钮 tooltip 水平夹取在视口内',
    s.tip && withinX(s.tip.rect, s.vw), s.tip ? JSON.stringify(s.tip.rect) : 'tip missing');
  await page.mouse.move(0, 0);
  await page.waitForTimeout(150);

  // 键盘 focus tooltip（:focus-visible 路径）
  let focusTipOk = false;
  for (let i = 0; i < 4 && !focusTipOk; i += 1) {
    await page.keyboard.press('Tab');
    await page.waitForTimeout(180);
    const fs = await readState();
    if (fs.tip && fs.tip.cs === 'rtl') focusTipOk = true;
  }
  check('b) RTL 面板按钮键盘 focus tooltip direction=rtl', focusTipOk);
  // 注意：菜单关闭状态下 Escape 会直接关闭整个面板（content-shot 全局 keydown），
  // 这里不再按 Escape；鼠标移开后 focus 气泡会在下次点击/移动时自然隐藏。
  await page.mouse.move(0, 0);
  await page.waitForTimeout(150);

  // ============ 3. 运行时 panel.dir 改变，开着的菜单/气泡即时同步 ============
  await openConfigMenu();
  await page.evaluate(() => {
    const sr = document.getElementById('request-translate-host').shadowRoot;
    sr.querySelector('.rt-panel').dir = 'ltr'; // 模拟 Alt+T/右键重新开面板写入新方向
  });
  await page.waitForTimeout(150);
  s = await readState();
  check('b) 菜单开着时 panel.dir 改为 ltr，菜单与 host 即时同步为 ltr',
    s.menu && s.menu.attr === 'ltr' && s.menu.cs === 'ltr' && s.host.attr === 'ltr',
    JSON.stringify({ menu: s.menu && s.menu.attr, host: s.host.attr }));
  await page.evaluate(() => {
    const sr = document.getElementById('request-translate-host').shadowRoot;
    sr.querySelector('.rt-panel').dir = 'rtl';
  });
  await page.waitForTimeout(120);
  await closeMenu();

  // ============ 4. /mixed：LTR 页面 + RTL 段落（最尖锐继承场景）============
  await page.goto(`${base}/mixed`, { waitUntil: 'load' });
  await page.waitForSelector('#request-translate-host', { state: 'attached' });
  await page.waitForTimeout(300);

  // 4a. 面板尚未打开：先 hover 触发钮（panel.dir 还没写），tooltip 应按当前选区为 rtl
  await selectText('src-rtl');
  await hoverSelector('.rt-trigger');
  s = await readState();
  check('b) RTL 段落选区、面板打开前 hover 触发钮：tooltip 按选区方向为 rtl',
    s.tip && s.tip.attr === 'rtl' && s.tip.cs === 'rtl', JSON.stringify(s.tip));
  await page.mouse.move(0, 0);
  await page.waitForTimeout(120);

  // 4b. 打开面板，菜单/选项 tooltip 均 rtl
  await page.locator('.rt-trigger').click({ force: true });
  await page.waitForSelector('.rt-panel.show', { state: 'visible' });
  await page.waitForTimeout(200);
  s = await readState();
  check('b) mixed 页 RTL 段落：host/panel dir=rtl（host 不继承宿主页 ltr）',
    s.host.attr === 'rtl' && s.panel.attr === 'rtl', JSON.stringify({ host: s.host, panel: s.panel }));
  await openConfigMenu();
  s = await readState();
  check('b) mixed 页 RTL 段落：菜单 direction=rtl', s.menu && s.menu.cs === 'rtl', JSON.stringify(s.menu));
  await page.locator('#request-translate-host .rt-select-menu [role=option]')
    .filter({ hasText: '这是特别长' }).first().hover();
  await page.waitForSelector('#request-translate-host .rt-tooltip.show', { state: 'visible', timeout: 5000 });
  await page.waitForTimeout(120);
  s = await readState();
  check('b) mixed 页 RTL 段落：菜单选项 tooltip direction=rtl',
    s.tip && s.tip.cs === 'rtl', JSON.stringify(s.tip));
  await closeMenu();
  await page.locator('#request-translate-host .rt-head [data-act="close"]').click();
  await page.waitForTimeout(250);

  // 4c. 关闭后改选 LTR 段落：触发钮 tooltip 不能沿用旧的 rtl panel.dir
  await selectText('src-ltr');
  await hoverSelector('.rt-trigger');
  s = await readState();
  check('b) 关闭 RTL 面板后改选 LTR 段落：触发钮 tooltip 立即为 ltr（不沿用旧 dir）',
    s.tip && s.tip.attr === 'ltr' && s.tip.cs === 'ltr', JSON.stringify(s.tip));
  await page.mouse.move(0, 0);
  await page.waitForTimeout(120);
  await page.locator('.rt-trigger').click({ force: true });
  await page.waitForSelector('.rt-panel.show', { state: 'visible' });
  await page.waitForTimeout(200);
  s = await readState();
  check('b) 重开 LTR 面板：host/panel dir=ltr（关闭后切回已更新）',
    s.host.attr === 'ltr' && s.panel.attr === 'ltr', JSON.stringify({ host: s.host, panel: s.panel }));
  await openConfigMenu();
  s = await readState();
  check('b) 重开 LTR 面板：菜单 direction=ltr', s.menu && s.menu.cs === 'ltr', JSON.stringify(s.menu));
  check('c) LTR 菜单勾选落在 inline-start（左侧）且与文字不重叠',
    s.option && s.option.overlap === false &&
      s.option.check && s.option.opt &&
      (s.option.check.l - s.option.opt.l) <= 24 &&
      s.option.checkInsetInlineStart === '8px',
    JSON.stringify(s.option));
  await closeMenu();
  await page.locator('#request-translate-host .rt-head [data-act="close"]').click();
  await page.waitForTimeout(250);

  // ============ 5. 整页 LTR 导航：全新页面 menu/tooltip 均 ltr ============
  await page.goto(`${base}/ltr`, { waitUntil: 'load' });
  await page.waitForSelector('#request-translate-host', { state: 'attached' });
  await page.waitForTimeout(300);
  await openPanel('src-text');
  s = await readState();
  check('b) LTR 页面：host/panel dir=ltr', s.host.attr === 'ltr' && s.panel.attr === 'ltr',
    JSON.stringify({ host: s.host, panel: s.panel }));
  await openConfigMenu();
  s = await readState();
  check('b) LTR 页面：菜单 direction=ltr', s.menu && s.menu.cs === 'ltr', JSON.stringify(s.menu));
  await page.locator('#request-translate-host .rt-select-menu [role=option]')
    .filter({ hasText: '这是特别长' }).first().hover();
  await page.waitForSelector('#request-translate-host .rt-tooltip.show', { state: 'visible', timeout: 5000 });
  await page.waitForTimeout(120);
  s = await readState();
  check('b) LTR 页面：菜单选项 tooltip direction=ltr', s.tip && s.tip.cs === 'ltr', JSON.stringify(s.tip));
  check('c) LTR 页面 tooltip 不溢出视口', s.tip && withinX(s.tip.rect, s.vw), s.tip && JSON.stringify(s.tip.rect));
  await closeMenu();

  // ============ 6. 320px 窄屏：菜单与 tooltip 都不得溢出 ============
  const narrow = await ctx.newPage();
  await narrow.setViewportSize({ width: 320, height: 700 });
  narrow.on('pageerror', (e) => pageErrors.push(`narrow: ${e.message}`));
  await narrow.goto(`${base}/rtl`, { waitUntil: 'load' });
  await narrow.waitForSelector('#request-translate-host', { state: 'attached' });
  await narrow.waitForTimeout(300);
  await narrow.evaluate(() => {
    const node = document.getElementById('src-text').firstChild;
    const range = document.createRange();
    range.selectNodeContents(node);
    const sel = getSelection(); sel.removeAllRanges(); sel.addRange(range);
    const r = range.getBoundingClientRect();
    document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, clientX: r.right - 1, clientY: r.top + 4 }));
  });
  await narrow.locator('.rt-trigger').waitFor({ state: 'visible' });
  await narrow.locator('.rt-trigger').click({ force: true });
  await narrow.waitForSelector('.rt-panel.show', { state: 'visible' });
  await narrow.waitForTimeout(250);
  await narrow.locator('#request-translate-host .rt-select-config .rt-select-button').click();
  await narrow.waitForSelector('#request-translate-host .rt-select-menu:not([hidden])', { state: 'visible' });
  await narrow.waitForTimeout(150);
  const ns = await narrow.evaluate(() => {
    const sr = document.getElementById('request-translate-host').shadowRoot;
    const menu = sr.querySelector('.rt-select-menu:not([hidden])');
    const r = menu.getBoundingClientRect();
    return { vw: innerWidth, l: r.left, r: r.right, w: r.width, dir: getComputedStyle(menu).direction };
  });
  check('c) 320px 窄屏 RTL 菜单不溢出（left>=7 且 right<=313）',
    ns.dir === 'rtl' && ns.l >= 7 && ns.r <= ns.vw - 7 && ns.w <= ns.vw - 16 + 1,
    JSON.stringify(ns));
  await narrow.locator('#request-translate-host .rt-select-menu [role=option]')
    .filter({ hasText: '这是特别长' }).first().hover();
  await narrow.waitForSelector('#request-translate-host .rt-tooltip.show', { state: 'visible' });
  await narrow.waitForTimeout(150);
  const nt = await narrow.evaluate(() => {
    const sr = document.getElementById('request-translate-host').shadowRoot;
    const tip = sr.querySelector('.rt-tooltip:not([hidden])');
    const r = tip.getBoundingClientRect();
    return { vw: innerWidth, l: r.left, r: r.right, w: r.width, dir: getComputedStyle(tip).direction, attr: tip.getAttribute('dir') };
  });
  check('c) 320px 窄屏长文本 tooltip 不贴边/不溢出（回归旧 left 残留导致 right=320）',
    nt.dir === 'rtl' && nt.attr === 'rtl' && nt.l >= 7 && nt.r <= nt.vw - 7,
    JSON.stringify(nt));
  await narrow.locator('#request-translate-host .rt-head [data-act="close"]').hover();
  await narrow.waitForSelector('#request-translate-host .rt-tooltip.show', { state: 'visible' });
  await narrow.waitForTimeout(150);
  const nt2 = await narrow.evaluate(() => {
    const sr = document.getElementById('request-translate-host').shadowRoot;
    const tip = sr.querySelector('.rt-tooltip:not([hidden])');
    const r = tip.getBoundingClientRect();
    return { vw: innerWidth, l: r.left, r: r.right, dir: getComputedStyle(tip).direction };
  });
  check('c) 320px 窄屏面板按钮 tooltip 同样夹取在视口内',
    nt2.dir === 'rtl' && nt2.l >= 7 && nt2.r <= nt2.vw - 7, JSON.stringify(nt2));
  await narrow.close().catch(() => {});

  // ============ 6b. 富混排配置种子（极矮纵向 / 像素矩阵 / options 预览共用）============
  // 16 个配置名覆盖 Arabic / Hebrew / 中文 / Latin / emoji / 长单词 / 长数字，
  // 且数量足以把菜单撑到 maxHeight 触发内部滚动。
  const RICH_CONFIGS = [
    'تكوين عربي طويل جداً جداً جداً جداً جداً',
    'תצורה עברית ארוכה מאוד מאוד מאוד מאוד',
    '中文混排测试配置名称很长很长很长很长',
    'English mixed Latin long config name with many words and digits 1234567890',
    'مختلط Arabic العربية + Hebrew עברית + 中文 + English + emoji 🚀🎉🔥',
    '😀😁😂🤣😃😄😅😆😇🤔🤗🤩😎 emoji only long run',
    'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 long unbroken token',
    '配置名称 with spaces and 数字 9876543210 and punctuation —— ……「」',
    'עברית + العربية + 中文 + English + 日本語 + 한국어 multilingual',
    '短配置',
    'C1',
    'العربية فقط بدون أي لغة أخرى طويلة جداً',
    'עברית בלבד ארוכה מאוד מאוד מאוד מאוד מאוד',
    '中文只有中文很长很长很长很长很长很长很长',
    'a'.repeat(120),
    '1234567890'.repeat(12),
  ];
  await optPage.evaluate(async ({ names, port: p }) => {
    const { state } = await chrome.storage.local.get('state');
    state.configs = names.map((name, i) => ({
      id: 'rc' + (i + 1), name,
      request: `curl http://127.0.0.1:${p}/translate`,
      path: 'choices[0].message.content', responseMode: 'json', fallbacks: [],
    }));
    state.activeConfigId = 'rc1';
    Object.assign(state.settings, {
      panelWidth: 320, panelHeight: 0, srcMaxHeight: 33, panelMaxHeight: 50,
      fontSize: 16, theme: 'dark', showOriginal: true, panelSlots: 1, slotConfigs: [],
    });
    await chrome.storage.local.set({ state });
  }, { names: RICH_CONFIGS, port });
  await page.waitForTimeout(300);

  // 在指定视口打开 /rtl 面板并展开配置下拉；pushLow 时把面板头压到视口底部，
  // 制造“按钮下方空间不足、菜单向上翻转”的纵向场景。
  async function openRichMenuAt(w, h, pushLow) {
    const p = await ctx.newPage();
    p.on('pageerror', (e) => pageErrors.push(`f/g ${w}x${h}: ${e.message}`));
    await p.setViewportSize({ width: w, height: h });
    await p.goto(`${base}/rtl`, { waitUntil: 'load' });
    await p.waitForSelector('#request-translate-host', { state: 'attached', timeout: 10000 });
    await p.waitForTimeout(250);
    await p.evaluate(() => {
      const node = document.getElementById('src-text').firstChild;
      const range = document.createRange();
      range.selectNodeContents(node);
      const sel = getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      const r = range.getBoundingClientRect();
      document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, clientX: r.right - 1, clientY: r.top + 4 }));
    });
    await p.locator('.rt-trigger').waitFor({ state: 'visible', timeout: 8000 });
    await p.locator('.rt-trigger').click({ force: true });
    await p.waitForSelector('.rt-panel.show', { state: 'visible', timeout: 8000 });
    await p.waitForTimeout(200);
    if (pushLow) {
      await p.evaluate(() => {
        const sr = document.getElementById('request-translate-host').shadowRoot;
        const panel = sr.querySelector('.rt-panel');
        const btn = sr.querySelector('.rt-select-config .rt-select-button');
        const br = btn.getBoundingClientRect();
        const pr = panel.getBoundingClientRect();
        panel.style.top = (pr.top + (innerHeight - 60 - br.bottom)) + 'px';
      });
      await p.waitForTimeout(120);
    }
    await p.locator('#request-translate-host .rt-select-config .rt-select-button').click();
    await p.waitForSelector('#request-translate-host .rt-select-menu:not([hidden])', { state: 'visible', timeout: 8000 });
    await p.waitForTimeout(150);
    return p;
  }

  async function measureRichMenu(p) {
    return p.evaluate(() => {
      const sr = document.getElementById('request-translate-host').shadowRoot;
      const menu = sr.querySelector('.rt-select-menu:not([hidden])');
      const mr = menu.getBoundingClientRect();
      const opts = [...menu.querySelectorAll('[role=option]')].map((o) => {
        const chk = o.querySelector('.rt-select-check');
        const walker = document.createTreeWalker(o, NodeFilter.SHOW_TEXT);
        const tn = walker.nextNode();
        const range = document.createRange();
        if (tn) range.selectNodeContents(tn);
        const tr = tn ? range.getBoundingClientRect() : null;
        const cr = chk.getBoundingClientRect();
        return {
          overlap: tr ? !(tr.right <= cr.left + 1 || tr.left >= cr.right - 1) : false,
          clipped: o.scrollWidth > o.clientWidth + 1,
        };
      });
      return {
        dir: getComputedStyle(menu).direction,
        rect: { l: mr.left, t: mr.top, r: mr.right, b: mr.bottom, w: mr.width, h: mr.height },
        maxH: parseFloat(menu.style.maxHeight) || 0,
        scrollH: menu.scrollHeight, clientH: menu.clientHeight,
        scrollW: menu.scrollWidth, clientW: menu.clientWidth,
        overlapCount: opts.filter((o) => o.overlap).length,
        clippedCount: opts.filter((o) => o.clipped).length,
        optionCount: opts.length,
      };
    });
  }

  // 把“最宽的裁剪项”滚动到菜单可视区中央并触发 pointerover（只滚菜单自身，
  // 不调用 scrollIntoView，避免连带滚动页面触发菜单的 scroll 关闭逻辑）。
  async function tipOnWidestOption(p) {
    await p.evaluate(() => {
      const sr = document.getElementById('request-translate-host').shadowRoot;
      const menu = sr.querySelector('.rt-select-menu:not([hidden])');
      const opt = [...menu.querySelectorAll('[role=option]')]
        .sort((a, b) => b.scrollWidth - a.scrollWidth)[0];
      menu.scrollTop = Math.max(0, opt.offsetTop - menu.clientHeight / 2 + opt.offsetHeight / 2);
      const r = opt.getBoundingClientRect();
      opt.dispatchEvent(new PointerEvent('pointerover', {
        bubbles: true, cancelable: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2,
      }));
    });
    await p.waitForSelector('#request-translate-host .rt-tooltip.show', { state: 'visible', timeout: 5000 });
    await p.waitForTimeout(120);
    return p.evaluate(() => {
      const sr = document.getElementById('request-translate-host').shadowRoot;
      const tip = sr.querySelector('.rt-tooltip:not([hidden])');
      const r = tip.getBoundingClientRect();
      return { dir: getComputedStyle(tip).direction, l: r.left, t: r.top, r: r.right, b: r.bottom, w: r.width, h: r.height };
    });
  }

  // ============ f) 极矮视口（200–260px 高 / 320–360px 宽）纵向夹取 ============
  const verticalCases = [
    [320, 200, false], [320, 220, false], [320, 260, false], [360, 240, false],
    [320, 200, true], [320, 260, true],
  ];
  for (const [w, h, low] of verticalCases) {
    const p = await openRichMenuAt(w, h, low);
    const m = await measureRichMenu(p);
    const tag = `${w}x${h}${low ? ' 低位上翻' : ' 常规'}`;
    check(`f) ${tag} 菜单 direction=rtl 且四边不溢出视口(8px 边距)`,
      m.dir === 'rtl' && m.rect.l >= 7 && m.rect.r <= w - 7 && m.rect.t >= 7 && m.rect.b <= h - 7,
      JSON.stringify(m.rect));
    check(`f) ${tag} 菜单 maxHeight 按可用高度收缩、内部纵向滚动且无横向滚动`,
      m.maxH > 0 && m.clientH <= m.maxH + 2 && m.scrollW <= m.clientW + 1 && m.optionCount >= 10,
      `maxH=${m.maxH} clientH=${m.clientH} scrollH=${m.scrollH} scrollW=${m.scrollW}/${m.clientW}`);
    check(`f) ${tag} 菜单选项勾选与文字矩形不相交`, m.overlapCount === 0, `overlap=${m.overlapCount}`);
    const tip = await tipOnWidestOption(p);
    check(`f) ${tag} 菜单内 tooltip direction=rtl 且四边不溢出`,
      tip.dir === 'rtl' && tip.l >= 7 && tip.r <= w - 7 && tip.t >= 7 && tip.b <= h - 7,
      JSON.stringify(tip));
    await p.close().catch(() => {});
  }

  // ============ g) 跨字体混排像素级矩阵 ============
  // g1) canvas measureText 与真实 DOM 文本宽度在多文字系统 × 多字号下一致（测量原语正确性）
  const mp = await ctx.newPage();
  mp.on('pageerror', (e) => pageErrors.push(`g measure: ${e.message}`));
  await mp.goto(`${base}/rtl`, { waitUntil: 'load' });
  await mp.waitForSelector('#request-translate-host', { state: 'attached' });
  const matrix = await mp.evaluate(() => {
    const sr = document.getElementById('request-translate-host').shadowRoot;
    const fam = getComputedStyle(sr.querySelector('.rt-select-menu')).fontFamily;
    const samples = [
      'تكوين عربي طويل جداً',
      'תצורה עברית ארוכה מאוד',
      '中文混排测试配置名称',
      'English mixed Latin 1234567890',
      'مختلط عربي עברית 中文 🚀🎉',
      '😀😁😂🤣😃😄😅😆',
    ];
    const sizes = [12, 13.5, 16, 18];
    const span = document.createElement('span');
    span.style.cssText = 'position:fixed;left:-9999px;top:0;white-space:nowrap;';
    document.body.appendChild(span);
    const c = document.createElement('canvas').getContext('2d');
    let maxAbs = 0;
    const rows = [];
    for (const size of sizes) {
      c.font = `${size}px ${fam}`;
      span.style.font = `${size}px ${fam}`;
      for (const s of samples) {
        span.textContent = s;
        const dom = span.getBoundingClientRect().width;
        const cv = c.measureText(s).width;
        maxAbs = Math.max(maxAbs, Math.abs(cv - dom));
        rows.push({ size, cv: +cv.toFixed(1), dom: +dom.toFixed(1), d: +(cv - dom).toFixed(1) });
      }
    }
    span.remove();
    return { maxAbs, rows, fam };
  });
  check('g) canvas measureText 与 DOM 实际宽度在 Ar/He/中/拉/emoji/混排 × 12/13.5/16/18px 下一致(<=2px)',
    matrix.maxAbs <= 2 && matrix.rows.every((r) => r.cv > 0 && r.dom > 0),
    `maxAbs=${matrix.maxAbs} fam=${matrix.fam.slice(0, 48)}`);
  await mp.close().catch(() => {});

  // g2) 真实菜单在多个面板宽度下：夹取 / 勾选不重叠 / 无横向滚动
  const wp = await ctx.newPage();
  wp.on('pageerror', (e) => pageErrors.push(`g width: ${e.message}`));
  await wp.setViewportSize({ width: 1000, height: 760 });
  await wp.goto(`${base}/rtl`, { waitUntil: 'load' });
  await wp.waitForSelector('#request-translate-host', { state: 'attached' });
  await wp.waitForTimeout(250);
  await wp.evaluate(() => {
    const node = document.getElementById('src-text').firstChild;
    const range = document.createRange();
    range.selectNodeContents(node);
    const sel = getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    const r = range.getBoundingClientRect();
    document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, clientX: r.right - 1, clientY: r.top + 4 }));
  });
  await wp.locator('.rt-trigger').waitFor({ state: 'visible' });
  await wp.locator('.rt-trigger').click({ force: true });
  await wp.waitForSelector('.rt-panel.show', { state: 'visible' });
  await wp.waitForTimeout(200);
  for (const pw of [280, 320, 360]) {
    await wp.evaluate((w) => {
      document.getElementById('request-translate-host').shadowRoot.querySelector('.rt-panel').style.width = w + 'px';
    }, pw);
    await wp.waitForTimeout(120);
    await wp.locator('#request-translate-host .rt-select-config .rt-select-button').click();
    await wp.waitForSelector('#request-translate-host .rt-select-menu:not([hidden])', { state: 'visible' });
    await wp.waitForTimeout(120);
    const m = await measureRichMenu(wp);
    check(`g) 面板宽 ${pw}px：菜单不溢出、勾选不重叠、无横向滚动`,
      m.dir === 'rtl' && m.rect.l >= 7 && m.rect.r <= 993 && m.rect.t >= 7 && m.rect.b <= 753 &&
      m.overlapCount === 0 && m.scrollW <= m.clientW + 1 && m.optionCount >= 10,
      JSON.stringify(m.rect));
    await wp.keyboard.press('Escape');
    await wp.waitForTimeout(120);
  }
  await wp.close().catch(() => {});

  // ============ h) options.html 预览面板（#panel-preview）RTL ============
  // 预览模式下 content-shot 的选区监听被 RT_OPTIONS_PREVIEW 短路、panelDirection 恒为
  // 默认 ltr，options 也没有 RTL 开关，因此这里按任务允许直接写 panel.dir='rtl'，
  // 验证预览宿主里共享的 mountSelects / mountTooltips 方向与夹取。
  const pv = await ctx.newPage();
  pv.on('pageerror', (e) => pageErrors.push(`h preview: ${e.message}`));
  await pv.setViewportSize({ width: 1000, height: 760 });
  await pv.goto(`${origin}/options.html`, { waitUntil: 'load' });
  await pv.waitForSelector('#cfg-list .cfg-item', { timeout: 15000 });
  await pv.locator('mdui-tab[value="settings"]').first().click();
  await pv.waitForTimeout(300);
  await pv.locator('.settings-entry').filter({ hasText: '面板' }).first().click();
  await pv.waitForSelector('#s-src-maxh', { state: 'visible', timeout: 8000 });
  await pv.locator('#btn-pv-open').click();
  await pv.waitForFunction(
    () => Boolean(document.getElementById('panel-preview')?.shadowRoot?.querySelector('.rt-panel.show')),
    { timeout: 10000 },
  );
  await pv.waitForTimeout(300);
  await pv.evaluate(() => {
    document.getElementById('panel-preview').shadowRoot.querySelector('.rt-panel').dir = 'rtl';
  });
  await pv.waitForTimeout(200);
  const pvBase = await pv.evaluate(() => {
    const host = document.getElementById('panel-preview');
    const p = host.shadowRoot.querySelector('.rt-panel');
    return { hostAttr: host.getAttribute('dir'), panelAttr: p.getAttribute('dir'), panelCs: getComputedStyle(p).direction };
  });
  check('h) options 预览写 dir=rtl 后 host/panel computed=rtl',
    pvBase.hostAttr === 'rtl' && pvBase.panelAttr === 'rtl' && pvBase.panelCs === 'rtl',
    JSON.stringify(pvBase));

  await pv.evaluate(() => {
    document.getElementById('panel-preview').shadowRoot.querySelector('.rt-select-config .rt-select-button').click();
  });
  await pv.waitForFunction(
    () => Boolean(document.getElementById('panel-preview')?.shadowRoot?.querySelector('.rt-select-menu:not([hidden])')),
    { timeout: 5000 },
  );
  await pv.waitForTimeout(150);
  const pvMenu = await pv.evaluate(() => {
    const sr = document.getElementById('panel-preview').shadowRoot;
    const m = sr.querySelector('.rt-select-menu:not([hidden])');
    const r = m.getBoundingClientRect();
    return {
      dir: getComputedStyle(m).direction, attr: m.getAttribute('dir'),
      l: r.left, t: r.top, r: r.right, b: r.bottom,
      vw: innerWidth, vh: innerHeight, opts: m.querySelectorAll('[role=option]').length,
    };
  });
  check('h) options 预览配置下拉 direction=rtl、选项已渲染且不溢出视口',
    pvMenu.dir === 'rtl' && pvMenu.attr === 'rtl' && pvMenu.opts >= 10 &&
    pvMenu.l >= 7 && pvMenu.r <= pvMenu.vw - 7 && pvMenu.t >= 7 && pvMenu.b <= pvMenu.vh - 7,
    JSON.stringify(pvMenu));

  // 预览宿主嵌在设置卡片的层叠上下文里，真实鼠标命中不稳；用合成 pointerover 触发
  // 同一个 tooltip 监听（共享 positionTip/resolveTipDir），选最宽裁剪项保证有气泡。
  await pv.evaluate(() => {
    const sr = document.getElementById('panel-preview').shadowRoot;
    const m = sr.querySelector('.rt-select-menu:not([hidden])');
    const opt = [...m.querySelectorAll('[role=option]')]
      .sort((a, b) => b.scrollWidth - a.scrollWidth)[0];
    m.scrollTop = Math.max(0, opt.offsetTop - m.clientHeight / 2 + opt.offsetHeight / 2);
    const r = opt.getBoundingClientRect();
    opt.dispatchEvent(new PointerEvent('pointerover', {
      bubbles: true, cancelable: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2,
    }));
  });
  await pv.waitForFunction(
    () => Boolean(document.getElementById('panel-preview')?.shadowRoot?.querySelector('.rt-tooltip.show')),
    { timeout: 5000 },
  );
  await pv.waitForTimeout(150);
  const pvTip = await pv.evaluate(() => {
    const sr = document.getElementById('panel-preview').shadowRoot;
    const t = sr.querySelector('.rt-tooltip:not([hidden])');
    const r = t.getBoundingClientRect();
    return {
      dir: getComputedStyle(t).direction, attr: t.getAttribute('dir'),
      l: r.left, t: r.top, r: r.right, b: r.bottom, vw: innerWidth, vh: innerHeight,
    };
  });
  check('h) options 预览菜单 tooltip direction=rtl 且不溢出视口',
    pvTip.dir === 'rtl' && pvTip.attr === 'rtl' &&
    pvTip.l >= 7 && pvTip.r <= pvTip.vw - 7 && pvTip.t >= 7 && pvTip.b <= pvTip.vh - 7,
    JSON.stringify(pvTip));

  await pv.mouse.move(0, 0);
  await pv.waitForTimeout(120);
  await pv.evaluate(() => {
    document.getElementById('panel-preview').shadowRoot.querySelector('.rt-select-language .rt-select-button').click();
  });
  await pv.waitForFunction(
    () => Boolean(document.getElementById('panel-preview')?.shadowRoot?.querySelector('.rt-select-menu:not([hidden])')),
    { timeout: 5000 },
  );
  await pv.waitForTimeout(150);
  const pvLang = await pv.evaluate(() => {
    const sr = document.getElementById('panel-preview').shadowRoot;
    const m = sr.querySelector('.rt-select-menu:not([hidden])');
    const r = m.getBoundingClientRect();
    return {
      dir: getComputedStyle(m).direction, l: r.left, t: r.top, r: r.right, b: r.bottom,
      vw: innerWidth, vh: innerHeight, opts: m.querySelectorAll('[role=option]').length,
    };
  });
  check('h) options 预览语言下拉 direction=rtl 且不溢出视口',
    pvLang.dir === 'rtl' && pvLang.opts >= 1 &&
    pvLang.l >= 7 && pvLang.r <= pvLang.vw - 7 && pvLang.t >= 7 && pvLang.b <= pvLang.vh - 7,
    JSON.stringify(pvLang));
  await pv.close().catch(() => {});

  // ============ 7. ja 语言包热切换：:lang(ja) ~ 兄弟字体仍生效 ============
  await page.bringToFront().catch(() => {});
  await optPage.evaluate(async (pack) => { await chrome.storage.local.set({ rt_i18n: pack }); }, jaPack);
  await page.waitForFunction(
    () => document.getElementById('request-translate-host')?.shadowRoot
      ?.querySelector('.rt-panel')?.getAttribute('lang') === 'ja',
    { timeout: 8000 },
  );
  await page.waitForTimeout(200);
  await openConfigMenu();
  s = await readState();
  const jaMenuFont = await page.evaluate(() => {
    const sr = document.getElementById('request-translate-host').shadowRoot;
    return getComputedStyle(sr.querySelector('.rt-select-menu')).fontFamily;
  });
  check('d) 热切换 ja 后菜单 :lang(ja)~ 字体生效（Yu Gothic/Meiryo）',
    /Yu Gothic|Meiryo/.test(jaMenuFont), jaMenuFont);
  await closeMenu();
  await hoverSelector('#request-translate-host .rt-head [data-act="close"]');
  const jaTipFont = await page.evaluate(() => {
    const sr = document.getElementById('request-translate-host').shadowRoot;
    const tip = sr.querySelector('.rt-tooltip:not([hidden])');
    return tip ? getComputedStyle(tip).fontFamily : '';
  });
  check('d) 热切换 ja 后 tooltip :lang(ja)~ 字体仍生效（兄弟选择器未被破坏）',
    /Yu Gothic|Meiryo/.test(jaTipFont), jaTipFont);

  check('e) 整个过程无页面脚本错误', pageErrors.length === 0, pageErrors.join(' | '));
} catch (e) {
  check('测试执行异常', false, e && e.stack ? e.stack : String(e));
} finally {
  await ctx?.close().catch(() => {});
  server.close();
  rmSync(profileDir, { recursive: true, force: true });
}

const failed = results.filter((r) => !r.ok);
console.log(`\n==== e2e-rtl-panel: ${results.length - failed.length}/${results.length} PASS, ${failed.length} FAIL ====`);
process.exit(failed.length ? 1 : 0);
