/* 顶栏拖动 vs 点击。
   kniph 2026-12-09：「顶栏挤了 5 个按钮，想拖只能瞄准按钮之间的缝隙。」
   改成按住按钮也能拖，位移超过阈值才算拖动、并且吃掉那次点击。
   这里钉住四件事，都是这条手势最容易坏的地方：
     1. 按在按钮上拖 -> 面板跟着走，按钮不响应；
     2. 按在按钮上不动 -> 按钮照常点击（没被拖动逻辑吃掉）；
     3. 拖完一次之后，下一次正常点击还能生效（click 拦截没挂住）；
     4. 按钮之间的缝隙照样能拖（老行为不回归）。 */
import {chromium} from 'playwright-core';
import {mkdtempSync, mkdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import http from 'node:http';
import assert from 'node:assert/strict';

const server = http.createServer((req, res) => {
  if (req.url.startsWith('/translate')) {
    res.writeHead(200, {'content-type': 'application/json; charset=utf-8'});
    res.end(JSON.stringify({choices: [{message: {content: '我教授的课程'}}]}));
    return;
  }
  res.writeHead(200, {'content-type': 'text/html; charset=utf-8'});
  res.end('<p id="sample">我教的课</p>');
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
const ext = resolve(process.argv[2] || '.');
const ctx = await chromium.launchPersistentContext(mkdtempSync(join(tmpdir(), 'rt-drag-')), {
  executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  headless: true, viewport: {width: 1000, height: 700},
  args: ['--window-position=-933,-287', '--window-size=900,1200',
         '--disable-extensions-except=' + ext, '--load-extension=' + ext]
});

const checks = [];
function check(name, ok, detail) { checks.push({name, ok: !!ok, detail: detail === undefined ? '' : String(detail)}); }

try {
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const origin = sw.url().replace(/\/[^/]+$/, '');
  const opt = await ctx.newPage();
  await opt.goto(origin + '/options.html');
  await opt.waitForSelector('#cfg-list .cfg-item');
  await opt.evaluate(async p => {
    const {state} = await chrome.storage.local.get('state');
    const tpl = 'curl http://127.0.0.1:' + p + '/translate';
    for (const c of state.configs) { c.request = tpl; c.path = 'choices[0].message.content'; c.responseMode = 'json'; delete c.adapter; }
    Object.assign(state.settings, {panelWidth: 320, slotConfigs: [], showOriginal: true});
    await chrome.storage.local.set({state});
  }, port);

  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.goto('http://127.0.0.1:' + port + '/');
  await page.waitForSelector('#request-translate-host', {state: 'attached'});
  await page.waitForTimeout(600);
  await page.evaluate(() => {
    const range = document.createRange();
    range.selectNodeContents(document.querySelector('#sample'));
    const sel = getSelection(); sel.removeAllRanges(); sel.addRange(range);
    const r = range.getBoundingClientRect();
    document.dispatchEvent(new MouseEvent('mouseup', {bubbles: true, clientX: r.right - 1, clientY: r.top + 4}));
  });
  await page.locator('.rt-trigger').waitFor({state: 'visible'});
  await page.locator('.rt-trigger').click({force: true});
  await page.waitForFunction(() => document.querySelector('#request-translate-host').shadowRoot.querySelector('.rt-slot-b')?.textContent.includes('我教授的课程'));

  const pos = () => page.evaluate(() => {
    const panel = document.querySelector('#request-translate-host').shadowRoot.querySelector('.rt-panel');
    const r = panel.getBoundingClientRect();
    return {x: r.x, y: r.y, dragging: panel.classList.contains('rt-dragging')};
  });
  const centerOf = async sel => {
    const b = await page.locator(sel).boundingBox();
    return {x: b.x + b.width / 2, y: b.y + b.height / 2};
  };

  /* ---- 1. 按在按钮上拖动 ---- */
  const pin = await centerOf('.rt-head [data-act=pin]');
  const p0 = await pos();
  await page.mouse.move(pin.x, pin.y);
  await page.mouse.down();
  await page.mouse.move(pin.x + 20, pin.y + 14, {steps: 6});
  await page.mouse.move(pin.x + 60, pin.y + 44, {steps: 6});
  const during = await pos();
  await page.mouse.up();
  const p1 = await pos();
  check('按住按钮拖动：面板跟着走', Math.abs(p1.x - p0.x) >= 40, 'dx=' + Math.round(p1.x - p0.x));
  check('拖动途中带 rt-dragging（光标变抓手）', during.dragging === true, during.dragging);
  check('松手后 rt-dragging 清掉', p1.dragging === false, p1.dragging);
  check('拖动没有顺带触发「固定」按钮', await page.locator('.rt-head [data-act=pin]').evaluate(e => !e.classList.contains('on')), 'pin 仍是关');

  /* ---- 2. 拖完再正常点击，按钮必须照常响应 ---- */
  await page.locator('.rt-head [data-act=pin]').click();
  check('拖过一次之后，按钮还能正常点击', await page.locator('.rt-head [data-act=pin]').evaluate(e => e.classList.contains('on')), 'pin 已点亮');
  await page.locator('.rt-head [data-act=pin]').click();

  /* ---- 3. 按在按钮上不动 -> 仍是一次点击 ---- */
  const langBefore = await page.locator('.rt-select-language .rt-select-value').textContent();
  const cfgBtn = await centerOf('.rt-select-config .rt-select-button');
  const p2 = await pos();
  await page.mouse.move(cfgBtn.x, cfgBtn.y);
  await page.mouse.down();
  await page.mouse.move(cfgBtn.x + 2, cfgBtn.y + 1, {steps: 2});
  await page.mouse.up();
  const p3 = await pos();
  check('按住不动松手：面板没被挪动', Math.abs(p3.x - p2.x) < 1 && Math.abs(p3.y - p2.y) < 1, 'dx=' + Math.round(p3.x - p2.x));
  check('按住不动松手：下拉菜单正常弹出（点击没被吃掉）',
    await page.locator('.rt-select-menu:not([hidden])').count() === 1, '菜单已展开');
  check('弹出的是「翻译接口」这组，不是语言',
    await page.locator('.rt-select-config .rt-select-button').getAttribute('aria-expanded') === 'true',
    await page.locator('.rt-select-config .rt-select-button').getAttribute('aria-expanded'));
  check('语言没被误切', await page.locator('.rt-select-language .rt-select-value').textContent() === langBefore, langBefore);
  await page.keyboard.press('Escape');
  await page.waitForTimeout(120);

  /* ---- 4. 拖出去再拖回原处松手：仍然算拖动，不该触发点击 ---- */
  const close0 = await page.locator('.rt-head [data-act=pin]').evaluate(e => e.classList.contains('on'));
  const pin2 = await centerOf('.rt-head [data-act=pin]');
  const p4 = await pos();
  await page.mouse.move(pin2.x, pin2.y);
  await page.mouse.down();
  await page.mouse.move(pin2.x + 50, pin2.y, {steps: 6});
  await page.mouse.move(pin2.x, pin2.y, {steps: 6});
  await page.mouse.up();
  const pinAfter = await page.locator('.rt-head [data-act=pin]').evaluate(e => e.classList.contains('on'));
  const p5 = await pos();
  check('拖出去又拖回原处：按钮依旧不算被点击', pinAfter === close0, 'pin 状态未变');
  check('拖回原处后面板回到起点（夹取没把位置吃掉）', Math.abs(p5.x - p4.x) < 2, 'dx=' + Math.round(p5.x - p4.x));

  /* ---- 5. 按钮之间的缝隙照样能拖（老行为不回归） ---- */
  const gap = await page.evaluate(() => {
    const root = document.querySelector('#request-translate-host').shadowRoot;
    const head = root.querySelector('.rt-head');
    const r = head.getBoundingClientRect();
    const ctrls = [...head.querySelectorAll('.rt-select-button, .rt-btn')];
    for (let x = r.left + 3; x < r.right - 3; x += 2) {
      const y = r.top + r.height / 2;
      const el = root.elementFromPoint(x, y);
      if (!el || !el.closest || el.closest('.rt-select-button, .rt-btn')) continue;
      if (el.closest('[data-drag]')) return {x, y};
    }
    return null;
  });
  if (gap) {
    const p6 = await pos();
    const atGap = await page.evaluate(({x, y}) => {
      const root = document.querySelector('#request-translate-host').shadowRoot;
      const el = root.elementFromPoint(x, y);
      const panel = root.querySelector('.rt-panel');
      const r = panel.getBoundingClientRect();
      return {tag: el ? el.tagName + '.' + (el.className || '') : '(null)',
              inHead: !!(el && el.closest && el.closest('[data-drag]')),
              panel: {x: r.x, y: r.y, w: r.width, h: r.height}, vw: innerWidth, vh: innerHeight};
    }, gap);
    await page.mouse.move(gap.x, gap.y);
    await page.mouse.down();
    await page.mouse.move(gap.x - 45, gap.y - 30, {steps: 6});
    const midGap = await pos();
    await page.mouse.up();
    const p7 = await pos();
    check('按钮之间的缝隙照样能拖', Math.abs(p7.x - p6.x) >= 30,
      'dx=' + Math.round(p7.x - p6.x) + ' dy=' + Math.round(p7.y - p6.y) +
      ' | 落点 ' + atGap.tag + ' inHead=' + atGap.inHead +
      ' | 拖中 dragging=' + midGap.dragging +
      ' | 面板 ' + JSON.stringify(atGap.panel) + ' vp=' + atGap.vw + 'x' + atGap.vh);
  } else {
    check('按钮之间的缝隙照样能拖', false, '找不到空白落手点');
  }

  /* ---- 6. 拖动不该把顶栏文字刷成选中态 ---- */
  const selText = await page.evaluate(() => String(window.getSelection() || '').trim());
  check('拖动之后没有残留文字选中', selText === '' || selText === '我教的课', JSON.stringify(selText));

  check('页面没有抛错', errors.length === 0, errors.join(' | '));

  mkdirSync('test-results/panel', {recursive: true});
  await page.locator('.rt-panel').screenshot({path: 'test-results/panel/drag-after.png'});
} finally {
  const bad = checks.filter(c => !c.ok);
  for (const c of checks) console.log((c.ok ? '  ok   ' : '  FAIL ') + c.name + (c.detail ? '   [' + c.detail + ']' : ''));
  console.log('');
  await ctx.close(); server.close();
  if (bad.length) { console.log('拖动手势：' + bad.length + ' 项失败'); process.exit(1); }
  console.log('拖动手势：' + checks.length + ' 项通过');
}