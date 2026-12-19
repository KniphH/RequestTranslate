/**
 * content 侧 · 截图与划词
 *
 * 框选截图、划词监听、iframe 选区桥接的接收端。
 *
 * 这条注入在 manifest 里是一个经典脚本数组（lib/i18n.js → lib/ui-icons.generated.js → lib/panel-core.js → lib/content-state.js → lib/content-dom.js → lib/content-panel.js → lib/content-slots.js → lib/content-shot.js → lib/content-actions.js → content.js）。
 * 同一数组里的脚本在同一个 isolated world 里依次执行、共享全局词法作用域，
 * 所以这里**不包 IIFE、不 import**：顶层声明跨文件互相可见。
 *
 * **顶层声明仍然缩进两空格**：不是笔误 —— tools/test-lib.mjs 的 cut() 靠
 * `'\n  function NAME('` 抠源码真跑，缩进一改那 13 处断言当场失效。
 */

  /* ---- 框选截图 ---- */
  /* 右键「框选截图翻译」：background 已经把视口截成一张图发过来（截图必须
     赶在菜单点击那次手势里做），这里盖一层遮罩让用户拖框，框完把选区从图上
     裁下来，走和剪切板截图同一条 OCR 链。
     遮罩里铺的就是那张截图：框里是定格画面、框外压暗，所见即所选。
     Esc / 右键 / 空点（没拖动）都是取消，不发请求。
     缩放与高分屏不用单独换算：截图是「CSS 视口 × 页面缩放 × 设备像素比」
     那么大，按 naturalWidth / 渲染宽度算一个比例一次到位。 */

  let shotHost = null;
  /* 截图流程代际：每次开新截图 / 关闭 / 新翻译都递增。
     迟到的旧图裁完后对比代际，过期就丢弃 —— 否则旧链会抢占新面板并 ABORT 新翻译。 */
  let shotGen = 0;

  function refreshShotTip(root = shotHost?.shadowRoot) {
    const tip = root?.querySelector('.tip');
    if (tip) tip.textContent = T('panel_shot_tip', '拖动框选要翻译的区域 (可滚动页面) | Esc 或右键取消');
  }

  function closeShot() {
    shotGen += 1;
    if (shotHost) {
      if (typeof shotHost.__rtFinish === 'function') shotHost.__rtFinish();
      else shotHost.remove();
      shotHost = null;
    }
  }

  /** 松手那一刻屏幕上的位图：没滚过就是开框前那张；滚过要现截一张。 */
  function shotBitmapAtRelease(dataUrl, stale) {
    if (!stale) return Promise.resolve(dataUrl);
    let timer = 0;
    return Promise.race([
      chrome.runtime.sendMessage({ type: RTProtocol.MSG.CAPTURE }).then((r) => {
        if (!r || typeof r.dataUrl !== 'string' || !r.dataUrl.startsWith('data:image/')) {
          throw new Error((r && r.error) || T('panel_shot_failed_short', '截图失败'));
        }
        return r.dataUrl;
      }),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(T('panel_shot_failed_short', '截图失败'))), 15000);
      })
    ]).finally(() => clearTimeout(timer));
  }

  function startShot(dataUrl, error) {
    closeShot();

    // 截图那一步就失败了（chrome://、商店页这类页面截不了）。面板照开，把原因写进状态栏
    if (error) {
      mount();
      showPanel(null);
      hideTrigger();
    showFailure(T('panel_shot_failed', '截图失败：') + error);
      return;
    }
    if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/')) return;

    /* 覆盖层**不铺截图**，只铺一层压暗的挖洞（`.veil` 那条超大 box-shadow）。
       页面就在下面、原样可见 —— 用户看到的是「直接对着页面框」，不是「先截一张再框」。
       位图只在**松手那一刻**才用来裁出框里那块（见 pointerup）。
       好处是框选期间还能滚页面 / 翻页，裁到的永远是**松手时那一屏**的对应区域。
       代价是动态内容（视频 / 轮播）在拖框期间会动 —— 和系统截屏工具一样。 */
    const hostEl = document.createElement('div');
    hostEl.setAttribute('data-rt-shot', '');
    hostEl.style.cssText = 'position:fixed;inset:0;z-index:2147483647;';
    const root = hostEl.attachShadow({ mode: 'open' });
    root.innerHTML = `
<style>
  * { box-sizing: border-box; }
  /* 这层接住鼠标和触摸指针。touch-action 保留触摸拖框的指针事件，滚轮仍可滚动页面。
     不能用 box-shadow 那层当命中面 —— box-shadow 不参与命中测试，
     而且它自己写的是 pointer-events:none（挖洞要求它不能挡住页面）。
     所以「压暗」和「接指针」必须拆成两层。 */
  .veil {
    position: fixed; inset: 0;
    cursor: crosshair;
    touch-action: none;
    background: rgba(0, 0, 0, .45);
  }
  .sel {
    position: fixed; display: none;
    box-shadow: 0 0 0 100000px rgba(0, 0, 0, .45);
    border: 1px solid #a855f7;
    pointer-events: none;
  }
  .tip {
    position: fixed; top: 14px; left: 50%; transform: translateX(-50%);
    background: rgba(15, 15, 17, .92); color: #e8e8ea;
    border: 1px solid #2b2b33; border-radius: 8px;
    padding: 7px 14px; font: 13px/1.4 system-ui, sans-serif;
    pointer-events: none; white-space: nowrap;
  }
</style>
<div class="veil"></div>
<div class="sel"></div>
<div class="tip"></div>
`;
    refreshShotTip(root);
    const sel = root.querySelector('.sel');

    const finish = () => {
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('contextmenu', onCtx, true);
      window.removeEventListener('scroll', onShotScroll, true);
      hostEl.remove();
      if (shotHost === hostEl) shotHost = null;
    };
    hostEl.__rtFinish = finish;

    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        finish();
      }
    };
    // 遮罩上右键 = 取消；这会儿弹浏览器菜单没有意义
    const onCtx = (e) => {
      e.preventDefault();
      e.stopPropagation();
      finish();
    };
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('contextmenu', onCtx, true);
    /* 框选期间页面滚过没有。开框前那张位图只对应**当时**那一屏；滚过之后，
       松手时下面的页面已经不是它了 —— 得现截一张再来裁，否则裁到的是滚动前的内容。
       （捕获阶段挂在 window 上：scroll 不冒泡，但页面里任何滚动容器都会经过这里。） */
    let scrolled = false;
    const onShotScroll = () => { scrolled = true; };
    window.addEventListener('scroll', onShotScroll, true);

    const normRect = (a, b) => ({
      left: Math.min(a.x, b.x),
      top: Math.min(a.y, b.y),
      width: Math.abs(a.x - b.x),
      height: Math.abs(a.y - b.y)
    });
    const moveSel = (cur) => {
      const r = normRect(start, cur);
      // 夹在视口内：拖到窗口外时不至于框住看不见的地方
      sel.style.left = r.left + 'px';
      sel.style.top = r.top + 'px';
      sel.style.width = Math.min(r.width, window.innerWidth - r.left) + 'px';
      sel.style.height = Math.min(r.height, window.innerHeight - r.top) + 'px';
    };

    let start = null;
    let dragRaf = 0;
    let dragPoint = null;
    const flushDrag = () => {
      dragRaf = 0;
      if (start && dragPoint) {
        moveSel(dragPoint);
        dragPoint = null;
      }
    };

    /* 事件挂在 **hostEl**（一个真实、可命中的元素）上，不挂 shadow root ——
       shadow root 不是事件目标，绑在上面只有当事件从内部某个**可命中元素**冒泡上来才触发。
       以前内部唯一铺满的那层写的是 pointer-events:none，于是「按住拖框」这条路一直是断的
       （脚本直接派发事件能过，真人点不到）。现在有 .veil 兜底，
       但监听仍挂在 hostEl 上更稳：起点在遮罩内、终点拖到遮罩外的场景也不丢事件。 */
    hostEl.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      if (start) return;
      start = { x: e.clientX, y: e.clientY, pointerId: e.pointerId };
      sel.style.display = 'block';
      moveSel({ x: start.x, y: start.y });
      // 把后续 pointermove / pointerup 都锁到 hostEl，拖到窗口外也能收到 up
      try { hostEl.setPointerCapture(e.pointerId); } catch { /* 有些环境不支持，不影响主线 */ }
    });
    hostEl.addEventListener('pointermove', (e) => {
      if (start?.pointerId !== e.pointerId) return;
      /* 指针事件频率可高于刷新率：每帧只重算一次框，不然复杂页面上拖框会掉帧。 */
      dragPoint = { x: e.clientX, y: e.clientY };
      if (!dragRaf) dragRaf = window.requestAnimationFrame(flushDrag);
    });
    hostEl.addEventListener('pointercancel', (e) => {
      if (start?.pointerId === e.pointerId) finish();
    });
    hostEl.addEventListener('pointerup', (e) => {
      if (start?.pointerId !== e.pointerId || e.button !== 0) return;
      const rect = normRect(start, { x: e.clientX, y: e.clientY });
      start = null;
      if (dragRaf) { window.cancelAnimationFrame(dragRaf); dragRaf = 0; }
      dragPoint = null;
      try { hostEl.releasePointerCapture(e.pointerId); } catch { /* 忽略 */ }
      // 没怎么拖就松手：当误触，整个取消
      if (rect.width < 4 || rect.height < 4) {
        finish();
        return;
      }
      // 先把覆盖层拆掉：再把图喂给 OCR 的时候用户可以继续翻页面
      const anchorRect = {
        left: rect.left,
        top: rect.top,
        right: rect.left + rect.width,
        bottom: rect.top + rect.height,
        width: rect.width,
        height: rect.height
      };
      const gen = shotGen;
      finish();

      shotBitmapAtRelease(dataUrl, scrolled)
        .then((bitmap) => cropShot(bitmap, rect))
        .then((cropped) => {
        if (gen !== shotGen) return;
        if (!cropped) {
          /* 直接在面板上报失败（beginOcrPanel 已让它进忙碌态，showFailure 负责退出去）。
             曾经这里是给后台发 { type: 'ocr-error' } —— 后台根本没有那个 handler，
             消息被静默丢掉，面板就卡死在忙碌态（「裁图失败」四个字谁都看不见）。 */
    const p = beginOcrPanel(anchorRect, T('panel_shot_failed_short', '截图失败'));
          // 端口没连上时 showFailure 没人送，busy 已经被 beginOcrPanel 置上 —— 得有兜底
    if (p) showFailure(T('panel_crop_failed', '裁图失败'));
          else portGone();
          return;
        }
    postOrFail(beginOcrPanel(anchorRect, T('panel_recognizing', '正在识别截图…')), { type: RTProtocol.MSG.OCR, dataUrl: cropped });
        })
        .catch((err) => {
          if (gen !== shotGen) return;
          /* 现截那张没截到：按「截图失败」报，别拿滚动前的旧图硬裁出一块错的内容。 */
          const p = beginOcrPanel(anchorRect, T('panel_shot_failed_short', '截图失败'));
          if (p) showFailure(T('panel_shot_failed', '截图失败：') + ((err && err.message) || String(err)));
          else portGone();
        });
    });

    (document.documentElement || document.body).appendChild(hostEl);
    shotHost = hostEl;
  }

  /** 从整块可见区域的位图里裁出 rect（视口 CSS 坐标）那一块。
      captureVisibleTab 的位图 = **整块可见区域 × dpr**，含页面自己那条滚动条；
      而 rect 是在**内容区**坐标系里量的（不含滚动条）。所以先把右边/下边那一条切掉，
      比例再按「位图 − 那一条」算。没有滚动条时 cutX / cutY 都是 0 —— 等于没动。 */
  function cropShot(dataUrl, rect) {
    return new Promise((resolve) => {
      const img = new Image();
      let settled = false;
      const done = (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      };
      /* 大图解码/绘制卡住时不能让 OCR 流程永远忙碌；15 秒兜底判失败。 */
      const timer = setTimeout(() => done(null), 15000);
      img.onload = () => {
        const dpr = img.naturalWidth / Math.max(1, window.innerWidth) || 1;
        const cutX = Math.max(0, Math.round((window.innerWidth - document.documentElement.clientWidth) * dpr));
        const cutY = Math.max(0, Math.round((window.innerHeight - document.documentElement.clientHeight) * dpr));
        const srcW = Math.max(1, img.naturalWidth - cutX);
        const srcH = Math.max(1, img.naturalHeight - cutY);
        const viewW = Math.max(1, document.documentElement.clientWidth);
        const viewH = Math.max(1, document.documentElement.clientHeight);
        const kx = srcW / viewW;
        const ky = srcH / viewH;
        /* 按选区与可视区域的交集裁：拖出窗口外（负坐标/超出右边）时不缩歪、不拉伸。 */
        const left = Math.max(0, Math.min(rect.left, viewW));
        const top = Math.max(0, Math.min(rect.top, viewH));
        const right = Math.max(0, Math.min(rect.left + rect.width, viewW));
        const bottom = Math.max(0, Math.min(rect.top + rect.height, viewH));
        if (right <= left || bottom <= top) { done(null); return; }
        const sx = Math.max(0, Math.min(Math.floor(left * kx), srcW - 1));
        const sy = Math.max(0, Math.min(Math.floor(top * ky), srcH - 1));
        const ex = Math.max(sx + 1, Math.min(Math.ceil(right * kx), srcW));
        const ey = Math.max(sy + 1, Math.min(Math.ceil(bottom * ky), srcH));
        const dw = ex - sx;
        const dh = ey - sy;
        // 超大截图限制到 4096px 内，避免 canvas 尺寸/内存与后续 base64 传输爆掉。
        const MAX_DIM = 4096;
        const scale = Math.min(1, MAX_DIM / Math.max(dw, dh));
        const outW = Math.max(1, Math.round(dw * scale));
        const outH = Math.max(1, Math.round(dh * scale));
        const cvs = document.createElement('canvas');
        cvs.width = outW;
        cvs.height = outH;
        try {
          const ctx = cvs.getContext('2d');
          if (scale < 1) ctx.imageSmoothingQuality = 'high';
          ctx.drawImage(img, sx, sy, dw, dh, 0, 0, outW, outH);
          // 优先异步 toBlob（不阻塞主线程），环境不支持时退回 toDataURL。
          if (typeof cvs.toBlob === 'function' && typeof FileReader === 'function') {
            cvs.toBlob((blob) => {
              if (!blob) { try { done(cvs.toDataURL('image/png')); } catch { done(null); } return; }
              const fr = new FileReader();
              fr.onload = () => done(String(fr.result));
              fr.onerror = () => { try { done(cvs.toDataURL('image/png')); } catch { done(null); } };
              fr.readAsDataURL(blob);
            }, 'image/png');
          } else {
            done(cvs.toDataURL('image/png'));
          }
        } catch {
          done(null);
        }
      };
      img.onerror = () => done(null);
      img.src = dataUrl;
    });
  }

  /* ---- 划词监听 ---- */



  /**
   * 「活动那一端」的光标位置 —— 键盘扩展选区（Shift+方向键 / Shift+Home…）时贴它。
   * 键盘改选区的那一刻，手里的 lastMouse 是上一次鼠标动作留下的**旧坐标**，拿它当锚点
   * 会指到页面别处去；选区自己知道光标在哪：focusNode / focusOffset 就是正在动的这一端。
   * 拿不到（Shadow DOM 里几何量全丢那个形态）返回 null，交给调用方兜底。
   */
  function caretRect(sel) {
    if (!sel || !sel.rangeCount || !sel.focusNode) return null;
    try {
      const r = document.createRange();
      r.setStart(sel.focusNode, sel.focusOffset);
      r.collapse(true);
      const b = r.getBoundingClientRect();
      // 全 0 = 量不到，别把它当成「左上角有个光标」
      if (!b || (b.width === 0 && b.height === 0)) return null;
      return b;
    } catch {
      return null;
    }
  }

  function readSelection() {
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0) return null;
    // 判据是「选中了文字没有」，不是 isCollapsed。Shadow DOM（Web Component，
    // 比如 B 站评论区的 <bili-comments>）里划词时，选区被重定目标到 document 层：
    // isCollapsed 会是 true，但 toString() 照样能拿到文字 —— 拿 isCollapsed 挡会误杀。
    const text = sel.toString().trim();
    if (!text || text.length < 1) return null;
    try {
      const node = sel.anchorNode && (sel.anchorNode.nodeType === 1 ? sel.anchorNode : sel.anchorNode.parentElement);
      panelDirection = node && getComputedStyle(node).direction === 'rtl' ? 'rtl' : 'ltr';
    } catch { panelDirection = 'ltr'; }
    // 这里原本有一句 `if (isEditable(sel.anchorNode)) return null;`（初衷是「不打扰
    // 输入框里的编辑」），2026-11-06 去掉 —— 因为它的效果**不一致**，实测 anchorNode 归属：
    //   · <input> / <textarea> 里划词，选区被重定目标到 BODY，anchorNode 是 BODY 而不是
    //     那个输入框 → 这句**从来就挡不住**它（bilibili 搜索框一直是能划的）；
    //   · contenteditable（评论框、富文本编辑器）里划词，anchorNode 就是它自己
    //     → 被挡住，于是「搜索框能划、评论框不能划」。
    // kniph 2026-11-06 报的 TikTok 评论框划不了词，就是后半条。
    // 既然那份保护在 input 上本来就没生效，与其留一个只对富文本生效的特例，不如统一放行。

    // 鼠标划词：**按钮**直接贴鼠标，一个字节的选区几何量都不看（按钮要的是「手边」）。
    // 以前是从选区里挑「第一行 / 最后一行」再挑离鼠标近的那一头 —— 一拖一大段、或者
    // 那一行特别长的时候（双击选段、页面元素多、在空旷处上下划），挑出来的角离鼠标
    // 还是很远，得再把鼠标挪过去点。鼠标位置既不怕整段框对到最长那行，也不怕重定目标。
    // 但**面板**的锚是另一回事（2026-10-16 分离）：面板该贴**选中的内容**，
    // 贴鼠标的话用户划完词面板就杵在手边、把选中的文字盖住 —— 所以这里顺手把
    // 选区末行的几何量也量出来（panelRect，量不到就 null，面板退回鼠标位置）。
    if (lastSelByKeyboard) {
      const care = caretRect(sel);
      if (care) return { text, anchor: { rect: care } };
      if (lastMouse) {
        return { text, atMouse: true, anchor: { rect: pointRect(lastMouse.x, lastMouse.y) }, panelRect: null };
      }
    }
    if (lastMouse && !touchSelection) {
      let panelRect = null;
      try {
        const segs = Array.from(sel.getRangeAt(0).getClientRects()).filter(
          (r) => r.width > 0 || r.height > 0
        );
        if (segs.length) {
          const tail = segs[segs.length - 1];
          panelRect = { left: tail.left, top: tail.top, right: tail.right, bottom: tail.bottom };
        }
      } catch {
        /* 几何量拿不到（Shadow DOM 重定目标）—— panelRect 留空 */
      }
      return { text, atMouse: true, anchor: { rect: pointRect(lastMouse.x, lastMouse.y) }, panelRect };
    }

    let rect;
    let segments = [];
    try {
      const range = sel.getRangeAt(0);
      rect = range.getBoundingClientRect();
      // getBoundingClientRect 是各段 rect 的并集：它全 0 时 getClientRects 也必然没有
      // 非零段（Shadow DOM 重定目标就是这种），跳过第二次布局读取；下游对空 segments
      // 的处理与原来完全一致（非触屏返回 null，触屏退回触点）。
      if (rect && (rect.width > 0 || rect.height > 0)) {
        segments = Array.from(range.getClientRects()).filter((r) => r.width > 0 || r.height > 0);
      }
    } catch { /* 某些 Shadow DOM 选区没有可用的几何量。 */ }

    // Shadow DOM 选区有时没有可用的几何量，触屏改用最近的触点。
    if (!rect || (rect.width === 0 && rect.height === 0)) {
      if (!touchSelection) return null;
      rect = touchSelection.point;
    }

    const tail = segments.length ? segments[segments.length - 1] : rect;
    return {
      text,
      anchor: { rect: caretRect(sel) || tail },
      touchRect: touchSelection ? rect : null
    };
  }

  function placeTouchTrigger(rect, anchor, size, k) {
    const viewport = window.visualViewport;
    const left = viewport?.offsetLeft ?? 0;
    const top = viewport?.offsetTop ?? 0;
    const edge = 6 * k;
    const minX = left + edge;
    const minY = top + edge;
    const maxX = Math.max(minX, left + (viewport?.width ?? window.innerWidth) - size - edge);
    const maxY = Math.max(minY, top + (viewport?.height ?? window.innerHeight) - size - edge);

    // 同行侧边优先，与选区下方的两个手柄以及可能出现在上方的系统菜单错开。
    const sideGap = 24 * k;
    const right = rect.right + sideGap;
    const leftOfSelection = rect.left - size - sideGap;
    const sideY = Math.max(minY, Math.min((anchor.top + anchor.bottom - size) / 2, maxY));
    const sides = panelDirection === 'rtl' ? [leftOfSelection, right] : [right, leftOfSelection];
    for (const x of sides) {
      if (x >= minX && x <= maxX) return { x, y: sideY };
    }

    // 长行没有侧边空间时，给系统菜单和手柄分别留出上下间距。
    const x = Math.max(minX, Math.min((rect.left + rect.right - size) / 2, maxX));
    const above = rect.top - size - 56 * k;
    const below = rect.bottom + 40 * k;
    if (above >= minY && above <= maxY) return { x, y: above };
    if (below >= minY && below <= maxY) return { x, y: below };
    return { x, y: rect.top - minY >= maxY + size - rect.bottom ? minY : maxY };
  }

  let triggerFilterSeq = 0;

  /** 文本筛选通过后展示按钮 / 自动翻译。 */
  function proceedTrigger(found) {
    if (prefs.trigger === 'auto') {
      hideTrigger();
      // 鼠标一动就重新触发，同一段文本短时间内只翻一次
      const now = Date.now();
      if (lastAuto.text === found.text && now - lastAuto.at < 900) return;
      lastAuto = { text: found.text, at: now };
      // auto 模式同样：面板贴内容，不贴鼠标
      openWith(found.text, found.panelRect || found.anchor.rect);
      return;
    }

    if (!zoomSynced) {
      // 刷新后第一次划词：先拿真实 tab zoom，拿到后再显示按钮。否则会先用
      // 默认 zoom=1 算尺寸/位置（缩放后的页面里大小和间距都不对），要等
      // 打开一次面板触发 ensureZoomSynced 才修正。
      if (!triggerWaitingZoom) {
        triggerWaitingZoom = true;
        ensureZoomSynced().then(() => {
          triggerWaitingZoom = false;
          updateTrigger();
        });
      }
      return;
    }

    mount();
    // 显示前再按当前设置确认一遍外观。设置是**异步**读进来的，而 applyAppearance()
    // 在 IIFE 末尾就先按默认值跑过一次 —— 万一那次读得晚、或者中途哪一步抛错，
    // 按钮就会一直停在默认的「译」字上。放在这里最保险：用户看到的永远是当前设置。
    applyTriggerStyle();

    const k = 1 / zoom;
    const size = triggerSize() * k;
    const gap = 6 * k;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const seg = found.anchor.rect;

    let x;
    let y;
    if (found.atMouse) {
      // 贴在指针的右下方，右下角放不下就整块翻到左上（翻过去同样离指针 MOUSE_GAP，
      // 指针始终不在按钮里）
      const off = MOUSE_GAP * k;
      x = seg.left + off;
      y = seg.bottom + off;
      if (x + size > vw - gap) x = seg.left - size - off;
      if (y + size > vh - gap) y = seg.bottom - size - off;
    } else if (found.touchRect) {
      ({ x, y } = placeTouchTrigger(found.touchRect, seg, size, k));
    } else {
      // 贴着光标（或最后一行）的右下角，放不下就翻到左上
      x = seg.right + gap;
      y = seg.bottom + gap;
      if (x + size > vw - gap) x = seg.left - size - gap;
      if (y + size > vh - gap) y = seg.top - size - gap;
    }
    if (!found.touchRect) {
      x = Math.max(gap, Math.min(x, vw - size - gap));
      y = Math.max(gap, Math.min(y, vh - size - gap));
    }

    trigger.style.left = x + 'px';
    trigger.style.top = y + 'px';
    trigger.classList.add('show');
    trigShownAt = Date.now();
    armTriggerIdle();
    trigger.dataset.pendingText = found.text;
    // 面板的锚 = 选中的内容（panelRect），不是按钮（按钮贴的是鼠标）——
    // 两个锚分离：按钮要「在手边」，面板要「在内容旁边」（2026-10-16）
    trigger.__anchor = found.panelRect || found.anchor.rect;
  }

  function updateTrigger() {
    const seq = ++triggerFilterSeq;
    if (prefs.trigger === 'off') {
      hideTrigger();
      return;
    }
    // 顶层选区优先；没有（或空）就退到 iframe 桥报上来的那份
    const found = readSelection() || lastFrameSel;
    if (!found) {
      hideTrigger();
      return;
    }
    const decision = filterSelectionSync(found.text);
    if (decision === true) {
      hideTrigger();
      return;
    }
    if (decision === false) {
      proceedTrigger(found);
      return;
    }
    // 粗判不出的短句/冷门语言交给浏览器 CLD；等待期间先收起旧按钮，避免误闪。
    hideTrigger();
    shouldIgnoreSelection(found.text).then((ignored) => {
      if (seq !== triggerFilterSeq || ignored || prefs.trigger === 'off') return;
      const current = readSelection() || lastFrameSel;
      if (!current || current.text !== found.text) return;
      proceedTrigger(current);
    }).catch(() => {});
  }

  let selCheckTimer = 0;
  function onSelectionMaybeChanged() {
    /* 连续 mouseup / keyup 合并成一次检查，别再排一串 10ms 定时器。 */
    if (selCheckTimer) return;
    selCheckTimer = window.setTimeout(() => {
      selCheckTimer = 0;
      updateTrigger();
    }, 10);
  }

  function stopTouchSelection() {
    clearTimeout(touchSelectionTimer);
    touchSelection = null;
  }

  function updateTouchSelection() {
    clearTimeout(touchSelectionTimer);
    if (!touchSelection || touchSelection.active || !touchSelection.changed) return;
    touchSelectionTimer = window.setTimeout(() => {
      touchSelection.changed = false;
      updateTrigger();
    }, 120);
  }

  // 原生长按或拖动选区手柄不保证发 mouseup，选区也可能在手指离开后才更新。
  document.addEventListener('pointerdown', (e) => {
    if (window.RT_OPTIONS_PREVIEW) return;
    if (!e.isPrimary) return;
    stopTouchSelection();
    // 面板非固定：点击面板 / 触发按钮以外的任意区域就关闭面板；不拦事件、不 preventDefault，
    // 页面自身交互照常。host 覆盖 shadow 内的面板、触发按钮、下拉菜单和拖动。
    if (panel.classList.contains('show') && prefs.panelPinned !== true) {
      const path = e.composedPath ? e.composedPath() : [];
      if (!path.includes(host)) hidePanel();
    }
    if (e.pointerType !== 'touch' || e.composedPath().includes(host)) return;
    touchSelection = { active: true, changed: false, point: pointRect(e.clientX, e.clientY) };
    lastSelByKeyboard = false;
    hideTrigger();
  }, { capture: true, passive: true });

  const finishTouch = (e) => {
    if (!touchSelection || e.pointerType !== 'touch' || !e.isPrimary) return;
    touchSelection.active = false;
    updateTouchSelection();
  };
  document.addEventListener('pointerup', finishTouch, { capture: true, passive: true });
  document.addEventListener('pointercancel', finishTouch, { capture: true, passive: true });
  document.addEventListener('selectionchange', () => {
    if (window.RT_OPTIONS_PREVIEW) return;
    if (!touchSelection) return;
    touchSelection.changed = true;
    updateTouchSelection();
  }, true);

  // 同一触摸手势可能补发兼容鼠标事件，不能让它覆盖选区定位。
  document.addEventListener('mouseup', (e) => {
    if (window.RT_OPTIONS_PREVIEW) return;
    if (e.composedPath && e.composedPath().includes(host)) return;
    if (touchSelection || e.sourceCapabilities?.firesTouchEvents) return;
    lastSelByKeyboard = false;
    if (lastMouse) { lastMouse.x = e.clientX; lastMouse.y = e.clientY; }
    else lastMouse = { x: e.clientX, y: e.clientY };
    onSelectionMaybeChanged();
  }, true);

  // 鼠标位置只能从事件里自己记（浏览器没有「查当前鼠标在哪」的接口）。
  // 光靠 mouseup 不够用：双击选段、Shift+点击、以及键盘改选区之后，手里那个坐标都是旧的。
  // 按钮那两个计时也挂在这儿 —— 别拆成 mouseenter / mouseleave：指针从按钮上移开时浏览器
  // 是 `mouseleave` 之后紧跟一个 `mousemove`，那个 mousemove 会顺手把「移开短计时」清掉
  // （于是「移开才消失」永远不生效）。一个事件源自己判断在不在按钮上，就没这个次序问题。
  document.addEventListener('mousemove', (e) => {
    if (window.RT_OPTIONS_PREVIEW) return;
    if (touchSelection || e.sourceCapabilities?.firesTouchEvents) return;
    if (lastMouse) { lastMouse.x = e.clientX; lastMouse.y = e.clientY; }
    else lastMouse = { x: e.clientX, y: e.clientY };
    if (!trigger.classList.contains('show')) return;

    if (e.composedPath && e.composedPath().includes(trigger)) {
      // 停在按钮上 = 人明显在看它，不计时。刚显示的那一下不算（按钮理论上不会压在指针
      // 底下，贴鼠标留了 MOUSE_GAP、翻边也留了；只有视口小到夹取兜不住时才可能）
      if (Date.now() - trigShownAt < 250) return;
      trigHovered = true;
      clearTriggerTimers();
      return;
    }
    // 从按钮上移开（刚才还停在上面）→ 走那个「很短的时间」；否则就是鼠标在动 → 重新起算
    if (trigHovered) { trigHovered = false; armTriggerLeave(); return; }
    // 已经在「移开」的倒计时里了：指针继续往别处走，别拿主计时把它盖掉。
    // 指针离开按钮是一**串** mousemove，不是一下 —— 盖掉的话「移开就消失」就变成
    // 按主计时消失了（kniph 实测：「移开后用的还是按钮自动消失时间」）。
    if (trigLeaveTimer) return;
    armTriggerIdle();
  }, { capture: true, passive: true });

  document.addEventListener('keyup', (e) => {
    if (window.RT_OPTIONS_PREVIEW) return;
    if (e.key === 'Shift' || e.key === 'Escape' || e.shiftKey) {
      stopTouchSelection();
      // 键盘改的选区：优先贴 caret；caret 量不到（Shadow DOM / 输入框）时保留最后鼠标位置兜底。
      if (e.key !== 'Escape') lastSelByKeyboard = true;
      onSelectionMaybeChanged();
    }
  }, true);

  document.addEventListener('mousedown', (e) => {
    if (window.RT_OPTIONS_PREVIEW) return;
    if (e.composedPath && e.composedPath().includes(host)) return;
    if (touchSelection || e.sourceCapabilities?.firesTouchEvents) return;
    hideTrigger();
  }, true);

  // 右键位置得自己记：contextMenus.onClicked 只给菜单项 id，不给坐标
  document.addEventListener('contextmenu', (e) => {
    if (window.RT_OPTIONS_PREVIEW) return;
    if (e.composedPath && e.composedPath().includes(host)) return;
    lastRightClick = { x: e.clientX, y: e.clientY };
  }, true);

  window.addEventListener('scroll', hideTrigger, { passive: true });

  /* ---- iframe 划词：收 frame-bridge.js 报上来的选区 ----
     坐标换算：叶子报「frame 内坐标」，trail 里是中间各层 iframe 的偏移；
     **第一层的偏移（iframe 元素在顶层的位置）由这里自己补** —— 叶子跨域查不到
     自己嵌在哪儿。顺手兼任来源校验：消息必须来自本页面里真实存在的 frame，
     页面伪造的直接忽略。 */
  window.addEventListener('message', (e) => {
    if (window.RT_OPTIONS_PREVIEW) return;
    const m = e.data;
    if (!m || e.source === window) return;
    if (m.type === RTProtocol.MSG.FRAME_DISMISS) {
      if (!prefs.frameBridge) return;
      let fromFrame = false;
      for (const f of document.querySelectorAll('iframe, frame')) {
        if (f.contentWindow === e.source) { fromFrame = true; break; }
      }
      if (fromFrame && panel.classList.contains('show') && prefs.panelPinned !== true) hidePanel();
      return;
    }
    if (m.type !== RTProtocol.MSG.FRAME_SELECTION) return;
    if (typeof m.text !== 'string' || m.text.length > 1000000) return;
    if (!prefs.frameBridge) return;

    let base = null;
    for (const f of document.querySelectorAll('iframe, frame')) {
      if (f.contentWindow === e.source) {
        const r = f.getBoundingClientRect();
        base = { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
        break;
      }
    }
    if (!base) return;

    const text = m.text;
    const rectIn = m.rect;
    const rectOk = rectIn && typeof rectIn === 'object' &&
      ['left', 'top', 'right', 'bottom'].every((k) => Number.isFinite(rectIn[k]));
    if (!text.trim() || !rectOk) {
      if (text.trim()) return; // 文本非空但坐标非法：忽略，别误清当前选区
      // frame 里的选区没了：只有顶层自己也没选区时才收按钮（别把顶层正用的选区顶掉）
      if (lastFrameSel) {
        lastFrameSel = null;
        if (!readSelection()) hideTrigger();
      }
      return;
    }

    /* 每层 iframe 的偏移只累加 left/top —— right/bottom 在 trail 里是**视口绝对值**，
       拿它当宽度再加一遍会让右下边界翻倍（多层嵌套时按钮跑偏）。 */
    let ox = base.left;
    let oy = base.top;
    const trail = Array.isArray(m.trail) ? m.trail.slice(0, 32) : [];
    for (const t of trail) {
      if (!t || !Number.isFinite(t.left) || !Number.isFinite(t.top)) continue;
      ox += t.left;
      oy += t.top;
    }
    const left = ox + rectIn.left;
    const top = oy + rectIn.top;
    const right = ox + rectIn.right;
    const bottom = oy + rectIn.bottom;
    const rect = { left, top, right, bottom };
    lastFrameSel = {
      text,
      anchor: { rect },
      touchRect: m.fromTouch === true ? rect : null,
      atMouse: false
    };
    onSelectionMaybeChanged();
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && panel.classList.contains('show')) {
      if (shadow.querySelector('.rt-select-menu:not([hidden])')) return;
      /* 设置页预览：Esc 可能是在关设置页自己的弹窗 / 下拉，不抢它。 */
      if (window.RT_OPTIONS_PREVIEW && document.querySelector('mdui-dialog[open], mdui-menu[open], mdui-dropdown[open]')) return;
      hidePanel();
    }
  }, true);

  trigger.addEventListener('mousedown', (e) => {
    // 保住页面选区，别让点击把选中内容清掉
    e.preventDefault();
    e.stopPropagation();
  });

  trigger.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    e.preventDefault();
    e.stopPropagation();
    trigger.click();
  });

  trigger.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    const text = trigger.dataset.pendingText || (readSelection() || {}).text || '';
    if (text) openWith(text, trigger.__anchor);
  });
