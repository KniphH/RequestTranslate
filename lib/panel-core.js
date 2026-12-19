/**
 * 面板的 DOM 骨架 + 槽位 HTML + 增量更新 —— **网页和设置页预览共用的唯一一份**。
 *
 * 为什么要有这个文件：设置页的「效果预览」以前是在 options.js 里**手抄**了一份
 * 面板 DOM，于是每加一个部件（眼睛图标、诊断按钮、rt-actions 容器）预览就落后一步，
 * 表现为「和网页上不一样」。这份文件用普通脚本写成（挂 window.RTPanelCore），
 * 让 content script（manifest 的 js 数组）和设置页（script 标签）都能加载同一份，
 * 从结构上消灭第二份。
 *
 * content script 不能 import，所以这里**不能是 ES module**（只能是普通脚本、挂全局）。
 *
 * **样式表也归这里了**（2026-11-09 合并）：TRIGGER_CSS 与 PANEL_CSS 曾是两份 ——
 * content.js 里手抄一份、lib/trigger-styles.js / lib/panel-styles.js 里各一份 ESM，
 * 靠 test-lib 的逐字比对断言防漂移。那套做法一直在付成本（改一个样式要同步两处，
 * text-align 就漏过一次）。现在合成一处：CSS 挂 window.RTPanelCore，content script
 * 和 options.js 都从全局取，谁都不用 import —— content script 本来也不能 import。
 *
 * lib/trigger-styles.js 仍保留 TRIGGER_STYLES / SVG_GUARDS 等（设置页要的预设清单），
 * 但**不再导出 CSS** —— 样式表的唯一真相源是这里。
 */
