#!/usr/bin/env node
/**
 * Build the MDUI 2 runtime used by Options and Popup from the official package.
 * The upstream global bundle registers every component; this project only uses
 * the components listed below plus the snackbar helper.
 *
 * Usage:
 *   node tools/sync-mdui.mjs          # rebuild lib/vendor/mdui.global.js and sync CSS
 *   node tools/sync-mdui.mjs --check  # verify both generated assets are reproducible
 */

import { build } from 'esbuild';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SRC_DIR = join(ROOT, 'node_modules', 'mdui');
const DST_DIR = join(ROOT, 'lib', 'vendor');
const COMPONENTS = [
  'button',
  'button-icon',
  'card',
  'checkbox',
  'chip',
  'circular-progress',
  'collapse/collapse',
  'collapse/collapse-item',
  'dialog',
  'divider',
  'dropdown',
  'fab',
  'list',
  'list-item',
  'menu',
  'menu-item',
  'navigation-bar',
  'navigation-bar-item',
  'ripple',
  'segmented-button',
  'segmented-button-group',
  'select',
  'switch',
  'tab',
  'tabs',
  'text-field',
  'tooltip',
  'top-app-bar-title',
  'top-app-bar'
];
const checkOnly = process.argv.includes('--check');

if (!existsSync(join(SRC_DIR, 'package.json'))) {
  console.error('mdui package not found in node_modules/mdui. Run `npm ci` first.');
  process.exit(1);
}

const pkg = JSON.parse(readFileSync(join(SRC_DIR, 'package.json'), 'utf8'));
mkdirSync(DST_DIR, { recursive: true });

const upstreamJs = readFileSync(join(SRC_DIR, 'mdui.global.js'), 'utf8');
const banner = upstreamJs.match(/^\/\*![\s\S]*?\*\//)?.[0] || '';
if (!banner) throw new Error('MDUI upstream license banner not found');

const entry = COMPONENTS.map(name => `import 'mdui/components/${name}.js';`).join('\n') +
  "\nimport { snackbar } from 'mdui/functions/snackbar.js';" +
  '\nglobalThis.mdui = { snackbar };';
const result = await build({
  stdin: { contents: entry, resolveDir: ROOT, sourcefile: 'mdui-selective.js' },
  bundle: true,
  minify: true,
  format: 'iife',
  target: ['chrome110', 'firefox140'],
  write: false,
  legalComments: 'inline'
});
const generated = banner +
  '\n/* RequestTranslate build: only the components used by options/popup are included. */\n' +
  result.outputFiles[0].text + '\n';

let mismatch = false;
for (const [name, contents] of [
  ['mdui.global.js', generated],
  ['mdui.css', readFileSync(join(SRC_DIR, 'mdui.css'))]
]) {
  const dst = join(DST_DIR, name);
  if (checkOnly) {
    if (!existsSync(dst) || !readFileSync(dst).equals(Buffer.from(contents))) {
      console.error(`Out of sync: lib/vendor/${name} does not match the selective mdui@${pkg.version} build`);
      mismatch = true;
    }
  } else {
    writeFileSync(dst, contents);
    console.log(`Built lib/vendor/${name} (mdui@${pkg.version}, ${Buffer.byteLength(contents).toLocaleString()} bytes)`);
  }
}

if (checkOnly) {
  if (mismatch) process.exit(1);
  console.log(`lib/vendor/ matches the selective mdui@${pkg.version} build (${COMPONENTS.length} components + snackbar).`);
}
