/**
 * background service worker
 * content script 受页面 CORS 约束，所以真正的请求都在这里发（扩展有 host_permissions，
 * 可以访问用户配置里的任意域名）。
 *
 * 端口协议（端口名 rt-translate）
 *   page → bg：{ type:'translate', text, configId, context }
 *              ｜ { type:'ocr', dataUrl?, reuse? }（dataUrl = 页面裁好的图；reuse = 重试，
 *                 接着用上一次那张，别去读剪切板）｜ { type:'abort' } ｜ { type:'hello' }
 *   bg → page：{ type:'ready', configs, activeConfigId, settings, targetLangs }
 *              ｜ { type:'start', configName, statusText } ｜ { type:'delta', text } ｜ { type:'done', result }
 *              ｜ { type:'fatal', message } ｜ { type:'ocr-status', message }
 *              ｜ { type:'ocr-text', text, provider, ms, bytes } ｜ { type:'ocr-error', message }
 *              ｜ { type:'ocr-image', dataUrl, bytes }（「禁用外置 OCR」时的直传）
 */

import './lib/protocol.js';
import './lib/lang-detect.js';
import { loadState, pickRequestConfig, canTranslateImage, normalizeHistoryMax, buildVars, commitStateOperation } from './lib/store.js';
import { requestChain, planRequestAttempts } from './lib/requests.js';
import { runRequest } from './lib/engine.js';
import {
  OCR_MENU_ID,
  ocrMenuItem,
  SHOT_MENU_ID,
  shotMenuItem,
  activeOcrProvider,
  runOcr
} from './lib/ocr.js';
import { readClipboardImage as readClipboardInPage, errText as clipErrText } from './lib/clipboard-read.js';
import { msg as tMsg, invalidateI18nCache } from './lib/i18n-msg.js';
import { localizePanelResult } from './lib/localize.js';
import { redactErrorText } from './lib/redact.js';
import { redactDetailText } from './lib/redact.js';
// 顶栏那个「目标语言」下拉的候选。页面那边 import 不了模块，只能这样捎过去，
// 免得在 content.js 里手抄一份 —— 加了语言两处就对不上了。
import { TARGET_PRESETS, targetCodeOf } from './lib/template.js';
import { normalizeTtsSource, isOnlineTtsSource, splitSpeechText, fetchTtsChunk, normalizeTtsPrefs, ttsPrefsFor, ttsVoiceFor } from './lib/tts.js';

/* 共享消息协议常量（lib/protocol.js：经典脚本挂 globalThis.RTProtocol，ESM 副作用导入后读取）。 */
const RTProtocol = globalThis.RTProtocol;

const PORT_NAME = RTProtocol.CHANNEL.TRANSLATE_PORT;
const MENU_ID = RTProtocol.MSG.TRANSLATE_SELECTION;
const BACKGROUND_STATE_OPTIONS = { localOnly: true, skipBaseline: true };

/* ---- 右键菜单 ---- */

/* in-flight 复用：安装/更新那次启动，顶层这一句和 onInstalled/onStartup 监听器**同时**跑 ——
   三个 removeAll/create 并发交错，A 的 removeAll 落在 B 的 create 之后会把刚建的菜单清没
   （create 撞重复 id 的报错又被 catch 吞掉），菜单就静默缺失。都等同一个 promise。 */
let menuPending = null;
function ensureMenu() {
  if (menuPending) return menuPending;
  menuPending = (async () => {
    try {
      await chrome.contextMenus.removeAll();
      const state = await loadState(BACKGROUND_STATE_OPTIONS);

      if (state.settings.contextMenu) {
        chrome.contextMenus.create({
          id: MENU_ID,
      title: await tMsg('menuTranslate', '用 RequestTranslate 翻译选中内容'),
          contexts: ['selection']
        });
      }

      // 截图那条和「翻译选中内容」分开管：选中翻译想关、截图翻译想留，是很正常的组合。
      // 描述由 lib/ocr.js 出（那条文案和 id 只有一份，测试也照它断言）。
      // **标题必须按当前界面语言传进去**：不传就用库里的中文常量，
      // 英文界面下右键菜单仍是中文（第七版 §3.7）。
    const ocrItem = ocrMenuItem(state.settings, await tMsg('menuOcrClipboard', '翻译剪切板中的截图'));
      if (ocrItem) chrome.contextMenus.create(ocrItem);

      // 「框选截图翻译」同样独立开关（settings.shotMenu），和剪切板那条可以同时开。
    const shotItem = shotMenuItem(state.settings, await tMsg('menuShotTranslate', '框选截图翻译'));
      if (shotItem) chrome.contextMenus.create(shotItem);
      /* 忽略 */
    } finally {
      menuPending = null;
    }
  })();
  return menuPending;
}

// Chromium returns relative paths; Firefox expands files to moz-extension URLs.
const extensionRoot = chrome.runtime.getURL('/');
const CONTENT_SCRIPT_FILES = (chrome.runtime.getManifest().content_scripts ?? [])
  .filter((script) => !script.all_frames)
  .map((script) => (script.js ?? []).map((file) => new URL(file, extensionRoot).pathname.slice(1)))
  .find((files) => files.includes('content.js')) ?? [];
const pendingContentInjections = new Map();

function ensureContentScript(tabId) {
  let pending = pendingContentInjections.get(tabId);
  if (!pending) {
    pending = chrome.scripting.executeScript({ target: { tabId }, files: CONTENT_SCRIPT_FILES })
      .finally(() => pendingContentInjections.delete(tabId));
    pendingContentInjections.set(tabId, pending);
  }
  return pending;
}

function isRestrictedPageUrl(url) {
  const s = String(url || '').trim();
  // When "tabs" permission is omitted or site access is "On click", Chromium hides Tab.url ("").
  // Never pre-block missing URLs as restricted pages; let captureVisibleTab / scripting verify via activeTab.
  if (!s) return false;
  if (/^(chrome|edge|about|devtools|view-source|chrome-extension|moz-extension|safari-extension):/i.test(s)) return true;
  const lower = s.toLowerCase();
  if (lower.startsWith('https://chromewebstore.google.com') ||
      lower.startsWith('https://chrome.google.com/webstore') ||
      lower.startsWith('https://microsoftedge.microsoft.com/addons') ||
      lower.startsWith('https://addons.mozilla.org')) {
    return true;
  }
  return !/^(https?|file):/i.test(s);
}

function isMissingReceiverError(err) {
  return /Receiving end does not exist|Could not establish connection|message port closed/i.test(String((err && err.message) || err || ''));
}

/* 回传 popup / 面板的 detail 在后台源头统一清洗：tab.url 或浏览器错误消息里可能带
   ?token= / session= / userinfo / fragment 凭据，popup 渲染时还会再洗一遍（双保险）。
   只遮蔽值、保留域名路径与参数名；入参为空时返回空串，调用处的兜底文案保证 detail 非空。 */
function cleanDetail(value) {
  return redactDetailText(value);
}

