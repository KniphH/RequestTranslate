/**
 * 请求模板解析器 —— 把用户写的「请求文本」解析成 { url, method, headers, body }。
 *
 * 两种写法：curl（推荐，能从 API 文档直接复制）和原始 HTTP 报文（类似 VS Code REST Client）。
 *
 * 词法按 POSIX shell 规则：单引号内全是字面量、双引号内支持 \ 转义、行尾 \ 续行、
 * token 起始处的 # 视为注释（引号内的 # 是普通字符，所以 JSON 里夹一行 # 注释也不吃后面的内容）。
 */

const CURL_VALUE_FLAGS = new Set([
  'X', 'H', 'd', 'u', 'b', 'A', 'e', 'o', 'w', 'T', 'F', 'x', 'E', 'K', 'm', 'r', 'y', 'z', 'Y', 'c', 'C'
]);


/** 长选项：这些需要吃掉后面的值 */
const CURL_LONG_VALUE = new Set([
  '--request', '--header', '--data', '--data-raw', '--data-binary', '--data-ascii',
  '--data-urlencode', '--url', '--user', '--cookie', '--cookie-jar', '--user-agent',
  '--referer', '--oauth2-bearer', '--proxy', '--cert', '--key', '--cacert', '--output',
  '--form', '--form-string', '--upload-file', '--max-time', '--connect-timeout',
  '--retry', '--write-out', '--resolve', '--interface', '--limit-rate'
]);

/** 长选项：无值 */
const CURL_LONG_BOOL = new Set([
  '--compressed', '--insecure', '--silent', '--show-error', '--verbose', '--location',
  '--no-buffer', '--fail', '--no-progress-meter', '--http1.1', '--http2', '--get', '--globoff'
]);

/* ---- 词法分析 ---- */

/**
 * 把请求文本切成 token，模拟 POSIX shell 的引号 / 转义 / 续行行为。
 * @param {string} src
 * @param {object} [trace] 编辑器用的 token 范围与解码前位置，执行请求时无需收集。
 * @returns {string[]}
 */
export function tokenize(src, trace) {
  const tokens = [];
  let cur = '';
  let started = false;
  let i = 0;
  const n = src.length;
  let start = 0;
  let quoteAt = 0;
  let positions = [];
  if (trace) {
    trace.tokens = [];
    trace.comments = [];
  }
  /** @type {'normal'|'single'|'double'} */
  let state = 'normal';

  const flush = () => {
    if (started) {
      tokens.push(cur);
      if (trace) {
        trace.tokens.push({ start, end: i, positions });
        positions = [];
      }
      cur = '';
      started = false;
    }
  };
  const append = (char) => {
    cur += char;
    if (trace) positions.push(i);
  };

  while (i < n) {
    const c = src[i];

    if (state === 'normal') {
      // 续行：反斜杠 + 换行。必须处理偶数个反斜杠：`\\` + 换行里的换行不是续行。
      if (c === '\\' && src[i + 1] === '\n') { i += 2; continue; }
      if (c === '\\' && src[i + 1] === '\r' && src[i + 2] === '\n') { i += 3; continue; }

      if (c === ' ' || c === '\t' || c === '\n' || c === '\r') {
        flush();
        i += 1;
        continue;
      }
      // 只在 token 起始处把 # 当注释（foo#bar 不算）
      if (c === '#' && !started) {
        const commentStart = i;
        while (i < n && src[i] !== '\n') i += 1;
        trace?.comments.push([commentStart, i]);
        continue;
      }
      if (!started) start = i;
      started = true;
      /* POSIX shell：引号外的反斜杠转义下一个字符（`\'` → 字面撇号，`\\` → 字面反斜杠）。
         先吃掉两个字符，`\\'` 才会被正确理解为「反斜杠 + 开始引号」。 */
      if (c === '\\') {
        if (i + 1 < n) { append(src[i + 1]); i += 2; continue; }
        append('\\');
        i += 1;
        continue;
      }
      if (c === "'" || c === '"') {
        quoteAt = i;
        state = c === "'" ? 'single' : 'double';
        i += 1;
        continue;
      }
      append(c);
      i += 1;
      continue;
    }

    if (state === 'single') {
      if (c === "'") { state = 'normal'; i += 1; continue; }
      append(c);
      i += 1;
      continue;
    }

    // state === 'double'
    if (c === '\\') {
      const nx = src[i + 1];
      if (nx === '"' || nx === '\\' || nx === '$' || nx === '`') { append(nx); i += 2; continue; }
      if (nx === '\n') { i += 2; continue; }
      if (nx === '\r' && src[i + 2] === '\n') { i += 3; continue; }
      append('\\');
      i += 1;
      continue;
    }
    if (c === '"') { state = 'normal'; i += 1; continue; }
    append(c);
    i += 1;
  }

  flush();
  if (trace && state !== 'normal') trace.openQuote = quoteAt;
  return tokens;
}

