/**
 * 请求执行引擎
 * 干的事只有四步：
 *   1. 用变量把请求模板里的 {{...}} 替换掉
 *   2. 把替换后的文本解析成 { url, method, headers, body }
 *   3. fetch 出去
 *   4. 按响应格式把译文流式抠出来
 *
 * 用户的请求文本除了占位符之外，一个字节都不会被改写。
 */

import { parseRequest, validateParsedRequest, repairJsonBody } from './request-parser.js';
import { renderTemplate, firstModelVars } from './template.js';
import { extractContent, describeShape } from './extract.js';
import { runAdapter } from './adapters.js';
import { isHttpError, structuredErrorMessage, responseErrorMessage } from './request-errors.js';
import {
  maskRequest, maskResultDiagnostics, maskDiagnosticText,
  diagnosticVarsForRequest, redactErrorText
} from './redact.js';

const RAW_LIMIT = 400000;
/* 流式译文 / 思考文本 / 协议缓冲的独立字符上限（审计 14-security-authz P2-6）。
   raw 只限制诊断原文；acc/racc 与 SSE/NDJSON 的 buffer/tail/all 以前可以无限增长，
   畸形超大响应（长期不发分隔符）会把内存撑爆。与 RAW_LIMIT 同量级，超限截断并只警告一次。 */
const STREAM_TEXT_LIMIT = 400000;

/**
 * 分片拼接：自动判断接口给的是「增量」还是「全量」。
 * - 增量：把新分片追加到已累计文本后面
 * - 全量：新分片以已累计文本开头且更长 → 直接替换
 *
 * 两种流在分片层面的唯一区别就是这一条 startsWith 判据 —— 真全量流的每一帧
 * 都是「上一帧 + 更多」，真增量流是往后拼的片段。
 *
 * 曾经的疑虑（2026-10-18 通读时提出）：增量流里如果某帧**恰好**以已累计文本开头，
 * 会不会被误判成全量替换而丢字？**不会** —— 那种情况下两边的结果本来就应该一样：
 *   · 若那一帧是完整译文（全量语义）→ 替换正确
 *   · 若那一帧只是下一段片段（增量语义）→ 它本身就包含了前面的内容，
 *     追加和替换得到的是同一串文本
 * 换句话说 startsWith 判据在两种语义下**不产生分歧**，不需要额外状态。
 */
function makeAccumulator(onLimit) {
  let acc = '';
  /* 全量快照型流（每帧都是「上次全文 + 更多」）锁定后直接整体替换，避免每帧 O(n) 前缀比较。 */
  let snapshotMode = 0;
  /* 超限只警告一次（每个累积器各自一次），避免超大响应每帧刷一条警告。 */
  let limitWarned = false;
  const clamp = (next) => {
    if (typeof next !== 'string' || next.length <= STREAM_TEXT_LIMIT) return next;
    if (!limitWarned) {
      limitWarned = true;
      try { if (typeof onLimit === 'function') onLimit(STREAM_TEXT_LIMIT); } catch { /* 警告失败不影响累积 */ }
    }
    return next.slice(0, STREAM_TEXT_LIMIT);
  };
  return {
    push(piece) {
      if (!piece) return acc;
      if (!acc) {
        acc = clamp(piece);
      } else if (snapshotMode === 1) {
        if (piece.startsWith(acc)) {
          // 等长重复帧 / 更长的新快照都可以 O(1) 接受
          if (piece.length >= acc.length) acc = clamp(piece);
        } else {
          snapshotMode = 0;
          acc = clamp(acc + piece);
        }
      } else if (piece === acc) {
        // 重复帧，忽略
      } else if (piece.length > acc.length && piece.startsWith(acc)) {
        acc = clamp(piece);
        snapshotMode = 1;
      } else {
        acc = clamp(acc + piece);
      }
      return acc;
    },
    /** 兼容调用方（pack 里统一走 finish 定稿）—— 单路径实现没有延迟决策 */
    finish() {
      return acc;
    },
    get() {
      return acc;
    }
  };
}

/**
 * 从响应里挑出「思考内容」。
 * 只认 reasoning_content 这个名字（DeepSeek / Ling 等都用它），
 * 返回空串代表这一帧没有思考内容。
 */
