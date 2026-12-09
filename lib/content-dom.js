/**
 * content 侧 · 宿主 DOM 与外观
 *
 * 宿主节点 + Shadow DOM 构造、主题 / 字号 / 尺寸、页面缩放补偿、定位、面板开关、按钮自动消失。
 *
 * 这条注入在 manifest 里是一个经典脚本数组（lib/i18n.js → lib/ui-icons.generated.js → lib/panel-core.js → lib/content-state.js → lib/content-dom.js → lib/content-panel.js → lib/content-slots.js → lib/content-shot.js → lib/content-actions.js → content.js）。
 * 同一数组里的脚本在同一个 isolated world 里依次执行、共享全局词法作用域，
 * 所以这里**不包 IIFE、不 import**：顶层声明跨文件互相可见。
 *
 * **顶层声明仍然缩进两空格**：不是笔误 —— tools/test-lib.mjs 的 cut() 靠
 * `'\n  function NAME('` 抠源码真跑，缩进一改那 13 处断言当场失效。
 */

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
  triggerIcon.innerHTML = TRIGGER_PRESETS.badge.html;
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
  const tooltipCtrl = RTPanelCore.mountTooltips(shadow);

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
    panel.querySelectorAll('[data-act="detail-one"]').forEach((button) => {
      button.title = detailTitle;
      button.setAttribute('aria-label', detailTitle);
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
    const mode = light ? 'light' : 'dark';
    if (window.RTM3Theme && typeof window.RTM3Theme.apply === 'function') {
      window.RTM3Theme.apply(host, prefs.themeColor, mode);
    }
    host.dataset.rtTheme = mode;
    panel.classList.toggle('light', light);
    panel.dataset.rtTheme = mode;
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

  /** 自适应时原文区的上限（vh，0 = 不限） */
  function srcMaxHeight() {
    const v = Number(prefs.srcMaxHeight);
    return Number.isFinite(v) ? Math.min(100, Math.max(0, Math.round(v))) : 33;
  }

  /** 自适应时正文区的上限（vh，0 = 不限） */
  function panelMaxHeight() {
    const v = Number(prefs.panelMaxHeight);
    return Number.isFinite(v) ? Math.min(100, Math.max(0, Math.round(v))) : 50;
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

    if (diagOpen) {
      const diagMax = Math.max(80, Math.round(panelCap * 0.34));
      panel.style.setProperty('--rt-diag-max-h', diagMax + 'px');
    } else {
      panel.style.removeProperty('--rt-diag-max-h');
    }

    // 仅在自适应模式（panelHeight === 0）下生效；固定高度由 .fixed-h 分配规则接管
    const smh = srcMaxHeight();
    const mh = panelMaxHeight();
    panel.classList.toggle('no-src-max-h', smh === 0);
    panel.style.setProperty('--rt-src-max-h', smh + 'vh');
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
    if (msgBox.parentElement) msgBox.parentElement.hidden = !lastStatusRenderedText;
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