/* ---- curl 解析 ---- */

function addHeader(headers, rawHeader, warnings) {
  const idx = rawHeader.indexOf(':');
  if (idx <= 0) return;
  const name = rawHeader.slice(0, idx).trim();
  const value = rawHeader.slice(idx + 1).trim();
  if (!name) return;
  const existingKey = Object.keys(headers).find((k) => k.toLowerCase() === name.toLowerCase());
  if (existingKey) {
    if (name.toLowerCase() === 'cookie') {
      // Cookie 多行按 RFC 合并成一行；直接覆盖会让前面那条登录态丢掉。
      const prev = String(headers[existingKey] || '');
      headers[existingKey] = prev && value ? prev + '; ' + value : (prev || value);
    } else {
      const prev = String(headers[existingKey] || '');
      headers[existingKey] = prev && value ? prev + ', ' + value : (prev || value);
      if (warnings) warnings.push(`同名请求头 ${name} 已合并`);
    }
    return;
  }
  headers[name] = value;
}

function mergeCookie(headers, value) {
  const existingKey = Object.keys(headers).find((k) => k.toLowerCase() === 'cookie');
  if (existingKey) {
    const prev = String(headers[existingKey] || '');
    headers[existingKey] = prev && value ? prev + '; ' + value : (prev || value);
  } else {
    headers.Cookie = value;
  }
}

function base64(str) {
  if (typeof btoa === 'function') {
    // btoa 只吃 latin1，中文用户名密码先转 UTF-8 字节
    const bytes = new TextEncoder().encode(str);
    let bin = '';
    for (const b of bytes) bin += String.fromCharCode(b);
    return btoa(bin);
  }
  return Buffer.from(str, 'utf-8').toString('base64');
}

/**
 * 解析 curl 命令。
 * @param {string} src
 */
