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
// popup 专用子集：只含 popup.html / popup.js 实际用到、以及 popup.html 以普通脚本
// 加载的 lib/panel-core.js（其加载期就会读 RT_UI_ICONS）所需的语义图标。
// 与全量产物共用同一个全局名 RT_UI_ICONS，panel-core.js 无需改动即可工作。
const POPUP_OUTPUT = path.join(ROOT, 'lib', 'ui-icons.popup.generated.js');
const POPUP_ICON_SOURCES = ['popup.html', 'popup.js', 'lib/panel-core.js'];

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
  file: 'material-symbols:upload-file-outline',
  image: 'material-symbols:image-outline-rounded',
  uploadImage: 'material-symbols:image-arrow-up-outline',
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
  clipboardImage: 'material-symbols:content-paste-go',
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

/**
 * 扫描 popup 运行时实际会用到的语义图标名，保证子集不漏：
 *  1) HTML 里的 data-ui-icon="..."（含动态拼接前的静态值）；
 *  2) JS 里 dataset.uiIcon = '...' 这类赋值；
 *  3) 任意引号/模板字符串里出现的、且登记在 ICON_MAP 的语义名
 *     （覆盖 panelIcon('x') / uiIcon('x') 以及 copy→check 之类运行时切换）。
 * 只保留 ICON_MAP 中存在的键；多收只会增大子集、不会破坏运行时，漏收才会。
 * brand 是 ui-icons.js 里的内置 SVG 特判，不在 ICON_MAP，故无需进入子集。
 */
export function collectPopupIconKeys() {
  const keys = new Set();
  const add = (name) => {
    if (name && Object.hasOwn(ICON_MAP, name)) keys.add(name);
  };
  const literalRe = /["'`]([A-Za-z0-9_]+)["'`]/g;
  const dataIconRe = /data-ui-icon\s*=\s*["']?([A-Za-z0-9_]+)["']?/g;
  const datasetRe = /\.uiIcon\s*=\s*["'`]([A-Za-z0-9_]+)["'`]/g;

  for (const rel of POPUP_ICON_SOURCES) {
    let src;
    try {
      src = readFileSync(path.join(ROOT, rel), 'utf8');
    } catch {
      // 某个扫描源缺失时不致命：其余源仍能覆盖；真正缺文件会在打包/运行时暴露。
      continue;
    }
    for (const re of [dataIconRe, datasetRe, literalRe]) {
      for (const m of src.matchAll(re)) add(m[1]);
    }
  }
  return [...keys].sort();
}

function renderIconsSource(keys, banner) {
  const collections = new Map();
  const svgCache = new Map();
  const outputMap = {};

  for (const key of keys) {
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
    `/* ${banner} */`,
    `globalThis.RT_UI_ICONS = Object.freeze(${JSON.stringify(outputMap, null, 2)});`,
    ''
  ].join('\n');
}

export function buildGeneratedIconsSource() {
  return renderIconsSource(
    Object.keys(ICON_MAP).sort(),
    'Auto-generated by tools/generate-icons.mjs from local @iconify-json packages. Do not edit manually.'
  );
}

export function buildPopupIconsSource() {
  return renderIconsSource(
    collectPopupIconKeys(),
    'Auto-generated popup icon subset by tools/generate-icons.mjs. Do not edit manually. Same global RT_UI_ICONS as the full bundle; popup.html loads this subset instead of lib/ui-icons.generated.js.'
  );
}

const isCli = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isCli) {
  const checkOnly = process.argv.includes('--check');
  const targets = [
    { rel: 'lib/ui-icons.generated.js', file: OUTPUT, next: buildGeneratedIconsSource(), count: Object.keys(ICON_MAP).length },
    { rel: 'lib/ui-icons.popup.generated.js', file: POPUP_OUTPUT, next: buildPopupIconsSource(), count: collectPopupIconKeys().length }
  ];

  if (checkOnly) {
    let failed = false;
    for (const t of targets) {
      let current = '';
      try {
        current = readFileSync(t.file, 'utf8');
      } catch {
        console.error(`Missing generated icon bundle: ${t.rel}. Run "npm run icons:ui".`);
        failed = true;
        continue;
      }
      if (current !== t.next) {
        console.error(`Outdated generated icon bundle: ${t.rel}. Run "npm run icons:ui".`);
        failed = true;
      }
    }
    if (failed) process.exit(1);
    const [full, popup] = targets;
    console.log(
      `Iconify icons verified (full ${full.count} keys / ${Buffer.byteLength(full.next)} B; ` +
      `popup subset ${popup.count} keys / ${Buffer.byteLength(popup.next)} B).`
    );
  } else {
    for (const t of targets) {
      writeFileSync(t.file, t.next, 'utf8');
      console.log(`Generated ${t.count} Iconify icons (${Buffer.byteLength(t.next)} B) -> ${t.rel}.`);
    }
  }
}