async function getActiveTab() {
  const [normalFocused] = await chrome.tabs.query({ active: true, lastFocusedWindow: true, windowType: 'normal' });
  if (normalFocused && typeof normalFocused.id === 'number') return normalFocused;
  const [focused] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (focused && typeof focused.id === 'number') return focused;
  const [current] = await chrome.tabs.query({ active: true, currentWindow: true });
  return current && typeof current.id === 'number' ? current : null;
}

async function resolveTargetTab(msg) {
  if (typeof msg?.tabId === 'number') {
    try {
      const tab = await chrome.tabs.get(msg.tabId);
      if (tab && typeof tab.id === 'number') return tab;
    } catch { /* fall through to active tab lookup */ }
  }
  return getActiveTab();
}

async function sendTabCommand(tab, payload) {
  if (!tab || typeof tab.id !== 'number') {
    return {
      ok: false,
      reason: RTProtocol.REASON.NO_TAB,
      error: await tMsg('popup_tab_unavailable', '未找到当前活动标签页。'),
      detail: cleanDetail(tab ? 'missing tab.id' : 'no active tab found')
    };
  }
  const tabUrl = tab.url || tab.pendingUrl || '';
  try {
    await chrome.tabs.sendMessage(tab.id, payload);
    return { ok: true };
  } catch (err) {
    const detail = String((err && err.message) || err || '');
    if (isRestrictedPageUrl(tabUrl)) {
      return {
        ok: false,
        reason: RTProtocol.REASON.UNSUPPORTED_PAGE,
        error: await tMsg('popup_page_unsupported', '当前页面属于浏览器内部页或受限页面，无法使用该操作，请在普通网页中使用。'),
        detail: cleanDetail(detail || tabUrl || 'tabs.sendMessage failed')
      };
    }
    if (isMissingReceiverError(err) && CONTENT_SCRIPT_FILES.length && chrome.scripting?.executeScript) {
      try {
        await ensureContentScript(tab.id);
        await chrome.tabs.sendMessage(tab.id, payload);
        return { ok: true };
      } catch (injectErr) {
        const injectDetail = String((injectErr && injectErr.message) || injectErr || '');
        if (/Cannot access|extensions gallery|cannot be scripted/i.test(injectDetail) ||
            injectDetail.includes('chrome://') || injectDetail.includes('edge://') ||
            /^(chrome|edge|about|devtools):/i.test(tabUrl)) {
          return {
            ok: false,
            reason: RTProtocol.REASON.UNSUPPORTED_PAGE,
            error: await tMsg('popup_page_unsupported', '当前页面属于浏览器内部页或受限页面，无法使用该操作，请在普通网页中使用。'),
            detail: cleanDetail(injectDetail || detail || tabUrl || 'scripting.executeScript rejected')
          };
        }
        return {
          ok: false,
          reason: RTProtocol.REASON.NEED_REFRESH,
          error: await tMsg('popup_page_refresh', '当前网页尚未注入脚本或扩展刚更新，请刷新网页后重试。'),
          detail: cleanDetail(injectDetail || detail || tabUrl || 'scripting.executeScript failed')
        };
      }
    }
    return {
      ok: false,
      reason: RTProtocol.REASON.NEED_REFRESH,
      error: await tMsg('popup_page_refresh', '当前网页尚未注入脚本或扩展刚更新，请刷新网页后重试。'),
      detail: cleanDetail(detail || tabUrl || 'tabs.sendMessage failed')
    };
  }
}

async function dispatchClipboardOcr(tab, via = '') {
  return sendTabCommand(tab, via ? { type: RTProtocol.MSG.OCR_CLIPBOARD, via } : { type: RTProtocol.MSG.OCR_CLIPBOARD });
}

async function dispatchShotTranslate(tab, { relayCaptureErrorToTab = false } = {}) {
  if (!tab || typeof tab.id !== 'number') {
    return {
      ok: false,
      reason: RTProtocol.REASON.NO_TAB,
      error: await tMsg('popup_tab_unavailable', '未找到当前活动标签页。'),
      detail: cleanDetail(tab ? 'missing tab.id' : 'no active tab found')
    };
  }
  const tabUrl = tab.url || tab.pendingUrl || '';
  if (!relayCaptureErrorToTab && isRestrictedPageUrl(tabUrl)) {
    return {
      ok: false,
      reason: RTProtocol.REASON.UNSUPPORTED_PAGE,
      error: await tMsg('popup_page_unsupported', '当前页面属于浏览器内部页或受限页面，无法使用该操作，请在普通网页中使用。'),
      detail: cleanDetail(tabUrl || 'restricted url')
    };
  }
  let dataUrl;
  try {
    dataUrl = typeof tab.windowId === 'number'
      ? await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' })
      : await chrome.tabs.captureVisibleTab({ format: 'png' });
  } catch (err) {
    const detail = String((err && err.message) || err || '');
    if (relayCaptureErrorToTab) {
      /* 这条 error 会被 content 侧直接拼进截图失败状态栏，先在后台源头洗一遍。 */
      await chrome.tabs.sendMessage(tab.id, { type: RTProtocol.MSG.SHOT_TRANSLATE, error: cleanDetail(detail) }).catch(() => {});
    }
    if (isRestrictedPageUrl(tabUrl) || /Cannot access|extension manifest/i.test(detail) ||
        detail.includes('chrome://') || detail.includes('edge://')) {
      return {
        ok: false,
        reason: RTProtocol.REASON.UNSUPPORTED_PAGE,
        error: await tMsg('popup_page_unsupported', '当前页面属于浏览器内部页或受限页面，无法使用该操作，请在普通网页中使用。'),
        detail: cleanDetail(detail || tabUrl || 'captureVisibleTab restricted')
      };
    }
    return {
      ok: false,
      reason: RTProtocol.REASON.CAPTURE_FAILED,
      error: await tMsg('popup_page_capture_failed', '无法截取当前标签页画面，请确认标签页可见且未被系统限制。'),
      detail: cleanDetail(detail || tabUrl || 'captureVisibleTab failed')
    };
  }
  return sendTabCommand(tab, { type: RTProtocol.MSG.SHOT_TRANSLATE, dataUrl });
}

/* 全局快捷键（可在 edge://extensions/shortcuts 改）：选区在页面那边，后台只转发；
   框选截图要先 captureVisibleTab —— **必须赶在这次按键的手势里截**，
   对没有 <all_urls> 的页面，captureVisibleTab 靠的就是这次手势授予的 activeTab，
   拖完框再截就晚了（和右键菜单那条同一个原因）。 */
chrome.commands.onCommand.addListener(async (command) => {
  try {
    const tab = await getActiveTab();
    if (!tab) return;

    if (command === 'translate-selection') {
      await chrome.tabs.sendMessage(tab.id, { type: RTProtocol.MSG.HOTKEY_TRANSLATE });
      return;
    }
    if (command === 'ocr-clipboard') {
      // via 标记：快捷键没有右键上下文，content 端别用陈旧的 lastRightClick 定面板
      await dispatchClipboardOcr(tab, 'hotkey');
      return;
    }
    if (command === 'shot-translate') {
      await dispatchShotTranslate(tab, { relayCaptureErrorToTab: true });
    }
  } catch {
    /* 页面没注入 content script（浏览器内部页等）—— 静默 */
  }
});

