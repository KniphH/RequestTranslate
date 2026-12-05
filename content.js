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
 * **重复注入**：以前靠 early-return 守卫；现在顶层 let / const 在第二次注入时整个文件
 * SyntaxError、一行都不执行，比守卫更硬（已确认没有第二条注入路径，popup 那个
 * executeScript 只注入一个读选区的小函数）。启动那几行仍留着宿主节点的判空兜底。
 */

  /* ---- 读取设置 ---- */

  function applyState(state) {
    if (!state) return;
    if (Array.isArray(state.configs)) {
      /* 配置内容（接口 / 模型 / 提示词 / 后备链）或变量值变了，旧译文就全部作废。
         只比 configs + vars，不比整份 state：后台写翻译记录时不能顺手清空缓存。 */
      const nextSnapshot = JSON.stringify([state.configs, state.vars]);
      if (configsSnapshot && nextSnapshot !== configsSnapshot) resultCache.clear();
      configsSnapshot = nextSnapshot;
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

  try {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local' || !changes.state) return;
      applyState(changes.state.newValue);
    });
  } catch { /* 忽略 */ }

  /* 启动：只在没注入过、也没人占着宿主节点时才挂上去（见文件头「重复注入」）。 */
  if (!window.__requestTranslateInjected && !document.getElementById(HOST_ID)) {
    window.__requestTranslateInjected = true;
    mount();
    syncSrcBtn();
    applyAppearance();
    syncZoom();
  }
