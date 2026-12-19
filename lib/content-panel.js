/**
 * content 侧 · 铺界面骨架与端口
 *
 * busy / 失败的公共骨架、原文开关、诊断、端口通信、流式渲染节流。
 *
 * 这条注入在 manifest 里是一个经典脚本数组（lib/i18n.js → lib/ui-icons.generated.js → lib/panel-core.js → lib/content-state.js → lib/content-dom.js → lib/content-panel.js → lib/content-slots.js → lib/content-shot.js → lib/content-actions.js → content.js）。
 * 同一数组里的脚本在同一个 isolated world 里依次执行、共享全局词法作用域，
 * 所以这里**不包 IIFE、不 import**：顶层声明跨文件互相可见。
 *
 * **顶层声明仍然缩进两空格**：不是笔误 —— tools/test-lib.mjs 的 cut() 靠
 * `'\n  function NAME('` 抠源码真跑，缩进一改那 13 处断言当场失效。
 */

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
    if (!opts.keepDetails) resetDiag();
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
        stopSpeaking();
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
   * @param {string} why      失败原因，结果槽无法展示时交给状态栏
   * @param {object} [opts]
   * @param {string} [opts.diagKey]    诊断行的标题（默认「错误」）
   * @param {string} [opts.placeholder] 结果区的灰字（默认「出错了」）
   * @param {object} [opts.result]     请求失败时保留原有请求诊断；前置错误使用一行说明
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
    const diagnostic = opts.result ? null : { k: opts.diagKey || T('panel_error', '错误'), v: why, err: true };
    if (slots.length <= 1) {
      const only = slots[0];
      if (only) {
        only.state = 'fail';
        only.error = why;
        only.result = opts.result || null;
        only.diagnosticError = diagnostic;
        renderSlots();
      } else {
        stopSpeaking();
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
          s2.result = opts.result || null;
          s2.diagnosticError = diagnostic;
        }
      }
      renderSlots();
    }
    const shownInResults = slots.some((slot) => slot?.state === 'fail' && slot.error === why);
    setStatus(shownInResults ? '' : why, 'err');
    setDot('err');
  }

  /* ---- 顶部的「原文」开关 ---- */

  function syncSrcBtn() {
    const on = !!prefs.showOriginal;
    srcBox.classList.toggle('hidden', !on);
    srcBtn.classList.toggle('on', on);
    srcBtn.title = T(on ? 'panel_src_showing' : 'panel_src_hidden', on ? '隐藏原文 (当前显示中)' : '显示原文 (当前隐藏中)');
    srcBtn.setAttribute('aria-label', srcBtn.title);
  }

  /* 写存档只提交补丁；后台按收到顺序串行应用到最新 state，避免各上下文读旧快照互相覆盖。 */
  let saveChain = Promise.resolve();

  function mutateState(patch) {
    if (window.RT_OPTIONS_PREVIEW) return Promise.resolve(true);
    const run = saveChain.then(async () => {
      const resp = await chrome.runtime.sendMessage({
        type: RTProtocol.MSG.STATE_WRITE,
        operation: { type: 'patch', patch },
        returnState: false
      });
      if (resp && resp.ok === false) throw new Error(resp.error || 'state write failed');
      return true;
    }).catch(() => false);
    saveChain = run.then(() => {});
    return run;
  }

  /** 把一项设置写回 storage —— 和设置页共用同一份 state */
  function saveSetting(key, value) {
    return mutateState({ settings: { [key]: value } });
  }

  /* 写 state.ocr.imageConfigId —— 面板在图片模式下拨顶栏那个下拉时改的就是它。
     **必须先写下去再发请求**：后台是 loadState() 现读存档挑配置的（同换目标语言那个坑）。 */
  function saveImageConfigId(id) {
    return mutateState({ ocr: { imageConfigId: id } });
  }

  /* ---- 单条请求诊断 ---- */

  // 与设置页共用同一份格式化规则（普通脚本通过 RTPanelCore 暴露）。
  const formatBytes = (n) => window.RTPanelCore.formatBytes(n);
  // 耗时（毫秒 → "x.xx s"）同样只有 panel-core 一份实现，content / popup / options 共用。
  const formatDuration = (ms) => window.RTPanelCore.formatDuration(ms);

  /* 脚注状态行 .rt-msg 超长会被省略号截断（PANEL_CSS 里 text-overflow: ellipsis），
     补一个同步 title，方便键盘 / 读屏用户看全名。setStatus 在 content-dom.js
     （本工作包不改），这里用 observer 跟随它的 textContent 写入，覆盖所有调用方。 */
  if (typeof MutationObserver !== 'undefined' && typeof msgBox !== 'undefined' && msgBox) {
    const syncMsgTitle = () => {
      const text = msgBox.textContent || '';
      if (msgBox.title !== text) msgBox.title = text;
    };
    syncMsgTitle();
    new MutationObserver(syncMsgTitle).observe(msgBox, { childList: true, characterData: true, subtree: true });
  }

  function buildDiag(r, failed = false) {
    const rows = [];
    // 截图翻译时先交代这段原文是怎么来的 —— 直传模式下压根没有原文，更要说清楚
    if (lastOcr) {
      rows.push(lastOcr.direct
        ? {
      kKey: 'diag_img_mode',
      k: '处理方式',
      v: T('diag_img_direct', '图片直传') + (lastOcr.bytes ? T('panel_size_suffix', ' | 图 $1$', [formatBytes(lastOcr.bytes)]) : ''),
      hint: T('panel_img_template_hint', '设置里勾了「禁用外置 OCR」，这张图是靠 {{image}} 塞进请求模板的')
          }
        : {
      kKey: 'diag_img_mode',
      k: '处理方式',
      v: T('diag_img_ocr', '外置 OCR') +
        (lastOcr.provider ? ` | ${lastOcr.provider}` : '') +
        (typeof lastOcr.ms === 'number' ? ` | ${formatDuration(lastOcr.ms)}` : '') +
        (lastOcr.bytes ? T('panel_size_suffix', ' | 图 $1$', [formatBytes(lastOcr.bytes)]) : ''),
      hint: T('panel_shot_ocr_hint', '这段原文是剪切板里那张截图认出来的')
          });
    }
    if (r.requestSource) rows.push({ k: T('diag_request_source', '请求来源'), v: r.requestSource });
    if (r.status) rows.push({ k: 'HTTP', v: String(r.status) });
    rows.push({ k: T('diag_first', '首字'), v: formatDuration(r.firstDeltaMs), hint: T('diag_first_hint', '第一个译文分片出现的时间，你等待的就是它') });
    rows.push({ k: T('diag_total', '总耗时'), v: formatDuration(r.ms) });
    if (r.mode) rows.push({ k: T('diag_mode', '响应格式'), v: String(r.mode).toUpperCase() });
    if (typeof r.chunks === 'number') rows.push({ k: T('diag_chunks', '分片'), v: String(r.chunks) });
    if (r.bytes) rows.push({ k: T('diag_bytes', '响应大小'), v: formatBytes(r.bytes) });
    if (r.usedPath) rows.push({ k: T('diag_path', '命中路径'), v: r.usedPath });
    // 这次到底调了哪个模型 —— 从请求体（或地址）里读出来的那个名字。
    // 读不到就整行不显示（内置适配器没有请求文本），别写个「未知」占地方。
    if (r.model) rows.push({ k: T('diag_model', '模型'), v: r.model, hint: T('diag_model_hint', '这条请求里写的模型名 (读的是请求体 / 地址，不是猜的)') });

    if (r.reasoningChars) {
      rows.push({
        k: T('diag_think', '模型思考'),
        v: r.reasoningChars + T('diag_think_on', ' 字 —— 思考没关掉，翻译场景把 reasoning_effort 设成 "none" 会快很多'),
        warn: true
      });
    } else {
      rows.push({ k: T('diag_think', '模型思考'), v: T('diag_think_off', '无 (直接作答)') });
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
    let detail = RTPanelCore.diagnosticText(r.error);
    const httpLine = `HTTP ${r.status} ${r.statusText || ''}`.trim();
    if (failed && (!detail || detail.replace(/\s+——$/, '') === httpLine)) {
      detail = T('err_summary_missing_detail', '未获取到具体错误信息');
    }
    if (detail) rows.push({ k: T('diag_err', '错误'), v: detail, err: true });
    return rows;
  }

  let expandedDiagId = null;
  const renderedDiag = new WeakMap();
  const emptyFailure = {};

  function syncResultDetails(refresh = false) {
    if (expandedDiagId !== null && !slotBy(expandedDiagId)) resetDiag();
    for (const node of outBox.children) {
      const slot = slotBy(node.dataset.cid);
      if (!slot) continue;
      const diag = node.querySelector('.rt-diag');
      const button = RTPanelCore.slotDetailButton(node);
      const failed = slot.state === 'fail';
      const settled = slot.state === 'done' || failed;
      const error = failed ? slot.diagnosticError : null;
      const source = settled ? error || slot.result || (failed ? emptyFailure : null) : null;
      const previous = renderedDiag.get(diag);
      // 流式更新其它结果时保留已经画好的详情。
      if (refresh || previous?.source !== source || previous?.ocr !== lastOcr || previous?.failed !== failed) {
        const rows = error ? [{
          ...error,
          v: RTPanelCore.diagnosticText(error.v) || T('err_summary_missing_detail', '未获取到具体错误信息')
        }] : source ? buildDiag(source, failed) : [];
        RTPanelCore.renderDiag(diag, rows);
        renderedDiag.set(diag, { source, ocr: lastOcr, failed });
      }
      button.disabled = !diag.childElementCount;
      button.classList.toggle('warn', !failed && slots.length === 1 && !!diag.querySelector('.d-v.warn, .d-v.err'));
      if (button.disabled && expandedDiagId === slot.configId) expandedDiagId = null;
      const open = !button.disabled && expandedDiagId === slot.configId;
      diag.hidden = !open;
      button.setAttribute('aria-expanded', String(open));
    }
  }

  function resetDiag() {
    expandedDiagId = null;
    outBox.querySelector('.rt-diag:not([hidden])')?.setAttribute('hidden', '');
    outBox.querySelector('[data-act=detail-one][aria-expanded=true]')?.setAttribute('aria-expanded', 'false');
  }

  function toggleResultDetails(button) {
    const id = button.dataset.cid;
    expandedDiagId = expandedDiagId === id ? null : id;
    syncResultDetails();
    keepPanelInView();
    // 收起上方较长的详情后，目标按钮可能被带出当前滚动视口。
    const view = outBox.getBoundingClientRect();
    const target = button.getBoundingClientRect();
    if (target.top < view.top) outBox.scrollTop += (target.top - view.top) * zoom;
    else if (target.bottom > view.bottom) outBox.scrollTop += (target.bottom - view.bottom) * zoom;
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
      p = chrome.runtime.connect({ name: RTProtocol.CHANNEL.TRANSLATE_PORT });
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
      p.postMessage({ type: RTProtocol.MSG.HELLO });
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
    if (activeSpeech) {
      // 端口断了后台在线任务也会停；同时取消页面 speechSynthesis，避免回退中的本地朗读残留。
      endSpeech(activeSpeech, true);
      renderSlots();
    }
    const wasBusy = busy;
    const lose = () => {
      if (!wasBusy) return;
      portGone();
      settleSlotsAfterReconnect(slots);
      renderSlots();
    };
    if (reconnectTries >= RECONNECT_MAX) {
      reconnectTries = 0;
      lose();
      return;
    }
    reconnectTries += 1;
    const again = connectPort();
    if (!again) {
      lose();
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

  /* 自适应节流（在 50ms 基础上只慢不快）：
     重画一次的实测耗时（含它触发的强制排版）进入死区以上就逐步放大间隔 ——
     目标让重画不长期占满主线程，下限保持 50ms（约 20fps），上限 4 倍（200ms）。
     旧阈值 2ms + `max(50, round(ema*10))` 在 ema 2~5ms 区间算出的 20~50ms 会被钳回 50ms，
     恰是 perf 中常见落点（约 2.05ms）——节流永不触发，退化为固定 50ms。
     现在阈值降到 0.75ms，并在 50ms 之上连续增长：interval = 50 + ema*SLOPE（封顶 200）。
     ema=2.05ms → 约 79ms（少渲染约 37%），ema=5ms → 120ms，ema≥10.7ms → 200ms；
     短文本 / 快机器 ema < 0.75ms 仍完全维持 50ms 原节奏，慢速接口每个分片仍即时渲染。 */
  const RENDER_INTERVAL_MAX = 200;
  const RENDER_COST_TRIGGER = 0.75;
  const RENDER_COST_SLOPE = 14;
  let renderCostEma = 0;
  function currentRenderInterval() {
    if (renderCostEma < RENDER_COST_TRIGGER) return RENDER_INTERVAL;
    return Math.min(RENDER_INTERVAL_MAX, Math.round(RENDER_INTERVAL + renderCostEma * RENDER_COST_SLOPE));
  }

  /* 两个下拉**各一个**连拨守卫：共用一个的话，拨 A 再拨 B 会互相作废。 */
  let cfgSeq = 0;
  let langSeq = 0;
  let pendingDelta = null;
  let deltaTimer = 0;
  let lastFlush = 0;
  const dirtySlotIds = new Set();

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
    const t0 = performance.now();
    const onlyDirty = dirtySlotIds.size ? new Set(dirtySlotIds) : null;
    dirtySlotIds.clear();
    renderSlots(onlyDirty);
    /* renderSlots 末尾自己会 keepPanelInView()（里面要读 offsetWidth/offsetHeight 强制排版）——
       这里别再叫第二遍，重复的那次只多一次同步排版、不改任何东西。 */
    const cost = performance.now() - t0;
    renderCostEma = renderCostEma ? renderCostEma * 0.6 + cost * 0.4 : cost;
    // 译文一段段变长，面板也跟着长高，底部可能顶出视口 —— renderSlots 里已拉回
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
    const interval = currentRenderInterval();
    if (gap >= interval) applyDelta();
    else deltaTimer = setTimeout(applyDelta, interval - gap);
  }