chrome.runtime.onInstalled.addListener(() => {
  ensureMenu();
});
chrome.runtime.onStartup.addListener(() => {
  ensureMenu();
});
ensureMenu();

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (!tab || tab.id == null) return;

  if (info.menuItemId === MENU_ID) {
    const text = (info.selectionText || '').trim();
    if (!text) return;
    chrome.tabs.sendMessage(tab.id, { type: RTProtocol.MSG.TRANSLATE_SELECTION, text }).catch(() => {
      /* 页面没有 content script（chrome:// 之类），忽略 */
    });
    return;
  }

  // 「翻译剪切板中的截图」：剪切板在 content script 那边读不到，
  // 所以只让页面开个面板等着，读取和识别都由这里做，结果再回传过去。
  if (info.menuItemId === OCR_MENU_ID) {
    dispatchClipboardOcr(tab);
    return;
  }

  // 「框选截图翻译」：先把当前视口截下来发给页面，框选和裁剪都在页面那边做。
  // 截图必须赶在这次点击里做 —— 对没有 <all_urls> 的页面，captureVisibleTab
  // 靠的是这次手势授予的 activeTab，拖完框再截就晚了。
  if (info.menuItemId === SHOT_MENU_ID) {
    dispatchShotTranslate(tab, { relayCaptureErrorToTab: true });
  }
});

/* ---- 页面缩放 & Popup 快捷操作 ---- */
/* 网页缩放（Ctrl + 加减号）会把页面里所有 fixed 定位的东西一起放大，
   内容脚本自己看不到缩放比，只能由这里查出来告诉它，那边再做反向补偿。
   zoom 相关的 tabs 方法不需要额外的权限声明。 */

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg) return false;

  if (msg.type === RTProtocol.MSG.POPUP_OCR_CLIPBOARD) {
    if (!sender || sender.id !== chrome.runtime.id) {
      sendResponse({ ok: false, reason: RTProtocol.REASON.FORBIDDEN });
      return false;
    }
    resolveTargetTab(msg)
      .then((tab) => dispatchClipboardOcr(tab, 'popup'))
      .then(sendResponse, (err) => sendResponse({ ok: false, reason: RTProtocol.REASON.UNEXPECTED, error: cleanDetail(String((err && err.message) || err || '')) }));
    return true;
  }

  if (msg.type === RTProtocol.MSG.POPUP_UPLOAD_IMAGE) {
    if (sender?.url !== chrome.runtime.getURL('popup.html')) return false;
    if (typeof msg.dataUrl !== 'string' || !/^data:image\/(?:jpeg|png|webp);base64,./.test(msg.dataUrl)) {
      sendResponse({ ok: false, reason: RTProtocol.REASON.INVALID_IMAGE });
      return false;
    }
    resolveTargetTab(msg)
      .then(tab => sendTabCommand(tab, { type: RTProtocol.MSG.TRANSLATE_IMAGE, dataUrl: msg.dataUrl }))
      .then(sendResponse, err => sendResponse({ ok: false, reason: RTProtocol.REASON.UNEXPECTED, error: cleanDetail(String(err?.message || err)) }));
    return true;
  }

  if (msg.type === RTProtocol.MSG.POPUP_SHOT_TRANSLATE) {
    if (!sender || sender.id !== chrome.runtime.id) {
      sendResponse({ ok: false, reason: RTProtocol.REASON.FORBIDDEN });
      return false;
    }
    resolveTargetTab(msg)
      .then((tab) => dispatchShotTranslate(tab))
      .then(sendResponse, (err) => sendResponse({ ok: false, reason: RTProtocol.REASON.UNEXPECTED, error: cleanDetail(String((err && err.message) || err || '')) }));
    return true;
  }

  if (msg && msg.type === RTProtocol.MSG.STATE_WRITE) {
    if (!sender || sender.id !== chrome.runtime.id) {
      sendResponse({ ok: false, error: RTProtocol.REASON.FORBIDDEN });
      return false;
    }
    commitStateOperation(msg.operation, { localOnly: true })
      .then((state) => sendResponse({ ok: true, ...(msg.returnState ? { state } : {}) }))
      .catch((err) => sendResponse({ ok: false, error: cleanDetail(String((err && err.message) || err)) }));
    return true;
  }

  if (msg && msg.type === RTProtocol.MSG.CAPTURE) {
    /* 框选截图期间页面滚过：松手那一刻让页面来要一张新的（content.js 的 shotBitmapAtRelease）。 */
    if (!sender || sender.id !== chrome.runtime.id) {
      sendResponse({ error: RTProtocol.REASON.FORBIDDEN });
      return false;
    }
    const windowId = sender.tab ? sender.tab.windowId : null;
    if (typeof windowId !== 'number') {
      sendResponse({ error: RTProtocol.REASON.NO_WINDOW });
      return false;
    }

    chrome.tabs.captureVisibleTab(windowId, { format: 'png' })
      .then((dataUrl) => sendResponse({ dataUrl }))
      .catch((err) => sendResponse({ error: cleanDetail(String((err && err.message) || err)) }));
    return true; // 异步回复，保持通道打开
  }

  if (!msg || msg.type !== RTProtocol.MSG.GET_ZOOM) return false;

  const tabId = sender && sender.id === chrome.runtime.id && sender.tab ? sender.tab.id : null;
  if (typeof tabId !== 'number') {
    sendResponse(1);
    return false;
  }

  chrome.tabs
    .getZoom(tabId)
    .then((z) => sendResponse(typeof z === 'number' && z > 0 ? z : 1))
    .catch(() => sendResponse(1));
  return true; // 异步回复，保持通道打开
});

chrome.tabs.onZoomChange.addListener((info) => {
  if (!info || typeof info.tabId !== 'number') return;
  chrome.tabs.sendMessage(info.tabId, { type: RTProtocol.MSG.ZOOM, zoom: info.newZoomFactor }).catch(() => {
    /* 页面没有内容脚本（chrome:// 之类），忽略 */
  });
});

/* ---- 剪切板里的截图 ---- */
/* service worker 里没有 navigator.clipboard（也没有 DOM），读剪切板只能借
   offscreen 文档。它是**用完就关**的：这台机器内存本来就紧，
   常驻一个隐藏页面不划算（创建一次几十毫秒，能接受）。 */

const OFFSCREEN_PATH = 'offscreen.html';

/**
 * 这台浏览器有没有 offscreen API —— 也就是「后台是不是没有 DOM 的 service worker」。
 * Chromium：有。火狐：没有（它的后台是事件页，自己就有 DOM，不需要 offscreen）。
 */
