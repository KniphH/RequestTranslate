/**
 * 划词按钮的样式预设 + 样式表
 * 这里放三样东西：
 *   1. TRIGGER_STYLES      —— 设置页的预设清单
 *   2. SVG_GUARDS          —— 用户自填图标（一段 <svg>）的安全检查，见下方注释
 *   3. TRIGGER_SVG_SAMPLE  —— 设置页「插入示例图标」使用的可编辑 SVG。
 *
 * **样式表不在这儿**：TRIGGER_CSS 2026-11-09 已并入 lib/panel-core.js（唯一真相源，
 * 挂 window.RTPanelCore）。content.js 和设置页都从那个全局取，谁都不用 import ——
 * 因为 content script 本来就不能 import。以前这里 export 一份、content.js 手抄一份，
 * 靠逐字比对断言防漂移，改一个样式要同步两处（text-align 就漏过一次）。
 *
 * ## 两个设计决定
 *
 * - **尺寸走 CSS 变量**（`--rt-tr-size` / `--rt-tr-radius` / `--rt-tr-font`，
 *   由 JS 按 1/zoom 写入），不写内联 `width/height`。内联样式的优先级最高，
 *   会把「尺寸可配置」这条路堵死，也让以后想微调形状变得很难。
 * - **预设规则写成 `.rt-trigger:where(.s-badge)`**。`:where()` 的优先级贡献是 0，
 *   整条规则保持 (0,1,0) —— 以后要覆盖某个预设（换配色、调圆角）不用堆 `!important`。
 */
/* TRIGGER_CSS 已移到 lib/panel-core.js（2026-11-09 合并）。
   为什么：content script 不能 import，CSS 必须由普通脚本挂全局才能两边共用；
   留在这儿 export 会变成第三份。唯一真相源 = window.RTPanelCore.TRIGGER_CSS。 */

export const TRIGGER_SVG_SAMPLE =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" ' +
  'stroke-linecap="round" stroke-linejoin="round">\n' +
  '  <path d="M3.5 7.5h11M3.5 12h7.5M3.5 16.5h9"/>\n' +
  '  <path d="M14.5 9.5 18 13l-3.5 3.5"/>\n' +
  '  <path d="M18 13h-6.5"/>\n' +
  '</svg>';

/**
 * @typedef {object} TriggerStyle
 * @property {string} id        存进 settings.triggerStyle 的值，对应 class `.s-<id>`
 * @property {string} name      设置页上显示的名字
 * @property {string} hint      一句话说明（做 title）
 */

/** @type {TriggerStyle[]} */
export const TRIGGER_STYLES = [
  {
    id: 'badge',
    name: 'Logo',
    hint: '主题色圆角底上的双箭头'
  },
  {
    id: 'globe',
    name: '地球', key: 'trigger_style_globe', hintKey: 'trigger_hint_globe',
    hint: '正圆底 + 线性地球图标'
  },
  {
    id: 'custom',
    name: '自定义', key: 'trigger_style_custom', hintKey: 'trigger_hint_custom',
    hint: '没有底座，你粘进来的 SVG 就是按钮本身 (还没填图标时卡片空着)'
  }
];

export const TRIGGER_STYLE_IDS = TRIGGER_STYLES.map((s) => s.id);

export const DEFAULT_TRIGGER_STYLE = TRIGGER_STYLES[0].id;

/** 大小限位（px，网页 100% 缩放下的像素） */
export const TRIGGER_SIZE_MIN = 20;
export const TRIGGER_SIZE_MAX = 96;
/* 兜底尺寸必须和 lib/store.js 的 DEFAULT_SETTINGS.triggerSize 一致（28，kniph 2026-11-10 把默认调小）。
   以前这里是 45 —— clampTriggerSize(undefined) 会返回 45，而新装用户实际是 28，两处对不上。 */
export const DEFAULT_TRIGGER_SIZE = 28;

export function getTriggerStyle(id) {
  return TRIGGER_STYLES.find((s) => s.id === id) || TRIGGER_STYLES[0];
}

export function clampTriggerSize(n) {
  const v = Math.round(Number(n) || DEFAULT_TRIGGER_SIZE);
  return Math.min(TRIGGER_SIZE_MAX, Math.max(TRIGGER_SIZE_MIN, v));
}

/* ---- 自定义 SVG 图标 ---- */

