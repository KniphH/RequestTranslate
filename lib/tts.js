/**
 * 朗读语音源（唯一事实来源）
 *
 * freetts = 默认，免费在线 TTS（freetts.org，微软神经语音）：background 合成并取音频，
 *           交给 offscreen（Chromium）或火狐事件页播放。
 * edge    = 可选，Edge 浏览器内置在线朗读（页面 speechSynthesis + Edge Online 语音）。
 * system  = 可选，系统语音朗读（页面 speechSynthesis + 本机语音，不联网）。
 * custom  = 可选，自定义 TTS（用户填写请求模板与 API Key，background 发请求取音频）。
 *
 * 朗读失败时按 TTS_SOURCES 顺序自动回退到下一个引擎（当前源排第一）。
 * 每个目标语言单独保存语音源 / 音色 / 语速 / 音量，默认值为 freetts。
 */

import './protocol.js';
import { targetCodeOf } from './template.js';
import { renderTemplate } from './template.js';
import { parseRequest, validateParsedRequest, repairJsonBody } from './request-parser.js';

export const TTS_SOURCES = Object.freeze(['freetts', 'edge', 'system', 'custom']);
export const ONLINE_TTS_SOURCES = Object.freeze(['freetts', 'custom']);
export const DEFAULT_TTS_SOURCE = 'freetts';

export const TTS_SPEED_MIN = 0.5;
export const TTS_SPEED_MAX = 2;
export const TTS_VOLUME_MIN = 0;
export const TTS_VOLUME_MAX = 1;

/* 自定义 TTS 的默认请求模板。用户可在设置页修改；和翻译配置共用请求解析器
   （原始 HTTP 报文或 curl），占位符由 lib/tts.js 的 customVarsFor 提供。 */
export const DEFAULT_TTS_CUSTOM_REQUEST = `POST https://api.openai.com/v1/audio/speech
Authorization: Bearer {{apiKey}}
Content-Type: application/json
Accept: audio/mpeg

{
  "model": "tts-1",
  "input": "{{text}}",
  "voice": "{{voice}}",
  "speed": {{speed}}
}`;

/** 旧版设置 / 未知值归一化：browser 映射到 system，未知值回落到默认 freetts。 */
export function normalizeTtsSource(value) {
  const s = String(value == null ? '' : value).trim().toLowerCase();
  if (s === 'browser') return 'system';
  return TTS_SOURCES.includes(s) ? s : DEFAULT_TTS_SOURCE;
}

export function isOnlineTtsSource(value) {
  return ONLINE_TTS_SOURCES.includes(value);
}

/** 失败时依次尝试的引擎链：当前源排第一，其余按 TTS_SOURCES 顺序。 */
export function ttsFallbackChain(primary) {
  const first = normalizeTtsSource(primary);
  return [first, ...TTS_SOURCES.filter((s) => s !== first)];
}