function hasOffscreen() {
  return !!(chrome.offscreen && chrome.offscreen.createDocument);
}

/** 同一时刻只允许一次创建 —— createDocument 是异步的，前后脚来两次会撞车 */
let offscreenPending = null;
/** 正在用 offscreen 文档的任务数（读剪切板 / 在线朗读）；归零才关文档，免得一边用一边被另一边关掉 */
let offscreenRefs = 0;

async function ensureOffscreen() {
  if (offscreenPending) {
    await offscreenPending;
    return;
  }
  offscreenPending = (async () => {
    try {
      await chrome.offscreen.createDocument({
        url: OFFSCREEN_PATH,
        reasons: ['CLIPBOARD', 'AUDIO_PLAYBACK'],
        justification: '读取剪切板里的截图，并播放在线朗读语音'   // 权限提示，必须是扩展所在语言的原文
      });
    } catch (err) {
      // 已经有一个开着了（正常情况下不会走到这儿，就当复用）
      if (!/single offscreen/i.test(String((err && err.message) || err))) throw err;
    }
  })();
  try {
    await offscreenPending;
  } finally {
    offscreenPending = null;
  }
}

/** 借用 offscreen 文档；返回的 release 调完、最后一个借用者也放掉时才真正关闭。 */
async function acquireOffscreen() {
  await ensureOffscreen();
  offscreenRefs += 1;
  let released = false;
  return async () => {
    if (released) return;
    released = true;
    offscreenRefs = Math.max(0, offscreenRefs - 1);
    if (offscreenRefs === 0) {
      try {
        await chrome.offscreen.closeDocument();
      } catch {
        /* 已经关了 */
      }
    }
  };
}

/**
 * 跟 offscreen 说句话。
 * 文档刚创建好、里面的脚本可能还没挂上监听，第一次会连不上 —— 等一下再试一次。
 */
async function askOffscreen(msg) {
  const payload = { ...msg, target: RTProtocol.CHANNEL.OFFSCREEN_TARGET };
  try {
    return await chrome.runtime.sendMessage(payload);
  } catch {
    await new Promise((r) => setTimeout(r, 200));
    return await chrome.runtime.sendMessage(payload);
  }
}

/**
 * 读一张剪切板里的图。
 * 返回 { ok:true, dataUrl, bytes } 或 { ok:false, reason:'no-image'|'unavailable' }。
 *
 * **串行化**：两次快速右键会前后脚进来 —— A 读完在 finally 关掉 offscreen 文档时
 * B 正处在 ensureOffscreen 与 askOffscreen 之间，消息打到一个已关闭的文档上
 * 重试也救不回来，报「剪切板不可用」而剪切板里明明有图。排队挨个读。
 */
let clipboardRead = Promise.resolve();
function readClipboardImage() {
  const run = async () => {
    /* 火狐的 MV3 后台是**事件页**（一个隐藏的 HTML 页面），本身就有 DOM，
       直接读剪切板即可 —— 它没有 chrome.offscreen 这个 API。
       Chromium 的 service worker 没有 DOM，只能借 offscreen 文档。
       两边跑的是同一份读取逻辑（lib/clipboard-read.js）。 */
    if (!hasOffscreen()) {
      try {
        return await readClipboardInPage(document);
      } catch (err) {
        return { ok: false, reason: RTProtocol.REASON.UNAVAILABLE, error: cleanDetail(clipErrText(err)) };
      }
    }
    const release = await acquireOffscreen();
    try {
      const r = await askOffscreen({ type: RTProtocol.MSG.OFFSCREEN_READ_IMAGE });
      if (!r) return { ok: false, reason: RTProtocol.REASON.UNAVAILABLE };
      return r;
    } catch (err) {
      return { ok: false, reason: RTProtocol.REASON.UNAVAILABLE, error: cleanDetail(String((err && err.message) || err)) };
    } finally {
      await release();
    }
  };
  clipboardRead = clipboardRead.then(run, run);
  return clipboardRead;
}

/* ---- 在线朗读（默认 FreeTTS；自定义 TTS 也走这里；Edge 内置 / 系统语音由页面 speechSynthesis 播放） ---- */

let activeTts = null;

function ttsStopOffscreen() {
  if (!hasOffscreen()) return;
  try {
    const p = chrome.runtime.sendMessage({
      target: RTProtocol.CHANNEL.OFFSCREEN_TARGET,
      type: RTProtocol.MSG.OFFSCREEN_TTS_STOP
    });
    if (p && typeof p.catch === 'function') p.catch(() => {});
  } catch { /* 没有 offscreen 文档 / 已关闭 */ }
}

function stopTtsJob(job, notify = true) {
  if (!job || job !== activeTts) return;
  job.stopped = true;
  activeTts = null;
  try { job.controller.abort(); } catch { /* ignore */ }
  if (hasOffscreen()) {
    ttsStopOffscreen();
  } else if (typeof job.stopAudio === 'function') {
    try { job.stopAudio(); } catch { /* ignore */ }
  }
  if (notify) job.safePost({ type: RTProtocol.MSG.TTS_STATE, id: job.id, state: 'stopped' });
}

/** 播一片音频；结束后 resolve { ok:true } / { ok:false, code }（被停止时 { ok:true, stopped:true }）。 */
function playTtsDataUrl(job, dataUrl) {
  if (hasOffscreen()) {
    return askOffscreen({
      type: RTProtocol.MSG.OFFSCREEN_TTS_PLAY,
      dataUrl,
      speed: job.speed,
      volume: job.volume
    }).then((r) => r || { ok: false, code: 'audio-unavailable' });
  }
  /* 火狐：后台是事件页，本身就有 DOM，直接 new Audio，不借用 offscreen。 */
  return new Promise((resolve) => {
    const audio = new Audio(dataUrl);
    try {
      audio.playbackRate = job.speed;
      audio.volume = job.volume;
    } catch { /* ignore */ }
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      job.stopAudio = null;
      audio.onended = null;
      audio.onerror = null;
      resolve(result);
    };
    job.stopAudio = () => {
      try { audio.pause(); audio.removeAttribute('src'); audio.load?.(); } catch { /* ignore */ }
      finish({ ok: true, stopped: true });
    };
    audio.onended = () => finish({ ok: true });
    audio.onerror = () => finish({ ok: false, code: 'audio-unavailable' });
    Promise.resolve().then(() => audio.play()).catch((err) => {
      finish({ ok: false, code: err && err.name === 'NotAllowedError' ? 'not-allowed' : 'audio-unavailable' });
    });
  });
}

