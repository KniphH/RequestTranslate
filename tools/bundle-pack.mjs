// 打包第三步：对 ES module 入口做分包/tree-shaking，并合并 content script。
// 输入是 minify-sources + esbuild-minify 处理后的临时目录；输出仍写回该目录。
//
// 用法：node tools/bundle-pack.mjs <临时目录>
// 最后输出一行 JSON：{ skipped, outputs, removable, contentParts }

import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const MODULE_ENTRIES = ['background.js', 'options.js', 'popup.js', 'offscreen.js'];
const CONTENT_PARTS = [
  // 共享消息协议必须排在最前：合并进 content.js 后，后续分片里的 RTProtocol 引用才拿得到。
  'lib/protocol.js',
  'lib/lang-detect.js',
  'lib/content-state.js',
  'lib/content-dom.js',
  'lib/content-panel.js',
  'lib/content-slots.js',
  'lib/content-shot.js',
  'lib/content-actions.js',
  'content.js'
];

/* 这些 lib 虽然被合并进 content.js、也被 background 的 ESM import 进 chunk，
   但同时是 manifest 直接加载的经典 content script —— frame-bridge 所在的第二个
   content_scripts 入口（all_frames:true）在子 frame 只注入它，必须保留独立文件。 */
const RETAIN_FILES = new Set(['lib/protocol.js']);

const dir = process.argv[2];
if (!dir) {
  console.error('用法：node tools/bundle-pack.mjs <临时目录>');
  process.exit(2);
}
const OUT = resolve(ROOT, dir);

let build;
try {
  ({ build } = await import('esbuild'));
} catch {
  console.log(JSON.stringify({ skipped: true, reason: 'esbuild 没装' }));
  process.exit(0);
}

const toPosix = value => value.split('\\').join('/');
const protocolExternal = {
  name: 'external-protocol',
  setup(builder) {
    builder.onResolve({ filter: /(?:^|\/)protocol\.js$/ }, () => ({
      path: './lib/protocol.js',
      external: true
    }));
  }
};

const generatedIconsExternal = {
  name: 'external-generated-icons',
  setup(builder) {
    builder.onResolve({ filter: /ui-icons\.generated\.js$/ }, () => ({
      path: './lib/ui-icons.generated.js',
      external: true
    }));
  }
};

const moduleResult = await build({
  entryPoints: MODULE_ENTRIES.map(name => join(OUT, name)),
  absWorkingDir: OUT,
  outdir: OUT,
  outbase: OUT,
  entryNames: '[name]',
  chunkNames: 'chunk-[hash]',
  bundle: true,
  splitting: true,
  format: 'esm',
  platform: 'browser',
  target: ['chrome110', 'firefox140'],
  /* 不转义非 ASCII：中文界面文案若转成 \uXXXX 会多出 ~25KB 体积。 */
  charset: 'utf8',
  minify: true,
  write: true,
  allowOverwrite: true,
  metafile: true,
  plugins: [protocolExternal, generatedIconsExternal]
});

const contentSource = CONTENT_PARTS.map(name => readFileSync(join(OUT, name), 'utf8')).join('\n');
const contentResult = await build({
    stdin: { contents: contentSource, resolveDir: OUT, sourcefile: 'content-bundle.js' },
    absWorkingDir: OUT,
    bundle: true,
  format: 'iife',
  target: ['chrome110', 'firefox140'],
  charset: 'utf8',
  minify: true,
  write: false
});
writeFileSync(join(OUT, 'content.js'), contentResult.outputFiles[0].text);

/* 设置页的效果预览也加载网页 content 栈。上面把 6 个分片并进 content.js 后它们会被
   removable 删掉，options.html 里原来的独立 <script> 会 404 —— 打包产物里改写成只引
   合并后的 content.js（options-preview-mode.js 等仍在，保留不动）。 */
try {
  const htmlPath = join(OUT, 'options.html');
  let html = readFileSync(htmlPath, 'utf8');
  let changed = false;
  for (const part of CONTENT_PARTS) {
    if (part === 'content.js') continue;
    const escaped = part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`[ \\t]*<script\\s+src="${escaped}"\\s+defer></script>\\r?\\n?`, 'g');
    if (re.test(html)) {
      html = html.replace(re, '');
      changed = true;
    }
  }
  if (changed) writeFileSync(htmlPath, html);
} catch { /* options.html 不存在时忽略（测试夹具可能不含） */ }

const outputs = Object.keys(moduleResult.metafile.outputs)
  .map(name => toPosix(relative(OUT, resolve(OUT, name))))
  .sort();
const removable = new Set(
  CONTENT_PARTS.filter(name => name !== 'content.js' && !RETAIN_FILES.has(name))
);
for (const name of Object.keys(moduleResult.metafile.inputs)) {
  const rel = toPosix(relative(OUT, resolve(OUT, name)));
  if (rel.startsWith('lib/') && rel !== 'lib/ui-icons.generated.js' && !RETAIN_FILES.has(rel)) {
    removable.add(rel);
  }
}

console.log(JSON.stringify({
  skipped: false,
  outputs,
  removable: [...removable].sort(),
  contentParts: CONTENT_PARTS
}));