/**
 * 用户粘进来的 SVG 要过的几道关。
 *
 * 为什么不是「白名单改写」而是「不通过就整体拒绝」：
 * 这段代码会被 `innerHTML` 插进 shadow DOM，而 content script 所在的世界
 * 是能碰到 `chrome.*` 的 —— 粘贴一段带 `<script>` 或 `onload=` 的东西进来，
 * 它就会在扩展的上下文里跑。改写（剔除危险标签）容易漏（大小写、命名空间、
 * `<use>` 拉外部、`<foreignObject>` 套 HTML…），不如直接拒绝，用户也看得懂原因。
 *
 * ⚠️ content.js 里复制了一份同样的数组，tools/test-lib.mjs 会逐个正则比对。
 *
 * 每条规则两种语义，用 `negate` 区分 —— 别混：
 *   默认      `re` **匹配到**就拒绝（命中了危险写法）
 *   negate    `re` **没匹配到**才拒绝（这条是「必须长这样」的形状要求）
 */
export const SVG_GUARDS = [
  { re: /^<svg[\s>]/i, negate: true, reason: '要以 <svg 开头', key: 'svg_reason_start' },
  { re: /<\/svg>\s*$/i, negate: true, reason: '要以 </svg> 结尾', key: 'svg_reason_end' },
  {
    re: /<\s*(?:script|foreignObject|iframe|image|use|a|style|animate|set)\b/i,
    reason: '不能有 <script> / <foreignObject> / <use> / <image> / <a> / <style> 这类标签',
    key: 'svg_reason_forbidden_tag'
  },
  { re: /[\s/]on[a-z]+\s*=/i, reason: '不能带 onload / onclick 这类事件属性', key: 'svg_reason_event' },
  { re: /\b(?:xlink:)?href\s*=/i, reason: '不能带 href 外链', key: 'svg_reason_href' },
  { re: /<!\s*(?:doctype|entity|\[cdata\[)/i, reason: '不能带 DOCTYPE / ENTITY / CDATA 声明' }
];

/* ---- 正则黑名单之后的严格白名单（第二道关） ----
 *
 * 正则只能挡已知危险写法，挡不住变形（命名空间前缀、大小写、实体、未知标签/属性）。
 * 浏览器里用 DOMParser 以 image/svg+xml 真解析一遍：根必须是 <svg>，每个元素 / 属性
 * 都必须在下面两张白名单里；注释 / 处理指令 / CDATA / DOCTYPE 一律拒绝。
 * 解析失败（含 parsererror）也拒绝。**通过时不序列化、不改写** —— parseTriggerSvg
 * 仍原样返回 trim 文本（序列化会丢属性顺序 / 命名空间声明，还可能把合法 SVG 改坏）。
 *
 * ⚠️ 与 lib/content-state.js 里的同名白名单是两份拷贝（content script 不能 import
 *    本模块），两边的标签 / 属性集合必须保持一致；改集合时两处一起改。
 *
 * Node 测试环境没有 DOMParser：安全降级为只跑上面的正则，保证既有断言通过。
 */
// 注意：遍历节点时 tag 会 toLowerCase()，所以集合也统一存小写（linearGradient → lineargradient），
// 否则驼峰标签（linearGradient / clipPath）会被误拒。
const SVG_ALLOWED_TAGS = new Set([
  'svg', 'g', 'path', 'circle', 'ellipse', 'rect', 'line', 'polyline', 'polygon',
  'defs', 'linearGradient', 'radialGradient', 'stop', 'clipPath', 'mask', 'title', 'desc'
].map((n) => n.toLowerCase()));

const SVG_ALLOWED_ATTRS = new Set([
  'viewBox', 'xmlns', 'width', 'height', 'fill', 'fill-opacity', 'fill-rule',
  'stroke', 'stroke-width', 'stroke-linecap', 'stroke-linejoin', 'stroke-miterlimit',
  'stroke-dasharray', 'stroke-dashoffset', 'stroke-opacity', 'opacity', 'transform',
  'd', 'cx', 'cy', 'r', 'rx', 'ry', 'x', 'y', 'x1', 'y1', 'x2', 'y2', 'points',
  'offset', 'stop-color', 'stop-opacity', 'gradientUnits', 'gradientTransform',
  'clip-path', 'clip-rule', 'id'
].map((n) => n.toLowerCase()));

/** 白名单不通过时的原因（复用已有 svg_reason_* 文案 key，不新增 i18n 键）。 */
const SVG_WHITELIST_FAIL = {
  forbidden: {
    reason: '不能包含不允许的标签、属性或节点（SVG 白名单校验未通过）',
    reasonKey: 'svg_reason_forbidden_tag'
  },
  event: { reason: '不能带 onload / onclick 这类事件属性', reasonKey: 'svg_reason_event' },
  href: { reason: '不能带 href 外链', reasonKey: 'svg_reason_href' }
};

function getSvgParserCtor() {
  try {
    if (typeof DOMParser === 'function') return DOMParser;
  } catch { /* 某些受限环境里全局未声明 */ }
  try {
    if (typeof window !== 'undefined' && window && typeof window.DOMParser === 'function') {
      return window.DOMParser;
    }
  } catch { /* ignore */ }
  return null;
}

/**
 * 严格白名单校验。
 * @returns {{ok: true} | {ok: false, reason: string, reasonKey: string}}
 *          没有 DOMParser 的环境返回 {ok:true}（降级为仅正则，由调用方继续）。
 */
function checkSvgWhitelist(raw) {
  const ParserCtor = getSvgParserCtor();
  if (!ParserCtor) return { ok: true };

  let doc = null;
  try {
    doc = new ParserCtor().parseFromString(raw, 'image/svg+xml');
  } catch {
    return { ok: false, ...SVG_WHITELIST_FAIL.forbidden };
  }
  if (!doc || !doc.documentElement) return { ok: false, ...SVG_WHITELIST_FAIL.forbidden };
  // DOCTYPE（含 ENTITY 声明）在文档层直接拒；正则已挡一道，这里兜底。
  if (doc.doctype) return { ok: false, ...SVG_WHITELIST_FAIL.forbidden };

  const root = doc.documentElement;
  const rootTag = String(root.localName || root.tagName || '').toLowerCase();
  if (rootTag !== 'svg') return { ok: false, ...SVG_WHITELIST_FAIL.forbidden };
  // XML 解析错误时浏览器会塞一个 parsererror 元素（可能在根上，也可能在后代里）。
  if (typeof doc.getElementsByTagName === 'function' &&
      doc.getElementsByTagName('parsererror').length) {
    return { ok: false, ...SVG_WHITELIST_FAIL.forbidden };
  }
  // 根之外不允许任何非文本节点（注释 / PI / 多余元素）——正则锚点已挡一道，这里兜底。
  for (const n of Array.from(doc.childNodes)) {
    if (n !== root && n.nodeType !== 3) return { ok: false, ...SVG_WHITELIST_FAIL.forbidden };
  }

  /** 递归检查元素节点：标签 + 属性白名单；文本节点放行；其余节点类型拒绝。 */
  const walk = (node) => {
    if (!node) return null;
    if (node.nodeType === 1) {
      const tag = String(node.localName || node.tagName || '').toLowerCase();
      if (!SVG_ALLOWED_TAGS.has(tag)) return SVG_WHITELIST_FAIL.forbidden;
      const attrs = node.attributes;
      if (attrs) {
        for (const attr of Array.from(attrs)) {
          const name = String(attr.name || '').toLowerCase();
          const local = String(attr.localName || name).toLowerCase();
          // 事件属性：onload / onclick / onpointerover …（含带命名空间前缀的写法）
          if (local.startsWith('on') || name.startsWith('on')) return SVG_WHITELIST_FAIL.event;
          // href / xlink:href 一律拒（正则已挡一道，这里兜底变形）
          if (local === 'href' || name === 'href' || name.endsWith(':href')) {
            return SVG_WHITELIST_FAIL.href;
          }
          // 其余属性必须在白名单里：style / class / 任何未知属性都会落到这里被拒。
          if (!SVG_ALLOWED_ATTRS.has(name)) return SVG_WHITELIST_FAIL.forbidden;
        }
      }
      for (const child of Array.from(node.childNodes)) {
        const bad = walk(child);
        if (bad) return bad;
      }
      return null;
    }
    // 文本节点（title/desc 文案、元素间空白）无害，放行；
    // 注释(8) / 处理指令(7) / CDATA(4) / ENTITY(5/6) 等一律拒绝。
    return node.nodeType === 3 ? null : SVG_WHITELIST_FAIL.forbidden;
  };

  const bad = walk(root);
  return bad ? { ok: false, ...bad } : { ok: true };
}

/**
 * 检查用户填的 SVG。
 * @returns {{svg: string, reason: string, reasonKey: string}} 通过时 svg 是原文（trim 过），没填时两者都是空串
 */
export function parseTriggerSvg(input) {
  const raw = String(input || '').trim();
  if (!raw) return { svg: '', reason: '', reasonKey: '' };
  for (const g of SVG_GUARDS) {
    const hit = g.re.test(raw);
    if (g.negate ? !hit : hit) return { svg: '', reason: g.reason, reasonKey: g.key || '' };
  }
  // 正则通过后再做浏览器端严格白名单；Node 无 DOMParser 时 checkSvgWhitelist 直接放行。
  const whitelist = checkSvgWhitelist(raw);
  if (!whitelist.ok) {
    return { svg: '', reason: whitelist.reason, reasonKey: whitelist.reasonKey };
  }
  return { svg: raw, reason: '', reasonKey: '' };
}

/** 只要结果，不关心原因 */
export function sanitizeTriggerSvg(input) {
  return parseTriggerSvg(input).svg;
}