async function runTtsJob(job, { text, lang, source, prefs }) {
  let release = null;
  const fail = (code) => {
    if (job !== activeTts) return;
    activeTts = null;
    job.safePost({ type: RTProtocol.MSG.TTS_STATE, id: job.id, state: 'error', code: code || 'failed' });
  };
  try {
    if (hasOffscreen()) release = await acquireOffscreen();
    if (job.stopped || job !== activeTts) return;
    const state = await loadState(BACKGROUND_STATE_OPTIONS);
    if (job.stopped || job !== activeTts) return;
    const base = ttsPrefsFor(state.settings, lang);
    const effective = normalizeTtsPrefs({ ...base, ...(prefs && typeof prefs === 'object' ? prefs : {}), source }, source);
    job.speed = effective.speed;
    job.volume = effective.volume;
    const chunks = splitSpeechText(text);
    if (!chunks.length) {
      fail('failed');
      return;
    }
    for (const chunk of chunks) {
      if (job.stopped || job !== activeTts) return;
      let audio;
      if (source === 'freetts') {
        audio = await fetchTtsChunk('freetts', chunk, lang, {
          signal: job.controller.signal,
          voice: ttsVoiceFor(lang, 'freetts', effective.voice)
        });
      } else {
        const vars = buildVars(state, chunk, {}, lang);
        const voice = effective.voice || 'alloy';
        audio = await fetchTtsChunk('custom', chunk, lang, {
          signal: job.controller.signal,
          custom: {
            template: state.settings.ttsCustomRequest,
            apiKey: state.settings.ttsCustomApiKey || vars.apiKey || '',
            vars: {
              ...vars,
              ttsApiKey: state.settings.ttsCustomApiKey || '',
              voice,
              speed: String(effective.speed),
              volume: String(effective.volume),
              lang: targetCodeOf(lang || state.settings.targetLang, 'ZH-HANS'),
              langCode: targetCodeOf(lang || state.settings.targetLang, 'ZH-HANS')
            }
          }
        });
      }
      if (job.stopped || job !== activeTts) return;
      if (!audio.ok) {
        if (audio.code !== 'aborted') fail(audio.code || 'network');
        return;
      }
      const played = await playTtsDataUrl(job, audio.dataUrl);
      if (job.stopped || job !== activeTts) return;
      if (!played.ok) {
        if (!played.stopped) fail(played.code || 'audio-unavailable');
        return;
      }
    }
    if (job === activeTts) {
      activeTts = null;
      job.safePost({ type: RTProtocol.MSG.TTS_STATE, id: job.id, state: 'ended' });
    }
  } catch (err) {
    if (!job.stopped) fail('network');
  } finally {
    if (release) await release();
  }
}

/* ---- 翻译记录 ---- */

/** 所有 state 写入都走 store 的后台队列，这里只描述「插到最新 history 头部」这一件事。 */
function appendHistory(entry, max) {
  return commitStateOperation({ type: 'appendHistory', entry, max }, { localOnly: true }).catch((err) => {
    /* 记不了就不记，别影响出结果；但至少留一条日志，避免配额满时完全静默。 */
    console.warn('[RT] 写入翻译历史失败', err);
  });
}