function clampNumber(value, min, max, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

/** 归一化单个语音偏好记录；缺失字段回落到默认源/空音色/1 倍语速/100% 音量。 */
export function normalizeTtsPrefs(input, fallbackSource = DEFAULT_TTS_SOURCE) {
  const raw = input && typeof input === 'object' ? input : {};
  const source = raw.source != null ? normalizeTtsSource(raw.source) : normalizeTtsSource(fallbackSource);
  const voice = String(raw.voice == null ? '' : raw.voice).trim().slice(0, 160);
  const speed = clampNumber(raw.speed, TTS_SPEED_MIN, TTS_SPEED_MAX, 1);
  const volume = clampNumber(raw.volume, TTS_VOLUME_MIN, TTS_VOLUME_MAX, 1);
  return { source, voice, speed, volume };
}

/** 取某个目标语言的朗读偏好：优先 ttsByLang[lang]，未配置则该语言使用默认 FreeTTS。 */
export function ttsPrefsFor(settings, lang) {
  const s = settings && typeof settings === 'object' ? settings : {};
  const code = targetCodeOf(String(lang == null ? '' : lang).trim() || s.targetLang || 'ZH-HANS', 'ZH-HANS');
  const map = s.ttsByLang && typeof s.ttsByLang === 'object' && !Array.isArray(s.ttsByLang) ? s.ttsByLang : {};
  const entry = map[code];
  if (entry) return normalizeTtsPrefs(entry, DEFAULT_TTS_SOURCE);
  // 未单独配置过的语言一律回到默认（FreeTTS），不继承上次改过的其它语言。
  return normalizeTtsPrefs({ source: DEFAULT_TTS_SOURCE, voice: '', speed: 1, volume: 1 });
}

/** 存档加载 / 保存时的归一化：源、音色、语速、音量、按语言记录和自定义模板。 */
export function normalizeTtsSettings(settings) {
  if (!settings || typeof settings !== 'object') return settings;
  settings.ttsSource = normalizeTtsSource(settings.ttsSource);
  settings.ttsVoice = String(settings.ttsVoice == null ? '' : settings.ttsVoice).trim().slice(0, 160);
  settings.ttsSpeed = clampNumber(settings.ttsSpeed, TTS_SPEED_MIN, TTS_SPEED_MAX, 1);
  settings.ttsVolume = clampNumber(settings.ttsVolume, TTS_VOLUME_MIN, TTS_VOLUME_MAX, 1);
  const rawMap = settings.ttsByLang && typeof settings.ttsByLang === 'object' && !Array.isArray(settings.ttsByLang)
    ? settings.ttsByLang : {};
  const next = {};
  for (const [key, value] of Object.entries(rawMap)) {
    const code = targetCodeOf(String(key || '').trim(), '');
    if (!code || code.length > 40 || !value || typeof value !== 'object') continue;
    next[code] = normalizeTtsPrefs(value, settings.ttsSource);
  }
  settings.ttsByLang = next;
  settings.ttsCustomRequest = String(settings.ttsCustomRequest == null ? DEFAULT_TTS_CUSTOM_REQUEST : settings.ttsCustomRequest).slice(0, 20000);
  settings.ttsCustomApiKey = String(settings.ttsCustomApiKey == null ? '' : settings.ttsCustomApiKey).trim().slice(0, 4000);
  return settings;
}

/* FreeTTS（freetts.org，微软神经语音）支持项目里全部语言；值为 locale。 */
const FREETTS_LANGS = {
  'ZH-HANS': 'zh-CN', 'ZH-HANT': 'zh-TW',
  EN: 'en-US', 'EN-US': 'en-US', 'EN-GB': 'en-GB',
  JA: 'ja-JP', KO: 'ko-KR', FR: 'fr-FR', DE: 'de-DE', ES: 'es-ES', RU: 'ru-RU',
  PT: 'pt-BR', 'PT-BR': 'pt-BR', 'PT-PT': 'pt-PT', IT: 'it-IT', AR: 'ar-SA',
  TH: 'th-TH', VI: 'vi-VN', ID: 'id-ID', TR: 'tr-TR', NL: 'nl-NL', PL: 'pl-PL',
  UK: 'uk-UA', CS: 'cs-CZ', SV: 'sv-SE', NB: 'nb-NO', DA: 'da-DK', FI: 'fi-FI',
  EL: 'el-GR', HU: 'hu-HU', RO: 'ro-RO'
};

/* freetts.org/api/voices 里 TTS 可用的免费 standard 音色（RequiresPro=false）。
   每种语言第一个是默认音色；列表用于设置页的音色下拉。 */
const FREETTS_VOICES = {
  'zh-CN': ['zh-CN-XiaoxiaoNeural', 'zh-CN-XiaoyiNeural', 'zh-CN-YunjianNeural', 'zh-CN-YunxiNeural'],
  'zh-TW': ['zh-TW-HsiaoChenNeural', 'zh-TW-YunJheNeural', 'zh-TW-HsiaoYuNeural'],
  'en-US': ['en-US-AvaNeural', 'en-US-AndrewNeural', 'en-US-EmmaNeural', 'en-US-BrianNeural'],
  'en-GB': ['en-GB-HollieNeural', 'en-GB-OliverNeural'],
  'ja-JP': ['ja-JP-NanamiNeural', 'ja-JP-KeitaNeural'],
  'ko-KR': ['ko-KR-SunHiNeural', 'ko-KR-InJoonNeural'],
  'fr-FR': ['fr-FR-DeniseNeural', 'fr-FR-YvetteNeural', 'fr-FR-YvesNeural', 'fr-FR-EloiseNeural'],
  'de-DE': ['de-DE-TanjaNeural', 'de-DE-ChristophNeural', 'de-DE-AmalaNeural', 'de-DE-ConradNeural'],
  'es-ES': ['es-ES-ElviraNeural', 'es-ES-XimenaNeural', 'es-ES-AlvaroNeural'],
  'ru-RU': ['ru-RU-SvetlanaNeural', 'ru-RU-DmitryNeural'],
  'pt-BR': ['pt-BR-FranciscaNeural', 'pt-BR-AntonioNeural'],
  'pt-PT': ['pt-PT-RaquelNeural', 'pt-PT-DuarteNeural'],
  'it-IT': ['it-IT-IsabellaNeural', 'it-IT-DiegoNeural'],
  'ar-SA': ['ar-SA-ZariyahNeural', 'ar-SA-HamedNeural'],
  'th-TH': ['th-TH-PremwadeeNeural', 'th-TH-NiwatNeural'],
  'vi-VN': ['vi-VN-HoaiMyNeural', 'vi-VN-NamMinhNeural'],
  'id-ID': ['id-ID-GadisNeural', 'id-ID-ArdiNeural'],
  'tr-TR': ['tr-TR-EmelNeural', 'tr-TR-AhmetNeural'],
  'nl-NL': ['nl-NL-ColetteNeural', 'nl-NL-FennaNeural', 'nl-NL-MaartenNeural'],
  'pl-PL': ['pl-PL-ZofiaNeural', 'pl-PL-MarekNeural'],
  'uk-UA': ['uk-UA-PolinaNeural', 'uk-UA-OstapNeural'],
  'cs-CZ': ['cs-CZ-VlastaNeural', 'cs-CZ-AntoninNeural'],
  'sv-SE': ['sv-SE-SofieNeural', 'sv-SE-MattiasNeural'],
  'nb-NO': ['nb-NO-PernilleNeural', 'nb-NO-FinnNeural'],
  'da-DK': ['da-DK-ChristelNeural', 'da-DK-JeppeNeural'],
  'fi-FI': ['fi-FI-NooraNeural', 'fi-FI-HarriNeural'],
  'el-GR': ['el-GR-AthinaNeural', 'el-GR-NestorasNeural'],
  'hu-HU': ['hu-HU-NoemiNeural', 'hu-HU-TamasNeural'],
  'ro-RO': ['ro-RO-AlinaNeural', 'ro-RO-EmilNeural']
};

/** 项目语言（代码或别名）→ FreeTTS 的 locale；不支持返回空串。 */
export function ttsLangFor(lang, source) {
  if (source !== 'freetts') return '';
  const raw = String(lang == null ? '' : lang).trim();
  if (!raw) return FREETTS_LANGS['ZH-HANS'];
  const code = targetCodeOf(raw, raw).toUpperCase();
  if (FREETTS_LANGS[code]) return FREETTS_LANGS[code];
  const base = code.split('-')[0];
  return FREETTS_LANGS[base] || '';
}

/** 某个语言在 FreeTTS 下的可选音色列表（short name）；不支持返回空数组。 */
export function freettsVoicesFor(lang) {
  return (FREETTS_VOICES[ttsLangFor(lang, 'freetts')] || []).slice();
}

/** 项目语言 → FreeTTS 默认音色（也可传 preferredVoice 校验是否可用）；其它源返回空串。 */
export function ttsVoiceFor(lang, source, preferredVoice = '') {
  if (source !== 'freetts') return '';
  const list = freettsVoicesFor(lang);
  const wanted = String(preferredVoice || '').trim();
  if (wanted && list.includes(wanted)) return wanted;
  return list[0] || '';
}

/** 页面语音源（edge/system）的语音过滤。 */
export function isEdgeBrowser(ua) {
  return /\bEdg\//.test(String(ua || '')) || /\bEdg\b/i.test(String(ua || '')) && /Chrom/i.test(String(ua || ''));
}

export function isEdgeOnlineVoice(voice) {
  const name = String(voice && (voice.name || voice.voiceURI) || '');
  return /online\s*\(natural\)/i.test(name) || (/microsoft/i.test(name) && /\bonline\b/i.test(name));
}

/** 给 edge / system 源过滤可用语音；edge 在非 Edge 浏览器下为空。 */
export function filterSpeechVoices(voices, source, ua) {
  const list = Array.isArray(voices) ? voices : [];
  if (source === 'edge') {
    if (!isEdgeBrowser(ua)) return [];
    return list.filter(isEdgeOnlineVoice);
  }
  if (source === 'system') return list.filter((v) => !isEdgeOnlineVoice(v));
  return list.slice();
}

/** 按 voiceURI / name 找回保存的音色；找不到返回 null。 */
export function findSpeechVoice(voices, wanted) {
  const key = String(wanted || '').trim();
  if (!key) return null;
  return (Array.isArray(voices) ? voices : []).find((v) => v && (v.voiceURI === key || v.name === key)) || null;
}

/** 项目语言 → 页面 speechSynthesis 的语言标签（如 JA → ja-JP）。 */
export function ttsSpeechLocale(lang) {
  const code = targetCodeOf(String(lang == null ? '' : lang).trim() || 'ZH-HANS', 'ZH-HANS').toUpperCase();
  return FREETTS_LANGS[code] || FREETTS_LANGS[code.split('-')[0]] || code.toLowerCase();
}

/** 给试听/预览挑一个默认页面语音：先按保存的音色，再按语言匹配；找不到返回 null。 */
export function pickDefaultSpeechVoice(voices, source, lang, ua, preferred = '') {
  const candidates = filterSpeechVoices(voices, source, ua);
  if (!candidates.length) return null;
  const saved = findSpeechVoice(candidates, preferred);
  if (saved) return saved;
  const locale = ttsSpeechLocale(lang).toLowerCase();
  const base = locale.split('-')[0];
  let best = null;
  let bestScore = 0;
  for (const voice of candidates) {
    const tag = String(voice && voice.lang || '').toLowerCase().replace(/_/g, '-');
    let score = 0;
    if (tag === locale) score = 3;
    else if (tag.split('-')[0] === base) score = 2;
    if (!score) continue;
    if (score > bestScore || (score === bestScore && voice.localService && !best.localService)) {
      best = voice;
      bestScore = score;
    }
  }
  return best;
}

/** 每种目标语言一句简短的试听文本（未知语言回落到英文）。 */
export function ttsPreviewText(lang) {
  const code = targetCodeOf(String(lang || '').trim() || 'ZH-HANS', 'ZH-HANS');
  const map = {
    'ZH-HANS': '你好，这是一段朗读试听。',
    'ZH-HANT': '你好，這是一段朗讀試聽。',
    EN: 'Hello, this is a voice preview.',
    JA: 'こんにちは、これは読み上げの試聴です。',
    KO: '안녕하세요, 읽기 시험입니다.',
    FR: 'Bonjour, ceci est un test de lecture.',
    DE: 'Hallo, dies ist ein Test der Sprachausgabe.',
    ES: 'Hola, esta es una prueba de voz.',
    RU: 'Привет, это проверка озвучивания.',
    PT: 'Olá, este é um teste de leitura.',
    IT: 'Ciao, questa è una prova di lettura.',
    AR: 'مرحبًا، هذا اختبار للقراءة.',
    TH: 'สวัสดี นี่คือการทดสอบการอ่านออกเสียง',
    VI: 'Xin chào, đây là bản thử giọng đọc.',
    ID: 'Halo, ini adalah uji suara.',
    TR: 'Merhaba, bu bir sesli okuma testidir.',
    NL: 'Hallo, dit is een stemtest.',
    PL: 'Cześć, to jest test czytania na głos.'
  };
  return map[code] || map.EN;
}

/** 单次请求的最大字符数（按码点算；日文/中文 180 字足够，又不会把 URL 拉太长）。 */
export const TTS_CHUNK_LEN = 180;

/**
 * 把译文切成 TTS 能一次读掉的片段：优先在句末/逗号/空白处断，
 * 找不到合适断点再按长度硬切。返回去掉首尾空白后的非空片段数组。
 */
export function splitSpeechText(text, limit = TTS_CHUNK_LEN) {
  const src = String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
  if (!src) return [];
  const max = Math.max(1, Math.round(Number(limit) || TTS_CHUNK_LEN));
  const chars = Array.from(src);
  const chunks = [];
  let start = 0;
  while (start < chars.length) {
    let end = Math.min(chars.length, start + max);
    if (end < chars.length) {
      const floor = start + Math.max(1, Math.floor(max * 0.5));
      for (let i = end; i > floor; i -= 1) {
        if (/[。！？!?.;；，,、\s]/.test(chars[i - 1])) {
          end = i;
          break;
        }
      }
    }
    const piece = chars.slice(start, end).join('').trim();
    if (piece) chunks.push(piece);
    start = end;
  }
  return chunks;
}

/** ArrayBuffer / Uint8Array → base64（分块，避免大音频把调用栈打爆）。 */
export function bytesToBase64(buf) {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf || 0);
  const chunk = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export function audioBytesToDataUrl(buf, mime = 'audio/mpeg') {
  const type = String(mime || 'audio/mpeg').split(';')[0].trim() || 'audio/mpeg';
  return `data:${type};base64,${bytesToBase64(buf)}`;
}

/**
 * 检查一个音频响应并转成 data URL。返回 { ok:true, dataUrl } 或 { ok:false, code }。
 */
async function readTtsAudio(res) {
  if (!res || !res.ok) return { ok: false, code: 'network' };
  const ct = String(res.headers?.get?.('content-type') || '').toLowerCase();
  if (ct && !ct.startsWith('audio/') && !ct.startsWith('application/octet-stream')) {
    return { ok: false, code: 'network' };
  }
  const buf = await res.arrayBuffer();
  if (!buf || !buf.byteLength) return { ok: false, code: 'audio-unavailable' };
  if (buf.byteLength > 8 * 1024 * 1024) return { ok: false, code: 'network' };
  return { ok: true, dataUrl: audioBytesToDataUrl(buf, ct || 'audio/mpeg') };
}

/**
 * FreeTTS：先 POST /api/tts 拿 file_id，再 GET /api/audio/<file_id> 取 mp3。
 * 返回结构与 fetchTtsChunk 一致。
 */
async function fetchFreeTtsChunk(text, locale, voice, doFetch, signal) {
  if (!FREETTS_VOICES[locale]) return { ok: false, code: 'language-unavailable' };
  const chosen = FREETTS_VOICES[locale].includes(voice) ? voice : FREETTS_VOICES[locale][0];
  const metaRes = await doFetch('https://freetts.org/api/tts', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ text, voice: chosen }),
    signal,
    credentials: 'omit',
    cache: 'no-store'
  });
  if (!metaRes || !metaRes.ok) return { ok: false, code: 'network' };
  let meta = null;
  try {
    meta = typeof metaRes.json === 'function' ? await metaRes.json() : null;
  } catch { /* 非 JSON 响应按网络错误处理 */ }
  const fileId = meta && typeof meta.file_id === 'string' ? meta.file_id.trim() : '';
  if (!/^[A-Za-z0-9-]{8,64}$/.test(fileId)) return { ok: false, code: 'network' };
  const audioRes = await doFetch(`https://freetts.org/api/audio/${encodeURIComponent(fileId)}`, {
    method: 'GET',
    headers: { Accept: 'audio/mpeg' },
    signal,
    credentials: 'omit',
    cache: 'no-store'
  });
  return readTtsAudio(audioRes);
}