(function () {
  /* **必须是 IIFE 的第一条语句**：以前它排在 function T() 后面，不构成指令序言，
     整个 IIFE 实际跑在非严格模式下（第七版 §3 指出）。 */
  'use strict';
  /* 文案查表。lib/i18n.js 是普通脚本、排在前面加载；万一它没加载（老页面、
     或者用户禁用了），这里回落成中文原文 —— 面板不能因为少一个文件就显示成 key。 */
  function T(key, fallback, params) {
    var api = window.RTI18n;
    if (api && typeof api.t === "function") {
      var got = api.t(key, params);
      if (got && got !== key) return got;
    }
    /* 和 content.js / options.js 的 T() 同一套口径：没装语言包时，兜底文案里的
       $1$ 也要替换，不能把占位符显示给用户。 */
    var text = fallback == null ? '' : String(fallback);
    if (!params || !params.length) return text;
    /* 只有「回落到兜底文案」时才替换；语言包译文里的 $1$ 已由 i18n 处理过。 */
    if (text !== String(fallback ?? '')) return text;
    return text.replace(/\$(\d+)\$?/g, function (m, n) {
      var v = params[Number(n) - 1];
      return v == null ? m : String(v);
    });
  }

  /* ---- 图标：全部从构建生成的 Iconify 静态清单 lib/ui-icons.generated.js 读取 ---- */
  function panelIcon(name, attrs) {
    var map = globalThis.RT_UI_ICONS;
    if (!map || !Object.prototype.hasOwnProperty.call(map, name)) {
      throw new Error('Missing generated UI icon "' + name + '" in RT_UI_ICONS');
    }
    var entry = map[name];
    return "<svg viewBox='" + entry.viewBox + "' aria-hidden='true'" + (attrs ? ' ' + attrs : '') + ">" + entry.body + "</svg>";
  }
  var EYE_SVG = panelIcon('eye', "width='18' height='18'");
  var INFO_SVG = panelIcon('info', "width='18' height='18'");
  var CLOSE_SVG = panelIcon('close', "width='18' height='18'");
  var ACT_COPY_SVG = panelIcon('copy', "width='18' height='18'");
  var ACT_RETRY_SVG = panelIcon('retry', "width='18' height='18'");
  var ACT_PIN_SVG = panelIcon('pin', "width='18' height='18'");
  var ACT_SPEAK_SVG = panelIcon('speak', "width='18' height='18'");
  var ACT_STOP_SVG = panelIcon('stop', "width='18' height='18'");
  var CHECK_SVG = panelIcon('check', "width='16' height='16'");

  /* 语言码 → Intl locale。未传 / 中文（zh、zh-CN、zh-TW…）返回 null，
     走手工 toFixed 路径，保证默认输出与历史口径逐字一致；en / ja 等才交给 Intl。 */
  function intlLocale(lang) {
    if (!lang) return null;
    var s = String(lang).toLowerCase();
    if (s.indexOf('zh') === 0) return null;
    if (s.indexOf('ja') === 0) return 'ja-JP';
    if (s.indexOf('en') === 0) return 'en-US';
    return s;
  }

  /** 字节数 → 人能读的大小。面板、设置页和诊断信息共用这一份。
   *  不传 lang（或中文）时输出与历史逐字一致（0→'0 B'、512→'512 B'、
   *  1024→'1.0 KB'、1048576→'1.0 MB'、负数/非数字→'0 B'）；
   *  传 en/ja 等语言时小数位仍固定 1 位，仅数字分组/小数点交给 Intl。 */
  function formatBytes(n, lang) {
    var b = Math.max(0, Number(n) || 0);
    var locale = intlLocale(lang);
    function scaled(v) {
      if (!locale) return v.toFixed(1);
      try {
        return new Intl.NumberFormat(locale, { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(v);
      } catch (e) {
        return v.toFixed(1);
      }
    }
    if (b < 1024) return b + ' B';
    if (b < 1024 * 1024) return scaled(b / 1024) + ' KB';
    return scaled(b / 1024 / 1024) + ' MB';
  }

  /* 耗时格式化：毫秒 → 秒，固定两位小数 + 空格 + s（历史口径 (v/1000).toFixed(2) + ' s'）。
     非数字（undefined / null / 字符串）返回 '—'，与 content-panel / popup 旧本地实现一致。
     en/ja 用 Intl.NumberFormat 但最小/最大小数位都锁 2，输出与 toFixed(2) 相同；
     中文 / 未传走手工路径，避免某些 locale 用逗号小数点。 */
  function formatDuration(ms, lang) {
    if (typeof ms !== 'number') return '—';
    var secs = ms / 1000;
    var locale = intlLocale(lang);
    if (!locale) return secs.toFixed(2) + ' s';
    try {
      return new Intl.NumberFormat(locale, { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(secs) + ' s';
    } catch (e) {
      return secs.toFixed(2) + ' s';
    }
  }

  function pad2(n) { return String(n).padStart(2, '0'); }

  /* 时间戳格式化（设置页历史记录 / 面板共用，替代 options.js 旧 historyTimeText）：
     · 未传 lang 或中文（zh*）：本地时区 MM-DD HH:mm，两位补零，与旧实现逐字一致；
     · en / ja 等：Intl.DateTimeFormat 本地化（month/day/hour/minute，hour12:false），
       记录年份与当前年份不同时补年份，避免跨年歧义；
     · 日期无效（null / 非法时间）返回空串；Intl 不可用或抛错时回退手工格式。 */
  function formatTimestamp(ts, lang) {
    if (ts == null) return '';
    var d = new Date(ts);
    if (isNaN(d.getTime())) return '';
    var isZh = !lang || String(lang).toLowerCase().indexOf('zh') === 0;
    if (isZh) {
      return pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' +
        pad2(d.getHours()) + ':' + pad2(d.getMinutes());
    }
    var withYear = d.getFullYear() !== new Date().getFullYear();
    var locale = intlLocale(lang) || 'en-US';
    var opts = { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false };
    if (withYear) opts.year = 'numeric';
    try {
      return new Intl.DateTimeFormat(locale, opts).format(d);
    } catch (e) {
      return (withYear ? d.getFullYear() + '-' : '') +
        pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' +
        pad2(d.getHours()) + ':' + pad2(d.getMinutes());
    }
  }

  /** HTML 转义：只包三个字符，和原来 content.js 里那份一致。 */
  function esc(t) {
    /* 单双引号也要转 —— 结果会进 `attr='${esc(x)}'` 这种单引号包裹的属性值 */
    return String(t)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  /**
   * 面板的静态骨架（顶栏 / 正文 / 底栏）。
   * 和 content.js 原来那段 panel.innerHTML 逐字对应 —— 眼睛的 SVG、
   * rt-actions 容器、data-placeholder 及底栏由内容脚本和预览共用。
   */
  function shellHtml() {
    return (
      "<div class='rt-head' data-drag>" +
      "<span class='rt-dot'></span>" +
      "<select class='rt-cfg' title='" + esc(T('panel_cfg_title', '翻译接口')) + "'></select>" +
      "<select class='rt-lang' title='" + esc(T('panel_lang_title', '目标语言')) + "'></select>" +
      "<div class='rt-actions'>" +
      "<button class='rt-btn rt-pin' data-act='pin' title='" + esc(T('panel_pin_title', '固定面板位置')) + "' aria-label='" + esc(T('panel_pin_title', '固定面板位置')) + "'>" + ACT_PIN_SVG + "</button>" +
      "<button class='rt-btn' data-act='src' title='" + esc(T('panel_src_toggle', '显示 / 隐藏原文')) + "' aria-label='" + esc(T('panel_src_toggle', '显示 / 隐藏原文')) + "'>" + EYE_SVG + "</button>" +
      "<button class='rt-btn' data-act='close' title='" + esc(T('panel_close', '关闭 (Esc)')) + "' aria-label='" + esc(T('panel_close', '关闭 (Esc)')) + "'>" + CLOSE_SVG + "</button>" +
      "</div></div>" +
      "<div class='rt-body' tabindex='-1'><div class='rt-src'></div>" +
      "<div class='rt-out empty' data-placeholder='" + esc(T('panel_waiting', '等待结果…')) + "'></div></div>" +
      "<div class='rt-foot' hidden><div class='rt-feedback' hidden><span class='rt-msg' role='status' aria-live='polite'></span></div></div>"
    );
  }

  /**
   * 一条译文尾巴上那排「复制 / 朗读 / 重试」。
   *
   * `speaking` 由调用方传进来（原来是读闭包里的 speakingKey）—— 这是把它抽成
   * 公共函数的唯一代价，换来的是两边共用同一份 HTML。
   */
  function actsHtml(cid, text, speaking, state) {
    var hasText = state !== "fail" && !!(text && String(text).trim());
    var stop = !!speaking;
    return (
      "<div class='rt-acts'>" +
      "<button class='rt-act' data-act='copy' data-cid='" + cid + "'" + (hasText ? '' : ' disabled') + " title='" + esc(T('panel_copy_title', '复制这条译文')) + "' aria-label='" + esc(T('panel_copy_title', '复制这条译文')) + "'>" +
      ACT_COPY_SVG + "</button>" +
      "<button class='rt-act' data-act='speak' data-cid='" + cid + "'" + (hasText ? '' : ' disabled') + " " +
      "data-icon='" + (stop ? 'rt-act-stop' : 'rt-act-speak') + "' " +
      "title='" + esc(T(stop ? 'panel_stop_title' : 'panel_speak_title', stop ? '停止朗读' : '朗读这条译文')) + "' aria-label='" + esc(T(stop ? 'panel_stop_title' : 'panel_speak_title', stop ? '停止朗读' : '朗读这条译文')) + "'>" +
      (stop ? ACT_STOP_SVG : ACT_SPEAK_SVG) +
      "</button>" +
      "<button class='rt-act' data-act='retry-one' data-cid='" + cid + "'" + (state === "busy" ? " disabled" : "") + " title='" + esc(T('panel_retry_title', '只重试这一条')) + "' aria-label='" + esc(T('panel_retry_title', '只重试这一条')) + "'>" +
      ACT_RETRY_SVG + "</button>" +
      "<button class='rt-act rt-detail' data-act='detail-one' data-cid='" + cid + "' aria-expanded='false' aria-controls='rt-diag' title='" + esc(T('panel_more_title', '查看详细信息')) + "' aria-label='" + esc(T('panel_more_title', '查看详细信息')) + "'>" + INFO_SVG + "</button>" +
      "</div>"
    );
  }

  /**
   * 一个槽位块。
   *
   * `s` = { configId, name, state, text, error, statusText }，和 content.js 的槽位对象同形。
   * `opts.allowDel` 决定要不要那个 ×（原逻辑：只有一个槽位时不显示）。
   * `opts.speaking` 同 actsHtml。
   */
  /**
   * 一条结果的状态行 / 正文 / 是否出错。
   *
   * 原来 renderSlots 和 patchSlot 各写了一遍同样的四分支 —— 改一处文案得改两处，
   * 抽 key 的时候正是这种重复最容易漏（漏了就是「首屏英文、更新后变回中文」）。
   */
  function diagnosticText(value) {
    if (typeof value !== "string") return "";
    var text = value.trim();
    return /^(?:undefined|null|nan|\[object Object\])$/i.test(text) ? "" : text;
  }

  function failureSummary(s) {
    var r = s.result || {};
    var message = diagnosticText(r.errorSummary);
    if (message) return message;
    if (Number.isInteger(r.status) && r.status >= 400 && r.status < 600) {
      var reason = diagnosticText(r.statusText);
      return "HTTP " + r.status + (reason && /\p{L}/u.test(reason) && !/^[<\[{]/.test(reason)
        ? " " + reason
        : " - " + T("err_summary_missing_detail", "未获取到具体错误信息"));
    }
    message = diagnosticText(s.result ? r.error : s.error);
    if (message && !/^(?:HTTP\s+[123]\d\d\b|[<{\[])/i.test(message)) return message;
    return T("err_summary_unknown", "翻译请求失败，未获取到具体错误信息。");
  }

  function slotStatus(s) {
    var st = "";
    var body = "";
    var err = false;
    var stErr = false;
    if (s.state === "busy") {
      st = T("panel_status_translating", "翻译中…") + (s.statusText ? " " + s.statusText : "");
      body = s.text || "";
    } else if (s.state === "done") {
      // 超时等带告警的半截译文：正文照常显示，但标题行保留错误，不能伪装成完整成功。
      st = s.error || "";
      stErr = !!s.error;
      body = s.text || "";
    } else if (s.state === "fail") {
      st = T("panel_status_failed", "失败");
      err = true;
      stErr = true;
      body = failureSummary(s);
    } else {
      st = T("panel_status_waiting", "等待…");
    }
    return { st: st, body: body, err: err, stErr: stErr };
  }
  function slotHtml(s, opts) {
    opts = opts || {};
    var got = slotStatus(s);
    var st = got.st;
    var body = got.body;
    var cls = got.err ? ' err' : '';
    var stCls = got.stErr ? ' err' : '';
    var del = '';
    if (opts.allowDel) {
      var delTitle = esc(T('panel_slot_remove', '不再显示这一条 (只影响这次，不改设置里的默认组合)'));
      del = "<button class='rt-slot-x' data-del='" + esc(s.configId) + "' title='" + delTitle + "' aria-label='" + delTitle + "'>×</button>";
    }
    return (
      "<div class='rt-slot' data-state='" + esc(s.state) + "' data-cid='" + esc(s.configId) + "'>" +
      "<div class='rt-slot-h'><span class='rt-slot-name' data-p='name' title='" + esc(s.name) + "'>" + esc(s.name) + "</span>" +
      del +
      "<span class='rt-slot-st" + stCls + "' data-p='st'>" + esc(st) + "</span></div>" +
      "<div class='rt-slot-b" + cls + "' data-p='body'>" + esc(body) + "</div>" +
      actsHtml(esc(s.configId), body, opts.speaking, s.state) +
      "<div class='rt-diag' data-config-id='" + esc(s.configId) + "' hidden></div>" +
      "</div>"
    );
  }

  /**
   * 「写属性 / 写标题」的收口：值没变就一个字节都不碰 DOM。
   *
   * 流式译文每 50ms 就会调一次 patchSlot —— 原来每次都对 copyBtn / retryBtn /
   * detailBtn / delBtn / speakBtn 无条件重设 title 与 aria-label（连带每次重算 T()），
   * 而这些值在一条流的整个生命周期里几乎不变。
   */
  function setAttrIfChanged(node, name, val) {
    if (node.getAttribute(name) !== val) node.setAttribute(name, val);
  }
  function setTitleIfChanged(node, val) {
    if (node.title !== val) node.title = val;
    setAttrIfChanged(node, 'aria-label', val);
  }

  /* 槽内子元素的引用缓存（WeakMap：结构重建 → 新节点 → 自动换新缓存，不会留旧引用）。
     省掉每帧 9 次 querySelector —— 这是每次流式重画都会走的热路径。 */
  var slotElCache = new WeakMap();
  function slotEls(el) {
    var refs = slotElCache.get(el);
    if (!refs) {
      refs = {
        name: el.querySelector('[data-p="name"]'),
        st: el.querySelector('[data-p="st"]'),
        body: el.querySelector('[data-p="body"]'),
        acts: el.querySelector('.rt-acts'),
        del: el.querySelector('.rt-slot-x'),
        copy: null, speak: null, retry: null, detail: null, actsScanned: false
      };
      slotElCache.set(el, refs);
    }
    return refs;
  }
  function slotActs(refs) {
    if (!refs.actsScanned && refs.acts) {
      refs.actsScanned = true;
      refs.copy = refs.acts.querySelector('[data-act="copy"]');
      refs.speak = refs.acts.querySelector('[data-act="speak"]');
      refs.retry = refs.acts.querySelector('[data-act="retry-one"]');
      refs.detail = refs.acts.querySelector('[data-act="detail-one"]');
    }
    return refs;
  }
  function slotDetailButton(el) {
    return slotActs(slotEls(el)).detail || null;
  }

  /**
   * 把一个槽位的新状态**就地**写进已经存在的那份 DOM（增量渲染）。
   *
   * 只碰值不碰结构：文本、状态字、err 类、按钮的 disabled 与朗读图标。
   * 子元素用 data-p 定位而不是类名 —— 那几个类名是拼在模板里的，
   * tools/check-dom.mjs 的正则识别不到，会误报「类没有定义」。
   *
   * 性能：子元素引用走 WeakMap 缓存（省掉每帧 9 次 querySelector）；所有写入先比值，
   * 没变就不碰 DOM。实测（tools/perf-probe.mjs，8000 字 / 500 分片极端档）：
   * 脚本 90→65ms。曾试过把正文改成文本节点 appendData 增量追加 —— 实测更慢
   * （脚本 65→126ms），已回退为 textContent 整块写。
   */
  function patchSlot(el, s, speaking) {
    var got = slotStatus(s);
    if (el.dataset.state !== s.state) el.dataset.state = s.state;
    var st = got.st;
    var body = got.body;
    var err = got.err;
    var stErr = got.stErr;
    var refs = slotEls(el);

    var nameEl = refs.name;
    if (nameEl && nameEl.textContent !== s.name) {
      nameEl.textContent = s.name;
      /* 槽位名超长会被省略号截断，title 给键盘 / 读屏用户看全名。 */
      nameEl.title = s.name;
    }

    var stEl = refs.st;
    if (stEl) {
      if (stEl.textContent !== st) stEl.textContent = st;
      if (stEl.classList.contains('err') !== stErr) stEl.classList.toggle('err', stErr);
    }

    var bodyEl = refs.body;
    if (bodyEl) {
      if (bodyEl.textContent !== body) bodyEl.textContent = body;
      if (bodyEl.classList.contains('err') !== err) bodyEl.classList.toggle('err', err);
    }

    var acts = refs.acts;
    if (!acts) return;
    slotActs(refs);
    var hasText = s.state !== "fail" && !!(body && String(body).trim());
    var stop = !!speaking;
    var copyBtn = refs.copy;
    var speakBtn = refs.speak;
    var retryBtn = refs.retry;
    var detailBtn = refs.detail;
    var delBtn = refs.del;
    if (copyBtn) {
      var copyOff = !hasText;
      if (copyBtn.disabled !== copyOff) copyBtn.disabled = copyOff;
      setTitleIfChanged(copyBtn, T('panel_copy_title', '复制这条译文'));
    }
    if (retryBtn) {
      var retryOff = s.state === 'busy';
      if (retryBtn.disabled !== retryOff) retryBtn.disabled = retryOff;
      setTitleIfChanged(retryBtn, T('panel_retry_title', '只重试这一条'));
    }
    if (detailBtn) {
      setTitleIfChanged(detailBtn, T('panel_more_title', '查看详细信息'));
    }
    if (delBtn) {
      setTitleIfChanged(delBtn, T('panel_slot_remove', '不再显示这一条 (只影响这次，不改设置里的默认组合)'));
    }
    if (speakBtn) {
      var speakOff = !hasText;
      if (speakBtn.disabled !== speakOff) speakBtn.disabled = speakOff;
      var speakTitle = stop ? T('panel_stop_title', '停止朗读') : T('panel_speak_title', '朗读这条译文');
      if (speakBtn.title !== speakTitle) {
        speakBtn.title = speakTitle;
        speakBtn.setAttribute('aria-label', speakTitle);
      } else if (speakBtn.getAttribute('aria-label') !== speakTitle) {
        speakBtn.setAttribute('aria-label', speakTitle);
      }
      var wantSvg = stop ? 'rt-act-stop' : 'rt-act-speak';
      if (speakBtn.getAttribute('data-icon') !== wantSvg) {
        var old = speakBtn.querySelector('svg');
        if (old) old.remove();
        speakBtn.insertAdjacentHTML('afterbegin', stop ? ACT_STOP_SVG : ACT_SPEAK_SVG);
        speakBtn.setAttribute('data-icon', wantSvg);
      }
    }
  }

  /** 结果区的一整批槽位（整块重建时用）。 */
  function slotsHtml(slots, opts) {
    opts = opts || {};
    return slots.map(function (s) {
      return slotHtml(s, { allowDel: slots.length > 1, speaking: opts.speaking === s.configId });
    }).join('');
  }

  /**
   * 把诊断行填进容器 —— 真面板的「⋯」展开区与设置页预览**共用这一份**。
   *
   * `rows` = [{ k, v, err?, warn?, hint? }]，和 content.js 组装出来的那份同形。
   * 只负责画行；moreBtn 的显隐、容器 hidden 那些状态属于各自的逻辑。
   */
  function appendTechText(el, val) {
    var s = String(val == null ? '' : val);
    var re = /([/_:\-\]?&=]+|\.(?=[A-Za-z_$[\]]))/g;
    var last = 0, m;
    while ((m = re.exec(s))) {
      var end = m.index + m[0].length;
      if (end > last) el.appendChild(document.createTextNode(s.slice(last, end)));
      if (end < s.length) el.appendChild(document.createElement('wbr'));
      last = end;
    }
    if (last < s.length) el.appendChild(document.createTextNode(s.slice(last)));
  }

  function renderDiag(el, rows) {
    if (!el) return;
    el.textContent = "";
    for (var i = 0; i < rows.length; i += 1) {
      var r = rows[i];
      var line = document.createElement("div");
      line.className = "d-row";
      var k = document.createElement("span");
      k.className = "d-k";
      /* r.k 直接就是文案（调用方已经决定写什么），但允许它带一个 key ——
         content.js 那边的「错误」「截图直传」这些是 label，走查表才有多语言。 */
      k.textContent = r.kKey ? T(r.kKey, r.k) : r.k;
      /* 诊断键在窄面板里会被省略号截断，title 给键盘 / 读屏用户看全名。 */
      k.title = k.textContent;
      var v = document.createElement("span");
      v.className = "d-v" + (r.err ? " err" : r.warn ? " warn" : "");
      appendTechText(v, r.v);
      line.appendChild(k);
      line.appendChild(v);
      if (r.hint) line.dataset.rtDiagHint = r.hint;
      el.appendChild(line);
    }
  }
  /* ---- 样式表（唯一真相源，见文件头注）----------------------------------- */

  const BRAND_MARK_SVG =
    '<svg viewBox="-1.5 -1.5 21 21" fill="currentColor" stroke="currentColor" stroke-width="1.45" ' +
    'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<path paint-order="stroke" d="M4.4 6.5h7M13.7 6.5l-2.9-1.9v3.8zM13.6 11.5h-7M4.3 11.5l2.9 1.9V9.6z"/>' +
    '</svg>';

  const TRIGGER_ICONS = {
    badge: BRAND_MARK_SVG,
    globe: panelIcon('globe'),
    custom: panelIcon('translate')
  };

  function resolveTriggerAppearance(style, safeSvg, followPalette) {
    const id = Object.hasOwn(TRIGGER_ICONS, style) ? style : 'badge';
    const custom = id === 'custom';
    return {
      id,
      markup: (custom && safeSvg) || TRIGGER_ICONS[id],
      defaultIcon: custom && !safeSvg,
      followsPalette: custom && followPalette === true
    };
  }

  /* 划词按钮的样式。原在 lib/trigger-styles.js 里 export，content.js 手抄一份 */
  const TRIGGER_CSS = `
/* ---- 翻译按钮（划词后出现在选区旁边） ---- */
.rt-trigger {
  position: fixed;
  display: none;
  align-items: center;
  justify-content: center;
  /* 尺寸由 JS 写成变量：网页缩放时跟着 1/zoom 缩，观感保持不变 */
  width: var(--rt-tr-size, 28px);
  height: var(--rt-tr-size, 28px);
  border-radius: var(--rt-tr-radius, 13px);
  font-size: var(--rt-tr-font, 21px);
  cursor: pointer;
  pointer-events: auto;
  user-select: none;
  transition: transform .12s ease;
}
.rt-trigger.show { display: flex; }
.rt-trigger:hover { transform: scale(1.08); }

/* 按钮里的内容：文字或图标，都撑满整个按钮 */
.rt-trigger .rt-ico {
  display: flex; align-items: center; justify-content: center;
  width: 100%; height: 100%; line-height: 1;
}
.rt-trigger .rt-ico svg { width: 100%; height: 100%; display: block; }

/* 内置预设共用主题主色与对应的前景色。 */
.rt-trigger:where(.s-badge, .s-globe) {
  --rt-tr-bg: var(--m3-primary, #65558f);
  --rt-tr-fg: var(--m3-on-primary, #fff);
  background: var(--rt-tr-bg);
  color: var(--rt-tr-fg);
}

/* Logo */
.rt-trigger:where(.s-badge) {
  font: 400 var(--rt-tr-font, 21px)/1 -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif;
  border-radius: 28.5714%;
}

/* 预设二：正圆底 + 线性图标 */
.rt-trigger:where(.s-globe) {
  --rt-tr-bd: var(--m3-outline, #7a757f);
  border: 1px solid var(--rt-tr-bd);
  box-shadow: 0 4px 14px rgba(0, 0, 0, .3);
}
.rt-trigger:where(.s-globe) .rt-ico { padding: 21%; }

/* 预设三：自定义 —— 不给任何底座，整块就是用户那段 SVG 本身
   （想要圆盘 / 方块，自己在 SVG 里画一个）。
   background / border / box-shadow 显式清零而不是「不写」：基础样式将来要是加了底色，
   这一条照样压得住，不用回来补。 */
.rt-trigger:where(.s-custom) {
  --rt-tr-fg: #c084fc;
  background: none;
  border: 0;
  box-shadow: none;
  color: var(--rt-tr-fg);
}
.rt-trigger.light:where(.s-custom) { --rt-tr-fg: #6d28d9; }
.rt-trigger.follows-palette:where(.s-custom) { --rt-tr-fg: var(--m3-primary); }
.rt-trigger:where(.s-custom) .rt-ico { padding: 0; }
.rt-trigger:where(.s-custom.default-icon) {
  background: var(--m3-default-primary);
  color: var(--m3-default-on-primary);
  border-radius: 28.5714%;
}
.rt-trigger.follows-palette:where(.s-custom.default-icon) {
  background: var(--m3-primary);
  color: var(--m3-on-primary);
}
.rt-trigger:where(.s-custom.default-icon) .rt-ico { padding: 16%; }
`;

  /* 结果面板的样式。原在 lib/panel-styles.js 里 export，content.js 手抄一份。
     用了 :host 选择器，所以两边都必须放进 shadow root 里跑。 */
  const PANEL_CSS = `:host, * { box-sizing: border-box; }

/* 字号由设置页控制（运行时往 .rt-panel 上写 --rt-fs），这里只是兜底值 */
:host {
  --rt-fs: 20px;
  --rt-fs-sm: 18.4px;
  --rt-fs-xs: 17px;
  --rt-ls: 0px;
  --rt-lh: 1.6;
}

${TRIGGER_CSS}

.rt-panel {
  /* ---- M3 semantic roles（保留 --rt-* 作为兼容别名） ---- */
  --rt-bg: var(--m3-surface, #141218);
  --rt-bg-head: var(--m3-surface-container, #211f24);
  --rt-bg-sub: var(--m3-surface-container-low, #1d1b20);
  --rt-bg-diag: var(--m3-surface-container-high, #2b292f);
  --rt-border: var(--m3-outline, #948f99);
  --rt-border-soft: var(--m3-outline-variant, #49454e);
  /* 对比槽位之间的分界线：M3 outline 在两种主题下都足够清楚。 */
  --rt-slot-line: var(--m3-outline, #948f99);
  --rt-text: var(--m3-on-surface, #e6e0e9);
  --rt-text-dim: var(--m3-on-surface-variant, #cac4cf);
  --rt-text-out: var(--m3-on-surface, #e6e0e9);
  --rt-text-foot: var(--m3-on-surface-variant, #cac4cf);
  --rt-hover: var(--m3-surface-container-high, #2b292f);
  --rt-accent: var(--m3-primary, #cfbdfe);
  --rt-accent-soft: var(--m3-secondary-container, #4a4458);
  --rt-accent-text: var(--m3-on-secondary-container, #e8def8);
  --rt-placeholder: var(--m3-on-surface-variant, #cac4cf);
  --rt-scroll: var(--m3-outline, #948f99);
  --rt-shadow: 0 18px 50px rgba(0, 0, 0, .35);

  position: fixed;
  display: none;
  flex-direction: column;
  /* 320px 窄视口下也不许横向溢出：JS 内联 width（默认 320）会被这条上限钳住，
     定位逻辑 keepPanelInView 再把它拉回视口内。桌面视口（≥344px）不受影响。 */
  max-width: calc(100vw - 24px);
  background: var(--rt-bg);
  border: 1px solid var(--rt-border);
  border-radius: 12px;
  box-shadow: var(--rt-shadow);
  /* 日文系统上没有微软雅黑时，回退到 Yu Gothic UI / Meiryo；
     日文界面的优先字体由文末 .rt-panel:lang(ja) 规则提前。 */
  font-family: -apple-system, "Segoe UI", "Microsoft YaHei", "Yu Gothic UI", "Meiryo", sans-serif;
  font-size: var(--rt-fs);
  font-weight: var(--rt-fw, 400);
  line-height: 1.7;
  color: var(--rt-text);
  /* 反向补偿页面缩放：网页放大 150% 时面板按 1/1.5 缩回来，看上去尺寸不变 */
  transform: scale(var(--rt-zs, 1));
  transform-origin: top left;
  overflow: hidden;
  pointer-events: auto;
  user-select: text;

  /* text-align 也是**继承属性**，一样能穿过 shadow DOM —— 和上面 scrollbar-color
     那个坑同源。宿主页是居中排版（博客正文、漫画站、某些 CMS 的容器）时，
     面板里的原文区和译文会一起被居中，看起来像我们自己的排版坏了。
     显式写回 start 把继承掐断：面板自己说了算，永远左对齐。 */
  text-align: start;
}
.rt-panel.show { display: flex; }

/* ---- 亮色 ---- */
.rt-panel.light { --rt-shadow: 0 16px 44px rgba(20, 20, 43, .18); }

/* 设了固定高度时，正文区自己撑满剩余空间 */
.rt-panel.fixed-h .rt-body { flex: 1 1 auto; min-height: 0; }
/* 高度过渡期间面板外框是人为压小的，正文区不能跟着 flex 收缩，否则内部
   .rt-out 会短暂判定成溢出而闪出滚动条；是否滚动只由它自己的 max-height 决定。 */
.rt-panel.rt-height-anim .rt-body { flex-shrink: 0; }
.rt-panel.rt-height-anim .rt-diag { flex-shrink: 0; }

/* 顶栏：所有间距都按字号走（em），保证任何字号下都只是「包住控件」而已 */
:where(.rt-head, .rt-foot, .rt-slot-h, .rt-acts, .rt-diag) { font-weight: 400; }

.rt-head {
  flex: none;
  display: flex;
  align-items: center;
  gap: .3em;
  padding: .14em .4em;
  background: var(--rt-bg-head);
  border-bottom: 1px solid var(--rt-border-soft);
  cursor: move;
  /* 顶栏恒为一行：子元素再长也不许把它撑高（配置名那条详见 .rt-cfg） */
  flex-wrap: nowrap;
  min-height: 0;
  /* 整条顶栏都是拖动面，按住按钮划一下就开始拖 —— 不掐掉选择，
     拖动时会把配置名和语言名一起刷成蓝色选中态。 */
  user-select: none;
  -webkit-user-select: none;
}

/* 拖动中：指针可能正压在按钮上，那些小手的 cursor 会跟「正在拖」打架 */
.rt-panel.rt-dragging .rt-head,
.rt-panel.rt-dragging .rt-head * { cursor: grabbing !important; }

/* 顶栏那盏状态灯：透明 = 还没动静，紫 = 正在翻译，绿 = 成功，红 = 失败。
   三个「亮」的状态都带一点辉光 —— 不发光的话小圆点跟背景糊在一起，看不出是灯。 */
.rt-dot {
  width: .45em; height: .45em; border-radius: 50%;
  background: transparent; flex: none;
  transition: background .2s, box-shadow .2s;
}
.rt-dot.on { background: var(--rt-accent); box-shadow: 0 0 .4em var(--rt-accent); }
.rt-dot.ok { background: #22c55e; box-shadow: 0 0 .4em rgba(34, 197, 94, .65); }
.rt-dot.err { background: #ef4444; box-shadow: 0 0 .4em rgba(239, 68, 68, .6); }

/* 顶栏两个下拉（翻译接口 / 目标语言）共用一套外观 —— 多了一个控件，
   面板的样子不该跟着变。宽度分配不同：接口那条吃掉剩下的空间，
   语言那条按内容定长（语言名最长四个字，别去跟接口抢地方）。 */
.rt-cfg, .rt-lang {
  appearance: none;
  background: var(--rt-bg);
  color: var(--rt-text);
  border: 1px solid var(--rt-border);
  border-radius: .3em;
  padding: .1em .4em;
  font: inherit;
  font-size: var(--rt-fs-sm);
  line-height: 1.35;
  cursor: pointer;
  outline: none;
}
/* 配置名可能很长（"OpenAI-compatible (vision)"、"bilibili (free)" 之类），
   <select> 默认**不会截断**——内容一多就把顶栏撑成两行，整个面板跟着往下掉
   （kniph 2026-11-12 报的）。三件套一起上才管用：
     white-space: nowrap  —— 不许换行
     overflow: hidden      —— 溢出裁掉
     text-overflow: ellipsis —— 裁的地方给省略号
   另外下拉框的高度由 line-height 定死，避免不同浏览器把它撑高。 */
.rt-cfg {
  flex: 1 1 auto; min-width: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  /* 字号跟正文走，不用 --rt-fs-sm —— 那个值 (1.15×正文) 会让这个框比旁边的
     眼睛 / 关闭按钮高出一圈，看起来上下都是空的（kniph 2026-11-12 报的「上边距大」）。
     高度用 line-height + padding 精确压到和 .rt-btn 一样高。 */
  font-size: var(--rt-fs);
  line-height: 1.25;
  padding: .1em .4em;
}
.rt-lang {
  flex: 0 1 auto; min-width: 4.6em; max-width: 5.6em;
  white-space: nowrap;
  font-size: var(--rt-fs);
  line-height: 1.25;
  padding: .1em .4em;
}
.rt-cfg:hover, .rt-lang:hover { border-color: var(--rt-accent); }
.rt-cfg option, .rt-lang option { background: var(--rt-bg-head); color: var(--rt-text); }

.rt-actions { display: flex; gap: .1em; flex: none; }

.rt-btn {
  width: 1.5em; height: 1.5em;
  display: flex; align-items: center; justify-content: center;
  background: transparent;
  border: none;
  border-radius: .3em;
  color: var(--rt-text-foot);
  font-size: 1em;
  line-height: 1;
  cursor: pointer;
  padding: 0;
}
.rt-btn:hover { background: var(--rt-hover); color: var(--rt-text); }
.rt-btn:disabled { opacity: .35; cursor: default; }
.rt-btn.on { color: var(--rt-accent-text); background: var(--rt-accent-soft); }
.rt-btn svg { display: block; width: 1em; height: 1em; }

.rt-body { display: flex; flex-direction: column; flex: 0 1 auto; min-height: 0; overflow: hidden; }

.rt-src {
  flex: 0 2 auto;
  min-height: min(2.2em, calc(12vh * var(--rt-zoom, 1)));
  padding-block: 10px;
  padding-inline: 16px calc(16px - 8px);
  scrollbar-gutter: stable;
  font-size: var(--rt-fs-sm);
  line-height: var(--rt-lh, 1.6);
  letter-spacing: var(--rt-ls, 0px);
  color: var(--rt-text-dim);
  background: transparent;
  border-bottom: 1px solid var(--rt-border-soft);
  max-height: calc(var(--rt-src-max-h, 33vh) * var(--rt-zoom, 1));
  overflow-y: auto;
  overflow-x: hidden;
  white-space: pre-wrap;
  word-break: break-word;
}
.rt-panel.no-src-max-h .rt-src { max-height: none; }
/* 图片预览与文本原文共享最大高度及纵向滚动：按可用宽度等比例适配、不挤压纵横比。 */
.rt-src.has-img {
  flex: 0 2 auto;
  display: block;
  text-align: center;
  scrollbar-gutter: auto;
  padding: 10px 16px;
}
.rt-src.hidden, .rt-src.has-img.hidden { display: none; }
.rt-src .rt-srcimg {
  display: block;
  width: auto;
  height: auto;
  max-width: 100%;
  max-height: none;
  margin: 0 auto;
  border-radius: 8px;
  /* 截的图常常是浅色底，暗色主题下贴出来要有个底衬才看得清边界 */
  background: #fff;
  box-shadow: 0 0 0 1px var(--rt-border-soft);
}

.rt-out {
  flex: 0 1 auto;
  padding: 10px 0 6px;
  scrollbar-gutter: stable;
  min-height: 0;
  /* 自适应时的上限 = 设置里那条「结果区最大高度」（vh），默认 50。
     单位是 vh 而不是 px：这条上限的用意是「别顶出视口」，跟着窗口走才对。
     下面这个是「页面 CSS 像素」的 vh，被反向缩放再缩一次，所以要乘回来。 */
  max-height: calc(var(--rt-max-h, 50vh) * var(--rt-zoom, 1));
  overflow-y: auto;
  overflow-x: hidden;
  white-space: pre-wrap;
  word-break: break-word;
  font-size: calc(var(--rt-fs) * 1.04);
  line-height: var(--rt-lh, 1.6);
  letter-spacing: var(--rt-ls, 0px);
  color: var(--rt-text-out);
}
/* 设置成 0（不限）时显式关掉，而不是把变量设成 none —— calc(none * 1) 是无效值，
   会让整条 max-height 失效，行为不好预期。 */
.rt-panel.no-max-h .rt-out { max-height: none; }
.rt-panel:not(.fixed-h):has(.rt-src:not(.hidden)) .rt-out:not(.empty) {
  min-height: min(3em, calc(16vh * var(--rt-zoom, 1)));
}
.rt-out.empty { min-height: min(3em, calc(16vh * var(--rt-zoom, 1))); }
.rt-out.empty::before {
  display: block;
  padding: 0 8px 0 16px;
  content: attr(data-placeholder);
  color: var(--rt-placeholder);
  font-weight: 400;
}

.rt-foot {
  flex: none;
  display: flex;
  align-items: center;
  gap: .4em;
  padding: .12em .5em;
  border-top: 1px solid var(--rt-border-soft);
  background: var(--rt-bg-sub);
  font-size: var(--rt-fs-xs);
  line-height: 1.4;
  color: var(--rt-text-foot);
}
.rt-foot .rt-msg { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.rt-foot .rt-msg.err { color: #dc2626; }
.rt-foot .rt-msg.warn { color: #92400e; }
.rt-panel:not(.light) .rt-foot .rt-msg.err { color: #f87171; }
.rt-panel:not(.light) .rt-foot .rt-msg.warn { color: #fbbf24; }

.rt-diag {
  border-top: 1px solid var(--rt-border-soft);
  background: var(--m3-surface-container, var(--rt-bg-diag));
  /* 诊断和正文对齐，共用结果区的滚动条槽。 */
  padding-block: 10px;
  padding-inline: 16px calc(16px - 8px);
  font-family: -apple-system, "Segoe UI", "Microsoft YaHei", "Yu Gothic UI", "Meiryo", sans-serif;
  font-size: calc(var(--rt-fs) * 0.78);
  line-height: 1.65;
  color: var(--rt-text-dim);
  white-space: normal;
  display: grid;
  grid-template-columns: minmax(0, auto) minmax(0, 1fr);
  align-content: start;
  gap: 3px 10px;
}
.rt-diag[hidden] { display: none; }
.rt-diag:not([hidden]) { animation: rt-diag-in .14s cubic-bezier(.2,0,0,1); }
.rt-diag .d-row { display: grid; grid-template-columns: subgrid; grid-column: 1 / -1; align-items: baseline; }
.rt-diag .d-row + .d-row { margin-top: 0; }
.rt-diag .d-k { min-width: 0; max-width: 8.5em; color: var(--rt-placeholder); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.rt-diag .d-v { min-width: 0; font-family: ui-monospace, Consolas, "Cascadia Mono", monospace; color: var(--rt-text); word-break: normal; overflow-wrap: anywhere; }
.rt-diag .d-v.warn { color: #92400e; }
.rt-diag .d-v.err { color: #dc2626; }
.rt-panel:not(.light) .rt-diag .d-v.warn { color: #fbbf24; }
.rt-panel:not(.light) .rt-diag .d-v.err { color: #f87171; }

/* 滚动条必须自己说了算。网页上继承下来的 scrollbar-color **能穿过 shadow DOM**
   （它是继承属性，普通选择器挡不住），而只要它算出来不是 auto，浏览器就把下面
   那套 ::-webkit-scrollbar 整段忽略 —— 面板里于是冒出一条网页配色的滚动条
   （实测某站是浅蓝滑块 + 白轨道，杵在纯黑面板上格外扎眼）。
   显式写回 auto 把继承掐断，自绘的 8px 灰滑块才生效；scrollbar-width 得一起
   写回 —— 它俩是「任一非 auto 就废掉 ::-webkit-scrollbar」的同一对开关。 */
.rt-out, .rt-src { scrollbar-color: auto; scrollbar-width: auto; }

.rt-out::-webkit-scrollbar, .rt-src::-webkit-scrollbar { width: 8px; }

/* 火狐没有 ::-webkit-scrollbar —— 上面那套它整段不认，只剩 scrollbar-width: auto
   的默认宽条（实测约 17px，比 Chromium 那根 8px 粗一倍多）。
   @supports 用 -moz-appearance 圈出「只在火狐命中」，给同等宽度与配色；
   track 写 transparent，让面板底色透出来，视觉上和 Chromium 的自绘条一致。 */
@supports (-moz-appearance: none) {
  .rt-out, .rt-src {
    scrollbar-width: thin;
    scrollbar-color: var(--rt-scroll) transparent;
  }
}

/* ---- 对比槽位：结果区里一条一块（只在 ≥2 条时出现；1 条时和以前一模一样） ---- */
/* 上下各留一点：多条对比时槽位之间要有呼吸，否则译文贴着分界线。
   但下边距比上边距小 —— 操作条（复制/朗读/重试）本身就在底部，再垫一层会显得
   「按钮下面空一块」（kniph 两次报「下边距还是大」）。 */
/* 上不留白（上面 .rt-out 已经有了），下只留 0——操作条自己就是底边。 */
.rt-slot { padding: 0; }
.rt-slot-h {
  display: flex; align-items: center; gap: .4em;
  font-size: .72em; color: var(--rt-text-dim);
  margin-bottom: .1em;
}
.rt-slot-name { color: var(--rt-text); }
/* 配置名旁边的 ×（只在多条时出现）：平时压得很淡，鼠标进这一块才亮 ——
   免得一屏都是叉号显得吵（kniph 2026-10-17）。 */
.rt-slot-x {
  flex: none;
  display: flex; align-items: center; justify-content: center;
  width: 1.1em; height: 1.1em;
  padding: 0; margin-inline-start: .1em;
  background: none; border: none; border-radius: .2em;
  font: inherit; font-size: 1.05em; line-height: 1;
  color: var(--rt-text-foot);
  cursor: pointer;
  opacity: .45;
  transition: opacity .13s, background .13s, color .13s;
}
.rt-slot:hover .rt-slot-x { opacity: 1; }
.rt-slot-x:hover { background: var(--rt-hover); color: #ef4444; }
.rt-slot-st { margin-inline-start: auto; }
.rt-slot-st.err { color: #ef4444; }
.rt-slot-b { white-space: pre-wrap; word-break: normal; overflow-wrap: anywhere; }

/* ---- 译文尾部的操作条（复制 / 朗读 / 重试）----
   kniph 2026-10-17：重试从顶栏搬下来（顶栏那个只管主配置，多条对比时
   「只重试最上面那条」很别扭）；朗读一并放这儿。每条结果自己带一排。 */
.rt-acts {
  display: flex; align-items: center; gap: .1em;
  /* 上下边距一律 0，行高由 .rt-act 自己撑 —— 这排是译文的附属物，
     有任何一截留白都会让每条结果看起来分成两段（kniph 两次报「边距大」）。 */
  margin: 0;
  /* 字号**显式钉死**：这个容器在 .rt-out 里，继承下来的是 1.04 × 正文字号
     （16.64px），按钮跟着变高、整排往下多占一截。 */
  font-size: calc(var(--rt-fs) * .8);
  line-height: 1;
  opacity: .55;
  transition: opacity .13s;
}
.rt-slot:hover .rt-acts,
.rt-acts:hover { opacity: 1; }
.rt-act {
  display: flex; align-items: center; gap: .22em;
  background: none; border: none;
  padding: 0 .3em;
  border-radius: .25em;
  font: inherit;
  font-size: .74em;
  line-height: 1.25;
  color: var(--rt-text-foot);
  cursor: pointer;
}
.rt-act:hover { background: var(--rt-hover); color: var(--rt-text); }
.rt-act svg { display: block; width: 1.05em; height: 1.05em; }
.rt-act[disabled] { opacity: .4; cursor: default; }
.rt-act[disabled]:hover { background: none; color: var(--rt-text-foot); }

/* 图钉：钉住时描边点亮，和状态灯一个色系 —— 一眼能看出「现在是固定状态」。
   钉住后面板不再跟着选区跑，用户可以放着慢慢看 / 对照原文。 */
.rt-pin.on {
  color: var(--rt-accent);
  background: var(--rt-accent-soft);
}
.rt-slot-b.err {
  color: #ef4444; font-size: .82em;
  display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2;
  overflow: hidden; white-space: normal;
}

/* Compact M3-unified result panel, shared with the settings preview. */
.rt-panel { --rt-border: var(--m3-outline-variant, #49454e); border-radius: 14px; border: 1px solid var(--rt-border-soft); box-shadow: 0 12px 32px rgba(0,0,0,.32); }
.rt-panel.light { box-shadow: 0 10px 28px rgba(20, 20, 43, .14); }
.rt-head { gap: 3px; padding: 8px 5px 6px; background: transparent; border: 0; }
.rt-head.compact-wrap { flex-wrap: wrap; row-gap: 4px; }
.rt-head.compact-wrap .rt-select-config { min-width: 68px; }
.rt-head.compact-wrap .rt-actions { margin-inline-start: auto; }
.rt-dot { display: none; }
.rt-actions { gap: 2px; flex: none; display: flex; align-items: center; }
.rt-btn, .rt-act {
  width: 32px; height: 32px; padding: 0;
  display: inline-flex; align-items: center; justify-content: center; flex: none;
  border: 0; border-radius: 50%; background: transparent; color: var(--rt-text-dim);
  cursor: pointer; font-size: 1em; line-height: 1;
  transition: background-color .14s ease, color .14s ease, transform .1s ease;
}
.rt-btn svg, .rt-act svg { width: 18px; height: 18px; display: block; fill: currentColor; stroke: none; }
.rt-btn:hover, .rt-act:hover { background: color-mix(in srgb, var(--rt-text) 8%, transparent); color: var(--rt-text); }
.rt-btn:active, .rt-act:active { background: color-mix(in srgb, var(--rt-text) 14%, transparent); transform: scale(.92); }
.rt-btn:disabled, .rt-act:disabled { opacity: .38; cursor: default; transform: none; pointer-events: none; }
.rt-btn.on, .rt-pin.on, .rt-act.rt-detail[aria-expanded=true] { background: var(--rt-accent-soft); color: var(--rt-accent-text); }
.rt-act.rt-detail.warn { color: #92400e; }
.rt-panel:not(.light) .rt-act.rt-detail.warn { color: #fbbf24; }
.rt-slot[data-state=fail] .rt-act.rt-detail { color: var(--m3-error); }
.rt-slot[data-state=fail] .rt-act.rt-detail[aria-expanded=true] {
  background: var(--m3-error-container); color: var(--m3-on-error-container);
}
.rt-btn:focus-visible, .rt-act:focus-visible, .rt-slot-x:focus-visible, .rt-cfg:focus-visible, .rt-lang:focus-visible { outline: 2px solid var(--rt-accent); outline-offset: 1px; }
.rt-panel.fixed-h .rt-src { flex: 0 0 auto; max-height: 45%; min-height: 0; }
.rt-panel.fixed-h .rt-out, .rt-panel.fixed-h .rt-out:not(.empty) { flex: 1 1 auto; max-height: none; min-height: 0; }
.rt-slot + .rt-slot { margin-top: 8px; }
.rt-slot + .rt-slot::before { content: ''; display: block; height: 1px; background: var(--rt-border-soft); margin-bottom: 10px; }
.rt-slot-h { min-width: 0; margin-bottom: .25em; }
.rt-slot-h, .rt-slot-b { padding-inline: 16px 8px; }
.rt-slot-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.rt-slot-st { flex: none; }
.rt-slot-st:empty { display: none; }
.rt-slot[data-state='busy'] .rt-slot-st::before {
  content: ''; display: inline-block; width: 10px; height: 10px; margin-inline-end: 5px;
  vertical-align: -1px; border: 1.8px solid currentColor; border-top-color: transparent;
  border-radius: 50%; animation: rt-spin .75s linear infinite;
}
.rt-acts { opacity: 1; gap: 2px; margin-top: .35em; padding-inline: 9px 1px; font-size: var(--rt-fs); }
.rt-detail { margin-inline-start: auto; }
/* 尺寸跟着字号走（原来写死 22px）：它比文字行盒（1.6 × 字号）高一点点，
   flex 行高取子项最大值 —— 有 × 时整行被顶到 22px、删到只剩一条时缩回 19px，
   行距会跳（kniph 2026-12-09 报的）。1.45em × 自身 1.05em 字号 = 1.52 × 行字号 < 1.6；
   点击区由 ::after 撑到 22px，视觉与热区都不缩。 */
.rt-slot-x { opacity: .85; position: relative; width: 1.45em; height: 1.45em; border-radius: 50%; }
.rt-slot-x::after { content: ''; position: absolute; inset: -3px; border-radius: 50%; }
.rt-slot-x:hover { background: color-mix(in srgb, #ef4444 12%, transparent); color: #ef4444; }
.rt-foot { display: block; padding: 4px 16px 8px; border: 0; background: transparent; color: var(--rt-text-dim); }
.rt-foot[hidden] { display: none; }
.rt-feedback { padding: 0; font-size: var(--rt-fs-xs); }
.rt-feedback[hidden] { display: none; }

.rt-diag { border-color: var(--rt-border-soft); }
.rt-slot-st.err, .rt-slot-b.err, .rt-foot .rt-msg.err, .rt-diag .d-v.err { color: var(--m3-error, #ba1a1a); }
.rt-panel:not(.light) .rt-foot .rt-msg.err, .rt-panel:not(.light) .rt-diag .d-v.err { color: var(--m3-error, #ffb4ab); }
@keyframes rt-menu-in { from { opacity: 0; transform: translateY(-4px) scale(.97); } to { opacity: 1; transform: none; } }
@keyframes rt-diag-in { from { opacity: 0; } to { opacity: 1; } }
@keyframes rt-spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) {
  /* 不要用 !important：用户自定义面板 CSS 常用 #rt-panel .rt-acts 等 ID 选择器覆盖
     过渡/悬停效果，!important 会压过用户样式（2026-12 回归）。这里只做低优先级默认降级，
     用户显式 CSS 仍可覆盖。.rt-trigger 不在此列：悬停 scale(1.08) 是核心反馈，必须保留。 */
  .rt-acts, .rt-slot-x, .rt-btn, .rt-act, .rt-select-button, .rt-select-button svg,
  .rt-select-option, .rt-tooltip, .rt-dot { transition: none; }
  .rt-btn:active, .rt-act:active, .rt-slot-x:hover { transform: none; }
  .rt-select-menu:not([hidden]), .rt-diag:not([hidden]), .rt-slot[data-state='busy'] .rt-slot-st::before { animation: none; }
}

/* 日文界面优先使用 Windows 自带的 Yu Gothic UI / Meiryo，避免中文回退字体的日式字形。
   面板 lang 由 content 侧按当前语言包写到 .rt-panel 上；下拉菜单与气泡挂在 shadow root
   下、是 .rt-panel 的兄弟节点，用 ~ 一并覆盖（它们自带显式 font 简写，不继承面板字体）。 */
.rt-panel:lang(ja),
.rt-panel:lang(ja) .rt-diag,
.rt-panel:lang(ja) .rt-select-button,
.rt-panel:lang(ja) ~ .rt-select-menu,
.rt-panel:lang(ja) ~ .rt-tooltip {
  font-family: -apple-system, "Segoe UI", "Yu Gothic UI", "Meiryo", "Microsoft YaHei", sans-serif;
}

/* The option list and tooltips live outside the clipped panel, inside the same shadow root. */
.rt-native-select { display: none !important; }
.rt-select { min-width: 0; }
.rt-select-config { flex: 1 1 auto; }
.rt-select-language { flex: 0 1 auto; }
.rt-select-button {
  display: flex; align-items: center; gap: 2px; width: 100%; max-width: none; height: 34px; min-width: 0;
  padding-block: 0; padding-inline-start: 7px; padding-inline-end: 3px;
  border: 1px solid var(--rt-border); border-radius: 8px;
  background: var(--rt-bg); color: var(--rt-text); font: 13.5px/20px "Segoe UI","Microsoft YaHei","Yu Gothic UI","Meiryo",sans-serif;
  cursor: pointer; caret-color: transparent; user-select: none;
  transition: border-color .14s ease, box-shadow .14s ease, background-color .14s ease;
}
/* text-align 用 start 而不是物理 left：RTL 面板里按钮文字贴 inline-start（右侧），
   省略号自然落在 inline-end（左侧）；LTR 下 start 就是 left，外观不变。 */
.rt-select-value { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; text-align: start; }
.rt-select-button svg { width: 16px; height: 16px; flex: none; fill: currentColor; stroke: none; color: var(--rt-text-dim); transition: transform .18s cubic-bezier(.2,0,0,1), color .14s ease; }
.rt-select-button:hover { border-color: var(--rt-text); background: color-mix(in srgb, var(--rt-text) 4%, var(--rt-bg)); }
.rt-select-button:active { background: color-mix(in srgb, var(--rt-text) 8%, var(--rt-bg)); }
.rt-select-button[aria-expanded=true] { border-color: var(--rt-accent); box-shadow: inset 0 0 0 1px var(--rt-accent); }
.rt-select-button[aria-expanded=true] svg { transform: rotate(180deg); color: var(--rt-accent); }
.rt-select-button:disabled { opacity: .38; cursor: default; pointer-events: none; }
.rt-select-button:focus-visible, .rt-select-option:focus-visible { outline: 2px solid var(--rt-accent); outline-offset: -2px; }
.rt-select-menu {
  position: fixed; z-index: 2147483647; overflow: auto;
  scrollbar-color: var(--m3-outline,#948f99) var(--m3-surface-container-high,#2b292f); scrollbar-width: thin;
  pointer-events: auto; padding: 4px 0; border: 1px solid var(--m3-outline-variant,#49454e); border-radius: 8px;
  background: var(--m3-surface-container-high,#2b292f);
  --rt-text: var(--m3-on-surface,#e6e0e9); --rt-hover: var(--m3-surface-container,#211f24);
  --rt-accent: var(--m3-primary,#cfbdfe); --rt-accent-soft: var(--m3-secondary-container,#4a4458);
  --rt-accent-text: var(--m3-on-secondary-container,#e8def8);
  box-shadow: 0 6px 20px rgba(0,0,0,.28); font: 13.5px/20px "Segoe UI","Microsoft YaHei","Yu Gothic UI","Meiryo",sans-serif;
}
.rt-select-menu:not([hidden]) { animation: rt-menu-in .14s cubic-bezier(.2,0,0,1); }
.rt-select-menu::-webkit-scrollbar { width: 8px; height: 8px; }
.rt-select-menu::-webkit-scrollbar-track { background: var(--m3-surface-container-high,#2b292f); }
.rt-select-menu::-webkit-scrollbar-thumb { background: var(--m3-outline,#948f99); border-radius: 4px; }
.rt-select-menu[hidden] { display: none; }
.rt-select-option {
  display: block; position: relative; width: 100%; min-height: 32px;
  /* inline-start 侧 30px 留给 .rt-select-check（inset-inline-start:8px，随方向翻转），
     inline-end 侧 10px；text-align 也用 start，RTL 下勾选在右、文字右对齐，互不重叠。 */
  padding-block: 6px; padding-inline-start: 30px; padding-inline-end: 10px;
  border: 0; border-radius: 0;
  text-align: start; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  background: transparent; color: var(--rt-text); font: inherit; cursor: pointer;
  transition: background-color .12s ease, color .12s ease;
}
.rt-select-check {
  position: absolute; inset-inline-start: 8px; top: 50%; transform: translateY(-50%);
  width: 16px; height: 16px; display: inline-flex; align-items: center; justify-content: center;
  visibility: hidden; pointer-events: none;
}
.rt-select-check svg { width: 16px; height: 16px; display: block; fill: currentColor; stroke: none; }
.rt-select-option:hover, .rt-select-option:focus-visible { background: color-mix(in srgb, var(--rt-text) 8%, transparent); }
.rt-select-option:active { background: color-mix(in srgb, var(--rt-text) 12%, transparent); }
.rt-select-option[aria-selected=true] { background: var(--rt-accent-soft); color: var(--rt-accent-text); }
.rt-select-option[aria-selected=true]:hover { background: color-mix(in srgb, var(--rt-accent-text) 8%, var(--rt-accent-soft)); }
.rt-select-option[aria-selected=true] .rt-select-check { visibility: visible; color: var(--rt-accent-text); }

.rt-tooltip {
  position: fixed; z-index: 2147483647; pointer-events: none;
  padding: 4px 8px; border-radius: 4px;
  background: var(--m3-on-surface, #e6e0e9);
  color: var(--m3-surface, #141218);
  font: 400 12px/16px "Segoe UI","Microsoft YaHei","Yu Gothic UI","Meiryo",sans-serif;
  white-space: nowrap; max-width: calc(100vw - 16px);
  /* 极矮视口（如 200px 高）下长文本换行后也不能比视口还高：限高 + 内部滚动兜底，
     正常气泡只有一两行，不受影响。 */
  max-height: calc(100vh - 16px); overflow: auto;
  box-shadow: 0 2px 6px rgba(0,0,0,.22);
  opacity: 0; transition: opacity .1s ease;
}
.rt-tooltip[hidden] { display: none; }
.rt-tooltip.show { opacity: 1; }
.rt-tooltip.wrap { white-space: normal; overflow-wrap: anywhere; }

.rt-out::-webkit-scrollbar-thumb, .rt-src::-webkit-scrollbar-thumb {
  background: var(--rt-scroll); border-radius: 4px;
}
`;

  /* 语言名的显示对照表（中文名 → messages key）。
     放这儿而不是 lib/template.js：content.js 不能 import，只能走全局对象。
     value 永远是中文名（存档兼容），这里只管**显示**。 */
  /**
   * 语言名按**当前界面语言**取（content.js 不能 import template.js，所以留一份在这儿）。
   *
   * 名字的唯一来源是 i18n 语言包（键名 langname_ZH_HANS 这种）—— 一个 code 只对应一个名字。
   * 用户改过的名字存在 settings.targetNames 里，那一层由调用方处理，这里只负责「内置名」。
   */
  function langDisplayName(code, t) {
    if (!code) return '';
    var key = 'langname_' + String(code).replace(/-/g, '_');
    if (typeof t !== "function") return code;
    var got = t(key);
    return got && got !== key ? got : String(code);
  }


  /**
   * 语言候选的**最终顺序** —— 和 lib/template.js 的 orderedLangCodes 是同一套规则。
   *
   * 为什么要有一份：content.js 不能 import template.js（content script 不是 ESM）。
   * 两份必须逐字一致 —— test-lib 有一条断言钉住它们（改一处忘了另一处会当场红）。
   *
   * 规则：langOrder 打头 → 表里没提到的按 LANGS 顺序追加 → 去重。
   */
  function orderedLangCodes(langOrder, langs) {
    var order = Array.isArray(langOrder) ? langOrder.filter(Boolean) : [];
    var seen = {};
    var out = [];
    var push = function (code) {
      if (!code || seen[code]) return;
      seen[code] = 1;
      out.push(code);
    };
    for (var i = 0; i < order.length; i += 1) push(order[i]);
    var base = Array.isArray(langs) ? langs : [];
    for (var j = 0; j < base.length; j += 1) push(base[j]);
    return out;
  }
  /* Visible listboxes share the underlying native selects' existing change handlers. */
  function mountSelects(root) {
    var openMenu = null;
    function close(focus) {
      if (!openMenu) return;
      var old = openMenu; openMenu = null;
      old.list.hidden = true;
      old.button.setAttribute('aria-expanded', 'false');
      if (focus) old.button.focus();
    }
    /* 方向的唯一真相源是 .rt-panel（content-dom 在 showPanel 时按选区方向写 panel.dir）。
       菜单挂在 shadow root 下、是 .rt-panel 的兄弟节点，不继承 panel 的 dir，
       所以 show 时要显式同步；这里再盯 panel 的 dir 属性，菜单开着时面板方向被改写
       （Alt+T 快捷键 / 右键菜单重新开面板）也能即时跟上，而不是等下次 show。
       顺带把 shadow host 的 dir 对齐：host 是整棵 shadow 树的继承根，.rt-trigger 等
       其它兄弟节点也能继承到同一方向。 */
    var panelEl = root.querySelector('.rt-panel');
    function panelDir() { return panelEl ? (panelEl.getAttribute('dir') || '') : ''; }
    function syncHostDir() {
      if (!root.host) return;
      var d = panelDir();
      if (d) root.host.setAttribute('dir', d);
      else root.host.removeAttribute('dir');
    }
    syncHostDir();
    if (panelEl && typeof MutationObserver === 'function') {
      new MutationObserver(function () {
        syncHostDir();
        if (openMenu) {
          var d = panelDir();
          if (d) openMenu.list.setAttribute('dir', d);
          else openMenu.list.removeAttribute('dir');
        }
      }).observe(panelEl, { attributes: true, attributeFilter: ['dir'] });
    }
    root.addEventListener('pointerdown', function (e) {
      if (openMenu && !e.composedPath().includes(openMenu.button) && !e.composedPath().includes(openMenu.list)) close(false);
    });
    document.addEventListener('pointerdown', function (e) {
      if (openMenu && !e.composedPath().includes(root.host)) close(false);
    });
    window.addEventListener('resize', function () { close(false); });
    window.addEventListener('scroll', function (e) { if (openMenu && !e.composedPath().includes(openMenu.list)) close(false); }, true);
    var head = root.querySelector('.rt-head');
    var actionsEl = head && head.querySelector('.rt-actions');
    var measureCtx = null;
    function getMeasureCtx(fontSpec) {
      if (!measureCtx) measureCtx = document.createElement('canvas').getContext('2d');
      measureCtx.font = fontSpec || '13.5px "Segoe UI","Microsoft YaHei",sans-serif';
      return measureCtx;
    }
    function measureButtonNeed(btn) {
      if (!btn) return 76;
      var valEl = btn.querySelector('.rt-select-value');
      var txt = valEl ? valEl.textContent : '';
      var bs = getComputedStyle(btn);
      var font = (bs.fontSize && bs.fontFamily) ? (bs.fontSize + ' ' + bs.fontFamily) : '13.5px "Segoe UI","Microsoft YaHei",sans-serif';
      var tw = getMeasureCtx(font).measureText(txt || '').width;
      var pad = (parseFloat(bs.paddingLeft) || 8) + (parseFloat(bs.paddingRight) || 4);
      var border = (parseFloat(bs.borderLeftWidth) || 1) + (parseFloat(bs.borderRightWidth) || 1);
      var gap = parseFloat(bs.columnGap || bs.gap) || 2;
      var iconEl = btn.querySelector('svg');
      var iconW = iconEl ? (parseFloat(getComputedStyle(iconEl).width) || 16) : 16;
      return Math.max(64, Math.ceil(tw + pad + border + gap + iconW) + 1);
    }
    function layoutHeader() {
      if (!head) return;
      var cfgWrap = head.querySelector('.rt-select-config');
      var langWrap = head.querySelector('.rt-select-language');
      if (!cfgWrap || !langWrap) return;
      var hs = getComputedStyle(head);
      var padH = (parseFloat(hs.paddingLeft) || 0) + (parseFloat(hs.paddingRight) || 0);
      var gap = parseFloat(hs.columnGap || hs.gap) || 3;
      var actionsW = actionsEl ? Math.ceil(actionsEl.getBoundingClientRect().width) : 0;
      var innerW = head.clientWidth - padH;
      if (!(innerW > 0)) return;
      var avail = Math.floor(innerW - actionsW - gap * 2);
      var cfgBtn = cfgWrap.querySelector('.rt-select-button');
      var langBtn = langWrap.querySelector('.rt-select-button');
      var cfgNeed = measureButtonNeed(cfgBtn);
      var langNeed = measureButtonNeed(langBtn);
      var wrap = avail < 176;
      head.classList.toggle('compact-wrap', wrap);
      if (wrap) {
        var rowAvail = Math.floor(innerW - gap);
        var langShare = Math.min(langNeed, Math.max(76, rowAvail - Math.min(cfgNeed, rowAvail - 76)));
        cfgWrap.style.flex = '1 1 0';
        langWrap.style.flex = '0 0 ' + Math.max(64, langShare) + 'px';
        return;
      }
      var langWidth;
      if (cfgNeed + langNeed <= avail) {
        langWidth = langNeed;
      } else if (langNeed <= avail - Math.min(cfgNeed, 92)) {
        langWidth = langNeed;
      } else if (cfgNeed <= avail - 72) {
        langWidth = avail - cfgNeed;
      } else {
        langWidth = Math.round(avail * (langNeed / (cfgNeed + langNeed)));
        langWidth = Math.max(72, Math.min(avail - 72, langWidth));
      }
      cfgWrap.style.flex = '1 1 0';
      langWrap.style.flex = '0 0 ' + Math.max(64, langWidth) + 'px';
    }
    if (head && typeof ResizeObserver === 'function') {
      new ResizeObserver(layoutHeader).observe(head);
    }
    root.querySelectorAll('.rt-head select').forEach(function (select) {
      var isConfig = select.classList.contains('rt-cfg');
      var wrap = document.createElement('div');
      wrap.className = 'rt-select ' + (isConfig ? 'rt-select-config' : 'rt-select-language');
      select.before(wrap);
      wrap.appendChild(select);
      select.classList.add('rt-native-select');
      select.tabIndex = -1;
      select.setAttribute('aria-hidden', 'true');
      var button = document.createElement('button');
      button.type = 'button';
      button.className = 'rt-select-button ' + (isConfig ? 'rt-cfg' : 'rt-lang');
      button.setAttribute('role', 'combobox');
      button.setAttribute('aria-haspopup', 'listbox');
      button.setAttribute('aria-expanded', 'false');
      button.setAttribute('aria-autocomplete', 'none');
      var text = document.createElement('span');
      text.className = 'rt-select-value';
      button.appendChild(text);
      button.insertAdjacentHTML('beforeend', panelIcon('chevron'));
      wrap.appendChild(button);
      var list = document.createElement('div');
      list.className = 'rt-select-menu';
      list.id = isConfig ? 'rt-config-listbox' : 'rt-language-listbox';
      list.setAttribute('role', 'listbox');
      button.setAttribute('aria-controls', list.id);
      list.hidden = true;
      root.appendChild(list);
      function sync() {
        var selected = select.selectedOptions[0];
        text.textContent = selected ? selected.textContent : '';
        button.title = select.title || text.textContent;
        button.setAttribute('aria-label', button.title);
        list.setAttribute('aria-label', button.title);
        button.disabled = select.disabled;
        layoutHeader();
      }
      function choose(index) {
        var option = select.options[index];
        if (!option || option.disabled) return;
        select.value = option.value;
        sync();
        close(true);
        select.dispatchEvent(new Event('change', { bubbles: true }));
      }
      function show() {
        if (openMenu && openMenu.button === button) { close(true); return; }
        close(false);
        sync();
        list.textContent = '';
        Array.from(select.options).forEach(function (option, index) {
          var item = document.createElement('button'); item.type = 'button'; item.className = 'rt-select-option';
          item.setAttribute('role', 'option'); item.setAttribute('aria-selected', String(option.selected));
          item.disabled = option.disabled;
          var chk = document.createElement('span'); chk.className = 'rt-select-check'; chk.setAttribute('aria-hidden', 'true');
          chk.innerHTML = CHECK_SVG;
          item.appendChild(chk);
          item.appendChild(document.createTextNode(option.textContent || ''));
          item.addEventListener('click', function () { choose(index); }); list.appendChild(item);
        });
        list.hidden = false;
        syncHostDir();
        var menuDir = panelDir();
        if (menuDir) list.setAttribute('dir', menuDir);
        else list.removeAttribute('dir');
        button.setAttribute('aria-expanded', 'true');
        openMenu = { button: button, list: list };
        var r = button.getBoundingClientRect();
        var canvas = document.createElement('canvas'); var ctx = canvas.getContext('2d');
        var menuStyle = getComputedStyle(list); ctx.font = menuStyle.fontSize + ' ' + menuStyle.fontFamily;
        var contentWidth = Math.max(0, ...Array.from(select.options, option => ctx.measureText(option.textContent).width)) + 64;
        var maxWidth = Math.min(360, Math.max(0, window.innerWidth - 16));
        var width = Math.min(Math.max(Math.min(r.width, maxWidth), contentWidth), maxWidth);
        list.style.width = width + 'px';
        var fitsRight = r.left + width <= window.innerWidth - 8;
        var fitsLeft = r.right - width >= 8;
        var menuLeft = fitsRight ? r.left : (fitsLeft ? r.right - width : Math.max(8, window.innerWidth - width - 8));
        list.style.left = Math.max(8, Math.min(menuLeft, window.innerWidth - width - 8)) + 'px';
        /* 纵向夹取：maxHeight 必须按【所选方向一侧】的可用空间收缩，不能统一用
           innerHeight-16。极矮视口（如 320×200）里按钮偏下时，下方分支 top=r.bottom+4
           再叠加 innerHeight-16 的高度会顶出视口底部（实测 200px 高时菜单底缘到 243，
           且底部选项滚不进可视区、无法 hover）。先沿用原启发式决定开在按钮下方/上方，
           再把 maxHeight 限到该侧可用高度（菜单内部滚动），最后按菜单实际高度把 top
           夹进 [8, innerHeight-8]，保证上下都不溢出；常规视口下空间充足，数值与旧逻辑一致。 */
        var vh = window.innerHeight;
        var edgeV = 8;
        var spaceBelow = vh - r.bottom - edgeV;
        var spaceAbove = r.top - edgeV;
        var openBelow = spaceBelow >= 120;
        var availH = Math.max(0, openBelow ? spaceBelow : spaceAbove);
        var height = Math.min(260, availH);
        list.style.maxHeight = height + 'px';
        var menuH = Math.min(list.scrollHeight, height);
        var menuTop = openBelow ? r.bottom + 4 : r.top - menuH - 4;
        menuTop = Math.max(edgeV, Math.min(menuTop, vh - menuH - edgeV));
        list.style.top = Math.round(menuTop) + 'px';
        (list.querySelector('[aria-selected=true]') || list.querySelector('button:not(:disabled)'))?.focus({ preventScroll: true });
      }
      button.addEventListener('click', show);
      button.addEventListener('keydown', function (e) {
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); show(); }
      });
      list.addEventListener('keydown', function (e) {
        var items = Array.from(list.querySelectorAll('button:not(:disabled)'));
        var index = items.indexOf(root.activeElement);
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(true); }
        else if (e.key === 'Tab') close(true);
        else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) {
          e.preventDefault();
          var next = e.key === 'Home' ? 0 : e.key === 'End' ? items.length - 1 : (index + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
          items[next]?.focus();
        }
      });
      select.addEventListener('change', sync);
      new MutationObserver(sync).observe(select, { childList: true, subtree: true, attributes: true, characterData: true });
      sync();
    });
  }

  /** M3 custom tooltips inside the panel shadow root (suppresses native title double-tooltip while hovered/focused). */
  function mountTooltips(root) {
    if (!root || root.querySelector('.rt-tooltip')) return null;
    var tip = document.createElement('div');
    tip.className = 'rt-tooltip';
    tip.id = 'rt-tooltip';
    tip.setAttribute('role', 'tooltip');
    tip.hidden = true;
    root.appendChild(tip);

    var clippedNames = '.rt-select-option, .rt-slot-name';
    var TARGET_SEL = '.rt-btn, .rt-act, .rt-slot-x, .rt-dot, .rt-select-button, .rt-trigger, [data-rt-diag-hint], ' + clippedNames;
    var activeTarget = null;

    function restoreTitle(el) {
      if (!el) return;
      if (el.dataset && typeof el.dataset.rtTip === 'string') {
        if (!el.hasAttribute('title')) el.setAttribute('title', el.dataset.rtTip);
        delete el.dataset.rtTip;
      }
    }

    function hide() {
      if (activeTarget) {
        if (activeTarget.getAttribute('aria-describedby') === tip.id) activeTarget.removeAttribute('aria-describedby');
        restoreTitle(activeTarget);
      }
      activeTarget = null;
      tip.classList.remove('show', 'wrap');
      tip.hidden = true;
    }

    /* 与 content-shot.js 里 panelDirection 的判定保持一致：取当前选区锚点的 computed direction。
       触发钮在面板首次打开前 / 关闭后重选时，panel.dir 还没写或仍是上一次的旧值，
       它对应的是“当前选区”，所以触发钮气泡要直接看选区。 */
    function selectionDir() {
      try {
        var sel = window.getSelection && window.getSelection();
        var node = sel && sel.anchorNode;
        if (!node) return '';
        var anchorEl = node.nodeType === 1 ? node : node.parentElement;
        if (!anchorEl) return '';
        var d = getComputedStyle(anchorEl).direction;
        return d === 'rtl' ? 'rtl' : (d === 'ltr' ? 'ltr' : '');
      } catch (e) { return ''; }
    }
    function resolveTipDir(el) {
      /* 优先取目标所在的显式方向容器：面板内部用 .rt-panel，下拉项用打开的 .rt-select-menu
         （菜单 dir 由 mountSelects 同步并在面板 dir 变化时更新）。 */
      var container = (el.closest && (el.closest('.rt-panel') || el.closest('.rt-select-menu'))) || root.querySelector('.rt-panel');
      var d = container && container.getAttribute('dir');
      if (el.classList && el.classList.contains('rt-trigger')) {
        var sd = selectionDir();
        if (sd) return sd;
      }
      return d || '';
    }

    function positionTip(el, text) {
      if (!el || !text) { hide(); return; }
      /* 目标可能在 .rt-panel 外：.rt-trigger 与 .rt-select-option 都是 shadow 下的
         兄弟节点，closest('.rt-panel') 取不到，统一走 resolveTipDir 回退。 */
      var dirVal = resolveTipDir(el);
      if (dirVal) tip.setAttribute('dir', dirVal);
      else tip.removeAttribute('dir');
      tip.textContent = text;
      tip.classList.remove('wrap', 'show');
      tip.hidden = false;
      /* 先清掉上一次定位留下的内联坐标，再把量宽位置放到屏外：fixed 元素的
         shrink-to-fit 宽度受当前 left 约束，旧 left 偏大时可用宽度被压小、量出的宽度
         偏小，按它夹取后再写新 left，实际宽度变大、右缘顶出视口（320px 窄屏实测
         右缘贴到 innerWidth，丢掉 8px 边距）。屏外测量量到的是内容自身宽度
         （仍受 max-width:100vw-16px 约束）；整段同步执行、同一帧内写完真实坐标，不闪。 */
      tip.style.left = '-9999px';
      tip.style.top = '0px';
      var tr = tip.getBoundingClientRect();
      if (tip.scrollWidth > tip.clientWidth) {
        tip.classList.add('wrap');
        tr = tip.getBoundingClientRect();
      }
      var r = el.getBoundingClientRect();
      if (!r.width && !r.height) { hide(); return; }
      var vw = window.innerWidth, vh = window.innerHeight;
      var left = Math.max(8, Math.min(r.left + r.width / 2 - tr.width / 2, vw - tr.width - 8));
      /* 优先放目标上方；上方放不下时放下方并夹进 [8, vh-tr.height-8]。
         .rt-tooltip 已有 max-height:100vh-16 + overflow:auto，极矮视口下 tr.height
         不会超过 vh-16，因此下界 8 与上界 vh-tr.height-8 始终成立、不溢出。 */
      var preferTop = r.top - tr.height - 6;
      var top = preferTop >= 8 ? preferTop : Math.max(8, Math.min(r.bottom + 6, vh - tr.height - 8));
      tip.style.left = Math.round(left) + 'px';
      tip.style.top = Math.round(top) + 'px';
      tip.classList.add('show');
    }

    function showFor(el) {
      if (!el) return;
      var liveTitle = el.getAttribute('title');
      if (liveTitle) {
        el.dataset.rtTip = liveTitle;
        el.removeAttribute('title');
      }
      var text = el.dataset.rtTip || el.dataset.rtDiagHint || '';
      if (el.matches(clippedNames) && el.scrollWidth > el.clientWidth) text = el.textContent;
      if (!text) return;
      if (activeTarget && activeTarget !== el) hide();
      activeTarget = el;
      positionTip(el, text);
      if (!tip.hidden) el.setAttribute('aria-describedby', tip.id);
    }

    root.addEventListener('pointerover', function (e) {
      var el = e.target && e.target.closest ? e.target.closest(TARGET_SEL) : null;
      if (!el || (el.classList.contains('rt-select-button') && el.getAttribute('aria-expanded') === 'true')) return;
      if (activeTarget === el) return;
      showFor(el);
    });

    root.addEventListener('pointerout', function (e) {
      if (!activeTarget) return;
      var next = e.relatedTarget && e.relatedTarget.closest ? e.relatedTarget.closest(TARGET_SEL) : null;
      if (next === activeTarget) return;
      hide();
    });

    root.addEventListener('focusin', function (e) {
      var el = e.target && e.target.closest ? e.target.closest(TARGET_SEL) : null;
      if (!el || !el.matches(':focus-visible')) return;
      showFor(el);
    }, true);

    root.addEventListener('focusout', function () { hide(); }, true);
    root.addEventListener('pointerdown', function () { hide(); }, true);
    document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && activeTarget) hide(); });
    window.addEventListener('scroll', function () { if (activeTarget) hide(); }, true);
    window.addEventListener('resize', function () { if (activeTarget) hide(); });

    new MutationObserver(function (records) {
      if (!activeTarget) return;
      for (var i = 0; i < records.length; i += 1) {
        if (records[i].target === activeTarget && records[i].attributeName === 'title') {
          var next = activeTarget.getAttribute('title');
          if (next) {
            activeTarget.dataset.rtTip = next;
            activeTarget.removeAttribute('title');
            positionTip(activeTarget, next);
          }
        }
      }
    }).observe(root, { subtree: true, attributes: true, attributeFilter: ['title'] });

    /* 气泡显示期间面板 dir 被改写（Alt+T / 右键菜单重新开面板）时同步方向，
       与菜单的 dir 观察保持同一套语义；隐藏时不处理，下次 positionTip 会重设。 */
    var tipPanel = root.querySelector('.rt-panel');
    if (tipPanel && typeof MutationObserver === 'function') {
      new MutationObserver(function () {
        if (tip.hidden || !activeTarget) return;
        var d = resolveTipDir(activeTarget);
        if (d) tip.setAttribute('dir', d);
        else tip.removeAttribute('dir');
      }).observe(tipPanel, { attributes: true, attributeFilter: ['dir'] });
    }

    return { hide: hide };
  }

  window.RTPanelCore = {
    EYE_SVG: EYE_SVG,
    ACT_COPY_SVG: ACT_COPY_SVG,
    ACT_RETRY_SVG: ACT_RETRY_SVG,
    ACT_SPEAK_SVG: ACT_SPEAK_SVG,
    ACT_STOP_SVG: ACT_STOP_SVG,
  ACT_PIN_SVG: ACT_PIN_SVG,
    esc: esc,
    formatBytes: formatBytes,
    formatDuration: formatDuration,
    formatTimestamp: formatTimestamp,
  langDisplayName: langDisplayName,
    orderedLangCodes: orderedLangCodes,
    shellHtml: shellHtml,
    mountSelects: mountSelects,
    mountTooltips: mountTooltips,
    actsHtml: actsHtml,
    slotHtml: slotHtml,
    slotsHtml: slotsHtml,
    patchSlot: patchSlot,
    slotDetailButton: slotDetailButton,
    diagnosticText: diagnosticText,
    renderDiag: renderDiag,
    BRAND_MARK_SVG: BRAND_MARK_SVG,
    resolveTriggerAppearance: resolveTriggerAppearance,
    TRIGGER_CSS: TRIGGER_CSS,
    PANEL_CSS: PANEL_CSS
  };
})();
