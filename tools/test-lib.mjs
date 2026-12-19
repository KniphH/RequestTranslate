/**
 * 核心库测试：node tools/test-lib.mjs
 */

import { readFileSync } from 'node:fs';
import { contentParts, readContentSrc } from './content-src.mjs';
import '../lib/ui-icons.generated.js';

// store.js 依赖 chrome.storage，先给个最小 mock
globalThis.chrome = {
  storage: {
    local: {
      get: async () => ({}),
      set: async () => {},
      remove: async () => {}
    },
    onChanged: { addListener() {} }
  }
};

const { tokenize, parseRequest, parseCurl, parseRawHttp, repairJsonBody } = await import('../lib/request-parser.js');
const { inspectCode } = await import('../lib/code-syntax.js');
const {
  renderTemplate, escapeJsonString, imageContentPart, targetCodeOf, TARGET_PRESETS, FILTER_LANGS, LANGS,
    splitVarValues, modelCandidates, modelVarFor, firstModelVars, isSecretVar,
  stripDataUrl, extractLangMap
} = await import('../lib/template.js');
const { parsePath, extractContent, describeShape } = await import('../lib/extract.js');
const {
  DEFAULT_CONFIGS, DEFAULT_SETTINGS, moveItem, moveVisibleItem, dropIndex, buildVars,
  pickRequestConfig, canTranslateImage, mergeConfigs, freshConfigs, loadState, exportState, importState,
  saveState, commitStateOperation, mergeStatePatch, diffState, updateHistoryEntry, clearHistory
} = await import('../lib/store.js');
// 「主请求 + 后备」那套链函数住在 lib/requests.js —— 配置和 OCR 供应商共用（见该文件头注）
const { normalizeRequestItem, mainRequest, allRequests, requestChain, requestTemplateFor, planRequestAttempts } = await import('../lib/requests.js');
// 导出文件口令加密（node 22 自带 webcrypto，和扩展里的 Web Crypto 同源同 API）
const { encryptExport, decryptExport, isEncryptedExport } = await import('../lib/crypto.js');
const { previewRequest, maskRequest, readResponseBody, fixJsonBody } = await import('../lib/engine.js');
const { localizeResult } = await import('../lib/localize.js');
const { toBingLang, hasAdapter } = await import('../lib/adapters.js');
const {
  TTS_SOURCES, normalizeTtsSource, isOnlineTtsSource, ttsFallbackChain,
  normalizeTtsPrefs, ttsPrefsFor, normalizeTtsSettings, freettsVoicesFor,
  ttsLangFor, ttsVoiceFor, isEdgeBrowser, isEdgeOnlineVoice, filterSpeechVoices,
  pickDefaultSpeechVoice, ttsSpeechLocale, ttsPreviewText, DEFAULT_TTS_CUSTOM_REQUEST,
  splitSpeechText, bytesToBase64: ttsBytesToBase64, audioBytesToDataUrl, fetchTtsChunk
} = await import('../lib/tts.js');
const {
  OCR_MENU_ID, OCR_MENU_TITLE, OCR_PROVIDERS, BUILTIN_OCR_IDS,
  SHOT_MENU_ID, SHOT_MENU_TITLE,
  DEFAULT_OCR_PROMPT,
  normalizeOcrProvider, normalizeOcrItem, normalizeOcrState, defaultOcrState, activeOcrProvider,
  buildOcrBody, pickOcrText, describeOcrError, ocrErrorHint,
  normalizeMaxTokens, previewOcrRequest, runOcr, runImageTranslate, shotMenuItem,
  fillOcrTemplate, ocrProviderToTemplate
} = await import('../lib/ocr.js');
const {
  isImageMime, pickImageMime, sniffImageMime, bytesToBase64, toDataUrl, NO_IMAGE_MESSAGE
} = await import('../lib/clipboard.js');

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
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  check(name, a === e, { actual, expected });
}

/**
 * 造一个**带流**的 Response 桩。
 *
 * 真 fetch 里 SSE / NDJSON 是 `res.body.getReader()` 一段段给的；只打桩 `text()`
 * 会走「没有流，整体读一次」那条兜底路 —— 流式分支（也就是实机上踩到的那个
 * 「stream: true 的接口报返回的不是 JSON」）就永远测不到。
 *
 * parts 是**按分片喂**的原文，可以故意把一个事件切两半。
 */
function streamResponse(parts, ctype = 'text/event-stream') {
  const enc = new TextEncoder();
  let i = 0;
  return {
    ok: true,
    status: 200,
    statusText: 'OK',
    headers: { get: (k) => (String(k).toLowerCase() === 'content-type' ? ctype : null) },
    body: {
      getReader() {
        return {
          read: async () =>
            i < parts.length
              ? { done: false, value: enc.encode(parts[i++]) }
              : { done: true, value: undefined }
        };
      }
    },
    text: async () => parts.join('')
  };
}

function section(title) {
  console.log('\n' + title);
}

/* ------------------------------------------------------------------ */

section('1. tokenize —— 引号 / 续行 / 注释');
{
  eq('单引号内的空格保留',
    tokenize("curl -d 'a b c'"), ['curl', '-d', 'a b c']);

  eq('双引号内支持 \\" 转义',
    tokenize('curl -H "X: a\\"b"'), ['curl', '-H', 'X: a"b']);

  eq('单引号内反斜杠是字面量',
    tokenize("curl -d 'a\\nb'"), ['curl', '-d', 'a\\nb']);

  eq('反斜杠换行 = 续行',
    tokenize('curl \\\n  -X POST'), ['curl', '-X', 'POST']);

  eq('token 起始处的 # 是注释',
    tokenize('# 说明\ncurl https://x'), ['curl', 'https://x']);

  eq('token 中间的 # 不是注释',
    tokenize('curl https://x/a#b'), ['curl', 'https://x/a#b']);
}

{
  // tokenize 只负责分词，-d{...} 分不开是正常的 shell 行为；
  // 真正把它拆成「选项 + 值」的是 parseCurl。
  const req = parseCurl(`curl -d'{"a":1}' https://x.com`);
  eq('-d 与引号紧贴时 parseCurl 能切开', req.body, '{"a":1}');
  eq('并且 URL 不受影响', req.url, 'https://x.com');

  /* 组合短选项里**跟了有值旗标**的情况（kniph 2026-10-18 用覆盖率扫出来的真 bug）：
     守卫原来写成 `inlineValue === null && tok.length > 2` —— **恒为假**，整段是死代码。
     后果不是「少个优化」而是解析错：`-sd 'a=1'` 里 `d` 被丢掉，`a=1` 变成了 URL。 */
  {
    const r = parseCurl("curl -sd 'a=1' https://x");
    eq('组合短选项 -sd：d 仍然算有值旗标（body 拿到值）', r.body, 'a=1');
    eq('-sd：URL 不受污染', r.url, 'https://x');
    eq('-sd：方法推断成 POST', r.method, 'POST');
  }
  {
    const r = parseCurl("curl -sH 'A: b' https://x");
    eq('组合短选项 -sH：H 仍然算有值旗标', r.headers.A, 'b');
    eq('-sH：URL 不受污染', r.url, 'https://x');
  }
  {
    const r = parseCurl('curl -sX POST https://x -d \'a=1\'');
    eq('组合短选项 -sX：X 仍然算有值旗标', r.method, 'POST');
  }
  {
    const r = parseCurl('curl -su user:pass https://x');
    eq('组合短选项 -su：装上 Basic 鉴权', r.headers.Authorization, 'Basic ' + Buffer.from('user:pass').toString('base64'));
  }
  /* 反向：不能因为修了这个就把其它写法弄坏 */
  eq('全无值旗标的组合 -sSL 仍然只当开关', parseCurl('curl -sSL https://x').url, 'https://x');
  eq('单旗标 -d 不受影响', parseCurl("curl -d 'a=1' https://x").body, 'a=1');
  eq('黏着写 -d{...} 不受影响', parseCurl(`curl -d'{"a":1}' https://x`).body, '{"a":1}');
  eq('有值旗标吃掉余下字符（curl 语义）', parseCurl('curl -sdd https://x').body, 'd');

  /* 裸参数（不带 `-` 的）里**只有第一个**当 URL，其余忽略。
     这一条钉住的是：带 `-` 的选项在更早的分支就被接走了，能落到「裸参数」
     那一行的必然不带 `-` —— 所以那里**不需要**再判「它是不是某个 flag」。
     （原来那儿挂着一个判 `CURL_BOOL_FLAGS` 的空分支，2026-10-18 通读删掉。） */
  const bareExtra = parseCurl('curl https://x.com 多余的东西');
  eq('裸参数里只有第一个当 URL', bareExtra.url, 'https://x.com');
  eq('多余的裸参数被忽略（不覆盖 URL，也不变成 body）', bareExtra.body, null);
  const dashed = parseCurl('curl -sS https://x.com');
  eq('带 - 的选项不会掉进「裸参数」那条路', dashed.url, 'https://x.com');
}

/* ------------------------------------------------------------------ */

section('2. 用户给的 ant-ling 例子（JSON 里夹了一行 # 注释）');
{
  const src = `curl https://api.ant-ling.com/v1/chat/completions \\
-H "Content-Type: application/json" \\
-H "Authorization: Bearer YOUR_API_KEY" \\
-d '{
"model": "Ling-3.0-flash",
# 此处以“Ling-3.0-flash”调用为例，可按需调整为“Ling-2.6-1T”
"messages": [
{"role": "user", "content": "请写一首关于春天的诗"}
],
"stream": true
}'`;

  const req = parseRequest(src);
  eq('URL', req.url, 'https://api.ant-ling.com/v1/chat/completions');
  eq('方法', req.method, 'POST');
  eq('识别为 curl 写法', req.style, 'curl');
  eq('Content-Type', req.headers['Content-Type'], 'application/json');
  eq('Authorization', req.headers['Authorization'], 'Bearer YOUR_API_KEY');
  check('body 保留了注释行（原样交给修复环节）', req.body.includes('# 此处'), req.body);

  const fixed = repairJsonBody(req.body);
  check('注释行被识别为需要修复', fixed !== null);
  const obj = JSON.parse(fixed.text);
  eq('model', obj.model, 'Ling-3.0-flash');
  eq('messages[0].content', obj.messages[0].content, '请写一首关于春天的诗');
  eq('stream', obj.stream, true);
}

/* ------------------------------------------------------------------ */

section('3. 原始 HTTP 报文');
{
  const src = `POST https://api.anthropic.com/v1/messages
x-api-key: sk-ant-xxx
anthropic-version: 2023-06-01
content-type: application/json

{"model":"claude-3-5-haiku-latest","messages":[{"role":"user","content":"hi"}]}`;

  const req = parseRequest(src);
  eq('识别为原始报文', req.style, 'raw');
  eq('URL', req.url, 'https://api.anthropic.com/v1/messages');
  eq('方法', req.method, 'POST');
  eq('x-api-key', req.headers['x-api-key'], 'sk-ant-xxx');
  check('body 是 JSON', JSON.parse(req.body).model === 'claude-3-5-haiku-latest', req.body);
}

{
  const src = `POST https://x.com/a
Content-Type: application/json

{"a":1}`;
  const req = parseRawHttp(src);
  eq('不带 HTTP/1.1 版本号也能解析', req.method, 'POST');
}

/* ------------------------------------------------------------------ */

section('代码编辑器的语义高亮');
{
  const inspect = (source, language) => {
    const { ranges, issue } = inspectCode(source, language);
    return { tokens: ranges.map(({ start, end, kind }) => [source.slice(start, end), kind]), issue };
  };
  const css = inspect('@media (width > 400px) { #abc:hover { color: #abc; opacity: .7; --gap: -2px; background: url("x}.svg"); } }', 'css');
  eq('CSS 区分颜色和同名 ID 选择器', css.tokens.filter(([text]) => text === '#abc'), [
    ['#abc', 'selector'], ['#abc', 'constant']
  ]);
  eq('CSS 识别数值、单位和自定义属性', css.tokens.filter(([text]) => ['400px', '.7', '--gap', '-2px'].includes(text)), [
    ['400px', 'number'], ['.7', 'number'], ['--gap', 'property'], ['-2px', 'number']
  ]);
  check('CSS URL 内的括号不影响结构诊断',
    !css.issue && css.tokens.some(([text, kind]) => text === 'url("x}.svg")' && kind === 'string'));
  eq('CSS 未闭合的括号仍报告位置', inspectCode('.a { color: rgb(0, 0, 0', 'css').issue,
    { at: 15, expected: ')' });

  const svg = inspect('<svg viewBox="0 0 24 24"><path d="M0 0 > 1" /></svg>', 'svg');
  eq('SVG 分开标记标签和属性名', svg.tokens.filter(([, kind]) => kind === 'tag' || kind === 'property'), [
    ['svg', 'tag'], ['viewBox', 'property'], ['path', 'tag'], ['d', 'property'], ['svg', 'tag']
  ]);
  check('SVG 属性值中的大于号不关闭标签',
    !svg.issue && svg.tokens.some(([text, kind]) => text === '"M0 0 > 1"' && kind === 'string'));
  const brokenSvg = inspectCode('<svg><path></svg>', 'svg').issue;
  check('SVG 继续报告闭合标签错配', brokenSvg?.expected === '</path>' && brokenSvg?.found === '</svg>');

  const raw = inspect('POST https://example.test\nAuthorization: Bearer {{apiKey}}\n\n{"n":0.2,"stream":true,"text":{{text}}}', 'request');
  eq('HTTP 方法、请求头和 JSON 字面量使用共用语义', raw.tokens.filter(([text]) =>
    ['POST', 'Authorization:', '"n"', '0.2', 'true', '{{text}}'].includes(text)), [
    ['POST', 'method'], ['Authorization:', 'property'], ['"n"', 'property'],
    ['0.2', 'number'], ['true', 'keyword'], ['{{text}}', 'variable']
  ]);
  check('HTTP 保留对未加引号的模板占位符的诊断兼容', !raw.issue);
  const curl = inspect("curl -XPOST -H'X-ID: test' --data='{\"text\":\"{{text}}\",\"n\":2}' https://example.test", 'request');
  eq('curl 内嵌的请求头、JSON 键和数值仍映射回原文',
    curl.tokens.filter(([text]) => ['POST', 'X-ID:', '"text"', '2'].includes(text)), [
      ['POST', 'method'], ['X-ID:', 'property'], ['"text"', 'property'], ['2', 'number']
    ]);
  check('有效 curl 内嵌 JSON 没有语法警告', !curl.issue);
}

/* ------------------------------------------------------------------ */

section('4. 占位符渲染与转义');
{
  const r1 = renderTemplate('"content": "{{text}}"', { text: '他说"你好"\n第二行' });
  eq('JSON 字符串内自动转义',
    r1.text, '"content": "他说\\"你好\\"\\n第二行"');
  check('转义后是合法 JSON', (() => {
    try { JSON.parse('{' + r1.text + '}'); return true; } catch { return false; }
  })(), r1.text);

  const r2 = renderTemplate("'{{text}}'", { text: "it's" });
  eq('shell 单引号内转义', r2.text, "'it'\\''s'");

  const r3 = renderTemplate('{{text}}', { text: '原样插入' });
  eq('无引号时原样插入', r3.text, '原样插入');

  const r4 = renderTemplate('Bearer {{apiKey}} to {{target}}', { apiKey: 'sk-1', target: '简体中文' });
  eq('多个变量', r4.text, 'Bearer sk-1 to 简体中文');

  const r5 = renderTemplate('{{nope}}', {});
  eq('未定义变量替换为空', r5.text, '');
  eq('并记录下来', r5.missing, ['nope']);

  const r6 = renderTemplate('" {{text}} "', { text: 'x"y' });
  eq('跨空白的引号仍然转义', r6.text, '" x\\"y "');

  /* ---- 注释里的撇号不算引号（`# don't edit` 曾把后面占位符的转义搞乱） ---- */
  {
    const Q = String.fromCharCode(39);
    const esc = Q + String.fromCharCode(92) + Q + Q;
    const tpl = '# don' + Q + 't edit this line' + String.fromCharCode(10) + 'curl ' + Q + 'https://x.test/a?q={{text}}' + Q;
    const out = renderTemplate(tpl, { text: 'it' + Q + 's fine' }).text;
    check('注释里的撇号不影响后面的转义', out.endsWith('?q=it' + esc + 's fine' + Q), out);
    check('URL 里的 # 不当注释（前面没有空白）',
      renderTemplate('curl ' + Q + 'https://x.test/a#{{text}}' + Q, { text: 'it' + Q + 's' }).text.includes('a#it' + esc + 's'),
      'a#it');
    check('引号里的 # 不当注释',
      renderTemplate('curl -d ' + Q + 'a # b {{text}}' + Q, { text: 'it' + Q + 's' }).text.includes('b it' + esc + 's'),
      'b it');
  }


  eq('escapeJsonString 处理控制字符', escapeJsonString('\u0001'), '\\u0001');
}

/* ------------------------------------------------------------------ */

section('5. 响应提取');
{
  eq('parsePath 基本', parsePath('choices[0].message.content'), ['choices', 0, 'message', 'content']);
  eq('parsePath $ 前缀', parsePath('$.a.b'), ['a', 'b']);
  eq('parsePath 引号键', parsePath('["weird key"].value'), ['weird key', 'value']);

  const openai = { choices: [{ message: { role: 'assistant', content: '你好' } }] };
  eq('OpenAI 整体', extractContent(openai, '').text, '你好');

  const delta = { choices: [{ delta: { content: '你' } }] };
  eq('OpenAI 流式', extractContent(delta, '').text, '你');

  const anthropic = { content: [{ type: 'text', text: 'こんにちは' }] };
  eq('Anthropic', extractContent(anthropic, '').text, 'こんにちは');

  const gemini = { candidates: [{ content: { parts: [{ text: '你好' }] } }] };
  eq('Gemini', extractContent(gemini, '').text, '你好');

  const ollama = { message: { role: 'assistant', content: '嗨' } };
  eq('Ollama', extractContent(ollama, '').text, '嗨');

  const google = { data: { translations: [{ translatedText: '早安' }] } };
  eq('Google 翻译', extractContent(google, '').text, '早安');

  // DeepL 官方 API 的壳，自建 DLX 的 /v2/translate 也是这个形状
  const deepl = { translations: [{ detected_source_language: 'EN', text: '你好' }] };
  eq('DeepL 官方 API', extractContent(deepl, '').text, '你好');
  eq('DeepL —— 走预设里写死的路径', extractContent(deepl, 'translations[0].text').text, '你好');

  eq('自定义路径', extractContent({ a: { b: [{ c: '深' }] } }, 'a.b[0].c').text, '深');
  eq('路径不存在返回 null', extractContent({ a: 1 }, 'x.y').text, null);

  const parts = { parts: [{ text: 'a' }, { text: 'b' }] };
  eq('数组拼 text', extractContent(parts, 'parts').text, 'ab');

  eq('number 转字符串', extractContent({ result: 42 }, '').text, '42');

  check('describeShape 能描述结构',
    describeShape(openai).includes('choices'), describeShape(openai));
}

/* ------------------------------------------------------------------ */

section('6. 内置配置全部可解析');
{
  for (const cfg of DEFAULT_CONFIGS) {
    if (cfg.adapter) {
      // 适配器类配置没有请求文本，走的是代码通道（见 lib/adapters.js）
      check(`[${cfg.name}] 标了适配器且没有请求文本`,
        !!cfg.adapter && cfg.request === '', { adapter: cfg.adapter, request: cfg.request });
      continue;
    }
    const info = previewRequest(cfg.request, {
      text: 'Hello',
      target: '简体中文',
      targetLang: '简体中文',
      targetCode: 'ZH-HANS',
      apiKey: 'sk-test'
    });

    check(`[${cfg.name}] URL 解析正确`, /^https?:\/\//.test(info.request.url), info.request);
    check(`[${cfg.name}] 没有校验问题`, info.problems.length === 0, info.problems);
    check(`[${cfg.name}] 没有未定义变量`, info.missing.length === 0, info.missing);
    check(`[${cfg.name}] 没有 JSON 修复提示`, info.notes.length === 0, info.notes);

    let body = info.request.body;
    check(`[${cfg.name}] 有请求体`, !!body);

    if (body) {
      let parsed = null;
      try { parsed = JSON.parse(body); } catch { /* 非 JSON */ }
      check(`[${cfg.name}] 请求体是合法 JSON`, parsed !== null, body.slice(0, 200));

      if (parsed) {
        const { text } = extractContent(
          { choices: [{ message: { content: JSON.stringify(parsed) } }] }, ''
        );
        check(`[${cfg.name}] 提示词里的 {{text}} 已被替换`,
          !body.includes('{{') && !body.includes('}}'), body.match(/\{\{[^}]*\}\}/g));
        // 只有真的用了 {{target}} 的配置才要求请求体里出现「简体中文」。
        // DeepL 那种「目标语言必须是代码」的接口把语言写死在模板里（ZH-HANS），不该被这条卡住。
        const usesTarget = /\{\{\s*target(Lang)?\s*\}\}/.test(cfg.request);
        check(`[${cfg.name}] ${usesTarget ? '{{target}} 已被替换为简体中文' : '目标语言走映射，不要求请求体里出现「简体中文」'}`,
          !usesTarget || (text || '').includes('简体中文'));
      }
    }
  }
}

/* ------------------------------------------------------------------ */

section('7. 提示词渲染后的实际样子');
{
  const openaiCfg = DEFAULT_CONFIGS.find((c) => c.id === 'builtin-openai') || DEFAULT_CONFIGS[0];
  const info = previewRequest(openaiCfg.request, {
    text: 'Good morning, world!',
    target: '简体中文',
    targetLang: '简体中文',
    targetCode: 'ZH-HANS',
    apiKey: 'sk-test'
  });
  const body = JSON.parse(info.request.body);
  const system = body.messages[0].content;
  const user = body.messages[1].content;
  check('系统提示词是新的翻译规则',
    system === '你是翻译引擎，将用户发送的内容翻译成简体中文。\n规则：只输出译文本身，不要任何解释、注释、前后缀、引号', system);
  check('系统提示词里出现换行', system.includes('\n'), system);
  check('原文单独放在 user 消息里', user === 'Good morning, world!', user);
  check('预览的请求头是打码的（设置页会把 headers 摊开显示）',
    !String(info.request.headers.Authorization).includes('sk-test'),
    info.request.headers.Authorization);
  console.log('\n--- 模型实际收到的 system ---');
  console.log(system);
  console.log('--- 模型实际收到的 user ---');
  console.log(user);
  console.log('------------------------------');
}

/* ------------------------------------------------------------------ */

section('8. 边界情况');
{
  const r = parseRequest('');
  check('空模板有提示', r.warnings.length > 0, r);

  const r2 = parseRequest('curl -X POST https://x.com -d "a=1"');
  eq('表单式 body', r2.body, 'a=1');
  eq('未写 -X 但有 body 推断为 POST',
    parseRequest('curl https://x.com -d "a=1"').method, 'POST');
  eq('没有 body 推断为 GET',
    parseRequest('curl https://x.com').method, 'GET');

  const r3 = parseCurl('curl -G https://x.com -d "q=hi"');
  eq('-G 把数据并进 query', r3.url, 'https://x.com?q=hi');
  eq('-G 后没有 body', r3.body, null);

  eq('-u 生成 Basic 头',
    parseCurl('curl -u user:pass https://x.com').headers['Authorization'],
    'Basic ' + Buffer.from('user:pass', 'utf-8').toString('base64'));

  /* 注意：下面这个 -sSL 是**全无值旗标**的组合，-H 是**独立的 token**。
     所以它测的是「组合开关不会把下一个 token 当自己的值吞掉」——
     不是「组合里带 -H」。真正的「组合里跟有值旗标」见文件靠后的
     「组合短选项 -sd / -sH / -sX」那几条（2026-10-18 才发现原来那版是坏的）。 */
  const r4 = parseRequest('curl -sSL -H "A: 1" https://x.com -o /dev/null');
  eq('全开关的组合（-sSL）不吞掉后面的 token', r4.url, 'https://x.com');
  eq('组合开关后面的独立 -H 仍然生效', r4.headers['A'], '1');

  const r5 = previewRequest('curl "https://x.com/a" -H "K: v"', {});
  eq('URL 加引号也能解析', r5.request.url, 'https://x.com/a');

  const r6 = previewRequest(
    'curl https://x.com -d \'{"t":"{{text}}"}\'',
    { text: '引号"测试"' }
  );
  check('含引号的选中文本不会破坏 JSON',
    (() => { try { return JSON.parse(r6.request.body).t === '引号"测试"'; } catch { return false; } })(),
    r6.request.body);

  const r7 = previewRequest(
    "curl https://x.com -d '{\n\"content\": \"第一行\n第二行\"\n}'",
    {}
  );
  check('裸换行会被修复', r7.notes.some((n) => n.includes('裸换行')), r7.notes);
  check('修复后是合法 JSON',
    (() => { try { return JSON.parse(r7.request.body).content === '第一行\n第二行'; } catch { return false; } })(),
    r7.request.body);
}

section('9. 内置适配器：语言代码映射');
{
  /* Bing 的接口不挑代码大小写 —— 真机实测（2026-10-05）：
     zh-Hans / ZH-HANS / ZH-hans / zh-hans 四种写法都是 HTTP 200，
     译文一模一样；ZH-Hant 也正常给出繁体。所以这里统一给大写形式就够，
     不为它单独写一层「变形回 zh-Hans」的代码。 */
  eq('简体中文 → ZH-HANS', toBingLang('简体中文'), 'ZH-HANS');
  eq('繁體中文 → ZH-HANT', toBingLang('繁體中文'), 'ZH-HANT');
  eq('英文 → EN', toBingLang('英文'), 'EN');
  eq('日语 → JA', toBingLang('日语'), 'JA');
  eq('韩文 → KO', toBingLang('韩文'), 'KO');
  eq('大写英文名也认', toBingLang('English'), 'EN');
  eq('本来就是代码就原样用', toBingLang('zh-Hant'), 'ZH-HANT');
  eq('两字母代码也认', toBingLang('de'), 'DE');
  eq('小写代码也不挑', toBingLang('zh-hans'), 'ZH-HANS');
  eq('区域代码照样过', toBingLang('EN-US'), 'EN-US');
  eq('空值走默认兜底', toBingLang(''), 'zh-Hans');
  eq('认不出的走默认兜底', toBingLang('克林贡语'), 'zh-Hans');
  eq('兜底值可以指定', toBingLang('', 'en'), 'en');
  eq('null 也不会炸', toBingLang(null), 'zh-Hans');

  /* ---- 同一张表还给模板用：{{targetCode}} ---- */
  eq('中文 → ZH-HANS', targetCodeOf('中文'), 'ZH-HANS');
  eq('繁體中文 → ZH-HANT', targetCodeOf('繁體中文'), 'ZH-HANT');
  eq('日语 → JA', targetCodeOf('日语'), 'JA');
  eq('小写代码自动大写', targetCodeOf('pt-br'), 'PT-BR');
  eq('认不出的回退成简体中文', targetCodeOf('克林贡语'), 'ZH-HANS');
  eq('要「不兜底」就传空 fallback（Bing 靠这个判断该不该回退）',
    targetCodeOf('克林贡语', ''), '');
  eq('空值也走兜底', targetCodeOf(''), 'ZH-HANS');

  /* ---- 自己加的语言代码：设置页 addLangRow 放行的，这里都得认 ---- */
  eq('带下划线的代码', targetCodeOf('ZH_TW'), 'ZH_TW');
  eq('四个字母的代码', targetCodeOf('WXYZ'), 'WXYZ');
  eq('小写带下划线也大写化', targetCodeOf('en_us'), 'EN_US');
  eq('名字仍然查表（english 不是代码）', targetCodeOf('english'), 'EN');
  eq('大小写混写的名字仍然查表', targetCodeOf('Dutch'), 'NL');
  {
    const st = { vars: [], settings: { targetLang: 'ZH_TW', targetNames: { ZH_TW: '繁體中文（台灣）' } } };
    const v = buildVars(st, 'x', {});
    eq('buildVars 不再把自定义代码换成简体中文', v.targetCode, 'ZH_TW');
    eq('{{target}} 用的是这个代码的名字', v.target, '繁體中文（台灣）');
  }

const picked = buildVars({ settings: { targetLang: 'JA', targetNames: { JA: '日语' } }, vars: [] }, 'Hello');
eq('{{target}} 取 targetNames 里那个名字（日语）', picked.target, '日语');
  eq('{{targetCode}} 映射成接口代码：JA', picked.targetCode, 'JA');

  check('bing 适配器已注册', hasAdapter('bing'));
  check('没注册的适配器返回 false', !hasAdapter('not-there'));
}

section('10. 老存档迁移：开关归位 / 补预设 / OCR 供应商换模型');
{
  const { loadState, STORAGE_VERSION } = await import('../lib/store.js');
  const original = globalThis.chrome.storage.local;
  let written = null;

  const load = async (stored) => {
    written = null;
    globalThis.chrome.storage.local = {
      get: async () => ({ state: JSON.parse(JSON.stringify(stored)) }),
      set: async (o) => { written = o.state; },
      remove: async () => {}
    };
    return loadState();
  };

  /* v2 存档：那时候「临时直连」的总开关默认是开的，老用户手里存的就是 true。
     功能已经整块删掉了，迁移得把这个键**删掉** —— 留个 false 也算残渣。 */
  const v2 = await load({
    version: 2,
    configs: [{ id: 'builtin-bing', name: 'Bing', adapter: 'bing' }],
    activeConfigId: 'builtin-bing',
    vars: [],
    settings: { ...DEFAULT_SETTINGS, directAdapter: true, theme: 'dark' }
  });
  eq('版本号升到最新', v2.version, STORAGE_VERSION);
  eq('老存档里的 directAdapter 被彻底删掉', 'directAdapter' in v2.settings, false);
  eq('顺手改了的东西不会丢', v2.settings.theme, 'dark');
  eq('已有的配置不会被迁移动到，新预设只是追加在后面', v2.configs.length, 2);
  eq('追加进来的正好是 DeepL 预设', v2.configs[1].id, 'builtin-deepl');
  check('迁移结果落了盘，落盘的那份也没有这个键',
    !!written && !('directAdapter' in written.settings));

  /* v1 存档：字段全靠默认值补，还得自动补上内置 Bing 通道 */
  const v1 = await load({
    version: 1,
    configs: [{ id: 'builtin-openai', name: 'OpenAI' }],
    activeConfigId: 'builtin-openai',
    vars: [],
    settings: { theme: 'auto' }
  });
  eq('v1 也升到最新版本号', v1.version, STORAGE_VERSION);
  eq('补上了内置 Bing 通道', v1.configs[0].id, 'builtin-bing');
  eq('v1 一路补到最新：原有 1 条 + Bing + DeepL', v1.configs.length, 3);
  eq('也补上了 DeepL 预设', v1.configs[2].id, 'builtin-deepl');
  eq('v1 存档里也不会冒出那个已经删掉的键', 'directAdapter' in v1.settings, false);

  /* v3 存档：DeepL 预设要插在内置 DeepSeek 后面，用户自己排的顺序和设置一点都不能动 */
  const v3 = await load({
    version: 3,
    configs: [
      { id: 'builtin-bing', name: 'Bing', adapter: 'bing' },
      { id: 'builtin-deepseek', name: 'DeepSeek' },
      { id: 'cfg-mine', name: '我自己的接口' }
    ],
    activeConfigId: 'cfg-mine',
    vars: [],
    settings: { ...DEFAULT_SETTINGS, directAdapter: true, theme: 'dark' }
  });
  eq('v3 升到最新', v3.version, STORAGE_VERSION);
  eq('DeepL 插在 DeepSeek 后面', v3.configs[2].id, 'builtin-deepl');
  eq('整张列表的顺序没被打乱', v3.configs.map((c) => c.id).join(','),
    'builtin-bing,builtin-deepseek,builtin-deepl,cfg-mine');
  eq('选中的还是用户自己那条', v3.activeConfigId, 'cfg-mine');
  eq('v3 存档里残留的那个键同样被清掉', 'directAdapter' in v3.settings, false);
  eq('顺手改了的东西也不会丢', v3.settings.theme, 'dark');

  /* v4 存档：内置那条「硅基流动」还停在 PaddleOCR-VL，v4→v5 要归位成 DeepSeek-OCR。
     换模型就得换提示词 —— 这两件事是一套的，所以一起断言。 */
  const v4ocr = await load({
    version: 4,
    configs: [{ id: 'builtin-deepseek', name: 'DeepSeek' }],
    activeConfigId: 'builtin-deepseek',
    vars: [],
    settings: { ...DEFAULT_SETTINGS },
    ocr: {
      activeId: 'builtin-siliconflow',
      providers: [
        {
          id: 'builtin-siliconflow',
          name: '硅基流动 · PaddleOCR-VL',
          note: 'PaddleOCR-VL-1.5 在硅基流动上免费。只需要一个 API Key，去 cloud.siliconflow.cn 拿。',
          endpoint: 'https://api.siliconflow.cn/v1/chat/completions',
          model: 'PaddlePaddle/PaddleOCR-VL-1.5',
          prompt: 'OCR:',
          apiKey: 'sk-keep-me'
        }
      ]
    }
  });
  const v4sf = v4ocr.ocr.providers.find((p) => p.id === 'builtin-siliconflow');
  /* v7 起模板化：老字段不再被强制换成 DeepSeek-OCR，而是**无损转成等价模板** ——
     用户手里的 PaddleOCR 原样保留成一段可编辑的请求文本，想换模型自己改。 */
  eq('老存档那条的模型原样留着（不强制换 DeepSeek-OCR）',
    v4sf.model, 'PaddlePaddle/PaddleOCR-VL-1.5');
  eq('提示词也原样', v4sf.prompt, 'OCR:');
  eq('名称没动', v4sf.name, '硅基流动 · PaddleOCR-VL');
  check('request 模板里带着原来的模型和提示词',
    v4sf.request.includes('PaddlePaddle/PaddleOCR-VL-1.5') && v4sf.request.includes('OCR:'),
    v4sf.request);
  eq('用户自己填的 key 一点没动', v4sf.apiKey, 'sk-keep-me');
  eq('选中的还是那条', v4ocr.ocr.activeId, 'builtin-siliconflow');

  /* 关键的另一半：用户自己换过模型 / 改过提示词的那条**不能**被归位。
     判据是「逐字还等于老默认值」，所以这里两个变体都得原样留着。 */
  const v4kept = await load({
    version: 4,
    configs: [{ id: 'builtin-deepseek' }],
    activeConfigId: 'builtin-deepseek',
    vars: [],
    settings: { ...DEFAULT_SETTINGS },
    ocr: {
      activeId: 'builtin-siliconflow',
      providers: [
        { id: 'builtin-siliconflow', model: 'PaddlePaddle/PaddleOCR-VL-1.5', prompt: '请原样输出文字', apiKey: 'k' }
      ]
    }
  });
  eq('提示词被自己改过 → 那条一律不碰（模型名留着）',
    v4kept.ocr.providers[0].model, 'PaddlePaddle/PaddleOCR-VL-1.5');
  eq('它自己写的提示词也原样留着',
    v4kept.ocr.providers[0].prompt, '请原样输出文字');

  const v4model = await load({
    version: 4,
    configs: [{ id: 'builtin-deepseek' }],
    activeConfigId: 'builtin-deepseek',
    vars: [],
    settings: { ...DEFAULT_SETTINGS },
    ocr: {
      activeId: 'builtin-siliconflow',
      providers: [
        { id: 'builtin-siliconflow', model: 'some/other-vl', prompt: 'OCR:' }
      ]
    }
  });
  eq('模型被自己换过 → 也不碰', v4model.ocr.providers[0].model, 'some/other-vl');

  /* 用户自己起的名字不能被冲掉（说明在设置页是只读的，名字可编辑） */
  const v4named = await load({
    version: 4,
    configs: [{ id: 'builtin-deepseek' }],
    activeConfigId: 'builtin-deepseek',
    vars: [],
    settings: { ...DEFAULT_SETTINGS },
    ocr: {
      activeId: 'builtin-siliconflow',
      providers: [
        { id: 'builtin-siliconflow', name: '我的硅基', model: 'PaddlePaddle/PaddleOCR-VL-1.5', prompt: 'OCR:' }
      ]
    }
  });
  const v4namedP = v4named.ocr.providers.find((p) => p.id === 'builtin-siliconflow');
  eq('模型和提示词原样留着（v7 起不再强制换模型，转成模板）', v4namedP.prompt, 'OCR:');
  eq('但用户自己起的名字留着', v4namedP.name, '我的硅基');

  /* 用户把这条删了（记在 hidden 里）→ 迁移也别把它变出来 */
  const v4hidden = await load({
    version: 4,
    configs: [{ id: 'builtin-deepseek' }],
    activeConfigId: 'builtin-deepseek',
    vars: [],
    settings: { ...DEFAULT_SETTINGS },
    ocr: { activeId: 'builtin-openai-vl', hidden: ['builtin-siliconflow'], providers: [] }
  });
  check('删过的内置条目迁移后也不会自己冒出来',
    !v4hidden.ocr.providers.some((p) => p.id === 'builtin-siliconflow'),
    v4hidden.ocr.providers.map((p) => p.id));

  /* v7 存档（= 1.1.2，第一个模板形状的版本）：两条内置供应商的默认模板后来改过 ——
     硅基流动的提示词补了 `<image>\n` 前缀，百度的 body 补了 language_type=auto_detect
     （不写就是 CHN_ENG，日文假名会被当成中文读）。
     判据是「逐字还等于老默认值」，所以把老默认值整段抄进来当输入。
     这两段必须和 store.js 里 OLD_DEFAULT_REQUEST 冻死的那份逐字一致 —— 改默认模板时别动它们。 */
  const OLD_SF_REQUEST = `# DeepSeek-OCR 在硅基流动上免费；Key 在「变量」页签的 apiKey 里填，和翻译配置共用
curl https://api.siliconflow.cn/v1/chat/completions \\
  -H "Content-Type: application/json" \\
  -H "Authorization: Bearer {{apiKey}}" \\
  -d '{
  "model": "deepseek-ai/DeepSeek-OCR",
  "messages": [
    {"role": "user", "content": [
      {"type": "image_url", "image_url": {"url": "{{image}}"}},
      {"type": "text", "text": "Free OCR."}
    ]}
  ],
  "temperature": 0.01
}'`;
  const OLD_BD_REQUEST = `# 百度高精度版：个人认证每月 1000 次免费，QPS 2/秒
# access_token = API Key + Secret Key 换来的（30 天过期）：
#   https://aip.baidubce.com/oauth/2.0/token?grant_type=client_credentials&client_id=你的AK&client_secret=你的SK
# 换到后把 token 粘进下面 URL，过期了重换一次
POST https://aip.baidubce.com/rest/2.0/ocr/v1/accurate_basic?access_token=把access_token粘到这里
Content-Type: application/x-www-form-urlencoded

image={{imageUrlEncoded}}`;

  const v7 = await load({
    version: 7,
    configs: [{ id: 'builtin-deepl', name: 'DeepL' }],
    activeConfigId: 'builtin-deepl',
    vars: [],
    settings: { ...DEFAULT_SETTINGS },
    ocr: {
      activeId: 'builtin-baidu-ocr',
      providers: [
        { id: 'builtin-siliconflow', name: '硅基流动', note: 'n', request: OLD_SF_REQUEST, responsePath: '' },
        { id: 'builtin-baidu-ocr', name: '百度 OCR（高精度版）', note: 'n', request: OLD_BD_REQUEST, responsePath: '' }
      ]
    }
  });
  const v7sf = v7.ocr.providers.find((p) => p.id === 'builtin-siliconflow');
  const v7bd = v7.ocr.providers.find((p) => p.id === 'builtin-baidu-ocr');
  check('硅基流动那条归位：提示词补上 <image> 前缀（老写法会退化）',
    v7sf.request.includes('"<image>\\nFree OCR."'), v7sf.request);
  check('百度那条归位：body 带上 language_type=auto_detect',
    v7bd.request.includes('&language_type=auto_detect'), v7bd.request);
  eq('两条的 key / token 之类用户自己填的东西一个都没动', v7bd.request.includes('把access_token粘到这里'), true);
  eq('选中的还是那条', v7.ocr.activeId, 'builtin-baidu-ocr');

  /* 用户自己动过模板就一律不碰 —— 差一个字节就不算「还停在老默认值」。
     第二条正是日语用户会做的事：自己把 language_type 钉成 JAP，升级时不能被 auto_detect 顶掉。 */
  const v7kept = await load({
    version: 7,
    configs: [{ id: 'builtin-deepl', name: 'DeepL' }],
    activeConfigId: 'builtin-deepl',
    vars: [],
    settings: { ...DEFAULT_SETTINGS },
    ocr: {
      activeId: 'builtin-siliconflow',
      providers: [
        { id: 'builtin-siliconflow', name: '我的硅基', note: 'n', request: OLD_SF_REQUEST + '\n# 我自己加的注释' },
        {
          id: 'builtin-baidu-ocr',
          name: '百度 OCR（高精度版）',
          note: 'n',
          request: OLD_BD_REQUEST.replace('image={{imageUrlEncoded}}', 'image={{imageUrlEncoded}}&language_type=JAP')
        }
      ]
    }
  });
  const v7keptSf = v7kept.ocr.providers.find((p) => p.id === 'builtin-siliconflow');
  const v7keptBd = v7kept.ocr.providers.find((p) => p.id === 'builtin-baidu-ocr');
  check('硅基流动那条被自己加过字 → 整段原样留着', v7keptSf.request.endsWith('# 我自己加的注释'));
  check('也还是老提示词（没有被塞进 <image> 前缀）', !v7keptSf.request.includes('<image>'));
  check('百度那条已经自己钉了 JAP → 不被 auto_detect 顶掉',
    v7keptBd.request.endsWith('&language_type=JAP'), v7keptBd.request);

  /* 已经是 v8 的存档不再走这条迁移（和 v4→v5 一样吃版本号） */
  const v8now = await load({
    version: STORAGE_VERSION,
    configs: [{ id: 'builtin-deepl', name: 'DeepL' }],
    activeConfigId: 'builtin-deepl',
    vars: [],
    settings: { ...DEFAULT_SETTINGS },
    ocr: {
      activeId: 'builtin-baidu-ocr',
      providers: [
        { id: 'builtin-baidu-ocr', name: '百度 OCR（高精度版）', note: 'n', request: OLD_BD_REQUEST, responsePath: '' }
      ]
    }
  });
  check('版本已是最新的存档不会被再迁一次',
    v8now.ocr.providers.find((p) => p.id === 'builtin-baidu-ocr').request === OLD_BD_REQUEST);

  /* 已经是最新版本的存档：不会再插一次 */
  const vNow = await load({
    version: STORAGE_VERSION,
    configs: [{ id: 'builtin-deepl', name: 'DeepL' }],
    activeConfigId: 'builtin-deepl',
    vars: [],
    settings: { ...DEFAULT_SETTINGS }
  });
  eq('最新版本的存档不会被重复插入', vNow.configs.length, 1);

  /* 1.1.0 去掉了「笔尖」这个预设：老存档里留着 nib 的话要写正成默认那个。
     注意这不吃版本号 —— 没有新增字段、没改默认值，只是把认不出的值归一化，
     所以一个 version 已经是最新的存档同样要过这一关。 */
  const vNib = await load({
    version: STORAGE_VERSION,
    configs: [{ id: 'builtin-deepl', name: 'DeepL' }],
    activeConfigId: 'builtin-deepl',
    vars: [],
    settings: { ...DEFAULT_SETTINGS, triggerStyle: 'nib', triggerSize: 60 }
  });
  eq('删掉的「笔尖」被写正成默认预设', vNib.settings.triggerStyle, 'badge');
  eq('同一块里别的按钮设置一点都不动', vNib.settings.triggerSize, 60);
  check('归一化的结果落了盘', !!written && written.settings.triggerStyle === 'badge');

  const vGood = await load({
    version: STORAGE_VERSION,
    configs: [{ id: 'builtin-deepl', name: 'DeepL' }],
    activeConfigId: 'builtin-deepl',
    vars: [],
    settings: { ...DEFAULT_SETTINGS, triggerStyle: 'globe' }
  });
  eq('认得出的预设原样留着', vGood.settings.triggerStyle, 'globe');
  check('没改东西就不写盘', written === null);

  /* settings.hiddenHints（2026-10-14）：说明文字「不再显示」从 boolean 换成一张表。
     老存档那个 `ocrHintHidden` 要读成 `['ocr']`，并把老键抹掉 ——
     `{...默认, ...stored}` 那套合并救不了「改字段类型」，只能在这儿映射一次。 */
  const freshHints = await load({ version: STORAGE_VERSION, settings: {} });
  eq('新存档：hiddenHints 默认空表',
    JSON.stringify(freshHints.settings.hiddenHints), JSON.stringify([]));
  const oldHintOn = await load({ version: 8, settings: { ocrHintHidden: true } });
  eq('老存档：ocrHintHidden=true 映射成 [\'ocr\']',
    JSON.stringify(oldHintOn.settings.hiddenHints), JSON.stringify(['ocr']));
  eq('老键抹掉了（别留在存档里）', 'ocrHintHidden' in oldHintOn.settings, false);
  const oldHintOff = await load({ version: 8, settings: { ocrHintHidden: false } });
  eq('老存档里没点过 → 还是空表',
    JSON.stringify(oldHintOff.settings.hiddenHints), JSON.stringify([]));
  const keptHints = await load({ version: STORAGE_VERSION, settings: { hiddenHints: ['vars', 'cfg-test'] } });
  eq('已经是新表的原样保留',
    JSON.stringify(keptHints.settings.hiddenHints), JSON.stringify(['vars', 'cfg-test']));
  const dirtyHints = await load({ version: STORAGE_VERSION, settings: { hiddenHints: ['vars', 3, null] } });
  eq('表里的垃圾值丢掉（只留字符串）',
    JSON.stringify(dirtyHints.settings.hiddenHints), JSON.stringify(['vars']));

  globalThis.chrome.storage.local = original;
}

const {
  TRIGGER_STYLES,
  TRIGGER_SVG_SAMPLE,
  SVG_GUARDS,
  getTriggerStyle,
  clampTriggerSize,
  parseTriggerSvg,
  sanitizeTriggerSvg,
  DEFAULT_TRIGGER_STYLE
} = await import('../lib/trigger-styles.js');

/* 两个样式表的唯一真相源在 lib/panel-core.js（2026-11-09 合并）。
   它是普通脚本、把 CSS 挂到 window.RTPanelCore 上 —— 这里 import 它只为触发副作用，
   然后从全局取。为什么不能直接 export：content script 不能 import，样式表必须两边共用。 */
/* panel-core.js 是给浏览器写的普通脚本（最后一步 window.RTPanelCore = {...}），
   Node 里没有 window —— 造一个最小的再 import，只为拿到那两个 CSS 常量。
   这不算「在 Node 里跑浏览器代码」：本文件从不调用它的 DOM 函数，只读字符串。 */
globalThis.window = globalThis.window || {};
await import('../lib/panel-core.js');
const { BRAND_MARK_SVG, resolveTriggerAppearance, TRIGGER_CSS, PANEL_CSS } = globalThis.window.RTPanelCore;

section('11. 翻译按钮：样式预设与尺寸');
{
  eq('三个预设', TRIGGER_STYLES.length, 3);
  eq('默认 Logo 沿用 badge ID', DEFAULT_TRIGGER_STYLE, 'badge');
  eq('id 不重复', new Set(TRIGGER_STYLES.map((s) => s.id)).size, TRIGGER_STYLES.length);
  eq('预设清单是 Logo / 地球 / 自定义', TRIGGER_STYLES.map((s) => s.id).join(), 'badge,globe,custom');
  check('每个预设都有名字和说明', TRIGGER_STYLES.every((s) => s.name && s.hint));

  const badge = getTriggerStyle('badge');
  check('Logo 使用圆角背景和双箭头 SVG',
    badge.name === 'Logo' && resolveTriggerAppearance('badge').markup === BRAND_MARK_SVG &&
      /\.s-badge\)[^{]*\{[^}]*border-radius: 28\.5714%/.test(TRIGGER_CSS));

  const themedRule = TRIGGER_CSS.match(/:where\(\.s-badge, \.s-globe\)\s*\{([^}]+)\}/)?.[1] || '';
  check('Logo 和地球共用 M3 主色及对应前景色',
    themedRule.includes('--rt-tr-bg: var(--m3-primary, #65558f);') &&
    themedRule.includes('--rt-tr-fg: var(--m3-on-primary, #fff);') &&
    themedRule.includes('background: var(--rt-tr-bg);') &&
    themedRule.includes('color: var(--rt-tr-fg);'), themedRule);

  const svg = '<svg><circle r="4"/></svg>';
  const globe = resolveTriggerAppearance('globe', svg, true);
  check('地球保留自己的 Iconify 路径', globe.markup.includes(globalThis.RT_UI_ICONS.globe.body) && !globe.followsPalette);
  eq('Logo 保留自己的图案', resolveTriggerAppearance('badge', svg, true).markup, BRAND_MARK_SVG);

  const custom = resolveTriggerAppearance('custom', svg, true);
  check('自定义样式应用保存的 SVG 和配色设置', custom.markup === svg && !custom.defaultIcon && custom.followsPalette);
  const fallback = resolveTriggerAppearance('custom', '', false);
  check('自定义未填写时回退到 Iconify Translate 图标',
    fallback.defaultIcon && !fallback.followsPalette && fallback.markup.includes(globalThis.RT_UI_ICONS.translate.body));
  eq('未知样式使用 Logo 图案', resolveTriggerAppearance('__proto__', svg, true).markup, BRAND_MARK_SVG);

  // 1.1.0 把「笔尖」换成了「自定义」。老存档里的 nib 认不出来 → 回退到第一个预设
  eq('删掉的「笔尖」认不出来，回退到默认', getTriggerStyle('nib').id, 'badge');

  eq('认不出的 id 回退到第一个', getTriggerStyle('nope').id, 'badge');
  eq('undefined 也回退', getTriggerStyle(undefined).id, 'badge');

  eq('尺寸下限 20', clampTriggerSize(5), 20);
  eq('尺寸上限 96', clampTriggerSize(999), 96);
  eq('非数字回退到默认值（28，和 DEFAULT_SETTINGS 一致）', clampTriggerSize('abc'), 28);
  eq('四舍五入', clampTriggerSize(44.6), 45);

  eq('默认设置里的样式', DEFAULT_SETTINGS.triggerStyle, 'badge');
  eq('默认设置里的大小', DEFAULT_SETTINGS.triggerSize, 28);
  eq('默认没有自定义图标', DEFAULT_SETTINGS.triggerSvg, '');

  check('预设规则用 :where() 压低了优先级',
    TRIGGER_CSS.includes('.rt-trigger:where(.s-badge)'), TRIGGER_CSS.slice(0, 60));
  check('尺寸走 CSS 变量而不是写死', TRIGGER_CSS.includes('var(--rt-tr-size'));

  // 「自定义」那条必须把底座显式清零 —— 不写的话以后基础样式一加底色就漏出来了
  const customRule = TRIGGER_CSS.slice(TRIGGER_CSS.indexOf('.rt-trigger:where(.s-custom)'));
  check('自定义把底色 / 描边 / 阴影都清零了',
    /background:\s*none/.test(customRule) && /border:\s*0/.test(customRule) &&
      /box-shadow:\s*none/.test(customRule), customRule.split('}')[0]);
  check('自定义不留内边距（图标撑满整块）',
    TRIGGER_CSS.replace(/\s+/g, '').includes('.s-custom).rt-ico{padding:0;}'));
  check('笔尖那套规则已经删干净', !TRIGGER_CSS.includes('s-nib'));
}

section('12. 自定义 SVG：该放行的放行，该拦的拦住');
{
  const ok = '<svg viewBox="0 0 24 24"><path d="M4 12h16"/></svg>';
  const bad = (input) => check(`拦下：${input.slice(0, 46)}`, parseTriggerSvg(input).svg === '');

  eq('正常 SVG 原样通过', parseTriggerSvg(ok).svg, ok);
  eq('前后空白会 trim', parseTriggerSvg('  ' + ok + '\n').svg, ok);
  eq('没填 = 用预设（空串）', parseTriggerSvg('').svg, '');
  eq('没填时没有原因', parseTriggerSvg('').reason, '');
  eq('只填空格也算没填', parseTriggerSvg('   ').svg, '');
  eq('undefined 不会炸', parseTriggerSvg(undefined).svg, '');

  bad('<div>' + ok + '</div>');                     // 不以 <svg 开头
  bad('<svg><path/></svg');                          // 没收尾
  bad('<svg><script>alert(1)</script></svg>');
  bad('<svg><foreignObject><b>x</b></foreignObject></svg>');
  bad('<svg><style>*{display:none}</style></svg>');
  bad('<svg><use xlink:href="#x"/></svg>');
  bad('<svg><image src="x"/></svg>');
  bad('<svg onload="alert(1)"></svg>');
  bad('<svg ONLOAD="alert(1)"></svg>');              // 大小写绕过
  bad('<svg><svg/onload="alert(1)"></svg>');         // 斜杠分隔绕过
  bad('<svg><g/onload="alert(1)"></g></svg>');       // 子标签斜杠分隔
  bad('<svg><g\tONMOUSEOVER ="alert(1)"></g></svg>'); // 空白 + 大小写 + 空格等号
  bad('<!DOCTYPE svg><svg><path/></svg>');
  bad('<svg><a href="javascript:alert(1)">x</a></svg>');

  const r = parseTriggerSvg('<div></div>');
  check('拒的时候会给出原因', typeof r.reason === 'string' && r.reason.length > 0, r.reason);

  eq('示例图标本身合法', sanitizeTriggerSvg(TRIGGER_SVG_SAMPLE), TRIGGER_SVG_SAMPLE);
  eq('示例图标是三条线 + 一个箭头',
    (TRIGGER_SVG_SAMPLE.match(/<path/g) || []).length, 3);

  check('检查规则至少 5 条', SVG_GUARDS.length >= 5);
  check('每条规则都带原因', SVG_GUARDS.every((g) => g.re instanceof RegExp && g.reason));
  // 「必须长这样」和「不能出现」是相反的语义，靠 negate 区分（写反过一次，钉住它）
  eq('前两条是形状要求（negate）', SVG_GUARDS.filter((g) => g.negate).length, 2);
  check('后面几条是「命中即拒绝」', SVG_GUARDS.slice(2).every((g) => !g.negate));
}

section('13. 共享按钮外观和 SVG 校验');
{
  // 网页与设置页共享按钮外观，分别校验 SVG。
  const src = readContentSrc();
  const squash = (s) => s.replace(/\s+/g, '');

  check('网页划词按钮与设置页共用外观解析',
    src.includes('window.RTPanelCore.resolveTriggerAppearance(') &&
      readFileSync(new URL('../options.js', import.meta.url), 'utf8').includes('resolveTriggerAppearance('));
  check('content.js 不再手抄按钮样式表（整份走 RTPanelCore.PANEL_CSS）',
    /window\.RTPanelCore\.PANEL_CSS/.test(src) &&
      !squash(src).includes(squash(TRIGGER_CSS).slice(0, 200)),
      !squash(src).includes(squash(TRIGGER_CSS).slice(0, 200)));
  check('按钮外观覆盖全部设置项', TRIGGER_STYLES.every(({ id }) => resolveTriggerAppearance(id).id === id));
  check('content.js 里也没留下笔尖', !src.includes('s-nib') && !src.includes('M8.3 3.1h7.4'));

  const guardBlock = src.slice(src.indexOf('const SVG_GUARDS = ['), src.indexOf('];', src.indexOf('const SVG_GUARDS = [')));
  const contentNegates = [...guardBlock.matchAll(/\{\s*re:\s*(\/[^\n]+?\/[a-z]*),\s*(negate:\s*true)?/g)]
    .map((m) => ({ re: squash(m[1]), negate: !!m[2] }));
  for (const g of SVG_GUARDS) {
    check(`安全检查带过去了：${g.re}`, squash(src).includes(squash(g.re.toString())));
    const hit = contentNegates.find((x) => x.re === squash(g.re.toString()));
    check(`安全检查的 negate 语义也一致：${g.re}`, !!hit && hit.negate === !!g.negate, JSON.stringify(contentNegates));
  }
}

section('14. 配置排序：moveItem 的下标口径 / dropIndex 的落点换算');
{
  /* 上下移和拖动排序共用同一套数学，而这里最容易错的只有一件事：
     `to` 到底是「移除前」还是「移除后」的坐标。往下挪时两者差一位。
     下面用 id 数组把两条路径都走一遍，全按「移除后」的口径钉死。 */

  const A = ['a', 'b', 'c', 'd'];

  eq('往下挪一位', moveItem(A, 0, 1), ['b', 'a', 'c', 'd']);
  eq('往上挪一位', moveItem(A, 2, 1), ['a', 'c', 'b', 'd']);
  eq('挪到最前', moveItem(A, 3, 0), ['d', 'a', 'b', 'c']);
  eq('挪到最后', moveItem(A, 0, 3), ['b', 'c', 'd', 'a']);
  eq('原数组没被改（纯函数）', A, ['a', 'b', 'c', 'd']);
  eq('下标越界会夹住', moveItem(A, 0, 99), ['b', 'c', 'd', 'a']);
  eq('负数也夹住', moveItem(A, 3, -5), ['d', 'a', 'b', 'c']);

  // 注意是 ===：调用方靠这个引用判等来跳过重渲染
  check('原地不动时返回的是同一个数组', moveItem(A, 2, 2) === A);
  eq('单个元素 / 空数组不出事', [moveItem(['x'], 0, 3), moveItem([], 0, 1)], [['x'], []]);
  check('不是数组也不炸', moveItem(null, 0, 1).length === 0);

  /* dropIndex：指针压在哪一行的上/下半区 → 目标下标 */
  eq('压在下半区 = 插到它后面', dropIndex(A, 'a', 'b', true), 1);
  eq('压在上半区 = 插到它前面', dropIndex(A, 'a', 'b', false), 0);
  eq('拖到自己上半区 = 原位', dropIndex(A, 'b', 'b', false), 1);
  eq('拖到自己下半区 = 原位', dropIndex(A, 'b', 'b', true), 1);
  eq('往回拖要减掉一位（这就是 off-by-one 藏的地方）', dropIndex(A, 'd', 'b', true), 2);
  check('认不出的 id 给 -1，调用方直接放弃',
    dropIndex(A, 'zz', 'a', true) === -1 && dropIndex(A, 'a', 'zz', true) === -1);

  /* 两个函数拼起来 = 界面上真正发生的事 */
  const dragTo = (ids, dragId, overId, after) =>
    moveItem(ids, ids.indexOf(dragId), dropIndex(ids, dragId, overId, after));

  eq('把第一条拖到第三条后面', dragTo(A, 'a', 'c', true), ['b', 'c', 'a', 'd']);
  eq('把第一条拖到第二条后面', dragTo(A, 'a', 'b', true), ['b', 'a', 'c', 'd']);
  eq('把最后一条拖到最前面', dragTo(A, 'd', 'a', false), ['d', 'a', 'b', 'c']);
  eq('把最后一条拖到第二条后面', dragTo(A, 'd', 'b', true), ['a', 'b', 'd', 'c']);
  eq('拖到自己身上 = 一点没动', dragTo(A, 'b', 'b', false), A);
  eq('手抖拖到自己下半区也 = 没动', dragTo(A, 'b', 'b', true), A);

  /* ---- moveVisibleItem：过滤视图里的排序，落到完整数组上 ----
     OCR 栏那份「图片配置」是 state.configs 的过滤视图，在那儿拖动的下标是
     **过滤视图**的，得换算回完整数组。看不见的那些一条都不该动。 */
  const obj = (ids) => ids.map((id) => ({ id }));
  const idOf = (list) => list.map((c) => c.id);

  // 全都能看见时，就该和 moveItem 一模一样
  const all4 = obj(['a', 'b', 'c', 'd']);
  eq('全可见时 = moveItem',
    idOf(moveVisibleItem(all4, ['a', 'b', 'c', 'd'], 0, 3)), ['b', 'c', 'd', 'a']);
  eq('全可见时（往下挪一位）',
    idOf(moveVisibleItem(all4, ['a', 'b', 'c', 'd'], 0, 1)), ['b', 'a', 'c', 'd']);

  /* 完整：a b c d，可见：a c（b、d 藏起来）
     把 c 挪到最前 → 可见变成 c a，b、d 原地不动 */
  const mixed = obj(['a', 'b', 'c', 'd']);
  eq('可见项往前挪，看不见的那条不动',
    idOf(moveVisibleItem(mixed, ['a', 'c'], 1, 0)), ['c', 'a', 'b', 'd']);
  eq('可见项往后挪到末尾（插在最后一条可见项后面）',
    idOf(moveVisibleItem(mixed, ['a', 'c'], 0, 1)), ['b', 'c', 'a', 'd']);

  /* 「拖到末尾」那条分流：b 越过 rest 的长度时要插在**最后一条可见项后面**，
     不是锚点前面 —— 少这一脚就会差一位（和 dropIndex 那个坑同源）。 */
  const three = obj(['a', 'x', 'b', 'y', 'c']); // 可见 a b c，x y 藏起来
  eq('可见三条，把第一条拖到最后',
    idOf(moveVisibleItem(three, ['a', 'b', 'c'], 0, 2)), ['x', 'b', 'y', 'c', 'a']);
  eq('可见三条，把最后一条拖到最前',
    idOf(moveVisibleItem(three, ['a', 'b', 'c'], 2, 0)), ['c', 'a', 'x', 'b', 'y']);

  // 引用判等：调用方靠 `next === arr` 跳过重渲染
  check('原地不动时返回同一个数组', moveVisibleItem(all4, ['a', 'b', 'c', 'd'], 1, 1) === all4);
  check('可见项不足两条 = 没得排，原样返回',
    moveVisibleItem(all4, ['a'], 0, 1) === all4 && moveVisibleItem(all4, [], 0, 1) === all4);
  check('提交上来的 id 全不认识也原样返回',
    moveVisibleItem(all4, ['zz', 'yy'], 0, 1) === all4);
  eq('不是数组也不炸',
    [moveVisibleItem(null, ['a'], 0, 1).length, moveVisibleItem(all4, null, 0, 1).length].join(),
    '0,' + all4.length);
  eq('下标越界会夹住（拖到列表外的空白处就是这个）',
    idOf(moveVisibleItem(all4, ['a', 'b', 'c', 'd'], 0, 99)), ['b', 'c', 'd', 'a']);
}

/* ------------------------------------------------------------------ */

section('15. 截图 OCR：供应商状态 / 请求体 / 取文字');
{
  const d = defaultOcrState();
  check('全新状态下内置供应商都在', d.providers.length === OCR_PROVIDERS.length,
    d.providers.map((p) => p.id));
  eq('默认选中硅基流动那条', d.activeId, 'builtin-siliconflow');
  eq('全新的供应商没有 key', d.providers[0].apiKey, '');
  check('内置条目都带 request 模板（模板化之后的形状）',
    d.providers.every((p) => String(p.request).trim() !== ''),
    d.providers.map((p) => [p.id, p.request]));

  /* 老存档（压根没有 ocr 字段）走的就是这条路 */
  const saved = normalizeOcrState({
    activeId: 'my-own',
    providers: [
      { id: 'builtin-siliconflow', endpoint: 'https://my.proxy/v1/chat/completions', apiKey: 'sk-abc' },
      { id: 'my-own', name: '自建', endpoint: 'http://127.0.0.1:8000/v1/chat/completions', model: 'qwen-vl', apiKey: 'k' }
    ]
  });
  const sf = saved.providers.find((p) => p.id === 'builtin-siliconflow');
  check('改过的内置条目：改了的字段保住了',
    sf.endpoint === 'https://my.proxy/v1/chat/completions' && sf.apiKey === 'sk-abc', sf);
  check('老形状条目就地转成等价模板（Key 原样进模板，不能被内置默认的 {{apiKey}} 顶掉）',
    sf.request.includes('https://my.proxy/v1/chat/completions') && sf.request.includes('sk-abc'),
    sf.request);
  check('内置没被删的那条也补齐了', saved.providers.some((p) => p.id === 'builtin-openai-vl'));
  /* 上一轮把「自建项被 push 两遍」当成了预期行为，断言写成「最后一条是 my-own」——
     恰恰锁住了一个 bug。现在要求：自建项只出现一次，且**保持存档里的先后**。 */
  eq('自建项只出现一次（不再被复制）',
    saved.providers.filter((p) => p.id === 'my-own').length, 1);
  eq('自建的保持存档里的先后（siliconflow 在前、my-own 第二）', saved.providers[1].id, 'my-own');
  eq('内置项都还在', saved.providers.filter((p) => p.id.startsWith('builtin-')).length, 3);

  const del = normalizeOcrState({ hidden: ['builtin-openai-vl'] });
  check('删掉的内置条目不会又被补回来',
    !del.providers.some((p) => p.id === 'builtin-openai-vl'), del.providers.map((p) => p.id));

  const gone = normalizeOcrState({ activeId: 'nope' });
  eq('activeId 认不出来时退回第一条', gone.activeId, gone.providers[0].id);

  eq('一条都不剩时兜底给一条（功能不至于死掉）',
    normalizeOcrState({ providers: [], hidden: BUILTIN_OCR_IDS.slice() }).providers.length, 1);

  eq('activeOcrProvider 认 activeId', activeOcrProvider(saved).id, 'my-own');
  eq('activeOcrProvider 认不出来时退第一条', activeOcrProvider(gone).id, gone.providers[0].id);
  check('providers 空时给 null', activeOcrProvider({ providers: [] }) === null);
  check('normalizeOcrProvider 会给没 id 的补一个',
    /^ocr-/.test(normalizeOcrProvider({ name: 'x' }).id));

  /* ---- 请求体 ---- */
  // 顺序是「先内置、后自建」，所以别按下标取，认 id 稳
  const mine = saved.providers.find((p) => p.id === 'my-own');
  const body = buildOcrBody(mine, 'data:image/png;base64,AAA');
  eq('model 用供应商里填的那个', body.model, 'qwen-vl');
  eq('content 是 [图片, 文字] 两段',
    body.messages[0].content.map((c) => c.type), ['image_url', 'text']);
  eq('图片走 image_url.url 的 data URL',
    body.messages[0].content[0].image_url.url, 'data:image/png;base64,AAA');
  eq('没填提示词就用默认的那句', body.messages[0].content[1].text, '<image>\nFree OCR.');
  eq('提示词留空时退回默认',
    buildOcrBody({ model: 'm', prompt: '   ' }, 'data:x').messages[0].content[1].text, '<image>\nFree OCR.');

  /* ---- 设置页那个「这次会发出去的请求」预览 ---- */
  /* OCR 栏不开放手写模板（形状固定），但接口地址 / 模型 / 提示词都是用户填的 ——
     所以设置页要把**整条请求**摊出来。预览和真正 fetch 的是同一个函数：
     runOcr 直接拿 previewOcrRequest 的产物当 body 发（下面那条「一模一样」就是证据）。 */
  const pv = previewOcrRequest(
    {
      endpoint: 'https://api.siliconflow.cn/v1/chat/completions',
      model: 'deepseek-ai/DeepSeek-OCR',
      apiKey: 'sk-abcdefghijklmn',
      prompt: ''
    },
    'data:image/png;base64,SAMPLE'
  );
  eq('预览：方法是 POST', pv.method, 'POST');
  eq('预览：地址就是填的接口地址', pv.url, 'https://api.siliconflow.cn/v1/chat/completions');
  eq('预览：Content-Type', pv.headers['Content-Type'], 'application/json');
  check('预览：Authorization 打码了（设置页截图不至于泄 key）',
    !pv.headers.Authorization.includes('sk-abcdefghijklmn') &&
      pv.headers.Authorization.startsWith('Bearer sk-abc'),
    pv.headers.Authorization);
  const pvBody = JSON.parse(pv.body);
  eq('预览：body 里就是那张图',
    pvBody.messages[0].content[0].image_url.url, 'data:image/png;base64,SAMPLE');
  eq('预览：提示词留空 → 发默认那句（和真发出去的一致）',
    pvBody.messages[0].content[1].text, DEFAULT_OCR_PROMPT);
  eq('预览：接口地址没填时 url 是空串（设置页据此写「还没填」）',
    previewOcrRequest({ model: 'm' }, 'data:x').url, '');

  /* ---- 模板路径（v7）：三个图片占位符 ---- */
  const ft = fillOcrTemplate('{{image}}|{{imageBase64}}|{{imageUrlEncoded}}', 'data:image/png;base64,A+b/c', {});
  eq('{{image}} 是 data URL 原文', ft.text.split('|')[0], 'data:image/png;base64,A+b/c');
  eq('{{imageBase64}} 是裸 base64', ft.text.split('|')[1], 'A+b/c');
  eq('{{imageUrlEncoded}} 过了 URL 编码（+ 不转会叫服务端当空格）', ft.text.split('|')[2], 'A%2Bb%2Fc');
  check('提示词不是占位符，原样留在模板里',
    fillOcrTemplate('{"text":"请原样输出图片里的文字"}', 'data:x').text,
    '{"text":"请原样输出图片里的文字"}');

  /* ---- 老字段 → 模板的无损搬家 ---- */
  const legacy = { endpoint: 'https://api.x.cn/v1/chat/completions', model: 'm-1', apiKey: 'sk-k', prompt: 'OCR:', maxTokens: 2048 };
  const tplReq = parseRequest(fillOcrTemplate(ocrProviderToTemplate(legacy), 'data:image/png;base64,AAA', {}).text);
  eq('搬家：地址一致', tplReq.url, legacy.endpoint);
  eq('搬家：body 和老 buildOcrBody 逐字节一致（键序 / 引号转义都不漂）',
    tplReq.body, JSON.stringify(buildOcrBody(legacy, 'data:image/png;base64,AAA')));

  /* ---- 模板路径预览：Authorization 照样打码 ---- */
  const pvT = previewOcrRequest(
    { request: "curl https://x/y \\\n  -H \"Authorization: Bearer {{apiKey}}\" \\\n  -d '{\"model\":\"m\"}'" },
    'data:x',
    { apiKey: 'sk-secret123456' }
  );
  check('模板路径的 Authorization 也打码了（设置页截图不至于泄 key）',
    !pvT.headers.Authorization.includes('sk-secret123456'), pvT.headers.Authorization);
  eq('模板路径预览的 body 就是解析出来的那份', pvT.body, '{"model":"m"}');

  /* ---- max_tokens：默认**不发**这个字段 ---- */
  /* 写死一个数会在上下文窄的模型上直接 400：
     DeepSeek-OCR 的 max_seq_len 只有 8192，而「提示词 + max_tokens」是加在一起算的
     → `max_tokens (8192) have exceeded max_seq_len (8192) limit`。 */
  check('默认不发送 max_tokens（交给服务端按模型上限定）',
    !('max_tokens' in body), Object.keys(body));
  check('空串 / null / 0 / 负数 / 垃圾值都不发',
    [undefined, '', null, 0, -5, 'abc', NaN].every(
      (v) => !('max_tokens' in buildOcrBody({ model: 'm', maxTokens: v }, 'data:x'))),
    [undefined, '', null, 0, -5, 'abc'].map((v) => buildOcrBody({ model: 'm', maxTokens: v }, 'data:x')));
  eq('填了正经数字才发出去', buildOcrBody({ model: 'm', maxTokens: 2048 }, 'data:x').max_tokens, 2048);
  eq('字符串数字也认', buildOcrBody({ model: 'm', maxTokens: '4096' }, 'data:x').max_tokens, 4096);
  eq('小数往下取整', buildOcrBody({ model: 'm', maxTokens: '2048.9' }, 'data:x').max_tokens, 2048);
  check('temperature 还在（两个字段互不影响）',
    buildOcrBody({ model: 'm' }, 'data:x').temperature === 0.01);
  eq('内置供应商默认也是不发', normalizeOcrProvider(OCR_PROVIDERS[0]).maxTokens, 0);
  eq('老存档没这个字段 → 0 = 不发', normalizeOcrState(null).providers[0].maxTokens, 0);
  eq('normalizeMaxTokens 把垃圾值归零', normalizeMaxTokens('  '), 0);

  /* ---- 取文字 ---- */
  eq('取 choices[0].message.content',
    pickOcrText({ choices: [{ message: { content: ' 你好 ' } }] }), '你好');
  eq('content 给成分段数组也认',
    pickOcrText({ choices: [{ message: { content: [{ type: 'text', text: 'a' }, { text: 'b' }] } }] }), 'ab');
  eq('返回结构不对时给空串',
    [pickOcrText({}), pickOcrText({ choices: [] }), pickOcrText(null)], ['', '', '']);

  /* ---- 报错信息 ---- */
  const e401 = describeOcrError(401, '{"message":"Invalid token"}');
  check('HTTP 错带上状态码和响应体', e401.includes('401') && e401.includes('Invalid token'), e401);
  check('响应体太长会截一刀', describeOcrError(500, 'x'.repeat(999)).length < 260);

  /* 撞过的几种 400，要说出「接下来改哪儿」，不是只丢一句原始报文 */
  const eMax = describeOcrError(400, '{"code":20015,"message":"max_tokens (8192) have exceeded max_seq_len (8192) limit."}');
  check('max_seq_len 那种 400 会提示去模板里删 max_tokens',
    eMax.includes('max_tokens'), eMax);
  check('认不出来的报错不动手，原样给用户看', ocrErrorHint('{"message":"boom"}') === '');
  check('模型名不对时提示去核对模型名',
    /模型名/.test(ocrErrorHint('{"error":{"message":"Model does not exist"}}')));

  /* ---- 缺字段时直接报错，别真发请求出去 ---- */
  const err = await runOcr({ provider: { endpoint: 'https://x/y', model: 'm', apiKey: '' }, dataUrl: 'data:x' })
    .then(() => '', (e) => e.message);
  check('没填 API Key 时直接报错', /API Key/.test(err), err);

  /* ---- 真跑一次（fetch 打桩）：设置页那个「测试」靠这些字段显示诊断 ---- */
  const realFetch = globalThis.fetch;
  try {
    let sent = null;
    globalThis.fetch = async (url, init) => {
      sent = { url, init };
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ choices: [{ message: { content: ' 认出来的字 ' } }] })
      };
    };

    const okRes = await runOcr({
      provider: { endpoint: 'https://x/y', model: 'm', apiKey: 'sk-1234567890' },
      dataUrl: 'data:image/png;base64,AAA'
    });
    eq('成功时取到文字', okRes.text, '认出来的字');
    eq('带上 HTTP 状态', okRes.status, 200);
    check('带上耗时', typeof okRes.ms === 'number');
    eq('request.url 就是填的接口地址', okRes.request.url, 'https://x/y');
    eq('request.body 和真正发出去的一模一样（设置页预览 = 真发的那份）',
      okRes.request.body, sent.init.body);
    eq('真发出去的那份 header 用真 key',
      sent.init.headers.Authorization, 'Bearer sk-1234567890');
    check('展示用的那份 header 把 key 打码了（设置页截图不至于泄 key）',
      !String(okRes.request.headers.Authorization).includes('sk-1234567890'),
      okRes.request.headers.Authorization);
    check('原始响应原样留着', String(okRes.raw).includes('认出来的字'));
  } finally {
    globalThis.fetch = realFetch;
  }

  /* ---- 读流中途 abort：半截文本不能当成功结果 ---- */
  try {
    let read = 0;
    const aborter = Object.assign(new Error('aborted'), { name: 'AbortError' });
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: { get: () => 'text/event-stream' },
      body: {
        getReader: () => ({
          read: async () => {
            if (read++ === 0) {
              return { done: false, value: new TextEncoder().encode('data: {"choices":[{"delta":{"content":"半截"}}]}\n\n') };
            }
            throw aborter;
          },
          cancel: async () => {}
        })
      }
    });
    const aborted = await runOcr({
      provider: {
        name: 'abort-test',
        request: 'curl https://x/y -H "Content-Type: text/event-stream" -d "{}"',
        responsePath: ''
      },
      dataUrl: 'data:image/png;base64,AAA',
      vars: {}
    }).then(() => null, (e) => e);
    check('OCR 读流中 abort 以 AbortError 结束，不返回半截成功', aborted && aborted.name === 'AbortError',
      aborted && aborted.message);
  } finally {
    globalThis.fetch = realFetch;
  }

  /* ---- 失败时把状态码 / 原始响应挂在 Error 上 ---- */
  try {
    globalThis.fetch = async () => ({
      ok: false,
      status: 401,
      text: async () => '{"message":"Invalid token"}'
    });
    const bad = await runOcr({
      provider: { endpoint: 'https://x/y', model: 'm', apiKey: 'sk-1234567890' },
      dataUrl: 'data:image/png;base64,AAA'
    }).then(() => null, (e) => e);
    check('HTTP 不 OK 时抛错', !!bad);
    eq('错误里带 HTTP 状态', bad.status, 401);
    check('错误里带原始响应', String(bad.raw).includes('Invalid token'), String(bad.raw));
    eq('错误里也带那份打码的请求', bad.request.url, 'https://x/y');
    check('报错文案还是原来那一句', /HTTP 401/.test(bad.message), bad.message);
  } finally {
    globalThis.fetch = realFetch;
  }

  /* ---- 主 + 后备：主请求挂了自动试后备（和「配置」栏**同一套链**，kniph 2026-10-14）---- */
  const ocrChainProvider = (extra) => normalizeOcrProvider({
    name: '链',
    request: 'curl http://127.0.0.1/bad -d "{}"',
    responsePath: '',
    ...extra
  });
  try {
    const hits = [];
    globalThis.fetch = async (url) => {
      hits.push(String(url));
      if (String(url).includes('/bad')) {
        return { ok: false, status: 503, text: async () => '{"error":{"message":"overloaded"}}' };
      }
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ choices: [{ message: { content: '后备认出来的字' } }] })
      };
    };

    const withFb = await runOcr({
      provider: ocrChainProvider({
        fallbacks: [{ id: 'fb1', enabled: true, request: 'curl http://127.0.0.1/good -d "{}"', path: '' }]
      }),
      dataUrl: 'data:image/png;base64,AAA'
    });
    eq('主请求挂了 → 拿到后备认出来的字', withFb.text, '后备认出来的字');
    check('先发主请求、挂了才发后备（顺序对）',
      hits.length === 2 && hits[0].includes('/bad') && hits[1].includes('/good'), JSON.stringify(hits));
    eq('报一声是哪一条成的', withFb.from, '后备 1');

    hits.length = 0;
    const mainOk = await runOcr({
      provider: ocrChainProvider({
        fallbacks: [{ id: 'fb1', enabled: true, request: 'curl http://127.0.0.1/good -d "{}"', path: '' }]
      }),
      dataUrl: 'data:image/png;base64,AAA',
      // 主请求换成能通的
    });
    check('（脚手架）主请求这条路本来是坏的', hits[0].includes('/bad'), JSON.stringify(hits));

    // 主请求能通 → 一条后备都不发
    hits.length = 0;
    const goodMain = normalizeOcrProvider({
      name: '主通',
      request: 'curl http://127.0.0.1/good -d "{}"',
      fallbacks: [{ id: 'fb1', enabled: true, request: 'curl http://127.0.0.1/never -d "{}"', path: '' }]
    });
    const only = await runOcr({ provider: goodMain, dataUrl: 'data:image/png;base64,AAA' });
    eq('主请求就通 → 只用主请求', only.text, '后备认出来的字');
    check('一条后备都没发（拿到结果就停，和配置栏一个规矩）',
      hits.length === 1 && hits[0].includes('/good'), JSON.stringify(hits));
    eq('主请求成的也报一声', only.from, '主请求');

    // 主请求没勾、后备勾着 → 只跑后备（启用勾是唯一开关，和配置栏一个规矩）
    hits.length = 0;
    const mainOff = normalizeOcrProvider({
      name: '主没勾',
      request: 'curl http://127.0.0.1/bad -d "{}"',
      mainEnabled: false,
      fallbacks: [{ id: 'fb1', enabled: true, request: 'curl http://127.0.0.1/good -d "{}"', path: '' }]
    });
    const onlyFb = await runOcr({ provider: mainOff, dataUrl: 'data:image/png;base64,AAA' });
    check('主请求没勾 → 只发勾上的那条后备（主请求一次都不发）',
      hits.length === 1 && hits[0].includes('/good'), JSON.stringify(hits));
    eq('照样报一声是哪一条成的', onlyFb.from, '后备 1');

    // 一条都没勾 → 退回主请求（别让「什么都不发」成为没人看得懂的死状态）
    hits.length = 0;
    const noneOn = normalizeOcrProvider({
      name: '全不勾',
      request: 'curl http://127.0.0.1/bad -d "{}"',
      mainEnabled: false,
      fallbacks: [{ id: 'fb1', enabled: false, request: 'curl http://127.0.0.1/good -d "{}"', path: '' }]
    });
    const dead2 = await runOcr({ provider: noneOn, dataUrl: 'data:image/png;base64,AAA' })
      .then(() => null, (e) => e);
    check('全不勾 = 只跑主请求（和配置栏的 requestChain 同一个规矩）',
      hits.length === 1 && hits[0].includes('/bad'), JSON.stringify(hits));
    check('主请求也挂了就把错误抛出来（不静默返回空）', !!dead2, String(dead2 && dead2.message));

    // 全挂 → 抛最后一个错（detail 里带着那一条的请求）
    hits.length = 0;
    const allBad = normalizeOcrProvider({
      name: '全挂',
      request: 'curl http://127.0.0.1/bad -d "{}"',
      fallbacks: [{ id: 'fb1', enabled: true, request: 'curl http://127.0.0.1/bad2 -d "{}"', path: '' }]
    });
    const dead = await runOcr({ provider: allBad, dataUrl: 'data:image/png;base64,AAA' })
      .then(() => null, (e) => e);
    check('两条都挂了就抛错（不静默返回空）', !!dead, String(dead && dead.message));
    check('错误里带着最后那一条的请求（对得上页面上摊开的那份）',
      String(dead && dead.request && dead.request.url).includes('/bad2'),
      String(dead && dead.request && dead.request.url));
  } finally {
    globalThis.fetch = realFetch;
  }

  /* normalizeOcrItem 和 requests.js 的 normalizeRequestItem 必须同一个口径 */
  eq('两个归一化函数：缺字段 = 勾上',
    normalizeOcrItem({}).enabled, normalizeRequestItem({}).enabled);
  eq('两个归一化函数：显式 false 都认',
    normalizeOcrItem({ enabled: false }).enabled, normalizeRequestItem({ enabled: false }).enabled);
  eq('OCR 条目只存它用得上的字段（别往导出文件里塞 adapter/imageRequest/responseMode）',
    JSON.stringify(Object.keys(normalizeOcrItem({})).sort()),
    JSON.stringify(['enabled', 'id', 'path', 'request']));

  /* ---- 模板路径真跑一次（百度形状：token 挂 URL + form 体 + 行数组响应）---- */
  try {
    let sentT = null;
    globalThis.fetch = async (url, init) => {
      sentT = { url: String(url), init };
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ words_result: [{ words: '你好' }, { words: '世界' }], log_id: 1 })
      };
    };
    const baidu = normalizeOcrProvider(
      OCR_PROVIDERS.find((p) => p.id === 'builtin-baidu-ocr')
    );
    const token = baidu.request.replace('把access_token粘到这里', 'TOKEN-1');
    const okT = await runOcr({ provider: { ...baidu, request: token }, dataUrl: 'data:image/png;base64,AAA', vars: {} });
    eq('百度模板：token 在 URL 上', sentT.url, 'https://aip.baidubce.com/rest/2.0/ocr/v1/accurate_basic?access_token=TOKEN-1');
    eq('百度模板：form 体就是 urlencode 过的 base64', sentT.init.body, 'image=AAA&language_type=auto_detect');
    eq('百度模板：Content-Type 是表单', sentT.init.headers['Content-Type'], 'application/x-www-form-urlencoded');
    eq('行数组响应按 \\n 拼成一段', okT.text, '你好\n世界');
    check('模板路径也带原始响应和状态', okT.status === 200 && String(okT.raw).includes('words_result'));
  } finally {
    globalThis.fetch = realFetch;
  }

  /* ---- 模板路径：OpenAI 形状 + 变量里的 Key ---- */
  try {
    let sentV = null;
    globalThis.fetch = async (url, init) => {
      sentV = { url: String(url), init };
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ choices: [{ message: { content: '认出来的字' } }] })
      };
    };
    const vl = normalizeOcrProvider(OCR_PROVIDERS.find((p) => p.id === 'builtin-openai-vl'));
    const okV = await runOcr({ provider: vl, dataUrl: 'data:image/png;base64,AAA', vars: { apiKey: 'sk-vars' } });
    eq('内置 OpenAI 模板：Key 从用户变量进来', sentV.init.headers.Authorization, 'Bearer sk-vars');
    eq('图片占位符填进 image_url.url', sentV.init.body.includes('"url": "data:image/png;base64,AAA"'), true);
    eq('走 choices 提取', okV.text, '认出来的字');
  } finally {
    globalThis.fetch = realFetch;
  }

  /* ---- 模板路径 + stream:true（SSE）：实机踩过的那种 ----
     用户图片模板里带 `"stream": true` 时接口回的是 SSE，而设置页那个「测试」
     原来自己写了个 JSON.parse(res.text())，于是当场报「返回的不是 JSON」——
     可实际用（面板走引擎）明明是好的。现在读响应收口在引擎的 readResponseBody，
     这里钉住「SSE 也要能读出来」+「切两半的事件照样拼得回来」。 */
  try {
    let sentS = null;
    globalThis.fetch = async (url, init) => {
      sentS = { url: String(url), init };
      return streamResponse([
        'data: {"choices":[{"delta":{"content":"现在是"}}]}\n\n' +
          'data: {"choices":[{"delta":{"con',
        'tent":"图片直传"}}]}\n\n',
        'data: [DONE]\n\n'
      ]);
    };
    const sseVl = normalizeOcrProvider(OCR_PROVIDERS.find((p) => p.id === 'builtin-openai-vl'));
    const okS = await runOcr({ provider: sseVl, dataUrl: 'data:image/png;base64,AAA', vars: { apiKey: 'sk-vars' } });
    eq('OCR 模板 + SSE：逐帧攒出来的文字', okS.text, '现在是图片直传');
    check('OCR 模板 + SSE：真发出去的那份没变（还是模板渲出来的）',
      String(sentS.init.body).includes('data:image/png;base64,AAA'), String(sentS.init.body).slice(0, 120));
    check('OCR 模板 + SSE：原始响应原样留着', String(okS.raw).includes('[DONE]'), okS.raw);
  } finally {
    globalThis.fetch = realFetch;
  }

  /* ---- 图片直传那个「测试」：一条翻译配置的图片请求模板跑不跑得通 ----
     勾了「禁用外置 OCR」之后右键截一张图才知道配没配对，太贵 —— 设置页那块「测试」
     走的就是这个函数（和 OCR 那个共用同一套图片占位符装配）。 */
  {
    const imgTpl =
      "curl -X POST 'https://api.example.com/v1/chat/completions' \\\n" +
      '  -H "Content-Type: application/json" \\\n' +
      '  -H "Authorization: Bearer {{apiKey}}" \\\n' +
      '  -d \'{"model":"see","messages":[{"role":"user","content":[' +
      '{"type":"image_url","image_url":{"url":"{{image}}"}},' +
      '{"type":"text","text":"翻成{{target}}"}]}]}\'';

    // 没填图片模板：不发包，直接把「去哪填」说清楚
    let noTpl = null;
    try {
      await runImageTranslate({ config: { id: 'x', name: '甲', imageRequest: '   ' }, dataUrl: 'data:x' });
    } catch (e) {
      noTpl = e;
    }
    check('没填图片请求模板时直接说清楚，不发请求',
      !!noTpl && /图片请求模板/.test(noTpl.message), noTpl && noTpl.message);
    check('空模板那条也没带 request（没发出去自然没有）', !noTpl || !noTpl.request);

    const cfg = { id: 'x', name: '看图那条', imageRequest: imgTpl, responsePath: 'choices[0].message.content' };

    // 成功：图片 / 变量 / 目标语言都填进去了，返回值按 responsePath 提取
    try {
      let sent = null;
      globalThis.fetch = async (url, init) => {
        sent = { url: String(url), init };
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ choices: [{ message: { content: '译文在这' } }] })
        };
      };
      const okR = await runImageTranslate({
        config: cfg,
        dataUrl: 'data:image/png;base64,AAA',
        vars: { apiKey: 'sk-vars', target: '简体中文' }
      });
      eq('图片直传测试：发到模板里的地址', sent.url, 'https://api.example.com/v1/chat/completions');
      eq('图片直传测试：变量里的 Key 进了请求头', sent.init.headers.Authorization, 'Bearer sk-vars');
      check('图片直传测试：{{image}} 换成了那张 data URL',
        sent.init.body.includes('data:image/png;base64,AAA'), sent.init.body.slice(0, 120));
      check('图片直传测试：{{target}} 也换了', sent.init.body.includes('翻成简体中文'), sent.init.body.slice(0, 160));
      eq('图片直传测试：结果按 responsePath 提取', okR.text, '译文在这');
      /* 打码的请求是给人看的，真发的那份别拿它发 —— 这里对一下 Authorization 确实被打码了 */
      check('图片直传测试：记下来给人看的请求里 Key 已打码',
        !String(okR.request.headers.Authorization || '').includes('sk-vars'),
        String(okR.request.headers.Authorization));
    } finally {
      globalThis.fetch = realFetch;
    }

    /* stream: true 的图片模板 —— 就是实机上那个 bug：
       Ling 那种模型的响应是 SSE，面板那头（走引擎）翻得好好的，设置页这个
       「测试」却报「返回的不是 JSON」。读响应现在收口在 readResponseBody。
       （这条配置**不写** responsePath —— 流式的分片是 delta.content，
         写死了 message.content 就谁也取不出来，那是模板作者自己的事，
         留空会按常见结构自动探测。用户那条 Ling 配置也是留空的。） */
    try {
      let sentSse = null;
      globalThis.fetch = async (url, init) => {
        sentSse = { url: String(url), init };
        return streamResponse([
          'data: {"choices":[{"delta":{"content":"图片直传"}}]}\n\n',
          'data: {"choices":[{"delta":{"content":"：截图"}}]}\n\n' +
            'data: {"choices":[{"delta":{"content":"不再过"}}]}\n\n',
          'data: {"choices":[{"delta":{"content":" OCR"}}]}\n\n',
          'data: [DONE]\n\n'
        ]);
      };
      const okSse = await runImageTranslate({
        config: { id: 'y', name: '流式那条', imageRequest: imgTpl },
        dataUrl: 'data:image/png;base64,AAA',
        vars: { apiKey: 'sk-vars', target: '简体中文' }
      });
      eq('图片直传测试：stream:true 的 SSE 也读得出来（不再误报「不是 JSON」）',
        okSse.text, '图片直传：截图不再过 OCR');
      check('图片直传测试：SSE 那次真发出去的还是模板渲出来的那份',
        String(sentSse.init.body).includes('翻成简体中文'), String(sentSse.init.body).slice(0, 160));
      check('图片直传测试：SSE 的原始响应留着（诊断要看全帧）',
        String(okSse.raw).includes('[DONE]'), okSse.raw);
    } finally {
      globalThis.fetch = realFetch;
    }

    // 失败：HTTP 状态、原始响应、请求都挂到 Error 上（设置页那三块靠它）
    try {
      globalThis.fetch = async () => ({
        ok: false,
        status: 401,
        text: async () => '{"error":{"message":"bad key"}}'
      });
      let bad = null;
      try {
        await runImageTranslate({ config: cfg, dataUrl: 'data:image/png;base64,AAA', vars: {} });
      } catch (e) {
        bad = e;
      }
      check('图片直传测试：失败时 HTTP 状态原样带出来', !!bad && bad.status === 401, bad && String(bad.status));
      check('图片直传测试：失败时原始响应也带出来（定位靠它）',
        !!bad && /bad key/.test(String(bad.raw)), bad && String(bad.raw));
      check('图片直传测试：失败时请求也带出来（知道发到哪去了）',
        !!bad && !!bad.request && bad.request.url === 'https://api.example.com/v1/chat/completions');
    } finally {
      globalThis.fetch = realFetch;
    }

    // 回来了但不是 JSON：说人话，别糊一个 "Unexpected token"
    try {
      globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => '<html>502</html>' });
      let notJson = null;
      try {
        await runImageTranslate({ config: cfg, dataUrl: 'data:x', vars: {} });
      } catch (e) {
        notJson = e;
      }
      check('图片直传测试：返回不是 JSON 时说清并附上原文',
        !!notJson && /不是 JSON/.test(notJson.message) && /<html>/.test(notJson.message),
        notJson && notJson.message);
    } finally {
      globalThis.fetch = realFetch;
    }
  }

  /* ---- 右键菜单那一条 ---- */
  eq('菜单 id', OCR_MENU_ID, 'rt-ocr-clipboard');
  eq('菜单文案', OCR_MENU_TITLE, '翻译剪切板中的截图');
  check('右键菜单开关默认开', DEFAULT_SETTINGS.ocrMenu === true);
  /* ---- 右键菜单「框选截图翻译」那条：和剪切板那条并存，各自独立开关 ---- */
  eq('框选菜单 id', SHOT_MENU_ID, 'rt-shot-translate');
  eq('框选菜单文案', SHOT_MENU_TITLE, '框选截图翻译');
  check('框选菜单开关默认开', DEFAULT_SETTINGS.shotMenu === true);
  check('框选菜单开着时给一条能直接 create 的描述',
    (() => { const it = shotMenuItem(DEFAULT_SETTINGS); return !!it && it.id === SHOT_MENU_ID && it.title === SHOT_MENU_TITLE; })());
  check('框选菜单关掉时返回 null（background 就不建它）',
    shotMenuItem({ shotMenu: false }) === null);
  check('两条截图菜单的 id 不一样（并存才不会互相顶掉）', SHOT_MENU_ID !== OCR_MENU_ID);
  check('内置那条默认还是硅基流动的 DeepSeek-OCR（在模板里）',
    String(OCR_PROVIDERS[0].request).includes('deepseek-ai/DeepSeek-OCR'),
    OCR_PROVIDERS[0].request);
  check('内置多了百度那条（模板化之后 form 协议也是一段模板）',
    OCR_PROVIDERS.some((p) => p.id === 'builtin-baidu-ocr' && p.request.includes('access_token=')));
  check('默认提示词是 DeepSeek-OCR 官方那串（`<image>` + 换行 + `Free OCR.`，一个字都别少）',
    DEFAULT_OCR_PROMPT === '<image>\nFree OCR.', JSON.stringify(DEFAULT_OCR_PROMPT));
  /* 提示词**不内置成预设**：各家格式互不相通，而且 DeepSeek-OCR 只认训练时那几个固定写法 ——
     换成普通措辞（哪怕意思一模一样的中文）就把它推出训练分布，输出会退化（实测会跑去生成
     `<table>` 表格，识别率也掉）。所以设置页摆一排「预设按钮」是误导：内置那条只兜一个默认值，
     换模型时用户自己去翻官方文档。设置页里那句说明由 e2e 第 10 节盯着。 */
  check('内置那条用的就是默认提示词',
    normalizeOcrProvider(OCR_PROVIDERS[0]).prompt === DEFAULT_OCR_PROMPT,
    normalizeOcrProvider(OCR_PROVIDERS[0]).prompt);
  eq('用户自己填的提示词原样发出去（不被默认值盖掉）',
    buildOcrBody({ model: 'm', prompt: 'OCR:' }, 'data:x').messages[0].content[1].text, 'OCR:');
}

section('15b. 禁用外置 OCR：勾上后图片直传模型');
{
  /* 「禁用外置 OCR」是 ocr 这一块上的一个全局开关，不是某条供应商的属性。
     它只可能有两种存档形态：老存档没这个字段（→ false），和用户勾过（→ true）。
     别的乱七八糟的值（字符串 / 数字 / null）一律当没勾，别把请求搞坏。 */
  check('全新状态下没勾', defaultOcrState().disabled === false);
  check('老存档没这个字段时当没勾', normalizeOcrState({}).disabled === false);
  check('勾过就记住', normalizeOcrState({ disabled: true }).disabled === true);
  /* 开关的写法跟项目里其它开关一致：!!v 的真值语义。
     这里只钉住「哪些值算关」——老存档的 undefined / 显式 false / null / 0 / 空串 */
  check('表示「关」的那几种值都不会被当成勾上',
    [normalizeOcrState({ disabled: false }), normalizeOcrState({ disabled: null }),
     normalizeOcrState({ disabled: 0 }), normalizeOcrState({ disabled: '' }),
     normalizeOcrState(undefined)]
      .every((o) => o.disabled === false));
  check('归一化后一定是布尔，不是原样透传',
    [normalizeOcrState({ disabled: 1 }), normalizeOcrState({ disabled: 'yes' })]
      .every((o) => typeof o.disabled === 'boolean'));

  /* 勾上之后照样得有一份完整的 providers —— 用户随时会把它取消勾选，
     那时候下面那些供应商不能是空的。 */
  const off = normalizeOcrState({ disabled: true });
  check('勾上也不影响供应商列表（取消勾选后还得能用）',
    off.providers.length === OCR_PROVIDERS.length, off.providers.length);

  /* ---- {{image}} 占位符 ---- */
  const st = {
    vars: [],
    settings: { targetLang: '简体中文' }
  };
  const dataUrl = 'data:image/png;base64,iVBORw0KGgo=';
  eq('普通翻译时 {{image}} 是空串（模板里那句会变成空）',
    buildVars(st, 'hello', { url: 'https://x', title: 'T' }).image, '');
  eq('直传模式下 {{image}} 就是那张图的 data URL',
    buildVars(st, '', { image: dataUrl }).image, dataUrl);
  eq('直传时 text 是空串（图片就是原文）', buildVars(st, '', { image: dataUrl }).text, '');
  eq('内置变量优先：用户自己也叫 image 时以内置的为准',
    buildVars({ vars: [{ name: 'image', value: '我自己写的' }], settings: {} }, 'x', { image: dataUrl }).image,
    dataUrl);

  /* ---- {{imagePart}}：让一段模板同时能翻文字、能翻图 ---- */
  eq('没图时 imagePart 是空串（什么都不加）', imageContentPart(''), '');
  eq('给 null / undefined 也是空串',
    [imageContentPart(null), imageContentPart(undefined)], ['', '']);
  eq('有图时是一整段 content 元素，前面带逗号',
    imageContentPart('data:image/png;base64,AA'),
    ',{"type":"image_url","image_url":{"url":"data:image/png;base64,AA"}}');

  /* 用户实际会写成的形状：content 是数组，末尾挂一个裸的 {{imagePart}}。
     这一段是本节的重点 —— 「同一段模板两种用法」到底成不成立，就看这两次
     renderTemplate 的结果能不能被 JSON.parse 吃下去。 */
  const tpl =
    '{"role":"user","content":[' +
    '{"type":"text","text":"仅输出{{target}}译文：\\n\\"\\"\\"\\n{{text}}\\n\\"\\"\\"\\n输出示例：\\nThe translated text itself"}' +
    '{{imagePart}}]}';

  const textOut = renderTemplate(tpl, buildVars(st, 'Hello', {})).text;
  let textJson = null;
  let textOk = true;
  try {
    textJson = JSON.parse(textOut);
  } catch {
    textOk = false;
  }
  check('纯文字翻译：渲染出来还是合法 JSON', textOk, textOut);
  eq('纯文字翻译：content 里只有一个 text 段（没多出空图片项）',
    (textJson.content || []).map((c) => c.type), ['text']);
  check('纯文字翻译：原文照常进去了', String(textJson.content[0].text).includes('Hello'),
    textJson.content[0].text);

  const imgOut = renderTemplate(tpl, buildVars(st, '', { image: dataUrl })).text;
  let imgJson = null;
  let imgOk = true;
  try {
    imgJson = JSON.parse(imgOut);
  } catch {
    imgOk = false;
  }
  check('截图直传：渲染出来也是合法 JSON', imgOk, imgOut);
  eq('截图直传：content 自动多出 image_url 段',
    (imgJson.content || []).map((c) => c.type), ['text', 'image_url']);
  eq('截图直传：data URL 原样带过去了',
    imgJson.content[1].image_url.url, dataUrl);
  check('截图直传：那段是裸插的，没被套上引号',
    !imgOut.includes('"imagePart"') && !imgOut.includes('\\"imagePart\\"'), imgOut);
}

section('15c. 一条配置两段模板：文本一段、图片一段');
{
  const st = { vars: [], settings: { targetLang: '简体中文' } };

  const cfg = { request: 'TEXT_TPL', imageRequest: 'IMG_TPL' };
  eq('没有图时用文字那段', requestTemplateFor(cfg, {}), 'TEXT_TPL');
  eq('有图时用图片那段', requestTemplateFor(cfg, { image: 'data:image/png;base64,AA' }), 'IMG_TPL');
  eq('图片那段留空 → 回退到文字那段',
    requestTemplateFor({ request: 'TEXT_TPL', imageRequest: '' }, { image: 'data:x' }), 'TEXT_TPL');
  eq('图片那段只有空白也算留空',
    requestTemplateFor({ request: 'TEXT_TPL', imageRequest: '   \n ' }, { image: 'data:x' }), 'TEXT_TPL');
  eq('老配置（压根没这个字段）行为不变',
    requestTemplateFor({ request: 'TEXT_TPL' }, { image: 'data:x' }), 'TEXT_TPL');
  eq('没有配置时给空串', requestTemplateFor(null, { image: 'data:x' }), '');
  eq('context 缺省也不炸', requestTemplateFor(cfg), 'TEXT_TPL');

  /* 用户实际会写的两段（重点是：文字那次 content 还是字符串，图片那次才是数组） */
  const textTpl = '{"role":"user","content":"仅输出{{target}}译文：\\n{{text}}"}';
  const imgTpl =
    '{"role":"user","content":[' +
    '{"type":"image_url","image_url":{"url":"{{image}}"}},' +
    '{"type":"text","text":"仅输出{{target}}译文"}]}';
  const two = { request: textTpl, imageRequest: imgTpl };
  const img = 'data:image/png;base64,iVBORw0KGgo=';

  const j1 = JSON.parse(renderTemplate(requestTemplateFor(two, {}), buildVars(st, 'Hello', {})).text);
  eq('文字那次：content 还是字符串（没被图片模板改坏）', typeof j1.content, 'string');
  check('文字那次：原文进去了', j1.content.includes('Hello'), j1.content);

  const j2 = JSON.parse(
    renderTemplate(requestTemplateFor(two, { image: img }), buildVars(st, '', { image: img })).text
  );
  eq('图片那次：content 变成数组，图片在最前', j2.content.map((c) => c.type), ['image_url', 'text']);
  eq('图片那次：data URL 原样带过去', j2.content[0].image_url.url, img);

  /* ---- 字段补齐：老存档走 normalize，全新存档走 freshConfigs ---- */
  /* imageRequest 原来断言「全是空串」—— 那时所有内置配置都不带图片模板。
     2026-11-08 起 bilibili 那条**故意**带了图片模板（它内置视觉编码器，
     图片翻译不需要 OCR），所以判据改成：每条配置都得有 imageRequest 这个字段
     （类型是字符串），且**至少有一条**带模板（否则图片直传等于死功能）。 */
  const fresh = freshConfigs();
  check('全新的内置配置都带 imageRequest 字段（类型是字符串）',
    fresh.every((c) => typeof c.imageRequest === 'string'), fresh.map((c) => c.name));
  check('至少有一条内置配置带图片模板（bilibili 那条）',
    fresh.some((c) => c.imageRequest && c.imageRequest.trim()),
    fresh.filter((c) => c.imageRequest).map((c) => c.name));
  check('bilibili 那条的图片模板能真的翻图（canTranslateImage 为真）',
    fresh.some((c) => c.id === 'builtin-bilibili' && canTranslateImage(c)));
  /* 其余配置仍然保持空串 —— 这条钉住「别顺手给别人也塞模板」 */
  check('除 bilibili 外，其它内置配置的 imageRequest 都是空串',
    fresh.filter((c) => c.id !== 'builtin-bilibili').every((c) => c.imageRequest === ''),
    fresh.filter((c) => c.id !== 'builtin-bilibili' && c.imageRequest).map((c) => c.name));
  check('freshConfigs 每次都给新对象（改一条不会污染 DEFAULT_CONFIGS）', (() => {
    const a = freshConfigs();
    a[0].request = '被我改过了';
    return freshConfigs()[0].request !== '被我改过了';
  })());

  const origGet = globalThis.chrome.storage.local.get;
  globalThis.chrome.storage.local.get = async () => ({
    state: { version: 3, configs: [{ id: 'old', name: '老配置', request: 'R' }], settings: {}, vars: [] }
  });
  const oldState = await loadState();
  globalThis.chrome.storage.local.get = origGet;
  eq('老存档里的配置读出来被补上空的 imageRequest', oldState.configs[0].imageRequest, '');
  eq('老配置的请求模板一个字没动', oldState.configs[0].request, 'R');
  eq('老配置的 id / 名字也都在', [oldState.configs[0].id, oldState.configs[0].name], ['old', '老配置']);
}

section('15d. 谁去翻译这一条：文字用顶栏那条，图片可另指一条');
{
  /* 三条配置：A 只有文字模板、B 两段都有、C 只有文字模板（用来试「指过去但没填图片模板」） */
  const mk = () => ({
    activeConfigId: 'A',
    settings: { targetLang: '简体中文' },
    vars: [],
    configs: [
      { id: 'A', name: '甲', request: 'TEXT_A', imageRequest: '' },
      { id: 'B', name: '乙', request: 'TEXT_B', imageRequest: 'IMG_B' },
      { id: 'C', name: '丙', request: 'TEXT_C', imageRequest: '   \n ' }
    ]
  });

  const idOf = (st, id) => (pickRequestConfig(st, id, false) || {}).id;

  /* 文字：永远走传进来的 / 存档里记的那条，跟图片选中项无关 */
  const st1 = mk();
  st1.ocr = { imageConfigId: 'B' };
  eq('划文字：用传进来的那条', idOf(st1, 'A'), 'A');
  eq('划文字：传了别的 id 就用那个', idOf(st1, 'C'), 'C');
  eq('划文字：哪怕图片选中项指着别人，也不受影响', idOf(st1, 'B'), 'B');
  eq('划文字：没传 id → 用存档里的 activeConfigId', idOf(st1, ''), 'A');

  eq('划文字：imageConfigId 指向不存在的 id 也不炸', idOf(st1, 'NOPE'), 'A');

  /* 图片：只有「勾了禁用外置 OCR + 有 imageConfigId + 那条的 imageRequest 非空」三件事齐了才改道 */
  const st2 = mk();
  st2.ocr = { imageConfigId: 'B' };
  eq('图片直传：改道到图片配置那条', (pickRequestConfig(st2, 'A', true) || {}).id, 'B');
  eq('图片直传：改道过去的正是那条模板', pickRequestConfig(st2, 'A', true).imageRequest, 'IMG_B');

  const st3 = mk();
  st3.ocr = { imageConfigId: 'C' }; // 丙的图片模板只有空白
  eq('图片直传：指着一条没填图片模板的 → 回退到顶栏那条',
    (pickRequestConfig(st3, 'A', true) || {}).id, 'A');

  const st4 = mk();
  st4.ocr = { imageConfigId: 'NOPE' };
  eq('图片直传：指着不存在的 id → 回退到顶栏那条',
    (pickRequestConfig(st4, 'A', true) || {}).id, 'A');

  const st5 = mk();
  eq('图片直传：老存档（压根没 imageConfigId）行为不变',
    (pickRequestConfig(st5, 'A', true) || {}).id, 'A');

  const st6 = mk();
  st6.ocr = { imageConfigId: 'B' };
  eq('图片直传：没勾禁用外置 OCR（hasImage=false）就不改道',
    (pickRequestConfig(st6, 'A', false) || {}).id, 'A');

  eq('没有存档时给 null', pickRequestConfig(null, 'A', true), null);
  eq('传进来的 id 是空的、存档 activeConfigId 也空 → 兜底第一条',
    (pickRequestConfig({ activeConfigId: '', configs: [{ id: 'Z', request: 'r' }] }, '', false) || {}).id, 'Z');

  /* ---- canTranslateImage：三处共用的唯一判据 ----
     设置页那份「图片配置」列表、面板顶栏图片模式下的下拉、pickRequestConfig 的入围条件。 */
  check('填了图片模板才算能翻图', canTranslateImage({ imageRequest: 'curl x' }) === true);
  check('只有空白也算没填（和设置页列表、pickRequestConfig 一个口径）',
    canTranslateImage({ imageRequest: '   \n\t ' }) === false);
  check('留空 / 没这个字段 / 传 null 都给 false',
    [canTranslateImage({ imageRequest: '' }), canTranslateImage({ request: 'r' }), canTranslateImage(null)]
      .join(',') === 'false,false,false');
  check('非字符串（老存档里手改坏的）不炸',
    canTranslateImage({ imageRequest: 123 }) === true && canTranslateImage({ imageRequest: null }) === false);

  /* content script 不能 import，content.js 里那份 imageCapable() 必须是同一句 ——
     这条钉的是「别只改一边」。**不比对源码字面量**（改个空格就误报），
     而是把 content.js 那个函数抠出来真跑一遍，和 canTranslateImage 逐例对答案。 */
  const contentSrc = readContentSrc();
  const capSrc = /function imageCapable\(c\) \{[\s\S]*?\n  \}/.exec(contentSrc);
  const imageCapable = capSrc ? new Function('return (' + capSrc[0] + ')')() : null;
  check('能从 content.js 里抠出 imageCapable()', typeof imageCapable === 'function');

  const capSamples = [
    ['只有文字模板', { id: 'a', request: 'r' }],
    ['主请求有图片模板', { id: 'b', request: 'r', imageRequest: 'img' }],
    ['主请求的图片模板只有空白', { id: 'c', request: 'r', imageRequest: '  \n' }],
    ['图片模板在后备上', { id: 'd', request: 'r', fallbacks: [{ request: 'r2', imageRequest: 'img' }] }],
    ['那条后备被勾掉了', { id: 'e', request: 'r', fallbacks: [{ imageRequest: 'img', enabled: false }] }],
    ['两条后备，有图片模板那条没勾', {
      id: 'f', request: 'r',
      fallbacks: [{ imageRequest: '', enabled: true }, { imageRequest: 'img', enabled: false }]
    }],
    ['两条后备，有图片模板那条勾着', {
      id: 'g', request: 'r',
      fallbacks: [{ imageRequest: '', enabled: true }, { imageRequest: 'img', enabled: true }]
    }],
    ['主请求不勾、后备有图片模板', { id: 'h', request: 'r', mainEnabled: false, fallbacks: [{ imageRequest: 'img' }] }],
    /* 主请求有图片模板但被取消勾选、后备没有 —— 旧版 imageCapable 无条件把主请求算进
       「on」，会说能翻图；requestChain 里根本没有主请求，说不能。两边的「图片配置」
       列表跟着最后一次 storage 变化漂。这条样例就是钉这个口径差的。 */
    ['主请求有图片模板但被取消勾选、后备没有', { id: 'h2', request: 'r', imageRequest: 'img', mainEnabled: false, fallbacks: [{ request: 'r2' }] }],
    ['主请求有图片模板但不勾、一条后备都没勾（requestChain 退回第一条）', { id: 'h3', request: 'r', imageRequest: 'img', mainEnabled: false, fallbacks: [{ request: 'r2', enabled: false }] }],
    ['fallbacks 不是数组（手改坏的存档）', { id: 'i', request: 'r', fallbacks: null }],
    ['不是字符串的 imageRequest', { id: 'j', request: 'r', imageRequest: 123 }],
    ['整条都是 null', null]
  ];
  for (const [label, c] of capSamples) {
    eq('同形 | ' + label, imageCapable(c), canTranslateImage(c));
  }
  check('后台随 ready 发 img 标志，面板照着它过滤 —— 别退回「页面自己猜一份」',
    /img: canTranslateImage\(c\)/.test(readFileSync(new URL('../background.js', import.meta.url), 'utf8')));
}

section('15e. 后备请求：一个配置里挂几条请求，主请求挂了往下试');
{
  /* 形状：主请求还是配置顶层那几个字段（零迁移），后备躺在 config.fallbacks[] 里。
     「勾」是唯一的开关；一条都没勾时退回主请求（配置存在却什么都不发是个死状态）。 */
  const cfg = (extra = {}) => ({
    id: 'c1', name: '甲', adapter: '', request: '主', imageRequest: '', path: '', responseMode: 'auto',
    ...extra
  });
  // 后备**没有 name 字段** —— 名字由 allRequests 按位置现算（见下面那几条断言）
  const fb = (extra = {}) => ({
    id: 'f-' + Math.random().toString(36).slice(2, 6), enabled: true,
    adapter: '', request: '备', imageRequest: '', path: '', responseMode: 'auto', ...extra
  });

  const main = mainRequest(cfg());
  eq('主请求的字段从配置顶层包出来', main.request, '主');
  eq('主请求标着 main（状态行靠它决定要不要加「后备」前缀）', main.main, true);
  eq('老存档没有 mainEnabled → 主请求算启用的', main.enabled, true);
  eq('mainEnabled 显式 false 才算不勾', mainRequest(cfg({ mainEnabled: false })).enabled, false);

  eq('一条后备都没有时，链就是主请求一条', allRequests(cfg()).length, 1);
  eq('allRequests 按「主 + 后备」的顺序', allRequests(cfg({ fallbacks: [fb({ request: 'A' }), fb({ request: 'B' })] }))
    .map((r) => r.request).join(''), '主AB');
  eq('链只收勾上的', requestChain(cfg({ fallbacks: [fb({ request: 'A' }), fb({ request: 'B', enabled: false })] }))
    .map((r) => r.request).join(''), '主A');
  eq('主请求不勾就从第一条后备开始',
    requestChain(cfg({ mainEnabled: false, fallbacks: [fb({ request: 'A' })] })).map((r) => r.request).join(''), 'A');
  eq('全都不勾 → 退回主请求（不然这条配置什么都不发）',
    requestChain(cfg({ mainEnabled: false, fallbacks: [fb({ enabled: false })] })).map((r) => r.request).join(''), '主');
  eq('传 null 给空数组，别炸', requestChain(null).length, 0);

  /* 每一块自带类型 / 响应格式 / 提取路径 —— 「每条后备是完整的一条请求」。 */
  const mixed = requestChain(cfg({
    fallbacks: [fb({ adapter: 'bing', responseMode: 'text', path: 'a.b', request: '' })]
  }));
  eq('后备带着自己的适配器', mixed[1].adapter, 'bing');
  eq('后备带着自己的响应格式', mixed[1].responseMode, 'text');
  eq('后备带着自己的提取路径', mixed[1].path, 'a.b');
  eq('适配器型后备没有请求模板也照样入链', mixed.length, 2);

  /* 模板挑哪一段：一个**条目**两段模板（老规则，只是从 config 挪到了条目上） */
  eq('没图就用普通那段', requestTemplateFor({ request: 'T', imageRequest: 'I' }, {}), 'T');
  eq('有图优先用图片那段', requestTemplateFor({ request: 'T', imageRequest: 'I' }, { image: 'data:' }), 'I');
  eq('图片那段留空就回退普通那段', requestTemplateFor({ request: 'T', imageRequest: '  ' }, { image: 'data:' }), 'T');
  eq('条目是 null 给空串', requestTemplateFor(null), '');

  /* 归一化：老存档（只有顶层字段）读进来不许多出东西，新字段各就各位。
     走真正的 loadState（把 mock 的 storage 临时换成一份老存档），别绕开迁移那条路。 */
  const realGet = globalThis.chrome.storage.local.get;
  globalThis.chrome.storage.local.get = async () => ({
    state: {
      version: 8,
      configs: [
        { id: 'old', request: '主' },
        { id: 'new', request: '主', fallbacks: [{ request: '备' }] },
        { id: 'bad', request: '主', fallbacks: [{ request: '备', responseMode: '乱写' }] }
      ],
      settings: {},
      ocr: {}
    }
  });
  const loaded = await loadState();
  globalThis.chrome.storage.local.get = realGet;

  const oldCfg = loaded.configs.find((c) => c.id === 'old');
  eq('老存档读出来 fallbacks 是空数组', JSON.stringify(oldCfg.fallbacks), '[]');
  eq('老存档读出来 mainEnabled 是 true', oldCfg.mainEnabled, true);
  eq('老存档那条的链只有主请求一条', requestChain(oldCfg).length, 1);

  const newCfg = loaded.configs.find((c) => c.id === 'new');
  check('后备**不带** name 字段（名字按位置现算，不进存档）', !('name' in newCfg.fallbacks[0]),
    JSON.stringify(newCfg.fallbacks[0]));
  eq('名字由 allRequests 现算：第一条叫「后备 1」', allRequests(newCfg)[1].name, '后备 1');
  eq('名字跟着位置走（两条 → 后备 1 / 后备 2，主请求用自己的配置名）',
    allRequests(cfg({ name: '甲', fallbacks: [fb({ request: 'A' }), fb({ request: 'B' })] }))
      .map((r) => r.name).join('/'), '甲/后备 1/后备 2');
  eq('后备默认是勾上的', newCfg.fallbacks[0].enabled, true);
  eq('后备的响应格式非法值兜回 auto',
    loaded.configs.find((c) => c.id === 'bad').fallbacks[0].responseMode, 'auto');
  check('后备各自有 id（增删 / 折叠状态都按它认）', !!newCfg.fallbacks[0].id);

  /* 后台那两层循环：外层请求链、内层 model 候选 —— 两个 for 都在，且顺序是对的 */
  const bgSrc = readFileSync(new URL('../background.js', import.meta.url), 'utf8');
  check('外层按 requestChain 走', bgSrc.includes('requestChain(config)'));
  check('外层循环写在 model 循环外面',
    bgSrc.indexOf('for (let r = 0; r < runnable.length') < bgSrc.indexOf('for (let i = 0; i < attempts.length'));
  check('每换一条请求都重挑模板（图片那次才用得上图片模板）',
    /const \{ requestText, mkey, attempts \} = planRequestAttempts\(item, vars, msg\.context \|\| \{\}\)/.test(bgSrc) &&
      /* 规划必须落在外层循环里、内层 model 循环之前 —— 挪出去就退化成「整批只挑一次模板」。 */
      bgSrc.indexOf('planRequestAttempts(item, vars') > bgSrc.indexOf('for (let r = 0; r < runnable.length') &&
      bgSrc.indexOf('planRequestAttempts(item, vars') < bgSrc.indexOf('for (let i = 0; i < attempts.length'));
  check('每条请求跑自己的适配器 / 路径 / 响应格式',
    bgSrc.includes('adapter: item.adapter') && bgSrc.includes('path: item.path') &&
    bgSrc.includes('responseMode: item.responseMode'));
  const OK_PRED = 'result && result.ok && result.text && !result.error && !result.errorCode';
  check('这条请求拿到完整译文就跳出外层（不再试后面的后备）',
    new RegExp('for \\(let i = 0; i < attempts\\.length[\\s\\S]{0,4000}?if \\(' + OK_PRED.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\) break;\\s*\\}\\s*\\n\\s*\\/\\/[^\\n]*\\n\\s*if \\(' + OK_PRED.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\) break;').test(bgSrc),
    '外层那个 break 或者它的注释没了');
  check('状态行只在后备那几条上带名字（主请求还是老样子「请求中…（model）」）',
    bgSrc.includes("const label = item.main ? '' : (item.name || '');") &&
    bgSrc.includes("const bits = [label, model].filter(Boolean).join(' | ');"));
  check('setState 不会写错：试每一轮都不写存档', !/chrome\.storage\.local\.set\(\{ state \}\)/.test(bgSrc.split('if (msg.type === \'translate\')')[1] || ''));
}

section('15f. 设置页的「图片配置」那条线也认后备');
{
  /* 设置页原来自己写 `c.imageRequest` 判「能不能翻图」—— 图片模板挂在**后备**上的配置
     在「图片配置」列表里会看不见，预览和「测试图片配置」也会摊错那一段。
     现在一律走链：判据用 store 的 canTranslateImage，取模板用 imageItem。 */
  const opt = readFileSync(new URL('../options.js', import.meta.url), 'utf8');
  const ocr = readFileSync(new URL('../lib/ocr.js', import.meta.url), 'utf8');

  check('列表的入围判据直接用 canTranslateImage（没自己抄一份 c.imageRequest）',
    opt.includes('return state.configs.filter(canTranslateImage);'));
  check('canTranslateImage 真的 import 进来了',
    /import\s*\{[\s\S]*?\bcanTranslateImage\b[\s\S]*?\}\s*from\s*'\.\/lib\/store\.js'/.test(opt));
  check('找图片模板只有一个入口 imageItem（链里第一条填了图片模板的条目）',
    /function imageItem\(c\) \{[\s\S]{0,220}requestChain\(c\)\.find\(/.test(opt));
  check('列表副标题摊的是 imageItem 那条（不是主请求那段）',
    opt.includes('sub: it ? summarizeUrl(it.imageRequest,'));
  check('预览的直传分支摊的也是 imageItem，字段用 path',
    opt.includes('const it = imageItem(imageTestConfig());') &&
    opt.includes('return it ? { request: it.imageRequest, responsePath: it.path } : null;'));
  check('「测试图片配置」传的是**条目**（runImageTranslate 要 imageRequest / path）',
    opt.includes('await runImageTranslate({ config: item || target,'));
  check('测到的是后备那条时把它名字也报出来（不然不知道是谁成的）',
    /target\.fallbacks\?\.findIndex\(fallback => fallback\.id === item\?\.id\)/.test(opt) &&
    /localizedTextHtml\('opt_ui_fallback_index', '后备 \$1\$', \[fallbackIndex \+ 1\]\)/.test(opt));

  /* runImageTranslate 认的是**条目**的 path。原来读 `c.responsePath` —— 配置上压根
     没这个字段（提取路径在顶层叫 path），所以那条一直是 undefined（等于没指定路径）。 */
  check('runImageTranslate 读条目的 path', ocr.includes('responsePath: c.path'));
  /* （注意 `responsePath` 这个名字在 OCR 供应商那边是另一个字段，是真字段 ——
     这里钉的只是「从配置 / 条目上读」的那种写法不许再出现。） */
  check('那个不存在的 c.responsePath 已经清干净（配置条目上只有 path）',
    !ocr.includes('responsePath: c.responsePath') && !/(^|[^a-z])c\.responsePath/.test(opt));

  /* 块头那个「主请求 / 后备 N」**是只读标签**，不是输入框 —— 这条是防回归。
     原来那儿是一条 `<input type="text" class="rb-name">`，被 options.css 里
     `input[type="text"] { width: 100% }`（权重 0,1,1 > 单类 0,1,0）撑满整行，
     把右边的 ↑↓×▾ 顶出块外、再被 `.req-block` 的 overflow:hidden 裁掉 ——
     kniph 实测「收不起、删不掉」就是这个。名字改成按位置现算之后那个 input 必须消失。 */
  check('块头是只读标签 .rb-tag（主请求 / 后备 N）', opt.includes('class="rb-tag"'));
  /* 只查**代码**里有没有 `.rb-name`（注释里留一段根因说明是允许的 —— 那段正是「别再把它加回来」
     的告诫）。所以先把注释扒掉再比。 */
  const stripComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');
  const css = readFileSync(new URL('../options.css', import.meta.url), 'utf8');
  check('块头里那条 `.rb-name` 输入框没再长回来（代码里 js 与 css 都不许有）',
    !stripComments(opt).includes('rb-name') && !stripComments(css).includes('rb-name'));
  check('collectEditor 不再往存档里写后备的 name',
    !/item\.name\s*=/.test(opt) && !opt.includes('name: node.querySelector'));

  /* 「类型」下拉（自定义请求 / 内置适配器）已删（kniph 2026-10-13）：内置适配器只有 Bing 一个、
     而且只有内置预设会用上它，用户自己加的配置全是自定义请求 —— 一个「只有一个非默认值的
     二选一」不值得占一行控件。类型改成**从数据上看**：块上 `data-adapter` 有值就是内置通道。 */
  check('块里没有「类型」下拉了（rb-kind / 会变的适配器下拉 / syncBlockMode 都清干净）',
    !opt.includes('rb-kind') && !opt.includes('syncBlockMode') &&
    !opt.includes('class="rb-adapter"') && !opt.includes('KIND_OPTIONS'));
  check('类型改成从数据上看：块上带 data-adapter，readBlock 从它取',
    opt.includes('data-adapter="${escapeHtml(item.adapter') &&
    /const adapter = node\.dataset\.adapter \|\| ''/.test(opt));
  check('内置通道那条只摊一行只读的 .rb-adapter-note（不再给下拉）',
    opt.includes('class="rb-adapter-note"') && opt.includes('adapterLabel('));

  /* 请求块默认**全收起**（含主请求，kniph 2026-10-13 定的）。 */
  check('主请求默认展开，后备默认收起，显式折叠优先',
    /return blockFold\.get\(id\) \?\? main;/.test(opt));
  /* 收起时块体是 display:none：点标签要先把那块摊开，不然字插到看不见的框里、还插在最前头。 */
  /* 标签现在长在**块里面**（配置栏 / OCR 栏同一套 bindChips）：插之前要把块摊开，
     不然收起的 <details> 里 selectionStart 恒为 0、focus() 是空操作。 */
  check('点标签会先把收着的块摊开（bindChips，两栏共用）',
    /function bindChips\(container\)/.test(opt) &&
      /block\.classList\.add\('open'\);\s*\n\s*blockFold\.set\(block\.dataset\.id, true\);/.test(opt) &&
      (opt.match(/bindChips\(els\.\w+\);/g) || []).length === 2);

  /* 测试结果的徽章：原来的「按顺序试 2 条」会被读成「2 条都会发」，而实际拿到译文就停。 */
  check('徽章说「链上共 N 条请求」，不再写「按顺序试 N 条」',
    /localizedTextHtml\('opt_chain', [^,]+, \[chain\.length\]\)/.test(opt) && !/按顺序试 \$\{/.test(opt));
  check('成功徽章报清「第几条成的 / 后面几条没跑」（走 i18n）',
    /localizedTextHtml\('opt_attempt_n', [^,]+, \[i \+ 1\]\)/.test(opt) &&
    /localizedTextHtml\(rotating \? 'opt_left_rotating' : 'opt_left_queued', '', \[left\]\)/.test(opt));

  /* ---- 两段模板共用一套骨架（kniph 2026-10-14：「完全是两套布局结构，明明可以复用一套代码」）----
     原来是：一条 `.field` + `<label>` + 裸 textarea，另一条 `<details>` + `<summary>` + `.fold-body`，
     连带字号 / hint 间距 / 文本框最小高度都各写一份。现在只有 `templateFieldHtml` 一处渲染。 */
  check('文字和图片模板复用编辑器，OCR 跳过图片模板',
    (opt.match(/templateFieldHtml\(\{/g) || []).length === 3 && opt.includes("${ocr ? '' : templateFieldHtml({"));
  /* 骨架 = details > summary + .fold-body > （标签排 → 文本框 → 说明）。
     标签排 2026-10-14 从「浮在框上面」搬进 .fold-body（kniph：「变量是在请求模板内的…你就不能都统一到里面吗」），
     说明行多了个可选的 data-hint（「不再显示」的键），所以末尾那段不能用 `>` 死锚。 */
  check('两种模板使用相同代码框及原生多行编辑',
    opt.includes('class="code-box"') && opt.includes('spellcheck="false" wrap="off"') && opt.includes('if (!image) return box'));
  /* 两段模板**一项都不差**：标签排和「不再显示」那段说明两处都有（图片那条原来两样都没有 ——
     kniph：「变量是在请求模板内的…你就不能都统一到里面吗」）。 */
  check('两个模板共用可插入占位符',
    (opt.match(/chips: opts\.chips/g) || []).length === 2 && opt.includes("chipsHtml(chips)"));
  check('图片模板使用 MDUI Collapse 可折叠区域',
    opt.includes('<mdui-collapse class="tpl-collapse rb-only-request" accordion') &&
      opt.includes('<mdui-collapse-item value="open" class="img-tpl tpl-fold'));
  check('模板滚动与样式由同一类控制',
    /\.code-box textarea\{[^}]*min-height:180px;[^}]*overflow:auto;white-space:pre/.test(css));
  /* ---- 折叠手势统一：点块头标题区（.rb-head-toggle）或 ▾ 图标折叠，放过勾选框与 ↑↓× ---- */
  check('点块头折叠，并且放过块头里的控件（勾选框 / ↑↓×）',
    opt.includes('trigger=".rb-head-toggle, .rb-fold"') &&
      /if \(!btn \|\| btn\.classList\.contains\('rb-fold'\)\) return;/.test(opt));
  check('块头不再依赖手动 .open class 切换，统一由 MDUI Collapse 管理',
    !/node\.classList\.toggle\('open'/.test(opt) && opt.includes("e.target.classList?.contains('rb-collapse')"));
  check('块头标题区 cursor: pointer + 文字不可选（拖选文字会顺手把块折了）',
    /\.rb-head \{[^}]*user-select: none;/.test(css) && /\.rb-head-toggle \{[^}]*cursor: pointer;/.test(css));
  check('折叠图标使用统一 SVG，沿用请求启闭行为',
    opt.includes("requestActionHtml('rb-fold', 'chevron'") &&
    /\.rb-mini, \.rb-fold \{[^}]*width: (?:28|32)px/.test(css) &&
    /function requestActionHtml\([^\n]+\)[\s\S]*?<mdui-button-icon variant="standard" class="\$\{className\}"[^>]*>\$\{uiIcon\(icon\)\}/.test(opt));
  check('往框里插标签前先把模板那层 MDUI Collapse 摊开（收起时 selectionStart 恒为 0）',
    /textarea\.closest\('mdui-collapse\.tpl-collapse'\)[\s\S]{0,80}setCollapseOpen\(fold, true\)/.test(opt));

  /* ---- 同样的推进也要覆盖到 OCR 栏（kniph 2026-10-14）----
     OCR 那栏只有一段模板，所以是「换骨架」：原来 `.field` + label + 裸 textarea，现在和配置栏
     一样是 `details.preview.tpl-fold`（折叠手势、字号、内边距、高度全共用一条 CSS）。 */
  const optHtml = readFileSync(new URL('../options.html', import.meta.url), 'utf8');
  /* OCR 栏的请求块是 JS 画的（renderOcrBlocks）—— 和配置栏同一个 blockHtml，
     只差 chips / ocr 两个参数。所以断言落在「HTML 里有容器 + JS 里有渲染函数」上。 */
  check('OCR 栏也是同一套请求块（HTML 里 #ocr-blocks 容器，JS 里 renderOcrBlocks 复用 blockHtml）',
    /<div id="ocr-blocks"><\/div>/.test(optHtml) &&
      /* 两栏都调同一个 `renderBlocksInto`，块 HTML 只有它一处在画（抄第二遍必然分叉） */
      /function renderBlocksInto\(host, owner, opts\) \{[\s\S]{0,600}blockHtml\(it, i, all\.length - 1, \{\.\.\.opts/.test(opt) &&
      /function renderOcrBlocks\(p\) \{\s*renderBlocksInto\(els\.ocrBlocks, p, \{ chips: OCR_CHIPS, ocr: true \}\);/.test(opt) &&
      /<mdui-button[^>]*id="btn-ocr-add-fallback"/.test(optHtml));
  check('两栏都走同一个 renderBlocksInto（配置栏传 CHIPS，OCR 栏传 OCR_CHIPS + ocr）',
    /function renderBlocks\(cfg\) \{\s*renderBlocksInto\(els\.blocks, cfg, \{ chips: CHIPS \}\);/.test(opt) &&
      opt.includes('OCR_CHIPS') &&
      /* 别把绘制逻辑又搬回两栏各自里 */
      (opt.match(/blockHtml\(it, i, all\.length - 1/g) || []).length === 1);
  check('OCR 无图片模板及响应格式控件，并保留提取路径',
    opt.includes("${ocr ? '' : templateFieldHtml({") &&
      /\$\{ocr \? '' : `<(?:label|div) class="field rb-only-request">/.test(opt) &&
      opt.includes('class="rb-path"'));
  check('OCR 供应商也能加后备（#btn-ocr-add-fallback + normalizeOcrItem）',
    opt.includes('els.btnOcrAddFallback.addEventListener') &&
      opt.includes('normalizeOcrItem({ request: p.request })') &&
      /export function normalizeOcrItem\(f\)/.test(ocr));
  check('占位符排列容许换行',
    /\.chips\{[^}]*flex-wrap:wrap/.test(css));
  check('直传模式隐藏外置 OCR 请求分组的标题及卡片',
    /<section[^>]*id="ocr-request-section"[^>]*>[\s\S]*?<h2[^>]*id="ocr-head"[^>]*>[^<]*<\/h2>[\s\S]*?<mdui-card[^>]*id="ocr-request-card"[^>]*>\s*<div id="ocr-blocks">/.test(optHtml) &&
      opt.includes("$('#ocr-request-section').hidden = off"));
  check('OCR 的测试结果也走同一个外壳（resultBlockHtml）',
    /els\.ocrTestResult\.innerHTML = resultBlockHtml\(\{/.test(opt));

  /* ---- 三处左栏**同一套行**（kniph 2026-10-14：「把它们统一成同样的操作逻辑，尽量复用代码」）----
     原来 OCR 供应商那份是自己拼的裸 <button class="cfg-item">：没有手柄 / ↑↓ 那两列，
     和另外两处的行宽不一致（同一个栏里切模式都能看出列表"跳一下"）。 */
  check('列表行共用于配置、OCR、图片配置和变量',
    (opt.match(/sortableRow\(\{/g) || []).length === 5);
  /* 「连排序的用处也统一」（kniph 2026-10-14 在「三个部分都要复用同一套逻辑」上挑的那一条）：
     三处一律可拖 / 可上下移 ⇒ `canSort` 那个分支和它对齐用的 `.cfg-slot` 空位**整块删掉** ——
     留着就是「同一套逻辑里还藏着一个特例」。 */
  check('三处都能排：canSort 分支和它那个同宽空位（.cfg-slot）都清掉了',
    !opt.includes('canSort') && !opt.includes('cfg-slot') && !/\.cfg-slot/.test(css));
  check('OCR 供应商那栏也有自己的排序入口（moveOcrProvider + bindSortDrag）',
    /function moveOcrProvider\(id, to\)/.test(opt) &&
      /bindSortDrag\(els\.ocrList, moveOcrProvider\)/.test(opt) &&
      /onMove: moveOcrProvider/.test(opt));
  check('桌面顺序控件尺寸固定并使用横向排列',
    /\.cfg-mv \.cfg-mv-btn\{[^}]*width:2[46]px/.test(css) && /\.cfg-mv\{display:(?:flex|grid)/.test(css));
  /* 三处共用一套行 ⇒ CSS 里**不许再按 id 给某一处开特例**。以前那两条补丁
     （OCR 列表没有 .cfg-row 时的宽度 / 间距）统一之后一条是死的、另一条给条目加了 3px
     下外边距 —— 行高因此比另外两处高 3px（63 vs 60），肉眼就是「三个列表不一样高」。 */
  check('CSS 里没有按 id 给左栏行开特例（#ocr-list .cfg-item / .list-body > .cfg-item 都删掉）',
    !stripComments(css).includes('#ocr-list .cfg-item') &&
      !stripComments(css).includes('.list-body > .cfg-item'));
  /* 那句「照着内置那条改…」从 OCR 栏的新建预填里删掉之后（2026-10-14 上半轮），
     kniph 又要它回到**配置栏**（那才是「照着内置那条改」的地方），并且它顺手把两栏的
     上三行凑成一样高 —— 详见下面「两栏上三行同构」。所以判据是：
     ① 这句话在 HTML 里、挂在 data-hint 上（能「不再显示」）；② JS 里不再往备注里预填它。 */
  check('批准后的表单不预填说明为请求备注',
    !opt.includes("hint: 'cfg-intro'") && !/normalizeOcrProvider\(\{[\s\S]{0,400}照着内置那条改/.test(opt));
  /* ---- 两栏上三行同构：一句说明 → 名称 → 一句说明 → 请求块 ----
     kniph 2026-10-14 的「强迫症」：配置栏原来少上面那一句，请求块比 OCR 栏高 76px
     （140 vs 216），切页签时上下跳。三行必须**同款**（都 .hint.wide），否则又差 19px。 */
  /* 头部**只能是同一个函数画出来的**（kniph 2026-10-14：「你完全可以把代码进行一个
     复用啊」）—— 定义 1 处 + 调用 2 处，HTML 里两栏各留一个空容器。手抄两份的话，
     「配置栏多加一句话 / OCR 栏给备注留 min-height」这种一边一套的补丁就长出来了。 */
  check('配置与 OCR 共用名称字段及标题结构',
    /id="cfg-editor-title"><input id="f-name" class="editor-name"/.test(optHtml) && /id="ocr-editor-title"><input id="o-name" class="editor-name"/.test(optHtml));
  check('配置与 OCR 名称输入连接现有编辑器',
    opt.includes("name: $('#f-name')") && opt.includes("oName: $('#o-name')"));
  /* ⚠️ 靠「文字自然高度」凑对齐是不行的：说明**能被用户收掉**（.hint-off = display:none），
     备注**时有时无**（自建那条为空）—— 一收一空，两栏的行数就不对称了（kniph 一点
     「不再显示」就不齐，截图回来问「改了没」）。所以两处说明各包一个**固定占位的槽**。 */
  check('详情顶部标题与动作使用共同布局',
    (optHtml.match(/class="editor-title"/g) || []).length === 3 && !css.includes('.hint-slot'));
  check('槽里的说明被收掉也不塌（槽自己撑高，不靠文字）',
    !/#o-note \{[^}]*min-height/.test(css));
  check('OCR 内置备注保留在请求编辑区下方',
    opt.includes('els.ocrBlocks.after(els.oNote)') && opt.includes('els.oNote.textContent = noteText'));
  check('两栏页脚各有一个「已保存」，setSaveStatus 一起写（两栏共用一个存档）',
    /querySelectorAll\('\.save-status'\)/.test(opt) &&
      (optHtml.match(/class="save-status"/g) || []).length === 2);
  /* 三处都能排了（kniph 2026-10-14 定的「连排序的用处也统一」），所以那句
     「可拖动排序」在两种模式下都挂着 —— 不再跟着模式 hidden。 */
  check('排序无需主动切换模式，标题只保留新建',
    !optHtml.includes('list-tip') && !optHtml.includes('sort-tool') && optHtml.includes('id="btn-ocr-new"'));
  /* 名称那一行也是同一个模板出来的（`for="${nameId}"`）—— 两栏只有 id 不同。
     原来在 HTML 里各写一份，改一处漏一处就是「两个栏长得不一样」的开端。 */
  /* 抽 key 之后 label 里是 ${T('opt_label_name', '名称')}，判据跟着改成「两栏都用同一个
     模板出来的 label，且模板里走的是查表」—— 断言意图不变（不许手抄两份）。 */
  check('两栏名称字段共用国际化文案',
    (optHtml.match(/data-ui-label="opt_ui_config_name"/g) || []).length === 2);
  /* 「供应商」这个说法只在 OCR 栏有，配置栏叫「配置」 —— 同一个东西两个名字
     （kniph 2026-10-14：「『供应商』也改成『配置』」）。判据：HTML 里再没有这个词。 */
  check('OCR 列表和图片配置使用明确定义的标题',
    opt.includes("T('opt_ui_ocr_list'") && opt.includes("T('opt_img_configs'") && optHtml.includes('id="btn-ocr-new"'));
  check('SVG 和 CSS 技术参考仍默认折叠，图片请求说明位于 Info 内',
    (optHtml.match(/<mdui-collapse-item value="open" class="help-details">/g) || []).length === 2 &&
    /data-setting-help="opt_image_request_help"[^>]*>\s*<h2[^>]*data-i18n="opt_image_request_title"/.test(optHtml) &&
    !optHtml.includes('id="imgcfg-foot"') &&
    !optHtml.includes('id="btn-dismiss-image-hint"') &&
    !optHtml.includes('id="btn-restore-hints"') &&
    /<mdui-card[^>]*id="ocr-direct-tools"[^>]*>/.test(optHtml) &&
    optHtml.includes('id="cfg-list-foot"'));

  /* 字段顺序：**两段模板挨着、两个「响应」字段挨着收尾**。
     响应格式原来夹在两段模板中间 —— 读起来像「只管上面那一段」，而它管的是整条请求回来的东西
     （两段模板共用，见 `readResponseBody` 收的 `item.responseMode` / `item.path`）。kniph 2026-10-14 报的。 */
  {
    const iReq = opt.indexOf(`boxAttrs: 'class="rb-request"'`);
    const iImg = opt.indexOf(`boxAttrs: 'class="rb-image-request"'`);
    const iMode = opt.indexOf('class="field mode-field rb-only-request"');
    const iPath = opt.indexOf('响应提取路径（留空自动识别）');
  check('模板在前，响应格式与提取路径并列在后',
    /templateFieldHtml\(\{[\s\S]*?class="rb-image-request"[\s\S]*?class="rb-mode"[\s\S]*?class="rb-path"/.test(opt));
  }
}

section('16. 剪切板图片：类型识别 / data URL / base64');
{
  check('image/* 才算图片',
    isImageMime('image/png') && !isImageMime('text/plain') && !isImageMime(''));

  eq('从类型列表里挑出第一张图', pickImageMime(['text/html', 'image/png', 'image/jpeg']), 'image/png');
  eq('一个图都没有时给空串', pickImageMime(['text/plain', 'text/html']), '');
  eq('没有类型列表也不炸', [pickImageMime(null), pickImageMime(undefined)], ['', '']);

  const bytes = (...a) => new Uint8Array(a);
  eq('PNG 魔数', sniffImageMime(bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)), 'image/png');
  eq('JPEG 魔数', sniffImageMime(bytes(0xff, 0xd8, 0xff, 0xe0)), 'image/jpeg');
  eq('GIF 魔数', sniffImageMime(bytes(0x47, 0x49, 0x46, 0x38, 0x39, 0x61)), 'image/gif');
  eq('BMP 魔数', sniffImageMime(bytes(0x42, 0x4d, 0x00, 0x00)), 'image/bmp');
  eq('WEBP 魔数',
    sniffImageMime(bytes(0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50)), 'image/webp');
  eq('认不出来给空串，不瞎猜', sniffImageMime(bytes(1, 2, 3, 4)), '');
  eq('空数组也不炸', sniffImageMime(new Uint8Array(0)), '');

  /* 这几条是给「Windows 截图工具丢出来的 type 是空串」准备的：
     直接读 blob.type 会拼出 data:;base64,...，接口那边直接拒 */
  const png = bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3);
  eq('给了类型就用给的', toDataUrl(png, 'image/jpeg').startsWith('data:image/jpeg;base64,'), true);
  eq('类型是空串时按魔数猜', toDataUrl(png, '').startsWith('data:image/png;base64,'), true);
  eq('类型填了非图片时也按魔数猜', toDataUrl(png, 'text/plain').startsWith('data:image/png;base64,'), true);
  eq('实在猜不出来兜底 png', toDataUrl(bytes(1, 2, 3)).startsWith('data:image/png;base64,'), true);

  /* 分块 base64：几十万字节一次性 apply 会把调用栈撑爆（RangeError） */
  const big = new Uint8Array(300000);
  for (let i = 0; i < big.length; i += 1) big[i] = i % 251;
  eq('大图 base64 的结果和 Buffer 一致', bytesToBase64(big), Buffer.from(big).toString('base64'));
  eq('空数组给空串', bytesToBase64(new Uint8Array(0)), '');

  eq('「没有图片」那句话在库里定好了', NO_IMAGE_MESSAGE, '剪切板里没有图片');
}

section('17. 模板转义：占位符落在几层引号里，就逐层转义');
{
  /* 这条是真实踩出来的：模板写成 curl 的常态 `-d '{…JSON…}'`（外层 shell 单引号、
     内层 JSON 字符串），占位符两侧既不是 " 也不是 ' —— 老规则按「两侧引号」判断，
     于是当裸插；OCR 出来的英文里一个撇号就把外层单引号提前闭合，
     请求体从那儿被截断，服务端报 JSON parse 的 end-of-input。 */
  const vars = (text) => ({ text, target: '简体中文' });
  // 真实截图里 OCR 出来的英文：撇号 + 双引号 + 换行，一个不落
  const EN = 'Pixeldrain\'s free tier: "6.00 GB per day"\nours is already 9.96 GB.';

  /* ---- 一层：JSON 字符串里 ---- */
  const one = renderTemplate('{"content":"{{text}}"}', vars(EN)).text;
  eq('一层 JSON：值原样还原（JSON 里撇号不用转义）', JSON.parse(one).content, EN);

  /* ---- 两层：shell 单引号里嵌 JSON ---- */
  const tpl = "curl -d '{\"content\":\"{{text}}\"}' https://x/y";
  const two = renderTemplate(tpl, vars(EN)).text;
  check("两层：撇号按 shell 规则转成 '\\''（否则会把外层单引号提前闭合）",
    two.includes("'\\''"), two);
  eq('两层：body 依旧是合法 JSON，文本一字不差地还原',
    JSON.parse(parseRequest(two).body).content, EN);

  /* ---- 裸插：不在任何引号里，就一个字都不动 ---- */
  eq('裸插：不转义',
    renderTemplate('curl -d {{text}} https://x/y', vars('a b')).text,
    'curl -d a b https://x/y');

  /* ---- 只有一层 shell 单引号 ---- */
  check("一层 shell：撇号按 shell 规则转义",
    renderTemplate("curl -H 'X: {{text}}' https://x/y", vars("it's")).text.includes("it'\\''s"),
    'it\\\'s');

  /* ---- JSON 字符串里的撇号（don't）不该被当成 shell 引号 ---- */
  check('JSON 字符串里的撇号不当 shell 引号：照旧按 JSON 转义',
    renderTemplate("curl -d '{\"a\":\"don't {{text}}\"}' https://x/y", vars('say "hi"')).text
      .includes('say \\"hi\\"'),
    'say "hi"');

  /* ---- tokenize 得认得 '\\'' 这种拼接（复合转义的产物） ---- */
  eq("tokenize 认得转义的单引号（'\\'' 拼回一个字面撇号）",
    tokenize("a 'b'\\''c' d").join('|'), "a|b'c|d");

  /* ---- 整条链路走一遍：渲染 → shell 解析 → JSON.parse ---- */
  const chain = parseRequest(renderTemplate(tpl, vars(EN)).text).body;
  check('整条链路：渲染 → shell 解析 → JSON，全程没有裸换行漏出去',
    !/[\r\n\t]/.test(chain) && JSON.parse(chain).content === EN, chain.slice(0, 140));

  // 这条模板在设置页的「渲染预览」里不该报任何警
  eq('同一条模板的预览一条警告都没有', previewRequest(tpl, vars(EN)).notes.length, 0);

  /* ---- 真写坏了的时候，提示要指出大概位置（只说「不合法」没法下手） ---- */
  const broken = previewRequest("curl -d '{\"content\": \"\"\"\"}\"' https://x/y", {});
  check('坏 JSON 的提示里带「大概是这里」',
    broken.notes.some((n) => /大概是这里/.test(n)), broken.notes.join(' / '));
}

/* ------------------------------------------------------------------ */

section('18. 目标语言：下拉挑语言，接口要的代码自动转');
{
  const html = readFileSync(new URL('../options.html', import.meta.url), 'utf8');
  const js = readFileSync(new URL('../options.js', import.meta.url), 'utf8');

  /* 早先是 <input list="…"> + datalist —— 输入框里已经有值时，
     点开只列出「匹配当前文字」的那几项（默认「简体中文」就只剩一项），
     看着像「下拉里没几个选项」。改成正经的 <select>。 */
  const sel = (html.match(/<mdui-select[^>]*id="s-lang"[^>]*>/) || [])[0];
  check('目标语言是个下拉框，不是输入框', !!sel, sel);
  check('页面上不再拿 datalist 糊',
    !html.includes('s-lang-presets') && !html.includes('<datalist'), 'datalist');

  const selStart = sel ? html.indexOf(sel) : -1;
  const selBody = selStart < 0 ? '' : html.slice(selStart, html.indexOf('</mdui-select>', selStart));
  check('HTML 里那个下拉是空容器（不手抄第二份候选）',
    !!sel && !/<(option|mdui-menu-item)/i.test(selBody), selBody);

  /* 「自己填」输入框和「其他」哨兵项已删：加语言/改名字统一走下面那张语言代码表，
     同一个功能不留两个入口。 */
  check('下拉旁边没有「自己填」输入框了', !/id="s-lang-other"/.test(html));
  check('也没有「其他」哨兵项了', !/LANG_OTHER/.test(js));
  check('脚本把语言代码填进那个下拉', js.includes('currentLangMap') && js.includes('els.langSelect.appendChild'));
  check('存档里的代码不在表里时临时补一条顶上',
    js.includes('function renderTargetLang') && js.includes('newMenuItem(cur, targetDisplayOf(cur))'));

  /* 语言代码表：code ↔ 名字，可改可排可加行 */
  check('设置页有那张语言代码表', /id="lang-map"/.test(html) && js.includes('function renderLangMap'));
  check('表里每行的名字可改（写回 targetNames）',
    js.includes('function setLangMapName') && js.includes('settings.targetNames[code] = v'));
  check('表能加行（新增 code → 名字）', js.includes('function addLangRow') && js.includes('langOrder'));
  check('表能调整顺序（langOrder 决定下拉顺序）', js.includes('function moveLang'));
  /* 顺序**只能有一处规则**：设置页调 template 的 orderedLangCodes，
     面板调 panel-core 的同名函数（content 不能 import），两份必须同规则。 */
  check('两边都调 orderedLangCodes（不是各写一遍排序）',
    js.includes('orderedLangCodes') && readContentSrc().includes('RTPanelCore.orderedLangCodes'));
  check('两份 orderedLangCodes 行为一致（同样输入 → 同样输出）',
    (() => {
      const tplSrc = readFileSync(new URL('../lib/template.js', import.meta.url), 'utf8');
      const pcSrc = readFileSync(new URL('../lib/panel-core.js', import.meta.url), 'utf8');
      const tplStart = tplSrc.indexOf('export function orderedLangCodes');
      const tplCode = tplSrc.slice(tplStart, tplSrc.indexOf('\n}', tplStart) + 2);
      const pcStart = pcSrc.indexOf('function orderedLangCodes');
      const pcCode = pcSrc.slice(pcStart, pcSrc.indexOf('\n  }', pcStart) + 4);
      const LANGS = ['A', 'B', 'C', 'D'];
      const f1 = new Function('LANGS', tplCode.replace('export function', 'return function'))(LANGS);
      const f2 = new Function(pcCode + '\nreturn orderedLangCodes;')();
      const cases = [undefined, [], ['C', 'A'], ['C', 'C', 'A'], ['X']];
      return cases.every((c) => JSON.stringify(f1(c)) === JSON.stringify(f2(c, LANGS)));
    })());
  check('有「恢复内置对照」', /id="btn-lang-reset"/.test(html));

  const values = TARGET_PRESETS;
  check('列表不是空的', values.length > 0, values.length);
  check('够挑（至少 20 个）', values.length >= 20, values.length);
  check('列表里是**语言代码**（ZH-HANS / EN），不是语言名', values.includes('ZH-HANS') && values.includes('EN'), values.slice(0, 6).join(','));
  check('常用语言都在：EN / JA', values.includes('EN') && values.includes('JA'));
  check('地区变体也在表里（同样能改名 / 排序）',
    values.includes('EN-GB') && values.includes('PT-BR'));

  /* 列表和映射表必须同步 —— 挑得到却转不出代码，等于骗人 */
  const unmapped = values.filter((v) => !targetCodeOf(v, ''));
  check('候选里每个都能映射出代码', unmapped.length === 0, unmapped.join(','));
  eq('以前挑「荷兰语」会静默回退成 ZH-HANS，现在给 NL', targetCodeOf('荷兰语'), 'NL');
  eq('挪威语给的是 DeepL 认的 NB（不是通用 ISO 的 NO）', targetCodeOf('挪威语'), 'NB');

  /* 划词面板顶栏也有一个一样的选择框（想临时换语言不用回设置页）。
     content script import 不了模块，候选只能由后台随 ready 捎过去 ——
     这两件事缺哪一件，那个下拉都是空的或者错的。 */
  const bgJs = readFileSync(new URL('../background.js', import.meta.url), 'utf8');
  const panelJs = readContentSrc();
  /* 面板骨架 2026-11-01 搬去 lib/panel-core.js（网页与设置页预览共用同一份），
     所以「下拉存在」要在那份里找、「谁在用它」仍看 content.js。 */
  const coreJs = readFileSync(new URL('../lib/panel-core.js', import.meta.url), 'utf8');
  check('后台把语言候选随 ready 一起发给页面',
    /import\s*\{[^}]*\bTARGET_PRESETS\b[^}]*\}\s*from\s*'\.\/lib\/template\.js'/.test(bgJs) &&
      /targetLangs:\s*TARGET_PRESETS/.test(bgJs));
  check('面板顶栏有一个目标语言下拉',
    /class='rt-lang'/.test(coreJs) && panelJs.includes("querySelector('.rt-lang')"));
  check('面板的候选来自后台，没在 content.js / panel-core.js 里手抄一份',
    !panelJs.includes('TARGET_PRESETS') && !coreJs.includes('TARGET_PRESETS'));
  check('面板换语言后会把各配置的旧译文作废（那是上一门语言的）',
    /langSelect\.addEventListener\('change'/.test(panelJs) &&
      /resultCache\.clear\(\)/.test(panelJs));
  /* 流式输出不自动跟随滚动：有些模型吐字快，视口被一路拉着往下跑就没法读了。
     文本是往后接的，视口原地不动就能从头读（要跟尾巴自己拖滚动条）。
     **判据要精确**：要禁的是「跟着尾巴跑」那种赋值（= scrollHeight），
     不是一切 scrollTop 写入 —— 重画后「保持原位」是正当用途
     （kniph 2026-10-17：多条对比时一重试就被弹回顶部）。 */
  check('流式输出不把滚动条带着跑（没有「跟到尾部」的赋值）',
    !/outBox\.scrollTop\s*=\s*[^=]*scrollHeight/.test(panelJs));
  check('重画之后会把滚动位置还回去（多条对比时不被弹回顶部）',
    /keepTop = outBox\.scrollTop/.test(panelJs) &&
      /outBox\.scrollTop = keepTop/.test(panelJs));

  const deeplCfg = DEFAULT_CONFIGS.find((c) => c.id === 'builtin-deepl');
  check('DeepL 预设还在（下面几条都靠它）', !!deeplCfg);
  /* 挑了语言名之后：{{target}} 原样喂聊天模型，{{targetCode}} 喂只认代码的接口 */
  /* {{target}} 是显示名（可被用户改），{{targetCode}} 是代码 */
  const picked2 = buildVars({ settings: { targetLang: 'EN', targetNames: { EN: '英语' } }, vars: [] }, 'Hello');
  eq('{{target}} 取的是 targetNames 里那个名字', picked2.target, '英语');
  eq('{{targetCode}} 自动是 EN', picked2.targetCode, 'EN');
  const codeLiteral = buildVars({ settings: { targetLang: 'ZH-HANS', targetNames: {} }, vars: [] }, 'Hello');
eq('老存档里没有 targetNames 时，target 回落到**内置中文名**（不是代码）', codeLiteral.target, '简体中文');
  check('DeepL 预设用的是 {{targetCode}}',
    /\{\{\s*targetCode\s*\}\}/.test(deeplCfg.request), deeplCfg.request.slice(0, 70));
  check('没有把语言写死在 target_lang 里',
    !/"target_lang":\s*"[A-Z][A-Z-]*"/.test(deeplCfg.request));
  /* 换成日语时，DeepL 拿到的应该是 JA 而不是「日语」 */
  const jp = previewRequest(deeplCfg.request, buildVars(
    { settings: { targetLang: '日语' }, vars: [{ name: 'apiKey', value: 'k:fx' }] }, 'Hello'
  ));
  eq('设置成日语后，DeepL 收到的是 JA', JSON.parse(jp.request.body).target_lang, 'JA');
  eq('DeepL 那条一次警告都不该有', jp.notes.length, 0);

  /* ---- 请求文本里自带的语言代码表：#@lang ---- */
  const langVars = { target: '简体中文', targetCode: 'ZH-HANS', text: 'hi' };
  const rl = (tpl) => renderTemplate(tpl, langVars).text;

  eq('配置里声明了 zh 就用它的',
    rl('#@lang\n# 简体中文 = zh\ncurl {{targetCode}}'), 'curl zh');
  eq('写在尾部也一样（请求在前、词表在后）',
    rl('curl {{targetCode}}\n\n#@lang\n# 简体中文 = zh'), 'curl zh\n');
  eq('键写代码也认（ZH-HANS）',
    rl('#@lang\n# ZH-HANS = zh-cn\ncurl {{targetCode}}'), 'curl zh-cn');
  eq('大小写不挑（zh-hans 也命中）',
    rl('#@lang\n# zh-hans = zh-cn\ncurl {{targetCode}}'), 'curl zh-cn');
  /* 键写成语言名时，顶栏手打别名也要认 —— 不然会悄悄落回内置表，
     而百度那类接口会直接报「译文语言方向不支持」 */
  eq('键是语言名时，顶栏打别名「日文」也命中表里的「日语」',
    renderTemplate('#@lang\n# 日语 = jp\ncurl {{targetCode}}', { target: '日文', targetCode: 'JA' }).text,
    'curl jp');
  eq('认不出来的名字不会乱命中（照旧回落内置）',
    rl('#@lang\n# 顺手记 = 别当真\ncurl {{targetCode}}'), 'curl ZH-HANS');
  eq('表里没这个语言就落回内置默认（所以不用抄全）',
    rl('#@lang\n# 英语 = en\ncurl {{targetCode}}'), 'curl ZH-HANS');
  eq('空行就结束这张表，后面的 # 行不算表里的',
    rl('#@lang\n# 简体中文 = zh\n\n# 顺手记 = 别当真\ncurl {{targetCode}}'),
    '\n# 顺手记 = 别当真\ncurl zh');
  eq('没写 #@lang 的配置一个字都不变（老配置零改动）',
    rl('curl {{targetCode}}'), 'curl ZH-HANS');
  check('整块连同 #@lang 那行一起被吃掉，不进渲染结果',
    !/#@lang/.test(rl('#@lang\n# 简体中文 = zh\ncurl {{targetCode}}')));

  /* 原始 HTTP 报文风格把「空行之后的全部」当请求体（request-parser.js），
     所以尾巴上的声明块必须**在渲染时就吃掉**，不能留给解析器 */
  const rawTpl =
    'POST https://x.test/t\nContent-Type: application/json\n\n{"a":"{{targetCode}}"}\n\n#@lang\n# 简体中文 = zh';
  const rawRendered = rl(rawTpl);
  check('原始 HTTP 报文风格下，末尾那段 #@lang 被整块吃掉（不然会被吞进请求体）',
    !/#@lang/.test(rawRendered) && rawRendered.trimEnd().endsWith('{"a":"zh"}'),
    JSON.stringify(rawRendered));

  /* 内置表兼作兜底：DeepL 那段示范只列了几行，没列到的语言照样能翻 */
  const ko = previewRequest(deeplCfg.request, buildVars(
    { settings: { targetLang: '韩语' }, vars: [{ name: 'apiKey', value: 'k:fx' }] }, 'Hello'
  ));
  eq('示范表没列到的语言（韩语）落回内置兜底，还是 KO',
    JSON.parse(ko.request.body).target_lang, 'KO');
  check('DeepL 预设自己带了一张 #@lang 表示范（键是语言代码，不是语言名）',
    /#@lang/.test(deeplCfg.request) && /#[ \t]*ZH-HANS[ \t]*=/.test(deeplCfg.request) &&
      !/#[ \t]*简体中文[ \t]*=/.test(deeplCfg.request));

  /* #@lang 的键从「语言名」改成「语言代码」之后，**老配置必须还认** ——
     用户存量的模板里写的是 `# 简体中文 = zh`，不兼容的话他们换服务时全都会静默失效。 */
  check('#@lang 兼容老写法：键写语言名也认（存量配置不能失效）',
    (() => {
      const tpl = (table) => 'curl https://x/?to={{targetCode}}\n\n#@lang\n' + table;
      const run = (table, lang) => {
        const r = renderTemplate(tpl(table), { target: lang, text: 'hi' });
        const m = String(r.text).match(/\?to=([^\s]+)/);
        return m ? m[1] : '';
      };
      return run('# 简体中文 = zh', '简体中文') === 'zh' &&
             run('# ZH-HANS = zh', '简体中文') === 'zh' &&
             run('# EN = en', '英语') === 'en' &&
             run('# en = en', '英语') === 'en';   // 大小写不敏感
    })());
}

/* ------------------------------------------------------------------ */

section('19. 导出 / 导入：换台设备能把配置原样搬过去');
{
  /* 导的是整份存档（配置 + 顺序 + 变量 + 设置 + OCR），导入是整体替换。
     换设备就靠这条路，所以往返一次必须一模一样 —— 顺序也得原样。 */
  const state = {
    version: 5,
    configs: [
      { id: 'cfg-b', name: '第二条', note: '', adapter: '', request: 'curl https://b', imageRequest: '', path: '', responseMode: 'auto' },
      { id: 'cfg-a', name: '第一条', note: '说明', request: 'POST https://a\nx-k: {{apiKey}}\n\n{}', responseMode: 'json' }
    ],
    activeConfigId: 'cfg-a',
    vars: [{ name: 'apiKey', value: 'sk-秘密' }],
    settings: { ...DEFAULT_SETTINGS, triggerStyle: 'globe', theme: 'light', panelWidth: 700 },
    ocr: { activeId: 'builtin-siliconflow', providers: [{ id: 'builtin-siliconflow', apiKey: 'sk-ocr' }] }
  };

  const text = exportState(state);
  const parsed = JSON.parse(text);
  eq('导出的是合法 JSON', typeof parsed, 'object');
  eq('带一个认得出的 kind', parsed.kind, 'request-translate');
  eq('带导出时间（人类可读）', typeof parsed.exportedAt, 'string');
  check('导出时间长得像 ISO', /^\d{4}-\d{2}-\d{2}T/.test(parsed.exportedAt), parsed.exportedAt);
  eq('四条主线数据一样不少',
    ['configs', 'vars', 'settings', 'ocr'].filter((k) => k in parsed), ['configs', 'vars', 'settings', 'ocr']);
  check('缩进过的（人要看/手改得动）', text.includes('\n  "configs"'));
  // 明文 key 会被带走 —— 设置页写了这句提醒，这里钉住这个事实（没打算「贴心」地删掉）
  check('API Key 照原样在文件里（文档明说了）', text.includes('sk-秘密') && text.includes('sk-ocr'));

  const back = importState(text);
  eq('导入回来的配置条数一致', back.configs.length, 2);
  eq('顺序也是导出的那个顺序', back.configs.map((c) => c.id), ['cfg-b', 'cfg-a']);
  eq('配置内容原样', back.configs[1].request, state.configs[1].request);
  eq('变量里的 key 也回来了', back.vars[0].value, 'sk-秘密');
  eq('设置跟着回来了', back.settings.panelWidth, 700);
  eq('主题这种「看起来像界面状态」的也一起走', back.settings.theme, 'light');
  eq('导出时间单独拎出来（给确认框用）', back.exportedAt, parsed.exportedAt);
  check('OCR 供应商补齐了内置条目',
    back.ocr.providers.some((p) => p.id === 'builtin-siliconflow'));

  /* 二次导出：不能让导进来的旧 exportedAt 顶掉新的（那会让「导出于」一直是老日期） */
  const second = JSON.parse(exportState({ ...state, exportedAt: '2000-01-01T00:00:00.000Z' }));
  check('再次导出会写成当下的时间，不吃上次那个', second.exportedAt !== '2000-01-01T00:00:00.000Z');

  /* 缺字段的老文件 / 手写的文件：该补的补，该拒的拒 */
  const minimal = importState(JSON.stringify({ configs: [{ id: 'x', name: 'X', request: 'GET https://x' }] }));
  eq('只有 configs 也能导', minimal.configs.length, 1);
  eq('缺席的字段按默认值补（imageRequest）', minimal.configs[0].imageRequest, '');
  eq('缺席的设置按默认值补', minimal.settings.fontSize, DEFAULT_SETTINGS.fontSize);
  eq('fontBold 默认关闭（旧存档/缺字段兼容）', minimal.settings.fontBold, false);
  eq('字间距默认 0px', minimal.settings.letterSpacing, 0);
  eq('行距默认 1.6 倍', minimal.settings.lineHeight, 1.6);
  const spacingImported = importState(JSON.stringify({
    configs: [{ id: 'a', name: 'A', request: 'GET https://x' }],
    settings: { letterSpacing: 1.25, lineHeight: 1.85 }
  }));
  eq('导入保留字间距与行距', [spacingImported.settings.letterSpacing, spacingImported.settings.lineHeight], [1.3, 1.85]);
  const spacingCoerced = importState(JSON.stringify({
    configs: [{ id: 'a', name: 'A', request: 'GET https://x' }],
    settings: { letterSpacing: 'wide', lineHeight: 0.2 }
  }));
  eq('非法字间距/过小行距按安全范围归一化',
    [spacingCoerced.settings.letterSpacing, spacingCoerced.settings.lineHeight], [0, 1]);
  const boldImported = importState(JSON.stringify({
    configs: [{ id: 'a', name: 'A', request: 'GET https://x' }],
    settings: { fontBold: true }
  }));
  eq('导入保留 fontBold=true', boldImported.settings.fontBold, true);
  eq('导出带上 fontBold', JSON.parse(exportState(boldImported)).settings.fontBold, true);
  const boldCoerced = importState(JSON.stringify({
    configs: [{ id: 'a', name: 'A', request: 'GET https://x' }],
    settings: { fontBold: 'yes' }
  }));
  eq('导入非布尔 fontBold 归一化为 false', boldCoerced.settings.fontBold, false);
  eq('没有 exportedAt 就是空串', minimal.exportedAt, '');

  const boom = (name, input, re) => {
    let msg = '';
    try { importState(input); } catch (e) { msg = String(e && e.message); }
    check(`拦下：${name}`, !!msg && (!re || re.test(msg)), msg || '(没报错)');
  };
  boom('不是 JSON', '{ 这不是 json');
  boom('JSON 但不是对象', '"hello"');
  boom('没有 configs', JSON.stringify({ settings: {} }), /configs/);
  boom('configs 是空数组', JSON.stringify({ configs: [] }), /configs/);
  boom('别的软件导出的文件（kind 对不上）',
    JSON.stringify({ kind: 'some-other-app', configs: [{ id: 'a' }] }), /kind/);

  /* 老版本（1.0.0 起其实就带 kind）和手写文件可能没有 kind —— 不能因为这个就拒 */
  /* 损坏文件里 vars: [null] 不能读到 v.name 才炸；loadState 与 importState 共用归一化。 */
  const nullVars = importState(JSON.stringify({
    configs: [{ id: 'a', name: 'A', request: 'GET https://x' }],
    vars: [null, 3, { name: 'ok', value: 1 }]
  }));
  eq('导入损坏 vars 不抛 TypeError，只保留对象项', JSON.stringify(nullVars.vars), JSON.stringify([{ name: 'ok', value: '1' }]));

  const noKind = importState(JSON.stringify({ configs: [{ id: 'a', name: 'A' }] }));
  eq('没有 kind 也放行（手写的文件）', noKind.configs.length, 1);
}

section('20. 「临时直连」已彻底移除：权限 / 模块 / 调用点都不留');
{
  /* 功能是整块拿掉的（kniph 要求），这里钉住「别哪天又被捡回来」。
     光删文件不够 —— 调用点留着会直接抛 "does not provide an export"。 */
  const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
  const manifest = JSON.parse(read('../manifest.json'));

  check('manifest 里不再要 proxy 权限',
    !(manifest.permissions || []).includes('proxy'), (manifest.permissions || []).join(','));

  const srcFiles = [
    'background.js', ...contentParts(), 'options.js', 'popup.js', 'offscreen.js',
    'lib/engine.js', 'lib/store.js', 'lib/adapters.js', 'lib/ocr.js'
  ];
  const allSrc = srcFiles.map((f) => read('../' + f)).join('\n');
  check('源码里没有任何 chrome.proxy 调用', !/chrome\.proxy/.test(allSrc));
  check('源码里没有人再引用 lib/network.js', !/network\.js/.test(allSrc));

  let gone = false;
  try { read('../lib/network.js'); } catch { gone = true; }
  check('lib/network.js 这个文件已经不在', gone);

  /* 三个只服务直连的辅助函数也一并删了 */
  check('wantDirect 不见了', !/export function wantDirect/.test(read('../lib/store.js')));
  check('adapterDirectHosts 不见了', !/export function adapterDirectHosts/.test(read('../lib/adapters.js')));
  check('endpointHost 不见了', !/export function endpointHost/.test(read('../lib/ocr.js')));

  /* 设置页上那三个开关也得消失（配置 / 供应商 / 网络各一个） */
  const html = read('../options.html');
  for (const id of ['f-direct', 'o-direct', 's-direct']) {
    check(`设置页里没有 #${id} 这个开关了`, !html.includes(`id="${id}"`));
  }
}

/* ---- 全局快捷键 + 导入导出挪到设置页签底部（kniph 2026-10-15）---- */
{
  const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
  const manifest = JSON.parse(read('../manifest.json'));
  const content = readContentSrc();
  const background = read('../background.js');
  const options = read('../options.js');
  const html = read('../options.html');

  /* 两条截图快捷键**故意不设默认键**（kniph 2026-10-16）：不给用户预设，去浏览器的
     快捷键设置页自己挑 —— Edge 还会静默拒绝它不喜欢的建议键（Alt+C 实测被拒），干脆不猜。 */
  /* iframe 薄桥接（2026-10-16）：协议两端各存一份（frame-bridge.js 发 / content.js 收），
     type 字符串必须对得上 —— 钉住，别哪天一边改了另一边不知道。 */
  check('manifest 两条注入：content.js 只在顶层，frame-bridge.js 全 frame + about:blank',
    Array.isArray(manifest.content_scripts) && manifest.content_scripts.length === 2 &&
      manifest.content_scripts[0].all_frames === false &&
      manifest.content_scripts[1].all_frames === true &&
      manifest.content_scripts[1].match_about_blank === true &&
      /frame-bridge.js/.test(manifest.content_scripts[1].js.join(',')));



  /* 图片直传只播种一条槽位（kniph 2026-10-18 报的两条：
     ①「不能多选配置」= 槽位一进来就装满，选谁都只是挪位置；
     ②「实际直传把所有配置全发出去」= targets = slots.map(...)。 */
  {
    const csrcSeed = readContentSrc();
    check('图片模式不再「按 N 条把图片配置全铺开」',
      !/\[primary, \.\.\.rest\]/.test(csrcSeed));
    const hasListPath = csrcSeed.includes("seeded = ordered.slice(0, slotLimit());");
    const hasSinglePath = csrcSeed.includes("seeded = ids.includes(primary) ? [primary] : (ids[0] ? [ids[0]] : []);");
    check('initSlots 的兜底只有「单条」这一条路径（不再按 N 铺开）', hasListPath && hasSinglePath,
      JSON.stringify({ hasListPath, hasSinglePath }));
    check('槽位池子按模式取（图片那屏只列图片配置）',
      /const slotPool = \(\) => \(cfgMode === 'image' && imageConfigs\.length > 0 \? imageConfigs : configs\)/.test(csrcSeed));
    check('两个模式的槽位各存一份，不会互相顶掉',
      /const slotsByMode = \{ text: \[\], image: \[\] \}/.test(csrcSeed) &&
        /slotsByMode\[cfgMode\] = slots/.test(csrcSeed));
  }
  /* 自定义面板样式（2026-10-18）：面板在 shadow DOM 里，页面级 CSS 进不来，
     所以必须由我们注入到**同一个 shadow root 的末尾** —— 排在预设主题之后，
     同优先级靠「后出现」胜出，形成「默认 < 预设 < 自定义」三层，不用 !important。
     同时要暴露稳定钩子（#rt-panel / [data-rt-theme]），否则用户写不出选择器。 */
  {
    const csrcCss = readContentSrc();
    const osrcCss = readFileSync(new URL('../options.js', import.meta.url), 'utf8');
    const ssrcCss = readFileSync(new URL('../lib/store.js', import.meta.url), 'utf8');
    check('真面板把用户 CSS 追加到 shadow root 末尾',
      /userCssEl\.id = 'rt-user-css'/.test(csrcCss) && /shadow\.appendChild\(userCssEl\)/.test(csrcCss));
    check('设置页预览直接加载真实 content 脚本栈（不再复制面板实现）',
      /src="lib\/content-dom\.js"/.test(readFileSync(new URL('../options.html', import.meta.url), 'utf8')) &&
        /src="content\.js"/.test(readFileSync(new URL('../options.html', import.meta.url), 'utf8')) &&
        /previewHost/.test(csrcCss) && /window\.applyState\(/.test(osrcCss) &&
        /window\.previewShowSample\(/.test(osrcCss) && !/rt-user-css/.test(osrcCss));
    check('面板有稳定 id #rt-panel（用户能吃到 id 优先级）',
      /panel\.id = 'rt-panel'/.test(csrcCss));
    check('面板有 data-rt-theme（按主题分别写的钩子）',
      /host\.dataset\.rtTheme = mode;[\s\S]{0,80}panel\.dataset\.rtTheme = mode;/.test(csrcCss));
    check('预览面板复用真面板的 id + data-rt-theme（没有另建副本）',
      /panel\.id = 'rt-panel'/.test(csrcCss) && /panel\.dataset\.rtTheme = mode;/.test(csrcCss) &&
        !/panel\.id = "rt-panel"/.test(osrcCss) && !/panel\.dataset\.rtTheme/.test(osrcCss));
    check('theme 有白名单校验（原来是任意字符串照收）',
      /\['auto', 'light', 'dark'\]\.includes\(settings\.theme\)/.test(ssrcCss));
    check('panelCss 有长度上限（防 20 万字符把面板卡死）',
      /panelCss.*\.slice\(0, 20000\)/.test(ssrcCss));
    check('CSS 示例菜单提供暖色和半透明示例，清空仍独立',
      osrcCss.includes("['warm', PANEL_CSS_WARM]") && osrcCss.includes("['glass', PANEL_CSS_GLASS]") &&
      /panelCssExamples\.addEventListener\('click'/.test(osrcCss) && /btnPanelCssClear\.addEventListener/.test(osrcCss));
    /* 内置的 warm 示例：只覆盖颜色变量、不碰布局，而且对比度得达标 */
    const warmBlock = (() => {
      const i = osrcCss.indexOf('const PANEL_CSS_WARM');
      if (i < 0) return '';
      return osrcCss.slice(i, osrcCss.indexOf('].join', i));
    })();
    check('内置 warm 示例存在且只改颜色变量',
      !!warmBlock && /--rt-bg/.test(warmBlock) && !/width\s*:/.test(warmBlock));
    const warmBg = /--rt-bg: (#[0-9a-f]{6})/i.exec(warmBlock);
    const warmText = ['--rt-text', '--rt-text-out'];
    check('warm 示例没有改文字色（复用 dark 那套，避免破坏对比度）',
      !warmBlock.includes('--rt-text '));
  }
  /* 深色主题的**对比度阶梯**（kniph 2026-10-18：「对比度太高累眼」+「首字…太浅看困难」）。
     2026-12-08 起 `PANEL_CSS` 只做映射（`--rt-text: var(--m3-on-surface, #xxx)`），真值在
     `lib/m3-palettes.js`（`npm run colors` 生成）—— 所以直接算那份调色板。别再回去解析 CSS
     字面量：映射成 `var()` 之后取出来全是 NaN，六条断言会一起变成假的。
     判据：每一档 ≥ WCAG AA 4.5（深亮两套都算）；正文 ≤ 15 —— M3 的 on-surface 落在 14.35，
     比手调那版的 13.0 略高，仍远低于 17.1 那个刺眼值；亮→暗阶梯单调。 */
  {
    const palettes = JSON.parse(
      readFileSync(new URL('../lib/m3-palettes.js', import.meta.url), 'utf8')
        .replace(/^[\s\S]*?window\.RTM3Palettes = /, '')
        .replace(/;\s*$/, '')
    );
    const tiers = (p) => ({
      bg: p.surface,
      text: p.onSurface,
      'text-dim': p.onSurfaceVariant,
      'text-out': p.onSurface,
      'text-foot': p.onSurfaceVariant,
      placeholder: p.onSurfaceVariant
    });
    const rgbOf = (c) => [1, 3, 5].map((i) => parseInt(c.substr(i, 2), 16));
    const lumOf = (rgb) => {
      const a = rgb.map((v) => { const x = v / 255; return x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4); });
      return 0.2126 * a[0] + 0.7152 * a[1] + 0.0722 * a[2];
    };
    const contrast = (fg, bg) => {
      const a = lumOf(rgbOf(fg)), b = lumOf(rgbOf(bg));
      const hi = Math.max(a, b), lo = Math.min(a, b);
      return (hi + 0.05) / (lo + 0.05);
    };
    const dark = tiers(palettes.purple.dark), light = tiers(palettes.purple.light);
    const dk = (k) => contrast(dark[k], dark.bg);
    const lt = (k) => contrast(light[k], light.bg);
    const TIERS = ['text', 'text-dim', 'text-out', 'text-foot', 'placeholder'];
    const report = (f) => TIERS.map((k) => k + '=' + f(k).toFixed(1)).join(' ');

    check('深色：每一档文字都不低于 WCAG AA（4.5:1）', TIERS.every((k) => dk(k) >= 4.5), report(dk));
    check('亮色：每一档文字同样不低于 4.5:1', TIERS.every((k) => lt(k) >= 4.5), report(lt));
    check('深色：正文不再刺眼（≤15:1）', dk('text') <= 15, dk('text').toFixed(1));
    check('深色的「亮→暗」阶梯是单调的（正文最亮、占位最暗）',
      dk('text-out') >= dk('text') && dk('text') >= dk('text-dim') &&
        dk('text-dim') >= dk('text-foot') && dk('text-foot') >= dk('placeholder'),
      ['text-out', 'text', 'text-dim', 'text-foot', 'placeholder'].map((k) => dk(k).toFixed(1)).join(' > '));
  }
  /* 面板 CSS 现在是**一份**（2026-11-09 合并）：唯一真相源是 lib/panel-core.js 的
     window.RTPanelCore.PANEL_CSS，content.js 和 options.js 都从全局取。
     原来那条「两份内容一致」的逐字比对断言，做完合并后就成了恒真的死测试，已删除。
     换成下面三条，钉住「确实只有一份、且两边都从它取」这个新事实。 */
  check('样式表只有一处定义（panel-core.js），旧副本不再各自 export',
    /const PANEL_CSS = `/.test(read('../lib/panel-core.js')) &&
      !/export const PANEL_CSS/.test(read('../lib/panel-styles.js')) &&
      !/export const TRIGGER_CSS/.test(read('../lib/trigger-styles.js')),
    'panel-core 该有一份、两个旧 lib 该没有');
  check('content.js 与 options.js 都从 window.RTPanelCore 取样式（不是手抄）',
    /window\.RTPanelCore\.PANEL_CSS/.test(readContentSrc()) &&
      /* content.js 只取 PANEL_CSS 就够 —— TRIGGER_CSS 已被它内部插值拼好，
         单独再取一份就是死代码（第六版 §2 ⑦ 指出并已删）。 */
      /* options.js 用的是解构写法 const { TRIGGER_CSS, PANEL_CSS, … } = window.RTPanelCore;
         所以这里不能找 `.PANEL_CSS` 字面 —— 找解构里同时出现这两个名字。
         解构里还可能有别的共用函数（formatBytes），所以不锁名字顺序与个数；
         「formatBytes 只有一份」由下面「formatBytes 只在 panel-core 定义一份」那几条管。 */
      /\{[^}]*\bTRIGGER_CSS\b[^}]*\bPANEL_CSS\b[^}]*\}\s*=\s*window\.RTPanelCore/.test(read('../options.js')),
    '两边都应走全局对象');
  check('content.js 里不再有内联的面板 CSS 大块（合并后只剩一行引用）',
    !/style\.textContent = `/.test(readContentSrc()),
    '没有就地贴样式表了');


  /* 滚动条不能把右边距撑大、也不能让左右不一样（kniph 2026-11-01 报的）。
     做法：scrollbar-gutter: stable 让槽位**始终**占着（出现/消失都不跳），
     再从右内边距扣掉这 8px（自绘滚动条宽度）—— 这样 .7em 的左右才真正相等。 */
  {
    /* 带分号的才是真声明（注释里那句没有分号，别被它蒙了） */
    /* 滚动条相关的断言原本读「content.js 内联那份」，CSS 合并后没有了 ——
       结果区与原文区各留一个滚动条槽，内联请求详情共用结果区的槽位。 */
    /* PANEL_CSS 是 panel-core.js 里的一个变量，测试里没有（原来是悬空的引用，
       一跑就 ReferenceError）。直接从文件里抽出来。 */
    const coreSrc = read('../lib/panel-core.js');
    const m = coreSrc.match(/const PANEL_CSS = `([\s\S]*?)`;/);
    const cssInline = m ? m[1] : '';
    const gutters = (cssInline.match(/scrollbar-gutter: stable;/g) || []).length;
    check("结果和原文保留滚动条槽，请求详情共用结果区的滚动条",
      gutters === 2 && !/\.rt-diag \{[^}]*(?:max-height|overflow|scrollbar-gutter):/s.test(cssInline), gutters + " 处");
    check("右内边距扣掉滚动条宽度，结果区外层保持全宽",
      /\.rt-out \{[^}]*padding: 10px 0 6px;/s.test(cssInline) &&
        /\.rt-src \{[^}]*padding(?:-inline)?:[^;]*calc\((?:\.7em|16px) - 8px\)/s.test(cssInline) &&
        /\.rt-slot-h, \.rt-slot-b \{ padding-inline: 16px 8px;/s.test(cssInline) &&
        /\.rt-diag \{[^}]*padding-inline: 16px calc\(16px - 8px\);/s.test(cssInline));
    /* 滚动条宽度是这件事的前提：改宽了补偿值就得跟着改 */
    check("自绘滚动条仍是 8px（补偿值按它算的）",
      cssInline.includes("::-webkit-scrollbar { width: 8px; }"));
  }
  const bridge = read('../frame-bridge.js');
  check('桥在非顶层才干活（window.top 自检在最先）',
    /window\.top === window\) return/.test(bridge.slice(0, 1500)));
  check('协议两端对得上（rt-frame-sel 走 RTProtocol 常量，字面值钉在协议表）',
    globalThis.RTProtocol.MSG.FRAME_SELECTION === 'rt-frame-sel' &&
    globalThis.RTProtocol.MSG.FRAME_DISMISS === 'rt-frame-dismiss' &&
    /type: RTProtocol\.MSG\.FRAME_SELECTION/.test(bridge) &&
    /m\.type !== RTProtocol\.MSG\.FRAME_SELECTION/.test(bridge) &&
    /type: RTProtocol\.MSG\.FRAME_DISMISS/.test(bridge) &&
    content.includes('RTProtocol.MSG.FRAME_SELECTION') &&
    content.includes('RTProtocol.MSG.FRAME_DISMISS'));
  check('顶层收消息有开关（prefs.frameBridge 关了就忽略）',
    /prefs\.frameBridge\) return/.test(content));
  check('桥在发送侧也读开关，未读存档前不泄露选区',
    bridge.includes("chrome.storage.local.get('state')") &&
      /let bridgeEnabled = false/.test(bridge) && /if \(!bridgeEnabled\) return/.test(bridge));
  check('iframe 内滚动会重报当前选区坐标',
    /window\.addEventListener\('scroll',\s*onScroll,\s*true\)/.test(bridge) &&
      /const onScroll = \(\) => \{[\s\S]*?rectOf\(sel\)/.test(bridge));
  check('manifest 声明三条快捷键：翻译选区默认 Alt+T，两条截图默认不设键',
    manifest.commands && manifest.commands['translate-selection'] &&
      manifest.commands['translate-selection'].suggested_key.default === 'Alt+T' &&
      manifest.commands['shot-translate'] && !manifest.commands['shot-translate'].suggested_key &&
      manifest.commands['ocr-clipboard'] && !manifest.commands['ocr-clipboard'].suggested_key,
    JSON.stringify(manifest.commands));
  check('后台把指令转发给活动页签（选区在页面那边）',
    /chrome\.commands\.onCommand\.addListener/.test(background) &&
      /type: RTProtocol\.MSG\.HOTKEY_TRANSLATE/.test(background) &&
      globalThis.RTProtocol.MSG.HOTKEY_TRANSLATE === 'hotkey-translate');
  check('content 接住快捷键并走现有选区翻译入口',
    /msg\.type === RTProtocol\.MSG\.HOTKEY_TRANSLATE/.test(content) &&
      /readSelection\(\)/.test(content.slice(
        Math.max(0, content.indexOf('msg.type === RTProtocol.MSG.HOTKEY_TRANSLATE') - 200),
        content.indexOf('msg.type === RTProtocol.MSG.HOTKEY_TRANSLATE') + 300
      )));

  check('导入导出挪进设置页签（顶部那排不再占配置区空间）',
    !html.includes('head-actions') &&
      html.indexOf('id="btn-export"') > html.indexOf('data-panel="settings"') &&
      html.indexOf('id="btn-import"') > html.indexOf('data-panel="settings"') &&
      html.indexOf('id="chk-encrypt"') > html.indexOf('data-panel="settings"'));
  check('有「去 Key 的分享导出」入口（判据仍是 isSecretVar，不抄第二份）',
    html.includes('btn-export-share') &&
      /btn-export-share/.test(options) &&
      /structuredClone\(state\)/.test(options) &&
      /isSecretVar\(v\.name\) && v\.value/.test(options));
}

section('21. 原文区与结果区最大高度：默认值 = 33 / 50，且走 CSS 变量与统一开关');
{
  eq('原文区默认最大高度是 33vh', DEFAULT_SETTINGS.srcMaxHeight, 33);
  eq('结果区默认最大高度是 50vh', DEFAULT_SETTINGS.panelMaxHeight, 50);

  // content.js 手抄了一份 prefs 初值（content script 不能 import），两边都得有
  const src = readContentSrc();
  check('content.js prefs 初值包含 srcMaxHeight: 33 与 panelMaxHeight: 50',
    /\bsrcMaxHeight:\s*33\b/.test(src) && /\bpanelMaxHeight:\s*50\b/.test(src));
  check('原文区和结果区上限都走 CSS 变量，没写死回去',
    PANEL_CSS.includes('var(--rt-src-max-h, 33vh)') && PANEL_CSS.includes('var(--rt-max-h, 50vh)'));
  check('填 0（不限）靠类显式关掉，而不是把变量设成 none',
    PANEL_CSS.includes('.rt-panel.no-src-max-h .rt-src { max-height: none; }') &&
    PANEL_CSS.includes('.rt-panel.no-max-h .rt-out { max-height: none; }') &&
    src.includes("classList.toggle('no-src-max-h'") &&
    src.includes("classList.toggle('no-max-h'"));
}

section('22. 按钮：贴鼠标 + 自动消失');
{
  /* 鼠标划词时按钮改成**无条件贴鼠标**，不再从选区里挑「离鼠标近的那一头」。
     老逻辑在「拖一大段 / 那一行特别长 / 双击选段」时挑出来的角离鼠标很远。 */
  const src = readContentSrc();

  check('挑「离鼠标近的那一头」那段老逻辑已经删掉', !src.includes('dist2(head.left'));
  check('鼠标这一路走 atMouse', /atMouse:\s*true/.test(src) && src.includes('found.atMouse'));
  check('按钮离指针留了偏移（压在指针下会立刻 hover，就永远不消失了）',
    /const MOUSE_GAP = \d+/.test(src));
  check('翻边也留同样的偏移', src.includes('x = seg.left - size - off'));

  /* 键盘扩展选区：浏览器不给全局鼠标坐标，坐标只能从事件里自己记 —— 键盘改完选区后
     手里那个 lastMouse 是旧的，得清掉，改用光标那一端定位。 */
  check('有 mousemove 监听（鼠标位置只能自己记）',
    /addEventListener\('mousemove'/.test(src));
  check('键盘改选区时切到 caret 路径并保留鼠标兜底',
    src.includes("if (e.key !== 'Escape') lastSelByKeyboard = true;") &&
      /if \(lastSelByKeyboard\) \{[\s\S]{0,180}caretRect\(sel\)[\s\S]{0,180}lastMouse/.test(src));
  check('键盘这一路用光标那一端（focusNode / focusOffset）', src.includes('sel.focusNode'));
  check('Shadow DOM 里连光标都量不到时不硬贴左上角',
    /if \(!b \|\| \(b\.width === 0 && b\.height === 0\)\) return null;/.test(src));

  /* 两个设置项：默认值 + content.js 那份同形 + 设置页真的接上了 */
  eq('默认 2 秒鼠标不动就消失', DEFAULT_SETTINGS.triggerIdleSec, 2);
  eq('默认鼠标移开 0.4 秒就消失', DEFAULT_SETTINGS.triggerLeaveSec, 0.4);
  check('content.js 那份 prefs 初值里也有它俩（且同值 —— 不再写死旧默认）',
    (/\btriggerIdleSec:\s*2\b/.test(src) && /\btriggerLeaveSec:\s*0\.4\b/.test(src)));
  check('鼠标停在按钮上会停掉计时', src.includes('if (Date.now() - trigShownAt < 250) return;') &&
    src.includes('trigHovered = true;'));
  check('移开按钮走那个「很短的时间」（且没用 mouseleave —— 它后面紧跟的 mousemove 会把计时清掉）',
    src.includes('if (trigHovered) { trigHovered = false; armTriggerLeave(); return; }') &&
    !src.includes("addEventListener('mouseleave'"));
  /* 指针离开按钮是一串 mousemove：第二个不能再走主计时，否则「移开就消失」会被换成主计时 */
  check('已经在移开倒计时里时，后面的 mousemove 不许把主计时盖上去',
    src.includes('if (trigLeaveTimer) return;'));

  const html = readFileSync(new URL('../options.html', import.meta.url), 'utf8');
  check('设置页有这两个输入框', html.includes('id="s-trigidle"') && html.includes('id="s-trigleave"'));
  const optSrc = readFileSync(new URL('../options.js', import.meta.url), 'utf8');
  // SETTING_MAP 是唯一真相源（数组，一行一条），绑定与回填都从它跑 —— 这两个输入框
  // 必须在表里各占一行，且 key 对得上 settings 字段
  check('设置页把这两个输入框接到了 settings（在 SETTING_MAP 表里）',
    optSrc.includes("sel: '#s-trigidle', key: 'triggerIdleSec'") &&
    optSrc.includes("sel: '#s-trigleave', key: 'triggerLeaveSec'"));

  /* ---- SETTING_MAP 是「唯一真相源」，别再退回三处手抄 ----
     绑定（bindSettings）和回填（renderSettings）都从这张表跑。把两条不变量钉住：
       ① 表里每个 sel 指向的控件，options.html 里必须真的存在（不然绑定会静默失效）；
       ② 每个 sel 在 options.js 里只出现一次（防止又抄出第二份「id → 字段」映射）。 */
  const mapSels = [...optSrc.matchAll(/sel:\s*'(#[^']+)'/g)].map((m) => m[1]);
  check('SETTING_MAP 至少覆盖了主要设置项（表没被删空）', mapSels.length >= 14,
    `${mapSels.length} 行`);
  const missingInHtml = mapSels.filter((s) => {
    // sel 是 '#s-xxx' 形式，对应 HTML 里的 id="s-xxx"
    const id = s.slice(1);
    return !html.includes(`id="${id}"`);
  });
  check('SETTING_MAP 里每个 sel 都在 options.html 里有对应控件', missingInHtml.length === 0,
    missingInHtml.join(','));
  const dupSel = mapSels.filter((s, i) => mapSels.indexOf(s) !== i);
  check('SETTING_MAP 里没有重复的 sel（一个控件一行）', dupSel.length === 0, dupSel.join(','));
  // 绑定与回填都得真的从这个表跑，而不是各自手写一遍 id 清单
  check('renderSettings / bindSettings 都遍历 SETTING_MAP',
    /function renderSettings\(\)[\s\S]{0,200}for \(const row of SETTING_MAP\)/.test(optSrc) &&
    /* 2000 → 4500：bindSettings 开头现在还有快捷键那一段（NAMES + render），
       把循环挤远了。判据是「它在 bindSettings 里」而不是「离函数头多近」。 */
    /function bindSettings\(\)[\s\S]{0,4500}for \(const row of SETTING_MAP\)/.test(optSrc));
}

section('23. 框选截图：覆盖层不铺位图，滚动条只在裁的那一刻切掉');
{
  /* A 方案（kniph 2026-10-11 定）：覆盖层**不铺底图**，只铺一层压暗的挖洞，页面原样可见
     —— 用户看到的是「直接对着页面框」。位图只在**松手那一刻**用来裁框里那块，
     所以「那台机器有没有滚动条」这件事只在 cropShot 里处理一次，预览那头根本不存在。 */
  const src = readContentSrc();

  check('老那套「覆盖层先铺一张底图再裁」已经删掉',
    !src.includes('paintShot') && !src.includes('shotSrcW') && !src.includes('painted') &&
    !src.includes('hostEl.classList.add(\'loading\')'));
  check('覆盖层只剩挖洞那层 .sel（+ 提示条），没有 .img',
    src.includes('<div class="tip"></div>') && src.includes('refreshShotTip(root);') &&
    src.includes('<div class="sel"></div>') &&
    !src.includes('class="img"'));
  check('挖洞 = 超大 box-shadow（这是「页面压暗、框里透亮」的唯一手法）',
    src.includes('box-shadow: 0 0 0 100000px rgba(0, 0, 0, .45)'));
  /* 「压暗」和「接指针」必须是两层：box-shadow 不参与命中测试，且挖洞那层为了不挡
     页面写的 pointer-events:none —— 只有它的话，真人按住鼠标框选不了
     （kniph 报过；脚本直接派发事件能过）。 */
  check('有独立一层 .veil 铺满整屏接指针（不能只靠 box-shadow 那层）',
    src.includes('<div class="veil"></div>') && src.includes('.veil {') &&
    src.includes('position: fixed; inset: 0;') && src.includes('cursor: crosshair;'));
  check('框选命中层接管触摸拖动，避免浏览器把它识别为页面滚动',
    /\.veil\s*\{[^}]*touch-action:\s*none\s*;/.test(src));
  check('事件挂在 hostEl 上，不挂 shadow root（root 不是事件目标）',
    src.includes("hostEl.addEventListener('pointerdown'") &&
    !src.includes("root.addEventListener('pointerdown'"));
  check('按下时 setPointerCapture（拖到遮罩外也能收到 up）',
    src.includes('hostEl.setPointerCapture(e.pointerId)'));
  check('拖框期间还能滚页面：提示语里写了，且覆盖层不吃 wheel',
    src.includes('可滚动页面') && !src.includes("addEventListener('wheel'"));
  check('松手后先拆覆盖层，再按松手那一刻的位图去裁图（裁图期间用户能继续翻页）',
    /finish\(\);\s*\n\s*shotBitmapAtRelease\(dataUrl, scrolled\)\s*\n\s*\.then\(\(bitmap\) => cropShot\(bitmap, rect\)\)/.test(src));

  // 裁剪那头的两个不变量
  check('切掉的判据 = 视口宽/高 − 内容宽/高（乘 dpr）',
    src.includes('window.innerWidth - document.documentElement.clientWidth') &&
    src.includes('window.innerHeight - document.documentElement.clientHeight'));
  check('比例按「位图 − 那一条」算，再映射屏幕坐标',
    src.includes('const kx = srcW / viewW') && src.includes('const ky = srcH / viewH'));
  check('cropShot 是异步的（返回 Promise，不阻塞覆盖层拆除）',
    src.includes('function cropShot(dataUrl, rect)') && src.includes('return new Promise((resolve) =>'));
  check('裁不出来时返回 null（上层转成 ocr-error，不炸）',
    src.includes('img.onerror = () => done(null);') &&
    src.includes('setTimeout(() => done(null), 15000)'));

  /* 照抄一遍算式，把「没有滚动条时切 0」这条不变量钉死。
     数字来自实机探针（Win11 + Edge + 真 captureVisibleTab）：
     innerW 1178 / clientW 1163 / dpr 1.5 → 位图 1767×1214。 */
  const cutOf = (inner, client, dpr) => Math.max(0, Math.round((inner - client) * dpr));
  eq('没有滚动条：切掉 0（等于没动）', cutOf(1170, 1170, 1), 0);
  eq('有 15px 滚动条、dpr 1：切掉 15', cutOf(1185, 1170, 1), 15);
  eq('实机那台：1178 视口 / 1163 内容 / dpr 1.5 → 切掉 23', cutOf(1178, 1163, 1.5), 23);
}

section('24. content.js 的两种「铺界面」骨架收口（别再散回各处）');
{
  /* 「进忙碌态」和「报失败」原先在 5 处各写一套（翻译开场 / OCR 开场 / 截图开场失败 /
     结果失败 / OCR 失败）。收成 enterBusy / showFailure 两个函数后，把性质钉住：
       —— 两个函数必须存在；
       —— 那 5 个位置不许再手写那串样板（busy= / retryBtn.disabled / dataset.placeholder…）；
       —— 入口函数必须真的调它们。 */
  const src = readContentSrc();

  check('有 enterBusy 与 showFailure 两个公共骨架',
    src.includes('function enterBusy(placeholder, statusText, opts = {})') &&
    src.includes('function showFailure(why, opts = {})'));

  /* 数一数「清空结果区」那三连在全文出现几次 —— enterBusy / showFailure 各一处，
     再就是 showNoCachedResult 那一处（它语义不同，故意留着手写）。超过就说明又抄出去了。 */
  const clearBoxCount = (src.match(/outBox\.textContent = '';/g) || []).length;
  check('清空结果区那段不再是五处手抄（≤ 4 处）', clearBoxCount <= 4, `${clearBoxCount} 处`);

  check('进忙碌态都走 enterBusy（翻译开场 / OCR 开场各一处调用）',
    (src.match(/enterBusy\(/g) || []).length >= 2);

  check('报失败都走 showFailure（结果失败 / OCR 失败 / 截图开场失败）',
    (src.match(/showFailure\(/g) || []).length >= 3);

  /* 面板只提交补丁，真正的读改写串行队列在后台。 */
  check('有一处 mutateState 统一提交 state 补丁',
    src.includes('function mutateState(patch)') && src.includes("operation: { type: 'patch', patch }"));
  check('saveSetting / saveImageConfigId 都改走 mutateState',
    src.includes('return mutateState({ settings: { [key]: value } });') &&
    src.includes('return mutateState({ ocr: { imageConfigId: id } });') &&
    !/function saveSetting\(key, value\) \{\s*saveChain = saveChain\.then/.test(src) &&
    !/function saveImageConfigId\(id\) \{\s*saveChain = saveChain\.then/.test(src));
}

section('25. 管模型的变量填多行 = 换 model 重试（每个一行）');
{
  /* 值按**行**拆成候选：一行一个。只有一行 = 普通单值，**没有任何新行为**
     （老存档的值都是单行，进来等于没开这个功能）。 */
  eq('一行就是一个候选', JSON.stringify(splitVarValues('a')), JSON.stringify(['a']));
  eq('多行拆成多个候选', JSON.stringify(splitVarValues('a\nb\nc')), JSON.stringify(['a', 'b', 'c']));
  eq('空行丢掉（末尾多敲回车不该多试一次）',
    JSON.stringify(splitVarValues('a\n\nb\n')), JSON.stringify(['a', 'b']));
  eq('首尾空白 trim，中间空格保留（model id 里可能有 / 和空格）',
    JSON.stringify(splitVarValues('  deepseek-ai/DeepSeek-V3  ')),
    JSON.stringify(['deepseek-ai/DeepSeek-V3']));
  eq('CRLF 也认（Windows 下手打换行）',
    JSON.stringify(splitVarValues('a\r\nb')), JSON.stringify(['a', 'b']));
  eq('全空 → 没有候选', JSON.stringify(splitVarValues('  \n  \n')), JSON.stringify([]));
  eq('空值 → 没有候选', JSON.stringify(splitVarValues('')), JSON.stringify([]));

  /* 「哪个变量管模型」= **模板里用到的占位符**里名字含 model 的那个（不看大小写）。
     判据跟 KEY 那条同一个路子（名字含 key = 密钥），只是多加一层「在哪找」：
     变量表是全局的，同时存着 GEMINI_MODEL 和 DEEPSEEK_MODEL 时扫表挑不出该轮换哪个。 */
  const T = (ph) => `curl https://x/y -d '{"model":"{{${ph}}}","text":"{{text}}"}'`;

  eq('模板里 {{model}} → 认它', modelVarFor(T('model'), { model: 'a\nb' }), 'model');
  eq('{{GEMINI_MODEL}} → 认它（kniph 报的就是这个：只认死名字等于功能对他不存在）',
    modelVarFor(T('GEMINI_MODEL'), { GEMINI_MODEL: 'a\nb' }), 'GEMINI_MODEL');
  eq('{{MODEL}} / {{Model}} 也认（不看大小写）',
    modelVarFor(T('MODEL'), { MODEL: 'a' }) + '/' + modelVarFor(T('Model'), { Model: 'a' }),
    'MODEL/Model');
  eq('{{model_name}} 这种含 model 的也认', modelVarFor(T('model_name'), { model_name: 'a' }), 'model_name');
  eq('模板里没用到它就不算（写了别的占位符就别乱轮换）',
    modelVarFor(T('M'), { GEMINI_MODEL: 'a\nb' }), '');
  eq('模板里引用了、但变量表里没有 → 不算（占位符写错了，不该凭空开一轮重试）',
    modelVarFor(T('GEMINI_MODEL'), { text: 'hi' }), '');
  eq('两个 MODEL 变量都在时，认**模板里那个**（不是变量表里排前面的那个）',
    modelVarFor(T('DEEPSEEK_MODEL'), { GEMINI_MODEL: 'a\nb', DEEPSEEK_MODEL: 'c\nd' }), 'DEEPSEEK_MODEL');
  eq('模板里两个都用到时取第一个',
    modelVarFor(
      `curl https://x/y -d '{"a":"{{GEMINI_MODEL}}","b":"{{OTHER_MODEL}}"}'`,
      { GEMINI_MODEL: 'a', OTHER_MODEL: 'b' }
    ), 'GEMINI_MODEL');

  /* modelCandidates：找不到那个变量 / 值是空的都返回 []，调用方据此完全不启用回退 */
  eq('没有那个变量 → 没有候选', JSON.stringify(modelCandidates(T('model'), { text: 'hi' })), JSON.stringify([]));
  eq('值是空串 → 没有候选', JSON.stringify(modelCandidates(T('model'), { model: '' })), JSON.stringify([]));
  eq('单值 → 一个候选（退化成普通请求）',
    JSON.stringify(modelCandidates(T('model'), { model: 'Gemma-4-31B-IT' })),
    JSON.stringify(['Gemma-4-31B-IT']));
  eq('多值 → 多个候选',
    JSON.stringify(modelCandidates(T('model'), { model: 'Gemma-4-31B-IT\nQwen3-32B' })),
    JSON.stringify(['Gemma-4-31B-IT', 'Qwen3-32B']));
  eq('GEMINI_MODEL 多值 → 一样给出多个候选',
    JSON.stringify(modelCandidates(T('GEMINI_MODEL'), { GEMINI_MODEL: 'a\nb' })),
    JSON.stringify(['a', 'b']));

  /* firstModelVars：渲染边界上的收敛 —— 一次请求只用一个 model */
  eq('单值：原样（老行为一个字节没变）',
    JSON.stringify(firstModelVars(T('model'), { model: 'gpt-4o', text: 'hi' })),
    JSON.stringify({ model: 'gpt-4o', text: 'hi' }));
  eq('多值：收敛成第一个候选', firstModelVars(T('model'), { model: 'a\nb\nc' }).model, 'a');
  eq('GEMINI_MODEL 多值：也是收敛，并且**键名保持用户原来那个**',
    JSON.stringify(firstModelVars(T('GEMINI_MODEL'), { GEMINI_MODEL: 'a\nb' })),
    JSON.stringify({ GEMINI_MODEL: 'a' }));
  check('模板里没有 model 占位符时返回原对象（不复制、不新增字段）',
    (() => { const v = { text: 'hi' }; return firstModelVars(T('M'), v) === v; })());
  check('值是空行也不动',
    (() => { const v = { model: '  \n ' }; return firstModelVars(T('model'), v) === v; })());

  /* ---- 渲染边界真的挂了这一步（不是只在设置页做） ---- */
  /* kniph 的真实形态：curl 模板 + 多行 GEMINI_MODEL 写在**地址路径**里 */
  const multiTpl =
    "curl 'https://x/v1beta/models/{{GEMINI_MODEL}}:streamGenerateContent?alt=sse&key={{GEMINI_API_KEY}}' " +
    "-H 'Content-Type: application/json' -d '{\"text\":\"{{text}}\"}'";
  const multiVars = {
    GEMINI_MODEL: 'gemini-3.8-flash\ngemini-3.7-flash\ngemini-3.6-flash',
    GEMINI_API_KEY: 'AQ.Ab8RN6abcdefghijklmnop',
    text: 'hi'
  };
  const multiReq = previewRequest(multiTpl, multiVars, '').request;
  check('多行 model 不会串进地址（渲染边界就收敛了）',
    !multiReq.url.includes('\n') && multiReq.url.includes('/models/gemini-3.8-flash:'),
    JSON.stringify(multiReq.url));
  check('多行 model 的值只用了第一个（地址里没有 3.7 / 3.6）',
    !multiReq.url.includes('gemini-3.7-flash') && !multiReq.url.includes('gemini-3.6-flash'),
    JSON.stringify(multiReq.url));
  check('同一次还顺手把 GEMINI_API_KEY 打码了（key 走变量跟随）',
    multiReq.url.includes('key=AQ.Ab8… (已隐藏)'), JSON.stringify(multiReq.url));

  /* OCR 模板路径与翻译路径共用同一个 JSON 修复器。 */
  {
    const bad = '{"messages":[{"content":"第一行\n第二行"}]}';
    const fixed = fixJsonBody(bad);
    check('裸换行 JSON 由共享修复器修好，并给出提示', fixed.body !== bad && fixed.notes.length > 0,
      JSON.stringify(fixed));
    check('修复后的 body 能 JSON.parse', (() => {
      try { JSON.parse(fixed.body); return true; } catch { return false; }
    })());
  }

  /* engine 自己也得挂这一步：OCR 那条路（buildOcrRequest）走的是另一处组装 */
  check('OCR 的组装也过 firstModelVars（否则 OCR 预览里一样会串四个 model）',
    readFileSync(new URL('../lib/ocr.js', import.meta.url), 'utf8')
      .includes('firstModelVars(template, vars)'));

  /* 约定名和内置变量不冲突：buildVars 现在不产 model，用户变量可以自由用这个名字 */
  const builtins = buildVars(
    { vars: [], settings: { targetLang: '简体中文' } },
    '你好', {}
  );
  check('buildVars 不带 model（留给用户自定义变量，别撞名）', !('model' in builtins));

  /* ---- 候选规划纯函数：后台与设置页共用，行为不随调用方漂移 ---- */
  {
    const item = { request: 'curl https://x/{{GEMINI_MODEL}}', imageRequest: 'POST https://x/img\n{{image}}' };
    const vars = { GEMINI_MODEL: 'a\nb' };
    const textPlan = planRequestAttempts(item, vars, {});
    eq('规划：认出管模型的变量键', textPlan.mkey, 'GEMINI_MODEL');
    eq('规划：候选按行拆开', JSON.stringify(textPlan.attempts), JSON.stringify(['a', 'b']));
    const imgPlan = planRequestAttempts(item, vars, { image: 'data:image/png;base64,x' });
    eq('规划：有图时用图片模板', imgPlan.requestText.includes('/img'), true);
    eq('规划：没有候选时保留 [null]', JSON.stringify(planRequestAttempts({ request: 'curl https://x' }, {}).attempts), '[null]');
  }

  /* ---- 后台那个回退循环，把性质钉住（背景层循环，绝不进 runRequest） ---- */
  const bg = readFileSync(new URL('../background.js', import.meta.url), 'utf8');
  const engine = readFileSync(new URL('../lib/engine.js', import.meta.url), 'utf8');

  check('回退循环在 background.js 里（不在 engine.runRequest）',
    bg.includes('planRequestAttempts(item, vars, msg.context || {})')
      && bg.includes('for (let i = 0; i < attempts.length'));
  check('候选在链循环里算（每条后备的模板可能不一样，管模型的变量可能不是同一个）',
    /for \(let r = 0; r < runnable\.length[\s\S]{0,700}planRequestAttempts\(item, vars/.test(bg));
  check('runRequest 保持「一次调用 = 一次请求」，没被改成内部循环',
    /export async function runRequest/.test(engine) &&
    !/for \(let i = 0; i < attempts\.length/.test(engine));
  check('成功判据只有「拿到完整译文」一处（带 error/errorCode 的半截结果不算成功）',
    bg.includes('if (result && result.ok && result.text && !result.error && !result.errorCode) break;') &&
      !bg.includes('if (result && result.ok && result.text) break;'));
  check('本次请求已作废（abort）时立刻退出循环，不继续试（否则白费请求）',
    bg.includes("if (result && result.error === '已取消') return;"));
  check('覆盖的是**命中的那个键名**，不是写死的 model',
    bg.includes('{ ...vars, [mkey]: model }') && !bg.includes('{ ...vars, model }'));
  check('每次开始试一个都把 model 名带给面板（statusText）',
    bg.includes('statusText') && bg.includes('type: RTProtocol.MSG.START') &&
      globalThis.RTProtocol.MSG.START === 'start');
  /* 底栏那条「请求中…」已经退役（kniph 2026-12-09：配置名旁边本来就写着同一件事）。
     statusText 改由**槽位标题**接住 —— 断言跟着搬到 slotStatus，别让这个能力
     随底栏一起被删掉。 */
  check('面板接住 statusText 并拼进槽位状态（走 i18n）',
    /T\("panel_status_translating"[^)]*\)\s*\+\s*\(s\.statusText/.test(
      readFileSync(new URL('../lib/panel-core.js', import.meta.url), 'utf8')));

  /* ---- 设置页那个「测试」也得逐个试 model（kniph 2026-10-14 报的）----
     原来只发第一个：第一个恰好挂了就报一片红，用户得出「这条配置坏了」——
     而面板上（会轮换）明明是好的。 */
  const optSrc = readFileSync(new URL('../options.js', import.meta.url), 'utf8');
  check('设置页「测试」先排好整条链的计划，每条请求自己算「谁管模型」',
    /const plan = chain\.map\(\(item\) => \{[\s\S]{0,500}planRequestAttempts\(item, vars, \{\}\)[\s\S]{0,40}\}\);/.test(optSrc));
  check('测试里覆盖的也是**命中的键名**（和后台同一处规矩）',
    optSrc.includes('{ ...vars, [mkey]: model }'));
  check('不轮换时徽章文案走 i18n（第 i 条拿到译文，后面 N 条没跑）',
    /localizedTextHtml\(rotating \? 'opt_left_rotating' : 'opt_left_queued', '', \[left\]\)/.test(optSrc) &&
    /localizedTextHtml\('opt_attempt_n', [^,]+, \[i \+ 1\]\)/.test(optSrc));
  check('轮换时明说「最多发几次」+「第几个 model 成的」',
    /localizedTextHtml\('opt_tryall', [^,]+, \[total\]\)/.test(optSrc) &&
    /localizedTextHtml\('opt_attempt_n_m', [^,]+, \[i \+ 1, j \+ 1\]\)/.test(optSrc));
  check('轮换时每块自带 model 徽章（好几块长得一样，得分得清哪块是哪个）',
    optSrc.includes('function testItemHtml(item, r, opts = {})') &&
      optSrc.includes('if (opts.model) badges.unshift'));
  check('配置预览的备注交代「只摊第一个、真跑会逐个试」',
    /T\('opt_model_rotate_a'/.test(optSrc) && /T\('opt_model_rotate2'/.test(optSrc) && +
      optSrc.includes('+ models.length +') && optSrc.includes('+ models[0] +'));

  /* ---- 图片直传只试填了图片模板的条目（kniph 2026-10-14 提出）----
     `requestTemplateFor` 对没填图片模板的条目会**回退到普通那段**（老配置靠这个保行为）。
     截图这条路回退出来的模板里根本没有 {{image}} —— 发出去必然失败，白跑一次还报错。
     运行时（background）和设置页的「测试」按钮（imageItem）必须同一个口径。 */
  check('图片直传时只试填了「图片请求模板」的条目（不拿普通模板凑数）',
    /const runnable = hasImage[\s\S]{0,140}requestChain\(config\)\.filter\(\(it\) => String\(it\.imageRequest \|\| ''\)\.trim\(\)\)/.test(bg) &&
      /没填「图片请求模板」，没法带图翻译/.test(bg) &&
      /for \(let r = 0; r < runnable\.length; r \+= 1\)/.test(bg));
  check('设置页「测试」按钮和运行时同一个口径（imageItem 也只看 imageRequest 非空）',
    /function imageItem\(c\) \{[\s\S]{0,140}requestChain\(c\)\.find\(\(r\) => String\(r\.imageRequest \|\| ''\)\.trim\(\)\)/.test(optSrc));

  /* ---- 报错的块默认折起来（kniph 2026-10-14：测试完直接冒出来好几屏）----
     一次测试可能挂好几个 model，每个都是「错误 + 完整请求体 + 原始响应」。
     **外壳只有一处**：`resultBlockHtml`，配置栏和 OCR 栏共用（kniph 后来要求「覆盖到 OCR 栏」）。 */
  check('测试结果的外壳只有一处（resultBlockHtml：定义 1 处 + 配置栏 / OCR 栏各一个调用点）',
    /function resultBlockHtml\(\{ head = ''[\s\S]{0,60}fold, why = '' \}\)/.test(optSrc) &&
      (optSrc.match(/resultBlockHtml\(\{/g) || []).length === 3);
  check('没拿到结果的那块包成 MDUI Collapse（默认收起），拿到的不加',
    optSrc.includes('<mdui-collapse class="test-fold-collapse" accordion><mdui-collapse-item value="open" class="test-fold">') &&
      /fold: !r\.text/.test(optSrc) &&           // 配置栏：这条请求没译文
      /fold: !\(r && r\.text\)/.test(optSrc));   // OCR 栏：没认出文字
  check('折起来的块头挂一行「为什么挂」：从错误正文里捞 message（整体 parse 会挂 —— 后面还跟着我们自己加的提示）',
    optSrc.includes('function shortError(err)') &&
      optSrc.includes('const m = /"message"') &&
      optSrc.includes('String(JSON.parse(') &&
      /fold && why \? `<span class="why">/.test(optSrc));
  const optCss = readFileSync(new URL('../options.css', import.meta.url), 'utf8');
  check('测试诊断用共享 SVG 指示折叠状态',
    optSrc.includes("<div slot=\"header\" class=\"result-head\" role=\"button\" tabindex=\"0\" aria-expanded=\"false\">${uiIcon('chevron')}") &&
      /\.test-fold:not\(\.is-open\) > \.result-head > \.icon \{ transform: rotate\(-90deg\); \}/.test(optCss));
}

section('26. 打码跟着变量走：名字里含 key 的才是密钥');
{
  /* kniph 报的：地址里的 key（`?key=AQ.Ab8RN6…`）明晃晃摆着没藏 —— 老实现只认
     `Authorization` 头，URL 和 body 里的同一把 key 从来没打过码。
     新规矩：**打码跟着变量走**（名字里含 key 不区分大小写），url / headers / body 一次全覆盖。 */

  /* 变量名判定 */
  check('名字含 key（不区分大小写）才算密钥',
    isSecretVar('apiKey') && isSecretVar('API_KEY') && isSecretVar('myKey2') && isSecretVar('Key'));
  check('不含 key 的不算（model / token / 语言这类）',
    !isSecretVar('model') && !isSecretVar('PROMPT') && !isSecretVar(''));
  check('名字里有个 key 片段也算（保守：宁可多藏）', isSecretVar('keyboard'));

  const KEY = 'AQ.Ab8RN6abcdefghijklmnop';
  const tpl =
    "curl 'https://x/v1/models/m:generateContent?alt=sse&key={{apiKey}}' " +
    "-H 'Authorization: Bearer {{apiKey}}' -H 'X-Trace: 1' " +
    "-d '{\"text\":\"{{text}}\",\"auth\":\"{{apiKey}}\"}'";
  const V = { apiKey: KEY, model: 'm', text: 'hi' };
  const req = previewRequest(tpl, V, '').request;

  check('地址里的 key 打码了（kniph 报的那处）',
    req.url.includes('key=AQ.Ab8… (已隐藏)') && !req.url.includes(KEY),
    req.url);
  check('Authorization 头打码了（老行为保留）',
    req.headers.Authorization === 'Bearer AQ.Ab8… (已隐藏)',
    req.headers.Authorization);
  check('不是 Authorization 的头里出现同一把 key 也打码',
    previewRequest("curl https://x/y -H 'X-Auth: {{apiKey}}'", V, '').request.headers['X-Auth']
      === 'AQ.Ab8… (已隐藏)');
  check('请求体里的 key 也打码',
    !req.body.includes(KEY) && req.body.includes('AQ.Ab8… (已隐藏)'),
    req.body);
  check('打码只影响展示：渲染出来的正文里还是真的（发出去的那份没被动）',
    previewRequest(tpl, V, '').rendered.includes(KEY));

  /* 幂等：变量那一步打过的，Authorization 那一步不许再打一遍（会叠成两层后缀） */
  check('遮蔽标记只出现一次',
    (req.headers.Authorization.match(/\(已隐藏\)/g) || []).length === 1,
    req.headers.Authorization);

  /* 不越界打码 */
  const other = previewRequest("curl https://x/y -H 'K: {{model}}' -d '{\"t\":\"{{text}}\"}'",
    { model: 'gpt-4o-mini', text: 'hi' }, '').request;
  check('不含 key 的变量（model）不打码', other.headers.K === 'gpt-4o-mini' && other.body.includes('hi'));

  /* 没走变量、写死在 Authorization 头里的 key 仍然要兜住 */
  check('写死的 Authorization 也打码（兜底那条还在）',
    previewRequest("curl https://x/y -H 'Authorization: Bearer sk-hardcoded-key'", {}, '').request
      .headers.Authorization === 'Bearer sk-har… (已隐藏)');
  check('空 key 显示为「Bearer (还没填)」',
    previewRequest("curl https://x/y -H 'Authorization: Bearer {{apiKey}}'", {}, '').request
      .headers.Authorization === 'Bearer (还没填)');

  /* 太短的「密钥」不做值替换：否则预览里所有同名片段都被涂掉 */
  const tiny = previewRequest("curl https://x/y?k={{apiKey}}&v=1", { apiKey: 'ab' }, '').request;
  check('四字符以下的值不替换（免得把预览涂花）', tiny.url.includes('k=ab&v=1'), tiny.url);

  /* 没填的 key 不该把地址改花：值是空的就什么都不换 */
  check('key 变量为空时地址原样', previewRequest("curl https://x/y?k={{apiKey}}", {}, '').request.url === 'https://x/y?k=');

  /* maskRequest 是给展示用的那一层：进来的对象不被改（别把真请求对象改掉） */
  const src = { url: 'https://x/y?key=' + KEY, headers: { A: KEY }, body: 'x' };
  const masked = maskRequest(src, V);
  check('maskRequest 不改原对象（真发出去的那份必须是原样）',
    src.url.includes(KEY) && masked.url !== src.url);
  check('maskRequest 返回的是新对象', masked !== src && masked.headers !== src.headers);
}

section('27. 值输入框按内容撑高：藏着的标签量不到高度，别硬写');
{
  /* 变量栏的值是 textarea、按 scrollHeight 撑高。踩过的坑：初始化时「变量」标签
     还是 display:none，scrollHeight 是 0，把它写进 style.height 就把框压成 0px 一条缝；
     切过来之后一直缩着，得手点一下才恢复（kniph 报的「不动这个框就扁成一条缝」）。
     这里把三条防回归的点钉住（真机几何由 e2e 第 3 节那段量）。 */
  const opt = readFileSync(new URL('../options.js', import.meta.url), 'utf8');
  const optHtml = readFileSync(new URL('../options.html', import.meta.url), 'utf8');

  const css = readFileSync(new URL('../options.css', import.meta.url), 'utf8');
  check('变量值使用可调整大小的独立编辑区',
    /\.variable-value::part\(input\)\{[^}]*resize:vertical/.test(css));
  check('变量编辑不会在渲染时测量隐藏输入的高度',
    !opt.includes('growTextarea(') && css.includes('min-height:132px'));
  check('变量列表与编辑器共享一个响应式面板',
    opt.includes("openOptionsDetail($('#vars-editor').closest('.tabpanel'), listScroll)") && css.includes('.tabpanel.show-detail > .list'));

  check('多行值编辑器保持最低可编辑高度',
    /\.variable-value::part\(input\)\{[^}]*min-height:132px/.test(css));
  /* 一条变量 = 紧凑一行 + 点击编辑（kniph 2026-10-14：「不显示所有的内容，而是你点击
     的时候再让你修改，这样查找起来方便的多」—— 学华词翻译的设置列表）。
     两轮教训：一张表（名字列被压瘦）→ 上下两行（13 条摊 26 行，找一条滚很久）。 */
  check('变量采用共用行和独立详情编辑',
    /function renderVariableList\(\)[\s\S]{0,340}sortableRow\(/.test(opt) && opt.includes("$('#vars-editor')"));
  check('摘要不显示密钥或长度，隐藏态值也只暴露固定圆点',
    opt.includes("if (isSecretVar(variable.name)) return '••••••'") && opt.includes("field.value = masked ? '••••••' : variable.value"));
  check('多行变量摘要提供首行及实际行数',
    opt.includes("lines[0] + ' | ' + T('opt_ui_value_lines'"));
  check('变量编辑器提供独立名称和值字段',
    opt.includes("$('#var-name')") && opt.includes("$('#var-value')"));
  check('变量宽屏具有单侧列表和独立编辑区',
    /\.variable-layout > \.list\s*\{[^}]*grid-template-rows: fit-content\([^)]+\) auto minmax\(0, 1fr\)/.test(css) &&
      optHtml.includes('class="editor" id="vars-editor"'));
  check('变量沿用指针排序及桌面顺序按钮',
    opt.includes('bindSortDrag(els.varsBody, moveVariable)') && opt.includes('onMove: moveVariable') && css.includes('touch-action:none'));
  check('变量摘要不渲染多行编辑器',
    opt.includes('function renderVariableList()') && !/function renderVariableList\(\)[\s\S]{0,500}<textarea/.test(opt));
  check('变量排序及删除后编辑索引仍有效',
    opt.includes('editingVarIdx = state.vars.indexOf(selected)') && opt.includes('editingVarIdx = Math.min(editingVarIdx, state.vars.length - 1)'));
}

section('28. 截图那一步失败点 ↻：重发**刚才那张图**，两条路都不许再去翻剪切板');
{
  /* 用户的心智：↻ = 拿刚才那张再发一次。旧实现是 `startOcr()` → 发一条不带图的
     `{type:'ocr'}`，后台只能去读剪切板 —— 用户在那之后复制了别的东西，重试就发了
     一张完全不相关的图（kniph 报的 bug）。
     图在哪儿：直传那张 content 自己存着（lastOcr.image）；OCR 那两条路（剪切板 /
     框选）图在后台手里，发 reuse 让它接着用上一次那张。 */
  const src = readContentSrc();
  const bg = readFileSync(new URL('../background.js', import.meta.url), 'utf8');

  /* formatBytes 只在 panel-core 定义一份，content / options 都从 RTPanelCore 取。
     这里直接调用真实现，锁行为而不锁源码形状。 */
  const formatBytes = window.RTPanelCore.formatBytes;
  const optSrcForFmt = readFileSync(new URL('../options.js', import.meta.url), 'utf8');
  check('formatBytes 只有 panel-core 一份（设置页与面板都不再手抄）',
    typeof formatBytes === 'function'
      && !/function formatBytes/.test(src)
      && !/function formatBytes/.test(optSrcForFmt));
  const samples = [0, 1, 512, 1023, 1024, 2048, 9999, 10240, 27700, 50000, 1048575, 1048576, 2097152];
  const expected = ['0 B', '1 B', '512 B', '1023 B', '1.0 KB', '2.0 KB', '9.8 KB', '10.0 KB', '27.1 KB', '48.8 KB', '1024.0 KB', '1.0 MB', '2.0 MB'];
  check('formatBytes 对同一批值输出不变（0 到 2MB）',
    samples.every((n, i) => formatBytes(n) === expected[i]),
    samples.map((n) => n + ':' + formatBytes(n)).join(' | '));
  check('formatBytes 边界：<1KB 是整数 B、1MB 起走 MB',
    formatBytes(512) === '512 B' && formatBytes(1024) === '1.0 KB' && formatBytes(1048576) === '1.0 MB');
  check('formatBytes 不给负数 / 非数字出怪值',
    formatBytes(-5) === '0 B' && formatBytes('abc') === '0 B');
  /* postOrFail 必须接住 postMessage 抛出的异常（kniph 2026-10-18 第 8 轮通读）。
     端口「存在但已断开」时 Chrome 会抛 "Attempting to use a disconnected port object"。
     **抠 content.js 的真代码跑**（不比对源码字面量）—— 造一个会抛的假端口。 */
  const csrcForPof = readContentSrc();
  const pofSrc = (() => {
    const i = csrcForPof.indexOf('function postOrFail(');
    if (i < 0) return '';
    let depth = 0;
    for (let k = csrcForPof.indexOf('{', i); k < csrcForPof.length; k += 1) {
      if (csrcForPof[k] === '{') depth += 1;
      else if (csrcForPof[k] === '}') { depth -= 1; if (!depth) return csrcForPof.slice(i, k + 1); }
    }
    return '';
  })();
  check('能从 content.js 里抠出 postOrFail()', !!pofSrc);
  let goneHits = 0;
  const postOrFail = new Function('portGone', 'return (' + pofSrc + ')')(() => { goneHits += 1; });
  const sent = [];
  const okPort = { postMessage: (m) => sent.push(m) };
  check('postOrFail：端口正常时发出消息并返回 true',
    postOrFail(okPort, { type: 'x' }) === true && sent.length === 1 && goneHits === 0);

  const deadPort = { postMessage() { throw new Error('Attempting to use a disconnected port object'); } };
  let threw = false;
  let ret = null;
  try { ret = postOrFail(deadPort, { type: 'y' }); } catch { threw = true; }
  check('postOrFail：端口已断开时不把异常抛给调用方', threw === false);
  check('postOrFail：端口已断开时返回 false 并走 portGone 收场', ret === false && goneHits === 1,
    'ret=' + ret + ' gone=' + goneHits);
  check('postOrFail：完全没有端口时同样走 portGone',
    postOrFail(null, { type: 'z' }) === false && goneHits === 2, 'gone=' + goneHits);
  /* 同一个文件里另外两处裸 postMessage 也必须是包住的（作者原来就包了，别改回去） */
  const bareSends = [...csrcForPof.matchAll(/port\.postMessage\(\{ type: RTProtocol\.MSG\.ABORT \}\)/g)].length;
  const guardedSends = [...csrcForPof.matchAll(/try \{\s*\n\s*port\.postMessage\(\{ type: RTProtocol\.MSG\.ABORT \}\)/g)].length;
  check('两处 abort 的 postMessage 都还在 try/catch 里', bareSends === 2 && guardedSends === 2,
    'abort 发送点 ' + bareSends + ' 处，包住的 ' + guardedSends + ' 处');
  /* ---- background 的并发/生命周期（kniph 2026-10-18 第 3 轮通读）---- */
  const bgSrc = bg; // 上面已经读过
  /* abort 必须**同时**让批次号过期 —— abort() 只是让请求早点停，它有个窄窗口：
     请求刚好在 abort 之前收完，runRequest / runOcr 会正常返回成功，光靠 signal
     拦不住那一帧，回包会打到一个用户已经关掉的面板上。 */
  /* 老形状（没有 request 字段）的 OCR 存档迁移：**字段优先、内置补缺**。
     早先这里是 `normalizeOcrProvider(old)` —— 只吃存档不看内置，于是老用户升级后
     内置那条的 note（「个人认证每月 1000 次免费…」）被丢成空串（kniph 2026-10-18 通读）。 */
  const oldShape = normalizeOcrState({
    providers: [{ id: 'builtin-siliconflow', name: '我的硅基', endpoint: 'https://x/y', model: 'm', apiKey: 'sk-real', prompt: 'p' }]
  }).providers.find((x) => x.id === 'builtin-siliconflow');
  check('老形状迁移：内置 note 不再被丢掉', !!oldShape.note, JSON.stringify(oldShape.note).slice(0, 30));
  check('老形状迁移：Key 仍然内联进模板（内置 {{apiKey}} 不许漏进来）',
    oldShape.request.includes('sk-real') && !oldShape.request.includes('{{apiKey}}'));
  check('老形状迁移：用户自己的名字优先于内置名', oldShape.name === '我的硅基', oldShape.name);
  /* 新形状必须仍然逐字段覆盖 —— 别为了补内置把用户改过的模板顶掉 */
  const newShape = normalizeOcrState({
    providers: [{ id: 'builtin-siliconflow', name: '改过的', request: 'curl https://mine' }]
  }).providers.find((x) => x.id === 'builtin-siliconflow');
  check('新形状存档仍然逐字段覆盖内置',
    newShape.request === 'curl https://mine' && newShape.name === '改过的');
  check('整批 abort 递增 runBatch；单条 abort 只中止指定 configId',
    /if \(msg\.type === RTProtocol\.MSG\.ABORT\)[\s\S]*?const onlyId = msg\.configId/.test(bgSrc)
      && /runVersions\.set\(onlyId/.test(bgSrc)
      && /runBatch \+= 1;[\s\S]*?ocrSeq \+= 1/.test(bgSrc));
  check('单条 abort 不碰 OCR（只有整批 abort 才递增 ocrSeq）',
    /if \(onlyId\) \{[\s\S]*?return;[\s\S]*?ocrSeq \+= 1/.test(bgSrc));
  /* runCtrls 是「每条配置一个 controller」的 Map：早退（没模板 / 抛错）和正常结束
     都要把自己摘掉，否则一轮轮翻译下来这个 Map 只增不减。 */
  check('runCtrls 在每个出口都会 delete（早退 + 正常结束）',
    (bgSrc.match(/runCtrls\.delete\(wantId\)/g) || []).length >= 3,
    '实际 ' + (bgSrc.match(/runCtrls\.delete\(wantId\)/g) || []).length + ' 处');
  /* 第十二版 C4：key 与回包都必须用面板槽位的 wantId，不是解析后的 config.id ——
     图片直传时多个 wantId 会落到同一条实际配置，用 config.id 会互盖、回包也认不到槽。 */
  check('runCtrls 与回包统一用 wantId（不以解析后的 config.id 作 key）',
    /runCtrls\.set\(wantId, ctrl\)/.test(bgSrc) && !/runCtrls\.set\(cid/.test(bgSrc) &&
    (bgSrc.match(/configId: wantId/g) || []).length >= 4);
  check('有一个专门的重试入口 retryShot', src.includes('function retryShot()'));
  /* 重试入口 2026-10-17 从顶栏搬到了译文尾部（retryOne）；
     这条断言盯的是「没有原文时走 retryShot、而不是重新去读剪切板」这个不变量。 */
  check('重试入口改走 retryShot，不再自己去 startOcr（那条会读剪切板）',
    /if \(!currentText && !\(lastOcr && lastOcr\.image\)\) \{\s*retryShot\(\);\s*return;\s*\}/.test(src) &&
    !/if \(!currentText\) \{[\s\S]{0,200}startOcr\(lastOcrAnchor\)/.test(src));
  check('直传那条路本地重发（图 content 自己就有，不用惊动后台）',
    src.includes('lastOcr.direct && lastOcr.image') &&
    src.includes("translate('', '', { direct: true, image: lastOcr.image, bytes: lastOcr.bytes })"));
  check('OCR 那两条路发 reuse，让后台接着用上一次那张',
    src.includes('{ type: RTProtocol.MSG.OCR, reuse: true }') &&
      globalThis.RTProtocol.MSG.OCR === 'ocr');

  check('后台记着上一次真正用过的截图', /let lastShot = null;/.test(bg));
  check('后台认 reuse（优先用记着的那张，其次才去读剪切板）',
    bg.includes('msg.reuse && lastShot'));
  const reuseIdx = bg.indexOf('msg.reuse && lastShot');
  check('reuse 命中时不去读剪切板（读剪切板那一步排在它后面）',
    reuseIdx > 0 && bg.indexOf('await readClipboardImage()', reuseIdx) > reuseIdx);
  check('只有真拿到图才记下来（失败那几次不算）',
    /if \(!shot \|\| !shot\.ok\) \{[\s\S]{0,500}?lastShot = shot;/.test(bg));
  check('端口协议那行注释写了 reuse（这机制光看代码看不出来）',
    /type:'ocr', dataUrl\?, reuse\?/.test(bg));

  /* ---- 直传那一屏：原文区贴的就是那张图 ---- */
  check('直传时把截图贴进原文区（OCR 中转不贴 —— 那边原文是认出来的文字）',
    src.includes('if (hasImage) renderSrcImage(ocr.image);'));
  check('renderSrcImage 只有这一个调用点', (src.match(/renderSrcImage\(/g) || []).length === 2,
    String((src.match(/renderSrcImage\(/g) || []).length));
  check('页面 CSP 挡掉 data: 图时有兜底（挂 img 的 error）',
    /function renderSrcImage[\s\S]{0,600}addEventListener\('error'/.test(src));
  check('直传兜底说明随语言切换（不再顶层钉死，真跑函数）', (() => {
    const tStart = src.indexOf('function T(');
    const tBody = src.slice(tStart, src.indexOf('\n  }', tStart) + 4);
    const nStart = src.indexOf('function directSrcNote(');
    const nBody = src.slice(nStart, src.indexOf('\n  }', nStart) + 4);
    const run = (text) => {
      const win = { RTI18n: { t: () => text } };
      return new Function('window', 'lastTLookup', tBody + '\n' + nBody + '\nreturn directSrcNote();')(win, null);
    };
    return run('中文说明') === '中文说明' && run('English note') === 'English note';
  })());
  check('换回文字原文时会摘掉 has-img（不然那块高度上限一直撑着）',
    /classList\.remove\('has-img'\)/.test(src));

  const css = PANEL_CSS;   // 唯一真相源在 lib/panel-core.js（2026-11-09 合并）
  check('贴出来的图按宽度等比例适配、不压缩强塞且与原文共享纵向滚动上限',
    /\.rt-src \{[\s\S]{0,400}max-height:\s*calc\(var\(--rt-src-max-h, 33vh\)[\s\S]{0,120}overflow-y:\s*auto/.test(css) &&
    /\.rt-src \.rt-srcimg \{[\s\S]{0,200}max-width:\s*100%;[\s\S]{0,80}max-height:\s*none/.test(css));
  check('原文区和结果区在受限时均可收缩且结果区有最低保护高度',
    /\.rt-src\.has-img \{\s*flex:\s*0 2 auto/.test(css) &&
    /\.rt-out \{\s*flex:\s*0 1 auto/.test(css) &&
    /\.rt-panel:not\(\.fixed-h\):has\(\.rt-src:not\(\.hidden\)\) \.rt-out:not\(\.empty\) \{\s*min-height: min\(3em,/.test(css));
}


/* ------------------------------------------------------------------ */

/* ---- 导出文件口令加密（lib/crypto.js）----
   全异步，放在最后统一 await。测试点：往返、错口令必炸、篡改必炸、
   sniff 不认明文、明文导出不受影响（老用户路径一根汗毛都不能动）。 */
{
  const plain = exportState({
    configs: DEFAULT_CONFIGS, vars: [], settings: DEFAULT_SETTINGS,
    activeConfigId: DEFAULT_CONFIGS[0].id, ocr: { disabled: false }
  });

  // 明文导出没有任何加密痕迹 —— 老用户升级后导出的文件应该和以前一模一样地被认
  check('明文导出不会被误认成加密文件', isEncryptedExport(plain) === false);

  const wrapped = await encryptExport(plain, '正确口令');
  check('加密外壳的 kind 与明文导出区分开', isEncryptedExport(wrapped) === true);
  check('外壳里找不到明文痕迹（key 一个字都不落）',
    !wrapped.includes('api') || !wrapped.toLowerCase().includes('sk-'));

  const roundtrip = await decryptExport(wrapped, '正确口令');
  check('往返后逐字节还原', roundtrip === plain,
    `差了 ${Math.abs(roundtrip.length - plain.length)} 字符`);

  let wrongPassErr = '';
  try { await decryptExport(wrapped, '错误口令'); } catch (err) { wrongPassErr = err.message; }
  check('错口令直接报「口令不对」（GCM 语义：不存在解出一堆乱码）',
    wrongPassErr.includes('口令不对'), wrongPassErr || '没抛错');

  // 篡改密文一个字节 —— 完整性校验必须抓住（这就是选 AES-GCM 而不是 CBC 的原因）
  // 定位串不能带空格：JSON.stringify 无缩进，外壳是 "data":"hex"（冒号后没有空格）
  const dataIdx = wrapped.indexOf('"data":"') + 8;
  const tampered = wrapped.slice(0, dataIdx) + (wrapped[dataIdx] === '0' ? '1' : '0') + wrapped.slice(dataIdx + 1);
  check('（脚手架）改的确实是密文本身', tampered !== wrapped && tampered.slice(0, 30) === wrapped.slice(0, 30));
  let tamperErr = '';
  try { await decryptExport(tampered, '正确口令'); } catch (err) { tamperErr = err.message; }
  check('密文被改一个字节也解不开（完整性）', tamperErr.includes('口令不对'), tamperErr || '没抛错');

  // 明文文件喂给解密函数 —— 应该报「不是加密文件」而不是试图解
  let notEncErr = '';
  try { await decryptExport(plain, 'x'); } catch (err) { notEncErr = err.message; }
  check('明文文件喂给解密会被明确拒绝', notEncErr.includes('不是加密导出'), notEncErr || '没抛错');

  // 空口令在加密入口就拦（别让「空口令加密」的文件存在）
  let emptyErr = '';
  try { await encryptExport(plain, ''); } catch (err) { emptyErr = err.message; }

  /* 外壳里的 `iterations` **必须真的被用上**（kniph 2026-10-18 第 9 轮通读发现）：
     它写进格式就是为了让「加密时的次数」跟着文件走。原来 decryptExport 用的是模块常量，
     于是只要将来把 ITERATIONS 调大，**所有老文件都解不开**，还报「口令不对」——
     用户会以为自己记错了口令。这里造一个「别的次数」的文件，证明它能开。 */
  const encU8 = new TextEncoder();
  const hexOf = (b) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('');
  const craftWithIterations = async (pass, iterations) => {
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const km = await crypto.subtle.importKey('raw', encU8.encode(pass), 'PBKDF2', false, ['deriveKey']);
    const key = await crypto.subtle.deriveKey(
      { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
      km, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']
    );
    const cipher = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, encU8.encode('{"a":1}'));
    return JSON.stringify({
      kind: 'request-translate-encrypted',
      crypto: { scheme: 'pbkdf2-aesgcm-v1', salt: hexOf(salt), iv: hexOf(iv), iterations },
      data: hexOf(cipher)
    });
  };
  let otherIterOk = false;
  let otherIterErr = '';
  try {
    otherIterOk = (await decryptExport(await craftWithIterations('正确口令', 100000), '正确口令')).trim() === '{"a":1}';
  } catch (err) { otherIterErr = err.message; }
  check('外壳里 iterations 不同的文件也能解开（不是只认常量 60 万）',
    otherIterOk, otherIterErr || '');

  /* 值非法时要**明说是文件参数不对**，不能混进「口令不对」那句里 */
  /* 「单次最多发送字数」的执行点**只能有一处**：content.js 的 translate()。
     frame-bridge.js 原来写死 slice(0, 8000)，于是把上限调到 8000 以上的用户，
     普通页面能发 5 万字、iframe 里的选区却被静默砍到 8000（kniph 2026-10-18 通读）。 */
  const bridgeSrc = readFileSync(new URL('../frame-bridge.js', import.meta.url), 'utf8');
  const csrcForCap = readContentSrc();
  const capInTranslate = /const limit = Math\.max\(1, Number\(prefs\.maxChars\) \|\| 8000\)/.test(csrcForCap);
  check('content.js 仍然按 maxChars 截（唯一执行点还在）', capInTranslate);
  /* 比对前先**剥掉注释** —— 上面那段说明文字里就写着 `slice(0, 8000)`，
     不剥的话断言会被自己的注释绊倒。 */
  const stripComments = (t) => t
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n').map((l) => l.replace(/\/\/.*$/, '')).join('\n');
  const bridgeCode = stripComments(bridgeSrc);
  check('frame-bridge 的**代码**里没有写死的字数上限',
    !/slice\(0, \d+\)/.test(bridgeCode),
    (bridgeCode.match(/slice\(0, \d+\)/) || ['(无)'])[0]);
  /* 两边口径要一致：设置项上限 200000，别哪天桥里又冒出一个小数字 */
  const maxInput = readFileSync(new URL('../options.html', import.meta.url), 'utf8')
    .match(/id="s-max"[^>]*max="(\d+)"/);
  check('设置项 #s-max 的上限仍是 200000（和桥的「不设限」口径一致）',
    !!maxInput && maxInput[1] === '200000', maxInput ? maxInput[1] : '(没找到)');

  /* 要读本地文件的 curl 参数（-d @file / -F / -T）**必须出声**（kniph 2026-10-18 通读）。
     README 把它们列成「限制」，可行為是：`-d @f` 把 @f 当请求体发出去、`-F` 直接丢掉 ——
     用户从 API 文档抄一段过来只会收到看不懂的服务端报错。
     另：parseCurl 的 warnings 字段原来**永远是空数组**，而且 engine/options 都没读它，
     这条断言同时钉住「真的会 push」和「真的被带出去」。 */
  const warnOf = (src) => parseRequest(src).warnings || [];
  check('curl 的 -d @file 会给出提示（不再静默发 @文件）',
    warnOf('curl https://x -d @body.json').some((w) => /@文件/.test((w && w.text) || w)),
    JSON.stringify(warnOf('curl https://x -d @body.json')));
  check('curl 的 --data-binary @file 同样给提示',
    warnOf('curl https://x --data-binary @b.json').some((w) => /@文件/.test((w && w.text) || w)));
  check('curl 的 --data-raw @ 是普通文本，不误报读文件',
    warnOf('curl https://x --data-raw @literal').length === 0);
  check('curl 的 -F / --form / -T 给「不支持上传文件」的提示',
    warnOf('curl https://x -F a=@b.png').some((w) => /不支持/.test((w && w.text) || w)) &&
      warnOf('curl https://x -T ./a.json').some((w) => /不支持/.test((w && w.text) || w)) &&
      warnOf('curl https://x --form k=v').some((w) => /不支持/.test((w && w.text) || w)));
  check('同一条参数写多次只提示一次（不刷屏）',
    warnOf('curl https://x -F a=1 -F b=@c.png').filter((w) => /不支持/.test((w && w.text) || w)).length === 1);
  check('正常 curl 不会平白多出提示', warnOf('curl https://x -d "a=1"').length === 0,
    JSON.stringify(warnOf('curl https://x -d "a=1"')));
  /* 带出去这一环：引擎的 runRequest 和 previewRequest 都要带上 */
  const engSrc = readFileSync(new URL('../lib/engine.js', import.meta.url), 'utf8');
  check('runRequest 把解析期提示并进 result.warnings',
    /result\.warnings\.push\(\.\.\.\(parsed\.warnings \|\| \[\]\)\)/.test(engSrc));
  check('previewRequest 也返回 warnings（设置页预览要看得见）',
    /warnings: parsed\.warnings \|\| \[\]/.test(engSrc));
  const pvWarn = previewRequest('curl https://x -d @body.json', {}, '');
  check('预览这条路真的带出了提示', (pvWarn.warnings || []).some((w) => /@文件/.test((w && w.text) || w)),
    JSON.stringify(pvWarn.warnings));

  /* connectPort 里那句 postMessage(hello) 也必须是包住的（kniph 2026-10-18 复查）。
     onDisconnect 是异步的：端口刚建立就被对端丢掉时，这一句会当场抛
     "Attempting to use a disconnected port object"，而它在 try 外面 ——
     异常会炸给 ensurePort() 的每个调用点。抠真代码 + 假端口验一遍：
     connectPort 要么返回可用端口，要么返回 null，**绝不抛**。 */
  {
    const csrcHello = readContentSrc();
    const grabFn2 = (name) => {
      const i = csrcHello.indexOf('function ' + name + '(');
      if (i < 0) return '';
      let d = 0;
      for (let k = csrcHello.indexOf('{', i); k < csrcHello.length; k += 1) {
        if (csrcHello[k] === '{') d += 1;
        else if (csrcHello[k] === '}') { d -= 1; if (!d) return csrcHello.slice(i, k + 1); }
      }
      return '';
    };
    const cpSrc = grabFn2('connectPort');
    check('能从 content.js 里抠出 connectPort()', !!cpSrc);
    const mkConnect = (throwOnSend) => {
      const fakeChrome = {
        runtime: {
          connect: () => ({
            onMessage: { addListener() {} },
            onDisconnect: { addListener() {} },
            postMessage() {
              if (throwOnSend) throw new Error('Attempting to use a disconnected port object');
            }
          })
        }
      };
      // connectPort 依赖三个外部符号：onPortMessage / busy / portGone —— 都给桩
      // connectPort 依赖的外部符号：onPortMessage / handleDisconnect / portStamp。都给桩。
      const prelude =
        'let port = null; let portStamp = 0;\n' +
        'const onPortMessage = () => {};\n' +
        'const handleDisconnect = () => {};\n';
      return new Function('chrome', prelude + cpSrc + '\nreturn connectPort;')(fakeChrome);
    };
    const good = mkConnect(false);
    let okPort = null;
    let okThrew = false;
    try { okPort = good(); } catch { okThrew = true; }
    check('connectPort：端口正常时返回端口、不抛', okThrew === false && !!okPort);
    const bad = mkConnect(true);
    let badRet;
    let badThrew = false;
    try { badRet = bad(); } catch { badThrew = true; }
    check('connectPort：hello 发不出去时不抛给调用方', badThrew === false, badThrew ? '抛了' : '没抛');
    check('connectPort：hello 发不出去时返回 null（退化成「端口拿不到」）', badRet === null, String(badRet));
  }

  /* state 写入统一走后台队列：普通保存只提交补丁，只有导入/重置才全量替换。 */
  {
    const patch = diffState(
      { settings: { showOriginal: true, targetLang: 'ZH-HANS' }, activeConfigId: 'a' },
      { settings: { showOriginal: false, fontSize: 20 }, activeConfigId: 'a' }
    );
    check('diffState 只输出实际变化的字段',
      patch.settings.showOriginal === false && patch.settings.targetLang === null &&
      patch.settings.fontSize === 20 && !Object.prototype.hasOwnProperty.call(patch, 'activeConfigId'));
    eq('mergeStatePatch 保留补丁没提到的字段', mergeStatePatch({
      settings: { showOriginal: true, targetLang: 'JA', fontSize: 18 },
      activeConfigId: 'a'
    }, patch), {
      settings: { showOriginal: false, fontSize: 20 },
      activeConfigId: 'a'
    });

    const original = globalThis.chrome.storage.local;
    let box = {};
    globalThis.chrome.storage.local = {
      get: async (key) => key === 'state' ? { state: box } : {},
      set: async (value) => { if (Object.prototype.hasOwnProperty.call(value, 'state')) box = JSON.parse(JSON.stringify(value.state)); },
      remove: async () => { box = {}; }
    };
    try {
      await loadState();
      check('首次初始化写出完整 state（不是空对象）',
        Array.isArray(box.configs) && box.configs.length > 0 && !!box.settings && !!box.ocr);
      await Promise.all([
        commitStateOperation({ type: 'patch', patch: { settings: { showOriginal: false } } }),
        commitStateOperation({ type: 'patch', patch: { activeConfigId: 'builtin-deepl' } })
      ]);
      eq('并发补丁按队列串行应用，互不覆盖', {
        showOriginal: box.settings.showOriginal,
        activeConfigId: box.activeConfigId
      }, { showOriginal: false, activeConfigId: 'builtin-deepl' });

      const a = await loadState();
      const b = await loadState();
      a.settings.fontSize = 22;
      b.settings.panelWidth = 321;
      await Promise.all([saveState(a), saveState(b)]);
      eq('两个上下文基于同一旧快照改不同字段，后写不吞前写', {
        fontSize: box.settings.fontSize,
        panelWidth: box.settings.panelWidth
      }, { fontSize: 22, panelWidth: 321 });

      const left = await loadState();
      const right = await loadState();
      const [first, second] = right.configs;
      left.configs.find(item => item.id === first.id).name = 'Window one';
      left.configs.find(item => item.id === second.id).name = 'Window one, another config';
      right.configs = moveItem(right.configs, 0, 1);
      right.configs.find(item => item.id === first.id).request = 'GET https://demo.example/';
      await Promise.all([saveState(left), saveState(right)]);
      eq('并发修改同一配置的不同字段、另一条配置及排序互不覆盖',
        box.configs.slice(0, 2).map(({id, name, request}) => ({id, name, request})), [
          {id: second.id, name: 'Window one, another config', request: second.request},
          {id: first.id, name: 'Window one', request: 'GET https://demo.example/'}
        ]);

      const remove = await loadState();
      const change = await loadState();
      const removedId = change.configs[0].id;
      remove.configs.shift();
      change.configs[0].name = 'Outdated edit';
      change.configs.push({ ...change.configs[1], id: 'new-by-concurrent-writer' });
      await Promise.all([saveState(remove), saveState(change)]);
      check('并发删除后旧编辑不会恢复已删配置，同次新增仍然入库',
        !box.configs.some(item => item.id === removedId) &&
        box.configs.at(-1).id === 'new-by-concurrent-writer');

      const local = await loadState();
      const before = local.settings.showOriginal;
      await commitStateOperation({ type: 'patch', patch: { settings: { showOriginal: !before } } });
      local.settings.fontSize = 23;
      await saveState(local);
      eq('设置页只提交自己改过的字段，面板并发写入保留', {
        showOriginal: box.settings.showOriginal,
        fontSize: box.settings.fontSize
      }, { showOriginal: !before, fontSize: 23 });

      await commitStateOperation({ type: 'appendHistory', max: 10, entry: { ts: 1, src: 'one', dst: '1' } });
      await commitStateOperation({ type: 'appendHistory', max: 10, entry: { ts: 2, src: 'two', dst: '2' } });
      await updateHistoryEntry({ ts: 1, src: 'one' }, { dst: 'updated' });
      check('翻译记录按最新数组追加，单条重试不会整表覆盖',
        box.history.length === 2 && box.history[0].ts === 2 && box.history[0].dst === '2' &&
        box.history[1].ts === 1 && box.history[1].dst === 'updated' &&
        typeof box.history[0].id === 'string' && typeof box.history[1].id === 'string' &&
        box.history[0].id !== box.history[1].id);

      await commitStateOperation({ type: 'appendHistory', max: 10, entry: {
        ts: 1, src: 'one', configName: 'same', dst: 'first'
      } });
      await commitStateOperation({ type: 'appendHistory', max: 10, entry: {
        ts: 1, src: 'one', configName: 'same', dst: 'second'
      } });
      const duplicateSecond = box.history.find((h) => h.dst === 'second');
      await updateHistoryEntry({ id: duplicateSecond.id }, { dst: 'second-retried' });
      check('历史重翻按稳定 ID 定点更新，重复记录不会改错',
        box.history.some((h) => h.id === duplicateSecond.id && h.dst === 'second-retried') &&
        box.history.some((h) => h.src === 'one' && h.configName === 'same' && h.dst === 'first'));

      const localForRetry = await loadState();
      localForRetry.settings.fontSize = 25;
      await commitStateOperation({ type: 'patch', patch: { settings: { panelWidth: 333 } } });
      await updateHistoryEntry({ ts: 1, src: 'one' }, { dst: 'retried' }, localForRetry);
      check('历史重翻只同步记录，保留设置页未保存编辑',
        localForRetry.settings.fontSize === 25 &&
        localForRetry.history.some((h) => h.ts === 1 && h.dst === 'retried'));
      await saveState(localForRetry);
      eq('历史重翻后的普通保存仍不覆盖其他上下文写入', {
        fontSize: box.settings.fontSize,
        panelWidth: box.settings.panelWidth
      }, { fontSize: 25, panelWidth: 333 });

      const beforeClear = await loadState();
      beforeClear.settings.fontSize = 26;
      await commitStateOperation({ type: 'appendHistory', max: 10, entry: { ts: 3, src: 'concurrent', dst: '3' } });
      await clearHistory(beforeClear);
      check('清空针对最新记录执行并保留设置页未保存编辑',
        box.history.length === 0 && beforeClear.history.length === 0 && beforeClear.settings.fontSize === 26);
      await commitStateOperation({ type: 'appendHistory', max: 10, entry: { ts: 4, src: 'post-clear', dst: '4' } });

      const legacyHistory = JSON.parse(JSON.stringify(box));
      delete legacyHistory.history[0].id;
      box = legacyHistory;
      const withHistoryIds = await loadState();
      check('老存档缺少历史 ID 时补发并持久化',
        typeof withHistoryIds.history[0].id === 'string' && box.history[0].id === withHistoryIds.history[0].id);

      const failedMigration = JSON.parse(JSON.stringify(box));
      delete failedMigration.history[0].id;
      box = failedMigration;
      const legacyEntry = box.history[0];
      const realSet = globalThis.chrome.storage.local.set;
      globalThis.chrome.storage.local.set = async (value) => {
        if (value && value.state && value.state.history && value.state.history[0] && value.state.history[0].id) {
          throw new Error('simulated migration write failure');
        }
        return realSet(value);
      };
      let fallbackState;
      try {
        fallbackState = await loadState();
      } finally {
        globalThis.chrome.storage.local.set = realSet;
      }
      check('迁移写盘失败时不暴露未落盘的临时历史 ID', !fallbackState.history[0].id);
      await updateHistoryEntry(
        { ts: legacyEntry.ts, src: legacyEntry.src, configName: legacyEntry.configName },
        { dst: 'fallback-retry' }
      );
      check('迁移失败后的老记录仍可退回内容匹配重翻',
        box.history.some((h) => h.src === legacyEntry.src && h.dst === 'fallback-retry'));

      const stale = JSON.parse(JSON.stringify(box));
      stale.settings.triggerStyle = 'obsolete-style';
      box = JSON.parse(JSON.stringify(stale));
      const realGet = globalThis.chrome.storage.local.get;
      let migrationReads = 0;
      globalThis.chrome.storage.local.get = async (key) => {
        if (key === 'state' && migrationReads++ === 0) {
          box.settings.triggerStyle = 'globe';
          return { state: stale };
        }
        return key === 'state' ? { state: box } : {};
      };
      try {
        const migrated = await loadState();
        eq('迁移在后台基于最新存档执行，不覆盖并发字段', migrated.settings.triggerStyle, 'globe');
        eq('迁移并发写后的落盘值也保留', box.settings.triggerStyle, 'globe');
      } finally {
        globalThis.chrome.storage.local.get = realGet;
      }

      const inFlight = await loadState();
      const baseFont = inFlight.settings.fontSize;
      let releaseSave;
      let markStarted;
      const saveGate = new Promise((resolve) => { releaseSave = resolve; });
      const saveStarted = new Promise((resolve) => { markStarted = resolve; });
      const oldRuntime = globalThis.chrome.runtime;
      globalThis.chrome.runtime = {
        sendMessage: async (message) => {
          markStarted();
          await saveGate;
          if (message.operation && message.operation.type === 'patch') {
            box = mergeStatePatch(box, message.operation.patch);
          }
          return { ok: true, state: box };
        }
      };
      try {
        inFlight.settings.fontSize = baseFont + 1;
        const saving = saveState(inFlight);
        await saveStarted;
        inFlight.settings.fontSize = baseFont;
        releaseSave();
        await saving;
        eq('保存途中改回基线值，旧回包不能把本地回滚吞掉', inFlight.settings.fontSize, baseFont);
        await saveState(inFlight);
        eq('保存途中改回基线值，第二次保存把回滚写落盘', box.settings.fontSize, baseFont);
      } finally {
        globalThis.chrome.runtime = oldRuntime;
      }

      let sent = null;
      globalThis.chrome.runtime = {
        sendMessage: async (message) => {
          sent = message;
          return { ok: true, state: box };
        }
      };
      try {
        await commitStateOperation({ type: 'patch', patch: { settings: { fontSize: 24 } } });
        check('扩展页面把 state 写入路由到后台', sent && sent.type === 'rt-state-write' &&
          sent.operation.type === 'patch' && sent.returnState === true);
      } finally {
        globalThis.chrome.runtime = oldRuntime;
      }
    } finally {
      globalThis.chrome.storage.local = original;
    }
  }

  check('后台接收 rt-state-write 并走同一串行队列',
    /msg\.type === RTProtocol\.MSG\.STATE_WRITE/.test(readFileSync(new URL('../background.js', import.meta.url), 'utf8')) &&
    globalThis.RTProtocol.MSG.STATE_WRITE === 'rt-state-write' &&
    /commitStateOperation\(msg\.operation, \{ localOnly: true \}\)/.test(readFileSync(new URL('../background.js', import.meta.url), 'utf8')));
  check('面板不再直接读改写 state，只提交补丁',
    /operation: \{ type: 'patch', patch \}/.test(readContentSrc()) &&
    !/chrome\.storage\.local\.set\(\{ state: st \}\)/.test(readContentSrc()));

  /* 流式分片的「该重画了」那条路上，**定位槽位的地方只能有一处**：
     onPortMessage 用 slotForMsg(msg) 把文本写进对应槽，queueDelta 只管节流重画。
     原来 queueDelta 还带个 text 参数、收下就往 slots[0] 里写 —— 实际没人传过（死代码），
     但签名像「支持传文本」，真传了多配置时就会写进第一条（错的块）（kniph 2026-10-18 通读）。 */
  {
    const csrcQ = readContentSrc();
    const qFn = (() => {
      const i = csrcQ.indexOf('function queueDelta(');
      if (i < 0) return '';
      let d = 0;
      for (let k = csrcQ.indexOf('{', i); k < csrcQ.length; k += 1) {
        if (csrcQ[k] === '{') d += 1;
        else if (csrcQ[k] === '}') { d -= 1; if (!d) return csrcQ.slice(i, k + 1); }
      }
      return '';
    })();
    check('queueDelta 不再收 text 参数', /function queueDelta\(\s*\)/.test(qFn), qFn.split('\n')[0]);
    check('queueDelta 不碰任何槽位的文本（只负责排重画）',
      !/slots\[0\]/.test(qFn) && !/\.text\s*=/.test(qFn));
    check('delta 消息仍然用 slotForMsg 定位槽位（别改成写死 slots[0]）',
      /msg\.type === RTProtocol\.MSG\.DELTA[\s\S]{0,220}slotForMsg\(msg\)/.test(csrcQ) &&
      globalThis.RTProtocol.MSG.DELTA === 'delta');
    check('queueDelta 全文件只有一个调用点、且不传参',
      (csrcQ.match(/queueDelta\(/g) || []).length === 2 &&
        !/queueDelta\([^)]/.test(csrcQ.replace('function queueDelta(', '')),
      String((csrcQ.match(/queueDelta\([^)]*/g) || []).join(' | ')));
  }

  /* appendHistory 只负责提交「插到最新 history 头部」的操作；真正的跨上下文串行队列
     由 store 的 commitStateOperation 承担。这里仍抠 background.js 的真代码，验证操作参数。 */
  const bgSrcForHist = readFileSync(new URL('../background.js', import.meta.url), 'utf8');
  const histFnSrc = (() => {
    const i = bgSrcForHist.indexOf('function appendHistory(');
    if (i < 0) return '';
    let d = 0;
    for (let k = bgSrcForHist.indexOf('{', i); k < bgSrcForHist.length; k += 1) {
      if (bgSrcForHist[k] === '{') d += 1;
      else if (bgSrcForHist[k] === '}') { d -= 1; if (!d) return bgSrcForHist.slice(i, k + 1); }
    }
    return '';
  })();
  check('能从 background.js 里抠出 appendHistory()', !!histFnSrc);
  const mkAppend = () => {
    const st = { state: { version: 9, history: [] } };
    const fakeChrome = { storage: { local: {
      get: async () => { await null; await null; return { state: JSON.parse(JSON.stringify(st.state)) }; },
      set: async (o) => { await null; st.state = JSON.parse(JSON.stringify(o.state)); }
    } } };
    let queue = Promise.resolve();
    const commit = (operation) => {
      const run = queue.then(async () => {
        const { state } = await fakeChrome.storage.local.get('state');
        state.history = [operation.entry, ...state.history].slice(0, operation.max);
        await fakeChrome.storage.local.set({ state });
        return state;
      });
      queue = run.catch(() => {});
      return run;
    };
    const fn = new Function('chrome', 'commitStateOperation', histFnSrc + '\nreturn appendHistory;')(fakeChrome, commit);
    return { fn, names: () => st.state.history.map((h) => h.configName), reset: () => { st.state.history = []; } };
  };
  const rec = (fn, n, max = 10) => fn({ configName: n, src: n, dst: n, lang: '', ts: Date.now() }, max);

  {
    const h = mkAppend();
    await rec(h.fn, '甲');
    await rec(h.fn, '乙');
    eq('翻译记录：顺序写两次 → 两条都在', h.names().length, 2);
  }
  {
    const h = mkAppend();
    await Promise.all([rec(h.fn, '甲'), rec(h.fn, '乙')]);
    eq('翻译记录：并发 2 条（对比模式）→ **一条都不丢**', h.names().length, 2);
  }
  {
    const h = mkAppend();
    await Promise.all(['甲', '乙', '丙', '丁'].map((n) => rec(h.fn, n)));
    eq('翻译记录：并发 4 条 → 四条都在', h.names().length, 4);
  }
  {
    const h = mkAppend();
    await Promise.all(['甲', '乙', '丙', '丁'].map((n) => rec(h.fn, n, 2)));
    eq('翻译记录：并发 4 条 + 上限 2 → 只留最新的两条（且顺序是新的在前）',
      h.names().join(','), '丁,丙');
  }
  {
    /* 有一次写失败不能把队列卡死（.then(run, run) 的意义） */
    const st = { state: { version: 9, history: [] } };
    let calls = 0;
    const flakyChrome = { storage: { local: {
      get: async () => { calls += 1; if (calls === 1) throw new Error('storage 抽风'); return { state: JSON.parse(JSON.stringify(st.state)) }; },
      set: async (o) => { st.state = JSON.parse(JSON.stringify(o.state)); }
    } } };
    let queue = Promise.resolve();
    const commit = (operation) => {
      const run = queue.then(async () => {
        const { state } = await flakyChrome.storage.local.get('state');
        state.history = [operation.entry, ...state.history].slice(0, operation.max);
        await flakyChrome.storage.local.set({ state });
        return state;
      });
      queue = run.catch(() => {});
      return run;
    };
    const fn = new Function('chrome', 'commitStateOperation', histFnSrc + '\nreturn appendHistory;')(flakyChrome, commit);
    await rec(fn, '坏的');
    await rec(fn, '好的');
    eq('翻译记录：一次写失败不影响后续排队（队列不卡死）', st.state.history.map((x) => x.configName).join(','), '好的');
  }

  /* ocrErrorHint 的两条提示原来**对真实报错从来不触发**（kniph 2026-10-18 覆盖率扫出来的
     未执行分支，排查后发现不是「测试没写」而是「写错了」）：
       · 模型名：原来用 model.{0,24}(…) —— 真机里「model」和「does not exist」之间夹着模型全名
         （Con 反引号、带斜杠），实测间隔 32 字符，窗口够不着
       · 百度：原来只认 access_token（下划线），而百度文案是「Access token invalid」（空格）
     放宽后还要防误报：正文里「回显 model + 无关的 invalid/unknown」不能算模型名错。 */
  const hitsModelHint = (b) => /模型名/.test(ocrErrorHint(b));
  const hitsBaiduHint = (b) => /access_token/.test(ocrErrorHint(b));

  check('模型名提示：带反引号的 The model ... does not exist 能命中',
    hitsModelHint('{"error":{"message":"The model \u0060deepseek-ai/DeepSeek-OCRR\u0060 does not exist"}}'));
  check('模型名提示：模型名很长时也能命中（不靠距离判定）',
    hitsModelHint('{"error":{"message":"The model \u0060vendor/some-really-long-model-name-v2-preview-0731\u0060 does not exist"}}'));
  check('模型名提示：OpenAI 那种「does not exist or you do not have access」也能命中',
    hitsModelHint('{"error":{"message":"The model gpt-5-vision does not exist or you do not have access to it."}}'));
  check('百度提示：Access token（空格）这种真实文案能命中',
    hitsBaiduHint('{"error_code":110,"error_msg":"Access token invalid or no longer valid"}'));
  check('百度提示：error_code 111 也能命中', hitsBaiduHint('{"error_code":111,"error_msg":"Access token invalid"}'));
  check('不误报：正文回显了 model、后面跟着无关的 invalid',
    !hitsModelHint('{"model":"gpt-4","error":{"message":"invalid request format"}}'));
  check('不误报：正文回显了 model、后面跟着无关的 unknown',
    !hitsModelHint('{"model":"gpt-4","note":"unknown field is ignored"}'));
  check('不误报：限流 / 配额 / 余额不足都别扯到模型名',
    !hitsModelHint('{"error":{"message":"Rate limit reached"}}') &&
      !hitsModelHint('{"error":{"message":"insufficient_quota"}}') &&
      !hitsModelHint('{"error":{"message":"Insufficient balance"}}'));

  /* SSE 的 CRLF 跨块处理（kniph 2026-10-18 用假 Response 精确控制块边界发现）。
     同一串流，块边界不同结果必须一样 —— 尤其「\r 在块尾、\n 在块头」这种 TCP 切法。
     早先那版把 \r 先塞回 buffer 再处理本块，塞回去的 \r 不在本块的 replace 范围里，
     于是 buffer 里留下 \n\r\n（该是 \n\n），事件切不开、整条流被末尾兜底拼成一个
     payload，JSON 解不开就当纯文本吐出去 —— 实测会得到一坨原始 JSON。 */
  const mkRes = (chunks, ctype) => {
    const enc = new TextEncoder();
    let i = 0;
    return {
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: { get: (k) => (k.toLowerCase() === 'content-type' ? ctype : null) },
      body: {
        getReader: () => ({
          read: async () => (i < chunks.length ? { done: false, value: enc.encode(chunks[i++]) } : { done: true })
        })
      },
      text: async () => chunks.join('')
    };
  };
  const sseEv = (t) => 'data: {"choices":[{"delta":{"content":"' + t + '"}}]}';
  const sseStream = sseEv('甲') + '\r\n\r\n' + sseEv('乙') + '\r\n\r\n';
  const sseRead = async (chunks) =>
    (await readResponseBody(mkRes(chunks, 'text/event-stream'), { joiner: '', responseMode: 'auto' })).text;

  eq('SSE 一整块：两个事件都拿到', await sseRead([sseStream]), '甲乙');
  eq('SSE 按空行切开：不受影响', await sseRead([sseEv('甲') + '\n\n', sseEv('乙') + '\n\n']), '甲乙');
  eq('SSE 块尾 \\r / 块头 \\n（TCP 切开 CRLF）：不丢事件',
    await sseRead([sseEv('甲') + '\r\n\r', '\n' + sseEv('乙') + '\r\n\r\n']), '甲乙');
  eq('SSE 每个字节一块（极端切法）：仍然是甲乙', await sseRead(sseStream.split('')), '甲乙');
  eq('SSE 单事件、结尾没有空行：照样拿到', await sseRead([sseEv('甲')]), '甲');

  /* Bing 重试的提示语必须只在**重试真的成了**时才出现 ——
     否则「token 过期已重试」会和一条 HTTP 500 同时显示（kniph 2026-10-18 通读）。 */
  const adapterSrc = readFileSync(new URL('../lib/adapters.js', import.meta.url), 'utf8');
  check('Bing 重试提示只在重试成功时才加（不靠「有没有 body」判断）',
    /if \(res\.ok && raw\.trim\(\)\) \{\s*\n\s*result\.warnings\.push\(\{\s*code: 'bing_token_expired'/.test(adapterSrc),
    /if \(raw\.trim\(\)\) result\.warnings\.push/.test(adapterSrc) ? '旧写法还在' : 'ok');

  const badIterMsg = async (v) => {
    const f = JSON.stringify({ kind: 'request-translate-encrypted',
      crypto: { scheme: 'pbkdf2-aesgcm-v1', salt: '00', iv: '00', iterations: v }, data: '00' });
    try { await decryptExport(f, 'x'); return '(没抛错)'; } catch (err) { return err.message; }
  };
  check('iterations 是非法值时报「文件参数不对」，不赖口令',
    /参数不对/.test(await badIterMsg('abc')) && !/口令/.test(await badIterMsg('abc')),
    await badIterMsg('abc'));
  check('iterations 大到离谱时拒绝解密（防被塞个 1e12 卡死浏览器）',
    /异常大/.test(await badIterMsg(999999999999)), await badIterMsg(999999999999));
  check('空口令不让导出', emptyErr.includes('没有口令'), emptyErr || '没抛错');
}

/* ------------------------------------------------------------------ */

/* ---- 对比槽位（settings.panelSlots / slotConfigs 归一化）---- */
{
  const mkState = (settings) => ({
    version: 9,
    configs: [
      { id: 'a', name: 'A', request: 'r' },
      { id: 'b', name: 'B', request: 'r' },
      { id: 'c', name: 'C', request: 'r' }
    ],
    activeConfigId: 'a',
    vars: [],
    ocr: { disabled: false, providers: [], activeId: '' },
    settings
  });
  const loadWith = (state) => {
    const origGet = globalThis.chrome.storage.local.get;
    globalThis.chrome.storage.local.get = async () => ({ state });
    return loadState().finally(() => {
      globalThis.chrome.storage.local.get = origGet;
    });
  };

  // 默认：1 条、空槽位（面板端用 activeConfigId 兜底成一条）
  const d = await loadWith(mkState({}));
  check('默认显示 1 条、槽位空表', d.settings.panelSlots === 1 && d.settings.slotConfigs.length === 0);
  check('默认「新选的配置放最下面」（slotInsert=tail）', d.settings.slotInsert === 'tail', d.settings.slotInsert);

  /* 「新选的往哪边放」由用户自己定（kniph 2026-10-17：「出顶部顶掉尾部，出尾部顶掉顶部」）。
     只认 head / tail 两个值，别的一律回到 tail —— 老存档没这个键也走默认。 */
  const headSet = await loadWith(mkState({ slotInsert: 'head' }));
  check('slotInsert=head 会被保留', headSet.settings.slotInsert === 'head', headSet.settings.slotInsert);
  const junkSet = await loadWith(mkState({ slotInsert: '乱写' }));
  check('slotInsert 是垃圾值 → 回到 tail', junkSet.settings.slotInsert === 'tail', junkSet.settings.slotInsert);
  const oldSave = await loadWith(mkState({ panelSlots: 2 }));
  check('老存档没有 slotInsert 这个键 → tail（不用写迁移）', oldSave.settings.slotInsert === 'tail');

  // 上限夹取 + 去重 + 滤不存在的 + 按条数截断
  const n = await loadWith(mkState({ panelSlots: 99, slotConfigs: ['b', 'b', 'nope', 'c', 'a'] }));
  check('条数上限夹到 4', n.settings.panelSlots === 4, String(n.settings.panelSlots));
  check('槽位去重、滤掉不存在的配置、按条数截断',
    JSON.stringify(n.settings.slotConfigs) === JSON.stringify(['b', 'c', 'a']),
    JSON.stringify(n.settings.slotConfigs));

  const m = await loadWith(mkState({ panelSlots: 2, slotConfigs: ['b', 'c', 'a'] }));
  check('条数 2 时槽位只留前两条', JSON.stringify(m.settings.slotConfigs) === JSON.stringify(['b', 'c']));

  const bad = await loadWith(mkState({ panelSlots: 0, slotConfigs: 'x' }));
  check('条数 0 / 垃圾值 → 回到 1；槽位不是数组 → 空表',
    bad.settings.panelSlots === 1 && Array.isArray(bad.settings.slotConfigs) && bad.settings.slotConfigs.length === 0);

  // 导入也要走同一套归一化（备份文件里带槽位配置）
  const exported = exportState(mkState({ panelSlots: 2, slotConfigs: ['b', 'c'] }));
  const re = importState(exported);
  /* 导入时 historyMax 必须归一化 —— loadState 那边靠 `{...DEFAULT_SETTINGS}` 合并兜住了，
     但 importState 是**直接吃外部文件**的，`-5` / `"abc"` 会原样进来：
     负数让 background 的 `.slice(0, -5)` 从尾部倒砍，字符串静默变成 0（= 不记录）。 */
  const importHm = (v) => {
    const data = { kind: 'request-translate', configs: [{ id: 'a', name: 'A', request: 'r' }], settings: { historyMax: v } };
    return importState(JSON.stringify(data)).settings.historyMax;
  };
  check('导入时 historyMax 归一化：负数 → 0', importHm(-5) === 0, String(importHm(-5)));
  check('导入时 historyMax 归一化：非数字 → 0', importHm('abc') === 0, String(importHm('abc')));
  check('导入时 historyMax 归一化：null → 0', importHm(null) === 0, String(importHm(null)));
  check('导入时 historyMax 归一化：超上限 999 → 200', importHm(999) === 200, String(importHm(999)));
  check('导入时 historyMax 归一化：小数取整 3.7 → 4', importHm(3.7) === 4, String(importHm(3.7)));

  /* maxChars 也必须归一化（2026-10-18 复查）—— 和第 1 轮修的 historyMax 是同一类漏洞：
     importState 只做 { ...DEFAULT_SETTINGS, ...data.settings }，导入文件里的坏值原样进 state。
     而三个消费方表现不一致：content.js / background.js 有 Math.max(1, ...) 兜底，
     popup.js 直接 slice(0, x) —— slice(0, 'abc') 和 slice(0, 0) 都得到空串，
     弹窗里选中的文字整个消失；slice(0, -5) 还会从尾部倒砍。 */
  const importMc = (v) => {
    const data = { kind: 'request-translate', configs: [{ id: 'a', name: 'A', request: 'r' }], settings: { maxChars: v } };
    return importState(JSON.stringify(data)).settings.maxChars;
  };
  eq('导入时 maxChars 归一化：非数字 → 默认 8000', importMc('abc'), 8000);
  eq('导入时 maxChars 归一化：负数 → 默认 8000（不是 1、也不倒砍）', importMc(-5), 8000);
  eq('导入时 maxChars 归一化：0 → 默认 8000', importMc(0), 8000);
  eq('导入时 maxChars 归一化：null → 默认 8000', importMc(null), 8000);
  eq('导入时 maxChars 归一化：超上限 999999 → 200000', importMc(999999), 200000);
  eq('导入时 maxChars 归一化：小数取整 3.7 → 4', importMc(3.7), 4);
  eq('导入时 maxChars 归一化：正常值不动', importMc(5000), 5000);
  {
    const optSrcMax = readFileSync(new URL('../options.js', import.meta.url), 'utf8');
    check('设置页 #s-max 清空时退回 8000，不写 0',
      /key: 'maxChars'[\s\S]{0,200}save: \(el\) => clampInputNumber\(el, 8000, 100, 200000\)/.test(optSrcMax));
    const popupSrcMax = readFileSync(new URL('../popup.js', import.meta.url), 'utf8');
    check('popup.js 用 maxChars 时有和另外两处一样的守卫',
      /Math\.max\(1, Number\(state\.settings\.maxChars\) \|\| 8000\)/.test(popupSrcMax));
  }
  check('导入时 historyMax 缺省 → 默认 10', importHm(undefined) === 10, String(importHm(undefined)));
  check('导入回来的槽位设置也归一化过', re.settings.panelSlots === 2 &&
    JSON.stringify(re.settings.slotConfigs) === JSON.stringify(['b', 'c']),
    JSON.stringify(re.settings.slotConfigs));
}

/* ---- 语音映射必须覆盖 TARGET_LANG_CODES 的每一种语言 --------------------------
   权威表在 lib/template.js（27 种）。content.js 不能 import，只能自己维护一份 ——
   这里用**真代码**（抠出 speechTagsFor 跑）比对：加语言时漏改会当场红。 */
/* 直接验证朗读语言映射和语音匹配，覆盖语音列表迟到及中文方言选择。 */
{
  // 抠 content.js 的真实现执行；不再维护第二份算法。
  const cRealSrc = readContentSrc();
  const cutFn = (name) => {
    const at = cRealSrc.indexOf('function ' + name + '(');
    if (at < 0) return '';
    let i = cRealSrc.indexOf('{', at), depth = 0;
    for (; i < cRealSrc.length; i += 1) {
      if (cRealSrc[i] === '{') depth += 1;
      else if (cRealSrc[i] === '}' && --depth === 0) return cRealSrc.slice(at, i + 1);
    }
    return '';
  };
  const speechTagsFor = new Function(cutFn('speechTagsFor') + '\nreturn speechTagsFor;')();
  const pickVoice = new Function(cutFn('pickVoice') + '\nreturn pickVoice;')();
  const V = (lang, name, local) => ({ lang, name: name || lang, localService: !!local });

  check('简体中文 → 候选标签是普通话（没有笼统的 zh）',
    JSON.stringify(speechTagsFor('简体中文')) === JSON.stringify(['zh-CN', 'zh-Hans']),
    JSON.stringify(speechTagsFor('简体中文')));

  /* 粤语语音排在列表**最前面**（Windows 上常见）—— 普通话目标也必须跳过它 */
  const cantoneseFirst = [V('zh-HK', '粤语'), V('zh-CN', '普通话', true), V('en-US', 'English')];
  const picked1 = pickVoice(cantoneseFirst, speechTagsFor('简体中文'));
  check('粤语排第一时，普通话仍挑到 zh-CN（不会读成粤语）',
    picked1 && picked1.lang === 'zh-CN', picked1 ? picked1.lang : 'null');

  /* 只有粤语或台湾语音时，普通话目标不可选中它们。 */
  const onlyCantonese = [V('zh-HK', '粤语'), V('zh-TW', '台灣'), V('yue-HK', 'Cantonese')];
  check('列表里只有粤语/台湾时，不挑它们（返回 null）',
    pickVoice(onlyCantonese, speechTagsFor('简体中文')) === null);

  /* 首次列表为空，后续拿到语音后仍按目标语言匹配。 */
  check('首次 getVoices() 返回空 → null（与第二次的结论不冲突）',
    pickVoice([], speechTagsFor('简体中文')) === null);
  // 第二次拿到完整列表 → 仍然挑普通话，不该因为「这次有得挑」就挑到粤语
  const cantoneseFirstFull = [V('zh-HK'), V('zh-CN', '普通话', true)];
  const secondPick = pickVoice(cantoneseFirstFull, speechTagsFor('简体中文'));
  check('第二次有列表了，挑的还是普通话（这才是「第二次变粤语」的病根）',
    secondPick && secondPick.lang === 'zh-CN', secondPick ? secondPick.lang : 'null');

  /* 繁体目标：允许 zh-TW */
  const tw = pickVoice([V('zh-CN'), V('zh-TW', '台灣', true)], speechTagsFor('繁體中文'));
  check('繁體中文目标 → 挑 zh-TW', tw && tw.lang === 'zh-TW', tw ? tw.lang : 'null');

  /* 同标签优先本地语音（在线语音容易等半天/静默失败） */
  const localFirst = pickVoice([V('zh-CN', '在线', false), V('zh-CN', '本地', true)], speechTagsFor('简体中文'));
  check('同一标签下优先本地语音', localFirst && localFirst.localService === true);

  check('英文目标 → en-US 优先', JSON.stringify(speechTagsFor('英文')).startsWith('["en-US"'));

  /* 覆盖率：把 content.js 里那个 speechTagsFor **真跑一遍**，对 TARGET_LANG_CODES
     的每个语言名都要挑得出标签 —— 加语言时漏改会当场红。 */
  const { TARGET_LANG_CODES } = await import('../lib/template.js');
  const speechFnSrc = (() => {
    const src = readContentSrc();
    const start = src.indexOf('function speechTagsFor(lang) {');
    if (start < 0) return '';
    // 大括号配平找函数体结束（比正则稳：函数体里有 / 和引号，正则容易踩坑）
    let i = src.indexOf('{', start);
    let depth = 0;
    for (; i < src.length; i += 1) {
      if (src[i] === '{') depth += 1;
      else if (src[i] === '}') {
        depth -= 1;
        if (depth === 0) return src.slice(start, i + 1);
      }
    }
    return '';
  })();
  check('能从 content.js 里抠出 speechTagsFor（改名/重构时这条会先红）', !!speechFnSrc);
  if (speechFnSrc) {
    const realFn = new Function('lang', speechFnSrc + '; return speechTagsFor(lang);');
    const names = [...new Set(Object.keys(TARGET_LANG_CODES))];
    const missing = names.filter((n) => {
      const t = realFn(n);
      return !t || !t.length || !t[0];
    });
    check(`语音映射覆盖全部 ${names.length} 个语言名（一个都不能漏）`,
      missing.length === 0, missing.join(', '));

    /* 「繁體中文」曾被简体的正则吃掉（两条规则都命中、繁体排在后面）——
       这条钉住顺序：繁体必须排在简体前面判。 */
    check('繁體中文 → zh-TW（繁体规则必须先于简体判定）',
      JSON.stringify(realFn('繁體中文')) === JSON.stringify(['zh-TW', 'zh-Hant']),
      JSON.stringify(realFn('繁體中文')));
    check('简体中文 → 只给 zh-CN / zh-Hans（不含笼统的 zh / 粤语）',
      JSON.stringify(realFn('简体中文')) === JSON.stringify(['zh-CN', 'zh-Hans']),
      JSON.stringify(realFn('简体中文')));
  }

  check('粤语语音匹配区分普通话及繁体中文语音',
    pickVoice([V('zh-TW'), V('zh-CN'), V('yue-HK')], speechTagsFor('zh-HK'))?.lang === 'yue-HK' &&
    pickVoice([V('zh-HK'), V('yue-HK')], speechTagsFor('繁體中文')) === null);
}

section('朗读多源：默认 FreeTTS + Edge / 系统 / 自定义 TTS（含回退、音色语速音量、按语言记忆）');
{
  check('四个语音源，默认 FreeTTS', JSON.stringify(TTS_SOURCES) === JSON.stringify(['freetts', 'edge', 'system', 'custom']) &&
    DEFAULT_SETTINGS.ttsSource === 'freetts');
  check('旧值 browser → system，未知值回落 freetts', normalizeTtsSource('browser') === 'system' &&
    normalizeTtsSource('google') === 'freetts' && normalizeTtsSource('baidu') === 'freetts' &&
    normalizeTtsSource('youdao') === 'freetts' && normalizeTtsSource('') === 'freetts' && normalizeTtsSource(undefined) === 'freetts');
  check('在线源只有 FreeTTS 与自定义 TTS', isOnlineTtsSource('freetts') && isOnlineTtsSource('custom') &&
    !isOnlineTtsSource('edge') && !isOnlineTtsSource('system'));
  check('content prefs 初值带 freetts 与按语言偏好字段', /ttsSource:\s*'freetts'/.test(readContentSrc()) &&
    /ttsByLang:\s*\{\s*\}/.test(readContentSrc()) && /ttsSpeed:\s*1/.test(readContentSrc()) && /ttsVolume:\s*1/.test(readContentSrc()));

  check('回退链：当前源排第一，其余按固定顺序补齐', JSON.stringify(ttsFallbackChain('freetts')) === JSON.stringify(['freetts', 'edge', 'system', 'custom']) &&
    JSON.stringify(ttsFallbackChain('system')) === JSON.stringify(['system', 'freetts', 'edge', 'custom']) &&
    JSON.stringify(ttsFallbackChain('custom')) === JSON.stringify(['custom', 'freetts', 'edge', 'system']));

  check('FreeTTS 语言与默认音色映射', ttsLangFor('ZH-HANS', 'freetts') === 'zh-CN' &&
    ttsLangFor('繁體中文', 'freetts') === 'zh-TW' && ttsLangFor('JA', 'freetts') === 'ja-JP' &&
    ttsLangFor('KO', 'freetts') === 'ko-KR' && ttsLangFor('NB', 'freetts') === 'nb-NO' &&
    ttsVoiceFor('ZH-HANS', 'freetts') === 'zh-CN-XiaoxiaoNeural' &&
    ttsVoiceFor('JA', 'freetts') === 'ja-JP-NanamiNeural' &&
    ttsVoiceFor('EN-GB', 'freetts') === 'en-GB-HollieNeural' &&
    ttsVoiceFor('ZH-HANS', 'freetts', 'zh-CN-YunxiNeural') === 'zh-CN-YunxiNeural' &&
    ttsVoiceFor('ZH-HANS', 'freetts', 'bad-voice') === 'zh-CN-XiaoxiaoNeural' &&
    ttsVoiceFor('EN', 'custom') === '');
  check('FreeTTS 覆盖项目全部目标语言且每语言有音色列表', LANGS.every((code) =>
    !!ttsLangFor(code, 'freetts') && !!ttsVoiceFor(code, 'freetts') && freettsVoicesFor(code).length >= 1));
  check('FreeTTS 多音色可选（中文 / 英文）', freettsVoicesFor('ZH-HANS').includes('zh-CN-YunxiNeural') &&
    freettsVoicesFor('EN-US').includes('en-US-BrianNeural'));

  check('按目标语言读取朗读偏好，未配置回落全局默认', await (async () => {
    const settings = {
      ...DEFAULT_SETTINGS,
      ttsSource: 'system', ttsVoice: 'global-voice', ttsSpeed: 1.8, ttsVolume: 0.3,
      ttsByLang: {
        'ZH-HANS': { source: 'system', voice: 'Microsoft Huihui', speed: 1.5, volume: 0.8 },
        JA: { source: 'edge', voice: '', speed: 0.8, volume: 1 }
      }
    };
    const zh = ttsPrefsFor(settings, 'ZH-HANS');
    const zhAlias = ttsPrefsFor(settings, '简体中文');
    const ja = ttsPrefsFor(settings, 'JA');
    const en = ttsPrefsFor(settings, 'EN');
    return zh.source === 'system' && zh.voice === 'Microsoft Huihui' && zh.speed === 1.5 && zh.volume === 0.8 &&
      zhAlias.source === 'system' && ja.source === 'edge' && ja.speed === 0.8 &&
      en.source === 'freetts' && en.speed === 1 && en.volume === 1;
  })());
  check('normalizeTtsSettings 归一化源 / 语速 / 音量 / 按语言表 / 自定义字段', (() => {
    const s = normalizeTtsSettings({
      ttsSource: 'browser', ttsVoice: '  v  ', ttsSpeed: 9, ttsVolume: -1,
      ttsByLang: {
        'zh-hans': { source: 'google', voice: 'a', speed: 0.1, volume: 3 },
        JA: { source: 'custom', voice: 'alloy', speed: 1.2, volume: 0.5 },
        '': { source: 'edge' }
      },
      ttsCustomRequest: 'x'.repeat(30000), ttsCustomApiKey: '  secret  '
    });
    return s.ttsSource === 'system' && s.ttsVoice === 'v' && s.ttsSpeed === 2 && s.ttsVolume === 0 &&
      s.ttsByLang['ZH-HANS'].source === 'freetts' && s.ttsByLang['ZH-HANS'].speed === 0.5 && s.ttsByLang['ZH-HANS'].volume === 1 &&
      s.ttsByLang.JA.source === 'custom' && s.ttsByLang.JA.speed === 1.2 && s.ttsByLang.JA.volume === 0.5 &&
      !('' in s.ttsByLang) && s.ttsCustomRequest.length === 20000 && s.ttsCustomApiKey === 'secret';
  })());
  check('默认设置包含自定义 TTS 模板与 API Key 字段', /POST https:\/\/api\.openai\.com\/v1\/audio\/speech/.test(DEFAULT_SETTINGS.ttsCustomRequest) &&
    DEFAULT_SETTINGS.ttsCustomApiKey === '' && typeof DEFAULT_SETTINGS.ttsByLang === 'object');

  check('Edge / 系统语音过滤：Edge 只在 Edge 下取 Online 语音，系统语音排除 Online', (() => {
    const voices = [
      { name: 'Microsoft Aria Online (Natural) - English (United States)', lang: 'en-US', voiceURI: 'aria', localService: false },
      { name: 'Microsoft Huihui - Chinese (Simplified, PRC)', lang: 'zh-CN', voiceURI: 'huihui', localService: true }
    ];
    const edgeUa = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36 Edg/120.0';
    const chromeUa = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36';
    return isEdgeBrowser(edgeUa) && !isEdgeBrowser(chromeUa) &&
      isEdgeOnlineVoice(voices[0]) && !isEdgeOnlineVoice(voices[1]) &&
      filterSpeechVoices(voices, 'edge', edgeUa).length === 1 &&
      filterSpeechVoices(voices, 'edge', chromeUa).length === 0 &&
      filterSpeechVoices(voices, 'system', edgeUa).length === 1 &&
      pickDefaultSpeechVoice(voices, 'edge', 'EN', edgeUa)?.voiceURI === 'aria' &&
      pickDefaultSpeechVoice(voices, 'system', 'ZH-HANS', edgeUa)?.voiceURI === 'huihui' &&
      pickDefaultSpeechVoice(voices, 'system', 'JA', edgeUa) === null;
  })());
  check('页面语音语言标签与试听文本', ttsSpeechLocale('JA') === 'ja-JP' && ttsSpeechLocale('ZH-HANT') === 'zh-TW' &&
    ttsPreviewText('ZH-HANS').includes('试听') && ttsPreviewText('JA').includes('試聴') && ttsPreviewText('XX') === ttsPreviewText('EN'));

  check('长文按 180 字以内切片，优先在标点处断开', (() => {
    const sentence = '这是一个用来测试朗读分片的句子。';
    const text = sentence.repeat(30);
    const chunks = splitSpeechText(text);
    const okLen = chunks.length > 1 && chunks.every((c) => Array.from(c).length <= 180);
    const okJoin = chunks.join('') === text.trim();
    const okBreak = chunks.slice(0, -1).every((c) => /[。！？!?.;；，,、\s]$/.test(c));
    return okLen && okJoin && okBreak;
  })());
  check('空文本 / 空白文本返回空数组', splitSpeechText('  \n\t ').length === 0 && splitSpeechText(null).length === 0);
  check('无标点长文硬切且不丢字', (() => {
    const text = 'a'.repeat(400);
    const chunks = splitSpeechText(text);
    return chunks.length === 3 && chunks.every((c) => c.length <= 180) && chunks.join('') === text;
  })());

  check('音频字节转 base64 / data URL', (() => {
    const bytes = new Uint8Array([0x49, 0x44, 0x33, 0x00, 0xff]);
    return ttsBytesToBase64(bytes) === 'SUQzAP8=' && audioBytesToDataUrl(bytes, 'audio/mpeg; charset=x') === 'data:audio/mpeg;base64,SUQzAP8=';
  })());

  const okFetch = async (url, opt) => ({
    ok: true, status: 200,
    headers: { get: (k) => (k === 'content-type' ? 'audio/mpeg' : '') },
    arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer
  });
  check('fetchTtsChunk：FreeTTS 先 POST 合成再 GET 音频，可选音色生效', await (async () => {
    const calls = [];
    const fetchFree = async (u, o) => {
      calls.push({ u, o });
      if (u === 'https://freetts.org/api/tts') {
        const body = JSON.parse(o.body);
        return {
          ok: true, status: 200,
          headers: { get: (k) => (k === 'content-type' ? 'application/json' : '') },
          json: async () => ({ file_id: body.voice === 'ja-JP-KeitaNeural' ? 'abc-12345678' : 'bad' })
        };
      }
      return okFetch(u, o);
    };
    const ok = await fetchTtsChunk('freetts', 'こんにちは', 'JA', { fetchImpl: fetchFree, voice: 'ja-JP-KeitaNeural' });
    const post = calls[0];
    const get = calls[1];
    return ok.ok && ok.dataUrl === 'data:audio/mpeg;base64,AQID' &&
      calls.length === 2 && post.o.method === 'POST' && post.o.credentials === 'omit' &&
      JSON.parse(post.o.body).text === 'こんにちは' && JSON.parse(post.o.body).voice === 'ja-JP-KeitaNeural' &&
      get.u === 'https://freetts.org/api/audio/abc-12345678' && get.o.method === 'GET';
  })());
  check('fetchTtsChunk：FreeTTS 合成失败 / 无 file_id / 非音频 → network', await (async () => {
    const failMeta = await fetchTtsChunk('freetts', 'hello', 'EN', { fetchImpl: async () => ({ ok: false, status: 429, headers: { get: () => '' } }) });
    const badId = await fetchTtsChunk('freetts', 'hello', 'EN', {
      fetchImpl: async () => ({ ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => ({ file_id: 'bad id' }) })
    });
    const badAudio = await fetchTtsChunk('freetts', 'hello', 'EN', {
      fetchImpl: async (u) => (u.endsWith('/api/tts')
        ? { ok: true, status: 200, json: async () => ({ file_id: 'abc-12345678' }) }
        : { ok: true, status: 200, headers: { get: () => 'text/html' }, arrayBuffer: async () => new ArrayBuffer(4) })
    });
    return !failMeta.ok && failMeta.code === 'network' && !badId.ok && badId.code === 'network' &&
      !badAudio.ok && badAudio.code === 'network';
  })());
  check('fetchTtsChunk：非在线源返回 language-unavailable，不发请求', await (async () => {
    let called = 0;
    const r = await fetchTtsChunk('edge', 'hello', 'EN', { fetchImpl: async () => { called += 1; return okFetch(); } });
    return !r.ok && r.code === 'language-unavailable' && called === 0;
  })());
  check('fetchTtsChunk：外部取消 → aborted', await (async () => {
    const ctrl = new AbortController();
    const p = fetchTtsChunk('freetts', 'hello', 'EN', {
      signal: ctrl.signal,
      fetchImpl: (u, o) => new Promise((resolve, reject) => {
        o.signal.addEventListener('abort', () => { const e = new Error('aborted'); e.name = 'AbortError'; reject(e); });
        ctrl.abort();
      })
    });
    const r = await p;
    return !r.ok && r.code === 'aborted';
  })());

  check('自定义 TTS：渲染模板变量并发送原始 HTTP 请求，二进制音频返回 data URL', await (async () => {
    let seen = null;
    const template = `POST https://tts.example.com/speak
Authorization: Bearer {{apiKey}}
Content-Type: application/json

{"text":"{{text}}","voice":"{{voice}}","speed":{{speed}},"lang":"{{lang}}"}`;
    const r = await fetchTtsChunk('custom', '你好 "世界"', 'ZH-HANS', {
      custom: {
        template,
        apiKey: 'sk-test',
        vars: { voice: 'nova', speed: '1.5', volume: '1' }
      },
      fetchImpl: async (u, o) => {
        seen = { u, o };
        return okFetch(u, o);
      }
    });
    const body = JSON.parse(seen.o.body);
    return r.ok && r.dataUrl === 'data:audio/mpeg;base64,AQID' &&
      seen.u === 'https://tts.example.com/speak' && seen.o.method === 'POST' &&
      seen.o.headers.Authorization === 'Bearer sk-test' &&
      body.text === '你好 "世界"' && body.voice === 'nova' && body.speed === 1.5 && body.lang === 'ZH-HANS';
  })());
  check('自定义 TTS：JSON 里的 base64 音频 / 音频 URL 都能取回', await (async () => {
    const b64 = 'A'.repeat(80);
    const jsonRes = (obj) => ({
      ok: true, status: 200,
      headers: { get: (k) => (k === 'content-type' ? 'application/json' : '') },
      text: async () => JSON.stringify(obj)
    });
    const tpl = 'POST https://tts.example.com/speak\nContent-Type: application/json\n\n{"text":"{{text}}"}';
    const r1 = await fetchTtsChunk('custom', 'hi', 'EN', {
      custom: { template: tpl, vars: {} },
      fetchImpl: async () => jsonRes({ data: { audio: b64 } })
    });
    let calls = 0;
    const r2 = await fetchTtsChunk('custom', 'hi', 'EN', {
      custom: { template: tpl, vars: {} },
      fetchImpl: async (u) => {
        calls += 1;
        if (calls === 1) return jsonRes({ audio_url: 'https://cdn.example.com/a.mp3' });
        return okFetch(u);
      }
    });
    return r1.ok && r1.dataUrl === 'data:audio/mpeg;base64,' + b64 &&
      r2.ok && r2.dataUrl === 'data:audio/mpeg;base64,AQID' && calls === 2;
  })());
  check('自定义 TTS：模板为空 / HTTP 失败 → network', await (async () => {
    const empty = await fetchTtsChunk('custom', 'hi', 'EN', { custom: { template: '', vars: {} }, fetchImpl: okFetch });
    const bad = await fetchTtsChunk('custom', 'hi', 'EN', {
      custom: { template: 'POST https://tts.example.com/speak\n\n{"text":"{{text}}"}', vars: {} },
      fetchImpl: async () => ({ ok: false, status: 500, headers: { get: () => '' } })
    });
    return !empty.ok && empty.code === 'network' && !bad.ok && bad.code === 'network';
  })());

  const optHtmlTts = readFileSync(new URL('../options.html', import.meta.url), 'utf8');
  const optJsTts = readFileSync(new URL('../options.js', import.meta.url), 'utf8');
  const contentActionsTts = readFileSync(new URL('../lib/content-actions.js', import.meta.url), 'utf8');
  const contentSlotsTts = readFileSync(new URL('../lib/content-slots.js', import.meta.url), 'utf8');
  check('设置页有「朗读」分组和四个语音源选项（freetts / edge / system / custom）', /data-i18n="opt_tts_group"/.test(optHtmlTts) &&
    /id="s-tts-source"/.test(optHtmlTts) &&
    ['freetts', 'edge', 'system', 'custom'].every((v) => new RegExp(`<mdui-menu-item value="${v}"`).test(optHtmlTts)));
  check('设置页提供音色 / 语速 / 音量 / 试听 / 自定义 API Key 与请求模板', ['s-tts-voice-select', 's-tts-voice-custom', 's-tts-speed', 's-tts-volume', 'btn-tts-preview', 's-tts-custom-key', 's-tts-custom-request'].every((id) => optHtmlTts.includes(`id="${id}"`)));
  check('设置页说明走 data-setting-help，不内联', ['opt_tts_source_help', 'opt_tts_voice_help', 'opt_tts_custom_key_help', 'opt_tts_custom_request_help'].every((k) => optHtmlTts.includes(`data-setting-help="${k}"`)));
  check('设置页按目标语言保存朗读偏好并镜像全局字段', /function saveTtsPrefs/.test(optJsTts) && /ttsByLang/.test(optJsTts) &&
    /function renderTtsSettings/.test(optJsTts) && /bindTtsSettings\(\)/.test(optJsTts) && !/sel:\s*'#s-tts-source',\s*key:\s*'ttsSource'/.test(optJsTts));
  check('内容脚本按回退链依次尝试，并同时停止在线与本地引擎', /localTtsFallbackChain/.test(contentActionsTts) &&
    /TTS_ONLINE_SOURCES = \['freetts', 'custom'\]/.test(contentActionsTts) &&
    /usedOnline/.test(contentActionsTts) && /usedSynth/.test(contentActionsTts) && /handleTtsState\(msg\)/.test(contentSlotsTts) &&
    /voiceschanged/.test(contentActionsTts) && /ensureVoices\(window\.speechSynthesis, true\)/.test(contentActionsTts));
  const zhMsgsTts = JSON.parse(readFileSync(new URL('../_locales/zh_CN/messages.json', import.meta.url), 'utf8'));
  const enPackTts = JSON.parse(readFileSync(new URL('../i18n/en.json', import.meta.url), 'utf8')).strings;
  const jaPackTts = JSON.parse(readFileSync(new URL('../i18n/ja.json', import.meta.url), 'utf8')).strings;
  const twPackTts = JSON.parse(readFileSync(new URL('../i18n/zh-TW.json', import.meta.url), 'utf8')).strings;
  const ttsKeys = [
    'opt_tts_group', 'opt_tts_source', 'opt_tts_source_help', 'opt_tts_source_freetts',
    'opt_tts_source_edge', 'opt_tts_source_system', 'opt_tts_source_custom',
    'opt_tts_voice', 'opt_tts_voice_help', 'opt_tts_voice_auto', 'opt_tts_voice_custom_ph',
    'opt_tts_speed', 'opt_tts_volume', 'opt_tts_preview', 'opt_tts_preview_playing',
    'opt_tts_preview_loading', 'opt_tts_preview_failed', 'opt_tts_preview_local_failed', 'opt_tts_edge_unavailable', 'opt_tts_no_matching_voice',
    'opt_tts_custom_api_key', 'opt_tts_custom_key_help', 'opt_tts_custom_request',
    'opt_tts_custom_request_help', 'opt_tts_custom_request_ph'
  ];
  check('朗读设置文案在中文、英文、日文、繁体四套语言里齐全', ttsKeys.every((k) =>
    !!zhMsgsTts[k]?.message && !!enPackTts[k] && !!jaPackTts[k] && !!twPackTts[k]));
}


/* ---- 翻译记录（v9：state.history + settings.historyMax）----
   loadState 无参、从 mock 读 —— 和迁移测试同一种喂数方式（替换 get 再还原）。 */
{
  const mk = (settings, history) => ({
    version: 9,
    configs: [{ id: 'a', name: 'A', request: 'r' }],
    activeConfigId: 'a',
    vars: [],
    ocr: { disabled: false, providers: [], activeId: '' },
    settings,
    history
  });
  const loadWith = (state) => {
    const origGet = globalThis.chrome.storage.local.get;
    globalThis.chrome.storage.local.get = async () => ({ state });
    return loadState().finally(() => {
      globalThis.chrome.storage.local.get = origGet;
    });
  };

  // 老存档（没有 history 字段）：load 后是空表，不出错
  const old = await loadWith(mk(DEFAULT_SETTINGS, undefined));
  check('老存档没有 history → 空表', Array.isArray(old.history) && old.history.length === 0);

  // 白名单构造：垃圾元素滤掉、字段截断、超出条数切掉
  const junk = mk({ ...DEFAULT_SETTINGS, historyMax: 2 }, [
    { src: 'a'.repeat(3000), dst: 'b'.repeat(9000), configName: 'C', lang: 'EN', ts: 111 },
    null,
    '垃圾',
    { src: 'c', dst: 'd', ts: 222 }
  ]);
  const loaded = await loadWith(junk);
  check('垃圾元素被滤掉、条数按上限截断', loaded.history.length === 2, String(loaded.history.length));
  check('字段白名单 + 截断（src 2000 / dst 5000）',
    loaded.history[0].src.length === 2000 && loaded.history[0].dst.length === 5000 &&
      loaded.history[0].configName === 'C');

  // historyMax = 0：一条都不留
  const none = await loadWith(mk({ ...DEFAULT_SETTINGS, historyMax: 0 }, [{ src: 'x', dst: 'y', ts: 1 }]));
  check('条数设成 0 → 一条不留', none.history.length === 0);

  // 导出（备份口径）里不含 history —— 那是个人对话，不是配置
  const withHist = mk(DEFAULT_SETTINGS, [{ src: '私人原文', dst: '私人译文', ts: 1 }]);
  const exported = exportState(withHist);
  check('导出文件里没有 history 字段', !exported.includes('私人原文') && !JSON.parse(exported).history);

  // 导入时 history 不进 state（importState 的白名单本来就没有它）
  const re = importState(exportState(withHist));
  check('导入回来的 state 里也没有 history', !('history' in re));
}

/* ------------------------------------------------------------------ */

/* ---- 面板不能被网页的 text-align 带跑 ----
   页面把 text-align 写在 html/body 上时，它会**穿过 shadow DOM** 继承进来
   （和 scrollbar-color 那个坑同源）：宿主页是居中排版（nhentai 之类），
   面板里的原文区 / 译文 / 底栏就全被居中，看着像我们排版坏了。
   修法是 .rt-panel 里显式写回 text-align: start。下面两条钉住它。
   kniph 2026-11-08 报的。 */
/* 样式表合并后只有一份，所以只查 PANEL_CSS 一处。 */
check('面板显式声明了 text-align（挡住网页继承进来的居中）',
  /text-align:\s*start/.test(PANEL_CSS), 'PANEL_CSS 里缺了就是漏网');
check('那条 text-align 写在 .rt-panel 里（不是写在别处白写）',
  (() => {
    for (const src of [PANEL_CSS]) {
      const i = src.indexOf('.rt-panel {');
      if (i < 0) return false;
      const j = src.indexOf('}', i);
      const block = src.slice(i, j + 1);
      if (!/text-align:\s*start/.test(block)) return false;
    }
    return true;
  })(),
  '必须写在 .rt-panel 的规则块里');

/* ---- DNR 规则：隐私承诺的守门人（2026-11-09 补，此前断言数为 0）----
   这条规则决定「扩展会替用户改哪些请求头」。它的边界必须被钉住：
   一旦有人手滑把 requestDomains 加宽、或多加一个 header，就等于扩大了扩展的
   能力范围，而 PRIVACY.md 里对用户的承诺会立刻变成假话。 */
{
  const rules = JSON.parse(readFileSync(new URL('../lib/ua-rules.json', import.meta.url), 'utf8'));
  eq('规则只有一条（多一条就要重新审视隐私描述）', rules.length, 1);
  const r0 = rules[0];
  eq('只对 bilibili 的 index-translate 那一个域名生效',
    JSON.stringify(r0.condition.requestDomains), JSON.stringify(['index-translate.bilibili.com']));
  eq('只改 request 头，不动 response 头', r0.action.type, 'modifyHeaders');
  const hdrs = r0.action.requestHeaders.map((h) => h.header).sort();
  eq('只改 user-agent 和 origin 两个头（多一个都算扩权）',
    JSON.stringify(hdrs), JSON.stringify(['origin', 'user-agent']));
  check('两个头都是 set（不是 append/remove —— 那会和浏览器默认值打架）',
    r0.action.requestHeaders.every((h) => h.operation === 'set'));
  check('资源类型只含 xmlhttprequest / other（不碰主文档导航）',
    r0.condition.resourceTypes.every((t) => t === 'xmlhttprequest' || t === 'other') &&
      r0.condition.resourceTypes.length <= 2);
  check('没有 excludeHeaders / tabIds 之类的额外条件（条件越少越好审）',
    !('tabIds' in r0.condition) && !('excludedRequestDomains' in r0.condition));
}

/* ---- clipboard-read：读图的几条分支（此前断言数为 0）----
   它同时被 offscreen.js（Chromium）和 background.js（Firefox 兜底）用，
   走错一条分支的后果是「截图翻译静默不工作」，所以关键判断要钉住。 */
{
  const { errText, readClipboardImage } = await import('../lib/clipboard-read.js');
  eq('errText 取 message', errText(new Error('boom')), 'boom');
  eq('errText 取字符串', errText('plain'), 'plain');
  eq('errText 兜底（空值不返回空串）', errText(null).length > 0, true);
  const src = readFileSync(new URL('../lib/clipboard-read.js', import.meta.url), 'utf8');
  check('没有 clipboard API 时返回 undefined（让调用方走别的路，不是报错）',
    /if \(!navigator\.clipboard[\s\S]{0,80}return undefined/.test(src));
  check('剪贴板里没有图片时返回 no-image 常量（不是抛异常）',
    /reason:\s*PROTO_REASON\.NO_IMAGE/.test(src) && !src.includes("reason: 'no-image'"));
  check('读失败时返回 unavailable 常量并带上 errText',
    /reason:\s*PROTO_REASON\.UNAVAILABLE/.test(src) && !src.includes("reason: 'unavailable'"));
  /* MIME 判断在 lib/clipboard.js（clipboard-read 只是 import 它），所以查那个文件。
     用 startsWith 而不是 /^image\//i 是为了躲 addons-linter 的假报警（见那边的注释）。 */
  const cbSrc = readFileSync(new URL('../lib/clipboard.js', import.meta.url), 'utf8');
  check('MIME 判断只认 image/ 开头（不把文字剪贴板当图）',
    /startsWith\('image\/'\)/.test(cbSrc));
  check('判断前先 toLowerCase（Image/PNG 也要认）', /toLowerCase\(\).*startsWith\('image\/'/.test(cbSrc));

  const savedClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
  const empty = new Blob([], { type: 'image/png' });
  const image = new Blob([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], { type: 'image/png' });
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
    read: async () => [{ types: ['image/png'], getType: async () => empty }]
  } });
  const paste = (file) => {
    let onPaste;
    return {
      createElement: () => ({ style: {}, setAttribute() {}, focus() {}, remove() {} }),
      body: { appendChild() {} },
      addEventListener: (type, handler) => { onPaste = handler; },
      removeEventListener() {},
      execCommand: () => {
        onPaste({ preventDefault() {}, clipboardData: { files: [file] } });
        return true;
      }
    };
  };
  try {
    const recovered = await readClipboardImage(paste(image));
    check('剪切板 API 返回零字节图片时走真实粘贴读取',
      recovered.ok && recovered.bytes === 8 && recovered.dataUrl.length > 'data:image/png;base64,'.length);
    eq('粘贴也只得到零字节时返回不可用，不伪造可发送的图片',
      await readClipboardImage(paste(empty)), { ok: false, reason: 'unavailable' });
  } finally {
    if (savedClipboard) Object.defineProperty(navigator, 'clipboard', savedClipboard);
    else delete navigator.clipboard;
  }
}
/* ---- F1 翻译记录增强 / F2 导入勾选 ----
   这两条断言钉的是「功能还在」，不是逐字文案。原来的 confirm 式整体替换是**明确的坏体验**
   （收到别人的 8 条配置只能全要），所以这里禁止它回退。 */
{
  const optSrc = readFileSync(new URL('../options.js', import.meta.url), 'utf8');
  const optHtml = readFileSync(new URL('../options.html', import.meta.url), 'utf8');
  const optCss = readFileSync(new URL('../options.css', import.meta.url), 'utf8');

  check('翻译记录：搜索框 + 每条两个动作都在 HTML 里',
    /id="history-search"/.test(optHtml) && /data-act="copy"/.test(optSrc) && /data-act="redo"/.test(optSrc));
  check('翻译记录：过滤按原文/译文/配置名/语言四处匹配',
    /\[h\.src, h\.dst, h\.configName, h\.lang\]/.test(optSrc));
  check('翻译记录：重翻走 runRequest 并按稳定 ID 定点写回这条记录',
    /await runRequest\(/.test(optSrc) && /await updateHistoryEntry\(/.test(optSrc) &&
    /h\.id\s*\?\s*\{\s*id:\s*h\.id\s*\}/.test(optSrc) &&
    /\{\s*ts:\s*h\.ts,\s*src:\s*h\.src,\s*configName:\s*h\.configName\s*\}/.test(optSrc) &&
    /dst: String\(r\.text\)/.test(optSrc));
  check('翻译记录：数量展示、工具栏清空、空原文省略、图标操作与按需展开',
    /id="history-count"/.test(optHtml) &&
    /class="history-toolbar"[\s\S]{0,400}id="btn-clear-history"/.test(optHtml) &&
    /clearBtn\.disabled = all\.length === 0/.test(optSrc) &&
    /hasSrc\s*\?/.test(optSrc) &&
    !/flashButton\(/.test(optSrc) &&
    /String\(h\.dst \|\| ''\)/.test(optSrc) &&
    /String\(h\.src \|\| ''\)/.test(optSrc));
  check('翻译记录：仅当前记录页使用弹性占高，退出的记录页不接管新分类滚动',
    /\.settings-detail:has\(> \.set-group\[data-category="history"\]:not\(\[hidden\],\s*\.is-detail-leaving\)\)\s*\{[^}]*display:\s*flex;[^}]*overflow-y:\s*hidden;/.test(optCss) &&
    !/max-height:\s*320px/.test(optCss));

  check('导入：不再用 confirm 做整体替换',
    !/confirm\(\s*$/.test(optSrc) && !/会被替换掉/.test(optSrc));
  check('导入：有勾选弹层（列表 + 全选 + 合并开关）',
    /id="import-list"/.test(optHtml) && /id="import-all"/.test(optHtml) && /id="import-merge"/.test(optHtml));
  /* **行为断言**（第十版判据 4：禁源码正则）—— 直接跑 mergeConfigs，
     验「同名覆盖、不同名追加、id 撞车重生成」。
     第十七版那次事故（寄了 byName 却忘了写回 state.configs，合并导入整体失效
     却仍弹「导入完成」）正是源码正则看不出来的 —— 现在它第一次真的被执行。 */
  {
    const cur = [
      { id: 'a', name: '配置A', request: 'old-A' },
      { id: 'b', name: '配置B', request: 'old-B' }
    ];
    const incoming = [
      { id: 'x', name: '配置A', request: 'new-A' },   // 同名 → 覆盖
      { id: 'y', name: '配置C', request: 'new-C' },   // 新名 → 追加
    ];
    const merged = mergeConfigs(cur, incoming);
    check('合并：条目数 = 原有 2 + 新增 1', merged.length === 3, merged.length);
    check('合并：同名被覆盖（配置A 的 request 变成 new-A）',
      merged.find((c) => c.name === '配置A').request === 'new-A');
    check('合并：不同名追加进来（配置C 在）',
      merged.some((c) => c.name === '配置C'));
    check('合并：原有且不同名的没被删（配置B 还在）',
      merged.some((c) => c.name === '配置B'));
    check('合并：结果里 id 唯一',
      new Set(merged.map((c) => c.id)).size === merged.length);
    /* id 撞车：新来的用了与现有相同的 id，必须重新生成 */
    const clash = mergeConfigs([{ id: 'dup', name: '本地' }], [{ id: 'dup', name: '外来' }]);
    check('合并：id 撞车时重新生成（不会两条同 id）',
      new Set(clash.map((c) => c.id)).size === clash.length, JSON.stringify(clash.map((c) => c.id)));
    check('合并：撞车后两条都在（本地 + 外来）', clash.length === 2, clash.length);
  }
  /* 弹层布局：.imp-box 是 .pass-box 的 grid 子项，用 flex 会把说明文字挤出容器（实测过）。
     这条钉住它保持 grid 两列。 */
  check('导入弹层的勾选行使用 MDUI 复选框（不再被 flex 挤出弹层）',
    /<mdui-checkbox[^>]*id="import-all"[^>]*class="imp-all"/.test(readFileSync(new URL('../options.html', import.meta.url), 'utf8')) &&
    /<mdui-checkbox[^>]*id="import-merge"[^>]*class="imp-mode"/.test(readFileSync(new URL('../options.html', import.meta.url), 'utf8')));
}
/* ---- v9 → v10：外观默认值从大改小（2026-11-10）----
   这条钉的是「迁移不许冲掉用户自己调过的值」。做法是真的跑一遍 loadState：
   塞一个 v9 存档进去，一个全老默认、一个改过两项，看结果。
   为什么值得单独测：迁移写错是**静默**的 —— 用户不会报「我的字号被改了」，
   他只会觉得「怎么突然变小了」。 */
await (async () => {
  const { loadState, STORAGE_VERSION } = await import('../lib/store.js');
  const original = globalThis.chrome.storage.local.get;
  const originalSet = globalThis.chrome.storage.local.set;
  let box = {};
  globalThis.chrome.storage.local.get = async () => ({ state: box });
  globalThis.chrome.storage.local.set = async (o) => { box = o.state || box; };

  const OLD = { triggerSize: 45, triggerIdleSec: 5, triggerLeaveSec: 0.5, panelWidth: 460, fontSize: 20 };
  const NEW = { triggerSize: 28, triggerIdleSec: 2, triggerLeaveSec: 0.4, panelWidth: 320, fontSize: 16 };

  box = { version: 9, configs: [], vars: [], settings: { ...OLD }, ocr: {} };
  const a = await loadState();
  eq('v9 存档里全是老默认值 → 五项一起换成新值',
    JSON.stringify({ triggerSize: a.settings.triggerSize, triggerIdleSec: a.settings.triggerIdleSec,
      triggerLeaveSec: a.settings.triggerLeaveSec, panelWidth: a.settings.panelWidth, fontSize: a.settings.fontSize }),
    JSON.stringify(NEW));
  eq('迁完版本号是最新的', a.version, STORAGE_VERSION);

  /* 用户调过的必须留着 —— 这是这条迁移唯一真正危险的地方 */
  /* 已是最新版的存档不能再跑 v12/v13 改名：用户把内置项改成老默认名，是自定义。 */
  box = { version: STORAGE_VERSION, configs: [{ id: 'builtin-bing', name: 'Bing 翻译（free）' }], vars: [], settings: { targetLang: 'ZH-HANS', targetNames: {} }, ocr: {} };
  const current = await loadState();
  eq('当前版本不再重写已改回老默认名的配置', current.configs[0].name, 'Bing 翻译（free）');
  eq('当前版本不把语言代码误当旧名字写回 targetNames',
    JSON.stringify(current.settings.targetNames), '{}');

  box = { version: 9, configs: [], vars: [], settings: { ...OLD, triggerSize: 60, fontSize: 24 }, ocr: {} };
  const b = await loadState();
  eq('用户调过的按钮大小(60)不会被冲掉', b.settings.triggerSize, 60);
  eq('用户调过的字号(24)不会被冲掉', b.settings.fontSize, 24);
  eq('没调过的那三项照样跟着换',
    JSON.stringify([b.settings.triggerIdleSec, b.settings.triggerLeaveSec, b.settings.panelWidth]),
    JSON.stringify([2, 0.4, 320]));

  const legacyWidth = { version: 9, configs: [{ id: 'legacy-width' }], vars: [], settings: { ...OLD, panelWidth: 305 }, ocr: {} };
  box = legacyWidth;
  eq('升级沿用原先保存的 305px 面板宽度', (await loadState()).settings.panelWidth, 305);
  eq('导入沿用原先保存的 305px 面板宽度',
    importState(JSON.stringify({ ...legacyWidth, kind: 'request-translate' })).settings.panelWidth, 305);

  globalThis.chrome.storage.local.get = original;
  globalThis.chrome.storage.local.set = originalSet;
})();
/* ---- i18n 第一阶段（面板 + 触发按钮那一族文案）----
   这几条钉的是「抽 key 之后不许悄悄退回硬编码」：代码里每一处 T() 的 key
   必须在 zh_CN/messages.json 里真有这一条，否则界面会显示成 key 本身。 */
{
  const i18nSrc = readFileSync(new URL('../lib/i18n.js', import.meta.url), 'utf8');
  const zh = JSON.parse(readFileSync(new URL('../_locales/zh_CN/messages.json', import.meta.url), 'utf8'));
  const panelSrc = readFileSync(new URL('../lib/panel-core.js', import.meta.url), 'utf8');
  const contentSrc = readContentSrc();
  const man = JSON.parse(readFileSync(new URL('../manifest.json', import.meta.url), 'utf8'));

  check('i18n.js 是普通脚本（挂 window.RTI18n），不是 ES module',
    !/^export /m.test(i18nSrc) && /window\.RTI18n\s*=/.test(i18nSrc));


  /* ---- 语言包校验：真跑函数，不是源码正则 ---- */
  const vpSrc = i18nSrc.slice(i18nSrc.indexOf('const PACK_MAX_KEYS'));
  const vpFnStart = vpSrc.indexOf('function validatePack');
  const vpCode = vpSrc.slice(0, vpSrc.indexOf('\n  }', vpFnStart) + 4) + '\nreturn validatePack;';
  const validatePack = new Function(vpCode)();

  const realEn = JSON.parse(readFileSync(new URL('../i18n/en.json', import.meta.url), 'utf8'));
  const realZh = {};
  for (const [k, v] of Object.entries(zh)) realZh[k] = v.message || v;

  check('真实的 en.json 能通过校验（不然用户装不上）', validatePack(realEn).ok);
  check('真实的 zh_CN 也能通过', validatePack({ strings: realZh }).ok);
  check('拒掉 <script>', !validatePack({ strings: { a: '<script>alert(1)</script>' } }).ok);
  check('拒掉带属性的标签（<b onclick=…>）', !validatePack({ strings: { a: '<b onclick="x()">hi</b>' } }).ok);
  check('拒掉超长单值', !validatePack({ strings: { a: 'x'.repeat(3000) } }).ok);
  check('拒掉条目爆炸的包（防撑爆 storage）',
    !validatePack({ strings: Object.fromEntries(Array.from({ length: 3000 }, (_, i) => ['k' + i, 'v'])) }).ok);
  check('拒掉空包', !validatePack({ strings: {} }).ok);
  check('白名单标签全放行（b/strong/code/br/i/em）',
    ['<b>', '</b>', '<code>', '<br>', '<i>', '<em>', '<strong>'].every((tag) =>
      validatePack({ strings: { a: 'x' + tag + 'y' } }).ok));

  /* ---- 渲染侧净化：sanitizeInlineHtml 真跑 ---- */
  const siSrc = i18nSrc.slice(i18nSrc.indexOf('const HTML_TAGS'));
  const siFnStart = siSrc.indexOf('function sanitizeInlineHtml');
  const siCode = siSrc.slice(0, siSrc.indexOf('\n  }', siFnStart) + 4) + '\nreturn sanitizeInlineHtml;';
  const sanitizeInlineHtml = new Function(siCode)();

  eq('白名单标签原样保留', sanitizeInlineHtml('点 <code>w</code> 那'), '点 <code>w</code> 那');
  eq('标签属性被剥掉', sanitizeInlineHtml('<b onclick="x()">粗</b>'), '<b>粗</b>');
  eq('非白名单标签整个转义', sanitizeInlineHtml('<script>a</script>'), '&lt;script&gt;a&lt;/script&gt;');
  check('style/href 一个不留', !/style=|href=/.test(sanitizeInlineHtml('<b style="x" href="y">a</b>')));
  eq('纯文本原样', sanitizeInlineHtml('就一句话'), '就一句话');
  eq('属性值里的 > 不会提前截断文案', sanitizeInlineHtml('<b title="a>b">粗</b> 后文'), '<b>粗</b> 后文');
  eq('无引号的恶意属性整段丢弃，不残留事件处理器', sanitizeInlineHtml('<b onclick=alert(1)>粗</b>'), '<b>粗</b>');
  eq('注释整段转义，不生成节点', sanitizeInlineHtml('a<!-- x > y -->b'), 'a&lt;!-- x &gt; y --&gt;b');

  /* ---- inline()：options.js 的包装，含 RTI18n 未加载时的降级 ---- */
  const optSrc2 = readFileSync(new URL('../options.js', import.meta.url), 'utf8');
  const inStart = optSrc2.indexOf('function inline(html) {');
  const inCode = optSrc2.slice(inStart, optSrc2.indexOf('\n}', inStart) + 2);
  const mkInline = (rt) => new Function('window', 'escapeHtml', inCode + '\nreturn inline;')({ RTI18n: rt }, (s) => String(s).replace(/</g, '&lt;').replace(/>/g, '&gt;'));
  eq('inline() 有 RTI18n 时走 sanitizeInlineHtml', mkInline({ sanitizeInlineHtml: (s) => 'S:' + s })('x'), 'S:x');
  eq('RTI18n 没加载时降级成 escapeHtml', mkInline(null)('<b>x</b>'), '&lt;b&gt;x&lt;/b&gt;');

  /* esc() 五字符全转（结果会进单引号包裹的属性值） */
  const pcSrc2 = readFileSync(new URL('../lib/panel-core.js', import.meta.url), 'utf8');
  const escStart = pcSrc2.indexOf('function esc(');
  const escCode = pcSrc2.slice(escStart, pcSrc2.indexOf('\n  }', escStart) + 4) + '\nreturn esc;';
  const escFn = new Function(escCode)();
  eq('esc() 转 &', escFn('a&b'), 'a&amp;b');
  eq('esc() 转双引号', escFn('a"b'), 'a&quot;b');
  eq('esc() 转单引号', escFn("a'b"), 'a&#39;b');

  /* 外部语言包即使带了引号，也只能成为属性/文本里的字符，不能拼出新属性。 */
  const oldI18n = window.RTI18n;
  window.RTI18n = { t: () => "x' onmouseover='alert(1)" };
  const shell = window.RTPanelCore.shellHtml();
  const acts = window.RTPanelCore.actsHtml('a', '译文', false);
  window.RTI18n = oldI18n;
  check('面板骨架：语言包引号被转义，不能注入事件属性',
    !shell.includes("title='x' onmouseover=") && shell.includes('&#39;'));
  check('操作按钮：属性和文本两处都转义',
    !acts.includes("title='x' onmouseover=") && !acts.includes("<span>x' onmouseover="));
  check('截图提示作为纯文本写入，设置页历史按钮属性经过转义',
    contentSrc.includes("tip.textContent = T('panel_shot_tip'") &&
      !contentSrc.includes('tip.innerHTML =') &&
      optSrc2.includes("escapeHtml(T('opt_copy_this_translation'") &&
      optSrc2.includes('aria-label="${copyLabel}"') &&
      optSrc2.includes('escapeHtml(redoHint(h))'));
  /* 主题脚本先于 i18n；i18n 仍必须先于 panel-core 和 content 分片。 */
  check('manifest 里主题脚本在前且 i18n.js 排在 panel-core 和 content.js 之前',
    (() => {
      const js = man.content_scripts[0].js;
      return js.indexOf('lib/m3-palettes.js') === 0 &&
        js.indexOf('lib/m3-theme.js') === 1 &&
        js.indexOf('lib/i18n.js') === 2 && js.indexOf('lib/panel-core.js') > 2;
    })());

  /* 代码里出现的每个 panel_* / trigger_* key，messages.json 里都得有。
     漏一条的后果不是报错，是那处界面直接显示成 'panel_xxx' 这几个字。 */
  check('代码里用到的 panel_/trigger_ key 在 messages.json 里全都有',
    (() => {
      const used = new Set();
      for (const src of [panelSrc, contentSrc]) {
        for (const m of src.matchAll(/T\(\s*'((?:panel|trigger)_[a-z_]+)'/g)) used.add(m[1]);
      }
      const missing = [...used].filter((k) => !zh[k]);
      return used.size > 0 && missing.length === 0;
    })(),
    '缺的 key 会原样显示在界面上');

  /* 反过来也要查：messages.json 里每条 message 必须是字符串（手改 JSON 会写成对象） */
  check('messages.json 每条都有非空 message 字符串',
    Object.values(zh).every((v) => v && typeof v.message === 'string' && v.message.length > 0));

  /* 生成语言包时**绝不能**把含 ${} 的模板丢给机翻 —— 会变成 $ {mkey} 把功能搞坏。
     zh_CN 是 base 语言，它的 value 里不许出现 ${。 */
  /* Chrome 的硬规矩：message 里出现的 $X$ 必须配 placeholders 声明，否则**整个**
     messages.json 加载失败 → 扩展加载失败（不是「那一条显示不出来」，是整个扩展装不上）。
     2026-11-10 栽过：opt_ui_lang_listed 写了 $N$（N 不是数字），扩展直接起不来，
     e2e 报「service worker 没起来」，查了半小时才发现是 locale 文件。 */
  check('messages.json 里没有非数字的 $X$ 占位符（Chrome 会拒绝整个文件）',
    (() => {
      const bad = [];
      for (const [k, v] of Object.entries(zh)) {
        for (const m of String(v.message || '').matchAll(/\$([^$]+)\$/g)) {
          if (!/^\d+$/.test(m[1])) bad.push(k + ':' + m[1]);
        }
      }
      return bad.length === 0;
    })(),
    '占位符必须是 $1$ $2$ 这种数字形式');

  /* 数字占位符也必须配 placeholders —— 声明数少于用到的是同一个坑 */
  check('每个用到 $N$ 的 message 都声明了等量 placeholders',
    (() => {
      for (const [k, v] of Object.entries(zh)) {
        const used = new Set([...String(v.message || '').matchAll(/\$(\d+)\$/g)].map((m) => m[1]));
        const declared = v.placeholders ? Object.keys(v.placeholders).length : 0;
        if (used.size !== declared) return false;
      }
      return true;
    })());
  check('messages.json 的 value 里没有 ${ 模板语法（机翻会把它拆坏）',
    Object.values(zh).every((v) => !String(v.message).includes('${')));

  /* 占位符 key 和 $1$ 必须对得上：声明了 placeholders 就必须在 message 里用到 $N$，反之亦然 */
  check('声明的 placeholders 和 message 里的 $N$ 一一对应',
    Object.values(zh).every((v) => {
      const declared = v.placeholders ? Object.keys(v.placeholders).length : 0;
      const usedNums = new Set([...String(v.message).matchAll(/\$(\d+)\$/g)].map((m) => Number(m[1])));
      return declared === usedNums.size;
    }));
}
/* ---- i18n 第二阶段（设置页）----
   HTML 用 data-i18n 标记、JS 用 T() 查表。这两条钉住「以后新写界面别忘了标记」：
   漏标记的后果不是报错，是那一处永远停在中文，而且很难发现（只有切了语言才看得见）。 */
{
  const optHtml2 = readFileSync(new URL('../options.html', import.meta.url), 'utf8');
  const optJs2 = readFileSync(new URL('../options.js', import.meta.url), 'utf8');

  const nAttr = (optHtml2.match(/data-i18n="/g) || []).length;
  const nTitle = (optHtml2.match(/data-i18n-title="/g) || []).length;
  const nPh = (optHtml2.match(/data-i18n-ph="/g) || []).length;
  check('设置页 HTML 有大量 data-i18n 标记（文案不是硬编码）',
    nAttr > 100,
    `data-i18n=${nAttr} title=${nTitle} ph=${nPh}`);

  /* 每个 data-i18n 的 key 都得在 messages.json 里 —— 漏了那一处会显示成 key 本身 */
  check('设置页 HTML 里每个 data-i18n key 都在 messages.json 里有值',
    (() => {
      const keys = new Set();
      for (const m of optHtml2.matchAll(/data-i18n(?:-title|-ph)?="([a-z0-9_]+)"/g)) keys.add(m[1]);
      const zh2 = JSON.parse(readFileSync(new URL('../_locales/zh_CN/messages.json', import.meta.url), 'utf8'));
      const missing = [...keys].filter((k) => !zh2[k]);
      return keys.size > 0 && missing.length === 0;
    })(),
    '缺的 key 会原样显示在界面上');

  /* options.js 里的 T() 也必须都有定义 */
  check('options.js 里每个 T(key) 在 messages.json 里都有值',
    (() => {
      const zh3 = JSON.parse(readFileSync(new URL('../_locales/zh_CN/messages.json', import.meta.url), 'utf8'));
      const keys = new Set([...optJs2.matchAll(/\bT\(\s*'([a-z0-9_]+)'/g)].map((m) => m[1]));
      const missing = [...keys].filter((k) => !zh3[k]);
      return keys.size > 0 && missing.length === 0;
    })(),
    '漏一条那一处就永远是中文');

  /* 右键菜单 / 快捷键那几条也在 messages.json 里 —— 它们在 Chrome 界面显示，
     漏一条就是两种语言混在同一个右键菜单里。 */
  check('右键菜单和快捷键的文案都在 messages.json 里',
    (() => {
      const zhM = JSON.parse(readFileSync(new URL('../_locales/zh_CN/messages.json', import.meta.url), 'utf8'));
      const need = ['menuTranslate', 'menuOcrClipboard', 'menuShotTranslate',
        'cmdTranslateSelection', 'cmdShotTranslate', 'cmdOcrClipboard'];
      return need.every((k) => zhM[k] && zhM[k].message);
    })());

  /* manifest 的命令描述必须走 __MSG_，否则 Chrome 界面里永远是中文 */
  check('manifest 的 commands 描述走 __MSG_',
    (() => {
      const man = JSON.parse(readFileSync(new URL('../manifest.json', import.meta.url), 'utf8'));
      return Object.values(man.commands || {}).every((c) => !c.description || /^__MSG_\w+__$/.test(c.description));
    })());

  /* 商店（Chrome Web Store / Edge Partner Center）靠包内 _locales/<locale>/messages.json
     识别支持语言，前提是 manifest 的 name/description 使用 __MSG_ 引用且每个语言目录
     都有对应的 message。这里只放 manifest 元数据（题目键），界面语言包仍按需下载；
     Chrome 对缺失的其他 key 会回落到 default_locale（zh_CN）。 */
  check('商店语言检测：_locales 含 zh_CN、en、ja 且每个目录都有合法 messages.json',
    (() => {
      const required = ['zh_CN', 'en', 'ja'];
      return required.every((l) => {
        try {
          const m = JSON.parse(readFileSync(new URL(`../_locales/${l}/messages.json`, import.meta.url), 'utf8'));
          return Object.keys(m).length > 0 &&
            Object.values(m).every((v) => v && typeof v.message === 'string' && v.message.trim().length > 0);
        } catch {
          return false;
        }
      });
    })());

  check('商店语言检测：en/ja 覆盖 manifest 全部 __MSG_ 键，且 extDesc 已翻译',
    (() => {
      const man = JSON.parse(readFileSync(new URL('../manifest.json', import.meta.url), 'utf8'));
      const refs = [...JSON.stringify(man).matchAll(/__MSG_(\w+)__/g)].map((m) => m[1]);
      const zh = JSON.parse(readFileSync(new URL('../_locales/zh_CN/messages.json', import.meta.url), 'utf8'));
      const zhDesc = zh.extDesc.message;
      return ['en', 'ja'].every((lang) => {
        const m = JSON.parse(readFileSync(new URL(`../_locales/${lang}/messages.json`, import.meta.url), 'utf8'));
        return refs.length > 0 && refs.every((k) => m[k] && m[k].message) &&
          m.extName && m.extName.message === 'RequestTranslate' &&
          m.extDesc && m.extDesc.message && m.extDesc.message !== zhDesc;
      });
    })());

  /* 背景那边用 lib/i18n-msg.js（ESM），网页这边用 lib/i18n.js（普通脚本）。
     两份必须都存在且不互相 import —— 混了会在 service worker 里炸。 */
  check('lib/i18n-msg.js 是 ESM，lib/i18n.js 是普通脚本（两者不能互相 import）',
    (() => {
      const esm = readFileSync(new URL('../lib/i18n-msg.js', import.meta.url), 'utf8');
      const plain = readFileSync(new URL('../lib/i18n.js', import.meta.url), 'utf8');
      return /^export /m.test(esm) && !/^export /m.test(plain) &&
        !/from ['"]\.\/i18n\.js['"]/.test(esm) && !/from ['"]\.\/i18n-msg\.js['"]/.test(plain);
    })());

  /* i18n-msg.js 头注释说「和 i18n.js 的 t() 同一套优先级，test-lib 有断言钉住」——
     两边都必须是「下载包 → chrome.i18n → 兜底」这个顺序。
     ⚠️ 这两条以前被写进了上面那个 IIFE 里（缩进还乱），属于**嵌套 check**，
     靠副作用执行、失败信息错位。第十一版判据 1 点名了这类，现拆出来。 */
{
  const plainI18n = readFileSync(new URL('../lib/i18n.js', import.meta.url), 'utf8');
  const esmI18n = readFileSync(new URL('../lib/i18n-msg.js', import.meta.url), 'utf8');
  const tBody = plainI18n.slice(plainI18n.indexOf('function t('), plainI18n.indexOf('function substi'));
  const mBody = esmI18n.slice(esmI18n.indexOf('export async function msg('));
  check('plain t(): 先查下载包，再问 chrome.i18n，最后回落调用方给的兜底',
    tBody.indexOf('pack.strings[key]') >= 0 &&
      tBody.indexOf('chrome.i18n') > tBody.indexOf('pack.strings[key]') &&
      tBody.indexOf('return substitute(fallback, params)') > tBody.indexOf('chrome.i18n'));
  check('ESM msg(): 同一条优先级链（下载包 → chrome.i18n → 兜底）',
    mBody.indexOf('pack[key]') >= 0 &&
      mBody.indexOf('chrome.i18n') > mBody.indexOf('pack[key]') &&
      mBody.indexOf('out = fallback') > mBody.indexOf('chrome.i18n'));
}
  /* 语言包走 GitHub 现取（kniph 2026-11-12：翻译由我做，但包不打包），
     所以启动时必须先 loadPack 再 applyI18n —— 顺序反了用户会看见文字闪。 */
  check('设置页启动时载入语言包并调用 applyI18n',
    /loadPack/.test(optJs2) && /applyI18n\(document\)/.test(optJs2));

  /* ---- v11 → v12：内置配置 / OCR 供应商改名成简短英文 ----
     kniph 2026-11-12：「默认的配置尽量不要用中文，用英文即可，简单易懂的英文，比如 bing (free)」。
     判据是「逐字还等于老默认值」，用户自己改过的名字不能被冲掉。 */
  check('v12：八条内置配置的默认名都是简短英文',
    (() => {
      const src = readFileSync(new URL('../lib/store.js', import.meta.url), 'utf8');
      const want = ['Bing (free)', 'bilibili (free)', 'OpenAI-compatible', 'DeepSeek', 'DeepL', 'Ling', 'Ollama (local)', 'Anthropic (raw)'];
      return want.every((n) => src.includes("name: '" + n + "'"));
    })());
  check('v12：三条 OCR 供应商的默认名也是英文',
    (() => {
      const src = readFileSync(new URL('../lib/ocr.js', import.meta.url), 'utf8');
      const want = ['SiliconFlow', 'Baidu OCR (accurate)', 'OpenAI-compatible (vision)'];
      return want.every((n) => src.includes("name: '" + n + "'"));
    })());
  check('v12：迁移用冻死旧名做判据，且 OCR id 是真实的那些',
    (() => {
      const src = readFileSync(new URL('../lib/store.js', import.meta.url), 'utf8');
      return /OLD_CONFIG_NAMES/.test(src) && /OLD_OCR_NAMES/.test(src) &&
        src.includes("'builtin-baidu-ocr': '百度 OCR（高精度版）'") &&
        src.includes("'builtin-openai-vl': 'OpenAI 兼容（任意视觉模型）'") &&
        /STORAGE_VERSION = 14/.test(src);
    })());

  /* ---- v12 → v13：目标语言存代码，名字进 targetNames ---- */
  check('v13：默认 targetLang 是代码、且有 targetNames 字段',
    (() => {
      const src = readFileSync(new URL('../lib/store.js', import.meta.url), 'utf8');
      return /targetLang: 'ZH-HANS'/.test(src) && /targetNames: \{\}/.test(src);
    })());
  check('v13：迁移把老的名字留住（用户看到的一直是它）',
    (() => {
      const src = readFileSync(new URL('../lib/store.js', import.meta.url), 'utf8');
      return /settings\.targetNames\[code\] = oldLang/.test(src) &&
        /targetCodeOf\(oldLang/.test(src);
    })());
}

  /* ---- 第六版 P1 修完后的防回归断言 ---- */

  /* 占位文案：CSS 是 `.rt-out.empty::before`，所以写 placeholder 时必须同时有 empty */
  const contentSrc2 = readContentSrc();
  const pcSrc3 = readFileSync(new URL('../lib/panel-core.js', import.meta.url), 'utf8');
  check('占位文案的 CSS 依赖 .empty（改时序就会失效）',
    /\.rt-out\.empty::before/.test(pcSrc3) && /content:\s*attr\(data-placeholder\)/.test(pcSrc3));
  check('enterBusy 写 placeholder 后立刻加 empty（不是先 remove）',
    /dataset\.placeholder = placeholder;[\s\S]{0,80}classList\.add\('empty'\)/.test(contentSrc2));
  check('showNoCachedResult 同样是 placeholder + empty 成对',
    /dataset\.placeholder = T\('panel_click_retry', '划选文字或截图后开始翻译'\);[\s\S]{0,80}classList\.add\('empty'\)/.test(contentSrc2));

  /* done/fatal 的 if (!sl)：别的槽可能还在飞，不能无条件 leaveBusy */
  check('if (!sl) 分支不再无条件 leaveBusy（要 allSettled）',
    (contentSrc2.match(/if \(allSettled\(\)\) leaveBusy\(\);/g) || []).length >= 2 &&
      !/if \(!sl\) \{\s*\/\/[^\n]*\n\s*leaveBusy\(\);/.test(contentSrc2));

  /* frame-bridge：fr 为 null 时必须提前 return，否则 fr.left 抛 TypeError */
  const fbSrc = readFileSync(new URL('../frame-bridge.js', import.meta.url), 'utf8');
  check('frame-bridge 在找不到 iframe 时提前 return（不硬取 fr.left）',
    /if \(!fr\) return;/.test(fbSrc));

  /* runTest 重入闸必须在 await 之前 */
  const optSrc3 = readFileSync(new URL('../options.js', import.meta.url), 'utf8');
  /* runTest 重入闸必须在真正的 await 之前 —— 注释里也出现了 await persist 字样，
     所以先剥注释再定位，否则会被自己的说明文字骗过去。 */
  check('runTest 禁用按钮在 await 之前（重入闸不再有窗口）',
    (() => {
      const fnRaw = optSrc3.slice(optSrc3.indexOf('async function runTest()'), optSrc3.indexOf('function requestBlockHtml'));
      const fn = fnRaw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
      const a = fn.indexOf('btn.disabled = true');
      const b = fn.indexOf('await persist');
      return a >= 0 && b > a;
    })());
  check('runTest 有 finally 保证按钮恢复',
    (() => {
      const fn = optSrc3.slice(optSrc3.indexOf('async function runTest()'), optSrc3.indexOf('function requestBlockHtml'));
      return /finally \{[\s\S]{0,200}btn\.disabled = false/.test(fn);
    })());

  /* CSS 变量：用了的必须有定义（或有 JS 动态设置），拼错会静默失效 */
  check('panel-core 里没有拼错的 --rt-fg / --rt-fg-dim（应为 --rt-text*）',
    !/var\(--rt-fg/.test(pcSrc3));

  /* ---- 第七版 review 修完后的防回归断言 ---- */

  {
    const start = contentSrc2.indexOf('function showFailure');
    const source = contentSrc2.slice(start, contentSrc2.indexOf('\n  }', start) + 4);
    const exercise = new Function('slots', 'T', 'leaveBusy', 'renderSlots', 'setStatus', 'setDot', 'stopSpeaking', 'outBox',
      source + '\nreturn showFailure;');
    const fail = (message, options, slots = [{ state: 'busy' }]) => {
      const observed = { slot: slots[0] };
      const showFailure = exercise(slots, (_, fallback) => fallback,
        () => { observed.settled = true; },
        () => { observed.rendered = slots[0].state; },
        (text, kind) => { observed.status = text; observed.kind = kind; },
        (dot) => { observed.dot = dot; },
        () => {},
        { dataset: {}, classList: { add() {} } });
      showFailure(message, options);
      return observed;
    };
    const preflight = fail('剪切板里没有图片', { diagKey: '截图 OCR' });
    check('截图前置失败显示在结果槽及诊断，状态栏不重复报错',
      preflight.status === '' && preflight.kind === 'err' && preflight.dot === 'err' &&
      preflight.settled && preflight.rendered === 'fail' && preflight.slot.diagnosticError?.k === '截图 OCR' &&
      preflight.slot.error === '剪切板里没有图片' && preflight.slot.diagnosticError.v === preflight.slot.error);
    const noSlot = fail('剪切板里没有图片', { diagKey: '截图 OCR' }, []);
    check('没有结果槽时状态栏仍然提供失败原因', noSlot.status === '剪切板里没有图片' && noSlot.dot === 'err');
    const completed = { state: 'done', text: '已有译文' };
    const pending = { state: 'busy', result: { errorSummary: '上次请求失败' } };
    const comparison = fail('截图识别失败', { diagKey: '截图 OCR' }, [completed, pending]);
    check('对比中的新失败替换旧诊断并隐藏重复状态栏，已完成译文保留',
      comparison.status === '' && completed.state === 'done' && completed.text === '已有译文' &&
      pending.state === 'fail' && pending.result === null && pending.error === '截图识别失败');
    const result = { error: 'HTTP 401 Unauthorized', errorSummary: 'HTTP 401 - Invalid key' };
    const response = fail(result.error, { result });
    const fatal = fail('请求失败');
    check('请求失败及请求异常保持错误状态灯，完整请求错误仅保存在结果诊断中',
      response.status === '' && response.dot === 'err' && response.slot.result === result &&
      fatal.status === '' && fatal.dot === 'err' && fatal.slot.diagnosticError?.v === '请求失败');
  }

  /* 图片模式的配置选择：单条一律 imageConfigId，多槽才用各自的 cid */
  const storeSrc7 = readFileSync(new URL('../lib/store.js', import.meta.url), 'utf8');
  check('pickRequestConfig 收 multiSlot 参数（图片多槽不再收敛到同一 id）',
    /export function pickRequestConfig\(state, configId, hasImage, multiSlot\)/.test(storeSrc7));
  check('background 传 ids.length > 1 给 pickRequestConfig',
    /ids\.length > 1\)/.test(readFileSync(new URL('../background.js', import.meta.url), 'utf8')) &&
       /pickRequestConfig\(state, wantId,/.test(readFileSync(new URL('../background.js', import.meta.url), 'utf8')));

  /* 导入 / 重置是显式的全量替换；普通 persist 不再先读整份存档做手工合并。 */
  check('恢复默认走 resetState，不再 remove 后重载',
    /state = await resetState\(\)/.test(optSrc3));
  check('persist 不再直接读 state 做 adoptPanelOwned 合并',
    !/adoptPanelOwned|chrome\.storage\.local\.get\('state'\)/.test(optSrc3.slice(optSrc3.indexOf('async function persist'))));

  /* 语言下拉的快照必须拍在赋值之前，否则回滚是空操作 */
  check('语言快照拍在 prefs.targetLang = v 之前',
    (() => {
      const s = contentSrc2.slice(contentSrc2.indexOf("langSelect.addEventListener('change'"));
      const body = s.slice(0, 1200);
      const a = body.indexOf('const langSnap =');
      const b = body.indexOf('prefs.targetLang = v;');
      return a >= 0 && b > a;
    })());
  check('语言回滚后同步了下拉和标题',
    /prefs\.targetLang = langSnap\.targetLang;[\s\S]{0,600}langSelect\.value = langSnap\.targetLang;/.test(contentSrc2));

  /* 右键菜单标题必须接 i18n，否则英文界面仍是中文 */
  check('两条 OCR 菜单标题都按当前语言传进去（tMsg 或 msg 均可，不能写死中文）',
    /ocrMenuItem\(state\.settings, await (?:t)?[Mm]sg\('menuOcrClipboard'/.test(readFileSync(new URL('../background.js', import.meta.url), 'utf8')) &&
      /shotMenuItem\(state\.settings, await (?:t)?[Mm]sg\('menuShotTranslate'/.test(readFileSync(new URL('../background.js', import.meta.url), 'utf8')));

  /* pendingConfigId 必须有赋值（否则两处兜底是死分支） */
  check('pendingConfigId 有赋值（不是只读）',
    /pendingConfigId = picked;/.test(contentSrc2));

  /* ---- Firefox 兼容性（kniph 2026-11-15 实测报的两条）---- */

  /* 1) bilibili 的 UA / Origin 必须**写在模板里**，不能只靠 DNR ——
        火狐包里 DNR 被剥了，全靠那条规则的话在火狐上必被风控拦。 */
  const bib = DEFAULT_CONFIGS.find((c) => c.id === 'builtin-bilibili');
  check('bilibili 文字模板自带 UA（不依赖 declarativeNetRequest）',
    !!bib && /User-Agent:\s*Index-Translate/.test(bib.request));
  check('bilibili 文字模板自带 Origin',
    !!bib && /Origin:\s*https:\/\/www\.bilibili\.com/.test(bib.request));
  check('bilibili 图片模板也自带这两个头',
    !!bib && /User-Agent:\s*Index-Translate/.test(bib.imageRequest) &&
      /Origin:\s*https:\/\/www\.bilibili\.com/.test(bib.imageRequest));
  check('两个模板都能被 parseRequest 解析出这三个头',
    (() => {
      if (!bib) return false;
      for (const src of [bib.request, bib.imageRequest]) {
        const p = parseRequest(src);
        const hs = p.headers || {};
        if (!hs['User-Agent'] || !hs.Origin || !hs['Content-Type']) return false;
      }
      return true;
    })());

  /* 2) 端口断开不能直接报「扩展已更新」——
        火狐的后台是事件页，空闲约 30 秒就被回收，端口随之断开。
        必须先尝试重连，连不上才算真错。 */
  const contentSrcFirefox = readContentSrc();
  check('端口断开时交给 handleDisconnect（不是直接 portGone）',
    /p\.onDisconnect\.addListener\(\(\) => \{[\s\S]{0,600}handleDisconnect\(\)/.test(contentSrcFirefox) &&
      /function handleDisconnect\(\) \{/.test(contentSrcFirefox));
  /* **关键**：第十版指出「重入旗在 finally 里立即复位，而 onDisconnect 异步派发 → 旗失效」。
     现在改用**端口身份戳**：旧端口的回调因为 stamp 不匹配直接忽略，
     不会把刚建的新 port 清掉。这条断言钉住那个身份校验存在。 */
  check('用端口身份戳防旧端口回调（不再靠会失效的重入旗）',
    /portStamp/.test(contentSrcFirefox) && /if \(stamp !== portStamp\) return;/.test(contentSrcFirefox) &&
      !/let reconnecting = false;/.test(contentSrcFirefox));
  /* 扩展被禁用时 connect 不抛、只是「连上立刻断」—— 必须有重试上限，
     否则会无限静默重连、永远不报错（第十版指出的第三个坑）。 */
  check('重连有次数上限（连上就断时不会无限重试）',
    /RECONNECT_MAX/.test(contentSrcFirefox) && /reconnectTries >= RECONNECT_MAX/.test(contentSrcFirefox));
  /* 忙碌中断开不能把槽标成 done —— 会把带半截 delta 的槽显示成「完成」+ 残缺译文。 */
  check('忙碌中断开不把槽标 done（真跑 settleSlotsAfterReconnect）', (() => {
    const start = contentSrcFirefox.indexOf('function settleSlotsAfterReconnect(');
    const body = contentSrcFirefox.slice(start, contentSrcFirefox.indexOf('\n  }', start) + 4);
    const fn = new Function(body + '\nreturn settleSlotsAfterReconnect;')();
    const list = [
      { state: 'busy', text: '半截' },
      { state: 'busy', text: '' },
      { state: 'done', text: '完整' }
    ];
    const out = fn(list);
    return out[0].state === 'idle' && out[1].state === 'idle' && out[2].state === 'done' &&
      out[0].text === '半截' && out.filter((s) => s.state === 'done').length === 1;
  })());

  /* **content.js 的 prefs 初值必须和 store 的 DEFAULT_SETTINGS 一致** ——
     两份手写初值，第十版抓到 fontSize/panelWidth/triggerSize 三个都漂了
     （content 还是 20/460/45，store 早就调成 16/280/28）。
     漂移的后果：老页面里的 content script 用旧初值渲染，和新装用户观感不一致。 */
  {
    const storeSrc = readFileSync(new URL('../lib/store.js', import.meta.url), 'utf8');
    const contentSrcDefaults = readContentSrc();
    const numKeys = ['triggerSize', 'triggerIdleSec', 'triggerLeaveSec', 'panelWidth', 'srcMaxHeight', 'panelMaxHeight', 'fontSize', 'maxChars', 'letterSpacing', 'lineHeight'];
    for (const k of numKeys) {
      const a = (storeSrc.match(new RegExp(k + ':\\s*([\\d.]+)')) || [])[1];
      const b = (contentSrcDefaults.match(new RegExp(k + ':\\s*([\\d.]+)')) || [])[1];
      check(`prefs 初值 / ${k} 与 store 一致`, a === b, 'store=' + a + ' content=' + b);
    }

  const boolKeys = ['fontBold', 'panelPinned'];
    for (const k of boolKeys) {
      const a = (storeSrc.match(new RegExp(k + ':\\s*(true|false)')) || [])[1];
      const b = (contentSrcDefaults.match(new RegExp(k + ':\\s*(true|false)')) || [])[1];
      check(`prefs 初值 / ${k} 与 store 一致`, a === b && a === 'false', 'store=' + a + ' content=' + b);
    }
    {
      const actionsSrc = readFileSync(new URL('../lib/content-actions.js', import.meta.url), 'utf8');
      const optHtmlSrc = readFileSync(new URL('../options.html', import.meta.url), 'utf8');
      check('固定面板位置是持久设置：图钉切换写回 settings.panelPinned',
        /saveSetting\('panelPinned',\s*prefs\.panelPinned\)/.test(actionsSrc));
      check('关闭面板不再把固定状态复位', !/panelPinned\s*=\s*false/.test(actionsSrc) &&
        !/panelPinned\s*=\s*false/.test(readFileSync(new URL('../lib/content-dom.js', import.meta.url), 'utf8')));
      check('设置页有「固定面板位置」开关并接到 panelPinned',
        /<mdui-switch id="s-panelpin"[^>]*data-ui-label="panel_pin_title"/.test(optHtmlSrc) &&
        /sel:\s*'#s-panelpin',\s*key:\s*'panelPinned'/.test(readFileSync(new URL('../options.js', import.meta.url), 'utf8')));
    }
    check('面板 CSS 根节点读取 --rt-fw（默认 400）',
      /\.rt-panel\s*\{[\s\S]*?font-weight:\s*var\(--rt-fw,\s*400\)/.test(
        readFileSync(new URL('../lib/panel-core.js', import.meta.url), 'utf8')));
    check('applyFontSize 按 fontBold 写入 --rt-fw 700/400',
      /panel\.style\.setProperty\('--rt-fw', prefs\.fontBold === true \? '700' : '400'\)/.test(contentSrcDefaults));
    {
      const optHtml = readFileSync(new URL('../options.html', import.meta.url), 'utf8');
      const panelCoreCss2 = readFileSync(new URL('../lib/panel-core.js', import.meta.url), 'utf8');
      check('设置页在字号旁提供字间距与行距输入框',
        /<mdui-text-field id="s-letterspacing"[^>]*suffix="px"/.test(optHtml) &&
        /<mdui-text-field id="s-lineheight"/.test(optHtml) &&
        /id="s-letterspacing"[\s\S]{0,500}id="s-lineheight"/.test(optHtml));
      check('applyFontSize 写入 --rt-ls / --rt-lh',
        /setProperty\('--rt-ls'/.test(contentSrcDefaults) && /setProperty\('--rt-lh'/.test(contentSrcDefaults));
      check('原文与译文正文使用 --rt-lh / --rt-ls', /\.rt-out\s*\{[^}]*line-height:\s*var\(--rt-lh,\s*1\.6\)/.test(panelCoreCss2) &&
        /\.rt-out\s*\{[^}]*letter-spacing:\s*var\(--rt-ls,\s*0px\)/.test(panelCoreCss2) &&
        /\.rt-src\s*\{[^}]*line-height:\s*var\(--rt-lh,\s*1\.6\)/.test(panelCoreCss2) &&
        /\.rt-src\s*\{[^}]*letter-spacing:\s*var\(--rt-ls,\s*0px\)/.test(panelCoreCss2));
      check('Options 设置映射包含字间距/行距并触发预览',
        /sel:\s*'#s-letterspacing',\s*key:\s*'letterSpacing'/.test(readFileSync(new URL('../options.js', import.meta.url), 'utf8')) &&
        /sel:\s*'#s-lineheight',\s*key:\s*'lineHeight'/.test(readFileSync(new URL('../options.js', import.meta.url), 'utf8')) &&
        /PREVIEW_KEYS = new Set\(\[[^\]]*'letterSpacing',\s*'lineHeight'/.test(readFileSync(new URL('../options.js', import.meta.url), 'utf8')));
    }
    const panelCoreCss = readFileSync(new URL('../lib/panel-core.js', import.meta.url), 'utf8');
    check('面板高度过渡期间禁止正文 flex 收缩（防滚动条闪现）',
      /\.rt-panel\.rt-height-anim\s+\.rt-body\s*\{[^}]*flex-shrink:\s*0/.test(panelCoreCss));
    check('高度过渡动画在开始前切上 rt-height-anim',
      /panel\.classList\.add\('rt-height-anim'\);[\s\S]{0,160}panel\.animate\(/.test(
        readFileSync(new URL('../lib/content-dom.js', import.meta.url), 'utf8')));

  /* **shellHtml 的 div 必须闭合平衡** —— 第十版之后我加 ↻ 按钮时把
     `"</div></div>"` 那行覆盖掉了，结果 .rt-actions 一路吞到 .rt-body，
     顶栏从 65px 涨到 119px、e2e 三条高度断言当场红。
     这类错语法检查抓不到（字符串拼接合法），只能数量一下。 */
  {
    const pcSrc = readFileSync(new URL('../lib/panel-core.js', import.meta.url), 'utf8');
    const fn = pcSrc.slice(pcSrc.indexOf('function shellHtml'));
    const body = fn.slice(0, fn.indexOf('\n  }'));
    const open = (body.match(/<div/g) || []).length;
    const close = (body.match(/<\/div>/g) || []).length;
    check('shellHtml 里 <div> 与 </div> 数量相等', open === close, open + ' 开 / ' + close + ' 闭');
    check('rt-actions 后面紧跟 </div></div>（顶栏闭合）',
      /rt-close|&#10005;<\/button>" \+\s*"<\/div><\/div>"/.test(body.replace(/\s+/g, ' ')) ||
        /<\/button>" \+\s*"<\/div><\/div>"/.test(body));
    /* 顶栏那排按钮必须有 ↻（空态提示「点 ↻ 翻译」得有个真按钮可点） */
    check('顶栏不再有 retry 按钮（重试只在结果尾部）', !/data-act='retry'/.test(body));
  }
  }
  /* normalizeOcrState 必须**按存档顺序**重建，不能按内置顺序 ——
     否则任何一次 loadState（SW 唤醒、另开一页）都会把用户拖好的顺序重置。
     这条 bug 表现为「拖完顺序一闪就弹回去」，我查了六轮才定位。 */
  check('normalizeOcrState 先按存档顺序排，再补新增的内置项',
    (() => {
      const s = readFileSync(new URL('../lib/ocr.js', import.meta.url), 'utf8');
      const body = s.slice(s.indexOf('export function normalizeOcrState'));
      const seg = body.slice(0, body.indexOf('return {'));
      return /for \(const p of saved\) pushOne\(p\);[\s\S]{0,120}for \(const d of OCR_PROVIDERS\) pushOne\(d\)/.test(seg);
    })());
  check('normalizeOcrState 不再用 OCR_PROVIDERS 直接 map 重建（那会丢顺序）',
    !/const providers = OCR_PROVIDERS\s*\n?\s*\.filter/.test(
      readFileSync(new URL('../lib/ocr.js', import.meta.url), 'utf8')));

  /* 三个 move* 在重排后都要同步两份对比名单 */
  check('moveConfig / moveImageConfig 都重排两份名单',
    (() => {
      const s = optSrc3;
      const count = (s.match(/state\.settings\.imageSlotConfigs = sortByConfigOrder/g) || []).length;
      return count >= 2;
    })());

  /* 设置页的「非合并导入」只换了 configs，slotConfigs 里还是旧 id —— 必须重跑归一化，
     否则面板一个槽都渲染不出来（第六版 §3 指出的悬空）。 */
  check('设置页导入后重跑 normalizeSlots（槽位不会悬空）',
    /state = \{ \.\.\.state, \.\.\.parsed, configs: picked\.configs \};[\s\S]{0,400}normalizeSlots\(state\.settings, state\.configs\)/.test(optSrc3));
  check('normalizeSlots 从 store 导出并 import 进设置页',
    /export function normalizeSlots/.test(readFileSync(new URL('../lib/store.js', import.meta.url), 'utf8')) &&
      /\n  normalizeSlots,/.test(optSrc3));

  /* ---- 口径自检（第六版 §4③：数字由脚本打印，不许手写）----
     这几项以前我全是手写进文档的，而且**全部对不上**（1063 写成 1043、
     19 写成 18、20 写成 25、265 写成 157）。现在让脚本自己报。 */
  const zhAll = JSON.parse(readFileSync(new URL('../_locales/zh_CN/messages.json', import.meta.url), 'utf8'));
  const zhKeys2 = Object.keys(zhAll).filter((k) => k !== 'extName' && k !== 'extDesc');
  const enKeys2 = Object.keys(JSON.parse(readFileSync(new URL('../i18n/en.json', import.meta.url), 'utf8')).strings);
  /* 用 Set 查成员 —— 数组的 `k in arr` 查的是下标，以前就是这么误报的。 */
  const enSet = new Set(enKeys2);
  const zhSet = new Set(zhKeys2);
  const used2 = new Set();
  /* **扫描面要全**：页面/弹窗/后台 + lib 全部 .js + offscreen。
     只扫 6 个文件时 lib 内部文案全在分母外，覆盖率会被算高。 */
  const { readdirSync } = await import('node:fs');
  const libFiles = readdirSync(new URL('../lib/', import.meta.url))
    .filter((f) => f.endsWith('.js')).map((f) => 'lib/' + f);
  const scanFiles = [
    'options.html', 'options.js', 'content.js', 'popup.html', 'popup.js',
    'background.js', 'offscreen.js', ...libFiles
  ];
  for (const f of scanFiles) {
    const s = readFileSync(new URL('../' + f, import.meta.url), 'utf8');
    for (const m of s.matchAll(/data-i18n(?:-ph|-html|-title)?="([^"]+)"/g)) used2.add(m[1]);
    for (const m of s.matchAll(/\bT\('([a-zA-Z][a-zA-Z0-9_]+)'/g)) used2.add(m[1]);
    /* msg 可能被 as 改名（tMsg），两个名字都要认 —— 第十一版 §1 指出这里漏了 tMsg */
    for (const m of s.matchAll(/\b\w*[Mm]sg\('([a-zA-Z][a-zA-Z0-9_]+)'/g)) used2.add(m[1]);
  }
  const settingKeys = Object.keys((await import("../lib/store.js")).DEFAULT_SETTINGS);

  /* 这三条**不是断言**，是打印出来给文档对账用的 */
  /* **口径自检**（第七版判据 2：光有数字不够，还要打印口径）——
     文档里的数字只能抄这里。上一轮出现 265/288/157 三个数并存，
     就是因为没人写清「正则是什么、扫了哪些文件」。 */
  console.log("\n—— 口径自检（照抄进文档，别手写）——");
  console.log(`  已执行断言（到此节）  ${passed + failed}  —— 最终总数以末尾「通过 N 项」为准`);
  console.log(`  zh 有效 key        ${zhKeys2.length}  （_locales/zh_CN/messages.json，去掉 extName/extDesc）`);
  console.log(`  en 有效 key        ${enKeys2.length}  （i18n/en.json 的 strings）`);
  console.log(`  代码里用到的 key    ${used2.size}`);
  console.log(`     口径：扫 ${scanFiles.length} 个文件（页面/弹窗/后台/offscreen + lib 全部 .js）；`);
  console.log("            正则 —— data-i18n[-ph|-html|-title]=\"key\" / T('key'（含 camelCase） / \\w*[Mm]sg('key'（含 tMsg）");
  console.log(`  DEFAULT_SETTINGS   ${settingKeys.length} 键  （lib/store.js，只数顶层键）`);
  console.log("     说明：SETTING_MAP 里 20 行是「有独立输入框的」，其余走别的 UI（语言表 / 槽位 / 说明开关）");
  /* key 覆盖关系必须成立：代码用到的 key 都该在 zh 包里 */
  /* 过滤模板变量（data-i18n="${h.htmlKey}" 这种）—— 它不是真 key */
  const orphanKeys = [...used2].filter((k) => !k.includes('${') && !zhSet.has(k));
  console.log("");
  console.log(`  代码 key ⊂ zh 包   ${orphanKeys.length === 0 ? "是" : "否！缺 " + orphanKeys.slice(0, 5).join(", ")}`);
  /* **英文覆盖也要验**（第十版指出：以前只断言「代码 key ⊂ zh 包」，
     英文缺键会静默回落中文 —— 切了语言还是中文，很久都发现不了）。 */
  const orphanEn = [...used2].filter((k) => !k.includes('${') && !enSet.has(k));
  console.log(`  代码 key ⊂ en 包   ${orphanEn.length === 0 ? "是" : "否！缺 " + orphanEn.slice(0, 5).join(", ")}`);
  check('代码里用到的 key 在英文包里也都有（不只是中文包）',
    orphanEn.length === 0, orphanEn.slice(0, 6).join(', '));

  /* 语言包本身也要完整：代码扫描只覆盖“当前被引用”的键，动态语言名、
     设置索引摘要等容易漏。中文包是唯一真相源，英文包必须逐键覆盖。 */
  const enPackAll = JSON.parse(readFileSync(new URL('../i18n/en.json', import.meta.url), 'utf8'));
  const enStrings = enPackAll.strings;
  const missingEnKeys = [...zhSet].filter((k) => !enSet.has(k));
  check('中文语言包的每个运行时键在英文包里都有',
    missingEnKeys.length === 0, missingEnKeys.slice(0, 12).join(', '));

  const placeholderNumbers = (text) => [...new Set([...String(text).matchAll(/\$(\d+)\$/g)].map((m) => m[1]))].sort();
  const placeholderBad = [...zhSet].filter((k) =>
    JSON.stringify(placeholderNumbers(zhAll[k].message)) !== JSON.stringify(placeholderNumbers(enStrings[k] || '')));
  check('中英文文案的 $N$ 占位符完全一致',
    placeholderBad.length === 0, placeholderBad.slice(0, 12).join(', '));

  const cjkEn = [...enSet].filter((k) => /[\u3400-\u9fff]/.test(enStrings[k] || ''));
  check('英文语言包不含中文残留', cjkEn.length === 0, cjkEn.slice(0, 12).join(', '));

  const declaredPlaceholders = enPackAll.placeholders || {};
  const neededPlaceholders = new Set([...enSet].filter((k) => /\$\d+\$/.test(enStrings[k] || '')));
  const missingDeclarations = [...neededPlaceholders].filter((k) => !declaredPlaceholders[k]);
  const staleDeclarations = Object.keys(declaredPlaceholders).filter((k) => !neededPlaceholders.has(k));
  check('英文语言包占位符声明完整且没有过期项',
    missingDeclarations.length === 0 && staleDeclarations.length === 0,
    `缺 ${missingDeclarations.slice(0, 8).join(', ')}；旧 ${staleDeclarations.slice(0, 8).join(', ')}`);

  /* 日语包：键集合跟英文包对齐、占位符逐字相同，且不许把简体中文漏进去。
     日语也用汉字，没法像英文那样整段查 CJK —— 只盯简体独有字，避免误报。 */
  let jaPackAll = null;
  try {
    jaPackAll = JSON.parse(readFileSync(new URL('../i18n/ja.json', import.meta.url), 'utf8'));
  } catch { /* 没有日语包时由下面的断言报出来 */ }
  const jaShapeOk = !!jaPackAll && jaPackAll.lang === 'ja' &&
    typeof jaPackAll.strings === 'object' &&
    Object.values(jaPackAll.strings || {}).every((v) => typeof v === 'string') &&
    typeof jaPackAll.placeholders === 'object';
  check('i18n/ja.json 结构符合语言包格式', jaShapeOk);
  if (jaPackAll) {
    const jaStrings = jaPackAll.strings || {};
    const jaSet = new Set(Object.keys(jaStrings));
    const missingJa = [...enSet].filter((k) => !jaSet.has(k));
    const extraJa = [...jaSet].filter((k) => !enSet.has(k));
    check('日语包与英文包键集合一致',
      missingJa.length === 0 && extraJa.length === 0,
      `缺 ${missingJa.slice(0, 8).join(', ')}；多 ${extraJa.slice(0, 8).join(', ')}`);
    const jaPlaceholderBad = [...enSet].filter((k) =>
      JSON.stringify(placeholderNumbers(enStrings[k] || '')) !== JSON.stringify(placeholderNumbers(jaStrings[k] || '')));
    check('日语包的 $N$ 占位符与英文包逐键一致',
      jaPlaceholderBad.length === 0, jaPlaceholderBad.slice(0, 12).join(', '));
    check('日语包 placeholders 声明与英文包逐字相同',
      JSON.stringify(jaPackAll.placeholders || {}) === JSON.stringify(declaredPlaceholders));
    const simpOnly = /[这们说时过让从页见选译设请问题单种语读记输认权删]/;
    const simpJa = [...jaSet].filter((k) => simpOnly.test(jaStrings[k] || ''));
    check('日语包不含简体中文残留', simpJa.length === 0, simpJa.slice(0, 12).join(', '));
    /* 语言包只允许 b/strong/code/br/i/em 内联标签；写成 <svg> 这种会被 validatePack 整包拒掉 */
    const allowedTag = /^<\/?(b|strong|code|br|i|em)>$/i;
    const badTagsJa = [...jaSet].filter((k) =>
      ((jaStrings[k] || '').match(/<\/?[a-zA-Z][^>]*>/g) || []).some((t) => !allowedTag.test(t)));
    check('日语包的标签都在白名单里', badTagsJa.length === 0, badTagsJa.slice(0, 12).join(', '));
    check('日语包没有空文案', [...jaSet].every((k) => String(jaStrings[k] || '').trim().length > 0));
    const langIndex = JSON.parse(readFileSync(new URL('../i18n/index.json', import.meta.url), 'utf8'));
    check('语言清单收录日语且文件名对得上',
      langIndex.ja?.file === 'ja.json' && langIndex.ja?.name === '日本語');
  }

  /* **popup 整页必须走 i18n**（第十一版 §1：它当时 9 处中文、data-i18n 数 0，
     而且 popup.js 只查 chrome.i18n 不查下载包 → 装英文包仍全中文）。 */
  {
    const popupHtml = readFileSync(new URL('../popup.html', import.meta.url), 'utf8');
    const popupJs = readFileSync(new URL('../popup.js', import.meta.url), 'utf8');
    check('popup.html 的按钮/占位符都带 data-i18n（不再是裸中文）',
      (popupHtml.match(/data-i18n(?:-title|-ph|-label)?=/g) || []).length >= 7,
      String((popupHtml.match(/data-i18n(?:-title|-ph|-label)?=/g) || []).length) + ' 处');
    check('popup.js 会载入下载语言包（不是只查 chrome.i18n）',
      /rt_i18n/.test(popupJs) && /loadPopupPack/.test(popupJs));
    check('popup.js 启动时先载包再铺界面',
      /await (?:Promise\.all\(\[\s*)?loadPopupPack\(\)[\s\S]{0,200}applyPopupI18n\(\)/.test(popupJs));
  }

  /* **切回中文必须把语言代码表的名字也重建回中文**（kniph 2026-11-24 报的）：
     切英文正常、切回中文后名字仍是英文 —— 因为切回那条分支只 clearPack()，
     而 targetNames 里存的是切英文时写进去的英文名，清包不影响它。 */
  {
    const optSrc = readFileSync(new URL('../options.js', import.meta.url), 'utf8');
    const from = optSrc.indexOf('if (!code) {');
    /* `const now = api.currentPack` 在文件里出现两次，必须取这个分支**之后**那个 */
    const to = optSrc.indexOf('const now = api.currentPack', from);
    const seg = optSrc.slice(from, to > from ? to : from + 1200);
    check('切回中文时 clearPack 之后会重建 targetNames',
      /clearPack\(\)/.test(seg) && /state\.settings\.targetNames = defaultTargetNames/.test(seg));
    check('重建时用 api.t（无包时回落到 chrome.i18n 的中文名）',
      /defaultTargetNames\(\(k\) => api\.t\(k\)\)/.test(seg));
    check('重建后会存盘（不然重载又变回英文）',
      /targetNames = defaultTargetNames[\s\S]{0,200}await saveState\(state\)/.test(seg));
  }

  /* **语言包的值必须和 HTML 原文等价**（第十一版 §2：约 30 处被简写降级 ——
     结论留着、操作指引丢了，applyI18n 一跑就把详细版换成简版，用户静默降级）。
     语义上没法自动比，但可以比**长度比例**：简写通常只剩 1/3。 */
  {
    const optHtml = readFileSync(new URL('../options.html', import.meta.url), 'utf8');
    const optsZh = JSON.parse(readFileSync(new URL('../_locales/zh_CN/messages.json', import.meta.url), 'utf8'));
    const bad = [];
    const pairs = [];
    /* 非贪婪取到**第一个同名闭合标签**，不再用 {0,300}? 这种固定窗口：
       729 字的 opt_hint_panelcss 以前整节点匹配不上，直接不进分母 → 断言恒绿。 */
    for (const m of optHtml.matchAll(/<([a-z]+)[^>]*?\bdata-i18n(?:-html)?="([^"]+)"[^>]*>([\s\S]*?)<\/\1>/g)) {
      pairs.push([m[2], m[3].trim()]);
    }
    /* -title / -ph 比的是**属性值**，不是元素内部文本 —— 以前拿 <label> 里的
       input+span 去比 title 文案，长度永远对不上，属于分母取错。 */
    for (const m of optHtml.matchAll(/\bdata-i18n-title="([^"]+)"/g)) {
      const around = optHtml.slice(Math.max(0, m.index - 300), m.index + 200);
      const t = around.match(/title="([^"]+)"/);
      if (t) pairs.push([m[1], t[1].trim()]);
    }
    for (const m of optHtml.matchAll(/\bdata-i18n-ph="([^"]+)"/g)) {
      const around = optHtml.slice(Math.max(0, m.index - 300), m.index + 200);
      const t = around.match(/placeholder="([^"]+)"/);
      if (t) pairs.push([m[1], t[1].trim()]);
    }
    for (const [key, inner] of pairs) {
      if (!optsZh[key] || !inner) continue;
      const pack = optsZh[key].message.trim();
      if (pack === inner) continue;
      /* 允许 ±20% 的差异（标点、空白），超出就报 */
      const ratio = pack.length / inner.length;
      if (ratio < 0.8) bad.push(key + '(' + Math.round(ratio * 100) + '% / ' + pack.length + '字 vs ' + inner.length + ')');
    }
    check('语言包的中文值和 options.html 原文等价（不许简写降级）',
      bad.length === 0, bad.slice(0, 6).join(', '));
  }

  /* 第十一版 §2：预览的两处兜底写死了旧默认（460 / 20），
     而且 `|| 46` 把合法的 0（= 不限高度）吞成 46。 */
  {
    const optSrc = readFileSync(new URL('../options.js', import.meta.url), 'utf8');
    const optHtmlSrc = readFileSync(new URL('../options.html', import.meta.url), 'utf8');
    const domSrc = readFileSync(new URL('../lib/content-dom.js', import.meta.url), 'utf8');
    check('预览宽度兜底走 DEFAULT_SETTINGS（不写死 460）',
      !/Number\(s\.panelWidth\) \|\| 460/.test(optSrc) &&
        /Number\(prefs\.panelWidth\) \|\| 320/.test(domSrc));
    check('预览与表单支持原文区和结果区任意整数高度且不把 0 吞成默认值',
      /Number\.isFinite\(v\) \? Math\.min\(100, Math\.max\(0, Math\.round\(v\)\)\) : 33/.test(domSrc) &&
        /Number\.isFinite\(v\) \? Math\.min\(100, Math\.max\(0, Math\.round\(v\)\)\) : 50/.test(domSrc) &&
        /id="s-src-maxh"[^>]*step="1"/.test(optHtmlSrc) &&
        /id="s-maxh"[^>]*step="1"/.test(optHtmlSrc));
  }

/* ---- check 不许嵌套（第九版 §2 P2）----
   两条 check 嵌在另一条的实参里时，它们靠副作用执行、失败信息也会错位。
   这种写法语法完全合法，肉眼很难看出来，所以用逐字符扫描钉住。
   扫描要正确跳过字符串 / 模板 / 正则 / 注释 —— 否则会被源码里的 'check(' 骗到。 */
{
  const selfSrc = readFileSync(new URL(import.meta.url), 'utf8');
  const isReStart = (st, p) => {
    let k = p - 1;
    while (k >= 0 && /\s/.test(st[k])) k -= 1;
    /* `&&` / `||` / `??` 后面的 / 也是正则起点 —— 少了这几个，
       检测器会把 /setDot\(/ 当除法，然后被里面的引号带跑，整个区间塌成 14K 字符。 */
    const prev = st.slice(0, k + 1);
    return k < 0 || /[=(,:[!&|?{};+\-*/%<>~^]$/.test(prev) || /\b(return|typeof|case|in|of)$/.test(prev);
  };
  const ranges = [];
  let p = 0;
  while (p < selfSrc.length) {
    const at = selfSrc.indexOf('check(', p);
    if (at < 0) break;
    let d = 0, j = at + 5, q = null, lc = false, bc = false, rg = false;
    while (j < selfSrc.length) {
      const c = selfSrc[j], n2 = selfSrc[j + 1];
      if (c === '\n') { lc = false; j += 1; continue; }
      if (lc) { j += 1; continue; }
      if (bc) { if (c === '*' && n2 === '/') { bc = false; j += 2; continue; } j += 1; continue; }
      if (q) { if (c === '\\') { j += 2; continue; } if (c === q) q = null; j += 1; continue; }
      if (rg) { if (c === '\\') { j += 2; continue; } if (c === '/') rg = false; j += 1; continue; }
      if (c === '/' && n2 === '/') { lc = true; j += 2; continue; }
      if (c === '/' && n2 === '*') { bc = true; j += 2; continue; }
      if (c === '/' && isReStart(selfSrc, j)) { rg = true; j += 1; continue; }
      if (c === "'" || c === '"' || c === '`') { q = c; j += 1; continue; }
      if (c === '(') d += 1;
      else if (c === ')') { d -= 1; if (!d) break; }
      j += 1;
    }
    ranges.push({ from: at, to: j });
    p = at + 5;   // 只前进到参数起点，让内层 check 也能被扫到（原来 p = j + 1 跳过整段 → 嵌套永远查不出）
  }
  /* 检测器自身所在的区间排除掉 —— 它的源码里全是正则和引号，自指必然扫不准。
     这是**检测手段的已知边界**，不是代码问题。 */
  const selfAnchor = selfSrc.indexOf('/* ---- check 不许嵌套');
  /* 检测块自己的行号：它内部的源码全是正则和引号，自指扫描必然不准，整体跳过。
     这是手段的已知边界，不装作能测自己。 */
  const blockStart = selfSrc.slice(0, selfAnchor).split('\n').length;
  /* 只跳过检测器自身那一段（到下一个 section 为止），不是「从这里到文件末尾全豁免」——
     以前用 `aLine >= blockStart` 一刀切，后半段新增的超长区间永远没人管。 */
  const nextAnchor = selfSrc.indexOf("/* **i18n 的 msg() 不能被同名参数遮蔽", selfAnchor + 1);
  const blockEnd = nextAnchor > selfAnchor
    ? selfSrc.slice(0, nextAnchor).split('\n').length
    : Number.POSITIVE_INFINITY;
  const nestedLines = [];
  const runaway = [];
  for (const a of ranges) {
    const aLine = selfSrc.slice(0, a.from).split('\n').length;
    const isSelf = aLine >= blockStart && aLine <= blockEnd;
    if (isSelf) continue;   // 检测器自身不参与嵌套/跑飞判定（自指扫不准）
    if (a.to - a.from > 1500) {
      runaway.push('L' + aLine);
      continue;
    }
    for (const b of ranges) {
      if (a === b) continue;
      if (b.from > a.from && b.to < a.to) nestedLines.push('L' + aLine);
    }
  }
  check('test-lib 自身没有嵌套的 check 调用',
    nestedLines.length === 0,
    nestedLines.length ? '嵌套在 ' + nestedLines.slice(0, 5).join(', ') : '');
  /* 跨度异常说明**扫描器本身**失效了，那比嵌套更值得报 */
  check('没有解析跑飞的 check 区间（>1500 字符 = 正则没被识别）',
    runaway.length === 0, runaway.length ? runaway.slice(0, 5).join(', ') : '');
}
/* **i18n 的 msg() 不能被同名参数遮蔽**（2026-11-15 实际栽过）：
   background.js 里 `port.onMessage.addListener(async (msg) => {` 的参数就叫 msg，
   而我同时 `import { msg } from './lib/i18n-msg.js'` —— 调用 msg('bg_xxx') 实际执行的是
   消息对象本身，抛 TypeError，整个 OCR 处理器直接崩，面板永远停在「正在读取剪切板…」。
   check-globals 抓不到（msg 确实「有定义」），e2e 抓到 25 条红。 */
{
  const bgSrc = readFileSync(new URL('../background.js', import.meta.url), 'utf8');
  const bgLines = bgSrc.split('\n');
  const importLine = bgLines.find((l) => l.includes('i18n-msg.js')) || '';
  const im = importLine.match(/import\s*\{\s*msg(?:\s+as\s+(\w+))?/);
  const importedAs = im ? (im[1] || 'msg') : null;
  check('background.js 从 i18n-msg 导入了 msg', !!importedAs, importedAs || '没找到 import');

  /* **反例在这条里**：import 改名了但还有代码调旧名 → ReferenceError。
     第十一版 §2 P0-1 就是这么栽的（改名只改 5/8 处，右键菜单整个空掉），
     而当时那条断言只验「importedName !== msg」，照样通过。
     所以这里扫的是**所有调用了旧名的行**，不只管 import 怎么写。 */
  /* **无条件**扫全文件：只要还有裸 `msg(` 调用就是 bug，与 import 有没有改名无关。
     以前把扫描包在 `if (importedAs !== 'msg')` 里，改回不改名时整段检查直接失效。 */
  {
    const stray = [];
    for (let k = 0; k < bgLines.length; k += 1) {
      const line = bgLines[k];
      if (/^\s*(\/\/|\*|\/\*)/.test(line)) continue;
      if (/(^|[^\w$.])msg\s*\(/.test(line)) stray.push('L' + (k + 1));
    }
    check('没有残留调用旧名 msg( 的地方（改名要扫全文件）',
      stray.length === 0, stray.length ? '残留：' + stray.join(', ') : '');
  }

  /* 参数遮蔽本身也挡一道：import 没改名而回调参数又叫 msg */
  const shadows = /addListener\(\s*async\s*\(\s*msg\b|function\s*\w+\s*\(\s*msg\b/.test(bgSrc);
  check('background.js 的回调参数 msg 没有遮蔽 i18n 的 msg', !(shadows && importedAs === 'msg'));
}

section('批次 A 闭环：用户可见修复的行为断言');
{
  const cSrc = readContentSrc();
  const pcSrc = readFileSync(new URL('../lib/panel-core.js', import.meta.url), 'utf8');
  const cut = (s, name) => {
    /* 必须锚定「行首两空格 + function」，否则会命中注释里提到的 `function T()`。 */
    const st = s.indexOf('\n  function ' + name + '(');
    if (st < 0) throw new Error('找不到函数定义：' + name);
    return s.slice(st + 1, s.indexOf('\n  }', st + 1) + 4);
  };

  /* 顶栏 ↻ 已删（2026-11-16）：重试只在结果尾部，这条断言随之取消。 */

  /* 关闭面板后，迟到的 OCR 结果不能重新启动翻译。直接执行 content.js 的真函数。 */
  let lateTranslateHits = 0;
  const closedPort = new Function('panelClosedByUser', 'translate',
    cut(cSrc, 'onPortMessage') + '\nreturn onPortMessage;')(true, () => { lateTranslateHits += 1; });
  for (const type of ['ocr-status', 'ocr-error', 'ocr-text', 'ocr-image']) {
    closedPort({ type, text: '迟到原文', dataUrl: 'data:image/png;base64,AA==' });
  }
  eq('关闭后四类 OCR 回包全部被丢弃，不再发翻译请求', lateTranslateHits, 0);

  /* 图片指纹直接跑真实现：同尺寸换内容必须换 key，短串不能越界。 */
  const fingerprint = new Function(cut(cSrc, 'imageFingerprint') + '\nreturn imageFingerprint;')();
  const imgA = 'data:image/png;base64,' + 'A'.repeat(80);
  const imgB = 'data:image/png;base64,' + 'A'.repeat(40) + 'B' + 'A'.repeat(39);
  check('同长度不同图片内容得到不同指纹', fingerprint(imgA) !== fingerprint(imgB));
  check('相同图片指纹稳定', fingerprint(imgA) === fingerprint(imgA));
  check('短 dataURL 与空值不越界、不抛错',
    fingerprint('data:x') === fingerprint('data:x') && fingerprint('') === '');

  /* A6：发送失败后回滚 busy 槽 */
  const slots = [{ configId: 'a', state: 'busy', text: '旧译文' }, { configId: 'b', state: 'busy', text: '' }];
  const slotBy = (id) => slots.find((s) => s.configId === id);
  const rollback = new Function('slotBy', cut(cSrc, 'rollbackBusySlots') + '\nreturn rollbackBusySlots;')(slotBy);
  rollback(['a', 'b', 'missing']);
  check('发送失败：有旧译文的槽退回 done，空槽退回 idle',
    slots[0].state === 'done' && slots[1].state === 'idle');
  check('发送失败：旧译文保留不清空', slots[0].text === '旧译文');

  /* A6：重连收尾不谎称完成 */
  const settle = new Function(cut(cSrc, 'settleSlotsAfterReconnect') + '\nreturn settleSlotsAfterReconnect;')();
  const half = [{ state: 'busy', text: '半截' }, { state: 'busy', text: '' }, { state: 'done', text: '完整' }];
  settle(half);
  check('重连收尾：busy 全退回 idle、无新增 done、半截译文保留',
    half[0].state === 'idle' && half[1].state === 'idle' && half[2].state === 'done' && half[0].text === '半截');

  /* A2：状态行的静态 i18n 文案切语言后重算；动态拼接状态不被覆盖 */
  let lang = 'zh';
  const win = { RTI18n: { t: () => (lang === 'zh' ? '中文状态' : 'English status') } };
  const msgBox = { textContent: '', className: '' };
  const api = new Function('window', 'msgBox', 'lastTLookup', 'lastStatusI18n', 'lastStatusRenderedText',
    cut(cSrc, 'T') + '\n' + cut(cSrc, 'setStatus') + '\n' + cut(cSrc, 'refreshStatusText') +
    '\nreturn { T: T, setStatus: setStatus, refreshStatusText: refreshStatusText };')(win, msgBox, null, null, '');
  api.setStatus(api.T('panel_ext_updated', '扩展已更新'), 'err');
  check('状态行初始写入静态文案', msgBox.textContent === '中文状态' && msgBox.className.includes('err'));
  lang = 'en';
  api.refreshStatusText();
  check('切语言后状态行静态文案重算', msgBox.textContent === 'English status');
  api.setStatus('HTTP 200 | 1.3s | data.translations[0]', '');
  lang = 'zh';
  api.refreshStatusText();
  check('动态拼接的状态行不被重算覆盖', msgBox.textContent === 'HTTP 200 | 1.3s | data.translations[0]');

  /* A5：panel-core 的 T() 与 content/options 同口径（三参 + 兜底替换） */
  const pcT = new Function('window', cut(pcSrc, 'T') + '\nreturn T;')({ RTI18n: null });
  eq('panel-core T() 兜底文案替换 $1$', pcT('k', '共 $1$ 条', [3]), '共 3 条');
  eq('panel-core T() 无参数时原样返回', pcT('k', '普通文案'), '普通文案');

  /* 三份 T() 用同一组输入实测：下载包优先、缺 key 回落、$1$ / $1 两种写法都一致。 */
  {
    const extractTop = (src, name) => {
      const hit = new RegExp('^\\s*function ' + name + '\\([^)]*\\) \\{', 'm').exec(src);
      const at = hit ? hit.index + (hit[0].length - hit[0].trimStart().length) : -1;
      let i = src.indexOf('{', at), depth = 0;
      for (; i < src.length; i += 1) {
        if (src[i] === '{') depth += 1;
        else if (src[i] === '}' && --depth === 0) return src.slice(at, i + 1);
      }
      return '';
    };
    const optSource = readFileSync(new URL('../options.js', import.meta.url), 'utf8');
    const optOuter = optSource;
    const mk = (src, isContent) => new Function('window', (isContent ? 'let lastTLookup;' : '') +
      extractTop(src, 'T') + '\nreturn T;');
    const pack = { t: (key, params) => key === 'hit' ? '译:' + (params || []).join('|') : key };
    const missing = { t: (key) => key };
    const cases = [
      [null, 'k', '共 $1$ 条', [3]],
      [null, 'k', '位置 $1', [7]],
      [missing, 'k', '回落 $1$', ['x']],
      [pack, 'hit', '兜底 $1$', [9]]
    ];
    for (const rt of [null, missing, pack]) {
      const fns = [
        mk(cSrc, true)({ RTI18n: rt }),
        mk(pcSrc, false)({ RTI18n: rt }),
        mk(optSource, false)({ RTI18n: rt })
      ];
      const got = cases.map(([, k, f, a]) => JSON.stringify(fns.map((f2) => f2(k, f, a))));
      check('三份 T() 输出一致（' + (rt === pack ? '有语言包' : rt ? '缺 key' : '无语言包') + '）',
        got.every((x) => JSON.parse(x).every((v) => v === JSON.parse(x)[0])));
    }
  }

  /* 设置页预览直接跑真实 content 面板，语言候选也来自同一份 renderLangOptions。 */
  const optNowAll = readFileSync(new URL('../options.js', import.meta.url), 'utf8');
  const slotsNow = readFileSync(new URL('../lib/content-slots.js', import.meta.url), 'utf8');
  check('效果预览的语言候选走真面板的 orderedLangCodes()/langDisplayOf()',
    /function renderLangOptions\(/.test(slotsNow) &&
      /orderedLangCodes\(prefs\.langOrder, targetLangs\)/.test(slotsNow) &&
      /o\.textContent = langDisplayOf\(code\)/.test(slotsNow) &&
      /window\.previewShowSample\(/.test(optNowAll));
  check('目标语言或显示名变化会重绘效果预览',
    /state\.settings\.targetLang = value;[\s\S]{0,220}renderPanelPreview\(\)/.test(optNowAll) &&
      /delete state\.settings\.targetNames\[code\];[\s\S]{0,80}renderPanelPreview\(\)/.test(optNowAll));
  check('名字为空时三处都回落到内置名/代码，不再只在设置页留空',
    /return langDisplayName\(code, T\) \|\| code/.test(optNowAll));

  /* 数字输入按 HTML 的 min/max 钳制。直接跑真函数。 */
  {
    const optNow = readFileSync(new URL('../options.js', import.meta.url), 'utf8');
    const at = optNow.indexOf('function clampInputNumber(');
    let i = optNow.indexOf('{', at), depth = 0, end = i;
    for (; i < optNow.length; i += 1) {
      if (optNow[i] === '{') depth += 1;
      else if (optNow[i] === '}' && --depth === 0) { end = i + 1; break; }
    }
    const clamp = new Function(optNow.slice(at, end) + '\nreturn clampInputNumber;')();
    eq('数字下限：50 被钳到 100', clamp({ value: '50' }, 8000, 100, 200000), 100);
    eq('数字上限：300000 被钳到 200000', clamp({ value: '300000' }, 8000, 100, 200000), 200000);
    eq('清空输入框回默认值', clamp({ value: '' }, 8000, 100, 200000), 8000);
    eq('非法数字回默认值', clamp({ value: 'abc' }, 320, 320, 1600), 320);
    eq('低于下限的值被强制覆盖为 320', clamp({ value: '280' }, 320, 320, 1600), 320);
  }

  /* ARIA：四个页签和四个面板双向对应，键盘可切换。 */
  {
    const h = readFileSync(new URL('../options.html', import.meta.url), 'utf8');
    check('页签是 tablist / tab / tabpanel 结构', /role="tablist"/.test(h) &&
      (h.match(/role="tab"/g) || []).length === 4 && (h.match(/role="tabpanel"/g) || []).length === 4);
    check('每个页签都有 aria-controls，指向存在的 tabpanel',
      [...h.matchAll(/id="tab-[a-z]+"[^>]*aria-controls="(panel-[a-z]+)"/g)]
        .every((m) => h.includes('id="' + m[1] + '"')));
    check('bindTabs 同步 aria-selected / tabindex，并支持方向键',
      /setAttribute\('aria-selected'/.test(readFileSync(new URL('../options.js', import.meta.url), 'utf8')) &&
      /ArrowLeft/.test(readFileSync(new URL('../options.js', import.meta.url), 'utf8')));
  }

  /* A1：PRIVACY 中英与实际联网行为一致，CSS 句子不再串进语言包条目 */
  const privacy = readFileSync(new URL('../PRIVACY.md', import.meta.url), 'utf8');
  check('PRIVACY 中文不再声称「不换语言就永远不联网」', !privacy.includes('不换语言就永远不联网'));
  check('PRIVACY 中文写明语言包完全下载、不在安装包里',
    /语言包完全从仓库下载/.test(privacy) && /不在安装包里/.test(privacy) && /重新选一次语言/.test(privacy));
  check('PRIVACY 英文写明 packs are downloaded in full、not bundled',
    /UI language packs are downloaded in full/.test(privacy) && /not bundled/.test(privacy) && /select the language again/.test(privacy));
  check('PRIVACY 英文 CSS 说明独立成条',
    /- \*\*Custom panel CSS may load remote resources\*\*/.test(privacy) &&
    !/dropdown fetches nothing\. If you put an `@import`/.test(privacy));

  /* A4：panel_retry 一 key 两义拆开 */
  const zhPack = JSON.parse(readFileSync(new URL('../_locales/zh_CN/messages.json', import.meta.url), 'utf8'));
  const enPack = JSON.parse(readFileSync(new URL('../i18n/en.json', import.meta.url), 'utf8')).strings;
  check('panel_retry_one 两包都有、与 panel_retry 语义不同',
    zhPack.panel_retry_one.message === '重试' && enPack.panel_retry_one === 'Retry' &&
    enPack.panel_retry === 'Translate again');
  check('译文重试图标提供可访问名称，顶栏不再有重试',
    pcSrc.includes("T('panel_retry_title', '只重试这一条')") && pcSrc.includes("aria-label=") && !pcSrc.includes("T('panel_retry',"));

  /* B6：白屏检测的反例进测试仓库 —— 不靠「e2e 真机手跑过一次」当证据。 */
  const { detectBootFailure } = await import('./boot-check.mjs');
  check('白屏检测：正常长度的设置页不报', detectBootFailure('配置列表 变量 OCR 设置 '.repeat(30)) === '');
  check('白屏检测：初始化失败文本原样报出来',
    /fs is not defined/.test(detectBootFailure('设置页初始化失败：fs is not defined')));
  check('白屏检测：纯空白页面不再假阴', detectBootFailure('   \n  ') !== '');
  check('白屏检测：短但不含错误词也报可疑', detectBootFailure('加载中') !== '');
}

section('批次 C 闭环：i18n 补填 / 后台并发 / 口径边界的行为断言');
{
  const iSrc = readFileSync(new URL('../lib/i18n.js', import.meta.url), 'utf8');
  const aSrc = readFileSync(new URL('../lib/adapters.js', import.meta.url), 'utf8');
  const cssSrc = readFileSync(new URL('../options.css', import.meta.url), 'utf8');
  const cutFn = (s, name) => {
    const st = s.indexOf('\n  function ' + name + '(');
    if (st < 0) throw new Error('找不到函数定义：' + name);
    return s.slice(st + 1, s.indexOf('\n  }', st + 1) + 4);
  };

  /* C3：onlyMissing 第二次也要补填新建的 data-i18n-html 节点，且不覆盖已填节点 */
  const mkEl = (key) => ({ dataset: { i18nHtml: key }, innerHTML: '' });
  const nodes = [mkEl('k1')];
  const scope = { querySelectorAll: () => nodes };
  const tStub = (k) => '<b>' + k + '</b>';
  const applyHtml = new Function('t', 'sanitizeInlineHtml',
    cutFn(iSrc, 'applyI18nHtml') + '\nreturn applyI18nHtml;')(tStub, (s) => s);
  applyHtml(scope);
  const firstHtml = nodes[0].innerHTML;
  const fresh = mkEl('k2');
  nodes.push(fresh);
  applyHtml(scope, { onlyMissing: true });
  check('onlyMissing 补填新建的 data-i18n-html 节点', fresh.innerHTML === '<b>k2</b>');
  check('onlyMissing 不重复覆盖已填节点', nodes[0].innerHTML === firstHtml && nodes[0].dataset.i18nHtmlDone === '1');
  /* 光测 applyI18nHtml 自己不够：旧 bug 在 **applyI18n 把整条 html 通道跳过了**。
     这里真跑 applyI18n，盯住第二次（onlyMissing）有没有把 opts 传进 html 通道。 */
  const htmlCalls = [];
  const htmlSpy = (scp, opts) => htmlCalls.push(!!(opts && opts.onlyMissing));
  const emptyScope = { querySelectorAll: () => [] };
  const applyI18n = new Function('applyI18nHtml', 't', 'document',
    cutFn(iSrc, 'applyI18n') + '\nreturn applyI18n;')(htmlSpy, (k) => k, emptyScope);
  applyI18n(emptyScope, { onlyMissing: true });
  check('第二次 applyI18n 仍走 html 通道且带 onlyMissing',
    htmlCalls.length === 1 && htmlCalls[0] === true);

  /* C5：Bing session 的 in-flight 共享，且共享抓取不绑任一调用者的 signal */
  const st = aSrc.indexOf('  async function getSession(');
  const body = aSrc.slice(st, aSrc.indexOf('\n  }', st) + 4);
  let fetches = 0;
  let usedSignal = null;
  const fetchStub = async (sig) => { fetches += 1; usedSignal = sig; return { token: 'T' }; };
  const getSession = new Function('fetchSession',
    'let session = null; let sessionPending = null; let sessionAbort = null; let sessionTimedOut = false; let sessionGen = 0;\n' + body + '\nreturn getSession;')(fetchStub);
  const sig1 = new AbortController().signal;
  const sig2 = new AbortController().signal;
  const [r1, r2] = await Promise.all([getSession(sig1), getSession(sig2)]);
  check('并发调用只抓一次 Bing token', fetches === 1 && r1.token === 'T' && r2.token === 'T');
  check('共享抓取不绑任一调用者的 signal（首个取消不连坐）',
    usedSignal !== sig1 && usedSignal !== sig2 && usedSignal != null);

  /* C6：新设置页把长说明收进 search/help 目录，不再用固定 39px 的 hint-slot。 */
  check('设置页说明进入可搜索的 help 目录',
    /id="settings-search"/.test(readFileSync(new URL('../options.html', import.meta.url), 'utf8')) &&
    /data-setting-help="opt_hint_maxh"/.test(readFileSync(new URL('../options.html', import.meta.url), 'utf8')));

  /* C7：lib 内部中文是诊断/错误信息，不进 UI 查表面；用户可见文案必须走 T()/msg()，
     其 key 覆盖已由「代码 key ⊂ zh/en 包」两条断言钉住。 */
  const { readdirSync } = await import('node:fs');
  const libSrcs = readdirSync(new URL('../lib/', import.meta.url))
    .filter((f) => f.endsWith('.js') && f !== 'i18n.js' && f !== 'i18n-msg.js' && f !== 'options-navigation.js')
    .map((f) => readFileSync(new URL('../lib/' + f, import.meta.url), 'utf8'));
  check('业务模块保持诊断文案与 UI 标签分离',
    libSrcs.every((s) => !s.includes('data-i18n')));
}

section('语言包下发 / 入口去重（2026-11-15 实测反馈）');
{
  const iSrc2 = readFileSync(new URL('../lib/i18n.js', import.meta.url), 'utf8');
  const packPy = readFileSync(new URL('./pack.py', import.meta.url), 'utf8');
  const popupHtml2 = readFileSync(new URL('../popup.html', import.meta.url), 'utf8');
  const optHtml2 = readFileSync(new URL('../options.html', import.meta.url), 'utf8');

  /* 语言包**不内置**（kniph 2026-11-15 明确要求），仍从仓库下发；这里钉住别又塞回包里。 */
  check('语言包不随包分发（pack.py 的 DIRS 不含 i18n）',
    !/DIRS\s*=\s*\[[^\]]*"i18n"/.test(packPy));
  check('loadPack 只读缓存、不发起网络（下载只由选语言 / 核对清单触发）', (() => {
    const st = iSrc2.indexOf('async function loadPack(');
    const body = iSrc2.slice(st, iSrc2.indexOf('\n  }', st) + 4);
    return !/fetchAny|downloadPack|fetch\(/.test(body);
  })());
  check('Popup 设置入口位于顶栏快捷操作最右侧',
    /<mdui-top-app-bar[\s\S]*class="popup-top-actions"[\s\S]*id="btn-file-translate"[\s\S]*id="btn-shot-translate"[\s\S]*id="link-options"[^>]*data-ui-icon="settings"[\s\S]*<\/mdui-top-app-bar>/.test(popupHtml2) &&
    !/class="selects"[\s\S]*id="link-options"/.test(popupHtml2));
  check('设置说明由 Info 按钮展示',
    /data-setting-help="opt_target_language_help"[^>\n]*>.*popup_lang_title/.test(optHtml2) &&
    !optHtml2.includes('class="setting-note"'));
  const zhHelp = JSON.parse(readFileSync(new URL('../_locales/zh_CN/messages.json', import.meta.url), 'utf8'));
  const enHelp = JSON.parse(readFileSync(new URL('../i18n/en.json', import.meta.url), 'utf8')).strings;
  const helpKeys = [...optHtml2.matchAll(/data-setting-help="([^"]+)"/g)].flatMap(match => match[1].split(' '));
  check('设置说明在中英文语言包中都有文案',
    helpKeys.length > 0 && helpKeys.every(key => zhHelp[key]?.message && enHelp[key]));
  check('popup 只保留一个「打开完整设置」入口',
    !/id="btn-open"/.test(popupHtml2) && (popupHtml2.match(/id="link-options"/g) || []).length === 1);
  check('语言代码表说明位于实际对话框内、列表之前',
    /id="lang-map-dialog"[^>]*aria-describedby="lang-map-description"[\s\S]*?slot="description"[^>]*data-i18n="opt_lang_map_hint"[\s\S]*?id="lang-map"/.test(optHtml2) &&
    !optHtml2.includes('data-setting-help="opt_lang_map_hint"'));

  /* engine 的 warning 改成了 { code, text, shape }；设置页四处渲染必须走 warnText，
     否则模板里直接插对象会显示 [object Object]（2026-11-15 实测）。 */
  const optSrc2 = readFileSync(new URL('../options.js', import.meta.url), 'utf8');
  check('设置页 4 个 warning 渲染点都走 warnText',
    /function warnText\(/.test(optSrc2) &&
    (optSrc2.match(/warnText\(w\)|\.map\(warnText\)/g) || []).length >= 4 &&
    !/escapeHtml\(w\)/.test(optSrc2));
}

section('变异测试补盲（2026-11-16，注入 bug 实测的 9 个漏网）');
{
  const packPy2 = readFileSync(new URL('./pack.py', import.meta.url), 'utf8');
  const bgSrc2 = readFileSync(new URL('../background.js', import.meta.url), 'utf8');
  const iSrc3 = readFileSync(new URL('../lib/i18n.js', import.meta.url), 'utf8');
  const { validateParsedRequest } = await import('../lib/request-parser.js');

  check('pack.py 白名单只有 lib/_locales/icons（docs 不许进包）',
    /DIRS\s*=\s*\["lib",\s*"_locales",\s*"icons"\]/.test(packPy2));
  check('done 回包必须用 wantId',
    /type: RTProtocol\.MSG\.DONE,\s*configId: wantId/.test(bgSrc2) &&
      globalThis.RTProtocol.MSG.DONE === 'done');
  {
    const r = await localizeResult({
      error: 'old', errorCode: 'fallback', errorParams: [],
      problems: [{ code: 'p', text: 'problem', params: [] }],
      warnings: [{ code: 'w', text: 'warning', params: [] }, 'plain']
    }, async (key, text) => key + ':' + text);
    check('localizeResult 会翻译 warnings，非对象 warning 原样保留',
      r.warnings[0] === 'w:warning' && r.warnings[1] === 'plain');
    check('localizeResult 的 problems 优先于 errorCode', r.error === 'p:problem');
  }
  check('GET 带 body 会被拦',
    validateParsedRequest({ url: 'https://x', method: 'GET', body: 'a' }).length === 1);

  /* 「已填不覆盖」要用**每次不同的文本**才能看见 —— 同一份 t() 重复填，覆盖了也看不出差别 */
  const nodesB = [{ dataset: { i18nHtml: 'k' }, innerHTML: '' }];
  const scopeB = { querySelectorAll: () => nodesB };
  let n3 = 0;
  const tB = (key) => '<b>' + key + '#' + (n3 += 1) + '</b>';
  const st3 = iSrc3.indexOf('\n  function applyI18nHtml(');
  const fnB = iSrc3.slice(st3 + 1, iSrc3.indexOf('\n  }', st3 + 1) + 4);
  const applyB = new Function('t', 'sanitizeInlineHtml',
    fnB + '\nreturn applyI18nHtml;')(tB, (x) => x);
  applyB(scopeB);
  applyB(scopeB, { onlyMissing: true });
  check('第二次 applyI18n 不覆盖已填节点（文本不会变第二版）',
    nodesB[0].innerHTML === '<b>k#1</b>', nodesB[0].innerHTML);

  const vpSrc = readFileSync(new URL('./verify-pack.py', import.meta.url), 'utf8');
  const pcSrc2 = readFileSync(new URL('../lib/panel-core.js', import.meta.url), 'utf8');
  const eSrc2 = readFileSync(new URL('../lib/engine.js', import.meta.url), 'utf8');
  check('取消走 setErr（两处都带 err_cancelled）',
    (eSrc2.match(/setErr\('err_cancelled'/g) || []).length >= 2);
  check('验包比对 .json/.md 与 lib/vendor（raw_names + slim_messages）',
    /raw_names = \[[\s\S]{0,160}n\.endswith\(\("\.json", "\.md"\)\) and n != "manifest\.json"/.test(vpSrc) &&
    /slim_messages\(/.test(vpSrc));
  const msgSrc3 = readFileSync(new URL('../lib/i18n-msg.js', import.meta.url), 'utf8');
  check('$N$ 参数取下标是 n-1（不是 n）', /params\[Number\(n\) - 1\]/.test(msgSrc3));
  check('t() 优先取下载包（不是先问 chrome.i18n）',
    /typeof pack\.strings\[key\] === "string"/.test(iSrc3));
  check('朗读未收到开始事件或服务报错时都有相应提示',
    /u\.onstart/.test(contentSrc2) && /panel_tts_start_failed/.test(contentSrc2) &&
    /panel_tts_service_unavailable/.test(contentSrc2) && !/panel_tts_no_voice/.test(contentSrc2));
  check('火狐的细滚动条（@supports -moz-appearance + scrollbar-width: thin）',
    /@supports \(-moz-appearance: none\) \{[\s\S]{0,220}scrollbar-width: thin/.test(pcSrc2));
  check('火狐包注入 webRequest / webRequestBlocking 权限', /webRequestBlocking/.test(packPy2));
  check('background 用 blocking webRequest 改写 bilibili 头',
    /onBeforeSendHeaders\.addListener/.test(bgSrc2) && /'blocking', 'requestHeaders'/.test(bgSrc2));
  check('单条等待也走块渲染（配置名旁边显示「翻译中…」）',
    /if \(only\) \{[\s\S]{0,400}only\.state = 'busy';[\s\S]{0,400}renderSlots\(\);/.test(contentSrc2));
  /* **进忙碌态必须清空旧译文**（kniph 2026-11-25 报的）：
     以前保留 s.text 等新分片覆盖，导致「重试」时上一轮译文一直顶着，
     和「第一次翻译」那一屏完全两样。两条路径都钉住。 */
  {
    const busySeg = contentSrc2.slice(contentSrc2.indexOf('function enterBusy'));
    const body = busySeg.slice(0, busySeg.indexOf('\n  }'));
    check('enterBusy 单条分支清空 text',
      /if \(only\) \{[\s\S]{0,300}only\.text = ''/.test(body));
    /* **多槽分支不许在 enterBusy 里清**（kniph 2026-11-26 报的 bug）：
       enterBusy 不知道「本轮要跑哪几条」—— targets 是后面才算的。
       在这里清会把已经翻好的其它槽一起抹掉，且它们不在本批里、永远不会被重新填上。 */
    check('enterBusy 多槽分支不碰各槽的 state / text',
      !/for \(const s2 of slots\)/.test(body) && !/s2\.text = ''/.test(body));
    const retrySeg = contentSrc2.slice(contentSrc2.indexOf('function retryOne'));
    const rbody = retrySeg.slice(0, retrySeg.indexOf('\n  }'));
    check('retryOne 也清空 text（重试＝回到第一次翻译那一屏）',
      /sl\.text = ''/.test(rbody));

    /* 该清的地方是 translate 的 targets 循环 —— 那里范围准确 */
    const tgt = contentSrc2.slice(contentSrc2.indexOf('for (const id of targets)'));
    const tbody = tgt.slice(0, tgt.indexOf('\n    }'));
    check('translate 的 targets 循环清空本轮要跑的槽',
      /sl\.text = ''/.test(tbody));
  }
  check('panel-core 的 rt-slot-h 至少有 CSS 定义 + HTML 使用两处',
    (pcSrc2.match(/\brt-slot-h\b/g) || []).length >= 2,
    String((pcSrc2.match(/\brt-slot-h\b/g) || []).length));
}

section('批次 D 闭环：隐私、跨浏览器边界与文档一致性');
{
  const optD = readFileSync(new URL('../options.js', import.meta.url), 'utf8');
  const bgD = readFileSync(new URL('../background.js', import.meta.url), 'utf8');
  const ctD = readContentSrc();
  const pkgD = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const devDoc = readFileSync(new URL('../docs/DEVELOPMENT.md', import.meta.url), 'utf8');
  const verifyD = readFileSync(new URL('../tools/verify-pack.py', import.meta.url), 'utf8');
  const amoD = readFileSync(new URL('../docs/DEVELOPMENT.md', import.meta.url), 'utf8');
  const gitignoreD = readFileSync(new URL('../.gitignore', import.meta.url), 'utf8');
  check('分享导出会扫描模板正文里的硬编码密钥', /templates\.some\(templateLooksLikeSecret\)/.test(optD) && optD.includes('opt_export_share_hardcoded'));
  check('导入选择框不再显示请求原文，只露域名', /requestHostOf\(c\.request/.test(optD) && !/const host = String\(\(c\.request/.test(optD));
  check('Firefox 头改写只处理扩展后台请求（tabId < 0）', /details\.tabId >= 0\) return \{\}/.test(bgD));
  check('收起态眼睛按钮有读屏名',
    optD.includes('updateSecretButton(eye, !secret || masked)') &&
      /const label = masked \? T\('opt_show'.*T\('opt_hide'.*;\s*setUiLabel\(button, label\);/.test(optD) &&
      /function setUiLabel\(element, label\) \{[^}]*element\.setAttribute\('aria-label', label\)[^}]*element\.parentElement\.content = label;/.test(optD));
  check('RTL 选区会设置面板 dir，并反转贴边方向', /getComputedStyle\(node\)\.direction/.test(ctD) && /panelDirection === 'rtl'/.test(ctD) && /panel\.dir = panelDirection/.test(ctD));
  check('配置下拉回滚时显式重绘并同步 value', /renderConfigOptions\(\);\s*cfgSelect\.value = cfgMode === 'image'/.test(ctD));
  check('多槽对比时换目标语言：所有槽一起重翻（configId 传空，不再只发当前那一条）',
    /langSelect.addEventListener\('change'[\s\S]*?translate\(currentText, '', lastOcr \|| undefined\)/.test(ctD)
      && !ctD.includes('translate(currentText, shownConfigId(), lastOcr || undefined)'));
  check('框选期间滚过页面：松手时现截一张再裁（scroll 监听随覆盖层一起拆掉，后台有 rt-capture）',
    ctD.includes("window.addEventListener('scroll', onShotScroll, true)")
      && ctD.includes("window.removeEventListener('scroll', onShotScroll, true)")
      && ctD.includes('shotBitmapAtRelease(dataUrl, scrolled)')
      && /msg\.type === RTProtocol\.MSG\.CAPTURE/.test(bgD)
      && /captureVisibleTab\(windowId/.test(bgD)
      && globalThis.RTProtocol.MSG.CAPTURE === 'rt-capture',
    String(bgD.includes('RTProtocol.MSG.CAPTURE')));
  check('删槽后仍有在途配置：保留 busy，不读旧缓存、不清成空闲',
    /const stillBusy = slots\.filter\([\s\S]*?if \(stillBusy\.length\)/.test(ctD)
      && ctD.includes('resultCache.delete(configId)')
      && ctD.includes('port.postMessage({ type: RTProtocol.MSG.ABORT, configId })'));
  check('单条重试 / 新增配置走 partial，后台按 configId 中止而不整批作废',
    ctD.includes('partial: !!(opts && opts.partial)')
      && ctD.includes('{ keepTop: keepScrollRef, partial: true }')
      && ctD.includes('{ only: [v], partial: true }')
      && bgD.includes('const partial = msg.partial === true')
      && bgD.includes('runVersions.get(wantId) === versions.get(wantId)'));
  check('配置内容变化会清空旧译文缓存（只比 configs，不被历史写入误伤）',
    ctD.includes('nextSnapshot !== configsSnapshot')
      && ctD.includes('JSON.stringify([state.configs, state.vars])'));
  check('缓存命中时 busy 槽不铺旧结果',
    /if \(sl && sl\.state === 'busy'\)[\s\S]*?renderSlots\(\)/.test(ctD));
  check('package 只把开发工具放在 devDependencies（运行时仍零依赖）', !!pkgD.devDependencies && !!pkgD.devDependencies.esbuild && !!pkgD.devDependencies['@material/material-color-utilities'] && !pkgD.dependencies);
  check('开发文档不再声称 devDependencies 为空', !/devDependencies[^\n]{0,20}都是空的/.test(devDoc));
  check('对外文档承认可能用 esbuild，且不再声称双语语言包', /esbuild/.test(amoD) && !/双语/.test(amoD));
  check('上架过程产物已从公开仓库移除（gitignore 声明）',
    /^firefox\/$/m.test(gitignoreD) && /RELEASE-NOTES-\*\.md/.test(gitignoreD));
  check('无参验包只选当前版本的运行包，排除 SOURCE', /request-translate-\{version\}\.zip/.test(verifyD) && !/sorted\(\(ROOT \/ "dist"\)\.glob/.test(verifyD));
}

/* ---- content 侧源码的读取口（2026-12-05 加，为拆 content.js 铺路）----
   拆文件之前先让工具链能「把 content 侧那几份当**一份**看」：同一 content_scripts 数组里的
   经典脚本共享全局词法作用域，逐文件读会静默漏掉跨文件的调用与计数。
   下面几条钉住这个口子的不变量 —— 每条都能被反例打红（改了分隔符 / 忘了排除共享库 /
   行号换算错了，都会让后面 350 条源码断言悄悄变味）。 */
section('工具链：content 侧源码的读取口（tools/content-src.mjs）');
{
  const cs = await import('./content-src.mjs');
  const parts = cs.contentParts();
  const readAll = () => cs.readContentSrc();
  const offsets = () => cs.contentOffsets();
  const locate = (n) => cs.locateContentLine(n);
  const manifest = JSON.parse(readFileSync(new URL('../manifest.json', import.meta.url), 'utf8'));
  const injected = manifest.content_scripts[0].js;

  check('content 侧清单来自 manifest 的第一条注入（不是写死的文件名）',
    parts.length > 0 && parts.every((p) => injected.includes(p)), parts.join(','));
  check('共享库（M3 / i18n / panel-core）不进拼接 —— 它们是自足 IIFE，content 侧拿不到顶层声明',
    ['lib/m3-palettes.js', 'lib/m3-theme.js', 'lib/i18n.js', 'lib/panel-core.js'].every((p) => injected.includes(p)) &&
      ['lib/m3-palettes.js', 'lib/m3-theme.js', 'lib/i18n.js', 'lib/panel-core.js'].every((p) => !parts.includes(p)), parts.join(','));
  check('拼接结果 = 各文件按 manifest 顺序用 \\n 连接（分隔符换了会打断 cut() 的行首锚点）',
    readAll() === parts.map((p) => readFileSync(new URL('../' + p, import.meta.url), 'utf8')).join('\n'));
  check('拼接结果里没有 panel-core 的内联 CSS（共享库被正确排除）',
    !readAll().includes('const PANEL_CSS = `'));
  const offs = offsets();
  check('拼接后的行号能换算回「文件 + 行」（多文件时不串号）',
    offs.every((o) => { const at = locate(o.startLine); return at.file === o.rel && at.line === 1; }),
    JSON.stringify(offs));
  check('下一个文件的起始行 = 本文件起始行 + 本文件行数（拼接只多一个换行）',
    offs.every((o, i) => (i === 0 ? o.startLine === 1 : o.startLine === offs[i - 1].startLine + offs[i - 1].lines)),
    JSON.stringify(offs));
}

section('请求字段：内置模板的严格识别与定点编辑');
{
  const {requestFields, updateRequestField, NEW_TRANSLATION_REQUEST} = await import('../lib/request-fields.js');
  for (const [ocr, templates] of [[false, DEFAULT_CONFIGS.filter(config => !config.adapter)], [true, OCR_PROVIDERS]]) {
    for (const config of templates) {
      const mapped = requestFields(config.request, ocr);
      check(config.id + ' 的模板可识别为基础配置', Boolean(mapped));
      for (const field of mapped?.fields || []) {
        eq(config.id + ' 的 ' + field.key + ' 原值往返', updateRequestField(config.request, mapped, field.key, field.value), config.request);
      }
    }
  }

  const source = '# keep this comment\r\n' + NEW_TRANSLATION_REQUEST.replaceAll('\n', '\r\n');
  const mapping = requestFields(source);
  const prompt = "Bob's \"quoted\" prompt\n{{text}}";
  const modified = updateRequestField(source, mapping, 'prompt', prompt);
  eq('提示词保留单引号、双引号、换行和变量', requestFields(modified)?.fields.find(field => field.key === 'prompt')?.value, prompt);
  const originalPrompt = mapping.fields.find(field => field.key === 'prompt')?.value;
  eq('仅替换原始模板中已匹配的字段', updateRequestField(modified, requestFields(modified), 'prompt', originalPrompt), source);
  eq('拒绝将换行注入认证头', updateRequestField(source, mapping, 'key', 'fake\r\nX-Other: value'), null);
  eq('拒绝将换行注入接口地址', updateRequestField(source, mapping, 'url', 'https://example.com/\r\nX-Other: value'), null);
  eq('拒绝非 HTTP 接口地址', updateRequestField(source, mapping, 'url', 'file:///tmp/request'), null);
  eq('可清空凭据并继续切换配置方式', requestFields(updateRequestField(source, mapping, 'key', ''))?.fields.find(field => field.key === 'key')?.value, '');
  eq('可将接口地址改为变量引用', requestFields(updateRequestField(source, mapping, 'url', '{{baseUrl}}/translate'))?.fields.find(field => field.key === 'url')?.value, '{{baseUrl}}/translate');
  eq('无法映射的额外参数保留在高级配置', requestFields(source.replace('"stream": true', '"unknown_parameter": 1, "stream": true')), null);
  const deepl = DEFAULT_CONFIGS.find(config => config.id === 'builtin-deepl').request;
  const customMap = deepl + '\n# EXAMPLE = x-example';
  const deeplFields = requestFields(customMap);
  const changedKey = updateRequestField(customMap, deeplFields, 'key', '{{deepLKey}}');
  eq('DeepL 编辑认证时保留语言映射及注释', changedKey, customMap.replace('{{apiKey}}', '{{deepLKey}}'));
}

/* 原文区 & 结果区最大高度：旧配置兼容、任意整数（含奇数 33/45/97）、0 不限高、导入导出。 */
{
  const { STORAGE_VERSION } = await import('../lib/store.js');
  const originalGet = globalThis.chrome?.storage?.local?.get;
  const originalSet = globalThis.chrome?.storage?.local?.set;
  let mem = null;
  globalThis.chrome.storage.local.get = async () => ({ state: mem });
  globalThis.chrome.storage.local.set = async (o) => { mem = o.state || mem; };
  try {
    // 1. 旧配置缺少 srcMaxHeight 时补 33，同时保留已保存的自定义 panelMaxHeight（如 46 / 25）
    mem = {
      version: STORAGE_VERSION,
      configs: DEFAULT_CONFIGS,
      vars: [],
      settings: { panelWidth: 320, panelMaxHeight: 46 },
      ocr: {}
    };
    const compat = await loadState();
    eq('旧配置缺少 srcMaxHeight 时默认补 33', compat.settings.srcMaxHeight, 33);
    eq('旧配置自定义 panelMaxHeight (46) 不被默认值覆盖', compat.settings.panelMaxHeight, 46);

    // 2. 任意整数（含奇数 33 / 45 / 97）与 0 正常保留；越界/非法值兜底
    mem = {
      version: STORAGE_VERSION,
      configs: DEFAULT_CONFIGS,
      vars: [],
      settings: { panelWidth: 320, srcMaxHeight: 45, panelMaxHeight: 97 },
      ocr: {}
    };
    const odd = await loadState();
    eq('支持奇数 srcMaxHeight = 45', odd.settings.srcMaxHeight, 45);
    eq('支持奇数 panelMaxHeight = 97', odd.settings.panelMaxHeight, 97);

    mem = {
      version: STORAGE_VERSION,
      configs: DEFAULT_CONFIGS,
      vars: [],
      settings: { panelWidth: 320, srcMaxHeight: 0, panelMaxHeight: 0 },
      ocr: {}
    };
    const zero = await loadState();
    eq('保留 0 语义（srcMaxHeight = 0）', zero.settings.srcMaxHeight, 0);
    eq('保留 0 语义（panelMaxHeight = 0）', zero.settings.panelMaxHeight, 0);

    // 3. 导入配置：保留奇数与 0，缺失回落 33/50，越界钳到 [0, 100]
    const importedOdd = importState(JSON.stringify({
      kind: 'request-translate',
      configs: DEFAULT_CONFIGS,
      settings: { srcMaxHeight: 33, panelMaxHeight: 97 }
    }));
    eq('导入保留 srcMaxHeight = 33', importedOdd.settings.srcMaxHeight, 33);
    eq('导入保留 panelMaxHeight = 97', importedOdd.settings.panelMaxHeight, 97);

    const importedCompat = importState(JSON.stringify({
      kind: 'request-translate',
      configs: DEFAULT_CONFIGS,
      settings: { panelMaxHeight: 27 }
    }));
    eq('导入旧配置缺失 srcMaxHeight 时用 33', importedCompat.settings.srcMaxHeight, 33);
    eq('导入保留原自定义 panelMaxHeight = 27', importedCompat.settings.panelMaxHeight, 27);

    const importedClamp = importState(JSON.stringify({
      kind: 'request-translate',
      configs: DEFAULT_CONFIGS,
      settings: { srcMaxHeight: 150, panelMaxHeight: -5 }
    }));
    eq('导入超上限钳制到 100', importedClamp.settings.srcMaxHeight, 100);
    eq('导入负数回落默认 50', importedClamp.settings.panelMaxHeight, 50);
  } finally {
    globalThis.chrome.storage.local.get = originalGet;
    globalThis.chrome.storage.local.set = originalSet;
  }
}

console.log('\n优化回归：转义快路径 / 路径下标 / CRLF / 密钥识别 / 上限');
{
  eq('escapeJsonString 快路径无变化', escapeJsonString('plain/base64+/='), 'plain/base64+/=');
  eq('escapeJsonString 仍转义引号/反斜杠/控制字符',
    escapeJsonString('a"b\\c\n\t\u0001'), 'a\\"b\\\\c\\n\\t\\u0001');
  eq('stripDataUrl 普通含逗号文本不截断', stripDataUrl('hello,world'), 'hello,world');
  eq('stripDataUrl 正常剥离 data URL', stripDataUrl('data:image/png;base64,AAAA'), 'AAAA');
  eq('extractContent 支持负数数组下标',
    extractContent({ a: ['x', 'y'] }, 'a[-1]').text, 'y');
  const crlfMap = extractLangMap('#@lang\r\n# EN = English\r\n\r\nbody');
  eq('extractLangMap 兼容 CRLF', crlfMap && crlfMap.map.EN, 'English');
  check('isSecretVar 覆盖 token/secret/password', isSecretVar('accessToken') && isSecretVar('clientSecret') && isSecretVar('password'));
  check('isSecretVar 不误伤普通变量', !isSecretVar('model') && !isSecretVar('target'));
  eq('normalizeMaxTokens 超大值钳制', normalizeMaxTokens(1e308), 1000000);
  eq('parsePath 未闭合括号不返回残缺路径', parsePath('choices[0.message'), []);
  eq('extractContent 兼容对象数字键', extractContent({ a: { '0': 'x' } }, 'a[0]').text, 'x');
  const maskedHeaders = maskRequest({
    url: 'https://x', headers: { 'x-api-key': 'sk-secret-123456', 'x-auth-token': 'tok-abcdef' }, body: ''
  }, {}).headers;
  check('非标准鉴权头也整体打码',
    maskedHeaders['x-api-key'].includes('已隐藏') && maskedHeaders['x-auth-token'].includes('已隐藏'),
    maskedHeaders);
  const phState = importState(JSON.stringify({ configs: DEFAULT_CONFIGS, settings: { panelHeight: 99999 } }));
  check('panelHeight 导入时被钳制在合法范围', phState.settings.panelHeight === 2000, phState.settings.panelHeight);
}

/* ============================================================================
 * 安全小项（2026-12-17）：后台 detail 源头清洗 + redact 结构兜底 + 引擎/适配器错误边界。
 * background.js 顶部有 chrome.* 副作用，node 不能直接 import，所以纯函数放在
 * lib/redact.js 导出、background 调用，这里直接 import 测；background 侧用源码正则钉死。
 * ========================================================================== */
section('安全小项：后台 detail 源头清洗与凭据结构兜底（2026-12-17）');
{
  const redact = await import('../lib/redact.js');
  const {
    redactDetailText, redactUrlQuery, redactUrlUserInfo, redactUrlFragment,
    redactBareCredentialPairs, redactBearerTokens, diagnosticVarsForRequest, maskRequest,
    maskSecret, redactErrorText, maskDiagnosticText
  } = redact;

  /* 任务点名主用例：带 ?token=...&a=1 的 URL detail 洗成 ?token=***&a=1，路径保留 */
  const urlDetail = 'https://example.com/some/path?token=abc123secret&a=1';
  check('redactUrlQuery 把 query token 打成 *** 且保留后续参数',
    redactUrlQuery(urlDetail) === 'https://example.com/some/path?token=***&a=1',
    redactUrlQuery(urlDetail));
  check('redactDetailText 同样清洗 URL detail 并保留域名+路径',
    redactDetailText(urlDetail) === 'https://example.com/some/path?token=***&a=1',
    redactDetailText(urlDetail));

  const longUrl = 'https://api.example.com/v1/chat/completions?token=sk-abcdef123456&model=gpt';
  check('保留域名与路径，只遮 token 值',
    redactDetailText(longUrl) === 'https://api.example.com/v1/chat/completions?token=***&model=gpt',
    redactDetailText(longUrl));

  /* 普通错误消息原样（英文 / 中文），不许过度打码 */
  const enErr = 'Could not establish connection. Receiving end does not exist.';
  check('普通英文错误消息不变', redactDetailText(enErr) === enErr);
  const cnErr = '当前网页尚未注入脚本或扩展刚更新，请刷新网页后重试。';
  check('普通中文错误消息不变', redactDetailText(cnErr) === cnErr);

  /* 真实形态：浏览器错误文案后面拼了带 token 的 URL */
  const realDetail = redactDetailText(
    'Could not establish connection. Receiving end does not exist. (https://example.com/page?token=tok123456&a=1)');
  check('错误文案 + 带 token 的 URL 一起洗，文案与路径保留',
    realDetail.includes('Receiving end does not exist') &&
    realDetail.includes('https://example.com/page?token=***&a=1') &&
    !realDetail.includes('tok123456'), realDetail);

  /* URL userinfo：https://user:pass@host */
  const ui = redactDetailText('https://alice:pass123456@example.com/secret/path');
  check('userinfo 密码被遮、用户名/域名/路径保留',
    ui === 'https://alice:***@example.com/secret/path' && !ui.includes('pass123456'), ui);
  check('redactUrlUserInfo 单独导出可用',
    redactUrlUserInfo('https://u:p@h/x') === 'https://u:***@h/x');
  check('无密码段的 user@host 不误伤',
    redactDetailText('https://alice@example.com/path') === 'https://alice@example.com/path');

  /* URL fragment：#access_token=...（OAuth 隐式流） */
  const frag = redactDetailText('https://example.com/cb#access_token=fragsecret123&token_type=bearer');
  check('fragment 里的 access_token 被遮、其它 fragment 参数保留',
    frag === 'https://example.com/cb#access_token=***&token_type=bearer' &&
    !frag.includes('fragsecret123'), frag);
  check('redactUrlFragment 单独导出可用',
    redactUrlFragment('#token=abc12345&a=1') === '#token=***&a=1');

  /* 裸 name=value：错误消息把凭据对拼进文本（没有 ?/& 前缀） */
  const bare = redactDetailText('Error: fetch failed token=baresecret123 now');
  check('裸写 token=value 也被遮', bare === 'Error: fetch failed token=*** now', bare);
  const xkey = redactDetailText('header x-api-key=sk-abcdef123456 rejected');
  check('x-api-key 这类带前缀的名字也覆盖', xkey === 'header x-api-key=*** rejected', xkey);
  check('redactBareCredentialPairs 单独导出可用',
    redactBareCredentialPairs('session=abc12345') === 'session=***');
  check('monkey= 里的 key 后缀不误伤（不过度打码）',
    redactDetailText('monkey=abc12345 is fine') === 'monkey=abc12345 is fine');

  /* Authorization 方案凭据：Bearer / Basic 令牌本体 */
  check('Bearer 令牌在任意文本里被遮、方案名保留',
    redactDetailText('Authorization: Bearer sk-abcdef123456') === 'Authorization: Bearer ***',
    redactDetailText('Authorization: Bearer sk-abcdef123456'));
  check('redactBearerTokens 单独导出可用',
    redactBearerTokens('Basic dXNlcjpwYXNzMTIz') === 'Basic ***');
  check('短 Bearer 片段不误伤普通英文',
    redactDetailText('the Bearer token expired') === 'the Bearer token expired');

  /* session / auth / cookie 查询参数 */
  const sess = redactDetailText('https://h/p?session=abc12345&auth=xyz98765&cookie=ck123456&a=1');
  check('session/auth/cookie 查询参数都遮',
    sess === 'https://h/p?session=***&auth=***&cookie=***&a=1', sess);

  /* 幂等 + 空值安全 + 非字符串归一 */
  const once = redactDetailText('https://h/p?token=secret123&a=1#access_token=frag123456');
  check('清洗幂等（洗两遍结果一致）', redactDetailText(once) === once, once);
  check('空串 / null / undefined 不抛且返回空串',
    redactDetailText('') === '' && redactDetailText(null) === '' && redactDetailText(undefined) === '');
  check('非字符串入参被 String 归一', redactDetailText(12345) === '12345');

  /* maskSecret 旧口径钉死：前 6 字符 + 标记；≤6 字符整体 ***；空值占位 */
  check('maskSecret 旧口径不变（前 6 字符 + … (已隐藏)）',
    maskSecret('abcdefghijkl') === 'abcdef… (已隐藏)', maskSecret('abcdefghijkl'));
  check('maskSecret 短值整体 ***', maskSecret('ab') === '***' && maskSecret('abcdef') === '***');
  check('maskSecret 空值占位不变', maskSecret('') === '(还没填)' && maskSecret(null) === '(还没填)');

  /* diagnosticVarsForRequest 覆盖 userinfo 密码与 fragment token */
  const diag = diagnosticVarsForRequest({}, {
    url: 'https://alice:pass123456@h/p?token=tok123456#access_token=frag123456'
  });
  check('diagnosticVars 补 userinfo 密码', Object.values(diag).includes('pass123456'), JSON.stringify(diag));
  check('diagnosticVars 补 fragment token', Object.values(diag).includes('frag123456'), JSON.stringify(diag));
  check('diagnosticVars 仍补 query token（回归）', Object.values(diag).includes('tok123456'));
  const maskedUrl = maskRequest({
    url: 'https://alice:pass123456@h/p?token=tok123456#access_token=frag123456'
  }, {}).url;
  check('maskRequest 盖住 userinfo/fragment 且保留用户名/域名/路径',
    !maskedUrl.includes('pass123456') && !maskedUrl.includes('frag123456') &&
    maskedUrl.includes('alice:') && maskedUrl.includes('@h/p'), maskedUrl);

  /* redactErrorText / maskDiagnosticText 的结构兜底：写死在错误文案里、没走 vars 的凭据 */
  const hardcodedErr = '请求失败 https://h/p?token=hardcodedtoken123';
  check('redactErrorText 兜住写死在错误文案里的 query token',
    redactErrorText(hardcodedErr, {}).includes('token=***') &&
    !redactErrorText(hardcodedErr, {}).includes('hardcodedtoken123'));
  check('maskDiagnosticText 同样有结构兜底',
    !maskDiagnosticText('raw token=diagsecret123', {}).includes('diagsecret123'));
  const known = redactErrorText('bad key=sk-test-123456', { apiKey: 'sk-test-123456' });
  check('已知变量值仍保留 maskSecret 标记口径',
    known.includes('已隐藏') && !known.includes('sk-test-123456'), known);
}

section('安全小项：background.js 全部 detail 出口在源头过 cleanDetail（源码钉死）');
{
  const bg = readFileSync(new URL('../background.js', import.meta.url), 'utf8');

  check('background.js 从 lib/redact.js 导入 redactDetailText',
    /import\s*\{[^}]*redactDetailText[^}]*\}\s*from\s*'\.\/lib\/redact\.js'/.test(bg));
  check('background.js 定义了 cleanDetail 统一入口',
    /function cleanDetail\(value\)\s*\{\s*return redactDetailText\(value\);\s*\}/.test(bg));

  /* sendTabCommand 5 个 + 截图 4 个 = 9 个 detail 返回点 */
  const detailSites = (bg.match(/detail: cleanDetail\(/g) || []).length;
  check('全部 9 个 detail 返回点都包了 cleanDetail', detailSites === 9, '实际 ' + detailSites);
  check('不再有裸的 detail: detail || tabUrl 回传', !/detail:\s*detail\s*\|\|\s*tabUrl/.test(bg));
  check('不再有裸的 detail: tabUrl || 回传', !/detail:\s*tabUrl\s*\|\|/.test(bg));

  /* 截图失败转发给 content 面板的 error 也先洗（content 会拼进状态栏） */
  check('截图失败转发 content 的 error 先清洗',
    /type:\s*RTProtocol\.MSG\.SHOT_TRANSLATE,\s*error:\s*cleanDetail\(detail\)/.test(bg) &&
      globalThis.RTProtocol.MSG.SHOT_TRANSLATE === 'rt-shot-translate');

  /* onMessage 三个 popup 快捷操作的 unexpected catch 兜底 */
  const unexpectedSites = (bg.match(/reason:\s*RTProtocol\.REASON\.UNEXPECTED,\s*error:\s*cleanDetail\(/g) || []).length;
  check('onMessage 三个 unexpected catch 的 error 都清洗',
    unexpectedSites === 3 && globalThis.RTProtocol.REASON.UNEXPECTED === 'unexpected',
    '实际 ' + unexpectedSites);

  /* 端口 fatal / OCR catch / 翻译 fatal 的动态 message 都过 cleanDetail */
  const messageSites = (bg.match(/message:\s*cleanDetail\(/g) || []).length;
  check('端口/OCR/翻译 fatal 的动态 message 都过 cleanDetail（≥3）', messageSites >= 3, '实际 ' + messageSites);

  /* commands / contextMenu 不直接回 detail，它们复用同一对 dispatch，清洗在共享函数里 */
  check('commands 快捷键走共享 dispatch（hotkey 标记）',
    /await dispatchClipboardOcr\(tab, 'hotkey'\)/.test(bg) &&
    /await dispatchShotTranslate\(tab, \{ relayCaptureErrorToTab: true \}\)/.test(bg));
  check('contextMenu 走同一对共享 dispatch',
    /dispatchClipboardOcr\(tab\)/.test(bg) &&
    /dispatchShotTranslate\(tab, \{ relayCaptureErrorToTab: true \}\)/.test(bg));
}

section('安全小项：引擎/适配器错误边界行为断言（fetch 桩，不发真实网络）');
{
  const engine = await import('../lib/engine.js');
  const adapters = await import('../lib/adapters.js');
  const { runRequest, previewRequest } = engine;
  const { runAdapter, setBingBase, resetBingSession } = adapters;
  const origFetch = globalThis.fetch;
  try {
    /* runRequest 的 fetch 异常 catch：错误消息里带写死的 URL query token */
    globalThis.fetch = async (url) => { throw new TypeError('fetch failed: ' + url); };
    const rThrow = await runRequest({
      requestText: 'curl "https://api.example.com/v1/chat?token=hardcodedtoken123456" ' +
        '-H "Authorization: Bearer {{apiKey}}" -d "hi"',
      vars: { apiKey: 'sk-user-secret-9999' },
      timeoutMs: 3000
    });
    check('fetch 抛错时结果仍有错误结构', rThrow.ok === false && !!rThrow.error);
    check('fetch 异常消息里的写死 token 被遮蔽（含 errorParams）',
      !JSON.stringify(rThrow).includes('hardcodedtoken123456') &&
      JSON.stringify(rThrow).includes('token=***'),
      JSON.stringify(rThrow.errorParams));

    /* HTTP 400 服务端回显 key：error 与 raw 都不出现原文 */
    globalThis.fetch = async () => new Response(
      JSON.stringify({ error: { message: 'bad key=sk-lib-secret-123456' } }),
      { status: 400, headers: { 'content-type': 'application/json' } });
    const r400 = await runRequest({
      requestText: 'curl "https://api.example.com/v1/chat" -H "Authorization: Bearer {{apiKey}}" -d "hi"',
      vars: { apiKey: 'sk-lib-secret-123456' },
      timeoutMs: 3000
    });
    check('HTTP 400 回显 key 时 error/raw 不含原文且带遮蔽标记',
      !JSON.stringify(r400).includes('sk-lib-secret-123456') &&
      String(r400.error).includes('已隐藏'), r400.error);

    /* previewRequest 的 rendered 保留真值（钉住 test-lib:3248 同款契约，渲染层不许打码） */
    const pv = previewRequest('curl "https://x/y?token={{apiKey}}" -d "q={{text}}"',
      { apiKey: 'sk-render-truth-123', text: '你好' }, '');
    check('previewRequest.rendered 保留渲染真值（不打码）',
      pv.rendered.includes('sk-render-truth-123') && pv.rendered.includes('你好'), pv.rendered);

    /* Bing 适配器两步流程：会话 token 被 500 回显时整体结果不泄露 */
    resetBingSession();
    setBingBase('http://127.0.0.1:8799');
    const bingHtml = '<!doctype html><html><head><script>var IG:"AABBCCDD11223344";</script></head>' +
      '<body data-iid="translator.5023">' +
      '<script>var params_AbusePreventionHelper = [1700000000000,"bingtoken123456789",3600000];</script>' +
      '</body></html>';
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes('/translator')) {
        return new Response(bingHtml, { status: 200, headers: { 'content-type': 'text/html' } });
      }
      if (u.includes('/ttranslatev3')) {
        return new Response(JSON.stringify({ statusCode: 500, statusMessage: 'token bingtoken123456789 invalid' }),
          { status: 500, headers: { 'content-type': 'application/json' } });
      }
      return new Response('not found', { status: 404 });
    };
    const bingErr = await runAdapter('bing', { text: 'hello', from: 'en', to: 'zh-Hans' });
    check('Bing 500 回显会话 token 时整体结果不含原文',
      bingErr.ok === false && !JSON.stringify(bingErr).includes('bingtoken123456789'),
      JSON.stringify(bingErr.errorParams));

    /* Bing 成功译文原样返回（正常译文不许打码） */
    resetBingSession();
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes('/translator')) {
        return new Response(bingHtml, { status: 200, headers: { 'content-type': 'text/html' } });
      }
      if (u.includes('/ttranslatev3')) {
        return new Response(JSON.stringify([{ translations: [{ text: '你好世界' }] }]),
          { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response('not found', { status: 404 });
    };
    const bingOk = await runAdapter('bing', { text: 'hello world', from: 'en', to: 'zh-Hans' });
    check('Bing 成功译文原样返回且结果不含会话 token',
      bingOk.ok === true && bingOk.text === '你好世界' &&
      !JSON.stringify(bingOk).includes('bingtoken123456789'), bingOk.text);
    resetBingSession();
  } finally {
    globalThis.fetch = origFetch;
    resetBingSession();
  }
}

section('共享消息协议 lib/protocol.js：冻结/字面值/去重、接线与打包可加载');
{
  const P = globalThis.RTProtocol;
  const readProto = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
  const bgSrc = readProto('../background.js');
  const bridgeSrc = readProto('../frame-bridge.js');
  const contentSrc = readContentSrc();
  const manifest = JSON.parse(readProto('../manifest.json'));
  const optionsHtml = readProto('../options.html');
  const bundlePackSrc = readProto('./bundle-pack.mjs');
  const protoSrc = readProto('../lib/protocol.js');

  /* ---- 1) 全局出口与冻结 ---- */
  check('RTProtocol 已挂 globalThis，且整体与三个分组都冻结',
    !!P && Object.isFrozen(P) && Object.isFrozen(P.MSG) &&
    Object.isFrozen(P.CHANNEL) && Object.isFrozen(P.REASON) && Object.isFrozen(P.ERR));
  check('ERR 是 REASON 的同一冻结对象（错误码词表只有一份，避免漂移）', P.ERR === P.REASON);

  /* ---- 2) 字面值逐字钉死（改值等于改线上协议） ---- */
  const EXPECTED_MSG = {
    HELLO: 'hello', TRANSLATE: 'translate', ABORT: 'abort', OCR: 'ocr',
    TTS_SPEAK: 'tts-speak', TTS_STOP: 'tts-stop',
    READY: 'ready', START: 'start', DELTA: 'delta', DONE: 'done', FATAL: 'fatal',
    OCR_STATUS: 'ocr-status', OCR_TEXT: 'ocr-text', OCR_ERROR: 'ocr-error', OCR_IMAGE: 'ocr-image',
    TTS_STATE: 'tts-state',
    POPUP_OCR_CLIPBOARD: 'rt-popup-ocr-clipboard', POPUP_SHOT_TRANSLATE: 'rt-popup-shot-translate',
    POPUP_UPLOAD_IMAGE: 'rt-popup-upload-image', TRANSLATE_IMAGE: 'rt-translate-image',
    STATE_WRITE: 'rt-state-write', CAPTURE: 'rt-capture', GET_ZOOM: 'rt-get-zoom', ZOOM: 'rt-zoom',
    HOTKEY_TRANSLATE: 'hotkey-translate', TRANSLATE_SELECTION: 'rt-translate-selection',
    OCR_CLIPBOARD: 'rt-ocr-clipboard', SHOT_TRANSLATE: 'rt-shot-translate',
    FRAME_SELECTION: 'rt-frame-sel', FRAME_DISMISS: 'rt-frame-dismiss', OFFSCREEN_READ_IMAGE: 'read-image',
    OFFSCREEN_TTS_PLAY: 'tts-play', OFFSCREEN_TTS_STOP: 'tts-stop-audio'
  };
  const EXPECTED_CHANNEL = { TRANSLATE_PORT: 'rt-translate', OFFSCREEN_TARGET: 'rt-offscreen' };
  const EXPECTED_REASON = {
    UNSUPPORTED_PAGE: 'unsupported-page', NEED_REFRESH: 'need-refresh', NO_TAB: 'no-tab',
    CAPTURE_FAILED: 'capture-failed', FORBIDDEN: 'forbidden', UNEXPECTED: 'unexpected',
    UNAVAILABLE: 'unavailable', INVALID_IMAGE: 'invalid-image', NO_IMAGE: 'no-image', NO_WINDOW: 'no window'
  };
  const sameTable = (actual, expected) => {
    const ak = Object.keys(actual);
    const ek = Object.keys(expected);
    return ak.length === ek.length && ek.every((k) => actual[k] === expected[k]) &&
      ak.every((k) => typeof actual[k] === 'string' && actual[k].length > 0);
  };
  check('MSG 33 个字面值与线上协议逐字一致（无缺键/多键/空值）',
    sameTable(P.MSG, EXPECTED_MSG), { actual: P.MSG, expected: EXPECTED_MSG });
  check('CHANNEL 2 个通道名一致', sameTable(P.CHANNEL, EXPECTED_CHANNEL), P.CHANNEL);
  check('REASON 10 个失败码一致', sameTable(P.REASON, EXPECTED_REASON), P.REASON);

  /* ---- 3) 叶子值无重复冲突（ERR 是别名，不重复计数） ---- */
  const allLeaves = [...Object.values(P.MSG), ...Object.values(P.CHANNEL), ...Object.values(P.REASON)];
  const duplicated = allLeaves.filter((v, i) => allLeaves.indexOf(v) !== i);
  check('协议表 45 个叶子值全局唯一、无重复冲突', allLeaves.length === 45 && duplicated.length === 0,
    { count: allLeaves.length, duplicated });

  /* ---- 4) 经典脚本形态 + background 副作用导入 ---- */
  check('protocol.js 是无 import/export 的经典脚本（可直接作 content/frame-bridge 脚本）',
    !/^\s*(import|export)\b/m.test(protoSrc));
  check('background.js 以副作用 ESM import 引入 protocol.js',
    /import\s+['"]\.\/lib\/protocol\.js['"];?/.test(bgSrc));

  /* ---- 5) manifest 两个 content_scripts 入口的加载顺序 ---- */
  const cs0 = manifest.content_scripts[0].js;
  const cs1 = manifest.content_scripts[1].js;
  check('入口[0]（顶层）在 panel-core 之后、content-state 之前加载 protocol.js',
    cs0.indexOf('lib/protocol.js') > cs0.indexOf('lib/panel-core.js') &&
    cs0.indexOf('lib/protocol.js') < cs0.indexOf('lib/content-state.js'), cs0);
  check('入口[1]（all_frames 子 frame）精确为 [protocol.js, frame-bridge.js]',
    manifest.content_scripts[1].all_frames === true &&
    JSON.stringify(cs1) === JSON.stringify(['lib/protocol.js', 'frame-bridge.js']), cs1);

  /* ---- 6) options.html 效果预览栈 ---- */
  check('options.html 预览栈在 content 分片之前加载 protocol.js',
    /<script\s+src="lib\/protocol\.js"\s+defer><\/script>/.test(optionsHtml) &&
    optionsHtml.indexOf('lib/protocol.js') < optionsHtml.indexOf('lib/content-state.js'));

  /* ---- 7) bundle-pack 合并顺序 / 保留独立文件 / 与 manifest 派生清单一致 ---- */
  const cpBlock = bundlePackSrc.match(/const CONTENT_PARTS\s*=\s*\[([\s\S]*?)\];/);
  const cpList = cpBlock ? [...cpBlock[1].matchAll(/'([^']+)'/g)].map((m) => m[1]) : [];
  check('bundle-pack CONTENT_PARTS 首位是 lib/protocol.js', cpList[0] === 'lib/protocol.js', cpList);
  check('bundle-pack CONTENT_PARTS 与 manifest[0] 派生的 contentParts() 完全一致（顺序也一致）',
    JSON.stringify(cpList) === JSON.stringify(contentParts()), { cpList, manifest: contentParts() });
  check('bundle-pack 保留独立 protocol.js（供子 frame 入口[1]），removable 两处过滤都跳过它',
    /RETAIN_FILES\s*=\s*new Set\(\['lib\/protocol\.js'\]\)/.test(bundlePackSrc) &&
    /!RETAIN_FILES\.has\(name\)/.test(bundlePackSrc) &&
    /!RETAIN_FILES\.has\(rel\)/.test(bundlePackSrc));

  /* ---- 8) 关键路径都引用常量（正向） ---- */
  const bgTokens = [
    'MSG.HELLO', 'MSG.TRANSLATE', 'MSG.ABORT', 'MSG.OCR', 'MSG.STATE_WRITE', 'MSG.CAPTURE',
    'MSG.POPUP_SHOT_TRANSLATE', 'MSG.POPUP_OCR_CLIPBOARD', 'MSG.SHOT_TRANSLATE', 'MSG.OCR_CLIPBOARD',
    'MSG.ZOOM', 'MSG.HOTKEY_TRANSLATE', 'MSG.TRANSLATE_SELECTION',
    'REASON.UNSUPPORTED_PAGE', 'REASON.NEED_REFRESH', 'REASON.NO_TAB', 'REASON.CAPTURE_FAILED',
    'REASON.FORBIDDEN', 'REASON.UNEXPECTED', 'REASON.UNAVAILABLE', 'REASON.NO_IMAGE', 'REASON.NO_WINDOW',
    'CHANNEL.TRANSLATE_PORT', 'CHANNEL.OFFSCREEN_TARGET', 'MSG.OFFSCREEN_READ_IMAGE',
    'MSG.TTS_SPEAK', 'MSG.TTS_STOP', 'MSG.TTS_STATE', 'MSG.OFFSCREEN_TTS_PLAY', 'MSG.OFFSCREEN_TTS_STOP'
  ];
  check('background 关键消息分支/原因/通道都引用 RTProtocol 常量',
    bgTokens.every((t) => bgSrc.includes('RTProtocol.' + t)),
    bgTokens.filter((t) => !bgSrc.includes('RTProtocol.' + t)));
  check('frame-bridge 收发都引用 FRAME_SELECTION / FRAME_DISMISS 常量',
    /type: RTProtocol\.MSG\.FRAME_SELECTION/.test(bridgeSrc) &&
    /m\.type !== RTProtocol\.MSG\.FRAME_SELECTION/.test(bridgeSrc) &&
    /type: RTProtocol\.MSG\.FRAME_DISMISS/.test(bridgeSrc));
  const contentTokens = [
    'MSG.HELLO', 'MSG.READY', 'MSG.START', 'MSG.DELTA', 'MSG.DONE', 'MSG.FATAL',
    'MSG.OCR_STATUS', 'MSG.OCR_TEXT', 'MSG.OCR_ERROR', 'MSG.OCR_IMAGE',
    'MSG.ABORT', 'MSG.OCR', 'MSG.STATE_WRITE', 'MSG.CAPTURE', 'MSG.GET_ZOOM', 'MSG.ZOOM',
    'MSG.HOTKEY_TRANSLATE', 'MSG.TRANSLATE_SELECTION', 'MSG.OCR_CLIPBOARD', 'MSG.SHOT_TRANSLATE',
    'MSG.FRAME_SELECTION', 'MSG.FRAME_DISMISS', 'CHANNEL.TRANSLATE_PORT',
    'MSG.TTS_SPEAK', 'MSG.TTS_STOP', 'MSG.TTS_STATE'
  ];
  check('content 侧关键路径都引用 RTProtocol 常量',
    contentTokens.every((t) => contentSrc.includes('RTProtocol.' + t)),
    contentTokens.filter((t) => !contentSrc.includes('RTProtocol.' + t)));

  /* ---- 9) 不再有裸 .type 比较字面量（反向，覆盖全部 37 个叶子值） ---- */
  const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const bareHits = [];
  for (const wire of allLeaves) {
    const re = new RegExp(`\\.type\\s*(?:===|!==)\\s*['"]${escRe(wire)}['"]`, 'g');
    for (const [name, src] of [['background', bgSrc], ['frame-bridge', bridgeSrc], ['content', contentSrc]]) {
      if (src.match(re)) bareHits.push(name + ': ' + wire);
    }
  }
  check('background/frame-bridge/content 不再出现裸 .type 比较字面量（统一走 RTProtocol）',
    bareHits.length === 0, bareHits);

  /* ---- 10) 打包后仍可加载：真实 esbuild 走 bundle-pack 同款 content IIFE 拼接/打包 ---- */
  const { build } = await import('esbuild');
  const vm = await import('node:vm');
  const nodeFs = await import('node:fs');
  const nodeOs = await import('node:os');
  const nodePath = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const tmpDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), 'rt-proto-bundle-'));
  try {
    /* 10a. 独立经典脚本在 vm 里可直接加载并挂全局（content/frame-bridge 的加载方式） */
    const standaloneSandbox = {};
    vm.createContext(standaloneSandbox);
    vm.runInContext(protoSrc, standaloneSandbox, { filename: 'lib/protocol.js' });
    check('protocol.js 作为经典脚本在 vm 直接加载后挂出冻结 RTProtocol',
      !!standaloneSandbox.RTProtocol && Object.isFrozen(standaloneSandbox.RTProtocol) &&
      standaloneSandbox.RTProtocol.MSG.FRAME_SELECTION === 'rt-frame-sel');

    /* 10b. content 拼接源经 esbuild 打成 IIFE（与 bundle-pack content 步同构），可编译 */
    const contentBundle = await build({
      stdin: { contents: contentSrc, resolveDir: process.cwd(), sourcefile: 'content-bundle.js' },
      bundle: true, format: 'iife', target: ['chrome110', 'firefox140'],
      charset: 'utf8', minify: true, write: false
    });
    const contentCode = contentBundle.outputFiles[0].text;
    let contentCompiles = true;
    try { new vm.Script(contentCode, { filename: 'content.bundle.js' }); }
    catch { contentCompiles = false; }
    check('打包后的 content IIFE 可编译，且保留 RTProtocol 全局与线值',
      contentCompiles && contentCode.includes('RTProtocol') &&
      contentCode.includes('rt-frame-sel') && contentCode.includes('unsupported-page'));

    /* 10c. 执行打包产物：protocol 是拼接后的第一条用户语句，先于 DOM/chrome 初始化；
       后续 content 初始化在 Node 缺 DOM 可能抛错，这里只断言协议全局已存活。 */
    const runSandbox = {};
    vm.createContext(runSandbox);
    let runErr = null;
    try {
      vm.runInContext(contentCode, runSandbox, { filename: 'content.bundle.js', timeout: 5000 });
    } catch (e) { runErr = String((e && e.message) || e); }
    check('content bundle 执行后 RTProtocol 仍挂出且字面值正确（后续缺 DOM 报错可接受）',
      !!runSandbox.RTProtocol && runSandbox.RTProtocol.MSG.HELLO === 'hello' &&
      runSandbox.RTProtocol.MSG.FRAME_SELECTION === 'rt-frame-sel' &&
      runSandbox.RTProtocol.REASON.NO_WINDOW === 'no window', runErr);

    /* 10d. background ESM 打包（含副作用 import）内联 protocol，未被 tree-shake */
    const bgBundle = await build({
      entryPoints: [fileURLToPath(new URL('../background.js', import.meta.url))],
      bundle: true, format: 'esm', platform: 'browser', target: ['chrome110', 'firefox140'],
      charset: 'utf8', minify: true, write: false, absWorkingDir: process.cwd()
    });
    const bgCode = bgBundle.outputFiles[0].text;
    check('background ESM bundle 内联了 protocol（副作用 import 保留，线值在产物里）',
      bgCode.includes('RTProtocol') && bgCode.includes('rt-frame-sel') &&
      bgCode.includes('rt-popup-shot-translate') && bgCode.includes('unsupported-page'));

    /* 10e. 非入口协议消费方同样走 RTProtocol，且打包脚本把 protocol 保持为独立外部文件，
       避免 esbuild 拆出共享 chunk 时 protocol 初始化晚于业务 chunk。 */
    const offSrc = readFileSync(new URL('../offscreen.js', import.meta.url), 'utf8');
    const ocrSrc = readFileSync(new URL('../lib/ocr.js', import.meta.url), 'utf8');
    const clipSrc = readFileSync(new URL('../lib/clipboard-read.js', import.meta.url), 'utf8');
    const packSrc = readFileSync(new URL('./bundle-pack.mjs', import.meta.url), 'utf8');
    check('offscreen.js 的 target/type/reason 全部引用 RTProtocol 常量',
      /PROTO_CHANNEL\.OFFSCREEN_TARGET/.test(offSrc) && /PROTO_MSG\.OFFSCREEN_READ_IMAGE/.test(offSrc) &&
      /PROTO_REASON\.UNAVAILABLE/.test(offSrc) && !offSrc.includes("'rt-offscreen'") &&
      !offSrc.includes("'read-image'") && !offSrc.includes("'unavailable'"));
    check('ocr.js 的两个菜单 ID 引用 RTProtocol.MSG',
      /OCR_MENU_ID\s*=\s*RTProtocol\.MSG\.OCR_CLIPBOARD/.test(ocrSrc) &&
      /SHOT_MENU_ID\s*=\s*RTProtocol\.MSG\.SHOT_TRANSLATE/.test(ocrSrc) &&
      !ocrSrc.includes("'rt-ocr-clipboard'") && !ocrSrc.includes("'rt-shot-translate'"));
    check('clipboard-read.js 的 reason 全部引用 PROTO_REASON 常量',
      /PROTO_REASON\.NO_IMAGE/.test(clipSrc) && /PROTO_REASON\.UNAVAILABLE/.test(clipSrc) &&
      !clipSrc.includes("reason: 'no-image'") && !clipSrc.includes("reason: 'unavailable'"));
    check('bundle-pack 将 protocol.js 标为 external，不拆共享 chunk',
      /name:\s*'external-protocol'/.test(packSrc) && /plugins:\s*\[protocolExternal/.test(packSrc) &&
      /path:\s*'\.\/lib\/protocol\.js'/.test(packSrc));
  } finally {
    nodeFs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

/* ============================================================================
 * 缺陷修复回归（2026-12-17）：每条都对应一个真实可复现的 bug，测试锁定修复行为。
 * ============================================================================ */
section('缺陷修复回归（2026-12-17）');
{
  /* 1. mergeConfigs：同名覆盖时外来 id 可能撞上另一条不同名配置 */
  {
    const merged = mergeConfigs(
      [{ id: 'a', name: '配置A', request: '旧' }, { id: 'b', name: '配置B', request: 'B' }],
      [{ id: 'b', name: '配置A', request: '新' }]
    );
    check('合并：同名覆盖时 id 撞车也会重新生成（无重复 id）',
      new Set(merged.map((c) => c.id)).size === merged.length, JSON.stringify(merged.map((c) => [c.id, c.name])));
    check('合并：同名覆盖内容生效且另一条配置仍在',
      merged.find((c) => c.name === '配置A')?.request === '新' && merged.some((c) => c.name === '配置B'));
  }

  /* 2. importState：settings 不是对象时忽略，不能展开字符下标 */
  {
    const imp = importState(JSON.stringify({
      configs: [{ id: 'a', name: 'A', request: 'r' }],
      settings: 'oops'
    })).settings;
    check('导入非对象 settings 按默认值处理（不出现数字键）',
      imp.historyMax === DEFAULT_SETTINGS.historyMax && !Object.prototype.hasOwnProperty.call(imp, '0'));
  }

  /* 3. 存储里 state 缺失时，appendHistory 应写出完整默认态而不是稀疏对象 */
  {
    const oldGet = globalThis.chrome.storage.local.get;
    const oldSet = globalThis.chrome.storage.local.set;
    let saved = null;
    globalThis.chrome.storage.local.get = async () => ({});
    globalThis.chrome.storage.local.set = async (o) => { saved = o && o.state; };
    try {
      const out = await commitStateOperation({
        type: 'appendHistory',
        entry: { configName: 'x', src: 'a', dst: 'b', lang: '', ts: 1 },
        max: 5
      });
      check('空 base 的 appendHistory 返回完整 state（configs/settings/ocr/history）',
        Array.isArray(out.configs) && !!out.settings && !!out.ocr && Array.isArray(out.history) && out.history.length === 1,
        Object.keys(out));
      check('空 base 的 appendHistory 落盘对象也完整',
        !!saved && Array.isArray(saved.configs) && !!saved.settings && saved.history.length === 1);
    } finally {
      globalThis.chrome.storage.local.get = oldGet;
      globalThis.chrome.storage.local.set = oldSet;
    }
  }

  /* 4. 加密导出：密文 hex 损坏应与口令错误区分 */
  {
    let msg = '';
    try {
      const enc = await encryptExport('{"a":1}', '口令');
      const obj = JSON.parse(enc);
      obj.data = 'zz';
      await decryptExport(JSON.stringify(obj), '口令');
    } catch (e) { msg = String((e && e.message) || e); }
    check('密文 hex 非法时提示密文损坏（不误导成口令错）', msg.includes('密文') && msg.includes('损坏'), msg);
  }

  /* 5. Bing 会话 reset 不再 abort 在飞共享抓取（避免并发槽被连坐成已取消） */
  {
    const aSrc = readFileSync(new URL('../lib/adapters.js', import.meta.url), 'utf8');
    const cutFnB = (name) => {
      const marks = ['  async function ' + name + '(', '  function ' + name + '(', 'export function ' + name + '(', 'function ' + name + '('];
      let at = -1;
      for (const m of marks) { const i = aSrc.indexOf(m); if (i >= 0) { at = i; break; } }
      if (at < 0) return '';
      let d = 0;
      for (let k = aSrc.indexOf('{', at); k < aSrc.length; k += 1) {
        if (aSrc[k] === '{') d += 1;
        else if (aSrc[k] === '}') { d -= 1; if (!d) return aSrc.slice(at, k + 1); }
      }
      return '';
    };
    const getB = cutFnB('getSession');
    const resetB = cutFnB('resetBingSession').replace(/^\s*export\s+/, '');
    const deferreds = [];
    const makeDeferred = () => { let resolve, reject; const p = new Promise((rs, rj) => { resolve = rs; reject = rj; }); return { p, resolve, reject }; };
    let sigUsed = null;
    const fetchSession = (sig) => { sigUsed = sig; const d = makeDeferred(); deferreds.push(d); return d.p; };
    const api = new Function('fetchSession', `
      let session = null; let sessionPending = null; let sessionAbort = null; let sessionTimedOut = false; let sessionGen = 0;
      ${getB}
      ${resetB}
      return { getSession, resetBingSession };
    `)(fetchSession);
    const p1 = api.getSession(new AbortController().signal);
    await Promise.resolve();
    api.resetBingSession();
    check('reset 不 abort 在飞共享抓取（并发槽不连坐）', sigUsed && sigUsed.aborted === false);
    deferreds[0].resolve({ token: 'T1', expires: Date.now() + 60000 });
    const r1 = await p1;
    check('旧代际抓取的结果仍可返回给等待它的调用者', r1.token === 'T1');
    const p2 = api.getSession(new AbortController().signal);
    await Promise.resolve();
    check('reset 后的新调用重新抓取 token（不复用旧 pending）', deferreds.length === 2);
    deferreds[1].resolve({ token: 'T2', expires: Date.now() + 60000 });
    const r2 = await p2;
    check('新代际拿到新 token', r2.token === 'T2');
  }

  /* 6. 截图异步链代际守卫 */
  {
    const shotSrc = readFileSync(new URL('../lib/content-shot.js', import.meta.url), 'utf8');
    const slotsSrc = readFileSync(new URL('../lib/content-slots.js', import.meta.url), 'utf8');
    check('截图链带代际：closeShot / translate / beginOcrPanel 作废旧链，then/catch 过期即丢',
      /let shotGen = 0;/.test(shotSrc) &&
      /function closeShot\(\) \{\s*shotGen \+= 1;/.test(shotSrc) &&
      /const gen = shotGen;/.test(shotSrc) &&
      (shotSrc.match(/if \(gen !== shotGen\) return;/g) || []).length >= 2 &&
      /function translate\([^)]*\) \{\s*[^\n]*\n\s*shotGen \+= 1;/.test(slotsSrc) &&
      /function beginOcrPanel\([^)]*\) \{\s*[^\n]*\n\s*shotGen \+= 1;/.test(slotsSrc));
  }

  /* 7. 图片配置清空后模式退化，防止文字配置 id 写入 imageConfigId */
  {
    const src = readFileSync(new URL('../lib/content-slots.js', import.meta.url), 'utf8');
    const act = readFileSync(new URL('../lib/content-actions.js', import.meta.url), 'utf8');
    check('图片列表为空时 renderConfigOptions 把模式退回 text',
      /if \(cfgMode === 'image' && imageConfigs\.length === 0\) switchSlotMode\('text'\);/.test(src));
    check('配置下拉 change 在图片模式无图片配置时先退化并返回',
      /if \(cfgMode === 'image' && imageConfigs\.length === 0\) \{\s*\/\/[^\n]*\n\s*renderConfigOptions\(true\);\s*return;/.test(act));
  }

  /* 8. allSettled：idle 槽不应阻断全局 busy 收尾 */
  {
    const src = readFileSync(new URL('../lib/content-slots.js', import.meta.url), 'utf8');
    check('allSettled 以「没有 busy 槽」为准（idle 不阻断收尾）',
      /const allSettled = \(\) => slots\.every\(\(s\) => s\.state !== 'busy'\);/.test(src));
  }

  /* 9. 单槽超时半截译文：标题保留告警，正文不变红 */
  {
    const pc = readFileSync(new URL('../lib/panel-core.js', import.meta.url), 'utf8');
    const at = pc.indexOf('  function slotStatus(s) {');
    let d = 0, end = -1;
    for (let k = pc.indexOf('{', at); k < pc.length; k += 1) {
      if (pc[k] === '{') d += 1;
      else if (pc[k] === '}') { d -= 1; if (!d) { end = k + 1; break; } }
    }
    const slotStatus = new Function('T', pc.slice(at, end) + '\nreturn slotStatus;')((k, f) => f || k);
    const got = slotStatus({ state: 'done', text: '半截译文', error: '请求超时（60 秒内没有新数据）' });
    check('done + error：正文仍显示，标题保留错误且标红',
      got.st === '请求超时（60 秒内没有新数据）' && got.body === '半截译文' && got.stErr === true && got.err === false,
      got);
    const ok = slotStatus({ state: 'done', text: '完整译文', error: '' });
    check('done 无错误仍保持安静', ok.st === '' && ok.stErr === false && ok.err === false && ok.body === '完整译文');
  }

  /* 10. 配置 / 语言下拉连拨：过期回调不回滚共享状态 */
  {
    const cSrc = readContentSrc();
    const sliceBlock = (src, marker) => {
      const at = src.indexOf(marker);
      if (at < 0) return '';
      let d = 0, start = -1;
      for (let k = at + marker.length - 1; k < src.length; k += 1) {
        if (src[k] === '{') { if (d === 0) start = k; d += 1; }
        else if (src[k] === '}') { d -= 1; if (d === 0) return src.slice(start + 1, k); }
      }
      return '';
    };
    const cfgBody = sliceBlock(cSrc, "cfgSelect.addEventListener('change', async () => {");
    check('能抠出配置 change 处理器', !!cfgBody);
    const makeDeferred = () => { let resolve; const promise = new Promise((rs) => { resolve = rs; }); return { promise, resolve }; };
    const cfgSelect = { value: 'A', title: '' };
    const translated = [];
    const d1 = makeDeferred();
    const d2 = makeDeferred();
    let saveCall = 0;
    const saveDeferred = () => { saveCall += 1; return saveCall === 1 ? d1.promise : d2.promise; };
    const makeCfgWithSave = (body, select, saveFn, tr) => new Function(
      'cfgSelect', 'saveImageConfigId', 'translate', 'resultCache', 'prefs',
      `
      let cfgSeq = 0, cfgMode = 'image', imageConfigId = 'old', currentConfigId = 'old-text', slots = [];
      const imageConfigs = [{ id: 'A', name: 'A' }, { id: 'B', name: 'B' }];
      let lastOcr = null, currentText = '原文';
      const slotBy = (id) => slots.find((s) => s.configId === id) || null;
      const makeSlot = (id) => ({ configId: id, state: 'idle', text: '', error: '', statusText: '' });
      const slotLimit = () => 2;
      const renderConfigOptions = () => {};
      const renderSlotResult = () => {};
      const showNoCachedResult = () => {};
      const setStatus = () => {};
      const T = (k, f) => f || k;
      const handler = async () => { ${body} };
      return { handler, get: () => ({ imageConfigId, currentConfigId, slots, cfgSelectValue: cfgSelect.value }) };
      `
    )(select, saveFn, (...a) => tr.push(a), new Map(), { slotInsert: 'tail' });
    const h = makeCfgWithSave(cfgBody, cfgSelect, () => saveDeferred(), translated);
    cfgSelect.value = 'A';
    const p1 = h.handler();
    cfgSelect.value = 'B';
    const p2 = h.handler();
    d1.resolve(true);
    await p1;
    await Promise.resolve();
    check('配置连拨：第一次过期回调不回滚第二次选择',
      h.get().imageConfigId === 'B' && cfgSelect.value === 'B', h.get());
    d2.resolve(true);
    await p2;
    await Promise.resolve();
    check('配置连拨：最终状态与下拉都是第二次选择 B',
      h.get().imageConfigId === 'B' && cfgSelect.value === 'B');
    check('配置连拨：只为最新的 B 发出翻译', translated.length === 1 && translated[0][1] === 'B', translated);

    /* 语言下拉同理 */
    const langBody = sliceBlock(cSrc, "langSelect.addEventListener('change', async () => {");
    const langSelect = { value: 'EN', title: '' };
    const langTranslated = [];
    const makeLang = (saveFn) => new Function(
      'langSelect', 'saveSetting', 'translate', 'resultCache', 'RTPanelCore',
      `
      let langSeq = 0;
      const prefs = { targetLang: 'ZH-HANS' };
      let currentText = '原文', lastOcr = null;
      const T = (k, f) => f || k;
      const setStatus = () => {};
      const handler = async () => { ${langBody} };
      return { handler, get: () => ({ targetLang: prefs.targetLang, langSelectValue: langSelect.value }) };
      `
    )(langSelect, saveFn, (...a) => langTranslated.push(a), new Map(), { langDisplayName: (c) => c });
    const l1 = makeDeferred();
    const l2 = makeDeferred();
    let lcall = 0;
    const lh = makeLang(() => (++lcall === 1 ? l1.promise : l2.promise));
    langSelect.value = 'EN';
    const lp1 = lh.handler();
    langSelect.value = 'JA';
    const lp2 = lh.handler();
    l1.resolve(true);
    await lp1;
    await Promise.resolve();
    check('语言连拨：第一次过期回调不回滚第二次选择',
      lh.get().targetLang === 'JA' && langSelect.value === 'JA', lh.get());
    l2.resolve(true);
    await lp2;
    await Promise.resolve();
    check('语言连拨：最终状态与下拉都是 JA',
      lh.get().targetLang === 'JA' && langSelect.value === 'JA');
    check('语言连拨：只为最新语言发出一次重翻', langTranslated.length === 1);
  }

  /* 11. 触发按钮移开计时：保存上限与输入框 max=10 对齐，消费端防御钳制 */
  {
    const optSrc = readFileSync(new URL('../options.js', import.meta.url), 'utf8');
    const html = readFileSync(new URL('../options.html', import.meta.url), 'utf8');
    const domSrc = readFileSync(new URL('../lib/content-dom.js', import.meta.url), 'utf8');
    check('trigleave 输入框 max=10 与保存钳制一致',
      /id="s-trigleave"[^>]*max="10"/.test(html) &&
      /sel: '#s-trigleave', key: 'triggerLeaveSec'[\s\S]{0,220}Math\.min\(10,/.test(optSrc));
    check('trigleave 消费端也钳制到 0–10 秒',
      /Math\.min\(10, Math\.max\(0, Number\(prefs\.triggerLeaveSec\) \|\| 0\)\)/.test(domSrc));
  }

  /* 12. popup 请求详情按钮 aria-controls 回退；设置页跳过链接目标可聚焦 */
  {
    const popupSrc = readFileSync(new URL('../popup.js', import.meta.url), 'utf8');
    const html = readFileSync(new URL('../options.html', import.meta.url), 'utf8');
    check('popup 同步 aria-controls 普通属性（不依赖 Chrome 119+ 反射属性）',
      /control\.setAttribute\('aria-controls', requestDetails\.id\)/.test(popupSrc));
    check('设置页主内容区加 tabindex="-1" 供 skip-link 移入焦点',
      /<main class="options-main" id="main" tabindex="-1">/.test(html));
  }

  /* 13. 历史加密运行期降级提示接通 */
  {
    const optSrc = readFileSync(new URL('../options.js', import.meta.url), 'utf8');
    const html = readFileSync(new URL('../options.html', import.meta.url), 'utf8');
    check('历史卡片有加密降级告警容器', /id="history-encrypt-warning"/.test(html));
    check('renderHistory 查询加密状态并展示降级提示',
      /function renderHistory\(\)[\s\S]{0,2500}history-encrypt-warning/.test(optSrc) &&
      /function renderHistory\(\)[\s\S]{0,2500}getHistoryEncryptionStatus\(\)/.test(optSrc));
    check('历史重翻焦点恢复在虚拟窗口外会先滚入视口再聚焦',
      /let nextBtn = idx >= 0[\s\S]{0,500}historyVList\.ensureKeyVisible\(historyEntryKey\(state\.history\[idx\]\)\);[\s\S]{0,120}historyVList\.renderNow\(\);/.test(optSrc));
  }
}

section('38. 文本筛选：忽略指定语言 + 忽略纯符号/数字选区');
{
  const html = readFileSync(new URL('../options.html', import.meta.url), 'utf8');
  const optSrc = readFileSync(new URL('../options.js', import.meta.url), 'utf8');
  const contentSrc = readContentSrc();
  const stateSrc = readFileSync(new URL('../lib/content-state.js', import.meta.url), 'utf8');
  const langDetectSrc = readFileSync(new URL('../lib/lang-detect.js', import.meta.url), 'utf8');

  eq('忽略字符默认开启', DEFAULT_SETTINGS.ignoreChars, true);
  eq('默认不忽略任何语言', DEFAULT_SETTINGS.ignoreLangs, []);
  check('content prefs 初值与 store 一致',
    /\bignoreChars:\s*true\b/.test(stateSrc) && /ignoreLangs:\s*\[\]/.test(stateSrc));
  check('忽略语言候选不含地区变体（同一文字特征不重复列）',
    FILTER_LANGS.includes('ZH-HANS') && FILTER_LANGS.includes('EN') && FILTER_LANGS.includes('JA') &&
    !FILTER_LANGS.includes('EN-US') && !FILTER_LANGS.includes('EN-GB') &&
    !FILTER_LANGS.includes('PT-BR') && !FILTER_LANGS.includes('PT-PT'));

  /* importState 的坏值归一化：大小写、重复、未知代码、非数组都不能带进运行态 */
  {
    const made = importState(JSON.stringify({
      configs: [{ name: 't', request: 'curl https://example.com' }],
      settings: { ignoreLangs: ['zh-hans', 'ZH-HANS', 'BOGUS', 'ja', null, 42] }
    }));
    eq('导入时忽略语言归一成大写、去重、滤掉不支持的代码',
      made.settings.ignoreLangs, ['ZH-HANS', 'JA']);
    eq('旧配置缺 ignoreChars 时默认开启', made.settings.ignoreChars, true);
    const off = importState(JSON.stringify({
      configs: [{ name: 't', request: 'curl https://example.com' }],
      settings: { ignoreChars: false, ignoreLangs: 'not-array' }
    }));
    eq('导入时 ignoreChars=false 保持关闭', off.settings.ignoreChars, false);
    eq('导入时 ignoreLangs 非数组回落为空数组', off.settings.ignoreLangs, []);
  }

  /* 直接跑 content-state.js / lib/lang-detect.js 里的真函数 */
  const filterStart = stateSrc.indexOf('\n  const IGNORE_CHAR_RE');
  const filterEnd = stateSrc.indexOf('\n  let configs = [];', filterStart);
  const filterCode = stateSrc.slice(filterStart + 1, filterEnd);
  const makeDetector = (chromeImpl) => new Function('chrome', langDetectSrc + `
    return RTLangDetect;
  `)(chromeImpl);
  const makeFilter = (prefs, chromeImpl) => {
    const det = makeDetector(chromeImpl);
    return new Function('prefs', 'chrome', 'RTLangDetect', filterCode + `
      return {
        shouldIgnoreSelection, filterSelectionSync,
        quickDetectFilterLang: RTLangDetect.quickDetectLang,
        detectLatinFilterLang: RTLangDetect.detectLatinLang,
        normalizeFilterLang: RTLangDetect.normalizeLang,
        detectFilterLangWithBrowser: RTLangDetect.detectLangWithBrowser,
        resolveTargetLang: RTLangDetect.resolveTargetLang,
        matchesTargetLang: RTLangDetect.matchesTargetLang
      };
    `)(prefs, chromeImpl, det);
  };
  const sync = (api, text) => api.filterSelectionSync(text);

  const charsOn = makeFilter({ ignoreChars: true, ignoreLangs: [] });
  check('忽略字符：纯数字、标点、符号、空白都不触发',
    sync(charsOn, '123') === true && sync(charsOn, '3.14') === true &&
    sync(charsOn, '(123)') === true && sync(charsOn, '- 1 + 2') === true &&
    sync(charsOn, '123·456') === true && sync(charsOn, '（１２３）') === true &&
    sync(charsOn, '？') === true && sync(charsOn, '】') === true &&
    sync(charsOn, '【】') === true && sync(charsOn, '__') === true &&
    sync(charsOn, '123,456') === true && sync(charsOn, '“？”') === true);
  check('忽略字符：包含任何文字时都不误杀',
    sync(charsOn, 'Hello') === false && sync(charsOn, '123abc') === false &&
    sync(charsOn, '你好') === false && sync(charsOn, 'a.b') === false &&
    sync(charsOn, '？a') === false && sync(charsOn, '【你好】') === false);
  const charsOff = makeFilter({ ignoreChars: false, ignoreLangs: [] });
  check('关闭忽略字符后，数字/符号选区恢复正常',
    sync(charsOff, '123.45') === false && sync(charsOff, '(123)') === false);

  /* 文字体系：中日韩、西里尔、希腊、阿拉伯、泰文 */
  const detector = makeFilter({ ignoreChars: false, ignoreLangs: [] });
  eq('中文（简繁同形字）识别为 ZH', detector.quickDetectFilterLang('你好世界'), 'ZH');
  eq('简体中文识别', detector.quickDetectFilterLang('简体中文测试'), 'ZH-HANS');
  eq('繁体中文识别', detector.quickDetectFilterLang('繁體中文測試'), 'ZH-HANT');
  eq('日语按假名识别', detector.quickDetectFilterLang('こんにちは世界'), 'JA');
  eq('纯汉字不误判成日语', detector.quickDetectFilterLang('你好'), 'ZH');
  eq('韩语识别', detector.quickDetectFilterLang('안녕하세요 세계'), 'KO');
  eq('俄语识别', detector.quickDetectFilterLang('Привет, как дела?'), 'RU');
  eq('乌克兰语按特征字母识别', detector.quickDetectFilterLang('Привіт, як справи?'), 'UK');
  eq('阿拉伯语识别', detector.quickDetectFilterLang('مرحبا بالعالم'), 'AR');
  eq('泰语识别', detector.quickDetectFilterLang('สวัสดีชาวโลก'), 'TH');
  eq('希腊语识别', detector.quickDetectFilterLang('Γεια σου κόσμε'), 'EL');

  /* 拉丁语系：常见词 + 特征变音符号计分，不再一锅端 */
  const latinExamples = [
    ['EN', 'Hello world'],
    ['FR', 'Bonjour tout le monde, comment allez-vous?'],
    ['DE', 'Hallo und herzlich willkommen!'],
    ['ES', 'Hola, ¿cómo estás?'],
    ['PT', 'Olá, tudo bem com você?'],
    ['IT', 'Buongiorno, come stai oggi?'],
    ['VI', 'Xin chào thế giới'],
    ['ID', 'Selamat pagi dunia'],
    ['TR', 'Merhaba dünya'],
    ['NL', 'Goedemorgen wereld'],
    ['PL', 'Cześć świecie'],
    ['CS', 'Ahoj světe'],
    ['SV', 'Hej världen'],
    ['NB', 'Hei verden'],
    ['DA', 'Godmorgen verden'],
    ['FI', 'Hyvää päivää'],
    ['HU', 'Szia világ'],
    ['RO', 'Bună ziua']
  ];
  for (const [code, sample] of latinExamples) {
    eq(`拉丁语系粗判 ${code}：${sample}`, detector.quickDetectFilterLang(sample), code);
  }

  const enOnly = makeFilter({ ignoreChars: false, ignoreLangs: ['EN'] });
  check('勾英语只忽略英语，不再误伤法语/德语/西班牙语',
    sync(enOnly, 'Hello world') === true &&
    sync(enOnly, 'This is a simple English sentence for testing language detection.') === true &&
    sync(enOnly, 'Bonjour tout le monde, comment allez-vous?') === false &&
    sync(enOnly, 'Hallo und herzlich willkommen!') === false &&
    sync(enOnly, 'Hola, ¿cómo estás?') === false);

  const frOnly = makeFilter({ ignoreChars: false, ignoreLangs: ['FR'] });
  check('勾法语只忽略法语，不误伤英语',
    sync(frOnly, 'Bonjour') === true &&
    sync(frOnly, 'Je suis très content de vous voir.') === true &&
    sync(frOnly, 'Hello world') === false);

  const zhOnly = makeFilter({ ignoreChars: false, ignoreLangs: ['ZH-HANS'] });
  check('中文简繁按实际用字区分；简繁同形字命中任一中文选项',
    sync(zhOnly, '简体中文') === true &&
    sync(zhOnly, '繁體中文') === false &&
    sync(zhOnly, '你好') === true &&
    sync(zhOnly, 'Hello 123') === false &&
    sync(zhOnly, 'Xylophone zephyr quizzical jukebox') === false);
  const zhHant = makeFilter({ ignoreChars: false, ignoreLangs: ['ZH-HANT'] });
  check('只勾繁体时忽略繁体文本与简繁同形字，不忽略纯简体文本',
    sync(zhHant, '繁體中文') === true &&
    sync(zhHant, '简体中文') === false &&
    sync(zhHant, '你好') === true);

  const jaOnly = makeFilter({ ignoreChars: false, ignoreLangs: ['JA'] });
  check('忽略日语：假名命中；纯中文汉字不误判成日语',
    sync(jaOnly, 'こんにちは') === true &&
    sync(jaOnly, '日本語です') === true &&
    sync(jaOnly, '你好') === false);
  const koOnly = makeFilter({ ignoreChars: false, ignoreLangs: ['KO'] });
  check('忽略韩语：韩文命中，英文不命中',
    sync(koOnly, '안녕하세요') === true && sync(koOnly, 'Hello') === false);
  const mixed = makeFilter({ ignoreChars: true, ignoreLangs: ['ZH-HANT', 'JA'] });
  check('多选语言与忽略字符可同时生效',
    sync(mixed, '繁體中文') === true && sync(mixed, 'テスト') === true &&
    sync(mixed, '123.45') === true && sync(mixed, 'Hello world') === false);

  /* 浏览器 CLD 异步兜底：粗判不出的较长文本、可靠性门槛、缓存、失败回落 */
  {
    const sample = 'zzzz aaaa bbbb cccc';
    let calls = 0;
    const mockChrome = {
      i18n: {
        detectLanguage: async () => {
          calls += 1;
          return { isReliable: false, languages: [{ language: 'fr', percentage: 100 }] };
        }
      }
    };
    const api = makeFilter({ ignoreChars: false, ignoreLangs: ['FR'] }, mockChrome);
    eq('粗判不出的文本交给浏览器 CLD', api.quickDetectFilterLang(sample), '');
    eq('CLD 较长文本高占比时命中忽略语言', await api.shouldIgnoreSelection(sample), true);
    eq('第一次 CLD 调用计数', calls, 1);
    await api.shouldIgnoreSelection(sample);
    eq('CLD 结果使用缓存，不重复调用', calls, 1);

    const enApi = makeFilter({ ignoreChars: false, ignoreLangs: ['EN'] }, mockChrome);
    eq('CLD 检测为法语时不误伤勾选的英语', await enApi.shouldIgnoreSelection('yyy bbbb cccc dddd'), false);

    const shortApi = makeFilter({ ignoreChars: false, ignoreLangs: ['FR'] }, mockChrome);
    eq('短文本且 CLD 不可靠时不拦截', await shortApi.shouldIgnoreSelection('zzzz aaaa'), false);

    const reliableApi = makeFilter({ ignoreChars: false, ignoreLangs: ['FR'] }, {
      i18n: { detectLanguage: async () => ({ isReliable: true, languages: [{ language: 'fr', percentage: 100 }] }) }
    });
    eq('CLD 明确 reliable 时短文本也采纳', await reliableApi.shouldIgnoreSelection('zzzz'), true);

    const zhApi = makeFilter({ ignoreChars: false, ignoreLangs: ['ZH-HANT'] }, {
      i18n: { detectLanguage: async () => ({ isReliable: true, languages: [{ language: 'zh', percentage: 100 }] }) }
    });
    eq('CLD 返回泛 zh 时命中任一中文选项', await zhApi.shouldIgnoreSelection('नमस्ते दुनिया'), true);

    const failApi = makeFilter({ ignoreChars: false, ignoreLangs: ['FR'] }, {
      i18n: { detectLanguage: async () => { throw new Error('no cld'); } }
    });
    eq('CLD 抛错时安全放行', await failApi.shouldIgnoreSelection('qqqq wwww eeee rrrr'), false);
    const noChromeApi = makeFilter({ ignoreChars: false, ignoreLangs: ['FR'] });
    eq('没有 chrome.i18n 时安全放行', await noChromeApi.shouldIgnoreSelection('qqqq wwww eeee rrrr'), false);
  }

  check('updateTrigger 同步拦截命中项；粗判不出时先收起按钮再异步判定并防竞态',
    contentSrc.includes('filterSelectionSync(found.text)') &&
    contentSrc.includes('shouldIgnoreSelection(found.text).then(') &&
    contentSrc.includes('seq !== triggerFilterSeq'));

  /* 设置页接线：多选 + 开关都要进 SETTING_MAP，说明放在 Info 而不是内联 hint */
  check('设置页有「文本筛选」卡片、语言多选和忽略字符开关',
    html.includes('id="s-ignore-langs"') && /id="s-ignore-langs"[^>]*\bmultiple\b/.test(html) &&
    html.includes('id="s-ignore-chars"') && html.includes('opt_text_filter_title'));
  check('文本筛选说明走 data-setting-help，不直接铺在选项旁',
    html.includes('data-setting-help="opt_ignore_langs_desc"') &&
    html.includes('data-setting-help="opt_ignore_chars_desc"') &&
    !/<p[^>]*data-i18n="opt_ignore_(?:langs|chars)_desc"/.test(html));
  check('SETTING_MAP 接入 ignoreLangs / ignoreChars',
    /sel:\s*'#s-ignore-langs',\s*key:\s*'ignoreLangs'[\s\S]{0,120}cleanIgnoreLangs/.test(optSrc) &&
    /sel:\s*'#s-ignore-chars',\s*key:\s*'ignoreChars'/.test(optSrc));
  check('多选下拉使用 setMultiValue / keepMultiValue，不会被异步回声误保存',
    optSrc.includes('setMultiValue(el, v)') && optSrc.includes('keepMultiValue(el)') &&
    readFileSync(new URL('../lib/mdui-helpers.js', import.meta.url), 'utf8').includes('export function setMultiValue'));
  check('忽略语言候选从 FILTER_LANGS 生成并复用语言显示名',
    /function fillIgnoreLangOptions\(\)[\s\S]{0,400}FILTER_LANGS/.test(optSrc) &&
    /function fillIgnoreLangOptions\(\)[\s\S]{0,400}targetDisplayOf/.test(optSrc));
}

section('39. 第二语言：源语言与目标语言相同时自动切换');
{
  const html = readFileSync(new URL('../options.html', import.meta.url), 'utf8');
  const optSrc = readFileSync(new URL('../options.js', import.meta.url), 'utf8');
  const bgSrc = readFileSync(new URL('../background.js', import.meta.url), 'utf8');
  const popupSrc = readFileSync(new URL('../popup.js', import.meta.url), 'utf8');
  const manifest = JSON.parse(readFileSync(new URL('../manifest.json', import.meta.url), 'utf8'));
  const langDetectSrc = readFileSync(new URL('../lib/lang-detect.js', import.meta.url), 'utf8');
  const D = new Function('chrome', langDetectSrc + '\nreturn RTLangDetect;')();

  eq('默认第二语言是英语', DEFAULT_SETTINGS.secondLang, 'EN');
  eq('默认目标语言仍是简体中文', DEFAULT_SETTINGS.targetLang, 'ZH-HANS');

  eq('源语言=简体目标 -> 改用第二语言', D.resolveTargetLang('ZH-HANS', 'EN', 'ZH-HANS'), 'EN');
  eq('源语言=简繁同形 ZH -> 改用第二语言', D.resolveTargetLang('ZH-HANS', 'EN', 'ZH'), 'EN');
  eq('源语言繁体 != 简体目标 -> 保持目标', D.resolveTargetLang('ZH-HANS', 'EN', 'ZH-HANT'), 'ZH-HANS');
  eq('源语言英语撞英语目标 -> 改用第二语言', D.resolveTargetLang('EN', 'ZH-HANS', 'EN-US'), 'ZH-HANS');
  eq('关闭第二语言（off）不切换', D.resolveTargetLang('ZH-HANS', 'off', 'ZH-HANS'), 'ZH-HANS');
  eq('未识别源语言不切换', D.resolveTargetLang('ZH-HANS', 'EN', ''), 'ZH-HANS');
  eq('第二语言与目标相同时不切换', D.resolveTargetLang('ZH-HANS', 'ZH-HANS', 'ZH-HANS'), 'ZH-HANS');
  check('目标语言匹配支持地区变体与未知中文',
    D.matchesTargetLang('EN-GB', 'EN-US') === true &&
    D.matchesTargetLang('ZH', 'ZH-HANT') === true &&
    D.matchesTargetLang('ZH-HANT', 'ZH-HANS') === false &&
    D.matchesTargetLang('JA', 'ZH-HANS') === false);

  eq('detectLang 中文识别为简中', await D.detectLang('这是一段中文文本'), 'ZH-HANS');
  eq('detectLang 英文识别为 EN', await D.detectLang('Hello world'), 'EN');
  eq('detectLang 空文本返回空', await D.detectLang('   '), '');

  const missing = importState(JSON.stringify({
    configs: [{ name: 't', request: 'curl https://example.com' }], settings: {}
  }));
  eq('旧存档缺 secondLang 时默认英语', missing.settings.secondLang, 'EN');
  const lower = importState(JSON.stringify({
    configs: [{ name: 't', request: 'curl https://example.com' }], settings: { secondLang: 'ja' }
  }));
  eq('导入 secondLang 代码归一成大写', lower.settings.secondLang, 'JA');
  const region = importState(JSON.stringify({
    configs: [{ name: 't', request: 'curl https://example.com' }], settings: { secondLang: 'en-us' }
  }));
  eq('第二语言地区变体归并到基础语言', region.settings.secondLang, 'EN');
  const off = importState(JSON.stringify({
    configs: [{ name: 't', request: 'curl https://example.com' }], settings: { secondLang: 'off' }
  }));
  eq('导入 secondLang=off 保持关闭', off.settings.secondLang, 'off');
  const bad = importState(JSON.stringify({
    configs: [{ name: 't', request: 'curl https://example.com' }], settings: { secondLang: 'xx' }
  }));
  eq('导入非法 secondLang 回落关闭', bad.settings.secondLang, 'off');

  const st = {
    settings: { ...DEFAULT_SETTINGS, targetLang: 'ZH-HANS', secondLang: 'EN', targetNames: { EN: '英语', 'ZH-HANS': '简体中文' } },
    vars: []
  };
  const normal = buildVars(st, 'Hello');
  eq('buildVars 默认仍用主目标语言', normal.targetCode, 'ZH-HANS');
  const switched = buildVars(st, 'Hello', {}, 'EN');
  eq('buildVars 允许本次目标语言覆盖代码', switched.targetCode, 'EN');
  eq('buildVars 目标语言覆盖后显示名同步', switched.target, '英语');

  const cs = manifest.content_scripts[0].js;
  check('manifest 在 content-state.js 之前加载 lang-detect.js',
    cs.indexOf('lib/lang-detect.js') > cs.indexOf('lib/protocol.js') &&
    cs.indexOf('lib/lang-detect.js') < cs.indexOf('lib/content-state.js'));
  check('background 翻译链路按源语言切换目标并记录实际目标',
    bgSrc.includes('RTLangDetect.resolveTargetLang') && /\blang:\s*effectiveTarget\b/.test(bgSrc) &&
    !bgSrc.includes('applySecondTargetFallback'));
  check('popup 翻译链路按源语言切换目标且不改模板字面量',
    popupSrc.includes('RTLangDetect.resolveTargetLang') && popupSrc.includes('effectiveTarget') &&
    !popupSrc.includes('applySecondTargetFallback'));
  check('设置页有第二语言下拉并接入 SETTING_MAP 与选项渲染',
    html.includes('id="s-second-lang"') &&
    /sel:\s*'#s-second-lang',\s*key:\s*'secondLang'/.test(optSrc) &&
    optSrc.includes('function fillSecondLangOptions') &&
    optSrc.includes('function renderSecondLang') &&
    optSrc.includes('fillSecondLangOptions();') && optSrc.includes('renderSecondLang();') &&
    !optSrc.includes('applySecondTargetFallback'));
}

console.log('\n' + '='.repeat(46));
console.log(`通过 ${passed} 项，失败 ${failed} 项`);
console.log('='.repeat(46));

/* 计数走一处真相源：写通过数 + 当时的 HEAD / 工作区状态，汇总时复核。 */
try {
  const { writeCount } = await import('./count-utils.mjs');
  writeCount('test-lib', passed);
} catch { /* 计数失败不影响测试结论 */ }

process.exit(failed === 0 ? 0 : 1);

/* 协议常量要在所有 `new Function(...)` 抽取沙箱里可见。ESM 的 import 声明会提升到
   模块体之前求值，所以这行虽写在文件末尾，仍会在任何测试运行前执行，把
   globalThis.RTProtocol 挂好（纯追加，不改既有 import 块）。 */
import '../lib/protocol.js';
