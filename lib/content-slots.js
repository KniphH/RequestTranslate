/**
 * content 侧 · 结果渲染与对比槽位
 *
 * 结果铺到界面 / 按配置归档、OCR 消息、对比槽位、翻译入口。
 *
 * 这条注入在 manifest 里是一个经典脚本数组（lib/i18n.js → lib/ui-icons.generated.js → lib/panel-core.js → lib/content-state.js → lib/content-dom.js → lib/content-panel.js → lib/content-slots.js → lib/content-shot.js → lib/content-actions.js → content.js）。
 * 同一数组里的脚本在同一个 isolated world 里依次执行、共享全局词法作用域，
 * 所以这里**不包 IIFE、不 import**：顶层声明跨文件互相可见。
 *
 * **顶层声明仍然缩进两空格**：不是笔误 —— tools/test-lib.mjs 的 cut() 靠
 * `'\n  function NAME('` 抠源码真跑，缩进一改那 13 处断言当场失效。
 */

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
      const warn = r.error || '';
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
          only.error = warn;
          only.result = r;
          only.diagnosticError = null;
          renderSlots();
        } else {
          outBox.textContent = r.text;
        }
      }
      // 细节收进诊断区；成功时状态行保持安静，不再重复 HTTP / 耗时 / 路径。
      // 超时等带错误码的半截结果保留告警，灯不能亮成成功。
      setStatus('');
      setDot(warn ? 'err' : 'ok');
      return;
    }

    const why = (r && r.error) || (fatal ? T('panel_error_fallback', '出错了') : T('panel_no_translation', '没有拿到译文'));
    showFailure(why, fatal
      ? {}
      : { placeholder: T('panel_no_content', '没有返回内容'), result: r || {} });
  }

  /** 这次的结果按配置归档 —— 同一段原文内，切回来就靠它 */
  function rememberResult(configId, r, ocr, action, fatal) {
    if (!configId) return;
    resultCache.delete(configId);
    resultCache.set(configId, { r, ocr, action, fatal: !!fatal });
    // 硬上限：防止长时间切换配置/重试无限堆积旧结果（含 base64 图片）。
    while (resultCache.size > 32) resultCache.delete(resultCache.keys().next().value);
  }

  /** 没东西可翻的那种切换（连原文都没有）：面板清干净，让用户点 ↻ 重来。
      有原文或图的时候不该走到这儿 —— 那条路会**直接发请求**（见 cfgSelect 的 change）。 */
  function showNoCachedResult(configId) {
    stopSpeaking();
    const hit = configs.find((c) => c.id === configId);
    // 还有别的槽在飞时不能全局 leaveBusy，也不能清掉正在流式写入的槽。
    const anyBusy = slots.some((s) => s && s.state === 'busy');
    if (!anyBusy) leaveBusy();
    resetDiag();
    /* **清 DOM 也要清槽状态**：只清 DOM 的话，下次 renderSlots() 会把
       slots[0].text 里的旧译文又搬回来（第七版 §2⑦）。 */
    for (const sl of slots) {
      if (!sl || sl.state === 'busy') continue;
      sl.text = '';
      sl.error = '';
      sl.state = 'idle';
      sl.result = null;
      sl.diagnosticError = null;
    }
    /* 占位符和 .empty 成对（CSS 是 .rt-out.empty::before）。
       单槽显示「点 ↻ 翻译」，多槽交给 renderSlots 画每槽的空态。 */
    if (slots.length <= 1 && !anyBusy) {
      outBox.textContent = '';
    outBox.dataset.placeholder = T('panel_click_retry', '划选文字或截图后开始翻译');
      outBox.classList.add('empty');
    } else {
      outBox.classList.remove('empty');
      renderSlots();
    }
    /* 这两句**在 for 外面**：以前被误缩进到循环体内，
       等于清完最后一个槽才设一次。 */
    setDot(anyBusy ? 'on' : '');
      setStatus(hit ? T('panel_switched_to', '已切到「$1$」，划选文字即可翻译', [hit.name]) : T('panel_click_retry', '点 ↻ 翻译'));
  }

  /* 吃一份配置列表：面板顶栏下拉用的 `configs`（带 img 标记）和图片模式专用的
     `imageConfigs` 一次算完 —— `ready` 和设置页推过来的 `applyState` 都走这里，
     两处各算一遍的话迟早只改一处（`imageCapable()` 是 content 侧的那份判据）。 */
  function applyConfigList(list) {
    configs = (list || []).map((c) => ({ id: c.id, name: c.name, img: !!c.img }));
    imageConfigs = configs.filter((c) => c.img).map((c) => ({ id: c.id, name: c.name }));
  }

  function applyPanelConfigPrefs(settings, configId) {
    const previousId = activeConfigId;
    const previousLimit = slotLimit();
    if (settings) prefs = { ...prefs, ...settings };
    if (configId) activeConfigId = configId;
    if (!currentConfigId || (slotLimit() === 1 && (previousId !== activeConfigId || previousLimit > 1))) {
      currentConfigId = activeConfigId;
    }
  }

  function onPortMessage(msg) {
    if (!msg) return;

    if (msg.type === RTProtocol.MSG.READY) {
      /* 后台回 hello 说明这条连接是活的：连续重连计数归零。
         以前只在超过上限时归零，火狐每 30 秒回收一次，攒够 4 次就误报「扩展已更新」。 */
      reconnectTries = 0;
      applyConfigList(msg.configs);
      if (typeof msg.imageConfigId === 'string') imageConfigId = msg.imageConfigId;
      if (Array.isArray(msg.targetLangs)) targetLangs = msg.targetLangs;
      applyPanelConfigPrefs(msg.settings, msg.activeConfigId || configs[0]?.id);
      renderConfigOptions();
      renderLangOptions();
      syncSrcBtn();
      syncPinBtn();
      return;
    }

    /* 在线朗读的结束 / 停止 / 失败：只认当前这条请求的 id，旧请求的迟到回包直接丢。
       失败时由 content-actions 的 handleTtsState 决定回退到哪个引擎。 */
    if (msg.type === RTProtocol.MSG.TTS_STATE) {
      handleTtsState(msg);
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
      if (msg.type !== RTProtocol.MSG.READY) return;
    }

    if (msg.type === RTProtocol.MSG.START) {
      /* 门禁：这条流必须属于**当前显示的某个槽**。用户切走之后（切到有缓存的配置时
         旧请求不会被中止）它的 start / delta 还会继续来 —— 不挡住就把人家刚铺好的
         结果冲掉了。没有 configId 的老回包按第一条算（兼容）。 */
      const sl = slotForMsg(msg);
      if (!sl) return;
      sl.state = 'busy';
      sl.statusText = msg.statusText || '';
      cancelPendingDelta();
      // 同一条请求里 model 变量填了多行时，后台会逐个试 —— 每次开始试一个就带一句
      // statusText（形如「(Qwen3-32B)」）。只有一个 model（或没写 {{model}}）时它是空串，
      // 状态就还是老样子「请求中…」，看不出一丝变化。
      if (slots.length <= 1) {
        /* 底部状态行不再报「请求中…」：槽位标题上本来就写着「翻译中… (model)」，
           同一件事说两遍（kniph 2026-12-09 要求去掉）。setDot 还留着 —— 那盏灯
           是他要的另一处信息（连接是否活），不是一个重复的文案。 */
        setDot('on');
        /* **不清旧译文**（和 translate() 里那条同一个规矩）：清空会让结果区
           瞬间变短、滚动位置被夹到 0。新译文一到就替换，中间那段「请求中…」
           状态自己会标出来。
           以前这里清 DOM 却保留 sl.text —— 两边不一致：下次 renderSlots() 会把
           旧译文又搬回来，而屏幕上本该是空的（第七版 §3 指出）。 */
        resetDiag();
      } else {
        /* 同上：每条槽自己就写着「翻译中…」，底栏不必再数条数。 */
        setDot('on');
        renderSlots();
      }
      return;
    }

    if (msg.type === RTProtocol.MSG.DELTA) {
      // 和 start 同理：不属于任何显示的槽就丢；属于某个槽就写进那个槽再重画
      const sl = slotForMsg(msg);
      if (!sl) return;
      sl.state = 'busy';
      sl.text = msg.text || '';
      dirtySlotIds.add(sl.configId);
      queueDelta();
      return;
    }

    /* ---- 截图 OCR 的三条消息（在翻译之前发生） ---- */

    if (msg.type === RTProtocol.MSG.OCR_STATUS) {
      setStatus(msg.message || T('panel_processing', '处理中…'));
      return;
    }

    if (msg.type === RTProtocol.MSG.OCR_ERROR) {
      showFailure(msg.message || T('panel_ocr_failed', '截图识别失败'), { diagKey: T('panel_shot_ocr', '截图 OCR') });
      return;
    }

    if (msg.type === RTProtocol.MSG.OCR_TEXT) {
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

    if (msg.type === RTProtocol.MSG.OCR_IMAGE) {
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

    if (msg.type === RTProtocol.MSG.DONE) {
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
      sl.diagnosticError = null;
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

    if (msg.type === RTProtocol.MSG.FATAL) {
      const r = { error: msg.message || T('panel_error_fallback', '出错了') };
      const sl = slotForMsg(msg);
      rememberResult(msg.configId || pendingConfigId, r, lastOcr, lastAction, true);
      if (!sl) {
        // 同上：别的槽可能还在飞，不能无条件收尾。
        if (allSettled()) leaveBusy();
        return;
      }
      sl.result = r;
      sl.diagnosticError = null;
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
    stopSpeaking();
    resetDiag();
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

  /* ---- 设置页效果预览：由真实面板自己渲染示例内容 ---- */
  let previewOutText = '';

  function previewShowSample(srcText, outText, configId, diagResult) {
    previewOutText = String(outText || '');
    currentText = String(srcText || '');
    releaseLastOcr();
    lastAction = '';
    busy = false;
    leaveBusy();
    cancelPendingDelta();
    const id = (configId && configs.some((c) => c.id === configId))
      ? configId
      : ((activeConfigId && configs.some((c) => c.id === activeConfigId))
        ? activeConfigId
        : ((configs[0] && configs[0].id) || 'preview'));
    currentConfigId = id;
    cfgMode = 'text';
    resetDiag();
    const sl = makeSlot(id);
    sl.state = 'done';
    sl.text = previewOutText;
    sl.result = diagResult || {};
    slots = id ? [sl] : [];
    renderConfigOptions();
    renderLangOptions();
    cfgSelect.value = id;
    srcBox.classList.remove('has-img');
    srcBox.textContent = currentText;
    syncSrcBtn();
    if (slots.length) {
      outBox.classList.remove('empty');
      renderSlots();
    }
    setDot('ok');
    setStatus('');
    applyPanelSize();
    if (panel.classList.contains('show')) keepPanelInView();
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
    if (cfgMode === 'text' && slotLimit() === 1) {
      // The dropdown and requests use the same slot in single-result mode.
      const selected = currentConfigId || activeConfigId;
      const id = ids.includes(selected) ? selected : ids[0];
      slots = id ? [kept.find((slot) => slot.configId === id) || makeSlot(id)] : [];
      return;
    }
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
    const removed = slotBy(configId);
    /* 删的是正在飞的那条：只中止它，别动其它槽。后台的 abort 支持按 configId 取消，
       单条重试 / 新增配置也走 partial，不能再用「新批次」把整批一起停掉。 */
    if (removed && removed.state === 'busy') {
      resultCache.delete(configId);
      if (port) {
        try { port.postMessage({ type: RTProtocol.MSG.ABORT, configId }); } catch { /* 端口已断 */ }
      }
    }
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

  const allSettled = () => slots.every((s) => s.state !== 'busy');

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
  function renderSlots(onlyDirtyIds, refreshDetails = false) {
    const speakingKey = syncResultSpeech();
    if (!slots.length) return;
    outBox.classList.remove('empty');
    const heightFrom = beginPanelHeightAnim();
    /* 结构是否可以直接复用：条数一致 + 每条的 data-cid 对得上。
       只要有一条对不上（增删 / 换配置）就整块重建 —— 那种情况本来就是新结构。 */
    const kids = outBox.children;
    let reusable = kids.length === slots.length;
    if (reusable) {
      for (let i = 0; i < slots.length; i += 1) {
        if (kids[i].getAttribute('data-cid') !== slots[i].configId) { reusable = false; break; }
      }
    }

    let keepTop = 0;
    if (!reusable) {
      keepTop = outBox.scrollTop;
      /* 整块重建：HTML 由 lib/panel-core.js 生成 —— 和设置页预览同一份。 */
      outBox.innerHTML = RTPanelCore.slotsHtml(slots, { speaking: speakingKey });
    } else {
      for (let i = 0; i < slots.length; i += 1) {
        if (onlyDirtyIds && !onlyDirtyIds.has(slots[i].configId)) continue;
        RTPanelCore.patchSlot(kids[i], slots[i], speakingKey === slots[i].configId);
      }
    }

    syncResultDetails(refreshDetails);
    if (keepTop) outBox.scrollTop = keepTop;
    // 先起高度动画（量的是更新后的自然高度），再让 keepPanelInView 按动画当前高度
    // 贴视口；动画期间 ResizeObserver 会逐帧继续校正底部位置。
    finishPanelHeightAnim(heightFrom);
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
      sl.diagnosticError = null;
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
  let cfgOptionsSignature = '';

  function renderConfigOptions(force = false) {
    // 图片模板可能被清空：此时列表退化为文字配置，模式也必须回到文字，
    // 否则拨下拉会把文字配置 id 写进 state.ocr.imageConfigId 持久化。
    if (cfgMode === 'image' && imageConfigs.length === 0) switchSlotMode('text');
    const imgMode = cfgMode === 'image' && imageConfigs.length > 0;
    const list = imgMode ? imageConfigs : configs;
    const signature = JSON.stringify([
      cfgMode, imgMode,
      list.map((c) => [c.id, c.name]),
      currentConfigId, imageConfigId, activeConfigId,
      prefs.targetLang, prefs.panelSlots, prefs.slotConfigs, prefs.imageSlotConfigs,
      imageConfigs.length,
      slots.map((s) => s.configId)
    ]);
    if (!force && signature === cfgOptionsSignature) return;
    cfgOptionsSignature = signature;

    cfgSelect.innerHTML = '';
    if (!list.length) {
      stopSpeaking();
      if (outBox.querySelector('.rt-slot')) {
        slots = [];
        showNoCachedResult('');
      }
      const o = document.createElement('option');
      o.textContent = T('panel_no_config', '(没有配置)');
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
    const previousSlots = slots;
    initSlots();
    if (activeSpeech && !slotBy(activeSpeech.key)) stopSpeaking();

    if (cfgMode === 'text' && slots.length) {
      if (!slotBy(want)) currentConfigId = want = slots[0].configId;
      if (slotLimit() === 1 && previousSlots.some((slot) => slot.configId !== want)) {
        // Selecting a default in Options should not send the current text again.
        cancelPendingDelta();
        const selectedSlot = slots[0];
        const cached = resultCache.get(want);
        if (selectedSlot.state === 'busy') {
          resetDiag();
          renderSlots();
          setStatus('');
          setDot('on');
        } else if (cached) {
          resetDiag();
          renderSlotResult(want, cached.r, cached.ocr, cached.action, cached.fatal);
        } else {
          showNoCachedResult(want);
        }
      }
    }
    if (outBox.children.length && previousSlots.some((slot) => !list.some((c) => c.id === slot.configId))) {
      renderSlots();
    }
    cfgSelect.value = want;

    // 顶栏现在挤了两个下拉，长名字会被截掉 —— 鼠标停上去给全名。
    // 多条对比时额外说一句「还开着几条」（下拉里只显示当前这条）。
    const cur = list.find((c) => c.id === want);
    const who = cur ? cur.name : '';
    const extra = !imgMode && slots.length > 1
      ? T('panel_compare_note', ' ($1$ 条结果)', [String(slots.length)])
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

  /* 顶栏那个「目标语言」下拉的候选，由后台随 ready 一起发过来
     （content script 不能 import，别在这儿手抄一份 —— 加了语言就对不上了）。 */
  let targetLangs = [];
  let langOptionsSignature = '';

  function renderLangOptions(force = false) {
    const cur = String(prefs.targetLang || 'ZH-HANS');
    /* 候选顺序**和设置页那张语言代码表同源**：都调 RTPanelCore.orderedLangCodes，
       规则只有一处（langOrder 打头 → 未提到的按内置顺序 → 去重）。
       以前面板自己写了一遍，漂移过：设置里排了顺序、面板还是老的。 */
    const base = RTPanelCore.orderedLangCodes(prefs.langOrder, targetLangs);
    /* 当前值不在候选里（手填的代码）就临时补一条顶上 */
    const list = base.includes(cur) ? base : [cur].concat(base);
    const signature = JSON.stringify([list, cur, prefs.targetNames, prefs.targetLang]);
    if (!force && signature === langOptionsSignature) return;
    langOptionsSignature = signature;
    langSelect.innerHTML = '';
    for (const code of list) {
      const o = document.createElement('option');
      o.value = code;
      o.textContent = langDisplayOf(code);
      langSelect.appendChild(o);
    }
    langSelect.value = cur;
    const curName = langDisplayOf(cur);
    langSelect.title = T('panel_lang_with', '目标语言：$1$', [curName]);
  }

  /** 某语言代码在该显示成什么：用户改过的名字优先，其次内置名 */
  function langDisplayOf(code) {
    const names = (prefs.targetNames && typeof prefs.targetNames === 'object') ? prefs.targetNames : {};
    return names[code] || RTPanelCore.langDisplayName(code, T);
  }

  /* ---- 翻译 ---- */

  /* 惰性求值：语言包异步载入，写成顶层常量会把第一次（中文）译文钉死。 */
  function directSrcNote() {
    return T('panel_direct_note', '(这张截图直接发给了模型，没有先做外置 OCR)');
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
    // 新翻译开场：作废还在异步裁图/等截图的旧截图链，避免它迟到后抢占面板。
    shotGen += 1;
    if (window.RT_OPTIONS_PREVIEW) {
      previewShowSample(text || currentText || '', previewOutText, configId || currentConfigId, slots[0] && slots[0].result);
      return;
    }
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

    if (ocr) {
      // 截图 / OCR 流程：保留本次上下文（直传的 dataURL、OCR 元信息），供 ↻ 重试与切配置还原。
      lastOcr = ocr;
    } else {
      // 纯文本翻译（openWith / 文本重试 / 文本切配置）：旧截图上下文（含 dataURL 与锚点）
      // 已被新原文取代，主动释放，避免截图 dataURL 在页面内存里长生命周期驻留（隐私审计 P2 / 09-leaks）。
      releaseLastOcr();
    }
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
    const sourceChanged = key !== cacheKey;
    if (sourceChanged) {
      cacheKey = key;
      resultCache.clear();
    }
    // 状态栏那句随「是不是截图 / 有没有截断」变，先算好再交给公共骨架
    enterBusy(
      T('panel_waiting', '等待结果…'),
      /* 普通翻译不再往底栏写占位：槽位标题已经写着「翻译中…」。截断那条是真警告，
         看图是另一个阶段，两者都留着。 */
      hasImage ? T('panel_looking_at_image', '正在看图…') : (truncated ? T('panel_truncated', '内容过长，已截断到 $1$ 字', [String(limit)]) : ''),
      { statusKind: !hasImage && truncated ? 'warn' : '', keepDetails: !sourceChanged && Boolean(opts?.partial) }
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
       只有「切配置」那条路才该用缓存（老规矩，见 cfgSelect 的 change）。 */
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
      sl.diagnosticError = null;
    }
    if (slots.length > 1) {
      renderSlots();
      if (keepTop) outBox.scrollTop = keepTop;
    }

    const p = ensurePort();
    const sent = postOrFail(p, {
      type: RTProtocol.MSG.TRANSLATE,
      text: payload,
      configIds: targets,
      configId: targets[0],
      // 单条重试 / 临时加一条：只替换这几条，后台别把其它在飞槽一起中止。
      partial: !!(opts && opts.partial),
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
    // 新 OCR 开场同样作废其它在途截图链（本链在调用前已通过代际检查）。
    shotGen += 1;
    mount();
    showPanel(anchor);
    hideTrigger();

    lastAction = 'ocr';
    // 新截图开场：先释放上一张的 dataURL / 锚点，再记本次锚点（重试 OCR 时传入的是同一个）。
    releaseLastOcr();
    lastOcrAnchor = anchor || null;
    currentText = '';
    // 掐掉上一屏排队的流式分片 + 连原文区一起清（OCR 开场没有原文可留）
    enterBusy(T('panel_waiting_ocr', '等待识别…'), statusText, { cancelDelta: true, clearSrc: true });

    /* 打断还在跑的翻译流：后台只在收到新的 translate 时才 abort，识别中的面板会被
       旧翻译的 delta 涂回旧译文、旧 done 还会把忙碌态提前复位成「翻译成功」——
       面板已经切到 OCR 屏了，旧结果谁都不要了，跟 hidePanel 同一个理由。 */
    if (port) {
      try {
        port.postMessage({ type: RTProtocol.MSG.ABORT });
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

  function startOcr(anchor, dataUrl) {
    const status = dataUrl ? T('panel_recognizing', '正在识别截图…') : T('panel_reading_clipboard', '正在读取剪切板…');
    const p = beginOcrPanel(anchor, status);
    postOrFail(p, { type: RTProtocol.MSG.OCR, dataUrl });
  }

  /**
   * 重试「截图那一步就失败」的那一屏（含直传）：要的是**重发刚才那张图**。
   * 图在哪：直传那张 content 自己存着（lastOcr.image，见 translate），本地重发；
   * OCR 用的图（剪切板 / 框选 / 上传）留在后台，发 reuse 让它接着用上一次那张 ——
   * 那时候再去读剪切板就是错的了（用户可能早复制了别的东西）。
   */
  function retryShot() {
    if (lastOcr && lastOcr.direct && lastOcr.image) {
      translate('', '', { direct: true, image: lastOcr.image, bytes: lastOcr.bytes });
      return;
    }
    const p = beginOcrPanel(lastOcrAnchor, T('panel_retrying', '正在重试…'));
    postOrFail(p, { type: RTProtocol.MSG.OCR, reuse: true });
  }
