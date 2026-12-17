/**
 * 引擎端到端测试：起一个本地假 API，验证请求发送与各种响应格式的解析。
 *   node tools/test-engine.mjs
 */

import http from 'node:http';
import { runRequest, extractModelName, maskDiagnosticText, readResponseBody } from '../lib/engine.js';
import { setBingBase, resetBingSession } from '../lib/adapters.js';
import { runOcr, runImageTranslate } from '../lib/ocr.js';
import { localizePanelResult } from '../lib/localize.js';
import { readFileSync } from 'node:fs';

let passed = 0;
let failed = 0;

function check(name, cond, detail) {
  if (cond) {
    passed += 1;
    console.log('  ok   ' + name);
  } else {
    failed += 1;
    console.log('  FAIL ' + name + (detail !== undefined ? '\n       ' + JSON.stringify(detail) : ''));
  }
}

function eq(name, actual, expected) {
  check(name, actual === expected, { actual, expected });
}

const received = [];

/** Bing 重试测试用：第一次翻译请求故意返回空响应 */
let bingEmptyOnce = true;
let bingPageStatus = 200;
const summaryResponses = {
  missing: [401, 'Unauthorized', 'application/json', JSON.stringify({ error: { message: "You didn't provide an API key." } })],
  invalid: [401, 'Unauthorized', 'application/json', JSON.stringify({ error: 'Incorrect API key provided' })],
  message: [429, 'Too Many Requests', 'application/json', JSON.stringify({ message: 'Rate limit exceeded' })],
  detail: [429, 'Too Many Requests', 'application/json', JSON.stringify({ error: {}, detail: 'Wait until the quota resets.' })],
  plain: [503, 'Service Unavailable', 'text/plain', 'The service is undergoing maintenance. Please retry later.'],
  status: [401, 'Unauthorized', 'application/json', ''],
  code: [401, '', 'application/json', ''],
  html: [503, 'Service Unavailable', 'text/plain', '<html><body>Proxy error</body></html>'],
  broken: [401, 'Unauthorized', 'text/plain', '{"error":{"message":"Partial error message'],
  opaque: [401, 'Unauthorized', 'application/json', '{"error":[{"unknown":"text"}]}'],
  invalidValues: [401, 'Unauthorized', 'application/json', '{"error":{"message":"[object Object]"},"message":"null","detail":"NaN"}'],
  long: [401, 'Unauthorized', 'application/json', JSON.stringify({
    metadata: 'x'.repeat(400),
    error: { message: 'Invalid credential literal-secret-123; ' + 'a'.repeat(600) }
  })],
  events: [429, 'Too Many Requests', 'text/event-stream',
    'data: {"error":{"message":"Capacity exhausted"}}\n\ndata: {"usage":{}}\n\ndata: [DONE]\n\n']
};

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  let body = '';
  for await (const c of req) body += c;
  received.push({ path: url.pathname, search: url.search, method: req.method, headers: req.headers, body });

  const path = url.pathname;
  if (path === '/summary') {
    const [status, reason, type, payload] = summaryResponses[url.searchParams.get('case')];
    res.writeHead(status, reason, { 'Content-Type': type });
    res.end(payload);
    return;
  }
  if (path === '/summary-read-error') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.write('{"message":');
    setTimeout(() => res.destroy(), 30);
    return;
  }

  // 服务端把请求里的密钥回显到错误体：错误文案必须打码
  if (path === '/echo-key') {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end('{"error":"bad key: sk-test-123"}');
    return;
  }
  if (path === '/echo-secret') {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'key=' + 'sk-test-123' } }));
    return;
  }
  if (path === '/echo-secret-stream') {
    res.writeHead(400, { 'Content-Type': 'text/event-stream' });
    res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: 'sk-test-' } }] }) + '\n\n');
    res.end('data: ' + JSON.stringify({ choices: [{ delta: { content: '123' } }] }) + '\n\n');
    return;
  }
  if (path === '/echo-success-secret') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: 'sk-test-123' } }] }));
    return;
  }

  // 1. 标准 SSE（OpenAI 流式）
  if (path === '/sse') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: {"choices":[{"delta":{"role":"assistant"}}]}\n\n');
    res.write('data: {"choices":[{"delta":{"content":"你"}}]}\n\n');
    // 故意把一个事件拆成两块，测跨块拼接
    res.write('data: {"choices":[{"delta":{"cont');
    await new Promise((r) => setTimeout(r, 20));
    res.write('ent":"好"}}]}\n\n');
    res.write('data: [DONE]\n\n');
    res.end();
    return;
  }

  /* 增量流里「译文自己重复自己」的歧义场景（kniph 2026-10-18 通读发现）：
     第 2 帧恰好以第 1 帧开头，旧实现会误判成「全量替换」而丢字。 */
  // 2. 全量替换式 SSE（每帧给完整文本）
  if (path === '/sse-replace') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: {"choices":[{"delta":{"content":"你好"}}]}\n\n');
    res.write('data: {"choices":[{"delta":{"content":"你好世界"}}]}\n\n');
    res.write('data: {"choices":[{"delta":{"content":"你好世界！"}}]}\n\n');
    res.end();
    return;
  }

  // 2.5 带「思考内容」的 SSE（模拟 reasoning_effort 没生效）
  if (path === '/reasoning') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: {"choices":[{"delta":{"reasoning_content":"先想一下…"}}]}\n\n');
    await new Promise((r) => setTimeout(r, 30));
    res.write('data: {"choices":[{"delta":{"reasoning_content":"想完了。"}}]}\n\n');
    res.write('data: {"choices":[{"delta":{"content":"译文"}}]}\n\n');
    res.write('data: [DONE]\n\n');
    res.end();
    return;
  }

  // ---- Bing 适配器用的假接口（正常版 bing.com 是两步：先页面后翻译）----

  if (path === '/missing-auth/translator') {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<html><body>No authentication parameters</body></html>');
    return;
  }

  // 翻译页：带鉴权参数
  if (path === '/translator') {
    if (bingPageStatus !== 200) {
      res.writeHead(bingPageStatus);
      res.end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(
      '<!doctype html><html><head><script>var IG:"AABBCCDD11223344";</script></head>' +
        '<body data-iid="translator.5023">' +
        '<script>var params_AbusePreventionHelper = [1700000000000,"tokentokentoken",3600000];</script>' +
        '</body></html>'
    );
    return;
  }

  // 翻译接口：要求 form-urlencoded
  if (path === '/ttranslatev3') {
    const form = new URLSearchParams(body);
    const text = form.get('text') || '';
    if (text === 'SUMMARY_HTTP') {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ detail: 'Token was rejected: ' + form.get('token') }));
      return;
    }
    if (text === 'SUMMARY_CREDENTIAL_BOUNDARY') {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ message: 'x'.repeat(490) + ' credential-reflection-1234567890' }));
      return;
    }
    if (text === 'SUMMARY_EMPTY' || text === 'SUMMARY_NO_TRANSLATION') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(text === 'SUMMARY_EMPTY' ? '' : '{"result":[]}');
      return;
    }

    if (text === 'SECRET_ERROR') {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'sk-test-123' }));
      return;
    }
    if (text === 'SECRET_BADJSON') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('bad sk-test-123');
      return;
    }

    // 第一次空响应，逼出「token 过期 → 重抓再试」的逻辑
    if (text === 'RETRY_ME' && bingEmptyOnce) {
      bingEmptyOnce = false;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('');
      return;
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify([
      {
        translations: [{ text: '【译】' + text, to: form.get('to') || '' }],
        detectedLanguage: { language: 'en' }
      }
    ]));
    return;
  }

  // 3. SSE 但 Content-Type 是 application/json（有些中转这么干）
  if (path === '/sse-wrongtype') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.write('data: {"choices":[{"delta":{"content":"偏"}}]}\n\n');
    res.write('data: {"choices":[{"delta":{"content":"移"}}]}\n\n');
    res.write('data: [DONE]\n\n');
    res.end();
    return;
  }

  // 3b. SSE 首行是注释行（keepalive）+ 错误 Content-Type，仍须按 SSE 解析而不是吐原始帧
  if (path === '/sse-leading-comment') {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(': keepalive\n\nevent: message\nid: 1\ndata: {"choices":[{"delta":{"content":"你好世界"}}]}\n\ndata: [DONE]\n\n');
    return;
  }
  // 3c. 末尾只有 SSE 注释、没有空行收尾：不能把 ': keepalive' 当译文
  if (path === '/sse-trailing-comment') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end(': keepalive\n');
    return;
  }
  // 3d. 非流式 JSON：content 为空、只有思考链，思考不能当译文
  if (path === '/json-reasoning-only') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '', reasoning_content: '这是思考链' } }] }));
    return;
  }

  // 3e. OCR 慢速流式响应：每 100ms 来一块，共 10 块（验证空闲超时随数据重置）
  if (path === '/ocr-slow-stream') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    for (const ch of '一二三四五六七八九十') {
      res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: ch } }] }) + '\n\n');
      await new Promise((r) => setTimeout(r, 100));
    }
    res.write('data: [DONE]\n\n');
    res.end();
    return;
  }
  // 3f. OCR 首包迟迟不来（验证首包 30s 超时仍然生效）
  if (path === '/ocr-hang') {
    await new Promise((r) => setTimeout(r, 500));
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: '迟到' } }] }));
    return;
  }
  // 3g. OCR GET 模板误带 body：请求仍应发出，不能因原始 TypeError 直接失败
  if (path === '/ocr-get') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: 'GET 可用' } }] }));
    return;
  }

  // 4. 整体 JSON（非流式）
  if (path === '/json') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '整体返回' } }] }));
    return;
  }

  // 5. NDJSON（Ollama 风格）
  if (path === '/ndjson') {
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
    res.write(JSON.stringify({ message: { content: '本' } }) + '\n');
    res.write(JSON.stringify({ message: { content: '地' } }) + '\n');
    res.write(JSON.stringify({ message: { content: '模' } }) + '\n');
    res.write(JSON.stringify({ message: { content: '型' }, done: true }) + '\n');
    res.end();
    return;
  }

  // 6. 纯文本
  if (path === '/text') {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.write('纯文本');
    res.write('结果');
    res.end();
    return;
  }

  // 7. 没有 Content-Type，靠第一块猜
  if (path === '/unknown') {
    res.writeHead(200, {});
    res.flushHeaders();
    res.write('data: {"choices":[{"delta":{"content":"猜"}}]}\n\n');
    await new Promise((r) => setTimeout(r, 20));
    res.write('data: {"choices":[{"delta":{"content":"中"}}]}\n\n');
    res.write('data: [DONE]\n\n');
    res.end();
    return;
  }

  // 8. 无 Content-Type 的整体 JSON
  if (path === '/unknown-json') {
    res.writeHead(200, {});
    res.end(JSON.stringify({ result: '无类型头' }));
    return;
  }

  // 9. Anthropic 结构
  if (path === '/anthropic') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('event: content_block_delta\n');
    res.write('data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"克"}}\n\n');
    res.write('data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"劳"}}\n\n');
    res.end();
    return;
  }

  // 9.5 响应里回显模型名（请求里没写 model 时的兜底来源）
  if (path === '/echo-model') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      model: 'served-by-proxy',
      choices: [{ message: { role: 'assistant', content: '回显' } }]
    }));
    return;
  }

  // 10. 报错响应
  if (path === '/error') {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'Invalid API key' } }));
    return;
  }

  // 11. 结构对不上
  if (path === '/weird') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ foo: { bar: [1, 2, 3] } }));
    return;
  }

  if (path === '/pretty') {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(JSON.stringify({ choices: [{ message: { content: '你好世界' } }] }, null, 2));
    return;
  }

  res.writeHead(404);
  res.end('not found');
});