export function parseCurl(src, trace) {
  const tokens = tokenize(src, trace);
  if (trace) {
    trace.values = tokens;
    trace.optionValues = new Map();
  }
  const result = {
    url: '',
    method: '',
    headers: /** @type {Record<string,string>} */ ({}),
    body: /** @type {string|null} */ (null),
    warnings: /** @type {string[]} */ ([])
  };

  const dataParts = [];
  const dataRanges = [];
  const addData = (value, index, offset = 0) => {
    dataParts.push(value);
    if (trace) dataRanges.push(trace.tokens[index]?.positions.slice(offset) || []);
  };
  const traceOption = (index, offset, length, kind) => {
    const positions = trace?.tokens[index]?.positions;
    if (!positions || !length) return;
    trace.optionValues.set(index, {
      offset, start: positions[offset], end: positions[offset + length - 1] + 1, kind
    });
  };
  const setMethod = (value, index, offset) => {
    result.method = value.toUpperCase();
    traceOption(index, offset, value.length, 'method');
  };
  const addRequestHeader = (value, index, offset) => {
    addHeader(result.headers, value, result.warnings);
    if (trace) traceOption(index, offset, value.indexOf(':') + 1, 'name');
  };
  let useGet = false;

  /* 这些 curl 参数要读**本地文件**，扩展读不了 —— 但**不能静默**（kniph 2026-10-18 通读）：
     README 把它们列成「限制」，可实际行为是「`-d @body.json` 把 @body.json 这一串**当请求体发出去**」、
     「-F / -T 直接丢掉」。用户从 API 文档抄一段带 @ 的 curl 过来，只会收到看不懂的服务端报错。
     这里的 warnings 会被 result.warnings 带到面板的「…」和设置页的 warn badge 上。 */
  /* 提示也带 code：显示层（background / 设置页）按语言渲染，text 留中文原文。 */
  const note = (item) => {
    if (!result.warnings.some((w) => w && w.text === item.text)) result.warnings.push(item);
  };
  const NOTE_AT_FILE = {
    code: 'parse_at_file',
    text: '请求体写的是 @文件 —— curl 会去读本地文件，扩展读不了，会把这段 @… 原样当请求体发出去'
  };
  const NOTE_UPLOAD = {
    code: 'parse_upload',
    text: '-F / --form / -T 这类上传文件的参数要读本地文件，扩展不支持，这一段已忽略'
  };
  const NOTE_URLENCODE = {
    code: 'parse_urlencode',
    text: '--data-urlencode 的值没有做 URL 编码 (curl 会编，扩展按原样发)—— 需要编码请自己在模板里写好'
  };

  // 跳过开头的 curl 本身
  let i = 0;
  if (tokens.length && /^curl(\.exe)?$/i.test(tokens[0])) i = 1;

  const next = () => tokens[i++];

  for (; i < tokens.length; ) {
    const index = i;
    let tok = tokens[i];

    // 长选项
    if (tok.startsWith('--')) {
      i += 1;
      let name = tok;
      let inlineValue = null;
      const eq = tok.indexOf('=');
      if (eq !== -1) {
        name = tok.slice(0, eq);
        inlineValue = tok.slice(eq + 1);
      }

      if (CURL_LONG_VALUE.has(name)) {
        const value = inlineValue !== null ? inlineValue : (next() ?? '');
        const valueIndex = inlineValue !== null ? index : i - 1;
        const offset = inlineValue !== null ? eq + 1 : 0;
        switch (name) {
          case '--request': setMethod(value, valueIndex, offset); break;
          case '--header': addRequestHeader(value, valueIndex, offset); break;
          case '--data':
          case '--data-raw':
          case '--data-binary':
          case '--data-ascii':
          case '--data-urlencode':
            /* `--data-raw` 的 `@` 是普通字符（curl 语义），不会读本地文件，别误报。 */
            if (name !== '--data-raw' && String(value).startsWith('@')) note(NOTE_AT_FILE);
            if (name === '--data-urlencode') note(NOTE_URLENCODE);
            addData(value, valueIndex, offset);
            break;
          case '--form':
          case '--form-string':
          case '--upload-file':
            note(NOTE_UPLOAD);
            break;
          case '--url': result.url = value; break;
          case '--user': result.headers['Authorization'] = 'Basic ' + base64(value); break;
          case '--cookie': mergeCookie(result.headers, value); break;
          case '--user-agent': result.headers['User-Agent'] = value; break;
          case '--referer': result.headers['Referer'] = value; break;
          case '--oauth2-bearer': result.headers['Authorization'] = 'Bearer ' + value; break;
          default: break;
        }
        continue;
      }

      if (CURL_LONG_BOOL.has(name)) {
        if (name === '--get') useGet = true;
        continue;
      }

      // 不认识的长选项：带 = 的已经拿到值，不带的就放过去，不能瞎吃下一个 token
      continue;
    }

    // 短选项（含 -d'xxx' 这种黏在一起写的）
    if (tok.length > 1 && tok[0] === '-' && tok !== '-') {
      i += 1;
      const flag = tok[1];
      let inlineValue = tok.length > 2 ? tok.slice(2) : null;

      if (CURL_VALUE_FLAGS.has(flag)) {
        const value = inlineValue !== null && inlineValue !== '' ? inlineValue : (next() ?? '');
        const valueIndex = inlineValue ? index : i - 1;
        const offset = inlineValue ? 2 : 0;
        switch (flag) {
          case 'X': setMethod(value, valueIndex, offset); break;
          case 'H': addRequestHeader(value, valueIndex, offset); break;
          case 'd':
            if (String(value).startsWith('@')) note(NOTE_AT_FILE);
            addData(value, valueIndex, offset);
            break;
          case 'F':
          case 'T':
            note(NOTE_UPLOAD);
            break;
          case 'u': result.headers['Authorization'] = 'Basic ' + base64(value); break;
          case 'b': mergeCookie(result.headers, value); break;
          case 'A': result.headers['User-Agent'] = value; break;
          case 'e': result.headers['Referer'] = value; break;
          default: break;
        }
        continue;
      }

      if (flag === 'G') useGet = true;
      /* 组合短选项：`-sSL`（全是无值旗标）、`-sd 'a=1'`（后面跟有值旗标）都算。
         首个字符（`flag`）上面已经处理过，这里从**余下部分**继续逐个看。

         ⚠️ 这里的守卫原来写的是 `inlineValue === null && tok.length > 2` ——
         **恒为假**（tok.length > 2 时 inlineValue 必不为 null），整段是死代码
         （kniph 2026-10-18 用覆盖率扫出来的）。后果不是「少个优化」而是**解析错**：
         `curl -sd 'a=1' https://x` 里 `d` 被当成无意义的字符丢掉，于是 `a=1`
         变成了 URL、body 为空、方法 GET —— 而 curl 的语义是 `-s` + `-d a=1`。

         有值旗标按 curl 的规矩吃掉**余下的字符**当参数，余下为空才吃下一个 token。 */
      if (inlineValue) {
        let rest = inlineValue;
        while (rest) {
          const ch = rest[0];
          rest = rest.slice(1);
          if (CURL_VALUE_FLAGS.has(ch)) {
            const value = rest || (next() ?? '');
            const valueIndex = rest ? index : i - 1;
            const offset = rest ? tok.length - rest.length : 0;
            if (ch === 'H') addRequestHeader(value, valueIndex, offset);
            else if (ch === 'd') addData(value, valueIndex, offset);
            else if (ch === 'X') setMethod(value, valueIndex, offset);
            else if (ch === 'u') result.headers['Authorization'] = 'Basic ' + base64(value);
            else if (ch === 'b') mergeCookie(result.headers, value);
            else if (ch === 'A') result.headers['User-Agent'] = value;
            else if (ch === 'e') result.headers['Referer'] = value;
            else if (ch === 'F' || ch === 'T') note(NOTE_UPLOAD);
            break; // 有值旗标把后面的字符都当参数了
          }
          if (ch === 'G') useGet = true;
        }
      }
      continue;
    }

    /* 裸参数：第一个当作 URL，其余忽略。
       **不用在这里判「它是不是某个 flag」** —— 带 `-` 的选项（长短都在内）
       在上面两个分支里就被接走了，能落到这一行的必然不带 `-`。
       （这里原本还有一个 else-if 去判 `CURL_BOOL_FLAGS`，但那个分支体是空的、
       而 else 本来也什么都不做 —— 命中与否行为完全一样，2026-10-18 通读删掉。） */
    i += 1;
    if (!result.url) result.url = tok;
  }

  if (dataParts.length) {
    if (trace && dataRanges.length === 1 && !useGet) trace.bodyOffsets = dataRanges[0];
    result.body = dataParts.join('&');
    if (useGet) {
      // -G：把数据拼到 query。curl 会对每段 k=v 做 URL 编码，保留开头的 = 分隔；
      // 已编码过的值先解开再编，避免 %20 变成 %2520。
      const encodeOne = (s) => {
        try { return encodeURIComponent(decodeURIComponent(s)); }
        catch { return encodeURIComponent(s); }
      };
      const qs = result.body
        .split('&')
        .filter((part) => part !== '')
        .map((part) => {
          const eq = part.indexOf('=');
          if (eq < 0) return encodeOne(part);
          return encodeOne(part.slice(0, eq)) + '=' + encodeOne(part.slice(eq + 1));
        })
        .join('&');
      if (qs) result.url += (result.url.includes('?') ? '&' : '?') + qs;
      result.body = null;
    }
  }

  if (!result.method) result.method = result.body !== null ? 'POST' : 'GET';

  return result;
}