/* ---- 翻译端口 ---- */

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== PORT_NAME) return;
  if (!port.sender || port.sender.id !== chrome.runtime.id) return;

  /* 翻译的「一笔」= 一次触发可以同时跑几条配置（面板的对比槽位）。
     runBatch 是批次号：新一次翻译 +1，旧批次的回包全丢（老 seq 的单值逻辑
     撑不住并发 —— 每条配置得能各跑各的）。
     runCtrls 里每条配置一个 controller：面板关掉 / 新一次翻译 / 端口断开，全都要停。 */
  let runBatch = 0;
  /** @type {Map<string, AbortController>} */
  const runCtrls = new Map();
  /* 每条配置自己的代号：partial 请求不换批次，靠它判断「同一条的旧请求已作废」。 */
  const runVersions = new Map();
  // OCR 识别用的是自己那个 —— 翻译和识别是前后脚两件事，抢同一个会让「先到的那个 abort
  // 把后到的那个一起杀掉」（面板关掉时两条都得停，所以 abort 消息两个都发）
  let ocrController = null;
  // OCR 单独计数：识别是前后脚另一件事，和翻译的批次号互不干扰
  let ocrSeq = 0;
  /* 上一次真正用过的截图（{ ok:true, dataUrl, bytes }）。「重试」要的是**重发刚才那张**，
     不是再翻一遍剪切板 —— 用户在那之后可能又复制了别的东西。放在端口作用域里：
     一个页面一份，不跟别的标签页串。SW 被回收 / 端口重建后这里会空，那时退回读剪切板。 */
  let lastShot = null;

  /** 这次请求带图吗（图片直传 / 截图直传同一判据） */
  const hasImageInContext = (m) => !!(m.context && m.context.image);

  /** 把 result 里的 error / warnings 按当前语言渲染一次（边界层做，显示层拿到的都是串）。 */
  /** 错误对象（可能带 i18n code）按当前语言渲染。 */
  async function localizeErr(err) {
    if (!err) return '';
    const raw = err.message ? err.message : String(err);
    return err.code ? tMsg(err.code, raw, err.extra != null ? [err.extra] : []) : raw;
  }

  const safePost = (msg) => {
    try {
      port.postMessage(msg);
    } catch {
      /* 端口已断开 */
    }
  };

  port.onMessage.addListener((msg) => {
    handleMessage(msg).catch(async (err) => {
      const ocr = msg && msg.type === RTProtocol.MSG.OCR;
      const configId = msg && (msg.configId || (Array.isArray(msg.configIds) ? msg.configIds[0] : ''));
      safePost({
        type: ocr ? RTProtocol.MSG.OCR_ERROR : RTProtocol.MSG.FATAL,
        ...(configId ? { configId } : {}),
        message: cleanDetail((await localizeErr(err).catch(() => '')) ||
          ('后台处理失败：' + ((err && err.message) || String(err))))
      });
    });
  });

  async function handleMessage(msg) {
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === RTProtocol.MSG.ABORT) {
      /* 指定 configId = 只中止这一条（面板删掉某个在飞槽）。
         其它槽还在同一批里，不能 ++runBatch —— 那会把它们的回包一起判废。
         identity 检查负责堵住「请求刚好在 abort 前收完」的窄窗口。 */
      const onlyId = msg.configId ? String(msg.configId) : '';
      if (onlyId) {
        runVersions.set(onlyId, (runVersions.get(onlyId) || 0) + 1);
        const c = runCtrls.get(onlyId);
        if (c) c.abort();
        if (runCtrls.get(onlyId) === c) runCtrls.delete(onlyId);
        return;
      } else {
        /* 整批中止（关面板 / 新一次翻译）：批次号和 signal 两道一起。 */
        runBatch += 1;
        for (const c of runCtrls.values()) c.abort();
        runCtrls.clear();
      }
      ocrSeq += 1;
      if (ocrController) ocrController.abort();
      ocrController = null;
      return;
    }

    if (msg.type === RTProtocol.MSG.TTS_STOP) {
      stopTtsJob(activeTts, true);
      return;
    }

    if (msg.type === RTProtocol.MSG.TTS_SPEAK) {
      const id = String(msg.id || '');
      const source = normalizeTtsSource(msg.source);
      const text = String(msg.text || '').trim();
      if (!id || !isOnlineTtsSource(source) || !text) {
        if (id) safePost({ type: RTProtocol.MSG.TTS_STATE, id, state: 'error', code: 'failed' });
        return;
      }
      // 全局同一时刻只播一条在线朗读：新点一条先停掉旧的，再通知旧页面的按钮复位。
      stopTtsJob(activeTts, true);
      const job = {
        id,
        port,
        controller: new AbortController(),
        stopped: false,
        safePost
      };
      activeTts = job;
      runTtsJob(job, { text, lang: msg.lang, source, prefs: msg.prefs }).catch(() => {});
      return;
    }

    if (msg.type === RTProtocol.MSG.HELLO) {
      const state = await loadState(BACKGROUND_STATE_OPTIONS);
      safePost({
        type: RTProtocol.MSG.READY,
        /* img = 这条配置能不能翻图（图片请求模板非空）—— 面板顶栏在「图片直传」那一屏
           只列这些。判据收在 lib/store.js 的 canTranslateImage 一处，别在这手写一遍。 */
        configs: state.configs.map((c) => ({ id: c.id, name: c.name, img: canTranslateImage(c) })),
        activeConfigId: state.activeConfigId,
        // 图片模式下顶栏下拉显示 / 改的就是它（和设置页 OCR 栏那份列表同一个选中项）
        imageConfigId: state.ocr.imageConfigId,
        settings: state.settings,
        targetLangs: TARGET_PRESETS
      });
      return;
    }

    /* 框选和上传直接传入图片，剪切板由这里读取。三个入口共用识别和直传流程。
       设置里勾了「禁用外置 OCR」时改成「直传」：不做识别，
       把图片原样送回去，由页面塞进当前那条翻译请求（模型自己会看图）。 */
    if (msg.type === RTProtocol.MSG.OCR) {
      const mySeq = ++ocrSeq;

      const state = await loadState(BACKGROUND_STATE_OPTIONS);
      /* loadState 有 IO —— 期间又来了一条 ocr 的话这条已经作废了，
         到下面才判会白发一句 ocr-status、白开关一次 offscreen 文档。 */
      if (mySeq !== ocrSeq) return;
      const toModel = state.ocr.disabled === true;
      const provider = toModel ? null : activeOcrProvider(state.ocr);
      if (!toModel && !provider) {
        safePost({ type: RTProtocol.MSG.OCR_ERROR, message: await tMsg('bg_no_ocr_provider', '还没有配置 OCR 供应商，去设置页的「OCR」里加一条') });
        return;
      }

      // 直接传入的图片按 base64 比例估算字节数，供诊断展示。
      const passed = typeof msg.dataUrl === 'string' && msg.dataUrl.startsWith('data:image/');
      let shot;
      if (passed) {
        shot = { ok: true, dataUrl: msg.dataUrl, bytes: Math.round(msg.dataUrl.length * 3 / 4) };
      } else if (msg.reuse && lastShot) {
        shot = lastShot;
      } else {
        safePost({ type: RTProtocol.MSG.OCR_STATUS, message: await tMsg('bg_reading_clipboard', '正在读取剪切板…') });
        try {
          shot = await readClipboardImage();
        } catch (err) {
          shot = { ok: false, reason: RTProtocol.REASON.UNAVAILABLE, error: cleanDetail(String((err && err.message) || err)) };
        }
      }
      if (mySeq !== ocrSeq) return;

      if (!shot || !shot.ok) {
        const reason = (shot && shot.reason) || RTProtocol.REASON.UNAVAILABLE;
        safePost({
          type: RTProtocol.MSG.OCR_ERROR,
          message: reason === RTProtocol.REASON.NO_IMAGE
            ? await tMsg('bg_no_image', '剪切板里没有图片')
            : (await tMsg('bg_clip_unavailable', '读不到剪切板，浏览器没放开剪贴板权限？')) +
              ((shot && shot.error) ? ' — ' + shot.error : '')
        });
        return;
      }
      lastShot = shot;

      if (toModel) {
        safePost({ type: RTProtocol.MSG.OCR_IMAGE, dataUrl: shot.dataUrl, bytes: shot.bytes });
        return;
      }

      safePost({ type: RTProtocol.MSG.OCR_STATUS, message: await tMsg('bg_recognizing', '正在识别截图 ($1$)…', [provider.name]) });

      let out;
      try {
        if (ocrController) ocrController.abort();
        ocrController = new AbortController();
        // vars 里带用户变量（{{apiKey}} 这类）。image / imageBase64 / imageUrlEncoded
        // 由 fillOcrTemplate 用真截图覆盖，这里的空串不起作用
        out = await runOcr({
          provider,
          dataUrl: shot.dataUrl,
          vars: buildVars(state, '', {}),
          signal: ocrController.signal
        });
      } catch (err) {
        if (mySeq === ocrSeq) {
          safePost({ type: RTProtocol.MSG.OCR_ERROR, message: cleanDetail((err && err.message) || String(err)) });
        }
        return;
      }

      if (mySeq !== ocrSeq) return;
      safePost({
        type: RTProtocol.MSG.OCR_TEXT,
        text: out.text,
        provider: provider.name,
        ms: out.ms,
        bytes: shot.bytes
      });
      return;
    }

    if (msg.type === RTProtocol.MSG.TRANSLATE) {
      /* 一次翻译可以同时跑几条配置（面板的对比槽位）：configIds 有值就用它；
         没有就退回单条 configId —— 老路径就是一个元素的数组，行为一个字节不变。 */
      /* **必须去重**：runCtrls 以 id 为 key —— 同一 id 进来两次，后一个 controller
         会顶掉前一个，先完成那次 delete 又把仍在跑的那条摘走，新批次 abort 不到它。 */
      const ids = [...new Set((Array.isArray(msg.configIds) && msg.configIds.length
        ? msg.configIds
        : [msg.configId]).map((x) => String(x || '')))].filter(Boolean);

      /* full = 新原文 / 换语言 / 整组重翻：旧批次全部作废。
         partial = 单条重试 / 临时加一条：只中止被替换的那几条，其它槽继续飞。
         两条路都靠「批次号 + 每条自己的代号 + controller identity」判废，堵住 abort 窄窗口。 */
      const partial = msg.partial === true;
      const myBatch = partial ? runBatch : ++runBatch;
      const versions = new Map();
      for (const id of ids) {
        const v = (runVersions.get(id) || 0) + 1;
        runVersions.set(id, v);
        versions.set(id, v);
      }
      if (partial) {
        for (const id of ids) {
          const c = runCtrls.get(id);
          if (c) c.abort();
          if (runCtrls.get(id) === c) runCtrls.delete(id);
        }
      } else {
        for (const c of runCtrls.values()) c.abort();
        runCtrls.clear();
      }

      const state = await loadState(BACKGROUND_STATE_OPTIONS);
      /* 等存档期间又来了一次 full：这一条已经过期，别再白发请求。 */
      if (myBatch !== runBatch) return;
      // Math.max 兜负数 —— 手改存档/导入文件塞进 -5 的话，slice(0,-5) 会从尾部倒砍
      const text = String(msg.text || '').slice(0, Math.max(1, Number(state.settings.maxChars) || 8000));
      /* 源语言 == 目标语言时改翻成第二语言（默认英语，可在设置里选/关闭）。
         源语言检测可能等浏览器 CLD 最多 150ms，await 后要再确认这一批没被新请求顶掉。 */
      const translateContext = msg.context || {};
      let effectiveTarget = state.settings.targetLang || '';
      const secondLang = String(state.settings.secondLang || '').trim().toUpperCase();
      if (secondLang && secondLang !== 'OFF') {
        try {
          const srcLang = await RTLangDetect.detectLang(text);
          effectiveTarget = RTLangDetect.resolveTargetLang(
            state.settings.targetLang, state.settings.secondLang, srcLang
          );
        } catch (_) { /* 检测失败就按原目标语言翻译 */ }
      }
      if (myBatch !== runBatch) return;
      const vars = buildVars(state, text, translateContext, effectiveTarget);

      /* 每条配置各跑各的：互不等待、互不影响（某条挂了其余照常出结果）。
         回包统统带 configId —— 面板按它把结果放进对应的槽位；
         没有 configId 的老回包按「第一条」处理（面板端兼容）。 */
      const runOne = async (wantId) => {
        if (myBatch !== runBatch || runVersions.get(wantId) !== versions.get(wantId)) return;
        // 图片直传（勾了「禁用外置 OCR」）时用的是 OCR 栏里选定的那条**图片配置**，
        // 和顶栏那条（翻文字用的）互不干扰 —— 规则和兜底都在 pickRequestConfig 里
        /* 第 4 个参数 = 这次是不是多槽对比（ids.length > 1）。图片模式下它决定
           是「一律用 imageConfigId」（单条）还是「每槽用自己的配置」（多槽）。 */
        const config = pickRequestConfig(state, wantId, !!(msg.context && msg.context.image), ids.length > 1);
        if (!config) {
      safePost({ type: RTProtocol.MSG.FATAL, configId: wantId, message: await tMsg('bg_no_config', '没有任何可用配置，请先到设置页新建一条') });
          return;
        }
        /* 注意：这条路径还没 set 进 runCtrls，不需要清理（见下面 set 的位置）。 */
        /* runCtrls 与所有回包都用 **wantId**（面板槽位的身份），不是解析后的
           config.id：图片直传时多个不同 wantId 会经 pickRequestConfig 落到同一条
           实际配置，若以它作 key 就会互盖、先完成者摘掉仍在跑的那条，
           回包也因 configId 不是槽 id 而认不到槽。 */
        const ctrl = new AbortController();
        runCtrls.set(wantId, ctrl);
        // 本次作废的判据：整批过期、同一条被新请求替换、或这条被 abort
        const alive = () => myBatch === runBatch
          && runVersions.get(wantId) === versions.get(wantId)
          && runCtrls.get(wantId) === ctrl
          && !ctrl.signal.aborted;

        /* ---- 两层「换一个再试」 ----
           外层：一条配置里可以挂几条**后备请求**，主请求挂了就按顺序试下一条
                 （勾是唯一的开关，一条都没勾时退回主请求 —— 见 lib/store.js 的 requestChain）。
           内层：管模型的那个变量填了多行时，这条请求自己还会换一个 model 再试。
                 「哪个变量管模型」由**这条请求的模板**决定（模板里名字含 model 的占位符，
                 见 lib/template.js 的 modelVarFor）—— 一个人可以同时存着 GEMINI_MODEL 和
                 DEEPSEEK_MODEL，看变量表挑不出该轮换哪一个，看模板才挑得准。

           两条都只跑一轮时**和以前完全一样**（没有后备 + 只有单值 model = 老行为）。
           循环放这儿而不是 runRequest 里：runRequest 是「一次调用 = 一次请求」，
           把重试塞进去会让「请求预览」「测试」那些只想发一次的地方跟着重试。 */
        const hasImage = hasImageInContext(msg);
        const runnable = hasImage
          ? requestChain(config).filter((it) => String(it.imageRequest || '').trim())
          : requestChain(config);
        if (hasImage && !runnable.length) {
        safePost({ type: RTProtocol.MSG.FATAL, configId: wantId, message: await tMsg('bg_no_image_template', '这条配置没填「图片请求模板」，没法带图翻译') });
          if (runCtrls.get(wantId) === ctrl) runCtrls.delete(wantId);
          return;
        }

        let result = null;
        for (let r = 0; r < runnable.length; r += 1) {
          const item = runnable[r];
          // 这条本轮怎么试（模板 / 管模型的变量 / 候选）由纯函数统一规划。
          const { requestText, mkey, attempts } = planRequestAttempts(item, vars, msg.context || {});
          // 状态行：主请求只报 model（老样子）；切到后备才带上它的名字，
          // 不然用户不知道「现在跑的是别人」。拼不出东西就是空串。
          const label = item.main ? '' : (item.name || '');

          for (let i = 0; i < attempts.length; i += 1) {
            const model = attempts[i];
            // 试第几个就把那个变量换成哪个（只覆盖这一次的组装，不动 state）
            const runVars = model == null ? vars : { ...vars, [mkey]: model };
            const bits = [label, model].filter(Boolean).join(' | ');
            const statusText = bits ? `(${bits})` : '';

            /* 批次已过期 / 这条被 abort —— 别再播「开始」，
               否则面板会为一条作废的请求点亮「正在翻译」。 */
            if (!alive()) break;
            safePost({
              type: RTProtocol.MSG.START,
              configId: wantId,
              configName: config.name,
              text,
              statusText
            });

            try {
              let pendingDelta = '';
              let deltaTimer = 0;
              const flushDelta = () => {
                deltaTimer = 0;
                if (!pendingDelta || !alive()) return;
                const current = pendingDelta;
                pendingDelta = '';
                safePost({ type: RTProtocol.MSG.DELTA, configId: wantId, text: current });
              };
              try {
                result = await runRequest({
                  requestText,
                  adapter: item.adapter,
                  vars: runVars,
                  path: item.path,
                  responseMode: item.responseMode,
                  signal: ctrl.signal,
                  captureErrorSummary: true,
                  onDelta: (current) => {
                    if (!alive()) return;
                    pendingDelta = current;
                    if (!deltaTimer) deltaTimer = setTimeout(flushDelta, 40);
                  }
                });
              } finally {
                if (deltaTimer) clearTimeout(deltaTimer);
              }
            } catch (err) {
              if (!alive()) return;
              const message = redactErrorText(await localizeErr(err), runVars);
              if (!alive()) return;
              safePost({ type: RTProtocol.MSG.FATAL, configId: wantId, message: cleanDetail(message) });
              if (runCtrls.get(wantId) === ctrl) runCtrls.delete(wantId);
              return;
            }

            // 这期间用户又触发了一次 → 本批次已作废，别再往下试（否则白发几次请求）
            if (!alive()) return;
            // 作废（abort）不是失败：它来自「新一次翻译中止上一次」，
            // 继续试下一个 model 没有任何意义（结果会被批次号判丢弃）。立刻收手。
            if (result && result.error === '已取消') return;

            // 拿到完整译文才算成功 —— 超时 / 读流失败时可能已有半截 text，
            // 但带 errorCode 的结果必须继续尝试后备，不能当成功收工。
            if (result && result.ok && result.text && !result.error && !result.errorCode) break;
          }

          // 这条请求（它自己的所有 model 都试过了）拿到译文 → 整条链收工；否则换下一条后备
          if (result && result.ok && result.text && !result.error && !result.errorCode) break;
        }

        if (!alive()) return;

        /* 翻译记录（settings.historyMax 条数上限，0 = 不记）。
           **必须走 appendHistory 排队**（原因见那个函数的注释）：一次对比会并发跑
           2~4 条配置，而写入是「读 → 改 → 写」的读改写，不排队就会互相覆盖。 */
        if (result && result.ok && result.text && !result.error && !result.errorCode) {
          /* 夹取规则统一走 store 的 normalizeHistoryMax —— 以前这里自己写
             Math.max(0, Number(...)) ，既没有 200 上限也不取整：填 500 会真存 500 条，
             而 store 读回时只留 200 —— 写进去的和留下来的对不上，还白占 storage。 */
          const max = normalizeHistoryMax({ historyMax: state.settings.historyMax }).historyMax;
          if (max > 0) {
            // 不阻塞 done 回包：历史写入失败只告警，不影响本次译文立即显示。
            appendHistory({
              src: text.slice(0, 2000),
              dst: String(result.text).slice(0, 5000),
              configName: config.name,
              lang: effectiveTarget,
              ts: Date.now()
            }, max).catch((err) => console.warn('[RequestTranslate] appendHistory failed:', err));
          }
        }

        /* **appendHistory 是 await，期间批次可能已作废**（用户又划了一次 / 关掉面板）。
           不在这里再判一次的话，一条过期的 done 会打进新一轮的界面里 ——
           并发 4 槽时这段窗口被 storage 排队进一步放大（第八版 §1 P1-3）。 */
        if (!alive()) return;
        /* localizePanelResult 是异步的（可能读语言包/让出事件循环），期间用户可能已发起新批次。
           先别摘 controller：alive() 还靠它判断「这条仍是当前请求」；等本地化完再判一次。 */
        const wireResult = await localizePanelResult({ ...result, raw: undefined, request: undefined }, tMsg);
        if (!alive()) return;
        /* **只摘自己那个 controller**：同 wantId 可能已被新批次重建，
           无条件 delete 会把新批次刚建的摘掉，之后 abort 不到它。 */
        if (runCtrls.get(wantId) === ctrl) runCtrls.delete(wantId);
        safePost({ type: RTProtocol.MSG.DONE, configId: wantId, result: wireResult });
      };

      // 并发跑（不串行）：总耗时取决于最慢的那条，不是加起来
      await Promise.all(ids.map((id) => runOne(id)));
    }
  }

  port.onDisconnect.addListener(() => {
    for (const c of runCtrls.values()) c.abort();
    runCtrls.clear();
    /* OCR 也在跑的话同样得停 —— 它能跑几十秒，端口都断了还白跑到底，
       最后 safePost 全落进死端口。注释里说的「面板关掉时两条都得停」在
       断开这条路上也得兑现。 */
    if (ocrController) ocrController.abort();
    ocrController = null;
    /* 页面关了 / 刷新了：它发起的在线朗读一起停掉，别在后台继续出声。 */
    if (activeTts && activeTts.port === port) stopTtsJob(activeTts, false);
    /* 端口断开后这张截图 dataURL 不再有重试价值，别在 SW 内存里常驻大字符串。 */
    lastShot = null;
  });
});