function pickReasoning(data) {
  if (!data || typeof data !== 'object') return '';
  const c0 = Array.isArray(data.choices) ? data.choices[0] : null;
  const tries = [
    c0 && c0.delta && c0.delta.reasoning_content,
    c0 && c0.message && c0.message.reasoning_content,
    data.delta && data.delta.reasoning_content,
    data.reasoning_content
  ];
  for (const v of tries) {
    if (typeof v === 'string' && v) return v;
  }
  return '';
}

function looksLikeFullJson(text) {
  const t = text.trim();
  if (!t.startsWith('{') && !t.startsWith('[')) return false;
  try {
    return typeof JSON.parse(t) === 'object';
  } catch {
    return false;
  }
}

/**
 * 没有 Content-Type 可依据时，看开头猜响应格式。
 * `probe` 是**已经去掉 BOM、去过前导空白**的那一段。
 * peek 分支和「没有流、整体读一次」那条路共用 —— 判断口径必须一样，
 * 不然同一个响应在有流 / 没流时会被认成两种格式。
 */
function isSseResidue(block) {
  return String(block || '').split('\n').every((line) => {
    const t = line.trim();
    return !t || t.startsWith(':') || /^(?:event|id|retry)\s*:/i.test(t);
  });
}

function classifyPayload(probe) {
  const p = String(probe || '').replace(/^\uFEFF/, '').trimStart();
  // SSE 首行不一定就是 data:（可能是 event:/id:/retry:，前面也可能先来注释行或空行）
  if (/^(?:[ \t]*:[^\n]*(?:\n|$)|[ \t]*\n)*(?:data|event|id|retry)\s*:/i.test(p)) return 'sse';
  if (!p) return 'text';
  if (looksLikeFullJson(p)) return /\n/.test(p) ? 'json' : 'ndjson';
  if (p.startsWith('{') || p.startsWith('[')) return 'json';
  return 'text';
}

/**
 * 读一个响应，把里面的文本抠出来。
 *   * `runRequest`（翻译）—— 要增量回调，边收边吐；
 *   * 设置页那两个「测试」（OCR 供应商 / 一条配置的图片模板）—— 一次性拿结果。
 *
 * 「整体 JSON / SSE / NDJSON / 纯文本」的识别与拼装规则**只有这一份**。实机踩过：图片模板里写了
 * `"stream": true`（Ling 那种）时接口回的是 SSE，谁自己再写一个 `JSON.parse(res.text())` 就当场
 * 报「返回的不是 JSON」。
 *
 * 返回纯数据，不碰调用方的 result。传输途中的 AbortError **不当错误往外抛** —— 返回
 * `aborted: true` 和已经攒到的文本，怎么措辞交给调用方。
 *
 * opts: { path, joiner, responseMode, onDelta, started }
 * 返回: { mode, text, raw, finalData, usedPath, warnings, aborted, error,
 *        ttfbMs, firstDeltaMs, chunks, bytes, reasoningChars }
 */
