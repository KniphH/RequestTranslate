#!/usr/bin/env node
/**
 * Build the MDUI 2 runtime used by Options and Popup from the official package.
 * The upstream global bundle registers every component; this project only uses
 * the components listed below plus the snackbar helper.
 *
 * The upstream mdui.css is copied verbatim except for the zero-reference
 * .mdui-prose / .mdui-table utility rules (see trimUnusedMduiCss).
 *
 * Usage:
 *   node tools/sync-mdui.mjs          # rebuild lib/vendor/mdui.global.js and sync CSS
 *   node tools/sync-mdui.mjs --check  # verify both generated assets are reproducible
 */

import { build } from 'esbuild';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SRC_DIR = join(ROOT, 'node_modules', 'mdui');
const DST_DIR = join(ROOT, 'lib', 'vendor');
const COMPONENTS = [
  'button',
  'button-icon',
  'card',
  'checkbox',
  'chip',
  'circular-progress',
  'collapse/collapse',
  'collapse/collapse-item',
  'dialog',
  'divider',
  'dropdown',
  'fab',
  'list',
  'list-item',
  'menu',
  'menu-item',
  'navigation-bar',
  'navigation-bar-item',
  'ripple',
  'segmented-button',
  'segmented-button-group',
  'select',
  'switch',
  'tab',
  'tabs',
  'text-field',
  'tooltip',
  'top-app-bar-title',
  'top-app-bar'
];
const checkOnly = process.argv.includes('--check');

/* ---------------------------------------------------------------------------
 * mdui.css 未用全局工具类裁剪
 *
 * 上游 mdui.css 除设计令牌/主题变量外，还带两套本项目零引用的用户内容工具类：
 *   - .mdui-prose：富文本排版（标题/列表/代码/表格等）
 *   - .mdui-table：表格容器
 * 已全仓核实（HTML/JS/MJS/CSS/JSON/PY，含 options 页与模板）无任何引用，
 * mdui 组件样式在 Shadow DOM 内、组件 JS 也不引用这两个类。
 * 裁剪规则：选择器列表中「每个选择器都以 .mdui-prose / .mdui-table 起头」的规则
 * 整条删除；若一条规则混合了保留选择器，则只摘掉可删选择器（防御性，当前版本无混合）。
 * @media/@supports 块递归处理，内部规则全删则整块删除。保留块逐字节原样拼接，
 * 不做格式化，保证 --check 可复现。
 * ------------------------------------------------------------------------- */