function looksLikeBase64Audio(s) {
  const clean = String(s || '').replace(/\s+/g, '');
  return clean.length >= 64 && clean.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(clean);
}

/** 从 JSON 响应里找音频：base64 字符串或音频 URL。 */
async function readCustomJsonAudio(res, doFetch, signal) {
  let text = '';
  try { text = await res.text(); } catch { return { ok: false, code: 'network' }; }
  const trimmed = String(text || '').trim();
  if (/^data:audio\//i.test(trimmed)) return { ok: true, dataUrl: trimmed };
  let json = null;
  try { json = JSON.parse(trimmed); } catch { /* 不是 JSON，继续看纯文本 */ }
  const candidates = [];
  const push = (v) => { if (typeof v === 'string' && v.trim()) candidates.push(v.trim()); };
  if (typeof json === 'string') push(json);
  if (json && typeof json === 'object') {
    push(json.audio);
    push(json.audioContent);
    push(json.audio_content);
    push(json.audioBase64);
    push(json.audio_base64);
    push(json.url);
    push(json.audio_url);
    push(json.audioUrl);
    push(json.data);
    push(json.content);
    for (const nested of [json.result, json.data, json.output, json.audio]) {
      if (nested && typeof nested === 'object') {
        push(nested.audio);
        push(nested.audioContent);
        push(nested.audio_content);
        push(nested.audio_base64);
        push(nested.audioBase64);
        push(nested.url);
        push(nested.content);
      }
    }
  }
  if (!json) push(trimmed);
  for (const value of candidates) {
    if (/^data:audio\//i.test(value)) return { ok: true, dataUrl: value };
    if (/^https?:\/\//i.test(value)) {
      try {
        const r = await doFetch(value, { method: 'GET', headers: { Accept: 'audio/*' }, signal, credentials: 'omit', cache: 'no-store' });
        const audio = await readTtsAudio(r);
        if (audio.ok) return audio;
      } catch { /* 继续尝试其它候选 */ }
      continue;
    }
    if (looksLikeBase64Audio(value)) {
      const clean = value.replace(/\s+/g, '');
      return { ok: true, dataUrl: `data:audio/mpeg;base64,${clean}` };
    }
  }
  return { ok: false, code: 'audio-unavailable' };
}

async function readCustomAudio(res, doFetch, signal) {
  if (!res || !res.ok) return { ok: false, code: 'network' };
  const ct = String(res.headers?.get?.('content-type') || '').toLowerCase();
  if (!ct || ct.startsWith('audio/') || ct.startsWith('application/octet-stream')) {
    return readTtsAudio(res);
  }
  return readCustomJsonAudio(res, doFetch, signal);
}

/**
 * 自定义 TTS：把请求模板按 vars 渲染后解析成 HTTP 请求，取回音频（二进制 / JSON base64 / JSON URL）。
 */
async function fetchCustomTtsChunk(text, locale, opts, doFetch, signal) {
  const template = String(opts.template == null ? '' : opts.template).trim();
  if (!template) return { ok: false, code: 'network' };
  const vars = { ...(opts.vars || {}), text, lang: locale, langCode: locale };
  if (opts.apiKey) {
    vars.apiKey = opts.apiKey;
    if (!vars.ttsApiKey) vars.ttsApiKey = opts.apiKey;
  }
  const rendered = renderTemplate(template, vars);
  const parsed = parseRequest(rendered.text);
  if (validateParsedRequest(parsed).length) return { ok: false, code: 'network' };
  let body = parsed.body;
  if (body !== null && typeof body === 'string' && /^\s*[[{]/.test(body)) {
    const fixed = repairJsonBody(body);
    if (fixed && fixed.text) body = fixed.text;
  }
  const init = {
    method: parsed.method || 'GET',
    headers: parsed.headers || {},
    signal,
    credentials: 'omit',
    cache: 'no-store'
  };
  if (body !== null && init.method !== 'GET' && init.method !== 'HEAD') init.body = body;
  const res = await doFetch(parsed.url, init);
  return readCustomAudio(res, doFetch, signal);
}

/**
 * 取一片在线朗读音频。返回 { ok:true, dataUrl } 或 { ok:false, code }；
 * code 与 content 侧 speechErrorMessage 对齐：'network' / 'language-unavailable' / 'audio-unavailable'。
 * 测试可注入 fetchImpl（默认全局 fetch）。
 *
 * opts: { signal, fetchImpl, voice, custom: { template, apiKey, vars } }
 */
export async function fetchTtsChunk(source, text, lang, opts = {}) {
  const value = String(text == null ? '' : text).trim();
  if (!value) return { ok: false, code: 'audio-unavailable' };
  if (source !== 'freetts' && source !== 'custom') return { ok: false, code: 'language-unavailable' };
  const code = String(lang == null ? '' : lang).trim() || 'ZH-HANS';
  const locale = source === 'freetts' ? ttsLangFor(code, 'freetts') : code;
  if (!locale) return { ok: false, code: 'language-unavailable' };
  const doFetch = opts.fetchImpl || globalThis.fetch;
  if (typeof doFetch !== 'function') return { ok: false, code: 'network' };
  const ctrl = new AbortController();
  const onAbort = () => ctrl.abort();
  if (opts.signal) {
    if (opts.signal.aborted) ctrl.abort();
    else opts.signal.addEventListener('abort', onAbort, { once: true });
  }
  const timer = setTimeout(() => ctrl.abort(), 20000);
  try {
    if (source === 'freetts') {
      return await fetchFreeTtsChunk(value, locale, String(opts.voice || ''), doFetch, ctrl.signal);
    }
    return await fetchCustomTtsChunk(value, locale, opts.custom || {}, doFetch, ctrl.signal);
  } catch (err) {
    if (opts.signal && opts.signal.aborted) return { ok: false, code: 'aborted' };
    return { ok: false, code: 'network', error: err && err.message };
  } finally {
    clearTimeout(timer);
    if (opts.signal) opts.signal.removeEventListener('abort', onAbort);
    ctrl.abort();
  }
}