await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
const base = `http://127.0.0.1:${port}`;

const vars = { text: 'Hello, world!', target: '简体中文', apiKey: 'sk-test-123' };

function curlFor(path, extra = '') {
  return `curl ${base}${path} \\
  -H "Content-Type: application/json" \\
  -H "Authorization: Bearer {{apiKey}}" \\
  -d '{"model":"m","messages":[{"role":"user","content":"{{text}}"}]${extra}}'`;
}

/* ------------------------------------------------------------------ */

console.log('\n1. 标准 SSE 流式');
{
  const deltas = [];
  const before = received.length;
  const r = await runRequest({
    requestText: curlFor('/sse', ',"stream":true'),
    vars,
    onDelta: (current) => deltas.push(current)
  });
  eq('最终文本', r.text, '你好');
  check('过程中有多次增量回调', deltas.length >= 2, deltas);
  check('跨块的 JSON 事件被正确拼回', r.text.includes('好'), r.text);
  eq('状态码', r.status, 200);
  check('记录了耗时', typeof r.ms === 'number' && r.ms >= 0, r.ms);
  eq('自动识别的路径', r.usedPath, 'choices[0].delta.content');
  eq('响应格式判定', r.request.style, 'curl');

  /* result.request 是**给人看的那份** —— 设置页会把「实际请求」整块摊开，
     Authorization 必须在这里就打好码（配置栏的「测试」漏过一次，写了明文 key）。
     但真发出去的那份不能被打码，否则请求当场就废。 */
  eq('记给用户看的请求里 key 打码了（配置栏「测试」会把这块摊开）',
    r.request.headers.Authorization, 'Bearer sk-tes… (已隐藏)');
  eq('真发出去的那份还是原文（打码只影响展示层）',
    received[before].headers.authorization, 'Bearer sk-test-123');
}

