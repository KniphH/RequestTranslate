/**
 * iframe 薄桥接（2026-10-16）—— 让划词在 iframe 里也能用。
 *
 * 为什么是「桥」而不是把整个 content.js 注进每个 frame：一份 content.js 剥注释后
 * 还有几十 KB，一个大页面几十个 iframe 全注一遍内存和按钮重复都吃不消。
 * 桥只做一件事：盯着自己 frame 里的选区，用 postMessage 把「文本 + frame 内坐标」
 * 报给顶层；按钮、面板、翻译全在顶层（永远只有一份 UI）。
 *
 * 注入：all_frames: true 会连顶层一起注 —— 顶层自己就是「父 frame」的终点，
 * 用 window.top === window 自检跳过下面的全部逻辑（UI 由 content.js 负责）。
 *
 * 坐标换算（为什么要 trail）：frame 内的 getBoundingClientRect 是**相对该 frame
 * 视口**的。叶子把自己 frame 内的坐标放进 rect、trail 留空往上发；中间层收到
 * 子 frame 的消息时，把「来源 iframe 元素在自己文档里的 rect」追加进 trail 再往
 * parent 发。顶层把 trail 逐层累加 + rect，就是顶层视口里的真实位置。
 *
 * 桥在发送前自己读 frameBridge 开关：顶层接收侧再检查一次只是第二道，
 * 不能让已关闭的跨域选区文本先落到父页面的 message 事件里。
 * iframe 内滚动也上报同一选区的新坐标，避免按钮停在旧位置。
 *


 */
