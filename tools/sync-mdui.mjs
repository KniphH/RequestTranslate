#!/usr/bin/env node
/**
 * Sync the full official MDUI 2 prebuilt assets from node_modules/mdui into lib/vendor/.
 *
 * Usage:
 *   node tools/sync-mdui.mjs          # copy mdui.global.js and mdui.css into lib/vendor/
 *   node tools/sync-mdui.mjs --check  # fail if lib/vendor/ does not match node_modules/mdui
 */

import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SRC_DIR = join(ROOT, 'node_modules', 'mdui');
const DST_DIR = join(ROOT, 'lib', 'vendor');
const FILES = ['mdui.global.js', 'mdui.css'];
const checkOnly = process.argv.includes('--check');

if (!existsSync(join(SRC_DIR, 'package.json'))) {
  console.error('mdui package not found in node_modules/mdui. Run `npm ci` first.');
  process.exit(1);
}

const pkg = JSON.parse(readFileSync(join(SRC_DIR, 'package.json'), 'utf8'));
mkdirSync(DST_DIR, { recursive: true });

let mismatch = false;
for (const name of FILES) {
  const src = join(SRC_DIR, name);
  const dst = join(DST_DIR, name);
  if (!existsSync(src)) {
    console.error(`Missing source asset: ${src}`);
    process.exit(1);
  }
  if (checkOnly) {
    if (!existsSync(dst) || !readFileSync(src).equals(readFileSync(dst))) {
      console.error(`Out of sync: lib/vendor/${name} does not match mdui@${pkg.version}`);
      mismatch = true;
    }
  } else {
    copyFileSync(src, dst);
    const size = readFileSync(dst).length;
    console.log(`Synced lib/vendor/${name} (mdui@${pkg.version}, ${size.toLocaleString()} bytes)`);
  }
}

if (checkOnly) {
  if (mismatch) process.exit(1);
  console.log(`lib/vendor/ matches mdui@${pkg.version} (${FILES.join(', ')}).`);
}