console.log('\n2. 全量替换式 SSE');
{
  const r = await runRequest({ requestText: curlFor('/sse-replace'), vars });
  eq('每帧全量时不会被重复拼接', r.text, '你好世界！');
}

console.log('\n3. Content-Type 写成 application/json 的 SSE');
{
  const r = await runRequest({ requestText: curlFor('/sse-wrongtype'), vars });
  eq('靠 data: 前缀兜底识别', r.text, '偏移');
}

console.log('\n4. 整体 JSON');
{
  const r = await runRequest({ requestText: curlFor('/json'), vars });
  eq('一次性取到', r.text, '整体返回');
  eq('路径', r.usedPath, 'choices[0].message.content');
}

console.log('\n5. NDJSON（Ollama 风格）');
{
  const r = await runRequest({ requestText: curlFor('/ndjson'), vars });
  eq('逐行拼接', r.text, '本地模型');
  eq('路径', r.usedPath, 'message.content');
}

console.log('\n6. 纯文本响应');
{
  const r = await runRequest({ requestText: curlFor('/text'), vars });
  eq('直接给原文', r.text, '纯文本结果');
}

console.log('\n7. 无 Content-Type —— 靠第一块猜');
{
  const r = await runRequest({ requestText: curlFor('/unknown'), vars });
  eq('猜出是 SSE', r.text, '猜中');
}
{
  const r = await runRequest({ requestText: curlFor('/unknown-json'), vars });
  eq('猜出是整体 JSON', r.text, '无类型头');
  eq('路径', r.usedPath, 'result');
}

console.log('\n8. Anthropic 结构');
{
  const r = await runRequest({ requestText: curlFor('/anthropic'), vars });
  eq('content[0].text', r.text, '克劳');
}

console.log('\n9. 自定义提取路径');
{
  const r = await runRequest({
    requestText: curlFor('/json'),
    vars,
    path: 'choices[0].message.content'
  });
  eq('按指定路径取', r.text, '整体返回');
}

console.log('\n10. 请求是否原样送达');
{
  const r = await runRequest({ requestText: curlFor('/json'), vars });
  const last = received[received.length - 1];
  eq('方法', last.method, 'POST');
  eq('自定义 header 送达', last.headers['authorization'], 'Bearer sk-test-123');
  eq('Content-Type 送达', last.headers['content-type'], 'application/json');
  eq('body 里的变量已替换', JSON.parse(last.body).messages[0].content, 'Hello, world!');
  check('请求体没有被多加字段', Object.keys(JSON.parse(last.body)).length === 2,
    Object.keys(JSON.parse(last.body)));
  void r;
}

