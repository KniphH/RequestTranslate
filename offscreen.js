/**
 * offscreen 文档 —— **Chromium 专用**。
 *
 * service worker 里没有 DOM，读剪切板和播放在线朗读音频都只能借一个有 DOM 的页面，就是这里。
 * 真正读取剪切板的逻辑在 lib/clipboard-read.js；这里只负责转话和播放 audio。
 *
 * **火狐的 MV3 后台是事件页**，本身就有 DOM，直接跑 clipboard-read 和 new Audio（见 background.js）。
 */

import './lib/protocol.js';
import { readClipboardImage, errText } from './lib/clipboard-read.js';

const { CHANNEL: PROTO_CHANNEL, MSG: PROTO_MSG, REASON: PROTO_REASON } = globalThis.RTProtocol;
const TARGET = PROTO_CHANNEL.OFFSCREEN_TARGET;

/* 当前正在播的一片音频。在线朗读按片段顺序一次播一片，播完 background 再送下一片。 */
let currentAudio = null;
let currentPending = null;

function stopAudio() {
  const audio = currentAudio;
  currentAudio = null;
  if (audio) {
    audio.onended = null;
    audio.onerror = null;
    try { audio.pause(); } catch { /* ignore */ }
    try { audio.removeAttribute('src'); audio.load?.(); } catch { /* ignore */ }
  }
  const pending = currentPending;
  currentPending = null;
  if (pending) pending({ ok: true, stopped: true });
}

function finishPlay(audio, result) {
  if (currentAudio !== audio) return;
  currentAudio = null;
  const pending = currentPending;
  currentPending = null;
  if (pending) pending(result);
}

function clamp(value, min, max, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

function playDataUrl(dataUrl, sendResponse, options = {}) {
  stopAudio();
  const audio = new Audio(String(dataUrl || ''));
  audio.preload = 'auto';
  try {
    audio.playbackRate = clamp(options.speed, 0.5, 2, 1);
    audio.volume = clamp(options.volume, 0, 1, 1);
  } catch { /* ignore */ }
  audio.onended = () => finishPlay(audio, { ok: true, ended: true });
  audio.onerror = () => finishPlay(audio, { ok: false, code: 'audio-unavailable' });
  currentAudio = audio;
  currentPending = sendResponse;
  Promise.resolve()
    .then(() => audio.play())
    .catch((err) => {
      if (currentAudio !== audio) return;
      finishPlay(audio, {
        ok: false,
        code: err && err.name === 'NotAllowedError' ? 'not-allowed' : 'audio-unavailable'
      });
    });
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.target !== TARGET) return false;

  if (msg.type === PROTO_MSG.OFFSCREEN_READ_IMAGE) {
    readClipboardImage(document)
      .then(sendResponse)
      .catch((err) => sendResponse({ ok: false, reason: PROTO_REASON.UNAVAILABLE, error: errText(err) }));
    return true; // 异步回复
  }

  if (msg.type === PROTO_MSG.OFFSCREEN_TTS_PLAY) {
    playDataUrl(msg.dataUrl, sendResponse, { speed: msg.speed, volume: msg.volume });
    return true; // 播完 / 出错 / 被停止时再回包
  }

  if (msg.type === PROTO_MSG.OFFSCREEN_TTS_STOP) {
    stopAudio();
    sendResponse({ ok: true });
    return false;
  }
  return false;
});