(() => {
  if (window.top === window) return; // 顶层：UI 由 content.js 负责，桥不干活

  let lastText = '';
  let debounce = 0;
  let fromTouch = false;
  let listenersAttached = false;
  const MAX_TRAIL = 32;
  /* 未读到存档前不发送，避免「用户已关闭」时启动窗口期漏出选区。 */
  let bridgeEnabled = false;
  const enabledFromState = (state) => !state || !state.settings || state.settings.frameBridge !== false;

  /* 推导父页 origin 作为 postMessage 的 targetOrigin（审计 14-security-authz P1-1：
     以前固定 '*'，任何页面都能收到 iframe 选区文本）。优先级：
     1) location.ancestorOrigins[0]（Chromium：最近一层父 frame 的 origin，srcdoc/about:blank 也准）；
     2) document.referrer 推导（Firefox 等没有 ancestorOrigins 时）；
     3) 同源时直接读 window.parent.location.origin；
     4) 确实推不出来（跨源父页 / 沙箱 opaque origin / about:blank 且无 referrer）才退回 '*'，
        保证功能可用；接收侧仍有来源窗口身份校验兜底。
     注意 opaque origin 序列化成字符串 "null"，不能当 targetOrigin（会投递失败或被拒），
     必须当成「推不出来」继续往下兜底。 */
  const usableOrigin = (o) => typeof o === 'string' && o !== '' && o !== 'null' && o !== '*';
  const parentTargetOrigin = (() => {
    try {
      const ancestors = window.location.ancestorOrigins;
      if (ancestors && ancestors.length && usableOrigin(ancestors[0])) return ancestors[0];
    } catch { /* 取不到就继续尝试 */ }
    try {
      if (document.referrer) {
        const fromReferrer = new URL(document.referrer).origin;
        if (usableOrigin(fromReferrer)) return fromReferrer;
      }
    } catch { /* referrer 不是合法 URL，继续尝试 */ }
    try {
      if (window.parent !== window) {
        const origin = window.parent.location.origin;
        if (usableOrigin(origin)) return origin;
      }
    } catch { /* 跨域时父页面 location 不可读 */ }
    return '*';
  })();

  const send = (msg) => {
    if (!bridgeEnabled) return;
    try {
      window.parent.postMessage(msg, parentTargetOrigin);
    } catch {
      /* 父页拒绝（极罕罕见的 sandbox）—— 这个 frame 就没有划词，不致命 */
    }
  };

  const rectOf = (sel) => {
    try {
      const r = sel.getRangeAt(0).getBoundingClientRect();
      if (r && (r.width || r.height)) {
        return { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
      }
    } catch {
      /* 选区已失效 */
    }
    return null;
  };

  const onPointerDown = (e) => {
    if (!e.isPrimary) return;
    fromTouch = e.pointerType === 'touch';
    // 面板非固定时点击 iframe 也算「点击面板外」：往上发一个无 payload 的关闭信号。
    send({ type: RTProtocol.MSG.FRAME_DISMISS });
  };
  const onKeyDown = () => { fromTouch = false; };

  const onSelectionChange = () => {
    clearTimeout(debounce);
    debounce = setTimeout(() => {
      const sel = window.getSelection();
      const text = (sel && sel.toString()) || '';
      if (text.trim() && text !== lastText) {
        lastText = text;
        /* **不在这里截字数**（kniph 2026-10-18 通读）。「单次最多发送字数」是个
           用户设置（100~200000，默认 8000），执行点只有一处：顶层 content.js 的
           translate() —— 它按 prefs.maxChars 截，还带「负数会倒砍」的防护。
           这里原本写死 slice(0, 8000)，于是把上限调到 8000 以上的用户，
           普通页面能发 5 万字、iframe 里的选区却被**静默砍到 8000**，毫无提示。
           桥只负责报「选了哪段」，长度该由配置说了算。 */
        send({ type: RTProtocol.MSG.FRAME_SELECTION, text, rect: rectOf(sel), trail: [], fromTouch });
      } else if (!text.trim() && lastText) {
        // 选区没了（点击别处 / Esc）—— 告诉顶层把按钮收掉
        lastText = '';
        send({ type: RTProtocol.MSG.FRAME_SELECTION, text: '', rect: null, trail: [] });
      }
    }, 120);
  };

  /* iframe 内部滚动不一定触发 selectionchange；同一文本也按新几何上报一次。 */
  const onScroll = () => {
    if (!bridgeEnabled || !lastText) return;
    clearTimeout(debounce);
    debounce = setTimeout(() => {
      const sel = window.getSelection();
      const text = (sel && sel.toString()) || '';
      if (text === lastText && text.trim()) {
        send({ type: RTProtocol.MSG.FRAME_SELECTION, text, rect: rectOf(sel), trail: [], fromTouch });
      }
    }, 120);
  };

  /* 中转层接收：更深一层 iframe 的消息经我往上送（每层把自己的 offset 记进 trail）。
     审计 14-security-authz P1-1：以前只查 type/text，且 {...m} 把任意多余字段透传给父页。
     现在除来源窗口身份校验外，再做严格 schema 校验，不满足直接忽略：
       - 必须是非空普通对象（postMessage 过来的是结构化克隆，原型为 Object.prototype）；
       - type 白名单只有 'rt-frame-sel'，且不允许协议外的多余顶层字段；
       - text 必须是字符串且有长度上限（畸形 / 超大消息 DoS 兜底，不是用户字数截断 ——
         单次发送字数的唯一执行点在顶层 content.js 的 translate()，按 maxChars 截）；
       - rect 只能是 null（选区清空）或四个有限数；trail 必须是数组；fromTouch 只认布尔 true。
     转发时按白名单字段重新投影，绝不把未知 / 异常结构透传给父页。 */
  const MAX_MESSAGE_TEXT = 1000000;
  const MESSAGE_KEYS = ['type', 'text', 'rect', 'trail', 'fromTouch'];
  const isFiniteNum = (v) => typeof v === 'number' && Number.isFinite(v);
  const isValidRect = (r) => r === null || (
    !!r && typeof r === 'object' && !Array.isArray(r) &&
    isFiniteNum(r.left) && isFiniteNum(r.top) && isFiniteNum(r.right) && isFiniteNum(r.bottom)
  );

  const onMessage = (e) => {
    const m = e && e.data;
    if (!m || typeof m !== 'object' || Array.isArray(m)) return;
    if (m.type === RTProtocol.MSG.FRAME_DISMISS) {
      if (Object.keys(m).length !== 1) return;
      let ok = false;
      if (e.source && typeof e.source === 'object') {
        for (const f of document.querySelectorAll('iframe, frame')) {
          if (f.contentWindow === e.source) { ok = true; break; }
        }
      }
      if (ok) send({ type: RTProtocol.MSG.FRAME_DISMISS });
      return;
    }
    if (m.type !== RTProtocol.MSG.FRAME_SELECTION) return;
    if (Object.keys(m).some((k) => MESSAGE_KEYS.indexOf(k) === -1)) return;
    if (typeof m.text !== 'string' || m.text.length > MAX_MESSAGE_TEXT) return;
    if (!isValidRect(m.rect)) return;

    /* 来源必须是本文档里真实存在的直接子 frame（e.source 是其子窗口）。
       顶层页面自己发的消息 e.source === window，匹配不到任何子 frame，自然被拒；
       跨源子 frame 也用 contentWindow 身份比对，不依赖可伪造的 origin 字符串。 */
    let fr = null;
    if (e.source && typeof e.source === 'object') {
      for (const f of document.querySelectorAll('iframe, frame')) {
        if (f.contentWindow === e.source) {
          fr = f.getBoundingClientRect();
          // 子 frame 的内容区原点在边框里面，补上 clientLeft/clientTop 才是内容坐标。
          fr = { left: fr.left + (f.clientLeft || 0), top: fr.top + (f.clientTop || 0) };
          break;
        }
      }
    }
    /* **``fr`` 可能是 null**：iframe 在消息发出后被移除、或者消息来自 srcdoc 中转，
       那一刻 querySelectorAll 已经找不到对应的 frame。
       以前直接 fr.left → TypeError，整条桥接链从这层断掉（上面几层全收不到选区）。 */
    if (!fr) return;
    /* 只记 left/top —— 消费侧按层累加偏移量，right/bottom 是视口绝对值，累加会翻倍。 */
    const incoming = Array.isArray(m.trail) ? m.trail.slice(0, MAX_TRAIL) : [];
    const trail = incoming
      .filter((t) => t && isFiniteNum(t.left) && isFiniteNum(t.top))
      .map((t) => ({ left: t.left, top: t.top }))
      .concat({ left: fr.left, top: fr.top });
    // 白名单投影后再转发：只保留协议字段，多余 / 异常结构到此为止。
    const out = { type: RTProtocol.MSG.FRAME_SELECTION, text: m.text, rect: m.rect, trail };
    if (m.fromTouch === true) out.fromTouch = true;
    send(out);
  };

  const attachListeners = () => {
    if (listenersAttached) return;
    listenersAttached = true;
    document.addEventListener('pointerdown', onPointerDown, { capture: true, passive: true });
    document.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('selectionchange', onSelectionChange);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('message', onMessage);
  };
  const detachListeners = () => {
    if (!listenersAttached) return;
    listenersAttached = false;
    document.removeEventListener('pointerdown', onPointerDown, { capture: true });
    document.removeEventListener('keydown', onKeyDown, true);
    document.removeEventListener('selectionchange', onSelectionChange);
    window.removeEventListener('scroll', onScroll, true);
    window.removeEventListener('message', onMessage);
  };
  const setBridgeEnabled = (value) => {
    const next = Boolean(value);
    if (next === bridgeEnabled) {
      if (!next) detachListeners();
      return;
    }
    bridgeEnabled = next;
    if (bridgeEnabled) {
      attachListeners();
    } else {
      clearTimeout(debounce);
      debounce = 0;
      lastText = '';
      detachListeners();
    }
  };
  // 先挂监听（send 仍受 bridgeEnabled=false 挡着，不放选区）；读到明确关闭后再摘掉。
  attachListeners();
  try {
    chrome.storage.local.get('state').then((got) => {
      setBridgeEnabled(enabledFromState(got && got.state));
    }).catch(() => { /* 扩展上下文失效时保持不发送、也不挂监听 */ });
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === 'local' && changes.state) {
        setBridgeEnabled(enabledFromState(changes.state.newValue));
      }
    });
  } catch { /* 扩展上下文失效时保持不发送、也不挂监听 */ }
})();