console.log('\n11. 带 # 注释的 curl（就是用户给的那个例子）');
{
  const src = `curl ${base}/json \\
  -H "Content-Type: application/json" \\
  -H "Authorization: Bearer {{apiKey}}" \\
  -d '{
  "model": "Ling-3.0-flash",
  # 此处以“Ling-3.0-flash”调用为例，可按需调整为“Ling-2.6-1T”
  "messages": [
    {"role": "user", "content": "{{text}}"}
  ],
  "stream": true
}'`;
  const r = await runRequest({ requestText: src, vars });
  eq('注释行不影响请求', r.text, '整体返回');
  check('给出了自动修复的提示', r.warnings.some((w) => String((w && w.text) || w).includes('#')), r.warnings);
  const last = received[received.length - 1];
  check('实际发出的 body 是干净 JSON',
    !last.body.includes('#') && JSON.parse(last.body).model === 'Ling-3.0-flash', last.body);
}

console.log('\n12. 报错与异常');
{
  const r = await runRequest({ requestText: curlFor('/error'), vars });
  eq('状态码', r.status, 401);
  eq('ok 为 false', r.ok, false);
  check('错误信息里带上了服务端返回', (r.error || '').includes('Invalid API key'), r.error);
  check('原始响应可查看', r.raw.includes('Invalid API key'), r.raw);
}
{
  const r = await runRequest({ requestText: curlFor('/pretty'), vars });
  eq('未知 Content-Type + 多行美化 JSON 正确识别', r.mode, 'json');
  eq('多行美化 JSON 不混入原始碎片', r.text, '你好世界');
}
{
  const r = await runRequest({ requestText: curlFor('/404'), vars });
  eq('非 2xx 纯文本不产出译文', r.text, '');
  eq('非 2xx 判失败', r.ok, false);
  check('非 2xx 错误带状态码和响应体', (r.error || '').includes('404') && (r.error || '').includes('not found'), r.error);
}
{
  const r = await runRequest({ requestText: curlFor('/weird'), vars });
  check('结构对不上时给出结构说明',
    (r.error || '').includes('没提取到译文') && String(r.errorParams || '').includes('foo'),
    (r.error || '') + ' | ' + JSON.stringify(r.errorParams || []));
  check('无译文时带 err_no_extract（边界层可翻译）', r.errorCode === 'err_no_extract', r.errorCode);
}
{
  const r = await runRequest({ requestText: 'curl http://127.0.0.1:1/nope', vars });
  eq('连不上时 ok=false', r.ok, false);
  check('错误可读', !!r.error, r.error);
}
{
  const r = await runRequest({ requestText: 'curl not-a-url', vars });
  check('没有 URL 时直接报错', (r.error || '').includes('URL'), r.error);
}

console.log('\n13. 取消');
{
  const controller = new AbortController();
  const p = runRequest({
    requestText: curlFor('/sse'),
    vars,
    signal: controller.signal,
    onDelta: () => controller.abort()
  });
  const r = await p;
  check('中断后仍保留已收到的内容', r.text.length > 0, r);
}

console.log('\n14. 诊断信息（首字耗时 / 有没有在思考）');
{
  const r = await runRequest({ requestText: curlFor('/sse'), vars });
  eq('记录下响应格式', r.mode, 'sse');
  check('记录下首字节耗时', typeof r.ttfbMs === 'number' && r.ttfbMs >= 0, r.ttfbMs);
  check('记录下首字耗时', typeof r.firstDeltaMs === 'number' && r.firstDeltaMs >= 0, r.firstDeltaMs);
  check('首字不早于首字节', r.firstDeltaMs >= r.ttfbMs, { ttfb: r.ttfbMs, first: r.firstDeltaMs });
  check('记录下分片数', r.chunks > 0, r.chunks);
  check('记录下响应大小', r.bytes > 0, r.bytes);
  eq('普通响应统计不到思考内容', r.reasoningChars, 0);
}
{
  const r = await runRequest({ requestText: curlFor('/reasoning'), vars });
  eq('思考内容不会被当成译文', r.text, '译文');
  eq('统计出思考字数', r.reasoningChars, '先想一下…想完了。'.length);
}
{
  const r = await runRequest({ requestText: curlFor('/json'), vars });
  eq('整体 JSON 的格式判定', r.mode, 'json');
  check('非流式也有耗时', typeof r.ms === 'number' && r.ms >= 0, r.ms);
  eq('非流式不会误报思考', r.reasoningChars, 0);
}
{
  const r = await runRequest({ requestText: 'curl not-a-url', vars });
  check('解析就失败时也返回统计字段', typeof r.ms === 'number' && r.mode !== undefined, r);
}

console.log('\n14.5 错误回显里的密钥必须打码');
{
  const r = await runRequest({ requestText: curlFor('/echo-key'), vars });
  check('400 错误文案不含原文密钥', !String(r.error || '').includes('sk-test-123'), r.error);
  check('错误文案保留了打码标记', String(r.error || '').includes('已隐藏'), r.error);
  check('错误参数里也没有原文密钥',
    !JSON.stringify(r.errorParams || []).includes('sk-test-123'), r.errorParams);
}

