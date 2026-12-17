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

  const previewHost = window.RT_OPTIONS_PREVIEW ? document.getElementById('panel-preview') : null;
  const host = previewHost || document.createElement('div');
  if (!previewHost) host.id = HOST_ID;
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
  trigger.setAttribute('role', 'button');
  trigger.setAttribute('tabindex', '0');
  trigger.setAttribute('aria-label', trigger.title);
  const triggerIcon = document.createElement('span');
  triggerIcon.className = 'rt-ico';
  triggerIcon.innerHTML = window.RTPanelCore.BRAND_MARK_SVG;
  trigger.appendChild(triggerIcon);

  const panel = document.createElement('div');
  panel.className = 'rt-panel';
  /* 给自定义 CSS 用的**稳定钩子**（对齐 hcfy 的 #translate-panel）：
     · id 让用户能写 #rt-panel 吃到更高优先级
     · data-rt-theme 让用户能按主题分别写，不用 :not(.light) 反推
     shadow DOM 里的 id 是作用域内的，不跟页面撞。 */
  panel.id = 'rt-panel';
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('tabindex', '-1');
  panel.setAttribute('aria-label', T('panel_aria_label', '翻译面板'));
  /* 初次中文骨架的 lang 默认 zh-CN（审计 20-i18n P2-7/P2-8）；语言包到达后
     refreshShellText 会按 currentPack().lang 改写。面板字体 / <html> 不动。 */
  panel.setAttribute('lang', 'zh-CN');
  panel.innerHTML = RTPanelCore.shellHtml();   // 骨架在 lib/panel-core.js，网页与设置页预览共用

  shadow.appendChild(trigger);
  shadow.appendChild(panel);
  RTPanelCore.mountSelects(shadow);
  const tooltipCtrl = RTPanelCore.mountTooltips(shadow);

  /* P0-1：首次显示划词触发钮时惰性加载语言包。updateTrigger 在 lib/content-shot.js
     （本工作包不改它），所以用 MutationObserver 盯 trigger 的 class：只有 .show
     被加上才触发。ensurePackLoaded 自身有门控，之后任何 class 变动都不会重复读 storage。
     触发钮的 title / aria-label 由 refreshShellText 在包到达后补刷。 */
  new MutationObserver(() => {
    if (trigger.classList.contains('show')) ensurePackLoaded();
  }).observe(trigger, { attributes: true, attributeFilter: ['class'] });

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
    /* 面板 lang 随当前界面语言走（审计 20-i18n P2-7/P2-8）：语言热切换经
       storage.onChanged → refreshLiveI18n → 这里，每次重读 currentPack()，属性即时更新。 */
    panel.setAttribute('lang', panelLangOf(window.RTI18n && window.RTI18n.currentPack
      ? window.RTI18n.currentPack()
      : null));
    const closeT = panel.querySelector('[data-act="close"]');
    if (closeT) {
      closeT.title = T('panel_close', '关闭 (Esc)');
      closeT.setAttribute('aria-label', closeT.title);
    }
    const srcT = panel.querySelector('[data-act="src"]');
    if (srcT) srcT.setAttribute('aria-label', srcT.title || T('panel_src_toggle', '显示 / 隐藏原文'));
    const pinT = panel.querySelector('[data-act="pin"]');
    if (pinT) pinT.setAttribute('aria-label', pinT.title || T('panel_pin_title', '固定面板位置'));
    panel.setAttribute('aria-label', T('panel_aria_label', '翻译面板'));
    const detailTitle = T('panel_more_title', '查看详细信息');
    panel.querySelectorAll('[data-act="detail-one"]').forEach((button) => {
      button.title = detailTitle;
      button.setAttribute('aria-label', detailTitle);
    });
    if (trigger) {
      const triggerLabel = T('trigger_translate', '翻译选中内容');
      trigger.title = triggerLabel;
      trigger.setAttribute('aria-label', triggerLabel);
    }
    /* 原文按钮的 title 带「当前显示中 / 隐藏中」，交给 syncSrcBtn 统一写；
       以前这里用通用文案覆盖，applyState 里先 syncSrcBtn 再 refreshShellText 就被冲掉了。 */
    syncSrcBtn();
    /* 图钉按钮的 title 也跟着语言走（它由 syncPinBtn 维护，这里补一次） */
    syncPinBtn();
    refreshStatusText();
  }

  /**
   * 把语言包的 lang 规范化成面板 lang 属性值（审计 20-i18n P2-7/P2-8）。
   *
   * · 空 / zh / zh-CN（含大小写、下划线写法）→ 'zh-CN'，中文骨架默认；
   * · zh-TW → 'zh-TW'；en → 'en'；ja → 'ja'；
   * · 其他合法 BCP-47 值原样保留（不擅自归并，避免改掉用户/未来语言包的标记）。
   * 入参可以是 pack 对象，也可以直接是 lang 字符串。
   */
  function panelLangOf(pack) {
    const rawLang = pack && typeof pack === 'object' ? pack.lang : pack;
    const raw = String(rawLang == null ? '' : rawLang).trim();
    if (!raw) return 'zh-CN';
    const norm = raw.replace(/_/g, '-').toLowerCase();
    if (norm === 'zh' || norm === 'zh-cn') return 'zh-CN';
    if (norm === 'zh-tw') return 'zh-TW';
    if (norm === 'en') return 'en';
    if (norm === 'ja') return 'ja';
    return raw;
  }
  /** 单条模式下的尾部操作条（多条时每条自己带一排，见 slotHtml） */

  function mount() {
    if (!document.documentElement.contains(host)) document.documentElement.appendChild(host);
  }

  /* ---- 外观：主题 / 字号 / 尺寸 ---- */

  const schemeQuery = window.matchMedia('(prefers-color-scheme: dark)');

  function applyTheme() {
    const mode = window.RTM3Theme.resolveMode(prefs.theme);
    const light = mode === 'light';
    window.RTM3Theme.apply(host, prefs.themeColor, mode);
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
    // 粗体与字号同作用域（面板根节点），译文/原文/面板文字一起继承；默认 400。
    panel.style.setProperty('--rt-fw', prefs.fontBold === true ? '700' : '400');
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

  let panelSizeSig = '';
  function applyPanelSize() {
    const vpMax = maxPanelViewportHeight();
    const h = Number(prefs.panelHeight) || 0;
    const wanted = h > 0 ? Math.min(2400, Math.max(200, h)) : 0;
    const panelCap = wanted > 0 ? Math.min(wanted, vpMax) : vpMax;
    const smh = srcMaxHeight();
    const mh = panelMaxHeight();
    const sig = [panelWidth(), wanted, panelCap, diagOpen ? 1 : 0, smh, mh].join('|');
    if (sig === panelSizeSig) return;
    panelSizeSig = sig;

    panel.style.width = panelWidth() + 'px';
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

  /** 换样式：切 class、换图标（底色和形状都在 CSS 里，按 class 走） */
  function applyTriggerStyle() {
    const { id, markup, defaultIcon, followsPalette } = window.RTPanelCore.resolveTriggerAppearance(
      prefs.triggerStyle, sanitizeTriggerSvg(prefs.triggerSvg), prefs.triggerSvgFollowPalette
    );
    for (const style of ['badge', 'globe', 'custom']) trigger.classList.toggle('s-' + style, style === id);
    trigger.classList.toggle('default-icon', defaultIcon);
    trigger.classList.toggle('follows-palette', followsPalette);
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
      trigger.classList.contains('s-badge') ? (size * 0.29 * k).toFixed(2) + 'px' : '50%'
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
    // 收到真实缩放（syncZoom 或后台推送）后，首次划词的触发按钮不必再等同步。
    zoomSynced = true;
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
      const z = await chrome.runtime.sendMessage({ type: RTProtocol.MSG.GET_ZOOM });
      if (typeof z === 'number') setZoom(z);
    } catch {
      /* 拿不到就按 100% 算，最坏情况就是和以前一样跟着网页缩放 */
    }
  }

  /* P0-2：缩放读取延后到首次需要界面。启动不再发 rt-get-zoom（content.js 顶层
     已移除那次调用），首次显示面板或首次划词触发按钮时由 ensureZoomSynced() 发起；
     整页生命周期只问一次，之后的缩放变化由 background 推送 rt-zoom →
     content-actions.js 的 setZoom 实时处理，不依赖这个门控。
     异步结果回来后 setZoom 已重排一次，这里再兜底重排，覆盖「首次按默认 zoom=1
     定位、真实缩放稍后才到」的时序；面板已关 / 已钉住时 placePanel 自身会跳过。
     触发按钮首次显示前会等这个 Promise（见 content-shot.js 的 updateTrigger），
     避免刷新后首次划词先按 zoom=1 画出来、要等打开面板才被修正。 */
  let zoomSynced = false;
  let zoomSyncPromise = null;
  let triggerWaitingZoom = false;
  function ensureZoomSynced() {
    if (zoomSynced) return Promise.resolve();
    if (!zoomSyncPromise) {
      zoomSyncPromise = syncZoom()
        .then(() => {
          zoomSynced = true;
          if (panel.classList.contains('show')) {
            placePanel(lastAnchor);
            keepPanelInView();
          }
        })
        .catch(() => {
          // 拿不到缩放也按 100% 兜底放行，别让按钮永远卡在等待里。
          zoomSynced = true;
        });
    }
    return zoomSyncPromise;
  }

  schemeQuery.addEventListener('change', () => {
    if (prefs.theme === 'auto') applyTheme();
  });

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

  /* ---- 流式输出时面板高度平滑过渡 ----
     renderSlots 在流式译文/思考文本长出新行时会改变面板自然高度。用 WAAPI 从「更新前
     的当前可视高度」过渡到更新后的自然高度：连续多次更新时先读当前动画中的高度，
     更新后若目标高度变化就取消旧动画并从当前高度接着长，不会每 50ms 重新从旧高度
     起跳；若自然高度没变（只追加几个字还没换行）则让旧动画继续跑完，避免每个分片
     都重启过渡。只动 height，不动滚动容器内容；ResizeObserver 在动画期间逐帧回调，
     面板仍会贴着视口走。
     prefers-reduced-motion: reduce 时完全跳过；设置页预览也跳过，避免干扰表单预览。 */
  const PANEL_HEIGHT_ANIM_MS = 160;
  const panelReduceMotion = typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-reduced-motion: reduce)')
    : null;
  let panelHeightAnim = null;
  let panelHeightAnimTarget = 0;
  let panelHeightAnimReady = false;
  function cancelPanelHeightAnim() {
    panel.classList.remove('rt-height-anim');
    panelHeightAnimTarget = 0;
    if (!panelHeightAnim) return;
    const anim = panelHeightAnim;
    panelHeightAnim = null;
    try { anim.cancel(); } catch { /* 动画已结束 */ }
  }
  /* 动画中的 height 会覆盖面板实际高度，offsetHeight 读到的是中间值。流动的只有
     直接子块（head/body/foot/diag），它们各自是自然高度；求和再按 max-height 封顶
     就是新的目标高度。这样目标没变时可以不打断正在跑的动画，避免每个流式分片都
     重启一次 160ms 过渡、把 60fps 重绘一直续到流结束。 */
  function panelNaturalHeight() {
    let total = 0;
    for (const child of panel.children) {
      if (!child.hidden) total += child.offsetHeight || 0;
    }
    total += Math.max(0, (panel.offsetHeight || 0) - (panel.clientHeight || 0));
    const cap = parseFloat(panel.style.maxHeight);
    if (Number.isFinite(cap) && cap > 0) total = Math.min(total, cap);
    return total;
  }
  if (panelReduceMotion && typeof panelReduceMotion.addEventListener === 'function') {
    panelReduceMotion.addEventListener('change', () => {
      if (panelReduceMotion.matches) cancelPanelHeightAnim();
    });
  }
  function beginPanelHeightAnim() {
    if (window.RT_OPTIONS_PREVIEW || !panel.classList.contains('show')) return 0;
    const wasReady = panelHeightAnimReady;
    panelHeightAnimReady = true;
    /* 后台标签页没有渲染帧：WAAPI 高度动画和 ResizeObserver 都不会逐帧推进，
       反而会让面板停在「动画开始时的旧位置」。隐藏时直接不启动动画，让
       renderSlots 末尾的 keepPanelInView 按最终高度同步夹好。 */
    if (document.hidden) {
      cancelPanelHeightAnim();
      return 0;
    }
    if (panelReduceMotion && panelReduceMotion.matches) {
      cancelPanelHeightAnim();
      return 0;
    }
    if (!wasReady) {
      cancelPanelHeightAnim();
      return 0;
    }
    /* 不在这里取消旧动画：先读当前可视高度；更新后若目标高度未变，旧动画
       可以继续跑完（见 finishPanelHeightAnim）。 */
    return panel.offsetHeight || 0;
  }
  function finishPanelHeightAnim(from) {
    if (!from || !panel.classList.contains('show')) return;
    if (panelReduceMotion && panelReduceMotion.matches) return;
    if (typeof panel.animate !== 'function') return;
    const to = panelNaturalHeight();
    if (!to) return;
    /* 自然高度没变（流式只追加了几个字、还没换行）：旧动画的目标就是这个高度，
       保持它继续播放；取消再重建会让面板一直停在「过渡中」并重复重绘。 */
    if (panelHeightAnim && Math.abs(to - panelHeightAnimTarget) < 0.5) return;
    if (panelHeightAnim) {
      const active = panelHeightAnim;
      panelHeightAnim = null;
      panelHeightAnimTarget = 0;
      try { active.cancel(); } catch { /* 动画已结束 */ }
    }
    if (Math.abs(to - from) < 0.5) {
      panel.classList.remove('rt-height-anim');
      panelHeightAnimTarget = 0;
      return;
    }
    /* 动画中的 height 会比内容自然高度小；若让 .rt-body 跟着 flex 收缩，内部的
       .rt-out 会被当成真的溢出，滚动条先闪一下、动画结束又消失。过渡期间禁止
       正文收缩 —— 内容仍按自身最大高度决定要不要滚动，面板只负责裁剪外框。 */
    panel.classList.add('rt-height-anim');
    const anim = panel.animate(
      [{ height: from + 'px' }, { height: to + 'px' }],
      { duration: PANEL_HEIGHT_ANIM_MS, easing: 'cubic-bezier(.2, 0, 0, 1)' }
    );
    panelHeightAnim = anim;
    panelHeightAnimTarget = to;
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (panelHeightAnim === anim) {
        panelHeightAnim = null;
        panelHeightAnimTarget = 0;
      }
      panel.classList.remove('rt-height-anim');
      /* 动画结束的最终高度可能刚好把底边顶出视口；补一次夹取，避免只靠
         ResizeObserver 最后一帧没跟上。 */
      if (panel.classList.contains('show')) keepPanelInView();
    };
    anim.addEventListener('finish', () => {
      if (panelHeightAnim !== anim) return;
      finish();
    });
    anim.addEventListener('cancel', () => {
      if (settled) return;
      settled = true;
      /* cancel 事件是异步派发的：若此时已经开了下一段动画，不能把新动画的
         rt-height-anim 类一起删掉（否则滚动条又会闪）。 */
      if (panelHeightAnim === anim) {
        panelHeightAnim = null;
        panelHeightAnimTarget = 0;
        panel.classList.remove('rt-height-anim');
      }
    });
  }

  let panelViewportFrame = 0;
  function syncPanelViewport() {
    if (panelViewportFrame) return;
    panelViewportFrame = requestAnimationFrame(() => {
      panelViewportFrame = 0;
      if (!panel.classList.contains('show')) return;
      applyPanelSize();
      keepPanelInView();
    });
  }
  window.addEventListener('resize', syncPanelViewport);
  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', syncPanelViewport);
  }

  /* ---- 面板开关 ---- */

  let panelPrevFocus = null;
  function showPanel(anchor) {
    ensureVoices(speechService());
    cancelPanelHeightAnim();
    panelHeightAnimReady = false;
    if (!panel.classList.contains('show')) {
      const ae = document.activeElement;
      panelPrevFocus = ae && ae !== document.body && typeof ae.focus === 'function' ? ae : null;
    }
    panelClosedByUser = false;   // 重新打开 = 恢复接收回包
    panelResizeObs.observe(panel);   // 高度一变就贴回视口

    mount();
    // 先显示再定位：面板高度是内容撑出来的，藏着的时候量到的是 0，
    // 夹取会以为它塞得下而贴着底边放，结果底部被切掉。
    panel.classList.add('show');
    panel.dir = panelDirection;
    placePanel(anchor);
    keepPanelInView();
    /* P0-1 / P0-2：首次显示面板才惰性加载语言包、向后台问缩放（各自有门控，
       重复打开不重复发）。语言包到达后 refreshLiveI18n 补刷文案与 lang；
       缩放回来后 ensureZoomSynced 内部会再重排一次。 */
    ensurePackLoaded();
    ensureZoomSynced();
    try { panel.focus({ preventScroll: true }); } catch { /* 旧内核可能不支持 options */ }
  }

  function hidePanel() {
    tooltipCtrl?.hide();
    stopSpeaking();
    cancelPanelHeightAnim();
    panelHeightAnimReady = false;
    panelClosedByUser = true;
    const prevFocus = panelPrevFocus;
    panelPrevFocus = null;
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
        port.postMessage({ type: RTProtocol.MSG.ABORT });
      } catch {
        /* 端口已断开 */
      }
    }
    if (prevFocus && prevFocus.isConnected) {
      try { prevFocus.focus({ preventScroll: true }); } catch { /* ignore */ }
    }
  }

  /* ---- 按钮自动消失 ----
     三条规矩：出现之后鼠标一直不动，过 triggerIdleSec 秒就消失；鼠标停在按钮上时不算
     （人明显在看它）；从按钮上移开又没点，过 triggerLeaveSec 秒消失，移回去就作废。
     两个时间都在设置页里调，填 0 = 关掉那一项。 */
  let trigIdleTimer = null;
  let trigIdleDeadline = 0;
  let trigLeaveTimer = null;
  /** 鼠标现在是不是停在按钮上（由 mousemove 那个监听维护） */
  let trigHovered = false;
  /** 按钮最近一次出现的时刻 —— 刚出现那一下不算「停在按钮上」，见 mousemove 里的说明 */
  let trigShownAt = 0;

  function clearTriggerTimers() {
    if (trigIdleTimer) { clearTimeout(trigIdleTimer); trigIdleTimer = null; }
    trigIdleDeadline = 0;
    if (trigLeaveTimer) { clearTimeout(trigLeaveTimer); trigLeaveTimer = null; }
  }

  /** 主计时：从「按钮出现」或「鼠标又动了一下」开始数。
      两个计时一起清 —— 显示之前残留的那个「移开短计时」要是不干掉，它到点会把刚
      显示出来的按钮顺手抹掉（实测：鼠标刚好从按钮上滑过之后重划一次就踩到了）。
      鼠标连续移动时只顺延截止时间、复用同一个定时器，避免每个 mousemove 都
      clear/setTimeout（桥接开销）。 */
  function armTriggerIdle() {
    if (trigLeaveTimer) { clearTimeout(trigLeaveTimer); trigLeaveTimer = null; }
    const sec = Number(prefs.triggerIdleSec) || 0;
    if (!(sec > 0)) { clearTriggerTimers(); return; }
    trigIdleDeadline = Date.now() + sec * 1000;
    if (trigIdleTimer) return;
    const tick = () => {
      trigIdleTimer = null;
      const left = trigIdleDeadline - Date.now();
      if (left > 0) { trigIdleTimer = setTimeout(tick, left); return; }
      hideTrigger();
    };
    trigIdleTimer = setTimeout(tick, sec * 1000);
  }

  /** 鼠标从按钮上移开：走那个「很短的时间」；没配就退回主计时 */
  function armTriggerLeave() {
    clearTriggerTimers();
    const sec = Math.min(10, Math.max(0, Number(prefs.triggerLeaveSec) || 0));
    if (sec > 0) trigLeaveTimer = setTimeout(hideTrigger, sec * 1000);
    else armTriggerIdle();
  }

  function hideTrigger() {
    clearTriggerTimers();
    trigHovered = false;
    if (!trigger.classList.contains('show')) return;
    tooltipCtrl?.hide();
    trigger.classList.remove('show');
  }

  function setStatus(text, kind) {
    const rendered = text || '';
    const footBox = typeof msgBox.closest === 'function'
      ? msgBox.closest('.rt-foot')
      : (msgBox.parentElement && msgBox.parentElement.parentElement);
    // 先露出 live region 再写文案，避免读屏漏报隐藏容器内的更新。
    if (msgBox.parentElement) msgBox.parentElement.hidden = !rendered;
    if (footBox) footBox.hidden = !rendered;
    msgBox.textContent = rendered;
    msgBox.className = 'rt-msg' + (kind ? ' ' + kind : '');
    /* 静态 i18n 文案才记元数据；拼出来的动态状态（HTTP | 耗时 | 路径）不记。 */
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