/* ---- 原始 HTTP 报文解析 ---- */

/**
 * 解析 `POST https://x HTTP/1.1` 这种原始报文。
 * @param {string} src
 * @returns {object|null}
 */
export function parseRawHttp(src, trace) {
  /* 逐行读但**保留 body 原始字节**：以前先把整篇 \r\n 归一成 \n，
     multipart/表单里的 CRLF 也跟着被改掉。这里只在对 header 行判空时剥掉行尾 \r，
     body 直接切原文。方法允许常见 HTTP token（CONNECT/PROPFIND 等），不再白名单截断。 */
  let pos = 0;
  const readLine = () => {
    if (pos >= src.length) return null;
    const start = pos;
    let nl = src.indexOf('\n', pos);
    const end = nl < 0 ? src.length : nl;
    pos = nl < 0 ? src.length : nl + 1;
    let line = src.slice(start, end);
    if (line.endsWith('\r')) line = line.slice(0, -1);
    return line;
  };

  let first = null;
  for (;;) {
    const line = readLine();
    if (line === null) return null;
    const t = line.trim();
    if (t === '' || t.startsWith('#')) continue;
    first = line;
    break;
  }
  const m = first.trim().match(/^([A-Z][A-Z0-9_-]*)\s+(\S+)(?:\s+HTTP\/[\d.]+)?$/i);
  if (!m) return null;

  const result = {
    url: m[2],
    method: m[1].toUpperCase(),
    headers: /** @type {Record<string,string>} */ ({}),
    body: /** @type {string|null} */ (null),
    warnings: /** @type {string[]} */ ([])
  };

  for (;;) {
    const line = readLine();
    if (line === null) break;
    if (line.trim() === '') break;
    // header 续行（以空格开头）—— 极罕见。addHeader 认不出「没有冒号」会静默丢弃：
    // 与其留个假装拼接的注释，不如把值拼到上一个 header 后面（RFC 5322 的折行语义）
    if (/^[ \t]/.test(line) && Object.keys(result.headers).length) {
      const last = Object.keys(result.headers).pop();
      result.headers[last] += ' ' + line.trim();
    } else {
      addHeader(result.headers, line, result.warnings);
    }
  }

  /* 只有真正没有字符才算无 body；纯空白（如 "\n  "）也保留，POST 空体语义不丢。 */
  if (pos < src.length) result.body = src.slice(pos);
  if (trace) trace.bodyStart = pos;

  return result;
}