console.log('\n14.6 敏感变量的错误回显');
{
  const r = await runRequest({ requestText: curlFor('/echo-secret'), vars, responseMode: 'json' });
  check('请求错误文案不回显密钥', !String(r.error || '').includes(vars.apiKey));
  check('请求原始错误响应不回显密钥', !String(r.raw || '').includes(vars.apiKey));
  check('请求诊断保留遮蔽标记', String(r.error || '').includes('已隐藏'));
  check('实际发送的认证头保持不变', received.at(-1).headers.authorization === 'Bearer ' + vars.apiKey);
  const literal = await runRequest({ requestText: `curl ${base}/echo-secret -H 'Authorization: Bearer sk-test-123'`, vars: { text: 'x' }, responseMode: 'json' });
  check('写死在认证头的密钥也不会在错误响应中回显', !String(literal.error || '').includes(vars.apiKey) && !String(literal.raw || '').includes(vars.apiKey));
  check('写死的认证头在请求详情中遮蔽', !JSON.stringify(literal.request).includes(vars.apiKey));
  const query = await runRequest({ requestText: `curl ${base}/echo-secret?token=sk-test-123`, vars: { text: 'x' }, responseMode: 'json' });
  check('写死的查询参数在请求详情中遮蔽', !JSON.stringify(query.request).includes(vars.apiKey));
  const apiHeader = await runRequest({ requestText: `curl ${base}/echo-secret -H 'x-api-key: sk-test-123'`, vars: { text: 'x' }, responseMode: 'json' });
  check('写死的 API key 请求头在请求详情中遮蔽', !JSON.stringify(apiHeader.request).includes(vars.apiKey));
  check('查询参数中的令牌不会在错误响应中回显', !String(query.error || '').includes(vars.apiKey) && !String(query.raw || '').includes(vars.apiKey));
  const token = await runRequest({requestText:`curl ${base}/echo-secret`,vars:{accessToken:vars.apiKey},responseMode:'json'});
  check('名称含 token 的变量也会遮蔽', !String(token.error || '').includes(vars.apiKey) && !String(token.raw || '').includes(vars.apiKey));
  const quotedSecret = 'fixture"secret/encoded';
  const escaped = JSON.stringify(quotedSecret).slice(1,-1);
  check('JSON 转义形式的敏感值会遮蔽', !maskDiagnosticText(escaped,{apiKey:quotedSecret}).includes(escaped));
  const encoded = encodeURIComponent(quotedSecret);
  check('URL 编码形式的敏感值会遮蔽', !maskDiagnosticText(encoded,{apiKey:quotedSecret}).includes(encoded));
  const partial=[];
  const stream=await runRequest({requestText:curlFor('/echo-secret-stream'),vars,onDelta:t=>partial.push(t)});
  check('HTTP 错误流不向界面逐段暴露敏感值', partial.length===0 && !String(stream.text || '').includes(vars.apiKey) && !String(stream.raw || '').includes(vars.apiKey));
  const ok = await runRequest({ requestText: curlFor('/echo-success-secret'), vars, responseMode: 'json' });
  eq('成功译文保持原样', ok.text, vars.apiKey);
  check('成功请求的原始诊断也隐藏密钥', !String(ok.raw || '').includes(vars.apiKey));
  const provider = { id: 'secret-fixture', name: 'fixture', request: curlFor('/echo-secret'), responsePath: '' };
  for (const [name, task] of [
    ['OCR', () => runOcr({ provider, dataUrl: 'data:image/png;base64,aGVsbG8=', vars })],
    ['图片直传', () => runImageTranslate({ config: { imageRequest: curlFor('/echo-secret') }, dataUrl: 'data:image/png;base64,aGVsbG8=', vars })]
  ]) {
    let err;
    try { await task(); } catch (e) { err = e; }
    check(name + ' 错误文案不回显密钥', !!err && !String(err.message).includes(vars.apiKey));
    check(name + ' 原始错误响应不回显密钥', !!err && !String(err.raw || '').includes(vars.apiKey));
  }
}

console.log('\n14.7 内置适配器错误回显');
{
  setBingBase(base);
  for (const text of ['SECRET_ERROR', 'SECRET_BADJSON']) {
    resetBingSession();
    const r = await runRequest({ adapter: 'bing', vars: { text, apiKey: vars.apiKey } });
    check('适配器 ' + text + ' 的错误和参数不回显密钥', !JSON.stringify({error:r.error,params:r.errorParams,raw:r.raw}).includes(vars.apiKey));
  }
  resetBingSession();
}

