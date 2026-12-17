/**
 * content script：划词 → 小圆点 → 结果面板
 * 全部 UI 放在 Shadow DOM 里，页面样式进不来，我们也不污染页面。
 * 真正的请求交给 background 发（页面里 fetch 会被 CORS 拦）。
 *
 * **不包 IIFE**：这条注入在 manifest 里是一个经典脚本数组（lib/i18n.js →
 * lib/panel-core.js → lib/content-*.js → 本文件），同一数组里的脚本在同一个 isolated world
 * 里依次执行、共享全局词法作用域 —— 拆成多份之后，顶层声明必须落在这个共享作用域里才互相可见。
 *
 * **顶层声明仍然缩进两空格**：不是笔误。tools/test-lib.mjs 的 cut() 靠 `'\n  function NAME('`
 * 抠源码真跑，缩进一改那 13 处断言当场失效。
 *
 * 通常由 manifest 按顺序注入。扩展重新加载后，Popup 操作可让后台用同一清单补注入，
 * 此时旧隔离环境留下的宿主和框选层需要在挂载前清理。
 */

  /* ---- 读取设置 ---- */

  let lastAppliedRelevant = '';

  function applyState(state) {
    if (!state) return;
    if (Array.isArray(state.configs)) {
      /* 配置内容（接口 / 模型 / 提示词 / 后备链）或变量值变了，旧译文就全部作废。
         只比 configs + vars，不比整份 state：后台写翻译记录时不能顺手清空缓存。 */
      const nextSnapshot = JSON.stringify([state.configs, state.vars]);
      if (configsSnapshot && nextSnapshot !== configsSnapshot) resultCache.clear();
      configsSnapshot = nextSnapshot;
      // 历史记录追加等无关写入也会触发 storage.onChanged 的整份 state 新值；
      // 面板只关心这几块，没变就整段跳过，别每次翻译完又重算一遍外观/下拉。
      const relevant = JSON.stringify([state.settings, state.configs, state.vars, state.ocr, state.activeConfigId]);
      if (lastAppliedRelevant === relevant) return;
      lastAppliedRelevant = relevant;
      // img 得在这儿现算：设置页里刚填/刚清掉「图片请求模板」时，面板要跟着变
      // （ready 只在连端口那一刻发一次，靠它就会停在旧的一版）
      applyConfigList(state.configs.map((c) => ({ ...c, img: imageCapable(c) })));
    }
    if (state.ocr) imageConfigId = String(state.ocr.imageConfigId || '');
    const prevLang = prefs.targetLang;
    applyPanelConfigPrefs(state.settings, state.activeConfigId);
    // 目标语言变了（顶栏改的，或者设置页改的）：缓存里全是**上一门语言**的译文，
    // 和换原文一样当场作废 —— 否则切配置会把旧语言的译文端出来冒充当次的
    if (prevLang !== prefs.targetLang) resultCache.clear();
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
    /* P0-1 启动只读设置：语言包延后到首次需要界面文案（首次显示划词触发钮 / 首次
       showPanel）再惰性加载，避免每个页面都多一次 chrome.storage 读。面板默认
       display:none，中文骨架先渲染，包到达后由 ensurePackLoaded 补刷，用户看不到闪。 */
    chrome.storage.local.get('state')
      .then((raw) => applyState(raw && raw.state))
      .catch(() => {});
  } catch { /* 忽略 */ }

  /* 语言包惰性加载门控：整页生命周期只发一次 rt_i18n 读。
     触发点：content-dom.js 里 trigger 首次加 .show 的 MutationObserver，以及
     showPanel()。加载成功且拿到包才调 refreshLiveI18n 补刷已渲染文案；失败 / 无包
     保持中文 fallback（T() 自己回落 chrome.i18n 中文），不抛错、不重复加载。 */
  let packLoadStarted = false;
  let packLoadPromise = null;
  function ensurePackLoaded() {
    if (packLoadStarted) return packLoadPromise;
    packLoadStarted = true;
    const api = window.RTI18n;
    if (!api || typeof api.loadPack !== 'function') {
      packLoadPromise = Promise.resolve(null);
      return packLoadPromise;
    }
    packLoadPromise = Promise.resolve()
      .then(() => api.loadPack())
      .then((pack) => {
        if (pack) refreshLiveI18n();
        return pack || null;
      })
      .catch(() => null);
    return packLoadPromise;
  }

  function refreshLiveI18n() {
    refreshShellText();
    refreshShotTip();
    renderConfigOptions(true);
    renderLangOptions(true);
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
      if (changes.state && !window.RT_OPTIONS_PREVIEW) applyState(changes.state.newValue);
    });
  } catch { /* 忽略 */ }

  if (!window.__requestTranslateInjected) {
    window.__requestTranslateInjected = true;
    document.getElementById(HOST_ID)?.remove();
    document.querySelectorAll('[data-rt-shot]').forEach((el) => el.remove());
    mount();
    syncSrcBtn();
    applyAppearance();
    // P0-2：启动不再主动 syncZoom()（每页一次 rt-get-zoom 消息），
    // 改到首次需要界面（首次 showPanel / 首次划词显示触发按钮）由 ensureZoomSynced() 发起；
    // setZoom/syncZoom 函数保留。
  }

  /* 设置页的效果预览通过 window.* 驱动这份真实 content 栈。源码加载时顶层函数声明
     本来就在全局；打包会把 content 栈合成 IIFE，这里显式挂出去（只在设置页预览模式，
     普通网页不暴露）。 */
  if (window.RT_OPTIONS_PREVIEW) {
    window.applyState = applyState;
    if (typeof previewShowSample === 'function') window.previewShowSample = previewShowSample;
    if (typeof showPanel === 'function') window.showPanel = showPanel;
    if (typeof hidePanel === 'function') window.hidePanel = hidePanel;
    if (typeof setZoom === 'function') window.setZoom = setZoom;
  }
