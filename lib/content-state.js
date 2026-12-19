/**
 * content 侧 · 状态与文案
 *
 * 模块级可变状态、注入守卫用到的 HOST_ID、T() 查表和 SVG 守卫。
 *
 * 这条注入在 manifest 里是一个经典脚本数组（lib/i18n.js → lib/ui-icons.generated.js → lib/panel-core.js → lib/content-state.js → lib/content-dom.js → lib/content-panel.js → lib/content-slots.js → lib/content-shot.js → lib/content-actions.js → content.js）。
 * 同一数组里的脚本在同一个 isolated world 里依次执行、共享全局词法作用域，
 * 所以这里**不包 IIFE、不 import**：顶层声明跨文件互相可见。
 *
 * **顶层声明仍然缩进两空格**：不是笔误 —— tools/test-lib.mjs 的 cut() 靠
 * `'\n  function NAME('` 抠源码真跑，缩进一改那 13 处断言当场失效。
 */

  const HOST_ID = 'request-translate-host';

  /* ---- 状态 ---- */

  let prefs = {
    trigger: 'button',
    triggerStyle: 'badge',
    triggerSize: 28,   // 必须和 lib/store.js 的 DEFAULT_SETTINGS.triggerSize 一致
    triggerSvg: '',
    triggerSvgFollowPalette: false,
    triggerIdleSec: 2,
    triggerLeaveSec: 0.4,
    panelWidth: 320,
    panelHeight: 0,
    srcMaxHeight: 33,
    panelMaxHeight: 50,
    fontSize: 16,
    fontBold: false,
    letterSpacing: 0,
    lineHeight: 1.6,
    theme: 'auto',
    showOriginal: true,
    panelPinned: false,
    ttsSource: 'freetts',   // 朗读语音源：freetts（默认）/ edge / system / custom
    ttsVoice: '',           // 音色（freetts 音色名 / speechSynthesis voiceURI / 自定义 {{voice}}）
    ttsSpeed: 1,            // 语速倍率 0.5..2
    ttsVolume: 1,           // 音量 0..1
    ttsByLang: {},          // 按目标语言的朗读偏好 { source, voice, speed, volume }
    // 顶栏那个「目标语言」下拉也改它（{{target}} / {{targetCode}} 都读这里）
    targetLang: 'ZH-HANS',   // 语言代码
    targetNames: {},         // code → 显示名（用户可改）
    ignoreLangs: [],         // 文本筛选：要忽略的语言代码
    ignoreChars: true,       // 文本筛选：忽略纯数字/符号选区
    maxChars: 8000
  };

  /* 文本筛选：选区里不含任何文字（Unicode 字母）时忽略，覆盖数字、所有中英文标点、
     括号、符号、空白和表情；中文等文字本身属于 \p{L}，不会被误判。 */
  const IGNORE_CHAR_RE = /^\P{L}+$/u;

  /* ---- 文本筛选 ------------------------------------------------
     语言识别统一走 lib/lang-detect.js（页面、设置页预览、后台、弹窗共用同一套）：
     同步文字特征/词语粗判 + 浏览器 CLD 兜底；粗判不出的文本先收起按钮再异步确认。 */
  function filterSelectionSync(text) {
    const raw = String(text == null ? '' : text).trim();
    if (!raw) return true;
    if (prefs.ignoreChars !== false && IGNORE_CHAR_RE.test(raw)) return true;
    const langs = Array.isArray(prefs.ignoreLangs) ? prefs.ignoreLangs : [];
    if (!langs.length) return false;
    const quick = RTLangDetect.quickDetectLang(raw);
    if (quick) return RTLangDetect.matchesLang(quick, langs);
    if (raw.length < 4 || !/\p{L}/u.test(raw)) return false;
    /* 纯拉丁文本不可能是中日韩/西里尔等语言；没勾任何拉丁语系时不用等 CLD。 */
    if (/\p{Script=Latin}/u.test(raw) && !langs.some((code) => RTLangDetect.isLatinLang(code))) {
      return false;
    }
    return null;
  }

  /** 选区是否命中「文本筛选」：命中后不显示翻译按钮，也不自动出译文。 */
  async function shouldIgnoreSelection(text) {
    const quick = filterSelectionSync(text);
    if (quick !== null) return quick;
    const raw = String(text == null ? '' : text).trim();
    const lang = await RTLangDetect.detectLangWithBrowser(raw);
    if (!lang) return false;
    const langs = Array.isArray(prefs.ignoreLangs) ? prefs.ignoreLangs : [];
    return RTLangDetect.matchesLang(lang, langs);
  }
  let configs = [];
  // 配置内容一变，旧译文缓存就全部作废（改接口 / 模型 / 提示词后不能端出上一版结果）。
  let configsSnapshot = '';
  let activeConfigId = '';
  let currentText = '';
  let currentConfigId = '';
  let busy = false;
  let lastAuto = { text: '', at: 0 };
  let activeSpeech = null;
  let ttsRequestSeq = 0;

  /* 每个配置各自留一份结果快照。顶栏那个下拉的规矩（kniph 定的，两条缺一不可）：

       * **翻过的配置** → 把上次的结果原样放回来，一个请求都不发；
       * **没翻过的配置** → 当场用这个配置翻一次，不能只清空面板等用户去点 ↻；
       * 「↻」的语义是**重发同一条请求**（结果不满意才按），不是「第一次翻」。

     这样才够用：a 翻 → 切 b（b 自己翻）→ 切回 a（立刻看到 a 刚才那条），
     切来切去对比接口不用重复付钱。

     只对**同一段原文**有效：原文一变（新划词 / 右键 / 换一张截图）整批作废。
     判据是下面的 cacheKey —— 数据驱动，不指望每个调用点都记得来清。 */
  const resultCache = new Map();   // configId → { r, ocr, action, fatal }
  let cacheKey = null;

  /**
   * 图片指纹。**同步**（translate 不是 async，不能 await）。
   *
   * 以前是「长度 + 末 64 字符」：base64 图片的尾部是相似的填充区，
   * 两张同尺寸的截图很容易撞 → 切图之后端出旧译文。
   * 现在采 5 个均匀位置各 32 字符：
   *   0% / 25% / 50% / 75% / 100% —— 同尺寸不同内容的图几乎不可能全撞。
   * 不做真哈希是因为 crypto.subtle 是异步的，为此把 translate 改成 async
   * 会波及全部调用点，代价远大于收益。
   */
  function imageFingerprint(dataUrl) {
    const s = String(dataUrl || '');
    if (!s) return '';
    const step = Math.floor(s.length / 4) || 1;
    let sig = '';
    for (let i = 0; i < 5; i += 1) {
      const at = Math.min(i * step, s.length - 32);
      sig += s.slice(Math.max(0, at), Math.max(0, at) + 32);
    }
    return '\u0001img|' + s.length + '|' + sig;
  }
  /** 发出去的那条请求用的是哪个配置 —— 结果回来时按它归档（用户可能已经切走了） */
  let pendingConfigId = '';

  /* ---- 「图片直传」那一屏顶栏列哪一份配置 ---------------------------------
     勾了「禁用外置 OCR」之后，截图不再过 OCR，图片直接交给多模态模型翻。
     这时顶栏那个下拉必须**换成「能翻图的那些配置」**，不能还列着一堆纯文字接口
     （那些选上去只会把图发给看不懂图的接口）。它和设置页 OCR 栏的「图片配置」是
     **同一份数据、同一个选中项**：
       * 列表 = state.configs 里「图片请求模板」非空的那些（判据只有一个）；
       * 选中的 = state.ocr.imageConfigId。
     所以在面板里拨这个下拉 = 在设置页里改选中项，拨完要**写回存档**（后台是现读存档
     挑配置的，见 lib/store.js 的 pickRequestConfig）。 */
  /** 能翻图的配置（后台的 ready 和存档两条路都会刷新它） */
  let imageConfigs = [];
  /** = state.ocr.imageConfigId */
  let imageConfigId = '';
  /** 顶栏现在列的是哪一份：'text' 列全部，'image' 列能翻图的那些 */
  let cfgMode = 'text';

  /** 当前标签页的缩放比（1 = 100%）。面板与按钮要按这个值反向补偿，才不会被网页缩放带着一起变大变小 */
  let zoom = 1;
  /** 面板最近一次的定位锚点，缩放变化时用来重算位置 */
  let lastAnchor = null;
  /** 最近一次鼠标位置（mousemove / mouseup 都更新）。浏览器不提供「当前鼠标在哪儿」
      的查询接口 —— 坐标只挂在事件对象上，只能自己记一个。用它干两件事：按钮贴鼠标、
      以及「键盘改选区」时把它清掉（那会儿手里这个是旧坐标，会指到别处去）。 */
  let lastMouse = null;
  /** 最近一次选区变化是否来自键盘；键盘路径优先贴 caret，caret 量不到才退回鼠标位置。 */
  let lastSelByKeyboard = false;
  /** 触屏选区最近触点；长按/拖手柄后浏览器未必补发 mouseup。 */
  let touchSelection = null;
  let touchSelectionTimer = 0;
  /** 当前选区所在方向的文本方向；面板位置与 dir 都用它。 */
  let panelDirection = 'ltr';
  /** 最近一次右键的位置。右键菜单的 onClicked 不给坐标，面板只能记着用户点在哪儿 */
  let lastRightClick = null;
  /** iframe 里最近的选区（frame-bridge.js 经 postMessage 报上来的，坐标已换算成
     顶层视口）。顶层自己的选区读不到 iframe 里面的内容，按钮点击时若顶层没有
     选区就用它 —— 优先级在 readSelection() 之后。 */
  let lastFrameSel = null;
  /** 这次翻译是不是从截图来的（{provider, ms, bytes}）—— 状态栏和诊断里标出来 */
  let lastOcr = null;
  /** 最近一次动作：'ocr' 时「重新翻译」按钮要重跑识别，而不是重翻一段空文本 */
  let lastAction = '';
  /**
   * 钉住状态：true 时面板**不再跟着选区跑**，停在用户放下的位置。
   *
   * 为什么需要它（kniph 2026-11-13）：划词翻译的常规姿势是「翻一句、看一眼、再划下一句」，
   * 但有时候要对着原文慢慢读 / 抄下来。没有钉住的话，下一次划词面板就跑到新位置去了，
   * 刚看的译文跟着没了。钉住之后：位置锁定，翻译照常往里写。
   *
   * 持久化在 settings.panelPinned 里（跟「显示原文」一样会记住），面板关闭不再复位。
   * 本页第一次定位仍会先按选区放一次（见 placePanel 的 panelPositioned），之后才锁定。
   */
  /* 用户显式关过面板（✕ / Esc）。用来丢掉「关掉之后才迟到」的回包 ——
     判据必须是这个标志，**不是「当前没 show」**：截图/划词流程都是
     「先发请求、稍后 showPanel」，用 show 判会把正常流程一并挡掉（实测 13 条挂掉）。 */
  let panelClosedByUser = false;

  /** 截图翻译时面板的落点，重试还要用 */
  let lastOcrAnchor = null;

  /**
   * 释放上一次截图 / OCR 上下文（直传模式下 lastOcr.image 就是那张截图 dataURL）。
   *
   * 只在「这张截图的重试 / 切配置还原 / 重渲染都不再可能发生」的入口调用：
   *   · 用户发起一次**纯文本**翻译（translate 没带 ocr 上下文）——旧截图被新原文取代；
   *   · 设置页效果预览重置（previewShowSample）；
   *   · 开始一张新截图（beginOcrPanel，紧接着会写入新的 anchor）。
   *
   * **故意不在 hidePanel / 端口断开时调用**：隐藏后重新显示、后台 SW 被回收重连后，
   * ↻ 重试仍要靠 lastOcr.image（直传）/ lastOcrAnchor（OCR 中转）把同一张图重发出去，
   * 清掉会破坏既有 e2e（tools/e2e-ui.mjs ②.1/②.2、.workbuddy/memory/2026-10-13.md C 节）。
   * resultCache 里按配置归档的 ocr 快照也不在此清理：切配置还原截图译文要用，
   * 它随 cacheKey 变化在 translate() 里整体 clear()，且 Map 上限 32 条。
   */
  function releaseLastOcr() {
    lastOcr = null;
    lastOcrAnchor = null;
  }

  /* ---- 按钮预设 ---- */
  /* 样式表从 lib/panel-core.js 取（那是唯一真相源）。content script 不能 import，
   所以 panel-core.js 是普通脚本、把 CSS 挂在 window.RTPanelCore 上 ——
   manifest 的 content_scripts.js 里它排在 content.js 前面，加载顺序有保证。
    以前这里是手抄一份 + 逐字比对断言，改样式要同步两处（text-align 就漏过一次）。 */
  /* 不再单独取 TRIGGER_CSS：PANEL_CSS 内部已 `${TRIGGER_CSS}` 插值拼好，
     单独存一份只会让人以为还有个地方在用它（第六版 §2 ⑦）。 */
  /* 最近一次 T() 的结果。setStatus(T(...)) 是紧跟的调用，用它把状态行和 key 对上；
     不用「译文→key」全局表，避免不同 key 译文相同时串味。 */
  let lastTLookup = null;
  let lastStatusI18n = null;
  let lastStatusRenderedText = '';

  /* 文案查表。lib/i18n.js 是普通脚本、在 manifest 里排在 panel-core 前面；
     万一它没加载，回落成中文原文 —— 面板不能因为少一个文件就显示成 key。
     **三形参**（第十一版 P0-2）：params 必须转发，兜底文案里的 $1$ 也要替换。 */
  function T(key, fallback, params) {
    const api = window.RTI18n;
    let out = fallback == null ? '' : String(fallback);
    if (api && typeof api.t === "function") {
      const got = api.t(key, params);
      if (got && got !== key) out = got;
    }
    if (out === String(fallback ?? '') && params && params.length) {
      out = out.replace(/\$(\d+)\$?/g, (m, n) => {
        const v = params[Number(n) - 1];
        return v == null ? m : String(v);
      });
    }
    lastTLookup = { out: out, meta: { key: key, fallback: fallback, params: params } };
    return out;
  }
  /* 用户粘进来的自定义 SVG 要过的几道关。⚠️ 与 lib/trigger-styles.js 的 SVG_GUARDS 一致
     （测试逐个正则比对）。reason 在 content 侧从不显示（sanitizeTriggerSvg 只返回空串或原文），
     设置页用自己的副本提示用户 —— 所以这里是静态中文常量，不做 T() 顶层求值：
     语言包是异步载入的，写成 T(...) 只会把第一次的译文钉死、还制造死键。 */
  const SVG_GUARDS = [
    { re: /^<svg[\s>]/i, negate: true, reason: '要以 <svg 开头' },
    { re: /<\/svg>\s*$/i, negate: true, reason: '要以 </svg> 结尾' },
    {
      re: /<\s*(?:script|foreignObject|iframe|image|use|a|style|animate|set)\b/i,
      reason: '不能有 <script> / <foreignObject> / <use> / <image> / <a> / <style> 这类标签'
    },
    { re: /[\s/]on[a-z]+\s*=/i, reason: '不能带 onload / onclick 这类事件属性' },
    { re: /\b(?:xlink:)?href\s*=/i, reason: '不能带 href 外链' },
    { re: /<!\s*(?:doctype|entity|\[cdata\[)/i, reason: '不能带 DOCTYPE / ENTITY / CDATA 声明' }
  ];

  /* 正则黑名单之后的**严格白名单**第二道关（与 lib/trigger-styles.js 的同名校验对齐，
     两边白名单集合必须一致，改一处要同步另一处）。
     正则只能挡已知危险写法，挡不住变形（命名空间前缀、大小写、实体、未知标签/属性）。
     这里用 DOMParser 以 image/svg+xml 真解析一遍：根必须是 <svg>，每个元素 / 属性都必须
     在下面两张白名单里；注释 / 处理指令 / CDATA / DOCTYPE 一律拒绝。
     解析失败（含 parsererror）也拒绝。**通过时返回原始 trim 文本，不序列化改写** ——
     序列化会丢属性顺序 / 命名空间声明，还可能把合法 SVG 改坏。
     环境里没有 DOMParser（极旧内核 / Node 抠函数单测）时降级为只跑正则，保持旧行为。 */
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

  /** 递归检查一个元素节点及其后代：元素查标签 + 属性，文本节点放行，其余节点类型拒绝。 */
  function svgNodeAllowed(node) {
    if (!node) return true;
    const type = node.nodeType;
    if (type === 1) {
      const tag = String(node.localName || node.tagName || '').toLowerCase();
      if (!SVG_ALLOWED_TAGS.has(tag)) return false;
      const attrs = node.attributes;
      if (attrs) {
        for (let i = 0; i < attrs.length; i += 1) {
          // 用限定名 attr.name 比对：xlink:href / xml:lang 这类带前缀的名字不在白名单里，
          // 会被直接拒掉，不会因为 localName 恰好叫 href 而漏网。
          const name = String(attrs[i].name || '').toLowerCase();
          if (!SVG_ALLOWED_ATTRS.has(name)) return false;
        }
      }
      for (let i = 0; i < node.childNodes.length; i += 1) {
        if (!svgNodeAllowed(node.childNodes[i])) return false;
      }
      return true;
    }
    // 文本节点（title/desc 文案、元素间空白）无害，放行；
    // 注释(8) / 处理指令(7) / CDATA(4) / DOCTYPE(10) 等一律拒绝。
    return type === 3;
  }

  /** 整份 SVG 文档是否通过白名单。 */
  function svgDocumentAllowed(doc) {
    if (!doc || !doc.documentElement) return false;
    // DOCTYPE（含 ENTITY 声明）在文档层直接拒；正则已挡一道，这里兜底。
    if (doc.doctype) return false;
    const root = doc.documentElement;
    const rootTag = String(root.localName || root.tagName || '').toLowerCase();
    if (rootTag !== 'svg') return false;
    // XML 解析错误时浏览器会塞一个 parsererror 元素（可能在根上，也可能在后代里）。
    if (typeof doc.getElementsByTagName === 'function' &&
        doc.getElementsByTagName('parsererror').length) return false;
    // 根之外不允许任何非文本节点（注释 / PI / 多余元素）——正则锚点已挡一道，这里兜底。
    for (let i = 0; i < doc.childNodes.length; i += 1) {
      const n = doc.childNodes[i];
      if (n !== root && n.nodeType !== 3) return false;
    }
    return svgNodeAllowed(root);
  }

  /** 通过检查就原样返回，否则返回空串（页面这边不需要原因，设置页会告诉用户） */
  function sanitizeTriggerSvg(input) {
    const raw = String(input || '').trim();
    if (!raw) return '';
    for (const g of SVG_GUARDS) {
      const hit = g.re.test(raw);
      if (g.negate ? !hit : hit) return '';
    }
    // 正则黑名单通过后再做 DOMParser 严格白名单（见 SVG_ALLOWED_TAGS / SVG_ALLOWED_ATTRS）。
    // 没有 DOMParser 的环境降级为只跑正则，保持旧行为。
    const parserCtor = typeof window !== 'undefined' && window.DOMParser;
    if (parserCtor) {
      let doc = null;
      try {
        doc = new parserCtor().parseFromString(raw, 'image/svg+xml');
      } catch {
        return '';
      }
      if (!svgDocumentAllowed(doc)) return '';
    }
    return raw;
  }