/* ---- 配置变化时通知所有页面 ---- */

let menuTimer = null;

chrome.storage.onChanged.addListener((changes, area) => {
  // 语言包换了，右键菜单要重建（标题得跟着变）
  if (changes.rt_i18n) { invalidateI18nCache(); ensureMenu(); }
  if (area !== 'local' || !changes.state) return;
  /* 只有右键菜单关心的三个设置变了才重建：历史追加/普通设置保存不该每 1.5s 重刷菜单。 */
  const oldSettings = changes.state.oldValue && changes.state.oldValue.settings;
  const newSettings = changes.state.newValue && changes.state.newValue.settings;
  if (oldSettings && newSettings &&
      oldSettings.contextMenu === newSettings.contextMenu &&
      oldSettings.ocrMenu === newSettings.ocrMenu &&
      oldSettings.shotMenu === newSettings.shotMenu) {
    return;
  }
  // 设置页是边打字边自动保存的，别每敲一下就重建一次右键菜单
  clearTimeout(menuTimer);
  menuTimer = setTimeout(ensureMenu, 1500);
});

/* ---- 火狐：把 bilibili 需要的请求头真正发出去 ----
   Chromium 靠静态 DNR 规则（lib/ua-rules.json）改 UA / Origin；
   火狐包在打包时把 DNR 整块裁掉了（字段、权限、规则文件），而 fetch 又禁止脚本设
   Origin —— 请求里既没有 Origin 也没有伪装的 UA，B 站直接回 412 风控页
   （2026-11-16 实测：Chrome 正常，火狐 HTTP 412）。
   火狐的 MV3 仍支持 blocking webRequest，用它补这三个头。 */
