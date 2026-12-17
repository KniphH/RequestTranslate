/**
 * 从响应 JSON 里把译文抠出来
 * 各家返回结构千奇百怪，所以规则是：
 *   1. 配置里写了路径 → 按路径取
 *   2. 没写 → 按一组常见路径依次试探，第一个命中就用
 *
 * 路径语法（够用且不烧脑）：
 *   choices[0].message.content
 *   $.choices[0].delta.content
 *   data.translations[0].translatedText
 *   ["weird key"].value
 */

const AUTO_PATHS = [
  // OpenAI / DeepSeek / 各种兼容中转
  'choices[0].message.content',
  'choices[0].delta.content',
  'choices[0].text',
  // Anthropic 流式：{"type":"content_block_delta","delta":{"type":"text_delta","text":"…"}}
  'delta.text',
  // 注意：不要放 reasoning_content / reasoning 之类的思考链路径 —— 思考内容不是译文，
  // 引擎会单独统计它用于诊断；content 为空时应报「没提取到译文」，不能把思考当结果。
  // Anthropic 非流式
  'content[0].text',
  'content[1].text',
  'completion',
  // Gemini
  'candidates[0].content.parts[0].text',
  // Ollama
  'message.content',
  'response',
  // 通用
  'output_text',
  'output.text',
  'result',
  'translation',
  'translated_text',
  'translatedText',
  // DeepL 官方 API：{"translations":[{"detected_source_language":"EN","text":"…"}]}
  // 自建 DLX 的 /v2/translate 返回的是同一个壳，所以这条一并认了
  'translations[0].text',
  'text',
  'data.translations[0].translatedText',
  'data.translation',
  'data.result',
  'data.text',
  'data.choices[0].message.content',
  'data.content[0].text',
  // 百度 OCR：words_result 是 [{words:'…'}, …] 的行数组（配合 stringifyValue 的 words 兜底）
  'words_result'
];

/**
 * 把路径字符串拆成 token 数组。
 * @param {string} path
 * @returns {(string|number)[]}
 */
export function parsePath(path) {
  const src = String(path || '').trim().replace(/^\$\.?/, '');
  if (!src) return [];

  const tokens = [];
  let i = 0;

  while (i < src.length) {
    const c = src[i];

    if (c === '.') { i += 1; continue; }

    if (c === '[') {
      /* 方括号里可能是带引号的键，键里允许出现 ] 和转义引号（如 ["a]b"] / ['it\'s']） */
      let j = i + 1;
      let quote = '';
      let inner = '';
      let hadQuote = false;
      let closed = false;
      while (j < src.length) {
        const ch = src[j];
        if (quote) {
          if (ch === '\\' && j + 1 < src.length) { inner += src[j + 1]; j += 2; continue; }
          if (ch === quote) { quote = ''; j += 1; continue; }
          inner += ch;
          j += 1;
          continue;
        }
        if (ch === '"' || ch === "'") { quote = ch; hadQuote = true; j += 1; continue; }
        if (ch === ']') { closed = true; j += 1; break; }
        inner += ch;
        j += 1;
      }
      if (!closed || quote) return [];
      const key = hadQuote ? inner : inner.trim();
      if (hadQuote) tokens.push(key);
      else if (/^-?\d+$/.test(key)) tokens.push(Number(key));
      else if (key !== '') tokens.push(key);
      i = j;
      continue;
    }

    let j = i;
    while (j < src.length && src[j] !== '.' && src[j] !== '[') j += 1;
    const name = src.slice(i, j).trim();
    if (name) tokens.push(name);
    i = j;
  }

  return tokens;
}

/**
 * @param {any} obj
 * @param {(string|number)[]} tokens
 */
export function getByPath(obj, tokens) {
  let cur = obj;
  for (const t of tokens) {
    if (cur == null) return undefined;
    if (typeof t === 'number') {
      if (Array.isArray(cur)) {
        const idx = t < 0 ? cur.length + t : t;
        cur = idx >= 0 && idx < cur.length ? cur[idx] : undefined;
      } else if (typeof cur === 'object') {
        // 有些网关把数组序列化成 {"0": ...} 对象，用数字键也取得到。
        cur = cur[String(t)];
      } else {
        return undefined;
      }
    } else {
      if (typeof cur !== 'object') return undefined;
      cur = cur[t];
    }
  }
  return cur;
}

