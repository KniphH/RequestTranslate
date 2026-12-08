/**
 * content 侧 · 状态与文案
 *
 * 模块级可变状态、注入守卫用到的 HOST_ID、T() 查表、SVG 守卫与按钮预设。
 *
 * 这条注入在 manifest 里是一个经典脚本数组（lib/i18n.js → lib/panel-core.js → lib/content-state.js → lib/content-dom.js → lib/content-panel.js → lib/content-slots.js → lib/content-shot.js → lib/content-actions.js → content.js）。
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
    triggerIdleSec: 2,
    triggerLeaveSec: 0.4,
    panelWidth: 280,
    panelHeight: 0,
    panelMaxHeight: 46,
    fontSize: 16,
    theme: 'auto',
    showOriginal: true,
    // 顶栏那个「目标语言」下拉也改它（{{target}} / {{targetCode}} 都读这里）
    targetLang: 'ZH-HANS',   // 语言代码
    targetNames: {},         // code → 显示名（用户可改）
    maxChars: 8000
  };
  let configs = [];
  // 配置内容一变，旧译文缓存就全部作废（改接口 / 模型 / 提示词后不能端出上一版结果）。
  let configsSnapshot = '';
  let activeConfigId = '';
  let currentText = '';
  let currentConfigId = '';
  let busy = false;
  let lastAuto = { text: '', at: 0 };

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
   * 不持久化 —— 这是**当下这一次**的操作意图，存进设置里会变成"下次打开怎么又钉住了"。
   * 关闭面板就复位。
   */
  /* 用户显式关过面板（✕ / Esc）。用来丢掉「关掉之后才迟到」的回包 ——
     判据必须是这个标志，**不是「当前没 show」**：截图/划词流程都是
     「先发请求、稍后 showPanel」，用 show 判会把正常流程一并挡掉（实测 13 条挂掉）。 */
  let panelClosedByUser = false;
  let panelPinned = false;

  /** 截图翻译时面板的落点，重试还要用 */
  let lastOcrAnchor = null;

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
    { re: /\son[a-z]+\s*=/i, reason: '不能带 onload / onclick 这类事件属性' },
    { re: /\b(?:xlink:)?href\s*=/i, reason: '不能带 href 外链' }
  ];

  /** 通过检查就原样返回，否则返回空串（页面这边不需要原因，设置页会告诉用户） */
  function sanitizeTriggerSvg(input) {
    const raw = String(input || '').trim();
    if (!raw) return '';
    for (const g of SVG_GUARDS) {
      const hit = g.re.test(raw);
      if (g.negate ? !hit : hit) return '';
    }
    return raw;
  }

  const TRIGGER_PRESETS = {
    badge: { round: true, html: window.RTPanelCore.BRAND_MARK_SVG },
    globe: {
      round: false,
      html: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="8.6"/><ellipse cx="12" cy="12" rx="3.9" ry="8.6"/><path d="M3.6 9.1h16.8M3.6 14.9h16.8"/></svg>'
    },
    // 自定义：没有底座（CSS 里 .s-custom 全是 none / 0），html 是「还没填图标」时的占位。
    // ⚠️ 写成模板字符串（真换行）而不是 '\n'：test-lib 是拿**文件原文**去比对这份 SVG 的，
    //    单引号写法在原文里是「反斜杠 + n」两个字符，squash 掉空白也对不上。
    custom: {
      round: false,
      html: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
  <path d="M3.5 7.5h11M3.5 12h7.5M3.5 16.5h9"/>
  <path d="M14.5 9.5 18 13l-3.5 3.5"/>
  <path d="M18 13h-6.5"/>
</svg>`
    }
  };

