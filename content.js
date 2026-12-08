/**
 * content script：划词 → 小圆点 → 结果面板
 * 全部 UI 放在 Shadow DOM 里，页面样式进不来，我们也不污染页面。
 * 真正的请求交给 background 发（页面里 fetch 会被 CORS 拦）。
 */

(() => {
  if (window.__requestTranslateInjected) return;
  window.__requestTranslateInjected = true;

  const HOST_ID = 'request-translate-host';
  const staleHost = document.getElementById(HOST_ID);
  if (staleHost) staleHost.remove();
  document.querySelectorAll('[data-rt-shot]').forEach((el) => el.remove());

  /* ---- 状态 ---- */

  let prefs = {
    trigger: 'button',
    triggerStyle: 'badge',
    triggerSize: 28,   // 必须和 lib/store.js 的 DEFAULT_SETTINGS.triggerSize 一致
    triggerSvg: '',
    triggerIdleSec: 2,
    triggerLeaveSec: 0.4,
    panelWidth: 320,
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
  let lastDiagResult = null;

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
      html: window.RTPanelCore.GLOBE_SVG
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

  /* ---- 宿主节点 + 样式 ---- */

  const host = document.createElement('div');
  host.id = HOST_ID;
  host.style.cssText = [
    'position:fixed',
    'top:0',
    'left:0',
    'width:0',
    'height:0',
    'z-index:2147483647',
    'pointer-events:none'
  ].join(';');

  const shadow = host.attachShadow({ mode: 'open' });

  const style = document.createElement('style');
  /* 面板样式表也来自 lib/panel-core.js（唯一真相源）。
   panel-core 的 PANEL_CSS 内部已把 TRIGGER_CSS 拼进去（${TRIGGER_CSS} 插值），
   所以这里拿一次就够，不用再自己拼。 */
  style.textContent = window.RTPanelCore.PANEL_CSS;
  shadow.appendChild(style);

  /* ---- DOM ---- */

  const trigger = document.createElement('div');
  trigger.className = 'rt-trigger s-badge';
  trigger.title = T('trigger_translate', '翻译选中内容');
  const triggerIcon = document.createElement('span');
  triggerIcon.className = 'rt-ico';
  triggerIcon.textContent = TRIGGER_PRESETS.badge.html;
  trigger.appendChild(triggerIcon);

  const panel = document.createElement('div');
  panel.className = 'rt-panel';
  /* 给自定义 CSS 用的**稳定钩子**（对齐 hcfy 的 #translate-panel）：
     · id 让用户能写 #rt-panel 吃到更高优先级
     · data-rt-theme 让用户能按主题分别写，不用 :not(.light) 反推
     shadow DOM 里的 id 是作用域内的，不跟页面撞。 */
  panel.id = 'rt-panel';
  panel.innerHTML = RTPanelCore.shellHtml();   // 骨架在 lib/panel-core.js，网页与设置页预览共用

  shadow.appendChild(trigger);
  shadow.appendChild(panel);

  RTPanelCore.mountSelects(shadow);
  const tooltipCtrl = RTPanelCore.mountTooltips ? RTPanelCore.mountTooltips(shadow) : null;
  const dot = panel.querySelector('.rt-dot');
  const cfgSelect = panel.querySelector('.rt-cfg');
  const langSelect = panel.querySelector('.rt-lang');
  const srcBox = panel.querySelector('.rt-src');
  const outBox = panel.querySelector('.rt-out');
  const msgBox = panel.querySelector('.rt-msg');
  const diagBox = panel.querySelector('.rt-diag');
  const srcBtn = panel.querySelector('[data-act="src"]');
  /**
   * 刷新骨架里那几处**只在 shellHtml() 里写一次**的文案（title / placeholder）。
   *
   * 为什么需要：shellHtml() 在文件顶层同步执行，那时语言包还没从 storage 读回来 ——
   * 所以骨架一定是按中文兜底渲染的。语言包到位后必须再刷一遍这几处，
   * 否则会出现「关闭的 title 是中文、原文按钮的 title 却是英文」这种半截状态。
   *
   * 只改文本不改结构：重建 innerHTML 会让下面那一串 DOM 引用全变成悬空的。
   */
  /**
   * 换界面语言后刷新骨架里那几处**只在 shellHtml() 里写一次**的文案。
   *
   * **不碰结果区的 placeholder**（第九版 ④ / 第十版指出的）：那是**动态状态**，
   * 「等待结果…」「点 ↻ 翻译」「出错了」由各自的流程写，这里一律覆盖会把它们冲掉。
   * 以前有 `if (out.classList.contains("empty")) out.dataset.placeholder = 等待结果…` ——
   * 只要面板处于空态，切个语言就把「点 ↻ 翻译」变成「等待结果…」，自相矛盾。
   */
  function refreshShellText() {
    const closeT = panel.querySelector('[data-act="close"]');
    if (closeT) closeT.title = T('panel_close', '关闭 (Esc)');
    const detailTitle = T('panel_more_title', '查看详细信息');
    panel.querySelectorAll('[data-act="detail-one"]').forEach((b) => {
      b.title = detailTitle;
      b.setAttribute('aria-label', detailTitle);
    });
    if (trigger) trigger.title = T('trigger_translate', '翻译选中内容');
    /* 原文按钮的 title 带「当前显示中 / 隐藏中」，交给 syncSrcBtn 统一写；
       以前这里用通用文案覆盖，applyState 里先 syncSrcBtn 再 refreshShellText 就被冲掉了。 */
    syncSrcBtn();
    /* 图钉按钮的 title 也跟着语言走（它由 syncPinBtn 维护，这里补一次） */
    syncPinBtn();
    refreshStatusText();
  }
  /** 单条模式下的尾部操作条（多条时每条自己带一排，见 slotHtml） */

  function mount() {
    if (!document.documentElement.contains(host)) document.documentElement.appendChild(host);
  }

  /* ---- 外观：主题 / 字号 / 尺寸 ---- */

  const lightQuery = window.matchMedia
    ? window.matchMedia('(prefers-color-scheme: light)')
    : null;

  function resolveDark() {
    const t = prefs.theme || 'auto';
    if (t === 'light') return false;
    if (t === 'dark') return true;
    return lightQuery ? !lightQuery.matches : true;
  }

  function applyTheme() {
    const light = !resolveDark();
    window.RTM3Theme.apply(shadow.host, prefs.themeColor, light ? 'light' : 'dark');
    panel.classList.toggle('light', light);
    panel.dataset.rtTheme = light ? 'light' : 'dark';
    // 按钮不在面板里（是 shadow 的另一个子节点），主题得单独同步一次
    trigger.classList.toggle('light', light);
  }

  function applyFontSize() {
    const fs = Math.min(48, Math.max(11, Number(prefs.fontSize) || 20));
    panel.style.setProperty('--rt-fs', fs + 'px');
    panel.style.setProperty('--rt-fs-sm', (fs * 0.92).toFixed(2) + 'px');
    panel.style.setProperty('--rt-fs-xs', (fs * 0.85).toFixed(2) + 'px');
  }

  function panelWidth() {
    return Math.min(1600, Math.max(280, Number(prefs.panelWidth) || 320));
  }

  /** 面板 / 按钮与视口边缘的最小间距（物理像素，网页缩放后观感不变） */
  const EDGE = 12;

  /** 获取当前可用视口宽高（CSS 像素，常规缩放下剔除横向滚动条占用）。 */
  function viewportSize() {
    const vv = window.visualViewport;
    const useVv = vv && Math.abs((vv.scale || 1) - 1) < 0.01;
    const rawW = useVv ? Math.min(window.innerWidth || vv.width, vv.width || window.innerWidth) : window.innerWidth;
    const rawH = useVv ? Math.min(window.innerHeight || vv.height, vv.height || window.innerHeight) : window.innerHeight;
    return {
      width: Math.max(120, Number(rawW) || 120),
      height: Math.max(120, Number(rawH) || 120)
    };
  }

  let diagOpen = false;

  /** 按当前浏览器视口实际高度与页面缩放比，换算面板自身允许的最大布局高度（保留上下 EDGE 留白）。 */
  function maxPanelViewportHeight() {
    return Math.max(80, Math.floor(viewportSize().height * zoom - 2 * EDGE));
  }

  /** 自适应时正文区的上限（vh，0 = 不限）。认不出的值退回 46 —— 和改动前那条 CSS 一样 */
  function panelMaxHeight() {
    const v = Number(prefs.panelMaxHeight);
    return Number.isFinite(v) ? Math.min(100, Math.max(0, v)) : 46;
  }

  function applyPanelSize() {
    panel.style.width = panelWidth() + 'px';

    const vpMax = maxPanelViewportHeight();
    const h = Number(prefs.panelHeight) || 0;
    const wanted = h > 0 ? Math.min(2400, Math.max(200, h)) : 0;
    const panelCap = wanted > 0 ? Math.min(wanted, vpMax) : vpMax;
    if (wanted > 0) {
      panel.style.maxHeight = panelCap + 'px';
      panel.classList.add('fixed-h');
    } else {
      panel.style.maxHeight = vpMax + 'px';
      panel.classList.remove('fixed-h');
    }

    const hasImg = Boolean(srcBox && srcBox.classList.contains('has-img') && !srcBox.classList.contains('hidden'));
    const imgRatioCap = Math.round(panelCap * 0.42);
    const imgReserveCap = panelCap - 210;
    const imgMax = Math.max(88, Math.min(imgRatioCap, imgReserveCap));
    panel.style.setProperty('--rt-img-max-h', imgMax + 'px');

    if (hasImg && diagOpen) {
      const imgRectH = Math.min(imgMax + 16, Math.max(88, srcBox.getBoundingClientRect().height || imgMax + 16));
      const diagMax = Math.max(76, Math.min(Math.round(vpMax * 0.34), Math.floor(panelCap - imgRectH - 165)));
      panel.style.setProperty('--rt-diag-max-h', diagMax + 'px');
    } else {
      panel.style.removeProperty('--rt-diag-max-h');
    }

    // 只在自适应模式下有用（固定高度时上面那条 max-height: none 说了算）
    const mh = panelMaxHeight();
    panel.classList.toggle('no-max-h', mh === 0);
    panel.style.setProperty('--rt-max-h', mh + 'vh');
  }

  /* ---- 页面缩放补偿 ---- */
  /* 网页被 Ctrl+加减号放大时，整页的 CSS 像素都会跟着变大，
     我们这些 fixed 定位的面板同样逃不掉。这里把标签页的真实缩放比
     从后台问出来（chrome.tabs.getZoom），再用 1/zoom 缩回去。
     面板走 transform，小圆点直接改尺寸 —— 后者能让 hover 放大照常工作。 */

  /** 按钮边长（px）。限制在 20~96，和设置页的输入框范围一致 */
  function triggerSize() {
    return Math.min(96, Math.max(20, Math.round(Number(prefs.triggerSize) || 28)));
  }

  /** 当前选中的按钮预设 */
  function triggerPreset() {
    return TRIGGER_PRESETS[prefs.triggerStyle] || TRIGGER_PRESETS.badge;
  }

  /** 换样式：切 class、换图标（底色和形状都在 CSS 里，按 class 走） */
  function applyTriggerStyle() {
    const id = TRIGGER_PRESETS[prefs.triggerStyle] ? prefs.triggerStyle : 'badge';
    for (const key of Object.keys(TRIGGER_PRESETS)) trigger.classList.toggle('s-' + key, key === id);
    // 用户自己粘的 SVG 优先，底座（底色 / 形状）还是用上面选的那个预设
    const markup = sanitizeTriggerSvg(prefs.triggerSvg) || TRIGGER_PRESETS[id].html;
    // 只在内容真变了才动 innerHTML：这个函数现在每次显示按钮都会走一遍，
    // 每次都重设等于每次把 SVG 重新解析一遍，还会把 hover 动画打断
    if (triggerIcon.__markup !== markup) {
      triggerIcon.innerHTML = markup;
      triggerIcon.__markup = markup;
    }
    applyZoom();
  }

  /** 自定义面板样式：把用户的 CSS 追加注入到 shadow root 末尾。
   *
   *  **为什么要我们自己注入**：面板在 shadow DOM 里，页面级 CSS（Stylus / user.css /
   *  浏览器自带的用户样式表）**根本进不来**。hcfy 那种能直接写 `#translate-panel` 的玩法，
   *  是因为它的面板在页面 DOM 里 —— 我们不是，所以只能在设置页里收 CSS 再由我们塞进去。
   *
   *  **为什么追加在最后**：和预设主题的选择器同优先级时，靠「后出现」胜出，
   *  天然形成「默认值 < 预设主题 < 用户自定义」三层，不需要 !important。 */
  let userCssEl = null;
  function applyUserCss(css) {
    const text = String(css == null ? '' : css);
    if (!text.trim()) {
      if (userCssEl) {
        userCssEl.remove();
        userCssEl = null;
      }
      return;
    }
    if (!userCssEl) {
      userCssEl = document.createElement('style');
      userCssEl.id = 'rt-user-css';
      shadow.appendChild(userCssEl);
    }
    userCssEl.textContent = text;
  }

  function applyAppearance() {
    applyTheme();
    applyFontSize();
    applyPanelSize();
    applyTriggerStyle();
    applyUserCss(prefs.panelCss);
  }

  function applyZoom() {
    const k = 1 / zoom;
    const size = triggerSize();

    panel.style.setProperty('--rt-zs', String(k));
    panel.style.setProperty('--rt-zoom', String(zoom));

    // 按钮不用 transform（会和 hover 的 scale 打架），直接把尺寸按 1/zoom 缩。
    // 而且写成 CSS 变量、不是内联 width/height —— 内联样式会挡住外面来的样式，
    // 尺寸一写死，外观就锁死了。
    // box-shadow 留在 CSS 里不带 k：它跟着元素一起被缩放，视觉上本来就是恒定的。
    trigger.style.setProperty('--rt-tr-size', (size * k).toFixed(2) + 'px');
    trigger.style.setProperty(
      '--rt-tr-radius',
      triggerPreset().round ? (size * 0.29 * k).toFixed(2) + 'px' : '50%'
    );
    trigger.style.setProperty('--rt-tr-font', (size * 0.47 * k).toFixed(2) + 'px');
  }

  /** 抄一份 rect。必须写成显式的六个字段：DOMRect 的 left/top/right/bottom 挂在原型上，
      `{ ...rect }` 只会抄到 x / y / width / height 四个，另外四个是 undefined。 */
  function copyRect(r) {
    if (!r) return null;
    return {
      left: r.left, right: r.right, top: r.top, bottom: r.bottom,
      width: r.width, height: r.height
    };
  }

  function setZoom(next) {
    const z = Math.min(5, Math.max(0.25, Number(next) || 1));
    if (Math.abs(z - zoom) < 0.001) return;
    zoom = z;
    applyZoom();

    /* 位置得按新缩放重算一遍（间距、面板宽度在 CSS 像素里都跟着 1/zoom 变，夹取也要
       按新的视口算）。锚点**原样**拿去重算：标签页缩放只把视口尺寸改了，页面里元素的
       CSS 坐标一动不动（`window.innerWidth` 1170 → 780，而同一个字的 x 还是 104）。
       也**不重新去读选区** —— 鼠标划词时读出来的是鼠标位置，缩放一下面板就跳到鼠标那儿了。 */
    if (panel.classList.contains('show')) placePanel(lastAnchor);
    else applyPanelSize();
    if (trigger.classList.contains('show')) updateTrigger();
  }

  async function syncZoom() {
    try {
      const z = await chrome.runtime.sendMessage({ type: 'rt-get-zoom' });
      if (typeof z === 'number') setZoom(z);
    } catch {
      /* 拿不到就按 100% 算，最坏情况就是和以前一样跟着网页缩放 */
    }
  }

  if (lightQuery) {
    const onSchemeChange = () => {
      if ((prefs.theme || 'auto') === 'auto') applyTheme();
    };
    lightQuery.addEventListener('change', onSchemeChange);
  }

  /* ---- 位置 ---- */

  /** 按钮贴鼠标时离指针的偏移（物理像素）。必须拉开一点：压着指针的话按钮一出现就
      命中 :hover，于是「鼠标停在按钮上不消失」永远为真，那个计时器再也没机会到点。 */
  const MOUSE_GAP = 14;

  /**
   * 把面板夹进视口，保证它**整个**都看得见。
   *
   * 坐标系容易搞错：面板是 fixed + `transform: scale(1/zoom)`，origin 在左上角 ——
   * 缩放**不会移动左上角**，所以 `left/top` 就是视觉左上角，但视觉宽高要乘 1/zoom
   * （`offsetWidth` 是不含 transform 的布局尺寸）。夹取要在视觉尺寸上算，否则一缩放右/下就错。
   * 面板比视口还大时没得选，只能贴左上角。
   */
  function clampPanel(x, y) {
    const vp = viewportSize();
    const k = 1 / zoom;
    const edge = EDGE * k;
    const wVis = panel.offsetWidth * k;
    const hVis = panel.offsetHeight * k;
    const maxX = vp.width - wVis - edge;
    const maxY = vp.height - hVis - edge;

    return {
      x: maxX <= edge ? edge : Math.min(Math.max(x, edge), maxX),
      y: maxY <= edge ? edge : Math.min(Math.max(y, edge), maxY)
    };
  }

  function placePanel(anchor) {
    applyPanelSize();
    // 存一份副本：锚点是 DOMRect（活在页面里），下次缩放要拿它重算位置
    if (anchor) lastAnchor = copyRect(anchor);


    /* 钉住时**一律不重定位**：用户已经把面板放在想放的地方了。
       注意这里只拦 placePanel（位置计算），**不拦 keepPanelInView** ——
       面板变高/变矮或视口缩小时仍要被拉回视口，否则会卡在屏幕外。 */
    if (panelPinned) {
      keepPanelInView();
      return;
    }
    const k = 1 / zoom;
    const w = panelWidth();
    const rw = w * k;          // 反向缩放后面板在页面 CSS 像素里占多宽
    const gap = 14 * k;        // 物理上恒为 14px
    const edge = EDGE * k;
    const vw = viewportSize().width;

    // LTR 贴选区右下、放不下翻左侧；RTL 反过来（从右往左读，贴左下再翻右侧）。
    let x = anchor ? (panelDirection === 'rtl' ? anchor.left - rw - gap : anchor.right + gap) : vw - rw - edge;
    const y = anchor ? anchor.bottom + 10 * k : 80 * k;
    if (anchor && (panelDirection === 'rtl' ? x < edge : x + rw > vw - edge)) {
      x = panelDirection === 'rtl' ? anchor.right + gap : anchor.left - rw - gap;
    }

    const p = clampPanel(x, y);
    panel.style.left = p.x + 'px';
    panel.style.top = p.y + 'px';
  }

  /**
   * 内容变高之后（流式输出、展开诊断）面板可能顶出视口底部，把它拉回来。
   * 只在真的出界时才动，避免面板无谓地跳。
   */
  function keepPanelInView() {
    if (!panel.classList.contains('show')) return;
    const x = parseFloat(panel.style.left) || 0;
    const y = parseFloat(panel.style.top) || 0;
    const p = clampPanel(x, y);
    if (p.x !== x) panel.style.left = p.x + 'px';
    if (p.y !== y) panel.style.top = p.y + 'px';
  }

  /*
   * 面板尺寸一变就把自己拉回视口内。
   *
   * 原来只有「流式输出 / 展开诊断 / 露原文区」这几处**代码主动调用** keepPanelInView ——
   * 但高度变化也可能来自**纯 CSS**（自定义面板样式里的悬停展开之类），那边调用不了 JS。
   * 于是展开时面板会顶出屏幕底部（kniph 2026-11-01 报的）。
   *
   * 用 ResizeObserver 盯住面板本身：高度一变就校正一次。它在**过渡期间**每帧都会回调，
   * 所以展开动画全程都贴着视口走，不会先冲出去再被拉回来。
   * 只在真的出界时才动（keepPanelInView 内部就是这么判的），不会让面板无谓地跳。
   */
  const panelResizeObs = new ResizeObserver(() => {
    keepPanelInView();
  });

  function syncPanelViewport() {
    applyPanelSize();
    keepPanelInView();
  }
  window.addEventListener('resize', syncPanelViewport);
  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', syncPanelViewport);
  }

  /* ---- 面板开关 ---- */

  function showPanel(anchor) {
    panelClosedByUser = false;   // 重新打开 = 恢复接收回包
    panelResizeObs.observe(panel);   // 高度一变就贴回视口

    mount();
    // 先显示再定位：面板高度是内容撑出来的，藏着的时候量到的是 0，
    // 夹取会以为它塞得下而贴着底边放，结果底部被切掉。
    panel.classList.add('show');
    panel.dir = panelDirection;
    placePanel(anchor);
    keepPanelInView();
  }

  function hidePanel() {
    tooltipCtrl?.hide();
    panelClosedByUser = true;
    /* 藏起来**不等于**请求结束 —— 后台收到 abort 后通常不回 done/fatal。
       这里不收尾的话：busy 一直为 true、各槽 state 还停在 busy、
       挂起的 deltaTimer 继续重绘一个看不见的面板。
       后果是下次打开面板点那一槽的「重试」被 `if (sl && sl.state === 'busy') return` 挡掉。 */
    cancelPendingDelta();
    leaveBusy();
    for (const s of slots) {
      /* 已经有译文的退回 done（留着给用户看），没有的退回 idle */
      if (s && s.state === 'busy') s.state = s.text ? 'done' : 'idle';
    }
    panel.classList.remove('show');
    /* 关闭就松开图钉：下次划词该跟着选区走（这是绝大多数时候想要的行为）。 */
    if (panelPinned) { panelPinned = false; syncPinBtn(); }
    /* 藏起来就等于用户不要这个结果了 —— 明确告诉后台停手。
       后台只在收到新的 translate 时才 abort，这里藏了面板、请求还在跑完（OCR 那种慢的能跑几十秒）。 */
    if (port) {
      try {
        port.postMessage({ type: 'abort' });
      } catch {
        /* 端口已断开 */
      }
    }
  }

  /* ---- 按钮自动消失 ----
     三条规矩：出现之后鼠标一直不动，过 triggerIdleSec 秒就消失；鼠标停在按钮上时不算
     （人明显在看它）；从按钮上移开又没点，过 triggerLeaveSec 秒消失，移回去就作废。
     两个时间都在设置页里调，填 0 = 关掉那一项。 */
  let trigIdleTimer = null;
  let trigLeaveTimer = null;
  /** 鼠标现在是不是停在按钮上（由 mousemove 那个监听维护） */
  let trigHovered = false;
  /** 按钮最近一次出现的时刻 —— 刚出现那一下不算「停在按钮上」，见 mousemove 里的说明 */
  let trigShownAt = 0;

  function clearTriggerTimers() {
    if (trigIdleTimer) { clearTimeout(trigIdleTimer); trigIdleTimer = null; }
    if (trigLeaveTimer) { clearTimeout(trigLeaveTimer); trigLeaveTimer = null; }
  }

  /** 主计时：从「按钮出现」或「鼠标又动了一下」开始数。
      两个计时一起清 —— 显示之前残留的那个「移开短计时」要是不干掉，它到点会把刚
      显示出来的按钮顺手抹掉（实测：鼠标刚好从按钮上滑过之后重划一次就踩到了）。 */
  function armTriggerIdle() {
    clearTriggerTimers();
    const sec = Number(prefs.triggerIdleSec) || 0;
    trigIdleTimer = sec > 0 ? setTimeout(hideTrigger, sec * 1000) : null;
  }

  /** 鼠标从按钮上移开：走那个「很短的时间」；没配就退回主计时 */
  function armTriggerLeave() {
    clearTriggerTimers();
    const sec = Number(prefs.triggerLeaveSec) || 0;
    if (sec > 0) trigLeaveTimer = setTimeout(hideTrigger, sec * 1000);
    else armTriggerIdle();
  }

  function hideTrigger() {
    clearTriggerTimers();
    trigHovered = false;
    tooltipCtrl?.hide();
    trigger.classList.remove('show');
  }

  function setStatus(text, kind) {
    const rendered = text || '';
    msgBox.textContent = rendered;
    msgBox.className = 'rt-msg' + (kind ? ' ' + kind : '');
    const footBox = typeof msgBox.closest === 'function'
      ? msgBox.closest('.rt-foot')
      : (msgBox.parentElement && msgBox.parentElement.parentElement);
    if (msgBox.parentElement) msgBox.parentElement.hidden = !rendered;
    if (footBox) footBox.hidden = !rendered;
    /* 静态 i18n 文案才记元数据；拼出来的动态状态（HTTP · 耗时 · 路径）不记。 */
    lastStatusI18n = (lastTLookup && lastTLookup.out === rendered) ? lastTLookup.meta : null;
    lastStatusRenderedText = rendered;
  }

  /* 切语言时重算状态行：只在它仍是刚才那条静态文案时动手，别覆盖后来写入的实时状态。 */
  function refreshStatusText() {
    if (!lastStatusI18n || msgBox.textContent !== lastStatusRenderedText) return;
    msgBox.textContent = T(lastStatusI18n.key, lastStatusI18n.fallback, lastStatusI18n.params);
    lastStatusRenderedText = msgBox.textContent;
  }

  /* 顶栏那盏灯的四种状态（悬停时给一句话，省得靠猜） */
  /* 小圆点顶部那句提示。做成函数而不是常量表 —— 换了语言要能立刻跟着变 */
  /**
   * 灯的悬停提示。
   *
   * `kind` 为空 = 熄灭，这时给「空闲」而不是「翻译失败」——
   * 第十一版 §2 P0-3 指出：后台被回收后的收尾调 `setDot('')`，
   * 原来 dotTip 只认 on/ok、其余一律返回「翻译失败」，于是**什么都没发生却报失败**。
   */
  const dotTip = (kind, tip) => {
    if (tip) return tip;                    // 调用方给了具体文案就用它
    if (kind === 'on') return T('trigger_dot_on', '正在翻译…');
    if (kind === 'ok') return T('trigger_dot_ok', '翻译成功');
    if (kind === 'err') return T('trigger_dot_err', '翻译失败');
    return T('dot_idle_tip', '空闲');
  };

  /** 第二参是可选的悬停文案 —— 以前它被吞掉，`setDot('', 「空闲」)` 会反写成「翻译失败」 */
  function setDot(kind, tip) {
    dot.className = 'rt-dot' + (kind ? ' ' + kind : '');
    dot.title = dotTip(kind, tip);
  }
  /* ---- 两种「铺界面」的公共骨架 ----------------------------------------
     「进忙碌态」和「报失败」在多处出现（翻译开场 / OCR 开场 / 截图开场失败 /
     结果失败 / OCR 失败）。各写一套的话，总线数一样，但改一处（比如多收一个诊断行、
     换个灯的状态）就容易漏。收在这里，调用方只管传差异项。 */

  /**
   * 进忙碌态：清空结果区、写占位、灯转「进行中」、重试按钮禁用。
   * 调用方各自再补与本次动作相关的部分（原文区怎么填、状态栏那句具体写什么）。
   *
   * @param {string}  placeholder 结果区空着时显示的灰字（「等待结果…」/「等待识别…」）
   * @param {string}  statusText  状态栏那句
   * @param {object}  [opts]
   * @param {string}  [opts.statusKind] 状态栏语气（'warn' 等），不传就是普通色
   * @param {boolean} [opts.clearSrc]   连原文区一起清空（OCR 开场要，翻译开场自己有内容要写）
   * @param {boolean} [opts.cancelDelta] 先掐掉正在排队的流式分片（OCR 开场要）
   */
  function enterBusy(placeholder, statusText, opts = {}) {
    if (opts.cancelDelta) cancelPendingDelta();
    busy = true;
    /* **占位文案的时序**：CSS 是 `.rt-out.empty::before { content: attr(data-placeholder) }`，
       所以「写 data-placeholder」和「加 empty」必须一起做。
       以前先 remove(empty) 再写 dataset → 「等待结果…」根本不显示（空白一片）。

       多条对比时**别清空结果区**（kniph 2026-10-17）：抹掉等于把别的条已经翻好的
       译文一起清了、滚动位置也归零。交给 renderSlots 按槽渲染。 */
    /* **单条也走块渲染**（kniph 2026-11-16）：多条对比时「翻译中…」贴在配置名旁边，
       单条却铺一句「等待结果…」，两种形态不一样。有槽就按槽画。 */
    if (slots.length <= 1) {
      const only = slots[0];
      if (only) {
        /* **进忙碌态一律清空旧译文**（kniph 2026-11-25）：
           「第一次翻译」和「重试」必须显示同一屏 —— 都是配置名 +「翻译中…」+ 空白。
           以前保留 s.text 等新分片覆盖，重试时那一片旧译文就一直顶着，
           和第一次翻译的画面完全两样。 */
        only.state = 'busy';
        only.text = '';
        only.error = '';
        only.statusText = '';
        outBox.classList.remove('empty');
        renderSlots();
      } else {
        outBox.textContent = '';
        outBox.dataset.placeholder = placeholder;
        outBox.classList.add('empty');
      }
    } else {
      /* **这里不碰各槽的 state / text**（kniph 2026-11-26 报的 bug）：
         顶栏临时加一条配置时，别的槽里已经翻好的结果必须原样留着。
         而 enterBusy 不知道「本轮要跑哪几条」—— targets 是后面才算出来的。
         所以清空与标 busy 统一由 translate 的 targets 循环做（那里范围是准的）。
         这里只把结果区标成非空态，别让占位符顶上来。 */
      outBox.classList.remove('empty');
    }
    if (opts.clearSrc) {
      srcBox.textContent = '';
      srcBox.classList.remove('has-img');
    }
    resetDiag();
    setStatus(statusText, opts.statusKind || '');
    setDot('on');
  }

  function leaveBusy() {
    cancelPendingDelta();
    busy = false;
  }

  /**
   * 报失败：结果区换成一句错、灯转红、诊断里留一行原因。
   * 不进忙碌态、也不碰「原文区」—— 失败时原文照旧留在那儿给用户看。
   *
   * @param {string} why     写进状态栏、也写进诊断的那句原因
   * @param {object} [opts]
   * @param {string} [opts.diagKey]    诊断行的标题（默认「错误」）
   * @param {string} [opts.placeholder] 结果区的灰字（默认「出错了」）
   * @param {Array}  [opts.diag]       诊断行；不传就用 `[{k: diagKey, v: why}]`
   *                                   （「没返回内容」那条要摊整块 buildDiag，所以留个口子）
   */
  function showFailure(why, opts = {}) {
    leaveBusy();
    /* **失败也走块渲染**（kniph 2026-10-17：单条和多条统一）。
       以前是 textContent='' 铺一句占位文字 —— 块没了、里面那排
       「复制 / 朗读 / 重试」也跟着没了，而失败态恰恰最需要「重试」。
       slotHtml 的 fail 分支本来就会把 error 文本画出来。

       占位符只在**一条槽都没有**时才用（CSS 是 `.rt-out.empty::before`）：
       以前先写 dataset 再 remove('empty') → 占位永远是死代码，失败时一片空白。 */
    const placeholder = opts.placeholder || T('panel_error_fallback', '出错了');
    if (slots.length <= 1) {
      const only = slots[0];
      if (only) {
        only.state = 'fail';
        only.error = why;
        renderSlots();
      } else {
        outBox.textContent = '';
        outBox.dataset.placeholder = placeholder;
        outBox.classList.add('empty');   // 和上面那句必须成对
      }
    } else {
      /* 多槽：**把这条全局错误落到还没有自己结果的槽上**（第十一版指出原来只在
         外层 setStatus 报一句、槽里保持旧译文，用户看见的是上一次的成功结果，
         以为这次也成功了）。已经有结果的槽不动 —— 那条的成败由它自己说了算。 */
      for (const s2 of slots) {
        if (s2 && s2.state !== 'done' && s2.state !== 'fail') {
          s2.state = 'fail';
          s2.error = why;
        }
      }
      renderSlots();
    }
    setStatus(why, 'err');
    setDot('err');
    showDiag(opts.diag || [{ k: opts.diagKey || T('panel_error', '错误'), v: why, err: true }]);
  }

  /* ---- 顶部的「原文」开关 ---- */

  function syncSrcBtn() {
    const on = !!prefs.showOriginal;
    srcBox.classList.toggle('hidden', !on);
    srcBtn.classList.toggle('on', on);
    srcBtn.title = T(on ? 'panel_src_showing' : 'panel_src_hidden', on ? '隐藏原文（当前显示中）' : '显示原文（当前隐藏中）');
  }

  /* 写存档的唯一入口：**读整个 state → 让调用方改一改 → 写回去**。
     串行化：连着写两次（比如快速点两下顶部那个「原文」按钮）两次读写会交错，
     后完成的那次可能写的是先发起的值 —— 落盘的设置就和界面上的不一样了。
     `mutate(st)` 返回 false 表示「这次不该写」（存档里没这块东西），直接跳过。 */
  let saveChain = Promise.resolve();

  function mutateState(mutate) {
    saveChain = saveChain.then(async () => {
      try {
        const raw = await chrome.storage.local.get('state');
        const st = raw && raw.state;
        if (!st || mutate(st) === false) return;
        await chrome.storage.local.set({ state: st });
      } catch {
        /* 存不下就算了，本次会话内已经生效 */
      }
    });
    return saveChain;
  }

  /** 把一项设置写回 storage —— 和设置页共用同一份 state */
  function saveSetting(key, value) {
    return mutateState((st) => {
      st.settings = { ...(st.settings || {}), [key]: value };
    });
  }

  /* 写 state.ocr.imageConfigId —— 面板在图片模式下拨顶栏那个下拉时改的就是它。
     和 saveSetting 共用一条链，免得两次「读-改-写」互相盖掉。
     **必须先写下去再发请求**：后台是 loadState() 现读存档挑配置的（同换目标语言那个坑）。 */
  function saveImageConfigId(id) {
    return mutateState((st) => {
      if (!st.ocr) return false;
      st.ocr.imageConfigId = id;
    });
  }

  /* ---- 底部「…」里的诊断 ---- */

  /**
   * 字节数 → 人能读的大小。
   *
   * ⚠️ **这个函数有两份**：这份是设置页的，`content.js` 里那份是面板的
   * （content script 不能 import，只能手抄 —— 和 TRIGGER_CSS / PANEL_CSS 同一个处境）。
   * 两份**必须逐字一致**：它们显示的是同一个量（截图 / 响应的大小），
   * 各写各的就会出现「设置页说 49 KB、面板说 48.8 KB」（kniph 2026-10-18 通读发现，
   * 原来两份的小数位规则就不一样）。test-lib 有一条断言逐值比对两边的输出。
   */
  function formatBytes(n) {
    const b = Math.max(0, Number(n) || 0);
    if (b < 1024) return b + ' B';
    if (b < 1024 * 1024) return (b / 1024).toFixed(1) + ' KB';
    return (b / 1024 / 1024).toFixed(1) + ' MB';
  }

  function buildDiag(r) {
    const rows = [];
    const secs = (v) => (typeof v === 'number' ? (v / 1000).toFixed(2) + ' s' : '—');
    // 截图翻译时先交代这段原文是怎么来的 —— 直传模式下压根没有原文，更要说清楚
    if (lastOcr) {
      rows.push(lastOcr.direct
        ? {
      kKey: 'diag_img_mode',
      k: '处理方式',
      v: T('diag_img_direct', '图片直传') + (lastOcr.bytes ? T('panel_size_suffix', ' · 图 $1$', [formatBytes(lastOcr.bytes)]) : ''),
      hint: T('panel_img_template_hint', '设置里勾了「禁用外置 OCR」，这张图是靠 {{image}} 塞进请求模板的')
          }
        : {
      kKey: 'diag_img_mode',
      k: '处理方式',
      v: T('diag_img_ocr', '外置 OCR') +
        (lastOcr.provider ? ` · ${lastOcr.provider}` : '') +
        (typeof lastOcr.ms === 'number' ? ` · ${secs(lastOcr.ms)}` : '') +
        (lastOcr.bytes ? T('panel_size_suffix', ' · 图 $1$', [formatBytes(lastOcr.bytes)]) : ''),
      hint: T('panel_shot_ocr_hint', '这段原文是剪切板里那张截图认出来的')
          });
    }
    if (r.requestSource) rows.push({ k: T('diag_request_source', '请求来源'), v: r.requestSource });
    if (r.status) rows.push({ k: 'HTTP', v: String(r.status) });
    rows.push({ k: T('diag_first', '首字'), v: secs(r.firstDeltaMs), hint: T('diag_first_hint', '第一个译文分片出现的时间，你等待的就是它') });
    rows.push({ k: T('diag_total', '总耗时'), v: secs(r.ms) });
    if (r.mode) rows.push({ k: T('diag_mode', '响应格式'), v: String(r.mode).toUpperCase() });
    if (typeof r.chunks === 'number') rows.push({ k: T('diag_chunks', '分片'), v: String(r.chunks) });
    if (r.bytes) rows.push({ k: T('diag_bytes', '响应大小'), v: formatBytes(r.bytes) });
    if (r.usedPath) rows.push({ k: T('diag_path', '命中路径'), v: r.usedPath });
    // 这次到底调了哪个模型 —— 从请求体（或地址）里读出来的那个名字。
    // 读不到就整行不显示（内置适配器没有请求文本），别写个「未知」占地方。
    if (r.model) rows.push({ k: T('diag_model', '模型'), v: r.model, hint: T('diag_model_hint', '这条请求里写的模型名（读的是请求体 / 地址，不是猜的）') });

    if (r.reasoningChars) {
      rows.push({
        k: T('diag_think', '模型思考'),
        v: r.reasoningChars + T('diag_think_on', ' 字 —— 思考没关掉，翻译场景把 reasoning_effort 设成 "none" 会快很多'),
        warn: true
      });
    } else {
      rows.push({ k: T('diag_think', '模型思考'), v: T('diag_think_off', '无（直接作答）') });
    }

    if (r.missingVars && r.missingVars.length) {
      rows.push({ k: T('diag_missing', '缺失变量'), v: r.missingVars.join('、'), err: true });
    }
    for (const w of (r.warnings || [])) {
      /* warning 可能是字符串（解析器的备注），也可能是 { code, text, shape } ——
         后者按当前语言重算，shape 是运行时结构不翻。 */
      const v = (w && typeof w === 'object' && w.code)
        ? T(w.code, w.text || '') + (w.shape || '')
        : w;
      rows.push({ k: T('diag_warn', '提示'), v, warn: true });
    }
    if (r.error) rows.push({ k: T('diag_err', '错误'), v: r.error, err: true });
    return rows;
  }

  function showDiag(rows) {
    /* 行怎么画由 lib/panel-core.js 负责 —— 设置页预览用的是同一份，
       免得那边手抄一遍又落后（2026-11-01）。这里只管状态。 */
    RTPanelCore.renderDiag(diagBox, rows);
    const any = rows.length > 0;
    const warn = rows.some((x) => x.warn || x.err);
    if (slots.length === 1 && slots[0]) {
      diagBox.dataset.configId = slots[0].configId;
    }
    const footBox = typeof msgBox.closest === 'function'
      ? msgBox.closest('.rt-foot')
      : (msgBox.parentElement && msgBox.parentElement.parentElement);
    if (msgBox.parentElement) msgBox.parentElement.hidden = !msgBox.textContent;
    if (footBox) footBox.hidden = !msgBox.textContent;
    diagBox.hidden = !any || !diagOpen;
    if (slots.length === 1) {
      const detail = outBox.querySelector('[data-act=detail-one]');
      if (detail) {
        detail.disabled = !any;
        detail.classList.toggle('warn', warn);
        detail.setAttribute('aria-expanded', String(!diagBox.hidden));
      }
    }
    applyPanelSize();
  }

  function resetDiag() {
    diagOpen = false;
    diagBox.textContent = '';
    diagBox.dataset.configId = '';
    diagBox.hidden = true;
    panel.querySelectorAll('[data-act=detail-one]').forEach((detail) => {
      detail.classList.remove('warn');
      detail.setAttribute('aria-expanded', 'false');
      if (slots.length <= 1) detail.disabled = true;
    });
    applyPanelSize();
  }

  /* 重连收尾：忙碌中的槽统一退回 idle，不谎称完成（第十版）。
     抽成纯函数，让断言能验证「busy → idle、不出现 done、译文保留」。 */
  function settleSlotsAfterReconnect(list) {
    for (const s2 of list) {
      if (s2 && s2.state === 'busy') s2.state = 'idle';
    }
    return list;
  }

  /* 发送失败时把刚标 busy 的槽退回；slotBy 由调用方提供，便于单测注入。 */
  function rollbackBusySlots(ids) {
    for (const id of ids) {
      const sl = slotBy(id);
      if (sl && sl.state === 'busy') sl.state = sl.text ? 'done' : 'idle';
    }
  }

  /* ---- 端口通信 ---- */

  let port = null;

  /* ---- 端口：连接 / 断开 / 重连 ----------------------------------
   *
   * **火狐的关键差异**（kniph 2026-11-15 实测报的）：MV3 的后台在火狐是**事件页**，
   * 空闲约 30 秒就被回收，端口随之断开；Chromium 是 service worker，行为不同。
   *
   * 所以「断开」必须区分两种情况：
   *   1. 后台只是被系统回收 → **重连即可**，不该报错
   *   2. 扩展被禁用 / 卸载     → connect 会失败，那时才该报「请刷新页面」
   *
   * 这段代码踩过三个坑（第十版 §2 P0-3 逐条指出），都在下面注释里标了：
   *   · `reconnecting` 旗在 finally 里立即复位，而 onDisconnect 是异步派发的 → 旗失效
   *   · `port = null` 无条件清，旧端口的延迟回调会把刚建的新 port 清掉
   *   · connect 只要不抛就返回真，扩展被禁用时会「连上又立刻断」→ 无限重连
   */

  /** 当前端口对象本身。拿它做身份校验，防止旧端口的回调清掉新端口。 */
  let portStamp = 0;
  /** 连续重连次数。超过上限说明「连上就断」，那时该报错而不是无限重试。 */
  let reconnectTries = 0;
  const RECONNECT_MAX = 3;

  function connectPort() {
    let p = null;
    try {
      p = chrome.runtime.connect({ name: 'rt-translate' });
    } catch {
      port = null;
      return null;
    }
    port = p;
    const stamp = ++portStamp;
    p.onMessage.addListener(onPortMessage);
    p.onDisconnect.addListener(() => {
      /* **身份校验**：只有「当前这个端口」断掉才处理。
         旧端口的 onDisconnect 可能延迟到新端口建好之后才派发，
         那时不校验就会把刚建的新 port 清成 null（第十版指出的第二个坑）。 */
      if (stamp !== portStamp) return;
      port = null;
      handleDisconnect();
    });
    try {
      p.postMessage({ type: 'hello' });
    } catch {
      /* 端口刚建立就被对端丢掉（SW 正在被回收 / 扩展刚好重载在这一瞬）。
         退化成「拿不到端口」，由调用方走 postOrFail。 */
      if (stamp === portStamp) port = null;
      return null;
    }
    return p;
  }

  /**
   * 端口断开后的处理。
   *
   * **不能用「连接是否成功」来判断扩展是否还在** —— connect 只要不抛就返回一个端口对象，
   * 而扩展被禁用时它是「连上又立刻断」。所以用**重试次数上限**：
   * 连断超过 RECONNECT_MAX 次，才认定是真的没了，走 portGone。
   */
  function handleDisconnect() {
    const wasBusy = busy;
    if (reconnectTries >= RECONNECT_MAX) {
      reconnectTries = 0;
      if (wasBusy) portGone();
      return;
    }
    reconnectTries += 1;
    const again = connectPort();
    if (!again) {
      if (wasBusy) portGone();
      return;
    }
    /* 连上了 —— 说明后台只是被回收过。连着几次都立刻又断的话，
       下一次 handleDisconnect 会撞到 RECONNECT_MAX，那时才报错。 */
    if (!wasBusy) return;
    /* 忙碌中断开：那条请求确实丢了，别让面板永远停在「翻译中…」。
       **不把槽标成 done**（第十版指出：会把带半截 delta 的槽显示成「完成」+ 残缺译文），
       统一退回 idle；slotStatus 的 idle 分支不显示半截文本，正好符合「不谎称完成」。 */
    leaveBusy();
    settleSlotsAfterReconnect(slots);
    resetDiag();
    renderSlots();
    setStatus(T('panel_reconnect_interrupted', '后台被系统回收过，这条请求中断了 —— 请重新翻译一次'), 'warn');
    setDot('', T('dot_idle_tip', '空闲'));
  }

  function ensurePort() {
    if (!port) connectPort();
    return port;
  }

  /** 拿到端口才发消息 —— 拿不到（扩展刚更新、端口还没连上）就报一句并放弃这次请求。
      几个发送点共用，省得每处都手写一遍 `if (!p) { portGone(); return; }`。 */
  function postOrFail(p, msg) {
    if (!p) {
      portGone();
      return false;
    }
    /* **postMessage 本身也会抛** —— 端口「存在但已经断开」时（SW 被杀、扩展刚更新过，
       而 onDisconnect 还没轮到执行），Chrome 会抛 "Attempting to use a disconnected
       port object"。不接住的话异常从调用方炸出去，后半截收尾（复位忙碌态、刷状态行）
       全都不执行，面板就卡在忙碌态了。

       这不是推测：同一个文件里另两个裸 postMessage（hidePanel / beginOcrPanel 的 abort）
       早就各包了一层 try/catch、注释都写着「端口已断开」，后台的 safePost 也是同一套 ——
       偏偏这个「专职处理发送失败」的共用 helper 漏了（kniph 2026-10-18 通读发现）。 */
    try {
      p.postMessage(msg);
    } catch {
      portGone();
      return false;
    }
    return true;
  }

  /* ---- 流式渲染 ---- */

  /* 实测（tools/perf-probe.mjs）：成本正比于「渲染次数 × 文本长度」，每渲染一次整块译文就要重新排版。
     试过无效的：合并两次强制布局、rAF 合并、原地改写文本节点 —— 分片间隔本身就接近刷新率，合并不了多少。
     唯一有效的杠杆是「少渲染几次」：50ms（约 20fps），实测布局开销 A 52→37ms / C 500分片 115→41ms /
     D 极端 435→136ms（−69%）。对慢速接口无副作用：分片间隔超过 50ms 时每个分片都立即渲染；
     结束时 done 立刻写最终文本，尾巴上不会少字。 */
  const RENDER_INTERVAL = 50;

  /* ---- 译文尾部的操作条（复制 / 朗读 / 重试）----
     那一排按钮的图标与 HTML 都搬去 lib/panel-core.js 了 —— 网页与设置页预览共用同一份，
     免得预览里的图标又落后一步。这里只剩「正在朗读哪一条」这个状态。 */

  /** 正在朗读哪一条（configId；空串 = 没在朗读）。用来切「朗读/停止」图标 */
  let speakingKey = '';

  /* 两个下拉**各一个**连拨守卫：共用一个的话，拨 A 再拨 B 会互相作废。 */
  let cfgSeq = 0;
  let langSeq = 0;
  let pendingDelta = null;
  let deltaTimer = 0;
  let lastFlush = 0;

  function cancelPendingDelta() {
    if (deltaTimer) {
      clearTimeout(deltaTimer);
      deltaTimer = 0;
    }
    pendingDelta = null;
  }

  function applyDelta() {
    deltaTimer = 0;
    lastFlush = performance.now();
    pendingDelta = null;

    /* 文本的**真相源是各个槽的 s.text**（delta 消息先写槽，再叫这一声重画）。
       单条和多条**走同一个渲染** —— 块头就是配置名，单条也要看得见用的是哪条。 */
    renderSlots();
    // 译文一段段变长，面板也跟着长高，底部可能顶出视口 —— 拉回来
    keepPanelInView();
  }

  /**
   * 把「该重画了」排进 50ms 的节流窗口。**不碰文本**。
   *
   * 文本由调用方写进**它自己那个槽**（`onPortMessage` 用 `slotForMsg(msg)` 定位），
   * 这里只负责重画 —— 重画读的是各槽的 `s.text`。
   *
   * ⚠️ 原来这里还有个 `text` 参数，收下就往 `slots[0]` 里写（kniph 2026-10-18 通读删掉）。
   * 实际调用点**一处都没传过**（等于死代码），但签名摆在那儿像「支持传文本」——
   * 哪天真有人传了，多配置对比时文本会被塞进**第一条**（错的块）。
   * 定位槽位这件事有且只有 `slotForMsg` 一处，别在渲染路径上再开一条。
   */
  function queueDelta() {
    if (deltaTimer) return;
    const gap = performance.now() - lastFlush;
    if (gap >= RENDER_INTERVAL) applyDelta();
    else deltaTimer = setTimeout(applyDelta, RENDER_INTERVAL - gap);
  }

  /* ---- 结果铺到界面上 / 按配置归档 ---- */

  /**
   * 把一次请求的结果铺到界面上。
   *
   * `done`、`fatal` 两条消息和「切回有缓存的配置」共用这一段 —— 三处各写一套的话，
   * 迟早有一套长歪（状态栏三段、灯、诊断都得跟着一起改）。
   * 所以这里连 busy / 重试按钮 也一并收口，调用方不用自己管。
   */
  function renderResult(r, ocr, action, fatal) {
    leaveBusy();
    // 截图那条路的上下文跟着结果一起换：状态栏的「截图 OCR」和诊断里的图片信息都读它
    lastOcr = ocr || null;
    if (action) lastAction = action;

    if (r && r.text) {
      outBox.classList.remove('empty');
      /* **结果写进槽位，再统一按块渲染**（kniph 2026-10-17）——
         以前单条是 outBox.textContent = r.text 铺成纯文本，块头（配置名）就没了。
         现在单条和多条走同一条渲染路径，配置名永远可见。 */
      /* **单槽才往 slots[0] 写**。多槽时谁的结果写哪条槽由调用方决定
         （done/fatal handler 走 renderSlots、renderSlotResult 写自己那条）——
         这里再无条件写 slots[0] 就会串台。 */
      if (slots.length <= 1) {
        const only = slots[0];
        if (only) {
          only.state = 'done';
          only.text = r.text;
          only.error = '';
          renderSlots();
        } else {
          outBox.textContent = r.text;
        }
      }
      setStatus('');
      setDot('ok');
      lastDiagResult = r;
      showDiag(buildDiag(r));
      return;
    }

    const why = (r && r.error) || (fatal ? T('panel_error_fallback', '出错了') : T('panel_no_translation', '没有拿到译文'));
    lastDiagResult = fatal ? null : (r || {});
    showFailure(why, fatal
      ? {}
      : { placeholder: T('panel_no_content', '没有返回内容'), diag: buildDiag(lastDiagResult) });
  }

  /** 这次的结果按配置归档 —— 同一段原文内，切回来就靠它 */
  function rememberResult(configId, r, ocr, action, fatal) {
    if (!configId) return;
    resultCache.set(configId, { r, ocr, action, fatal: !!fatal });
  }

  /** 没东西可翻的那种切换（连原文都没有）：面板清干净，让用户点 ↻ 重来。
      有原文或图的时候不该走到这儿 —— 那条路会**直接发请求**（见 cfgSelect 的 change）。 */
  function showNoCachedResult(configId) {
    const hit = configs.find((c) => c.id === configId);
    leaveBusy();
    resetDiag();
    /* **清 DOM 也要清槽状态**：只清 DOM 的话，下次 renderSlots() 会把
       slots[0].text 里的旧译文又搬回来（第七版 §2⑦）。 */
    for (const sl of slots) {
      if (!sl) continue;
      sl.text = '';
      sl.error = '';
      sl.state = 'idle';
      sl.result = null;
    }
    /* 占位符和 .empty 成对（CSS 是 .rt-out.empty::before）。
       单槽显示「点 ↻ 翻译」，多槽交给 renderSlots 画每槽的空态。 */
    if (slots.length <= 1) {
      outBox.textContent = '';
    outBox.dataset.placeholder = T('panel_click_retry', '划选文字或截图后开始翻译');
      outBox.classList.add('empty');
    } else {
      outBox.classList.remove('empty');
      renderSlots();
    }
    /* 这两句**在 for 外面**：以前被误缩进到循环体内，
       等于清完最后一个槽才设一次。 */
    setDot('');
      setStatus(hit ? T('panel_switched_to', '已切到「$1$」，划选文字即可翻译', [hit.name]) : T('panel_click_retry', '点 ↻ 翻译'));
  }

  /* 吃一份配置列表：面板顶栏下拉用的 `configs`（带 img 标记）和图片模式专用的
     `imageConfigs` 一次算完 —— `ready` 和设置页推过来的 `applyState` 都走这里，
     两处各算一遍的话迟早只改一处（`imageCapable()` 是 content 侧的那份判据）。 */
  function applyConfigList(list) {
    configs = (list || []).map((c) => ({ id: c.id, name: c.name, img: !!c.img }));
    imageConfigs = configs.filter((c) => c.img).map((c) => ({ id: c.id, name: c.name }));
  }

  function onPortMessage(msg) {
    if (!msg) return;

    if (msg.type === 'ready') {
      /* 后台回 hello 说明这条连接是活的：连续重连计数归零。
         以前只在超过上限时归零，火狐每 30 秒回收一次，攒够 4 次就误报「扩展已更新」。 */
      reconnectTries = 0;
      applyConfigList(msg.configs);
      if (typeof msg.imageConfigId === 'string') imageConfigId = msg.imageConfigId;
      if (Array.isArray(msg.targetLangs)) targetLangs = msg.targetLangs;
      activeConfigId = msg.activeConfigId || (configs[0] && configs[0].id) || '';
      if (msg.settings) prefs = { ...prefs, ...msg.settings };
      renderConfigOptions();
      renderLangOptions();
      return;
    }

    /* **用户主动关掉面板之后**，迟到的那几个包不再改界面。
       藏起时只发了 abort；后台收到 abort 后通常不回 done/fatal，
       但那条流可能恰好在 abort 之前收完 —— 迟到的 start/delta/done/fatal
       会把刚回退的槽状态又标成 busy/fail，并在看不见的面板上重绘。
       ready 不在此列：那是配置/语言列表，随时该更新。 */
    if (panelClosedByUser) {
      /* OCR 回包也要挡：尤其 ocr-text / ocr-image 会接着调 translate()，
         只挡翻译流的四个类型会在关闭后继续发请求。ready 仍照常更新配置。 */
      if (msg.type !== 'ready') return;
    }

    if (msg.type === 'start') {
      /* 门禁：这条流必须属于**当前显示的某个槽**。用户切走之后（切到有缓存的配置时
         旧请求不会被中止）它的 start / delta 还会继续来 —— 不挡住就把人家刚铺好的
         结果冲掉了。没有 configId 的老回包按第一条算（兼容）。 */
      const sl = slotForMsg(msg);
      if (!sl) return;
      sl.state = 'busy';
      sl.statusText = msg.statusText || '';
      cancelPendingDelta();
      // 同一条请求里 model 变量填了多行时，后台会逐个试 —— 每次开始试一个就带一句
      // statusText（形如「（Qwen3-32B）」）。只有一个 model（或没写 {{model}}）时它是空串，
      // 状态就还是老样子「请求中…」，看不出一丝变化。
      if (slots.length <= 1) {
      setStatus(msg.statusText ? T('panel_requesting_with', '请求中…$1$', [msg.statusText]) : T('panel_requesting', '请求中…'));
        setDot('on');
        /* **不清旧译文**（和 translate() 里那条同一个规矩）：清空会让结果区
           瞬间变短、滚动位置被夹到 0。新译文一到就替换，中间那段「请求中…」
           状态自己会标出来。
           以前这里清 DOM 却保留 sl.text —— 两边不一致：下次 renderSlots() 会把
           旧译文又搬回来，而屏幕上本该是空的（第七版 §3 指出）。 */
        resetDiag();
      } else {
      setStatus(T('panel_translating_n', '翻译中…（$1$ 条）', [String(slots.length)]));
        setDot('on');
        renderSlots();
      }
      return;
    }

    if (msg.type === 'delta') {
      // 和 start 同理：不属于任何显示的槽就丢；属于某个槽就写进那个槽再重画
      const sl = slotForMsg(msg);
      if (!sl) return;
      sl.state = 'busy';
      sl.text = msg.text || '';
      queueDelta();
      return;
    }

    /* ---- 截图 OCR 的三条消息（在翻译之前发生） ---- */

    if (msg.type === 'ocr-status') {
      setStatus(msg.message || T('panel_processing', '处理中…'));
      return;
    }

    if (msg.type === 'ocr-error') {
      showFailure(msg.message || T('panel_ocr_failed', '截图识别失败'), { diagKey: T('panel_shot_ocr', '截图 OCR') });
      return;
    }

    if (msg.type === 'ocr-text') {
      const text = String(msg.text || '').trim();
      if (!text) {
      setStatus(T('panel_ocr_no_text', '没识别出文字'), 'err');
        setDot('err');
        leaveBusy();
        return;
      }
      // 认出来的这段就是「原文」，接着走和划词一模一样的翻译链路 ——
      // 配置下拉、重新翻译、复制、诊断全都照常复用，不用另开一套。
      // 挑哪条交给 translate（它会先按模式重画下拉再读值）—— 这里别传下拉的当前值
      translate(text, '', {
        provider: msg.provider || 'OCR',
        ms: msg.ms,
        bytes: msg.bytes
      });
      return;
    }

    if (msg.type === 'ocr-image') {
      /* 「禁用外置 OCR」：不做识别，图片直接塞进当前那条请求，由多模态模型自己看图 + 翻译。
         配置 id **不传** —— translate 会先按「这一屏是图」切到「图片配置」那一份，
         再用它的选中项（= 存档里的 state.ocr.imageConfigId，后台认的也是它）。 */
      translate('', '', {
        direct: true,
        image: msg.dataUrl,
        bytes: msg.bytes
      });
      return;
    }

    if (msg.type === 'done') {
      const r = msg.result || {};
      const sl = slotForMsg(msg);
      if (sl && sl.statusText) r.requestSource = sl.statusText;
      // 归档按「发出这条请求时那条配置」——请求在飞的时候用户可能已经切走了
      rememberResult(msg.configId || pendingConfigId, r, lastOcr, lastAction, false);
      if (!sl) {
        // 这条流已经不属于任何显示的槽（用户切走了、它被顶掉了）→ 只归档，别去动界面。
        // **别的槽可能还在飞**：不能无条件 leaveBusy，否则它们一起失去 busy 保护
        // （portGone 不触发、防连点失效）。只有全都落定时才收尾。
        if (allSettled()) leaveBusy();
        return;
      }
      sl.result = r;
      sl.state = r && r.text ? 'done' : 'fail';
      sl.text = r.text || sl.text;
      sl.error = (r && r.error) || '';
      // 必须先取消挂起的这一帧：done 往往在最后一个 delta 之后立刻到达，
      // 如果让那个 rAF 稍后执行，它会用更旧的文本把最终结果覆盖掉。
      cancelPendingDelta();
      if (slots.length <= 1) {
        renderResult(r, lastOcr, lastAction, false);
      } else {
        renderSlots();
        if (allSettled()) {
          leaveBusy();
          const okCount = slots.filter((s2) => s2.state === 'done').length;
          setDot(okCount ? 'ok' : 'err');
          setStatus(okCount ? '' : settledSummary(), okCount ? '' : 'err');
        }
      }
      return;
    }

    if (msg.type === 'fatal') {
      const r = { error: msg.message || T('panel_error_fallback', '出错了') };
      const sl = slotForMsg(msg);
      rememberResult(msg.configId || pendingConfigId, r, lastOcr, lastAction, true);
      if (!sl) {
        // 同上：别的槽可能还在飞，不能无条件收尾。
        if (allSettled()) leaveBusy();
        return;
      }
      sl.result = r;
      sl.state = 'fail';
      sl.error = r.error;
      cancelPendingDelta();
      if (slots.length <= 1) {
        renderResult(r, lastOcr, lastAction, true);
      } else {
        renderSlots();
        if (allSettled()) {
          leaveBusy();
          setDot('err');
          setStatus(settledSummary(), 'err');
        }
      }
    }
  }

  /* 一条配置能不能翻图 —— 判据只有一个：**轮换链里随便哪一条的图片请求模板非空**
     （主请求，或者某条勾上的后备请求）。和设置页 OCR 栏那份「图片配置」列表、
     后台 `lib/store.js` 的 `canTranslateImage` 是同一件事
     （content script 不能 import，只能在这儿再写一遍）。 */
  function imageCapable(c) {
    if (!c) return false;
    /* 口径必须和 `canTranslateImage`（requestChain）一致：主请求被取消勾选时**不算数** ——
       链里根本没有它。这份镜像少一个条件，两边的「图片配置」列表就会跟着
       「最后一次 storage 变化」漂（设置页说不能翻图、面板说能）。 */
    const on = [
      ...(c.mainEnabled !== false ? [c] : []),
      ...(Array.isArray(c.fallbacks) ? c.fallbacks.filter((f) => f.enabled !== false) : [])
    ];
    // 一条都没勾时 requestChain 会退回第一条 —— 这里跟着退，别让两边各说各话
    if (!on.length && c) on.push(c);
    return on.some((r) => !!String(r.imageRequest || '').trim());
  }

  /* 面板此刻「用的是哪条」= 顶栏那个下拉显示的那条。
     两个模式各记各的：文字用 currentConfigId，图片用 imageConfigId
     （后者和设置页 OCR 栏那个选中项是同一个，翻图那一下不该改掉你文字用哪条）。 */
  function shownConfigId() {
    return cfgMode === 'image' && imageConfigs.length > 0 ? imageConfigId : currentConfigId;
  }

  /* ---- 对比槽位（2026-10-16） ----
     面板的结果区按槽渲染：N=1 就是老样子（一条结果铺满），N≥2 时一条一块。
     「显示 N 条」和「显示 1 条」是同一套逻辑 —— slots 是个队列：
       · 选一条已在队列里的 → 无操作（要移除请取消勾选）
       · 选一条不在队列里的，队列已满 → **顶掉队首**（最早的那条），新的排到队尾
         （N=1 时这一步就等于「切换」，和以前的行为严丝合缝）
       · 「临时」加的只在本次会话里活着，下一次翻译前清掉（持久列表不动）
     持久列表存在 prefs.slotConfigs（跟着存档走，N 存在 prefs.panelSlots）。 */
  let slots = [];

  const slotLimit = () => Math.max(1, Math.min(4, Math.round(Number(prefs.panelSlots)) || 1));

  /* 槽位在「文字」和「图片直传」两屏各用各的池子 / 名单：
     图片那屏的池子是「填了图片请求模板的配置」（= imageConfigs），
     名单存 prefs.imageSlotConfigs，和设置页那份文字名单互不覆盖 ——
     否则来回切一次屏幕，两边的对比组合就互相顶掉了。 */
  const slotPool = () => (cfgMode === 'image' && imageConfigs.length > 0 ? imageConfigs : configs);
  const slotsKey = () => (cfgMode === 'image' ? 'imageSlotConfigs' : 'slotConfigs');

  /* 槽位**按模式各存一份**：`slots` 是「当前这一屏」的那份。
     换屏（文字 ↔ 图片直传）时把当前这份收起来、把另一份取出来 ——
     否则图片那屏的槽位会被文字翻译当成自己的主配置：2026-10-18 接多槽位时
     就是这么把文字请求发到图片配置上的（e2e「文字那次不受 imageConfigId 影响」抓住）。 */
  const slotsByMode = { text: [], image: [] };
  function switchSlotMode(nextMode) {
    if (cfgMode === nextMode) return;
    slotsByMode[cfgMode] = slots;
    slots = slotsByMode[nextMode] || [];
    cfgMode = nextMode;
  }

  function slotBy(configId) {
    return slots.find((s) => s.configId === configId) || null;
  }

  /**
   * 按消息里带的 configId 找到对应槽位。
   *
   * `start` / `delta` / `done` / `fatal` 四条消息都写同一句
   * `msg.configId ? slotBy(msg.configId) : slots[0]`（4 处）—— 抽出来，
   * 以后改「消息怎么落到槽位」只动这一处。
   */
  function slotForMsg(msg) {
    return msg && msg.configId ? slotBy(msg.configId) : slots[0] || null;
  }

  function makeSlot(configId) {
    const c = configs.find((x) => x.id === configId);
    return {
      configId,
      name: c ? c.name : configId,
      state: 'idle',      // idle | busy | done | fail
      text: '',
      error: '',
      statusText: ''
    };
  }

  /**
   * 校准槽位：名字刷新；配置被删掉的槽位剔掉。
   *
   * **`prefs.slotConfigs`（设置页点亮的那些）是「默认组合」**：
   * 已经有了槽位就不动它（面板里点出来的选择说了算），没有才拿它播种。
   * 「打开新网页用 x 条」说的就是这个 —— 默认，不是固定死。
   *
   * 播种时**按 `configs` 的顺序排**（= 设置页列表的顺序）——kniph 2026-10-17：
   * 「默认和设置里的排序一样」。设置页写入时已经排过一遍了，这里再排一次是
   * **兜底**：老存档 / 手改的存档里名单顺序可能是乱的，那条也得让面板排对。
   */
  function initSlots() {
    const pool = slotPool();
    const ids = pool.map((c) => c.id);
    // 已经显示的槽位保持不动，只刷新名字 / 清掉失效的
    const kept = slots
      .filter((s) => ids.includes(s.configId))
      .map((s) => ({ ...s, name: (pool.find((c) => c.id === s.configId) || {}).name || s.name }));
    if (kept.length) {
      slots = kept;
      return;
    }
    const saved = Array.isArray(prefs[slotsKey()]) ? prefs[slotsKey()] : [];
    const want = saved.filter((id) => ids.includes(id));
    // 兜底排序：按配置列表顺序（名单里的先后可能是乱的）
    const ordered = pool.filter((c) => want.includes(c.id)).map((c) => c.id);
    /* 图片那屏**只播种一条**（就是选中的那条图片配置）。
       曾经试过「按对比显示 N 条把图片配置全铺开」，结果两个毛病（kniph 2026-10-18 报）：
         ① 槽位一进来就装满 → 下拉里选谁都只是挪位置，看着像「不能多选」；
         ② targets = slots.map(...) → **一次截图把所有图片配置全发出去**，白烧额度。
       要比对就跟文字模式一样，自己在下拉里一条条加上来（上限仍是“对比显示 N 条”）。 */
    /* 兜底那条按模式取：**文字模式必须用 activeConfigId**（原行为）——
       用 currentConfigId 会把上一次面板里拨过的那条带过来，
       e2e 的「文字那次不受 imageConfigId 影响」就是钉这个的。 */
    const primary = cfgMode === 'image' ? (imageConfigId || activeConfigId) : activeConfigId;
    let seeded;
    if (ordered.length) {
      seeded = ordered.slice(0, slotLimit());
    } else {
      seeded = ids.includes(primary) ? [primary] : (ids[0] ? [ids[0]] : []);
    }
    slots = seeded.map(makeSlot);
  }

  /**
   * 面板里改了对比组合之后**只更新内存、不落盘**。
   *
   * `settings.slotConfigs`（存档里那份）是**设置页的默认组合** ——「打开新网页用的
   * x 条」。写回的话会把设置页那份默认悄悄改掉，下次开新页面就变了。
   */
  function persistSlots() {
    prefs[slotsKey()] = slots.filter((s) => !s.temp).map((s) => s.configId).slice(0, slotLimit());
  }

  /** 从本次显示里去掉一条（至少留一条 —— 一条都没有的话面板没东西可显示） */
  function removeSlot(configId) {
    if (slots.length <= 1) return;
    slots = slots.filter((s) => s.configId !== configId);
    /* 删掉的正好是顶栏当前那条 → 把 currentConfigId 让给还留着的一条。
       不然下拉还停在那条**已经不在屏上**的配置上：再想把它选回来时，
       <select> 的值根本没变、连 change 都不触发，点了像没反应
       （kniph 2026-10-18 报的「删掉再选回来不生效」）。 */
    if (currentConfigId === configId) {
      currentConfigId = slots[0] ? slots[0].configId : '';
    }
    persistSlots();
  }

  const allSettled = () => slots.every((s) => s.state === 'done' || s.state === 'fail');

  /** 多槽时状态栏那句汇总 */
  /** 多槽全部失败（这时状态栏该是红字，不是普通提示） */
  function settledAllFailed() {
    return slots.length > 0 && slots.every((s) => s && s.state === 'fail');
  }

  function settledSummary() {
    const ok = slots.filter((s) => s.state === 'done').length;
    const bad = slots.filter((s) => s.state === 'fail').length;
    if (!bad) return T('panel_all_ok_n', '$1$ 条都拿到了译文', [String(ok)]);
    if (!ok) return T('panel_all_fail_n', '$1$ 条都失败了', [String(bad)]);
    return T('panel_mixed_n', '$1$ 条拿到译文，$2$ 条失败', [String(ok), String(bad)]);
  }

  /**
   * 重画结果区。
   *
   * **槽位数量没变时只增量更新文本，不重建元素**（kniph 2026-11-01 要求）。
   *
   * 为什么原来每次全量 `innerHTML = slots.map(slotHtml)` 是错的：
   *  - 流式翻译每 50ms 重画一次，每个分片都把整个结果区（含 4 个 SVG 图标 × N 条）重建一遍；
   *  - **元素全换新 → 在途的 CSS 过渡当场作废**，任何依赖过渡的样式（悬停展开之类）
   *    都会变成「瞬间跳到终态」。实测：不重建 DOM 时 42 个中间高度值，20ms 处重建一次
   *    就只剩 5 个值（直接跳到末尾）。
   *  - 滚动位置也得靠「存了再还」硬救（原来那句话就是为此而写的）。
   *
   * 现在：结构只在「条数 / 配置 id 序列」变化时重建，其余情况只改文本与状态。
   * 副作用全都跟着变好：过渡能跑完、滚动更稳、SEC 省一大截。
   */
  function renderSlots() {
    if (!slots.length) return;
    outBox.classList.remove('empty');
    const keepTop = outBox.scrollTop;
    /* 结构是否可以直接复用：条数一致 + 每条的 data-cid 对得上。
       只要有一条对不上（增删 / 换配置）就整块重建 —— 那种情况本来就是新结构。 */
    const kids = outBox.children;
    let reusable = kids.length === slots.length;
    if (reusable) {
      for (let i = 0; i < slots.length; i += 1) {
        if (kids[i].getAttribute('data-cid') !== slots[i].configId) { reusable = false; break; }
      }
    }

    if (!reusable) {
      /* 整块重建：HTML 由 lib/panel-core.js 生成 —— 和设置页预览同一份。 */
      outBox.innerHTML = RTPanelCore.slotsHtml(slots, { speaking: speakingKey });
    } else {
      for (let i = 0; i < slots.length; i += 1) {
        RTPanelCore.patchSlot(kids[i], slots[i], speakingKey === slots[i].configId);
      }
    }

    for (let i = 0; i < slots.length; i += 1) {
      const node = outBox.children[i];
      node.dataset.singleMatch = String(slots.length === 1 && slots[i].configId === cfgSelect.value);
      const detail = node.querySelector('[data-act=detail-one]');
      if (detail) {
        const hasDiag = Boolean(slots[i].result || (slots.length === 1 && diagBox.childElementCount));
        detail.disabled = !hasDiag;
        detail.setAttribute('aria-expanded', String(!diagBox.hidden && diagBox.dataset.configId === slots[i].configId));
      }
    }
    if (keepTop) outBox.scrollTop = keepTop;
    keepPanelInView();
  }

  

  /**
   * 把某个槽位的结果写进去并重画。
   *
   * 单条走 `renderResult`（状态栏 / 灯 / 诊断的统一收口），
   * 多条走 `renderSlots` + **等全部落定才 `leaveBusy`**（否则一条回包就复位全局 busy，
   * 其余还在飞的槽失去保护）。
   */
  function renderSlotResult(configId, r, ocr, action, fatal) {
    const sl = slotBy(configId);
    if (sl) {
      sl.result = r;
      sl.state = fatal ? 'fail' : (r && r.text ? 'done' : 'fail');
      sl.text = (r && r.text) || sl.text || '';
      sl.error = (r && r.error) || '';
    }
    if (slots.length <= 1) {
      renderResult(r, ocr, action, fatal);   // 状态栏 / 灯 / 诊断的统一收口
    } else {
      renderSlots();
      /* **settled 才 leaveBusy**：以前多槽分支不管别人还在不在飞就复位全局 busy。 */
      if (allSettled()) {
        leaveBusy();
        setDot(slots.some((s2) => s2.state === 'done') ? 'ok' : 'err');
    setStatus(settledAllFailed() ? settledSummary() : '', settledAllFailed() ? 'err' : '');
      }
    }
  }


  

  

  /* 顶栏那个「配置」下拉（原生 <select>）。
     **对比组合由设置页决定**（点亮哪几条 = 新网页默认显示几条）——
     这里点一条 = 切换（队列满了顶掉队首，N=1 时就是普通的换配置）。
     kniph 2026-10-17：自绘多选弹层会被面板的 overflow:hidden 裁掉，
     原生下拉是浏览器自己画的浮层、天然跑在面板外面 —— 换回原生，面板保持最简。 */
  function renderConfigOptions() {
    const imgMode = cfgMode === 'image' && imageConfigs.length > 0;
    const list = imgMode ? imageConfigs : configs;

    cfgSelect.innerHTML = '';
    if (!list.length) {
      const o = document.createElement('option');
      o.textContent = T('panel_no_config', '（没有配置）');
      o.value = '';
      cfgSelect.appendChild(o);
      cfgSelect.title = T('panel_cfg_only', '翻译接口');
      return;
    }
    for (const c of list) {
      const o = document.createElement('option');
      o.value = c.id;
      o.textContent = c.name;
      cfgSelect.appendChild(o);
    }

    // 选中的那条可能已经被删了 / 图片模板被清空了 → 挑一条顶上，别让选中项悬空
    let want = imgMode ? imageConfigId : currentConfigId;
    if (!list.some((c) => c.id === want)) {
      want = imgMode
        ? list[0].id
        : (activeConfigId && list.some((c) => c.id === activeConfigId) ? activeConfigId : list[0].id);
    }
    // 两个模式各记各的：翻图那一下不该顺手改掉「文字用哪条」。
    /* **两个模式都要校准槽位**。图片这边原来漏了 initSlots —— 于是图片那屏
       的 slots 永远是翻译时临时拼的那一条，加不进第二条（kniph 2026-10-18 报
       「禁用 OCR 时不能多选配置」）。 */
    if (imgMode) imageConfigId = want;
    else currentConfigId = want;
    initSlots();

    cfgSelect.value = want;

    // 顶栏现在挤了两个下拉，长名字会被截掉 —— 鼠标停上去给全名。
    // 多条对比时额外说一句「还开着几条」（下拉里只显示当前这条）。
    const cur = list.find((c) => c.id === want);
    const who = cur ? cur.name : '';
    const extra = !imgMode && slots.length > 1
      ? T('panel_compare_note', '（对比中：共 $1$ 条）', [String(slots.length)])
      : '';
    if (cfgMode !== 'image') {
      cfgSelect.title = cur
        ? T('panel_cfg_with', '翻译接口：$1$', [who + extra])
        : T('panel_cfg_only', '翻译接口');
    } else if (imageConfigs.length) {
      cfgSelect.title = T('panel_img_cfg_with', '图片接口：$1$', [who]);
    } else {
      cfgSelect.title = T('panel_img_none', '还没有任何配置填过「图片请求模板」——去设置页的「配置」栏给能看图的那条填上，' +
      '它才会出现在这个列表里。现在用的是「$1$」', [who]);
    }
  }

  /** 改动槽位之后统一收口：立即按新的槽位重来一遍（和「换配置当场重翻」一个规矩）。
      **切配置才用缓存**（老规矩）：已经翻过的那几条直接铺回结果、不发请求，
      只把没翻过的发出去 —— 请求在飞的时候切走、飞完结果照旧归档，切回来立刻有。 */
  function afterSlotChange() {
    renderConfigOptions();
    if (!panel.classList.contains('show')) return;
    lastOcr = null;
    lastAction = 'translate';
    if (!currentText) {
      showNoCachedResult(slots[0] ? slots[0].configId : shownConfigId());
      return;
    }
    const toRun = [];
    for (const sl of slots) {
      const hit = resultCache.get(sl.configId);
      if (hit) {
        sl.state = hit.fatal ? 'fail' : 'done';
        sl.text = (hit.r && hit.r.text) || '';
        sl.error = (hit.r && hit.r.error) || '';
      } else {
        toRun.push(sl.configId);
      }
    }
    if (!toRun.length) {
      // 全部有缓存：不用惊动后台（单条 = 老 renderResult 那条路）
      cancelPendingDelta();
      if (slots.length <= 1) {
        const hit = resultCache.get(slots[0].configId);
        if (hit) renderResult(hit.r, hit.ocr, hit.action, hit.fatal);
      } else {
        renderSlots();
        leaveBusy();
        setDot('ok');
    setStatus(settledAllFailed() ? settledSummary() : '', settledAllFailed() ? 'err' : '');
      }
      keepPanelInView();
      return;
    }
    translate(currentText, '', undefined, { only: toRun });
  }

  /* 顶栏那个「目标语言」下拉的候选，由后台随 ready 一起发过来
     （content script 不能 import，别在这儿手抄一份 —— 加了语言就对不上了）。 */
  let targetLangs = [];

  function renderLangOptions() {
    const cur = String(prefs.targetLang || 'ZH-HANS');
    /* 候选顺序**和设置页那张语言代码表同源**：都调 RTPanelCore.orderedLangCodes，
       规则只有一处（langOrder 打头 → 未提到的按内置顺序 → 去重）。
       以前面板自己写了一遍，漂移过：设置里排了顺序、面板还是老的。 */
    const base = RTPanelCore.orderedLangCodes(prefs.langOrder, targetLangs);
    /* 当前值不在候选里（手填的代码）就临时补一条顶上 */
    const list = base.includes(cur) ? base : [cur].concat(base);
    langSelect.innerHTML = '';
    for (const code of list) {
      const o = document.createElement('option');
      o.value = code;
      o.textContent = langDisplayOf(code);
      langSelect.appendChild(o);
    }
    langSelect.value = cur;
    langSelect.title = T('panel_lang_with', '目标语言：') + langDisplayOf(cur);
  }

  /** 某语言代码在该显示成什么：用户改过的名字优先，其次内置名 */
  function langDisplayOf(code) {
    const names = (prefs.targetNames && typeof prefs.targetNames === 'object') ? prefs.targetNames : {};
    return names[code] || RTPanelCore.langDisplayName(code, T);
  }

  /* ---- 翻译 ---- */

  /* 惰性求值：语言包异步载入，写成顶层常量会把第一次（中文）译文钉死。 */
  function directSrcNote() {
    return T('panel_direct_note', '（这张截图直接发给了模型，没有先做外置 OCR）');
  }

  /**
   * 直传那一屏：把截的图贴到原文区。
   * 页面的 CSP 可能挡住 data: 图，`error` 一到就退回那句说明 —— 说明不能丢，
   * 它是「这段原文为什么是张图」的唯一交代。
   */
  function renderSrcImage(dataUrl) {
    srcBox.textContent = '';
    srcBox.classList.add('has-img');
    const img = document.createElement('img');
    img.className = 'rt-srcimg';
    img.alt = T('panel_shot_alt', '截取的图');
    img.addEventListener('load', () => {
      applyPanelSize();
      keepPanelInView();
    });
    img.addEventListener('error', () => {
      img.remove();
      srcBox.classList.remove('has-img');
      srcBox.textContent = directSrcNote();
      applyPanelSize();
      keepPanelInView();
    });
    img.src = dataUrl;
    srcBox.append(img);
    applyPanelSize();
  }

  function translate(text, configId, ocr, opts) {
    // Math.max 兜负数（负的 limit 会把 slice(0, -n) 变成从尾部倒砍），与 background 同一口径
    const limit = Math.max(1, Number(prefs.maxChars) || 8000);
    let payload = String(text || '');
    let truncated = false;
    if (payload.length > limit) {
      payload = payload.slice(0, limit);
      truncated = true;
    }
    // 直传模式下没有原文（图片就是原文），空文本是合法的
    const hasImage = !!(ocr && ocr.image);
    if (!payload.trim() && !hasImage) return;

    // 顶栏那个下拉现在该列哪一份：拿图去翻 → 换成「图片配置」那一份（同设置页 OCR 栏）。
    // **必须在挑配置之前切** —— 不然会拿着上一次那条文字配置发出去。
    const nextMode = hasImage ? 'image' : 'text';
    if (cfgMode !== nextMode) {
      switchSlotMode(nextMode);
      renderConfigOptions();
    }

    lastOcr = ocr || null;
    // 截图那条路要记住是「截图来的」：直传模式下 currentText 是空串，
    // 一旦翻译失败，重试按钮得靠这个标记回去重读一遍剪切板。
    lastAction = ocr ? 'ocr' : 'translate';
    currentText = payload;

    /* 这次要跑哪些：对比模式 = 槽位列表全跑；调用方明确传了 configId（重试 / 切语言
       等单条路径）= 只跑那一条。槽位为空（还没 ready）时退回顶栏那条。 */
    if (!configId && !slots.length) initSlots();
    const picked = configId || (slots[0] && slots[0].configId) || currentConfigId || activeConfigId;
    // 两个模式各记各的：图片那一屏记的是 imageConfigId（= 设置页那个选中项），
    // 别让它把「文字用哪条」顶掉。
    if (cfgMode === 'image' && imageConfigs.length > 0) imageConfigId = picked;
    /* **记下这次发出去的是哪条配置**：回包时按它归档，而用户可能已经切走了。
       以前这行赋值在某次重写里丢了，只剩两处 `msg.configId || pendingConfigId`，
       那个兜底就成了死分支（第七版 §3.4）。 */
    pendingConfigId = picked;
    /* 原文一变，所有配置的结果都快照过期了 —— 数据驱动地作废。
       直传（截图）模式没有文字原文，用**多段采样指纹**：
       以前是「长度 + 末 64 字符」，两张不同的图只要大小相同、结尾都是 base64 填充区，
       就会判成同一张 → 切图后端出旧译文（第六版 §2 ⑥）。
       现在采 5 个位置各 32 字符 —— 同尺寸不同内容的图几乎不可能全撞。 */
    const key = hasImage ? imageFingerprint(ocr.image || '') : payload;
    if (key !== cacheKey) {
      cacheKey = key;
      resultCache.clear();
    }
    // 状态栏那句随「是不是截图 / 有没有截断」变，先算好再交给公共骨架
    enterBusy(
      T('panel_waiting', '等待结果…'),
      hasImage ? T('panel_looking_at_image', '正在看图…') : (truncated ? T('panel_truncated', '内容过长，已截断到 $1$ 字', [String(limit)]) : '…'),
      { statusKind: !hasImage && truncated ? 'warn' : '' }
    );

    // 原文区：直传时原文就是那张图，贴图（OCR 中转时原文是认出来的文字，照旧）
    if (hasImage) renderSrcImage(ocr.image);
    else {
      srcBox.classList.remove('has-img');
      srcBox.textContent = payload.length > 400 ? payload.slice(0, 400) + ' …' : payload;
    }
    syncSrcBtn();
    // 原文区是**开面板之后**才填进去并显示出来的（showPanel 定位时它还是空的），
    // 这里让面板长高了几十像素 —— 不重新夹一次，贴着视口底部开的面板就会切底。
    keepPanelInView();

    /* 这次要跑哪些：opts.only（切配置时只跑「没缓存的那几条」，有缓存的直接铺）
       > 对比模式（槽位里的全部）> 单条路径（picked）。
       **缓存判断不在这里** —— 「重新翻译」和「新划词」都要无条件重发，
       只有「切配置」那条路才该用缓存（老规矩，见 afterSlotChange）。 */
    const targets = (opts && Array.isArray(opts.only) && opts.only.length)
      ? opts.only
      : ((!configId && slots.length > 1)
        ? slots.map((s) => s.configId)
        : [picked]);
    /* **只标本轮要跑的这几条**（targets 已经是准的），并且清空它们的旧译文 ——
       「重试」和「第一次翻译」要显示同一屏：配置名 +「翻译中…」+ 空白（kniph 2026-11-25）。
       不在 targets 里的槽**一个字节都不动**：顶栏临时加一条时，
       其余槽里已经翻好的结果必须原样留着（kniph 2026-11-26 报的 bug）。

       清空会让结果区变短、scrollTop 被夹到 0，所以先记再还原。 */
    /* retryOne 已经清过一次、那次滚动位置就被夹成 0 了 —— 它把清空前的位置透传进来 */
    const keepTop = (opts && typeof opts.keepTop === 'number') ? opts.keepTop : outBox.scrollTop;
    for (const id of targets) {
      const sl = slotBy(id);
      if (!sl) continue;
      sl.state = 'busy';
      sl.text = '';
      sl.error = '';
      sl.statusText = '';
    }
    if (slots.length > 1) {
      renderSlots();
      if (keepTop) outBox.scrollTop = keepTop;
    }

    const p = ensurePort();
    const sent = postOrFail(p, {
      type: 'translate',
      text: payload,
      configIds: targets,
      configId: targets[0],
      context: {
        url: location.href,
        title: document.title,
        // 直传模式下这张图会变成请求模板里的 {{image}}
        image: hasImage ? ocr.image : ''
      }
    });
    if (!sent) {
      /* postOrFail 已经调 portGone() 收掉全局 busy；这里把刚标 busy 的槽也退回，
         否则多槽面板会永远停在「翻译中…」。 */
      rollbackBusySlots(targets);
      if (slots.length > 1) renderSlots();
    }
  }

  function openWith(text, anchor) {
    showPanel(anchor);
    hideTrigger();
    // 同上：别传下拉的当前值 —— 上一次可能是「图片那一屏」，值不是文字那条
    translate(text, '');
  }

  /** 右键点在哪儿 —— 右键菜单 API 不给坐标，只能自己记一个零大小的锚点 */
  function pointRect(x, y) {
    return { left: x, top: y, right: x, bottom: y, width: 0, height: 0 };
  }

  /**
   * 「等一张图来翻译」的公共开场：面板先开出来、状态先写上 —— 读剪切板加 OCR 要好几秒，
   * 中间什么都不显示的话用户会以为没反应、再点一次。
   * 真正的活在 background（content script 读不到剪切板）。框选截图和剪切板截图两条路共用。
   * 返回端口（可能是 null —— 扩展刚更新过，页面还是旧脚本）。
   */
  function beginOcrPanel(anchor, statusText) {
    mount();
    showPanel(anchor);
    hideTrigger();

    lastAction = 'ocr';
    lastOcrAnchor = anchor || null;
    lastOcr = null;
    currentText = '';
    // 掐掉上一屏排队的流式分片 + 连原文区一起清（OCR 开场没有原文可留）
    enterBusy(T('panel_waiting_ocr', '等待识别…'), statusText, { cancelDelta: true, clearSrc: true });

    /* 打断还在跑的翻译流：后台只在收到新的 translate 时才 abort，识别中的面板会被
       旧翻译的 delta 涂回旧译文、旧 done 还会把忙碌态提前复位成「翻译成功」——
       面板已经切到 OCR 屏了，旧结果谁都不要了，跟 hidePanel 同一个理由。 */
    if (port) {
      try {
        port.postMessage({ type: 'abort' });
      } catch {
        /* 端口已断开 */
      }
    }

    return ensurePort();
  }

  /** 端口连不上（扩展更新过、页面还是旧脚本）时的统一收场 */
  function portGone() {
    leaveBusy();
      setStatus(T('panel_ext_updated', '扩展已更新，请刷新页面后重试'), 'err');
    setDot('err');
  }

  /** 剪切板那条路的入口：图从剪切板来，background 负责读 */
  function startOcr(anchor) {
    const p = beginOcrPanel(anchor, T('panel_reading_clipboard', '正在读取剪切板…'));
    postOrFail(p, { type: 'ocr' });
  }

  /**
   * 重试「截图那一步就失败」的那一屏（含直传）：要的是**重发刚才那张图**。
   * 图在哪：直传那张 content 自己存着（lastOcr.image，见 translate），本地重发；
   * OCR 那两条路（剪切板 / 框选）图在后台手里，发 reuse 让它接着用上一次那张 ——
   * 那时候再去读剪切板就是错的了（用户可能早复制了别的东西）。
   */
  function retryShot() {
    if (lastOcr && lastOcr.direct && lastOcr.image) {
      translate('', '', { direct: true, image: lastOcr.image, bytes: lastOcr.bytes });
      return;
    }
    const p = beginOcrPanel(lastOcrAnchor, T('panel_retrying', '正在重试…'));
    postOrFail(p, { type: 'ocr', reuse: true });
  }

  /* ---- 框选截图 ---- */
  /* 右键「框选截图翻译」：background 已经把视口截成一张图发过来（截图必须
     赶在菜单点击那次手势里做），这里盖一层遮罩让用户拖框，框完把选区从图上
     裁下来，走和剪切板截图同一条 OCR 链。
     遮罩里铺的就是那张截图：框里是定格画面、框外压暗，所见即所选。
     Esc / 右键 / 空点（没拖动）都是取消，不发请求。
     缩放与高分屏不用单独换算：截图是「CSS 视口 × 页面缩放 × 设备像素比」
     那么大，按 naturalWidth / 渲染宽度算一个比例一次到位。 */

  let shotHost = null;

  function closeShot() {
    if (shotHost) {
      if (typeof shotHost.__rtFinish === 'function') shotHost.__rtFinish();
      else shotHost.remove();
      shotHost = null;
    }
  }

  function startShot(dataUrl, error) {
    closeShot();

    // 截图那一步就失败了（chrome://、商店页这类页面截不了）。面板照开，把原因写进状态栏
    if (error) {
      mount();
      showPanel(null);
      hideTrigger();
    showFailure(T('panel_shot_failed', '截图失败：') + error);
      return;
    }
    if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/')) return;

    /* 覆盖层**不铺截图**，只铺一层压暗的挖洞（`.veil` 那条超大 box-shadow）。
       页面就在下面、原样可见 —— 用户看到的是「直接对着页面框」，不是「先截一张再框」。
       位图只在**松手那一刻**才用来裁出框里那块（见 pointerup）。
       好处是框选期间还能滚页面 / 翻页，裁到的永远是**松手时那一屏**的对应区域。
       代价是动态内容（视频 / 轮播）在拖框期间会动 —— 和系统截屏工具一样。 */
  const SHOT_TIP = T('panel_shot_tip', '拖动框选要翻译的区域（可滚动页面）· Esc 或右键取消');
    const hostEl = document.createElement('div');
    hostEl.setAttribute('data-rt-shot', '');
    hostEl.style.cssText = 'position:fixed;inset:0;z-index:2147483647;';
    const root = hostEl.attachShadow({ mode: 'open' });
    root.innerHTML = `
<style>
  * { box-sizing: border-box; }
  /* 这层才是**真正接住鼠标**的东西：铺满整屏、透明、可命中。
     不能用 box-shadow 那层当命中面 —— box-shadow 不参与命中测试，
     而且它自己写的是 pointer-events:none（挖洞要求它不能挡住页面）。
     所以「压暗」和「接指针」必须拆成两层。 */
  .veil {
    position: fixed; inset: 0;
    cursor: crosshair;
    background: rgba(0, 0, 0, .45);
  }
  .sel {
    position: fixed; display: none;
    box-shadow: 0 0 0 100000px rgba(0, 0, 0, .45);
    border: 1px solid #a855f7;
    pointer-events: none;
  }
  .tip {
    position: fixed; top: 14px; left: 50%; transform: translateX(-50%);
    background: rgba(15, 15, 17, .92); color: #e8e8ea;
    border: 1px solid #2b2b33; border-radius: 8px;
    padding: 7px 14px; font: 13px/1.4 system-ui, sans-serif;
    pointer-events: none; white-space: nowrap;
  }
</style>
<div class="veil"></div>
<div class="sel"></div>
<div class="tip">${window.RTPanelCore.esc(SHOT_TIP)}</div>
`;
    const sel = root.querySelector('.sel');

    const finish = () => {
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('contextmenu', onCtx, true);
      hostEl.remove();
      if (shotHost === hostEl) shotHost = null;
    };
    hostEl.__rtFinish = finish;

    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        finish();
      }
    };
    // 遮罩上右键 = 取消；这会儿弹浏览器菜单没有意义
    const onCtx = (e) => {
      e.preventDefault();
      e.stopPropagation();
      finish();
    };
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('contextmenu', onCtx, true);

    const normRect = (a, b) => ({
      left: Math.min(a.x, b.x),
      top: Math.min(a.y, b.y),
      width: Math.abs(a.x - b.x),
      height: Math.abs(a.y - b.y)
    });
    const moveSel = (cur) => {
      const r = normRect(start, cur);
      // 夹在视口内：拖到窗口外时不至于框住看不见的地方
      sel.style.left = r.left + 'px';
      sel.style.top = r.top + 'px';
      sel.style.width = Math.min(r.width, window.innerWidth - r.left) + 'px';
      sel.style.height = Math.min(r.height, window.innerHeight - r.top) + 'px';
    };

    let start = null;

    /* 事件挂在 **hostEl**（一个真实、可命中的元素）上，不挂 shadow root ——
       shadow root 不是事件目标，绑在上面只有当事件从内部某个**可命中元素**冒泡上来才触发。
       以前内部唯一铺满的那层写的是 pointer-events:none，于是「按住拖框」这条路一直是断的
       （脚本直接派发事件能过，真人点不到）。现在有 .veil 兜底，
       但监听仍挂在 hostEl 上更稳：起点在遮罩内、终点拖到遮罩外的场景也不丢事件。 */
    hostEl.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      start = { x: e.clientX, y: e.clientY };
      sel.style.display = 'block';
      moveSel({ x: start.x, y: start.y });
      // 把后续 pointermove / pointerup 都锁到 hostEl，拖到窗口外也能收到 up
      try { hostEl.setPointerCapture(e.pointerId); } catch { /* 有些环境不支持，不影响主线 */ }
      e.preventDefault();
      e.stopPropagation();
    });
    hostEl.addEventListener('pointermove', (e) => {
      if (start) moveSel({ x: e.clientX, y: e.clientY });
    });
    hostEl.addEventListener('pointerup', (e) => {
      if (!start || e.button !== 0) return;
      const rect = normRect(start, { x: e.clientX, y: e.clientY });
      start = null;
      try { hostEl.releasePointerCapture(e.pointerId); } catch { /* 忽略 */ }
      // 没怎么拖就松手：当误触，整个取消
      if (rect.width < 4 || rect.height < 4) {
        finish();
        return;
      }
      // 先把覆盖层拆掉：再把图喂给 OCR 的时候用户可以继续翻页面
      const anchorRect = {
        left: rect.left,
        top: rect.top,
        right: rect.left + rect.width,
        bottom: rect.top + rect.height,
        width: rect.width,
        height: rect.height
      };
      finish();

      cropShot(dataUrl, rect).then((cropped) => {
        if (!cropped) {
          /* 直接在面板上报失败（beginOcrPanel 已让它进忙碌态，showFailure 负责退出去）。
             曾经这里是给后台发 { type: 'ocr-error' } —— 后台根本没有那个 handler，
             消息被静默丢掉，面板就卡死在忙碌态（「裁图失败」四个字谁都看不见）。 */
    const p = beginOcrPanel(anchorRect, T('panel_shot_failed_short', '截图失败'));
          // 端口没连上时 showFailure 没人送，busy 已经被 beginOcrPanel 置上 —— 得有兜底
    if (p) showFailure(T('panel_crop_failed', '裁图失败'));
          else portGone();
          return;
        }
    postOrFail(beginOcrPanel(anchorRect, T('panel_recognizing', '正在识别截图…')), { type: 'ocr', dataUrl: cropped });
      });
    });

    (document.documentElement || document.body).appendChild(hostEl);
    shotHost = hostEl;
  }

  /** 从整块可见区域的位图里裁出 rect（视口 CSS 坐标）那一块。
      captureVisibleTab 的位图 = **整块可见区域 × dpr**，含页面自己那条滚动条；
      而 rect 是在**内容区**坐标系里量的（不含滚动条）。所以先把右边/下边那一条切掉，
      比例再按「位图 − 那一条」算。没有滚动条时 cutX / cutY 都是 0 —— 等于没动。 */
  function cropShot(dataUrl, rect) {
    return new Promise((resolve) => {
      const img = new Image();
      img.onload = () => {
        const dpr = img.naturalWidth / Math.max(1, window.innerWidth) || 1;
        const cutX = Math.max(0, Math.round((window.innerWidth - document.documentElement.clientWidth) * dpr));
        const cutY = Math.max(0, Math.round((window.innerHeight - document.documentElement.clientHeight) * dpr));
        const srcW = Math.max(1, img.naturalWidth - cutX);
        const srcH = Math.max(1, img.naturalHeight - cutY);
        const viewW = Math.max(1, document.documentElement.clientWidth);
        const viewH = Math.max(1, document.documentElement.clientHeight);
        const kx = srcW / viewW;
        const ky = srcH / viewH;
        const sx = Math.max(0, Math.min(Math.round(rect.left * kx), srcW - 1));
        const sy = Math.max(0, Math.min(Math.round(rect.top * ky), srcH - 1));
        const sw = Math.max(1, Math.min(Math.round(rect.width * kx), srcW - sx));
        const sh = Math.max(1, Math.min(Math.round(rect.height * ky), srcH - sy));
        const cvs = document.createElement('canvas');
        cvs.width = sw;
        cvs.height = sh;
        try {
          cvs.getContext('2d').drawImage(img, sx, sy, sw, sh, 0, 0, sw, sh);
          resolve(cvs.toDataURL('image/png'));
        } catch {
          resolve(null);
        }
      };
      img.onerror = () => resolve(null);
      img.src = dataUrl;
    });
  }

  /* ---- 划词监听 ---- */

  

  /**
   * 「活动那一端」的光标位置 —— 键盘扩展选区（Shift+方向键 / Shift+Home…）时贴它。
   * 键盘改选区的那一刻，手里的 lastMouse 是上一次鼠标动作留下的**旧坐标**，拿它当锚点
   * 会指到页面别处去；选区自己知道光标在哪：focusNode / focusOffset 就是正在动的这一端。
   * 拿不到（Shadow DOM 里几何量全丢那个形态）返回 null，交给调用方兜底。
   */
  function caretRect(sel) {
    if (!sel || !sel.rangeCount || !sel.focusNode) return null;
    try {
      const r = document.createRange();
      r.setStart(sel.focusNode, sel.focusOffset);
      r.collapse(true);
      const b = r.getBoundingClientRect();
      // 全 0 = 量不到，别把它当成「左上角有个光标」
      if (!b || (b.width === 0 && b.height === 0)) return null;
      return b;
    } catch {
      return null;
    }
  }

  function readSelection() {
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0) return null;
    // 判据是「选中了文字没有」，不是 isCollapsed。Shadow DOM（Web Component，
    // 比如 B 站评论区的 <bili-comments>）里划词时，选区被重定目标到 document 层：
    // isCollapsed 会是 true，但 toString() 照样能拿到文字 —— 拿 isCollapsed 挡会误杀。
    const text = sel.toString().trim();
    if (!text || text.length < 1) return null;
    try {
      const node = sel.anchorNode && (sel.anchorNode.nodeType === 1 ? sel.anchorNode : sel.anchorNode.parentElement);
      panelDirection = node && getComputedStyle(node).direction === 'rtl' ? 'rtl' : 'ltr';
    } catch { panelDirection = 'ltr'; }
    // 这里原本有一句 `if (isEditable(sel.anchorNode)) return null;`（初衷是「不打扰
    // 输入框里的编辑」），2026-11-06 去掉 —— 因为它的效果**不一致**，实测 anchorNode 归属：
    //   · <input> / <textarea> 里划词，选区被重定目标到 BODY，anchorNode 是 BODY 而不是
    //     那个输入框 → 这句**从来就挡不住**它（bilibili 搜索框一直是能划的）；
    //   · contenteditable（评论框、富文本编辑器）里划词，anchorNode 就是它自己
    //     → 被挡住，于是「搜索框能划、评论框不能划」。
    // kniph 2026-11-06 报的 TikTok 评论框划不了词，就是后半条。
    // 既然那份保护在 input 上本来就没生效，与其留一个只对富文本生效的特例，不如统一放行。

    // 鼠标划词：**按钮**直接贴鼠标，一个字节的选区几何量都不看（按钮要的是「手边」）。
    // 以前是从选区里挑「第一行 / 最后一行」再挑离鼠标近的那一头 —— 一拖一大段、或者
    // 那一行特别长的时候（双击选段、页面元素多、在空旷处上下划），挑出来的角离鼠标
    // 还是很远，得再把鼠标挪过去点。鼠标位置既不怕整段框对到最长那行，也不怕重定目标。
    // 但**面板**的锚是另一回事（2026-10-16 分离）：面板该贴**选中的内容**，
    // 贴鼠标的话用户划完词面板就杵在手边、把选中的文字盖住 —— 所以这里顺手把
    // 选区末行的几何量也量出来（panelRect，量不到就 null，面板退回鼠标位置）。
    if (lastSelByKeyboard) {
      const care = caretRect(sel);
      if (care) return { text, anchor: { rect: care } };
      if (lastMouse) {
        return { text, atMouse: true, anchor: { rect: pointRect(lastMouse.x, lastMouse.y) }, panelRect: null };
      }
    }
    if (lastMouse && !touchSelection) {
      let panelRect = null;
      try {
        const segs = Array.from(sel.getRangeAt(0).getClientRects()).filter(
          (r) => r.width > 0 || r.height > 0
        );
        if (segs.length) {
          const tail = segs[segs.length - 1];
          panelRect = { left: tail.left, top: tail.top, right: tail.right, bottom: tail.bottom };
        }
      } catch {
        /* 几何量拿不到（Shadow DOM 重定目标）—— panelRect 留空 */
      }
      return { text, atMouse: true, anchor: { rect: pointRect(lastMouse.x, lastMouse.y) }, panelRect };
    }

    let rect;
    let segments = [];
    try {
      const range = sel.getRangeAt(0);
      rect = range.getBoundingClientRect();
      segments = Array.from(range.getClientRects()).filter((r) => r.width > 0 || r.height > 0);
    } catch { /* 某些 Shadow DOM 选区没有可用的几何量。 */ }

    // Shadow DOM 选区有时没有可用的几何量，触屏改用最近的触点。
    if (!rect || (rect.width === 0 && rect.height === 0)) {
      if (!touchSelection) return null;
      rect = touchSelection.point;
    }

    const tail = segments.length ? segments[segments.length - 1] : rect;
    return { text, anchor: { rect: caretRect(sel) || tail }, touchRect: touchSelection ? rect : null };
  }

  function placeTouchTrigger(rect, anchor, size, k) {
    const viewport = window.visualViewport;
    const left = viewport?.offsetLeft ?? 0;
    const top = viewport?.offsetTop ?? 0;
    const edge = 6 * k;
    const minX = left + edge;
    const minY = top + edge;
    const maxX = Math.max(minX, left + (viewport?.width ?? window.innerWidth) - size - edge);
    const maxY = Math.max(minY, top + (viewport?.height ?? window.innerHeight) - size - edge);

    // 同行侧边优先，与选区下方的两个手柄以及可能出现在上方的系统菜单错开。
    const sideGap = 24 * k;
    const right = rect.right + sideGap;
    const leftOfSelection = rect.left - size - sideGap;
    const sideY = Math.max(minY, Math.min((anchor.top + anchor.bottom - size) / 2, maxY));
    const sides = panelDirection === 'rtl' ? [leftOfSelection, right] : [right, leftOfSelection];
    for (const x of sides) {
      if (x >= minX && x <= maxX) return { x, y: sideY };
    }

    // 长行没有侧边空间时，给系统菜单和手柄分别留出上下间距。
    const x = Math.max(minX, Math.min((rect.left + rect.right - size) / 2, maxX));
    const above = rect.top - size - 56 * k;
    const below = rect.bottom + 40 * k;
    if (above >= minY && above <= maxY) return { x, y: above };
    if (below >= minY && below <= maxY) return { x, y: below };
    // 选区几乎占满视口时，放在余量较大的一侧边缘。
    return { x, y: rect.top - minY >= maxY + size - rect.bottom ? minY : maxY };
  }

  function updateTrigger() {
    if (prefs.trigger === 'off') {
      hideTrigger();
      return;
    }
    // 顶层选区优先；没有（或空）就退到 iframe 桥报上来的那份
    const found = readSelection() || lastFrameSel;
    if (!found) {
      hideTrigger();
      return;
    }

    if (prefs.trigger === 'auto') {
      hideTrigger();
      // 鼠标一动就重新触发，同一段文本短时间内只翻一次
      const now = Date.now();
      if (lastAuto.text === found.text && now - lastAuto.at < 900) return;
      lastAuto = { text: found.text, at: now };
      // auto 模式同样：面板贴内容，不贴鼠标
      openWith(found.text, found.panelRect || found.anchor.rect);
      return;
    }

    mount();
    // 显示前再按当前设置确认一遍外观。设置是**异步**读进来的，而 applyAppearance()
    // 在 IIFE 末尾就先按默认值跑过一次 —— 万一那次读得晚、或者中途哪一步抛错，
    // 按钮就会一直停在默认的「译」字上。放在这里最保险：用户看到的永远是当前设置。
    applyTriggerStyle();

    const k = 1 / zoom;
    const size = triggerSize() * k;
    const gap = 6 * k;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const seg = found.anchor.rect;

    let x;
    let y;
    if (found.atMouse) {
      // 贴在指针的右下方，右下角放不下就整块翻到左上（翻过去同样离指针 MOUSE_GAP，
      // 指针始终不在按钮里）
      const off = MOUSE_GAP * k;
      x = seg.left + off;
      y = seg.bottom + off;
      if (x + size > vw - gap) x = seg.left - size - off;
      if (y + size > vh - gap) y = seg.bottom - size - off;
    } else if (found.touchRect) {
      ({ x, y } = placeTouchTrigger(found.touchRect, seg, size, k));
    } else {
      // 贴着光标（或最后一行）的右下角，放不下就翻到左上
      x = seg.right + gap;
      y = seg.bottom + gap;
      if (x + size > vw - gap) x = seg.left - size - gap;
      if (y + size > vh - gap) y = seg.top - size - gap;
    }
    if (!found.touchRect) {
      x = Math.max(gap, Math.min(x, vw - size - gap));
      y = Math.max(gap, Math.min(y, vh - size - gap));
    }

    trigger.style.left = x + 'px';
    trigger.style.top = y + 'px';
    trigger.classList.add('show');
    trigShownAt = Date.now();
    armTriggerIdle();
    trigger.dataset.pendingText = found.text;
    // 面板的锚 = 选中的内容（panelRect），不是按钮（按钮贴的是鼠标）——
    // 两个锚分离：按钮要「在手边」，面板要「在内容旁边」（2026-10-16）
    trigger.__anchor = found.panelRect || found.anchor.rect;
  }

  function onSelectionMaybeChanged() {
    window.setTimeout(updateTrigger, 10);
  }

  function stopTouchSelection() {
    clearTimeout(touchSelectionTimer);
    touchSelection = null;
  }

  function updateTouchSelection() {
    clearTimeout(touchSelectionTimer);
    if (touchSelection.active || !touchSelection.changed) return;
    touchSelectionTimer = window.setTimeout(() => {
      touchSelection.changed = false;
      updateTrigger();
    }, 120);
  }

  // 原生长按或拖动选区手柄不保证发 mouseup，选区也可能在手指离开后才更新。
  document.addEventListener('pointerdown', (e) => {
    if (!e.isPrimary) return;
    stopTouchSelection();
    if (e.pointerType !== 'touch' || e.composedPath().includes(host)) return;
    touchSelection = { active: true, changed: false, point: pointRect(e.clientX, e.clientY) };
    lastSelByKeyboard = false;
    hideTrigger();
  }, { capture: true, passive: true });

  const finishTouch = (e) => {
    if (!touchSelection || e.pointerType !== 'touch' || !e.isPrimary) return;
    touchSelection.active = false;
    updateTouchSelection();
  };
  document.addEventListener('pointerup', finishTouch, { capture: true, passive: true });
  document.addEventListener('pointercancel', finishTouch, { capture: true, passive: true });
  document.addEventListener('selectionchange', () => {
    if (!touchSelection) return;
    touchSelection.changed = true;
    updateTouchSelection();
  }, true);

  // 同一触摸手势可能补发兼容鼠标事件，不能让它覆盖选区定位。
  document.addEventListener('mouseup', (e) => {
    if (e.composedPath && e.composedPath().includes(host)) return;
    if (touchSelection || e.sourceCapabilities?.firesTouchEvents) return;
    lastSelByKeyboard = false;
    lastMouse = { x: e.clientX, y: e.clientY };
    onSelectionMaybeChanged();
  }, true);

  // 鼠标位置只能从事件里自己记（浏览器没有「查当前鼠标在哪」的接口）。
  // 光靠 mouseup 不够用：双击选段、Shift+点击、以及键盘改选区之后，手里那个坐标都是旧的。
  // 按钮那两个计时也挂在这儿 —— 别拆成 mouseenter / mouseleave：指针从按钮上移开时浏览器
  // 是 `mouseleave` 之后紧跟一个 `mousemove`，那个 mousemove 会顺手把「移开短计时」清掉
  // （于是「移开才消失」永远不生效）。一个事件源自己判断在不在按钮上，就没这个次序问题。
  document.addEventListener('mousemove', (e) => {
    if (touchSelection || e.sourceCapabilities?.firesTouchEvents) return;
    lastMouse = { x: e.clientX, y: e.clientY };
    if (!trigger.classList.contains('show')) return;

    if (e.composedPath && e.composedPath().includes(trigger)) {
      // 停在按钮上 = 人明显在看它，不计时。刚显示的那一下不算（按钮理论上不会压在指针
      // 底下，贴鼠标留了 MOUSE_GAP、翻边也留了；只有视口小到夹取兜不住时才可能）
      if (Date.now() - trigShownAt < 250) return;
      trigHovered = true;
      clearTriggerTimers();
      return;
    }
    // 从按钮上移开（刚才还停在上面）→ 走那个「很短的时间」；否则就是鼠标在动 → 重新起算
    if (trigHovered) { trigHovered = false; armTriggerLeave(); return; }
    // 已经在「移开」的倒计时里了：指针继续往别处走，别拿主计时把它盖掉。
    // 指针离开按钮是一**串** mousemove，不是一下 —— 盖掉的话「移开就消失」就变成
    // 按主计时消失了（kniph 实测：「移开后用的还是按钮自动消失时间」）。
    if (trigLeaveTimer) return;
    armTriggerIdle();
  }, { capture: true, passive: true });

  document.addEventListener('keyup', (e) => {
    if (e.key === 'Shift' || e.key === 'Escape' || e.shiftKey) {
      stopTouchSelection();
      // 键盘改的选区：优先贴 caret；caret 量不到（Shadow DOM / 输入框）时保留最后鼠标位置兜底。
      if (e.key !== 'Escape') lastSelByKeyboard = true;
      onSelectionMaybeChanged();
    }
  }, true);

  document.addEventListener('mousedown', (e) => {
    if (e.composedPath && e.composedPath().includes(host)) return;
    if (touchSelection || e.sourceCapabilities?.firesTouchEvents) return;
    hideTrigger();
  }, true);

  // 右键位置得自己记：contextMenus.onClicked 只给菜单项 id，不给坐标
  document.addEventListener('contextmenu', (e) => {
    if (e.composedPath && e.composedPath().includes(host)) return;
    lastRightClick = { x: e.clientX, y: e.clientY };
  }, true);

  window.addEventListener('scroll', hideTrigger, { passive: true });

  /* ---- iframe 划词：收 frame-bridge.js 报上来的选区 ----
     坐标换算：叶子报「frame 内坐标」，trail 里是中间各层 iframe 的偏移；
     **第一层的偏移（iframe 元素在顶层的位置）由这里自己补** —— 叶子跨域查不到
     自己嵌在哪儿。顺手兼任来源校验：消息必须来自本页面里真实存在的 frame，
     页面伪造的直接忽略。 */
  window.addEventListener('message', (e) => {
    const m = e.data;
    if (!m || m.type !== 'rt-frame-sel' || e.source === window) return;
    if (!prefs.frameBridge) return;

    let base = null;
    for (const f of document.querySelectorAll('iframe, frame')) {
      if (f.contentWindow === e.source) {
        const r = f.getBoundingClientRect();
        base = { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
        break;
      }
    }
    if (!base) return;

    if (!String(m.text || '').trim() || !m.rect) {
      // frame 里的选区没了：只有顶层自己也没选区时才收按钮（别把顶层正用的选区顶掉）
      if (lastFrameSel) {
        lastFrameSel = null;
        if (!readSelection()) hideTrigger();
      }
      return;
    }

    /* 每层 iframe 的偏移只累加 left/top —— right/bottom 在 trail 里是**视口绝对值**，
       拿它当宽度再加一遍会让右下边界翻倍（多层嵌套时按钮跑偏）。 */
    let ox = base.left;
    let oy = base.top;
    for (const t of m.trail || []) {
      ox += t.left;
      oy += t.top;
    }
    const left = ox + m.rect.left;
    const top = oy + m.rect.top;
    const right = ox + m.rect.right;
    const bottom = oy + m.rect.bottom;
    const rect = { left, top, right, bottom };
    lastFrameSel = {
      text: String(m.text),
      anchor: { rect },
      touchRect: m.fromTouch === true ? rect : null
    };
    onSelectionMaybeChanged();
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && panel.classList.contains('show')) {
      if (shadow.querySelector('.rt-select-menu:not([hidden])')) return;
      hidePanel();
    }
  }, true);

  trigger.addEventListener('mousedown', (e) => {
    // 保住页面选区，别让点击把选中内容清掉
    e.preventDefault();
    e.stopPropagation();
  });

  trigger.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    const text = trigger.dataset.pendingText || (readSelection() || {}).text || '';
    if (text) openWith(text, trigger.__anchor);
  });

  /* ---- 面板交互 ---- */

  panel.querySelector('[data-act="close"]').addEventListener('click', hidePanel);

  /* 顶栏不再有 ↻：重试只在每条结果尾部（data-act='retry-one'）。
     空态靠提示引导划词 / 截图，不靠一个隐式按钮（kniph 2026-11-16）。 */


  /* 图钉：钉住 / 松开面板位置。
     钉住后 placePanel 直接 return，划词不再把它挪走；松开时回到「跟选区」的行为。
     不写进设置 —— 这是当下这一次的操作意图，存起来会变成「下次打开怎么又钉住了」。 */
  const pinBtn = panel.querySelector('[data-act="pin"]');
  function syncPinBtn() {
    if (!pinBtn) return;
    pinBtn.classList.toggle('on', panelPinned);
    pinBtn.title = panelPinned
      ? T('panel_unpin_title', '已固定，点一下改回跟着选区')
      : T('panel_pin_title', '固定面板位置');
  }
  if (pinBtn) {
    pinBtn.addEventListener('click', () => {
      panelPinned = !panelPinned;
      syncPinBtn();
      // 松开后先按当前位置校正一次：面板变高/变矮时不会卡在屏幕外
      keepPanelInView();
    });
  }

  srcBtn.addEventListener('click', () => {
    prefs.showOriginal = !prefs.showOriginal;
    syncSrcBtn();
    saveSetting('showOriginal', prefs.showOriginal);
    applyPanelSize();
    keepPanelInView();   // 原文区一露出来面板就变高了
  });

  /** 复制一段文本（译文尾部那条「复制」用的兜底写法） */
  async function copyText(text) {
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      setStatus(T('panel_copied', '已复制'));
    } catch {
      // 有些页面剪贴板不可用，退回 execCommand
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.cssText = 'position:fixed;opacity:0;';
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand('copy'); setStatus(T('panel_copied', '已复制')); } catch { setStatus(T('panel_copy_failed', '复制失败'), 'err'); }
      ta.remove();
    }
  }

  /* ---- 译文尾部的操作条：复制 / 朗读 / 重试（每条结果自己那排） ----
     用事件委托挂在结果区和单条操作条上（按钮是渲染出来的，逐个绑定会漏）。 */
  async function onActClick(e) {
    /* 配置名旁边那个 ×：只把这一条从本次显示里去掉（不动设置页那份默认组合）。
       removeSlot 里已经有「至少留一条」的保护。 */
    const del = e.target.closest && e.target.closest('.rt-slot-x');
    if (del) {
      e.preventDefault();
      e.stopPropagation();
      const cidDel = del.getAttribute('data-del');
      if (!cidDel) return;
      // 名字要在删之前取（删完 slotBy 就查不到了）
    const goneName = (slotBy(cidDel) || {}).name || T('panel_this_config', '这条配置');
      removeSlot(cidDel);
      renderConfigOptions();
      /* 重画结果区。**两条路径都要照顾**：
         · 还剩 >=2 条 → renderSlots 按块画；
         · 只剩 1 条   → 退回单条渲染（renderResult），否则块结构消不掉。 */
      if (slots.length > 1) {
        renderSlots();
      } else {
        /* 只剩一条：退回单条渲染。**槽位里就有译文**（s.text），不一定在
           resultCache 里 —— 所以优先用槽位的内容，别去查缓存。 */
        const only = slots[0];
        const hit = resultCache.get(only.configId);
        if (hit) {
          renderResult(hit.r, hit.ocr, hit.action, hit.fatal);
        } else if (only && only.text) {
          renderResult({ text: only.text }, null, lastAction, false);
        } else {
          showNoCachedResult(only ? only.configId : '');
        }
      }
      setStatus(T('panel_slot_collapsed', '已收起「$1$」（本次显示，不改设置里的默认组合）', [goneName]));
      return;
    }

    const btn = e.target.closest && e.target.closest('.rt-act');
    if (!btn || btn.disabled) return;
    e.preventDefault();
    e.stopPropagation();
    const act = btn.dataset.act;
    const cid = btn.dataset.cid || '';
    // 这条译文：优先从槽位拿，单条模式退回结果区文本
    const slot = cid ? slotBy(cid) : null;
    const text = slot ? slot.text : (outBox.textContent || '');

    if (act === 'detail-one') {
      if (slot?.result) RTPanelCore.renderDiag(diagBox, buildDiag(slot.result));
      const same = diagBox.dataset.configId === cid;
      diagOpen = !diagOpen || !same;
      diagBox.dataset.configId = cid;
      diagBox.hidden = !diagOpen || !diagBox.childElementCount;
      panel.querySelectorAll('[data-act=detail-one]').forEach(b => b.setAttribute('aria-expanded', String(diagOpen && b.dataset.cid === cid)));
      applyPanelSize();
      keepPanelInView();
      return;
    }
    if (act === 'copy') {
      await copyText(text);
      return;
    }
    if (act === 'speak') {
      toggleSpeak(cid, text);
      return;
    }
    if (act === 'retry-one') {
      retryOne(cid);
    }
  }
  outBox.addEventListener('click', onActClick);

  /**
   * 只重试某一条配置。
   *
   * **不判全局 `busy`**：那个标志是「整批还在跑」——多条对比时只要有一条没结束
   * 它就一直是真的，于是这条重试被自己的门挡掉（kniph 2026-10-17 报的
   * 「单条正常、多条没反应」）。要拦的是**这一条**已经在跑：
   * 那一条自己处于 busy 时才不该重复发。
   */
  function retryOne(cid) {
    const id = cid || shownConfigId();
    // 截图那条路没有原文（图就是原文），重试得拿刚才那张图重来
    if (!currentText && !(lastOcr && lastOcr.image)) {
      retryShot();
      return;
    }
    const sl = slotBy(id);
    // 这一条自己正在翻 → 忽略（防连点）；别的条在翻不影响
    if (sl && sl.state === 'busy') return;
    let keepScrollRef = outBox.scrollTop;
    if (sl) {
      /* **重试＝回到「第一次翻译」那一屏**（kniph 2026-11-25）：
         以前保留旧译文等新首字来覆盖，结果是「重试的画面」和「第一次翻译的画面」
         完全两样 —— 前者顶着上一轮的译文，后者是空的、只有配置名 +「翻译中…」。
         现在统一清成空态。

         旧注释担心的「一重试就被弹回顶部」用**保滚动位置**化解：
         清空前后不读 scrollTop（读到的已经被夹成 0），直接先记下来再还原。 */
      sl.state = 'busy';
      sl.text = '';        // ← 关键：不保留上一轮译文
      sl.error = '';
      sl.statusText = '';
      /* **这里不重绘**：清空后内容瞬间变短，此刻 renderSlots 读到的 scrollTop
         已经被浏览器夹成 0，再还原也没用（e2e「重试不弹回顶部」当场抓到 80→0）。
         统一交给下面的 translate —— 它有本轮准确的 targets，
         并且用 keepScrollRef（清空**之前**记的位置）还原。 */
    }
    // 单条模式（没有槽位）时仍要挡住「整批在跑」的连点
    if (!sl && busy) return;
    translate(currentText, id, lastOcr || undefined, { keepTop: keepScrollRef });
  }

  /**
   * 朗读这条译文（浏览器自带 speechSynthesis，零依赖）。
   * 再点一次停止；正在读另一条时先停掉那条。
   */
  function toggleSpeak(cid, text) {
    const synth = window.speechSynthesis;
    if (!synth) {
      setStatus(T('panel_tts_unsupported', '这个浏览器不支持朗读'), 'err');
      return;
    }
    // 正在读同一条 → 停
    if (speakingKey && speakingKey === cid) {
      synth.cancel();
      speakingKey = '';
      refreshActs();
      return;
    }
    const body = String(text || '').trim();
    if (!body) return;
    synth.cancel(); // 换一条读之前先停掉上一条
    ensureVoices(synth);
    const u = new SpeechSynthesisUtterance(body);
    const tags = speechTagsFor(prefs.targetLang);
    const voices = synth.getVoices() || [];
    const hit = pickVoice(voices, tags);
    if (hit) {
      u.voice = hit;
      u.lang = hit.lang;
    } else {
      /* 挑不到具体语音时只给标签，别给笼统的 'zh' ——
         'zh' 会让浏览器在 zh-CN / zh-TW / **zh-HK（粤语）** 里随便挑一个，
         实测就挑到了粤语（kniph 2026-10-17）。给具体标签它才会挑对口的。 */
      u.lang = tags[0];
    }
    u.onend = () => {
      if (speakingKey === cid) {
        speakingKey = '';
        refreshActs();
      }
    };
    u.onerror = (e) => {
      if (speakingKey === cid) {
        speakingKey = '';
        refreshActs();
      }
      const err = (e && e.error) || '';
      if (!voices.length || err === 'synthesis-failed' || err === 'voice-unavailable') {
        setStatus(T('panel_tts_no_voice',
          '没装这个语言的语音包'), 'warn');
      }
    };
    speakingKey = cid;
    refreshActs();
    synth.speak(u);
    /* **说不响就得说清楚**：有些浏览器在没有可用语音时既不报错也不出声（Chrome 实测），
       按钮点下去看起来就是坏的。900ms 后仍没开始读 → 明说缺语音包
       （kniph 2026-11-16：Chrome / 火狐没反应、Edge 正常，根因是这台机器没装 TTS 引擎）。 */
    setTimeout(() => {
      if (speakingKey !== cid) return;
      if (!synth.speaking && !synth.pending) {
        speakingKey = '';
        refreshActs();
        setStatus(T('panel_tts_no_voice',
          '没装这个语言的语音包'), 'warn');
      }
    }, 900);
  }

  /**
   * 目标语言 → 候选语音标签（**具体标签，按优先级排列**）。
   *
   * 关键认识：**译文就是目标语言**，根本不需要检测原文（kniph 2026-10-17 定的）——
   * 拿设置里那个目标语言直接推语音标签即可，逻辑是确定的、没有猜测。
   *
   * 这里跟 `lib/template.js` 的 TARGET_LANG_CODES 对齐（那张表是权威的，29 种语言）。
   * 但 content script 不能 import，所以按同一套语言名维护一份 —— 加语言时两处都要改，
   * test-lib 里有断言比对，漏了会红。
   *
   * 原来返回前缀（'zh'）再 `startsWith` 匹配，两个坑（kniph 报的「第二次变粤语」）：
   *   ① 'zh' 前缀会命中 zh-HK（**粤语**）、zh-TW，而 find() 只取第一条；
   *   ② 首次 getVoices() 返回空数组 → 那次不设 voice 反而读对了，
   *      第二次列表加载好就命中粤语。现在给具体标签 + 明确排掉方言。
   */
  function speechTagsFor(lang) {
    const s = String(lang || '').trim().toLowerCase();
    /* 繁体必须**排在简体前面判**：「繁體中文」同时含「中文」和「繁體」，
       放后面会被前面那条普通话规则吃掉（写完真跑一遍才发现，见 test-lib）。 */
    if (/繁体|繁體|hant|zh-tw|zh-hk|traditional/.test(s)) return ['zh-TW', 'zh-HK'];
    /* 普通话：**只要** zh-CN。不列 zh —— 笼统的 zh 会让浏览器在
       zh-CN / zh-TW / zh-HK(粤语) 里随便挑，实测挑到粤语。 */
    if (/简体|汉语|^中文$|^中文[^繁]|chs|hans|zh-cn|zh-hans/.test(s) ||
        s === 'zh' || s === 'chinese' || s === '') {
      return ['zh-CN', 'zh-Hans'];
    }
    /* 「中文」这种光杆词：按默认目标语言（简体中文）处理。
       放在繁体后面、且用精确匹配，避免把「繁體中文」也捞进来。 */
    if (s === '中文' || s === 'zh-hans' || s === 'zh_cn') return ['zh-CN', 'zh-Hans'];
    if (/^英|english|^en$/.test(s)) return ['en-US', 'en-GB'];
    if (/^日|japanese|^ja$/.test(s)) return ['ja-JP'];
    if (/^韩|^朝鲜|korean|^ko$/.test(s)) return ['ko-KR'];
    if (/^法|french|^fr$/.test(s)) return ['fr-FR'];
    if (/^德|german|^de$/.test(s)) return ['de-DE'];
    if (/^西班牙|spanish|^es$/.test(s)) return ['es-ES'];
    if (/^俄|russian|^ru$/.test(s)) return ['ru-RU'];
    if (/^葡萄牙|portuguese|^pt$/.test(s)) return ['pt-BR', 'pt-PT'];
    if (/^意大利|italian|^it$/.test(s)) return ['it-IT'];
    if (/^阿拉伯|arabic|^ar$/.test(s)) return ['ar-SA'];
    if (/^泰|thai|^th$/.test(s)) return ['th-TH'];
    if (/^越南|vietnamese|^vi$/.test(s)) return ['vi-VN'];
    if (/^印尼|indonesian|^id$/.test(s)) return ['id-ID'];
    if (/^土耳其|turkish|^tr$/.test(s)) return ['tr-TR'];
    if (/^荷兰|dutch|^nl$/.test(s)) return ['nl-NL'];
    if (/^波兰|polish|^pl$/.test(s)) return ['pl-PL'];
    if (/^乌克兰|ukrainian|^uk$/.test(s)) return ['uk-UA'];
    if (/^捷克|czech|^cs$/.test(s)) return ['cs-CZ'];
    if (/^瑞典|swedish|^sv$/.test(s)) return ['sv-SE'];
    if (/^挪威|norwegian|^nb$|^no$/.test(s)) return ['nb-NO', 'no-NO'];
    if (/^丹麦|danish|^da$/.test(s)) return ['da-DK'];
    if (/^芬兰|finnish|^fi$/.test(s)) return ['fi-FI'];
    if (/^希腊|greek|^el$/.test(s)) return ['el-GR'];
    if (/^匈牙利|hungarian|^hu$/.test(s)) return ['hu-HU'];
    if (/^罗马尼亚|romanian|^ro$/.test(s)) return ['ro-RO'];
    // 认不出的语言名：给原样的字符串当标签（浏览器可能认得），实在不行它自己兜
    return [String(lang || '').trim() || 'zh-CN'];
  }

  /* 方言标签明确排除：命中这些的一律不要（普通话场景） */
  const SPEECH_DIALECT_TAGS = ['zh-hk', 'zh-tw', 'zh-hant', 'yue', 'hk', 'tw'];

  /**
   * 从语音列表里挑一条：**先精确匹配标签，再退回前缀匹配（但要排掉方言）**。
   * 同一个标签下优先挑本地语音（localService）——在线语音经常要等、还会静默失败。
   */
  function pickVoice(voices, tags) {
    if (!voices || !voices.length) return null;
    const norm = (v) => String(v.lang || '').toLowerCase().replace(/_/g, '-');
    for (const tag of tags) {
      const t = tag.toLowerCase();
      const exact = voices.filter((v) => norm(v) === t);
      if (exact.length) return exact.find((v) => v.localService) || exact[0];
    }
    // 前缀兜底：'zh-CN' 这种没命中时，允许 zh-* 但排掉 zh-hk / zh-tw / yue
    for (const tag of tags) {
      const t = tag.toLowerCase();
      const prefix = voices.filter((v) => {
        const L = norm(v);
        if (!L.startsWith(t.split('-')[0])) return false;
        // 只要普通话：方言标签一律排掉（这是这次 bug 的正主）
        if (SPEECH_DIALECT_TAGS.some((d) => L.includes(d))) return false;
        return true;
      });
      if (prefix.length) return prefix.find((v) => v.localService) || prefix[0];
    }
    return null;
  }

  /**
   * 语音列表是**异步加载**的：首次 getVoices() 拿到空数组，加载完会触发
   * voiceschanged。挂一次监听把列表“预热”，下次点朗读就有得挑了
   * （这也是「第一次正常、第二次才出错」的成因之一）。
   */
  let voicesPrimed = false;
  function ensureVoices(synth) {
    if (voicesPrimed) return;
    voicesPrimed = true;
    if (synth.getVoices().length) return;
    // 触发加载 + 加载完什么都不用做（下次读时自然能拿到）
    try {
      synth.addEventListener?.('voiceschanged', () => {}, { once: true });
    } catch {
      /* 老浏览器没有 addEventListener，无所谓 */
    }
  }

  /** 朗读状态变了 → 重画那排按钮（图标在「朗读/停止」之间切） */
  function refreshActs() {
    // 单条和多条都走块渲染，重画一次就够了
    renderSlots();
  }


  /* 顶栏那个配置下拉（原生 <select>，2026-10-17 换回来的）。
     文字模式：选一条 = 把它推成「当前主配置」；对比组合由设置页决定，
       所以这里**不再动槽位**——队列满了会顶掉队首，N=1 时就是普通的换配置。
     图片模式：本屏用哪条图片配置，单选。 */
  cfgSelect.addEventListener('change', async () => {
    /* 连拨守卫：await 之后如果又拨了一次，这次作废。
       没有它的话，先挂起那次恢复后会**用闭包里的旧值**再发一条请求，
       而后台现读存档（早已是第二次的值）—— 重复发一条 + 界面/状态错位。 */
    const mySeq = ++cfgSeq;
    const v = cfgSelect.value;
    if (!v) return;
    /* 图片直传那一屏原来在这儿「单选」短路（switchImageConfig），导致
       禁用 OCR 后只能看一条结果。现在和文字模式走同一套槽位逻辑：
       区别只有「池子是图片配置」和「主配置存在 imageConfigId」。 */
    /* **不能写成 if (v === currentConfigId) return**（kniph 2026-10-18 报的 bug）：
       删掉某条之后 currentConfigId 可能正是它，这时再选回来是要「重新加进去」，
       早退就把这一步吞了。判据得是「真的什么都不用变」= 已经在槽里**且**就是当前那条。 */
    const already = slots.some((sl) => sl.configId === v);
    const primary = cfgMode === 'image' ? imageConfigId : currentConfigId;
    /* **改之前拍个快照**：下面 currentConfigId / slots / imageConfigId 都要动，
       而 await 之后可能发现「期间又拨了」—— 那时必须整份回滚，
       否则界面上是 Y、内存里是 X，槽还被顶掉回不来（第六版 §2 ②）。 */
    const snap = {
      currentConfigId,
      imageConfigId,
      /* **必须深拷贝**：slots.slice() 是浅拷贝，而槽对象会被就地改写
         （state / text / error），回滚时拿到的还是被改过的那个对象（第七版判据 3）。 */
      slots: slots.map((s) => ({ ...s })),
    };
    if (already && v === primary) return;
    if (cfgMode === 'image') imageConfigId = v;
    else currentConfigId = v;
    /* 点一条不在槽位里的 = 加进来；满了顶掉另一头。
       **往哪边放由设置决定**（kniph 2026-10-17：「出顶部顶掉尾部，出尾部顶掉顶部」）：
         slotInsert = 'tail'（默认）→ 新的排到**最后**，顶掉最上面那条
         slotInsert = 'head'        → 新的排到**最前**，顶掉最下面那条
       显示 1 条时两种都等于「切换」（成员只有一个）。
       已经在槽位里的 = 挪到同一头（成员一个不动，只换位置）。
       ——面板点选只影响当前这屏：`persistSlots` 只改内存、**不写存档**，
       所以设置页那份名单的顺序不会被点击搞乱。 */
    const max = Math.max(1, slotLimit());
    const head = prefs.slotInsert === 'head';
    if (already) {
      // 只挪位置，成员不动
      const rest = slots.filter((sl) => sl.configId !== v);
      slots = head ? [slotBy(v), ...rest] : [...rest, slotBy(v)];
    } else if (head) {
      slots = [makeSlot(v), ...slots].slice(0, max);
    } else {
      slots = [...slots, makeSlot(v)].slice(-max);
    }
    /* **必须 await**：后台挑图片配置读的是存档里的 state.ocr.imageConfigId，
       并不看消息里的 configId（见 store.js pickRequestConfig）。不写完就发，
       请求会带着上一条图片配置出去 —— 2026-10-18 接多槽位时漏了这个 await，
       当场被 e2e 的「拨一下真的换成新那条了」抓住。 */
    if (cfgMode === 'image') await saveImageConfigId(v);
    if (mySeq !== cfgSeq) {
      /* 期间又拨了：把刚才那批改动整份退回去，别留下「界面 Y、内存 X」 */
      currentConfigId = snap.currentConfigId;
      imageConfigId = snap.imageConfigId;
      slots = snap.slots;
      renderConfigOptions();
      cfgSelect.value = cfgMode === 'image' ? imageConfigId : currentConfigId;
      return;
    }
    renderConfigOptions();
    // 翻过的 → 放回上次的结果，一个请求都不发；没翻过的 → 当场用这个配置翻一次
    const hit = resultCache.get(v);
    if (hit) {
      /* **必须走统一入口**：多条时直接 renderResult 会把块结构冲掉（缩成一个）。 */
      renderSlotResult(v, hit.r, hit.ocr, hit.action, hit.fatal);
      /* **不要再无条件 leaveBusy**（第九版 §2 P1）：renderSlotResult 内部已经是
         「settled 才 leaveBusy」，这里再补一句会把多槽里还在飞的其它条一起放掉 ——
         与它自己的规则直接矛盾。 */
      return;
    }
    if (currentText || (lastOcr && lastOcr.image)) {
      /* **只跑这一条**（opts.only）：顶栏拨一条时，别的槽里已经翻好的结果必须原样留着。
         不传的话 enterBusy 会当成「整批都要跑」，把其余槽一并清成「翻译中…」，
         而那些槽根本不在本批里 —— 于是永远停在翻译中（kniph 2026-11-26 报的）。 */
      translate(currentText, v, lastOcr || undefined, { only: [v] });
      return;
    }
    showNoCachedResult(v);
  });

  /* 顶栏换目标语言。语言是藏在请求模板里的（{{target}} / {{targetCode}}），
     换了它等于换了整条请求 —— 所以和「换配置」一个规矩：手上有原文就当场重翻，
     别让用户自己再点一次 ↻。 */
  langSelect.addEventListener('change', async () => {
    const mySeq = ++langSeq;   // 连拨守卫，同 cfgSelect
    const v = langSelect.value;
    if (v === prefs.targetLang) return;
    /* **快照必须拍在赋值之前** —— 以前先写 prefs.targetLang 再拍快照，
       存的已经是新值，回滚等于空操作（第七版 §2 ⑤）。 */
    const langSnap = { targetLang: prefs.targetLang, cache: new Map(resultCache) };
    prefs.targetLang = v;
    langSelect.title = T('panel_lang_with', '目标语言：') + RTPanelCore.langDisplayName(v, T);
    // 缓存里每一条都是上一门语言的译文，全作废
    resultCache.clear();
    // **必须等写下去再发请求**：后台是从存档里读目标语言来渲染 <{{target}}> 的
    // （loadState 每次都现读），写没落盘就发，这一条会带着上一门语言出去。
    // 真踩过 —— e2e 里「换成英语但请求还是 ZH-HANS」抓到的就是这个。
    await saveSetting('targetLang', v);
    if (mySeq !== langSeq) {
      /* 期间又拨了：把语言和缓存整份退回去。 */
      prefs.targetLang = langSnap.targetLang;
      resultCache.clear();
      for (const [k2, v2] of langSnap.cache) resultCache.set(k2, v2);
      /* **回滚后同步 DOM**：下拉和标题还停在被作废的值上，
         否则界面显示 Y、内存里是 X（第七版判据 3）。 */
      langSelect.value = langSnap.targetLang;
      langSelect.title = T('panel_lang_with', '目标语言：') + RTPanelCore.langDisplayName(langSnap.targetLang, T);
      return;
    }
    if (currentText || (lastOcr && lastOcr.image)) {
      translate(currentText, shownConfigId(), lastOcr || undefined);
      return;
    }
      setStatus(T('panel_target_lang', '目标语言：$1$', [v]));
  });

  // 拖动
  (() => {
    let dragging = false;
    let sx = 0;
    let sy = 0;
    let px = 0;
    let py = 0;

    const head = panel.querySelector('[data-drag]');
    head.addEventListener('mousedown', (e) => {
      if (e.target.closest('.rt-btn') || e.target.closest('.rt-select') || e.target.closest('.rt-cfg') ||
          e.target.closest('.rt-lang')) return;
      dragging = true;
      sx = e.clientX;
      sy = e.clientY;
      px = parseFloat(panel.style.left) || 0;
      py = parseFloat(panel.style.top) || 0;
      e.preventDefault();
    });

    window.addEventListener('mousemove', (e) => {
      if (!dragging) return;
      // 和自动定位共用一套夹取：整个面板都得留在视口里，
      // 不能像以前那样允许拖到只剩 80×40 露在外面
      const p = clampPanel(px + e.clientX - sx, py + e.clientY - sy);
      panel.style.left = p.x + 'px';
      panel.style.top = p.y + 'px';
    }, true);

    window.addEventListener('mouseup', () => {
      dragging = false;
    }, true);
  })();

  /* ---- 来自右键菜单的指令 ---- */

  chrome.runtime.onMessage.addListener((msg) => {
    if (!msg) return;

    // 用户按了 Ctrl + 加减号：重新补偿，别让面板跟着变大变小
    if (msg.type === 'rt-zoom' && typeof msg.zoom === 'number') {
      setZoom(msg.zoom);
      return;
    }

    // 全局快捷键（Alt+T，manifest.commands）：选区在页面这边，自己读、自己开面板
    if (msg.type === 'hotkey-translate') {
      const r = readSelection();
      if (!r) return;
      openWith(r.text, (r.panelRect || (r.anchor && r.anchor.rect)) || null);
      return;
    }

    if (msg.type !== 'rt-translate-selection') {
      // 右键菜单里那条「翻译剪切板中的截图」
      if (msg.type === 'rt-ocr-clipboard') {
        // 快捷键触发时没有右键上下文 —— lastRightClick 是**上次**右键的陈旧位置，
        // 面板杵在那儿很莫名其妙；改贴最近鼠标位置（按快捷键时手就在那儿）。
        // 从 Popup 触发时走默认角落锚点（null），不沿用过期鼠标/右键位置。
        const pt = msg.via === 'hotkey' ? lastMouse : msg.via === 'popup' ? null : lastRightClick;
        startOcr(pt ? pointRect(pt.x, pt.y) : null);
      }
      // 右键菜单里那条「框选截图翻译」：图已经截好了，这里负责框选
      if (msg.type === 'rt-shot-translate') {
        startShot(msg.dataUrl, msg.error);
      }
      return;
    }
    const text = String(msg.text || '').trim();
    if (!text) return;
    const sel = window.getSelection();
    let rect = null;
    try {
      if (sel && sel.rangeCount) rect = sel.getRangeAt(0).getBoundingClientRect();
    } catch { /* 忽略 */ }
    openWith(text, rect);
  });

  /* ---- 读取设置 ---- */

  function applyState(state) {
    if (!state) return;
    if (Array.isArray(state.configs)) {
      // img 得在这儿现算：设置页里刚填/刚清掉「图片请求模板」时，面板要跟着变
      // （ready 只在连端口那一刻发一次，靠它就会停在旧的一版）
      applyConfigList(state.configs.map((c) => ({ ...c, img: imageCapable(c) })));
    }
    if (state.ocr) imageConfigId = String(state.ocr.imageConfigId || '');
    if (state.activeConfigId) activeConfigId = state.activeConfigId;
    const prevLang = prefs.targetLang;
    if (state.settings) prefs = { ...prefs, ...state.settings };
    // 目标语言变了（顶栏改的，或者设置页改的）：缓存里全是**上一门语言**的译文，
    // 和换原文一样当场作废 —— 否则切配置会把旧语言的译文端出来冒充当次的
    if (prevLang !== prefs.targetLang) resultCache.clear();
    if (!currentConfigId) currentConfigId = activeConfigId;
    renderConfigOptions();
    renderLangOptions();
    syncSrcBtn();
    applyAppearance();
    // 语言包这时才到位（见启动那段），骨架里写死的 title 要补刷一遍
    refreshShellText();
    // 字号 / 面板尺寸变了，面板高度跟着变，可能就顶出视口了
    keepPanelInView();
    if (prefs.trigger === 'off') hideTrigger();
  }

  try {
    /* 语言包先载入再渲染 —— 否则面板会先按中文画一遍再改（用户看得见闪）。 */
    const loadPack = window.RTI18n && window.RTI18n.loadPack ? window.RTI18n.loadPack() : Promise.resolve(null);
    Promise.all([loadPack, chrome.storage.local.get('state')])
      .then(([, raw]) => applyState(raw && raw.state))
      .catch(() => {});
  } catch { /* 忽略 */ }

  function refreshLiveI18n() {
    refreshShellText();
    renderConfigOptions();
    renderLangOptions();
    if (outBox.classList.contains('empty')) {
      outBox.dataset.placeholder = busy
        ? T('panel_waiting', '等待结果…')
        : T('panel_click_retry', '划选文字或截图后开始翻译');
    } else if (slots.length && outBox.children.length) {
      renderSlots();
    }
    const img = srcBox.querySelector('img');
    if (img) {
      img.alt = T('panel_shot_alt', '截取的图');
    } else if (lastOcr && lastOcr.direct && !srcBox.classList.contains('has-img')) {
      srcBox.textContent = directSrcNote();
    }
    if (!diagBox.hidden && diagBox.dataset.configId) {
      const activeSlot = slotBy(diagBox.dataset.configId);
      if (activeSlot && activeSlot.result) RTPanelCore.renderDiag(diagBox, buildDiag(activeSlot.result));
      else if (lastDiagResult) showDiag(buildDiag(lastDiagResult));
    } else if (lastDiagResult && slots.length <= 1) {
      showDiag(buildDiag(lastDiagResult));
    }
  }

  try {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local') return;
      if (changes.rt_i18n) {
        if (window.RTI18n && window.RTI18n.setPack) window.RTI18n.setPack(changes.rt_i18n.newValue || null);
        refreshLiveI18n();
      }
      if (changes.state) applyState(changes.state.newValue);
    });
  } catch { /* 忽略 */ }

  mount();
  syncSrcBtn();
  applyAppearance();
  syncZoom();
})();
