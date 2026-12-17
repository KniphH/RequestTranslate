import { isSecretVar } from './template.js';

/* 展示用的打码：网络请求、预览、错误文案、诊断信息共用这一份，避免几处各写一套。 */

/** 打码后统一留这个尾巴，顺带当成「这段已经打过了」的记号（见 maskAuthHeaders） */
const MASKED = '… (已隐藏)';

/** 比这更短的值不做替换：一个 2 字符的「密钥」会把预览里所有同名片段都涂掉 */
const MIN_SECRET_LEN = 4;

export function maskSecret(value) {
  const s = String(value ?? '').trim();
  if (!s) return '(还没填)';
  const chars = Array.from(s);
  if (chars.length <= 6) return '***';
  // 按码点截，别把 emoji 这类代理对切成孤立高代理项。
  return chars.slice(0, 6).join('') + MASKED;
}

/**
 * 把 vars 里名字含 key / token / secret / password 的值在文本中的每种出现形式
 * 都换成打码版。URL 编码和 JSON 转义后的值也要覆盖，避免诊断回显漏掉。
 */
export function maskSecretOccurrences(text, vars) {
  let out = String(text ?? '');
  if (!out) return out;
  for (const [name, value] of Object.entries(vars || {})) {
    if (!isSecretVar(name) && !/(?:token|secret|password)/i.test(name)) continue;
    const v = String(value ?? '').trim();
    if (v.length < MIN_SECRET_LEN) continue;
    let encoded = v;
    let shell = v;
    try { encoded = encodeURIComponent(v); } catch { /* Keep masking malformed Unicode verbatim. */ }
    if (v.includes("'")) shell = v.replace(/'/g, "'\\''");
    const variants = [...new Set([v, encoded, JSON.stringify(v).slice(1, -1), shell])]
      .filter(Boolean)
      .sort((a, b) => b.length - a.length);
    for (const variant of variants) out = out.split(variant).join(maskSecret(v));
  }
  return out;
}

function maskAuthValue(value) {
  const s = String(value || '');
  const m = /^\s*Bearer\s*(.*)$/i.exec(s);
  if (!m) return s.trim() ? maskSecret(s) : s;
  return 'Bearer ' + maskSecret(m[1]);
}

export function maskAuthHeaders(headers, vars = {}) {
  const out = {};
  for (const [k, v] of Object.entries(headers || {})) {
    let val = maskSecretOccurrences(v, vars);
    // 变量那一步已经打过的别再打一遍 —— 会叠成两层遮蔽标记。
    const secretHeader = /^(?:authorization|proxy-authorization)$/i.test(k) ||
      /(?:api[-_]?key|auth[-_]?token|access[-_]?token|secret|password|cookie|x-auth)/i.test(k);
    if (secretHeader && !val.includes(MASKED)) val = maskAuthValue(val);
    out[k] = val;
  }
  return out;
}

/** 从请求头和 URL 查询串里补出「没走变量、直接写死」的凭据，一并参与打码。 */
export function diagnosticVarsForRequest(vars = {}, request = {}) {
  const out = { ...vars };
  let count = 0;
  const add = (value) => {
    const secret = String(value || '').replace(/^\s*(?:Bearer|Basic)(?:\s+|$)/i, '').trim();
    if (secret.length >= MIN_SECRET_LEN) out['diagnosticKey' + count++] = secret;
  };
  for (const [name, value] of Object.entries(request.headers || {})) {
    if (/authorization|api[-_]?key|auth[-_]?token|access[-_]?token|token|secret|password|cookie|x-auth/i.test(name)) add(value);
  }
  try {
    const url = new URL(request.url);
    for (const [name, value] of url.searchParams) if (/key|token|secret|password/i.test(name)) add(value);
    /* userinfo（https://user:pass@host）里的密码也是凭据：只补密码本身，
       用户名不补 —— 普通用户名被当成密钥全局替换会误伤诊断文本。 */
    if (url.password) add(url.password);
    /* fragment 不进 searchParams：OAuth 隐式流把 access_token 放在 # 后面，
       同样按敏感参数名补进来，maskRequest / 结果诊断才盖得住。 */
    if (url.hash && url.hash.length > 1) {
      for (const [name, value] of new URLSearchParams(url.hash.slice(1))) {
        if (/key|token|secret|password/i.test(name)) add(value);
      }
    }
  } catch { /* Invalid URLs are reported by request validation. */ }
  return out;
}

/** 展示用请求：永远返回新对象，不碰真正要发出去的那份。 */
export function maskRequest(req, vars = {}) {
  const out = { ...req };
  const secrets = diagnosticVarsForRequest(vars, req);
  if (typeof out.url === 'string') out.url = maskSecretOccurrences(out.url, secrets);
  out.headers = maskAuthHeaders(out.headers, secrets);
  if (typeof out.body === 'string') out.body = maskSecretOccurrences(out.body, secrets);
  return out;
}

/** 文本里的 URL 查询参数凭据（?token=...&session=...）统一打码，保留域名和路径便于排障。 */
export function redactUrlQuery(text) {
  return String(text ?? '').replace(
    /([?&](?:api[-_]?key|key|access[-_]?token|token|secret|password|passwd|session|auth|cookie)=)([^&#\s"'<>]+)/gi,
    (_, prefix, value) => prefix + (value ? '***' : '')
  );
}

/**
 * URL userinfo 里的密码（https://user:pass@host）整体遮蔽，保留用户名、域名和路径。
 * 没有密码段（user@host）时不动，避免把普通用户名涂花。
 */
export function redactUrlUserInfo(text) {
  return String(text ?? '').replace(
    /([a-z][a-z0-9+.-]*:\/\/)([^/\s@"'<>]*):([^/\s@"'<>]+)@/gi,
    (_, scheme, user) => `${scheme}${user}:***@`
  );
}

/**
 * URL fragment 里的凭据参数（#access_token=...，OAuth 隐式流常见）遮蔽。
 * 第一个参数前面是 # 而不是 ?/&，redactUrlQuery 够不着，单独补一条。
 */
export function redactUrlFragment(text) {
  return String(text ?? '').replace(
    /(#(?:[^?#\s"'<>]*&)?(?:api[-_]?key|key|access[-_]?token|token|secret|password|passwd|session|auth|cookie)=)([^&#\s"'<>]+)/gi,
    (_, prefix, value) => prefix + (value ? '***' : '')
  );
}

/**
 * 任意文本里裸写的凭据对（没有 ?/& 前缀，例如浏览器错误消息把整段 URL 或
 * token=... 拼进 detail）。名字前必须是非单词字符（覆盖 x-api-key 这类带前缀的
 * 常见名，又不会把 monkey= 里的 key 后缀误当凭据），值至少 4 个字符，避免涂花短句。
 * 已经被 redactUrlQuery / redactUrlFragment 打成 *** 的值只有 3 个字符，不会重复命中。
 */
const BARE_CRED_PAIR_RE =
  /(^|[^\w])(api[-_]?key|access[-_]?token|token|secret|password|passwd|session|auth|cookie|key)(=)([^\s"'<>,;&#]{4,})/gi;

export function redactBareCredentialPairs(text) {
  return String(text ?? '').replace(BARE_CRED_PAIR_RE, (_, pre, name, eq) => pre + name + eq + '***');
}

/**
 * 任意文本里的 Authorization 方案凭据（`Bearer <token>` / `Basic <base64>`）。
 * 只遮令牌本体、保留方案名；令牌至少 8 个字符，避免把普通英文句子里的 Bearer 涂花。
 * 已经被 maskSecretOccurrences 打成「前 6 字符 + 标记」的串含空格/省略号，不会重复命中。
 */
const BEARER_TOKEN_RE = /\b(Bearer|Basic)\s+([A-Za-z0-9._~+/-]{8,})/gi;

export function redactBearerTokens(text) {
  return String(text ?? '').replace(BEARER_TOKEN_RE, '$1 ***');
}

/**
 * 后台回传 detail / 异常消息的统一清洗：在 redactUrlQuery 之上补
 * userinfo 密码、fragment 凭据参数、裸 name=value 凭据对与 Bearer/Basic 令牌。
 * 只遮蔽值，保留域名 / 路径 / 参数名便于排障；普通错误文案原样返回；
 * 对非字符串入参做 String 归一，空串原样返回（不会把非空输入洗成空串）。
 */
export function redactDetailText(value) {
  let out = String(value ?? '');
  if (!out) return out;
  out = redactUrlQuery(out);
  out = redactUrlUserInfo(out);
  out = redactUrlFragment(out);
  out = redactBareCredentialPairs(out);
  out = redactBearerTokens(out);
  return out;
}

/**
 * 错误文案 / 提示里出现的密钥也要按同一规则隐藏：先按已知变量值打码
 * （保留 maskSecret 的前 6 字符 + 标记口径），再做 URL / 裸凭据的结构兜底，
 * 覆盖「没走变量、直接写死在 URL 或错误消息里」的凭据。
 */
export function redactErrorText(text, vars) {
  return redactDetailText(maskSecretOccurrences(text, vars));
}

/**
 * 诊断文本（原始响应、OCR 错误、problems 参数等）单独走这里，语义与错误文案一致：
 * 先按已知变量值打码，再做 URL / 裸凭据的结构兜底，盖住写死在文本里、
 * 但没进 vars 的凭据。成功译文不走这里（见 maskResultDiagnostics 的 ok 分支）。
 */
export function maskDiagnosticText(value, vars = {}) {
  return redactDetailText(maskSecretOccurrences(value, vars));
}

/** 结果出引擎前的最后一道兜底：所有展示字段都过遮蔽，成功的译文不动。 */
export function maskResultDiagnostics(result, vars = {}) {
  if (!result) return result;
  const mask = (value) => typeof value === 'string' ? maskDiagnosticText(value, vars) : value;
  const maskEntry = (entry) => {
    if (typeof entry === 'string') return mask(entry);
    if (!entry || typeof entry !== 'object') return entry;
    const copy = { ...entry };
    if ('text' in copy) copy.text = mask(copy.text);
    if ('shape' in copy) copy.shape = mask(copy.shape);
    if (Array.isArray(copy.params)) copy.params = copy.params.map(mask);
    return copy;
  };
  result.error = mask(result.error);
  if (typeof result.errorSummary === 'string') {
    result.errorSummary = mask(result.errorSummary);
    result.statusText = mask(result.statusText);
  }
  result.raw = mask(result.raw);
  result.model = mask(result.model);
  if (!result.ok) result.text = mask(result.text);
  if (Array.isArray(result.errorParams)) result.errorParams = result.errorParams.map(mask);
  if (Array.isArray(result.problems)) result.problems = result.problems.map(maskEntry);
  if (Array.isArray(result.warnings)) result.warnings = result.warnings.map(maskEntry);
  return result;
}
