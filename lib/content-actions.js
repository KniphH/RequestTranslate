/**
 * content 侧 · 面板交互与操作条
 *
 * 面板交互、译文尾部操作条（复制 / 朗读 / 重试）、来自右键菜单的指令。
 *
 * 这条注入在 manifest 里是一个经典脚本数组（lib/i18n.js → lib/ui-icons.generated.js → lib/panel-core.js → lib/content-state.js → lib/content-dom.js → lib/content-panel.js → lib/content-slots.js → lib/content-shot.js → lib/content-actions.js → content.js）。
 * 同一数组里的脚本在同一个 isolated world 里依次执行、共享全局词法作用域，
 * 所以这里**不包 IIFE、不 import**：顶层声明跨文件互相可见。
 *
 * **顶层声明仍然缩进两空格**：不是笔误 —— tools/test-lib.mjs 的 cut() 靠
 * `'\n  function NAME('` 抠源码真跑，缩进一改那 13 处断言当场失效。
 */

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
    pinBtn.setAttribute('aria-label', pinBtn.title);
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
      const prev = document.activeElement;
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.cssText = 'position:fixed;opacity:0;';
      document.body.appendChild(ta);
      ta.select();
      try {
        const copied = document.execCommand('copy');
        if (copied) setStatus(T('panel_copied', '已复制'));
        else setStatus(T('panel_copy_failed', '复制失败'), 'err');
      } catch { setStatus(T('panel_copy_failed', '复制失败'), 'err'); }
      ta.remove();
      try { if (prev && prev.isConnected && typeof prev.focus === 'function') prev.focus({ preventScroll: true }); } catch { /* ignore */ }
    }
  }

  /* ---- 译文尾部的操作条：复制 / 朗读 / 重试（每条结果自己那排） ----
     用事件委托挂在结果区（按钮是渲染出来的，逐个绑定会漏）。 */
  async function onActClick(e) {
    /* 配置名旁边那个 ×：只把这一条从本次显示里去掉（不动设置页那份默认组合）。
       removeSlot 里已经有「至少留一条」的保护。 */
    const del = e.target.closest && e.target.closest('.rt-slot-x');
    if (del) {
      e.preventDefault();
      e.stopPropagation();
      const cidDel = del.getAttribute('data-del');
      if (!cidDel) return;
      if (diagOpen && diagBox.dataset.configId === cidDel) resetDiag();
      removeSlot(cidDel);
      renderConfigOptions();
      cancelPendingDelta();
      renderSlots();

      /* **只剩一条不等于已经翻完**：它可能只是「另一条被删了，这条还在飞」。
         只要还有 busy 槽，就保留当前状态和流式分片，绝不能去翻旧缓存 ——
         缓存里可能是上一轮结果，showNoCachedResult 更会把在途请求清成空闲。 */
      const stillBusy = slots.filter((s) => s.state === 'busy');
      if (stillBusy.length) {
        busy = true;
        /* 底栏不再报条数：还在飞的那几条槽自己就写着「翻译中…」（kniph 2026-12-09）。 */
        setDot('on');
        return;
      }

      /* 没有在途请求时才走「最终结果」那套。单条仍用 renderResult 收口状态栏 / 诊断；
         多条保持块结构，全部落定就汇总。 */
      if (slots.length > 1) {
        if (allSettled()) {
          leaveBusy();
          setDot(slots.some((s) => s.state === 'done') ? 'ok' : 'err');
          setStatus(settledAllFailed() ? settledSummary() : '', settledAllFailed() ? 'err' : '');
        }
      } else {
        const only = slots[0];
        const hit = only && resultCache.get(only.configId);
        if (hit) {
          renderResult(hit.r, hit.ocr, hit.action, hit.fatal);
        } else if (only && only.text) {
          renderResult({ text: only.text }, null, lastAction, false);
        } else {
          showNoCachedResult(only ? only.configId : '');
        }
      }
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
      panel.querySelectorAll('[data-act=detail-one]').forEach((b) => {
        b.setAttribute('aria-expanded', String(diagOpen && b.dataset.cid === cid));
      });
      applyPanelSize();
      keepPanelInView();
      return;
    }
    if (act === 'copy') {
      await copyText(text);
      return;
    }
    if (act === 'speak') {
      toggleSpeak(slot);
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
    translate(currentText, id, lastOcr || undefined, { keepTop: keepScrollRef, partial: true });
  }

  const SPEECH_START_TIMEOUT_MS = 12000;
  let activeSpeech = null;

  function speechService() {
    const synth = window.speechSynthesis;
    return typeof synth?.speak === 'function' && typeof synth.cancel === 'function' &&
      typeof window.SpeechSynthesisUtterance === 'function' ? synth : null;
  }

  function endSpeech(session, cancel = false, redraw = true) {
    if (!session || activeSpeech !== session) return;
    // cancel() can deliver an error event even after a new utterance has been queued.
    activeSpeech = null;
    clearTimeout(session.startTimer);
    if (cancel) {
      try { session.synth.cancel(); } catch { /* The service may already have shut down. */ }
    }
    if (redraw && session.started) renderSlots();
  }

  function stopSpeaking() {
    endSpeech(activeSpeech, true);
  }

  function syncResultSpeech() {
    const session = activeSpeech;
    if (!session) return '';
    const slot = slotBy(session.key);
    if (!slot || cfgMode !== session.mode || slot.text !== session.text ||
        (slot.state !== 'busy' && slot.state !== 'done')) {
      endSpeech(session, true, false);
      return '';
    }
    return session.started ? slot.configId : '';
  }

  function speechErrorMessage(code) {
    switch (code) {
      case 'language-unavailable': return T('panel_tts_language_unavailable', '当前语言的语音不可用');
      case 'voice-unavailable': return T('panel_tts_voice_unavailable', '所选语音不可用');
      case 'synthesis-unavailable': return T('panel_tts_service_unavailable', '语音合成服务不可用');
      case 'synthesis-failed': return T('panel_tts_synthesis_failed', '语音合成失败');
      case 'network': return T('panel_tts_network', '在线语音服务网络异常');
      case 'audio-busy':
      case 'audio-hardware': return T('panel_tts_audio_unavailable', '音频输出不可用');
      case 'not-allowed': return T('panel_tts_not_allowed', '浏览器阻止了朗读');
      case 'text-too-long': return T('panel_tts_text_too_long', '朗读文本过长');
      default: return T('panel_tts_failed', '朗读失败');
    }
  }

  function toggleSpeak(slot) {
    if (!slot) return;
    if (slot.configId === activeSpeech?.key) {
      stopSpeaking();
      return;
    }
    const body = String(slot.text || '').trim();
    if (!body || slot.state === 'fail') return;
    stopSpeaking();
    if (lastStatusI18n?.key.startsWith('panel_tts_')) setStatus('');
    const synth = speechService();
    if (!synth) {
      setStatus(T('panel_tts_unsupported', '此浏览器不支持朗读'), 'err');
      return;
    }

    const tags = speechTagsFor(prefs.targetLang);
    const voices = ensureVoices(synth, true);
    const voice = pickVoice(voices, tags);
    if (!voice && voices?.length) {
      setStatus(T('panel_tts_no_match', '语音列表中没有匹配当前语言的语音'), 'warn');
      return;
    }

    let utterance;
    try {
      utterance = new window.SpeechSynthesisUtterance(body);
    } catch {
      setStatus(speechErrorMessage('synthesis-unavailable'), 'err');
      return;
    }
    // An empty or unreadable list can still have a working browser default for this language.
    utterance.lang = voice ? voice.lang.replace(/_/g, '-') : tags[0];
    if (voice) utterance.voice = voice;
    const session = {
      synth, utterance, key: slot.configId, mode: cfgMode, text: slot.text, started: false, startTimer: 0
    };
    activeSpeech = session;
    utterance.onstart = () => {
      if (activeSpeech !== session) return;
      clearTimeout(session.startTimer);
      session.started = true;
      renderSlots();
    };
    utterance.onend = () => {
      if (activeSpeech !== session) return;
      endSpeech(session);
      if (!session.started) setStatus(T('panel_tts_start_failed', '语音服务未能正常启动'), 'err');
    };
    utterance.onerror = (event) => {
      if (activeSpeech !== session) return;
      endSpeech(session);
      const code = event?.error;
      if (code === 'canceled' || code === 'interrupted') return;
      setStatus(speechErrorMessage(code), 'err');
    };
    // Keep the call in the click handler for browsers that require user activation.
    session.startTimer = setTimeout(() => {
      if (activeSpeech !== session || session.started) return;
      endSpeech(session, true);
      setStatus(T('panel_tts_start_failed', '语音服务未能正常启动'), 'err');
    }, SPEECH_START_TIMEOUT_MS);
    try {
      synth.speak(utterance);
    } catch (error) {
      if (activeSpeech !== session) return;
      endSpeech(session, true);
      const code = error?.name === 'NotAllowedError' ? 'not-allowed'
        : error?.name === 'NotSupportedError' ? 'synthesis-unavailable' : '';
      setStatus(speechErrorMessage(code), 'err');
    }
  }

  /** Map target languages and legacy aliases to preferred speech tags. */
  function speechTagsFor(lang) {
    const raw = String(lang || '').trim().replace(/_/g, '-');
    const s = raw.toLowerCase();
    if (/^(?:zh-)?yue(?:-|$)/.test(s)) return [raw.replace(/^zh-/i, ''), 'yue-HK', 'zh-HK'];
    if (/^(?:zh-(?:hant-)?hk|zh-(?:hant-)?mo)$/.test(s)) return ['yue-' + s.slice(-2).toUpperCase(), raw, 'yue-HK'];
    if (/粤语|粵語|cantonese/.test(s)) return ['yue-HK', 'zh-HK'];
    if (/繁体|繁體|traditional|^zh-(?:tw|hant)$/.test(s)) return ['zh-TW', 'zh-Hant'];
    if (/简体|汉语|^中文|^(?:chs|zh|zh-cn|zh-hans|chinese)$/.test(s) || !s) {
      return ['zh-CN', 'zh-Hans'];
    }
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
    return [raw.replace(/^zh-cmn(?=-|$)/i, 'cmn')];
  }

  /** Prefer exact tags, then compatible dialects and scripts. Break ties in favor of local voices. */
  function pickVoice(voices, tags) {
    if (!voices?.length) return null;
    function parseTag(tag) {
      const normalized = String(tag || '').trim().toLowerCase().replace(/_/g, '-')
        .replace(/^zh-(cmn|yue)(?=-|$)/, '$1');
      try {
        const locale = new Intl.Locale(normalized);
        const { language, region } = locale;
        const script = locale.maximize().script;
        let dialect = language;
        if (language === 'zh') {
          // Some hosts use zh-HK/zh-MO for Cantonese. A bare zh voice is ambiguous.
          if (/^cmn(?:-|$)/.test(normalized)) dialect = 'mandarin';
          else if (region === 'HK' || region === 'MO') dialect = 'yue';
          else dialect = region || locale.script ? 'mandarin' : 'zh';
        }
        return { tag: locale.baseName, dialect, script, region };
      } catch {
        return null;
      }
    }

    const wanted = tags.map(parseTag).filter(Boolean);
    let best = null;
    let bestScore = Infinity;
    for (const voice of voices) {
      const candidate = parseTag(voice.lang);
      if (!candidate) continue;
      const exact = wanted.findIndex((target) => target.tag === candidate.tag && target.dialect === candidate.dialect);
      let score = exact;
      if (exact < 0) {
        const compatible = wanted.filter((target) => target.dialect === candidate.dialect &&
          target.script === candidate.script);
        if (!compatible.length) continue;
        const sameRegion = compatible.some((target) => target.region && target.region === candidate.region);
        score = wanted.length + (sameRegion ? 0 : 1);
      }
      if (score < bestScore || (score === bestScore && voice.localService && !best.localService)) {
        best = voice;
        bestScore = score;
      }
    }
    return best;
  }

  let voiceCatalog = null;
  function ensureVoices(synth, refresh = false) {
    if (!synth) return null;
    if (voiceCatalog?.synth !== synth) {
      voiceCatalog?.synth.removeEventListener?.('voiceschanged', voiceCatalog.read);
      const catalog = { synth, voices: null, read: null };
      catalog.read = () => {
        try { catalog.voices = synth.getVoices?.() ?? null; }
        catch { catalog.voices = null; }
      };
      voiceCatalog = catalog;
      synth.addEventListener?.('voiceschanged', catalog.read);
      refresh = true;
    }
    if (refresh) voiceCatalog.read();
    return voiceCatalog.voices;
  }

  window.addEventListener('pagehide', stopSpeaking);
  // 切到后台标签页/最小化时停止朗读，避免后台继续出声。
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) stopSpeaking();
  });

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
    if (cfgMode === 'image' && imageConfigs.length === 0) {
      // 图片配置已被清空：先退回文字模式，别把文字配置 id 写进图片配置字段。
      renderConfigOptions(true);
      return;
    }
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
    const savedCfg = cfgMode === 'image' ? await saveImageConfigId(v) : true;
    // 过期的回调直接放弃：更新的那次选择已经接管状态与界面，旧回调不能再整份回滚。
    if (mySeq !== cfgSeq) return;
    if (!savedCfg) {
      /* 存档写失败：把刚才那批改动整份退回去，别留下「界面 Y、内存 X」 */
      currentConfigId = snap.currentConfigId;
      imageConfigId = snap.imageConfigId;
      slots = snap.slots;
      renderConfigOptions();
      cfgSelect.value = cfgMode === 'image' ? imageConfigId : currentConfigId;
      setStatus(T('panel_save_failed', '保存设置失败，请重试'), 'err');
      return;
    }
    renderConfigOptions();
    // 翻过的 → 放回上次的结果，一个请求都不发；没翻过的 → 当场用这个配置翻一次
    const hit = resultCache.get(v);
    if (hit) {
      /* 这条还在重试 / 首字还没来时，缓存是上一轮的旧结果：不能把它铺回去冒充完成。
         保持当前槽的 busy / 流式分片，等真正的 done 再更新。 */
      const sl = slotBy(v);
      if (sl && sl.state === 'busy') {
        renderSlots();
        return;
      }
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
         而那些槽根本不在本批里 —— 于是永远停在翻译中（kniph 2026-11-26 报的）。
         后台也按 partial 处理：只中止这条，不碰其它正在飞的槽。 */
      translate(currentText, v, lastOcr || undefined, { only: [v], partial: true });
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
    langSelect.title = T('panel_lang_with', '目标语言：$1$', [RTPanelCore.langDisplayName(v, T)]);
    // 缓存里每一条都是上一门语言的译文，全作废
    resultCache.clear();
    // **必须等写下去再发请求**：后台是从存档里读目标语言来渲染 <{{target}}> 的
    // （loadState 每次都现读），写没落盘就发，这一条会带着上一门语言出去。
    // 真踩过 —— e2e 里「换成英语但请求还是 ZH-HANS」抓到的就是这个。
    const savedLang = await saveSetting('targetLang', v);
    // 过期的回调直接放弃：更新的那次语言选择已经接管状态、缓存与界面。
    if (mySeq !== langSeq) return;
    if (!savedLang) {
      /* 存档写失败：把语言和缓存整份退回去。 */
      prefs.targetLang = langSnap.targetLang;
      resultCache.clear();
      for (const [k2, v2] of langSnap.cache) resultCache.set(k2, v2);
      /* **回滚后同步 DOM**：下拉和标题还停在被作废的值上，
         否则界面显示 Y、内存里是 X（第七版判据 3）。 */
      langSelect.value = langSnap.targetLang;
      langSelect.title = T('panel_lang_with', '目标语言：$1$', [RTPanelCore.langDisplayName(langSnap.targetLang, T)]);
      setStatus(T('panel_save_failed', '保存设置失败，请重试'), 'err');
      return;
    }
    if (currentText || (lastOcr && lastOcr.image)) {
      /* **configId 传空**：多槽对比时要把所有槽都按新语言重翻。传了具体 id 就只有那一条
         会重发，其余槽还挂着上一门语言的译文，底部却报「N 条都拿到了译文」。 */
      translate(currentText, '', lastOcr || undefined);
      return;
    }
      setStatus(T('panel_target_lang', '目标语言：$1$', [v]));
  });

  /* 拖动
     顶栏挤了 5 个控件，能落手的缝隙只剩按钮之间那几像素（kniph 2026-12-09 报的）。
     改成「整条顶栏都是拖动面，位移超过阈值才算拖动」—— 和手机 App 视频缩略图同一套手势：
     按下去不动 = 点击，动了 = 拖动并把这次点击吃掉。

     三处细节都是必需的，少一处就会露馅：
     1. 阈值内不 preventDefault（否则按钮的 click 起不来），也不碰面板位置；
     2. 越过阈值补一条捕获阶段的 click 拦截 —— 「按下→拖动→还在同一个按钮上松手」
        mousedown/mouseup 同源，浏览器照样会补一个 click，光靠 preventDefault 拦不住；
     3. killClick 留到下一次 mousedown 才清，因为拖动后可能根本不发 click
        （松手时指针已经移到别的元素上），提前清掉会让拦截挂在那儿吃掉下一次点击。 */
  (() => {
    const SLOP = 4;
    let pressed = false;
    let dragging = false;
    let killClick = false;
    let sx = 0;
    let sy = 0;
    let px = 0;
    let py = 0;

    const head = panel.querySelector('[data-drag]');
    if (!head) return;

    head.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return;
      pressed = true;
      dragging = false;
      killClick = false;
      sx = e.clientX;
      sy = e.clientY;
      px = parseFloat(panel.style.left) || 0;
      py = parseFloat(panel.style.top) || 0;
    });

    window.addEventListener('mousemove', (e) => {
      if (!pressed) return;
      if (!dragging) {
        if (Math.abs(e.clientX - sx) < SLOP && Math.abs(e.clientY - sy) < SLOP) return;
        dragging = true;
        killClick = true;
        panel.classList.add('rt-dragging');
      }
      e.preventDefault();
      // 和自动定位共用一套夹取：整个面板都得留在视口里，
      // 不能像以前那样允许拖到只剩 80×40 露在外面
      const p = clampPanel(px + e.clientX - sx, py + e.clientY - sy);
      panel.style.left = p.x + 'px';
      panel.style.top = p.y + 'px';
    }, true);

    window.addEventListener('mouseup', () => {
      pressed = false;
      dragging = false;
      panel.classList.remove('rt-dragging');
    }, true);

    window.addEventListener('click', (e) => {
      if (!killClick) return;
      killClick = false;
      e.stopPropagation();
      e.preventDefault();
    }, true);
  })();

  /* ---- 来自右键菜单的指令 ---- */

  chrome.runtime.onMessage.addListener((msg) => {
    if (!msg) return;

    // 用户按了 Ctrl + 加减号：重新补偿，别让面板跟着变大变小
    if (msg.type === RTProtocol.MSG.ZOOM && typeof msg.zoom === 'number') {
      setZoom(msg.zoom);
      return;
    }

    // 全局快捷键（Alt+T，manifest.commands）：选区在页面这边，自己读、自己开面板
    if (msg.type === RTProtocol.MSG.HOTKEY_TRANSLATE) {
      const r = readSelection();
      if (!r) return;
      openWith(r.text, (r.panelRect || (r.anchor && r.anchor.rect)) || null);
      return;
    }

    if (msg.type !== RTProtocol.MSG.TRANSLATE_SELECTION) {
      // 右键菜单里那条「翻译剪切板中的截图」
      if (msg.type === RTProtocol.MSG.OCR_CLIPBOARD) {
        // 快捷键触发时没有右键上下文 —— lastRightClick 是**上次**右键的陈旧位置，
        // 面板杵在那儿很莫名其妙；改贴最近鼠标位置（按快捷键时手就在那儿）。
        // 从 Popup 触发时走默认角落锚点（null），不沿用过期鼠标/右键位置。
        const pt = msg.via === 'hotkey' ? lastMouse : msg.via === 'popup' ? null : lastRightClick;
        startOcr(pt ? pointRect(pt.x, pt.y) : null);
      }
      // 右键菜单里那条「框选截图翻译」：图已经截好了，这里负责框选
      if (msg.type === RTProtocol.MSG.SHOT_TRANSLATE) {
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
