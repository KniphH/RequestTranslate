#!/usr/bin/env node
/**
 * Build-time Iconify icon extractor & validator for RequestTranslate.
 * Extracts only the declared static SVGs from local @iconify-json/* packages
 * into lib/ui-icons.generated.js (zero runtime CDN/network dependency).
 *
 * Usage:
 *   node tools/generate-icons.mjs          # regenerate lib/ui-icons.generated.js
 *   node tools/generate-icons.mjs --check  # validate icon names and output freshness
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getIconData, iconToSVG } from '@iconify/utils';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUTPUT = path.join(ROOT, 'lib', 'ui-icons.generated.js');

/**
 * Semantic icon mapping -> standard Iconify `<prefix>:<name>`.
 * General UI icons use Material Symbols Rounded (`material-symbols:*`).
 * Brand icons use Simple Icons (`simple-icons:*`).
 */
export const ICON_MAP = {
  check: 'material-symbols:check-rounded',
  left: 'material-symbols:arrow-back-rounded',
  chevron: 'material-symbols:keyboard-arrow-down-rounded',
  right: 'material-symbols:chevron-right-rounded',
  plus: 'material-symbols:add-rounded',
  copy: 'material-symbols:content-copy-outline-rounded',
  trash: 'material-symbols:delete-outline-rounded',
  up: 'material-symbols:arrow-upward-rounded',
  down: 'material-symbols:arrow-downward-rounded',
  grip: 'material-symbols:drag-indicator',
  close: 'material-symbols:close-rounded',
  palette: 'material-symbols:palette-outline',
  themeAuto: 'material-symbols:auto-mode-rounded',
  themeLight: 'material-symbols:light-mode-outline-rounded',
  themeDark: 'material-symbols:dark-mode-outline-rounded',
  out: 'material-symbols:open-in-new-rounded',
  warning: 'material-symbols:warning-outline-rounded',
  eye: 'material-symbols:visibility-outline-rounded',
  eyeOff: 'material-symbols:visibility-off-outline-rounded',
  image: 'material-symbols:image-outline-rounded',
  configuration: 'material-symbols:tune-rounded',
  ocr: 'material-symbols:document-scanner-outline-rounded',
  variables: 'material-symbols:data-object-rounded',
  settings: 'material-symbols:settings-outline-rounded',
  search: 'material-symbols:search-rounded',
  info: 'material-symbols:info-outline-rounded',
  pointer: 'material-symbols:ads-click-rounded',
  translate: 'material-symbols:translate-rounded',
  click: 'material-symbols:touch-app-outline-rounded',
  panel: 'material-symbols:view-sidebar-outline-rounded',
  history: 'material-symbols:history-rounded',
  globe: 'material-symbols:language',
  edit: 'material-symbols:edit-outline-rounded',
  backup: 'material-symbols:settings-backup-restore-rounded',
  more: 'material-symbols:more-vert-rounded',
  upload: 'material-symbols:upload-file-outline-rounded',
  retry: 'material-symbols:refresh-rounded',
  pin: 'material-symbols:push-pin-outline',
  speak: 'material-symbols:volume-up-outline-rounded',
  stop: 'material-symbols:volume-off-outline-rounded',
  clipboardImage: 'material-symbols:content-paste-search-rounded',
  screenshotRegion: 'material-symbols:screenshot-region-rounded',
  send: 'material-symbols:send-outline-rounded',
  play: 'material-symbols:play-arrow-outline-rounded',
  download: 'material-symbols:download-rounded',
  share: 'material-symbols:share-outline',
  reset: 'material-symbols:restart-alt-rounded',
  clear: 'material-symbols:cleaning-services-outline-rounded',
  code: 'material-symbols:code-rounded',
  compare: 'material-symbols:compare-arrows-rounded',
  github: 'simple-icons:github'
};

const ALLOWED_PREFIXES = new Set(['material-symbols', 'simple-icons']);

function loadCollection(prefix) {
  if (!ALLOWED_PREFIXES.has(prefix)) {
    throw new Error(`Unsupported Iconify prefix "${prefix}". Allowed: ${[...ALLOWED_PREFIXES].join(', ')}`);
  }
  return require(`@iconify-json/${prefix}/icons.json`);
}

export function buildGeneratedIconsSource() {
  const collections = new Map();
  const svgCache = new Map();
  const outputMap = {};

  for (const key of Object.keys(ICON_MAP).sort()) {
    const iconId = ICON_MAP[key];
    const parts = String(iconId).split(':');
    if (parts.length !== 2 || !parts[0] || !parts[1]) {
      throw new Error(`Invalid Iconify icon identifier "${iconId}" for key "${key}". Expected "<prefix>:<name>".`);
    }
    const [prefix, name] = parts;
    if (!svgCache.has(iconId)) {
      if (!collections.has(prefix)) collections.set(prefix, loadCollection(prefix));
      const data = getIconData(collections.get(prefix), name);
      if (!data) {
        throw new Error(`Missing Iconify icon "${iconId}" (key "${key}") in @iconify-json/${prefix}.`);
      }
      const rendered = iconToSVG(data, { height: '1em' });
      const viewBox = rendered.attributes?.viewBox;
      if (!viewBox || !rendered.body) {
        throw new Error(`Invalid SVG output produced for "${iconId}".`);
      }
      svgCache.set(iconId, { viewBox, body: rendered.body });
    }
    outputMap[key] = svgCache.get(iconId);
  }

  return [
    '/* Auto-generated by tools/generate-icons.mjs from local @iconify-json packages. Do not edit manually. */',
    `globalThis.RT_UI_ICONS = Object.freeze(${JSON.stringify(outputMap, null, 2)});`,
    ''
  ].join('\n');
}

const isCli = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isCli) {
  const checkOnly = process.argv.includes('--check');
  const next = buildGeneratedIconsSource();
  if (checkOnly) {
    let current = '';
    try {
      current = readFileSync(OUTPUT, 'utf8');
    } catch {
      console.error(`Missing generated icon bundle: ${path.relative(ROOT, OUTPUT)}. Run "npm run icons:ui".`);
      process.exit(1);
    }
    if (current !== next) {
      console.error(`Outdated generated icon bundle: ${path.relative(ROOT, OUTPUT)}. Run "npm run icons:ui".`);
      process.exit(1);
    }
    console.log(`Iconify icons verified (${Object.keys(ICON_MAP).length} semantic keys in lib/ui-icons.generated.js).`);
  } else {
    writeFileSync(OUTPUT, next, 'utf8');
    console.log(`Generated ${Object.keys(ICON_MAP).length} Iconify icons -> lib/ui-icons.generated.js.`);
  }
}