export async function readResponseBody(res, opts = {}) {
  const path = String(opts.path || '');
  const joiner = String(opts.joiner || '');
  const onDelta = opts.onDelta || null;
  const onActivity = opts.onActivity || null;
  const started = typeof opts.started === 'number' ? opts.started : Date.now();

  let mode = opts.responseMode || 'auto';
  let buffer = '';
  let tail = null;   // peek 模式用：先读出来的第一块
  let raw = '';
  let finalData = null;
  let usedPath = null;
  let ttfbMs = null;
  let firstDeltaMs = null;
  let chunks = 0;
  let bytes = 0;
  let aborted = false;
  let error = null;
  let errorCode = '';
  let errorParams = [];
  let errorMessage = '';
  const warnings = [];
  /* 译文 / 思考文本超限时各记一条警告，形状与下面 diag_no_content 等一致（{code,text}）。
     只在真的超限截断时出现，正常响应的返回字段 / 文本 / 数值完全不变。 */
  const warnTextLimit = (kind) => (limit) => {
    warnings.push({
      code: kind === 'reasoning' ? 'warn_reasoning_limit' : 'warn_text_limit',
      text: kind === 'reasoning'
        ? `思考内容超过 ${limit} 字符上限，已截断显示`
        : `译文内容超过 ${limit} 字符上限，已截断显示`
    });
  };
  const acc = makeAccumulator(warnTextLimit('text'));  // 译文
  const racc = makeAccumulator(warnTextLimit('reasoning')); // 思考内容，用来判断 reasoning 有没有真的关掉

  /* SSE/NDJSON 的协议缓冲 buffer、peek 首块 tail、整体 JSON 累积 all 以前只受 raw 上限
     间接约束 —— raw 停止增长后 buffer 仍可能无限堆积（畸形流长期不发分隔符）。
     用同一个 STREAM_TEXT_LIMIT 兜底，超限截断并只警告一次。 */
  let bufferLimited = false;
  const capStreamBuffer = (buf) => {
    if (typeof buf !== 'string' || buf.length <= STREAM_TEXT_LIMIT) return buf;
    if (!bufferLimited) {
      bufferLimited = true;
      warnings.push({
        code: 'warn_stream_buffer_limit',
        text: `响应流缓冲超过 ${STREAM_TEXT_LIMIT} 字符上限，已截断`
      });
    }
    return buf.slice(0, STREAM_TEXT_LIMIT);
  };

  const pack = () => ({
    mode,
    /* 流结束才定稿：acc 内部同时攒了「按增量」和「按全量」两份，
       finish() 挑出完整的那份（见 makeAccumulator 的注释）。 */
    text: acc.finish(),
    raw,
    finalData,
    usedPath,
    warnings,
    aborted,
    error,
    errorCode,
    errorParams,
    errorMessage,
    ttfbMs,
    firstDeltaMs,
    chunks,
    bytes,
    reasoningChars: racc.get().length
  });

  const appendRaw = (chunk) => {
    if (!chunk) return;
    if (onActivity) onActivity();
    chunks += 1;
    bytes += chunk.length;
    if (ttfbMs === null) ttfbMs = Date.now() - started;
    if (raw.length < RAW_LIMIT) raw += chunk;
  };

  const emit = (piece) => {
    if (!piece) return;
    if (firstDeltaMs === null) firstDeltaMs = Date.now() - started;
    const current = acc.push(piece);
    if (onDelta) onDelta(current, piece);
  };

  const handleJsonPayload = (payloadText) => {
    const t = payloadText.trim();
    if (!t) return;
    if (t === '[DONE]' || t === 'data: [DONE]') return;
    let data;
    try {
      data = JSON.parse(t);
    } catch {
      emit(t); // 不是 JSON，当纯文本片段
      return;
    }
    finalData = data;
    if (opts.captureErrorSummary && isHttpError(res.status)) {
      errorMessage = structuredErrorMessage(data) || errorMessage;
    }
    // 顺手看看模型有没有在「思考」（reasoning_effort 没生效时的典型症状）
    const reasoning = pickReasoning(data);
    if (reasoning) racc.push(reasoning);
    const { text, usedPath: p } = extractContent(data, path, joiner);
    if (text) {
      if (p) usedPath = p;
      emit(text);
    }
  };

  let reader;
  try {
    reader = res.body ? res.body.getReader() : null;
  } catch {
    reader = null;
  }

  // 没有流（打桩的 Response、或者环境不给 body）就整体读一次，当成一段 payload 处理。
  // 形状照样认一下 —— 设置页那两个「测试」靠 mode 分辨「回的根本不是 JSON」。
  if (!reader) {
    let text;
    try {
      text = await res.text();
    } catch (err) {
      if (!opts.captureErrorSummary) throw err;
      if (err?.name === 'AbortError') aborted = true;
      else {
        error = '读响应出错：$1$';
        errorCode = 'err_read_failed';
        errorParams = [err?.message || String(err)];
      }
      return pack();
    }
    appendRaw(text);
    if (mode === 'auto') mode = classifyPayload(String(text || '').replace(/^\uFEFF/, '').trimStart());
    handleJsonPayload(text);
    return pack();
  }

  const ctype = String((res.headers && res.headers.get && res.headers.get('content-type')) || '').toLowerCase();

  /* 先确定解析方式（mode / buffer / tail 已在函数顶部声明） */
  if (mode === 'auto') {
    if (ctype.includes('event-stream')) mode = 'sse';
    else if (ctype.includes('ndjson') || ctype.includes('jsonl')) mode = 'ndjson';
    else if (ctype.includes('json')) mode = 'json';
    else mode = 'peek';
  }

  const decoder = new TextDecoder('utf-8');

  /** 流式读取，允许先看一眼第一块再决定怎么解析 */
  const iterate = async function* () {
    let finished = false;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) { finished = true; break; }
        const chunk = decoder.decode(value, { stream: true });
        if (chunk) yield chunk;
      }
    } finally {
      /* 中断/出错时主动取消并释放读锁，别让底层连接一直挂着。 */
      if (!finished && typeof reader.cancel === 'function') {
        try { Promise.resolve(reader.cancel()).catch(() => {}); } catch { /* ignore */ }
      }
      if (typeof reader.releaseLock === 'function') {
        try { reader.releaseLock(); } catch { /* ignore */ }
      }
    }
  };

  const it = iterate();

  try {
    if (mode === 'peek') {
      /* peek 的首次 read 也得在 try 里 —— AbortError / 网络错误在「响应头已到、首块未到」
         的窗口落在这一步，放 try 外会炸穿 runRequest，和 fetch / 读流两条路径分叉
         （那边分别转成「已取消」和「读响应出错」，这边却以裸异常上报）。 */
      const first = await it.next();
      if (first.done) {
        tail = '';
        mode = 'text';
      } else {
        /* 首块可能只是纯空白（服务端先刷了换行）或只有 event: 行：再读到有内容为止
           （最多看 8KB），否则会把 SSE/JSON 误判成纯文本。每个 chunk 仍只 appendRaw 一次。 */
        let probeChunk = first.value;
        appendRaw(first.value);
        let scanned = probeChunk.length;
        while (!probeChunk.replace(/^\uFEFF/, '').trim() && scanned < 8192) {
          const nx = await it.next();
          if (nx.done) break;
          scanned += nx.value.length;
          probeChunk += nx.value;
          appendRaw(nx.value);
        }
        tail = capStreamBuffer(probeChunk);
        mode = classifyPayload(probeChunk);
      }
    }
  } catch (err) {
    /* 形状和下面主 try 的 catch 对齐：abort 记进 aborted 走正常收尾（readResponseBody
       自己返回，不往上抛），网络错给可读的 error 文案。 */
    if (err && err.name === 'AbortError') {
      aborted = true;
      return pack();
    }
    error = '读响应出错：$1$';
    errorCode = 'err_read_failed';
    errorParams = [err && err.message ? err.message : String(err)];
    return pack();
  }

  try {
    if (mode === 'json') {
      // 整体 JSON：读完了再解析
      let all = tail === null ? '' : tail;
      for await (const chunk of it) {
        appendRaw(chunk);
        all = capStreamBuffer(all + chunk);
      }
      const trimmed = all.replace(/^\uFEFF/, '').trim();
      if (/^data\s*:/im.test(trimmed)) {
        // 有些中转把 SSE 塞在 application/json 里
        for (const line of trimmed.split('\n')) {
          if (/^\s*data\s*:/i.test(line)) handleJsonPayload(line.replace(/^\s*data\s*:\s*/i, ''));
        }
      } else if (trimmed) {
        /* content-type 写 application/json 但实际是 NDJSON（每行一个 JSON）或首块只是
           不完整 JSON：整段 parse 不了时先按行试 NDJSON，别把整串原始 JSON 当译文输出。 */
        if (!looksLikeFullJson(trimmed)) {
          const lines = trimmed.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
          if (lines.length > 1 && lines.every((line) => {
            try { return typeof JSON.parse(line) === 'object'; } catch { return false; }
          })) {
            mode = 'ndjson';
            for (const line of lines) handleJsonPayload(line);
          }
        }
        if (!acc.get()) {
          handleJsonPayload(trimmed);
          if (!acc.get()) {
            /* 结构化：code 给显示层翻译，shape 是运行时数据不翻。
               以前这里直接拼中文，英文界面就露出中文（kniph 2026-11-15 截图指出的）。 */
            warnings.push({
              code: 'diag_no_content',
              text: '响应里没找到内容，返回结构是：',
              shape: describeShape(finalData)
            });
          }
        }
      }
    } else if (mode === 'sse') {
      const consumeEvents = () => {
        let idx;
        while ((idx = buffer.indexOf('\n\n')) !== -1) {
          const block = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          const dataLines = [];
          for (const line of block.split('\n')) {
            const m = line.match(/^\s*data\s*:\s?(.*)$/i);
            if (m) dataLines.push(m[1]);
          }
          if (dataLines.length) {
            const payload = dataLines.join('\n');
            if (payload.trim() === '[DONE]') continue;
            handleJsonPayload(payload);
          }
        }
      };

      /* CRLF 归一化**不能逐 chunk 做**：`\r\n` 被 TCP 切开（块尾 \r、下块头 \n）时，
         逐块 replace 救不了，事件永远切不开。

         ⚠️ 做法是**把结尾那个 \r 扣下来**（carryCr），等下一块来了再拼回去、**一起**归一。
         早先那版反过来 ——「先把 \r 塞回 buffer、再处理本块」—— 塞回去的那个 \r
         不在本块的 replace 范围里，buffer 里于是留下 `\n\r\n`（本该是 `\n\n`），
         事件切不开、整条流被末尾兜底拼成一个 payload，JSON 解不开就当纯文本吐出去。
         kniph 2026-10-18 用假 Response 精确控制块边界测出来的：
           同一串流「一整块发」→ 甲乙；「\r 在块尾、\n 在块头」→ 一坨原始 JSON。 */
      let carryCr = '';
      const absorb = (chunk) => {
        if (!chunk) return;
        let c = carryCr + chunk;
        carryCr = '';
        // 结尾若是 \r，扣下来 —— 它的配对 \n 可能在下个块里
        if (c.endsWith('\r')) {
          carryCr = '\r';
          c = c.slice(0, -1);
        }
        buffer = capStreamBuffer(buffer + c.replace(/\r\n/g, '\n'));
      };
      if (tail) {
        absorb(tail);
        consumeEvents();
      }
      for await (const chunk of it) {
        appendRaw(chunk);
        absorb(chunk);
        consumeEvents();
      }
      if (carryCr) buffer += carryCr;
      if (buffer.trim()) {
        const dataLines = [];
        for (const line of buffer.split('\n')) {
          const m = line.match(/^\s*data\s*:\s?(.*)$/i);
          if (m) dataLines.push(m[1]);
        }
        if (dataLines.length) handleJsonPayload(dataLines.join('\n'));
        /* 末尾残留可能只是 SSE 注释（如 `: keepalive`）或无 data 的字段行，
           没有空行收尾时不能把它们当译文吐出去。 */
        else if (!acc.get() && buffer.trim() && !isSseResidue(buffer)) handleJsonPayload(buffer);
      }
    } else if (mode === 'ndjson') {
      const consumeLines = () => {
        let idx;
        while ((idx = buffer.indexOf('\n')) !== -1) {
          const line = buffer.slice(0, idx).trim();
          buffer = buffer.slice(idx + 1);
          if (line) handleJsonPayload(line);
        }
      };

      if (tail) {
        buffer = capStreamBuffer(buffer + tail.replace(/\r\n/g, '\n'));
        consumeLines();
      }
      for await (const chunk of it) {
        appendRaw(chunk);
        buffer = capStreamBuffer(buffer + chunk.replace(/\r\n/g, '\n'));
        consumeLines();
      }
      if (buffer.trim()) handleJsonPayload(buffer);
    } else {
      // text / 纯文本流
      if (tail !== null) {
        emit(tail);
      }
      for await (const chunk of it) {
        appendRaw(chunk);
        emit(chunk);
      }
    }
  } catch (err) {
    if (err && err.name === 'AbortError') {
      aborted = true;
      return pack();
    }
    const reason = err?.message || String(err);
    error = '读响应出错：' + reason;
    if (opts.captureErrorSummary) {
      errorCode = 'err_read_failed';
      errorParams = [reason];
    }
    return pack();
  }

  return pack();
}

