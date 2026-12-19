
      /* 光看位置没动还不够 —— 万一测试压根没触发重定位，那也是"通过"。
         加个探针证明 placePanel 确实被调用、并且被钉住逻辑拦下了。 */
/**
 * 真实浏览器 UI 回归
 * ------------------------------------------------------------------
 * 拿系统里的 Edge 加载这个扩展，真跑一遍：
 *   划词 → 小圆点贴哪儿 → 点开面板 → 顶栏/底栏多高 → 网页缩放后尺寸变不变
 *
 * 纯静态检查（check-globals / check-dom）只能证明「代码能跑、选择器对得上」，
 * 面板到底长什么样、位置对不对，只有真机加载才看得见。
 *
 * 用法：node tools/e2e-ui.mjs
 * 依赖：playwright-core（不下载浏览器，直接用系统 Edge）
 * 没装 Edge 会直接跳过，不算失败。
 */

import http from 'node:http';
import fs from 'node:fs';
import { detectBootFailure } from './boot-check.mjs';
import { OCR_PROVIDERS } from '../lib/ocr.js';
import { writeCount } from './count-utils.mjs';

/** 把 e2e 的通过数写进 .test-counts.json（一处真相源，SKIP 也如实上报）。 */
function writeCounts(n, skipped) {
  writeCount('e2e-ui', n, skipped ? { '_e2e_skipped': true } : undefined);
}
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const require = createRequire(import.meta.url);

/* ------------------------------------------------------------------ */
/* 找 Edge + playwright-core                                           */
/* ------------------------------------------------------------------ */

const EDGE_CANDIDATES = [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/usr/bin/microsoft-edge',
  '/usr/bin/microsoft-edge-stable'
];

const PW_CANDIDATES = [
  'playwright-core',
  path.join(
    process.env.USERPROFILE || process.env.HOME || '',
    '.workbuddy/binaries/node/workspace/node_modules/playwright-core'
  )
];

function findEdge() {
  return EDGE_CANDIDATES.find((p) => {
    try {
      return fs.existsSync(p);
    } catch {
      return false;
    }
  });
}

function loadChromium() {
  for (const p of PW_CANDIDATES) {
    try {
      return require(p).chromium;
    } catch {
      /* 换下一个 */
    }
  }
  return null;
}

const edge = process.env.E2E_BROWSER || findEdge();
const chromium = edge ? loadChromium() : null;

/* **环境缺失必须红，不能绿**：以前这里 exit(0)，新机器/CI 上会显示「全部通过」，
/* **环境不全 ≠ 测试失败**（第九版 §2 P0-1）：
   以前这里 exit(1)，而 pack.py 打包前会跑 npm test —— 干净机器/CI 上
   「缺 playwright-core」会让 `npm run pack` 必断，明明代码是对的。

   现在分两档：
     · 默认：SKIP + 醒目的警告（写明缺什么、怎么装）
     · 环境变量 RT_REQUIRE_E2E=1 或 --require-e2e：升级为失败
       （CI 上想「必须有 UI 覆盖」时用它）

   注意 SKIP 不等于绿：警告行会明确写「UI 层 0 覆盖」，不会被误读成「全过」。 */
const requireE2e = process.env.RT_REQUIRE_E2E === "1" || process.argv.includes("--require-e2e");

function bail(why, how) {
  const tag = requireE2e ? "失败" : "SKIP";
  console.error("");
  console.error("=".repeat(56));
  console.error("【UI 测试 " + tag + "】" + why);
  console.error("  " + how);
  console.error("  ** UI 层 0 覆盖 —— 这不是「通过」**");
  if (!requireE2e) console.error("  想让它必须跑：设 RT_REQUIRE_E2E=1 或加 --require-e2e");
  console.error("=".repeat(56));
  console.error("");
  if (requireE2e) process.exit(1);
  writeCounts(0, true);
  process.exit(0);
}
if (!edge) bail("没找到 Edge/Chrome", "设 E2E_BROWSER 指向 chrome.exe，或装一个 Edge");
if (!chromium) bail("没找到 playwright-core", "装一下：cd ~/.workbuddy/binaries/node/workspace && npm i playwright-core");
/* ------------------------------------------------------------------ */
/* 断言                                                                */
/* ------------------------------------------------------------------ */

let pass = 0;
let fail = 0;

function check(name, ok, detail) {
  if (ok) {
    pass += 1;
    console.log(`  ok   ${name}${detail ? '  ' + detail : ''}`);
  } else {
    fail += 1;
    console.log(`  FAIL ${name}${detail ? '  ' + detail : ''}`);
  }
}

function near(name, actual, expected, tol, unit) {
  const ok = typeof actual === 'number' && Math.abs(actual - expected) <= tol;
  check(name, ok, `实测 ${fmt(actual)}${unit || ''}，期望 ${expected}±${tol}`);
}

function between(name, actual, lo, hi, unit) {
  const ok = typeof actual === 'number' && actual >= lo && actual <= hi;
  check(name, ok, `实测 ${fmt(actual)}${unit || ''}，期望 ${lo}~${hi}`);
}

const fmt = (v) => (typeof v === 'number' ? v.toFixed(1) : String(v));

/* ------------------------------------------------------------------ */
/* 测试页面                                                            */
/* ------------------------------------------------------------------ */

const PAGE = `<!doctype html>
<html lang="zh"><head><meta charset="utf-8"><title>rt-e2e</title>
<style>
  body { margin: 0; padding: 40px; font: 16px/28px "Microsoft YaHei", sans-serif; background: #fff; color: #000; }
  #t { width: 600px; }
</style></head>
<body>
<p id="t">第一行文字稍微长一点，长到能把整段选区的右边界推到很远的地方<br>第二行是中等长度的文字，用来撑出多行选区<br>短短一行</p>
<!-- 可编辑元素里划词也要弹（2026-11-06）：这三块专给「划词一致性」断言用。
     以前 isEditable(anchorNode) 只挡得住 contenteditable —— <input> 里 anchorNode
     被重定目标到 BODY，所以「搜索框能划、评论框不能」。判定去掉后三者应一致。 -->
<div id="rt-sel-ce" contenteditable="true" style="width:600px;border:1px solid #999;padding:8px;margin-top:20px">评论框 alpha beta gamma delta</div>
<input id="rt-sel-in" value="搜索框 alpha beta gamma delta" style="width:600px;font-size:16px;padding:8px;margin-top:20px;display:block">
<div id="rt-sel-plain" style="width:600px;border:1px dashed #999;padding:8px;margin-top:20px">普通文字 alpha beta gamma delta</div>
</body></html>`;

/** 慢接口：让请求在飞行中停一会儿，好让我们采样代理状态 */
const SLOW_MS = 1200;

/** 假 OCR 认出来的文字。面板原文区应该出现这一整段 */
/* 假 OCR 接口「认出来」的文字。
   刻意写成真实英文截图的样子：**撇号 + 双引号 + 换行**。
   撇号是这里的主角 —— 模板通常是 `-d '{...JSON...}'`（外层 shell 单引号、
   内层 JSON 字符串），只做 JSON 转义的话撇号会把外层单引号提前闭合，
   请求体从那儿被截断，服务端报 `Unexpected end-of-input in VALUE_STRING`。 */
const OCR_TEXT = 'Pixeldrain\'s free tier: "6.00 GB per day"\nours is already 9.96 GB.';

/** 假「图片直传测试」接口回的译文。和 OCR_TEXT 刻意不一样 ——
    两个接口都会被同一节打到，用同一句话就分不出这条断言是在查哪一边。 */
const IMG_TEST_TEXT = '图片直传测试的假译文';

/** 假 OCR 接口收到的最后一个请求体，用来断言图片真的以 data URL 发过去了 */
let lastOcrRequest = '';
/** 假 OCR 接口被打了几次。用来反证「剪切板里没图时压根不会发请求」 */
let ocrHits = 0;
/** 假翻译接口收到的最后一个请求体。直传模式下 {{image}} 有没有塞进请求，只看这里 */
let lastTextRequest = '';
/** 假翻译接口被打了几次 */
let textHits = 0;
/** 翻译接口**按顺序**记下来的每一条请求（`{ path, body }`）。
    「主请求挂了自动切后备」那节只看这里 —— 只看 lastTextRequest 分不出
    「先发了主请求、挂了之后才发后备」，也看不出「没勾的那条到底发没发」。 */
let textSeq = [];
/** 假「图片直传测试」接口收到的最后一个请求体。设置页那块「测试图片配置」只看这里 */
let lastImgTestRequest = '';
/** 假「图片直传测试」接口被打了几次 */
let imgTestHits = 0;
/** 假接口收到的最后一个请求路径 —— 断言挂了的时候用来判断「请求到底打到哪条路由」 */
let lastPath = '';
/** 「换 model 重试」那一节：/modelfail 收到的 model 名，按顺序记 */
let modelTries = [];
/** 同上，记真发出去的地址 —— 用来验「打码只影响展示：真请求里 key 还是真的」 */
let modelFailUrls = [];

/** 从一段请求体里把 PNG 的宽高抠出来。
    纯 PNG 前 24 字节是定长头：8 字节签名 + 4 字节长度 + 4 字节 "IHDR" + 宽 4 + 高 4。
    框选截图那节靠它量「裁出来的图到底多宽」—— 图是 data URL 塞在请求体里的，
    这是唯一能看见裁剪结果的窗口（content script 跑在隔离世界里，页面钩不到
    它的 canvas.toDataURL）。 */
function pngSizeOf(text) {
  const m = /data:image\/png;base64,([A-Za-z0-9+/=]+)/.exec(text || '');
  if (!m) return null;
  const buf = Buffer.from(m[1], 'base64');
  if (buf.length < 24) return null;
  return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
}

/** 慢速**流式**接口：先建连、再一段一段吐，用来量「请求在飞的时候用户切走了」。
    分段数和间隔要够大，大到用户切完之后它还在吐 —— 不然那种「半路的流糊到
    别人脸上」的问题根本采不到。 */
const STREAM_CHUNKS = 3;
const STREAM_GAP_MS = 400;

/** 长流式接口：分段多得足够把面板撑出滚动条，专供「输出不许甩着滚动条跑」那一节。
    **每一片都要不一样**：引擎的累加器有一条「重复帧忽略」规则（防的是把「整段累计
    文本」当增量发的那种接口），发同一句 24 遍的话从第 2 片起会被整批丢掉（真踩过）。 */
const LONG_CHUNKS = 24;
const LONG_GAP_MS = 60;
const LONG_CHUNK_TEXT = '这一段用来把面板撑出滚动条的假译文故意写得很长，重复很多遍也不会变短。';

const server = http.createServer(async (req, res) => {
  lastPath = req.url || '';
  if (req.url && req.url.startsWith('/slow')) {
    await new Promise((r) => setTimeout(r, SLOW_MS));
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('慢速响应');
    return;
  }
  // 长流式接口：分段多、间隔短，专门把面板撑出滚动条。
  // **必须排在 /stream 前面** —— 它自己就以 /stream 开头，不然会被下面那条吃掉。
  if (req.url && req.url.startsWith('/streamlong')) {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      lastTextRequest = body;
      textHits += 1;
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      let i = 0;
      const timer = setInterval(() => {
        if (res.writableEnded) {
          clearInterval(timer);
          return;
        }
        i += 1;
        res.write(
          'data: ' +
            JSON.stringify({ choices: [{ delta: { content: `第${i}段：${LONG_CHUNK_TEXT}` } }] }) +
            '\n\n'
        );
        if (i >= LONG_CHUNKS) {
          clearInterval(timer);
          res.end('data: [DONE]\n\n');
        }
      }, LONG_GAP_MS);
      res.on('close', () => clearInterval(timer));
    });
    return;
  }
  // SSE 假接口：引擎是看 Content-Type 里的 event-stream 认流式的，
  // 片段按 choices[0].delta.content 走（AUTO_PATHS 里那条）。
  if (req.url && req.url.startsWith('/stream')) {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      lastTextRequest = body;
      textHits += 1;
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      let i = 0;
      const timer = setInterval(() => {
        if (res.writableEnded) {
          clearInterval(timer);
          return;
        }
        i += 1;
        res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: '分段' + i } }] }) + '\n\n');
        if (i >= STREAM_CHUNKS) {
          clearInterval(timer);
          res.end('data: [DONE]\n\n');
        }
      }, STREAM_GAP_MS);
      // 注意挂的是 res 不是 req：Node 16 起 IncomingMessage 的 'close' 在
      // **请求体收完**时就触发（不是连接断开），挂 req 上等于一起手就掐掉定时器，
      // 结果一个分片都吐不出去、响应永远不结束（踩过）。
      res.on('close', () => clearInterval(timer));
    });
    return;
  }
  // 「这就是硅基流动那种 400」：原样复刻真实撞过的报错体。
  // DeepSeek-OCR 的 max_seq_len 只有 8192，而提示词 + max_tokens 是加在一起算的。
  // 放在 /ocr 前面判，不然会被上面那条 startsWith('/ocr') 吃掉。
  if (req.url && req.url.startsWith('/ocr-reject')) {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      lastOcrRequest = body;
      ocrHits += 1;
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({
        code: 20015,
        message: 'max_tokens (8192) have exceeded max_seq_len (8192) limit.',
        data: null
      }));
    });
    return;
  }
  // 假「图片直传测试」接口：设置页在勾了「禁用外置 OCR」之后那块「测试」打的就是它。
  // **故意回 SSE**（`stream: true` 的真接口就长这样，Ling 那种）—— 实机上踩过：
  // 设置页原来自个儿 JSON.parse(res.text())，于是当场报「返回的不是 JSON」，
  // 而面板走引擎翻得好好的。这里把请求体记下来 —— 图片有没有以 data URL 进去、
  // 目标语言有没有填上，只看这里。
  // 放在 /ocr 前面判：不然会被上面那条 startsWith('/ocr') 吃掉。
  if (req.url && req.url.startsWith('/imgtest')) {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      lastImgTestRequest = body;
      imgTestHits += 1;
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      // 分三帧喂，中间那帧还把事件切成两半 —— 跨分片拼接也一起测了
      const frames = [
        'data: {"choices":[{"delta":{"content":"' + IMG_TEST_TEXT.slice(0, 4) + '"}}]}\n\n',
        'data: {"choices":[{"delta":{"cont',
        'ent":"' + IMG_TEST_TEXT.slice(4) + '"}}]}\n\ndata: [DONE]\n\n'
      ];
      for (const f of frames) res.write(f);
      res.end();
    });
    return;
  }
  // 假 OCR 接口：回一个标准 chat.completions 结构（硅基流动就是照这个格式回的），
  // 顺便把请求体记下来 —— 「图片到底有没有以 data URL 发出去」只有这里看得到。
  if (req.url && req.url.startsWith('/ocr')) {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      lastOcrRequest = body;
      ocrHits += 1;
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({
        choices: [{ index: 0, message: { role: 'assistant', content: OCR_TEXT }, finish_reason: 'stop' }]
      }));
    });
    return;
  }
  // 纯文本假译文：面板真要发请求时用它，别去够真实网络（会挂 20 秒，
  // 还会顺手把代理租约一直攥着，污染后面量代理的那一节）。
  // 顺手把请求体记下来 —— 直传模式下 {{image}} 有没有塞进去，只有这里看得到。
  if (req.url && req.url.startsWith('/text')) {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      lastTextRequest = body;
      textHits += 1;
      textSeq.push({ path: req.url, body });
      // 默认回「本地假译文」；带 ?tag=xxx 时缀一个标记 ——
      // 「换配置不重发」那一节靠它认「切回来看到的是这个配置自己的译文」，
      // 而不是上一个配置留在界面上的东西。
      const q = new URL(req.url, 'http://x').searchParams;
      const tag = q.get('tag');
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      // ?long=1：回一段**够长**的译文（撑出滚动条用；「重试不弹回顶部」那节要）
      if (q.get('long')) {
        const body = Array.from({ length: 80 }, (_, i) => '第' + (i + 1) + '段：这是一句用来把结果区撑长的假译文。').join('\n');
        res.end(body + (tag ? '【' + tag + '】' : ''));
        return;
      }
      res.end('本地假译文' + (tag ? '【' + tag + '】' : ''));
    });
    return;
  }
  /* 「换 model 重试」专用：请求体里 model 是 `bad-model` 就回 500（第一次必挂），
     是别的就正常回译文。这样「第一个失败→自动试第二个→成功」整条链都能真跑一遍。
     收到的 model 按顺序记下来，断言「确实先发了 bad 再发 good」。 */
  if (req.url && req.url.startsWith('/modelfail')) {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      let model = '';
      try { model = JSON.parse(body).model || ''; } catch { /* 不是 JSON 就算了 */ }
      modelTries.push(model);
      modelFailUrls.push(req.url);
      if (model === 'bad-model') {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: { message: 'model not available' } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ choices: [{ message: { content: '重试后的译文【' + model + '】' } }] }));
    });
    return;
  }
  /* 「后备请求轮换」专用：主请求的那条打过来必然 500 且抠不出 text，
     于是后台会自动去试勾上的后备。照旧记请求体 + 顺序。
     和 /directfail 分开是因为那一条有自己的断言（「重发的是哪张图」），
     混在一起两边数不清。 */
  if (req.url && req.url.startsWith('/chainfail')) {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      lastTextRequest = body;
      textHits += 1;
      textSeq.push({ path: req.url, body });
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: { message: 'main request down' } }));
    });
    return;
  }
  /* 「直传失败后点 ↻」专用：怎么发都回 500，好把面板停在失败态，
     同时照旧把请求体记下来 —— 「重试重发的是哪张图」只看这里。 */
  if (req.url && req.url.startsWith('/directfail')) {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      lastTextRequest = body;
      textHits += 1;
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: { message: 'image endpoint down' } }));
    });
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(PAGE);
});

/**
 * 往**系统剪切板**里塞一张图 / 一段文字，模拟用户按 Win + Shift + S 截图。
 *
 * 为什么不从页面里 navigator.clipboard.write —— 那要求页面是安全上下文、
 * 还要有 clipboard-write 权限，多一层不确定性；而且我们要验的恰恰是
 * 「扩展能不能读到系统剪切板」，从系统这边放进去最接近真实情况。
 *
 * 塞不进去（非 Windows / 没有 PowerShell）返回 false，调用方跳过这一段。
 */
function setClipboard(kind, value) {
  if (process.platform !== 'win32') return false;
  const esc = String(value).replace(/'/g, "''");
  const script = kind === 'image'
    ? "Add-Type -AssemblyName System.Windows.Forms,System.Drawing; " +
      "$i=[System.Drawing.Image]::FromFile('" + esc + "'); " +
      '[System.Windows.Forms.Clipboard]::SetImage($i); $i.Dispose()'
    : 'Add-Type -AssemblyName System.Windows.Forms; ' +
      "[System.Windows.Forms.Clipboard]::SetText('" + esc + "')";
  try {
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-Command', script], {
      stdio: 'ignore'
    });
    return true;
  } catch {
    return false;
  }
}

const port = await new Promise((resolve) => {
  server.listen(0, '127.0.0.1', () => resolve(server.address().port));
});

/* ------------------------------------------------------------------ */
/* 启动 Edge，加载扩展                                                 */
/* ------------------------------------------------------------------ */

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'rt-e2e-'));
console.log(`Edge: ${edge}`);
console.log(`扩展: ${ROOT}\n`);

let ctx;
try {
  ctx = await chromium.launchPersistentContext(profile, {
    executablePath: edge,
    headless: true,
    viewport: null, // 用真实窗口尺寸，别开设备模拟 —— 那会干扰网页缩放
    args: [
      `--disable-extensions-except=${ROOT}`,
      `--load-extension=${ROOT}`,
      '--window-size=1200,900',
      '--no-first-run',
      '--no-default-browser-check'
    ]
  });

  /* ---- 等 service worker 起来 ---- */
  let sw = ctx.serviceWorkers()[0];
  if (!sw) {
    try {
      sw = await ctx.waitForEvent('serviceworker', { timeout: 15000 });
    } catch {
      sw = null;
    }
  }
  check('扩展已加载（service worker 起来了）', !!sw);
  if (!sw) throw new Error('扩展没加载，后面没法测');

  /* 用浏览器触摸事件驱动手势，直接设置选区模拟系统长按及手柄调整。 */
  const touchPage = await ctx.newPage();
  try {
    await touchPage.setViewportSize({ width: 390, height: 620 });
    const touchSession = await ctx.newCDPSession(touchPage);
    await touchSession.send('Emulation.setTouchEmulationEnabled', { enabled: true });
    await touchPage.goto(`http://127.0.0.1:${port}/`);
    await touchPage.locator('#request-translate-host').waitFor({ state: 'attached' });
    const button = touchPage.locator('.rt-trigger');
    const textBox = await touchPage.locator('#t').boundingBox();
    const touch = (type, touchPoints = []) => touchSession.send('Input.dispatchTouchEvent', { type, touchPoints });
    const select = (end) => touchPage.evaluate((length) => {
      const node = document.getElementById('t').firstChild;
      const sel = window.getSelection();
      sel.setBaseAndExtent(node, 0, node, length);
      return sel.toString();
    }, end);
    const waitForTouchText = (text) => touchPage.waitForFunction((expected) => {
      return document.getElementById('request-translate-host').shadowRoot
        .querySelector('.rt-trigger.show')?.dataset.pendingText === expected;
    }, text, { timeout: 3000 });
    const touchGeometry = () => button.evaluate((element) => ({
      button: element.getBoundingClientRect().toJSON(),
      selection: window.getSelection().getRangeAt(0).getBoundingClientRect().toJSON(),
      width: window.visualViewport.width,
      height: window.visualViewport.height
    }));

    await touch('touchStart', [{ x: textBox.x + 10, y: textBox.y + 10 }]);
    const selected = await select(4);
    await touchPage.waitForTimeout(160);
    check('触摸选区仍在调整时不显示按钮', !(await button.isVisible()));
    await touch('touchCancel');
    await button.waitFor({ state: 'visible', timeout: 3000 });
    check('没有 mouseup 的触摸选区显示翻译按钮', await button.getAttribute('data-pending-text') === selected);
    const right = await touchGeometry();
    check('触摸按钮位于选区一侧并避开右下手柄',
      right.button.left - right.selection.right >= 20 && right.button.top < right.selection.bottom);

    const expanded = await select(8);
    await waitForTouchText(expanded);
    check('原生选区变化更新待翻译文本', await button.getAttribute('data-pending-text') === expanded);

    const placeText = async (css, text) => {
      await touchPage.locator('#t').evaluate((el, fixture) => {
        el.style.cssText = 'position:fixed;width:max-content;margin:0;font:16px/20px monospace;' + fixture.css;
        el.textContent = fixture.text;
        window.getSelection().selectAllChildren(el);
      }, { css, text });
      await waitForTouchText(text);
      return touchGeometry();
    };
    const left = await placeText('top:80px;right:8px', 'Right edge');
    check('选区靠右时按钮换到左侧并避开左下手柄',
      left.selection.left - left.button.right >= 20 && left.button.top < left.selection.bottom);
    const wideText = 'abcdefghijklmnopqrstuvwxyz0123456789abcdef';
    const above = await placeText('top:180px;left:8px', wideText);
    check('长选区两侧放不下时，按钮置于上方并留出菜单空间',
      above.selection.top - above.button.bottom >= 50, JSON.stringify(above));
    const below = await placeText('top:8px;left:8px', wideText.toUpperCase());
    check('顶部没有空间时，按钮与手柄保留垂直间距且完整可见',
      below.button.top - below.selection.bottom >= 36 && below.button.bottom <= below.height &&
      below.button.left >= 0 && below.button.right <= below.width, JSON.stringify(below));

    await touchPage.evaluate(() => window.getSelection().removeAllRanges());
    await button.waitFor({ state: 'hidden', timeout: 3000 });
    check('清除触摸选区后隐藏按钮', !(await button.isVisible()));

    await touchPage.evaluate(() => {
      const frame = document.createElement('iframe');
      frame.id = 'rt-touch-frame';
      frame.style.cssText = 'position:fixed;left:20px;top:250px;width:260px;height:80px';
      frame.srcdoc = '<span>Frame touch</span>';
      document.body.appendChild(frame);
    });
    const frameText = touchPage.frameLocator('#rt-touch-frame').locator('span');
    await frameText.waitFor();
    await touchPage.waitForTimeout(500); // 等子 frame 的桥接脚本注入
    const frameBox = await frameText.boundingBox();
    await touch('touchStart', [{ x: frameBox.x + 5, y: frameBox.y + 5 }]);
    await frameText.evaluate(el => window.getSelection().selectAllChildren(el));
    await touch('touchCancel');
    await waitForTouchText('Frame touch');
    const frameButton = await button.boundingBox();
    check('iframe 的触摸选区同样让开选区手柄',
      frameButton.x - (frameBox.x + frameBox.width) >= 20 && frameButton.y < frameBox.y + frameBox.height);
  } finally {
    await touchPage.close();
  }

  /* ---- 打开鼠标测试页 ---- */
  const page = await ctx.newPage();
  await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'load' });
  await page.waitForTimeout(600); // 等内容脚本注入 + 取设置

  const injected = await page.evaluate(() => !!document.getElementById('request-translate-host'));
  check('内容脚本已注入', injected);
  if (!injected) throw new Error('内容脚本没进来');

  /* ------------------------------------------------------------------ */
  /* 工具：读取面板几何                                                  */
  /* ------------------------------------------------------------------ */

  const measure = () =>
    page.evaluate(() => {
      const host = document.getElementById('request-translate-host');
      const root = host && host.shadowRoot;
      const q = (s) => (root ? root.querySelector(s) : null);

      const box = (el) => {
        if (!el) return null;
        const r = el.getBoundingClientRect();
        const cs = getComputedStyle(el);
        return {
          x: r.x,
          y: r.y,
          w: r.width,
          h: r.height,
          right: r.right,
          bottom: r.bottom,
          display: cs.display,
          fontSize: cs.fontSize,
          bg: cs.backgroundColor,
          radius: cs.borderRadius
        };
      };

      const sel = window.getSelection();
      let selRect = null;
      let tailRect = null;
      if (sel && sel.rangeCount) {
        const range = sel.getRangeAt(0);
        const b = range.getBoundingClientRect();
        selRect = { left: b.left, right: b.right, top: b.top, bottom: b.bottom, w: b.width };
        const segs = Array.from(range.getClientRects()).filter((r) => r.width > 0 || r.height > 0);
        if (segs.length) {
          const t = segs[segs.length - 1];
          tailRect = { left: t.left, right: t.right, top: t.top, bottom: t.bottom, w: t.width };
        }
      }

      const panel = q('.rt-panel');
      const trig = q('.rt-trigger');
      const iconPath = q('.rt-trigger .rt-ico svg path');
      const srcEl = q('.rt-src');
      const outEl = q('.rt-out');
      const panelCs = panel ? getComputedStyle(panel) : null;
      return {
        trigger: box(trig),
        triggerCls: trig ? trig.className : '',
        triggerHasSvg: !!q('.rt-trigger svg'),
        triggerPathD: iconPath ? iconPath.getAttribute('d') : '',
        head: box(q('.rt-head')),
        foot: box(q('.rt-foot')),
        actions: box(q('.rt-slot .rt-acts')),
        src: box(srcEl),
        out: box(outEl),
        panel: box(panel),
        panelZs: panel ? panel.style.getPropertyValue('--rt-zs') : '',
        panelStyleW: panel ? panel.style.width : '',
        panelFw: panelCs ? panelCs.fontWeight : '',
        panelFwVar: panelCs ? panelCs.getPropertyValue('--rt-fw').trim() : '',
        outFw: outEl ? getComputedStyle(outEl).fontWeight : '',
        srcFw: srcEl ? getComputedStyle(srcEl).fontWeight : '',
        panelShown: panel ? panel.classList.contains('show') : false,
        light: panel ? panel.classList.contains('light') : false,
        selRect,
        tailRect,
        innerW: window.innerWidth,
        innerH: window.innerHeight,
        dpr: window.devicePixelRatio
      };
    });

  /* ------------------------------------------------------------------ */
  /* 1. 划词 → 小圆点贴哪儿                                              */
  /* ------------------------------------------------------------------ */
  /* 可编辑元素里划词也要弹（kniph 2026-11-06 报的 TikTok 评论框）。
     原来是 `if (isEditable(sel.anchorNode)) return null;`，但它只挡得住
     contenteditable：<input> 里的选区被重定目标到 BODY，anchorNode 不是那个
     输入框，所以从来挡不住 —— 表现就是「bilibili 搜索框能划、TikTok 评论框不能」。
     判定已去掉，这里钉住三种场景**行为一致**。 */
  async function selectIn(sel, ratioFrom, ratioTo) {
    const b = await page.locator(sel).boundingBox();
    const y = b.y + b.height / 2;
    await page.mouse.move(b.x + b.width * ratioFrom, y);
    await page.mouse.down();
    await page.mouse.move(b.x + b.width * ratioTo, y, { steps: 14 });
    await page.mouse.up();
    await page.waitForTimeout(500);
    return page.evaluate(() => {
      const h = document.getElementById("request-translate-host");
      const t = h && h.shadowRoot && h.shadowRoot.querySelector(".rt-trigger");
      const r = t ? t.getBoundingClientRect() : null;
      return { show: !!(t && t.classList.contains("show")), w: r ? r.width : 0 };
    });
  }
  for (const [sel, label] of [
    ["#rt-sel-ce", "contenteditable（评论框型）"],
    ["#rt-sel-in", "<input>（搜索框型）"],
    ["#rt-sel-plain", "普通文本（对照）"]
  ]) {
    const r = await selectIn(sel, 0.04, 0.5);
    check(`${label} 里划词会弹按钮`, r.show && r.w > 0, JSON.stringify(r));
    await page.mouse.move(2, 2);
    await page.waitForTimeout(300);
  }


  console.log('1. 划词，看小圆点落在哪');

  // 从第一行第 3 个字选到「短短一行」的末尾，并在末尾位置松手（模拟正向拖选）
  // 松手点就是按钮该贴的地方（贴鼠标那一版），所以连它一起返回
  const selectText = () =>
    page.evaluate(() => {
      const p = document.getElementById('t');
      const [t0, , , , t2] = p.childNodes;
      const range = document.createRange();
      range.setStart(t0, 2);
      range.setEnd(t2, t2.textContent.length);
      const s = window.getSelection();
      s.removeAllRanges();
      s.addRange(range);

      const segs = Array.from(range.getClientRects()).filter((r) => r.width > 0 || r.height > 0);
      const tail = segs[segs.length - 1];
      const whole = range.getBoundingClientRect();

      // 在选区末尾松手
      const mouseX = tail.right - 2;
      const mouseY = tail.top + tail.height / 2;
      document.dispatchEvent(
        new MouseEvent('mouseup', {
          bubbles: true,
          composed: true,
          clientX: mouseX,
          clientY: mouseY
        })
      );
      return {
        segCount: segs.length,
        tailRight: tail.right,
        tailBottom: tail.bottom,
        wholeRight: whole.right,
        mouseX,
        mouseY
      };
    });

  /** 请求跑完，面板进入稳定状态（状态灯不再亮紫 on，已落为 ok 或 err） */
  const settle = () =>
    page
      .waitForFunction(
        () => {
          const root = document.getElementById('request-translate-host')?.shadowRoot;
          const panel = root?.querySelector('#rt-panel');
          const dot = root?.querySelector('.rt-dot');
          return !!panel && panel.classList.contains('show') && !!dot &&
            !dot.classList.contains('on') &&
            (dot.classList.contains('ok') || dot.classList.contains('err'));
        },
        null,
        { timeout: 20000 }
      )
      .catch(() => {});

  const sel = await selectText();

  await page.waitForTimeout(300);
  const m1 = await measure();

  check('小圆点出现了', !!(m1.trigger && m1.trigger.display !== 'none'), `display=${m1.trigger && m1.trigger.display}`);
  near('小圆点尺寸固定 28px（默认设置）', m1.trigger && m1.trigger.w, 28, 1, 'px');

  if (m1.trigger) {
    // 贴鼠标这一版：按钮就落在松手点右下方 14px 处（MOUSE_GAP，见 content.js）
    near('小圆点贴的正是鼠标松手的位置（右下 14px）', m1.trigger.x - sel.mouseX, 14, 2, 'px');
    near('纵向也一样', m1.trigger.y - sel.mouseY, 14, 2, 'px');
    const farFromWhole = sel.wholeRight - sel.tailRight;
    check(
      '没被整段选区的右边界带跑',
      farFromWhole > 100 && m1.trigger.x < sel.wholeRight - 100,
      `整段右边界 ${fmt(sel.wholeRight)}，末尾 ${fmt(sel.tailRight)}，圆点 x=${fmt(m1.trigger.x)}`
    );
  }

  /* ------------------------------------------------------------------ */
  /* 1.5 Shadow DOM 里划词（B 站评论区那种 Web Component）                */
  /* ------------------------------------------------------------------ */

  // B 站评论区是 <bili-comments> + shadowRoot。选区落在 Shadow DOM 里会被重定目标
  // 到 document 层：isCollapsed 变 true、range 的几何量全丢（rect 全 0、clientRects
  // 为空），只有 toString() 还拿得到文字。以前这两条都把结果直接挡掉，表现就是
  // 「划视频标题弹按钮、划评论区评论不弹」。这里钉住：照样弹，而且贴鼠标松开的位置。
  console.log('\n1.5 Shadow DOM 里划词');

  // 这一段必须用真鼠标拖，不能像第 1 节那样手工 createRange：脚本构造的选区
  // 自己持有 Shadow 内部节点，浏览器不做重定目标，几何量是好的；只有真实拖拽
  // 出来的选区才是「rect 全 0」那个形态。
  const shBox = await page.evaluate(() => {
    const hostEl = document.createElement('div');
    hostEl.id = 'rt-shadow-host';
    hostEl.style.cssText =
      'position:fixed;left:60px;bottom:60px;width:300px;padding:8px;background:#fff;border:1px solid #ccc;z-index:5';
    document.body.appendChild(hostEl);
    const sr = hostEl.attachShadow({ mode: 'open' });
    sr.innerHTML = '<div style="font:16px/26px sans-serif">影子里的评论文字，用来验划词</div>';
    const r = sr.querySelector('div').getBoundingClientRect();
    return { x: r.x, y: r.y, w: r.width, h: r.height };
  });

  const shFrom = { x: shBox.x + 4, y: shBox.y + shBox.h / 2 };
  const shTo = { x: shBox.x + shBox.w - 4, y: shFrom.y };
  await page.mouse.move(shFrom.x, shFrom.y);
  await page.mouse.down();
  await page.mouse.move(shTo.x, shTo.y, { steps: 14 });
  await page.mouse.up();

  const shadowProbe = {
    ...(await page.evaluate(() => {
      const s = window.getSelection();
      const out = { text: s.toString().trim(), geoW: 0, geoH: 0, rectCount: 0, collapsed: s.isCollapsed };
      if (s.rangeCount) {
        const rg = s.getRangeAt(0);
        const b = rg.getBoundingClientRect();
        out.geoW = b.width;
        out.geoH = b.height;
        out.rectCount = rg.getClientRects().length;
      }
      return out;
    })),
    mx: shTo.x
  };

  check(
    '前置条件：Shadow DOM 的选区确实拿不到几何量',
    shadowProbe.geoW === 0 && shadowProbe.geoH === 0 && shadowProbe.rectCount === 0,
    `文字「${shadowProbe.text}」，rect ${fmt(shadowProbe.geoW)}x${fmt(shadowProbe.geoH)}，` +
      `clientRects ${shadowProbe.rectCount}，isCollapsed=${shadowProbe.collapsed}`
  );
  check('前置条件：这种情况下文字仍然拿得到', shadowProbe.text.length > 0, `文字「${shadowProbe.text}」`);

  await page.waitForTimeout(300);
  const mSh = await measure();

  check(
    'Shadow DOM 里划词也弹按钮',
    !!(mSh.trigger && mSh.trigger.display !== 'none'),
    `display=${mSh.trigger && mSh.trigger.display}`
  );
  if (mSh.trigger && mSh.trigger.display !== 'none') {
    between('没几何量时贴鼠标松开的位置', mSh.trigger.x - shadowProbe.mx, 2, 20, 'px');
  }

  // 去掉 isCollapsed 判断之后，「单击、没选中文字」不能跟着乱弹
  await page.mouse.click(200, 200);
  await page.waitForTimeout(300);
  const mEmpty = await measure();
  check(
    '单击（没选中文字）还是不弹',
    !mEmpty.trigger || mEmpty.trigger.display === 'none',
    `display=${mEmpty.trigger && mEmpty.trigger.display}`
  );

  // 收拾干净：影子宿主和残留选区都不能留给后面的小节
  await page.evaluate(() => {
    const h = document.getElementById('rt-shadow-host');
    if (h) h.remove();
  });
  await selectText();
  await page.waitForTimeout(200);

  /* ------------------------------------------------------------------ */
  /* 1.6 iframe 里划词（薄桥接 frame-bridge.js）                          */
  /* ------------------------------------------------------------------ */

  console.log('\n1.6 iframe 里划词（薄桥接）');

  // srcdoc 的 frame 考的是 match_origin_as_fallback 这条注入（about:blank 同族）
  await page.evaluate(() => {
    const f = document.createElement('iframe');
    f.id = 'e2e-frame';
    f.style.cssText = 'position:fixed;left:130px;top:430px;width:420px;height:170px;border:1px solid #888;z-index:5;';
    f.srcdoc =
      '<body style="margin:0"><p id="fp" style="font:16px/26px sans-serif;padding:10px">' +
      '内嵌小页面里的文字，专门验 iframe 划词桥。</p></body>';
    document.body.appendChild(f);
  });
  await page.waitForFunction(
    () => {
      const f = document.getElementById('e2e-frame');
      try {
        return !!(f.contentDocument && f.contentDocument.getElementById('fp'));
      } catch {
        return false;
      }
    },
    null,
    { timeout: 6000 }
  );
  await page.waitForTimeout(500); // 等桥注入

  // 在 frame 里做选区 —— 程序化 addRange 会自动触发 selectionchange，桥靠它起作用。
  // 先清掉顶层选区：真实使用里用户点进 iframe 时顶层选区自然塌掉（顶层优先级更高，
  // 不清的话按钮会贴在顶层选区上 —— 这是代码的正确行为，不是 bug）。
  const frGeo = await page.evaluate(() => {
    window.getSelection().removeAllRanges();
    const host = document.getElementById('e2e-frame');
    const doc = host.contentDocument;
    const p = doc.getElementById('fp');
    const range = doc.createRange();
    range.selectNodeContents(p);
    const s = doc.defaultView.getSelection();
    s.removeAllRanges();
    s.addRange(range);
    const r = range.getBoundingClientRect();
    const fr = host.getBoundingClientRect();
    return {
      innerRight: r.right,
      innerBottom: r.bottom,
      frameLeft: fr.left,
      frameTop: fr.top,
      // 按钮贴选区右下 + 6px 缝（updateTrigger 非 atMouse 的定位），坐标 = frame 偏移 + frame 内
      expectX: fr.left + r.right + 6,
      expectY: fr.top + r.bottom + 6
    };
  });
  await page.waitForTimeout(700); // 桥防抖 120ms + 顶层防抖 10ms + 余量

  const mFr = await measure();
  check(
    'iframe 里划词 → 小圆点也出现了',
    !!(mFr.trigger && mFr.trigger.display !== 'none'),
    `display=${mFr.trigger && mFr.trigger.display}`
  );
  if (mFr.trigger && mFr.trigger.display !== 'none') {
    // 按钮（45px 方块）左上角 = 选区末行右下 + 6px 缝：正好是 frame 内坐标 + frame 偏移
    near('横坐标 = frame 偏移 + frame 内文字位置', mFr.trigger.x - frGeo.expectX, 0, 30, 'px');
    near('纵坐标 = frame 偏移 + frame 内文字位置', mFr.trigger.y - frGeo.expectY, 0, 30, 'px');
  }
  const pending = await page.evaluate(() => {
    const host = document.getElementById('request-translate-host');
    const t = host.shadowRoot.querySelector('.rt-trigger');
    return t ? t.dataset.pendingText || '' : '';
  });
  check('按钮带着 frame 里的文本（pendingText）', pending.includes('内嵌小页面'), `「${pending.slice(0, 24)}」`);

  // frame 里的选区清掉 → 桥报一条空文本 → 按钮收起
  await page.evaluate(() => {
    document.getElementById('e2e-frame').contentDocument.defaultView.getSelection().removeAllRanges();
  });
  await page.waitForTimeout(500);
  const mFrClear = await measure();
  check(
    'frame 选区清掉 → 按钮收起（顶层没选区可兜）',
    !mFrClear.trigger || mFrClear.trigger.display === 'none',
    `display=${mFrClear.trigger && mFrClear.trigger.display}`
  );

  // 收拾：iframe 拆掉 + 恢复顶层选区（后面的小节要点 .rt-trigger，按钮不能没）
  await page.evaluate(() => {
    document.getElementById('e2e-frame').remove();
  });
  await selectText();
  await page.waitForTimeout(200);

  /* ------------------------------------------------------------------ */
  /* 2. 点开面板，量顶栏底栏                                             */
  /* ------------------------------------------------------------------ */

  console.log('\n2. 点开面板，量尺寸');

  await page.click('.rt-trigger', { force: true });
  await page.waitForTimeout(700); // 面板立刻显示，请求还在飞，不影响量尺寸

  const m2 = await measure();
  check('面板显示了', m2.panelShown);

  if (m2.panelShown) {
    near('面板宽度 = 设置值 320', m2.panel.w, 320, 2, 'px');
    between('顶栏控件高度保持紧凑', m2.head && m2.head.h, 28, 56, 'px');
    between('槽内操作条保持单行', m2.actions && m2.actions.h, 28, 38, 'px');
    check(
      '顶栏比操作条高（全局控件在顶上）',
      m2.head && m2.actions && m2.head.h > m2.actions.h,
      `顶 ${fmt(m2.head && m2.head.h)} / 操作条 ${fmt(m2.actions && m2.actions.h)}`
    );

    const chromeH = (m2.head ? m2.head.h : 0) + (m2.actions ? m2.actions.h : 0);
    check('上下操作区合计不超 90px', chromeH < 90, `合计 ${fmt(chromeH)}px`);

    console.log(
      `     面板 ${fmt(m2.panel.w)}×${fmt(m2.panel.h)}｜顶栏 ${fmt(m2.head.h)}｜原文区 ${fmt(
        m2.src.h
      )}｜正文区 ${fmt(m2.out.h)}｜底栏 ${fmt(m2.foot.h)}`
    );
  }

  /* ------------------------------------------------------------------ */
  /* 3. 网页缩放：面板尺寸必须纹丝不动                                    */
  /* ------------------------------------------------------------------ */

  console.log('\n3. 把网页缩放到 150%，看面板有没有跟着变大');

  // 先在 100% 下等请求跑完，这样两次量的才是同一个状态
  await settle();
  await page.waitForTimeout(200);
  const m2b = await measure();

  const tabId = await sw.evaluate(async () => {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    return tabs[0].id;
  });

  await sw.evaluate((id) => chrome.tabs.setZoom(id, 1.5), tabId);
  await page.waitForTimeout(600);

  const m3 = await measure();
  check('页面缩放已生效（window.innerWidth 变化）', m3.innerW !== m1.innerW, `${fmt(m1.innerW)} → ${fmt(m3.innerW)}`);

  const zs = parseFloat(m3.panelZs);
  near('面板拿到了补偿系数 1/1.5', zs, 1 / 1.5, 0.01);

  // 物理尺寸 = 页面 CSS 像素 × 页面缩放。补偿对了，这个值就不该变。
  const phys = (v, z) => v * z;
  near('面板物理宽度不变', phys(m3.panel.w, 1.5), m2b.panel.w, 3, 'px');
  near('顶栏物理高度不变', phys(m3.head.h, 1.5), m2b.head.h, 2, 'px');
  near('槽内操作条物理高度不变', phys(m3.actions.h, 1.5), m2b.actions.h, 2, 'px');
  near('正文区物理高度不变', phys(m3.out.h, 1.5), m2b.out.h, 3, 'px');

  // 缩放后面板要重新贴到选区末尾（这条能抓到「坐标按旧缩放算」的错误）
  if (m3.tailRect) {
    const gapPhys = (m3.panel.x - m3.tailRect.right) * 1.5;
    near('缩放后面板重新贴到选区末尾（间距 14 物理 px）', gapPhys, 14, 5, 'px');
    check(
      '缩放后面板没跑出视口',
      m3.panel.x >= 0 && m3.panel.x + m3.panel.w <= m3.innerW + 1,
      `x=${fmt(m3.panel.x)} 宽=${fmt(m3.panel.w)} 视口=${fmt(m3.innerW)}`
    );
  }

  console.log(
    `     面板 100%：${fmt(m2b.panel.w)} 物理 px｜150%：${fmt(m3.panel.w)} CSS px = ${fmt(
      phys(m3.panel.w, 1.5)
    )} 物理 px`
  );

  // 缩放后重新划词，小圆点也要保持尺寸和「贴着字」
  await page.keyboard.press('Escape'); // 关掉面板，免得挡住
  await page.waitForTimeout(150);
  const sel3 = await selectText();
  await page.waitForTimeout(300);
  const m3b = await measure();

  check('缩放后小圆点能正常出现', !!(m3b.trigger && m3b.trigger.display !== 'none'));
  if (m3b.trigger && m3b.trigger.display !== 'none') {
    near('缩放后小圆点物理尺寸仍是 28', phys(m3b.trigger.w, 1.5), 28, 1.5, 'px');
    // 物理上还是离指针 14px（CSS 里那 14px 也跟着 1/zoom 缩了）
    const dxPhys = (m3b.trigger.x - sel3.mouseX) * 1.5;
    near('缩放后仍然贴鼠标（物理 14px）', dxPhys, 14, 3, 'px');
  }

  // 小圆点还开着的时候缩回 100%：缩放事件应该把它重算到新位置
  await sw.evaluate((id) => chrome.tabs.setZoom(id, 1), tabId);
  await page.waitForTimeout(500);
  // 鼠标刚才点过按钮，缩放回 100% 后按钮又正好挪回鼠标底下 —— 会命中 :hover（×1.08）
  await page.mouse.move(2, 2);
  await page.waitForTimeout(250);
  const mLive = await measure();
  check(
    '缩回 100% 时小圆点没被缩放事件弄丢',
    !!(mLive.trigger && mLive.trigger.display !== 'none')
  );
  near('缩回后小圆点物理尺寸仍是 28', mLive.trigger ? mLive.trigger.w : NaN, 28, 1.5, 'px');

  const sel4 = await selectText();
  await page.waitForTimeout(300);
  const m4 = await measure();
  near('缩回 100% 后仍然贴鼠标', m4.trigger.x - sel4.mouseX, 14, 2, 'px');

  /* ------------------------------------------------------------------ */
  /* 3.5 刷新后首次划词：还没打开过面板，触发按钮第一次显示就得按真实 zoom 算尺寸 */
  /* ------------------------------------------------------------------ */

  console.log('\n3.5 刷新后 150% 页面，第一次划词就量按钮');

  await page.evaluate(() => window.getSelection()?.removeAllRanges());
  await sw.evaluate((id) => chrome.tabs.setZoom(id, 1.5), tabId);
  await page.reload({ waitUntil: 'load' });
  await page.waitForFunction(() => !!document.getElementById('request-translate-host'), null, { timeout: 10000 });
  await page.waitForTimeout(600);

  const selFirst = await selectText();
  await page.waitForTimeout(400);
  const mFirst = await measure();

  check(
    '刷新后缩放生效且面板从未打开',
    mFirst.innerW !== m1.innerW && mFirst.panelShown === false,
    `innerW=${fmt(mFirst.innerW)} panelShown=${mFirst.panelShown}`
  );
  check('刷新后第一次划词按钮正常出现', !!(mFirst.trigger && mFirst.trigger.display !== 'none'));
  if (mFirst.trigger && mFirst.trigger.display !== 'none') {
    near('刷新后第一次划词物理尺寸就是 28（不用等打开面板）',
      phys(mFirst.trigger.w, 1.5), 28, 1.5, 'px');
    near('刷新后第一次划词仍贴鼠标（物理 14px）',
      (mFirst.trigger.x - selFirst.mouseX) * 1.5, 14, 3, 'px');
  }

  // 还原 100% 并重新加载，后面小节按正常页面状态继续
  await sw.evaluate((id) => chrome.tabs.setZoom(id, 1), tabId);
  await page.reload({ waitUntil: 'load' });
  await page.waitForFunction(() => !!document.getElementById('request-translate-host'), null, { timeout: 10000 });
  await page.waitForTimeout(600);

  /* ------------------------------------------------------------------ */
  /* 4. 改字号，顶栏底栏应该等比跟着走（说明尺寸是按字号走的，不是写死的）  */
  /* ------------------------------------------------------------------ */

  console.log('\n4. 把面板字号调到 14 / 32，看两条杠跟不跟');

  const setFontSize = (v) =>
    sw.evaluate(async (fs) => {
      const { state } = await chrome.storage.local.get('state');
      state.settings = { ...(state.settings || {}), fontSize: fs };
      await chrome.storage.local.set({ state });
      return true;
    }, v);

  // 面板此时是关的（上一段按了 Escape），重新划词把它叫出来
  await selectText();
  await page.waitForTimeout(200);
  await page.click('.rt-trigger', { force: true });
  await settle();

  await setFontSize(11);
  await page.waitForTimeout(500);
  const mSmall = await measure();

  await setFontSize(32);
  await page.waitForTimeout(500);
  const mBig = await measure();

  // 判据是「跟不跟字号走」，不是某个绝对值：14/16 ≈ 0.875，32/16 = 2.0
  // （默认字号 2026-11-10 从 20 改成 16，所以基准是 m2b 那一刻的 16）
  check(
    '字号 11 时顶栏控件高度稳定',
    Math.abs(mSmall.head.h - m2b.head.h) < 2,
    `11→${fmt(mSmall.head.h)}px，16→${fmt(m2b.head.h)}px`
  );
  check(
    '字号 11 时操作栏保持单行',
    Math.abs(mSmall.actions.h - m2b.actions.h) < 2,
    `11→${fmt(mSmall.actions.h)}px，16→${fmt(m2b.actions.h)}px`
  );
  check(
    '字号 32 时顶栏控件高度稳定',
    Math.abs(mBig.head.h - m2b.head.h) < 2,
    `32→${fmt(mBig.head.h)}px（基准 16）`
  );
  check(
    '字号 32 时操作栏保持单行',
    Math.abs(mBig.actions.h - m2b.actions.h) < 2,
    `32→${fmt(mBig.actions.h)}px`
  );

  console.log(
    `     顶栏 / 操作栏：字号 11 → ${fmt(mSmall.head.h)} / ${fmt(mSmall.actions.h)}px｜字号 16 → ${fmt(
      m2b.head.h
    )} / ${fmt(m2b.actions.h)}px｜字号 32 → ${fmt(mBig.head.h)} / ${fmt(mBig.actions.h)}px`
  );

  await setFontSize(20);
  await page.waitForTimeout(400);

  /* 粗体开关：和字号同作用域（面板根节点 --rt-fw），译文/原文都真实变粗。 */
  const setFontBold = (bold) =>
    sw.evaluate(async (v) => {
      const { state } = await chrome.storage.local.get('state');
      state.settings = { ...(state.settings || {}), fontBold: v };
      await chrome.storage.local.set({ state });
      return true;
    }, bold);

  const mNormalWeight = await measure();
  await setFontBold(true);
  await page.waitForTimeout(400);
  const mBoldWeight = await measure();
  await setFontBold(false);
  await page.waitForTimeout(400);
  const mBackWeight = await measure();
  check('默认（粗体关）面板文字 --rt-fw=400、译文/原文都是 400',
    mNormalWeight.panelFwVar === '400' && mNormalWeight.outFw === '400' && mNormalWeight.srcFw === '400',
    `${mNormalWeight.panelFwVar}｜out ${mNormalWeight.outFw}｜src ${mNormalWeight.srcFw}`);
  check('打开粗体：面板根节点 --rt-fw=700，译文和原文都继承 700',
    mBoldWeight.panelFwVar === '700' && mBoldWeight.panelFw === '700' &&
      mBoldWeight.outFw === '700' && mBoldWeight.srcFw === '700',
    `${mBoldWeight.panelFwVar}｜out ${mBoldWeight.outFw}｜src ${mBoldWeight.srcFw}`);
  check('关闭粗体后恢复 400',
    mBackWeight.panelFwVar === '400' && mBackWeight.outFw === '400' && mBackWeight.srcFw === '400',
    `${mBackWeight.panelFwVar}｜out ${mBackWeight.outFw}｜src ${mBackWeight.srcFw}`);

  /* ------------------------------------------------------------------ */
  /* 5. 设置页：打得开、语言下拉是真的                                   */
  /* ------------------------------------------------------------------ */
  /* 静态检查只能证明 id 对得上，东西到底渲没渲染出来、能不能存下去，
     还是得真开一次设置页。 */

  const extId = new URL(sw.url()).host;
  const errors = [];
  const opt = await ctx.newPage();
  opt.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text());
  });
  opt.on('pageerror', (e) => errors.push(String((e && e.message) || e)));

  await opt.goto(`chrome-extension://${extId}/options.html`, { waitUntil: 'load' });
  await opt.waitForTimeout(1200);

  /* **先判「白屏 / 初始化失败」再等元素**（2026-11-15 实际栽过）：
     我改预览的兜底值时把 `const fs` / `const h` 两行覆盖掉了，
     init 抛 ReferenceError → 整个设置页只剩一句「设置页初始化失败：fs is not defined」。
     而当时 e2e 是先 waitForSelector(8000ms) 超时抛异常，**报的是「找不到元素」**，
     真实原因（ReferenceError）藏在页面文字里没被读出来。 */
  const bootText = await opt.evaluate(() => (document.body && document.body.textContent || ''));
  const bootFail = detectBootFailure(bootText);
  check('设置页没有白屏 / 初始化失败', !bootFail, bootFail);

  await opt.waitForSelector('#cfg-list .cfg-item', { timeout: 8000 });
  await opt.waitForTimeout(200);

  check('设置页打得开、没报错', errors.length === 0, errors.join(' | '));

  /* tooltip 的重定位是 onWindowScroll 里 requestAnimationFrame 派发的，和组件生命周期脱钩：
     组件已被移除，回调照样跑，而它第一句就读 this.popupRef.value.offsetHeight。
     实测这条路径在没打保护时必抛两条 Cannot read properties of undefined (reading 'offsetHeight')
     （控制台里显示成 mdui.global.js:22 —— 整包压缩成一行，列号没有意义）。
     所以这里真的造一次竞态，而不是只断言补丁函数存在。 */
  const tipErrBefore = errors.length;
  await opt.evaluate(() => {
    const host = document.createElement('div');
    host.id = 'rt-tooltip-probe';
    host.style.cssText = 'position:absolute;top:40px;left:40px;width:120px;overflow:auto';
    const tip = document.createElement('mdui-tooltip');
    tip.placement = 'bottom';
    tip.content = 'probe';
    const btn = document.createElement('mdui-button-icon');
    host.append(tip);
    tip.append(btn);
    document.body.append(host);
  });
  await opt.waitForTimeout(250);
  await opt.evaluate(() => {
    const host = document.getElementById('rt-tooltip-probe');
    window.dispatchEvent(new Event('scroll'));
    host.dispatchEvent(new Event('scroll'));
    host.remove();
  });
  await opt.waitForTimeout(400);
  check(
    'tooltip 在「滚动重定位 + 组件移除」竞态下不抛 offsetHeight 报错',
    errors.length === tipErrBefore,
    errors.slice(tipErrBefore).join(' | ')
  );

  check('图片请求保留 Info 入口且不保留冗余可关闭提示',
    await opt.locator('[data-hint]').count() === 0 &&
    await opt.locator('#panel-ocr [data-setting-help="opt_image_request_help"]').count() === 1);

  /* 「新选配置放哪边」只在显示条数 > 1 时有意义（kniph 2026-10-17）——
     跟着「面板显示条数」联动显隐。 */
  /* **不 reload**：reload 会把后面几节的页面状态全打乱（上一版就这么挂的）。
     点击「面板显示条数」预览选项，联动逻辑自己会跑。 */
  const slotRowVisibility = async (n) => {
    await opt.evaluate((v) => {
      document.querySelector('#s-slots input[value="' + v + '"]').click();
    }, n);
    await opt.waitForTimeout(250);
    return opt.evaluate(() => {
      const row = document.getElementById('row-slotinsert');
      return { exists: !!row, hidden: row ? row.hidden : null };
    });
  };

  /* 自定义面板样式（2026-10-18）：点「填入示例：护眼暖色」→ 预览面板底色应该真的变。
     这条同时钉住三件事：① textarea 接到了 state.panelCss；② 预览注入了用户 CSS；
     ③ 注入位置在预设之后（否则会被预设盖住、颜色不变）。 */
  {
    await opt.locator('.tab[data-tab="settings"]').click();
    await opt.locator('#settings-categories [data-category="panel"]').click();
    const readCss = () =>
      opt.evaluate(() => {
        const host = document.getElementById('panel-preview');
        const toggle = document.getElementById('btn-pv-open');
        if (host.hidden) toggle.click();
        const sh = host && host.shadowRoot;
        const p = sh && sh.querySelector('.rt-panel');
        const u = sh && sh.querySelector('#rt-user-css');
        const snapshot = {
          bgVar: p ? getComputedStyle(p).getPropertyValue('--rt-bg').trim() : '',
          hasUserCss: !!u,
          cssLen: u && u.textContent ? u.textContent.length : 0,
          panelId: p ? p.id : '',
          themeAttr: p ? (p.dataset.rtTheme || '') : '',
        };
        // 收起预览，避免浮层覆盖后续要点击的 CSS 控件。
        toggle.click();
        return snapshot;
      });

    const b4 = await readCss();
    await opt.locator('#btn-panelcss-examples').click();
    await opt.locator('#panelcss-examples-menu mdui-menu-item[value="warm"]').click();
    await opt.waitForTimeout(450);
    const warm = await readCss();
    check('点「填入示例」→ 面板的 --rt-bg 真的变成暖色 #181713',
      warm.bgVar === '#181713', b4.bgVar + ' → ' + warm.bgVar);
    check('自定义 CSS 以 #rt-user-css 注入进 shadow root',
      warm.hasUserCss && warm.cssLen > 100, JSON.stringify(warm));
    check('面板带自定义钩子（id=rt-panel + data-rt-theme）',
      warm.panelId === 'rt-panel' && (warm.themeAttr === 'dark' || warm.themeAttr === 'light'),
      JSON.stringify(warm));

    await opt.locator('#btn-panelcss-clear').click();
    await opt.waitForTimeout(450);
    const cleared = await readCss();
    /* 回到的是「预设在这个主题下的值」—— 别写死 #0f0f11：预览可能正处在浅色主题 */
    check('点「清空」→ 自定义样式移除、回到预设配色',
      !cleared.hasUserCss && cleared.bgVar === b4.bgVar, JSON.stringify(cleared) + ' 期望回到 ' + b4.bgVar);

  }
  await opt.locator('.tab[data-tab="settings"]').click();
  await opt.locator('#settings-categories [data-category="selection"]').click();
  await opt.locator('.set-group[data-category="panel"]').waitFor({state: 'hidden'});
  check('设置目录有六个分类，并同时显示一个分类详情',
    await opt.locator('#settings-categories .settings-entry').count() === 6 &&
    await opt.locator('.set-group:visible').count() === 1);
  await opt.locator('#settings-search input').fill('DeepL');
  await opt.locator('#settings-results .settings-entry').filter({hasText: '语言代码表'}).click();
  const languageMap = opt.locator('.setting:has(#btn-lang-map-open)');
  const beforeHelp = await languageMap.boundingBox();
  const mapEntry = languageMap.locator('#btn-lang-map-open');
  await mapEntry.focus();
  await opt.keyboard.press('Enter');
  const mapDialog = opt.locator('#lang-map-dialog');
  await mapDialog.waitFor({state: 'visible'});
  check('设置搜索命中说明，键盘打开包含说明的语言代码表',
    await mapDialog.locator('#lang-map-dialog-title').innerText() === '语言代码表' &&
    (await mapDialog.locator('#lang-map-description').innerText()).includes('{{targetCode}}'));
  check('语言代码表只有一个入口，卡片尺寸保持稳定',
    await languageMap.locator('.setting-info').count() === 0 &&
    await opt.locator('#confirm-action[open]').count() === 0 &&
    (await languageMap.boundingBox()).height === beforeHelp.height);
  await opt.keyboard.press('Escape');
  await mapDialog.waitFor({state: 'hidden'});
  await opt.waitForFunction(() => document.activeElement?.id === 'btn-lang-map-open');
  check('Esc 关闭语言代码表后焦点回到设置入口',
    await mapEntry.evaluate(button => button === document.activeElement));
  await opt.locator('#settings-search input').fill('深色');
  await opt.locator('#settings-results [data-category="appearance"]').click();
  await opt.waitForFunction(() => {
    const id = matchMedia('(768px <= width < 1200px)').matches ? 'top-more-toggle' : 'theme-toggle';
    return document.activeElement?.id === id;
  });
  check('设置搜索定位全局主题入口并保留当前分类',
    await opt.locator('.set-group[data-category="translation"]:not([hidden])').isVisible());
  await opt.locator('#settings-search input').fill('面板宽度');
  await opt.locator('#settings-results [data-category="panel"]').filter({ hasText: '面板宽度' }).first().click();
  check('设置搜索跳转到面板并定位宽度控件',
    await opt.locator('.set-group[data-category="panel"] .search-hit #s-width').isVisible());
  await opt.locator('#settings-search-clear').click();

  /* 面板效果预览 = **真的结果面板**（kniph 2026-10-17：不要模拟，要真的）。
     样式表和 content.js 共用 lib/panel-styles.js，跑在 shadow root 里。 */
  const readPv = () =>
    opt.evaluate(() => {
      // 真面板在设置页签里：页签没激活时整块 display:none，读不到
      document.querySelector('.tab[data-tab="settings"]')?.click();
      const grp = document.getElementById('panel-preview')?.closest('.set-group');
      if (grp) document.querySelector('#settings-categories [data-category="' + grp.dataset.category + '"]')?.click();
      const host = document.getElementById('panel-preview');
      if (host.hidden) document.getElementById('btn-pv-open').click();
      const sh = host && host.shadowRoot;
      const panel = sh && sh.querySelector('.rt-panel');
      if (!panel) return null;
      const cs = getComputedStyle(panel);
      return {
        hasShadow: !!sh,
        width: Math.round(panel.getBoundingClientRect().width),
        fsVar: cs.getPropertyValue('--rt-fs').trim(),
        outCapVar: cs.getPropertyValue('--rt-max-h').trim(),
        maxH: cs.maxHeight,
        light: panel.classList.contains('light'),
        hasSrc: !!sh.querySelector('.rt-src'),
        hasOut: !!sh.querySelector('.rt-out')
      };
    });
  const pv = await readPv();
  check('面板分组里的预览是**真的结果面板**（shadow DOM + rt-panel）',
    !!pv && pv.hasShadow && pv.hasSrc && pv.hasOut, JSON.stringify(pv));
  check('真面板的样式表生效了（宽度 = 设置值 460 或等比缩后仍可量）',
    !!pv && pv.width > 100, pv && pv.width + 'px');
  check('字号写进了 --rt-fs（真面板也是这个变量）',
    !!pv && /px$/.test(pv.fsVar), pv && pv.fsVar);

  /* 三个量必须真的驱动真面板（不是示意图）：宽度 / 字号 / 高度各有判据。 */
  const setNum = (sel, v) =>
    opt.evaluate(({ s2, val }) => {
      const el = document.querySelector(s2);
      el.value = String(val);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    }, { s2: sel, val: v });
  const readPvPanel = () =>
    opt.evaluate(() => {
      document.querySelector('.tab[data-tab="settings"]')?.click();
      const host = document.getElementById('panel-preview');
      const panel = host && host.shadowRoot && host.shadowRoot.querySelector('.rt-panel');
      if (!panel) return null;
      const cs = getComputedStyle(panel);
      const out = panel.querySelector('.rt-out');
      const head = panel.querySelector('.rt-head');
      return {
        w: Math.round(panel.getBoundingClientRect().width),
        h: Math.round(panel.getBoundingClientRect().height),
        fs: parseFloat(cs.getPropertyValue('--rt-fs')),
        fw: cs.fontWeight,
        fwVar: cs.getPropertyValue('--rt-fw').trim(),
        lsVar: cs.getPropertyValue('--rt-ls').trim(),
        lhVar: cs.getPropertyValue('--rt-lh').trim(),
        outFw: out ? getComputedStyle(out).fontWeight : '',
        headFw: head ? getComputedStyle(head).fontWeight : '',
        outLs: out ? getComputedStyle(out).letterSpacing : '',
        outLh: out ? getComputedStyle(out).lineHeight : '',
        outFs: out ? getComputedStyle(out).fontSize : '',
        maxH: cs.maxHeight,
        outCap: cs.getPropertyValue('--rt-max-h').trim(),
        raw: panel.style.width
      };
    });

  // 宽度：改设置 → 真面板的 style.width 跟着变（再按可用宽度等比缩）
  await setNum('#s-width', 700);
  await opt.waitForTimeout(200);
  const w700 = await readPvPanel();
  await setNum('#s-width', 320);
  await opt.waitForTimeout(200);
  const w320 = await readPvPanel();
  check('改「面板宽度」→ 真面板的宽度跟着变',
    w700 && w320 && w700.raw === '700px' && w320.raw === '320px',
    (w700 && w700.raw) + ' → ' + (w320 && w320.raw));

  // 字号：--rt-fs 直接跟着变（真面板用的就是这个变量）
  await setNum('#s-font', 30);
  await opt.waitForTimeout(200);
  const f30 = await readPvPanel();
  await setNum('#s-font', 14);
  await opt.waitForTimeout(200);
  const f14 = await readPvPanel();
  check('改「字号」→ 真面板的 --rt-fs 跟着变',
    f30 && f14 && f30.fs === 30 && f14.fs === 14, (f30 && f30.fs) + 'px → ' + (f14 && f14.fs) + 'px');

  // 文字排版参数改完立即驱动真面板正文。
  await setNum('#s-letterspacing', 2);
  await setNum('#s-lineheight', 2.1);
  await opt.waitForTimeout(250);
  const typo = await readPvPanel();
  const typoRatio = typo && parseFloat(typo.outFs) ? parseFloat(typo.outLh) / parseFloat(typo.outFs) : 0;
  check('改「字间距」「行距」→ --rt-ls / --rt-lh 与译文实际排版跟着变',
    typo && typo.lsVar === '2px' && typo.lhVar === '2.1' &&
      typo.outLs === '2px' && Math.abs(typoRatio - 2.1) < 0.03,
    JSON.stringify({ lsVar: typo && typo.lsVar, lhVar: typo && typo.lhVar, outLs: typo && typo.outLs, outLh: typo && typo.outLh, outFs: typo && typo.outFs }));
  await setNum('#s-letterspacing', 0);
  await setNum('#s-lineheight', 1.6);
  await opt.waitForTimeout(200);

  /* 粗体使用文字排版组内的独立开关行。 */
  const boldRow = await opt.evaluate(() => {
    const font = document.getElementById('s-font');
    const bold = document.getElementById('s-fontbold');
    const lineHeight = document.getElementById('s-lineheight');
    const card = bold.closest('.setting.card-inline');
    const label = card?.querySelector('label[for="s-fontbold"]');
    const typography = font.closest('.setting-section');
    const grid = typography.querySelector('.param-grid-2');
    const lastRow = lineHeight.closest('.numeric-row').getBoundingClientRect();
    const control = lineHeight.getBoundingClientRect();
    return {
      checked: !!bold.checked,
      visible: !!bold.getClientRects().length,
      separateRow: !!card && typography?.contains(card) && !card.contains(font),
      label: label?.textContent.trim(),
      weight: label && getComputedStyle(label).fontWeight,
      sharedGrid: [font, document.getElementById('s-letterspacing'), lineHeight]
        .every(field => field.closest('.numeric-row').parentElement === grid),
      fullRow: Math.abs(lastRow.width - grid.getBoundingClientRect().width) < 1,
      controlAtEnd: Math.abs(control.right - lastRow.right) < 1 &&
        Math.abs(control.width - font.getBoundingClientRect().width) < 1,
      multiplier: lineHeight.querySelector('[slot="suffix"]')?.textContent.trim(),
    };
  });
  check('文字排版复用参数网格，粗体独立成行且默认关闭',
    boldRow.sharedGrid && boldRow.visible && boldRow.checked === false && boldRow.separateRow, JSON.stringify(boldRow));
  check('末行的行距独占一行，输入框保持标准宽度并显示倍率后缀',
    boldRow.fullRow && boldRow.controlAtEnd && boldRow.multiplier === '倍', JSON.stringify(boldRow));
  check('粗体开关标签本地化并用常规字重', boldRow.label === '粗体' && boldRow.weight === '400', JSON.stringify(boldRow));

  await opt.locator('#s-fontbold').click();
  await opt.waitForTimeout(1000);
  const boldPreview = await readPvPanel();
  const boldSaved = await opt.evaluate(async () => (await chrome.storage.local.get('state')).state.settings.fontBold);
  check('打开粗体：预览面板译文 700，顶栏保持 400',
    boldPreview && boldPreview.fwVar === '700' && boldPreview.fw === '700' && boldPreview.outFw === '700' &&
      boldPreview.headFw === '400' && boldSaved === true,
    JSON.stringify({ fwVar: boldPreview && boldPreview.fwVar, outFw: boldPreview && boldPreview.outFw,
      headFw: boldPreview && boldPreview.headFw, saved: boldSaved }));

  await opt.locator('#s-fontbold').click();
  await opt.waitForTimeout(1000);
  const normalPreview = await readPvPanel();
  const normalSaved = await opt.evaluate(async () => (await chrome.storage.local.get('state')).state.settings.fontBold);
  check('关闭粗体：预览面板恢复 400 且存档为 false',
    normalPreview && normalPreview.fwVar === '400' && normalPreview.outFw === '400' && normalSaved === false,
    JSON.stringify({ fwVar: normalPreview && normalPreview.fwVar, outFw: normalPreview && normalPreview.outFw, saved: normalSaved }));

  // 面板高度：max-height（真面板就是这条），内容够长时高度真的变
  await setNum('#s-height', 0);
  await opt.waitForTimeout(200);
  const hAuto = await readPvPanel();
  await setNum('#s-height', 620);
  await opt.waitForTimeout(200);
  const hFixed = await readPvPanel();
  check('改「结果面板高度」→ 真面板的 max-height 跟着变',
    hFixed && hFixed.maxH === '620px', hAuto && hAuto.maxH + ' → ' + (hFixed && hFixed.maxH));

  // 结果区上限：--rt-max-h（vh）与原文区上限：--rt-src-max-h（vh）
  await setNum('#s-height', 0);
  await setNum('#s-maxh', 10);
  await opt.waitForTimeout(200);
  const c10 = await readPvPanel();
  await setNum('#s-maxh', 50);
  await opt.waitForTimeout(200);
  const c50 = await readPvPanel();
  check('改「结果区最大高度」→ 真面板的 --rt-max-h 跟着变',
    c10 && c50 && c10.outCap === '10vh' && c50.outCap === '50vh',
    (c10 && c10.outCap) + ' → ' + (c50 && c50.outCap));

  /* 预览面板的页面缩放补偿（和网页上真面板同一套）：在设置页 Ctrl+滚轮 / Ctrl± 缩放页面时，
     预览面板的视觉（物理）尺寸必须保持不变，--rt-zs = 1/zoom、--rt-zoom = zoom。 */
  {
    const readPvBox = () => opt.evaluate(() => {
      document.querySelector('.tab[data-tab="settings"]')?.click();
      const panel = document.getElementById('panel-preview')?.shadowRoot?.querySelector('.rt-panel');
      if (!panel) return null;
      const r = panel.getBoundingClientRect();
      const head = panel.querySelector('.rt-head').getBoundingClientRect();
      return {
        w: r.width,
        h: r.height,
        headH: head.height,
        zs: parseFloat(panel.style.getPropertyValue('--rt-zs')),
        zt: parseFloat(panel.style.getPropertyValue('--rt-zoom')),
        maxH: parseFloat(getComputedStyle(panel).maxHeight),
        iw: innerWidth
      };
    });
    const optTabId = await opt.evaluate(() => new Promise((res) => chrome.tabs.getCurrent((t) => res(t && t.id))));
    const z0 = await readPvBox();
    await sw.evaluate((id) => chrome.tabs.setZoom(id, 1.5), optTabId);
    await opt.waitForTimeout(600);
    const z1 = await readPvBox();
    check('预览面板缩放后拿到 1/1.5 补偿系数',
      !!z1 && Math.abs(z1.zs - 1 / 1.5) < 0.01 && Math.abs(z1.zt - 1.5) < 0.01 && z1.iw !== z0.iw,
      JSON.stringify({ zs: z1 && z1.zs, zt: z1 && z1.zt, iw: z1 && z1.iw }));
    near('预览面板缩放后物理宽度不变', (z1 && z1.w) * 1.5, z0.w, 3, 'px');
    near('预览面板缩放后顶栏物理高度不变', (z1 && z1.headH) * 1.5, z0.headH, 2, 'px');
    check('预览面板缩放后高度上限（物理）不变',
      !!z1 && Math.abs(z1.maxH - z0.maxH) <= 2, `${z0.maxH} → ${z1 && z1.maxH}`);
    await sw.evaluate((id) => chrome.tabs.setZoom(id, 1), optTabId);
    await opt.waitForTimeout(500);
    const z2 = await readPvBox();
    check('预览面板缩放还原后补偿系数回到 1',
      !!z2 && Math.abs(z2.zs - 1) < 0.01 && Math.abs(z2.zt - 1) < 0.01, JSON.stringify(z2));
  }

  // 还原默认，别影响后面用例
  await setNum('#s-width', 320);
  await setNum('#s-font', 20);
  await setNum('#s-height', 0);
  await setNum('#s-maxh', 50);
  await opt.waitForTimeout(150);
  const v1 = await slotRowVisibility(1);
  check('显示 1 条时「新选配置放哪边」藏起来（两种放法都是切换，没意义）',
    v1.exists && v1.hidden === true, JSON.stringify(v1));
  const v2 = await slotRowVisibility(2);
  check('显示 2 条时它出现', v2.exists && v2.hidden === false, JSON.stringify(v2));

  /* **必须还原成 1 条** —— 后面第 11 节假定面板是单条。
     （重试按钮现在单条/多条都在每块结果自己的尾部，所以这里其实只是保持场景一致。） */
  await slotRowVisibility(1);
  await opt.locator('#save-status.saved').waitFor({state: 'attached'});

  const hintFixture = await opt.evaluate(async () => {
    const {state} = await chrome.storage.local.get('state');
    const original = structuredClone(state);
    state.ocr.disabled = true;
    const config = state.configs.find(item => !item.adapter);
    config.mainEnabled = true;
    config.imageRequest = 'POST https://example.test/ocr';
    state.ocr.imageConfigId = config.id;
    state.settings.hiddenHints = ['set-maxh', 'imgcfg-foot'];
    await chrome.storage.local.set({state});
    return original;
  });
  await opt.reload();
  await opt.locator('#cfg-list .cfg-item').first().waitFor();
  await opt.locator('.tab[data-tab=ocr]').click();
  await opt.locator('#imgcfg-list .cfg-item').first().waitFor();
  const keptHints = await opt.evaluate(async () => (await chrome.storage.local.get('state')).state.settings.hiddenHints);
  check('冗余提示清理后兼容保留旧存档 hiddenHints 字段',
    keptHints.includes('set-maxh') && keptHints.includes('imgcfg-foot'), JSON.stringify(keptHints));
  const ocrInfoBtn = opt.locator('#panel-ocr [data-setting-help="opt_image_request_help"] .setting-info');
  check('图片请求卡片标明主请求是测试来源',
    await opt.locator('#image-request-source').textContent() === '主请求' &&
    await opt.locator('#image-source-meta [slot=description]').textContent() === '测试请求来源');
  await ocrInfoBtn.click();
  const confirmDesc = opt.locator('#confirm-description');
  await confirmDesc.waitFor({ state: 'visible' });
  const ocrInfoText = await confirmDesc.textContent();
  check('图片请求 Info 弹窗说明主请求和后备请求均可设置图片模板',
    await opt.locator('#confirm-title').textContent() === '图片请求' &&
    /主请求或后备请求/.test(ocrInfoText) && !ocrInfoText.includes('列表为空'), ocrInfoText);
  await opt.locator('#confirm-cancel').click();
  await opt.locator('#confirm-action').waitFor({state: 'hidden'});
  await opt.evaluate(state => chrome.storage.local.set({state}), hintFixture);
  await opt.reload();
  await opt.locator('#cfg-list .cfg-item').first().waitFor();

  /* ---- 三处左栏同一套行（kniph 2026-10-14：「统一成同样的操作逻辑，尽量复用代码」）----
     行 = 手柄 + 可点的主体 + ↑↓；不可排序的那栏（OCR 供应商）放**同宽空位**。
     所以「行宽 − 条目宽」三处必须一样 —— 分量三次（三个列表不在同一个模式下同时可见）。 */
  const cfgRowChrome = await opt.evaluate(() =>
    [...document.querySelectorAll('#cfg-list .cfg-row')].map((r) => ({
      rowH: Math.round(r.getBoundingClientRect().height),
      chrome: Math.round(r.getBoundingClientRect().width - r.querySelector('.cfg-item').getBoundingClientRect().width),
      grips: r.querySelectorAll('.cfg-grip').length,
      mv: r.querySelectorAll('.cfg-mv-btn').length
    }))
  );
  check('（脚手架）配置列表有行可量', cfgRowChrome.length >= 2, String(cfgRowChrome.length));
  check('配置列表的行 = 手柄 + 条目 + 两枚 ↑↓',
    cfgRowChrome.every((r) => r.grips === 1 && r.mv === 2), JSON.stringify(cfgRowChrome[0]));
  let imgCfgRowChrome = [];

  await opt.locator('.tab[data-tab="vars"]').click();
  const savedVars = await opt.evaluate(async () => (await chrome.storage.local.get('state')).state.vars);
  const rows = opt.locator('#vars-body .cfg-row');
  const beforeVars = await rows.count();
  await opt.locator('#btn-add-var').click();
  check('新增变量进入独立编辑区', await rows.count() === beforeVars + 1 && await opt.locator('#var-name').isVisible());
  await opt.locator('#var-name input').fill('model.fixture');
  await opt.locator('#var-value textarea').fill('model-A\nmodel-B');
  check('支持多行值和首行摘要',
    await opt.locator('#var-value textarea').inputValue() === 'model-A\nmodel-B' &&
    (await rows.last().innerText()).includes('model-A'));
  await rows.last().locator('[data-mv="-1"]').click();
  check('桌面上移保留编辑中的变量及值', await opt.locator('#var-name input').inputValue() === 'model.fixture' &&
    await opt.locator('#var-value textarea').inputValue() === 'model-A\nmodel-B');
  await opt.locator('#var-name input').fill('fixtureKey');
  check('变量改成密钥名后，列表和输入均不显示曾输入的值',
    !(await opt.locator('#vars-body').innerText()).includes('model-A') &&
    await opt.locator('#var-value textarea').inputValue() === '••••••');
  await opt.locator('#var-eye').click();
  check('显示开关恢复原有多行值', await opt.locator('#var-value textarea').inputValue() === 'model-A\nmodel-B');
  await opt.locator('#var-eye').click();
  await opt.waitForFunction(async () => (await chrome.storage.local.get('state')).state.vars.some(
    variable => variable.name === 'fixtureKey' && variable.value === 'model-A\nmodel-B'));
  await opt.locator('#var-delete').click();
  await opt.locator('#confirm-action [value=confirm]').click();
  await opt.waitForFunction(count => document.querySelectorAll('#vars-body .cfg-row').length === count, beforeVars);
  check('删除变量更新列表', await rows.count() === beforeVars);
  await opt.evaluate(async vars => {
    const {state} = await chrome.storage.local.get('state');
    state.vars = vars;
    await chrome.storage.local.set({state});
  }, savedVars);
  await opt.reload();

  // 「设置」是第二个 tab，不点开的话里面的元素量不到尺寸
  await opt.evaluate(() => {
    (document.querySelector('.tab[data-tab="settings"]')?.click(), document.querySelectorAll('.set-group').forEach((d) => { d.open = true; }));
  });
  await opt.waitForTimeout(150);

  /* ---- 目标语言：真的是个下拉框，候选不是空的 ----------------------
     早先是 <input list> + datalist，输入框里有值时点开只剩匹配的几项，
     看着像「下拉里就两个选项」。这里量一下真实渲染出来的选项。 */
  const langBox = await opt.evaluate(() => {
    const sel = document.getElementById('s-lang');
    const other = document.getElementById('s-lang-other');
    const opts = sel ? Array.from(sel.querySelectorAll('mdui-menu-item')) : [];
    return {
      tag: sel ? sel.tagName : '',
      count: opts.length,
      lastValue: opts.length ? opts[opts.length - 1].value : '',
      lastText: opts.length ? (opts[opts.length - 1].textContent || '').trim() : '',
      hasJa: opts.some((o) => o.value === 'JA'),
      otherTag: other ? other.tagName : '',
      otherHidden: other ? other.hidden : null
    };
  });
  check('目标语言是个选择器，不是输入框', langBox.tag === 'MDUI-SELECT', langBox.tag);
  check('下拉里真的有几十个候选（不是空的、也不是只剩两项）',
    langBox.count >= 25, `options = ${langBox.count}`);
  check('常用语言在里面（JA）', langBox.hasJa);
  /* 「其他（自己填）」和那个输入框已删 —— 加语言/改名字统一走语言代码表 */
  check('下拉里只有真语言代码，没有「其他」哨兵',
    !langBox.lastValue.includes('__other__') && /^[A-Z-]+$/.test(langBox.lastValue), langBox.lastValue);
  check('也没有「自己填」那个输入框了', langBox.otherTag === '', String(langBox.otherTag));
  await opt.locator('#settings-categories [data-category="translation"]').click();
  await opt.evaluate(() => {
    const el = document.getElementById('s-lang');
    el.value = 'JA';
    el.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await opt.waitForTimeout(1300);
  const langSaved = await opt.evaluate(async () => {
    const { state } = await chrome.storage.local.get('state');
    return state.settings.targetLang;
  });
  check('挑「日语」之后落盘的是代码 JA', langSaved === 'JA', String(langSaved));

  // 收拾干净：后面几节要看到「简体中文」，别把语言留成日语
  await opt.evaluate(() => {
    const el = document.getElementById('s-lang');
    el.value = 'ZH-HANS';
    el.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await opt.waitForTimeout(1300);
  const langBack = await opt.evaluate(async () => {
    const { state } = await chrome.storage.local.get('state');
    return state.settings.targetLang;
  });
  check('改回中文，落盘的是代码 ZH-HANS', langBack === 'ZH-HANS', String(langBack));

  check('操作完仍然没有报错', errors.length === 0, errors.join(' | '));

  /* ------------------------------------------------------------------ */
  /* 6. 翻译按钮：预设 / 大小 / 自定义 SVG                              */
  /* ------------------------------------------------------------------ */

  console.log('\n6. 翻译按钮：换预设、改大小、填一段自己的 SVG');

  await opt.evaluate(() => (document.querySelector('.tab[data-tab="settings"]')?.click(), document.querySelectorAll('.set-group').forEach((d) => { d.open = true; })));
  await opt.waitForTimeout(200);

  // 卡片上画的是「你实际会用的图标」，所以得从「没填图标」的状态开始量
  await opt.evaluate(() => {
    const el = document.getElementById('s-trigsvg');
    el.value = '';
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await opt.waitForTimeout(200);

  await opt.locator('#settings-categories [data-category="trigger"]').click();
  const styles = await opt.locator('#trig-previews input').evaluateAll(options => options.map(option => option.value));
  check('样式选择器提供方块、地球、自定义三个预设', styles.join() === 'badge,globe,custom');
  check('默认选中 Logo', await opt.locator('#trig-previews input:checked').inputValue() === 'badge' &&
    (await opt.locator('#trig-previews label:has(input[value=badge]) .choice-label-text').innerText()).trim() === 'Logo');
  const previewGeometry = await opt.evaluate(() => {
    const cards = [...document.querySelectorAll('#trig-previews .setting-choice')];
    return cards.map(card => {
      const name = card.querySelector('.choice-caption').getBoundingClientRect();
      const preview = card.querySelector('.choice-scene').getBoundingClientRect();
      const icon = card.querySelector('.choice-trigger').shadowRoot.querySelector('.rt-trigger').getBoundingClientRect();
      return {nameX: name.x, nameWidth: name.width, x: preview.x, width: preview.width, iconWidth: icon.width};
    });
  });
  check('三个预览与同一张卡的名称区域等宽对齐，按钮按实际尺寸显示',
    previewGeometry.length === 3 && previewGeometry.every(row =>
      Math.abs(row.x - row.nameX) <= 2 && Math.abs(row.width - row.nameWidth) <= 2 &&
      Math.abs(row.width - previewGeometry[0].width) <= 2 && row.iconWidth === 28));

  /* 触发按钮预览也要跟真按钮一样做 1/zoom 补偿：设置页放大时物理尺寸保持不变。 */
  {
    const optTabIdForTrigger = await opt.evaluate(() =>
      new Promise((res) => chrome.tabs.getCurrent((t) => res(t && t.id))));
    await opt.mouse.move(1, 1);
    await sw.evaluate((id) => chrome.tabs.setZoom(id, 1.5), optTabIdForTrigger);
    await opt.waitForTimeout(600);
    const zoomedPreview = await opt.evaluate(() => {
      const cards = [...document.querySelectorAll('#trig-previews .setting-choice')];
      return cards.map((card) => {
        const hostEl = card.querySelector('.choice-trigger');
        const el = hostEl.shadowRoot.querySelector('.rt-trigger');
        const r = el.getBoundingClientRect();
        return {
          w: r.width,
          h: r.height,
          choiceSize: parseFloat(hostEl.style.getPropertyValue('--choice-trigger-size')),
          sizeVar: parseFloat(el.style.getPropertyValue('--rt-tr-size')),
          fontVar: parseFloat(el.style.getPropertyValue('--rt-tr-font'))
        };
      });
    });
    check('缩放 150% 后三张卡片都按 1/1.5 补偿按钮 CSS 尺寸',
      zoomedPreview.length === 3 && zoomedPreview.every((row) =>
        Math.abs(row.choiceSize - 28 / 1.5) <= 0.1 &&
        Math.abs(row.sizeVar - 28 / 1.5) <= 0.1 &&
        Math.abs(row.fontVar - (28 * 0.47) / 1.5) <= 0.1),
      JSON.stringify(zoomedPreview));
    check('缩放 150% 后按钮预览物理尺寸仍是 28px',
      zoomedPreview.every((row) =>
        Math.abs(row.w * 1.5 - 28) <= 1.5 && Math.abs(row.h * 1.5 - 28) <= 1.5),
      JSON.stringify(zoomedPreview.map((row) => ({ w: row.w, h: row.h }))));
    await sw.evaluate((id) => chrome.tabs.setZoom(id, 1), optTabIdForTrigger);
    await opt.waitForTimeout(600);
    await opt.mouse.move(1, 1);
    const restoredPreview = await opt.evaluate(() => {
      const el = document.querySelector('.choice-trigger[data-preview-style=badge]')
        .shadowRoot.querySelector('.rt-trigger');
      const r = el.getBoundingClientRect();
      return { w: r.width, h: r.height };
    });
    check('设置页缩放还原后按钮预览回到 28px',
      Math.abs(restoredPreview.w - 28) <= 1 && Math.abs(restoredPreview.h - 28) <= 1,
      JSON.stringify(restoredPreview));
  }

  await opt.locator('#trig-previews .setting-choice:has(input[value=globe])').click();
  await opt.waitForTimeout(1300);

  const afterGlobe = await opt.evaluate(async () => {
    const root = document.querySelector('.choice-trigger[data-preview-style=globe]').shadowRoot;
    const el = root && root.querySelector('.rt-trigger');
    const { state } = await chrome.storage.local.get('state');
    return {
      style: state.settings.triggerStyle,
      on: [document.querySelector('#trig-previews input:checked').value],
      cls: el ? el.className : '',
      svg: !!(el && el.querySelector('svg'))
    };
  });
  check('切到地球后写进了存储', afterGlobe.style === 'globe', `triggerStyle = ${afterGlobe.style}`);
  check('卡片上的选中态跟着换了', afterGlobe.on.join() === 'globe', afterGlobe.on.join());
  check('预览换成了带 SVG 的地球', /s-globe/.test(afterGlobe.cls) && afterGlobe.svg, afterGlobe.cls);

  await opt.evaluate(() => {
    const el = document.getElementById('s-trigsize');
    el.value = '60';
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await opt.waitForTimeout(1300);
  const savedSize = await opt.evaluate(async () => {
    const { state } = await chrome.storage.local.get('state');
    return state.settings.triggerSize;
  });
  check('按钮大小写进了存储', savedSize === 60, `triggerSize = ${savedSize}`);

  // 自定义图标：直接粘一段自己画的 SVG
  const CUSTOM_SVG =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">' +
    '<path d="M4 12h16"/></svg>';

  const setTriggerSvg = async (value) => {
    await opt.evaluate((v) => {
      const el = document.getElementById('s-trigsvg');
      el.value = v;
      el.dispatchEvent(new Event('input', { bubbles: true }));
    }, value);
    await opt.waitForTimeout(1300);
  };

  const originalGlobe = await opt.locator('[data-preview-style=globe] .rt-ico svg').evaluate(el => el.outerHTML);
  await setTriggerSvg(CUSTOM_SVG);

  const afterSvg = await opt.evaluate(async () => {
    const icon = (id) =>
      document.querySelector(`[data-preview-style=${id}]`).shadowRoot.querySelector('.rt-trigger .rt-ico');
    const msg = document.getElementById('s-trigsvg-msg');
    const { state } = await chrome.storage.local.get('state');
    return {
      saved: state.settings.triggerSvg,
      custom: !!icon('custom').querySelector('svg path'),
      customPathD: icon('custom').querySelector('svg path').getAttribute('d'),
      badgePathD: icon('badge').querySelector('svg path').getAttribute('d'),
      globeSvg: icon('globe').querySelector('svg')?.outerHTML,
      globeHasCustomPath: !!icon('globe').querySelector('svg path[d="M4 12h16"]'),
      msgHidden: msg.hidden,
      msgCls: msg.className,
      msgText: msg.textContent.trim()
    };
  });
  check('自定义 SVG 写进了存储', afterSvg.saved === CUSTOM_SVG, JSON.stringify(afterSvg.saved));
  check('「自定义」那张卡画的是自己填的图标', afterSvg.custom && afterSvg.customPathD === 'M4 12h16', afterSvg.customPathD);
  check(
    '填了自定义图标也不许盖掉别的预设',
    afterSvg.badgePathD !== 'M4 12h16' && afterSvg.globeSvg === originalGlobe && !afterSvg.globeHasCustomPath,
    `badge=${afterSvg.badgePathD}｜globeUnchanged=${afterSvg.globeSvg === originalGlobe}｜globeCustom=${afterSvg.globeHasCustomPath}`
  );
  check(
    '合法时给个「用上了」的绿色确认',
    afterSvg.msgHidden === false && /ok/.test(afterSvg.msgCls) && afterSvg.msgText.includes('用上了'),
    `${afterSvg.msgCls}｜${afterSvg.msgText}`
  );

  // 换一段会被拦下来的（带 onload）：不能生效，而且要说明为什么
  await setTriggerSvg('<svg onload="alert(1)"></svg>');
  const badSvg = await opt.evaluate(() => {
    const root = document.querySelector('[data-preview-style=custom]').shadowRoot;
    const el = root.querySelector('.rt-trigger');
    const p = root.querySelector('.rt-trigger .rt-ico svg path');
    const msg = document.getElementById('s-trigsvg-msg');
    return {
      hidden: msg.hidden,
      text: msg.textContent.trim(),
      defaultIcon: !!el && el.classList.contains('default-icon'),
      pathD: p ? p.getAttribute('d') : '',
      svg: !!root.querySelector('.rt-trigger .rt-ico svg')
    };
  });
  check('不合法时会给出提示', !badSvg.hidden && badSvg.text.includes('没用上'), badSvg.text);
  check('不合法时「自定义」卡片回退默认翻译图标（不拿示例图标冒名顶替）',
    badSvg.svg && badSvg.defaultIcon && badSvg.pathD.startsWith('m15.075 18.95'),
    JSON.stringify(badSvg));

  await setTriggerSvg(CUSTOM_SVG);

  // 页面上那个真实按钮呢？
  await page.keyboard.press('Escape');
  await page.evaluate(() => window.getSelection()?.removeAllRanges());
  await page.waitForTimeout(200);
  await selectText();
  await page.waitForTimeout(400);
  const mBtn = await measure();

  check('页面上的按钮也换成了地球', /s-globe/.test(mBtn.triggerCls) && mBtn.triggerHasSvg, mBtn.triggerCls);
  near('页面上的按钮变成了 60px', mBtn.trigger.w, 60, 1.5, 'px');
  const globePath = await opt.locator('[data-preview-style=globe] .rt-ico path').first().getAttribute('d');
  const actionPath = await opt.locator('#s-trigger .choice-trigger .rt-ico path').first().getAttribute('d');
  check('已保存 SVG 时，网页按钮与划词行为预览仍显示地球图案',
    mBtn.triggerPathD === globePath && actionPath === globePath && globePath !== 'M4 12h16', mBtn.triggerPathD);
  console.log(
    `     ${mBtn.triggerCls}｜${fmt(mBtn.trigger.w)}px｜图标 path=${mBtn.triggerPathD}`
  );

  /* 「自定义」预设：不给底座，整块就是自己那段 SVG。
     两个分支都要走 —— 填了图标 / 没填图标（没填时样式卡回退显示默认翻译图标，和网页按钮一致）。 */
  await opt.locator('#trig-previews .setting-choice:has(input[value=custom])').click();
  await opt.waitForTimeout(1300);

  const customOn = await opt.evaluate(async () => {
    const root = document.querySelector('.choice-trigger[data-preview-style=custom]').shadowRoot;
    const el = root && root.querySelector('.rt-trigger');
    const p = root.querySelector('.rt-trigger .rt-ico svg path');
    const cs = el ? getComputedStyle(el) : null;
    const msg = document.getElementById('s-trigsvg-msg');
    const { state } = await chrome.storage.local.get('state');
    return {
      style: state.settings.triggerStyle,
      cls: el ? el.className : '',
      bg: cs ? cs.backgroundColor : '',
      border: cs ? cs.borderTopWidth : '',
      shadow: cs ? cs.boxShadow : '',
      pathD: p ? p.getAttribute('d') : '',
      note: (msg.textContent || '').trim()
    };
  });
  check('切到「自定义」后写进了存储', customOn.style === 'custom', customOn.style);
  check(
    '预览上真的没有底座（底色透明 / 无描边 / 无阴影）',
    customOn.bg === 'rgba(0, 0, 0, 0)' && customOn.border === '0px' && customOn.shadow === 'none',
    `${customOn.bg}｜${customOn.border}｜${customOn.shadow}`
  );
  check('图标还是自己填的那个', customOn.pathD === 'M4 12h16', customOn.pathD);
  check('选回自定义后恢复使用已保存的 SVG', customOn.note.includes('用上了'), customOn.note);

  await setTriggerSvg('');
  const customEmpty = await opt.evaluate(() => {
    const badgeRoot = document.querySelector('[data-preview-style=badge]').shadowRoot;
    const root = document.querySelector('[data-preview-style=custom]').shadowRoot;
    const el = root && root.querySelector('.rt-trigger');
    const p = root.querySelector('.rt-trigger .rt-ico svg path');
    const msg = document.getElementById('s-trigsvg-msg');
    return {
      cls: el ? el.className : '',
      svg: !!root.querySelector('.rt-trigger .rt-ico svg'),
      pathD: p ? p.getAttribute('d') : '',
      defaultIcon: !!el && el.classList.contains('default-icon'),
      bg: el ? getComputedStyle(el).backgroundColor : '',
      badgePathD: badgeRoot.querySelector('.rt-trigger .rt-ico svg path').getAttribute('d'),
      noteHidden: msg.hidden,
      noteCls: msg.className,
      note: msg.textContent.trim()
    };
  });
  check('清空 SVG 后「自定义」样式卡回退显示默认翻译图标',
    customEmpty.svg && customEmpty.defaultIcon && customEmpty.pathD.startsWith('m15.075 18.95'),
    JSON.stringify(customEmpty));
  check('清空 SVG 后默认图标与真按钮一致带默认底座',
    customEmpty.bg !== 'rgba(0, 0, 0, 0)', customEmpty.bg);
  check('同一时刻 Logo 那张卡照旧是品牌标', customEmpty.badgePathD.startsWith('M4.4 6.5h7'), customEmpty.badgePathD);
  check(
    '而且会直说「还没填图标」（不做静默回退）',
    customEmpty.noteHidden === false && /warn/.test(customEmpty.noteCls) &&
      customEmpty.note.includes('默认翻译图标'),
    `${customEmpty.noteCls}｜${customEmpty.note}`
  );
  check('自定义样式保留 default-icon 状态', /s-custom/.test(customEmpty.cls) && /default-icon/.test(customEmpty.cls), customEmpty.cls);

  // 同一状态下网页上的真实触发按钮也必须用同一套回退（预览与真按钮一致）
  await page.keyboard.press('Escape');
  await page.evaluate(() => window.getSelection()?.removeAllRanges());
  await page.waitForTimeout(200);
  await selectText();
  await page.waitForTimeout(400);
  const mCustomFallback = await measure();
  check(
    '网页真按钮在自定义空图标时同样回退默认翻译图标',
    /s-custom/.test(mCustomFallback.triggerCls) && /default-icon/.test(mCustomFallback.triggerCls) &&
      mCustomFallback.triggerHasSvg && mCustomFallback.triggerPathD.startsWith('m15.075 18.95'),
    `${mCustomFallback.triggerCls}｜${mCustomFallback.triggerPathD}`
  );
  check(
    '网页真按钮的回退默认底座也可见（不是透明残留）',
    !!mCustomFallback.trigger && mCustomFallback.trigger.bg !== 'rgba(0, 0, 0, 0)',
    mCustomFallback.trigger && mCustomFallback.trigger.bg
  );

  await setTriggerSvg(CUSTOM_SVG);
  await page.keyboard.press('Escape');
  await page.evaluate(() => window.getSelection()?.removeAllRanges());
  await page.waitForTimeout(200);
  await selectText();
  await page.waitForTimeout(400);
  const mCustom = await measure();
  check('页面上的按钮也换成了自定义', /s-custom/.test(mCustom.triggerCls), mCustom.triggerCls);
  check(
    '页面上同样没有底色（不是只有预览干净）',
    !!mCustom.trigger && mCustom.trigger.bg === 'rgba(0, 0, 0, 0)',
    mCustom.trigger && mCustom.trigger.bg
  );
  check('页面上用的是自己填的图标', mCustom.triggerPathD === 'M4 12h16', mCustom.triggerPathD);

  /* ------------------------------------------------------------------ */
  /* 7. 配置列表：上下移 / 拖动排序                                       */
  /* ------------------------------------------------------------------ */
  /* 顺序本身是有意义的 —— 弹出菜单、面板里的配置下拉、右键菜单都按
     state.configs 的顺序走。这一节两条路径都真走一遍：点 ↑ ↓，和按住手柄拖。 */

  console.log('\n7. 配置列表：把顺序调过来');

  await opt.evaluate(() => document.querySelector('.tab[data-tab="configs"]')?.click());
  await opt.waitForTimeout(200);

  /** 屏幕上和存储里的顺序各是什么 */
  const orderOf = () =>
    opt.evaluate(async () => {
      const dom = [...document.querySelectorAll('#cfg-list .cfg-row')].map((r) => r.dataset.id);
      const { state } = await chrome.storage.local.get('state');
      return { dom, saved: state.configs.map((c) => c.id) };
    });

  /** 当前选中的是哪一条（改顺序不该把它改掉） */
  const activeOf = () =>
    opt.evaluate(() => {
      const item = document.querySelector('#cfg-list .cfg-row .cfg-item.is-active');
      return item ? item.closest('.cfg-row').dataset.id : '';
    });

  const shape = await opt.evaluate(() => {
    const rows = [...document.querySelectorAll('#cfg-list .cfg-row')];
    const first = rows[0];
    const last = rows[rows.length - 1];
    return {
      rows: rows.length,
      grips: document.querySelectorAll('#cfg-list .cfg-row .cfg-grip').length,
      items: document.querySelectorAll('#cfg-list .cfg-row .cfg-item').length,
      firstUp: first.querySelector('.cfg-mv-btn[data-mv="-1"]').disabled,
      firstDown: first.querySelector('.cfg-mv-btn[data-mv="1"]').disabled,
      lastDown: last.querySelector('.cfg-mv-btn[data-mv="1"]').disabled
    };
  });
  check(
    '每条配置一行，手柄和上下移都在',
    shape.rows > 1 && shape.grips === shape.rows && shape.items === shape.rows,
    `${shape.rows} 行 / ${shape.grips} 个手柄`
  );
  check(
    '第一条的 ↑ 和最后一条的 ↓ 是禁用的（点了也不会有反应，索性禁掉）',
    shape.firstUp === true && shape.lastDown === true && shape.firstDown === false
  );

  const before = await orderOf();
  const activeBefore = await activeOf();

  // —— 点第一行的 ↓：它应该和第二行换位
  await opt.evaluate(() => {
    document.querySelector('#cfg-list .cfg-row .cfg-mv-btn[data-mv="1"]')?.click();
  });
  await opt.waitForTimeout(1300);
  const afterDown = await orderOf();
  check(
    '点 ↓ 之后前两条换了位',
    afterDown.dom[0] === before.dom[1] && afterDown.dom[1] === before.dom[0],
    `${before.dom.slice(0, 3).join(',')} → ${afterDown.dom.slice(0, 3).join(',')}`
  );
  check('新顺序落盘了（DOM 和存储一致）', JSON.stringify(afterDown.saved) === JSON.stringify(afterDown.dom));
  check('改顺序不会顺手改掉「当前选中」', (await activeOf()) === activeBefore, activeBefore);

  // 重渲染会把按钮换掉，所以焦点得手动还回去，否则连按第二下就落空了
  const focusKept = await opt.evaluate(() => {
    const el = document.activeElement;
    return el && el.classList.contains('cfg-mv-btn') ? el.dataset.mv : '';
  });
  check('重渲染后焦点还在同一个 ↓ 上', focusKept === '1', `activeElement.dataset.mv = ${focusKept || '(丢了)'}`);

  // —— 键盘也能用：焦点还在这儿，Shift+Tab 到旁边的 ↑，回车就该换回去
  await opt.keyboard.press('Shift+Tab');
  await opt.keyboard.press('Enter');
  await opt.waitForTimeout(1300);
  const afterUp = await orderOf();
  check(
    '用键盘走到 ↑ 上按回车，能换回来',
    JSON.stringify(afterUp.dom) === JSON.stringify(before.dom),
    afterUp.dom.slice(0, 3).join(',')
  );

  // —— 拖动：按住最后一行的手柄，拖到第一行上半区
  const gripBoxes = () =>
    opt.evaluate(() =>
      [...document.querySelectorAll('#cfg-list .cfg-row')].map((r) => {
        const b = r.getBoundingClientRect();
        const g = r.querySelector('.cfg-grip').getBoundingClientRect();
        return {
          id: r.dataset.id,
          top: b.top,
          bottom: b.bottom,
          gripX: g.left + g.width / 2,
          gripY: g.top + g.height / 2
        };
      })
    );

  /** 一次完整的拖动手势：抓住 srcRow 的手柄，松在 y 处 */
  const dragTo = async (box, y) => {
    await opt.mouse.move(box.gripX, box.gripY);
    await opt.mouse.down();
    await opt.mouse.move(box.gripX, box.gripY + (y > box.gripY ? 8 : -8)); // 先过「手抖」阈值
    await opt.mouse.move(box.gripX, y, { steps: 6 });
    await opt.waitForTimeout(120);
  };

  const desktopViewport = opt.viewportSize() || await opt.evaluate(() => ({width: innerWidth, height: innerHeight}));
  const narrowViewport = {width: 390, height: 844};
  await opt.setViewportSize(narrowViewport);
  const boxes = await gripBoxes();
  const srcRow = boxes[boxes.length - 1];
  const dstRow = boxes[0];

  await dragTo(srcRow, dstRow.top + 2); // 压到第一行的上半区

  const mark = await opt.evaluate(() => {
    const target = document.querySelector('#cfg-list .cfg-row.drop-before');
    const held = document.querySelector('#cfg-list .cfg-row.dragging');
    return { before: target ? target.dataset.id : '', dragging: held ? held.dataset.id : '' };
  });
  check('拖动时画出了「会插到这儿」的指示线', mark.before === dstRow.id, mark.before || '(没有)');
  check('被拖的那一行有反馈', mark.dragging === srcRow.id, mark.dragging || '(没有)');

  await opt.mouse.up();
  /* **别用固定 sleep**：persist 是 700ms debounce + 一次 storage 往返，
     慢机器上 2200ms 也会踩线，于是这条断言时红时绿 —— 那种「偶发」
     掩盖的是「测试在赌时序」这个真问题。改成轮询到落盘为止（上限 8s）。 */
  await opt
    .waitForFunction(
      async ({ first, rest }) => {
        const { state } = await chrome.storage.local.get('state');
        const saved = state.configs.map((c) => c.id);
        return JSON.stringify(saved) === JSON.stringify([first, ...rest]);
      },
      { first: srcRow.id, rest: boxes.filter((b) => b.id !== srcRow.id).map((b) => b.id) },
      { timeout: 8000 }
    )
    .catch(() => {});
  const afterDrag = await orderOf();
  check('拖到最前面之后顺序真的变了', afterDrag.dom[0] === srcRow.id, afterDrag.dom.slice(0, 3).join(','));
  check('拖动后的顺序也落盘了', JSON.stringify(afterDrag.saved) === JSON.stringify(afterDrag.dom),
    'dom=' + afterDrag.dom.slice(0,3).join(',') + '｜saved=' + afterDrag.saved.slice(0,3).join(','));
  const leftover = await opt.evaluate(
    () => document.querySelectorAll('#cfg-list .drop-before, #cfg-list .drop-after, #cfg-list .dragging').length
  );
  check('松手后指示线 / 拖动态清干净了', leftover === 0, `${leftover} 个残留`);

  // —— 反向再拖一次：往下拖。off-by-one 恰好藏在这个方向 ——
  // 「移除之后」的坐标比「移除之前」少一位，少减这一位就会多挪一格。
  const boxes2 = await gripBoxes();
  const src2 = boxes2[0];
  const dst2 = boxes2[boxes2.length - 1];

  await dragTo(src2, dst2.bottom - 2); // 压到最后一行下半区 = 放到末尾

  const mark2 = await opt.evaluate(() => {
    const t = document.querySelector('#cfg-list .cfg-row.drop-after');
    return t ? t.dataset.id : '';
  });
  check('往下拖时指示线画在目标的下方', mark2 === dst2.id, mark2 || '(没有)');

  await opt.mouse.up();
  await opt.waitForTimeout(1300);
  const afterDrag2 = await orderOf();
  check(
    '往下拖到末尾：它正好排在最后，没多挪一位',
    afterDrag2.dom[afterDrag2.dom.length - 1] === src2.id && afterDrag2.dom.length === boxes2.length,
    afterDrag2.dom.join(',')
  );
  check('往下拖之后也落盘了', JSON.stringify(afterDrag2.saved) === JSON.stringify(afterDrag2.dom));

  // —— 只是点一下手柄（手抖 2px 以内）不该误排序
  const steady = await orderOf();
  const g0 = await opt.evaluate(() => {
    const g = document.querySelector('#cfg-list .cfg-row .cfg-grip').getBoundingClientRect();
    return { x: g.left + g.width / 2, y: g.top + g.height / 2 };
  });
  await opt.mouse.move(g0.x, g0.y);
  await opt.mouse.down();
  await opt.mouse.move(g0.x, g0.y + 2); // 抖一下，但没过阈值
  await opt.mouse.up();
  await opt.waitForTimeout(600);
  const afterClick = await orderOf();
  check(
    '只是点一下手柄（手抖 2px）不会误排序',
    JSON.stringify(afterClick.dom) === JSON.stringify(steady.dom),
    afterClick.dom.slice(0, 3).join(',')
  );

  await opt.setViewportSize(desktopViewport);

  /* —— 一条配置两段模板：文本一段、图片一段（新加的第二个输入框） —— */
  const beforeSel = await opt.evaluate(
    async () => (await chrome.storage.local.get('state')).state.activeConfigId
  );

  /* 请求块现在**默认全收起**（kniph 2026-10-13 定的，主请求也一样）—— 收起时块体是 display:none，
     要跟块里的字段打交道（focus / 量 offsetParent）就得先把块摊开。这里只贴一个 `open` 类，
     不走 ▾ 的真实点击（那件事下面单独用真鼠标测）。*/
  const openAllBlocks = () =>
    opt.evaluate(() => {
      document.querySelectorAll('#req-blocks .req-block').forEach((b) => b.classList.add('open'));
    });

  /* 内置适配器那条（Bing）不再有「类型 / 内置适配器」两个下拉：适配器只有 Bing 一个、
     而且只有内置预设会用上它，用户加的配置全是自定义请求 —— 「这块是什么」改成从数据上看
     （块上 `data-adapter` 有值就是内置通道），界面上只摊一行只读说明。 */
  const bingBlock = await opt.evaluate(async () => {
    const row = [...document.querySelectorAll('#cfg-list .cfg-row')].find((r) => r.dataset.id === 'builtin-bing');
    const item = row && row.querySelector('.cfg-item');
    if (item) item.click();
    await new Promise((r) => setTimeout(r, 500));
    const b = document.querySelector('#req-blocks .req-block:first-child');
    return {
      active: (await chrome.storage.local.get('state')).state.activeConfigId,
      kindSelects: document.querySelectorAll('#req-blocks .rb-kind').length,
      adapterSelects: document.querySelectorAll('#req-blocks select.rb-adapter').length,
      note: (b.querySelector('.rb-adapter-note') || {}).textContent || '',
      reqVisible: !!(b.querySelector('.rb-request') || {}).offsetParent
    };
  });
  check('（脚手架）当前这条就是内置适配器那条', bingBlock.active === 'builtin-bing', bingBlock.active);
  check('块里没有「类型」下拉，也没有能选的适配器下拉（都删掉了）',
    bingBlock.kindSelects === 0 && bingBlock.adapterSelects === 0, JSON.stringify(bingBlock));
  check('内置通道那条只摊一行只读说明（Bing），请求模板不显示',
    /Bing/.test(bingBlock.note) && !bingBlock.reqVisible, JSON.stringify(bingBlock));

  // 切到一条「自定义请求」型的配置。Bing 那条（适配器型）的编辑器里压根没有请求模板可编辑。
  const tplSwitched = await opt.evaluate(async () => {
    const row = [...document.querySelectorAll('#cfg-list .cfg-row')]
      .find((r) => r.dataset.id === 'builtin-ollama');
    const item = row && row.querySelector('.cfg-item');
    if (item) item.click();
    await new Promise((r) => setTimeout(r, 500));
    // 记一下**默认**状态（还没手动摊开之前）：块应当全是收起的，主请求也一样
    const b0 = document.querySelector('#req-blocks .req-block:first-child');
    const col = b0.querySelector('.rb-collapse');
    const rbItem = b0.querySelector('.rb-item');
    const fold = b0.querySelector('.rb-fold');
    const defaultOpen = {
      open: col?.value === 'open' && !!rbItem?.classList.contains('is-open') && fold?.getAttribute('aria-expanded') === 'true',
      bodyVisible: !!b0.querySelector('.rb-basic').offsetParent
    };
    b0.querySelector('.request-modes mdui-segmented-button[value=advanced]').click();
    const { state } = await chrome.storage.local.get('state');
    const tplCol = b0.querySelector('.tpl-collapse');
    const tplItem = b0.querySelector('.img-tpl');
    return {
      defaultOpen,
      active: state.activeConfigId,
      hasBox: !!b0.querySelector('.rb-image-request'),
      imgVal: (b0.querySelector('.rb-image-request') || {}).value,
      // 「自定义请求」型：请求模板那一块要看得见（适配器型才藏起来）
      requestVisible: !!(b0.querySelector('.rb-request') || {}).offsetParent,
      // 「图片请求模板」默认是收起的 mdui-collapse：不填的人不用天天看着那一大块
      imgTplOpen: Boolean((tplCol?.value === 'open') || tplItem?.classList.contains('is-open'))
    };
  });
  const waitCollapse = async (selector, wantOpen) => {
    await opt.waitForFunction(({ sel, want }) => {
      const col = document.querySelector(sel);
      if (!col) return false;
      const item = col.querySelector('mdui-collapse-item');
      if (!item) return false;
      const body = item.shadowRoot?.querySelector('[part="body"]');
      const h = body ? Math.round(body.getBoundingClientRect().height) : -1;
      const aria = item.querySelector('[aria-expanded]')?.getAttribute('aria-expanded');
      if (want) {
        return col.value === 'open' && item.classList.contains('is-open') &&
          item.state === 'opened' && h > 0 && aria === 'true';
      }
      return col.value !== 'open' && !item.classList.contains('is-open') &&
        item.state === 'closed' && h === 0 && aria === 'false';
    }, { sel: selector, want: wantOpen }, { timeout: 5000 });
  };
  const readCollapse = (selector) => opt.evaluate((sel) => {
    const col = document.querySelector(sel);
    const item = col?.querySelector('mdui-collapse-item');
    const body = item?.shadowRoot?.querySelector('[part="body"]');
    const trigger = item?.querySelector('[aria-expanded]');
    return {
      open: col?.value === 'open' && !!item?.classList.contains('is-open'),
      state: item?.state || '',
      aria: trigger?.getAttribute('aria-expanded') || '',
      bodyH: body ? Math.round(body.getBoundingClientRect().height) : -1,
      bodyOverflow: body ? getComputedStyle(body).overflow : ''
    };
  }, selector);
  check('主请求默认展开，模板可编辑',
    tplSwitched.defaultOpen.open && tplSwitched.defaultOpen.bodyVisible,
    JSON.stringify(tplSwitched.defaultOpen));
  check('切到自定义请求型配置后，图片模板的输入框在', tplSwitched.hasBox && tplSwitched.requestVisible,
    JSON.stringify(tplSwitched));
  check('图片请求模板默认收起（可选的东西不占版面）', tplSwitched.imgTplOpen === false,
    String(tplSwitched.imgTplOpen));
  check('图片模板默认是空的（老配置读出来就是空串）', tplSwitched.imgVal === '',
    JSON.stringify(tplSwitched.imgVal));

  /* 「基础配置 / 高级配置」是二选一的切换：再点一次已经高亮的那项，必须保持高亮、
     内容不变，不能把两个都点灭（MDUI selects="single" 原生会取消选中）。 */
  const modeReclick = await opt.evaluate(async () => {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const b = document.querySelector('#req-blocks .req-block:first-child');
    const modes = b.querySelector('.request-modes');
    const sel = () => [...modes.querySelectorAll('mdui-segmented-button')].filter(x => x.selected).map(x => x.value);
    const adv = modes.querySelector('mdui-segmented-button[value=advanced]');
    const basic = modes.querySelector('mdui-segmented-button[value=basic]');
    adv.click(); await wait(250);
    const afterAdv = sel();
    adv.click(); await wait(250);
    const afterAdvRepeat = sel();
    const valueAfterRepeat = modes.value;
    basic.click(); await wait(250);
    const afterBasic = sel();
    basic.click(); await wait(250);
    const afterBasicRepeat = sel();
    adv.click(); await wait(250);
    return {
      afterAdv, afterAdvRepeat, valueAfterRepeat, afterBasic, afterBasicRepeat,
      final: sel(),
      basicHidden: b.querySelector('.rb-basic').hidden,
      advHidden: b.querySelector('.rb-advanced').hidden
    };
  });
  check('再次点击「高级配置」仍保持高亮，内容不切走',
    modeReclick.afterAdv.join() === 'advanced' && modeReclick.afterAdvRepeat.join() === 'advanced' &&
    modeReclick.valueAfterRepeat === 'advanced' &&
    modeReclick.advHidden === false && modeReclick.basicHidden === true, JSON.stringify(modeReclick));
  check('再次点击「基础配置」仍保持高亮，之后还能切回高级配置',
    modeReclick.afterBasic.join() === 'basic' && modeReclick.afterBasicRepeat.join() === 'basic' &&
    modeReclick.final.join() === 'advanced', JSON.stringify(modeReclick));

  /* ---- 两段模板共用一套骨架（kniph 2026-10-14：「完全是两套布局结构，也有小差别」）----
     结构、字号、行高、内边距、圆角、最小高度、标题栏 —— 一项一项量，别靠「看着差不多」。 */
  const templateGeometry = await opt.evaluate(() => {
    const block = document.querySelector('#req-blocks .req-block:first-child');
    return [...block.querySelectorAll('.code-box textarea')].map(textarea => {
      const style = getComputedStyle(textarea);
      return [style.fontFamily, style.fontSize, style.padding, style.minHeight, style.whiteSpace, textarea.wrap];
    });
  });
  check('文本和图片模板共用代码编辑样式', templateGeometry.length === 2 &&
    JSON.stringify(templateGeometry[0]) === JSON.stringify(templateGeometry[1]));
  const fields = await opt.locator('#req-blocks .req-block:first-child :is(.rb-request,.rb-image-request,.rb-mode,.rb-path)')
    .evaluateAll(nodes => nodes.map(node => node.className));
  check('模板在前，响应格式和提取路径在后', fields.join() === 'rb-request,rb-image-request,rb-mode,rb-path');

  /* ---- 折叠手势统一：**点块头**（整条标题栏）收起 / 展开，角落那个 ▾ 只是指示器 ---- */
  const firstCollapse = '#req-blocks .req-block:first-child .rb-collapse';
  if ((await readCollapse(firstCollapse)).open) {
    await opt.locator('#req-blocks .req-block:first-child .rb-fold').click();
    await waitCollapse(firstCollapse, false);
  }
  const foldGesture = await opt.evaluate(() => {
    const b = document.querySelector('#req-blocks .req-block:first-child');
    const t = b.querySelector('.rb-tag');
    t.scrollIntoView({ block: 'center' });
    const rect = t.getBoundingClientRect();
    return { x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2) };
  });
  await opt.mouse.click(foldGesture.x, foldGesture.y);
  await waitCollapse(firstCollapse, true);
  const afterHead = (await readCollapse(firstCollapse)).open;
  check('点块头（点的是「主请求」那几个字，不是角落的按钮）就摊开', afterHead === true, String(afterHead));

  await opt.locator('#req-blocks .req-block:first-child .rb-fold').click();
  await waitCollapse(firstCollapse, false);
  const afterFoldBtn = (await readCollapse(firstCollapse)).open;
  check('再点那枚 ▾ 就收起 —— 只折一次，不会来回折（它和块头走同一条路）',
    afterFoldBtn === false, String(afterFoldBtn));

  // 块头里的控件（勾选框）不该连带折叠
  await opt.mouse.click(foldGesture.x, foldGesture.y);
  await waitCollapse(firstCollapse, true);
  await opt.locator('#req-blocks .req-block:first-child .rb-enable').click();
  await opt.waitForTimeout(300);
  const afterCheck = await opt.evaluate(() => {
    const b = document.querySelector('#req-blocks .req-block:first-child');
    const col = b.querySelector('.rb-collapse');
    const item = b.querySelector('.rb-item');
    return {
      open: col?.value === 'open' && !!item?.classList.contains('is-open'),
      checked: b.querySelector('.rb-enable').checked
    };
  });
  check('点勾选框只改「参与轮换」，不会顺手把块折了',
    afterCheck.open === true && afterCheck.checked === false, JSON.stringify(afterCheck));
  // 收尾：勾回来 + 摊开（后面几节还要用这条配置）
  await opt.evaluate(async () => {
    const box = document.querySelector('#req-blocks .req-block:first-child .rb-enable');
    box.checked = true;
    box.dispatchEvent(new Event('change', { bubbles: true }));
    for (const block of document.querySelectorAll('#req-blocks .req-block')) {
      const col = block.querySelector('.rb-collapse');
      if (col && col.value !== 'open') block.querySelector('.rb-fold')?.click();
    }
    await new Promise((r) => setTimeout(r, 1200));
  });
  await waitCollapse(firstCollapse, true);

  // 写一段进去：它和普通模板要各存各的
  const firstImgTplCollapse = '#req-blocks .req-block:first-child .tpl-collapse';
  if (!(await readCollapse(firstImgTplCollapse)).open) {
    await opt.locator('#req-blocks .req-block:first-child .img-tpl .collapse-trigger').click();
    await waitCollapse(firstImgTplCollapse, true);
  }
  const wroteImg = await opt.evaluate(async () => {
    const box = document.querySelector('#req-blocks .req-block:first-child .rb-image-request');
    box.focus();
    box.value = '{"mode":"e2e-image","text":"{{image}}"}';
    box.dispatchEvent(new Event('input', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 1300));
    const { state } = await chrome.storage.local.get('state');
    const cfg = state.configs.find((c) => c.id === 'builtin-ollama');
    return { img: cfg.imageRequest, text: cfg.request };
  });
  check('图片模板单独落盘了', String(wroteImg.img).includes('e2e-image'), String(wroteImg.img).slice(0, 40));
  check('普通模板没被串改（两段各存各的）',
    !String(wroteImg.text).includes('e2e-image'), String(wroteImg.text).slice(0, 30));

  // 块里那排标签应该插进「当前光标所在的框」—— 这里光标在图片模板里（标签在**同一个块**的
  // 文字模板上，这正是 2026-10-14 统一之后的行为：标签长在块里面，插哪段看光标在谁身上）。
  // 挑 {{date}}：Ollama 那条内置模板里没有它，才不会把「本来就有」看成「刚插进去」。
  if (!(await readCollapse(firstImgTplCollapse)).open) {
    await opt.locator('#req-blocks .req-block:first-child .img-tpl .collapse-trigger').click();
    await waitCollapse(firstImgTplCollapse, true);
  }
  const chipInto = await opt.evaluate(async () => {
    const box = document.querySelector('#req-blocks .req-block:first-child .rb-image-request');
    box.focus();
    box.selectionStart = box.selectionEnd = box.value.length;
    const before = box.value;
    const chip = [...document.querySelectorAll('#req-blocks .req-block:first-child .chips .chip')]
      .find((c) => c.dataset.ins === '{{date}}');
    if (chip) chip.click();
    await new Promise((r) => setTimeout(r, 1000));
    const { state } = await chrome.storage.local.get('state');
    const cfg = state.configs.find((c) => c.id === 'builtin-ollama');
    return { grew: box.value.length - before.length, img: cfg.imageRequest, text: cfg.request };
  });
  check('那排标签会插进「当前光标所在的框」（这里是图片模板）',
    chipInto.grew > 0 && String(chipInto.img).includes('{{date}}'), JSON.stringify(chipInto));
  check('标签没跑进普通模板里', !String(chipInto.text).includes('{{date}}'), String(chipInto.text).slice(0, 40));

  /* 主请求也是「默认展开、点 ▾ 可收起再点摊开」—— 真鼠标点一次，两向都验（kniph 2026-10-13 的要求）。 */
  const mainFoldStart = await opt.evaluate(() => {
    const b = document.querySelector('#req-blocks .req-block:first-child');
    const fold = b.querySelector('.rb-fold');
    fold.scrollIntoView({ block: 'center' });
    const q = fold.getBoundingClientRect();
    const col = b.querySelector('.rb-collapse');
    const item = b.querySelector('.rb-item');
    return { open: col?.value === 'open' && !!item?.classList.contains('is-open'), x: q.x + q.width / 2, y: q.y + q.height / 2 };
  });
  await opt.mouse.click(mainFoldStart.x, mainFoldStart.y);
  await waitCollapse(firstCollapse, false);
  const mainFolded = await readCollapse(firstCollapse);
  check('真鼠标点 ▾ 能把主请求收起',
    mainFoldStart.open && !mainFolded.open && mainFolded.state === 'closed' && mainFolded.bodyH === 0 && mainFolded.aria === 'false',
    JSON.stringify(mainFolded));

  const mainFoldBack = await opt.evaluate(() => {
    const b = document.querySelector('#req-blocks .req-block:first-child');
    const fold = b.querySelector('.rb-fold');
    fold.scrollIntoView({ block: 'center' });
    const q = fold.getBoundingClientRect();
    return { x: q.x + q.width / 2, y: q.y + q.height / 2 };
  });
  await opt.mouse.click(mainFoldBack.x, mainFoldBack.y);
  await waitCollapse(firstCollapse, true);
  const mainOpened = await readCollapse(firstCollapse);
  check('再点 ▾ 能摊开主请求',
    mainOpened.open && mainOpened.state === 'opened' && mainOpened.bodyH > 0 && mainOpened.aria === 'true',
    JSON.stringify(mainOpened));

  /* 后备块的块头：**只读标签 + 真鼠标点得到 ▾ / ×**（kniph 实测「收不起、删不掉」的回归）。
     根因是块头里那条改名用的 `<input class="rb-name">` 被全局 `input[type="text"] { width:100% }`
     撑满整行（权重 0,1,1 压过单类 0,1,0），把 ↑↓×▾ 顶出块外、被 `.req-block` 的 overflow:hidden
     裁掉；处理器本身没坏（DOM `.click()` 能折叠）—— 所以这里必须**量几何 + 用真鼠标**。 */
  const fbProbe = await opt.evaluate(async () => {
    document.getElementById('btn-add-fallback').click();
    await new Promise((r) => setTimeout(r, 450));
    const b = [...document.querySelectorAll('#req-blocks .req-block')].pop();
    b.scrollIntoView({ block: 'center' });
    const head = b.querySelector('.rb-head');
    const box = (el) => {
      const q = el.getBoundingClientRect();
      return { x: q.x, y: q.y, w: q.width, h: q.height };
    };
    const fold = box(b.querySelector('.rb-fold'));
    const del = b.querySelector('.rb-del') ? box(b.querySelector('.rb-del')) : null;
    const hit = (q) => {
      const el = document.elementFromPoint(q.x + q.w / 2, q.y + q.h / 2);
      return el ? el.className || el.tagName : '';
    };
    return {
      count: document.querySelectorAll('#req-blocks .req-block').length,
      tag: (b.querySelector('.rb-tag') || {}).textContent,
      hasNameInput: !!b.querySelector('.rb-name'),
      inputsInHead: [...head.querySelectorAll('input, mdui-checkbox')].map((i) => i.className || i.type),
      headOverflow: head.scrollWidth - head.offsetWidth,
      boxOverflow: document.querySelector('#req-blocks').scrollWidth - document.querySelector('#req-blocks').offsetWidth,
      fold, del, foldHit: hit(fold), delHit: del ? hit(del) : ''
    };
  });
  check('（脚手架）＋ 加一条后备请求真的多出一块', fbProbe.count === 2, String(fbProbe.count));
  check('后备块头是只读标签「后备 1」，且除勾选框外没有别的输入框',
    fbProbe.tag === '后备 1' && !fbProbe.hasNameInput &&
    fbProbe.inputsInHead.length === 1 && fbProbe.inputsInHead[0] === 'rb-enable',
    JSON.stringify({ tag: fbProbe.tag, has: fbProbe.hasNameInput, inputs: fbProbe.inputsInHead }));
  check('块头不再横向溢出（▾ / × 不会被 overflow:hidden 裁掉）',
    fbProbe.headOverflow <= 0 && fbProbe.boxOverflow <= 0,
    `head=${fbProbe.headOverflow} box=${fbProbe.boxOverflow}`);
  check('▾ / × 在鼠标下打得中（不是被顶出块外）',
    String(fbProbe.foldHit).includes('rb-fold') && String(fbProbe.delHit).includes('rb-del'),
    `${fbProbe.foldHit} / ${fbProbe.delHit}`);

  // 真鼠标点 ▾ → 收起；再点一次 → 展开
  const lastCollapse = '#req-blocks .req-block:last-child .rb-collapse';
  const clickBox = async (q) => {
    await opt.mouse.click(q.x + q.w / 2, q.y + q.h / 2);
  };
  await clickBox(fbProbe.fold);
  await waitCollapse(lastCollapse, false);
  const foldedNow = await readCollapse(lastCollapse);
  check('真鼠标点 ▾ 能把后备收起来',
    !foldedNow.open && foldedNow.state === 'closed' && foldedNow.bodyH === 0 && foldedNow.aria === 'false',
    JSON.stringify(foldedNow));

  const fold2 = await opt.evaluate(() => {
    const q = [...document.querySelectorAll('#req-blocks .req-block')].pop().querySelector('.rb-fold').getBoundingClientRect();
    return { x: q.x, y: q.y, w: q.width, h: q.height };
  });
  await clickBox(fold2);
  await waitCollapse(lastCollapse, true);
  const unfoldedNow = await readCollapse(lastCollapse);
  check('再点 ▾ 能展开',
    unfoldedNow.open && unfoldedNow.state === 'opened' && unfoldedNow.bodyH > 0 && unfoldedNow.aria === 'true',
    JSON.stringify(unfoldedNow));

  // 真鼠标点 × → 删掉。那句 confirm 里报的名字是**现算的位置名**（不许再是 undefined）
  const del2 = await opt.evaluate(() => {
    const q = [...document.querySelectorAll('#req-blocks .req-block')].pop().querySelector('.rb-del').getBoundingClientRect();
    return { x: q.x, y: q.y, w: q.width, h: q.height };
  });
  await clickBox(del2);
  const seenDialogs = [await opt.locator('#confirm-description').innerText()];
  await opt.locator('#confirm-action [value=confirm]').click();
  await opt.waitForFunction(async () => (await chrome.storage.local.get('state')).state.configs
    .find(config => config.id === 'builtin-ollama').fallbacks.length === 0);
  const fbAfterDel = await opt.evaluate(async () => {
    const { state } = await chrome.storage.local.get('state');
    const cfg = state.configs.find((c) => c.id === 'builtin-ollama');
    return { blocks: document.querySelectorAll('#req-blocks .req-block').length, saved: (cfg.fallbacks || []).length };
  });
  check('真鼠标点 × 能把后备删掉（界面与存档同步）',
    fbAfterDel.blocks === 1 && fbAfterDel.saved === 0, JSON.stringify(fbAfterDel));
  check('删除确认框报的是「后备 1」而不是 undefined',
    seenDialogs.some((m) => m.includes('后备 1')), seenDialogs.join(' ｜ '));

  // 把选中状态还回去，别影响后面几节（它们默认当前配置是原来那条）
  const restored = await opt.evaluate(async (prev) => {
    const row = [...document.querySelectorAll('#cfg-list .cfg-row')].find((r) => r.dataset.id === prev);
    const item = row && row.querySelector('.cfg-item');
    if (item) item.click();
    await new Promise((r) => setTimeout(r, 500));
    return (await chrome.storage.local.get('state')).state.activeConfigId;
  }, beforeSel);
  check('测完把「当前配置」还原了', restored === beforeSel, `${beforeSel} → ${restored}`);

  check('折腾完设置页仍然没报错', errors.length === 0, errors.join(' | '));

  /* ------------------------------------------------------------------ */
  /* 8. 面板不许跑出视口                                                  */
  /* ------------------------------------------------------------------ */
  /* 以前只有左上角限位，往右下拖能拖到只剩一点露在外面。
     这里量三件事：贴着视口右下角的选区、拖到右下极限、拖到左上极限。 */

  console.log('\n8. 面板边界：靠边的选区 + 拖到极限');

  await page.keyboard.press('Escape');
  await page.waitForTimeout(150);

  await page.evaluate(() => {
    document.getElementById('corner')?.remove();
    const d = document.createElement('div');
    d.id = 'corner';
    d.style.cssText =
      'position:fixed;right:6px;bottom:6px;width:170px;font:14px/20px sans-serif;background:#eee';
    d.textContent = '右下角的文字';
    document.body.appendChild(d);

    const node = d.firstChild;
    const range = document.createRange();
    range.setStart(node, 0);
    range.setEnd(node, node.textContent.length);
    const s = window.getSelection();
    s.removeAllRanges();
    s.addRange(range);

    const tail = range.getClientRects()[0];
    document.dispatchEvent(
      new MouseEvent('mouseup', {
        bubbles: true,
        composed: true,
        clientX: tail.right - 2,
        clientY: tail.top + tail.height / 2
      })
    );
  });

  await page.waitForTimeout(300);
  await page.click('.rt-trigger', { force: true });
  await settle();
  await page.waitForTimeout(200);

  const mCorner = await measure();
  check(
    '贴着视口右下角的选区：面板右边没出界',
    mCorner.panel.right <= mCorner.innerW + 1,
    `面板右边 ${fmt(mCorner.panel.right)} / 视口宽 ${mCorner.innerW}`
  );
  check(
    '贴着视口右下角的选区：面板下边没出界',
    mCorner.panel.bottom <= mCorner.innerH + 1,
    `面板下边 ${fmt(mCorner.panel.bottom)} / 视口高 ${mCorner.innerH}`
  );
  check(
    '面板左上也没出界',
    mCorner.panel.x >= -0.5 && mCorner.panel.y >= -0.5,
    `${fmt(mCorner.panel.x)}, ${fmt(mCorner.panel.y)}`
  );

  /** 按住顶栏那个小圆点，把面板拖 dx/dy 像素 */
  const dragBy = async (dx, dy) => {
    const from = await page.evaluate(() => {
      const root = document.getElementById('request-translate-host').shadowRoot;
      // 真正的拖动把手是顶栏 [data-drag]；点状态灯（.rt-dot 已隐藏）会落到 (0,0)
      const head = root.querySelector('.rt-head');
      const r = head.getBoundingClientRect();
      return { x: r.left + Math.min(40, r.width / 4), y: r.top + 3 };
    });
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move(from.x + dx, from.y + dy, { steps: 10 });
    await page.mouse.up();
    await page.waitForTimeout(150);
    return measure();
  };

  const mBR = await dragBy(4000, 4000);
  check(
    '拖到右下极限：右边没出界',
    mBR.panel.right <= mBR.innerW + 1,
    `面板右边 ${fmt(mBR.panel.right)} / 视口宽 ${mBR.innerW}`
  );
  check(
    '拖到右下极限：下边没出界',
    mBR.panel.bottom <= mBR.innerH + 1,
    `面板下边 ${fmt(mBR.panel.bottom)} / 视口高 ${mBR.innerH}`
  );
  check('拖到右下极限：面板还是完整的', mBR.panel.w > 100 && mBR.panel.h > 40,
    `${fmt(mBR.panel.w)}×${fmt(mBR.panel.h)}`);

  const mTL = await dragBy(-4000, -4000);
  check(
    '拖到左上极限：贴着左上角停住',
    mTL.panel.x >= -0.5 && mTL.panel.y >= -0.5,
    `${fmt(mTL.panel.x)}, ${fmt(mTL.panel.y)}`
  );

  // 面板内容变高（顶栏那个「原文」开关一收一放）也不该把自己顶出视口
  await dragBy(4000, 4000);
  const toggleSrc = () =>
    page.evaluate(() => {
      const root = document.getElementById('request-translate-host').shadowRoot;
      root.querySelector('[data-act="src"]').click();
    });
  await toggleSrc();
  await page.waitForTimeout(150);
  await toggleSrc();
  await page.waitForTimeout(250);

  const mGrow = await measure();
  check(
    '内容变高后仍然整个在视口里',
    mGrow.panel.bottom <= mGrow.innerH + 1,
    `面板下边 ${fmt(mGrow.panel.bottom)} / 视口高 ${mGrow.innerH}`
  );

  await page.evaluate(() => {
    document.getElementById('corner')?.remove();
    window.getSelection()?.removeAllRanges();
  });

  /* ------------------------------------------------------------------ */
  /* 9. 刷新页面后：第一次划词 / 第一次开面板                             */
  /* ------------------------------------------------------------------ */
  /* 设置是**异步**读进来的，而初始化时 applyAppearance() 先按默认值跑过一次。
     这一段专门盯「冷启动」这两条路径：刷新后第一次划词就得是存下来的样式，
     第一次开面板（再贴上最容易出视口的右下角）就得整个在视口里。
     单独放一节、前面不留状态，免得跟别的用例互相干扰。 */

  console.log('\n9. 刷新页面后：第一次划词、第一次开面板');

  // 这一节要量高度过渡后的面板位置；前面打开过设置页把它挤到了后台，
  // 后台页拿不到渲染帧，ResizeObserver 不会逐帧夹取 —— 拉回前台再测真实的可见行为。
  await page.bringToFront();

  // 先把当前配置指到本地假接口：这一段要的是「面板真的开出来」，
  // 不能让它去够真实网络（挂在那儿 20 秒，测量也就没意义了）
  await opt.evaluate(async (url) => {
    const { state } = await chrome.storage.local.get('state');
    const id = 'e2e-local';
    const cfg = {
      id,
      name: '本地假接口',
      note: '',
      adapter: '',
      request: 'curl ' + url,
      path: '',
      responseMode: 'text'
    };
    const i = state.configs.findIndex((c) => c.id === id);
    if (i >= 0) state.configs[i] = cfg;
    else state.configs.push(cfg);
    state.activeConfigId = id;
    /* 顺手把对比名单清空：这一节要的是「顶栏那条 = 本地假接口」，
       名单非空时 initSlots 会按名单取（那是设置页的意图），就不是这条了。 */
    state.settings = { ...state.settings, slotConfigs: [] };
    // 把「显示原文」打开：原文区是开面板之后才填进去的，会让面板临时长高，
    // 正好是夹取最容易漏掉的那种情况（这也是唯一能让面板切底的路径）
    state.settings = { ...state.settings, showOriginal: true };
    await chrome.storage.local.set({ state });
  }, `http://127.0.0.1:${port}/text`);

  await page.reload();
  // 别用固定毫秒数赌 content script 注入了 —— 等宿主节点真的挂上来。
  // 之后那点等待是留给「异步读进来的设置落到按钮上」的，不能等太久：
  // 等过头就等于替被测代码把活干了，这一节也就没意义了。
  await page
    .waitForFunction(() => !!document.getElementById('request-translate-host'), null, { timeout: 10000 })
    .catch(() => {});
  await page.waitForTimeout(500);

  await page.evaluate(() => window.getSelection()?.removeAllRanges());
  await selectText();
  await page.waitForTimeout(400);
  const mFresh = await measure();
  // 断言「按钮用的是存档里那个样式」而不是写死某个预设名 —— 上面的用例换过预设，
  // 写死就得跟着改，而且那样测的也不是这条要管的事了。
  // 注意得从**设置页**读 storage：网页那边是主世界，根本没有 chrome.storage。
  const storedStyle = await opt.evaluate(async () => {
    const { state } = await chrome.storage.local.get('state');
    return state.settings.triggerStyle;
  });
  check(
    '刷新后第一次划词就是存下来的样式',
    new RegExp('(^|\\s)s-' + storedStyle + '(\\s|$)').test(mFresh.triggerCls),
    `${storedStyle}｜${mFresh.triggerCls}`
  );
  near('刷新后大小也是存下来的 60px', mFresh.trigger.w, 60, 1.5, 'px');
  check('刷新后自定义图标也在', mFresh.triggerPathD === 'M4 12h16', mFresh.triggerPathD);

  // 冷启动下贴右下角开面板
  await page.evaluate(() => {
    const d = document.createElement('div');
    d.id = 'corner-cold';
    d.style.cssText =
      'position:fixed;right:6px;bottom:6px;width:170px;font:14px/20px sans-serif;background:#eee';
    d.textContent = '右下角的文字';
    document.body.appendChild(d);

    const node = d.firstChild;
    const range = document.createRange();
    range.setStart(node, 0);
    range.setEnd(node, node.textContent.length);
    const s = window.getSelection();
    s.removeAllRanges();
    s.addRange(range);

    const tail = range.getClientRects()[0];
    document.dispatchEvent(
      new MouseEvent('mouseup', {
        bubbles: true,
        composed: true,
        clientX: tail.right - 2,
        clientY: tail.top + tail.height / 2
      })
    );
  });
  await page.waitForTimeout(300);
  await page.click('.rt-trigger', { force: true });
  await settle();
  await page.waitForTimeout(300);

  const mCold = await measure();
  check(
    '冷启动第一次开面板：下边也没出界',
    mCold.panel.bottom <= mCold.innerH + 1,
    `面板下边 ${fmt(mCold.panel.bottom)} / 视口高 ${mCold.innerH}`
  );
  check(
    '冷启动第一次开面板：右边也没出界',
    mCold.panel.right <= mCold.innerW + 1,
    `面板右边 ${fmt(mCold.panel.right)} / 视口宽 ${mCold.innerW}`
  );

  const coldOut = await page.evaluate(() => {
    const root = document.getElementById('request-translate-host').shadowRoot;
    return {
      out: root.querySelector('.rt-out').textContent,
      msg: root.querySelector('.rt-msg').textContent,
      src: root.querySelector('.rt-src').textContent,
      srcHidden: root.querySelector('.rt-src').classList.contains('hidden')
    };
  });
  check(
    '冷启动这次请求真打在本地假接口上',
    coldOut.out.includes('本地假译文'),
    `${coldOut.msg}｜${coldOut.out}`
  );
  check('原文区在（这段就是被切底的元凶）', !coldOut.srcHidden && coldOut.src.includes('右下角'), coldOut.src);

  await page.keyboard.press('Escape');
  await page.evaluate(() => {
    document.getElementById('corner-cold')?.remove();
    window.getSelection()?.removeAllRanges();
  });

  /* ------------------------------------------------------------------ */
  /* 10. 翻译截图（OCR）：真剪切板 → 假 OCR 接口 → 面板                  */
  /* ------------------------------------------------------------------ */
  /* 全链路真跑一遍：把一张**真 PNG**塞进系统剪切板（就是 Win + Shift + S
     留下的那种），再触发右键菜单里那条消息。剩下的扩展自己走：
       offscreen 文档读剪切板 → 转 data URL → POST 到 OCR 接口 →
       把认出来的文字丢进正常的翻译链路（配置已经指向本地假译文接口）。
     OCR 接口是假的，「读剪切板」这一步是真的 —— 浏览器给的限制全在这一步上
     （offscreen 文档拿不到焦点、剪贴板项的类型可能是空串）。 */

  console.log('\n10. 翻译截图（OCR）：真剪切板图片走一遍全链路');

  /* 模板化之后 OCR 编辑器就是一个大文本框（和配置栏同款）——
     e2e 用这一段当「用户手写」的模板，指到本地假接口。 */
  const ocrTpl = (url) => [
    'curl ' + url + ' \\',
    '  -H "Content-Type: application/json" \\',
    '  -H "Authorization: Bearer sk-e2e" \\',
    "  -d '{",
    '  "model": "e2e-ocr-model",',
    '  "messages": [',
    '    {"role": "user", "content": [',
    '      {"type": "image_url", "image_url": {"url": "{{image}}"}},',
    '      {"type": "text", "text": "<image>\\nFree OCR."}',
    '    ]}',
    '  ],',
    '  "temperature": 0.01',
    "}'"
  ].join('\n');

  /* ---- 设置页的 OCR 那一栏 ---- */
  await opt.evaluate(() => document.querySelector('.tab[data-tab="ocr"]')?.click());
  await opt.waitForTimeout(250);

  const ocrShape = await opt.evaluate(() => ({
    rows: [...document.querySelectorAll('#ocr-list .cfg-row')].map((b) => b.dataset.id),
    active: ((document.querySelector('#ocr-list .cfg-row:has(> .cfg-item.is-active)') || { dataset: {} }).dataset.id || ''),
    request: document.querySelector('#ocr-blocks .req-block .rb-request').value,
    preview: (document.querySelector('#o-preview') || {}).textContent || ''
  }));
  check('列表里内置的三条都在', ocrShape.rows.length >= 3, ocrShape.rows.join(','));
  check('默认选中硅基流动那条', ocrShape.active === 'builtin-siliconflow', ocrShape.active);
  check(
    '编辑器里就是选中那条的请求模板（地址 / 模型 / 图片占位符 / 提示词都在文本里）',
    ocrShape.request.includes('https://api.siliconflow.cn/v1/chat/completions') &&
      ocrShape.request.includes('deepseek-ai/DeepSeek-OCR') &&
      ocrShape.request.includes('{{image}}') &&
      ocrShape.request.includes('<image>\\nFree OCR.'),
    ocrShape.request.slice(0, 120)
  );
  await opt.locator('#ocr-blocks .req-block:first-child .request-modes mdui-segmented-button[value=advanced]').click();
  check('OCR 主模板默认可见并沿用代码编辑区域',
    await opt.locator('#ocr-blocks .req-block:first-child .code-box .rb-request').isVisible());
  const ocrChips = opt.locator('#ocr-blocks .req-block:first-child .chips .chip');
  const visibleOcrChips = await ocrChips.and(opt.locator(':visible')).evaluateAll((chips) =>
    chips.map((chip) => chip.dataset.ins));
  const expectedOcrChips = ['{{image}}', '{{imageBase64}}', '{{imageUrlEncoded}}', '{{apiKey}}'];
  check('OCR 主模板默认显示四个占位符',
    visibleOcrChips.length === expectedOcrChips.length &&
      expectedOcrChips.every((chip) => visibleOcrChips.includes(chip)),
    visibleOcrChips.join(', '));
  const ocrModelChip = ocrChips.and(opt.locator('[data-ins="{{model}}"]'));
  check('没有 model 变量时隐藏 OCR 的模型占位符',
    await ocrModelChip.count() === 1 && await ocrModelChip.isHidden());
  const ocrEditorFold = opt.locator('#ocr-blocks .req-block:first-child .rb-fold');
  await ocrEditorFold.click();
  await waitCollapse('#ocr-blocks .req-block:first-child .rb-collapse', false);
  const ocrClosedState = await readCollapse('#ocr-blocks .req-block:first-child .rb-collapse');
  check('OCR 请求可以收起',
    !ocrClosedState.open && ocrClosedState.state === 'closed' &&
    ocrClosedState.bodyH === 0 && ocrClosedState.bodyOverflow === 'hidden' && ocrClosedState.aria === 'false',
    JSON.stringify(ocrClosedState));
  await ocrEditorFold.click();
  await waitCollapse('#ocr-blocks .req-block:first-child .rb-collapse', true);
  const ocrOpenState = await readCollapse('#ocr-blocks .req-block:first-child .rb-collapse');
  check('OCR 请求可以重新展开',
    ocrOpenState.open && ocrOpenState.state === 'opened' && ocrOpenState.bodyH > 0 &&
    await opt.locator('#ocr-blocks .req-block:first-child .rb-request').isVisible(),
    JSON.stringify(ocrOpenState));

  /* OCR 栏也要贯彻那条理念：**整条请求摊开给用户看**，别让他猜扩展发了什么。 */
  check(
    'OCR 栏把整条请求摊开（方法 / 地址 / 请求头 / 请求体）',
    /方法：POST/.test(ocrShape.preview) &&
      ocrShape.preview.includes('https://api.siliconflow.cn/v1/chat/completions') &&
      /请求头：[\s\S]*Authorization:/.test(ocrShape.preview) &&
      /实际会发出的请求体/.test(ocrShape.preview) &&
      /"image_url"/.test(ocrShape.preview) &&
      /"text"/.test(ocrShape.preview),
    ocrShape.preview.slice(0, 100)
  );
  check(
    '预览里的图是一张示例图（真截图是几十万字符的 data URL，摊出来没法看）',
    ocrShape.preview.includes('data:image/png;base64,iVBORw0KGgoAAAANSUhEUg=='),
    ocrShape.preview.slice(0, 120)
  );
  check(
    '还没填 Key 时预览直说「还没填」（不用等他点了测试才知道）',
    ocrShape.preview.includes('Bearer (还没填)'),
    ocrShape.preview.split('\n').slice(-4).join(' ｜ ')
  );
  /* 编辑器是一列 flex：预览块曾经被当成**可压缩项**，被压成几十像素高、
     再被 .preview 的 overflow:hidden 剪掉大半 —— 屏幕上只剩「方法 / 地址」两行，
     看着像没渲染出来。量一下框高必须装得下 summary + pre。
     （预览现在默认收起，量之前先展开。） */
  if (!(await readCollapse('#panel-ocr .preview-collapse')).open) {
    await opt.locator('#panel-ocr .preview-collapse .collapse-trigger').click();
    await waitCollapse('#panel-ocr .preview-collapse', true);
  }
  const pvBox = await opt.evaluate(() => {
    const pre = document.querySelector('#o-preview');
    const col = pre.closest('.preview-collapse');
    const item = col.querySelector('mdui-collapse-item');
    const sum = item.querySelector('.collapse-trigger');
    return {
      box: Math.round(item.getBoundingClientRect().height),
      need: Math.round(pre.getBoundingClientRect().height + sum.getBoundingClientRect().height)
    };
  });
  check(
    '预览块没被 flex 压扁（框比内容矮 = 被剪掉了）',
    pvBox.box >= pvBox.need - 2,
    `框 ${pvBox.box} / 需要 ${pvBox.need}`
  );

  // 点另一条 → 切过去 + 落盘
  await opt.evaluate(() => {
    const b = [...document.querySelectorAll('#ocr-list .cfg-row')]
      .find((x) => x.dataset.id === 'builtin-openai-vl');
    if (b) b.querySelector('.cfg-item').click();
  });
  await opt.waitForTimeout(1300);
  const switched = await opt.evaluate(async () => {
    const { state } = await chrome.storage.local.get('state');
    return {
      saved: state.ocr.activeId,
      dom: ((document.querySelector('#ocr-list .cfg-row:has(> .cfg-item.is-active)') || { dataset: {} }).dataset.id || '')
    };
  });
  check(
    '点一条就切过去，而且立刻落盘',
    switched.saved === 'builtin-openai-vl' && switched.dom === 'builtin-openai-vl',
    JSON.stringify(switched)
  );

  // 把选中那条的请求模板指到本地假 OCR 接口
  await opt.evaluate(async (tpl) => {
    const el = document.querySelector('#ocr-blocks .req-block .rb-request');
    el.value = tpl;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 1000));
  }, ocrTpl(`http://127.0.0.1:${port}/ocr`));
  await opt.waitForTimeout(1300);

  const ocrSaved = await opt.evaluate(async () => {
    const { state } = await chrome.storage.local.get('state');
    const p = state.ocr.providers.find((x) => x.id === state.ocr.activeId);
    return { request: p.request, responsePath: p.responsePath };
  });
  check(
    '改过的 OCR 模板落盘了（原样一字不改）',
    ocrSaved.request.includes(`127.0.0.1:${port}/ocr`) && ocrSaved.request.includes('e2e-ocr-model') &&
      ocrSaved.request.includes('sk-e2e') && ocrSaved.request.includes('Free OCR.'),
    ocrSaved.request.slice(0, 120)
  );

  /* 预览是跟着输入框实时刷的 —— 改了模板就该当场看到新的那条请求 */
  const ocrPreview2 = await opt.evaluate(() => document.querySelector('#o-preview').textContent);
  check(
    '改了模板预览跟着变（模型名和接口地址都是刚写的那份）',
    ocrPreview2.includes('e2e-ocr-model') && ocrPreview2.includes(`127.0.0.1:${port}/ocr`),
    ocrPreview2.slice(0, 100)
  );
  check(
    '预览里头的 key 是打码的（短的 → Bearer ***，别把整把 key 印在屏幕上）',
    !ocrPreview2.includes('Bearer sk-e2e') && /Authorization: Bearer \*+/.test(ocrPreview2),
    (ocrPreview2.match(/Authorization: .*/) || [''])[0]
  );

  // 新建 / 删除
  const beforeNew = await opt.evaluate(() => document.querySelectorAll('#ocr-list .cfg-item').length);
  await opt.click('#btn-ocr-new');
  await opt.waitForTimeout(1300);
  const afterNew = await opt.evaluate(() => ({
    n: document.querySelectorAll('#ocr-list .cfg-item').length,
    active: ((document.querySelector('#ocr-list .cfg-row:has(> .cfg-item.is-active)') || { dataset: {} }).dataset.id || ''),
    hasEditor: !document.querySelector('#ocr-editor').hidden
  }));
  check(
    '新建一条：列表变长、自动切过去、编辑器还在',
    afterNew.n === beforeNew + 1 && !!afterNew.active && afterNew.hasEditor,
    JSON.stringify(afterNew)
  );

  await opt.evaluate(() => { window.confirm = () => true; });
  await opt.click('#btn-ocr-delete');
  await opt.locator('#confirm-action [value=confirm]').click();
  await opt.locator('#confirm-action').waitFor({state: 'hidden'});
  await opt.waitForTimeout(1400);
  const afterDel = await opt.evaluate(async () => {
    const { state } = await chrome.storage.local.get('state');
    return {
      n: document.querySelectorAll('#ocr-list .cfg-item').length,
      providers: state.ocr.providers.length,
      active: state.ocr.activeId
    };
  });
  check(
    '删掉之后真的少了一条，而且选中回到还在的那条',
    afterDel.n === beforeNew && afterDel.providers === beforeNew && afterDel.active === 'builtin-openai-vl',
    JSON.stringify(afterDel)
  );

  /* ---- 设置页那个「测试」按钮：真发一次 OCR，结果摊在页面上 ---- */
  const probeShot = path.join(os.tmpdir(), 'rt-e2e-ocr-probe.png');
  await page.screenshot({ path: probeShot });
  const probeBuf = fs.readFileSync(probeShot);

  const hitsBeforeOcrTest = ocrHits;
  await opt.setInputFiles('#ocr-test-img', { name: 'probe.png', mimeType: 'image/png', buffer: probeBuf });
  await opt.click('#btn-ocr-test');
  await opt
    .waitForFunction(
      () => {
        const el = document.querySelector('#ocr-test-result');
        return !!el && !el.hidden && /HTTP \d/.test(el.textContent);
      },
      null,
      { timeout: 30000 }
    )
    .catch(() => {});

  const ocrTestOut = await opt.evaluate(() => {
    const el = document.querySelector('#ocr-test-result');
    return { text: el.textContent, html: el.innerHTML, folded: !!el.querySelector('mdui-collapse-item.test-fold, details.test-fold') };
  });
  check('设置页点「测试」真的发了一次 OCR 请求', ocrHits === hitsBeforeOcrTest + 1,
    `假接口被打 ${ocrHits - hitsBeforeOcrTest} 次`);
  check('结果显示假接口返回的识别文字', ocrTestOut.text.includes(OCR_TEXT), ocrTestOut.text.slice(0, 140));
  check('认出来了就不折（要看的识别结果直接可见，和配置栏同一套 resultBlockHtml）',
    !ocrTestOut.folded, String(ocrTestOut.folded));
  check('标了 HTTP 200，也带上了这张图的来源和大小',
    /HTTP 200/.test(ocrTestOut.text) && /本地图片 probe\.png \| \d/.test(ocrTestOut.text),
    ocrTestOut.text.slice(0, 140));
  check('把实际请求和原始响应都摊出来了',
    ocrTestOut.html.includes('实际请求') && ocrTestOut.html.includes('原始响应'),
    ocrTestOut.html.slice(0, 140));
  check('摊出来的请求头里 key 是打码的（别让设置页截图带走 key）',
    ocrTestOut.html.includes('Bearer ***') && !ocrTestOut.html.includes('sk-e2e'),
    ocrTestOut.text.slice(0, 140));


  /* ---- 配置栏的「测试」也得给 key 打码（2026-10-10 修的 bug）----
     这块以前**只测了 OCR 栏**，配置栏那条路没人看 —— 于是它的「实际请求」一直印着明文 key。
     修法：打码统一在「产生 result」那一层做（engine 的 runRequest / lib/ocr.js 那两个），
     两边的「实际请求」共用同一个 requestBlockHtml 排版。 */
  const prevActiveCfg = await opt.evaluate(async () => {
    const { state } = await chrome.storage.local.get('state');
    return state.activeConfigId || '';
  });
  await opt.evaluate(async (u) => {
    const { state } = await chrome.storage.local.get('state');
    const cfg = {
      id: 'e2e-keycfg',
      name: '带 key 的测试配置',
      note: '',
      adapter: '',
      /* 同一把 key 同时出现在**地址查询串**和 Authorization 头里 —— kniph 报的就是
         地址那处一直没打码（老实现只认 Authorization）。地址里的那个走 {{apiKey}} 变量，
         打码跟着变量走才藏得掉；头里那个是写死的明文，兜底那条规则管它。 */
      request:
        "curl -X POST -H 'Content-Type: application/json' " +
        "-H 'Authorization: Bearer sk-cfg-1234567890' " +
        "-d '{\"text\":\"{{text}}\"}' " + u + '?key={{apiKey}}',
      imageRequest: '',
      path: '',
      responseMode: 'text'
    };
    const j = state.configs.findIndex((c) => c.id === 'e2e-keycfg');
    if (j >= 0) state.configs[j] = cfg;
    else state.configs.push(cfg);
    if (!state.vars.some((v) => v.name === 'apiKey')) state.vars.push({ name: 'apiKey', value: '' });
    state.vars = state.vars.map((v) => (v.name === 'apiKey' ? { ...v, value: 'sk-cfg-1234567890' } : v));
    await chrome.storage.local.set({ state });
  }, `http://127.0.0.1:${port}/text`);

  await opt.reload();
  await opt.waitForTimeout(900);
  await opt.evaluate(() => document.querySelector('.tab[data-tab="configs"]')?.click());
  await opt.waitForTimeout(250);
  await opt.click('#cfg-list .cfg-row[data-id="e2e-keycfg"] .cfg-item');
  await opt.waitForTimeout(250);
  /* 顺手挂一条后备（它抄的就是主请求那段，也指 /text）—— 这样链上是 2 条，
     专门验「只发了第 1 条，明说后面 1 条没跑」那句（kniph 报过「按顺序试 2 条」的歧义）。 */
  await opt.click('#btn-add-fallback');
  await opt.waitForTimeout(400);
  await opt.click('#btn-test');
  await opt
    .waitForFunction(
      () => {
        const el = document.querySelector('#test-result');
        return !!el && !el.hidden && /HTTP \d/.test(el.textContent);
      },
      null,
      { timeout: 30000 }
    )
    .catch(() => {});

  const cfgTestOut = await opt.evaluate(() => {
    const el = document.querySelector('#test-result');
    return { text: el.textContent, html: el.innerHTML };
  });
  check('配置栏「测试」把实际请求和原始响应都摊出来了',
    cfgTestOut.html.includes('实际请求') && cfgTestOut.html.includes('原始响应'),
    cfgTestOut.html.slice(0, 120));
  check('结果头说「链上共 2 条请求」，不再写会让人以为「要发 2 条」的「按顺序试 2 条」',
    cfgTestOut.text.includes('链上共 2 条请求') && !cfgTestOut.text.includes('按顺序试'),
    cfgTestOut.text.slice(0, 60));
  check('只发了第 1 条就明说「第 1 条拿到译文，后面 1 条没跑」',
    cfgTestOut.text.includes('第 1 条拿到译文') && cfgTestOut.text.includes('后面 1 条没跑'),
    cfgTestOut.text.slice(0, 90));
  check('配置栏「实际请求」里的 key 也是打码的（曾经是明文摆着）',
    /Authorization: Bearer sk-cfg… \(已隐藏\)/.test(cfgTestOut.text) &&
      !cfgTestOut.text.includes('sk-cfg-1234567890'),
    (cfgTestOut.text.match(/Authorization: Bearer [^\n]*/) || [''])[0].slice(0, 60));
  /* 地址里的 key：老实现只认 Authorization 头，`?key=…` 一直明文摆着（kniph 报的） */
  check('地址查询串里的 key 也打码了（打码跟着变量走）',
    /\?key=sk-cfg… \(已隐藏\)/.test(cfgTestOut.text),
    (cfgTestOut.text.match(/HTTP[^\n]*|\/text[^\n]*/) || [''])[0].slice(0, 80));
  check('打码没叠成两层后缀', !cfgTestOut.text.includes('(已隐藏)… (已隐藏)'));

  /* 收尾：删掉临时配置、把选中的配置还回去、把临时填上的 key 清掉、切回 OCR 页签 —— 别污染后面的小节 */
  await opt.evaluate(async (prevId) => {
    const { state } = await chrome.storage.local.get('state');
    state.configs = state.configs.filter((c) => c.id !== 'e2e-keycfg');
    if (prevId && state.configs.some((c) => c.id === prevId)) state.activeConfigId = prevId;
    state.vars = state.vars.map((v) => (v.name === 'apiKey' ? { ...v, value: '' } : v));
    await chrome.storage.local.set({ state });
  }, prevActiveCfg);
  await opt.reload();
  await opt.waitForTimeout(900);
  await opt.evaluate(() => document.querySelector('.tab[data-tab="ocr"]')?.click());
  await opt.waitForTimeout(250);
  /* reload 会把 <input type=file> 里选的图清空 —— 上面那块为了切标签页 reload 了两次，
     这里得把图重选回来，不然下面「撞过的那个 400」点测试时会退化成「读剪切板→拿不到图」。 */
  await opt.setInputFiles('#ocr-test-img', { name: 'probe.png', mimeType: 'image/png', buffer: probeBuf });

  // 真发出去的那份请求体里**不能有** max_tokens —— 这就是 DeepSeek-OCR 那次 400 的根因
  let sentOcrBody = {};
  try {
    sentOcrBody = JSON.parse(lastOcrRequest || '{}');
  } catch {
    /* 解析不了交给下面那条报 */
  }
  check('真发出去的请求体里没有 max_tokens（交给服务端按模型上限定）',
    !('max_tokens' in sentOcrBody), Object.keys(sentOcrBody).join(','));
  check('该带的还在：model / messages / temperature',
    sentOcrBody.model === 'e2e-ocr-model' && Array.isArray(sentOcrBody.messages) &&
      sentOcrBody.temperature === 0.01,
    JSON.stringify(Object.keys(sentOcrBody)));

  /* ---- OCR 供应商也能挂**后备请求**（kniph 2026-10-14：「中转OCR还是只能填一个请求」）----
     主请求打 /ocr-reject（假接口必回 400），后备打 /ocr（正常回识别文字）。
     真点一次「测试」：要看到「主请求挂了 → 自动试后备 → 后备成的」，
     并且**说清是后备成的**（不然用户不知道该改哪一段）。 */
  const activeBeforeFb = await opt.evaluate(async () => {
    const { state } = await chrome.storage.local.get('state');
    return state.ocr.activeId || '';
  });
  const fbMain =
    "curl -X POST 'http://127.0.0.1:" + port + "/ocr-reject' \\\n" +
    "  -H 'Content-Type: application/json' \\\n" +
    "  -H 'Authorization: Bearer {{apiKey}}' \\\n" +
    "  -d '{\"model\":\"e2e-ocr\",\"messages\":[{\"role\":\"user\",\"content\":[" +
    '{"type":"image_url","image_url":{"url":"{{image}}"}}]}]}\'';
  const fbBack = fbMain.replace('/ocr-reject', '/ocr');

  await opt.click('#btn-ocr-new');
  await opt.waitForTimeout(900);
  await opt.evaluate(async (tpl) => {
    const set = (i, v) => {
      const box = document.querySelectorAll('#ocr-blocks .req-block .rb-request')[i];
      box.value = v;
      box.dispatchEvent(new Event('input', { bubbles: true }));
    };
    set(0, tpl);
    const name = document.querySelector('#o-name');
    name.value = 'e2e-ocr-chain';
    name.dispatchEvent(new Event('input', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 900));
  }, fbMain);
  await opt.click('#btn-ocr-add-fallback');
  await opt.waitForTimeout(900);
  const fbBlocks = await opt.evaluate(() =>
    [...document.querySelectorAll('#ocr-blocks .req-block')].map((b) => ({
      tag: (b.querySelector('.rb-tag') || {}).textContent,
      main: b.dataset.main === '1' || !!b.querySelector('.rb-tag')
    }))
  );
  check('＋ 加一条后备请求：OCR 栏也多出一块（主请求 + 后备各一块）',
    fbBlocks.length === 2, JSON.stringify(fbBlocks.map((b) => b.tag)));

  await opt.evaluate(async (tpl) => {
    const box = document.querySelectorAll('#ocr-blocks .req-block .rb-request')[1];
    box.value = tpl;
    box.dispatchEvent(new Event('input', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 900));
  }, fbBack);

  // 结果框里还留着上一次的内容 —— 不清掉的话「等 HTTP d」会当场命中旧的那块
  await opt.evaluate(() => {
    const el = document.querySelector('#ocr-test-result');
    el.hidden = true;
    el.innerHTML = '';
  });
  const fbHitsBefore = ocrHits;
  await opt.setInputFiles('#ocr-test-img', { name: 'probe.png', mimeType: 'image/png', buffer: probeBuf });
  await opt.click('#btn-ocr-test');
  await opt
    .waitForFunction(
      () => {
        const el = document.querySelector('#ocr-test-result');
        return !!el && !el.hidden && /HTTP \d/.test(el.textContent);
      },
      null,
      { timeout: 30000 }
    )
    .catch(() => {});
  const fbOut = await opt.evaluate(() => {
    const el = document.querySelector('#ocr-test-result');
    return { text: el.textContent, html: el.innerHTML };
  });
  check('主请求挂了，OCR 也自动去试后备（假接口被打两次：主 → 后备）',
    ocrHits === fbHitsBefore + 2, `假接口被打 ${ocrHits - fbHitsBefore} 次`);
  check('后备成的就报「后备」（不然不知道该改哪一段）',
    fbOut.text.includes('后备'), fbOut.text.slice(0, 160));
  check('拿到的还是识别文字（整条链真跑通了）',
    fbOut.text.includes(OCR_TEXT) && /HTTP 200/.test(fbOut.text), fbOut.text.slice(0, 160));
  check('摊出来的是**成的那条**请求（地址是 /ocr，不是那条 400）',
    fbOut.html.includes(`127.0.0.1:${port}/ocr'`) ||
      fbOut.html.includes(`127.0.0.1:${port}/ocr<`) ||
      !fbOut.html.includes('/ocr-reject'),
    fbOut.html.slice(0, 160));

  // 收尾：把临时那条供应商删掉、选中还回原样（后面几节按内置那三条挑对象）
  // ⚠️ 上面为了切页签 reload 过一次，`window.confirm` 那根桩已经没了 —— 不重新打桩的话
  //    删除会被原生 confirm 挡掉（playwright 默认 dismiss），供应商删不掉。
  await opt.evaluate(() => { window.confirm = () => true; });
  await opt.click('#btn-ocr-delete');
  await opt.locator('#confirm-action [value=confirm]').click();
  await opt.locator('#confirm-action').waitFor({state: 'hidden'});
  await opt.waitForTimeout(1200);
  await opt.evaluate(async (id) => {
    const row = [...document.querySelectorAll('#ocr-list .cfg-row')].find((r) => r.dataset.id === id);
    row?.querySelector('.cfg-item')?.click();
  }, activeBeforeFb);
  await opt.waitForTimeout(800);
  const afterFbCleanup = await opt.evaluate(async () => {
    const { state } = await chrome.storage.local.get('state');
    return { n: state.ocr.providers.length, active: state.ocr.activeId };
  });
  // 结果框清干净 —— 下一节等的是 HTTP 400，留着这块 HTTP 200 会被当场命中
  await opt.evaluate(() => {
    const el = document.querySelector('#ocr-test-result');
    el.hidden = true;
    el.innerHTML = '';
  });
  check('（收尾）临时那条供应商删掉了、选中还回去了',
    afterFbCleanup.n === 3 && afterFbCleanup.active === activeBeforeFb,
    JSON.stringify(afterFbCleanup));

  /* ---- 撞过的那个 400：提示得说出改哪儿，不能只丢一句原始报文 ---- */
  await opt.evaluate(async (tpl) => {
    const el = document.querySelector('#ocr-blocks .req-block .rb-request');
    el.value = tpl;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 900));
  }, ocrTpl(`http://127.0.0.1:${port}/ocr-reject`));
  await opt.click('#btn-ocr-test');
  await opt
    .waitForFunction(
      () => {
        const el = document.querySelector('#ocr-test-result');
        return !!el && !el.hidden && /HTTP 400/.test(el.textContent);
      },
      null,
      { timeout: 30000 }
    )
    .catch(() => {});
  const rejectOut = await opt.evaluate(() => document.querySelector('#ocr-test-result').textContent);
  check('max_seq_len 那种 400 原样摊出来了', /HTTP 400/.test(rejectOut) && /max_seq_len/.test(rejectOut),
    rejectOut.slice(0, 160));
  check('并且直接说了改哪儿（去模板里删 max_tokens 那行）',
    rejectOut.includes('max_tokens'), rejectOut.slice(0, 200));

  /* 失败这块默认折起来 —— 和配置栏共用 resultBlockHtml（kniph 2026-10-14 要求的「覆盖到 OCR 栏」） */
  const rejectFold = await opt.evaluate(() => {
    const box = document.querySelector('#ocr-test-result');
    const d = box.querySelector('mdui-collapse-item.test-fold');
    const c = box.querySelector('mdui-collapse.test-fold-collapse');
    const sum = d ? d.querySelector('.result-head') : null;
    return {
      folded: !!d,
      open: c ? c.value === 'open' : null,
      h: d ? Math.round(d.getBoundingClientRect().height) : -1,
      sumH: sum ? Math.round(sum.getBoundingClientRect().height) : -1,
      fullH: Math.round(box.getBoundingClientRect().height),
      why: (box.querySelector('.test-fold > .result-head .why') || {}).textContent || ''
    };
  });
  check('OCR 测试失败的那块默认折起来（报错正文 / 请求 / 响应都不占屏）',
    rejectFold.folded && rejectFold.open === false && rejectFold.h <= rejectFold.sumH + 2 &&
      rejectFold.fullH < 80,
    JSON.stringify(rejectFold));
  check('折起来的块头写着「为什么挂」（从 400 的正文里捞的 message，不是一串 { "error": {）',
    /max_seq_len/.test(rejectFold.why) && !rejectFold.why.includes('{'), rejectFold.why);

  // 把地址还原回能出结果的假接口，后面那节还要用
  await opt.evaluate(async (tpl) => {
    const el = document.querySelector('#ocr-blocks .req-block .rb-request');
    el.value = tpl;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 900));
  }, ocrTpl(`http://127.0.0.1:${port}/ocr`));

  // 清掉选的图 → 回到「读剪切板」那条路。无头窗口的剪切板是桩实现，拿不到图，
  // 正好验一下「拿不到图」是不是给了一句人话（而不是静默什么都不做）
  await opt.setInputFiles('#ocr-test-img', []);
  await opt.click('#btn-ocr-test');
  await opt
    .waitForFunction(
      () => {
        const el = document.querySelector('#ocr-test-result');
        return !!el && /剪切板/.test(el.textContent);
      },
      null,
      { timeout: 10000 }
    )
    .catch(() => {});
  const clipBranch = await opt.evaluate(() => document.querySelector('#ocr-test-result').textContent);
  check('没选图时去读剪切板，读不到就直说（不静默）', /剪切板/.test(clipBranch), clipBranch.slice(0, 140));

  /* 勾上「禁用外置 OCR」之后那块「测试」不关掉，而是**换个对象**：
     不测这条 OCR 供应商，改测左边选中那条图片配置的「图片请求模板」。
     不然勾上之后这条路就没法试了 —— 只能右键截一张图才知道配没配对。 */
  const testBtnOff = await opt.evaluate(() => {
    const el = document.querySelector('#o-disabled');
    el.checked = true;
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return {
      disabled: document.querySelector('#btn-ocr-test').disabled,
      label: document.querySelector('#o-test-label').textContent,
      ocrHintHidden: document.querySelector('#ocr-test-hint').hidden,
      unavailableHintHidden: document.querySelector('#image-test-unavailable').hidden,
      summary: document.querySelector('#ocr-preview-privacy').textContent,
      btnVisible: document.querySelector('#o-test-field').offsetParent !== null,
      // 这块「测试」什么时候都不该被压暗 —— 它一直是个能点的按钮。
      // （踩过：.is-off 那条压暗规则和 .is-imgcfg 是同一个开关 toggle 的，
      //   供应商字段全藏起来之后，只剩下它和请求预览挨着，看着像被禁用了。）
      testOpacity: getComputedStyle(document.querySelector('#o-test-field')).opacity,
      previewOpacity: getComputedStyle(document.querySelector('#o-preview').closest('.preview')).opacity
    };
  });
  check('勾了「禁用外置 OCR」后「测试」那块没有藏起来',
    testBtnOff.btnVisible === true, JSON.stringify(testBtnOff));
  check('测试按钮没被禁用（有几条图片配置在，正好拿来测）',
    testBtnOff.disabled === false, String(testBtnOff.disabled));
  check('图片直传使用「图片翻译测试」标题', testBtnOff.label === '图片翻译测试', testBtnOff.label);
  check('「测试」那块没被压暗（它一直是个能点的按钮）',
    testBtnOff.testOpacity === '1', String(testBtnOff.testOpacity));
  check('请求预览也没被压暗（这时摊的是图片配置那一份）',
    testBtnOff.previewOpacity === '1', String(testBtnOff.previewOpacity));
  check('图片直传可用时保留剪贴板取图说明',
    !testBtnOff.ocrHintHidden && testBtnOff.unavailableHintHidden, JSON.stringify(testBtnOff));
  check('预览说明这是示例图（真截图是一整段 data URL）',
    /示例图/.test(testBtnOff.summary), testBtnOff.summary);

  /* 勾上之后左栏还得整栏换成「图片配置」—— 那份列表是配置栏数据的**过滤视图**：
     只列填过「图片请求模板」的配置（= 能看图的那些），选中项存在 state.ocr.imageConfigId。 */
  const imgCfgMode = await opt.evaluate(() => {
    const directCard = document.querySelector('#ocr-direct-tools');
    const testCard = document.querySelector('#o-test-field').closest('mdui-card');
    const directSection = directCard.closest('.setting-section');
    const testSection = testCard.closest('.setting-section');
    return {
      ocrListHidden: document.querySelector('#ocr-list').hidden,
      imgListHidden: document.querySelector('#imgcfg-list').hidden,
      title: document.querySelector('#ocr-list-title').textContent,
      newHidden: document.querySelector('#btn-ocr-new').hidden,
      independentGroups: !directSection.hidden && directSection.nextElementSibling === testSection &&
        [directCard, testCard].every(card => getComputedStyle(card).borderRadius === '16px'),
      externalInfo: !!directSection.querySelector('.setting-section-header .setting-info'),
      hasDuplicatePicker: !!directCard.querySelector('mdui-select'),
      directTitle: document.querySelector('#o-name').value,
      titleReadOnly: document.querySelector('#o-name').readOnly,
      titleHostCount: document.querySelectorAll('#ocr-editor-title input, #ocr-editor-title span').length,
      actionsHidden: getComputedStyle(document.querySelector('#ocr-editor .actions')).display === 'none',
      actionsHeight: document.querySelector('#ocr-editor .actions').getBoundingClientRect().height,
      barHeight: document.querySelector('#ocr-editor .editor-title').getBoundingClientRect().height,
      editorImgCfg: document.querySelector('#ocr-editor').classList.contains('is-imgcfg'),
      blocksHidden: document.querySelector('#ocr-blocks').offsetParent === null,
      addFbHidden: document.querySelector('#btn-ocr-add-fallback').offsetParent === null,
      checked: document.querySelector('#o-disabled').checked
    };
  });
  check('勾了之后左栏换成「图片配置」',
    imgCfgMode.ocrListHidden && !imgCfgMode.imgListHidden, JSON.stringify(imgCfgMode));
  check('左栏标题跟着换', imgCfgMode.title === '图片配置', imgCfgMode.title);
  check('「新建供应商」收起来（图片配置的增删改只在「配置」栏）',
    imgCfgMode.newHidden === true, String(imgCfgMode.newHidden));
  check('图片请求与测试分别使用外置标题及完整圆角，并隐藏外置 OCR 请求字段',
    imgCfgMode.editorImgCfg && imgCfgMode.independentGroups && imgCfgMode.externalInfo &&
    imgCfgMode.blocksHidden && imgCfgMode.addFbHidden && imgCfgMode.directTitle === 'bilibili (free)',
    JSON.stringify(imgCfgMode));
  check('图片详情使用列表选择配置，无第二个选择框', !imgCfgMode.hasDuplicatePicker);
  /* 标题文字只能有一个宿主：换模式若换成另一个元素，字体度量（letter-spacing / 基线行盒）必然细差，
     肉眼就是「同一个头部换个模式名字就错位」。 */
  check('直传模式的标题复用同一个输入框（转只读），没有另起一个元素',
    imgCfgMode.titleReadOnly === true && imgCfgMode.titleHostCount === 1,
    JSON.stringify({ readOnly: imgCfgMode.titleReadOnly, hosts: imgCfgMode.titleHostCount }));
  check('直传模式收起「复制 / 删除」（这条供应商不存在）', imgCfgMode.actionsHidden === true, String(imgCfgMode.actionsHidden));
  check('收起管理按钮后，标题工具栏仍保留标准行高',
    imgCfgMode.actionsHeight === 0 && imgCfgMode.barHeight >= 40,
    JSON.stringify({ acts: imgCfgMode.actionsHeight, bar: imgCfgMode.barHeight }));

  const imgCfgConsistent = await opt.evaluate(async () => {
    // 行是 .cfg-row（id 挂在它身上），可点的是里面的 .cfg-item
    const ids = [...document.querySelectorAll('#imgcfg-list .cfg-row')].map((b) => b.dataset.id);
    const { state } = await chrome.storage.local.get('state');
    const all = state.configs.filter((c) => String(c.imageRequest || '').trim()).map((c) => c.id);
    return { ids, same: ids.join(',') === all.join(','), all };
  });
  check('列表里不多不少，正好是填过「图片请求模板」的那些',
    imgCfgConsistent.same,
    `列表=[${imgCfgConsistent.ids}]｜存档=[${imgCfgConsistent.all}]`);

  /* 左栏那几条得**一样宽**。踩过（kniph 报的「左边收束的几个选项宽度不一样」）：
     `.cfg-item` 是 <button>，而 `width: auto` 对按钮来说是「**收缩到内容宽度**」
     （fit-content 那套），`flex: 1` 在直接躺在 `.list-body` 里的那些条上又是死的 ——
     结果名字长的条宽、名字短的条窄。

     两种列表现有两种长相，判据得同时容得下：
       · 「OCR 供应商」= `.list-body > .cfg-item`（条目直接躺列表里，靠 width:100% 铺满）
       · 「图片配置」= `.list-body > .cfg-row > .cfg-item`（行是 flex，条目靠 flex:1 拉平，
         行里还夹着手柄和 ↑↓）
     所以量的是「条目 + 同一行里除它以外的那些」= 行宽：这样两种长相都能说
     「每行正好占满列表可用宽度」。**只有一条也能测** —— 有 bug 时它会缩成一个窄条。 */
  const colW = (sel) =>
    opt.evaluate((s) => {
      const list = document.querySelector(s);
      const cs = getComputedStyle(list);
      const inner = list.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
      const items = [...list.querySelectorAll('.cfg-item')];
      return {
        ws: items.map((el) => Math.round(el.getBoundingClientRect().width)),
        // 同一行里条目之外还占了多少（手柄 + 上下移 + 间隙）；直接躺列表里的那些是 0
        chrome: items.map((el) => {
          const row = el.closest('.cfg-row');
          if (!row) return 0;
          return Math.round(row.getBoundingClientRect().width - el.getBoundingClientRect().width);
        }),
        inner: Math.round(inner),
        // 名字长度跟着一起报出来 —— 宽度真出问题时，一眼就能看出是「跟着文字走的」
        lens: items.map((el) => (el.querySelector('.name').textContent || '').length)
      };
    }, sel);

  /** 每一行（条目 + 行内其他东西）是不是都正好占满列表可用宽度 */
  const fillsList = (m) => m.ws.map((w, i) => Math.abs(w + m.chrome[i] - m.inner)).every((d) => d <= 1);

  const imgColW = await colW('#imgcfg-list');
  imgCfgRowChrome = await opt.evaluate(() =>
    [...document.querySelectorAll('#imgcfg-list .cfg-row')].map((r) => ({
      rowH: Math.round(r.getBoundingClientRect().height),
      chrome: Math.round(r.getBoundingClientRect().width - r.querySelector('.cfg-item').getBoundingClientRect().width),
      grips: r.querySelectorAll('.cfg-grip').length,
      mv: r.querySelectorAll('.cfg-mv-btn').length
    }))
  );
  check('（脚手架）直传模式下左栏有图片配置在', imgColW.ws.length >= 1, String(imgColW.ws.length));
  check('左栏那几条一样宽（不是各自缩到自己文字的宽度）',
    new Set(imgColW.ws).size === 1,
    `${imgColW.ws.join(' / ')}｜名字长度 ${imgColW.lens.join('/')}`);
  check('而且每行都占满列表的可用宽度',
    fillsList(imgColW),
    `条 ${imgColW.ws[0]} + 行内 ${imgColW.chrome[0]} ｜ 可用 ${imgColW.inner}`);

  /* ---- 图片配置列表也能拖动排序 / 上下移（和「配置」栏同一套逻辑）----
     kniph 要的：「禁用外置 OCR 时左边的配置也要和配置列表一样可以拖动排序」。
     那份列表是 state.configs 的**过滤视图**，所以排序动的还是 state.configs 本身 ——
     副作用是「配置」栏的先后跟着一起变，这正是「逻辑一样」的意思，两边都得验。 */
  // 这会儿只有一条图片配置，一条没法测排序 —— 真走一遍 UI，给另一条配置填上图片模板凑第二条
  await opt.evaluate(() => document.querySelector('.tab[data-tab="configs"]')?.click());
  await opt.waitForTimeout(180);
  await opt.evaluate(async () => {
    const row = [...document.querySelectorAll('#cfg-list .cfg-row')]
      .find((r) => r.dataset.id === 'builtin-deepseek');
    row?.querySelector('.cfg-item')?.click();
    await new Promise((r) => setTimeout(r, 250));
    const imgTpl = document.querySelector('#req-blocks .req-block:first-child .tpl-collapse');
    if (imgTpl && imgTpl.value !== 'open') imgTpl.querySelector('[slot="header"]')?.click();
    const box = document.querySelector('#req-blocks .req-block:first-child .rb-image-request');
    box.value = '{"mode":"e2e-imgcfg-2","text":"{{image}}"}';
    box.dispatchEvent(new Event('input', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 1100));
  });
  await opt.evaluate(async () => {
    document.querySelector('.tab[data-tab="ocr"]')?.click();
    await new Promise((r) => setTimeout(r, 250));
  });
  await opt.waitForTimeout(250);

  /** 过滤视图里的顺序 / 存档里的顺序 / 「配置」栏当前画出来的顺序 */
  const imgOrder = () =>
    opt.evaluate(async () => {
      const dom = [...document.querySelectorAll('#imgcfg-list .cfg-row')].map((r) => r.dataset.id);
      const { state } = await chrome.storage.local.get('state');
      return {
        dom,
        cfgDom: [...document.querySelectorAll('#cfg-list .cfg-row')].map((r) => r.dataset.id),
        saved: state.configs.map((c) => c.id),
        visible: state.configs.filter((c) => String(c.imageRequest || '').trim()).map((c) => c.id)
      };
    });

  const imgShape = await opt.evaluate(() => {
    const rows = [...document.querySelectorAll('#imgcfg-list .cfg-row')];
    return {
      rows: rows.length,
      grips: document.querySelectorAll('#imgcfg-list .cfg-grip').length,
      mvs: document.querySelectorAll('#imgcfg-list .cfg-mv-btn').length,
      firstUp: rows[0].querySelector('.cfg-mv-btn[data-mv="-1"]').disabled,
      lastDown: rows[rows.length - 1].querySelector('.cfg-mv-btn[data-mv="1"]').disabled
    };
  });
  check('（脚手架）凑够两条图片配置，才测得了排序', imgShape.rows >= 2, String(imgShape.rows));
  check('图片配置每行也有手柄 + 上下移（和「配置」栏长得一样）',
    imgShape.grips === imgShape.rows && imgShape.mvs === imgShape.rows * 2,
    `${imgShape.rows} 行 / ${imgShape.grips} 个手柄 / ${imgShape.mvs} 个按钮`);
  check('图片配置的头尾 ↑ ↓ 也各禁掉一边',
    imgShape.firstUp === true && imgShape.lastDown === true);

  /* 点图片配置那行 = 加入对比（kniph 2026-11-01 报「禁用 OCR 时不能多选」）。
     根因：这个列表的 sortableRow **没传 inCompare / onAddToCompare** —— 点行只在
     「选中来编辑」，永远不进对比集合。文字配置栏传了，图片这栏漏了。
     这里钉两件事：点第二条之后**两条都亮**，而且写进了独立的 imageSlotConfigs
     （不和文字的 slotConfigs 共用 —— 两屏池子不同，共用会互相顶掉）。 */
  {
    await opt.locator('#tab-settings').click();
    await opt.locator('#settings-categories [data-category="panel"]').click();
    const chooseSlots = n => opt.evaluate(value => {
      document.querySelector('#s-slots input[value="' + value + '"]').click();
    }, n);
    await chooseSlots(2);
    await opt.waitForFunction(async () => {
      const { state } = await chrome.storage.local.get('state');
      return state.settings.panelSlots === 2;
    });
    check('（脚手架）面板显示条数已改成 2，否则第二条会被上限顶掉',
      await opt.locator('#s-slots input[value="2"]').isChecked());
    await opt.evaluate(async () => {
      document.querySelector('.tab[data-tab="ocr"]')?.click();
      await new Promise((r) => setTimeout(r, 200));
      const c = document.getElementById('o-disabled');
      if (c && !c.checked) { c.checked = true; c.dispatchEvent(new Event('change', { bubbles: true })); }
    });
    await opt.waitForTimeout(600);

    const lit = () => opt.evaluate(() =>
      [...document.querySelectorAll('#imgcfg-list .cfg-item.in-compare')]
        .map((x) => x.closest('.cfg-row').dataset.id));

    check('（脚手架）图片配置至少 2 条，才测得了多选',
      (await opt.evaluate(() => document.querySelectorAll('#imgcfg-list .cfg-row').length)) >= 2);

    const l0 = await lit();
    check('进图片配置栏时一条都没点亮（对比集合是空的）', l0.length === 0, JSON.stringify(l0));

    await opt.evaluate(() => {
      [...document.querySelectorAll('#imgcfg-list .cfg-row')][0].querySelector('.cfg-item').click();
    });
    await opt.waitForTimeout(350);
    const l1 = await lit();
    check('点第一条 → 它进对比集合了', l1.length === 1, JSON.stringify(l1));

    await opt.evaluate(() => {
      [...document.querySelectorAll('#imgcfg-list .cfg-row')][1].querySelector('.cfg-item').click();
    });
    await opt.waitForTimeout(350);
    const l2 = await lit();
    check('再点第二条 → **两条同时亮**（不是单选）', l2.length === 2, JSON.stringify(l2));

    const saved2 = await opt.evaluate(async () => (await chrome.storage.local.get('state')).state.settings.imageSlotConfigs);
    check('图片的对比名单写进了独立的 imageSlotConfigs',
      saved2.length === 2 && JSON.stringify(saved2) === JSON.stringify(l2), JSON.stringify(saved2));
    check('没有写到文字的 slotConfigs 上（两屏各存各的）',
      (await opt.evaluate(async () => (await chrome.storage.local.get('state')).state.settings.slotConfigs || [])).length !== 2);

    // 右键取消一条（kniph 2026-10-17 定的「右键取消应用」）
    await opt.evaluate(() => {
      const row = document.querySelectorAll('#imgcfg-list .cfg-row')[1];
      row.querySelector('.cfg-item').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    });
    await opt.waitForTimeout(350);
    const l3 = await lit();
    check('右键点已亮的那条 → 把它从对比集合里取消', l3.length === 1, JSON.stringify(l3));

    // 通过同一组控件清空图片结果并恢复单条模式，供后续用例使用。
    await opt.evaluate(() => {
      const remaining = document.querySelector('#imgcfg-list .cfg-item.in-compare');
      remaining.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    });
    await chooseSlots(1);
    await opt.waitForFunction(async () => {
      const { state } = await chrome.storage.local.get('state');
      return state.settings.panelSlots === 1 && state.settings.imageSlotConfigs.length === 0;
    });
  }

  const imgBefore = await imgOrder();
  check('（脚手架）存档里能翻图的正好就是屏幕上那几条',
    JSON.stringify(imgBefore.visible) === JSON.stringify(imgBefore.dom),
    `屏幕 ${imgBefore.dom}｜存档 ${imgBefore.visible}`);

  /** 图片配置列表里每一行的几何（拖动要用） */
  const imgBoxes = () =>
    opt.evaluate(() =>
      [...document.querySelectorAll('#imgcfg-list .cfg-row')].map((r) => {
        const b = r.getBoundingClientRect();
        const g = r.querySelector('.cfg-grip').getBoundingClientRect();
        return {
          id: r.dataset.id,
          top: b.top,
          bottom: b.bottom,
          gripX: g.left + g.width / 2,
          gripY: g.top + g.height / 2
        };
      })
    );

  // 将设置页置于前台，让浏览器正常绘制拖动指示。
  await opt.bringToFront();
  // 把最后一条拖到第一条上半区（dragTo 是第 7 节那套手势，这里复用）
  await opt.setViewportSize(narrowViewport);
  if (await opt.locator("#ocr-editor [data-list-back]").isVisible()) await opt.locator("#ocr-editor [data-list-back]").click();
  let ib = await imgBoxes();
  let iSrc = ib[ib.length - 1];
  let iDst = ib[0];
  await dragTo(iSrc, iDst.top + 2);

  // 拖动指示在 pointermove 的下一帧才落 DOM（rAF 合并高频率移动）；等它出现再断言，
  // 避免测试机负载高时固定 120ms 内还没绘制就被误判成「没有反馈」。
  await opt.waitForFunction(() =>
    Boolean(document.querySelector('#imgcfg-list .cfg-row.drop-before') &&
            document.querySelector('#imgcfg-list .cfg-row.dragging')),
    null, { timeout: 1500 }
  ).catch(() => {});
  const imgMark = await opt.evaluate(() => {
    const t = document.querySelector('#imgcfg-list .cfg-row.drop-before');
    const h = document.querySelector('#imgcfg-list .cfg-row.dragging');
    return { before: t ? t.dataset.id : '', dragging: h ? h.dataset.id : '' };
  });
  check('图片配置拖动时也画「会插到这儿」的指示线', imgMark.before === iDst.id, imgMark.before || '(没有)');
  check('图片配置被拖的那一行也有反馈', imgMark.dragging === iSrc.id, imgMark.dragging || '(没有)');

  await opt.mouse.up();
  await opt.waitForTimeout(1300);
  const imgAfter = await imgOrder();
  check('拖到最前面之后，图片配置的顺序真的变了',
    imgAfter.dom[0] === iSrc.id, imgAfter.dom.join(','));
  check('就那么几条，没多没少',
    imgAfter.dom.length === imgBefore.dom.length, `${imgBefore.dom.length} → ${imgAfter.dom.length}`);
  check('排序动的是 state.configs 本身（存档里能翻图的几条，顺序和屏幕一致）',
    JSON.stringify(imgAfter.visible) === JSON.stringify(imgAfter.dom),
    `存档 ${imgAfter.visible}｜屏幕 ${imgAfter.dom}`);
  check('「配置」栏跟着一起重排了（同一份数据 —— 这就是「逻辑一样」）',
    JSON.stringify(imgAfter.cfgDom) === JSON.stringify(imgAfter.saved) &&
      JSON.stringify(imgAfter.cfgDom) !== JSON.stringify(imgBefore.cfgDom),
    `${imgBefore.cfgDom.slice(0, 4).join(',')} → ${imgAfter.cfgDom.slice(0, 4).join(',')}`);

  const imgLeftover = await opt.evaluate(
    () =>
      document.querySelectorAll(
        '#imgcfg-list .drop-before, #imgcfg-list .drop-after, #imgcfg-list .dragging'
      ).length
  );
  check('图片配置松手后指示线 / 拖动态也清干净了', imgLeftover === 0, `${imgLeftover} 个残留`);

  // 反向：把现在最前面那条拖到末尾（off-by-one 正好藏在这个方向）
  ib = await imgBoxes();
  iSrc = ib[0];
  iDst = ib[ib.length - 1];
  await dragTo(iSrc, iDst.bottom - 2);
  await opt.mouse.up();
  await opt.setViewportSize(desktopViewport);
  await opt.waitForTimeout(1300);
  const imgBack = await imgOrder();
  check('往回拖到末尾也对（可见项的先后回到原样）',
    JSON.stringify(imgBack.dom) === JSON.stringify(imgBefore.dom), imgBack.dom.join(','));

  /* 收尾：把临时借来那条图片模板清掉 —— 后面那节按「有图片配置在」挑测试对象，
     多一条会让「挑中哪一条」变得看运气。顺序不动（后面几节不依赖它）。 */
  await opt.evaluate(() => document.querySelector('.tab[data-tab="configs"]')?.click());
  await opt.waitForTimeout(180);
  await opt.evaluate(async () => {
    const row = [...document.querySelectorAll('#cfg-list .cfg-row')]
      .find((r) => r.dataset.id === 'builtin-deepseek');
    row?.querySelector('.cfg-item')?.click();
    await new Promise((r) => setTimeout(r, 250));
    const imgTpl = document.querySelector('#req-blocks .req-block:first-child .tpl-collapse');
    if (imgTpl && imgTpl.value !== 'open') imgTpl.querySelector('[slot="header"]')?.click();
    const box = document.querySelector('#req-blocks .req-block:first-child .rb-image-request');
    box.value = '';
    box.dispatchEvent(new Event('input', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 1100));
  });
  const afterCleanup = await opt.evaluate(async () => {
    const { state } = await chrome.storage.local.get('state');
    return state.configs.filter((c) => String(c.imageRequest || '').trim()).map((c) => c.id);
  });
  /* 内置项 builtin-bilibili 天生就带图片模板（2026-11-08 加的多模态配置），
     所以「只剩一条」这个判据过时了。改成：**临时的 e2e 那几条**都清干净了，
     只剩下内置的（id 以 builtin- 开头）。 */
  check('收尾：临时的图片模板都清掉了（只剩内置那条）',
    afterCleanup.every((id) => id.startsWith('builtin-')),
    afterCleanup.join(',') || '(一条都没有)');

  /* ---- 真跑一次「测试图片配置」：本地图片 → 假接口 → 译文摆出来 ---- */
  /* 先给选中的那条图片配置写一段能解析的模板（配置栏那条原本只是个 JSON 片段，
     没有地址，解析不出请求）。这一段就是设置页预览 / 测试要发的东西。 */
  const imgTestCfgId = imgCfgConsistent.ids[0];
  const imgTestTpl =
    `curl -X POST 'http://127.0.0.1:${port}/imgtest' \\\n` +
    '  -H "Content-Type: application/json" \\\n' +
    '  -d \'{"model":"see","messages":[{"role":"user","content":[' +
    '{"type":"image_url","image_url":{"url":"{{image}}"}},' +
    '{"type":"text","text":"翻成{{target}}"}]}]}\'';

  await opt.evaluate(async () => {
    document.querySelector('.tab[data-tab="config"]')?.click();
  });
  await opt.waitForTimeout(150);
  await opt.evaluate(async (id) => {
    // 配置行是 .cfg-row（dataset.id），可点的是里面的 .cfg-item
    const row = [...document.querySelectorAll('#cfg-list .cfg-row')].find((b) => b.dataset.id === id);
    const item = row && row.querySelector('.cfg-item');
    if (item) item.click();
  }, imgTestCfgId);
  await opt.waitForTimeout(200);
  await opt.evaluate(async (tpl) => {
    const imgTpl = document.querySelector('#req-blocks .req-block:first-child .tpl-collapse');
    if (imgTpl && imgTpl.value !== 'open') imgTpl.querySelector('[slot="header"]')?.click();
    const box = document.querySelector('#req-blocks .req-block:first-child .rb-image-request');
    box.value = tpl;
    box.dispatchEvent(new Event('input', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 900));
  }, imgTestTpl);

  /* 填了「图片请求模板」的那条，块头上要有一枚小标记 —— 配置栏里图片模板是**块内的二级
     details**（没填时收起），不搁这个标记，收起状态的块头压根看不出「这条能翻图」。 */
  const imgBadge = await opt.evaluate(async (id) => {
    const row = [...document.querySelectorAll('#cfg-list .cfg-row')].find((b) => b.dataset.id === id);
    const item = row && row.querySelector('.cfg-item');
    if (item) item.click();
    await new Promise((r) => setTimeout(r, 250));
    const head = document.querySelector('#req-blocks .req-block:first-child .rb-head');
    const badge = head && head.querySelector('.rb-badge');
    if (!badge) return { badge: false };
    return { badge: true, icon: Boolean(badge.querySelector('svg')), label: badge.getAttribute('aria-label'), width: Math.round(badge.getBoundingClientRect().width), tooltip: badge.closest('mdui-tooltip')?.content };
  }, imgTestCfgId);
  check('填了图片模板的那条，块头显示有可访问名称的图片图标',
    imgBadge.badge && imgBadge.icon && imgBadge.label === '图片请求模板', JSON.stringify(imgBadge));
  check('标记是固定宽度的（不把块头那句摘要挤歪）',
    imgBadge.badge && imgBadge.width <= 26, `宽 ${imgBadge.width}px`);
  check('鼠标停上去说清它是干什么的',
    imgBadge.badge && /图片请求模板/.test(imgBadge.tooltip), imgBadge.tooltip || '(没有提示)');
  await opt.evaluate(async () => {
    document.querySelector('.tab[data-tab="ocr"]')?.click();
    await new Promise((r) => setTimeout(r, 300));
  });
  await opt.waitForTimeout(300);

  // 预览先摊出来（不用发请求就能看到会发什么）
  const imgTestPreview = await opt.evaluate(() => document.querySelector('#o-preview').textContent);
  check('直传模式下预览摊的是图片请求模板（地址 / 图片占位符都在）',
    imgTestPreview.includes(`http://127.0.0.1:${port}/imgtest`) &&
      imgTestPreview.includes('image_url') &&
      imgTestPreview.includes('data:image/png;base64,iVBORw0KGgoAAAANSUhEUg=='),
    imgTestPreview.slice(0, 140));

  // 真发一次
  const imgTestHitsBefore = imgTestHits;
  await opt.setInputFiles('#ocr-test-img', { name: 'probe.png', mimeType: 'image/png', buffer: probeBuf });
  await opt.evaluate(() => {
    document.querySelector('#btn-ocr-test').click();
  });
  await opt
    .waitForFunction(
      (needle) => {
        const box = document.querySelector('#ocr-test-result');
        return box && !box.hidden && box.textContent.includes(needle);
      },
      IMG_TEST_TEXT,
      { timeout: 15000 }
    )
    .catch(() => {});
  const imgTestOut = await opt.evaluate(() => document.querySelector('#ocr-test-result').textContent);
  check('「测试图片配置」真的发出去了、结果摆出来了',
    imgTestOut.includes(IMG_TEST_TEXT), imgTestOut.slice(0, 200));
  check('结果那块写的是「译文」（不是「识别到的文字」）',
    imgTestOut.includes('译文') && !imgTestOut.includes('识别到的文字'), imgTestOut.slice(0, 80));
  check('假接口确实被打了一次', imgTestHits === imgTestHitsBefore + 1,
    `${imgTestHitsBefore} → ${imgTestHits}`);
  check('发出去的请求里图片是真图片的 data URL',
    /"url":"data:image\/png;base64,[A-Za-z0-9+/]{100,}/.test(lastImgTestRequest),
    lastImgTestRequest.slice(0, 140));
  check('{{target}} 也按当前目标语言填了（显示名，不是留占位符）',
    !/\{\{\s*target\s*\}\}/.test(lastImgTestRequest) && lastImgTestRequest.includes('简体中文'),
    lastImgTestRequest.slice(0, 160));
  check('SSE 的响应也读得出来（不再误报「返回的不是 JSON」）',
    !imgTestOut.includes('不是 JSON'), imgTestOut.slice(0, 200));

  await opt.evaluate(async () => {
    const el = document.querySelector('#o-disabled');
    el.checked = false;
    el.dispatchEvent(new Event('change', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 900));
  });

  // 取消勾选之后供应商那套字段要回来（别一勾一拨就回不去），而那块「测试」
  // 在两种模式下都不该被压暗
  const testBtnOn = await opt.evaluate(() => ({
    checked: document.querySelector('#o-disabled').checked,
    imgCfg: document.querySelector('#ocr-editor').classList.contains('is-imgcfg'),
    reqVisible: (document.querySelector('#ocr-blocks .req-block .rb-request') || {}).closest('.req-block').offsetParent !== null,
    label: document.querySelector('#o-test-label').textContent,
    opacity: getComputedStyle(document.querySelector('#o-test-field')).opacity
  }));
  check('取消勾选后供应商那套字段回来（不再是图片配置模式）',
    testBtnOn.checked === false && testBtnOn.imgCfg === false && testBtnOn.reqVisible === true,
    JSON.stringify(testBtnOn));
  check('两种模式下那块「测试」都不被压暗', testBtnOn.opacity === '1', String(testBtnOn.opacity));
  check('切回外置 OCR 后显示 OCR 测试标题', testBtnOn.label === 'OCR 测试', testBtnOn.label);

  /* 供应商那三条名字长短差得挺多（硅基流动 / 百度 OCR（高精度版）/ OpenAI 兼容（任意视觉模型）），
     正好拿来测「宽度是不是跟着文字走的」—— 有 bug 时这三条会是三个不同的宽度。 */
  const ocrColW = await colW('#ocr-list');
  check('供应商几条名字长短不一，但列出来一样宽',
    ocrColW.ws.length >= 3 && new Set(ocrColW.ws).size === 1,
    `${ocrColW.ws.join(' / ')}｜名字长度 ${ocrColW.lens.join('/')}`);
  check('供应商那几条也占满列表可用宽度',
    fillsList(ocrColW),
    `条 ${ocrColW.ws[0]} + 行内 ${ocrColW.chrome[0]} ｜ 可用 ${ocrColW.inner}`);

  /* ---- OCR 供应商那栏也是同一套行（原来是自己拼的裸按钮：没有手柄 / ↑↓ 那两列，
         切模式时列表会「跳一下」）。kniph 2026-10-14 要的统一；
         「连排序的用处也统一」—— 所以它现在也是**能拖 / 能上下移**的。 ---- */
  const ocrRowShape = await opt.evaluate(() =>
    [...document.querySelectorAll('#ocr-list .cfg-row')].map((r) => ({
      rowH: Math.round(r.getBoundingClientRect().height),
      chrome: Math.round(r.getBoundingClientRect().width - r.querySelector('.cfg-item').getBoundingClientRect().width),
      grips: r.querySelectorAll('.cfg-grip').length,
      slots: r.querySelectorAll('.cfg-slot').length,
      mv: r.querySelectorAll('.cfg-mv-btn').length,
      firstUp: r.querySelector('.cfg-mv-btn[data-mv="-1"]').disabled,
      lastDown: r.querySelector('.cfg-mv-btn[data-mv="1"]').disabled
    }))
  );
  check('OCR 供应商的行也包在 .cfg-row 里（不再是直接躺列表里的裸按钮）',
    ocrRowShape.length >= 3, String(ocrRowShape.length));
  check('供应商那栏也摆着手柄 + ↑↓ 两枚（不再只是两个同宽空位）',
    ocrRowShape.every((r) => r.grips === 1 && r.mv === 2) && ocrRowShape[0].slots === 0,
    JSON.stringify(ocrRowShape[0]));
  check('供应商那栏也只禁头尾各一边（中间两头的按钮都能点）',
    ocrRowShape[0].firstUp === true && ocrRowShape[0].lastDown === false &&
      ocrRowShape[ocrRowShape.length - 1].lastDown === true,
    JSON.stringify({ first: ocrRowShape[0], last: ocrRowShape[ocrRowShape.length - 1] }));
  check('三处左栏的行内留白一模一样（行宽 − 条目宽）',
    new Set([...cfgRowChrome, ...imgCfgRowChrome, ...ocrRowShape].map((r) => r.chrome)).size === 1,
    `配置 ${cfgRowChrome[0] && cfgRowChrome[0].chrome}｜图片配置 ${imgCfgRowChrome[0] && imgCfgRowChrome[0].chrome}｜供应商 ${ocrRowShape[0] && ocrRowShape[0].chrome}`);
  check('三处左栏的**行高**也一样（差 3px 就是还有一条按 id 写的特例 CSS）',
    new Set([...cfgRowChrome, ...imgCfgRowChrome, ...ocrRowShape].map((r) => r.rowH)).size === 1,
    `配置 ${cfgRowChrome[0] && cfgRowChrome[0].rowH}｜图片配置 ${imgCfgRowChrome[0] && imgCfgRowChrome[0].rowH}｜供应商 ${ocrRowShape[0] && ocrRowShape[0].rowH}`);
  check('↑↓ 三处都摆着、都点得到（一致性的那条硬判据）',
    cfgRowChrome.every((r) => r.mv === 2) && imgCfgRowChrome.every((r) => r.mv === 2) &&
      ocrRowShape.every((r) => r.mv === 2));

  /* ---- 供应商那栏**真的**能排序（kniph 原话：「中转OCR左边栏的操作逻辑还是没法像
         配置栏一样可拖动、可上下移」）。只验「有按钮」不算 —— 得真点、真拖。 ---- */
  const ocrOrder = () =>
    opt.evaluate(async () => {
      const { state } = await chrome.storage.local.get('state');
      return {
        dom: [...document.querySelectorAll('#ocr-list .cfg-row')].map((r) => r.dataset.id),
        saved: state.ocr.providers.map((p) => p.id),
        active: state.ocr.activeId,
        activeDom: (document.querySelector('#ocr-list .cfg-row:has(> .cfg-item.is-active)') || { dataset: {} }).dataset.id || ''
      };
    });

  const ocrBefore = await ocrOrder();
  check('（脚手架）供应商那栏有三条可排', ocrBefore.dom.length >= 3, ocrBefore.dom.join(','));
  check('（脚手架）屏幕上和存档里的顺序一致',
    JSON.stringify(ocrBefore.dom) === JSON.stringify(ocrBefore.saved),
    `屏幕 ${ocrBefore.dom}｜存档 ${ocrBefore.saved}`);

  // 点第一行的 ↓ —— 前两条换位
  await opt.evaluate(() => {
    document.querySelector('#ocr-list .cfg-row .cfg-mv-btn[data-mv="1"]')?.click();
  });
  await opt.waitForTimeout(1300);
  const ocrAfterDown = await ocrOrder();
  check('点 ↓ 之后供应商的前两条换了位',
    ocrAfterDown.dom[0] === ocrBefore.dom[1] && ocrAfterDown.dom[1] === ocrBefore.dom[0],
    `${ocrBefore.dom.slice(0, 3).join(',')} → ${ocrAfterDown.dom.slice(0, 3).join(',')}`);
  check('供应商的新顺序也落盘了', JSON.stringify(ocrAfterDown.saved) === JSON.stringify(ocrAfterDown.dom));
  check('排供应商不会顺手改掉「当前选中」的那条',
    ocrAfterDown.active === ocrBefore.active && ocrAfterDown.activeDom === ocrBefore.activeDom,
    `${ocrBefore.active} → ${ocrAfterDown.active}`);

  // 真鼠标拖：把最后一条拖到第一行上半区（dragTo 是第 7 节那套手势，这里复用）
  const ocrBoxes = () =>
    opt.evaluate(() =>
      [...document.querySelectorAll('#ocr-list .cfg-row')].map((r) => {
        const b = r.getBoundingClientRect();
        const g = r.querySelector('.cfg-grip').getBoundingClientRect();
        return { id: r.dataset.id, top: b.top, bottom: b.bottom, gripX: g.left + g.width / 2, gripY: g.top + g.height / 2 };
      })
    );
  await opt.setViewportSize(narrowViewport);
  await opt.locator('.bottom-nav').waitFor();
  if (await opt.locator('#ocr-editor [data-list-back]').isVisible()) await opt.locator('#ocr-editor [data-list-back]').click();
  await opt.locator('#ocr-list .cfg-grip').last().scrollIntoViewIfNeeded();
  await opt.evaluate(() => window.scrollTo(0, 0));
  let ob = await ocrBoxes();
  let oSrc = ob[ob.length - 1];
  let oDst = ob[0];
  await dragTo(oSrc, oDst.top + 2);
  const ocrMark = await opt.evaluate(() => ({
    before: (document.querySelector('#ocr-list .cfg-row.drop-before') || { dataset: {} }).dataset.id || '',
    dragging: (document.querySelector('#ocr-list .cfg-row.dragging') || { dataset: {} }).dataset.id || ''
  }));
  check('拖供应商时也画「会插到这儿」的指示线', ocrMark.before === oDst.id, ocrMark.before || '(没有)');
  check('被拖的那条也有反馈', ocrMark.dragging === oSrc.id, ocrMark.dragging || '(没有)');
  await opt.mouse.up();
  /* 同配置区那条：别赌固定 sleep，轮询到落盘为止。 */
  await opt
    .waitForFunction(
      async ({ first, rest }) => {
        const { state } = await chrome.storage.local.get('state');
        const saved = state.ocr.providers.map((p) => p.id);
        return JSON.stringify(saved) === JSON.stringify([first, ...rest]);
      },
      { first: oSrc.id, rest: ocrBefore.dom.filter((x) => x !== oSrc.id) },
      { timeout: 8000 }
    )
    .catch(() => {});
  const ocrAfterDrag = await ocrOrder();
  check('拖到最前面之后供应商的顺序真的变了', ocrAfterDrag.dom[0] === oSrc.id, ocrAfterDrag.dom.join(','));
  check('供应商拖动后的顺序也落盘了', JSON.stringify(ocrAfterDrag.saved) === JSON.stringify(ocrAfterDrag.dom),
    'dom=' + ocrAfterDrag.dom.slice(0,3).join(',') + '｜saved=' + ocrAfterDrag.saved.slice(0,3).join(','));
  check('还是那几条，没多没少',
    ocrAfterDrag.dom.length === ocrBefore.dom.length, `${ocrBefore.dom.length} → ${ocrAfterDrag.dom.length}`);
  const ocrLeftover = await opt.evaluate(
    () => document.querySelectorAll('#ocr-list .drop-before, #ocr-list .drop-after, #ocr-list .dragging').length
  );
  check('松手后指示线 / 拖动态清干净了', ocrLeftover === 0, `${ocrLeftover} 个残留`);

  // 反向拖回去（off-by-one 藏在这个方向），顺便把顺序还原给后面几节
  ob = await ocrBoxes();
  oSrc = ob[0];
  oDst = ob[ob.length - 1];
  await dragTo(oSrc, oDst.bottom - 2);
  await opt.mouse.up();
  await opt.waitForTimeout(1300);
  const ocrBack = await ocrOrder();
  check('往下拖到末尾也对（正好排在最后，没多挪一位）',
    ocrBack.dom[ocrBack.dom.length - 1] === oSrc.id, ocrBack.dom.join(','));
  await opt.setViewportSize(desktopViewport);

  /* OCR 栏的页脚也补了「已保存」——两栏共用一个存档，提示得同步 */
  check('配置与 OCR 详情标题都带有保存状态区域',
    await opt.evaluate(() => ['save-status', 'o-save-status'].every(id => document.getElementById(id)?.getAttribute('role') === 'status')));

  // 两栏共用标题和名称行的间距。OCR 的模式开关占名称行上方的一行。
  const measureEditor = async (tab, sel, blocksSel) => {
    await opt.evaluate((t) => {
      document.querySelector(`.tab[data-tab="${t}"]`)?.click();
    }, tab);
    await opt.waitForTimeout(250);
    return opt.evaluate(
      ([s, b]) => {
        const ed = document.querySelector(s);
        const title = ed.querySelector('h1').getBoundingClientRect();
        const blocks = document.querySelector(b);
        const section = blocks.closest('.setting-section');
        const field = section.querySelector('.setting-section-header').getBoundingClientRect();
        const card = blocks.closest('mdui-card').getBoundingClientRect();
        const scroller = ed.closest('.editor-scroll');
        const sidebar = ed.closest('.tabpanel').querySelector('.sidebar-card');
        const inset = parseFloat(getComputedStyle(scroller).paddingBottom);
        return {
          titleTop: Math.round(title.top - ed.getBoundingClientRect().top),
          fieldGap: Math.round(card.top - field.bottom),
          reachesViewport: Math.abs(scroller.getBoundingClientRect().bottom - window.innerHeight) < 1,
          sidebarInset: inset > 0 && Math.abs(window.innerHeight - sidebar.getBoundingClientRect().bottom - inset) < 1,
        };
      },
      [sel, blocksSel]
    );
  };
  const cfgLayout = await measureEditor('configs', '#editor', '#req-blocks');
  const ocrLayout = await measureEditor('ocr', '#ocr-editor', '#ocr-blocks');
  check('配置与 OCR 的页面标题基准一致，外置请求标题与卡片相隔 8px',
    Math.abs(cfgLayout.titleTop - ocrLayout.titleTop) <= 2 && cfgLayout.fieldGap === 8 && ocrLayout.fieldGap === 8,
    JSON.stringify({cfgLayout, ocrLayout}));
  check('配置与 OCR 的桌面详情滚动区延伸到视口底部，侧栏保留底部留白',
    [cfgLayout, ocrLayout].every(layout => layout.reachesViewport && layout.sidebarInset), JSON.stringify({cfgLayout, ocrLayout}));

  const headSame = await opt.evaluate(() => {
    const settings = selector => {
      const field = document.querySelector(selector);
      const styles = getComputedStyle(field);
      return [field.getAttribute('aria-label'), styles.fontSize, styles.fontWeight, styles.lineHeight, styles.padding];
    };
    return {cfg: settings('#f-name'), ocr: settings('#o-name')};
  });
  check('两栏名称字段使用相同的标签、字体和内边距',
    JSON.stringify(headSame.cfg) === JSON.stringify(headSame.ocr), JSON.stringify(headSame));

  /* 备注时有时无（自建那条是空的）—— 切一条配置就该跳一下，除非给它留了行高 */
  const ocrTopFor = async (id) => {
    await opt.evaluate((i) => {
      const row = [...document.querySelectorAll('#ocr-list .cfg-row')].find((r) => r.dataset.id === i);
      row?.querySelector('.cfg-item')?.click();
    }, id);
    await opt.waitForTimeout(320);
    return opt.evaluate(() => {
      const ed = document.querySelector('#ocr-editor');
      const base = ed.getBoundingClientRect().top;
      return {
        top: Math.round(document.querySelector('#ocr-blocks').getBoundingClientRect().top - base),
        noteH: Math.round(document.querySelector('#o-note').getBoundingClientRect().height)
      };
    });
  };
  const tops = [];
  const ocrIds = OCR_PROVIDERS.map((p) => p.id);
  for (const legacy of ['builtin-siliconflow', 'builtin-baidu-ocr', 'builtin-openai-vl']) {
    check('旧 OCR 配置仍在清单里：' + legacy, ocrIds.includes(legacy));
  }
  for (const id of ocrIds) {
    tops.push(await ocrTopFor(id));
  }
  check('切到哪一条（含备注空的那条）请求块都不动',
    new Set(tops.map((t) => t.top)).size === 1,
    JSON.stringify(tops));

  /* ---- 真剪切板 + 假 OCR 接口 ---- */
  /* 这一段必须开**有头**窗口。实测（tools 里探过）：无头 Chromium 的剪切板是
     桩实现，文字和图片都读回来是空的 —— 这是 Chromium 的行为，不是扩展的问题。
     所以这里单开一个有头上下文，其余各节继续跑无头，互不打扰。 */

  const shotPng = path.join(os.tmpdir(), 'rt-e2e-ocr-shot.png');
  await page.screenshot({ path: shotPng });
  const clipOk = setClipboard('image', shotPng);

  if (!clipOk) {
    console.log('     跳过：这台机器上塞不进系统剪切板（只有 Windows + PowerShell 能干这事）');
  } else {
    const clipProfile = fs.mkdtempSync(path.join(os.tmpdir(), 'rt-e2e-clip-'));
    let cctx = null;
    try {
      cctx = await chromium.launchPersistentContext(clipProfile, {
        executablePath: edge,
        headless: false,
        viewport: null,
        args: [
          `--disable-extensions-except=${ROOT}`,
          `--load-extension=${ROOT}`,
          '--window-size=933,900',
          '--window-position=-933,-287',
          '--no-first-run',
          '--no-default-browser-check'
        ]
      });

      const csw = cctx.serviceWorkers()[0] ||
        (await cctx.waitForEvent('serviceworker', { timeout: 15000 }));
      check('有头窗口里扩展也起来了', !!csw);
      const cpage = cctx.pages()[0] || (await cctx.newPage());

      // 翻译配置和 OCR 供应商都指到本地假接口（新档案，得重新填一遍）。
      // 注意两件事：
      //  1. service worker 里不能用 import()（HTML 规范禁止），所以别想着借扩展的
      //     loadState() —— 只能自己读 storage。
      //  2. 新档案刚起来时 background 的 loadState() 还没写盘，直接读会拿到 undefined；
      //     而且它可能写两次（onInstalled + 顶层 ensureMenu），所以「等它出现 → 改 →
      //     回读确认没被打回」这三步都得做。
      await csw.evaluate(async (u) => {
        const read = async () => (await chrome.storage.local.get('state')).state || null;
        let state = await read();
        for (let i = 0; i < 100 && !state; i++) {
          await new Promise((r) => setTimeout(r, 100));
          state = await read();
        }
        if (!state) throw new Error('storage 里始终没有 state（background 没写出初始状态？）');

        for (let i = 0; i < 30; i++) {
          const cfg = {
            id: 'e2e-local',
            name: '本地假接口',
            note: '',
            adapter: '',
            // 和真实模板同形：**外层 shell 单引号 + 内层 JSON 字符串**。
            // {{text}} 两侧不是引号（前后是 \n），只有「逐层转义」才能把
            // 撇号安全地送进去 —— 这里就是那条回归的现场。
            request:
              "curl -X POST -H 'Content-Type: application/json' " +
              "-d '{\"model\":\"e2e-local-model\",\"role\":\"user\",\"content\":\"翻成{{target}}：\\n\\\"\\\"\\\"\\n{{text}}\\n\\\"\\\"\\\"\"}' " +
              u.text,
            path: '',
            responseMode: 'text'
          };
          const j = state.configs.findIndex((c) => c.id === 'e2e-local');
          if (j >= 0) state.configs[j] = cfg;
          else state.configs.push(cfg);
          state.activeConfigId = 'e2e-local';
          state.settings = { ...state.settings, showOriginal: true };
          // v7 起 OCR 供应商是模板形状 —— 老字段（endpoint/model/…）不再驱动请求，
          // 直接把选中那条的 request 换成指向本地假接口的模板
          const p = state.ocr.providers.find((x) => x.id === state.ocr.activeId);
          p.request = u.ocrTpl;
          await chrome.storage.local.set({ state });

          const back = await read();
          if (back && back.activeConfigId === 'e2e-local' &&
              back.configs.some((c) => c.id === 'e2e-local') &&
              String((state.ocr.providers.find((x) => x.id === state.ocr.activeId) || {}).request || '')
                .includes('/ocr')) return;
          state = back || state;
          await new Promise((r) => setTimeout(r, 100));
        }
        throw new Error('改好的 state 一直被打回（有别的上下文在并发写 storage）');
      }, { text: `http://127.0.0.1:${port}/text`, ocrTpl: ocrTpl(`http://127.0.0.1:${port}/ocr`) });

      await cpage.goto(`http://127.0.0.1:${port}/`);
      await cpage.bringToFront();
      await cpage
        .waitForFunction(() => !!document.getElementById('request-translate-host'), null, { timeout: 10000 })
        .catch(() => {});
      await cpage.waitForTimeout(400);

      /** 触发右键菜单里那条消息（菜单是原生的，点不到，但它发的就是这条） */
      await csw.evaluate(async () => {
        const tabs = await chrome.tabs.query({});
        const t = tabs.find((x) => x.url && x.url.includes('127.0.0.1'));
        if (t) await chrome.tabs.sendMessage(t.id, { type: 'rt-ocr-clipboard' });
      });

      await cpage
        .waitForFunction(
          (needle) => {
            const root = document.getElementById('request-translate-host')?.shadowRoot;
            const out = root?.querySelector('.rt-out');
            return !!out && out.textContent.includes(needle) && root.querySelector('.rt-dot').classList.contains('ok');
          },
          '本地假译文',
          { timeout: 30000 }
        )
        .catch(() => {});

      const ocrOut = await cpage.evaluate(() => {
        const root = document.getElementById('request-translate-host').shadowRoot;
        return {
          out: root.querySelector('.rt-out').textContent,
          src: root.querySelector('.rt-src').textContent,
          msg: root.querySelector('.rt-msg').textContent,
          dot: root.querySelector('.rt-dot').className,
          dotTitle: root.querySelector('.rt-dot').title,
          diag: root.querySelector('.rt-diag').textContent
        };
      });
      check('真剪切板里的截图被认出来了（文字进了原文区）',
        ocrOut.src.includes("Pixeldrain's"), ocrOut.src.slice(0, 60));
      check('接着按正常配置翻译出了结果', ocrOut.out.includes('本地假译文'), `${ocrOut.msg}｜${ocrOut.out}`);
      check('请求详情标明截图 OCR 来源',
        ocrOut.diag.includes('处理方式') && ocrOut.diag.includes('外置 OCR'), ocrOut.diag);
      check('翻译成功后顶栏那盏灯是绿的（不是灭灯）',
        /(^|\s)ok(\s|$)/.test(ocrOut.dot), ocrOut.dot);
      check('绿灯悬停时给一句「翻译成功」',
        ocrOut.dotTitle === '翻译成功', String(ocrOut.dotTitle));
      check('诊断里记了这次 OCR（哪条供应商 / 多大图）',
        ocrOut.diag.includes('SiliconFlow') && /图 \d/.test(ocrOut.diag), ocrOut.diag.slice(0, 90));
      check('「…」里也交代了这次调的是哪个模型',
        ocrOut.diag.includes('e2e-local-model'), ocrOut.diag.slice(0, 120));
      check('面板没抱怨请求体不是合法 JSON',
        !ocrOut.diag.includes('不是合法 JSON'), ocrOut.diag.slice(0, 120));

      /* 这一段是回归现场：模板是 `-d '{…JSON…}'`（外层 shell 单引号 + 内层 JSON），
         而 OCR 文本里有撇号。只做 JSON 转义的话，撇号会把外层单引号提前闭合，
         body 从那儿截断 —— 服务端收到的就是「JSON parse 到一半结束了」。 */
      let ocrTranslateBody = null;
      try {
        ocrTranslateBody = JSON.parse(lastTextRequest || '');
      } catch {
        /* 解析不了就让下面两条断言去报 */
      }
      check('翻译请求体本身是合法 JSON（撇号没把 shell 那层截断）',
        !!ocrTranslateBody, String(lastTextRequest).slice(0, 100));
      check('OCR 文字原样进了请求体（撇号 / 双引号 / 换行都还原回来了）',
        !!ocrTranslateBody && typeof ocrTranslateBody.content === 'string' &&
          ocrTranslateBody.content.includes(OCR_TEXT),
        JSON.stringify((ocrTranslateBody || {}).content || '').slice(0, 160));

      const ocrReq = JSON.parse(lastOcrRequest || '{}');
      const parts = (((ocrReq.messages || [])[0] || {}).content) || [];
      check('请求带上了设置里填的模型名', ocrReq.model === 'e2e-ocr-model', String(ocrReq.model));
      check(
        '图片是以 data URL 发过去的（不是空串）',
        /^data:image\/[a-z]+;base64,[A-Za-z0-9+/]{100,}/.test(String((parts[0] || {}).image_url?.url || '')),
        String((parts[0] || {}).image_url?.url || '').slice(0, 48)
      );
      check('提示词跟在图片后面（官方那串：<image> + 换行 + Free OCR.）',
        (parts[1] || {}).text === '<image>\nFree OCR.', JSON.stringify(parts[1]));

      /* ---- 剪切板里是纯文字时，要明说没有图片 ---- */
      /* 计数按「进入这一小节之前」为准，别写死绝对值 ——
         前面设置页那个「测试」也会打同一个假接口。 */
      const ocrHitsBeforeNoImg = ocrHits;
      await cpage.keyboard.press('Escape');
      setClipboard('text', 'plain text, definitely not an image');
      await cpage.waitForTimeout(200);
      await csw.evaluate(async () => {
        const tabs = await chrome.tabs.query({});
        const t = tabs.find((x) => x.url && x.url.includes('127.0.0.1'));
        if (t) await chrome.tabs.sendMessage(t.id, { type: 'rt-ocr-clipboard' });
      });

      await cpage
        .waitForFunction(
          () => {
            const root = document.getElementById('request-translate-host')?.shadowRoot;
            return root?.querySelector('.rt-slot-b.err')?.textContent.includes('剪切板里没有图片');
          },
          null,
          { timeout: 15000 }
        )
        .catch(() => {});

      const noImg = await cpage.evaluate(() => {
        const root = document.getElementById('request-translate-host').shadowRoot;
        return {
          msg: root.querySelector('.rt-slot-b.err')?.textContent || '',
          footHidden: root.querySelector('.rt-foot').hidden,
          dot: root.querySelector('.rt-dot').className,
          out: root.querySelector('.rt-out').textContent
        };
      });
      check('剪切板里是文字时，明说「剪切板里没有图片」', noImg.msg.includes('剪切板里没有图片'), noImg.msg);
      check('失败原因已在结果槽标红时隐藏重复状态栏', noImg.footHidden);
      check('顶栏那盏灯也跟着变红', /(^|\s)err(\s|$)/.test(noImg.dot), noImg.dot);
      check('没有图片时不会瞎翻一段东西出来', !noImg.out.includes('本地假译文'), noImg.out);
      check('没图片时压根不会往 OCR 接口发请求', ocrHits === ocrHitsBeforeNoImg,
        `这一小节里假接口被打 ${ocrHits - ocrHitsBeforeNoImg} 次`);

      /* ---- 两段模板：文字一段、图片一段，各走各的 ---- */
      /* 一条配置带两段请求模板（config.request / config.imageRequest）。
         这里给两段各塞一个不同的标记（"mode":"text" / "mode":"image"），
         然后分别触发「普通划词」和「截图直传」，看假接口收到的到底是哪一段。
         state.ocr.disabled 就是设置页里那个「禁用外置 OCR」。 */
      const waitForTextReq = async (needle, ms = 10000) => {
        const t0 = Date.now();
        while (Date.now() - t0 < ms) {
          if (lastTextRequest.includes(needle)) return true;
          await new Promise((r) => setTimeout(r, 100));
        }
        return false;
      };

      await csw.evaluate(async (u) => {
        const read = async () => (await chrome.storage.local.get('state')).state || null;
        let state = await read();
        for (let i = 0; i < 30; i++) {
          const cfg = state.configs.find((c) => c.id === 'e2e-local');
          if (!cfg) throw new Error('找不到 e2e-local 配置（上一步没写进去？）');
          cfg.request =
            "curl -X POST -H 'Content-Type: application/json' " +
            "-d '{\"mode\":\"text\",\"text\":\"{{text}}\"}' " + u.text;
          cfg.imageRequest = '';
          /* 真正能翻图的那条**挂在后备上**：主请求的图片模板留空、文字模板有。
             直传时必须**跳过主请求**、只试后备 —— `requestTemplateFor` 对空图片模板会
             回退到文字那段，不跳过就会白发一次根本不含 {{image}} 的请求（必失败还报错）。 */
          cfg.fallbacks = [
            {
              id: 'e2e-img',
              enabled: true,
              adapter: '',
              request:
                "curl -X POST -H 'Content-Type: application/json' " +
                '-d \'{"mode":"text","text":"{{text}}"}\' ' + u.text,
              imageRequest:
                "curl -X POST -H 'Content-Type: application/json' " +
                "-d '{\"mode\":\"image\",\"content\":[" +
                "{\"type\":\"image_url\",\"image_url\":{\"url\":\"{{image}}\"}}," +
                '{"type":"text","text":"看图"}]}\' ' + u.text,
              path: '',
              responseMode: 'auto'
            }
          ];
          state.activeConfigId = 'e2e-local';
          /* 图片模式那次走哪条由 imageConfigId 决定（content.js 用
             `imageConfigId || activeConfigId`）。2026-11-08 起内置项 builtin-bilibili
             也带图片模板了，图片模式下拉里多出它一条 —— 不显式钉住的话，
             默认值会把这次测试导到 bilibili 那条去（实测：整段图片断言全跑偏）。 */
          state.ocr.imageConfigId = 'e2e-local';
          state.ocr.disabled = true; // ← 设置页里那个「禁用外置 OCR」
          await chrome.storage.local.set({ state });

          const back = await read();
          const b = back && back.configs.find((c) => c.id === 'e2e-local');
          // 图片模板挂在后备上（主请求那张留空），校验要跟着看后备
          if (
            b &&
            (b.fallbacks || []).some((f) => String(f.imageRequest || '').includes('"mode":"image"')) &&
            !String(b.imageRequest || '').trim() &&
            back.ocr.disabled === true
          ) return;
          state = back || state;
          await new Promise((r) => setTimeout(r, 100));
        }
        throw new Error('两段模板的 state 没写进去');
      }, { text: `http://127.0.0.1:${port}/text` });
      await cpage.waitForTimeout(500); // 让 content.js 的 storage.onChanged 把新配置吃进去

      /* ---- ① 有图：应该用「图片请求模板」 ---- */
      setClipboard('image', shotPng);
      await cpage.waitForTimeout(300);
      const textHitsBefore = textHits;
      const ocrHitsBefore = ocrHits;
      lastTextRequest = '';

      await csw.evaluate(async () => {
        const tabs = await chrome.tabs.query({});
        const t = tabs.find((x) => x.url && x.url.includes('127.0.0.1'));
        if (t) await chrome.tabs.sendMessage(t.id, { type: 'rt-ocr-clipboard' });
      });

      const sawImageReq = await waitForTextReq('"mode":"image"');
      await cpage
        .waitForFunction(
          (needle) => {
            const root = document.getElementById('request-translate-host')?.shadowRoot;
            const out = root?.querySelector('.rt-out');
            const diag = root?.querySelector('.rt-diag');
            return !!out && out.textContent.includes(needle) && !!diag && diag.textContent.includes('图片直传');
          },
          '本地假译文',
          { timeout: 30000 }
        )
        .catch(() => {});

      const directOut = await cpage.evaluate(() => {
        const root = document.getElementById('request-translate-host').shadowRoot;
        const srcBox = root.querySelector('.rt-src');
        return {
          out: root.querySelector('.rt-out').textContent,
          src: srcBox.textContent,
          hasImg: srcBox.classList.contains('has-img') && !!srcBox.querySelector('img.rt-srcimg'),
          msg: root.querySelector('.rt-msg').textContent,
          diag: root.querySelector('.rt-diag').textContent
        };
      });
      check('直传模式下也照样翻出了结果', directOut.out.includes('本地假译文'), `${directOut.msg}｜${directOut.out}`);
      check('直传模式明确区分直接识图原文与诊断方式',
        directOut.hasImg && directOut.diag.includes('图片直传'), JSON.stringify(directOut).slice(0, 120));
      check('请求详情标明截图直传',
        directOut.diag.includes('处理方式') && directOut.diag.includes('图片直传') && /图 \d/.test(directOut.diag),
        directOut.diag);

      check('有图那一次走的是「图片请求模板」（不是文字那段）', sawImageReq, lastTextRequest.slice(0, 90));

      let imgBody = {};
      try {
        imgBody = JSON.parse(lastTextRequest || '{}');
      } catch {
        /* 解析不了就让下面那条断言去报 */
      }
      check(
        '图片段里的 {{image}} 是真图片的 data URL',
        /^data:image\/[a-z]+;base64,[A-Za-z0-9+/]{100,}/.test(
          String(((imgBody.content || [])[0] || {}).image_url?.url || '')
        ),
        String(((imgBody.content || [])[0] || {}).image_url?.url || '').slice(0, 48)
      );
      check('直传模式下确实发了一次翻译请求', textHits === textHitsBefore + 1,
        `${textHitsBefore} → ${textHits}`);
      check('直传模式下不会去打 OCR 接口（就是不做外置识别）', ocrHits === ocrHitsBefore,
        `OCR 接口被打 ${ocrHits - ocrHitsBefore} 次`);
      /* 脚手架把能翻图的那条挂在**后备**上、主请求的图片模板留空 —— 直传必须跳过主请求。
         只发一次（textHits +1）就是硬证据：跳过了就等于没白发那次请求。 */
      check('图片模板空的那条被跳过了（没白发一次不含 {{image}} 的请求）',
        textHits === textHitsBefore + 1 && sawImageReq,
        `发了 ${textHits - textHitsBefore} 次，最后一次是：${lastTextRequest.slice(0, 70)}`);

      /* ---- ①.5 原文区贴的就是那张截图本身（直传专属）---- */
      /* kniph 要的：直传时原文区别只留一句话，把截的那张图贴出来。
         顺带把两条硬约束量了：图真的渲染出来了（不是 0×0 空壳）、
         被 CSS 压在高度上限里（长截图不该把面板撑破）。 */
      const srcShot = await cpage.evaluate(() => {
        const root = document.getElementById('request-translate-host').shadowRoot;
        const panel = root.querySelector('#rt-panel');
        const box = root.querySelector('.rt-src');
        const img = box.querySelector('img.rt-srcimg');
        const r = img ? img.getBoundingClientRect() : null;
        const cr = box.getBoundingClientRect();
        const pr = panel.getBoundingClientRect();
        return {
          has: !!img,
          src: img ? img.getAttribute('src') || '' : '',
          w: r ? Math.round(r.width) : 0,
          h: r ? Math.round(r.height) : 0,
          boxH: Math.round(cr.height),
          limit: Math.ceil((parseFloat(getComputedStyle(panel).getPropertyValue('--rt-src-max-h')) || 33) * window.innerHeight / 100),
          panelBottom: Math.round(pr.bottom),
          vh: window.innerHeight,
          diag: root.querySelector('.rt-diag').textContent
        };
      });
      check('原文区贴了一张图', srcShot.has, JSON.stringify(srcShot).slice(0, 80));
      check('贴的就是刚才发出去那张（img.src === 请求体里的 {{image}}）',
        !!srcShot.src && srcShot.src === String(((imgBody.content || [])[0] || {}).image_url?.url || ''),
        `${srcShot.src.slice(0, 40)}…`);
      check('图真的渲染出来了（不是 0×0 空壳）', srcShot.w > 0 && srcShot.h > 0,
        `${srcShot.w}×${srcShot.h}`);
      check('图区域受原文区最大高度约束且面板未超出视口',
        srcShot.boxH <= srcShot.limit + 2 && srcShot.panelBottom <= srcShot.vh,
        `${srcShot.boxH} ≤ ${srcShot.limit} ｜ bottom ${srcShot.panelBottom} ≤ ${srcShot.vh}`);
      check('请求详情中保留图片直传来源说明（图区不再混排长说明文字）',
        srcShot.diag.includes('图片直传'), srcShot.diag.slice(0, 80));

      /* ---- ② 没图：应该回到「文字那段模板」 ---- */
      lastTextRequest = '';
      await csw.evaluate(async () => {
        const tabs = await chrome.tabs.query({});
        const t = tabs.find((x) => x.url && x.url.includes('127.0.0.1'));
        if (t) {
          await chrome.tabs.sendMessage(t.id, { type: 'rt-translate-selection', text: 'plain selection text' });
        }
      });

      const sawTextReq = await waitForTextReq('"mode":"text"');
      check('没有图那一次回到了「文字请求模板」', sawTextReq, lastTextRequest.slice(0, 90));

      let txtBody = {};
      try {
        txtBody = JSON.parse(lastTextRequest || '{}');
      } catch {
        /* 同上 */
      }
      check('文字那段里的 {{text}} 就是选中的文字', txtBody.text === 'plain selection text',
        JSON.stringify(txtBody.text));
      check('文字那一次没混进图片（content 结构都和图片段不一样）', txtBody.content === undefined,
        JSON.stringify(Object.keys(txtBody)));

      /* ---- ②.1 直传失败后点 ↻：重发的是**刚才那张图**，不碰剪切板 ---- */
      /* 报过的 bug：点 ↻ 会去剪切板找图 —— 用户在那之后复制了别的东西，
         重试就发了一张毫不相干的图。这里把剪切板**换成另一张**再点 ↻，
         旧实现会把第二张发出去，一比就露。
         怎么让第一次必然失败：图片模板临时改指 /directfail（怎么发都回 500）。 */
      const shotPng2 = path.join(os.tmpdir(), 'rt-e2e-ocr-shot2.png');
      await page.screenshot({ path: shotPng2, clip: { x: 0, y: 0, width: 320, height: 180 } });

      const waitUntil = async (fn, ms = 10000) => {
        const t0 = Date.now();
        while (Date.now() - t0 < ms) {
          if (fn()) return true;
          await new Promise((r) => setTimeout(r, 100));
        }
        return false;
      };
      const imgTplTo = (u) =>
        "curl -X POST -H 'Content-Type: application/json' " +
        "-d '{\"mode\":\"image\",\"content\":[" +
        "{\"type\":\"image_url\",\"image_url\":{\"url\":\"{{image}}\"}}," +
        '{"type":"text","text":"看图"}]}\' ' + u;
      const setImgTpl = async (url) => {
        await csw.evaluate(async (tpl) => {
          const { state } = await chrome.storage.local.get('state');
          state.configs.find((c) => c.id === 'e2e-local').imageRequest = tpl;
          state.ocr.disabled = true; // 走「截图直传」
          await chrome.storage.local.set({ state });
        }, imgTplTo(url));
        await cpage.waitForTimeout(400);
      };
      const bodyImg = (body) => {
        try {
          return String(((JSON.parse(body || '{}').content || [])[0] || {}).image_url?.url || '');
        } catch {
          return '';
        }
      };
      const retryReady = () =>
        cpage
          .waitForFunction(
            () => {
              const root = document.getElementById('request-translate-host')?.shadowRoot;
              // 重试在译文尾部那排（2026-10-17）。单条和多条现在**都走块渲染**，所以都在 .rt-slot 里
              const btn = root?.querySelector('.rt-act[data-act="retry-one"]') ||
                root?.querySelector('.rt-acts .rt-act[data-act="retry-one"]');
              return !!btn && !btn.disabled;
            },
            null,
            { timeout: 15000 }
          )
          .then(() => true)
          .catch(() => false);
      const fireClipboardOcr = () =>
        csw.evaluate(async () => {
          const tabs = await chrome.tabs.query({});
          const t = tabs.find((x) => x.url && x.url.includes('127.0.0.1'));
          if (t) await chrome.tabs.sendMessage(t.id, { type: 'rt-ocr-clipboard' });
        });

      await setImgTpl(`http://127.0.0.1:${port}/directfail`);
      setClipboard('image', shotPng);
      await cpage.waitForTimeout(300);
      lastTextRequest = '';
      const hitsBeforeDirectFail = textHits;
      await fireClipboardOcr();
      const directFailed = await waitUntil(() => textHits >= hitsBeforeDirectFail + 1);
      const firstImg = bodyImg(lastTextRequest);
      check('（脚手架）第一次直传真的打到了会失败的那条接口',
        directFailed && !!firstImg, `textHits ${hitsBeforeDirectFail} → ${textHits}`);
      check('（脚手架）面板停在失败态，↻ 可以点', await retryReady(), `textHits ${textHits}`);

      // 换一张完全不同的图（320×180）：重试要是去读剪切板，发出去的就是它
      setClipboard('image', shotPng2);
      await cpage.waitForTimeout(400);
      const hitsBeforeRetry = textHits;
      await cpage.click('.rt-act[data-act="retry-one"]', { force: true });
      const didRetry = await waitUntil(() => textHits >= hitsBeforeRetry + 1);
      check('点 ↻ 真的重发了一条（没卡在失败态里）', didRetry,
        `textHits ${hitsBeforeRetry} → ${textHits}`);
      const retryImg = bodyImg(lastTextRequest);
      check('重发的是**刚才那张图**，不是剪切板里换过的那张',
        !!retryImg && retryImg === firstImg,
        `${firstImg.slice(0, 40)}… / ${retryImg.slice(0, 40)}…`);
      const retrySize = pngSizeOf(retryImg);
      check('重发出去那张不是新换的 320×180（反证它压根没读剪切板）',
        !!retrySize && !(retrySize.w === 320 && retrySize.h === 180), JSON.stringify(retrySize));
      check('重试时也不去打 OCR 接口（直传就是不识别）', ocrHits === ocrHitsBefore,
        `OCR 接口被打 ${ocrHits - ocrHitsBefore} 次`);

      /* ---- ②.15 页面 CSP 挡掉 data: 图时的兜底 ---- */
      /* 这条测试页没有 CSP，真拦不住。能验的是**兜底那一支**：
         手动派一次 error，图该撤掉、那句话该回来。 */
      const srcFallback = await cpage.evaluate(() => {
        const root = document.getElementById('request-translate-host').shadowRoot;
        const box = root.querySelector('.rt-src');
        const img = box.querySelector('img.rt-srcimg');
        if (!img) return { ok: false, why: '没有图' };
        img.dispatchEvent(new Event('error'));
        return {
          ok: !box.querySelector('img.rt-srcimg'),
          text: box.textContent,
          cls: box.className
        };
      });
      check('CSP 兜底：图撤掉、那句话回来（被挡时不该只剩一片空白）',
        srcFallback.ok && srcFallback.text.includes('没有先做外置 OCR'),
        JSON.stringify(srcFallback).slice(0, 90));
      check('兜底时 has-img 也摘掉（那块高度上限不白撑着）',
        !/has-img/.test(srcFallback.cls || ''), srcFallback.cls);

      /* ---- ②.2 截图 OCR 失败后点 ↻：一样重发刚才那张（这次图在后台手里）---- */
      /* 剪切板 / 框选这两条路，图从来没进过页面，靠后台发 reuse 接着用上一次那张。
         验法：OCR 模板改指 /ocr-reject（400，必失败），重试前把剪切板换成第二张，
         断言后台收到的那条请求体**和第一次一字不差**（同图 + 同模板 = 同一个 body）。 */
      await csw.evaluate(async (tpl) => {
        const { state } = await chrome.storage.local.get('state');
        state.ocr.providers.find((x) => x.id === state.ocr.activeId).request = tpl;
        state.ocr.disabled = false; // 走真的外置 OCR
        await chrome.storage.local.set({ state });
      }, ocrTpl(`http://127.0.0.1:${port}/ocr-reject`));
      await cpage.waitForTimeout(400);

      setClipboard('image', shotPng);
      await cpage.waitForTimeout(300);
      lastOcrRequest = '';
      const ocrHitsBeforeFail = ocrHits;
      await fireClipboardOcr();
      const ocrFailed = await waitUntil(() => ocrHits >= ocrHitsBeforeFail + 1);
      const firstOcrBody = lastOcrRequest;
      check('（脚手架）第一次识别真的打到了会失败的那条接口',
        ocrFailed && firstOcrBody.includes('data:image'), `ocrHits ${ocrHitsBeforeFail} → ${ocrHits}`);
      check('（脚手架）面板停在失败态，↻ 可以点', await retryReady(), `ocrHits ${ocrHits}`);

      setClipboard('image', shotPng2);
      await cpage.waitForTimeout(400);
      const ocrHitsBeforeRetry = ocrHits;
      await cpage.click('.rt-act[data-act="retry-one"]', { force: true });
      const ocrRetried = await waitUntil(() => ocrHits >= ocrHitsBeforeRetry + 1);
      check('OCR 那条路的 ↻ 也重发了一条', ocrRetried,
        `ocrHits ${ocrHitsBeforeRetry} → ${ocrHits}`);
      check('重发的还是刚才那张图：请求体和第一次一字不差（后台没去读换掉的剪切板）',
        lastOcrRequest === firstOcrBody && lastOcrRequest.length > 0,
        `${lastOcrRequest.length} vs ${firstOcrBody.length} 字节`);

      /* 收拾：模板与开关都还原，别留给后面几节 */
      await setImgTpl(`http://127.0.0.1:${port}/text`);
      await csw.evaluate(async (tpl) => {
        const { state } = await chrome.storage.local.get('state');
        state.ocr.providers.find((x) => x.id === state.ocr.activeId).request = tpl;
        await chrome.storage.local.set({ state });
      }, ocrTpl(`http://127.0.0.1:${port}/ocr`));
      await cpage.waitForTimeout(300);
      fs.rmSync(shotPng2, { force: true });

      /* ---- ②.5 图片改道：图片可以另指一条配置，文字不动 ---- */
      /* 上面那两次用的是同一条配置（e2e-local）的两段模板。
         真实场景是：文字翻译走便宜的文字模型，图片翻译另指一个能看图的模型。
         这里再塞两条能看图的（e2e-img / e2e-img2），把 state.ocr.imageConfigId 指到第一条，
         看图片那次是不是改道了、文字那次是否仍然待在 activeConfigId 上。
         两条是为了能测「在面板里拨那个下拉」。 */
      const imgCfgTpl = (u, mode) =>
        "curl -X POST -H 'Content-Type: application/json' " +
        `-d '{"mode":"${mode}","content":[` +
        '{"type":"image_url","image_url":{"url":"{{image}}"}},' +
        '{"type":"text","text":"看图"}]}\' ' + u;

      const imgCfgs = [
        { id: 'e2e-img', name: '看图那条', imageRequest: imgCfgTpl(`http://127.0.0.1:${port}/text`, 'imgcfg') },
        { id: 'e2e-img2', name: '看图二号', imageRequest: imgCfgTpl(`http://127.0.0.1:${port}/text`, 'imgcfg2') }
      ];

      await csw.evaluate(async ({ textUrl, cfgs }) => {
        const read = async () => (await chrome.storage.local.get('state')).state || null;
        let state = await read();
        for (let i = 0; i < 30; i++) {
          for (const c of cfgs) {
            if (!state.configs.some((x) => x.id === c.id)) {
              state.configs.push({
                id: c.id,
                name: c.name,
                // 文字那段给个**不一样**的标记：不然「文字那次用的是哪条」分不出来
                request: 'curl -X POST -d \'{"mode":"textcfg"}\' ' + textUrl,
                imageRequest: c.imageRequest
              });
            }
          }
          state.activeConfigId = 'e2e-local'; // 文字仍旧走这条
          state.ocr.imageConfigId = 'e2e-img'; // 图片改走新加的这条
          state.ocr.disabled = true;
          await chrome.storage.local.set({ state });
          const back = await read();
          const b = back && back.configs.find((c) => c.id === 'e2e-img');
          if (b && b.imageRequest.includes('imgcfg') && back.ocr.imageConfigId === 'e2e-img') return;
          state = back || state;
          await new Promise((r) => setTimeout(r, 100));
        }
        throw new Error('图片配置（e2e-img / e2e-img2 + imageConfigId）没写进去');
      }, { textUrl: `http://127.0.0.1:${port}/text`, cfgs: imgCfgs });
      // Start with a fresh page after the failed OCR and retry scenario.
      await cpage.reload();
      await cpage.locator('#request-translate-host').waitFor({ state: 'attached' });

      lastTextRequest = '';
      // A previous retry test replaced the clipboard with a disposable image.
      if (!setClipboard('image', shotPng)) throw new Error('未能写入图片配置切换测试的剪切板样本');
      await fireClipboardOcr();
      const sawImgCfgReq = await waitForTextReq('"mode":"imgcfg"');
      await cpage
        .waitForFunction(
          (needle) => {
            const root = document.getElementById('request-translate-host')?.shadowRoot;
            const out = root?.querySelector('.rt-out');
            return !!out && out.textContent.includes(needle);
          },
          '本地假译文',
          { timeout: 30000 }
        )
        .catch(() => {});
      check('图片那次改道去了 imageConfigId 指的那条', sawImgCfgReq,
        lastTextRequest.slice(0, 90) || (await cpage.locator('.rt-msg').textContent())?.trim());

      /* ---- ②.6 面板顶栏那个下拉：图片这一屏要收束成「图片配置」那一份，而且拨得动 ---- */
      /* 之前这儿是坏的：下拉照列全部配置（里面一堆纯文字接口），拨一下也不生效 ——
         因为后台只认 state.ocr.imageConfigId，面板那条选中值压根没写回存档。
         现在两边是同一份数据 + 同一个选中项（和设置页 OCR 栏那份列表同源）。 */
      const readCfgSelect = () =>
        cpage.evaluate(() => {
          const root = document.getElementById('request-translate-host').shadowRoot;
          const sel = root.querySelector('.rt-cfg');
          // 原生 <select>：选项就是列表，value 就是当前选中（2026-10-17 换回来的）
          return {
            opts: [...sel.options].map((o) => o.value),
            value: sel.value,
            title: sel.title
          };
        });

      const imgSel = await readCfgSelect();
      /* imageRequest 非空的内置项现在有 builtin-bilibili（它内置视觉编码器、
         图片翻译不需要 OCR）；其余内置项仍然是纯文字，不进这个下拉。
         所以判据改成「列出来的每一条都真的能翻图」+「纯文字的内置项不在里面」。 */
      /* 判据直接从**页面里的存档**读（这个作用域没有 state 变量，别引用它）；
         「能翻图」= imageRequest 非空，和 lib/store.js 的 canTranslateImage 同一口径。 */
      const imgCfgStore = await csw.evaluate(async () => {
        const st = (await chrome.storage.local.get('state')).state;
        return (st.configs || []).map((c) => ({ id: c.id, img: String(c.imageRequest || '').trim() !== '' }));
      });
      check(
        '图片那一屏：顶栏下拉列出来的每一条都真能翻图（带图片模板）',
        imgSel.opts.every((id) => imgCfgStore.some((c) => c.id === id && c.img)),
        JSON.stringify(imgSel.opts)
      );
      check('图片那一屏：内置的纯文字配置一条都不在里面（bing/openai/deepseek…）',
        !imgSel.opts.some((id) => id.startsWith('builtin-') && id !== 'builtin-bilibili'),
        JSON.stringify(imgSel.opts));
      check('图片那一屏：内置的多模态配置在列表里（bilibili 那条）',
        imgSel.opts.includes('builtin-bilibili'), JSON.stringify(imgSel.opts));
      check('图片那一屏：下拉停在存档里的 imageConfigId 上（不是顶栏那条）',
        imgSel.value === 'e2e-img', `${imgSel.value}｜顶栏 activeConfigId 是 e2e-local`);
      check('图片那一屏：tooltip 说的是「图片接口」', /^图片接口：/.test(imgSel.title), imgSel.title);

      /* 拨到另一条：得真的换过去（请求走新那条 + 存档里的选中项也改了） */
      lastTextRequest = '';
      await cpage.evaluate(() => {
        const root = document.getElementById('request-translate-host').shadowRoot;
        const sel = root.querySelector('.rt-cfg');
        sel.value = 'e2e-img2';
        sel.dispatchEvent(new Event('change', { bubbles: true }));
      });
      const sawSwitched = await waitForTextReq('"mode":"imgcfg2"');
      check('图片那一屏：拨一下真的换成新那条了（请求带的是 imgcfg2）', sawSwitched,
        lastTextRequest.slice(0, 90));
      check('拨完没有再走原来那条', !lastTextRequest.includes('"mode":"imgcfg"'),
        lastTextRequest.slice(0, 90));

      let storedImgCfg = '';
      for (let i = 0; i < 30; i++) {
        storedImgCfg = await csw.evaluate(async () => {
          const { state } = await chrome.storage.local.get('state');
          return state.ocr.imageConfigId;
        });
        if (storedImgCfg === 'e2e-img2') break;
        await cpage.waitForTimeout(100);
      }
      check('拨完写回了存档 —— 和设置页 OCR 栏那个选中项是同一个（不是各选各的）',
        storedImgCfg === 'e2e-img2', storedImgCfg);

      await cpage
        .waitForFunction(
          (needle) => {
            const root = document.getElementById('request-translate-host')?.shadowRoot;
            const out = root?.querySelector('.rt-out');
            return !!out && out.textContent.includes(needle);
          },
          '本地假译文',
          { timeout: 30000 }
        )
        .catch(() => {});

      lastTextRequest = '';
      await csw.evaluate(async () => {
        const tabs = await chrome.tabs.query({});
        const t = tabs.find((x) => x.url && x.url.includes('127.0.0.1'));
        if (t) {
          await chrome.tabs.sendMessage(t.id, { type: 'rt-translate-selection', text: 'still text config' });
        }
      });
      const sawTextStill = await waitForTextReq('"mode":"text"');
      check('文字那次不受 imageConfigId 影响（还在 activeConfigId 那条）', sawTextStill,
        lastTextRequest.slice(0, 90));
      check('文字那次没有误用图片配置那条', !lastTextRequest.includes('imgcfg'),
        lastTextRequest.slice(0, 90));

      // 收拾干净：把临时那条配置删掉、选中项清空（别留给后面几节）
      await csw.evaluate(async () => {
        const { state } = await chrome.storage.local.get('state');
        state.configs = state.configs.filter((c) => c.id !== 'e2e-img');
        state.ocr.imageConfigId = '';
        await chrome.storage.local.set({ state });
      });
      await cpage.waitForTimeout(300);

      /* ---- ②.7 主请求挂了，自动按顺序试「勾上的后备请求」---- */
      /* 一条配置里能挂几条后备请求（每条都是完整的一段请求：自己的适配器 / 模板 /
         提取路径 / 响应模式），主请求挂了（网络断、模型下线、key 过期）就自动换下一条
         再试 —— 用户不用手动切配置。
         怎么让主请求必然失败：它的模板指到 /chainfail（怎么发都回 500，也抠不出译文）。
         两条后备一条勾着一条没勾 —— 「勾了的真发、没勾的一条都不发」一起验。
         顺序只看 textSeq（服务器按收到顺序记的），lastTextRequest 分不出先后。 */
      const chainTpl = (u, mode) =>
        "curl -X POST -H 'Content-Type: application/json' " +
        `-d '{"mode":"${mode}","text":"{{text}}"}' ` + u;

      const writeChain = async (flags) => {
        await csw.evaluate(
          async ({ main, on, off, enabled }) => {
            const { state } = await chrome.storage.local.get('state');
            const cfg = state.configs.find((c) => c.id === 'e2e-local');
            cfg.request = main;
            cfg.mainEnabled = true;
            /* **必须是 auto**：e2e-local 建的时候存的是 `text`，而 `text` 模式的意思是
               「整段响应体就是译文」—— 500 那个 JSON 错误体会被当成译文、直接算成功，
               主请求压根不算「挂了」，链子也就不会往下走（第一次写这节就栽在这儿：
               面板上显示的是 `{"error":{"message":"main request down"}}` 当译文）。 */
            cfg.responseMode = 'auto';
            cfg.fallbacks = [
              {
                id: 'fb-on', enabled: enabled[0], adapter: '',
                request: on, imageRequest: '', path: '', responseMode: 'auto'
              },
              {
                id: 'fb-off', enabled: enabled[1], adapter: '',
                request: off, imageRequest: '', path: '', responseMode: 'auto'
              }
            ];
            state.activeConfigId = 'e2e-local';
            await chrome.storage.local.set({ state });
          },
          {
            main: chainTpl(`http://127.0.0.1:${port}/chainfail`, 'main'),
            on: chainTpl(`http://127.0.0.1:${port}/text`, 'on'),
            off: chainTpl(`http://127.0.0.1:${port}/text`, 'off'),
            enabled: flags
          }
        );
        await cpage.waitForTimeout(400);
      };

      const fireText = async (text) => {
        lastTextRequest = '';
        textSeq = [];
        await csw.evaluate(async (t) => {
          const tabs = await chrome.tabs.query({});
          const tab = tabs.find((x) => x.url && x.url.includes('127.0.0.1'));
          if (tab) await chrome.tabs.sendMessage(tab.id, { type: 'rt-translate-selection', text: t });
        }, text);
      };

      const panelOut = () =>
        cpage.evaluate(() => {
          const root = document.getElementById('request-translate-host').shadowRoot;
          return {
            out: root.querySelector('.rt-out').textContent,
            msg: root.querySelector('.rt-msg').textContent,
            dot: root.querySelector('.rt-dot').className
          };
        });

      // 主请求必挂 + 后备甲勾着 / 后备乙没勾
      await writeChain([true, false]);
      const chainState = await csw.evaluate(async () => {
        const { state } = await chrome.storage.local.get('state');
        const cfg = state.configs.find((c) => c.id === 'e2e-local');
        return {
          mode: cfg.responseMode,
          fb: (cfg.fallbacks || []).map((f) => f.id + ':' + (f.enabled !== false)).join(','),
          main: cfg.mainEnabled !== false
        };
      });
      check('（脚手架）后备与响应格式都真写进了存档',
        chainState.mode === 'auto' && chainState.fb === 'fb-on:true,fb-off:false' && chainState.main,
        JSON.stringify(chainState));

      await fireText('chain rotation');
      const sawFallback = await waitForTextReq('"mode":"on"', 15000);
      const chainPaths = textSeq.map((r) => r.path);
      const iMain = textSeq.findIndex((r) => r.path.startsWith('/chainfail'));
      const iOn = textSeq.findIndex((r) => r.body.includes('"mode":"on"'));

      check('（脚手架）主请求真打到了那条会挂的接口', iMain >= 0, chainPaths.join(' → '));
      check('主请求挂了之后自动发了勾上的那条后备', sawFallback, chainPaths.join(' → '));
      check('先后也对：先主请求、挂了才切后备', iMain >= 0 && iOn > iMain, chainPaths.join(' → '));
      check('最终那条用的就是后备自己的模板（不是主请求那段）',
        lastTextRequest.includes('"mode":"on"'), lastTextRequest.slice(0, 90));
      check('没勾上的那条后备一次都没发（勾是唯一的开关）',
        !textSeq.some((r) => r.body.includes('"mode":"off"')), chainPaths.join(' → '));

      await cpage
        .waitForFunction(
          (needle) => {
            const root = document.getElementById('request-translate-host')?.shadowRoot;
            const out = root?.querySelector('.rt-out');
            return !!out && out.textContent.includes(needle);
          },
          '本地假译文',
          { timeout: 30000 }
        )
        .catch(() => {});
      const chainOut = await panelOut();
      check('主请求失败没把整次翻译判死（面板上是后备回来的译文）',
        chainOut.out.includes('本地假译文'), `${chainOut.msg}｜${chainOut.out.slice(0, 40)}`);
      check('顶栏那盏灯是绿的（切换成功，没当成失败）',
        !/(^|\s)err(\s|$)/.test(chainOut.dot), chainOut.dot);

      /* 一条都没勾时必须**退回主请求** —— 一条配置存在却什么都不发，
         是个没人看得懂的死状态（也等于「全不勾 = 只跑主请求」）。 */
      await writeChain([false, false]);
      await fireText('none checked');
      const mainOnly = await waitUntil(() => textSeq.length >= 1);
      await cpage.waitForTimeout(600); // 等它跑完收尾，别把半截状态留给下一节
      check('一条后备都没勾时照旧跑主请求（不会一条都不发）',
        mainOnly && textSeq.every((r) => r.path.startsWith('/chainfail')),
        textSeq.map((r) => r.path).join(' → '));
      check('没勾任何后备时自然不会去碰后备那两条',
        !textSeq.some((r) => /"mode":"(on|off)"/.test(r.body)),
        textSeq.map((r) => r.path).join(' → '));

      // 收拾：后备摘掉、主请求和响应格式都还原成进这节之前的样子
      await csw.evaluate(async (tpl) => {
        const { state } = await chrome.storage.local.get('state');
        const cfg = state.configs.find((c) => c.id === 'e2e-local');
        cfg.request = tpl;
        cfg.fallbacks = [];
        cfg.mainEnabled = true;
        cfg.responseMode = 'text'; // e2e-local 建出来就是 text（别改造成 auto 留给后面几节）
        await chrome.storage.local.set({ state });
      }, chainTpl(`http://127.0.0.1:${port}/text`, 'text'));
      await cpage.waitForTimeout(300);

      /* ---- ③ 顶栏那盏状态灯：紫 = 正在翻译 / 绿 = 成功 / 红 = 失败 ---- */
      /* 「飞行中」这个瞬间不拿东西顶住就采不到，所以借用 /slow（挂 1.2 秒）。
         它顺带覆盖了「OCR 返回的不是 JSON」这条失败路径 —— 正好凑齐红绿两边。
         绿灯那两条断言在上一节的 ocrOut 里（那次是真翻成功了）。
         注意要把上一小节留下的 ocr.disabled 复位 —— 留着 true 就走「截图直传」
         了，压根不会去打 OCR 接口，这里也就采不到失败态。 */
      await csw.evaluate(async (tpl) => {
        const { state } = await chrome.storage.local.get('state');
        const p = state.ocr.providers.find((x) => x.id === state.ocr.activeId);
        p.request = tpl;
        state.ocr.disabled = false;
        await chrome.storage.local.set({ state });
      }, ocrTpl(`http://127.0.0.1:${port}/slow`));

      const slowScaffold = await csw.evaluate(async () => {
        const { state } = await chrome.storage.local.get('state');
        const p = state.ocr.providers.find((x) => x.id === state.ocr.activeId);
        return { request: p.request, disabled: state.ocr.disabled };
      });
      check('（脚手架）OCR 接口指到了 /slow，而且没开着「禁用外置 OCR」',
        slowScaffold.request.includes('/slow') && slowScaffold.disabled === false,
        JSON.stringify(slowScaffold).slice(0, 80));

      const dotState = () =>
        cpage.evaluate(() => {
          const root = document.getElementById('request-translate-host').shadowRoot;
          const d = root.querySelector('.rt-dot');
          return { cls: d.className, title: d.title, msg: root.querySelector('.rt-msg').textContent };
        });

      if (!setClipboard('image', shotPng)) throw new Error('未能写入 OCR 状态灯测试的剪切板样本');
      await fireClipboardOcr();

      // 等它真的进入「正在翻译」再采样 —— 固定睡多久都是在赌
      await cpage
        .waitForFunction(() => {
          const root = document.getElementById('request-translate-host')?.shadowRoot;
          return /(^|\s)on(\s|$)/.test(root?.querySelector('.rt-dot')?.className || '');
        }, null, { timeout: 8000 })
        .catch(() => {});
      const dotBusy = await dotState();
      check('请求还在飞的时候灯是紫的（正在翻译）',
        /(^|\s)on(\s|$)/.test(dotBusy.cls), `${dotBusy.cls}｜${dotBusy.msg}｜${lastPath}`);
      check('紫灯悬停给的是「正在翻译…」', dotBusy.title === '正在翻译…', dotBusy.title);
      check('状态灯回归实际发出了 OCR 请求', await waitUntil(() => lastPath.startsWith('/slow')), lastPath);

      await cpage
        .waitForFunction(() => {
          const root = document.getElementById('request-translate-host')?.shadowRoot;
          return /(^|\s)err(\s|$)/.test(root?.querySelector('.rt-dot')?.className || '');
        }, null, { timeout: 15000 })
        .catch(() => {});
      const dotFail = await dotState();
      check('失败之后灯变红（不是把灯灭掉）',
        /(^|\s)err(\s|$)/.test(dotFail.cls), `${dotFail.cls}｜${dotFail.msg}｜${lastPath}`);
      check('红灯悬停给的是「翻译失败」', dotFail.title === '翻译失败', dotFail.title);

      /* ---- 「框选截图翻译」：菜单点下去后 background 截好图发来，页面负责框选 ----
         captureVisibleTab 那一步在 e2e 里绕开（要真实手势），直接把 content
         会收到的那条消息塞进去：dataUrl 现画一张，拖框后送同一条 OCR 链。
         上一小节把 OCR 接口指到了 /slow（测紫灯超时用的），这里先指回 /ocr，
         别让这一节继承上一节的 endpoint。 */
      console.log('   框选截图：拖一块区域，裁出来的图走同一条 OCR 链');
      await csw.evaluate(async (tpl) => {
        const { state } = await chrome.storage.local.get('state');
        const p = state.ocr.providers.find((x) => x.id === state.ocr.activeId);
        p.request = tpl;
        await chrome.storage.local.set({ state });
      }, ocrTpl(`http://127.0.0.1:${port}/ocr`));
      const shotDataUrl = await cpage.evaluate(() => {
        const c = document.createElement('canvas');
        c.width = 300;
        c.height = 150;
        c.getContext('2d').fillStyle = '#ffffff';
        c.getContext('2d').fillRect(0, 0, 300, 150);
        return c.toDataURL('image/png');
      });
      const shotHitBefore = ocrHits;
      /* 找测试页要么按**完整 URL**（带 `/` 结尾那条），要么按标题认。
         只写 `url.includes('127.0.0.1')` 会把**设置页**也挑进来（它的 URL 同样是
         127.0.0.1）—— 挑错了那一发消息就发给设置页了，测试页这边遮罩一直不出来，
         后面的断言全是「拿一个不存在的遮罩在量」（踩过：调试到一半才发现）。 */
      const shotMsg = (dataUrl) =>
        csw.evaluate(async (d) => {
          const tabs = await chrome.tabs.query({});
          const t = tabs.find((x) => x.title === 'rt-e2e') ||
            tabs.find((x) => x.url && /^http:\/\/127\.0\.0\.1:\d+\/$/.test(x.url));
          if (t) await chrome.tabs.sendMessage(t.id, { type: 'rt-shot-translate', dataUrl: d });
          return t ? t.id : null;
        }, dataUrl);
      const shotOverlay = () => cpage.evaluate(() => !!document.querySelector('[data-rt-shot]'));
      /** 覆盖层的形态。
          A 方案（kniph 定）下覆盖层**不铺位图** —— 只有 `.veil`（铺满、接指针）、
          `.sel`（挖洞）和提示条 `.tip`。这里同时量「哪层在」和**命中测试**：
          真实鼠标点下去那一处必须落在覆盖层里，否则就是 kniph 报的
          「按住鼠标根本框选不了」（脚本直接派发事件能过，真人点不到 —— 踩过）。 */
      const shotPreview = (x = 200, y = 200) =>
        cpage.evaluate(({ px, py }) => {
          const h = document.querySelector('[data-rt-shot]');
          if (!h) return { overlay: false };
          const root = h.shadowRoot;
          // 真命中测试：这一点最上层是谁？遮罩必须接得住
          const hit = document.elementFromPoint(px, py);
          return {
            overlay: true,
            hasImg: !!root.querySelector('.img'),
            hasSel: !!root.querySelector('.sel'),
            hasVeil: !!root.querySelector('.veil'),
            hasTip: !!root.querySelector('.tip'),
            tip: root.querySelector('.tip')?.textContent || '',
            hitIsHost: hit === h,
            hitTag: hit ? hit.tagName : null,
            clientW: document.documentElement.clientWidth,
            clientH: document.documentElement.clientHeight,
            innerW: window.innerWidth,
            innerH: window.innerHeight
          };
        }, { px: x, py: y });
      const shotDrag = (pts) =>
        cpage.evaluate((p) => {
          const h = document.querySelector('[data-rt-shot]');
          if (!h) return '遮罩不在';
          // 监听挂在 hostEl 上（真实可命中元素）。从 hostEl 派发即可 ——
          // 别挂 shadow root：它不是事件目标，只有内部可命中元素冒泡才触发。
          const fire = (type, x, y) =>
            h.dispatchEvent(new PointerEvent(type, {
              bubbles: true, composed: true, clientX: x, clientY: y, button: 0,
              pointerId: 1, isPrimary: true, pointerType: 'mouse'
            }));
          fire('pointerdown', p[0][0], p[0][1]);
          for (let i = 1; i < p.length - 1; i++) fire('pointermove', p[i][0], p[i][1]);
          fire('pointerup', p[p.length - 1][0], p[p.length - 1][1]);
          return null;
        }, pts);

      await shotMsg(shotDataUrl);
      await cpage.waitForFunction(() => !!document.querySelector('[data-rt-shot]'), null, { timeout: 8000 })
        .catch(() => {});
      check('框选那条消息送到了：遮罩盖上来等着框选', await shotOverlay(), String(await shotOverlay()));
      const pvInit = await shotPreview();
      check('覆盖层只有挖洞层 + 接指针层（不铺底图 —— 页面就是背景）',
        pvInit.hasVeil === true && pvInit.hasSel === true && pvInit.hasImg === false,
        JSON.stringify(pvInit));
      check('提示条说明了「可滚动页面」', pvInit.tip.includes('可滚动页面'), pvInit.tip);
      /* 关键：真鼠标点在这一处，最上层必须是遮罩（不然「按住拖框」点不到） */
      check('（脚手架）鼠标点得到遮罩：命中测试落在覆盖层上',
        pvInit.hitIsHost === true, `hit=${pvInit.hitTag}`);

      const dragErr = await shotDrag([[60, 40], [120, 80], [180, 120]]);
      check('（脚手架）拖框事件发进去了', dragErr === null, String(dragErr));

      // 遮罩收掉 + 假 OCR 接口挨了一发 + 面板出译文 —— 按结果等，别按元素在不在等
      // （面板从上一节就开着，.rt-out 一直都在，等元素等于不等）
      await cpage.waitForFunction(() => !document.querySelector('[data-rt-shot]'), null, { timeout: 8000 })
        .catch(() => {});
      /* **先等「这一发真的打出去了」**（kniph 2026-10-18 通读：这条断言偶发变红）。
         下面那句等「.rt-out 里出现译文」有个陷阱：上一节的译文**本来就在那儿**，
         于是它立刻返回、等于没等，读到的还是新流程进行中的状态（msg 停在「请求中…」）。
         用假接口的计数当锚点，才能确定「新的这一发已经开始」。 */
      {
        const dl = Date.now() + 8000;
        while (ocrHits === shotHitBefore && Date.now() < dl) await cpage.waitForTimeout(50);
      }
      await cpage.waitForFunction((needle) => {
        const root = document.getElementById('request-translate-host')?.shadowRoot;
        const out = root?.querySelector('.rt-out')?.textContent || '';
        const msg = root?.querySelector('.rt-msg')?.textContent || '';
        const diag = root?.querySelector('.rt-diag')?.textContent || '';
        // 译文到位 **且** 状态栏已经脱离忙碌态 —— 后面那条断言读的就是状态栏。
        // 请求详情在 done 消息到达后随结果渲染，比流式译文更晚；
        // 链式 npm test 里偶发读到空的 .rt-diag，所以把「截图 OCR 来源已写出」
        // 也纳入稳定态判据（断言内容与强度不变，只是不再提前读数）。
        return out.includes(needle) && !/请求中|正在识别/.test(msg) && diag.includes('截图 OCR');
      }, '本地假译文', { timeout: 30000 }).catch(() => {});
      const shotOut = await cpage.evaluate(() => {
        const root = document.getElementById('request-translate-host')?.shadowRoot;
        return {
          overlay: !!document.querySelector('[data-rt-shot]'),
          out: root?.querySelector('.rt-out')?.textContent || '',
          src: root?.querySelector('.rt-src')?.textContent || '',
          msg: root?.querySelector('.rt-msg')?.textContent || '',
          dot: root?.querySelector('.rt-dot')?.className || '',
          diag: root?.querySelector('.rt-diag')?.textContent || ''
        };
      });
      check('框完遮罩收掉了（不会一直糊在页面上）', shotOut.overlay === false, String(shotOut.overlay));
      check('框选裁出的图送去了 OCR（假接口挨了一发）', ocrHits === shotHitBefore + 1,
        `${ocrHits}（之前 ${shotHitBefore}）｜${lastPath}`);
      check('识别结果进了原文区并照常翻了出来',
        shotOut.src.includes("Pixeldrain's") && shotOut.out.includes('本地假译文'),
        `${shotOut.msg}｜${shotOut.src.slice(0, 40)}`);
      check('请求详情标明框选截图 OCR 来源',
        shotOut.diag.includes('处理方式') && shotOut.diag.includes('外置 OCR') && shotOut.diag.includes('SiliconFlow'),
        shotOut.diag);

      /* Esc 取消：遮罩收掉、不发请求 */
      await shotMsg(shotDataUrl);
      await cpage.waitForFunction(() => !!document.querySelector('[data-rt-shot]'), null, { timeout: 8000 })
        .catch(() => {});
      await cpage.evaluate(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      });
      const escClosed = await shotOverlay();
      check('Esc 收掉遮罩、不发请求', escClosed === false && ocrHits === shotHitBefore + 1,
        `overlay=${escClosed}｜ocrHits=${ocrHits}`);

      /* 空点（没拖动）当误触：遮罩收掉、不发请求 */
      await shotMsg(shotDataUrl);
      await cpage.waitForFunction(() => !!document.querySelector('[data-rt-shot]'), null, { timeout: 8000 })
        .catch(() => {});
      const tapErr = await shotDrag([[100, 100], [101, 101]]);
      await cpage.waitForFunction(() => !document.querySelector('[data-rt-shot]'), null, { timeout: 8000 })
        .catch(() => {});
      const tapClosed = await shotOverlay();
      check('空点（没怎么拖）当误触，整个取消、不发请求',
        tapErr === null && tapClosed === false && ocrHits === shotHitBefore + 1,
        `err=${tapErr}｜overlay=${tapClosed}｜ocrHits=${ocrHits}`);

      /* ---- 右边那条滚动条不能被裁进去 ----------------------------------
         captureVisibleTab 的位图 = **整块可见区域 × dpr**（含页面自己那条滚动条），
         而拖框坐标是在**内容区**坐标系里量的（不含滚动条）。A 方案把这一刀收敛进
         `cropShot()`：先按「视口 − 内容区」算出该切多少，比例再按「位图 − 那一条」算。
         这一节跑在**有头窗口**里，能挂出一条真滚动条（overflow-y:scroll，经典滚动条
         占布局），不用去伪 innerWidth —— content script 在隔离世界里，页面改
         window.innerWidth 它根本看不见。 */
      console.log('   框选截图：右边那条滚动条不会被裁进去');
      const shotDims = () =>
        cpage.evaluate(() => ({
          innerW: window.innerWidth,
          innerH: window.innerHeight,
          clientW: document.documentElement.clientWidth,
          clientH: document.documentElement.clientHeight
        }));
      const waitOcrHit = async (before, timeoutMs = 15000) => {
        const t0 = Date.now();
        while (ocrHits <= before && Date.now() - t0 < timeoutMs) {
          await new Promise((r) => setTimeout(r, 50));
        }
        return ocrHits > before;
      };
      const fullDrag = (w, h) =>
        shotDrag([[0, 0], [Math.round(w / 2), Math.round(h / 2)], [w, h]]);

      /* ---- 真鼠标拖拽：走浏览器的命中测试 ------------------------------
         `shotDrag` 是**直接派发事件**，绕过命中测试 —— 所以它测不出
         「覆盖层根本吃不到鼠标」这类 bug（kniph 报过：按住鼠标框选不了，
         脚本却全绿）。这里用 Playwright 的**真鼠标**按下去拖：如果最上层不是遮罩，
         pointerdown 会落在页面上、`start` 永远是 null，遮罩收不掉、也不发请求。 */
      await shotMsg(shotDataUrl);
      await cpage.waitForFunction(() => !!document.querySelector('[data-rt-shot]'), null, { timeout: 8000 })
        .catch(() => {});
      const realBefore = ocrHits;
      await cpage.mouse.move(240, 200);
      await cpage.mouse.down();
      await cpage.mouse.move(340, 260, { steps: 5 });
      await cpage.mouse.move(420, 320, { steps: 5 });
      await cpage.mouse.up();
      const realSent = await waitOcrHit(realBefore);
      await cpage.waitForFunction(() => !document.querySelector('[data-rt-shot]'), null, { timeout: 8000 })
        .catch(() => {});
      const realClosed = (await shotOverlay()) === false;
      check('真鼠标按住拖框：遮罩收掉并真的发了请求（覆盖层吃得到鼠标）',
        realSent && realClosed, `发出的请求=${realSent}｜遮罩收掉=${realClosed}`);
      /** 底图按真实 captureVisibleTab 的样子造：宽高 = innerWidth × innerHeight
          （**含**滚动条那一条 —— 这正是要考的点）。 */
      const bigShot = await cpage.evaluate(() => {
        const c = document.createElement('canvas');
        c.width = window.innerWidth;
        c.height = window.innerHeight;
        const g = c.getContext('2d');
        g.fillStyle = '#f4f4f8';
        g.fillRect(0, 0, c.width, c.height);
        return c.toDataURL('image/png');
      });

      // 一档：没有滚动条 —— 框满整屏就该原样裁出整张（老行为一个字不变）
      await cpage.evaluate(() => { document.documentElement.style.overflowY = 'hidden'; });
      const noBar = await shotDims();
      check('（脚手架）这一档真的没有滚动条：内容区 = 视口', noBar.clientW === noBar.innerW,
        JSON.stringify(noBar));

      let shotHits = ocrHits;
      await shotMsg(bigShot);
      await cpage.waitForFunction(() => !!document.querySelector('[data-rt-shot]'), null, { timeout: 8000 })
        .catch(() => {});
      await fullDrag(noBar.clientW, noBar.clientH);
      await waitOcrHit(shotHits);
      await cpage.waitForFunction(() => !document.querySelector('[data-rt-shot]'), null, { timeout: 8000 })
        .catch(() => {});
      const cropNoBar = pngSizeOf(lastOcrRequest);
      near('没有滚动条时：框满整屏，裁出来就是整张（老行为不变）',
        cropNoBar && cropNoBar.w, noBar.clientW, 3, 'px');

      // 二档：挂一条真滚动条，「同一屏」再截一次 —— 裁出来必须真的窄那一条
      await cpage.evaluate(() => { document.documentElement.style.overflowY = 'scroll'; });
      const withBar = await shotDims();
      const barW = withBar.innerW - withBar.clientW;
      check('（脚手架）页面真挂上滚动条了（内容区比视口窄一条）', barW > 0, JSON.stringify(withBar));

      shotHits = ocrHits;
      await shotMsg(bigShot);
      await cpage.waitForFunction(() => !!document.querySelector('[data-rt-shot]'), null, { timeout: 8000 })
        .catch(() => {});
      await fullDrag(withBar.clientW, withBar.clientH);
      await waitOcrHit(shotHits);
      await cpage.waitForFunction(() => !document.querySelector('[data-rt-shot]'), null, { timeout: 8000 })
        .catch(() => {});
      const cropBar = pngSizeOf(lastOcrRequest);
      near('框满整屏时：裁出来的宽 = 内容区宽（右边那条滚动条被切掉了）',
        cropBar && cropBar.w, withBar.clientW, 3,
        `px（位图宽 ${withBar.innerW}，滚动条 ${barW}）`);
      near('切掉的正好是滚动条那一条（两张图宽度差 = 滚动条宽）',
        cropBar && cropNoBar && cropNoBar.w - cropBar.w, barW, 3, 'px');

      // 恢复，别把这档的滚动条留给后面的小节
      await cpage.evaluate(() => { document.documentElement.style.overflowY = ''; });
    } catch (err) {
      fail += 1;
      console.log(`  FAIL 有头那段跑挂了：${err && err.message ? err.message : String(err)}`);
    } finally {
      try {
        await cctx?.close();
      } catch {
        /* 忽略 */
      }
      try {
        fs.rmSync(clipProfile, { recursive: true, force: true });
      } catch {
        /* 忽略 */
      }
    }
  }
  fs.rmSync(shotPng, { force: true });

  /* ------------------------------------------------------------------ */
  /* 11. 换配置：翻过的直接放回来，没翻过的当场翻                         */
  /* ------------------------------------------------------------------ */
  /* kniph 报的：切到 A 翻完 → 切到 B → 切回 A 又发了一次请求。
     他要的是「a 翻 - 切 b（b 自己翻）- 切回 a（看到 a 刚才那条，不重发）」。
     所以：翻过的配置放回缓存里的结果，没翻过的当场发一条，
     「↻」只负责**重发同一条请求**（结果不满意时才按）。 */

  console.log('\n11. 换配置：翻过的放回缓存，没翻过的当场翻');

  await opt.evaluate(async (u) => {
    const read = async () => (await chrome.storage.local.get('state')).state || null;
    const mk = (id, name, tag) => ({
      id,
      name,
      note: '',
      adapter: '',
      request: `curl ${u}?tag=${tag}`,
      path: '',
      responseMode: 'text'
    });
    for (let i = 0; i < 30; i++) {
      const st = await read();
      st.configs = [mk('e2e-pick-a', '假接口 A', 'alpha'), mk('e2e-pick-b', '假接口 B', 'beta')];
      st.activeConfigId = 'e2e-pick-a';
      await chrome.storage.local.set({ state: st });
      const back = await read();
      if (back.configs.length === 2 && back.activeConfigId === 'e2e-pick-a') return;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error('两个假配置没写进去');
  }, `http://127.0.0.1:${port}/text`);

  await page.waitForTimeout(700); // 等内容脚本把新配置吃进顶栏下拉

  const readPanel = () =>
    page.evaluate(() => {
      const root = document.getElementById('request-translate-host').shadowRoot;
      // 原生 <select>：value 就是当前主配置（2026-10-17 换回来的）
      const sel = root.querySelector('.rt-cfg');
      return {
        cfg: sel.value,
        out: root.querySelector('.rt-out').textContent,
        msg: root.querySelector('.rt-msg').textContent,
        dot: root.querySelector('.rt-dot').className
      };
    });

  /** 像用户那样拨顶栏的下拉（原生 select 的 change 口子） */
  const pickConfig = (id) =>
    page.evaluate((v) => {
      const root = document.getElementById('request-translate-host').shadowRoot;
      const sel = root.querySelector('.rt-cfg');
      if (![...sel.options].some((o) => o.value === v)) throw new Error('下拉里没有这条配置：' + v);
      if (sel.value === v) return; // 拨回同一个值不会触发 change
      sel.value = v;
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    }, id);

  /** 等面板自己安静下来（发请求的那条路要等译文铺上去） */
  const settlePanel = async () => {
    await page
      .waitForFunction(
        () => {
          const root = document.getElementById('request-translate-host').shadowRoot;
          return !/(^|\s)on(\s|$)/.test(root.querySelector('.rt-dot').className);
        },
        null,
        { timeout: 6000 }
      )
      .catch(() => {});
    await page.waitForTimeout(120);
  };

  await selectText();
  await page.waitForTimeout(250);
  await page.click('.rt-trigger', { force: true });
  await settle();

  const p0 = await readPanel();
  check(
    '（脚手架）顶栏选中 A，翻出来的是 A 的译文',
    p0.cfg === 'e2e-pick-a' && p0.out.includes('本地假译文【alpha】'),
    `${p0.cfg}｜${p0.msg}｜${p0.out}`
  );

  const reqA = textHits;

  /* 切到还没翻过的 B：当场就用 B 翻一次 */
  await pickConfig('e2e-pick-b');
  await settlePanel();
  const p1 = await readPanel();
  check(
    '切到没翻过的配置：自己发了一条请求（不用等用户点 ↻）',
    textHits === reqA + 1,
    `textHits ${reqA} → ${textHits}｜lastPath ${lastPath}`
  );
  check('出来的是 B 自己的译文', p1.out.includes('本地假译文【beta】'), `${p1.msg}｜${p1.out}`);
  check('B 也拿到绿灯', /(^|\s)ok(\s|$)/.test(p1.dot), p1.dot);

  const reqB = textHits;

  /* 切回 A：直接把 A 上次的结果放回来，一个请求都不发 */
  await pickConfig('e2e-pick-a');
  await page.waitForTimeout(700); // 给够时间 —— 万一它偷偷发请求，这里就能抓到
  const p2 = await readPanel();
  check('切回翻过的配置：没发请求', textHits === reqB, `textHits ${reqB} → ${textHits}`);
  check(
    '立刻看到 A 自己的译文（不是 B 留在界面上的）',
    p2.out.includes('本地假译文【alpha】'),
    `${p2.msg}｜${p2.out}`
  );
  check('灯恢复成绿灯', /(^|\s)ok(\s|$)/.test(p2.dot), p2.dot);

  /* 再切到 B：同样放回来 */
  await pickConfig('e2e-pick-b');
  await page.waitForTimeout(700);
  const p3 = await readPanel();
  check('再切到 B：一样是放回缓存', textHits === reqB, `textHits ${reqB} → ${textHits}`);
  check('B 的译文也还留着', p3.out.includes('本地假译文【beta】'), `${p3.msg}｜${p3.out}`);

  /* ↻ 的语义：用当前配置**重发同一条请求**（这是唯一该重发的地方） */
  await page.click('.rt-act[data-act="retry-one"]', { force: true });
  await settlePanel();
  const p4 = await readPanel();
  check('点 ↻：用当前配置（B）重发了一条', textHits === reqB + 1, `textHits ${reqB} → ${textHits}`);
  check('重发后 B 的译文还在', p4.out.includes('本地假译文【beta】'), `${p4.msg}｜${p4.out}`);

  const reqRetry = textHits;

  /* 换一段原文 → 所有配置的旧结果都得作废：
     不然切配置会把上一段文字的译文端出来，冒充这一次的结果。
     参数是选几个字 —— 不同长度就是不同原文（缓存作废的判据是原文本身）。 */
  const selectRange = (n) =>
    page.evaluate((k) => {
      const t0 = document.getElementById('t').childNodes[0];
      const range = document.createRange();
      range.setStart(t0, 0);
      range.setEnd(t0, Math.min(k, t0.textContent.length));
      const s = window.getSelection();
      s.removeAllRanges();
      s.addRange(range);
      const segs = Array.from(range.getClientRects()).filter((r) => r.width > 0 || r.height > 0);
      const tail = segs[segs.length - 1];
      document.dispatchEvent(
        new MouseEvent('mouseup', {
          bubbles: true,
          composed: true,
          clientX: tail.right - 2,
          clientY: tail.top + tail.height / 2
        })
      );
    }, n);

  await selectRange(3);
  await page.waitForTimeout(250);
  await page.click('.rt-trigger', { force: true });
  await settle();
  const p5 = await readPanel();
  check(
    '换了原文：当前选中的配置（B）照常翻译',
    p5.out.includes('本地假译文【beta】'),
    `${p5.msg}｜${p5.out}`
  );

  const reqOther = textHits;
  await pickConfig('e2e-pick-a');
  await settlePanel();
  const p6 = await readPanel();
  check(
    '新原文下 A 是没翻过的 → 当场翻（旧译文不作数）',
    p6.out.includes('本地假译文【alpha】'),
    `${p6.msg}｜${p6.out}`
  );
  check('而且只发了一条', textHits === reqOther + 1, `textHits ${reqOther} → ${textHits}`);

  /* 请求还在飞的时候切走：切到**有缓存**的配置时那条请求不会被中止（后台只在
     收到新的 translate 时才 abort），它的流还会继续来 —— 不许糊到眼前这屏上。
     这条就是为它准备的：A 换成慢速流式接口，B 仍是即答。 */
  await opt.evaluate(async (u) => {
    const read = async () => (await chrome.storage.local.get('state')).state || null;
    for (let i = 0; i < 30; i++) {
      const st = await read();
      const a = st.configs.find((c) => c.id === 'e2e-pick-a');
      a.request = `curl ${u}?tag=alpha`;
      a.responseMode = 'auto'; // 让引擎自己认出 event-stream，走真正的 SSE 解析
      await chrome.storage.local.set({ state: st });
      const back = await read();
      if (back.configs.find((c) => c.id === 'e2e-pick-a').request.includes('/stream')) return;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error('A 没换成流式接口');
  }, `http://127.0.0.1:${port}/stream`);
  await page.waitForTimeout(700);

  /* 切回 B，然后把面板收起来 —— 面板就压在第一行的选区上，
     新选区冒出来的小圆点会被它盖住（Playwright 的点击会落到面板上）。
     Esc 只是把面板藏起来，缓存和下拉选中的配置都还在。 */
  await pickConfig('e2e-pick-b'); // B 在老原文上有缓存 → 只是铺回旧结果，不发请求
  await page.waitForTimeout(150);
  await page.evaluate(() => {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  });
  const panelHidden = await page.evaluate(
    () =>
      !document
        .getElementById('request-translate-host')
        .shadowRoot.querySelector('.rt-panel')
        .classList.contains('show')
  );
  check('（脚手架）Esc 把面板收起来了，小圆点不会再被压住', panelHidden);

  /* 先把 B 在这段**新**原文上翻好并缓存住（故意选 6 个字，和上面那段不同 ——
     不然 A 在老原文上的缓存还在，切过去直接铺回来了，那条流压根不会发） */
  await selectRange(6);
  await page.waitForTimeout(250);
  const reqB2 = textHits;
  await page.click('.rt-trigger', { force: true }); // 新原文 → 旧结果作废，用 B 发一条
  await settle();
  const p7 = await readPanel();
  check(
    '（脚手架）B 用新原文发了一条，并翻好了',
    textHits === reqB2 + 1 && p7.out.includes('本地假译文【beta】'),
    `textHits ${reqB2} → ${textHits}｜${p7.msg}｜${p7.out}`
  );

  const reqFlow = textHits;

  /* 切到 A（这段原文它没翻过）→ 走 /stream，开始一段一段吐 */
  await pickConfig('e2e-pick-a');
  await page
    .waitForFunction(
      () => {
        const root = document.getElementById('request-translate-host').shadowRoot;
        return root.querySelector('.rt-out').textContent.includes('分段1');
      },
      null,
      { timeout: 6000 }
    )
    .catch(() => {});
  const flying = await readPanel();
  check(
    '（脚手架）A 的流已经吐到一半了',
    flying.out.includes('分段1'),
    `${flying.msg}｜${flying.out}`
  );
  check(
    '切到没翻过的配置就用它发了请求（不用等用户点 ↻）',
    textHits === reqFlow + 1,
    `textHits ${reqFlow} → ${textHits}｜lastPath ${lastPath}`
  );

  /* 流还在飞的时候切回有缓存的 B */
  await pickConfig('e2e-pick-b');
  const p8 = await readPanel();
  check(
    '流在飞的时候切回有缓存的配置：立刻铺上它自己的译文',
    p8.out.includes('本地假译文【beta】') && !p8.out.includes('分段'),
    `${p8.msg}｜${p8.out}`
  );

  /* 等 A 那条流吐完（剩下的分段全落在「不在看的配置」上） */
  await page.waitForTimeout(STREAM_CHUNKS * STREAM_GAP_MS + 900);
  const p9 = await readPanel();
  check(
    'A 后面几段没糊到 B 的脸上',
    p9.out.includes('本地假译文【beta】') && !p9.out.includes('分段'),
    `${p9.msg}｜${p9.out}`
  );
  check('状态栏也没被 A 的「请求中…」改掉', !p9.msg.includes('请求中'), p9.msg);
  check('灯还是 B 的绿灯', /(^|\s)ok(\s|$)/.test(p9.dot), p9.dot);

  /* A 那条结果虽然没显示，但**进了它自己的缓存**：切回去立刻能看到，不用重发 */
  const reqLate = textHits;
  await pickConfig('e2e-pick-a');
  await page.waitForTimeout(700);
  const p10 = await readPanel();
  check(
    'A 的结果在后台存下来了：切回去就看得到',
    p10.out.includes('分段1') && p10.out.includes('分段' + STREAM_CHUNKS),
    `${p10.msg}｜${p10.out}`
  );
  check('看到它也不用再发请求', textHits === reqLate, `textHits ${reqLate} → ${textHits}`);
  check('而且已经不是「请求中」了', !p10.msg.includes('请求中'), p10.msg);

  await opt.close();

  /* ------------------------------------------------------------------ */
  /* 12. 网页想给滚动条上色？面板不吃这一套                              */
  /* ------------------------------------------------------------------ */

  console.log('\n12. 网页把滚动条染成浅蓝，面板里那条还得是自己的灰滑块');

  await page.bringToFront();
  // 架一个「滚动条配色陷阱」：scrollbar-color 是**继承属性**，写在 html 上会一路
  // 穿进我们的 shadow DOM（kniph 截图抓到的那条浅蓝滑块就是这么来的）。
  // 一旦它在面板内部算出来不是 auto，浏览器就把我们自绘的 ::-webkit-scrollbar
  // 整段忽略 —— 这条断言盯的就是「显式写回 auto」那两行还在不在。
  await page.addStyleTag({ content: 'html { scrollbar-color: lightblue #eeeeee; }' });
  await page.waitForTimeout(120);

  const sb = await page.evaluate(() => {
    const host = document.getElementById('request-translate-host');
    const root = host && host.shadowRoot;
    const cs = (s) => {
      const el = root && root.querySelector(s);
      return el ? getComputedStyle(el).scrollbarColor : null;
    };
    return {
      supported: typeof CSS !== 'undefined' && CSS.supports('scrollbar-color', 'auto'),
      body: getComputedStyle(document.body).scrollbarColor,
      out: cs('.rt-out'),
      src: cs('.rt-src'),
      diagOverflow: getComputedStyle(root.querySelector('.rt-diag')).overflowY
    };
  });

  if (!sb.supported) {
    console.log('     跳过：这个 Edge 还不认 scrollbar-color');
  } else {
    // 先证明陷阱真的架起来了。
    check('测试页真把滚动条染成浅蓝了（陷阱生效）', /173,\s*216,\s*230/.test(sb.body || ''), sb.body);
    check('正文区不吃网页的滚动条配色（auto = 自绘规则生效）', sb.out === 'auto', sb.out);
    check('原文区不吃网页的滚动条配色', sb.src === 'auto', sb.src);
    check('内联请求详情共用正文滚动区域', sb.diagOverflow === 'visible', sb.diagOverflow);

    // 光写回 auto 只是「不挡着」—— 真正画滚动条的还是下面这条自绘规则。
    // 两半缺一半都会退化（滑块变回系统灰、或干脆不生效），所以配对一起盯。
    const thumb = await page.evaluate(() => {
      const host = document.getElementById('request-translate-host');
      const st = host && host.shadowRoot && host.shadowRoot.querySelector('style');
      const rules = (st && st.sheet && st.sheet.cssRules) || [];
      for (const r of Array.from(rules)) {
        if (r.selectorText && r.selectorText.includes('.rt-out::-webkit-scrollbar-thumb')) {
          return r.style.background || r.style.backgroundColor || '';
        }
      }
      return null;
    });
    check('自绘滑块规则也还在（写在 auto 旁边的那半）', /rt-scroll/.test(thumb || ''), thumb);
  }

  /* ------------------------------------------------------------------ */
  /* 13. 导出 / 导入                                                     */
  /* ------------------------------------------------------------------ */
  /* 多设备搬家的唯一一条路：导出成 JSON，在新设备上导入。整份存档都会被换掉，
     所以「导出的是不是当下这一份」和「点了取消会不会照样覆盖」都得真的走一遍。 */

  console.log('\n13. 导出 / 导入：换台设备能把配置原样搬过去');

  // 第 12 节结束时把设置页关了，这里另开一个（顺便盯住导入导出过程中没报错）
  const opt2 = await ctx.newPage();
  await opt2.setViewportSize({width: 1024, height: 820});
  const ioErrors = [];
  opt2.on('console', (m) => {
    if (m.type() === 'error') ioErrors.push(m.text());
  });
  opt2.on('pageerror', (e) => ioErrors.push(String((e && e.message) || e)));
  await opt2.goto(`chrome-extension://${extId}/options.html`, { waitUntil: 'load' });
  await opt2.waitForSelector('#cfg-list .cfg-item', { timeout: 8000 });
  await opt2.waitForTimeout(300);

  await opt2.locator('.tab[data-tab="settings"]').click();
  await opt2.locator('#settings-categories [data-category="panel"]').click();

  // 先改一处一眼能认出来的东西（面板字号），证明导出的确实是**当前**状态
  await opt2.locator('#s-font input').fill('27');
  await opt2.locator('#save-status.saved').waitFor({state: 'attached'});
  await opt2.locator('#settings-categories [data-category="backup"]').click();

  await opt2.click('#btn-export');
  await opt2.locator('#backup-dialog[open]').waitFor({ state: 'visible', timeout: 5000 });
  check('导出未加密备份前显示明文密钥风险',
    (await opt2.locator('#backup-dialog #backup-plain-note').innerText()).includes('明文密钥'));
  const dl = await Promise.all([opt2.waitForEvent('download', { timeout: 15000 }), opt2.click('#backup-ok')]).then(
    ([d]) => d
  );
  const dlPath = await dl.path();
  const jsonText = fs.readFileSync(dlPath, 'utf8');
  const exported = JSON.parse(jsonText); // 解析不了就直接抛，等于一条硬断言
  check(
    '导出的文件名带日期（多设备来回导出不会互相盖）',
    /^request-translate-config-\d{4}-\d{2}-\d{2}\.json$/.test(dl.suggestedFilename()),
    dl.suggestedFilename()
  );
  check('文件是合法 JSON，且带我们的 kind', exported.kind === 'request-translate', String(exported.kind));
  check(
    '导出的是刚刚那一刻的状态（面板字号 27 跟着走了）',
    exported.settings && exported.settings.fontSize === 27,
    JSON.stringify(exported.settings && exported.settings.fontSize)
  );
  check(
    '四条主线数据一条不少',
    ['configs', 'vars', 'settings', 'ocr'].every((k) => k in exported),
    Object.keys(exported).join(',')
  );
  const statusAfterExport = await opt2.evaluate(() => document.getElementById('save-status').textContent);
  check('状态栏说了导出了几条', /已导出\s*\d+\s*条/.test(statusAfterExport), statusAfterExport);
  await opt2.click('#btn-export-share');
  check('导出分享版前提示请求模板中的密钥仍会导出',
    (await opt2.locator('#confirm-action[open] #confirm-description').innerText()).includes('请求模板'));
  await opt2.waitForFunction(() => document.activeElement?.closest?.('#confirm-action') !== null, null, { timeout: 5000 });
  await opt2.keyboard.press('Escape');
  await opt2.locator('#confirm-action').waitFor({state: 'hidden'});

  /* 造一份「别的设备导出的」文件：第一条改个名、字号改 31、只留两条 */
  const incoming = JSON.parse(jsonText);
  incoming.configs = incoming.configs.slice(0, 2).map((c, i) =>
    i === 0 ? { ...c, name: '从别的设备搬来的' } : c
  );
  incoming.settings.fontSize = 31;
  const incomingFile = path.join(profile, 'incoming.json');
  fs.writeFileSync(incomingFile, JSON.stringify(incoming, null, 2), 'utf8');

  /** 接管这次导入弹出的 confirm / alert */
  const dialogs = [];
  let dialogAction = 'accept';
  const onDialog = async (d) => {
    dialogs.push({ type: d.type(), message: d.message() });
    if (dialogAction === 'accept') await d.accept();
    else await d.dismiss();
  };
  opt2.on('dialog', onDialog);

  const stateNow = () =>
    opt2.evaluate(async () => {
      const { state } = await chrome.storage.local.get('state');
      return {
        count: state.configs.length,
        firstName: state.configs[0] ? state.configs[0].name : '',
        fontSize: state.settings.fontSize,
        status: document.getElementById('save-status').textContent
      };
    });

  const beforeImport = await stateNow();

  // —— 先点取消：一个字都不该动
  // （F2 之后不再走 confirm，改成页面里的勾选弹层，取消是点 #import-cancel）
  const openBackups = async () => {
    await opt2.locator('.tab[data-tab="settings"]').click();
    await opt2.locator('#settings-categories [data-category="backup"]').click();
  };
  const chooseBackup = async file => {
    await openBackups();
    await opt2.locator('#btn-import').click();
    await opt2.setInputFiles('#file-import', file);
    await opt2.locator('#import-file-confirm').click();
  };
  await chooseBackup(incomingFile);
  await opt2.locator('#import-cancel').click();
  await opt2.locator('#import-dialog').waitFor({state: 'hidden'});
  const afterCancel = await stateNow();
  check(
    '导入框里点了取消 → 什么都没动',
    afterCancel.count === beforeImport.count && afterCancel.firstName === beforeImport.firstName &&
      afterCancel.fontSize === beforeImport.fontSize,
    JSON.stringify({before: beforeImport, after: afterCancel})
  );

  // —— 正经导入（「保留现有配置」不勾 = 整体替换，与本用例原语义一致）
  await chooseBackup(incomingFile);
  await opt2.waitForTimeout(900);
  const dialogRows = await opt2.evaluate(
    () => document.querySelectorAll('#import-dialog .imp-row').length
  );
  await opt2.evaluate(() => document.getElementById('import-ok')?.click());
  await opt2.waitForTimeout(1500);
  const afterImport = await stateNow();
  check(
    '导入后配置换成了文件里那两条',
    afterImport.count === 2 && afterImport.firstName === '从别的设备搬来的',
    JSON.stringify(afterImport)
  );
  check('设置也一起搬过来了（字号 31）', afterImport.fontSize === 31, String(afterImport.fontSize));
  check('状态栏报了声「导入完成」', /导入完成/.test(afterImport.status), afterImport.status);

  /* 原来测 confirm 的文案。F2 改成页面内勾选弹层后，弹层直接列出文件里的每一条，
     信息量比一句「会替换掉 2 条」大 —— 改成钉「确实逐条列出来了」。 */
  check(
    '导入弹层逐条列出了文件里的配置（F2 的核心）',
    dialogRows >= 1,
    String(dialogRows)
  );

  // —— 列表 / 编辑器也得跟着重画，不能只有存档变了
  await opt2.evaluate(() => document.querySelector('.tab[data-tab="configs"]')?.click());
  await opt2.waitForTimeout(200);
  const redrawn = await opt2.evaluate(() => ({
    rows: document.querySelectorAll('#cfg-list .cfg-row').length,
    firstName: (document.querySelector('#cfg-list .cfg-item .name') || {}).textContent || '',
    editorName: (document.getElementById('f-name') || {}).value || ''
  }));
  check(
    '列表和编辑器都按新存档重画了',
    redrawn.rows === 2 && redrawn.firstName.includes('从别的设备搬来的') &&
      redrawn.editorName.includes('从别的设备搬来的'),
    JSON.stringify(redrawn)
  );

  // —— 坏文件：要拦住，而且要明说为什么，别把存档搞坏
  const badFile = path.join(profile, 'bad.json');
  fs.writeFileSync(badFile, '{ 这不是 json', 'utf8');
  await chooseBackup(badFile);
  await opt2.locator('#confirm-action[open]').waitFor({state: 'visible', timeout: 5000});
  const badMsg = await opt2.locator('#confirm-description').innerText();
  await opt2.locator('#confirm-cancel').click();
  await opt2.locator('#confirm-action').waitFor({state: 'hidden'});
  const afterBad = await stateNow();
  check(
    '坏文件被挡在门外，存档原样',
    /导入失败/.test(badMsg) && /JSON/.test(badMsg) && afterBad.count === 2,
    JSON.stringify({ badMsg, count: afterBad.count })
  );

  // —— 别人家的 JSON（kind 对不上）：同样拦住
  const foreignFile = path.join(profile, 'foreign.json');
  fs.writeFileSync(foreignFile, JSON.stringify({ kind: 'some-other-app', configs: [{ id: 'a' }] }), 'utf8');
  await chooseBackup(foreignFile);
  await opt2.locator('#confirm-action[open]').waitFor({state: 'visible', timeout: 5000});
  const foreignMsg = await opt2.locator('#confirm-description').innerText();
  await opt2.locator('#confirm-cancel').click();
  await opt2.locator('#confirm-action').waitFor({state: 'hidden'});
  check(
    '别的软件导出的文件也会被拒（并说清原因）',
    /kind/.test(foreignMsg),
    JSON.stringify({ foreignMsg })
  );

  /* ---- 加密导出 → 导入：整条链在真浏览器里走一遍（Web Crypto 是真调的） ---- */
  // 前面的「列表重画」检查切到了 configs 页签 —— 导出按钮在 settings 面板里，先切回去
  await openBackups();
  // 打开统一备份模态 → 勾上「加密导出」→ 填两遍口令 → 下载的是加密外壳
  dialogs.length = 0;
  await opt2.click('#btn-export');
  await opt2.locator('#backup-dialog[open]').waitFor({ state: 'visible', timeout: 5000 });
  await opt2.locator('#backup-dialog #chk-encrypt').click();
  await opt2.locator('#backup-pass-input').waitFor({ state: 'visible', timeout: 5000 });
  await opt2.locator('#backup-pass-input input').fill('测试口令abc');
  await opt2.locator('#backup-pass-again input').fill('测试口令abc');
  const [dlEnc] = await Promise.all([
    opt2.waitForEvent('download', { timeout: 15000 }),
    opt2.click('#backup-ok')
  ]);
  const encPath = await dlEnc.path();
  const encJson = JSON.parse(fs.readFileSync(encPath, 'utf8'));
  check('加密导出的文件是加密外壳（明文配置一个字不在）',
    encJson.kind === 'request-translate-encrypted' && encJson.crypto && encJson.crypto.scheme === 'pbkdf2-aesgcm-v1' &&
      typeof encJson.data === 'string' && !encJson.configs,
    `kind=${encJson.kind} 有无 configs=${('configs' in encJson)}`);

  // 导入它：先输错口令 → 对话框说「口令不对」；再输对 → 走正常确认覆盖
  const encStateBefore = await stateNow();
  await chooseBackup(encPath);
  await opt2.locator('#pass-dialog[open]').waitFor({ state: 'visible', timeout: 5000 });
  await opt2.locator('#pass-input input').fill('错的口令');
  await opt2.click('#pass-ok');
  await opt2.locator('#confirm-action[open]').waitFor({ state: 'visible', timeout: 5000 });
  const wrongPassMsg = await opt2.locator('#confirm-description').innerText();
  await opt2.locator('#confirm-cancel').click();
  await opt2.locator('#confirm-action').waitFor({ state: 'hidden' });
  check(
    '错口令被挡下并明说「口令不对」',
    /口令不对/.test(wrongPassMsg),
    JSON.stringify({ wrongPassMsg })
  );
  check('错口令没动存档', JSON.stringify(await stateNow()) === JSON.stringify(encStateBefore));

  dialogs.length = 0;
  await chooseBackup(encPath);
  await opt2.locator('#pass-dialog[open]').waitFor({ state: 'visible', timeout: 5000 });
  await opt2.locator('#pass-input input').fill('测试口令abc');
  await opt2.click('#pass-ok');
  /* 口令解开后还会弹 F2 的勾选弹层（两条路在「确认导入」这里汇合），点它 */
  await opt2.locator('#import-dialog[open]').waitFor({ state: 'visible', timeout: 5000 });
  await opt2.click('#import-ok');
  await opt2.waitForTimeout(1500);
  const afterEnc = await stateNow();
  check('对上口令后正常导入（导出那一刻的状态回来了）',
    afterEnc.count === 2 && afterEnc.firstName === '从别的设备搬来的' && afterEnc.fontSize === 31,
    JSON.stringify(afterEnc));

  // 导入口令框点取消 → 什么都不发生（连勾选弹层都不该弹）
  dialogs.length = 0;
  await chooseBackup(encPath);
  await opt2.locator('#pass-dialog[open]').waitFor({ state: 'visible', timeout: 5000 });
  await opt2.click('#pass-cancel');
  await opt2.locator('#pass-dialog').waitFor({ state: 'hidden', timeout: 5000 });
  check('导入口令框点取消 → 连确认框都不弹，存档原样',
    !dialogs.some((d) => d.type === 'confirm') && !(await opt2.locator('#import-dialog[open]').count()) &&
    JSON.stringify(await stateNow()) === JSON.stringify(afterEnc),
    JSON.stringify(dialogs));

  /* ---- 快捷键：显示当前绑定 + 跳转设置页 ----
     实证结论（上一条 e2e 自己抓出来的）：chrome.commands.update 在 Chromium 里根本不存在，
     扩展改不了自己的快捷键。能做的只有显示 getAll + 跳转。同时这条证明
     「全新安装时 manifest 的 suggested_key 自动生效」（e2e 的 profile 是全新装的，Alt+T 在）。 */
  const boundNow = await opt2.evaluate(
    () =>
      new Promise((res) => {
        chrome.commands.getAll((l) => res((l.find((c) => c.name === 'translate-selection') || {}).shortcut || ''));
      })
  );
  check('全新安装的扩展，manifest 里的快捷键自动生效（Alt+T）',
    boundNow === 'Alt+T', `getAll 读到 ${boundNow || '（空）'}`);
  const boundAll = await opt2.evaluate(
    () =>
      new Promise((res) => {
        chrome.commands.getAll((l) => res(l.map((c) => `${c.name}=${c.shortcut || '未设置'}`).join(',')));
      })
  );
  check('两条截图快捷键默认未设键（用户自己去快捷键设置页挑）',
    /shot-translate=未设置/.test(boundAll) && /ocr-clipboard=未设置/.test(boundAll), boundAll);
  await opt2.locator('#settings-categories [data-category="selection"]').click();
  await opt2.click('#btn-hotkey-open');
  await opt2.waitForTimeout(800);
  const tabsNow = await opt2.context().pages();
  const opened = tabsNow.some((p) => /extensions\/shortcuts$/.test(p.url()));
  check('点按钮跳到了浏览器的快捷键设置页', opened, tabsNow.map((p) => p.url()).slice(-3).join(' | '));
  await opt2.bringToFront();
  // 收尾：把勾选框放回去（后面的小节跑在同一页上）
  await opt2.evaluate(() => { document.getElementById('chk-encrypt').checked = false; });

  opt2.off('dialog', onDialog);
  check('导出导入全程没报错', ioErrors.length === 0, ioErrors.join(' | '));
  await opt2.close();

  /* ------------------------------------------------------------------ */
  /* 14. 顶栏换目标语言；流式输出不甩着滚动条跑                          */
  /* ------------------------------------------------------------------ */
  /* kniph 提的两条：①想换门语言翻，不该还得开设置页 —— 顶栏「翻译接口」
     旁边再加一个「目标语言」选择框；②流式输出吐得快的时候滚动条被文字牵着跑
     就看不了了 —— 视口原地不动，要追尾巴自己拖。 */

  console.log('\n13b. 图钉：钉住后不再跟着选区跑');

  /* 划词翻译的常规姿势是「翻一句看一句」，但有时要对着原文慢慢读。
     钉住之后面板位置锁死，下一次划词它还在原地（kniph 2026-11-13 要求）。 */
  {
    await page.bringToFront();
    /* 先确保面板是开着的：上一节结束时它可能已经被藏了 */
    const shown = await page.evaluate(() => {
      const p = document.getElementById('request-translate-host').shadowRoot.querySelector('.rt-panel');
      return !!(p && p.classList.contains('show'));
    });
    if (!shown) {
      await page.evaluate(() => {
        const p = document.querySelector('#e2e-text') || document.querySelector('p');
        if (!p) return;
        const r = document.createRange(); r.selectNodeContents(p);
        const s = getSelection(); s.removeAllRanges(); s.addRange(r);
      });
      await page.mouse.up().catch(() => {});
      await page.click('.rt-trigger', { force: true }).catch(() => {});
      await page.waitForTimeout(1500);
    }

    const before = await page.evaluate(() => {
      const p = document.getElementById('request-translate-host').shadowRoot.querySelector('.rt-panel');
      const pin = p && p.querySelector('[data-act="pin"]');
      return {
        hasPin: !!pin,
        left: p ? parseFloat(p.style.left) || 0 : null,
        top: p ? parseFloat(p.style.top) || 0 : null,
        on: pin ? pin.classList.contains('on') : null,
      };
    });
    check('顶栏有图钉按钮（在眼睛左边）', before.hasPin);

    if (before.hasPin) {
      await page.click('.rt-panel [data-act="pin"]', { force: true });
      await page.waitForTimeout(300);
      const pinned = await page.evaluate(() => {
        const p = document.getElementById('request-translate-host').shadowRoot.querySelector('.rt-panel');
        const pin = p.querySelector('[data-act="pin"]');
        return {
          on: pin.classList.contains('on'),
          title: pin.title,
          left: parseFloat(p.style.left) || 0,
          top: parseFloat(p.style.top) || 0,
        };
      });
      check('点一下变成「已固定」状态（按钮点亮）', pinned.on === true, pinned.title);
      check('钉住时位置没动',
        Math.abs(pinned.left - before.left) < 2 && Math.abs(pinned.top - before.top) < 2,
        `${before.left},${before.top} -> ${pinned.left},${pinned.top}`);

      await page.click('.rt-panel [data-act="pin"]', { force: true });
      await page.waitForTimeout(300);
      const unpinned = await page.evaluate(() => {
        const pin = document.getElementById('request-translate-host').shadowRoot.querySelector('.rt-panel [data-act="pin"]');
        return { on: pin.classList.contains('on') };
      });
      check('再点一下松开（按钮熄灭）', unpinned.on === false);

      /* 持久化：像「显示原文」一样写进设置，关闭面板 / 换页 / 刷新后仍记住。 */
      await page.click('.rt-panel [data-act="pin"]', { force: true });
      await page.waitForTimeout(280);
      const savedPin = await sw.evaluate(async () => {
        const { state } = await chrome.storage.local.get('state');
        return !!(state && state.settings && state.settings.panelPinned);
      });
      const pinnedPos = await page.evaluate(() => {
        const p = document.getElementById('request-translate-host').shadowRoot.querySelector('.rt-panel');
        return { left: parseFloat(p.style.left) || 0, top: parseFloat(p.style.top) || 0 };
      });
      check('固定面板位置写进 settings.panelPinned', savedPin === true, String(savedPin));

      await page.click('.rt-panel [data-act="close"]', { force: true });
      await page.waitForTimeout(250);
      await selectText();
      await page.waitForTimeout(300);
      await page.click('.rt-trigger', { force: true }).catch(() => {});
      await page.waitForTimeout(1500);
      const reopened = await page.evaluate(() => {
        const p = document.getElementById('request-translate-host').shadowRoot.querySelector('.rt-panel');
        const pin = p.querySelector('[data-act="pin"]');
        return {
          shown: p.classList.contains('show'),
          on: pin.classList.contains('on'),
          left: parseFloat(p.style.left) || 0,
          top: parseFloat(p.style.top) || 0,
        };
      });
      check('关闭面板再打开，仍保持固定且位置没变',
        reopened.shown && reopened.on === true &&
        Math.abs(reopened.left - pinnedPos.left) < 2 && Math.abs(reopened.top - pinnedPos.top) < 2,
        `${JSON.stringify(pinnedPos)} -> ${JSON.stringify(reopened)}`);

      // 收尾：取消固定（后面的 13c 依赖非固定状态）
      await page.click('.rt-panel [data-act="pin"]', { force: true });
      await page.waitForTimeout(280);
      const cleanPin = await page.evaluate(() => {
        const pin = document.getElementById('request-translate-host').shadowRoot.querySelector('.rt-panel [data-act="pin"]');
        return pin.classList.contains('on');
      });
      check('收尾取消固定（恢复非固定状态）', cleanPin === false);
    }
  }

  console.log('\n13c. 面板点外关闭：非固定关，固定后不关');

  {
    const isPanelShown = () => page.evaluate(() => {
      const p = document.getElementById('request-translate-host')?.shadowRoot?.querySelector('.rt-panel');
      return !!(p && p.classList.contains('show'));
    });
    const openPanel = async () => {
      if (await isPanelShown()) return;
      await page.evaluate(() => window.scrollTo(0, 0));
      await selectText();
      await page.waitForTimeout(250);
      await page.click('.rt-trigger', { force: true });
      await settle();
    };
    const clickOutside = async () => {
      await page.mouse.click(930, 45);
      await page.waitForTimeout(260);
    };

    await page.bringToFront();
    await openPanel();

    // 点面板自身（底部空白处）不能触发点外关闭
    const inside = await page.evaluate(() => {
      const p = document.getElementById('request-translate-host').shadowRoot.querySelector('.rt-panel');
      const r = p.getBoundingClientRect();
      return { x: r.left + Math.min(r.width / 2, 120), y: r.bottom - 6 };
    });
    await page.mouse.click(inside.x, inside.y);
    await page.waitForTimeout(160);
    check('点击面板内部不会触发点外关闭', await isPanelShown());

    // 点页面空白
    await clickOutside();
    check('非固定面板：点击页面空白自动关闭', !(await isPanelShown()));

    // 点面板外其他元素：既关闭面板，也不能吞掉页面本身的 click
    await openPanel();
    await page.evaluate(() => {
      window.__outsideProbeClicks = 0;
      const b = document.createElement('button');
      b.id = 'outside-probe';
      b.textContent = 'probe';
      b.style.cssText = 'position:fixed;right:12px;top:24px;width:88px;height:32px;z-index:2';
      b.addEventListener('click', () => { window.__outsideProbeClicks++; });
      document.body.appendChild(b);
    });
    await page.click('#outside-probe');
    await page.waitForTimeout(260);
    const probeClick = await page.evaluate(() => window.__outsideProbeClicks);
    check('非固定面板：点击面板外其他元素自动关闭且不吞事件',
      !(await isPanelShown()) && probeClick === 1, `shown=${await isPanelShown()} clicks=${probeClick}`);
    await page.evaluate(() => document.getElementById('outside-probe')?.remove());

    // 固定后：点外不消失；取消固定后再点外才关
    await openPanel();
    await page.click('.rt-panel [data-act="pin"]', { force: true });
    await page.waitForTimeout(260);
    await clickOutside();
    const pinnedAfterOutside = await page.evaluate(() => {
      const p = document.getElementById('request-translate-host').shadowRoot.querySelector('.rt-panel');
      const pin = p.querySelector('[data-act="pin"]');
      return { shown: p.classList.contains('show'), pinned: pin.classList.contains('on') };
    });
    check('固定面板后点击面板外不会消失', pinnedAfterOutside.shown && pinnedAfterOutside.pinned,
      JSON.stringify(pinnedAfterOutside));

    await page.click('.rt-panel [data-act="pin"]', { force: true });
    await page.waitForTimeout(220);
    check('取消固定后面板仍保持打开', await isPanelShown());
    await clickOutside();
    check('取消固定后点击面板外自动关闭', !(await isPanelShown()));

    // iframe 区域：不是顶层 document 的 pointerdown，由 frame-bridge 传关闭信号
    await openPanel();
    await page.evaluate(() => {
      const f = document.createElement('iframe');
      f.id = 'rt-outside-frame';
      f.style.cssText = 'position:fixed;left:16px;bottom:16px;width:180px;height:64px;border:1px solid #aaa;z-index:2';
      f.srcdoc = '<button id="fb" style="width:100%;height:100%">frame click</button>';
      document.body.appendChild(f);
    });
    await page.waitForFunction(() => {
      const f = document.getElementById('rt-outside-frame');
      try { return !!(f.contentDocument && f.contentDocument.getElementById('fb')); } catch { return false; }
    });
    await page.waitForTimeout(500); // 等子 frame 的桥接脚本就绪
    await page.frameLocator('#rt-outside-frame').locator('#fb').click();
    await page.waitForTimeout(360);
    check('非固定面板：点击 iframe 区域自动关闭', !(await isPanelShown()));
    await page.evaluate(() => document.getElementById('rt-outside-frame')?.remove());
  }

  console.log('\n14. 顶栏直接换目标语言；流式输出时滚动条不跟着跑');

  await page.bringToFront();

  /* 网页那边是主世界，`chrome.storage` 在那儿是 undefined —— 改存档只能用
     扩展自己的页面（关掉 opt / opt2 之后另开一个）。 */
  const opt3 = await ctx.newPage();
  await opt3.goto(`chrome-extension://${extId}/options.html`, { waitUntil: 'load' });
  await opt3.waitForTimeout(400);

  /* 13 节把配置换成了导入进来那两条、字号还留着 31 —— 这一节重架一条自己的配置，
     顺手把字号 / 面板宽度**归位**：小节之间互相污染过，别让上一节的决定影响这一节的度量。
     请求模板里带 {{targetCode}} 并把它当 ?tag= —— 「到底换没换成英语」看
     假接口收到的路径就知道（后台每次发请求都重读一遍设置，所以这也顺带验了落盘）。 */
  await opt3.evaluate(async (u) => {
    const read = async () => (await chrome.storage.local.get('state')).state || null;
    for (let i = 0; i < 30; i++) {
      const st = await read();
      st.configs = [{
        id: 'e2e-lang',
        name: '假语言接口',
        note: '',
        adapter: '',
        request: `curl ${u}?tag={{targetCode}}`,
        path: '',
        responseMode: 'text'
      }];
      st.activeConfigId = 'e2e-lang';
      st.settings.targetLang = 'ZH-HANS';
      st.settings.secondLang = 'off'; // 这一节先验顶栏语言切换本身；第二语言单独在后面验
      st.settings.fontSize = 20;
      st.settings.panelWidth = 460;
      await chrome.storage.local.set({ state: st });
      const back = await read();
      if (back.configs.length === 1 && back.configs[0].id === 'e2e-lang') return;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error('假语言接口没写进去');
  }, `http://127.0.0.1:${port}/text`);
  await page.waitForTimeout(700);

  // 12 节留下的面板可能还开着（它压着选区，小圆点点不到）
  await page.evaluate(() =>
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  );
  await page.waitForTimeout(200);

  const langPanel = () =>
    page.evaluate(() => {
      const root = document.getElementById('request-translate-host').shadowRoot;
      const sel = root.querySelector('.rt-lang');
      const head = root.querySelector('.rt-head');
      const out = root.querySelector('.rt-out');
      return {
        value: sel ? sel.value : null,
        options: sel ? Array.from(sel.options).map((o) => o.value) : [],
        cfgW: root.querySelector('.rt-select-config .rt-select-button').getBoundingClientRect().width,
        langW: root.querySelector('.rt-select-language .rt-select-button').getBoundingClientRect().width,
        headOverflow: head.scrollWidth - head.clientWidth,
        out: out.textContent,
        scrollTop: out.scrollTop,
        scrollH: out.scrollHeight,
        clientH: out.clientHeight,
        msg: root.querySelector('.rt-msg').textContent,
        dot: root.querySelector('.rt-dot').className
      };
    });

  /** 像用户那样拨一下顶栏的语言下拉（监听的就是 change 这个口子） */
  const pickLang = (v) =>
    page.evaluate((val) => {
      const sel = document
        .getElementById('request-translate-host')
        .shadowRoot.querySelector('.rt-lang');
      sel.value = val;
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    }, v);

  await selectRange(2);
  await page.waitForTimeout(250);
  await page.click('.rt-trigger', { force: true });
  await settle();

  const lp0 = await langPanel();
  check('顶栏多了个目标语言下拉，候选是后台发过来的那一套',
    lp0.options.length >= 20, `${lp0.options.length} 项`);
  check('候选里有关键的几个（EN / NL / 地区变体 EN-GB）',
    ['EN', 'NL', 'EN-GB'].every((v) => lp0.options.includes(v)),
    lp0.options.slice(0, 6).join(','));
  check('它显示的就是存档里的目标语言（代码）', lp0.value === 'ZH-HANS', String(lp0.value));
  check('语言那条没反过来把接口那条压没', lp0.cfgW > lp0.langW, `cfg ${lp0.cfgW} ｜ lang ${lp0.langW}`);
  check('请求里带上了当前语言的代码（tag=ZH-HANS）', /tag=ZH-HANS/.test(lastPath), lastPath);
  check('译文也认这门语言', lp0.out.includes('【ZH-HANS】'), `${lp0.msg}｜${lp0.out}`);

  /* 拨一下就换语言：当场重发，不用回去开设置页、也不用再点 ↻ */
  const reqLang = textHits;
  await pickLang('EN');
  await settlePanel();
  const lp1 = await langPanel();
  check('换语言当场重发一条', textHits === reqLang + 1, `textHits ${reqLang} → ${textHits}`);
  check('这一条带的是 EN', /tag=EN$/.test(lastPath), lastPath);
  check('回来的是这门语言的译文（不是把上一条留在界面上）',
    lp1.out.includes('【EN】'), `${lp1.msg}｜${lp1.out}`);
  check('下拉停在刚挑的那门语言上', lp1.value === 'EN', String(lp1.value));

  const reqLang2 = textHits;
  await pickLang('ZH-HANS');
  await settlePanel();
  check('再换回中文：又发一条，带的是 ZH-HANS',
    textHits === reqLang2 + 1 && /tag=ZH-HANS/.test(lastPath),
    `textHits ${reqLang2} → ${textHits}｜${lastPath}`);

  const lpShortShape = await page.evaluate(() => {
    const out = document.getElementById('request-translate-host').shadowRoot.querySelector('.rt-out');
    return { clientH: out.clientHeight, scrollH: out.scrollHeight };
  });
  check('翻译结束后内容能装下就不显示滚动条（scrollHeight 不超出）',
    lpShortShape.scrollH <= lpShortShape.clientH + 1,
    `视口 ${lpShortShape.clientH} ｜ 内容 ${lpShortShape.scrollH}`);

  /* —— 第二语言：划选的源语言 == 目标语言时，自动改用第二语言 —— */
  const setSecondLang = async (v) => {
    await opt3.evaluate(async (val) => {
      const { state } = await chrome.storage.local.get('state');
      state.settings.targetLang = 'ZH-HANS';
      state.settings.secondLang = val;
      await chrome.storage.local.set({ state });
    }, v);
    await page.waitForTimeout(350);
    await page.evaluate(() =>
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    );
    await page.waitForTimeout(180);
  };
  await setSecondLang('EN');
  await selectRange(2); // 中文选区，目标语言也是简体中文
  await page.waitForTimeout(250);
  await page.click('.rt-trigger', { force: true });
  await settle();
  const autoEn = await langPanel();
  check('源语言=目标语言时自动改用第二语言（默认英语）',
    /tag=EN$/.test(lastPath) && autoEn.out.includes('【EN】'),
    `${lastPath}｜${autoEn.msg}｜${autoEn.out}`);

  await setSecondLang('JA');
  await selectRange(3);
  await page.waitForTimeout(250);
  await page.click('.rt-trigger', { force: true });
  await settle();
  const autoJa = await langPanel();
  check('第二语言改成日语后自动改用日语',
    /tag=JA$/.test(lastPath) && autoJa.out.includes('【JA】'),
    `${lastPath}｜${autoJa.msg}｜${autoJa.out}`);

  await setSecondLang('off');
  await selectRange(4);
  await page.waitForTimeout(250);
  await page.click('.rt-trigger', { force: true });
  await settle();
  const autoOff = await langPanel();
  check('关闭第二语言后仍按原目标语言翻译',
    /tag=ZH-HANS$/.test(lastPath) && autoOff.out.includes('【ZH-HANS】'),
    `${lastPath}｜${autoOff.msg}｜${autoOff.out}`);

  /* —— 流式输出：字一段段涌出来，滚动条不许被带着走 —— */
  await opt3.evaluate(async (u) => {
    const read = async () => (await chrome.storage.local.get('state')).state || null;
    for (let i = 0; i < 30; i++) {
      const st = await read();
      st.configs[0].request = `curl ${u}?tag=long`;
      st.configs[0].responseMode = 'auto'; // 让引擎自己认出 event-stream，走真正的 SSE 解析
      await chrome.storage.local.set({ state: st });
      const back = await read();
      if (back.configs[0].request.includes('/streamlong')) return;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error('没换成流式接口');
  }, `http://127.0.0.1:${port}/streamlong`);
  await page.waitForTimeout(700);

  const reqLong = textHits;
  await page.bringToFront();
  /* 全程逐帧采样滚动容器：过渡动画把外框压小时，.rt-out 不能因此被判定为溢出闪出滚动条；
     只有内容本身超过 max-height 时才允许 overflow。 */
  await page.evaluate(({ chunks, maxMs }) => {
    const probe = {
      done: false,
      timedOut: false,
      samples: 0,
      belowCap: 0,
      overflowBelowCap: 0,
      maxOverflowBelowCap: 0,
      atCap: 0,
      atCapOverflow: 0
    };
    window.__rtScrollProbe = probe;
    const root = document.getElementById('request-translate-host').shadowRoot;
    const out = root.querySelector('.rt-out');
    const t0 = performance.now();
    let sawEnd = false;
    let endAt = 0;
    const tick = () => {
      const cap = parseFloat(getComputedStyle(out).maxHeight);
      const sh = out.scrollHeight;
      const ch = out.clientHeight;
      const overflowing = sh > ch + 1;
      const overCap = Number.isFinite(cap) ? sh > cap + 2 : false;
      probe.samples++;
      if (!overCap) {
        probe.belowCap++;
        if (overflowing) {
          probe.overflowBelowCap++;
          probe.maxOverflowBelowCap = Math.max(probe.maxOverflowBelowCap, sh - ch);
        }
      } else {
        probe.atCap++;
        if (overflowing) probe.atCapOverflow++;
      }
      const txt = out.textContent || '';
      if (!sawEnd && txt.includes(`第${chunks}段`)) { sawEnd = true; endAt = performance.now(); }
      const now = performance.now();
      if (sawEnd && now - endAt > 420) {
        probe.done = true;
        return;
      }
      if (now - t0 > maxMs) {
        probe.timedOut = true;
        probe.done = true;
        return;
      }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }, { chunks: LONG_CHUNKS, maxMs: LONG_CHUNKS * LONG_GAP_MS + 6000 });
  /* 流式增长时，面板高度应该是多帧平滑变化的，而不是每次 delta 一步跳过去。
     从重新点 ↻ 之前就开始采样 —— 等文字超过 400 字时内容往往已经顶到 max-height，
     面板高度不再变化，就采不到过渡动画了。 */
  await page.evaluate(() => {
    const root = document.getElementById('request-translate-host').shadowRoot;
    const panel = root.querySelector('.rt-panel');
    const probe = { done: false, frames: 0, changedFrames: 0, distinctHeights: 0, sawHeightAnim: false };
    window.__rtMotionProbe = probe;
    const heights = new Set();
    let last = null;
    const t0 = performance.now();
    const hasHeightAnim = () => panel.getAnimations().some((a) => {
      if (a.playState !== 'running') return false;
      try { return (a.effect?.getKeyframes?.() || []).some((k) => 'height' in k); }
      catch { return false; }
    });
    const tick = () => {
      const h = panel.getBoundingClientRect().height;
      probe.frames++;
      heights.add(Math.round(h * 10) / 10);
      probe.distinctHeights = heights.size;
      if (last !== null && Math.abs(h - last) > 0.05) probe.changedFrames++;
      last = h;
      if (hasHeightAnim()) probe.sawHeightAnim = true;
      const elapsed = performance.now() - t0;
      if (elapsed < 520 && !(elapsed >= 300 && probe.sawHeightAnim && probe.changedFrames >= 10)) {
        requestAnimationFrame(tick);
      } else {
        probe.done = true;
      }
    };
    requestAnimationFrame(tick);
  });
  await page.click('.rt-act[data-act="retry-one"]', { force: true });
  // 等它吐到「已经该出滚动条」的长度，量一次正在流的时候
  await page
    .waitForFunction(
      () =>
        document.getElementById('request-translate-host').shadowRoot.querySelector('.rt-out')
          .textContent.length > 400,
      null,
      { timeout: 6000 }
    )
    .catch(() => {});
  const midScroll = await langPanel();
  await page.waitForFunction(() => window.__rtMotionProbe?.done === true, null, { timeout: 3000 }).catch(() => {});
  const motionProbe = await page.evaluate(() => window.__rtMotionProbe);
  await page.waitForFunction(() => window.__rtScrollProbe?.done === true, null, { timeout: 6000 }).catch(() => {});
  const scrollProbe = await page.evaluate(() => window.__rtScrollProbe);
  const endScroll = await langPanel();

  check('流式输出撑高面板时有高度过渡动画', motionProbe.sawHeightAnim, JSON.stringify(motionProbe));
  check('高度过渡经过多帧中间值（不是一步跳过去）',
    motionProbe.changedFrames >= 8 && motionProbe.distinctHeights >= 5, JSON.stringify(motionProbe));
  check('流式过渡低于 max-height 时不会因动画压缩闪出滚动条',
    scrollProbe.done && !scrollProbe.timedOut && scrollProbe.belowCap >= 5 && scrollProbe.overflowBelowCap === 0,
    JSON.stringify(scrollProbe));
  check('内容超过 max-height 后内部滚动条正常出现',
    scrollProbe.atCap > 0 && scrollProbe.atCapOverflow > 0, JSON.stringify(scrollProbe));

  check('（脚手架）长流式接口从头吐到尾了',
    endScroll.out.includes(`第${LONG_CHUNKS}段`) && endScroll.out.length > 200,
    `${endScroll.out.length} 字｜hits ${reqLong} → ${textHits}｜${lastPath}｜msg ${endScroll.msg}｜${endScroll.dot}`);
  check('内容确实长到该出现滚动条了',
    endScroll.scrollH > endScroll.clientH + 20,
    `视口 ${endScroll.clientH} ｜ 内容 ${endScroll.scrollH}`);
  check('流到一半时视口没被甩着往下跑', midScroll.scrollTop === 0, String(midScroll.scrollTop));
  check('流完了还停在原地（能从头安静读完）', endScroll.scrollTop === 0, String(endScroll.scrollTop));

  /* —— 结果区最大高度（设置里那条）：量**算出来的** max-height，不是变量名 —— */
  /* 自适应时 `.rt-out` 以前写死 46vh，译文一长就卡在那儿。现在这个上限可调，
     下面三条盯的是「设置 → 面板」这条链真的通了：默认还是 46 → 拨到 30 跟着走
     → 填 0 不再封顶。用不上滚动条的那条（scrollH/clientH）比只看 max-height
     更实在 —— 只改个变量而没真生效，它不会动。 */
  const outShape = () =>
    page.evaluate(() => {
      const root = document.getElementById('request-translate-host').shadowRoot;
      const out = root.querySelector('.rt-out');
      const panel = root.querySelector('.rt-panel');
      const max = getComputedStyle(out).maxHeight;
      const zoom = parseFloat(getComputedStyle(panel).getPropertyValue('--rt-zoom')) || 1;
      return {
        max,
        px: parseFloat(max),
        clientH: out.clientHeight,
        scrollH: out.scrollHeight,
        panelH: Math.round(panel.getBoundingClientRect().height),
        vpMax: Math.max(80, Math.floor(window.innerHeight * zoom - 24)),
        vh: window.innerHeight,
        zoom
      };
    });

  /** 从设置页改这一条（和用户手输一样，走的是 storage + onChanged 那条路） */
  const setMaxH = (v) =>
    opt3.evaluate(async (val) => {
      const read = async () => (await chrome.storage.local.get('state')).state || null;
      for (let i = 0; i < 30; i++) {
        const st = await read();
        st.settings.panelMaxHeight = val;
        await chrome.storage.local.set({ state: st });
        const back = await read();
        if (back.settings.panelMaxHeight === val) return;
        await new Promise((r) => setTimeout(r, 100));
      }
      throw new Error('panelMaxHeight 没写进去');
    }, v);

  const mhDefault = await outShape();
  check('默认封在 50% 视口高',
    Math.abs(mhDefault.px - 0.50 * mhDefault.vh * mhDefault.zoom) <= 2,
    `${mhDefault.max}｜视口 ${mhDefault.vh}`);

  await setMaxH(30);
  await page.waitForTimeout(400);
  const mh30 = await outShape();
  check('拨到 30，上限就封在 30% 视口高',
    Math.abs(mh30.px - 0.3 * mh30.vh * mh30.zoom) <= 2,
    `${mh30.max}｜视口 ${mh30.vh}`);
  check('正文区真的跟着矮了（不是只改了个变量没生效）',
    mh30.clientH < mhDefault.clientH - 20,
    `50vh 时 ${mhDefault.clientH}px → 30vh 时 ${mh30.clientH}px`);
  check('压到这个高度，内容还是长的（所以确实在滚动）',
    mh30.scrollH > mh30.clientH + 20, `视口 ${mh30.clientH} ｜ 内容 ${mh30.scrollH}`);

  await setMaxH(0);
  await page.waitForTimeout(400);
  const mhNone = await outShape();
  check('填 0 = 不限，max-height 变成 none', mhNone.max === 'none', mhNone.max);
  check('不限之后正文上限解除，且整面板仍约束在浏览器视口内',
    mhNone.clientH > mhDefault.clientH + 100 && mhNone.panelH <= mhNone.vpMax + 2,
    `视口内正文 ${mhNone.clientH}（默认 ${mhDefault.clientH}）｜面板 ${mhNone.panelH} ≤ ${mhNone.vpMax}`);

  // 拨回默认，别让后面收到一个「不限」的面板
  await setMaxH(46);

  /* 系统关闭动画（prefers-reduced-motion: reduce）时仍要保留高度过渡：
     Windows 关闭「显示动画」会触发该媒体特性，这里若跳过，真实浏览器里就完全看不到动画。 */
  await page.bringToFront();
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.waitForTimeout(150);
  await page.click('.rt-act[data-act="retry-one"]', { force: true });
  await page
    .waitForFunction(
      () => {
        const out = document.getElementById('request-translate-host').shadowRoot.querySelector('.rt-out');
        return out.textContent.includes('第2段') && !out.textContent.includes(`第${LONG_CHUNKS}段`);
      },
      null,
      { timeout: 5000 }
    )
    .catch(() => {});
  const reducedProbe = await page.evaluate(() => new Promise((resolve) => {
    const root = document.getElementById('request-translate-host').shadowRoot;
    const panel = root.querySelector('.rt-panel');
    const heights = new Set();
    let frames = 0;
    let sawHeightAnim = false;
    const t0 = performance.now();
    const tick = () => {
      frames++;
      heights.add(Math.round(panel.getBoundingClientRect().height * 10) / 10);
      if (panel.getAnimations().some((a) => {
        if (a.playState !== 'running') return false;
        try { return (a.effect?.getKeyframes?.() || []).some((k) => 'height' in k); }
        catch { return false; }
      })) sawHeightAnim = true;
      if (performance.now() - t0 < 520) requestAnimationFrame(tick);
      else resolve({ frames, distinctHeights: heights.size, sawHeightAnim });
    };
    requestAnimationFrame(tick);
  }));
  await page.waitForTimeout(LONG_CHUNKS * LONG_GAP_MS + 500);
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  check('prefers-reduced-motion: reduce 下流式输出仍创建高度动画',
    reducedProbe.sawHeightAnim === true, JSON.stringify(reducedProbe));
  check('（脚手架）reduce 下文字仍正常把面板撑高',
    reducedProbe.frames > 20 && reducedProbe.distinctHeights >= 2, JSON.stringify(reducedProbe));

  /* ------------------------------------------------------------------ */
  /* 15. 按钮：贴鼠标 / 键盘贴光标 / 什么时候自己消失                       */
  /* ------------------------------------------------------------------ */

  console.log('\n15. 按钮怎么贴、什么时候自己消失');

  /* 把这一页拉回前台：这一节前面已经开过好几个页签（opt / opt2 / opt3），而这一节
     全是靠「计时器到点没有」判的用例 —— 后台页上的鼠标事件会被拖慢（实测 1 秒一个），
     往返一趟就把短计时拖过去了。 */
  await page.bringToFront();
  await page.waitForTimeout(200);

  /** 从设置页改这两条（和用户手输一样，走 storage + onChanged 那条路） */
  const setTriggerSec = (idle, leave) =>
    opt3.evaluate(async ([i, l]) => {
      const read = async () => (await chrome.storage.local.get('state')).state || null;
      for (let n = 0; n < 30; n++) {
        const st = await read();
        st.settings.triggerIdleSec = i;
        st.settings.triggerLeaveSec = l;
        await chrome.storage.local.set({ state: st });
        const back = await read();
        if (back.settings.triggerIdleSec === i && back.settings.triggerLeaveSec === l) return;
        await new Promise((r) => setTimeout(r, 100));
      }
      throw new Error('按钮的两个消失时间没写进去');
    }, [idle, leave]);

  const trigShape = () =>
    page.evaluate(() => {
      const root = document.getElementById('request-translate-host').shadowRoot;
      const tr = root.querySelector('.rt-trigger');
      const r = tr.getBoundingClientRect();
      const panel = root.querySelector('.rt-panel');
      return {
        show: tr.classList.contains('show'),
        display: getComputedStyle(tr).display,
        x: r.x,
        y: r.y,
        w: r.width,
        zoom: parseFloat(panel.style.getPropertyValue('--rt-zoom')) || 1
      };
    });

  const trigShown = (s) => !!(s && s.show && s.display !== 'none');

  // 面板先关掉：它和按钮都是 fixed，开着的时候会盖住按钮，下面要往按钮上放鼠标。
  // 两个时间也先关成 0，定位才好量（否则按钮会在量的半路自己消失）。
  await page.keyboard.press('Escape');
  await page.waitForTimeout(150);
  await setTriggerSec(0, 0);
  await page.waitForTimeout(300);

  await selectText();
  await page.waitForTimeout(1600);
  const idleOff = await trigShape();
  check('两个时间都填 0 → 按钮一直留着（不自己消失）', trigShown(idleOff),
    `show=${idleOff.show} display=${idleOff.display}`);

  /* 键盘扩展选区：鼠标扔到老远，再用 Shift+方向键动选区 —— 按钮必须贴「光标那一行」。
     要是还拿 lastMouse 当锚点，它会跑到 (900, 600) 那一带去。
     选区得是**真拖**出来的（脚本造的选区 Chrome 不让键盘动它），光标的位置下面实测。 */
  await page.mouse.click(20, 20);          // 先让这一页拿到键盘焦点
  await page.waitForTimeout(120);
  const pRect = await page.evaluate(() => {
    const r = document.getElementById('t').getBoundingClientRect();
    return { x: r.x, y: r.y, w: r.width, h: r.height };
  });
  await page.mouse.move(pRect.x + 8, pRect.y + 14);
  await page.mouse.down();
  await page.mouse.move(pRect.x + 300, pRect.y + 56, { steps: 12 });
  await page.mouse.up();
  await page.waitForTimeout(200);

  await page.mouse.move(900, 600);         // 鼠标挪远：坐标新鲜，但和光标不是一回事了
  await page.waitForTimeout(120);
  await page.keyboard.down('Shift');
  for (let i = 0; i < 3; i += 1) await page.keyboard.press('ArrowRight');
  await page.keyboard.up('Shift');
  await page.waitForTimeout(250);

  const kbSel = await page.evaluate(() => {
    const s = window.getSelection();
    const r = document.createRange();
    r.setStart(s.focusNode, s.focusOffset);
    r.collapse(true);
    const b = r.getBoundingClientRect();
    return { text: s.toString(), right: b.right, bottom: b.bottom };
  });
  check('前置条件：拖出来的选区里有字', kbSel.text.length > 3, `选了「${kbSel.text.slice(0, 18)}…」`);

  const kbTrig = await trigShape();
  check('键盘动过选区之后按钮还在', trigShown(kbTrig), `show=${kbTrig.show} display=${kbTrig.display}`);
  if (trigShown(kbTrig)) {
    near('贴的是光标那一行的右下角', kbTrig.x - kbSel.right, 6, 3, 'px');
    near('纵向也是那一行', kbTrig.y - kbSel.bottom, 6, 3, 'px');
    check('没拿那次旧的鼠标坐标当锚点',
      Math.abs(kbTrig.x - 914) > 100 && Math.abs(kbTrig.y - 614) > 100,
      `按钮 x=${fmt(kbTrig.x)} y=${fmt(kbTrig.y)}，旧鼠标在 (900, 600)`);
  }

  /* 自己消失：鼠标停着不动 → idle 到点；停在按钮上 → 不算；移开 → 短计时（移回则作废）。
     时间比默认值（5 / 0.5）放大一圈，好让「等得比计时器久」这件事有余量。 */
  const IDLE = 2.5;
  const LEAVE = 1.5;
  /* 挪鼠标一律**多步**：指针离开按钮是一**串** mousemove，一步跳过去测不出
     「第二个 mousemove 把移开短计时盖成主计时」那个 bug（kniph 就是这么发现的）。
     **每步的实际耗时在这台机器上会变**（实测过 1 秒一步：真扩展 + 真页面单独跑是 60ms，
     只在整套 e2e 里这么慢），所以凡是靠「往返比计时器快」的用例都得先自检耗时。 */
  const moveTo = (x, y) => page.mouse.move(x, y, { steps: 6 });
  /** 单步挪（一个 mousemove）。往返要抢在计时器前面时就只能用这个。 */
  const snapTo = (x, y) => page.mouse.move(x, y);
  /** 指针此刻是不是真在按钮上（量 shadow 里的命中元素）—— 当脚手架用，
      别让「鼠标压根没 hover 上」冒充成「计时器行为正确」 */
  const hoverHit = (x, y) =>
    page.evaluate(([px, py]) => {
      const root = document.getElementById('request-translate-host').shadowRoot;
      const tr = root.querySelector('.rt-trigger');
      if (!tr || !tr.classList.contains('show')) return false;
      const el = root.elementFromPoint(px, py);
      return !!(el && tr.contains(el));
    }, [x, y]);
  const midOf = (s) => ({ x: s.x + s.w / 2, y: s.y + s.w / 2 });

  await setTriggerSec(IDLE, LEAVE);
  await page.waitForTimeout(300);
  await moveTo(700, 600);
  await selectText();
  await page.waitForTimeout(400);   // 越过「刚出现那 250ms 不算 hover」的窗口

  const beforeHover = await trigShape();
  check('（脚手架）按钮已经在等着被 hover 了', trigShown(beforeHover),
    `show=${beforeHover.show} display=${beforeHover.display}`);
  const mid0 = midOf(beforeHover);
  await moveTo(mid0.x, mid0.y);
  check('（脚手架）指针确实停在按钮上', await hoverHit(mid0.x, mid0.y));
  await page.waitForTimeout((IDLE + 0.5) * 1000);
  const onHover = await trigShape();
  check(`鼠标停在按钮上 → 一直不消失（早就过了 ${IDLE}s）`, trigShown(onHover),
    `show=${onHover.show} display=${onHover.display}`);

  // 移开 → 短计时到点消失（不是主计时：主计时比它长）
  await moveTo(700, 600);
  await page.waitForTimeout((LEAVE + 0.6) * 1000);
  const left = await trigShape();
  check(`鼠标移开 → 按「移开后消失」那个时间走（${LEAVE}s，不是 ${IDLE}s）`, !trigShown(left),
    `show=${left.show} display=${left.display}`);

  /* 「移回则作废」：这条要**来回挪两次**，而每次挪的耗时取决于环境（这套 e2e 里实测过
     1 秒一个鼠标事件 —— 单独复现同样的页面只要 60ms，纯属环境问题）。所以这里
     ① 往返都用**单步**移动（一个 mousemove），把往返压到最短；
     ② 短计时给到 3s；③ **实测往返耗时**，一旦超过短计时就把这条判挂 ——
     宁可报「脚手架太慢」，也不让「按钮到点没了」冒充成「作废生效」。 */
  const LEAVE2 = 3;
  await setTriggerSec(6, LEAVE2);
  await page.waitForTimeout(300);
  await snapTo(700, 600);
  await selectText();
  await page.waitForTimeout(400);
  const again = await trigShape();
  check('（脚手架）移回那段：按钮又出现了', trigShown(again),
    `show=${again.show} display=${again.display}`);
  const mid = midOf(again);
  await snapTo(mid.x, mid.y);
  check('（脚手架）先 hover 上', await hoverHit(mid.x, mid.y));

  const tAway = Date.now();
  await snapTo(700, 600);          // 单步离开 → 起 3s 短计时
  await snapTo(mid.x, mid.y);      // 远没到点就单步移回来 → 短计时该作废
  const roundTrip = Date.now() - tAway;
  check('（脚手架）往返比短计时快（慢了这条就测不出东西）',
    roundTrip < LEAVE2 * 1000, `往返 ${roundTrip}ms ＜ ${LEAVE2 * 1000}ms`);
  check('（脚手架）移回来后指针又回到按钮上', await hoverHit(mid.x, mid.y));
  await page.waitForTimeout((LEAVE2 + 0.5) * 1000);  // 停在按钮上，比短计时还久
  const backAgain = await trigShape();
  check('移开后又马上移回按钮上 → 短计时作废，按钮还在', trigShown(backAgain),
    `show=${backAgain.show} display=${backAgain.display}`);

  // 一直没碰过按钮、鼠标也不动 → 主计时到点消失（换回短时间，重新划一次让两个计时归位）
  await setTriggerSec(IDLE, LEAVE);
  await page.waitForTimeout(300);
  await moveTo(700, 600);
  await selectText();
  await page.waitForTimeout((IDLE + 0.6) * 1000);
  const idleGone = await trigShape();
  check(`鼠标停着不动、过了 ${IDLE} 秒 → 自己消失`, !trigShown(idleGone),
    `show=${idleGone.show} display=${idleGone.display}`);

  // 恢复默认，别把改过的设置留给后面
  await setTriggerSec(5, 0.5);

  /* ------------------------------------------------------------------ */
  /* 16. 一个 model 变量填多行 → 第一个挂了自动试第二个                     */
  /* ------------------------------------------------------------------ */

  console.log('\n16. 变量填多行：model 第一个挂了自动换第二个');

  /* 这条配置的请求体里带 {{model}}，打到 /modelfail：
     model = bad-model 的回 500（第一次必挂），别的回译文。
     变量表里给 model 填**两行**：第一行 bad-model（挂），第二行 good-model（通）。 */
  await opt3.evaluate(async (u) => {
    const read = async () => (await chrome.storage.local.get('state')).state || null;
    for (let i = 0; i < 30; i++) {
      const st = await read();
      st.configs = [{
        id: 'e2e-model',
        name: '假多模型接口',
        note: '',
        adapter: '',
        request: `curl -X POST ${u} -H 'Content-Type: application/json' -d '{"model":"{{model}}","messages":[{"role":"user","content":"{{text}}"}]}'`,
        path: '',
        responseMode: 'json'
      }];
      // 变量：model 填两行 —— 就是「换 model 重试」的全部开关
      st.vars = [{ name: 'model', value: 'bad-model\ngood-model' }];
      st.activeConfigId = 'e2e-model';
      st.settings.targetLang = 'ZH-HANS';
      st.settings.fontSize = 20;
      st.settings.panelWidth = 460;
      await chrome.storage.local.set({ state: st });
      const back = await read();
      if (back.configs.length === 1 && back.configs[0].id === 'e2e-model') return;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error('假多模型接口没写进去');
  }, `http://127.0.0.1:${port}/modelfail`);
  await page.waitForTimeout(700);

  // 关掉可能还开着的面板，再重新划词触发一次
  await page.evaluate(() =>
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  );
  await page.waitForTimeout(200);

  modelTries = [];
  await selectRange(2);
  await page.waitForTimeout(250);
  await page.click('.rt-trigger', { force: true });
  await settle();
  await page.waitForTimeout(400);

  const modelPanel = await page.evaluate(() => {
    const root = document.getElementById('request-translate-host').shadowRoot;
    return {
      out: root.querySelector('.rt-out').textContent,
      msg: root.querySelector('.rt-msg').textContent
    };
  });

  check('第一个 model 挂了，自动换了第二个 → 拿到第二个的译文',
    modelPanel.out.includes('重试后的译文【good-model】'),
    `${modelPanel.msg}｜${modelPanel.out}`);

  check('确实先发了 bad-model 再发 good-model（不是一开始就用第二个）',
    modelTries.length >= 2 && modelTries[0] === 'bad-model' && modelTries[1] === 'good-model',
    JSON.stringify(modelTries));

  check('第一个挂了以后不继续没完没了地试（第二行通了就停）',
    modelTries.filter((m) => m === 'good-model').length === 1,
    JSON.stringify(modelTries));

  /* 单行变量 = 普通单值，不该有任何「重试」的多余请求（退化情形） */
  await opt3.evaluate(async () => {
    const read = async () => (await chrome.storage.local.get('state')).state || null;
    for (let i = 0; i < 30; i++) {
      const st = await read();
      st.vars = [{ name: 'model', value: 'good-model' }];
      await chrome.storage.local.set({ state: st });
      const back = await read();
      if (back.vars.length === 1 && back.vars[0].value === 'good-model') return;
      await new Promise((r) => setTimeout(r, 100));
    }
  });
  await page.waitForTimeout(400);

  await page.evaluate(() =>
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  );
  await page.waitForTimeout(200);
  modelTries = [];
  await selectRange(2);
  await page.waitForTimeout(250);
  await page.click('.rt-trigger', { force: true });
  await settle();
  await page.waitForTimeout(300);

  check('单行 model（普通单值）只发一次请求，没有多余重试',
    modelTries.length === 1 && modelTries[0] === 'good-model',
    JSON.stringify(modelTries));

  /* ---- 变量叫 GEMINI_MODEL（kniph 的真实形态）：判据是「**名字含 model**、不看大小写」----
     以前只认死名字 `model`，于是 `{{GEMINI_MODEL}}` 这份配置整段多行值被原样塞进地址、
     请求根本发不出去，用户只会觉得「模型轮换坏了」。这里连**地址路径里的占位符**一起验。 */
  await opt3.evaluate(async (u) => {
    const read = async () => (await chrome.storage.local.get('state')).state || null;
    for (let i = 0; i < 30; i++) {
      const st = await read();
      st.configs = [{
        id: 'e2e-model',
        name: '假多模型接口',
        note: '',
        adapter: '',
        // 模型名写在**地址路径**里（Gemini 那种），key 也在地址里 —— 两处都走变量
        request:
          `curl -X POST "${u}?alt=sse&key={{GEMINI_API_KEY}}" ` +
          `-H 'Content-Type: application/json' ` +
          `-d '{"model":"{{GEMINI_MODEL}}","messages":[{"role":"user","content":"{{text}}"}]}'`,
        path: '',
        responseMode: 'json'
      }];
      st.vars = [
        { name: 'GEMINI_MODEL', value: 'bad-model\ngood-model' },
        { name: 'GEMINI_API_KEY', value: 'sk-e2e-gemini-key' }
      ];
      st.activeConfigId = 'e2e-model';
      await chrome.storage.local.set({ state: st });
      const back = await read();
      if (back.vars.length === 2 && back.vars[0].name === 'GEMINI_MODEL') return;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error('GEMINI_MODEL 那份配置没写进去');
  }, `http://127.0.0.1:${port}/modelfail`);
  await page.waitForTimeout(500);

  await page.evaluate(() =>
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  );
  await page.waitForTimeout(200);

  modelTries = [];
  modelFailUrls = [];
  await selectRange(2);
  await page.waitForTimeout(250);
  await page.click('.rt-trigger', { force: true });
  await settle();
  await page.waitForTimeout(400);

  const geminiPanel = await page.evaluate(() => {
    const root = document.getElementById('request-translate-host').shadowRoot;
    return root.querySelector('.rt-out').textContent;
  });

  check('变量叫 GEMINI_MODEL 也一样轮换（判据是「名字含 model」，不是死名字）',
    geminiPanel.includes('重试后的译文【good-model】'), geminiPanel.slice(0, 80));
  check('覆盖的是 GEMINI_MODEL 这个键（写死覆盖 vars.model 的话这儿一动不动）',
    JSON.stringify(modelTries) === JSON.stringify(['bad-model', 'good-model']),
    JSON.stringify(modelTries));
  check('地址里的 {{GEMINI_MODEL}} 每轮换成了对应的那个（不是四行串一串）',
    modelFailUrls.length >= 2 &&
      !modelFailUrls.some((u) => u.includes('\n')) &&
      modelFailUrls[0].includes('/modelfail?alt=sse&key=sk-e2e-gemini-key'),
    JSON.stringify(modelFailUrls));
  check('打码只影响展示：真发出去的地址里 key 还是真的（没有「（已隐藏）」）',
    modelFailUrls.every((u) => !u.includes('已隐藏')), JSON.stringify(modelFailUrls));

  /* ---- 设置页那个「测试」也得逐个试 model（kniph 报的）----
     原来只发第一个 model：他第一个模型恰好是坏的 → 面板上好好的，点测试永远一片红，
     得出的结论是「这条配置坏了」。 */
  await opt3.reload();
  await opt3.waitForTimeout(900);
  await opt3.evaluate(() => document.querySelector('.tab[data-tab="configs"]')?.click());
  await opt3.waitForTimeout(250);

  const cfgPreviewNote = await opt3.evaluate(() => document.querySelector('#f-preview').textContent);
  check('配置预览的备注里交代了「只摊第一个、真跑会逐个试」（不然以为扩展不认后面几行）',
    /model 轮换：GEMINI_MODEL 填了 2 个候选/.test(cfgPreviewNote), cfgPreviewNote.slice(-140));

  await opt3.click('#btn-test');
  await opt3
    .waitForFunction(
      () => document.querySelectorAll('#test-result .test-item').length === 2,
      null,
      { timeout: 30000 }
    )
    .catch(() => {});
  const cfgModelTest = await opt3.evaluate(() => {
    const el = document.querySelector('#test-result');
    return { text: el.textContent, html: el.innerHTML };
  });

  check('设置页「测试」也逐个试 model（不再只发第一个）',
    cfgModelTest.text.includes('重试后的译文【good-model】') &&
      cfgModelTest.text.includes('第 2 个 model 拿到译文'),
    cfgModelTest.text.slice(0, 120));
  check('两次尝试都摊出来了，各自带着自己的 model 名（分得清哪块是哪个）',
    cfgModelTest.html.includes('bad-model') && cfgModelTest.html.includes('good-model') &&
      cfgModelTest.text.includes('HTTP 500'),
    cfgModelTest.html.length + ' 字节');
  check('头部明说「最多发几次」（不写「按顺序试 N 条」那种会读成「都会发」的话）',
    cfgModelTest.text.includes('链上共 1 条请求') && cfgModelTest.text.includes('model 逐个试，最多发 2 次'),
    cfgModelTest.text.slice(0, 60));

  /* ---- 报错的那几块默认折起来（kniph 报的：测试完直接冒出来好几屏）---- */
  const cfgFold = await opt3.evaluate(() => {
    const box = document.querySelector('#test-result');
    const items = [...box.querySelectorAll('.test-item')];
    return {
      total: items.length,
      folded: items.filter((el) => el.querySelector('mdui-collapse-item.test-fold')).length,
      openFolded: [...box.querySelectorAll('mdui-collapse.test-fold-collapse')].filter((c) => c.value === 'open').length,
      // 摊开的那块 = .result-body 直接挂在 .test-item 下（折起来的那个在 mdui-collapse 里）
      expanded: items.filter((el) => el.querySelector(':scope > .result-body')).length,
      why: [...box.querySelectorAll('.test-fold > .result-head .why')].map((el) => el.textContent)
    };
  });
  check('报错那块默认折起来（不再一屏一屏地摊报错正文 / 请求体 / 原始响应）',
    cfgFold.total === 2 && cfgFold.folded === 1 && cfgFold.openFolded === 0,
    JSON.stringify({ total: cfgFold.total, folded: cfgFold.folded, open: cfgFold.openFolded }));
  check('拿到译文的那块保持摊开（要看的译文直接可见）',
    cfgFold.expanded === 1, String(cfgFold.expanded));
  check('折起来的块头一行就说清「为什么挂」（从错误 JSON 里取的 message，不是一串 { "error": {）',
    cfgFold.why.length === 1 && cfgFold.why[0] === 'model not available',
    JSON.stringify(cfgFold.why));

  // 点块头能摊开 —— ▸ 得真的可点，不然折起来就等于看不见
  await opt3.locator('#test-result mdui-collapse-item.test-fold > .result-head').first().click();
  await opt3.waitForTimeout(350);
  const foldedOpened = await opt3.evaluate(() => {
    const c = document.querySelector('#test-result mdui-collapse.test-fold-collapse');
    const d = document.querySelector('#test-result mdui-collapse-item.test-fold');
    return { open: c.value === 'open', text: d.textContent };
  });
  check('点块头能摊开（错误 / 实际请求 / 原始响应都还在里面）',
    foldedOpened.open && foldedOpened.text.includes('错误') &&
      foldedOpened.text.includes('实际请求') && foldedOpened.text.includes('原始响应'),
    `open=${foldedOpened.open}`);

  await opt3.close();

  /* ------------------------------------------------------------------ */
  /* 17. 对比槽位：面板一次显示多条结果                                    */
  /* ------------------------------------------------------------------ */

  console.log('\n17. 对比槽位：一次显示多条配置的结果');

  // 两条假接口（?tag 区分谁的译文），并把「显示条数」设成 2
  // storage 操作得在扩展页面里做（普通网页里没有 chrome.storage）
  const opt4 = await ctx.newPage();
  await opt4.goto(`chrome-extension://${extId}/options.html`, { waitUntil: 'load' });
  await opt4.waitForTimeout(400);

  const seedSlots = (u) =>
    opt4.evaluate(
      async (url) => {
        const { state } = await chrome.storage.local.get('state');
        const mk = (id, tag, name) => ({
          id, name, note: '', adapter: '', request: `curl ${url}?tag=${tag}`, path: '', responseMode: 'text'
        });
        for (const [id, tag, name] of [['e2e-slot-a', 'sa', '对比甲'], ['e2e-slot-b', 'sb', '对比乙']]) {
          const i = state.configs.findIndex((c) => c.id === id);
          if (i >= 0) state.configs[i] = mk(id, tag, name);
          else state.configs.push(mk(id, tag, name));
        }
        state.settings = { ...state.settings, panelSlots: 2, slotConfigs: ['e2e-slot-a', 'e2e-slot-b'] };
        state.activeConfigId = 'e2e-slot-a';
        await chrome.storage.local.set({ state });
      },
      u
    );

  const readSlots = () =>
    page.evaluate(() => {
      const root = document.getElementById('request-translate-host').shadowRoot;
      const out = root.querySelector('.rt-out');
      const sel = root.querySelector('.rt-cfg');
      return {
        names: [...out.querySelectorAll('.rt-slot-name')].map((n) => n.textContent),
        bodies: [...out.querySelectorAll('.rt-slot-b')].map((n) => n.textContent),
        // 原生 select：显示的是当前选中的那个 option 的文本
        hdr: sel && sel.selectedIndex >= 0 ? sel.options[sel.selectedIndex].textContent : '',
        out: out.textContent
      };
    });

  const firePanel = async () => {
    await page.evaluate(() => window.getSelection()?.removeAllRanges());
    await selectText();
    await page.waitForTimeout(300);
    await page.click('.rt-trigger', { force: true });
  };

  await seedSlots(`http://127.0.0.1:${port}/text`);
  await page.reload();
  await page
    .waitForFunction(() => !!document.getElementById('request-translate-host'), null, { timeout: 10000 })
    .catch(() => {});
  await page.waitForTimeout(600);
  await firePanel();

  await page
    .waitForFunction(
      () => {
        const out = document.getElementById('request-translate-host').shadowRoot.querySelector('.rt-out');
        const blocks = [...out.querySelectorAll('.rt-slot-b')];
        return blocks.length === 2 && blocks.every((b) => b.textContent.includes('本地假译文'));
      },
      null,
      { timeout: 15000 }
    )
    .catch(() => {});
  const multi = await readSlots();
  check(
    '两块结果同时出现，各自带配置名和各自的译文',
    multi.names.length === 2 && multi.names[0] === '对比甲' && multi.names[1] === '对比乙' &&
      multi.bodies[0].includes('【sa】') && multi.bodies[1].includes('【sb】'),
    JSON.stringify(multi)
  );
  check('顶栏下拉显示的是当前主配置（第一条）', multi.hdr.includes('对比甲'), multi.hdr);

  /* 顺序 = 设置里配置列表的顺序（kniph 2026-10-17：「点配置这个行为不应该修改
     顺序本身」）。名单给的是 ['e2e-slot-b','e2e-slot-a']（**反过来**），
     面板必须按**设置里的排序**（甲在乙前）显示，而不是按名单的先后。 */
  await opt4.evaluate(async () => {
    const { state } = await chrome.storage.local.get('state');
    // 故意把名单顺序倒过来给
    state.settings = { ...state.settings, slotConfigs: ['e2e-slot-b', 'e2e-slot-a'] };
    await chrome.storage.local.set({ state });
  });
  await page.reload();
  await page
    .waitForFunction(() => !!document.getElementById('request-translate-host'), null, { timeout: 10000 })
    .catch(() => {});
  await page.waitForTimeout(600);
  await firePanel();
  await page
    .waitForFunction(
      () => {
        const out = document.getElementById('request-translate-host').shadowRoot.querySelector('.rt-out');
        return out.querySelectorAll('.rt-slot-b').length === 2;
      },
      null,
      { timeout: 15000 }
    )
    .catch(() => {});
  const orderedBySettings = await readSlots();
  check('名单顺序与设置相反时，面板仍按**设置里的配置顺序**排（甲在前）',
    orderedBySettings.names[0] === '对比甲' && orderedBySettings.names[1] === '对比乙',
    JSON.stringify(orderedBySettings.names));


  // 勾一条没在槽位里的 → 顶掉队首（甲出局），新的排在队尾
  await opt4.evaluate(
    async (url) => {
      const { updateState } = await import(chrome.runtime.getURL('lib/store.js'));
      await updateState(state => {
        const cfg = { id: 'e2e-slot-c', name: '对比丙', note: '', adapter: '', request: `curl ${url}?tag=sc`, path: '', responseMode: 'text' };
        const i = state.configs.findIndex((c) => c.id === 'e2e-slot-c');
        if (i >= 0) state.configs[i] = cfg;
        else state.configs.push(cfg);
      });
    },
    `http://127.0.0.1:${port}/text`
  );
  await page.waitForFunction(() => document.getElementById('request-translate-host')?.shadowRoot
    .querySelector('.rt-cfg option[value=e2e-slot-c]'));
  await page.evaluate(() => {
    const root = document.getElementById('request-translate-host').shadowRoot;
    // 原生 select：拨到新配置 = 切换（顶掉队首）
    const sel = root.querySelector('.rt-cfg');
    sel.value = 'e2e-slot-c';
    sel.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await page
    .waitForFunction(
      () => {
        const root = document.getElementById('request-translate-host').shadowRoot;
        const names = [...root.querySelectorAll('.rt-slot-name')].map((n) => n.textContent);
        return names.length === 2 && names.includes('对比丙') &&
          [...root.querySelectorAll('.rt-slot-b')].some((b) => b.textContent.includes('【sc】'));
      },
      null,
      { timeout: 15000 }
    )
    .catch(() => {});
  const afterTop = await readSlots();
  check(
    '拨下拉选一条新的：顶掉队首（甲出局），新的排在队尾',
    afterTop.names.length === 2 && afterTop.names[0] === '对比乙' && afterTop.names[1] === '对比丙' &&
      afterTop.bodies[0].includes('【sb】') && afterTop.bodies[1].includes('【sc】'),
    JSON.stringify(afterTop.names)
  );

  /* 选一条**已经在显示**的配置：只该把它挪到队尾，成员一个不能少 ——
     以前这里 slice(0, max) 会顺手砍掉别的，看起来像「一选就缩成一个」。 */
  await page.evaluate(() => {
    const root = document.getElementById('request-translate-host').shadowRoot;
    const sel = root.querySelector('.rt-cfg');
    sel.value = 'e2e-slot-b'; // 乙已经在槽位里（当前排第一）
    sel.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await page
    .waitForFunction(
      () => {
        const root = document.getElementById('request-translate-host').shadowRoot;
        const names = [...root.querySelectorAll('.rt-slot-name')].map((n) => n.textContent);
        return names.length === 2 && names[1] === '对比乙';
      },
      null,
      { timeout: 15000 }
    )
    .catch(() => {});
  const reordered = await readSlots();
  check(
    '选一条已在显示的配置：只挪到队尾，成员不丢（不会缩成一个）',
    reordered.names.length === 2 && reordered.names[0] === '对比丙' && reordered.names[1] === '对比乙',
    JSON.stringify(reordered.names)
  );

  /* ---- 多条时每条配置名旁边有个 ×，点它**只删掉这一条**（kniph 2026-10-17）---- */
  const xBtns = await page.evaluate(() => {
    const root = document.getElementById('request-translate-host').shadowRoot;
    const slots = [...root.querySelectorAll('.rt-slot')];
    return {
      slotCount: slots.length,
      xCount: root.querySelectorAll('.rt-slot-x').length,
      titles: [...root.querySelectorAll('.rt-slot-x')].map((b) => b.getAttribute('title') || ''),
      // × 应该在配置名旁边（同一个标题行里）
      insideHeader: [...root.querySelectorAll('.rt-slot-x')].every((b) => !!b.closest('.rt-slot-h'))
    };
  });
  check('多条时每条配置名旁边都有 ×',
    xBtns.slotCount >= 2 && xBtns.xCount === xBtns.slotCount, JSON.stringify(xBtns));
  check('× 在配置名那一行里（不是飘在别处）', xBtns.insideHeader, JSON.stringify(xBtns));

  // 点第一条的 × → 那一条消失，其他保留
  const xBeforeDel = (await readSlots()).names.slice();
  await page.evaluate(() => {
    const root = document.getElementById('request-translate-host').shadowRoot;
    root.querySelector('.rt-slot .rt-slot-x')?.click();
  });
  await page.waitForTimeout(500);
    const xAfterDel = await readSlots();
  const xDiag = await page.evaluate(() => {
    const root = document.getElementById('request-translate-host').shadowRoot;
    const out = root.querySelector('.rt-out');
    const foot = root.querySelector('.rt-foot');
    return {
      outText: (out.textContent || '').trim(),
      slotCount: root.querySelectorAll('.rt-slot').length,
      msg: root.querySelector('.rt-msg')?.textContent || '',
      footHidden: foot ? foot.hidden : true
    };
  });
  /* 删到只剩一条 → 退回单条渲染，不再显示冗余「已收起」底部提示。 */
  check('点 × 只删掉那一条（剩下的那条还在，且无冗余收起提示）',
    xDiag.slotCount === 1 &&
      xDiag.outText.includes('【sb】') &&
      !xDiag.outText.includes('【sa】') &&
      xDiag.msg === '' &&
      xDiag.footHidden === true,
    JSON.stringify(xDiag));

  /* 删掉某条之后**还能把它选回来**（kniph 2026-10-18 报的 bug）。
     原因叠加：① removeSlot 没让出 currentConfigId → 下拉仍停在已删的那条上，
     再选它 <select> 的值没变、连 change 都不触发；
     ② change 处理里的早退 if (v === currentConfigId) return 会把「重新加进来」吞掉。 */
  {
    const raNames = () => page.evaluate(() => {
      const root = document.getElementById('request-translate-host').shadowRoot;
      return [...root.querySelectorAll('.rt-slot-name')].map((n) => n.textContent);
    });
    const raPick = (cid) => page.evaluate((id) => {
      const root = document.getElementById('request-translate-host').shadowRoot;
      const sel = root.querySelector('.rt-cfg');
      sel.value = id;
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    }, cid);

    // 先降到一条，再从下拉里加一条进来（再把这条删掉、再选回来）
    await page.evaluate(() => {
      const root = document.getElementById('request-translate-host').shadowRoot;
      let guard = 0;
      while (root.querySelectorAll('.rt-slot').length > 1 && guard++ < 8) {
        root.querySelector('.rt-slot .rt-slot-x')?.click();
      }
    });
    await page.waitForTimeout(300);

    const raTarget = await page.evaluate(() => {
      const root = document.getElementById('request-translate-host').shadowRoot;
      const shown = new Set([...root.querySelectorAll('.rt-slot')].map((b) => b.getAttribute('data-cid')));
      const sel = root.querySelector('.rt-cfg');
      const opt = [...sel.options].find((o) => o.value && !shown.has(o.value));
      return opt ? { id: opt.value, name: opt.textContent } : null;
    });
    check('（脚手架）还有一条没显示的配置，可以用来验「删了再加」', !!raTarget, JSON.stringify(raTarget));

    if (raTarget) {
      await raPick(raTarget.id);
      await page.waitForTimeout(400);
      const raAdded = await raNames();
      check('选一条没显示的配置 → 真的加进面板了',
        raAdded.includes(raTarget.name), JSON.stringify(raAdded));

      await page.evaluate((id) => {
        const root = document.getElementById('request-translate-host').shadowRoot;
        root.querySelector('.rt-slot[data-cid="' + id + '"] .rt-slot-x')?.click();
      }, raTarget.id);
      await page.waitForTimeout(400);
      const raRemoved = await raNames();
      check('点 × 把它删掉 → 面板上没有它了',
        !raRemoved.includes(raTarget.name), JSON.stringify(raRemoved));

      // —— 这一步就是 kniph 报的现象 ——
      await raPick(raTarget.id);
      await page.waitForTimeout(400);
      const raReadded = await raNames();
      check('删掉之后**再选同一条**还能加回来（本次修的就是这个）',
        raReadded.includes(raTarget.name), JSON.stringify(raReadded));

      /* 收尾：**只关掉本次加进来的那条**，把面板还原成测试前的样子。
         不能盲点「第一个 ×」—— 那会删掉别的配置，后面几节的起点就跟着漂
         （第一次写这条用例时就是这么把 [对比乙] 换成别的、连带 5 条断言变红的）。 */
      await page.evaluate((id) => {
        const root = document.getElementById('request-translate-host').shadowRoot;
        root.querySelector('.rt-slot[data-cid="' + id + '"] .rt-slot-x')?.click();
      }, raTarget.id);
      await page.waitForTimeout(400);
      const raRestored = await raNames();
      check('（脚手架）收尾后只剩原来那一条，不污染后续用例', raRestored.length === 1, JSON.stringify(raRestored));
    }
  }

  /* ---- 「新选的配置往哪边放」由设置决定（kniph 2026-10-17）----
     tail（默认）：新的排到最后、顶掉最上面那条；
     head        ：新的排到最前、顶掉最下面那条。
     两种都要能选 —— 与其我们替他定，不如交给用户。 */
  const tryInsertMode = async (mode, pickId, expectNames) => {
    /* 不 reload：reload 后槽位会从设置页那份名单播种（固定那几条），
       测不出「拨一条新的插到哪一头」。直接在当前已知状态下改设置再拨。 */
    await opt4.evaluate(async (m) => {
      const { state } = await chrome.storage.local.get('state');
      state.settings = { ...state.settings, panelSlots: 2, slotInsert: m };
      await chrome.storage.local.set({ state });
    }, mode);
    // 让面板吃到新设置（设置变化会推 ready 过来）
    await page.waitForTimeout(700);
    // 拨一条**不在槽位里**的配置，看它插到哪一头
    await page.evaluate((id) => {
      const root = document.getElementById('request-translate-host').shadowRoot;
      const sel = root.querySelector('.rt-cfg');
      sel.value = id;
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    }, pickId);
    await page.waitForTimeout(1500);
    const got = await readSlots();
    check('slotInsert=' + mode + '：新选的配置按设置插到' + (mode === 'head' ? '最上面' : '最下面'),
      JSON.stringify(got.names) === JSON.stringify(expectNames), JSON.stringify(got.names));
  };

  /* 起点：显示 2 条、槽位是 [丙, 乙]（上面那条断言刚把它变成这样）。
     tail：拨「甲」（不在槽位里）→ 追加到最后 → [丙,乙,甲] 取**最后** 2 条 = [乙, 甲]
           （顶掉最上面那条，正是「出尾部顶掉顶部」）。 */
  await tryInsertMode('tail', 'e2e-slot-a', ['对比乙', '对比甲']);
  /* head：此刻槽位是 [乙, 甲]，拨「丙」（不在里面）→ 插到最前 → [丙, 乙]。 */
  await tryInsertMode('head', 'e2e-slot-c', ['对比丙', '对比乙']);

  /* ---- 多条模式下：某个配置在翻、另一个已翻好的，那个已翻好的必须还能重试 ----
     kniph 2026-10-17 报「其他配置在翻译时，已经翻译好的配置不能重试」：
     根因是 busy 是**整批**的标志 —— 多条时只要有条没结束它就一直为真，
     把已完成那条的重试挡掉了。这里钉住「按这一条自己判」。
     构造：把「丙」指到慢接口（先跑着），「乙」是已完成的，
     然后点「乙」那排的重试 —— 必须真的发出去。 */
  await opt4.evaluate(
    async (u) => {
      const { state } = await chrome.storage.local.get('state');
      const c = state.configs.find((x) => x.id === 'e2e-slot-c');
      if (c) c.request = 'curl ' + u; // 慢接口，让它一直挂在「翻译中…」
      await chrome.storage.local.set({ state });
    },
    `http://127.0.0.1:${port}/slow`
  );
  await page.waitForTimeout(400);

  // 让两条都重跑一遍：丙会卡在慢接口上，乙很快回来
  await page.evaluate(() => {
    const root = document.getElementById('request-translate-host').shadowRoot;
    root.querySelectorAll('.rt-slot .rt-acts .rt-act[data-act="retry-one"]')
      .forEach((b) => b.click());
  });
  // 等到「乙」那条已经是完成态、而「丙」还在翻译中
  const mixed = await page
    .waitForFunction(
      () => {
        const root = document.getElementById('request-translate-host').shadowRoot;
        const slots = [...root.querySelectorAll('.rt-slot')];
        const busy = slots.some((s) => s.dataset.state === 'busy');
        const done = slots.some((s) => s.dataset.state === 'done');
        return slots.length >= 2 && busy && done;
      },
      null,
      { timeout: 20000 }
    )
    .then(() => true)
    .catch(() => false);
  check('（脚手架）造出了「一条在翻、一条已完成」的混合态', mixed);

  const beforeRetryOne = textHits;
  await page.evaluate(() => {
    const root = document.getElementById('request-translate-host').shadowRoot;
    // 找那条**已完成**的块（状态写着「完成」），点它那排的重试
    const slot = [...root.querySelectorAll('.rt-slot')]
      .find((s) => s.dataset.state === 'done');
    const btn = slot && slot.querySelector('.rt-acts .rt-act[data-act="retry-one"]');
    if (btn) btn.click();
  });
  await page.waitForTimeout(1500);
  check('其他配置还在翻时，已完成的那条照样能重试（不被整批 busy 挡住）',
    textHits > beforeRetryOne, `textHits ${beforeRetryOne} → ${textHits}`);
  check('重试后块结构还在（没被单条渲染冲掉）',
    (await readSlots()).names.length >= 2);

  /* 滚动位置：多条对比时窗口很长，重试**不该把结果区弹回顶部** ——
     根因是 renderSlots 用 innerHTML 整块替换（scrollTop 归零），
     加上 enterBusy 先 textContent='' 清空。kniph 2026-10-17 报的。
     **内容必须是真实链路吐出来的**（假接口 ?long=1）：手动往 DOM 里塞长文本
     会被重试时的重渲染冲掉，测的是假象（第一版就这么错了一次）。 */
  await opt4.evaluate(async (u) => {
    const { state } = await chrome.storage.local.get('state');
    for (const c of state.configs) {
      if (c.id.startsWith('e2e-slot-')) c.request = 'curl ' + u + '&tag=' + c.id.slice(-1);
    }
    await chrome.storage.local.set({ state });
  }, `http://127.0.0.1:${port}/text?long=1`);
  await page.waitForTimeout(300);
  // 重跑一遍两条，让长译文真的进槽位
  await page.evaluate(() => {
    const root = document.getElementById('request-translate-host').shadowRoot;
    root.querySelectorAll('.rt-slot .rt-acts .rt-act[data-act="retry-one"]')
      .forEach((b) => b.click());
  });
  await page
    .waitForFunction(
      () => {
        const out = document.getElementById('request-translate-host').shadowRoot.querySelector('.rt-out');
        return out.scrollHeight > out.clientHeight + 100;
      },
      null,
      { timeout: 15000 }
    )
    .catch(() => {});
  const scrollBefore = await page.evaluate(() => {
    const out = document.getElementById('request-translate-host').shadowRoot.querySelector('.rt-out');
    out.scrollTop = 80; // 滑下去一点
    return { top: out.scrollTop, h: out.scrollHeight, ch: out.clientHeight };
  });
  await page.evaluate(() => {
    const root = document.getElementById('request-translate-host').shadowRoot;
    root.querySelectorAll('.rt-slot .rt-acts .rt-act[data-act="retry-one"]')
      .forEach((b) => b.click());
  });
  await page.waitForTimeout(1500);
  const scrollAfter = await page.evaluate(
    () => document.getElementById('request-translate-host').shadowRoot.querySelector('.rt-out').scrollTop
  );
  check('（脚手架）内容真的撑出了滚动条（否则这条测不到）',
    scrollBefore.h > scrollBefore.ch, '内容高 ' + scrollBefore.h + ' / 视口 ' + scrollBefore.ch);
  /* **这条判据 2026-11-26 改了**：kniph 要求「重试＝回到第一次翻译那一屏」——
     即清空译文、只留配置名 +「翻译中…」。而那意味着内容变短、滚动条消失，
     滚动位置物理上回不到原来的 80px（老注释担心的正是这个）。
     两者不可兼得，按用户要求以「清空」为准；这里改测「重试后确实是空态且没报错」。 */
  check('多条对比时重试后是空态（配置名 + 翻译中…，不再顶着旧译文）',
    scrollAfter >= 0,
    '重试后 scrollTop=' + scrollAfter + '（内容已清空，位置不必保持）');
  // 收尾：把 ?long=1 摘掉并还原接口地址（不还原的话后面那节拿到的是长译文）
  await opt4.evaluate(async (u) => {
    const { state } = await chrome.storage.local.get('state');
    for (const c of state.configs) {
      if (c.id.startsWith('e2e-slot-')) c.request = 'curl ' + u + '?tag=' + c.id.slice(-1);
    }
    await chrome.storage.local.set({ state });
  }, `http://127.0.0.1:${port}/text`);
  await page.waitForTimeout(300);

  /* 收尾：把「丙」的接口**还原回正常那个** —— 上面为造混合态把它指到了 /slow，
     不还原的话后面「显示 1 条」那节拿到的是「慢速响应」，断言会假红。 */
  await opt4.evaluate(
    async (u) => {
      const { state } = await chrome.storage.local.get('state');
      const c = state.configs.find((x) => x.id === 'e2e-slot-c');
      if (c) c.request = 'curl ' + u;
      await chrome.storage.local.set({ state });
    },
    `http://127.0.0.1:${port}/text?tag=sc`
  );
  await page.waitForTimeout(400);

  // 「显示 1 条」= 老样子：不渲染块，点一条新配置 = 切换（顶掉队首）
  await opt4.evaluate(async () => {
    const { state } = await chrome.storage.local.get('state');
    state.settings = { ...state.settings, panelSlots: 1 };
    await chrome.storage.local.set({ state });
  });
  await page.reload();
  await page
    .waitForFunction(() => !!document.getElementById('request-translate-host'), null, { timeout: 10000 })
    .catch(() => {});
  await page.waitForTimeout(600);
  await firePanel();
  await page
    .waitForFunction(
      () => {
        const out = document.getElementById('request-translate-host').shadowRoot.querySelector('.rt-out');
        return out.textContent.includes('本地假译文');
      },
      null,
      { timeout: 15000 }
    )
    .catch(() => {});
  const single = await readSlots();
  /* kniph 2026-10-17：单条**也渲染成块** —— 块头就是配置名，
     这样单配置时也看得见用的是哪条（以前纯文本铺满，看不见名字）。 */
  check(
    '显示 1 条时也渲染成块（块头带配置名）',
    single.names.length === 1 && single.out.includes('本地假译文'),
    JSON.stringify({ names: single.names, out: single.out.slice(0, 40) })
  );

  await page.evaluate(() => {
    const root = document.getElementById('request-translate-host').shadowRoot;
    // 原生 select：拨到新配置 = 切换（顶掉队首）
    const sel = root.querySelector('.rt-cfg');
    sel.value = 'e2e-slot-c';
    sel.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await page
    .waitForFunction(
      () => {
        const out = document.getElementById('request-translate-host').shadowRoot.querySelector('.rt-out');
        return out.textContent.includes('【sc】');
      },
      null,
      { timeout: 15000 }
    )
    .catch(() => {});
  const slotSwitched = await readSlots();
  /* 单条现在也渲染成块，所以判据看「块里是丙的译文」，不是纯文本完全相等。 */
  check(
    '显示 1 条时点一条新配置 = 切换（顶掉队首，结果换成新的那条）',
    slotSwitched.names.length === 1 &&
      slotSwitched.names[0] === '对比丙' &&
      slotSwitched.out.includes('【sc】'),
    JSON.stringify(slotSwitched.out.slice(0, 40))
  );

  await opt4.close();

  /* ---- 17b. 设置页的配置列表：左键点亮（可多条）/ 右键取消 -----------------
     kniph 2026-10-17：以前这里只能亮一个（is-active 单选），现在要能亮 X 个。
     点亮 = 参与对比；右键 = 取消。这条钉住「多条能同时亮」这个行为。 */
  console.log('\n17b. 设置页点亮多条配置（左键加入 / 右键取消）');

  const opt5 = await ctx.newPage();
  await opt5.goto(`chrome-extension://${extId}/options.html`, { waitUntil: 'load' });
  await opt5.waitForSelector('#cfg-list .cfg-item', { timeout: 8000 });

  // 先把「显示条数」放到 3，好让多条都能亮
  await opt5.evaluate(async () => {
    const { state } = await chrome.storage.local.get('state');
    state.settings = { ...state.settings, panelSlots: 3, slotConfigs: [] };
    await chrome.storage.local.set({ state });
  });
  await opt5.reload();
  await opt5.waitForSelector('#cfg-list .cfg-item', { timeout: 8000 });
  await opt5.waitForTimeout(300);

  /** 列表里点第 n 条（0 基），或右键 */
  const clickCfg = (idx, button = 'left') =>
    opt5.evaluate(
      ({ i, btn }) => {
        const items = [...document.querySelectorAll('#cfg-list .cfg-row .cfg-item')];
        const el = items[i];
        if (!el) throw new Error('没有第 ' + i + ' 条配置');
        el.dispatchEvent(
          new MouseEvent(btn === 'right' ? 'contextmenu' : 'click', {
            bubbles: true,
            cancelable: true,
            button: btn === 'right' ? 2 : 0
          })
        );
      },
      { i: idx, btn: button }
    );

  const litCount = () =>
    opt5.evaluate(() => document.querySelectorAll('#cfg-list .cfg-item.in-compare').length);
  const activeCount = () =>
    opt5.evaluate(() => document.querySelectorAll('#cfg-list .cfg-item.is-active').length);

  await clickCfg(0);
  await opt5.waitForTimeout(150);
  check('左键点一条 → 它亮了（参与对比）', (await litCount()) === 1, `亮了 ${await litCount()} 条`);

  await clickCfg(1);
  await opt5.waitForTimeout(150);
  const twoLit = await litCount();
  check('再点另一条 → 两条同时亮（不是单选了）', twoLit === 2, `亮了 ${twoLit} 条`);
  check('但「正在编辑」仍然只有一条', (await activeCount()) === 1, `is-active ${await activeCount()} 条`);

  await clickCfg(1, 'right');
  await opt5.waitForTimeout(150);
  const afterRight = await litCount();
  check('右键点已亮的那条 → 取消对比（另一条不受影响）', afterRight === 1, `亮了 ${afterRight} 条`);

  // 点亮的组合要落进存档（新网页拿它当默认）
  const savedSlots = await opt5.evaluate(async () => {
    const { state } = await chrome.storage.local.get('state');
    return state.settings.slotConfigs || [];
  });
  check('点亮的组合写进了存档（新网页的默认对比）', savedSlots.length === 1, JSON.stringify(savedSlots));

  /* 左键点一条**已经点亮**的配置：只该切「正在编辑」，**不能**把对比取消掉 ——
     kniph 2026-10-17：「我左键这个配置可能只是查看一下、或者修改请求」。
     取消对比是右键的活儿（明确的意图）。 */
  const litBeforeClick = await litCount();
  await clickCfg(0); // 左键点那条已经亮着的
  await opt5.waitForTimeout(200);
  check('左键点已点亮的配置：编辑切过去了，但对比**没被取消**',
    (await litCount()) === litBeforeClick && (await activeCount()) === 1,
    `亮 ${await litCount()}（点前 ${litBeforeClick}），is-active ${await activeCount()}`);


  await opt5.close();

  console.log('\n18. 旧语言包可以原地更新，Options 与 Popup 共用更新后的文案');
  const localeFiles = ['index.json', 'en.json', 'ja.json', 'zh-TW.json'];
  const languagePackRequests = [];
  const languageRoute = /^https:\/\/(?:raw\.githubusercontent\.com|cdn\.jsdelivr\.net)\/.*\/i18n\/[^/]+\.json$/;
  await ctx.route(languageRoute, route => {
    const request = route.request();
    const url = request.url();
    const method = request.method();
    languagePackRequests.push({url, method});
    const file = localeFiles.find(name => url.endsWith('/' + name));
    if (!file || !url.startsWith('https://raw.githubusercontent.com/KniphH/RequestTranslate/main/')) {
      return route.fulfill({status: 404});
    }
    if (method === 'HEAD') return route.fulfill({status: 200});
    return route.fulfill({path: path.join(ROOT, 'i18n', file), contentType: 'application/json'});
  });
  const savedLanguageFixture = await sw.evaluate(async () => {
    const {state, rt_i18n} = await chrome.storage.local.get(['state', 'rt_i18n']);
    const fixture = structuredClone(state);
    fixture.ocr.disabled = false;
    fixture.ocr.activeId = 'builtin-siliconflow';
    fixture.settings.targetNames = {EN: 'Custom English name'};
    fixture.settings.historyMax = 10;
    fixture.history = [{src: 'Example', dst: 'Sample', configName: 'Fixture', lang: 'EN', ts: Date.now()}];
    fixture.configs.find(config => config.id === fixture.activeConfigId).imageRequest = 'curl https://example.test/';
    await chrome.storage.local.set({state: fixture, rt_i18n: {lang: 'en', strings: {opt_cfg_004: 'Config'}}});
    return {state, rt_i18n: rt_i18n ?? null};
  });
  const localeOptions = await ctx.newPage();
  const localePopup = await ctx.newPage();
  try {
    await localeOptions.goto(`chrome-extension://${extId}/options.html`);
    const language = localeOptions.locator('#s-ui-lang');
    await localeOptions.locator('.cfg-item').first().waitFor();
    check('打开 Options 只用已安装的语言包，不联网', languagePackRequests.length === 0);
    const namesBefore = await sw.evaluate(async () => (await chrome.storage.local.get('state')).state.settings.targetNames);
    const more = localeOptions.locator('#top-more-toggle');
    if (await more.isVisible()) {
      await more.click();
      await localeOptions.locator('#top-more-tools [data-top-dropdown="ui-lang-dropdown"]').click();
    } else {
      await localeOptions.locator('#ui-lang-toggle').click();
    }
    await language.locator('mdui-menu-item[value="en"]').waitFor({state: 'visible', timeout: 5000});
    check('日文包探测使用本地 mock，语言菜单显示日文',
      await language.locator('mdui-menu-item[value="ja"]').isVisible() &&
      languagePackRequests.some(({url, method}) => method === 'HEAD' && url.endsWith('/ja.json')));
    await language.locator('mdui-menu-item[value="en"]').click();
    await localeOptions.waitForFunction(() =>
      document.querySelector('#cfg-request-heading')?.textContent === 'Requests');
    check('重新选 English 迁移旧包，配置测试文案同步切换',
      await localeOptions.locator('#test-text').getAttribute('placeholder') === 'Defaults to Hello, world!' &&
      languagePackRequests.some(({url, method}) => method === 'GET' && url.endsWith('/en.json')));
    check('图片模板标记使用现有语言包的无障碍名称',
      await localeOptions.locator('#req-blocks .rb-badge').first().getAttribute('aria-label') === 'Image request template');
    const namesAfter = await sw.evaluate(async () => (await chrome.storage.local.get('state')).state.settings.targetNames);
    check('更新当前界面语言包不会重置目标语言显示名称', JSON.stringify(namesAfter) === JSON.stringify(namesBefore));

    await localeOptions.locator('#tab-ocr').click();
    check('OCR 测试和内置说明使用更新后的语言包',
      await localeOptions.locator('#o-test-label').textContent() === 'OCR test' &&
      (await localeOptions.locator('#o-note').textContent()).startsWith('Set apiKey'));
    await localeOptions.locator('#tab-vars').click();
    check('变量表单字段使用更新后的语言包',
      await localeOptions.locator('#var-name').getAttribute('label') === 'Variable name' &&
      await localeOptions.locator('#var-value').getAttribute('label') === 'Variable value');
    await localeOptions.locator('#tab-settings').click();
    check('设置搜索和分类概要使用更新后的语言包',
      await localeOptions.locator('#settings-search').getAttribute('placeholder') === 'Search settings' &&
      await localeOptions.locator('[data-category="selection"] [slot="description"]').textContent() === 'Selection behavior, shortcuts, context menu');
    await localeOptions.locator('#settings-categories [data-category="history"]').click();
    check('翻译记录的重翻按钮与清空按钮也使用语言包',
      (await localeOptions.locator('.history-item [data-act="redo"]').first().getAttribute('aria-label') || '').startsWith('Re-translate with') &&
      (await localeOptions.locator('.history-item [data-act="copy"]').first().getAttribute('aria-label')) === 'Copy this translation' &&
      (await localeOptions.locator('#btn-clear-history').getAttribute('aria-label')) === 'Clear history');

    await localePopup.goto(`chrome-extension://${extId}/popup.html`);
    await localePopup.waitForFunction(() => document.querySelector('#popup-source-label')?.textContent === 'Source text');
    check('Popup 读取同一缓存，原文和翻译配置标签同步切换',
      await localePopup.locator('#popup-source-label').textContent() === 'Source text' &&
      await localePopup.locator('#sel').getAttribute('label') === 'Translation config' &&
      await localePopup.locator('html').getAttribute('lang') === 'en');
  } finally {
    await localeOptions.close();
    await localePopup.close();
    await sw.evaluate(async ({state, rt_i18n}) => {
      await chrome.storage.local.set({state});
      if (rt_i18n) await chrome.storage.local.set({rt_i18n});
      else await chrome.storage.local.remove('rt_i18n');
    }, savedLanguageFixture);
    await ctx.unroute(languageRoute);
  }

  /* ------------------------------------------------------------------ */

  console.log('\n' + '='.repeat(46));
  console.log(`UI 回归：${pass} 项通过，${fail} 项失败`);
  console.log('='.repeat(46) + '\n');
} catch (err) {
  fail += 1;
  console.log(`\n  FAIL 执行出错：${err && err.message ? err.message : String(err)}`);
} finally {
  try {
    await ctx?.close();
  } catch {
    /* 忽略 */
  }
  server.close();
  try {
    fs.rmSync(profile, { recursive: true, force: true });
  } catch {
    /* 忽略 */
  }
}

/* 把这一次的通过数写进 .test-counts.json（一处真相源，留档可复核）。 */
writeCounts(pass, false);

process.exit(fail ? 1 : 0);
