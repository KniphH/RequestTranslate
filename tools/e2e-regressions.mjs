#!/usr/bin/env node
/**
 * 回归测试（2026-12-17）：三个由前几轮优化引入的真实用户回归。
 *  1) 原生 toolbar popup 宽度：修复 body { width: min(400px, 100vw) } 导致真实 action popup
 *     按内容定宽时被压成竖条；用窄视口 + CSS 规则双重验证（固定 400px）。
 *  2) prefers-reduced-motion: reduce 下，网页里 .rt-trigger 悬停仍须 scale(1.08)（不能被压成 none）。
 *  3) 同一媒体块去掉 !important / .rt-trigger 覆盖后，用户自定义面板 CSS 的
 *     `.rt-head` / `.rt-acts` / `.rt-foot` transition 仍生效（calculated style 来自用户 CSS）。
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright-core';

const extDir = resolve(process.argv[2] || '.');
const edgePath = process.env.RT_STAGE02_EDGE || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const popupCss = readFileSync(join(extDir, 'lib', 'popup-ui.css'), 'utf8');
const panelCoreSrc = readFileSync(join(extDir, 'lib', 'panel-core.js'), 'utf8');

let passed = 0, failed = 0;
const failures = [];
function check(name, ok, detail) {
  if (ok) { passed++; console.log(`PASS  ${name}`); }
  else { failed++; failures.push(name); console.log(`FAIL  ${name}  -- ${detail === undefined ? '' : detail}`); }
}

// 用户自定义 CSS（从用户提供的样式表裁出与回归相关的关键规则，选择器/属性保持原样）。
const USER_PANEL_CSS = `
#rt-panel .rt-head {
  box-sizing: border-box;
  height: 0;
  padding: 0 6px 0 8px;
  overflow: hidden;
  transition: height .4s cubic-bezier(.2, 0, 0, 1), padding .4s cubic-bezier(.2, 0, 0, 1);
}
#rt-panel:hover .rt-head { height: 46px; padding: 8px 5px 6px; }
#rt-panel .rt-head > * { opacity: 0; transition: opacity .3s; }
#rt-panel:hover .rt-head > * { opacity: 1; }
#rt-panel .rt-acts {
  box-sizing: border-box;
  height: 0;
  margin-top: 0 !important;
  overflow: hidden;
  opacity: 0;
  transition: height .4s cubic-bezier(.2, 0, 0, 1), opacity .3s, margin-top .4s cubic-bezier(.2, 0, 0, 1);
}
#rt-panel .rt-slot:hover .rt-acts,
#rt-panel .rt-acts:hover,
#rt-panel .rt-slot:has(:focus-visible) .rt-acts {
  height: 32px;
  margin-top: .35em !important;
  opacity: 1;
}
#rt-panel .rt-foot {
  box-sizing: border-box;
  height: 0;
  padding: 0 16px;
  overflow: hidden;
  opacity: 0;
  transition: height .4s cubic-bezier(.2, 0, 0, 1), padding .4s cubic-bezier(.2, 0, 0, 1), opacity .3s;
}
#rt-panel:hover .rt-foot { height: calc(var(--rt-fs-xs, 14px) * 1.7 + 13px); padding: 4px 16px 8px; opacity: 1; }
`;

// ---------- 静态断言：直接钉住两个 CSS 根因，避免只在宽视口里“碰巧通过” ----------
const bodyRule = (popupCss.match(/(?:^|\n)\s*body\s*\{[^}]*\}/) || [''])[0];
check('popup-ui.css 的 body 固定 400px', /\bwidth\s*:\s*400px\b/.test(bodyRule), bodyRule);
check('popup-ui.css 不再用 100vw / min() 定宽', !/100vw|min\(\s*400px/.test(bodyRule), bodyRule);
const reducedBlock = (panelCoreSrc.match(/@media \(prefers-reduced-motion: reduce\) \{[\s\S]*?\n\}/) || [''])[0].replace(/\/\*[\s\S]*?\*\//g, '');
check('reduced-motion 块不再包含 .rt-trigger 选择器', !/\.rt-trigger\b/.test(reducedBlock), reducedBlock.slice(0, 200));
check('reduced-motion 块没有 !important 过渡覆盖', !/!important/.test(reducedBlock), reducedBlock.slice(0, 200));

const server = http.createServer((req, res) => {
  if (req.url === '/translate') {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ choices: [{ message: { content: '你好，世界' } }] }));
    return;
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>rt regression</title>
    <style>body{padding:80px;font-size:18px;line-height:1.8;background:#fff;color:#111}#sample{max-width:420px}</style>
    </head><body><p id="sample">这是一段用来触发划词翻译触发钮的测试文本，确保长度足够并包含中文与 English words 123。</p></body></html>`);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
const base = `http://127.0.0.1:${port}`;
const profileDir = mkdtempSync(join(tmpdir(), 'rt-e2e-regressions-'));

let ctx;
try {
  ctx = await chromium.launchPersistentContext(profileDir, {
    executablePath: edgePath,
    headless: true,
    viewport: { width: 1000, height: 760 },
    args: [`--disable-extensions-except=${extDir}`, `--load-extension=${extDir}`, '--no-first-run', '--no-default-browser-check'],
  });
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker', { timeout: 15000 });
  const origin = sw.url().replace(/\/[^/]+$/, '');

  // ---- 1) 原生 toolbar popup：窄视口下 body 仍必须 400px（旧 min(400px,100vw) 会变成视口宽） ----
  const popup = await ctx.newPage();
  const popupErrors = [];
  popup.on('pageerror', (e) => popupErrors.push(e.message));
  await popup.setViewportSize({ width: 300, height: 600 });
  await popup.goto(`${origin}/popup.html`, { waitUntil: 'load' });
  await popup.waitForSelector('#txt', { timeout: 10000 });
  // 真实 action popup 的视口由内容宽度撑开；普通标签页里 300px 视口会被 @supports 里的
  // `body { max-width: 100% }` 合法地钳到 300px，掩盖不了宽度规则本身的问题。
  // 这里在窄视口下先中和这条仅用于旧浏览器的 max-width 保护，再量 body/容器实际宽度：
  // 固定 400px 会保持 400px；上一版 min(400px, 100vw) / max-width:100vw 会塌成 300px。
  await popup.addStyleTag({ content: 'body { max-width: none !important; }' });
  const popupMetrics = await popup.evaluate(() => {
    const cs = getComputedStyle(document.body);
    return {
      bodyWidth: cs.width,
      bodyMaxWidth: cs.maxWidth,
      docScrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
      frameWidth: document.querySelector('.popup-frame')?.getBoundingClientRect().width || 0,
    };
  });
  check('popup 窄视口(300px)下 body 计算宽度仍为 400px', popupMetrics.bodyWidth === '400px', JSON.stringify(popupMetrics));
  check('popup 布局容器宽度 >= 400px（未被压成竖条）', popupMetrics.frameWidth >= 400, JSON.stringify(popupMetrics));
  check('popup 加载无脚本错误', popupErrors.length === 0, popupErrors.join('; '));

  // ---- 种子：本地翻译配置 + 用户自定义面板 CSS ----
  const opt = await ctx.newPage();
  await opt.goto(`${origin}/options.html`, { waitUntil: 'load' });
  await opt.waitForSelector('#cfg-list .cfg-item', { timeout: 15000 });
  await opt.evaluate(async ({ p, css }) => {
    const { state } = await chrome.storage.local.get('state');
    const cfg = {
      id: 'regression-mock', name: 'Regression Mock',
      request: `curl http://127.0.0.1:${p}/translate`, path: 'choices[0].message.content', responseMode: 'json', fallbacks: [],
    };
    state.configs = [cfg];
    state.activeConfigId = cfg.id;
    state.vars = [];
    Object.assign(state.settings, {
      panelWidth: 320, panelHeight: 0, fontSize: 16, theme: 'dark', showOriginal: false,
      panelSlots: 1, slotConfigs: [], panelCss: css,
    });
    await chrome.storage.local.set({ state });
  }, { p: port, css: USER_PANEL_CSS });
  await opt.close();

  // ---- 2) & 3) 真实网页 + prefers-reduced-motion: reduce ----
  const page = await ctx.newPage();
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(e.message));
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto(base, { waitUntil: 'load' });
  await page.waitForFunction(() => !!document.getElementById('request-translate-host'), { timeout: 10000 });

  async function selectSample() {
    await page.evaluate(() => {
      const el = document.getElementById('sample');
      const range = document.createRange();
      range.selectNodeContents(el.firstChild);
      const sel = getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      const r = range.getBoundingClientRect();
      document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, clientX: r.right - 1, clientY: r.top + 4 }));
    });
    await page.locator('#request-translate-host .rt-trigger').waitFor({ state: 'visible', timeout: 5000 });
  }
  await selectSample();
  const reduced = await page.evaluate(() => matchMedia('(prefers-reduced-motion: reduce)').matches);
  check('页面命中 prefers-reduced-motion: reduce', reduced === true);

  const trigger = page.locator('#request-translate-host .rt-trigger').first();
  const triggerBefore = await page.evaluate(() => {
    const t = document.getElementById('request-translate-host').shadowRoot.querySelector('.rt-trigger');
    const cs = getComputedStyle(t);
    return { transform: cs.transform, transition: cs.transition };
  });
  await trigger.hover();
  await page.waitForTimeout(260);
  const triggerAfter = await page.evaluate(() => {
    const t = document.getElementById('request-translate-host').shadowRoot.querySelector('.rt-trigger');
    const cs = getComputedStyle(t);
    return { transform: cs.transform, transition: cs.transition };
  });
  const scaleAfter = triggerAfter.transform !== 'none' && /matrix\(([^)]+)\)/.test(triggerAfter.transform)
    ? Number(triggerAfter.transform.match(/matrix\(([^,]+),/)[1]) : 0;
  check('reduced-motion 下触发钮基础 transform 未被压掉', triggerBefore.transform === 'none' || triggerBefore.transform === 'matrix(1, 0, 0, 1, 0, 0)', JSON.stringify(triggerBefore));
  check('reduced-motion 下悬停仍 scale(1.08)', Math.abs(scaleAfter - 1.08) < 0.02, JSON.stringify(triggerAfter));
  check('reduced-motion 下触发钮 transition 未被强制 none', triggerAfter.transition !== 'none' && /transform/.test(triggerAfter.transition), JSON.stringify(triggerAfter));

  // 点开面板，检查用户自定义 CSS 三个区域的 transition 是否保留
  await trigger.click({ force: true });
  await page.waitForSelector('#request-translate-host .rt-panel.show', { state: 'visible', timeout: 8000 });
  await page.waitForFunction(() => !!document.getElementById('request-translate-host').shadowRoot.querySelector('.rt-slot'), { timeout: 8000 }).catch(() => {});
  await page.waitForTimeout(200);
  const customTransitions = await page.evaluate(() => {
    const sr = document.getElementById('request-translate-host').shadowRoot;
    const pick = (sel) => {
      const el = sr.querySelector(sel);
      if (!el) return null;
      const cs = getComputedStyle(el);
      return { transitionProperty: cs.transitionProperty, transitionDuration: cs.transitionDuration, height: cs.height, opacity: cs.opacity };
    };
    return { head: pick('.rt-head'), acts: pick('.rt-acts'), foot: pick('.rt-foot') };
  });
  const hasProp = (v, p) => !!v && v.transitionProperty.split(',').map((s) => s.trim()).includes(p) && !/transitionProperty:\s*none/.test('');
  check('用户 CSS：.rt-head transition 含 height/padding', !!customTransitions.head && hasProp(customTransitions.head, 'height') && hasProp(customTransitions.head, 'padding'), JSON.stringify(customTransitions.head));
  check('用户 CSS：.rt-acts transition 含 height/opacity/margin-top', !!customTransitions.acts && hasProp(customTransitions.acts, 'height') && hasProp(customTransitions.acts, 'opacity') && hasProp(customTransitions.acts, 'margin-top'), JSON.stringify(customTransitions.acts));
  check('用户 CSS：.rt-foot transition 含 height/padding/opacity', !!customTransitions.foot && hasProp(customTransitions.foot, 'height') && hasProp(customTransitions.foot, 'padding') && hasProp(customTransitions.foot, 'opacity'), JSON.stringify(customTransitions.foot));

  // 默认无反馈时 .rt-foot 带 hidden；用户自定义 CSS 会在有反馈时让它过渡展开，
  // 这里解除 hidden 以验证悬停规则（高度/透明度）确实能接管。
  await page.evaluate(() => {
    const f = document.getElementById('request-translate-host').shadowRoot.querySelector('.rt-foot');
    if (f) f.hidden = false;
  });
  // 悬停面板：用户 CSS 的展开高度生效（head/foot 均能从 0 过渡展开）
  await page.locator('#request-translate-host .rt-panel').hover();
  await page.waitForTimeout(650);
  const hovered = await page.evaluate(() => {
    const sr = document.getElementById('request-translate-host').shadowRoot;
    const h = sr.querySelector('.rt-head'); const a = sr.querySelector('.rt-acts'); const f = sr.querySelector('.rt-foot');
    const r = (el) => el ? { h: el.getBoundingClientRect().height, op: getComputedStyle(el).opacity } : null;
    return { head: r(h), acts: r(a), foot: r(f) };
  });
  check('用户 CSS 悬停：.rt-head 展开到 46px', !!hovered.head && hovered.head.h >= 44, JSON.stringify(hovered.head));
  check('用户 CSS 悬停：.rt-foot 展开且可见', !!hovered.foot && hovered.foot.h > 0 && Number(hovered.foot.op) > 0.9, JSON.stringify(hovered.foot));
  check('全程无页面脚本错误', pageErrors.length === 0, pageErrors.join('; '));

  console.log(`\n==== e2e-regressions: ${passed}/${passed + failed} PASS, ${failed} FAIL ====`);
  if (failed) process.exitCode = 1;
} finally {
  try { await ctx?.close(); } catch { /* ignore */ }
  await new Promise((r) => server.close(r));
  try { rmSync(profileDir, { recursive: true, force: true }); } catch { /* ignore */ }
}