/**
 * 这次请求调的是哪个模型 —— 面板「…」里要显示它。
 *
 * 只认两种**确定**的来源，都取不到就返回 ''（不猜、不编）：
 *   1. 请求体是 JSON 且有 `model` 字段（OpenAI / Anthropic / 硅基流动那一类）；
 *   2. URL 路径里带 `/models/<名字>`（Gemini 那种把模型写进地址的）。
 * 适配器（Bing）压根没有可编辑的请求文本，`request` 是 null —— 那时也返回 ''，
 * 让面板干脆不显示这一行（而不是显示个「未知」占地方）。
 */
export function extractModelName(requestInfo) {
  if (!requestInfo) return '';
  if (requestInfo.body) {
    try {
      const m = JSON.parse(requestInfo.body)?.model;
      if (typeof m === 'string' && m.trim()) return m.trim();
    } catch { /* 表单 / 纯文本 body：没有模型名可读 */ }
  }
  const hit = /\/models\/([^/?#:]+)/.exec(String(requestInfo.url || ''));
  if (hit) {
    try { return decodeURIComponent(hit[1]); } catch { return hit[1]; }
  }
  return '';
}

/** 响应里那个 model 字段（不少接口会在每一帧里回显）。拿不到就 '' */
function pickDataModel(data) {
  const m = data && data.model;
  return (typeof m === 'string' && m.trim()) ? m.trim() : '';
}

/**
 * @typedef {Object} RunOptions
 * @property {string} [requestText]     已完成或未完成变量替换的请求模板
 * @property {string} [adapter]         内置适配器 id（如 'bing'）。给了这个就忽略 requestText
 * @property {Record<string,string>} [vars]
 * @property {string} [path]           响应提取路径，留空自动
 * @property {string} [joiner]         数组元素拼接符。译文用 ''（连成一段），
 *                                     OCR 的行数组用 '\n'（一行一行来）
 * @property {'auto'|'sse'|'json'|'text'} [responseMode]
 * @property {(text:string, piece:string)=>void} [onDelta] 每收到一段就回调
 * @property {AbortSignal} [signal]
 */

/**
 * @param {RunOptions} options
 */
export async function runRequest(options) {
  const {
    requestText = '',
    adapter = '',
    vars = {},
    path = '',
    joiner = '',
    responseMode = 'auto',
    onDelta = null,
    signal = null,
    captureErrorSummary = false
  } = options;

  // 内置适配器走专用通道：Bing 这类服务是「先抓 token 再翻译」两步流程，
  // 没法用一段请求文本表达。适配器返回的 result 结构和下面完全一致。
  if (adapter) {
    const adapted = await runAdapter(adapter, {
      text: vars.text || vars.selection || '',
      vars,
      onDelta,
      signal,
      captureErrorSummary
    });
    return maskResultDiagnostics(adapted, vars);
  }

  const started = Date.now();
  let mode = responseMode;
  let diagnosticVars = vars;

  const result = {
    ok: false,
    status: 0,
    statusText: '',
    ms: 0,
    text: '',
    error: null,
    errorCode: '',
    errorParams: [],
    problems: [],
    warnings: [],
    missingVars: [],
    usedPath: null,
    request: null,
    model: '',
    raw: '',
    ...(captureErrorSummary ? { errorSummary: '' } : {}),
    /* 诊断信息，前端面板的「…」里展示 */
    ttfbMs: null,
    firstDeltaMs: null,
    reasoningChars: 0,
    mode: responseMode,
    chunks: 0,
    bytes: 0
  };

  /** 收尾：写入耗时。响应那几项统计由 readResponseBody 那边补进来 */
  const finalize = () => {
    result.ms = Date.now() - started;
    result.mode = mode;
    return maskResultDiagnostics(result, diagnosticVars);
  };

  /** 错误带 i18n key：边界层（background / 设置页）按语言渲染，text 留中文原文。 */
  const setErr = (code, text, params) => {
    result.error = redactErrorText(text, effVars);
    result.errorCode = code;
    result.errorParams = (params || []).map((p) => redactErrorText(p, effVars));
  };

  /* ---------- 1. 替换变量 ---------- */
  // 管模型的那个变量若是多行，先收敛成第一个候选：一次请求只用一个 model
  // （哪个变量管模型看模板里用到的占位符，见 template.js 的 firstModelVars）。
  // 这一步放在渲染边界上，下面的打码也用同一份，保证「展示的」和「发出去的」是同一段文本。
  const effVars = firstModelVars(requestText, vars);
  const rendered = renderTemplate(requestText, effVars);
  result.missingVars = rendered.missing;

  /* ---------- 2. 解析请求 ---------- */
  const parsed = parseRequest(rendered.text);
  diagnosticVars = diagnosticVarsForRequest(vars, parsed);
  const problems = validateParsedRequest(parsed);
  if (problems.length) {
    result.problems = problems;
    result.error = problems.map((p) => p.text).join('；');
    return finalize();
  }

  /* ---------- 3. 修一下看起来像 JSON 但写错的 body ---------- */
  const fixed3 = fixJsonBody(parsed.body);
  const body = fixed3.body;
  /* 解析阶段攒下的提示（例：curl 里写了 `-d @file` / `-F` 这种要读本地文件的参数）——
     **原来这一环漏了**：parseCurl 的 warnings 收好了，engine 却只推 fixJsonBody 的 notes，
     于是那些提示永远到不了用户眼前（kniph 2026-10-18 通读发现）。 */
  result.warnings.push(...(parsed.warnings || []));
  result.warnings.push(...fixed3.notes);

  /* 给人看的「实际请求」—— 打码**在这里做**。设置页会把这一整块摊开显示，
     谁忘了打就是把整把 key 印在屏幕上（配置栏的「测试」就这么漏过一次）。
     规矩定成：**result.request 永远是能给用户看的那份**，打码只在产生 result 的地方做，
     展示层（options.js）拿到什么排什么，不再自己打一遍（会重复打）。
     真发出去用的是上面那个 `parsed`，跟这份无关。 */
  // 「…」里要交代这次调的是哪个模型。先看请求里写的（用户写了什么就是什么），
  // 没有的话等响应回来再看有没有回显 —— 见下面读响应之后那一句。
  // 从**没打码**的那份里认：万一 model 名字里正好含 key，打码会把名字搅掉。
  result.model = extractModelName({ url: parsed.url, body });
  const requestInfo = maskRequest({
    url: parsed.url,
    method: parsed.method,
    headers: parsed.headers,
    body,
    style: parsed.style
  }, effVars);
  result.request = requestInfo;

  /* ---------- 4. 发出去 ---------- */
  /* 没有超时的 fetch 在扩展后台可能永远挂着（服务端半开连接/代理黑洞），
     面板会一直转圈且请求端口不释放。首包 30 秒、流式空闲 60 秒兜底；
     区分「用户取消」和「超时」，不要混成一句已取消。 */
  const FIRST_BYTE_TIMEOUT_MS = 30000;
  const IDLE_TIMEOUT_MS = 60000;
  const ctrl = new AbortController();
  let timedOutMs = 0;
  let timer = null;
  const armTimeout = (ms) => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      timedOutMs = timedOutMs || ms;
      try { ctrl.abort(); } catch { /* ignore */ }
    }, ms);
  };
  const onExternalAbort = () => { try { ctrl.abort(); } catch { /* ignore */ } };
  if (signal) {
    if (signal.aborted) onExternalAbort();
    else signal.addEventListener('abort', onExternalAbort, { once: true });
  }
  armTimeout(FIRST_BYTE_TIMEOUT_MS);
  try {
    let res;
    try {
      const init = { method: parsed.method, headers: parsed.headers, signal: ctrl.signal };
      if (body !== null && parsed.method !== 'GET' && parsed.method !== 'HEAD') init.body = body;
      res = await fetch(parsed.url, init);
    } catch (err) {
      if (timedOutMs) {
        setErr('err_timeout', '请求超时（$1$ 秒内没有响应），请检查网络或接口地址', [String(Math.round(timedOutMs / 1000))]);
      } else if (err && err.name === 'AbortError') {
        setErr('err_cancelled', '已取消');
      } else {
        setErr('err_send_failed', '请求发送失败：$1$ (检查 URL、是否被代理拦了、或者目标站点是否允许扩展访问)', [
          err && err.message ? err.message : String(err)
        ]);
      }
      return finalize();
    }

    result.status = res.status;
    result.statusText = res.statusText;
    result.ok = res.ok;
    armTimeout(IDLE_TIMEOUT_MS);

    /* ---------- 5. 读响应 ---------- */
    /* 「整体 JSON / SSE / NDJSON / 纯文本」的识别与拼装只有一处实现
       （readResponseBody，见文件上面）—— 设置页那两个「测试」也用同一份。
       别在这儿再抄一遍，也别在别处再写一个 JSON.parse。 */
    const info = await readResponseBody(res, {
      path,
      joiner,
      responseMode: mode,
      onActivity: () => armTimeout(IDLE_TIMEOUT_MS),
      // 计时重置统一由 onActivity 在原始块到达时做，避免每个 delta 重置两次定时器
      onDelta: onDelta && res.ok ? onDelta : null,
      captureErrorSummary,
      started
    });
    mode = info.mode;
    result.raw = info.raw;
    result.text = info.text;
    result.usedPath = info.usedPath;
    result.ttfbMs = info.ttfbMs;
    result.firstDeltaMs = info.firstDeltaMs;
    result.chunks = info.chunks;
    result.bytes = info.bytes;
    result.reasoningChars = info.reasoningChars;
    result.warnings.push(...info.warnings);
    // 请求里没写 model（或者 body 不是 JSON）时，退一步认响应回显的那一个
    if (!result.model) result.model = pickDataModel(info.finalData);

    if (timedOutMs) {
      /* 流式读到一半超时：不能当成用户取消把半截结果当完成，应明确报超时。 */
      result.error = redactErrorText(`请求超时（${Math.round(timedOutMs / 1000)} 秒内没有新数据），已中断`, effVars);
      result.errorCode = 'err_timeout';
      return finalize();
    }
    if (info.aborted) {
      // 中断不是失败：已经收到的那半截照给，用户看得见自己按停之前翻到了哪
      if (info.text) result.error = null;
      else setErr('err_cancelled', '已取消');
      result.warnings.push({ code: 'warn_aborted_partial', text: '已手动中断，以下是已收到的部分' });
      return finalize();
    }
    if (info.error) {
      result.error = redactErrorText(info.error, effVars);
      result.errorCode = info.errorCode || '';
      result.errorParams = (info.errorParams || []).map((p) => redactErrorText(p, effVars));
      return finalize();
    }

    if (!result.ok) {
      /* 非 2xx 一律判失败：哪怕错误页 / 错误帧里能抠出字符串，也不能当译文。 */
      const raw = String(info.raw || '').trim();
      if (captureErrorSummary && isHttpError(result.status)) {
        const type = res.headers?.get('content-type') || '';
        const plain = info.mode === 'text' && /^text\/plain(?:\s*;|$)/i.test(type);
        const message = info.errorMessage || (info.raw.length === info.bytes
          ? responseErrorMessage(plain ? info.text : info.raw, type) : '');
        if (message) result.errorSummary = "HTTP " + res.status + " - " + message;
      }
      const hint = (captureErrorSummary ? redactErrorText(raw, diagnosticVars) : raw).slice(0, 300);
      result.text = '';
      result.usedPath = null;
      result.error = redactErrorText(`HTTP ${res.status} ${res.statusText}${hint ? ' —— ' + hint : ''}`, effVars);
    } else if (!result.text) {
      setErr('err_no_extract', '请求成功但没提取到译文。返回结构：$1$', [describeShape(info.finalData)]);
    }

    return finalize();
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onExternalAbort);
  }
}

