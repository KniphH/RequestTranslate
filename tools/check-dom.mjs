/**
 * 静态检查：页面脚本引用的 DOM 元素是否真实存在。
 *
 * options.js 里写 $('#f-name')、popup.js 里写 $('#txt')，
 * 如果 HTML 里没有对应元素，启动时就会炸在 null 上。
 *
 *   node tools/check-dom.mjs
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readContentSrc } from './content-src.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const PAIRS = [
  { js: 'options.js', html: 'options.html' },
  { js: 'popup.js', html: 'popup.html' }
];

let problems = 0;

function read(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

/**
 * HTML 里写死的 class。
 *
 * 注意是 `class="..."`（属性），不是 `className` —— 后者是 JS 赋的。
 */
function collectHtmlClasses(htmlSrc) {
  const out = new Set();
  for (const m of htmlSrc.matchAll(/\bclass="([^"]*)"/g)) {
    for (const c of m[1].split(/\s+/)) if (c) out.add(c);
  }
  return out;
}

/**
 * JS 里拼出来的 class。
 *
 * 页面脚本经常动态建节点（`row.className = 'cfg-row'`、
 * `'<div class="rt-trigger">'`、`classList.add('dragging')`），
 * 这些类名在 HTML 里找不到，但用得完全正确 —— 只查 HTML 会误报一片。
 * 反过来也成立：这里收进来的名字和 querySelector 里写的对得上，才算真的对得上。
 */
function collectJsClasses(src) {
  const out = new Set();
  const add = (raw) => {
    for (const c of String(raw).split(/\s+/)) {
      if (/^[A-Za-z][\w-]*$/.test(c)) out.add(c);
    }
  };
  // 注意 `[^"']*` 而不是 `[^"]*`：拼字符串时经常是 `class="trig-card' + ...`，
  // 属性值根本没闭合，只认双引号会一路吃到下一个引号，把整段当成类名。
  for (const m of src.matchAll(/\bclass="([^"']*)/g)) add(m[1]);
  for (const m of src.matchAll(/\bclass='([^"']*)/g)) add(m[1]);
  for (const m of src.matchAll(/\bclassName\s*=\s*'([^']*)'/g)) add(m[1]);
  for (const m of src.matchAll(/\bclassName\s*=\s*"([^"]*)"/g)) add(m[1]);
  for (const m of src.matchAll(/\.classList\.(?:add|remove|toggle)\(\s*'([^']*)'/g)) add(m[1]);
  return out;
}

/**
 * 取源码里所有「按类名找元素」的写法。
 *
 * `querySelector(?:All)?` —— 别写成 `querySelectorAll?`，那个 `?` 只管最后一个 `l`，
 * 结果所有 `querySelector('.x')` 一个都扫不到（这个坑真踩过）。
 */
function usedClassSelectors(src) {
  const out = [];
  for (const m of src.matchAll(/querySelector(?:All)?\(\s*['"]\.([A-Za-z0-9_-]+)['"]\s*\)/g)) out.push(m[1]);
  for (const m of src.matchAll(/\.closest\(\s*['"]\.([A-Za-z0-9_-]+)['"]\s*\)/g)) out.push(m[1]);
  return [...new Set(out)];
}

for (const { js, html } of PAIRS) {
  if (!fs.existsSync(path.join(ROOT, js)) || !fs.existsSync(path.join(ROOT, html))) {
    console.log(`  SKIP ${js} / ${html}（文件不存在）`);
    continue;
  }

  const jsSrc = read(js);
  const htmlSrc = read(html);

  // HTML 里定义的所有 id
  const ids = new Set([...htmlSrc.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
  // 运行时拼出的固定 id（nameId / hint.id / el.id = '...'）也是真实存在的。
  for (const m of jsSrc.matchAll(/\b(?:id|nameId):\s*['"]([A-Za-z0-9_-]+)['"]/g)) ids.add(m[1]);
  for (const m of jsSrc.matchAll(/\.id\s*=\s*['"]([A-Za-z0-9_-]+)['"]/g)) ids.add(m[1]);
  // 写死的 + 脚本拼出来的，都算「有定义」
  const classes = collectHtmlClasses(htmlSrc);
  for (const c of collectJsClasses(jsSrc)) classes.add(c);
  // 面板骨架/槽位的类名由 panel-core.js 生成，两栏页面共用；一并算作已定义。
  for (const rel of ['lib/panel-core.js', 'lib/options-navigation.js', 'lib/ui-icons.js']) {
    if (fs.existsSync(path.join(ROOT, rel))) {
      for (const c of collectJsClasses(read(rel))) classes.add(c);
    }
  }

  const issues = [];

  // $('#xxx')
  const usedIds = [...new Set([...jsSrc.matchAll(/\$\('#([A-Za-z0-9_-]+)'\)/g)].map((m) => m[1]))];
  for (const id of usedIds) {
    if (!ids.has(id)) issues.push(`$('#${id}') —— HTML 里没有 id="${id}"`);
  }

  // document.getElementById('xxx')
  for (const m of jsSrc.matchAll(/getElementById\(\s*(['"])([A-Za-z0-9_-]+)\1\s*\)/g)) {
    const q = m[1];
    if (!ids.has(m[2])) issues.push(`getElementById(${q}${m[2]}${q}) —— HTML 里没有这个 id`);
  }
  for (const m of jsSrc.matchAll(/querySelector(?:All)?\(\s*(['"])#([A-Za-z0-9_-]+)\1\s*\)/g)) {
    if (!ids.has(m[2])) issues.push(`querySelector(${m[1]}#${m[2]}${m[1]}) —— HTML 里没有这个 id`);
  }

  // querySelector('.xxx') / querySelectorAll('.xxx') / closest('.xxx')
  for (const cls of usedClassSelectors(jsSrc)) {
    if (!classes.has(cls)) issues.push(`'.${cls}' —— HTML 里没有、脚本里也没拼出这个类`);
  }

  if (issues.length === 0) {
    console.log(`  ok   ${js}：${usedIds.length} 个 id、${usedClassSelectors(jsSrc).length} 个类选择器都对得上 ${html}`);
  } else {
    problems += issues.length;
    console.log(`  FAIL ${js} 对 ${html}：`);
    for (const s of issues) console.log(`         ${s}`);
  }
}

// content 侧的类选择器要在「面板 DOM 的产出处」里能找到
{
  /* content 侧可能拆成好几份经典脚本（共享全局词法作用域），所以读拼接后的全文。 */
  const src = readContentSrc();
  /* 面板骨架与槽位 HTML 由 lib/panel-core.js 生成（网页和设置页预览共用同一份，
     2026-11-01 抽出去的）—— 类名定义在那里，所以两份一起算作「有定义」。 */
  const defined = collectJsClasses(src);
  if (fs.existsSync(path.join(ROOT, 'lib/panel-core.js'))) {
    for (const c of collectJsClasses(read('lib/panel-core.js'))) defined.add(c);
  }

  const issues = [];
  for (const m of src.matchAll(/querySelector(?:All)?\('\.([A-Za-z0-9_-]+)'\)/g)) {
    if (!defined.has(m[1])) issues.push(`.${m[1]}`);
  }

  if (issues.length === 0) {
    console.log(`  ok   content 侧：面板里的类选择器都能找到对应定义`);
  } else {
    problems += issues.length;
    console.log(`  FAIL content 侧：这些类没有定义 -> ${issues.join(', ')}`);
  }
}

console.log('');
if (problems === 0) {
  console.log('DOM 引用检查通过。');
  process.exit(0);
} else {
  console.log(`发现 ${problems} 处 DOM 引用问题。`);
  process.exit(1);
}