console.log('\n14.8 悬浮窗错误摘要与诊断');
{
  const translations = JSON.parse(readFileSync(new URL('../_locales/zh_CN/messages.json', import.meta.url), 'utf8'));
  const t = (key, fallback, params = []) => (translations[key]?.message || fallback || '')
    .replace(/\$(\d+)\$/g, (_, index) => params[Number(index) - 1] ?? '');
  const cases = [
    ['missing', "HTTP 401 - You didn't provide an API key."],
    ['invalid', 'HTTP 401 - Incorrect API key provided'],
    ['message', 'HTTP 429 - Rate limit exceeded'],
    ['detail', 'HTTP 429 - Wait until the quota resets.'],
    ['plain', 'HTTP 503 - The service is undergoing maintenance. Please retry later.'],
    ['status', 'HTTP 401 Unauthorized'],
    ['code', 'HTTP 401 - 未获取到具体错误信息'],
    ['html', 'HTTP 503 Service Unavailable'],
    ['broken', 'HTTP 401 Unauthorized'],
    ['opaque', 'HTTP 401 Unauthorized'],
    ['invalidValues', 'HTTP 401 Unauthorized'],
    ['events', 'HTTP 429 - Capacity exhausted']
  ];
  for (const [scenario, expected] of cases) {
    const requestText = `GET ${base}/summary?case=${scenario}`;
    const result = await runRequest({ requestText, captureErrorSummary: true });
    const panel = await localizePanelResult(result, t);
    eq(scenario + ' 摘要', panel.errorSummary, expected);
    check(scenario + ' 原错误保留，只向悬浮窗发送诊断字段',
      panel.error === result.error && !('raw' in panel) && !panel.text);
  }
  const requestText = `curl '${base}/summary?case=long' -H 'Authorization: Bearer literal-secret-123'`;
  const result = await runRequest({ requestText, captureErrorSummary: true });
  const panel = await localizePanelResult(result, t);
  check('截断诊断之前找到后置消息，摘要限长前脱敏',
    !panel.error.includes('Invalid credential') && panel.errorSummary.startsWith('HTTP 401 - Invalid credential') &&
    panel.errorSummary.length <= 512 && !JSON.stringify(panel).includes('literal-secret-123'));
  const uncaptured = await runRequest({ requestText: `GET ${base}/summary?case=plain` });
  check('普通引擎调用保留非 2xx 响应诊断，且不增加摘要字段',
    uncaptured.status === 503 && !uncaptured.ok && !uncaptured.text && !!uncaptured.error && !('errorSummary' in uncaptured));

  for (const [requestText, reason] of [
    ['', '没有解析出请求 URL。'],
    [`GET ${base}/json\n\n{}`, 'GET 请求带了 body'],
    ['GET ftp://invalid.example/path', 'URL'],
    ['GET http://127.0.0.1:1/', '请求发送失败：'],
    [`GET ${base}/summary-read-error`, '读响应出错：'],
    [`GET ${base}/weird`, '请求成功，但未提取到译文。']
  ]) {
    const panel = await localizePanelResult(await runRequest({ requestText, captureErrorSummary: true }), t);
    check('内部错误摘要 ' + reason, panel.errorSummary.includes(reason) && !panel.errorSummary.includes('HTTP 200'),
      panel.errorSummary);
    check('内部错误保留完整诊断 ' + reason, !!panel.error);
  }
  const localized = await localizePanelResult({ error: null, status: 200 }, t);
  eq('未知错误的通用兜底', localized.errorSummary, '翻译请求失败，未获取到具体错误信息。');
  const canceled = await localizePanelResult({ errorCode: 'err_cancelled', errorSummary: '' }, t);
  eq('主动取消不添加失败摘要', canceled.errorSummary, '');

  setBingBase(base);
  for (const [text, expected] of [
    ['SUMMARY_EMPTY', 'Bing 返回了空响应。'],
    ['SECRET_BADJSON', 'Bing 返回了非 JSON 响应。'],
    ['SUMMARY_NO_TRANSLATION', 'Bing 未返回译文。'],
    ['SUMMARY_HTTP', 'HTTP 403 - Token was rejected:']
  ]) {
    const result = await runRequest({ adapter: 'bing', vars: { text, apiKey: vars.apiKey }, captureErrorSummary: true });
    const panel = await localizePanelResult(result, t);
    check('Bing 摘要 ' + text, panel.errorSummary.startsWith(expected), panel.errorSummary);
    check('Bing 诊断保留且用户密钥和会话 token 均脱敏 ' + text,
      panel.error && !JSON.stringify(panel).includes('tokentokentoken') && !JSON.stringify(panel).includes(vars.apiKey));
  }
  resetBingSession();
  const boundaryResult = await localizePanelResult(await runRequest({
    adapter: 'bing', vars: { text: 'SUMMARY_CREDENTIAL_BOUNDARY', apiKey: 'credential-reflection-1234567890' },
    captureErrorSummary: true
  }), t);
  check('Bing 的用户凭据在传输长度边界之前完整脱敏',
    !boundaryResult.errorSummary.includes('credential-r') && boundaryResult.errorSummary.length <= 512);
  bingPageStatus = 503;
  resetBingSession();
  const pageFailure = await localizePanelResult(await runRequest({ adapter: 'bing', vars, captureErrorSummary: true }), t);
  check('Bing 页面失败保留实际状态和已有错误类型',
    pageFailure.errorCode === 'bing_page_failed' && pageFailure.errorSummary.includes('503'), pageFailure);
  bingPageStatus = 200;
  setBingBase(base + '/missing-auth');
  const authFailure = await localizePanelResult(await runRequest({ adapter: 'bing', vars, captureErrorSummary: true }), t);
  eq('Bing 鉴权参数提取失败沿用已有分类', authFailure.errorSummary, '未能解析 Bing 鉴权参数。');
  setBingBase(base);
  resetBingSession();
}

