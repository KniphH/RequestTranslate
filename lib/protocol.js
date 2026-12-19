/**
 * 扩展消息协议的唯一事实来源（wire contract）。
 *
 * 这是一份**无 import / export 的经典脚本**：
 *   - content script 侧：由 manifest.json 的 content_scripts 在所有 content 分片之前加载，
 *     也由 options.html 的效果预览栈在 content 脚本之前加载；
 *   - background service worker（ESM）侧：`import './lib/protocol.js'` 副作用导入后，
 *     读 `globalThis.RTProtocol`；
 *   - frame-bridge 所在的第二个 content_scripts 入口（all_frames:true，子 frame 只注入它）
 *     同样在 frame-bridge.js 之前加载本文件。
 *
 * 所有字面值必须与线上协议**逐字一致**（test-lib 有断言钉住），改值等于改协议，
 * 会让新旧版本扩展 / 页面之间对不上。这里只放「消息 type / 端口名 / 失败码」，
 * 不放普通业务文案、选择器或错误 detail。
 *
 * 用 IIFE 包裹：MSG / REASON 等常量是函数内局部变量，不泄漏到 content 脚本共享的
 * 全局词法作用域（多个经典脚本共享同一全局环境，顶层 const 重名会直接 SyntaxError），
 * 只有 globalThis.RTProtocol 这一个全局出口。
 */
(() => {
  'use strict';

  /** 消息 type 字段：chrome.runtime 一次性消息、rt-translate 端口消息、
   *  window.postMessage（frame-bridge）与 offscreen 文档消息共用一张表。 */
  const MSG = Object.freeze({
    /* ---- rt-translate 端口：页面 → 后台 ---- */
    HELLO: 'hello',
    TRANSLATE: 'translate',
    ABORT: 'abort',
    OCR: 'ocr',
    TTS_SPEAK: 'tts-speak',
    TTS_STOP: 'tts-stop',

    /* ---- rt-translate 端口：后台 → 页面 ---- */
    READY: 'ready',
    START: 'start',
    DELTA: 'delta',
    DONE: 'done',
    FATAL: 'fatal',
    OCR_STATUS: 'ocr-status',
    OCR_TEXT: 'ocr-text',
    OCR_ERROR: 'ocr-error',
    OCR_IMAGE: 'ocr-image',
    TTS_STATE: 'tts-state',

    /* ---- 一次性 chrome.runtime 消息（popup / content ↔ background） ---- */
    POPUP_OCR_CLIPBOARD: 'rt-popup-ocr-clipboard',
    POPUP_UPLOAD_IMAGE: 'rt-popup-upload-image',
    POPUP_SHOT_TRANSLATE: 'rt-popup-shot-translate',
    STATE_WRITE: 'rt-state-write',
    CAPTURE: 'rt-capture',
    GET_ZOOM: 'rt-get-zoom',
    ZOOM: 'rt-zoom',
    HOTKEY_TRANSLATE: 'hotkey-translate',
    TRANSLATE_IMAGE: 'rt-translate-image',
    TRANSLATE_SELECTION: 'rt-translate-selection',
    OCR_CLIPBOARD: 'rt-ocr-clipboard',
    SHOT_TRANSLATE: 'rt-shot-translate',

    /* ---- frame-bridge.js ↔ content 的 window.postMessage ---- */
    FRAME_SELECTION: 'rt-frame-sel',
    FRAME_DISMISS: 'rt-frame-dismiss',

    /* ---- background ↔ offscreen 文档（msg.type） ---- */
    OFFSCREEN_READ_IMAGE: 'read-image',
    OFFSCREEN_TTS_PLAY: 'tts-play',
    OFFSCREEN_TTS_STOP: 'tts-stop-audio'
  });

  /** 端口 / 消息通道名（connect 的 name、offscreen 消息的 target）。 */
  const CHANNEL = Object.freeze({
    TRANSLATE_PORT: 'rt-translate',
    OFFSCREEN_TARGET: 'rt-offscreen'
  });

  /**
   * 失败 / 错误码词表：`reason:` 字段与 `error:` 字段共用同一份（forbidden 两处都用）。
   * popup 侧按这些值映射 i18n 文案，所以字面值同样不能改。
   */
  const REASON = Object.freeze({
    UNSUPPORTED_PAGE: 'unsupported-page',
    NEED_REFRESH: 'need-refresh',
    NO_TAB: 'no-tab',
    CAPTURE_FAILED: 'capture-failed',
    FORBIDDEN: 'forbidden',
    UNEXPECTED: 'unexpected',
    UNAVAILABLE: 'unavailable',
    INVALID_IMAGE: 'invalid-image',
    NO_IMAGE: 'no-image',
    NO_WINDOW: 'no window'
  });

  /** ERR 是 REASON 的语义别名（错误码词表），指向同一个冻结对象，避免两份漂移。 */
  const ERR = REASON;

  globalThis.RTProtocol = Object.freeze({
    MSG,
    CHANNEL,
    REASON,
    ERR
  });
})();