/* ---- 入口 ---- */

/**
 * 自动判断是 curl 还是原始报文，并解析。
 * @param {string} src 已经完成变量替换的请求文本
 * @returns {{url:string, method:string, headers:Record<string,string>, body:string|null, warnings:string[], style:'curl'|'raw'}}
 */
export function parseRequest(src) {
  const text = (src || '').trim();
  const out = (r, style) => ({ ...r, style });

  if (text === '') {
    return out({ url: '', method: 'GET', headers: {}, body: null, warnings: ['请求模板为空'] }, 'curl');
  }

  // 去掉前导注释行后再看首行长什么样
  const probe = text.replace(/^(?:\s*#.*\n)+/, '').trim();

  const looksCurl = /^curl(\s|\.exe|$)/i.test(probe);
  const looksFlags = /^-{1,2}[A-Za-z]/.test(probe);
  const looksRaw = /^[A-Z][A-Z0-9_-]*\s+\S+/i.test(probe);

  if (looksCurl || (looksFlags && !looksRaw)) return out(parseCurl(src), 'curl');

  if (looksRaw) {
    const raw = parseRawHttp(src);
    if (raw) return out(raw, 'raw');
  }

  // 兜底：按 curl 解析，尽量救回来
  return out(parseCurl(src), 'curl');
}

/**
 * 判断请求体是不是 JSON，如果是但里面有 `#` 注释行，就剥掉注释。
 * 只在解析失败时调用，成功时保持用户原文。
 * @param {string} body
 * @returns {{text:string, changed:boolean}|null}
 */
export function repairJsonComments(body) {
  let out = '';
  let inString = false;
  let escaped = false;

  for (let i = 0; i < body.length; i += 1) {
    const c = body[i];
    if (inString) {
      out += c;
      if (escaped) escaped = false;
      else if (c === '\\') escaped = true;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') { inString = true; out += c; continue; }
    if (c === '#') {
      while (i < body.length && body[i] !== '\n') i += 1;
      /* 保留注释换行，避免 `true#c\ntrue` 被粘成 `truetrue`。for 的 i+=1 会跳过这个换行。 */
      if (i < body.length) out += '\n';
      continue;
    }
    out += c;
  }

  if (out === body) return null;
  return { text: out, changed: true };
}

/**
 * 尝试把「长得像 JSON 但不合法」的请求体救回来。
 * 依次尝试：
 *   1. 剥掉字符串外的 # 注释行
 *   2. 把字符串内的裸换行转义成 \n
 * 只在原始文本解析失败时调用，成功时绝不改动用户原文。
 *
 * @param {string} body
 * @returns {{text:string, notes:string[]}|null}
 */
export function repairJsonBody(body) {
  const notes = [];

  if (!/^\s*[[{]/.test(body)) return null;

  try {
    JSON.parse(body);
    return null; // 本来就是合法 JSON
  } catch {
    /* 继续尝试修复 */
  }

  let candidate = body;

  const deComment = repairJsonComments(candidate);
  if (deComment) {
    candidate = deComment.text;
    notes.push('已忽略请求体里的 # 注释行');
    try {
      JSON.parse(candidate);
      return { text: candidate, notes };
    } catch {
      /* 继续 */
    }
  }

  const unnewlined = escapeBareNewlinesInStrings(candidate);
  if (unnewlined !== candidate) {
    candidate = unnewlined;
    notes.push('已把字符串里的裸换行转义为 \\n');
    try {
      JSON.parse(candidate);
      return { text: candidate, notes };
    } catch {
      /* 救不回来 */
    }
  }

  return null;
}

/** 把 JSON 字符串内部的裸换行 / 回车 / 制表符转义 */
function escapeBareNewlinesInStrings(text) {
  let out = '';
  let inString = false;
  let escaped = false;

  for (const c of text) {
    if (inString) {
      if (escaped) { out += c; escaped = false; continue; }
      if (c === '\\') { out += c; escaped = true; continue; }
      if (c === '"') { out += c; inString = false; continue; }
      if (c === '\n') { out += '\\n'; continue; }
      if (c === '\r') { out += '\\r'; continue; }
      if (c === '\t') { out += '\\t'; continue; }
      out += c;
      continue;
    }
    if (c === '"') { inString = true; out += c; continue; }
    out += c;
  }

  return out;
}

/**
 * 校验解析结果，返回人类可读的问题列表。
 */
export function validateParsedRequest(req) {
  const problems = [];
  if (!req.url) problems.push({ code: 'parse_no_url', text: '没有解析出 URL：请确认请求里包含完整的 https:// 地址' });
  else if (!/^https?:\/\//i.test(req.url)) {
    problems.push({ code: 'parse_bad_url', text: 'URL 看起来不是绝对地址："$1$"', params: [req.url] });
  }
  if (req.body !== null && req.method === 'GET') problems.push({ code: 'parse_get_body', text: 'GET 请求带了 body，浏览器会丢掉它' });
  return problems;
}