console.log('\n15. 内置适配器（Bing 免费通道）');
{
  setBingBase(base);
  resetBingSession();
  const plain = await runRequest({ requestText: curlFor('/json'), vars });
  const before = received.length;
  const r = await runRequest({
    adapter: 'bing',
    vars: { text: 'Hello adapter', targetLang: '简体中文' }
  });
  eq('适配器与引擎的 result 字段集合完全一致',
    JSON.stringify(Object.keys(r).sort()), JSON.stringify(Object.keys(plain).sort()));

  eq('译文取回', r.text, '【译】Hello adapter');
  eq('格式标成 adapter', r.mode, 'adapter');
  eq('HTTP 200', r.status, 200);
  check('记录了首字耗时', typeof r.firstDeltaMs === 'number' && r.firstDeltaMs >= 0, r.firstDeltaMs);

  const calls = received.slice(before);
  eq('一共发了两次请求（先页面后翻译）', calls.length, 2);
  eq('第一次抓翻译页', calls[0].path, '/translator');
  eq('第二次打翻译接口', calls[1].path, '/ttranslatev3');
  check('IG 带在查询串上', /[?&]IG=AABBCCDD11223344/.test(calls[1].search), calls[1].search);

  const form = new URLSearchParams(calls[1].body);
  eq('用的是 form-urlencoded', calls[1].headers['content-type'], 'application/x-www-form-urlencoded');
  eq('fromLang=auto-detect', form.get('fromLang'), 'auto-detect');
  eq('简体中文映射成 ZH-HANS（Bing 不挑大小写，实测过）', form.get('to'), 'ZH-HANS');
  eq('带上了 token', form.get('token'), 'tokentokentoken');
  eq('带上了 key', form.get('key'), '1700000000000');
  eq('原文进了 text', form.get('text'), 'Hello adapter');
}
{
  // 第二次：token 还在有效期内，不该再抓页面
  const before = received.length;
  const r = await runRequest({ adapter: 'bing', vars: { text: 'Second', targetLang: 'en' } });
  eq('第二次也有译文', r.text, '【译】Second');
  const calls = received.slice(before);
  eq('复用了 token，只发一次请求', calls.length, 1);
  eq('直接打翻译接口', calls[0].path, '/ttranslatev3');
  eq('英文目标语言映射成 EN', new URLSearchParams(calls[0].body).get('to'), 'EN');
}
{
  // 空响应 → 自动重抓 token 再试
  resetBingSession();
  const before = received.length;
  const r = await runRequest({ adapter: 'bing', vars: { text: 'RETRY_ME', targetLang: 'zh-Hans' } });
  eq('重试后拿到了译文', r.text, '【译】RETRY_ME');
  check('给出了自动重试的提示', r.warnings.some((w) => String((w && w.text) || w).includes('token')), r.warnings);
  eq('重试过程共四次请求', received.slice(before).length, 4);
}
{
  // 目标语言的映射
  resetBingSession();
  await runRequest({ adapter: 'bing', vars: { text: 'A', targetLang: '日语' } });
  eq('「日语」映射成 JA',
    new URLSearchParams(received[received.length - 1].body).get('to'), 'JA');

  resetBingSession();
  await runRequest({ adapter: 'bing', vars: { text: 'B', targetLang: '日本語' } });
  eq('认不出的语言名回退到 zh-Hans',
    new URLSearchParams(received[received.length - 1].body).get('to'), 'zh-Hans');
}
{
  const r = await runRequest({ adapter: 'nope', vars: { text: 'x' } });
  eq('未知适配器返回失败', r.ok, false);
  check('错误信息里点出了名字', (r.error || '').includes('nope'), r.error);
  check('返回结构仍然完整', typeof r.ms === 'number' && r.text === '', r);
}

console.log('\n16. 「…」里那个模型名（这次翻译到底调了谁）');
{
  /** 请求体里**不带 model** 的模板 —— 用来测「退而求其次」的两条来源 */
  const noModelCurl = (p) =>
    `curl ${base}${p} \\\n  -H "Content-Type: application/json" \\\n  -d '{"messages":[{"role":"user","content":"{{text}}"}]}'`;

  // ① 请求体里写了 model —— 用户写了什么就显示什么
  const r1 = await runRequest({ requestText: curlFor('/json'), vars });
  eq('从请求体里读到模型名', r1.model, 'm');

  // ② 地址里带 /models/<名字>（Gemini 那种把模型写进地址的）
  const r2 = await runRequest({ requestText: noModelCurl('/models/gemini-2.0-flash'), vars });
  eq('请求体没有 model 时，从地址里读', r2.model, 'gemini-2.0-flash');

  // ③ 两处都没有 → 看响应有没有回显（不少中转每一帧都带）
  const r3 = await runRequest({ requestText: noModelCurl('/echo-model'), vars });
  eq('请求里没写，就用响应回显的那个', r3.model, 'served-by-proxy');

  // ④ 全都没有就留空 —— 面板据此整行不显示，不编一个「未知」出来
  const r4 = await runRequest({ requestText: noModelCurl('/text'), vars });
  eq('哪儿都没有就是空串', r4.model, '');
  check('空串是有意为之（不是 undefined）', r4.model === '', typeof r4.model);

  // ⑤ 内置适配器没有可编辑的请求文本，同样留空
  resetBingSession();
  const r5 = await runRequest({ adapter: 'bing', vars: { text: 'M', targetLang: 'en' } });
  eq('适配器那条没有模型名', r5.model, '');

  /* 单独钉一下解析口径：地址那种写法要截掉冒号后面的动作，还要认 %XX */
  eq('地址里那截也算（冒号后面是动作，不算名字）',
    extractModelName({ url: 'https://x/v1beta/models/gemini-2.0-flash:generateContent' }),
    'gemini-2.0-flash');
  eq('地址里有 %XX 就解回来', extractModelName({ url: 'https://x/models/a%20b' }), 'a b');
  eq('名字前后有空白就 trim', extractModelName({ body: '{"model":"  gpt-4o  "}' }), 'gpt-4o');
  eq('model 不是字符串就当没有', extractModelName({ body: '{"model":123}' }), '');
  eq('body 是坏 JSON 也不炸（退回看地址）',
    extractModelName({ url: 'https://x/models/ok', body: '{坏' }), 'ok');
  eq('没有请求信息就是空串（适配器那条）', extractModelName(null), '');
}