function installBiliHeaders() {
  const wr = typeof browser !== 'undefined' && browser && browser.webRequest;
  if (!wr || !wr.onBeforeSendHeaders) return false;
  try {
    wr.onBeforeSendHeaders.addListener(
      (details) => {
        /* 只改扩展后台发起的请求（tabId = -1）；网页自己的同名请求必须原样放行。 */
        if (typeof details.tabId === 'number' && details.tabId >= 0) return {};
        const hs = details.requestHeaders || [];
        const put = (name, value) => {
          const hit = hs.find((x) => x.name.toLowerCase() === name.toLowerCase());
          if (hit) hit.value = value;
          else hs.push({ name: name, value: value });
        };
        put('User-Agent', 'Index-Translate-Client/1.0 SnapCut/1.0');
        put('Origin', 'https://www.bilibili.com');
        put('Referer', 'https://www.bilibili.com/');
        return { requestHeaders: hs };
      },
      { urls: ['*://index-translate.bilibili.com/*'] },
      ['blocking', 'requestHeaders']
    );
    return true;
  } catch (err) {
    /* 没有 webRequestBlocking（或 Chromium 上不支持 blocking）就当没这回事 */
    console.warn('[RT] 请求头改写未启用', err);
    return false;
  }
}
installBiliHeaders();
