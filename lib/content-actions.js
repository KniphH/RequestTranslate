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
        setStatus(T('panel_translating_n', '翻译中…（$1$ 条）', [String(stillBusy.length)]));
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
    translate(currentText, id, lastOcr || undefined, { keepTop: keepScrollRef, partial: true });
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