/* ------------------------------------------------------------------ */
console.log('\n17. 缺陷修复回归（2026-12-17）');
{
  // 17.1 SSE 首行是注释 / event 行时也要识别为 SSE，不能吐原始协议帧
  {
    const r = await runRequest({ requestText: curlFor('/sse-leading-comment'), vars });
    eq('首行注释 + 错误 Content-Type 仍按 SSE 提取译文', r.text, '你好世界');
    check('原始协议帧不混进译文', !r.text.includes('data:') && !r.text.includes('keepalive'));
  }
  // 17.2 末尾无空行的纯 SSE 注释不能当译文
  {
    const r = await runRequest({ requestText: curlFor('/sse-trailing-comment'), vars });
    eq('末尾纯注释残留不产出译文', r.text, '');
  }
  // 17.3 非流式 content 为空时不能把思考链当译文
  {
    const r = await runRequest({ requestText: curlFor('/json-reasoning-only'), vars });
    eq('思考链不会被提取成译文', r.text, '');
    check('思考内容仍被计数用于诊断', r.reasoningChars > 0, r.reasoningChars);
  }
  // 17.4 readResponseBody 每收到原始块（含思考帧/keepalive）都回调 onActivity
  {
    const enc = new TextEncoder();
    const chunks = [
      'data: {"choices":[{"delta":{"reasoning_content":"想"}}]}\n\n',
      ': keepalive\n\n',
      'data: {"choices":[{"delta":{"content":"答"}}]}\n\n',
      'data: [DONE]\n\n'
    ];
    let i = 0;
    let activity = 0;
    const body = {
      getReader() {
        return {
          async read() {
            if (i >= chunks.length) return { done: true, value: undefined };
            return { done: false, value: enc.encode(chunks[i++]) };
          },
          cancel() {},
          releaseLock() {}
        };
      }
    };
    const res = { ok: true, headers: new Headers({ 'content-type': 'text/event-stream' }), body };
    const deltas = [];
    const info = await readResponseBody(res, {
      onActivity: () => { activity += 1; },
      onDelta: (t) => deltas.push(t)
    });
    eq('onActivity 收到原始块（含思考帧和注释）', activity, chunks.length);
    eq('onDelta 只包含真正译文', deltas.join(''), '答');
    eq('文本结果只有译文', info.text, '答');
    check('思考字数单独统计', info.reasoningChars === 1, info.reasoningChars);
  }
  // 17.5 OCR：GET 模板带 body 不再抛浏览器原始 TypeError
  {
    const provider = {
      id: 'p-get', name: 'GET OCR',
      request: `curl -X GET '${base}/ocr-get' -H 'Content-Type: application/json' --data '{"x":1}'`,
      responsePath: 'choices[0].message.content'
    };
    const out = await runOcr({ provider, dataUrl: 'data:image/png;base64,AA==', vars });
    eq('GET OCR 请求带 body 被丢弃后仍能成功', out.text, 'GET 可用');
  }
  // 17.6 OCR 空闲超时随数据块重置；首包超时仍然生效（全局定时器按 1/100 缩放）
  {
    const realST = globalThis.setTimeout;
    const realCT = globalThis.clearTimeout;
    globalThis.setTimeout = (fn, ms, ...args) => realST(fn, ms >= 1000 ? ms / 100 : ms, ...args);
    globalThis.clearTimeout = (id) => realCT(id);
    try {
      const provider = {
        id: 'p-stream', name: '流式 OCR',
        request: curlFor('/ocr-slow-stream'),
        responsePath: ''
      };
      const out = await runOcr({ provider, dataUrl: 'data:image/png;base64,AA==', vars });
      eq('持续来块的慢 OCR 不被总时长硬杀', out.text, '一二三四五六七八九十');

      const hang = {
        id: 'p-hang', name: '挂住 OCR',
        request: curlFor('/ocr-hang'),
        responsePath: 'choices[0].message.content'
      };
      let hangMsg = '';
      try { await runOcr({ provider: hang, dataUrl: 'data:image/png;base64,AA==', vars }); }
      catch (e) { hangMsg = String((e && e.message) || e); }
      check('首包迟迟不来仍按首包超时报错', /超时/.test(hangMsg) && !/没有新数据/.test(hangMsg), hangMsg);
    } finally {
      globalThis.setTimeout = realST;
      globalThis.clearTimeout = realCT;
    }
  }
}

server.close();
console.log('\n' + '='.repeat(46));
console.log(`通过 ${passed} 项，失败 ${failed} 项`);
console.log('='.repeat(46));
/* 计数走一处真相源：写通过数 + 当时的 HEAD / 工作区状态，汇总时复核。 */
try {
  const { writeCount } = await import('./count-utils.mjs');
  writeCount('test-engine', passed);
} catch { /* 汇总失败不影响测试结论 */ }

process.exit(failed === 0 ? 0 : 1);
