/**
 * content script 源码的统一读取口（test-lib / check-globals / check-dom 共用）。
 *
 * manifest 的 `content_scripts[0].js` 是**有序经典脚本数组**：同一数组里的脚本在同一个
 * isolated world 里依次执行，顶层 let / const / function 落进共享的全局词法作用域、
 * 互相可见。所以静态检查与源码断言必须把「content 侧那几份」当**一份**看 ——
 * 拆成多个文件之后，只读其中一份会静默漏掉跨文件的调用与计数。
 *
 * M3 主题、i18n 与 panel-core 不参与拼接：它们是自足 IIFE，只往 window 上挂
 * RTM3Palettes / RTM3Theme / RTI18n / RTPanelCore，content 侧拿不到它们的顶层声明
 * （各自被 check-globals 单独检查）。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** 不参与拼接的共享库（自足 IIFE）。 */
const SHARED_LIBS = new Set([
  'lib/m3-palettes.js',
  'lib/m3-theme.js',
  'lib/i18n.js',
  'lib/ui-icons.generated.js',
  'lib/panel-core.js'
]);

/** manifest 里第一条注入的 js 数组（content script 只在顶层跑这一条）。 */
function firstInjection() {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
  const cs = (manifest.content_scripts || [])[0];
  return cs && Array.isArray(cs.js) ? cs.js : [];
}

/** content 侧的文件清单，按 manifest 顺序。 */
export function contentParts() {
  return firstInjection().filter((rel) => !SHARED_LIBS.has(rel));
}

/**
 * 按 manifest 顺序拼全文。
 *
 * 分隔符必须是 `'\n'`：test-lib 的 cut() 锚定 `'\n  function NAME('`，靠换行边界定位，
 * 换成别的分隔符会把锚点打断。
 */
export function readContentSrc() {
  return contentParts().map((rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8')).join('\n');
}

/**
 * 每个文件在拼接结果里的起始行（1 起）与行数 —— 给「报错要指回哪个文件」用。
 * 拼接时每个文件之间多一个 `'\n'`，所以下一个文件的起始行 = 本文件起始行 + 本文件行数。
 */
export function contentOffsets() {
  const out = [];
  let startLine = 1;
  for (const rel of contentParts()) {
    const lines = fs.readFileSync(path.join(ROOT, rel), 'utf8').split('\n').length;
    out.push({ rel, startLine, lines });
    startLine += lines;
  }
  return out;
}

/** 拼接后的第 line 行（1 起）落在哪个文件的第几行。 */
export function locateContentLine(line) {
  const parts = contentOffsets();
  for (const p of parts) {
    if (line < p.startLine + p.lines) return { file: p.rel, line: line - p.startLine + 1 };
  }
  const last = parts[parts.length - 1];
  return last ? { file: last.rel, line: line - last.startLine + 1 } : { file: 'content.js', line };
}