/**
 * 请求体「看起来像 JSON」时试着修一下（改了就在 notes 里记一笔），修不回来就出一句提示。
 *
 * runRequest（真发请求）与 previewRequest（设置页预览）都要这一步 —— 修法只能是同一份，
 * 不然「预览说没问题、发出去却炸」。所以收在这里，两处共用。
 */
export function fixJsonBody(raw) {
  const notes = [];
  let body = raw;
  if (body !== null && /^\s*[[{]/.test(body)) {
    try {
      JSON.parse(body);
    } catch {
      const fixed = repairJsonBody(body);
      if (fixed) {
        body = fixed.text;
        notes.push(...fixed.notes);
      } else {
        notes.push(describeBadJsonBody(body));
      }
    }
  }
  return { body, notes };
}

/**
 * 请求体像 JSON 但修不回来时，给用户的提示。
 *
 * 光说「不是合法 JSON」用户没法下手 —— `JSON.parse` 的错误信息里带位置，
 * 顺手把那一段摘出来（换行显示成字面的 \n），一眼就能看出是哪里的引号/换行坏了。
 */
function describeBadJsonBody(body) {
  const base = '请求体不是合法 JSON。JSON 字符串里不能直接换行 (要写 \\n)，双引号要写成 \\"';
  const text = String(body ?? '');

  let at = -1;
  try {
    JSON.parse(text);
    return base;
  } catch (err) {
    const m = /position (\d+)/.exec(String((err && err.message) || ''));
    if (m) at = Number(m[1]);
  }
  if (!(at >= 0)) return base;

  const from = Math.max(0, at - 30);
  const snippet = text.slice(from, at + 30).replace(/\n/g, '\\n').replace(/\r/g, '\\r');
  return base + `。大概是这里 (第 ${at} 个字符附近)：…${snippet}…`;
}

/* ---- 展示用的打码在 lib/redact.js（引擎与适配器共用） ---- */

export { maskRequest, maskDiagnosticText, diagnosticVarsForRequest };

/** 只解析渲染结果，不发请求（给 UI 做预览用）。url / headers / body 都是**打码的**展示版 */
export function previewRequest(requestText, vars, path = '') {
  const effVars = firstModelVars(requestText, vars);
  const rendered = renderTemplate(requestText, effVars);
  const parsed = parseRequest(rendered.text);
  const fixed = fixJsonBody(parsed.body);
  const body = fixed.body;
  const notes = fixed.notes;
  return {
    rendered: rendered.text,
    missing: rendered.missing,
    request: maskRequest({ ...parsed, body }, effVars),
    problems: validateParsedRequest(parsed),
    // 解析阶段攒下的提示（-d @file / -F 这类要读本地文件的参数）——
    // 和 runRequest 同一个口径，预览里也要看得见
    warnings: parsed.warnings || [],
    notes
  };
}
