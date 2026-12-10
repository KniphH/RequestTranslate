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
  'lib/content-state.js',
  'lib/content-dom.js',
  'lib/content-panel.js',
  'lib/content-slots.js',
  'lib/content-shot.js',
  'lib/content-actions.js',
  'content.js'
];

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
  minify: true,
  write: true,
  allowOverwrite: true,
  metafile: true,
  plugins: [generatedIconsExternal]
});

const contentSource = CONTENT_PARTS.map(name => readFileSync(join(OUT, name), 'utf8')).join('\n');
const contentResult = await build({
    stdin: { contents: contentSource, resolveDir: OUT, sourcefile: 'content-bundle.js' },
    absWorkingDir: OUT,
    bundle: true,
  format: 'iife',
  target: ['chrome110', 'firefox140'],
  minify: true,
  write: false
});
writeFileSync(join(OUT, 'content.js'), contentResult.outputFiles[0].text);

const outputs = Object.keys(moduleResult.metafile.outputs)
  .map(name => toPosix(relative(OUT, resolve(OUT, name))))
  .sort();
const removable = new Set(CONTENT_PARTS.filter(name => name !== 'content.js'));
for (const name of Object.keys(moduleResult.metafile.inputs)) {
  const rel = toPosix(relative(OUT, resolve(OUT, name)));
  if (rel.startsWith('lib/') && rel !== 'lib/ui-icons.generated.js') removable.add(rel);
}

console.log(JSON.stringify({
  skipped: false,
  outputs,
  removable: [...removable].sort(),
  contentParts: CONTENT_PARTS
}));
