#!/usr/bin/env node
/**
 * 自适应节流单测（content-panel.js）。
 * 直接抽取源码里的 currentRenderInterval 计算，避免只测手抄公式：
 * 验证 2.05ms 死区不再退化成固定 50ms，同时保持下限 50 / 上限 200 与单调性。
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = readFileSync(path.join(ROOT, 'lib', 'content-panel.js'), 'utf8');
let pass = 0, fail = 0;
function check(name, cond, detail = '') {
  if (cond) { pass++; console.log('  ok   ' + name + (detail ? '  ' + detail : '')); }
  else { fail++; console.log('  FAIL ' + name + (detail ? '  ' + detail : '')); }
}

const block = src.match(/const RENDER_INTERVAL_MAX = 200;[\s\S]*?function currentRenderInterval\(\) \{[\s\S]*?\n  \}/);
check('源码包含自适应节流常量与函数', !!block);
let intervalAt = null;
if (block) {
  const body = block[0].replace('let renderCostEma = 0;', '');
  intervalAt = new Function('RENDER_INTERVAL', 'renderCostEma', `${body}\nreturn currentRenderInterval();`);
}
const at = (ema) => intervalAt(50, ema);

check('未达阈值维持 50ms', at(0) === 50 && at(0.5) === 50);
check('阈值在 0.75ms（旧 2ms 死区被修复）', /RENDER_COST_TRIGGER = 0\.75/.test(src) && at(0.75) > 50);
const v205 = at(2.05);
check('perf 实测 2.05ms 落在有效节流区间（75~90ms）', v205 >= 75 && v205 <= 90, `interval=${v205}ms`);
check('ema=5ms 明显放大但未封顶', at(5) >= 110 && at(5) <= 130, `interval=${at(5)}ms`);
check('ema=10.7ms 以上封顶 200ms', at(10.7) >= 195 && at(12) === 200 && at(100) === 200);
check('区间内单调不减', at(0.74) <= at(0.75) && at(0.75) <= at(2.05) && at(2.05) <= at(5) && at(5) <= at(10.7));
check('queueDelta 实际使用 currentRenderInterval()', /const interval = currentRenderInterval\(\);/.test(src) && /if \(gap >= interval\) applyDelta\(\);/.test(src));
check('EMA 仍按 0.6/0.4 平滑累计重画成本', /renderCostEma = renderCostEma \? renderCostEma \* 0\.6 \+ cost \* 0\.4 : cost;/.test(src));

console.log(`\n==============================================`);
console.log(`通过 ${pass} 项，失败 ${fail} 项`);
console.log(`==============================================`);
process.exitCode = fail ? 1 : 0;