function stringifyValue(v, joiner = '') {
  if (v == null) return null;
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (Array.isArray(v)) {
    // 有些接口返回 parts: [{text:'..'}, ...]；百度这类 OCR 的行是 {words:'…'}
    const joined = v
      .map((item) =>
        typeof item === 'string'
          ? item
          : item && typeof item === 'object'
            ? item.text ?? item.words ?? ''
            : ''
      )
      .filter(Boolean)
      .join(joiner);
    if (joined) return joined;
  }
  return null;
}

/**
 * 从一段 JSON 数据里提取文本。
 * @param {any} data
 * @param {string} [path] 自定义路径，留空则自动探测
 * @param {string} [joiner] 数组元素拼接符。译文的内容段用 ''（连成一段），
 *   OCR 的行数组用 '\n'（一行一行来）
 * @returns {{text:string|null, usedPath:string|null}}
 */
const AUTO_TOKENIZED = AUTO_PATHS.map((p) => [p, parsePath(p)]);
const PATH_CACHE = new Map();

function tokensForPath(path) {
  const key = String(path || '').trim();
  let tokens = PATH_CACHE.get(key);
  if (!tokens) {
    tokens = parsePath(key);
    if (PATH_CACHE.size >= 200) PATH_CACHE.clear();
    PATH_CACHE.set(key, tokens);
  }
  return tokens;
}

export function extractContent(data, path, joiner = '') {
  if (data == null) return { text: null, usedPath: null };

  if (typeof data === 'string') return { text: data, usedPath: '(string)' };

  if (path && String(path).trim()) {
    const v = getByPath(data, tokensForPath(path));
    const s = stringifyValue(v, joiner);
    if (s !== null) return { text: s, usedPath: path.trim() };
    return { text: null, usedPath: path.trim() };
  }

  /* Gemini thinking 模型可能把 thought 部件放在 parts[0]；它也有 text，但不是译文。
   只在 parts 里确实存在 thought 部件或首部件没有 text 时才走这条特判，
   普通响应仍按原 AUTO 路径返回（usedPath 不变，诊断/测试兼容）。 */
  const geminiParts = data && Array.isArray(data.candidates)
    && data.candidates[0] && data.candidates[0].content
    && data.candidates[0].content.parts;
  if (Array.isArray(geminiParts) &&
      (geminiParts.some((p) => p && p.thought) || !(geminiParts[0] && typeof geminiParts[0].text === 'string'))) {
    const picked = geminiParts
      .filter((p) => p && !p.thought && typeof p.text === 'string')
      .map((p) => p.text)
      .join(joiner);
    if (picked !== '') return { text: picked, usedPath: 'candidates[0].content.parts[text!thought]' };
  }

  for (const [p, tokens] of AUTO_TOKENIZED) {
    const v = getByPath(data, tokens);
    const s = stringifyValue(v, joiner);
    if (s !== null && s !== '') return { text: s, usedPath: p };
  }

  return { text: null, usedPath: null };
}

/** 提取失败时给用户看的诊断信息 */
export function describeShape(data, depth = 0, maxDepth = 3) {
  if (data == null) return String(data);
  if (depth >= maxDepth) return Array.isArray(data) ? '[…]' : '{…}';
  if (Array.isArray(data)) {
    if (data.length === 0) return '[]';
    return `[ ${describeShape(data[0], depth + 1, maxDepth)} ]`;
  }
  if (typeof data === 'object') {
    const keys = Object.keys(data).slice(0, 12);
    const inner = keys.map((k) => `${k}: ${describeShape(data[k], depth + 1, maxDepth)}`).join(', ');
    return `{ ${inner} }`;
  }
  if (typeof data === 'string') return `"${data.length > 24 ? data.slice(0, 24) + '…' : data}"`;
  return String(data);
}