const UNUSED_SELECTOR_RE = /^\.mdui-(?:prose|table)(?=[\s.:\[,>+~]|$)/;

function splitSelectorList(prelude) {
  const selectors = [];
  let depth = 0;
  let inString = null;
  let current = '';
  for (const char of prelude) {
    if (inString) {
      current += char;
      if (char === inString) inString = null;
      continue;
    }
    if (char === '"' || char === "'") {
      inString = char;
      current += char;
      continue;
    }
    if (char === '(' || char === '[') depth += 1;
    else if (char === ')' || char === ']') depth -= 1;
    if (char === ',' && depth === 0) {
      selectors.push(current);
      current = '';
    } else {
      current += char;
    }
  }
  if (current.trim()) selectors.push(current);
  return selectors;
}

function isUnusedSelector(selector) {
  return UNUSED_SELECTOR_RE.test(selector.trim());
}

/** 把 CSS 切成顶层块（限定规则 / 带块 at-rule / 无块 at-rule 语句），保留原文。 */
function splitTopLevelChunks(css) {
  const chunks = [];
  let i = 0;
  const n = css.length;
  while (i < n) {
    const start = i;
    while (i < n && /\s/.test(css[i])) i += 1;
    if (i >= n) break;
    let inString = null;
    // 读到 prelude 结束（{ 或 ;）
    while (i < n) {
      const char = css[i];
      if (inString) {
        if (char === '\\') { i += 2; continue; }
        if (char === inString) inString = null;
        i += 1;
        continue;
      }
      if (char === '"' || char === "'") { inString = char; i += 1; continue; }
      if (char === '{' || char === ';') break;
      i += 1;
    }
    if (css[i] === ';') {
      i += 1;
      chunks.push(css.slice(start, i));
      continue;
    }
    // 带块：按花括号配对消费
    let depth = 1;
    i += 1; // 跳过 '{'
    while (i < n && depth > 0) {
      const char = css[i];
      if (inString) {
        if (char === '\\') { i += 2; continue; }
        if (char === inString) inString = null;
        i += 1;
        continue;
      }
      if (char === '"' || char === "'") { inString = char; i += 1; continue; }
      if (char === '{') depth += 1;
      else if (char === '}') depth -= 1;
      i += 1;
    }
    chunks.push(css.slice(start, i));
  }
  return chunks;
}

function filterCssChunk(chunk) {
  const brace = chunk.indexOf('{');
  if (brace < 0) return chunk; // @charset 等无块 at-rule 语句，原样保留
  const prelude = chunk.slice(0, brace);
  const body = chunk.slice(brace + 1, chunk.lastIndexOf('}'));
  if (prelude.trim().startsWith('@')) {
    // 条件/分组 at-rule（@media/@supports 等）：递归过滤内部规则
    const keptInner = splitTopLevelChunks(body)
      .map(filterCssChunk)
      .filter(Boolean);
    if (keptInner.length === 0) return null;
    return prelude + '{' + keptInner.join('') + '}';
  }
  const selectors = splitSelectorList(prelude);
  const keptSelectors = selectors.filter(selector => !isUnusedSelector(selector));
  if (keptSelectors.length === 0) return null;
  if (keptSelectors.length === selectors.length) return chunk;
  // 混合选择器列表：只重写 prelude，声明体逐字节保留
  return keptSelectors.map(selector => selector.trim()).join(',') + '{' + body + '}';
}

export function trimUnusedMduiCss(css) {
  return splitTopLevelChunks(css)
    .map(filterCssChunk)
    .filter(Boolean)
    .join('');
}

if (!existsSync(join(SRC_DIR, 'package.json'))) {
  console.error('mdui package not found in node_modules/mdui. Run `npm ci` first.');
  process.exit(1);
}

const pkg = JSON.parse(readFileSync(join(SRC_DIR, 'package.json'), 'utf8'));
mkdirSync(DST_DIR, { recursive: true });

const upstreamJs = readFileSync(join(SRC_DIR, 'mdui.global.js'), 'utf8');
const banner = upstreamJs.match(/^\/\*![\s\S]*?\*\//)?.[0] || '';
if (!banner) throw new Error('MDUI upstream license banner not found');

const entry = COMPONENTS.map(name => `import 'mdui/components/${name}.js';`).join('\n') +
  "\nimport { snackbar } from 'mdui/functions/snackbar.js';" +
  '\nglobalThis.mdui = { snackbar };';
const result = await build({
  stdin: { contents: entry, resolveDir: ROOT, sourcefile: 'mdui-selective.js' },
  bundle: true,
  minify: true,
  format: 'iife',
  target: ['chrome110', 'firefox140'],
  write: false,
  legalComments: 'inline'
});
const generated = banner +
  '\n/* RequestTranslate build: only the components used by options/popup are included. */\n' +
  result.outputFiles[0].text + '\n';

const upstreamCss = readFileSync(join(SRC_DIR, 'mdui.css'), 'utf8');
const trimmedCss = trimUnusedMduiCss(upstreamCss);
const cssSaved = Buffer.byteLength(upstreamCss) - Buffer.byteLength(trimmedCss);

let mismatch = false;
for (const [name, contents] of [
  ['mdui.global.js', generated],
  ['mdui.css', trimmedCss]
]) {
  const dst = join(DST_DIR, name);
  if (checkOnly) {
    if (!existsSync(dst) || !readFileSync(dst).equals(Buffer.from(contents))) {
      console.error(`Out of sync: lib/vendor/${name} does not match the selective mdui@${pkg.version} build`);
      mismatch = true;
    }
  } else {
    writeFileSync(dst, contents);
    const extra = name === 'mdui.css' && cssSaved > 0
      ? ` (trimmed ${cssSaved.toLocaleString()} unused prose/table bytes from upstream)`
      : '';
    console.log(`Built lib/vendor/${name} (mdui@${pkg.version}, ${Buffer.byteLength(contents).toLocaleString()} bytes${extra})`);
  }
}

if (checkOnly) {
  if (mismatch) process.exit(1);
  console.log(`lib/vendor/ matches the selective mdui@${pkg.version} build (${COMPONENTS.length} components + snackbar).`);
}
