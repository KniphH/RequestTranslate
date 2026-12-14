/**
 * 设置页逻辑
 */

/* 样式表来自 lib/panel-core.js（唯一真相源，它先于 options.js 加载）：
   const { PANEL_CSS } = window.RTPanelCore; */
import {
  loadState,
  saveState,
  buildVars,
  varsToObject,
  exportState,
  importState,
  moveItem,
  moveVisibleItem,
  dropIndex,
  canTranslateImage,
  mergeConfigs,
  resetState,
  clearHistory,
  updateHistoryEntry,
  getConfig,
  DEFAULT_SETTINGS,
  normalizeSlots,
} from './lib/store.js';

/* 两个样式表都由 lib/panel-core.js 提供（普通脚本、挂在 window.RTPanelCore 上，
   options.html 里它在 options.js 之前加载）。以前是 import 两个 module，现在一处。
   原因见 lib/panel-core.js 头注：content script 不能 import，样式表必须能两边共用。 */
const { BRAND_MARK_SVG, TRIGGER_CSS, PANEL_CSS, formatBytes, resolveTriggerAppearance } = window.RTPanelCore;

/* 文案查表。lib/i18n.js 是普通脚本、在 options.html 里排在 options.js 之前；
   万一没加载，回落成中文原文 —— 设置页不能因为少一个文件就显示成 key。 */
function T(key, fallback, params) {
  const api = window.RTI18n;
  /* 与 content.js / lib/panel-core.js 的 T() 保持同一口径：语言包查不到就回落到
     内置文案，并且兜底文案里的 $1$ 也要替换。第三参数传给真实的 RTI18n.t，
     让它在「有包但缺 key」时也能用同一段兜底；不依赖它的返回值做替换。 */
  if (api && typeof api.t === 'function') {
    const got = api.t(key, params, fallback);
    if (got && got !== key) return got;
  }
  let out = fallback == null ? '' : String(fallback);
  if (params && params.length) {
    out = out.replace(/\$(\d+)\$?/g, (m, n) => {
      const v = params[Number(n) - 1];
      return v == null ? m : String(v);
    });
  }
  return out;
}

/**
 * 给「带内联标签的提示句」用：走 RTI18n 的白名单清洗（只留 b/strong/code/br/i/em，属性全丢）。
 *
 * 为什么不能一律 escapeHtml：有 7 个 key 的文案里嵌着 <code> / <b>（例如
 * 「例如 <code>data.translations[0].translatedText</code>」），转义会把标签字面显示出来。
 * 而语言包是**外部数据**，原样 innerHTML 又是注入面 —— 所以走白名单这一条中间路。
 *
 * 用法：进 innerHTML 的**文案**用 inline(T(...))；进属性的、或者纯文本，仍用 escapeHtml。
 */
function inline(html) {
  const s = String(html == null ? '' : html);
  const rt = window.RTI18n;   // 直接读全局（T() 里那个 api 是它自己的局部变量）
  return rt && typeof rt.sanitizeInlineHtml === 'function' ? rt.sanitizeInlineHtml(s) : escapeHtml(s);
}
/* 「主请求 + 后备」那套链函数住在 lib/requests.js —— 配置和 OCR 供应商共用
   （store.js 和 ocr.js 都 import 它，谁也不用反过来依赖谁）。 */
import { uid, allRequests, requestChain, requestTemplateFor, planRequestAttempts } from './lib/requests.js';
import { runRequest, previewRequest } from './lib/engine.js';
import { localizeResult } from './lib/localize.js';
import { fillUiIcons, uiIcon } from './lib/ui-icons.js';
import { bindCodeEditor, refreshCodeEditor, forgetCodeEditors } from './lib/code-editor.js';
import { newMenuItem, setSelectItems, keepSingleValue, setSingleValue, focusWhenReady, syncTooltips, bindClippedTextTooltip, showSnackbar, isCollapseOpen, setCollapseOpen, bindCollapseA11y } from './lib/mdui-helpers.js';
import { NEW_TRANSLATION_REQUEST, requestFields, updateRequestField, variableReference } from './lib/request-fields.js';
import {
  bindOptionsNavigation, bindSettingsDirectory, closeOptionsDetail, compactOptions,
  narrowOptions, openOptionsDetail, switchOptionsTab
} from './lib/options-navigation.js';
import { encryptExport, decryptExport, isEncryptedExport } from './lib/crypto.js';
import { ADAPTERS } from './lib/adapters.js';
import { BUILTIN_VAR_HINTS, VAR_HINT_KEYS, TARGET_PRESETS, orderedLangCodes, defaultTargetNames, langDisplayName, isSecretVar, modelCandidates, modelVarFor } from './lib/template.js';
import {
  toDataUrl,
  pickImageMime
} from './lib/clipboard.js';
import { TRIGGER_STYLES, TRIGGER_SVG_SAMPLE, getTriggerStyle, clampTriggerSize, parseTriggerSvg } from './lib/trigger-styles.js';
import {
  OCR_PROVIDERS,
  BUILTIN_OCR_IDS,
  normalizeOcrProvider,
  normalizeOcrItem,
  previewOcrRequest,
  runOcr,
  runImageTranslate
} from './lib/ocr.js';

/* ---- 状态 ---- */

let state = null;
let editingId = '';
let editingOcrId = '';
let saveTimer = null;
/** 保存序号：async persist 会交错，落盘前比对，过期放弃 */
let saveSeq = 0;
let pendingSaves = 0;
let externalStatePending = false;
let externalStateReading = false;
/** OCR 测试要用的那张本地图片（没选就用剪切板里的） */
let ocrTestFile = null;
/** 最后一处获得焦点的模板输入框（文字 / 图片两个框共用一排标签） */
let focusedTemplate = null;
/** 每个请求块展开还是收起（块 id → 布尔）。**没记过的一律收起（主请求也一样，
    kniph 2026-10-13 定的；判据见 foldOpen）**。纯界面状态，不进存档。 */
let blockFold = new Map();
const requestModes = new Map();

const $ = (sel) => document.querySelector(sel);

const els = {
  cfgList: $('#cfg-list'),
  cfgListFoot: $('#cfg-list-foot'),
  cfgListFootText: $('#cfg-list-foot-text'),
  btnCfgListAdjust: $('#btn-cfg-list-adjust'),
  editor: $('#editor'),
  emptyHint: $('#empty-hint'),
  name: $('#f-name'),
  // 主请求 + 后备请求都渲染在这个容器里（同一套模板，见 renderBlocks）
  blocks: $('#req-blocks'),
  btnAddFallback: $('#btn-add-fallback'),
  trigSvg: $('#s-trigsvg'),
  trigSvgMsg: $('#s-trigsvg-msg'),
  btnTrigSvgDemo: $('#btn-trigsvg-demo'),
  btnTrigSvgClear: $('#btn-trigsvg-clear'),
  preview: $('#f-preview'),
  testText: $('#test-text'),
  testResult: $('#test-result'),
  varsBody: $('#vars-body'),
  builtinBody: $('#builtin-body'),
  fileImport: $('#file-import'),
  chkEncrypt: $('#chk-encrypt'),
  panelCss: $('#s-panelcss'),
  btnPanelCssWarm: $('#btn-panelcss-warm'),
  btnPvOpen: $('#btn-pv-open'),
  btnPanelCssClear: $('#btn-panelcss-clear'),
  passDialog: $('#pass-dialog'),
  backupDialog: $('#backup-dialog'),
  langMapDialog: $('#lang-map-dialog'),
  langSelect: $('#s-lang'),
  // OCR
  ocrList: $('#ocr-list'),
  // 勾了「禁用外置 OCR」时，左栏换成这个 —— 列的是「填了图片请求模板」的配置
  imgcfgList: $('#imgcfg-list'),
  oName: $('#o-name'),
  oNote: null,
  ocrListTitle: $('#ocr-list-title'),
  ocrEditor: $('#ocr-editor'),
  ocrEmpty: $('#ocr-empty'),
  // OCR 供应商也是「主请求 + 后备」—— 和配置栏**同一套请求块**（blockHtml），只是少两项字段
  ocrBlocks: $('#ocr-blocks'),
  btnOcrAddFallback: $('#btn-ocr-add-fallback'),
  oPreview: $('#o-preview'),
  oDisabled: $('#o-disabled'),
  btnOcrRename: $('#btn-ocr-rename'),
  btnOcrNew: $('#btn-ocr-new'),
  btnOcrDuplicate: $('#btn-ocr-duplicate'),
  btnOcrDelete: $('#btn-ocr-delete'),
  ocrTestImg: $('#ocr-test-img'),
  ocrTestBtn: $('#btn-ocr-test'),
  ocrTestResult: $('#ocr-test-result'),
  oTestLabel: $('#o-test-label'),
  desktopTabs: $('#desktop-tabs'),
  mobileNavShell: $('#mobile-nav-shell'),
  mobileNav: $('#mobile-nav'),
};

/**
 * HTML 转义。**五个字符都转**（含单引号）—— 和 lib/panel-core.js 的 esc() 同一口径。
 *
 * 当前所有属性拼接都用双引号，转单引号不是必需的；但两个转义函数口径不一致的话，
 * 以后谁把某个属性改成单引号包就会漏。统一成一样，少一个需要记的约束。
 */
/* warning 有两种形状：字符串（解析器备注）和 { code, text, shape }（engine 的结构化项）。
   直接插进模板会显示 [object Object]（2026-11-15 实测），统一走这里。 */
function warnText(w) {
  if (w && typeof w === 'object') {
    const text = w.code ? T(w.code, w.text || '', w.params || []) : (w.text || '');
    return text + (w.shape || '');
  }
  return String(w == null ? '' : w);
}

function escapeHtml(s) {  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
/* ---- 启动与按需页签初始化 ---- */

const readyTabs = new Set(['configs']);
let langMapReady = false;
let currentTab = 'configs';
let settingsDir = null;
let refreshHotkeysFn = null;
let refreshActionDialog = null;
let refreshBackupDialog = null;
let refreshImportDialog = null;
let refreshPassDialog = null;
let syncUiLangSelection = null;
let builtinResizeBound = false;

function prepareScope(root, { force = false } = {}) {
  if (!root) return;
  fillUiIcons(root);
  for (const element of root.querySelectorAll('[data-ui-label]')) {
    if (!force && element.dataset.uiLabelDone) continue;
    const label = T(element.dataset.uiLabel, element.textContent.trim());
    setUiLabel(element, label);
    element.dataset.uiLabelDone = '1';
  }
  preparePasswordButtons(root);
  syncTooltips(root);
}

function tooltipFor(trigger, content) {
  const tip = document.createElement('mdui-tooltip');
  tip.className = 'options-tooltip';
  tip.content = content;
  tip.append(trigger);
  return tip;
}

function setUiLabel(element, label) {
  if (!element) return;
  element.setAttribute('aria-label', label);
  if (element.parentElement?.matches('mdui-tooltip')) element.parentElement.content = label;
  if (element.matches('mdui-switch')) {
    element.updateComplete.then(() => element.focusElement?.setAttribute('aria-label', label));
  }
}

function updateSecretButton(button, masked) {
  const icon = masked ? 'eye' : 'eyeOff';
  if (button.dataset.uiIcon !== icon || !button.firstElementChild) {
    button.dataset.uiIcon = icon;
    button.innerHTML = uiIcon(icon);
  }
  const label = masked ? T('opt_show', '显示') : T('opt_hide', '隐藏');
  setUiLabel(button, label);
  button.setAttribute('aria-pressed', String(!masked));
}

function preparePasswordButtons(root) {
  for (const field of root.querySelectorAll('mdui-text-field[toggle-password]')) {
    let button = field.querySelector('.secret-toggle');
    if (!button) {
      button = document.createElement('mdui-button-icon');
      button.className = 'secret-toggle';
      button.setAttribute('variant', 'standard');
      const tip = tooltipFor(button);
      tip.slot = 'toggle-password-button';
      field.append(tip);
      field.addEventListener('click', async event => {
        if (!button.contains(event.target)) return;
        await field.updateComplete;
        updateSecretButton(button, field.shadowRoot?.querySelector('[part="input"]')?.type !== 'text');
      });
    }
    updateSecretButton(button, field.shadowRoot?.querySelector('[part="input"]')?.type !== 'text');
  }
}

function ensureLangMapReady() {
  if (langMapReady) return false;
  langMapReady = true;
  renderLangMap();
  return true;
}

function ensureTabReady(tab) {
  if (readyTabs.has(tab)) return;
  readyTabs.add(tab);
  const panel = document.querySelector(`[data-panel="${tab}"]`);
  if (!panel) return;
  prepareScope(panel);
  bindSettingHelp(panel);
  if (tab === 'ocr') {
    renderOcrList();
    renderOcrEditor();
  } else if (tab === 'vars') {
    renderVars();
    renderBuiltinVariables();
  } else if (tab === 'settings') {
    fillTargetLangOptions();
    renderSettings();
    updateSettingHelpLabels(panel);
    settingsDir = bindSettingsDirectory(panel, key => T(key, ''), settingHelp, key => {
      if (key === 'translation') ensureLangMapReady();
      if (key === 'panel') renderPanelPreview();
      if (key === 'history') updateHistoryExpanders();
    });
  }
  window.RTI18n?.applyI18n?.(panel, { onlyMissing: true });
}

function captureCollapseOpen(selector) {
  return [...document.querySelectorAll(selector)].map(c => isCollapseOpen(c));
}

function restoreCollapseOpen(selector, states) {
  [...document.querySelectorAll(selector)].forEach((c, idx) => {
    if (idx < states.length) setCollapseOpen(c, states[idx]);
  });
}

function applyLiveLocale() {
  if (!state) return;
  const i18nApi = window.RTI18n;
  if (currentConfig()) collectEditor();
  if (currentOcrProvider()) collectOcrEditor();

  const savedTestText = els.testText ? els.testText.value : '';
  const savedTestNodes = [...els.testResult.childNodes];
  const savedTestHidden = els.testResult ? els.testResult.hidden : true;
  const savedOcrNodes = [...els.ocrTestResult.childNodes];
  const savedOcrHidden = els.ocrTestResult ? els.ocrTestResult.hidden : true;
  const savedCfgPreviewOpen = isCollapseOpen($('#panel-configs .preview-collapse'));
  const savedOcrPreviewOpen = isCollapseOpen($('#panel-ocr .preview-collapse'));
  const savedTplOpenIds = new Set(
    [...document.querySelectorAll('.req-block')]
      .filter(b => isCollapseOpen(b.querySelector('.tpl-collapse')))
      .map(b => b.dataset.id)
  );
  const savedHelpOpen = captureCollapseOpen('.help-collapse');
  const savedBuiltinOpen = captureCollapseOpen('#builtin-body .builtin-collapse');
  const varNameInput = $('#var-name');
  const varValInput = $('#var-value');
  const savedVarName = varNameInput ? varNameInput.value : '';
  const savedVarVal = varValInput ? varValInput.value : '';

  document.documentElement.lang = i18nApi?.currentPack()?.lang || 'zh-CN';
  for (const root of [document, els.desktopTabs, els.mobileNavShell]) {
    if (!root) continue;
    i18nApi?.applyI18n?.(root);
    prepareScope(root, { force: true });
  }
  for (const failure of document.querySelectorAll('#test-result .test-fold, #ocr-test-result .test-fold')) {
    const summary = failure.querySelector('.why');
    const error = failure.querySelector('.err-text');
    if (summary && error) summary.textContent = shortError(error.textContent);
  }
  updatePaletteLabels();
  updateSettingHelpLabels(document);
  refreshActionDialog?.();
  refreshBackupDialog?.();
  refreshImportDialog?.();
  refreshPassDialog?.();
  refreshHotkeysFn?.();
  syncUiLangSelection?.();

  renderConfigList();
  renderEditor();
  if (els.testText) els.testText.value = savedTestText;
  if (els.testResult) {
    els.testResult.replaceChildren(...savedTestNodes);
    els.testResult.hidden = savedTestHidden;
  }
  setCollapseOpen($('#panel-configs .preview-collapse'), savedCfgPreviewOpen);
  for (const b of document.querySelectorAll('#req-blocks .req-block')) {
    if (savedTplOpenIds.has(b.dataset.id)) setCollapseOpen(b.querySelector('.tpl-collapse'), true);
  }
  refreshSaveStatus();

  if (readyTabs.has('ocr')) {
    renderOcrList();
    renderOcrEditor();
    if (els.ocrTestResult) {
      els.ocrTestResult.replaceChildren(...savedOcrNodes);
      els.ocrTestResult.hidden = savedOcrHidden;
    }
    setCollapseOpen($('#panel-ocr .preview-collapse'), savedOcrPreviewOpen);
    for (const b of document.querySelectorAll('#ocr-blocks .req-block')) {
      if (savedTplOpenIds.has(b.dataset.id)) setCollapseOpen(b.querySelector('.tpl-collapse'), true);
    }
  }
  if (readyTabs.has('vars')) {
    renderVars();
    renderBuiltinVariables();
    if (varNameInput && !$('#vars-editor')?.hidden) varNameInput.value = savedVarName;
    if (varValInput && !$('#vars-editor')?.hidden) varValInput.value = savedVarVal;
    restoreCollapseOpen('#builtin-body .builtin-collapse', savedBuiltinOpen);
  }
  if (readyTabs.has('settings')) {
    fillTargetLangOptions();
    renderSettings();
    settingsDir?.refresh();
  } else {
    applyTheme();
  }
  restoreCollapseOpen('.help-collapse', savedHelpOpen);
}

function refreshReadyTabs() {
  renderConfigList();
  renderEditor();
  if (readyTabs.has('ocr')) {
    renderOcrList();
    renderOcrEditor();
  }
  if (readyTabs.has('vars')) {
    renderVars();
  }
  if (readyTabs.has('settings')) {
    fillTargetLangOptions();
    renderSettings();
  } else {
    applyTheme();
  }
}

init().catch((err) => {
  document.body.innerHTML =
    '<pre style="padding:24px;color:#f87171">' + inline(T('opt_err_boot', '设置页初始化失败：')) + escapeHtml(err && err.message) + '</pre>';
});

async function init() {
  /* 语言包要在**读存档之前**载入 —— 顺序反了的话每个 renderXxx 都会先按中文画一遍，
     语言包到位后再改一遍，用户看得见文字闪。两个读取并发，几乎不增加启动延迟。 */
  const i18nApi = window.RTI18n;
  const loadPack = i18nApi && i18nApi.loadPack ? i18nApi.loadPack() : Promise.resolve(null);
  const [state0] = await Promise.all([loadState(), loadPack]);
  state = state0;
  document.documentElement.lang = i18nApi?.currentPack()?.lang || 'zh-CN';

  /* HTML 里带 data-i18n / data-i18n-title / data-i18n-ph / data-i18n-label 的静态节点统一填充。 */
  if (i18nApi && i18nApi.applyI18n) i18nApi.applyI18n(document);

  editingId = state.activeConfigId;
  editingOcrId = state.ocr.activeId;

  els.oNote = document.createElement('p');
  els.oNote.id = 'o-note';
  els.oNote.className = 'hint';
  els.ocrBlocks.after(els.oNote);

  document.querySelector('.brand .mark').innerHTML = BRAND_MARK_SVG;
  bindCollapseA11y(document);
  prepareScope(document.querySelector('.top'));
  prepareScope($('#ui-lang-status'));
  prepareScope(document.getElementById('mobile-nav-shell'));
  prepareScope(document.getElementById('panel-configs'));
  for (const dialog of document.querySelectorAll('mdui-dialog')) prepareScope(dialog);

  bindOptionsNavigation(() => syncNavSelection(currentTab));
  bindPalette();
  bindTopActions();
  bindTabs();
  bindFilePicker(els.ocrTestImg);
  bindFilePicker(els.fileImport);
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
    if (state.settings.theme === 'auto') applyTheme();
  });
  bindConfigList();
  bindEditor();
  bindTitleEdit();
  bindOcr();
  bindVars();
  bindSettings();
  bindImportExport();
  bindUiLang();
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !changes.state) return;
    externalStatePending = true;
    syncExternalState();
  });

  renderConfigList();
  renderEditor();
  applyTheme();
  setSaveStatus(() => T('opt_ui_saved', '已保存'), true);
  if (i18nApi && i18nApi.applyI18n) i18nApi.applyI18n($('#panel-configs'), { onlyMissing: true });
  bindSettingHelp($('#panel-configs'));
}

/* ---- Tab & Navigation Bar (共享单一导航状态) ---- */

function syncNavSelection(tab) {
  const desktopTabs = els.desktopTabs;
  const mobileNav = els.mobileNav;
  for (const host of [desktopTabs, mobileNav]) {
    if (!host) continue;
    if (host.value !== tab) setSingleValue(host, tab);
    for (const item of host.querySelectorAll('[data-tab]')) {
      const on = item.dataset.tab === tab;
      item.classList.toggle('is-active', on);
      item.active = on;
      if (host === desktopTabs) {
        item.setAttribute('aria-selected', String(on));
        item.tabIndex = on ? 0 : -1;
      }
      if (on) item.setAttribute('aria-current', 'page');
      else item.removeAttribute('aria-current');
    }
  }
}

function activateTab(tab) {
  if (!tab) return;
  const panels = [...document.querySelectorAll('.tabpanel')];
  const targetIndex = panels.findIndex(panel => panel.dataset.panel === tab);
  const targetPanel = panels[targetIndex];
  if (!targetPanel) return;
  const changedTab = tab !== currentTab;
  if (!changedTab && !(narrowOptions.matches && targetPanel.classList.contains('show-detail'))) return;
  const previousIndex = panels.findIndex(panel => panel.dataset.panel === currentTab);
  const previous = panels[previousIndex];
  currentTab = tab;
  ensureTabReady(tab);
  syncNavSelection(tab);
  if (changedTab) {
    if (previous?.contains(document.activeElement)) {
      const nav = narrowOptions.matches ? els.mobileNav : els.desktopTabs;
      focusWhenReady(nav.querySelector(`[data-tab="${tab}"]`), { preventScroll: true });
    }
    switchOptionsTab(previous, targetPanel, previous ? Math.sign(targetIndex - previousIndex) : 0);
  } else {
    closeOptionsDetail(targetPanel);
  }
  if (tab === 'configs') renderConfigList();
  if (tab === 'ocr' && state.ocr && state.ocr.disabled) {
    renderImageConfigList();
    renderOcrPreview();
  }
  if (tab === 'settings') renderPanelPreview();
}

function bindTabs() {
  const desktopTabs = els.desktopTabs;
  const mobileNavShell = els.mobileNavShell;
  const mobileNav = els.mobileNav;

  const onNavClick = (e) => {
    const item = e.target.closest('[data-tab]');
    if (!item) return;
    activateTab(item.dataset.tab);
  };
  desktopTabs?.addEventListener('click', onNavClick);
  mobileNavShell?.addEventListener('click', onNavClick);

  for (const host of [desktopTabs, mobileNav]) {
    host?.addEventListener('change', () => {
      if (host.dataset.rtSyncing === '1') return;
      if (host.value && host.value !== currentTab) activateTab(host.value);
    });
  }

  desktopTabs?.addEventListener('keydown', (e) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
    const tabs = [...desktopTabs.querySelectorAll('mdui-tab')];
    const at = tabs.findIndex(t => t.dataset.tab === currentTab);
    if (at < 0) return;
    const next = e.key === 'Home' ? 0
      : e.key === 'End' ? tabs.length - 1
      : (at + (e.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
    e.preventDefault();
    focusWhenReady(tabs[next]);
    activateTab(tabs[next].dataset.tab);
  });

  syncNavSelection(currentTab);
}

function bindFilePicker(input) {
  const picker = input.closest('.file-picker');
  const name = picker.querySelector('[data-file-name]');
  const fullName = picker.querySelector('.file-full-name');
  const clear = picker.querySelector('[data-file-clear]');
  const closeName = () => {
    fullName.hidden = true;
    name.setAttribute('aria-expanded', 'false');
  };
  input.addEventListener('change', () => {
    const file = input.files[0];
    picker.toggleAttribute('data-chosen', !!file);
    picker.querySelector('[data-file-placeholder]').hidden = !!file;
    clear.hidden = name.hidden = !file;
    name.textContent = fullName.textContent = file?.name || '';
    closeName();
  });
  name.addEventListener('click', () => {
    fullName.hidden = !fullName.hidden;
    name.setAttribute('aria-expanded', String(!fullName.hidden));
  });
  clear.addEventListener('click', () => {
    input.value = '';
    input.dispatchEvent(new Event('change', {bubbles: true}));
    input.focus();
  });
  picker.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !fullName.hidden) closeName();
  });
  document.addEventListener('click', event => {
    if (!picker.contains(event.target)) closeName();
  });
}

/* ---- 配置列表 ---- */

/** 「面板显示条数」的取值范围（1~4）。**只在这里写一次** ——
 *  原来这个夹取散在 6 处（store 归一化 / 设置页读 / 写 / 两处业务判断 / 预览），
 *  改上限时漏一处就会打架（kniph 2026-10-17 通读时指出）。 */
const SLOT_MIN = 1;
const SLOT_MAX = 4;
const clampSlots = (v) => Math.min(SLOT_MAX, Math.max(SLOT_MIN, Math.round(Number(v)) || SLOT_MIN));

/** 改这些设置会直接影响面板外观 → 触发预览重画 */
const PREVIEW_KEYS = new Set(['fontSize', 'panelWidth', 'panelHeight', 'srcMaxHeight', 'panelMaxHeight', 'panelCss']);

/**
 * 「配置变了」之后的统一收尾：重画左栏 + 重画编辑器 + 落盘。
 *
 * 这三步在 4 处（新建 / 删除 / 切选中 / 改名）连着出现 —— 抽出来，
 * 以后多一个「跟着配置变」的面板只改这一处，不会漏（kniph 2026-10-17 通读）。
 *
 * `save` 传 false 时只重画不落盘（调用方自己已经在存 / 不想立刻存）。
 */
function refreshConfigViews(save = true) {
  renderConfigList();
  renderEditor();
  if (save) persist();
}

function renderConfigCompareFooter(compareCount) {
  const foot = els.cfgListFoot;
  if (!foot) return;
  const compareEnabled = clampSlots(state.settings.panelSlots) > 1;
  foot.hidden = !compareEnabled;
  if (!compareEnabled) return;
  if (els.cfgListFootText) {
    els.cfgListFootText.textContent = T('opt_compare_footer', '面板显示 | $1$ 条结果', [String(compareCount)]);
  }
}

function syncCompareViews() {
  syncSlotsHint();
  renderConfigList();
  if (readyTabs.has('ocr') && state.ocr?.disabled) {
    renderImageConfigList();
  }
}

function renderConfigList() {
  const total = state.configs.length;
  $('#cfg-count').textContent = total;
  els.cfgList.innerHTML = '';
  syncSlotsHint();
  const compareEnabled = clampSlots(state.settings.panelSlots) > 1;
  const validIds = new Set(state.configs.map((c) => c.id));
  const compareSet = new Set(compareEnabled ? slotConfigIds().filter((id) => validIds.has(id)) : []);

  state.configs.forEach((cfg, idx) => {
    els.cfgList.appendChild(sortableRow({
      id: cfg.id,
      name: cfg.name,
      sub: cfg.adapter ? adapterLabel(cfg.adapter) : summarizeUrl(cfg.request, T('opt_empty', '空')),
      active: cfg.id === editingId,
      inCompare: compareSet.has(cfg.id),
      index: idx,
      total,
      listEl: els.cfgList,
      onSelect: () => selectConfig(cfg.id),
      onMove: moveConfig,
      onAddToCompare: compareEnabled ? toggleSlotConfig : null,
      onRemoveFromCompare: compareEnabled ? (cid) => toggleSlotConfig(cid, { force: false }) : null
    }));
  });
  renderConfigCompareFooter(compareSet.size);
}

/** 当前参与对比的配置 id（存档里的 slotConfigs；空表 = 只用当前选中那条） */
function slotConfigIds() {
  return Array.isArray(state.settings.slotConfigs) ? state.settings.slotConfigs : [];
}

/* 图片直传那一屏的对比名单**单独一份**（settings.imageSlotConfigs）。
   和文字那份互不覆盖：两屏各有各的池子（文字=全部配置，图片=填了图片模板的），
   共用一份的话来回切一次就把对方的组合顶掉了（2026-10-18）。 */
function imgSlotConfigIds() {
  return Array.isArray(state.settings.imageSlotConfigs) ? state.settings.imageSlotConfigs : [];
}

/**
 * 把一条配置加入 / 移出对比集合。
 *
 * **多条可以同时亮** —— 这就是「显示 X 条」的那个 X（kniph 2026-10-17 定的：
 * 以前列表里只能亮一条 = 单选，现在要能亮 X 条）。
 * 上限跟着「面板显示条数」走：满了再加就顶掉最前面那条（和面板里的规矩一致）。
 * 全空 = 只用当前选中的那条（老行为，升级看不出变化）。
 *
 * **存下来的顺序始终按配置列表的顺序排**（kniph 2026-10-17：面板的默认顺序要和
 * 设置里一样）—— 所以写入前统一过一遍 `sortByConfigOrder`，而不是按点击先后 append。
 */
/**
 * 把一条**图片配置**加入 / 移出「图片直传」那一屏的对比集合。
 *
 * 和 toggleSlotConfig 同形，只有两点不同：名单存在 `imageSlotConfigs`、
 * 上限仍跟着「面板显示条数」。重画的是图片配置那个列表。
 */
/**
 * 亮/灭一条对比配置。**文字和图片两份名单共用这一套**。
 *
 * 以前是两份手抄（toggleSlotConfig / toggleImgSlotConfig），已分叉三处：
 * 排序（sortByConfigOrder vs order.indexOf）、保存（persist vs scheduleSave）、
 * 状态提示（有无）—— 正是「加语言那次静默回退」的同类代价。
 *
 * @param {"text"|"image"} kind  哪一份名单
 * @param {string} id             配置 id
 * @param {object} [opts]
 * @param {boolean} [opts.force]  明确要亮(true)/灭(false)；不给就切换
 * @param {boolean} [opts.redraw] 默认重画；左键那条路传 false 避免闪
 */
function toggleSlot(kind, id, opts) {
  const max = clampSlots(state.settings.panelSlots);
  if (max <= 1) return;
  const redraw = !(opts && opts.redraw === false);
  const isImg = kind === 'image';
  const cur = isImg ? imgSlotConfigIds() : slotConfigIds();
  const has = cur.includes(id);
  const force = opts && typeof opts.force === 'boolean' ? opts.force : !has;
  let next;
  if (force) {
    if (has) return;
    next = [...cur, id];
    if (next.length > max) next = next.slice(next.length - max);   // 顶掉最早那条
  } else {
    if (!has) return;
    next = cur.filter((x) => x !== id);
  }
  next = sortByConfigOrder(next);   // 面板默认顺序要跟设置页列表一致
  if (isImg) state.settings.imageSlotConfigs = next;
  else state.settings.slotConfigs = next;
  if (isImg) renderImageConfigList();
  else if (redraw) renderConfigList();
  else renderConfigCompareFooter(next.length);
  persist(false);
  if (!isImg) {
    setSaveStatus(() => next.length
      ? T('opt_compare', '面板显示 | $1$ 条结果', [String(next.length)])
      : T('opt_compare_cleared', '已清空结果列表'));
  }
}

function toggleImgSlotConfig(id, opts) { toggleSlot('image', id, opts); }
function toggleSlotConfig(id, opts) { toggleSlot('text', id, opts); }

/** 把一组配置 id 按**设置页列表的当前顺序**排好（面板默认顺序靠它和设置一致） */
function sortByConfigOrder(ids) {
  const order = new Map(state.configs.map((c, i) => [c.id, i]));
  return ids.slice().sort((a, b) => (order.get(a) ?? 1e9) - (order.get(b) ?? 1e9));
}

/** 条数改了之后，把超出的对比项裁掉 */
function syncSlotsHint() {
  const max = clampSlots(state.settings.panelSlots);
  const validIds = new Set(state.configs.map((c) => c.id));
  const cur = slotConfigIds().filter((id) => validIds.has(id));
  state.settings.slotConfigs = cur.length > max ? cur.slice(cur.length - max) : cur;
  const imgCur = imgSlotConfigIds().filter((id) => validIds.has(id));
  state.settings.imageSlotConfigs = imgCur.length > max ? imgCur.slice(imgCur.length - max) : imgCur;
}

/**
 * 列表里的一行 = 手柄 + 可点的主体 + 上下移。
 *
 * **三处左栏共用**（「配置」栏 / OCR 供应商 / 图片配置）—— 长得一样、操作也一样，
 * 各写一套迟早长歪（OCR 供应商那份原来是自己拼的裸按钮，行宽和另外两处都不一样）。
 * 只有手柄是拖拽源：整行可拖会跟「点一下选中」抢鼠标。
 *
 * 三处一律**都能排**（kniph 2026-10-14：「连排序的用处也统一」）。原来供应商那栏是
 * 「顺序没意义 → 摆两个同宽空位对齐」的特例，留着它就会长歪 —— 干脆没有这个分支。
 */
function sortableRow({ id, name, sub, active, inCompare, index, total, listEl, onSelect, onMove, onAddToCompare, onRemoveFromCompare }) {
  const row = document.createElement('div');
  row.className = 'cfg-row' + (active ? ' current' : '') + (inCompare ? ' in-compare' : '');
  row.dataset.id = id;

  const rowRipple = document.createElement('mdui-ripple');
  rowRipple.className = 'cfg-row-ripple';

  const grip = document.createElement('mdui-button-icon');
  grip.variant = 'standard';
  grip.className = 'cfg-grip';
  grip.innerHTML = uiIcon('grip');
  const orderLabel = T('opt_ui_order', '拖动或点按排序');
  grip.setAttribute('aria-label', orderLabel + ' | ' + name);
  grip.setAttribute('aria-expanded', 'false');
  grip.disabled = total < 2;
  grip.addEventListener('click', event => {
    event.stopPropagation();
    if (event.detail && grip.dataset.dragged) return;
    const open = !row.classList.contains('order-open');
    listEl.querySelector('.order-open')?.classList.remove('order-open');
    listEl.querySelector('[aria-expanded="true"]')?.setAttribute('aria-expanded', 'false');
    row.classList.toggle('order-open', open);
    grip.setAttribute('aria-expanded', String(open));
    if (open && event.detail === 0) row.querySelector('.cfg-mv-btn:not([disabled])')?.focus();
  });

  const order = document.createElement('span');
  order.slot = 'icon';
  order.className = 'order';
  order.textContent = String(index + 1).padStart(2, '0');

  const btn = document.createElement('mdui-list-item');
  btn.rounded = true;
  btn.noRipple = true;
  btn.headlineLine = 1;
  btn.descriptionLine = 1;
  btn.active = Boolean(active);
  // is-active = 正在编辑的那条（永远只有一条）；in-compare = 参与对比（可以多条）
  btn.className = 'cfg-item' + (active ? ' is-active' : '') + (inCompare ? ' in-compare' : '');

  const nameEl = document.createElement('span');
  nameEl.className = 'name';
  const nameText = document.createElement('span');
  nameText.className = 'cfg-name-text';
  nameText.textContent = name || T('opt_unnamed', '未命名');
  const nameTip = tooltipFor(nameText);
  nameTip.classList.add('cfg-name-tooltip');
  bindClippedTextTooltip(nameTip, () => nameText.scrollWidth > nameText.clientWidth ? nameText.textContent : '');
  nameEl.append(nameTip);
  if (inCompare) {
    const compareLabel = T('opt_compare_badge', '在面板中显示结果');
    const removeHint = T('opt_compare_remove_hint', '右键此条目可移出');
    const badge = document.createElement('span');
    badge.className = 'cfg-compare-badge';
    badge.setAttribute('role', 'img');
    badge.setAttribute('aria-label', compareLabel);
    badge.innerHTML = uiIcon('compare');
    const tip = tooltipFor(badge, `${compareLabel} | ${removeHint}`);
    tip.classList.add('cfg-compare-tip');
    tip.placement = 'top';
    nameEl.append(tip);
  }

  const subEl = document.createElement('span');
  subEl.slot = 'description';
  subEl.className = 'sub';
  subEl.textContent = sub;

  btn.setAttribute('aria-pressed', String(active));
  btn.append(order, nameEl, subEl);
  const activate = () => {
    if (!inCompare && typeof onAddToCompare === 'function') {
      onAddToCompare(id, { redraw: false });
    }
    if (typeof onSelect === 'function') onSelect();
  };
  btn.addEventListener('click', activate);
  btn.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      activate();
    }
  });
  if (typeof onRemoveFromCompare === 'function') {
    btn.addEventListener('contextmenu', (e) => {
      if (!inCompare) return;
      e.preventDefault();
      onRemoveFromCompare(id);
    });
  }

  /* Full-row M3 state feedback (Hover / Focus / Pressed) on .cfg-row via single mdui-ripple */
  row.addEventListener('pointerenter', (e) => {
    if (e.pointerType !== 'mouse') return;
    row.classList.add('is-hover');
    rowRipple.startHover?.();
  });
  row.addEventListener('pointerleave', () => {
    row.classList.remove('is-hover');
    rowRipple.endHover?.();
  });
  btn.addEventListener('focus', () => {
    if (!btn.matches(':focus-visible')) return;
    row.setAttribute('focus-visible', '');
    rowRipple.startFocus?.();
  });
  btn.addEventListener('blur', () => {
    row.removeAttribute('focus-visible');
    rowRipple.endFocus?.();
  });
  btn.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    row.classList.add('is-pressed');
    rowRipple.startPress?.(e);
    const finish = () => {
      row.classList.remove('is-pressed');
      rowRipple.endPress?.();
      btn.removeEventListener('pointerup', finish);
      btn.removeEventListener('pointercancel', finish);
      btn.removeEventListener('pointerleave', finish);
    };
    btn.addEventListener('pointerup', finish);
    btn.addEventListener('pointercancel', finish);
    btn.addEventListener('pointerleave', finish);
  });

  const mv = document.createElement('div');
  mv.className = 'cfg-mv';
  mv.append(
    moveButton({ listEl, id, name, index, delta: -1, total, onMove }),
    moveButton({ listEl, id, name, index, delta: 1, total, onMove })
  );

  row.append(rowRipple, tooltipFor(grip, orderLabel), btn, mv);
  return row;
}

/** 上移 / 下移按钮。头尾各禁用一边，省得点了没反应还不知道为什么 */
function moveButton({ listEl, id, name, index, delta, total, onMove }) {
  const b = document.createElement('mdui-button-icon');
  b.variant = 'standard';
  b.className = 'cfg-mv-btn';
  b.dataset.mv = String(delta);
  b.innerHTML = uiIcon(delta < 0 ? 'up' : 'down');
  b.disabled = delta < 0 ? index === 0 : index === total - 1;
  const label = delta < 0 ? T('opt_move_up_word', '上移') : T('opt_move_down_word', '下移');
  b.setAttribute('aria-label', `${label} ${name || T('opt_unnamed', '未命名')}`);

  b.addEventListener('click', (e) => {
    e.stopPropagation();
    onMove(id, index + delta);
    const moved = listEl.children[index + delta];
    const same = moved?.querySelector(`[data-mv="${delta}"]:not([disabled])`);
    const alternate = moved?.querySelector('.cfg-mv-btn:not([disabled])');
    (narrowOptions.matches ? moved?.querySelector('.cfg-grip') : same || alternate) &&
      focusWhenReady(narrowOptions.matches ? moved?.querySelector('.cfg-grip') : same || alternate, {preventScroll: true});
  });
  return tooltipFor(b, label);
}

/**
 * 请求块的公共点击行为 —— **配置栏和 OCR 栏共用**（两栏的块是同一个 `blockHtml` 画的）。
 *
 * 两件事：
 *   1. **点块头折叠 / 展开**（整条标题栏，和页面上所有 `<details>` 一个手势）。
 *      右上角那枚 ▾ 只是**指示器**：它仍是 button（键盘要有个能 Tab 到的东西），
 *      点它照样冒泡到这条路上，不会再单独折一次。勾选 / ↑↓× 是块头里的控件，碰它们不折叠。
 *   2. 后备块的 ↑↓×：挪位置、删掉。名字按位置现算（存档里不存 `name`，见 `allRequests`）。
 *
 * `collect()` 把界面写回数据（返回顶层那条），`render()` 按新数据重画 + 刷预览。
 * 以前这两套逻辑在配置栏里写死，OCR 栏要再抄一份 —— 那就是「OCR 只能填一条请求」的由来。
 *
 * ⚠️ 解构的参数放**第一个**（`{ collect, render }, container`）：`check-globals` 只认
 * `function f({ a, b })` 这种「花括号紧跟在括号后」的写法，放第二个参数它就把
 * `collect` / `render` 报成「没定义」（`moveButton({ … })` 同一个原因，见 TESTING.md）。
 */
/** 请求块的输入事件（打字 / 下拉 / 勾选框）。
    请求块是动态画的 → 事件全挂容器上（委托），别在每个块上各挂一遍。
    两栏是同一个 `blockHtml` 画的，这套委托也共用一份 —— 只差 `after` 里各刷新什么。 */
function bindBlockInputs(container, after) {
  const applyRequestField = (field) => {
    const block = field.closest('.req-block');
    const box = block.querySelector('.rb-request');
    const next = updateRequestField(box.value, requestFields(box.value, container === els.ocrBlocks), field.dataset.requestField, field.value);
    const message = next === null ? T('opt_request_field_invalid', '这个值无法写入当前模板。') : '';
    field.setCustomValidity?.(message);
    if (message) field.setAttribute('aria-invalid', 'true');
    else field.removeAttribute('aria-invalid');
    block.querySelector('.basic-error').textContent = block.querySelector('[data-request-field][aria-invalid=true]')?.validationMessage || '';
    if (next === null) return false;
    box.value = next;
    refreshCodeEditor(box);
    if (field.type === 'password') field.helper = fieldReference(field.value);
    block.querySelector('.rb-sub').textContent = blockSummary(readBlock(block), 'request');
    return true;
  };
  container.addEventListener('input', (e) => {
    const field = e.target;
    if (field.classList.contains('request-modes')) return;
    if (field.hasAttribute('data-request-field')) {
      if (!applyRequestField(field)) return;
    }
    if (field.classList.contains('rb-request')) {
      const node = field.closest('.req-block');
      const b = readBlock(node);
      node.querySelector('.rb-sub').textContent = blockSummary(b, b.kind);
      paintRequestView(node, 'advanced');
    }
    after();
  });
  container.addEventListener('change', (e) => {
    const t = e.target;
    if (t.classList.contains('request-modes')) {
      if (!keepSingleValue(t, 'basic')) return;
      const block = t.closest('.req-block');
      const invalid = block.querySelector('[data-request-field][aria-invalid=true]');
      if (invalid) {
        setSingleValue(t, 'basic');
        invalid.reportValidity?.();
        return;
      }
      paintRequestView(block, t.value);
      return;
    }
    if (t.matches('mdui-select[data-request-field]')) {
      if (!keepSingleValue(t)) return;
      if (!applyRequestField(t)) return;
      after();
      return;
    }
    if (t.classList.contains('rb-mode')) {
      if (!keepSingleValue(t, 'auto')) return;
      after();
      return;
    }
    if (t.classList.contains('rb-enable')) {
      // 勾掉了整块压暗：一眼看出这条不参与
      t.closest('.req-block').classList.toggle('rb-off', !t.checked);
      after();
    }
  });
}

function bindBlockActions({ collect, render }, container) {
  container.addEventListener('change', (e) => {
    if (!e.target.classList?.contains('rb-collapse')) return;
    const node = e.target.closest('.req-block');
    if (node) blockFold.set(node.dataset.id, isCollapseOpen(e.target));
  });

  container.addEventListener('click', async (e) => {
    const btn = e.target.closest('mdui-button-icon, mdui-button, button');
    if (!btn || btn.classList.contains('rb-fold')) return;
    const node = btn.closest('.req-block');
    if (!node) return;
    const cfg = collect();
    if (!cfg) return;
    const i = (cfg.fallbacks || []).findIndex((f) => f.id === node.dataset.id);

    if (btn.classList.contains('rb-del') && i >= 0) {
      const item = cfg.fallbacks[i];
      if (item.request.trim() && !await confirmAction(() => T('opt_delete_request', '删除后备请求'),
        () => T('opt_confirm_del_backup', '删掉「后备 $1$」？此操作不可撤销。', [String(i + 1)]), () => T('opt_delete_action', '删除'))) return;
      cfg.fallbacks.splice(i, 1);
      blockFold.delete(item.id);
    } else if (btn.classList.contains('rb-up') && i > 0) {
      // moveItem 返回新数组（它不改原数组），别忘了接回来
      cfg.fallbacks = moveItem(cfg.fallbacks, i, i - 1);
    } else if (btn.classList.contains('rb-down') && i >= 0 && i < cfg.fallbacks.length - 1) {
      cfg.fallbacks = moveItem(cfg.fallbacks, i, i + 1);
    } else {
      return; // 点的是别的按钮，没有可处理的
    }

    /* 上/下移之后把焦点还给同一个位置的同名按钮（左栏 moveButton 的先例）——
       整批重画会掉焦点，键盘用户连按第二下 ↑ 得重新 Tab 一长串。删除不用还（那条没了）。 */
    const movedBtn = btn.classList.contains('rb-up') || btn.classList.contains('rb-down');

    render();
    persist();

    if (movedBtn) {
      const again = container.querySelector(
        `.req-block[data-id="${node.dataset.id}"] .rb-${btn.classList.contains('rb-up') ? 'up' : 'down'}`
      );
      if (again) focusWhenReady(again);
    }
  });
}

/** 把一条配置挪到新位置（`to` 是**完整数组**里、移除之后的坐标），重渲染 + 落盘 */
function moveConfig(id, to) {
  flushEditor();
  const from = state.configs.findIndex((c) => c.id === id);
  if (from < 0) return false;
  const next = moveItem(state.configs, from, to);
  if (next === state.configs) return false; // 原地没动
  state.configs = next;
  /* 配置顺序变了 → **两份对比名单都要跟着重排**（面板默认顺序 = 设置里的顺序）。
     以前只重排了文字那份，图片那份拖完还是老次序（第七版 §3 指出）。 */
  state.settings.slotConfigs = sortByConfigOrder(slotConfigIds());
  state.settings.imageSlotConfigs = sortByConfigOrder(imgSlotConfigIds());
  renderConfigList();
  persist();
  return true;
}

/** 指针落在哪一行、上半区还是下半区。用坐标算，不做命中测试 ——
    拖动时指针是「抓」在手柄上的，elementFromPoint 只会把手柄自己还回来 */
function dropSpot(listEl, y, itemSel) {
  const rows = [...listEl.querySelectorAll(itemSel)];
  if (!rows.length) return null;
  for (const row of rows) {
    const b = row.getBoundingClientRect();
    if (y < b.bottom) return { row, after: y > b.top + b.height / 2 };
  }
  // 拖到列表下方的空白处 = 放到最后
  return { row: rows[rows.length - 1], after: true };
}

/**
 * 拖动排序（三个左栏 + 变量卡片共用）。
 *
 * 用 pointer 事件而不是 HTML5 的 `draggable` —— 后者在触屏上不触发，原生拖影也脏；
 * 代价是插入指示线得自己画（见 options.css）。
 * `applyMove(id, to)` 的 `to` 是**屏幕上这个列表**里的下标（「图片配置」是过滤视图的，自己再换算）。
 *
 * `opts.grid` = 变量卡片那种**二维网格**：一行的卡 Y 相同，按 Y 算落点会分不清落在哪一列，
 * 所以改成「离指针最近的卡 + 它左半边还是右半边」。同一个函数，不另写第二套。
 */
function bindSortDrag(listEl, applyMove, opts = {}) {
  const ITEM = opts.itemSel || '.cfg-row';
  const GRIP = opts.gripSel || '.cfg-grip';
  const isGrid = !!opts.grid;
  let drag = null; // { id, pointerId, y0, y, x, moved }

  const clearMarks = () => {
    for (const row of listEl.querySelectorAll(ITEM)) {
      row.classList.remove('dragging', 'drop-before', 'drop-after');
    }
  };

  /** 网格落点：离指针最近的卡，看指针在它左半边还是右半边。
      找不到（指针在所有卡外面）就退回按 Y 找第一行 —— 至少给个能落的地方。 */
  const gridSpot = (x, y) => {
    const cards = [...listEl.querySelectorAll(ITEM)];
    if (!cards.length) return null;
    let best = null;
    let bestD = Infinity;
    for (const c of cards) {
      const b = c.getBoundingClientRect();
      // 指针到卡片矩形中心的距离（卡片小，用中心比用边距准）
      const d = Math.hypot(x - (b.left + b.width / 2), y - (b.top + b.height / 2));
      if (d < bestD) {
        bestD = d;
        best = { row: c, after: x > b.left + b.width / 2 };
      }
    }
    return best;
  };

  const spotAt = (x, y) => (isGrid ? gridSpot(x, y) : dropSpot(listEl, y, ITEM));

  listEl.addEventListener('pointerdown', (e) => {
    const grip = e.target instanceof Element ? e.target.closest(GRIP) : null;
    if (!grip || grip.disabled || e.button !== 0 || !narrowOptions.matches) return;
    delete grip.dataset.dragged;
    e.preventDefault(); // 别顺手选中文字，也别触发浏览器自己的选择 / 拖拽
    drag = {
      grip,
      id: grip.closest(ITEM).dataset.id,
      pointerId: e.pointerId,
      y0: e.clientY,
      x0: e.clientX,
      y: e.clientY,
      x: e.clientX,
      moved: false
    };
    try {
      grip.setPointerCapture(e.pointerId);
    } catch {
      /* 拿不到指针也不影响：pointermove 照样会冒泡上来 */
    }
  });

  listEl.addEventListener('pointermove', (e) => {
    if (!drag || e.pointerId !== drag.pointerId) return;
    drag.y = e.clientY;
    drag.x = e.clientX;
    // 先给个抖动阈值：只是点了一下手柄、手晃了 2px，不该算拖动
    if (!drag.moved) {
      // 网格里两个方向都算位移 —— 只想横着换列（同一行内挪）也算拖动
      const d = isGrid
        ? Math.hypot(e.clientX - drag.x0, e.clientY - drag.y0)
        : Math.abs(e.clientY - drag.y0);
      if (d < 4) return;
      drag.moved = true;
      drag.grip.dataset.dragged = 'true';
      listEl.classList.add('is-dragging');
    }

    const navTop = $('.bottom-nav')?.getBoundingClientRect().top ?? innerHeight;
    if (e.clientY < 26) window.scrollBy(0, -12);
    else if (e.clientY > navTop - 26 && e.clientY < navTop) window.scrollBy(0, 12);
    const spot = spotAt(e.clientX, e.clientY);
    clearMarks();
    if (!spot) return;
    spot.row.classList.add(spot.after ? 'drop-after' : 'drop-before');
    const self = listEl.querySelector(`[data-id="${drag.id}"]`);
    if (self) self.classList.add('dragging');
  });

  const finish = () => {
    if (!drag) return;
    const d = drag;
    drag = null;
    listEl.classList.remove('is-dragging');
    clearMarks();
    if (!d.moved) return; // 只是点了一下手柄，什么都没发生

    const listBounds = listEl.getBoundingClientRect();
    if (d.x < listBounds.left || d.x > listBounds.right || d.y < listBounds.top || d.y > listBounds.bottom) return;
    const spot = spotAt(d.x, d.y);
    if (!spot) return;
    const ids = [...listEl.querySelectorAll(ITEM)].map((r) => r.dataset.id);
    const to = dropIndex(ids, d.id, spot.row.dataset.id, spot.after);
    if (to < 0) return;
    applyMove(d.id, to);
  };

  listEl.addEventListener('pointerup', finish);
  // 指针拖到列表外面才松手时也要收尾 —— 万一 setPointerCapture 没成功，
  // 事件就落不到 listEl 上了，drag 会一直挂着，下一次 pointermove 会接着上次的拖
  window.addEventListener('pointerup', finish);
  const abort = () => {
    if (!drag) return;
    drag = null;
    listEl.classList.remove('is-dragging');
    clearMarks();
  };
  listEl.addEventListener('pointercancel', abort);
  window.addEventListener('pointercancel', abort);
}

/** 列表里那行小字：请求模板里第一个 URL，够认人就行。
    `empty` 是「没填」时那句提示，两处用词不同（翻译配置 / OCR 供应商）。 */
function summarizeUrl(text, empty) {
  const m = String(text || '').match(/https?:\/\/[^\s'"\\]+/);
  if (!m) return empty;
  let url;
  try { url = new URL(m[0]).host; } catch { return empty; }
  return url.length > 40 ? url.slice(0, 40) + '…' : url;
}

function selectConfig(id) {
  const listScroll = window.scrollY;
  flushEditor();
  editingId = id;
  state.activeConfigId = id;
  refreshConfigViews();
  openOptionsDetail(els.editor.closest('.tabpanel'), listScroll);
}

/* ---- 编辑器 ---- */

function currentConfig() {
  return state.configs.find((c) => c.id === editingId) || null;
}

/* ---- 请求块（主请求 + 后备请求，同一套控件） ---- */

/* 一块「请求」长什么样：类型 / 适配器 / 请求模板 / 图片模板 / 响应格式 / 提取路径。
   主请求和后备请求**就是同一种东西**，所以只写一个模板 —— 两处各维护一份的话，
   将来加个字段必然只加一边（这插件栽过：语言映射表手抄了两份）。 */

/* 这里原来有一个「类型」下拉：自定义请求 / 内置适配器。**已删掉**（kniph 2026-10-13）：
   内置适配器只有 Bing 一个，而且只有内置预设 `builtin-bing` 会用上它；用户自己加、自己改的
   配置**全都是自定义请求**。既然只有一个「不是自定义」的选项，那个下拉就不值一行控件 ——
   「这块是什么」改成**从数据上看**：条目带 `adapter` 就是内置通道，否则就是请求模板
   （见 `blockHtml` 的 `isAdapter`）。哪天有第二个适配器了再把它请回来。 */
const MODE_OPTIONS = [
  { v: 'auto', t: '自动识别', k: 'opt_mode_auto' },
  { v: 'sse', t: 'SSE 事件流', k: 'opt_mode_sse' },
  { v: 'json', t: '整体 JSON', k: 'opt_mode_json' },
  { v: 'text', t: '纯文本', k: 'opt_mode_text' }
];

function menuItemsHtml(list) {
  return list
    .map((o) => `<mdui-menu-item value="${escapeHtml(o.v)}">${escapeHtml(o.k ? T(o.k, o.t) : o.t)}</mdui-menu-item>`)
    .join('');
}

/* 请求模板里那排占位符标签。**配置栏和 OCR 栏同一套机制**（标签长在请求块里面，
   点一下插到**这一段自己**的模板里），只是两栏能用的占位符不一样。
   以前配置栏那排是 pane 级的（插进「光标所在的框」，得先点一下框）、OCR 那排在块里 ——
   两套位置，kniph 2026-10-14 要求统一到块里面。 */
const MODEL_CHIP = { ins: '{{model}}', t: '“变量”页中的 model', k: 'opt_chip_model' };
const CHIPS = [
  { ins: '{{text}}', t: '选中/待翻译的文本', k: 'opt_chip_text' },
  { ins: '{{target}}', t: '设置里的目标语言，原样搬过来 (给聊天模型看)', k: 'opt_chip_target' },
  {
    ins: '{{targetCode}}',
    k: 'opt_chip_targetcode',
      t: T('opt_chip_target_code_desc', `接口要的语言代码，内置是 DeepL 的；换服务写 #@lang。`),
  },
  { ins: '{{image}}', t: '截图翻译直传模式下的图片 (data URL)；普通翻译时是空串', k: 'opt_chip_image' },
  MODEL_CHIP,
  { ins: '{{apiKey}}', t: '「变量」页签里的 apiKey', k: 'opt_chip_apikey' },
  {
    ins: '{{imagePart}}',
    k: 'opt_chip_imagepart',
      t: T('opt_chip_image_extra_desc', `图片那段 (含逗号)，放 content 最后；没图时是空串。`),
  },
  { ins: '{{url}}', t: '页面地址', k: 'opt_chip_url' },
  { ins: '{{title}}', t: '页面标题', k: 'opt_chip_title' },
  { ins: '{{date}}', t: '今天日期', k: 'opt_chip_date' }
];
const OCR_CHIPS = [
  { ins: '{{image}}', t: '截图的 data URL (OpenAI 兼容接口用这个)', k: 'opt_chip_image' },
  { ins: '{{imageBase64}}', t: '裸 base64 (不带 data: 前缀)，给要纯 base64 的接口', k: 'opt_chip_imageb64' },
  { ins: '{{imageUrlEncoded}}', t: 'base64 再过一遍 URL 编码 (百度这类表单接口要这种)', k: 'opt_chip_imageurl' },
  MODEL_CHIP,
  { ins: '{{apiKey}}', t: '「变量」页签里的 apiKey，和翻译配置共用', k: 'opt_chip_apikey' }
];

/** 占位符标签使用和插入文本相同的模板语法。 */
function chipsHtml(list) {
  return `<div class="chips">` + list.map((c) =>
    `<mdui-tooltip class="options-tooltip" content="${escapeHtml(c.k ? T(c.k, c.t) : c.t)}"${c === MODEL_CHIP ? ' hidden' : ''}>` +
    `<mdui-chip variant="assist" class="chip" data-ins="${c.ins}">${escapeHtml(c.ins)}</mdui-chip></mdui-tooltip>`
  ).join('') + '</div>';
}

function syncModelChips(root = document) {
  const available = Boolean(String(varsToObject(state.vars).model ?? '').trim());
  for (const chip of root.querySelectorAll('.chip[data-ins="{{model}}"]')) {
    chip.parentElement.hidden = !available;
  }
}

/** 内置适配器的显示名（`ADAPTERS` 里查不到就退回它的 id） */
function adapterLabel(id) {
  if (id === 'bing') return T('opt_ui_bing_adapter', 'Bing 翻译');
  const a = ADAPTERS[id];
  // 自带 labelKey 的走查表（英文界面显示英文名），没有就退回中文原文
  if (a && a.labelKey) return T(a.labelKey, a.label);
  return a ? a.label : String(id || T('opt_unknown_adapter', '(未知适配器)'));
}

/** 适配器的说明文字（跟着界面语言） */
function adapterHint(id) {
  const a = ADAPTERS[id];
  if (a && a.hintKey) return T(a.hintKey, a.hint);
  return (a && a.hint) || '';
}

/** 块头右边那句「这条打到哪儿」—— 折叠起来之后全靠它认人 */
function blockSummary(item, kind) {
  if (kind === 'adapter') return adapterLabel(item.adapter);
  return summarizeUrl(item.request, T('opt_no_request', '(还没写请求模板)'));
}

function templateFieldHtml({boxAttrs, title, value, placeholder, image, open, hidden, chips}) {
  if (hidden) {
    return `<textarea ${boxAttrs} hidden>${escapeHtml(value)}</textarea>`;
  }
  const box = `<div class="code-box">
    <div class="code-outline" aria-hidden="true">
      <span class="code-label"><span>${escapeHtml(title)}</span></span>
      <span class="code-rule"></span>
      <span class="code-label code-format"><span>HTTP / cURL</span></span>
    </div>
    <textarea ${boxAttrs} aria-label="${escapeHtml(title)}" spellcheck="false" wrap="off" placeholder="${escapeHtml(placeholder)}">${escapeHtml(value)}</textarea></div>
    ${chips ? chipsHtml(chips) : ''}`;
  if (!image) return box;
  return `<mdui-collapse class="tpl-collapse rb-only-request" accordion${open ? ' value="open"' : ''}>` +
    `<mdui-collapse-item value="open" class="img-tpl tpl-fold${open ? ' is-open' : ''}">` +
    `<button type="button" slot="header" class="collapse-trigger" aria-expanded="${open ? 'true' : 'false'}">${uiIcon('chevron')}<span>${escapeHtml(title)}</span></button>` +
    `${box}</mdui-collapse-item></mdui-collapse>`;
}

/* `idx` 是从 0 数起的位置（0 = 主请求），`lastIdx` 是最后一块的下标 —— 上下移按钮靠它禁用。

   **字段顺序**：两段模板挨着（请求模板 → 图片请求模板），两个「响应」字段挨着收尾
   （响应格式 → 响应提取路径）。响应那两项管的是**这条请求回来的东西怎么读**、而且两段模板
   共用同一套（`readResponseBody` 收的就是条目的 `responseMode` / `path`），夹在两段模板中间
   会被读成「只管上面那一段」（kniph 2026-10-14 报的「响应格式夹在两个模板中间是什么意思」）。

   `opts.chips`：这段模板前面那排占位符标签（配置栏 8 个 / OCR 栏 4 个，见 `CHIPS` / `OCR_CHIPS`）。
   `opts.ocr`：**OCR 供应商的条目** —— 同一套块，只是没有「图片请求模板 / 响应格式」两项
   （OCR 用不到），提取路径照旧有。这就是「配置栏和 OCR 栏复用同一套逻辑」的那一套。

   块不再让用户选「类型」：`data-adapter` 是空的 = 请求模板，带值（目前只有 Bing）= 内置通道。
   `data-adapter` 同时是 `readBlock()` 取 adapter 的**唯一来源**（那个下拉没了）。 */
const BASIC_FIELDS = {
  url: ['opt_request_url', 'API 地址'],
  key: ['opt_request_key', 'API Key'],
  token: ['opt_request_token', 'Access Token'],
  model: ['opt_request_model', '模型'],
  language: ['opt_request_language', '识别语言'],
  prompt: ['opt_request_prompt', '提示词']
};
const OCR_LANGUAGES = [
  ['auto_detect', 'opt_request_auto', '自动检测'], ['CHN_ENG', 'opt_request_zh_en', '中英混合'],
  ['ENG', 'lang_en', '英语'], ['JAP', 'lang_ja', '日语'], ['KOR', 'lang_ko', '韩语']
];

function fieldReference(value) {
  const ref = variableReference(value);
  return ref ? T('opt_request_variable', '引用变量 $1$', [ref]) : '';
}

function basicFieldsHtml(mapping) {
  if (mapping.publicService) return '<p class="subtle">' + escapeHtml(T('opt_request_public', '免费公共接口，支持文字和图片翻译。')) + '</p>';
  const fields = mapping.fields.map(({key, secret, value}) => {
    const caption = escapeHtml(T(...BASIC_FIELDS[key]));
    const attributes = 'data-request-field="' + key + '" label="' + caption + '"';
    const full = (key === 'url' || key === 'prompt') ? ' full' : '';
    if (key === 'prompt') {
      return '<div class="field' + full + '"><mdui-text-field variant="outlined" ' + attributes + ' rows="3" spellcheck="false"></mdui-text-field></div>';
    }
    if (key === 'language') {
      const choices = OCR_LANGUAGES.map(([v, k, t]) => ({v, k, t}));
      if (!choices.some(choice => choice.v === value)) choices.push({v: value, t: value});
      return '<div class="field' + full + '"><mdui-select variant="outlined" ' + attributes + '><span slot="end-icon">' + uiIcon('chevron') + '</span>' + menuItemsHtml(choices) + '</mdui-select></div>';
    }
    const helperAttr = secret ? ' helper="' + escapeHtml(fieldReference(value)) + '"' : '';
    return '<div class="field' + full + '"><mdui-text-field variant="outlined" ' + attributes + helperAttr + ' type="' + (secret ? 'password' : 'text') + '"'
      + (secret ? ' toggle-password' : '') + ' autocomplete="off" spellcheck="false"></mdui-text-field></div>';
  }).join('');
  return '<div class="basic-fields">' + fields + '<p class="subtle full basic-error" role="status"></p></div>';
}

function paintRequestView(node, requested) {
  if (node.dataset.adapter) return;
  const mapping = requestFields(node.querySelector('.rb-request').value, node.closest('#ocr-blocks') !== null);
  const key = node.dataset.viewKey;
  if (requested) requestModes.set(key, requested);
  const mode = mapping && requestModes.get(key) !== 'advanced' ? 'basic' : 'advanced';
  const modes = node.querySelector('.request-modes');
  if (mapping) node.dataset.supportsBasic = '';
  modes.hidden = !node.hasAttribute('data-supports-basic');
  const basicBtn = modes.querySelector('[value=basic]');
  if (basicBtn) basicBtn.disabled = !mapping;
  const help = node.querySelector('.request-mode-help');
  help.hidden = modes.hidden || Boolean(mapping);
  if (help.hidden) modes.removeAttribute('aria-describedby');
  else modes.setAttribute('aria-describedby', help.id);
  setSingleValue(modes, mode);
  const basic = node.querySelector('.rb-basic');
  basic.hidden = mode !== 'basic';
  node.querySelector('.rb-advanced').hidden = mode !== 'advanced';
  if (mode === 'basic') {
    basic.innerHTML = basicFieldsHtml(mapping);
    preparePasswordButtons(basic);
    for (const field of mapping.fields) {
      const ctrl = basic.querySelector(`[data-request-field="${field.key}"]`);
      if (!ctrl) continue;
      if (ctrl.tagName === 'MDUI-SELECT') setSingleValue(ctrl, field.value);
      else ctrl.value = field.value;
    }
  }
}

function requestActionHtml(className, icon, label, attributes = '') {
  const text = escapeHtml(label);
  return `<mdui-tooltip class="options-tooltip" content="${text}"><mdui-button-icon variant="standard" class="${className}" aria-label="${text}"${attributes}>${uiIcon(icon)}</mdui-button-icon></mdui-tooltip>`;
}

function blockHtml(item, idx, lastIdx, opts = {}) {
  const isMain = !!item.main;
  const isAdapter = !!item.adapter;
  const kind = isAdapter ? 'adapter' : 'request';
  const hideReq = isAdapter ? ' hidden' : '';
  const ocr = !!opts.ocr;
  return `
    <mdui-card variant="outlined" class="req-block" data-id="${escapeHtml(item.id)}" data-adapter="${escapeHtml(item.adapter || '')}">
      <mdui-collapse class="rb-collapse" accordion>
        <mdui-collapse-item value="open" class="rb-item" trigger=".rb-head-toggle, .rb-fold">
          <div slot="header" class="rb-head">
            <mdui-tooltip class="options-tooltip rb-on" content="${escapeHtml(T('opt_no_rotate', '不勾就不参与轮换 (测试也不跑它)'))}">
              <mdui-checkbox class="rb-enable" aria-label="${escapeHtml(T('opt_ui_enable_request', '启用请求'))}"${item.enabled ? ' checked' : ''}></mdui-checkbox>
            </mdui-tooltip>
            <div class="rb-head-toggle">
              <span class="rb-tag">${escapeHtml(isMain ? T('opt_main_req', '主请求') : T('opt_ui_fallback_index', '后备 $1$', [String(idx)]))}</span>
              <small class="rb-sub">${escapeHtml(blockSummary(item, kind))}</small>
              ${item.imageRequest && item.imageRequest.trim() ? `<mdui-tooltip class="options-tooltip" content="${escapeHtml(T('opt_img_badge', '这条填了「图片请求模板」，截图翻译时会走它 (图片直传模式)'))}"><span class="rb-badge" role="img" aria-label="${escapeHtml(T('opt_ui_image_template', '图片请求模板'))}">${uiIcon('image')}</span></mdui-tooltip>` : ''}
            </div>
            <span class="rb-actions">
            ${isMain ? '' : `
              ${requestActionHtml('rb-mini rb-up', 'up', T('opt_up', '上移 (越靠前越先试)'), idx <= 1 ? ' disabled' : '')}
              ${requestActionHtml('rb-mini rb-down', 'down', T('opt_down', '下移'), idx >= lastIdx ? ' disabled' : '')}
              ${requestActionHtml('rb-mini rb-del danger', 'trash', T('opt_del_fallback', '删掉这条后备请求'))}`}
              ${requestActionHtml('rb-fold', 'chevron', T('opt_fold', '折叠 / 展开 (点这一行也行)'), ' aria-expanded="false"')}
            </span>
          </div>
          <div class="rb-body">
            ${isAdapter ? `
            <div class="field rb-adapter-field">
              <label>${escapeHtml(T('opt_label_adapter', '内置适配器'))}</label>
              <p class="rb-adapter-note">${escapeHtml(adapterLabel(item.adapter))}</p>
            </div>` : ''}
            <mdui-segmented-button-group class="request-modes" selects="single" full-width role="group" aria-label="${escapeHtml(T('opt_request_mode', '请求编辑方式'))}" hidden>
              <mdui-segmented-button value="basic">${escapeHtml(T('opt_request_basic', '基础配置'))}</mdui-segmented-button>
              <mdui-segmented-button value="advanced">${escapeHtml(T('opt_request_advanced', '高级配置'))}</mdui-segmented-button>
            </mdui-segmented-button-group>
            <p class="hint request-mode-help" id="${opts.basicHelpId}" hidden>${escapeHtml(T('opt_request_basic_unavailable', '当前请求模板无法映射为基础表单，请在高级配置中编辑。'))}</p>
            <div class="rb-basic" hidden></div>
            <div class="rb-advanced">
            ${templateFieldHtml({
              boxAttrs: 'class="rb-request"',
              title: ocr ? T('opt_ui_ocr_template', 'OCR 请求模板') : T('opt_tpl_title', '请求模板'),
              value: item.request,
              placeholder: T('opt_tpl_ph', '在这里粘贴 curl，或者写原始 HTTP 报文'),
              hidden: isAdapter,
              chips: opts.chips
            })}
            ${ocr ? '' : templateFieldHtml({
              boxAttrs: 'class="rb-image-request"',
              title: T('opt_ui_image_template', '图片请求模板'),
              value: item.imageRequest,
              placeholder: T('opt_imgtpl_ph', '留空 = 图片那次也用上面那段模板'),
              image: true,
              open: !!item.imageRequest.trim(),
              hidden: isAdapter,
              chips: opts.chips
            })}
            <div class="field-pair"${hideReq}>
              ${ocr ? '' : `<div class="field rb-only-request">
                <mdui-select variant="outlined" class="rb-mode" label="${escapeHtml(T('opt_label_mode', '响应格式'))}" data-init-mode="${escapeHtml(item.responseMode || 'auto')}"><span slot="end-icon">${uiIcon('chevron')}</span>${menuItemsHtml(MODE_OPTIONS)}</mdui-select>
              </div>`}
              <div class="field rb-only-request">
                <mdui-text-field variant="outlined" class="rb-path" label="${escapeHtml(T('opt_ui_response_path', '响应提取路径'))}" spellcheck="false" placeholder="${escapeHtml(T('opt_ui_auto_path', '留空自动识别'))}" value="${escapeHtml(item.path)}"></mdui-text-field>
              </div>
            </div>
            </div>
          </div>
        </mdui-collapse-item>
      </mdui-collapse>
    </mdui-card>`;
}

/** 这块现在该展开还是收起。**默认全收起**（主请求也一样，kniph 2026-10-13 定的）——
    一进来就是一列整齐的标题，页面短得多；点过 ▾ 的才记进 `blockFold`（只在内存，不进存档）。 */
function foldOpen(id, main = false) {
  return blockFold.get(id) ?? main;
}

/** 把一条配置（或一个 OCR 供应商）的请求块整批画出来（主请求在最上面，然后是各条后备）。
    两栏共用这一套 —— 只差标签排和 `ocr: true` 这两个参数（kniph 2026-10-14：
    「这三个部分都要复用同一套逻辑」，别再各写一遍）。 */
function renderBlocksInto(host, owner, opts) {
  forgetCodeEditors(host);
  const all = allRequests(owner);
  const tplSel = opts.ocr ? '.rb-request' : '.rb-request, .rb-image-request';
  host.innerHTML = all.map((it, i) => blockHtml(it, i, all.length - 1, {...opts, basicHelpId: `${host.id}-basic-help-${i}`})).join('');
  syncModelChips(host);
  /* 折叠 / 勾选这两个状态是**这里贴上去的**，不写进模板 —— 模板里 `class="req-block${…}"`
     一旦插值，`check-dom` 那套「从 class="…" 字面量里收类名」就认不出 `req-block` 了。 */
  host.querySelectorAll('.req-block').forEach((node) => {
    const modeSel = node.querySelector('.rb-mode');
    if (modeSel) setSingleValue(modeSel, modeSel.dataset.initMode || 'auto');
    node.dataset.viewKey = host.id + '/' + owner.id + '/' + node.dataset.id;
    paintRequestView(node);
    const open = foldOpen(node.dataset.id, node === host.firstElementChild);
    setCollapseOpen(node.querySelector('.rb-collapse'), open);
    const tplCol = node.querySelector('.tpl-collapse');
    tplCol?.addEventListener('click', (e) => {
      // Prevent nested image-template collapse clicks from bubbling into outer .rb-collapse accordion.
      if (e.target.closest?.('[slot="header"]')) e.stopPropagation();
    });
    node.classList.toggle('rb-off', !node.querySelector('.rb-enable').checked);
  });
  // 动态建出来的模板框也要有「Tab 缩进 + 记住焦点」
  host.querySelectorAll(tplSel).forEach(bindTemplateBox);
}

/** 配置栏那套请求块 */
function renderBlocks(cfg) {
  renderBlocksInto(els.blocks, cfg, { chips: CHIPS });
}

/** OCR 栏那套请求块 —— **和配置栏同一个 `blockHtml`**，只差两个参数（标签排 + `ocr: true`）。 */
function renderOcrBlocks(p) {
  renderBlocksInto(els.ocrBlocks, p, { chips: OCR_CHIPS, ocr: true });
}

/**
 * 一排占位符标签：点一下插到**这一块自己的**请求模板里。
 *
 * 配置栏和 OCR 栏共用这一个函数（两栏的标签排不一样，见 `CHIPS` / `OCR_CHIPS`，
 * 但插进去的逻辑一模一样）。以前配置栏那排是 pane 级的（插进「光标所在的框」，
 * 得先点一下框才行）、OCR 那排在块里 —— 两套位置，kniph 2026-10-14 要求统一到块里面。
 *
 * 光标在这个块里就插光标那儿，否则插这个块的**文字模板**；插之前把块和模板都摊开
 * （收起来的 `<details>` 里 `selectionStart` 恒为 0、`focus()` 是空操作）。
 */
function bindChips(container) {
  container.addEventListener('click', async (e) => {
    const chip = e.target.closest('.chip');
    if (!chip) return;
    const block = chip.closest('.req-block');
    if (!block) return;
    const box = (focusedTemplate && block.contains(focusedTemplate))
      ? focusedTemplate
      : block.querySelector('.rb-request');
    if (!box) return;
    block.classList.add('open');
    blockFold.set(block.dataset.id, true);
    insertAtCursor(box, chip.dataset.ins);
  });
}

/** 读一块界面上现在填的是什么（收集 / 预览 / 块头摘要共用）。
    类型不在界面上选了 —— `data-adapter` 有值就是内置通道（只有 Bing 那条），否则是请求模板。
    OCR 栏的块没有「图片模板 / 响应格式」两项，所以那几个字段**容许不存在**（返回空串）。 */
function readBlock(node) {
  const adapter = node.dataset.adapter || '';
  const val = (sel) => {
    const el = node.querySelector(sel);
    return el ? el.value : '';
  };
  return {
    id: node.dataset.id,
    kind: adapter ? 'adapter' : 'request',
    adapter,
    request: val('.rb-request'),
    imageRequest: val('.rb-image-request'),
    path: val('.rb-path').trim(),
    responseMode: val('.rb-mode') || 'auto',
    enabled: node.querySelector('.rb-enable').checked
  };
}

function renderEditor() {
  const cfg = currentConfig();

  if (!cfg) {
    els.editor.hidden = true;
    els.emptyHint.hidden = false;
    closeOptionsDetail(els.editor.closest('.tabpanel'));
    return;
  }

  els.editor.hidden = false;
  els.emptyHint.hidden = true;

  els.name.value = cfg.name || '';
  els.name.placeholder = T('opt_unnamed', '未命名');
  els.testResult.hidden = true;
  els.testResult.innerHTML = '';
  renderBlocks(cfg);

  updatePreview();
}

/** 界面 → 数据。按 DOM 顺序走一遍，**主请求那块写回配置顶层，后备写回它自己那条**。 */
function collectEditor() {
  const cfg = currentConfig();
  if (!cfg) return null;
  cfg.name = els.name.value.trim() || T('opt_untitled_cfg', '未命名配置');

  for (const node of els.blocks.querySelectorAll('.req-block')) {
    const isMain = node.dataset.id === cfg.id;
    const item = isMain ? cfg : (cfg.fallbacks || []).find((f) => f.id === node.dataset.id);
    if (!item) continue;
    const b = readBlock(node);
    // 内置通道那条（Bing）没有请求模板，那几个字段就留空串
    const adapter = b.adapter;
    if (isMain) {
      cfg.adapter = adapter;
      cfg.request = b.request;
      cfg.imageRequest = b.imageRequest;
      cfg.path = b.path;
      cfg.responseMode = b.responseMode;
      cfg.mainEnabled = b.enabled;
    } else {
      item.adapter = adapter;
      item.request = b.request;
      item.imageRequest = b.imageRequest;
      item.path = b.path;
      item.responseMode = b.responseMode;
      item.enabled = b.enabled;
      // 名字不收集：后备叫什么由它在链里的位置决定（见 lib/store.js 的 allRequests）
    }
  }
  return cfg;
}

function bindConfigList() {
  // 「配置」栏和 OCR 栏那份「图片配置」共用同一套拖动 —— 逻辑一样，只是挪动落到哪不同
  bindSortDrag(els.cfgList, moveConfig);
  bindSortDrag(els.imgcfgList, moveImageConfig);

  els.btnCfgListAdjust?.addEventListener('click', () => {
    activateTab('settings');
    settingsDir?.selectCategory('panel');
  });

  $('#btn-new').addEventListener('click', () => {
    const listScroll = window.scrollY;
    flushEditor();
    const cfg = {
      id: uid(),
      name: T('opt_new_cfg', '新配置'),
      note: '',
      adapter: '',
      request: NEW_TRANSLATION_REQUEST,
      path: '',
      responseMode: 'auto',
      imageRequest: '',
      mainEnabled: true,
      fallbacks: []
    };
    state.configs.push(cfg);
    editingId = cfg.id;
    state.activeConfigId = cfg.id;
    refreshConfigViews();
    openOptionsDetail(els.editor.closest('.tabpanel'), listScroll);
    els.name.focus();
    els.name.select();
  });
}

function bindTitleEdit() {
  const focusTitleTarget = (targetId) => {
    const target = document.getElementById(targetId);
    if (!target) return;
    if (target.tagName === 'INPUT') {
      target.focus({ preventScroll: true });
      const end = target.value.length;
      target.setSelectionRange?.(end, end);
      return;
    }
    focusWhenReady(target, { preventScroll: true });
  };
  document.addEventListener('click', (e) => {
    const btn = e.target.closest('.title-edit-btn');
    if (btn) {
      focusTitleTarget(btn.dataset.editTarget);
      return;
    }
    if (e.target.closest('#var-title')) focusTitleTarget('var-name');
  });
  for (const input of [els.name, els.oName]) {
    if (!input) continue;
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.isComposing) {
        e.preventDefault();
        input.blur();
      }
    });
  }
}

function bindEditor() {
  els.name.addEventListener('input', () => {
    collectEditor();
    updatePreview();
    scheduleSave();
    // 名字改了要同步左栏
    renderConfigList();
  });

  /* 块的输入事件 —— 和 OCR 栏共用一套（`bindBlockInputs`），只差收尾刷什么 */
  bindBlockInputs(els.blocks, () => {
    collectEditor();
    updatePreview();
    scheduleSave();
  });

  /* 块的公共点击行为（折叠 / ↑↓×）—— 配置栏和 OCR 栏共用，两栏的块是同一个 blockHtml 画的。 */
  bindBlockActions({
    collect: collectEditor,
    render: () => {
      renderBlocks(currentConfig());
      renderConfigList();
      updatePreview();
    }
  }, els.blocks);

  els.btnAddFallback.addEventListener('click', () => {
    const cfg = collectEditor();
    if (!cfg) return;
    /* 新后备抄一份主请求：多数后备只是换个服务商，从一段能用的模板上改
       比对着空白框重写省事（复制完记得把地址 / Key 换掉）。 */
    const item = {
      id: uid(),
      enabled: true,
      adapter: cfg.adapter,
      request: cfg.request,
      imageRequest: cfg.imageRequest,
      path: cfg.path,
      responseMode: cfg.responseMode
    };
    if (!Array.isArray(cfg.fallbacks)) cfg.fallbacks = [];
    cfg.fallbacks.push(item);
    blockFold.set(item.id, true);   // 刚加的这条摊开，好让用户马上填
    renderBlocks(cfg);
    renderConfigList();
    updatePreview();
    persist();
    // 落点放在请求模板里：刚抄来的是主请求那段，接下来多半就是改它
    // （顺带把那排标签的目标也指到这一块上）
    const box = els.blocks.querySelector(`.req-block[data-id="${item.id}"] .rb-request`);
    if (box) {
      box.focus();
      box.setSelectionRange(box.value.length, box.value.length);
      box.scrollIntoView({ block: 'nearest' });
    }
  });

  /* 占位符标签：插到**这一块自己的**模板里。配置栏和 OCR 栏共用这一个函数
     （两栏的标签排不一样，见 CHIPS / OCR_CHIPS，但插进去的逻辑一模一样）。
     以前配置栏那排是 pane 级的（插进「光标所在的框」）、OCR 那排在块里 —— 两套位置，
     kniph 2026-10-14 要求统一到块里面：标签在哪段上，就插哪段。 */
  bindChips(els.blocks);
  bindChips(els.ocrBlocks);

$('#btn-duplicate').addEventListener('click', () => {
    const cfg = currentConfig();
    if (!cfg) return;
    const copy = {
      ...cfg,
      id: uid(),
      name: cfg.name + ' ' + T('opt_copy_suffix', '副本'),
      // 后备每条的 id 也得换新的，不然两份配置里的块 id 撞上
      fallbacks: (cfg.fallbacks || []).map((f) => ({ ...f, id: uid() }))
    };
    const idx = state.configs.findIndex((c) => c.id === cfg.id);
    state.configs.splice(idx + 1, 0, copy);
    editingId = copy.id;
    state.activeConfigId = copy.id;
    refreshConfigViews();
  });

  $('#btn-delete').addEventListener('click', async () => {
    const cfg = currentConfig();
    if (!cfg) return;
    if (state.configs.length === 1) {
      await showActionDialog(() => T('opt_ui_delete_config', '删除配置'), () => T('opt_need_one_cfg', '至少要留一条配置。'));
      return;
    }
    if (!await confirmAction(() => T('opt_ui_delete_config', '删除配置'), () => T('opt_del_confirm_a', '确定删除「') +
      (cfg.name || T('opt_untitled', '未命名')) + T('opt_del_confirm_b', '」？此操作不可撤销。'), () => T('opt_delete_action', '删除'))) return;

    const idx = state.configs.findIndex((c) => c.id === cfg.id);
    state.configs.splice(idx, 1);
    editingId = state.configs[Math.max(0, idx - 1)].id;
    state.activeConfigId = editingId;
    /* 删掉的这条如果还在对比名单里，**两份都要摘** ——
       不然面板会拿到一个不存在的 id（图片那一屏尤其：槽还在、配置没了）。 */
    state.settings.slotConfigs = sortByConfigOrder(slotConfigIds().filter((x) => x !== cfg.id));
    state.settings.imageSlotConfigs = sortByConfigOrder(imgSlotConfigIds().filter((x) => x !== cfg.id));
    /* 图片这一屏选中的那条如果被删了，退回第一条能翻图的（或者空） */
    if (state.ocr && state.ocr.imageConfigId === cfg.id) {
      const still = imageConfigs().filter((c) => canTranslateImage(c));
      state.ocr.imageConfigId = still.length ? still[0].id : '';
    }
    refreshConfigViews();
  });

  $('#btn-test').addEventListener('click', runTest);
  els.testText.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    /* **输入法组字中不能当回车用**：用拼音/五笔选词时按回车是「确认候选」，
       那一下会被当成「发送」直接发出一条半截文本（第七版 §3 指出）。
       isComposing 是标准判据；keyCode 229 是老浏览器 / 部分 IME 的兜底。 */
    if (e.isComposing || e.keyCode === 229) return;
    runTest();
  });

}
function insertAtCursor(textarea, text) {
  /* 框被折起来时 `selectionStart` 恒为 0、`focus()` 是空操作 —— 字会插到最开头而且还看不见。
     所以插之前先把外面这道折摊开（模板那一段自己是一个 `<details>`；请求块那一层由调用方摊）。 */
  const fold = textarea.closest('mdui-collapse.tpl-collapse');
  if (fold && !isCollapseOpen(fold)) setCollapseOpen(fold, true);

  const start = textarea.selectionStart;
  const end = textarea.selectionEnd;
  const value = textarea.value;
  textarea.value = value.slice(0, start) + text + value.slice(end);
  textarea.selectionStart = textarea.selectionEnd = start + text.length;
  textarea.focus();
  /* **必须冒泡**：请求块是动态画的，`input` 监听器挂在容器 `#req-blocks` 上（委托）。
     不冒泡的话这一步只有框里的字变了、存档和预览都没跟上（e2e 抓过：
     点标签插进去后 `grew=8`，但 `imageRequest` 还是老值）。 */
  textarea.dispatchEvent(new Event('input', { bubbles: true }));
}

/** 给一个模板输入框装上「Tab 缩进」和「记住焦点」 */
function bindTemplateBox(el) {
  bindCodeEditor(el, 'request', T);
  el.addEventListener('focus', () => {
    focusedTemplate = el;
  });
  el.addEventListener('keydown', (e) => {
    if (e.key !== 'Tab') return;
    e.preventDefault();
    insertAtCursor(el, '  ');
  });
}

/* ---- 预览 ---- */

let previewTimer = null;

/**
 * 两栏（配置 / OCR）预览共用的骨架 —— 功能一样，长相就必须一样。
 *
 * body 展示**原文**（不反序列化缩进）：用户写的转义原样可见，而且这就是真发出去的字节。
 */
function formatPreview(req, notes = []) {
  const lines = [];
  lines.push(T('opt_t_method', '方法：') + (req.method || 'GET'));
  lines.push(T('opt_t_url', '地址：') + (req.url || T('opt_t_nourl', '(没有 URL)')));
  lines.push('');
  lines.push(T('opt_t_headers', '请求头：'));
  for (const [k, v] of Object.entries(req.headers || {})) lines.push('  ' + k + ': ' + v);
  lines.push('');
  lines.push(T('opt_t_body', '—— 实际会发出的请求体 ——'));
  lines.push('');
  lines.push(req.body == null || req.body === '' ? T('opt_t_nobody', '(这条请求没有请求体)') : String(req.body));
  if (notes.length) {
    lines.push('');
    lines.push(T('opt_t_note', '—— 备注 ——'));
    for (const n of notes) lines.push('- ' + n);
  }
  return lines.join('\n');
}

/**
 * 预览 / 测试都用**第一个** model 候选 —— 但收敛这一步不在这儿做：
 * 它在渲染边界上（engine 的 previewRequest / runRequest，见 template.js 的 firstModelVars），
 * 所以「设置页预览」「OCR 预览」「真跑」看到的都是同一个 model，两边不会漂。
 */

/** 摊一块请求。适配器那条件走内置代码，没有请求模板可摊。 */
function previewBlock(b, vars, ivars) {
  if (b.kind === 'adapter') {
    const a = ADAPTERS[b.adapter];
    return a
      ? T('opt_adapter_prefix', '内置适配器：') + adapterLabel(b.adapter) + '\n\n' + adapterHint(b.adapter)
      : T('opt_t_noadapter', '(没有可用的内置适配器)');
  }
  if (!b.request.trim()) return T('opt_t_notpl', '(请求模板为空)');

  const info = previewRequest(b.request, vars, b.path);
  const notes = [T('opt_style_prefix', '写法：') + (info.request.style === 'raw' ? T('opt_style_raw', '原始 HTTP 报文') : 'curl') + T('opt_style_auto', ' (自动识别)')];
  /* 预览一次只摊一个 model（一次请求就是一个 model）—— 填了多行时在这儿交代一句，
     免得看到地址里只有第一个就以为扩展不认后面几行（kniph 报过这个疑惑）。 */
  const mkey = modelVarFor(b.request, vars);
  const models = modelCandidates(b.request, vars);
  if (models.length > 1) {
    notes.push(
      T('opt_model_rotate_a', 'model 轮换：') + mkey + T('opt_model_rotate_b', ' 填了 ') + models.length + T('opt_model_rotate_c', ' 个候选，上面摊的是第一个 (') + models[0] + T('opt_model_rotate_d', ')；') +
      T('opt_model_rotate2', '「测试」和真翻译都会从它开始逐个试')
    );
  }
  if (info.missing.length) {
    notes.push(T('opt_t_undef', '未定义的变量 (按空串替换)：') + info.missing.map((m) => '{{' + m + '}}').join(' '));
  }
  for (const p of info.problems) notes.push(T('opt_t_problem', '问题：') + warnText(p));
  for (const w of info.warnings || []) notes.push(T('opt_t_hintlbl', '提示：') + warnText(w));
  for (const n of info.notes) notes.push(T('opt_t_fix', '修正：') + n);

  let out = formatPreview(info.request, notes);

  // 图片请求模板也摊一遍。{{image}} 给一张假图，不然这里看着跟空的一样。
  const imgTpl = b.imageRequest.trim();
  if (imgTpl) {
    const iinfo = previewRequest(imgTpl, ivars, b.path);
    const inotes = [];
    if (iinfo.missing.length) {
      inotes.push(T('opt_t_undef', '未定义的变量 (按空串替换)：') + iinfo.missing.map((m) => '{{' + m + '}}').join(' '));
    }
    for (const p of iinfo.problems) inotes.push(T('opt_t_problem', '问题：') + warnText(p));
    for (const w of iinfo.warnings || []) inotes.push(T('opt_t_hintlbl', '提示：') + warnText(w));
    for (const n of iinfo.notes) inotes.push(T('opt_t_fix', '修正：') + n);
    out += '\n\n' + T('opt_imgtpl_sep', '══════ 图片请求模板 (截图直传那一次用它)══════') + '\n\n' + formatPreview(iinfo.request, inotes);
  }
  return out;
}

/** 预览 / 测试结果里的块标题。后备的名字就是它的位置 —— 和 `allRequests` 现算的那个一致 */
function blockTitle(i) {
  return i === 0 ? T('opt_main_req', '主请求') : T('opt_fallback_n', '后备 ') + i;
}

function updatePreview() {
  clearTimeout(previewTimer);
  previewTimer = setTimeout(() => {
    const nodes = [...els.blocks.querySelectorAll('.req-block')];
    if (!nodes.length) {
      els.preview.textContent = T('opt_t_noreq', '(没有请求)');
      return;
    }

    // 两套 vars：文字那次和图片那次的占位符值不一样（{{image}} 只在那一次有值）
    let vars;
    let ivars;
    try {
    vars = buildVars(state, T('opt_sample_text', 'Hello, world! 这是一段示例文本。'), {
        url: 'https://example.com/page',
        title: T('opt_sample_page', '示例页面')
      });
      ivars = buildVars(state, '', {
        url: 'https://example.com/page',
        title: T('opt_sample_page', '示例页面'),
        image: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg=='
      });
    } catch {
      vars = { text: 'Hello, world!' };
      ivars = { image: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==' };
    }

    const parts = [];
    nodes.forEach((node, i) => {
      const b = readBlock(node);
      parts.push(`━━━━━━ ${blockTitle(i)}${b.enabled ? '' : T('opt_block_off', ' (已勾掉，不参与轮换)')} ━━━━━━`);
      parts.push(previewBlock(b, vars, ivars));
    });
    els.preview.textContent = parts.join('\n\n');
  }, 180);
}

/* ---- 测试请求 ---- */

/**
 * 「测试」= 把这次真会跑的那条**链**按顺序跑一遍（面板上真翻译时就是这个顺序）：
 * 主请求先发，拿到译文就停；挂了才试下一条后备。逐条把结果摊出来 ——
 * 「第一条挂了、第二条顶上」这种配置，只看最终结果看不出中间发生过什么。
 *
 * **管模型的变量填了多行时也逐个试**（和面板同一个规矩，见 lib/template.js 的 modelVarFor）。
 * 原来只发第一个 model —— 第一个恰好挂了就报一片红，用户会得出「这条配置是坏的」这种
 * 错误结论（kniph 2026-10-14 报的：他那条配置第一个模型是坏的，面板好好的，测试永远失败）。
 *
 * 徽章的单位：不轮换时数是**条**（链上的请求，老文案没动）；轮换时数是**次发送**
 * （一条请求可能要发好几回），两种都明说数字是什么，别让人自己猜。
 */
async function runTest() {
  /* Enter 路径不经过按钮的 disabled 检查 —— 测试跑着的时候再按 Enter 会并发第二条链。
     **重入闸必须落在 await 之前**：以前禁用写在 `await persist()` 之后，
     那个窗口里按 Enter 照样起第二条链。 */
  const btn = $('#btn-test');
  if (btn.disabled) return;
  btn.disabled = true;
  setTestCaption('#btn-test-label', 'opt_sending');

  try {
    collectEditor();
    await persist(false);

    const cfg = currentConfig();
    if (!cfg) return;

    const text = els.testText.value.trim() || 'Hello, world!';
    const chain = requestChain(cfg);
  let vars;
  try {
    vars = buildVars(state, text, { url: location.href, title: T('opt_test_page', 'RequestTranslate 测试') });
  } catch {
    vars = { text };
  }

  /* 先把整条链要发什么排出来：每条请求自己的模板 / 管模型的变量 / 候选列表。
     **在循环外一次算好**，这样徽章里的「一共几次」和实际发出去的次数是同一份数。 */
  const plan = chain.map((item) => ({ item, ...planRequestAttempts(item, vars, {}) }));
  const total = plan.reduce((n, p) => n + p.attempts.length, 0);
  const rotating = total > plan.length;

  els.testResult.hidden = false;
  els.testResult.innerHTML = '';
  const head = document.createElement('div');
  head.className = 'result-head test-head';
  /* 这枚徽章只交代「这条链上一共有几条」—— 不是「要试几条」。
     写成「按顺序试 2 条」会被读成「两条都会发」，可实际拿到译文就停（kniph 报过这个歧义）。 */
  head.innerHTML =
    `<i class="spin" aria-hidden="true"></i><span class="badge">${localizedTextHtml('opt_chain', '链上共 $1$ 条请求', [chain.length])}</span>` +
    (rotating ? `<span class="badge">${localizedTextHtml('opt_tryall', 'model 逐个试，最多发 $1$ 次', [total])}</span>` : '');
  els.testResult.appendChild(head);

  let got = false;
  let sent = 0;
  for (let i = 0; i < plan.length && !got; i += 1) {
    const { item, requestText, mkey, attempts } = plan[i];

    for (let j = 0; j < attempts.length; j += 1) {
      const model = attempts[j];
      let result;
      try {
        result = await runRequest({
          requestText,
          adapter: item.adapter,
          // 试第几个就把那个变量换成哪个（和后台同一处规矩：覆盖的是**命中的键名**）
          vars: model == null ? vars : { ...vars, [mkey]: model },
          path: item.path,
          responseMode: item.responseMode
        });
      } catch (err) {
        result = { ok: false, status: 0, ms: 0, text: '', error: String(err && err.message), warnings: [], raw: '' };
      }
      const displayResult = await localizeResult({ ...result }, T);
      sent += 1;
      els.testResult.insertAdjacentHTML(
        'beforeend',
        testItemHtml(item, result, {
          model: attempts.length > 1 ? model : '',
          fallbackNumber: cfg.fallbacks.findIndex(fallback => fallback.id === item.id) + 1,
          displayError: displayResult.error
        })
      );

      if (result && result.text) {
        /* 和面板上一样：拿到译文就收工，后面压根不会发 —— 明说「第几条成的、后面多少没跑」，
           别让人以为漏跑了（也别让人以为上面那条「共 N 条」是「发了 N 条」）。 */
        got = true;
        const left = total - sent;
        const at = attempts.length > 1
          ? localizedTextHtml('opt_attempt_n_m', '第 $1$ 条第 $2$ 个 model 拿到译文', [i + 1, j + 1])
          : localizedTextHtml('opt_attempt_n', '第 $1$ 条拿到译文', [i + 1]);
        const tail = left ? localizedTextHtml(rotating ? 'opt_left_rotating' : 'opt_left_queued', '', [left]) : '';
        head.insertAdjacentHTML('beforeend', `<span class="badge ok">${at}${tail}</span>`);
        break;
      }
    }
  }
  head.querySelector('.spin')?.remove();
  if (!got) {
    head.insertAdjacentHTML(
      'beforeend',
      `<span class="badge err">${rotating
        ? localizedTextHtml('opt_test_fail_n', '$1$ 次都没拿到译文', [total])
        : localizedTextHtml('opt_test_fail_chain_n', '$1$ 条都没拿到译文', [chain.length])}</span>`
    );
  }

  } finally {
    /* 任何 early return 都要把按钮还回去，否则「发送中…」永久卡住 */
    btn.disabled = false;
    setTestCaption('#btn-test-label', 'opt_send');
  }
}
/* 测试结果里的「实际请求」那一块。配置栏和 OCR 栏摊的是同一份东西 —— 一处排版，两边共用。
   **打码不在这儿做**：产生 result 的那一层（engine 的 runRequest、lib/ocr.js 的 runOcr /
   runImageTranslate）早就把 Authorization 换成展示版了，这里再打一遍会叠成两层后缀。
   body 截一刀：长提示词会把这块撑爆。 */
function requestBlockHtml(req) {
  if (!req) return '';
  const text =
    `${req.method} ${req.url}\n` +
    Object.entries(req.headers || {}).map(([k, v]) => `${k}: ${v}`).join('\n') +
    (req.body ? '\n\n' + truncateText(req.body, 2000) : '');
  return `<div class="row"><div class="row-title">${localizedTextHtml('opt_row_actual', '实际请求')}</div><pre>${escapeHtml(text)}</pre></div>`;
}

function localizedTextHtml(key, fallback, params) {
  const args = params ? ` data-i18n-params="${escapeHtml(JSON.stringify(params))}"` : '';
  return `<span data-i18n="${escapeHtml(key)}"${args}>${escapeHtml(T(key, fallback, params))}</span>`;
}

function setTestCaption(selector, key) {
  const label = $(selector);
  label.dataset.i18n = key;
  label.textContent = T(key, label.textContent);
}

function resultErrorHtml(result) {
  if (!result) return '';
  if (result.problems?.length) {
    return result.problems.map(p => localizedTextHtml(p.code, p.text, p.params)).join('；');
  }
  if (result.errorCode) return localizedTextHtml(result.errorCode, result.error, result.errorParams);
  if (typeof result.code === 'string' && result.message) return localizedTextHtml(result.code, result.message);
  return escapeHtml(result.error || result.message || result);
}

/**
 * 块头上那行「为什么挂」。
 *
 * 错误正文长这样：`HTTP 400 - {"code":20015,"message":"max_tokens …"}`，后面**还跟着我们自己
 * 加的一句提示**（「模型上下文装不下这个 max_tokens。…」）—— 所以整体 `JSON.parse` 必然失败。
 * 直接按 `"message"` 把那段捞出来最稳，两种包法都认（`{"error":{"message":…}}` 和
 * `{"code":…,"message":…}`）。捞不到才退回「压平空白截断」——那样至少不会把 `{ "error": {` 摆出来当理由。
 */
function shortError(err) {
  const raw = String(err || '').trim();
  const m = /"message"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(raw);
  if (m) {
    try {
      return String(JSON.parse('"' + m[1] + '"')).trim();
    } catch {
      return m[1].replace(/\\(.)/g, '$1').trim();
    }
  }
  return raw.replace(/\s+/g, ' ').slice(0, 120);
}

/**
 * 一块测试结果的外壳 —— **配置栏和 OCR 栏共用这一处**。
 *
 * 规矩只有一条：**拿到结果的那块摊开，没拿到（失败 / 没识别出东西）的折起来**。
 * 一次测试可能挂好几个 model（配置栏）或者连着试几次（OCR 栏），全摊开就是好几屏的
 * 报错正文 + 完整请求体 + 原始响应（kniph 2026-10-14 报的「测试完直接冒出来这么多」）。
 *
 * 折起来时块头挂一行 `why`（为什么挂）—— 不然只剩一串 HTTP 503，还得逐块点开才知道原因。
 *
 * 注意这里**不含 `.result` 那层壳**：配置栏每块自己是一个 `.result.test-item`（调用方套上），
 * OCR 栏那个容器 `#ocr-test-result` 本身就是 `.result`（里面只有这一块）。
 */
function resultBlockHtml({ head = '', body = '', fold, why = '' }) {
  const headHtml = head + (fold && why ? `<span class="why">${escapeHtml(why)}</span>` : '');
  if (!fold) {
    return `<div class="result-head">${headHtml}</div><div class="result-body">${body}</div>`;
  }
  return `<mdui-collapse class="test-fold-collapse" accordion><mdui-collapse-item value="open" class="test-fold">` +
    `<div slot="header" class="result-head" role="button" tabindex="0" aria-expanded="false">${uiIcon('chevron')}${headHtml}</div>` +
    `<div class="result-body">${body}</div></mdui-collapse-item></mdui-collapse>`;
}

/** 链里某一条的测试结果（一块）。多条时逐块堆下去，每块自己带条头。
    `opts.model` 有值 = 这条请求在轮换 model（好几块长得一样，不标出来分不清哪块是哪个）。 */
function testItemHtml(item, r, opts = {}) {
  const rows = [];

  const badges = [
      `<span class="badge ${r.ok ? 'ok' : 'err'}">HTTP ${r.status || localizedTextHtml('opt_failed', '失败')}</span>`,
    `<span class="badge">${r.ms} ms</span>`
  ];
  // 轮换时把「这块试的是哪个 model」摆在最前面 —— 结果好坏都先要看出是哪个
  if (opts.model) badges.unshift(`<span class="badge">${escapeHtml(opts.model)}</span>`);
  if (r.usedPath) badges.push(`<span class="badge">${escapeHtml(r.usedPath)}</span>`);
  for (const w of r.warnings || []) {
    const caption = w?.code ? localizedTextHtml(w.code, w.text, w.params) + escapeHtml(w.shape || '') : escapeHtml(warnText(w));
    badges.push(`<span class="badge warn">${caption}</span>`);
  }
  if (r.missingVars && r.missingVars.length) {
    badges.push(`<span class="badge warn">${localizedTextHtml('opt_missing_vars', '未填变量 $1$', [r.missingVars.join(', ')])}</span>`);
  }

  if (opts.displayError || r.error) {
    rows.push(
      `<div class="row"><div class="row-title">${localizedTextHtml('opt_row_error', '错误')}</div><pre class="err-text">${resultErrorHtml(r)}</pre></div>`
    );
  }

  if (r.text) {
    rows.push(
      `<div class="row"><div class="row-title">${localizedTextHtml('opt_row_text', '提取到的译文')}</div><pre class="translated">${escapeHtml(r.text)}</pre></div>`
    );
  }

  if (r.request) rows.push(requestBlockHtml(r.request));

  if (r.raw) {
    const raw = truncateText(r.raw, 8000);
    rows.push(
      `<div class="row"><div class="row-title">${localizedTextHtml('opt_row_raw', '原始响应')}</div><pre>${escapeHtml(raw)}</pre></div>`
    );
  }

  const title = item.main ? localizedTextHtml('opt_main_req', '主请求') : localizedTextHtml('opt_ui_fallback_index', '后备 $1$', [opts.fallbackNumber]);
  return `<div class="result test-item">${resultBlockHtml({
    head: `<span class="badge">${title}</span>${badges.join('')}`,
    body: rows.join(''),
    fold: !r.text,
    why: shortError(opts.displayError)
  })}</div>`;
}

/* ---- 变量 ---- */

let editingVarIdx = -1;
let revealVariable = false;
let selectedVariable;

function varValueSummary(variable) {
  if (isSecretVar(variable.name)) return '••••••';
  const lines = String(variable.value || '').split('\n').filter(line => line.trim());
  if (!lines.length) return '';
  return lines.length > 1 ? lines[0] + ' | ' + T('opt_ui_value_lines', '共 $1$ 行', [String(lines.length)]) : lines[0];
}

function moveVariable(id, to) {
  const from = Number(id);
  const next = moveItem(state.vars, from, to);
  if (next === state.vars) return false;
  const selected = state.vars[editingVarIdx];
  state.vars = next;
  editingVarIdx = state.vars.indexOf(selected);
  renderVariableList();
  syncModelChips();
  persist();
  updatePreview();
  return true;
}

function bindVars() {
  const editor = $('#vars-editor');
  $('#btn-add-var').addEventListener('click', () => {
    const listScroll = window.scrollY;
    state.vars.push({name: '', value: ''});
    editingVarIdx = state.vars.length - 1;
    renderVars();
    openOptionsDetail(editor.closest('.tabpanel'), listScroll);
    $('#var-name').focus();
    persist();
  });
  bindSortDrag(els.varsBody, moveVariable);

  $('#var-name').addEventListener('input', event => {
    const row = state.vars[editingVarIdx];
    if (!row) return;
    const raw = event.target.value;
    const name = raw.replace(/[^\w.-]/g, '');
    if (row.name !== name) revealVariable = false;
    row.name = name;
    if (raw !== name) event.target.value = name;
    $('#var-validation').textContent = raw === name ? '' : T('opt_ui_invalid_var', '变量名仅支持字母、数字、下划线、点与连字符。');
    updateVarHeading(row);
    renderVarValue(row);
    renderVariableList();
    syncModelChips();
    scheduleSave();
    updatePreview();
  });
  $('#var-value').addEventListener('input', event => {
    const row = state.vars[editingVarIdx];
    if (!row || event.target.readonly || event.target.readOnly) return;
    row.value = event.target.value;
    renderVariableList();
    syncModelChips();
    scheduleSave();
    updatePreview();
  });
  $('#var-eye').addEventListener('click', () => {
    const row = state.vars[editingVarIdx];
    if (!row) return;
    revealVariable = !revealVariable;
    renderVarValue(row);
  });
  $('#var-delete').addEventListener('click', async () => {
    const row = state.vars[editingVarIdx];
    if (!row || !await confirmAction(() => T('opt_delete_variable', '删除变量'),
      () => T('opt_ui_delete_var', '确定删除「$1$」？', [row.name || T('opt_unnamed', '未命名')]), () => T('opt_delete_action', '删除'))) return;
    state.vars.splice(editingVarIdx, 1);
    editingVarIdx = Math.min(editingVarIdx, state.vars.length - 1);
    renderVars();
    syncModelChips();
    persist();
    updatePreview();
  });

  els.builtinBody.addEventListener('click', async event => {
    const button = event.target.closest('[data-copy-variable]');
    if (!button) return;
    const tip = button.parentElement;
    let message;
    try {
      await navigator.clipboard.writeText(button.dataset.copyVariable);
      button.innerHTML = uiIcon('check');
      message = T('popup_copied', '已复制');
    } catch {
      message = T('popup_copy_failed', '无法访问剪贴板');
    }
    tip.content = message;
    showSnackbar(message);
    clearTimeout(button.copyFeedbackTimer);
    button.copyFeedbackTimer = setTimeout(() => {
      button.innerHTML = uiIcon('copy');
      tip.content = button.getAttribute('aria-label');
    }, 1500);
  });
}

function updateVarHeading(variable) {
  const name = variable.name || T('opt_unnamed', '未命名');
  $('#var-title').textContent = name;
}

function renderVarValue(variable) {
  const secret = isSecretVar(variable.name);
  const masked = secret && !revealVariable;
  const field = $('#var-value');
  field.readonly = masked;
  field.value = masked ? '••••••' : variable.value;
  const eye = $('#var-eye');
  eye.hidden = !secret;
  updateSecretButton(eye, !secret || masked);
}

function renderVariableList() {
  $('#vars-count').textContent = state.vars.length;
  els.varsBody.replaceChildren(...state.vars.map((variable, index) => sortableRow({
    id: String(index),
    name: variable.name,
    sub: varValueSummary(variable),
    active: editingVarIdx === index,
    index,
    total: state.vars.length,
    listEl: els.varsBody,
    onSelect: () => {
      const listScroll = window.scrollY;
      editingVarIdx = index;
      renderVars();
      openOptionsDetail($('#vars-editor').closest('.tabpanel'), listScroll);
    },
    onMove: moveVariable
  })));
}

function renderVars() {
  const editor = $('#vars-editor');
  if (editingVarIdx < 0 || editingVarIdx >= state.vars.length) editingVarIdx = state.vars.length ? 0 : -1;
  const variable = state.vars[editingVarIdx];
  if (selectedVariable !== variable) {
    revealVariable = false;
    selectedVariable = variable;
  }
  renderVariableList();
  editor.hidden = !variable;
  $('#vars-empty').hidden = Boolean(variable);
  if (!variable) {
    closeOptionsDetail(editor.closest('.tabpanel'));
    return;
  }
  $('#var-name').value = variable.name;
  $('#var-validation').textContent = '';
  updateVarHeading(variable);
  renderVarValue(variable);
}

function renderBuiltinVariables() {
  const entries = Object.entries(BUILTIN_VAR_HINTS);
  $('#builtin-count').textContent = entries.length;
  els.builtinBody.innerHTML = entries.map(([key, hint]) => {
    const token = '{{' + key + '}}';
    const description = escapeHtml(VAR_HINT_KEYS[key] ? T(VAR_HINT_KEYS[key], hint) : hint);
    const label = escapeHtml(T('opt_ui_copy_variable', '复制 $1$', [token]));
    return `<mdui-list-item class="builtin-row" nonclickable alignment="start"><mdui-collapse class="builtin-collapse" accordion><mdui-collapse-item value="open" class="builtin-collapse-item"><button type="button" slot="header" class="collapse-trigger" aria-expanded="false"><code>${token}</code>${uiIcon('right')}</button><p>${description}</p></mdui-collapse-item></mdui-collapse>` +
      `<mdui-tooltip slot="end-icon" class="options-tooltip" content="${label}"><mdui-button-icon variant="standard" data-copy-variable="${token}" aria-label="${label}">${uiIcon('copy')}</mdui-button-icon></mdui-tooltip></mdui-list-item>`;
  }).join('');
  const syncBuiltins = () => {
    const mobile = narrowOptions.matches;
    for (const collapse of els.builtinBody.querySelectorAll('.builtin-collapse')) {
      collapse.disabled = mobile;
      setCollapseOpen(collapse, mobile);
    }
  };
  syncBuiltins();
  if (!builtinResizeBound) {
    builtinResizeBound = true;
    narrowOptions.addEventListener('change', () => {
      const mobile = narrowOptions.matches;
      for (const collapse of els.builtinBody.querySelectorAll('.builtin-collapse')) {
        collapse.disabled = mobile;
        setCollapseOpen(collapse, mobile);
      }
    });
  }
}

/* ---- OCR 供应商 ---- */
/* 结构刻意和配置列表一样（点一条就切过去），少一套心智模型 —— 连排序拖动都是同一套。 */

function currentOcrProvider() {
  return state.ocr.providers.find((p) => p.id === editingOcrId) || null;
}

/** 列表里那行小字：请求模板里第一个 URL，够认人就行 */
function summarizeOcr(p) {
  return summarizeUrl(p.request, T('opt_tpl_not_filled', '(还没填请求模板)'));
}

/* OCR 供应商列表：和「配置」栏**同一套行、同一套操作**（`sortableRow` + 拖动 + ↑↓）——
   三处左栏一个逻辑（kniph 2026-10-14：这三个部分都要复用同一套）。
   挪动落点是 `state.ocr.providers` 的先后；选中项按 id 走，不会指错。 */
function renderOcrList() {
  els.ocrList.innerHTML = '';
  $('#ocr-count').textContent = state.ocr.providers.length;

  state.ocr.providers.forEach((p, idx) => {
    els.ocrList.appendChild(sortableRow({
      id: p.id,
      name: p.name,
      sub: summarizeOcr(p),
      active: p.id === editingOcrId,
      index: idx,
      total: state.ocr.providers.length,
      listEl: els.ocrList,
      onSelect: () => selectOcr(p.id),
      onMove: moveOcrProvider
    }));
  });
}

/** 把一条供应商挪到新位置（`to` 是完整数组里、移除之后的坐标） */
function moveOcrProvider(id, to) {
  /* **先把编辑器里正在打的东西收回 state**：不收的话下面 persist() 会先
     collectOcrEditor() 再写，而那次写用的是「回收时刻」的 state ——
     和这里刚设好的 providers 顺序打架，表现为「拖完顺序一闪就弹回去」（实测复现）。 */
  collectOcrEditor();
  const from = state.ocr.providers.findIndex((p) => p.id === id);
  if (from < 0) return false;
  const next = moveItem(state.ocr.providers, from, to);
  if (next === state.ocr.providers) return false; // 原地没动
  state.ocr.providers = next;
  renderOcrList();
  persist();
  return true;
}

/* ---- 图片配置 ---- */
/* **不是另一份配置**：数据还是 state.configs，这里只是把「填了图片请求模板」
   的那些滤出来，外加一个自己的选中项（state.ocr.imageConfigId）。
   这样翻图前不用先回顶栏把配置切成支持视觉的那条，也不会把图发给纯文字接口。
   **新建 / 删除 / 改名一概回「配置」栏**（那是内容，两处都能编辑迟早打架）；
   但**排序在这儿也能做**，因为顺序本来就只有一个地方存 —— `state.configs` 的先后，
   所以在这儿拖完「配置」栏会跟着变（kniph 要的：逻辑和配置列表一样）。 */

/** 能翻图的配置 = **轮换链里随便哪条**（主请求或后备）填了图片请求模板的那些。
    判据只有 `canTranslateImage` 一处，和面板顶栏那份下拉、`pickRequestConfig` 同口径
    —— 后备上挂了图片模板的配置，在这儿也得看得见。 */
function imageConfigs() {
  return state.configs.filter(canTranslateImage);
}

/* 真正去发图的那一条：链里**第一条填了图片请求模板**的请求条目（主请求或某条后备）。
   图片模板挂在后备上时，主请求那段文字模板根本喂不进图，测试 / 预览要挑的就是这条。
   返回的是条目（`{ id, name, main, imageRequest, path, … }`），不是配置。 */
function imageItem(c) {
  if (!c) return null;
  return requestChain(c).find((r) => String(r.imageRequest || '').trim()) || null;
}

/* 直传模式下左栏「选中的那条」——「测试」和「请求预览」都以它为准。
   选中项失效（那条被删了 / 图片模板被清空了）时和列表一样落回第一条，别让测试悬空。 */
function imageTestConfig() {
  const list = imageConfigs();
  if (!list.length) return null;
  return list.find((c) => c.id === state.ocr.imageConfigId) || list[0];
}

function renderImageConfigList() {
  const list = imageConfigs();
  els.imgcfgList.innerHTML = '';
  const select = $('#image-config-select');
  $('#ocr-count').textContent = list.length;
  setSelectItems(select, list.map(config => ({ value: config.id, text: config.name })));
  select.disabled = !list.length;
  syncImageConfigUi(list.length > 0);

  // 一条都没有：把引导摊在列表里，别只留个空框
  if (!list.length) {
    els.oName.value = T('opt_img_configs', '图片配置');
    const empty = document.createElement('p');
    empty.className = 'hint';
    empty.textContent = T('opt_image_list_empty', '在“配置”页给主请求或后备请求填写图片模板后，配置会显示在这里。');
    els.imgcfgList.appendChild(empty);
    closeOptionsDetail(els.ocrEditor.closest('.tabpanel'));
    if (state.ocr.imageConfigId) {
      state.ocr.imageConfigId = '';
      scheduleSave();
    }
    return;
  }

  // 选中的那条被删了 / 图片模板被清空了：挑回第一条，别让选中项悬空
  // （background 那边也有兜底 —— 找不到就退回顶栏那条）
  if (!list.some((c) => c.id === state.ocr.imageConfigId)) {
    state.ocr.imageConfigId = list[0].id;
    scheduleSave();
  }

  setSingleValue(select, state.ocr.imageConfigId);
  const config = imageTestConfig();
  const imageName = config.name;
  const item = imageItem(config);
  const index = config.fallbacks.findIndex(fallback => fallback.id === item.id);
  const source = item.main ? T('opt_main_req', '主请求')
    : T('opt_ui_fallback_index', '后备 $1$', [String(index + 1)]);
  $('#image-request-source').textContent = T('opt_source_image_template', '$1$ - 图片模板。', [source]);
  els.oName.value = imageName;
  const compareEnabled = clampSlots(state.settings.panelSlots) > 1;
  const imgCompareSet = new Set(compareEnabled ? imgSlotConfigIds() : []);
  for (let i = 0; i < list.length; i++) {
    const c = list[i];
    // 副标题摊的是「真会去发图的那一条」的模板地址 —— 图片模板挂在后备上时，
    // 摊主请求那段文字模板会让人以为配错了
    const it = imageItem(c);
    els.imgcfgList.appendChild(sortableRow({
      id: c.id,
      name: c.name,
      sub: it ? summarizeUrl(it.imageRequest, T('opt_empty', '空')) : T('opt_empty', '空'),
      active: c.id === state.ocr.imageConfigId,
      inCompare: imgCompareSet.has(c.id),
      index: i,
      total: list.length,
      listEl: els.imgcfgList,
      onSelect: () => selectImageConfig(c.id),
      onMove: moveImageConfig,
      /* 点行 = 加入对比。原来这里没传这两个回调 —— 图片配置永远只能选一条来编辑，
         表现就是「勾了禁用外置 OCR 之后不能多选」（kniph 2026-10-18 报的）。 */
      onAddToCompare: compareEnabled ? toggleImgSlotConfig : null,
      onRemoveFromCompare: compareEnabled ? (cid) => toggleImgSlotConfig(cid, { force: false }) : null
    }));
  }
}

function selectImageConfig(id) {
  const listScroll = window.scrollY;
  state.ocr.imageConfigId = id;
  renderImageConfigList();
  renderOcrPreview();
  els.ocrTestResult.hidden = true;
  persist(false);
  openOptionsDetail(els.ocrEditor.closest('.tabpanel'), listScroll);
}

/**
 * 在「图片配置」列表里挪一条。
 *
 * 那份列表是 `state.configs` 的**过滤视图**，排序动的还是 `state.configs` 本身
 * （`moveVisibleItem` 换算下标）—— 另存一份顺序就是第二个真相源。
 * 副作用是「配置」栏的先后跟着一起变，所以两个列表都要重画。
 *
 * `to` 是**过滤视图**里的下标，别和 `moveConfig` 那个完整数组下标混了。
 */
function moveImageConfig(id, to) {
  flushEditor();
  const vis = imageConfigs().map((c) => c.id);
  const from = vis.indexOf(id);
  if (from < 0) return false;
  const next = moveVisibleItem(state.configs, vis, from, to);
  if (next === state.configs) return false; // 原地没动
  state.configs = next;
  /* 配置顺序变了（state.configs 是同一份数据）→ 两份对比名单重排 + 配置栏也重画。
     以前只画了图片那份，文字配置栏的 DOM 停在老顺序上，
     和存档不一致（e2e 的「配置栏跟着一起重排」当场抓住）。 */
  state.settings.slotConfigs = sortByConfigOrder(slotConfigIds());
  state.settings.imageSlotConfigs = sortByConfigOrder(imgSlotConfigIds());
  renderConfigList();
  renderImageConfigList();
  persist();
  return true;
}

/** 「禁用外置 OCR」是全局开关，不属于任何一条供应商 */
function renderOcrDisabled() {
  const off = !!state.ocr.disabled;
  const switchedMode = els.ocrEditor.classList.contains('is-imgcfg') !== off;
  const provider = currentOcrProvider();
  els.oDisabled.checked = off;

  els.ocrEditor.hidden = !off && !provider;
  els.ocrEmpty.hidden = off || Boolean(provider);
  els.ocrList.hidden = off;
  els.imgcfgList.hidden = !off;
  els.ocrListTitle.textContent = off ? T('opt_img_configs', '图片配置') : T('opt_ui_ocr_list', 'OCR 列表');
  $('#ocr-request-card').hidden = off;
  $('#ocr-direct-tools').hidden = !off;
  $('#image-config-picker').hidden = !off;
  els.btnOcrRename.hidden = off;
  $('#o-save-status').hidden = off;
  // 图片配置不能在 OCR 栏新建 —— 数据只有一份，维护入口也只留一个
  els.btnOcrNew.hidden = off;
  els.ocrEditor.classList.toggle('is-imgcfg', off);
  // 先画列表（里面会把失效的选中项落回第一条），再决定测试按钮的状态
  if (off) renderImageConfigList();
  else {
    els.oName.value = provider?.name || '';
    els.oName.placeholder = T('opt_unnamed', '未命名');
    syncImageConfigUi(false);
  }
  els.oName.readOnly = off;
  els.oTestLabel.textContent = off ? T('opt_ui_image_test', '图片翻译测试') : T('opt_ui_ocr_test', 'OCR 测试');
  if (!off) $('#ocr-count').textContent = state.ocr.providers.length;
  /* 图是从哪一条发出去的 —— 图片模板挂在后备上时摊的是后备那一段，
     不说一句会让人以为预览摊错了（「我主请求里没写这个啊」）。 */
  $('#ocr-preview-privacy').textContent = off
    ? T('opt_preview_masked_image', '预览使用示例图，凭据已隐藏。')
    : T('opt_preview_masked', '凭据已隐藏。');
  if ((!off && !provider) || (switchedMode && narrowOptions.matches)) {
    closeOptionsDetail(els.ocrEditor.closest('.tabpanel'));
  }
}

function renderOcrEditor() {
  renderOcrDisabled();
  const p = currentOcrProvider();

  if (!p) {
    if (state.ocr.disabled) renderOcrPreview();
    return;
  }

  // 只翻译内置说明，用户自己编辑或导入的备注原样显示。
  const builtin = OCR_PROVIDERS.find(item => item.id === p.id && item.note === p.note);
  const noteText = builtin?.noteKey ? T(builtin.noteKey, p.note) : (p.note || '');
  els.oNote.textContent = noteText;
  // 主请求 + 后备，和配置栏同一套块（blockHtml 的 ocr 变体）
  renderOcrBlocks(p);

  // 换了一条供应商，上一次的测试结果就不是这条的了 —— 收起来，免得看岔
  els.ocrTestResult.hidden = true;

  renderOcrPreview();

  // 只剩一条时不让删：删空了功能就没了（内置那条就算删了下次启动也会被补回来）
  els.btnOcrDelete.disabled = state.ocr.providers.length <= 1;
}

/* ---- OCR 的「完整请求」预览 ---- */
/* 和配置栏那个「请求预览」一个意思：**别让人猜扩展到底发了什么**。
   OCR 也是一段可编辑的模板了 —— 摊出来才看得清。
   图片位置塞一张**假的**小图：真截图是几十万字符的 data URL，摊出来没法读。 */

const OCR_SAMPLE_IMAGE = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==';

function renderOcrPreview() {
  /* 直传模式下预览的是**左边那条图片配置的图片请求模板**（用一张示例图），
     不然勾上之后完全看不到扩展会发什么 —— 而预览和真发的是同一处组装。 */
  const off = !!state.ocr.disabled;
  const p = off
    ? (() => {
        // 摊的是「真会去发图的那一条」（见 imageItem）：图片模板挂在后备上时也摊得出来
        const it = imageItem(imageTestConfig());
        return it ? { request: it.imageRequest, responsePath: it.path } : null;
      })()
    : currentOcrProvider();
  if (!p) {
    els.oPreview.textContent = off
        ? T('opt_img_none_left', '左边还没有能翻图的配置。去「配置」栏给能看图的那条填上「图片请求模板」，这里就会摊出来。')
      : '';
    return;
  }

  // 组装和真发出去的是同一个函数（lib/ocr.js 的 previewOcrRequest）。
  // vars 用真的用户变量 —— {{apiKey}} 解出来的值会在这里被打码，别慌
  let vars;
  try {
    vars = buildVars(state, '', { image: OCR_SAMPLE_IMAGE });
  } catch {
    vars = {};
  }

  /* 有后备就**一条条摊**（和配置栏那个预览一样）：不然挂了主请求之后发的是哪一段，
     在这儿根本看不见。链的取法和 background 里同一处（lib/requests.js 的 requestChain）。 */
  const chain = off
    ? [{ request: p.request, path: p.responsePath }]
    : requestChain({ ...p, path: p.responsePath || '' });

  const parts = chain.map((item) => {
    const req = previewOcrRequest(item, OCR_SAMPLE_IMAGE, vars);
    const notes = (req.warnings || []).map(warnText);
    if (req.style) notes.unshift(T('opt_style_prefix', '写法：') + (req.style === 'raw' ? T('opt_style_raw', '原始 HTTP 报文') : 'curl') + T('opt_style_auto', ' (自动识别)'));
    if (/{{image(Base64|UrlEncoded)?}}/.test(String(item.request || ''))) {
    notes.push(T('opt_note_fake_image', `预览里的示例图，实际会换成真截图。`));
    }
    const head = chain.length > 1 ? '—— ' + (item.main ? T('opt_main_req', '主请求') : (item.name || T('opt_fallback_word', '后备'))) + ' ——' : '';
    return head ? head + '\n' + formatPreview(req, notes) : formatPreview(req, notes);
  });

  els.oPreview.textContent = parts.join('\n\n');
}

/** 把编辑框里的东西写回当前那条供应商。切走之前必须调一次。
    块的读写和配置栏**同一套**（`readBlock` + 按 DOM 顺序对回去），差别只是字段少两项。 */
function collectOcrEditor() {
  if (!readyTabs.has('ocr') || state.ocr.disabled || els.oName.readOnly) return null;
  const p = currentOcrProvider();
  if (!p) return null;
  p.name = els.oName.value.trim() || T('opt_unnamed_provider', '未命名供应商');

  for (const node of els.ocrBlocks.querySelectorAll('.req-block')) {
    const isMain = node.dataset.id === p.id;
    const item = isMain ? p : (p.fallbacks || []).find((f) => f.id === node.dataset.id);
    if (!item) continue;
    const b = readBlock(node);
    if (isMain) {
      p.request = b.request;
      p.responsePath = b.path;
      p.mainEnabled = b.enabled;
    } else {
      item.request = b.request;
      item.path = b.path;
      item.enabled = b.enabled;
    }
  }
  return p;
}

function selectOcr(id) {
  const listScroll = window.scrollY;
  collectOcrEditor();
  editingOcrId = id;
  state.ocr.activeId = id;
  renderOcrList();
  renderOcrEditor();
  persist(false);
  openOptionsDetail(els.ocrEditor.closest('.tabpanel'), listScroll);
}

function bindOcr() {
  /* 左栏三处同一套排序：配置列表 / 图片配置 / **OCR 供应商**（顺序也有意义了 ——
     它就是「先试哪条」之外的又一种表达；kniph 2026-10-14：三个部分复用同一套逻辑）。 */
  bindSortDrag(els.ocrList, moveOcrProvider);

  $('#image-config-select').addEventListener('change', event => {
    if (!keepSingleValue(event.target, state.ocr.imageConfigId)) return;
    toggleImgSlotConfig(event.target.value, {force: true, redraw: false});
    selectImageConfig(event.target.value);
  });

  els.oName.addEventListener('input', () => {
    if (els.oName.readOnly) return;
    const p = currentOcrProvider();
    if (!p) return;
    p.name = els.oName.value;
    // 名称出现在列表那行
    renderOcrList();
    scheduleSave();
  });

  /* 请求块是动态画的 → 事件挂容器上（委托），和配置栏同一套写法。 */
  /* 和配置栏共用一套输入委托（`bindBlockInputs`）—— 只差收尾刷什么 */
  bindBlockInputs(els.ocrBlocks, () => {
    collectOcrEditor();
    renderOcrList();
    renderOcrPreview();
    scheduleSave();
  });

  // 折叠 / 增删改：和配置栏**同一个处理器体**（抽出来两边共用，别复制）
  bindBlockActions({
    collect: collectOcrEditor,
    render: () => {
      renderOcrBlocks(currentOcrProvider());
      renderOcrList();
      renderOcrPreview();
    }
  }, els.ocrBlocks);

  els.btnOcrAddFallback.addEventListener('click', () => {
    const p = collectOcrEditor();
    if (!p) return;
    p.fallbacks = p.fallbacks || [];
    p.fallbacks.push(normalizeOcrItem({ request: p.request }));
    renderOcrBlocks(p);
    renderOcrList();
    renderOcrPreview();
    persist();
  });

  els.oDisabled.addEventListener('change', () => {
    collectOcrEditor();
    state.ocr.disabled = els.oDisabled.checked;
    renderOcrDisabled();
    // 预览换对象了（供应商 ↔ 图片配置），上次的测试结果也不再是这一套的了
    renderOcrPreview();
    els.ocrTestResult.hidden = true;
    scheduleSave();
  });

  els.btnOcrNew.addEventListener('click', () => {
    const listScroll = window.scrollY;
    collectOcrEditor();
    // 新供应商的初始模板直接抄内置那条 —— 手抄一份的话，改了内置模板这里会漂。
    // **不预填备注**：原来塞过一句「照着内置那条改：换地址、模型名、提示词，占位符别动」——
    // 那是配置栏已经教过的事（kniph 2026-10-14 要求删），而且备注显示在 pane 最底下，
    // 等看见它时人早就写完了。
    const p = normalizeOcrProvider({
    name: T('opt_new_provider', '新供应商'),
      note: '',
      request: OCR_PROVIDERS[0].request
    });
    state.ocr.providers.push(p);
    editingOcrId = state.ocr.activeId = p.id;
    renderOcrList();
    renderOcrEditor();
    // 落到名称框上（请求模板默认收起，聚焦它还得先摊块）
    openOptionsDetail(els.ocrEditor.closest('.tabpanel'), listScroll);
    els.oName.focus();
    els.oName.select();
    scheduleSave();
  });

  els.btnOcrDuplicate.addEventListener('click', () => {
    const src = collectOcrEditor();
    if (!src) return;
    const copy = normalizeOcrProvider({
      ...src,
      id: '',
    name: (src.name || T('opt_unnamed', '未命名')) + T('opt_copy_suffix', ' 副本'),
    });
    state.ocr.providers.push(copy);
    editingOcrId = state.ocr.activeId = copy.id;
    renderOcrList();
    renderOcrEditor();
    scheduleSave();
  });

  els.btnOcrDelete.addEventListener('click', async () => {
    const p = currentOcrProvider();
    if (state.ocr.disabled || !p || state.ocr.providers.length <= 1) return;
    if (!await confirmAction(() => T('opt_delete_ocr', '删除 OCR 配置'),
      () => T('opt_confirm_del_provider', '删除 OCR 供应商「$1$」？', [p.name]), () => T('opt_delete_action', '删除'))) return;

    const idx = state.ocr.providers.findIndex((x) => x.id === p.id);
    if (idx < 0 || state.ocr.providers.length <= 1) return;
    state.ocr.providers.splice(idx, 1);
    // 内置的那两条会在 loadState 里被自动补齐 —— 删掉就得记一笔，否则下次启动又回来了
    if (BUILTIN_OCR_IDS.includes(p.id) && !state.ocr.hidden.includes(p.id)) {
      state.ocr.hidden.push(p.id);
    }

    const next = state.ocr.providers[Math.min(idx, state.ocr.providers.length - 1)];
    editingOcrId = state.ocr.activeId = next.id;
    renderOcrList();
    renderOcrEditor();
    persist();
  });

  els.ocrTestBtn.addEventListener('click', runOcrTest);

  els.ocrTestImg.addEventListener('change', () => {
    const f = els.ocrTestImg.files && els.ocrTestImg.files[0];
    ocrTestFile = f || null;
    els.ocrTestResult.hidden = true; // 换图了就把上次的结果收起来

  });
}

/* ---- OCR 测试 ---- */
/* 和配置栏那个「测试」同构：发一次真请求，把结果摊开看。
   区别只在输入 —— 那边是一段文本，这边是一张图片：默认拿**剪切板里的第一张图**
   （就是你平时右键要翻的那张），也可以先挑一张本地图片再点。 */

function truncateText(s, n) {
  const t = String(s ?? '');
    return t.length > n ? t.slice(0, n) + T('opt_truncated_suffix', '\n\n… (已截断，共 $1$ 字)', [String(t.length)]) : t;
}

/** 剪切板里的第一张图。「里面没图」和「压根读不到」分开报 */
async function clipboardImage() {
  const unavailable = T('bg_clip_unavailable', '读不到剪切板，浏览器没放开剪贴板权限？');
  if (!navigator.clipboard || !navigator.clipboard.read) {
    throw new Error(unavailable);
  }

  let items;
  try {
    items = await navigator.clipboard.read();
  } catch (err) {
    throw new Error(unavailable + ' — ' + ((err && err.message) || err));
  }

  for (const item of items || []) {
    const type = pickImageMime(item && item.types);
    if (!type) continue;
    const blob = await item.getType(type);
    const bytes = new Uint8Array(await blob.arrayBuffer());
    return { dataUrl: toDataUrl(bytes, type), bytes: bytes.length, sourceHtml: localizedTextHtml('opt_source_clipboard', '剪切板') };
  }

  throw new Error(T('bg_no_image', '剪切板里没有图片'));
}

async function fileImage(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
    return { dataUrl: toDataUrl(bytes, file.type), bytes: bytes.length,
      sourceHtml: localizedTextHtml('opt_source_local_image', '本地图片 $1$', [file.name]) };
}

async function runOcrTest() {
  const btn0 = els.ocrTestBtn;
  if (btn0.disabled) return;   // 重入闸（Enter / 连点）
  /* **必须在 await 之前禁用**：下面 collectOcrEditor + await persist 期间按钮要是能点，
     双击就会起两轮，两个结果交替写 #ocr-test-result。 */
  btn0.disabled = true;
    setTestCaption('#btn-ocr-test-label', 'opt_testing');
  try {
  /* 两块活儿共用一个按钮：
       * 平时——测当前这条 OCR 供应商（走 runOcr）；
       * 勾了「禁用外置 OCR」——测左边选中的那条**图片配置**的图片请求模板（走 runImageTranslate），
         这条路在右键截图之前没有别的地方能试。 */
  const off = !!state.ocr.disabled;
  let target = null;
  if (off) {
    target = imageTestConfig();
  } else {
    collectOcrEditor();
    await persist(false);
    target = currentOcrProvider();
  }
  if (!target) return;

  /* 直传模式下真正发出去的是**条目**（图片模板挂后备上时就是那条后备，见 imageItem）。
     名字按它显示 —— 不然测成功了你都不知道是主请求成的还是后备成的。 */
  const item = off ? imageItem(target) : null;
  const fallbackIndex = target.fallbacks?.findIndex(fallback => fallback.id === item?.id) ?? -1;
  const label = escapeHtml(target.name) + (fallbackIndex >= 0
    ? ' | ' + localizedTextHtml('opt_ui_fallback_index', '后备 $1$', [fallbackIndex + 1]) : '');

  const btn = els.ocrTestBtn;
  /* 剪切板读取可能花几百毫秒 —— 拿到图之前就禁用，双击不会并发两轮测试 */
  btn.disabled = true;
  const box = els.ocrTestResult;
  box.hidden = false;

  let shot = null;
  try {
    shot = ocrTestFile ? await fileImage(ocrTestFile) : await clipboardImage();
  } catch (err) {
    btn.disabled = false; // 提前禁用了就得在这儿放开，不然测试按钮永久卡死
    setTestCaption('#btn-ocr-test-label', 'opt_test');
    box.innerHTML =
    '<div class="result-head"><span class="badge err">' + localizedTextHtml('opt_no_image', '没拿到图片') + '</span>' +
      `<span class="badge">${label}</span></div>` +
    '<div class="result-body"><div class="row"><div class="row-title">' + localizedTextHtml('opt_reason', '原因') + '</div>' +
      `<pre class="err-text">${resultErrorHtml(err)}</pre></div></div>`;
    return;
  }

  const srcLabel = shot.sourceHtml + ' | ' + formatBytes(shot.bytes);
  setTestCaption('#btn-ocr-test-label', off ? 'opt_translating' : 'opt_recognizing');
  box.innerHTML =
    '<div class="result-head"><i class="spin" aria-hidden="true"></i><span class="badge">' + localizedTextHtml('panel_requesting', '请求中…') + '</span>' +
    `<span class="badge">${label}</span>` +
    `<span class="badge">${srcLabel}</span></div>`;

  let r = null;
  let err = null;
  try {
    const vars = buildVars(state, '', { image: shot.dataUrl });
    r = off
      ? await runImageTranslate({ config: item || target, dataUrl: shot.dataUrl, vars })
      : await runOcr({ provider: target, dataUrl: shot.dataUrl, vars });
  } catch (e) {
    err = e;
  }

  btn.disabled = false;
    setTestCaption('#btn-ocr-test-label', 'opt_test');
  const ocrFallback = /^后备 (\d+)$/.exec(r?.from || '');
  renderOcrTestResult({
    // 是后备成的就带上那一跳：不然只看到供应商名，不知道该改哪段
      name: label + (ocrFallback ? ' | ' + localizedTextHtml('opt_ui_fallback_index', '后备 $1$', [ocrFallback[1]]) : ''),
    srcLabel,
    r,
    err,
      textTitle: off ? localizedTextHtml('opt_translation', '译文') : localizedTextHtml('opt_recognized_text', '识别到的文字')
  });
  } finally {
    /* 任何一条 early return 都要把按钮还回去，否则「测试中…」永久卡住 */
    btn0.disabled = false;
    setTestCaption('#btn-ocr-test-label', 'opt_test');
  }
}
  function renderOcrTestResult({ name, srcLabel, r, err, textTitle }) {
  const status = err ? err.status : r.status;
  const ms = err ? err.ms : r.ms;

  const badges = [`<span class="badge ${err ? 'err' : 'ok'}">HTTP ${status ? escapeHtml(String(status)) : localizedTextHtml('opt_failed', '失败')}</span>`];
  if (typeof ms === 'number') badges.push(`<span class="badge">${ms} ms</span>`);
  badges.push(`<span class="badge">${name}</span>`);
  badges.push(`<span class="badge">${srcLabel}</span>`);

  const rows = [];
  if (err) {
    rows.push(
      `<div class="row"><div class="row-title">${localizedTextHtml('opt_row_error', '错误')}</div><pre class="err-text">${resultErrorHtml(err)}</pre></div>`
    );
  }
  if (r && r.text) {
    rows.push(
      `<div class="row"><div class="row-title">${textTitle}</div><pre class="translated">${escapeHtml(
        r.text
      )}</pre></div>`
    );
  }

  // 失败时也要把请求和响应摊出来 —— 配错了（模型名、key、提示词）全靠这两块定位
  rows.push(requestBlockHtml((err && err.request) || (r && r.request)));

  const raw = (err && err.raw) || (r && r.raw);
  if (raw) {
    rows.push(
      `<div class="row"><div class="row-title">${localizedTextHtml('opt_row_raw', '原始响应')}</div><pre>${escapeHtml(
        truncateText(raw, 8000)
      )}</pre></div>`
    );
  }

  /* 同样的规矩：**没拿到结果的那一块折起来**（和配置栏共用 resultBlockHtml）——
     OCR 这边「失败」= 报错、或者请求通了但一个字都没认出来。 */
  els.ocrTestResult.innerHTML = resultBlockHtml({
    head: badges.join(''),
    body: rows.join(''),
    fold: !(r && r.text),
      why: shortError((err && err.message) || T('opt_no_text_recognized', '请求成功但没认出任何文字'))
  });
}

/* ---- 设置 ---- */

/* 设置面板的**唯一真相源**：一条设置项 = 表里一行。
   绑定（bindSettings）和回填（renderSettings）都从这张表跑，别在两处各手抄一遍
   —— 加一条设置只改这里 + options.html 里那个控件。

   每行的字段：
     sel   —— 控件的 CSS 选择器（也是取值用的那个）
     key   —— state.settings 里的字段名
     kind  —— 'value' | 'checked' | 'number'，决定怎么读 / 怎么写
     load  —— 存档值 → 控件值。**老存档缺这个字段时在这里兜底**（`??` / `!== false`）
     save  —— 控件值 → 存档值（checked 取布尔、number 取数字）
     after —— 改完之后的副作用（有的设置要立刻刷预览 / 换主题）

   '#s-lang'（目标语言）不在表里 —— 它是「下拉 + 自己填」两个控件合成一个值，
   单独走 renderTargetLang / bindTargetLang。预览卡片由 SETTING_CHOICES 绑定。 */
const SETTING_MAP = [
  {
    sel: '#s-ctx', key: 'contextMenu', kind: 'checked',
    load: (v) => !!v, save: (el) => el.checked
  },
  {
    // 缺席按「开」算 —— 这条是新加的，老存档里没有这个字段
    sel: '#s-ocrmenu', key: 'ocrMenu', kind: 'checked',
    load: (v) => v !== false, save: (el) => el.checked
  },
  {
    sel: '#s-shotmenu', key: 'shotMenu', kind: 'checked',
    load: (v) => v !== false, save: (el) => el.checked
  },
  {
    // 清空输入框时退回默认 8000 —— 写 0 是「一个字都不发」，而 popup 那边
    // slice(0, 0) 会把选中的文字整个吞掉（2026-10-18 复查）
    sel: '#s-max', key: 'maxChars', kind: 'number',
    load: (v) => v, save: (el) => clampInputNumber(el, 8000, 100, 200000)
  },
  {
    sel: '#s-framebridge', key: 'frameBridge', kind: 'checked',
    load: (v) => v !== false, save: (el) => !!el.checked
  },
  {
    sel: '#s-slotinsert', key: 'slotInsert', kind: 'value',
    load: (v) => (v === 'head' ? 'head' : 'tail'),
    save: (el) => (el.value === 'head' ? 'head' : 'tail')
  },
  {
    sel: '#s-historymax', key: 'historyMax', kind: 'number',
    load: (v) => v, save: (el) => Math.max(0, Math.round(Number(el.value) || 0)),
    after: () => renderHistory()
  },
  {
    sel: '#s-width', key: 'panelWidth', kind: 'number',
    load: (v) => v,
    save: (el) => clampInputNumber(el, DEFAULT_SETTINGS.panelWidth, 280, 1600)
  },
  {
    sel: '#s-height', key: 'panelHeight', kind: 'number',
    load: (v) => v, save: (el) => clampInputNumber(el, 0, 0, 2000),
    after: () => syncPanelHeightMode()
  },
  {
    sel: '#s-src-maxh', key: 'srcMaxHeight', kind: 'number',
    load: (v) => v ?? DEFAULT_SETTINGS.srcMaxHeight,
    save: (el) => clampInputNumber(el, DEFAULT_SETTINGS.srcMaxHeight, 0, 100)
  },
  {
    sel: '#s-maxh', key: 'panelMaxHeight', kind: 'number',
    load: (v) => v ?? DEFAULT_SETTINGS.panelMaxHeight,
    save: (el) => clampInputNumber(el, DEFAULT_SETTINGS.panelMaxHeight, 0, 100)
  },
  {
    sel: '#s-font', key: 'fontSize', kind: 'number',
    load: (v) => v, save: (el) => clampInputNumber(el, DEFAULT_SETTINGS.fontSize, 11, 48)
  },

  {
    sel: '#s-showsrc', key: 'showOriginal', kind: 'checked',
    load: (v) => !!v, save: (el) => el.checked
  },
  {
    sel: '#s-panelcss', key: 'panelCss', kind: 'value',
    load: (v) => String(v == null ? '' : v), save: (el) => el.value
  },
  {
    sel: '#s-trigsize', key: 'triggerSize', kind: 'number',
    load: (v) => clampTriggerSize(v), save: (el) => Number(el.value) || 0,
    // 按钮大小是即时可见的，改一下就刷预览
    after: () => renderPreview()
  },
  {
    // 缺席按 5 算 —— 这条是新加的，老存档里没有（5 就是它的默认值）
    sel: '#s-trigidle', key: 'triggerIdleSec', kind: 'number',
    load: (v) => v ?? 5, save: (el) => Number(el.value) || 0
  },
  {
    // 缺席按 0.5 算 —— 同上
    sel: '#s-trigleave', key: 'triggerLeaveSec', kind: 'number',
    load: (v) => v ?? 0.5, save: (el) => Number(el.value) || 0
  },
  {
    sel: '#s-trigsvg', key: 'triggerSvg', kind: 'value',
    load: (v) => v || '', save: (el) => el.value,
    // 自定义图标一改，检查提示、预览、卡片上的图标都得跟着换
    after: () => {
      updateTriggerSvgMsg();
      renderPreview();
    }
  },
  {
    sel: '#s-trigsvg-palette', key: 'triggerSvgFollowPalette', kind: 'checked',
    load: (v) => v === true, save: (el) => el.checked,
    after: () => renderPreview()
  }
];

/**
 * 「新选配置放哪边」那一行的显隐。
 *
 * 只在「面板显示条数」> 1 时才有意义 —— 显示 1 条时两种放法都是「切换」，
 * 摆在那儿只会让人以为有区别（kniph 2026-10-17）。
 * 设置页初渲染和条数下拉变化时都调它。
 */
/**
 * 给每个折叠分组的标题标上「里面有几项」。
 *
 * 收起时 summary 后面会显示这个数字（CSS 的 ::after 读 data-count）——
 * 不然一屏全是收起的标题，看不出哪个分组是空的、哪个有内容。
 * 渲染完调一次即可（设置行是静态的，不会动态增删）。
 */

/**
 * 面板效果预览：把「字号 / 宽度 / 结果区上限 / 主题」这几个量画成示意图。
 *
 * **刻意不做像素级复刻** —— 真面板的 CSS 在 content.js 的 shadow DOM 里，
 * 复刻一份必然随它漂移而腐坏，那比没有预览更糟（看着像真的、其实不对）。
 * 这里只保证「调大字号它真的变大」这类**一眼可验证**的关系。
 */
/**
 * 设置页的「效果预览」= **一个真的结果面板**。
 *
 * 以前是自己画示意图，比例和真面板对不上（kniph 2026-10-17）。
 * 现在直接复用 lib/panel-styles.js 的样式表 + 和 content.js 一样的 DOM，
 * 并且同样跑在 shadow root 里 —— 渲染路径一致，结果就不可能不一致。
 *
 * 尺寸语义也照抄 content.js：
 *   宽度   → .rt-panel 的 width
 *   字号   → --rt-fs（真面板也是直接写这个变量）
 *   面板高度 → max-height（不是定高），0 = 自适应
 *   原文区 → --rt-src-max-h（vh），0 = 不限
 *   结果区 → --rt-max-h（vh），0 = 不限
 */


const PV_SAMPLE_SRC =
  "原文：This is a paragraph of source text that was selected on a web page, used here to show what the source area looks like.\n\n" +
  "第二段：如果原文较长，调整「原文区最大高度」后可以立刻看到原文区高度变化并在超出上限时内部滚动。";
const PV_SAMPLE_OUT =
  "译文：这是选中的那段原文的译文示例。字号、行距、换行、滚动条都按真面板来 —— " +
  "因为它就是真面板。调整上面的宽度 / 字号 / 高度，这里会跟着变，和网页上的效果一致。" +
  "\n\n第二段：多写几行，好让结果区真的出现滚动条，这样「结果区最大高度」也能看出区别。" +
  "\n\n第三段：如果内容不够长，面板高度设多大都撑不满，看着就像没生效 —— 所以这段故意写长。";

let pvBuilt = false;
/** 效果预览：设置变化 / 切到设置页时即时重绘，不再用延迟标记。 */
function renderPanelPreview() {
  const host = document.getElementById("panel-preview");
  if (!host || !state) return;
  const s = state.settings || {};

  /* 首次：建 shadow root + 样式表 + 和 content.js **完全相同**的 DOM 骨架。
     这里不是"画个示意"，是把真面板搬过来 —— 所以顶栏的两个下拉、眼睛、✕、
     底栏、诊断区全在，data-drag 也照抄，拖动才和网页上一个手感。 */
  if (!pvBuilt) {
    const shadow = host.attachShadow({ mode: "open" });
    const style = document.createElement("style");
    style.textContent = PANEL_CSS;
    shadow.appendChild(style);

    const panel = document.createElement("div");
    panel.className = "rt-panel";
    panel.id = "rt-panel";
    /* 骨架只有一份：lib/panel-core.js 的 shellHtml()，和网页上完全同源。
       这里以前残留着旧骨架的字符串碎片（`</button>' + ...` 那几行），
       语法上被上一句吞掉所以一直没报错 —— 纯死代码，已删（第八版 §1 指出）。 */
    panel.innerHTML = RTPanelCore.shellHtml();
    shadow.appendChild(panel);
    RTPanelCore.mountSelects(shadow);
    RTPanelCore.mountTooltips?.(shadow);

    /* 真面板在网页上是 fixed 弹层；预览也照做 —— 不再塞进框里、不再 transform 缩放。
       位置先给个默认（设置页右侧偏上），之后可以拖。 */
    panel.style.position = "fixed";
    panel.style.left = "auto";
    panel.style.right = "32px";
    panel.style.top = "80px";
    panel.style.display = "flex";
    panel.style.zIndex = "2147483647";

    /* 拖动：和 content.js 的 head mousedown 同一套做法（排除按钮/下拉）。 */
    pvBindDrag(panel);

    /* ✕ 关闭：不是删面板，只是收起来 —— 按钮还在，再点就回来。 */
    panel
      .querySelector('[data-act="close"]')
      .addEventListener("click", () => setPvVisible(false));

    /* 眼睛：切「显示原文」看得见效果，但不写回设置（预览里的操作不该改存档）。 */
    panel.querySelector('[data-act="src"]').addEventListener("click", () => {
      const src = host.shadowRoot.querySelector(".rt-src");
      if (src) {
        const hidden = src.classList.toggle("hidden");
        panel.querySelector('[data-act="src"]')?.classList.toggle("on", !hidden);
      }
    });

    pvBuilt = true;
  }

  const panel = host.shadowRoot.querySelector(".rt-panel");
  const srcEl = host.shadowRoot.querySelector(".rt-src");
  const outEl = host.shadowRoot.querySelector(".rt-out");

  /* 自定义面板样式：和真面板同一套 —— 追加到 shadow root 末尾，排在预设之后。 */
  {
    const sh = host.shadowRoot;
    let ucss = sh.querySelector("#rt-user-css");
    const cssText = String(s.panelCss == null ? "" : s.panelCss);
    if (!cssText.trim()) {
      if (ucss) ucss.remove();
    } else {
      if (!ucss) {
        ucss = document.createElement("style");
        ucss.id = "rt-user-css";
        sh.appendChild(ucss);
      }
      ucss.textContent = cssText;
    }
  }

  /* 宽度 / 字号 / 高度 / 主题：语义与 content.js 的 applyPanelSize / applyFontSize 一致。
     **不再有 maxWidth: 100% 和 transform 缩放** —— 真面板不会因为容器窄就缩自己，
     放不下就由用户拖走，这正是"和网页上一样"的含义。 */
  /* 兜底值必须和 DEFAULT_SETTINGS 一致（320 / 33 / 50），不能写自己那一套 */
  const w = Math.min(1600, Math.max(280, Number(s.panelWidth) || DEFAULT_SETTINGS.panelWidth));
  /* **不能用 `|| 50`**：0 是合法值（= 不限高度），`||` 会把它吞成默认值。
     判据是「是不是有限数字」，不是「真不真」。 */
  const smhRaw = Number(s.srcMaxHeight);
  const smh = Math.min(100, Math.max(0, Number.isFinite(smhRaw) ? Math.round(smhRaw) : DEFAULT_SETTINGS.srcMaxHeight));
  const mhRaw = Number(s.panelMaxHeight);
  const mh = Math.min(100, Math.max(0, Number.isFinite(mhRaw) ? Math.round(mhRaw) : DEFAULT_SETTINGS.panelMaxHeight));
  /* 字号和固定高度（原来这两行的定义被我改没了，函数里引用 fs / h 直接 ReferenceError） */
  const fs = Math.min(32, Math.max(11, Number(s.fontSize) || DEFAULT_SETTINGS.fontSize));
  const h = Math.max(0, Number(s.panelHeight) || 0);

  panel.style.width = w + "px";
  panel.style.maxWidth = "";
  panel.style.transform = "";
  panel.style.setProperty("--rt-fs", fs + "px");
  panel.style.setProperty("--rt-fs-sm", (fs * 0.92).toFixed(2) + "px");
  panel.style.setProperty("--rt-fs-xs", (fs * 0.85).toFixed(2) + "px");

  panel.style.maxHeight = h > 0 ? h + "px" : "";
  panel.classList.toggle("fixed-h", h > 0);
  panel.classList.toggle("no-src-max-h", smh === 0);
  panel.style.setProperty("--rt-src-max-h", smh + "vh");
  panel.classList.toggle("no-max-h", mh === 0);
  panel.style.setProperty("--rt-max-h", mh + "vh");

  const mode = document.documentElement.dataset.theme;
  window.RTM3Theme.apply(host, s.themeColor, mode);
  panel.classList.toggle("light", mode === "light");
  panel.dataset.rtTheme = mode;

  /* 补齐「正在显示」这件事本身：真面板显示时是 .rt-panel.show、状态灯带 ok。
     少了这两样，预览的布局和真面板就有差别（show 参与 CSS 的显示规则）。 */
  panel.classList.add("show");
  /* 眼睛按钮的 on 类 = 「原文区正显示着」。真面板靠它切换图标状态，
     预览里原文是可见的，所以也要带上，否则和真面板差一个状态。 */
  {
    const eye = host.shadowRoot.querySelector('[data-act="src"]');
    if (eye) eye.classList.toggle("on", s.showOriginal !== false);
  }

  /* 诊断区填几行示例 —— 用的是与真面板同一份画行代码（RTPanelCore.renderDiag）。
     详情按钮也在下面一起放开，不然看不到它。 */
  {
    const diag = host.shadowRoot.querySelector(".rt-diag");
    if (diag) {
      RTPanelCore.renderDiag(diag, [
        { k: "首字", v: "1.02 s", hint: "第一个译文分片出现的时间" },
        { k: "总耗时", v: "1.15 s" },
        { k: "响应格式", v: "SSE" },
        { k: "分片", v: "4" },
        { k: "响应大小", v: "1.8 KB" },
        { k: "命中路径", v: "choices[0].delta.content" },
        { k: "模型", v: "deepseek-v4-flash-0731" }
      ]);
      diag.hidden = true;
    }
  }
  {
    const dot = host.shadowRoot.querySelector(".rt-dot");
    if (dot) dot.classList.add("ok");
  }

  /* 顶栏两个下拉填**真东西**：配置取 state.configs、语言取 targetLang。
     只显示不联动 —— 拨它不该改存档（和眼睛按钮同一个原则）。 */
  {
    const cfgSel = host.shadowRoot.querySelector(".rt-cfg");
    const langSel = host.shadowRoot.querySelector(".rt-lang");
    const cfgs = (state.configs || []).filter((c) => c && c.name);
    if (cfgSel) {
  const list = cfgs.length ? cfgs : [{ id: "", name: T('opt_no_config', '(没有配置)') }];
      cfgSel.textContent = "";
      for (const c of list) {
        const o = document.createElement("option");
        o.value = c.id || "";
        o.textContent = c.name;
        cfgSel.appendChild(o);
      }
      /* **activeConfigId 在 state 顶层，不在 settings 里** —— 写成 s.activeConfigId
         恒 undefined，预览的配置下拉永远停在第一条（第八版 §2 指出，第六版修过一次又回归）。 */
      const wantId = state.activeConfigId || (list[0] && list[0].id) || "";
      cfgSel.value = wantId;
      const cur = list.find((c) => c.id === wantId) || list[0];
  cfgSel.title = T('opt_cfg_title_prefixed', '翻译接口：$1$', [cur.name]);
    }
    if (langSel) {
      /* 候选和真面板同一份（lib/template.js 的 TARGET_PRESETS）——
         只填当前语言的话，预览的下拉是空的，点开看不到东西。 */
  const lang = s.targetLang || 'ZH-HANS';
      const rows = currentLangMap();
      if (!rows.some((r) => r.code === lang)) rows.unshift({ code: lang, name: targetDisplayOf(lang) });
      langSel.textContent = "";
      for (const row of rows) {
        const o = document.createElement("option");
        o.value = row.code;
        o.textContent = row.name || row.code;
        langSel.appendChild(o);
      }
      langSel.value = lang;
  langSel.title = T('opt_lang_title_prefixed', '目标语言：$1$', [lang]);
    }
  }

  srcEl.textContent = PV_SAMPLE_SRC;
  /* 结果区画成**真面板的槽位结构**，不是一坨纯文本 —— 否则作用在 .rt-slot* 上的
     自定义样式（比如悬停展开）在预览里根本触发不了（kniph 2026-11-01 报的）。
     两个槽位：一条「完成」、一条「失败」，这样 err 态的样式也能看到。 */
  outEl.classList.remove("empty");
  /* 结果区：**和网页上同一份 HTML**（lib/panel-core.js）。两个槽位 ——
     一条「完成」一条「失败」，这样 err 态的样子也能看到。 */
  const previewConfig = (state.configs || []).find(c => c.id === state.activeConfigId);
  outEl.innerHTML = RTPanelCore.slotsHtml([
    { configId: state.activeConfigId || 'preview', name: previewConfig?.name || '', state: 'done', text: PV_SAMPLE_OUT, error: '', statusText: '' }
  ], {});
  outEl.firstElementChild.dataset.singleMatch = 'true';
  const previewDetail = outEl.querySelector('[data-act="detail-one"]');
  if (previewDetail) {
    previewDetail.disabled = false;
    previewDetail.onclick = () => {
      const diag = host.shadowRoot.querySelector(".rt-diag");
      diag.hidden = !diag.hidden;
      previewDetail.setAttribute('aria-expanded', String(!diag.hidden));
    };
  }
  srcEl.classList.toggle("hidden", !(s.showOriginal !== false));
}

/** 预览面板的拖动：和 content.js 的 data-drag 逻辑同形（排除按钮与下拉）。 */
function pvBindDrag(panel) {
  const head = panel.querySelector("[data-drag]");
  if (!head) return;
  let dragging = false;
  let sx = 0;
  let sy = 0;
  let px = 0;
  let py = 0;

  head.addEventListener("mousedown", (e) => {
    if (e.target.closest(".rt-btn") || e.target.closest(".rt-select") || e.target.closest(".rt-cfg") || e.target.closest(".rt-lang")) return;
    /* fixed + right 定位时 left 是 auto，先量出真实 left 再改成显式值，否则算不准。 */
    const r = panel.getBoundingClientRect();
    panel.style.left = r.left + "px";
    panel.style.right = "auto";
    panel.style.top = r.top + "px";
    dragging = true;
    sx = e.clientX;
    sy = e.clientY;
    px = r.left;
    py = r.top;
    e.preventDefault();
  });

  window.addEventListener("mousemove", (e) => {
    if (!dragging) return;
    const k = 1 / pvZoom();
    const w = panel.offsetWidth * k;
    const h = panel.offsetHeight * k;
    const edge = 12 * k;
    let nx = px + (e.clientX - sx) * k;
    let ny = py + (e.clientY - sy) * k;
    nx = Math.min(Math.max(nx, edge), Math.max(edge, window.innerWidth - w - edge));
    ny = Math.min(Math.max(ny, edge), Math.max(edge, window.innerHeight - h - edge));
    panel.style.left = nx + "px";
    panel.style.top = ny + "px";
  });

  window.addEventListener("mouseup", () => {
    dragging = false;
  });
}

/** 设置页没有被反向缩放（真面板那套 --rt-zs 补偿在 content.js 里），这里恒为 1。 */
function pvZoom() {
  return 1;
}

/** 显示 / 收起预览面板。收起只是隐藏 host，不动 DOM —— 再点回来位置/状态都还在。 */
function setPvVisible(on) {
  const host = document.getElementById("panel-preview");
  const label = document.getElementById("pv-open-label");
  if (!host) return;
  host.hidden = !on;
  if (label) label.textContent = on ? T('opt_hide_panel', '收起面板') : T('opt_show_panel', '显示面板');
  if (on) renderPanelPreview();
}

function syncSlotInsertRow() {
  const row = $('#row-slotinsert');
  if (!row) return;
  const n = clampSlots(state.settings.panelSlots);
  row.hidden = n <= 1 && !row.hasAttribute('data-search-revealed');
  const ctrl = row.querySelector('mdui-select, select');
  if (ctrl) ctrl.disabled = n <= 1;
}

function settingHelp(keys) {
  return (keys || '').split(' ').filter(Boolean).map(key => T(key, '').replace(/<\/?code>/gi, '')).join('\n');
}

function updateSettingHelpLabels(root = document) {
  for (const label of root.querySelectorAll('.card-label[data-setting-help]')) {
    const button = label.querySelector('.setting-info');
    if (!button) continue;
    const title = label.firstElementChild.textContent.trim();
    const name = T('opt_setting_info_label', '查看「$1$」的说明', [title]);
    setUiLabel(button, name);
  }
  for (const field of root.querySelectorAll('mdui-text-field[type=number]')) {
    const label = field.id ? root.querySelector(`label[for="${field.id}"]`) : null;
    const text = label?.textContent.trim();
    const suffix = field.getAttribute('suffix');
    if (text) field.setAttribute('aria-label', suffix ? `${text} (${suffix})` : text);
  }
}

function bindSettingHelp(root) {
  for (const label of root.querySelectorAll('.card-label[data-setting-help]')) {
    const title = label.firstElementChild.textContent.trim();
    const name = T('opt_setting_info_label', '查看「$1$」的说明', [title]);
    const button = document.createElement('mdui-button-icon');
    button.variant = 'standard';
    button.className = 'setting-info';
    button.setAttribute('aria-label', name);
    button.setAttribute('aria-haspopup', 'dialog');
    button.innerHTML = uiIcon('info');
    button.addEventListener('click', () => showActionDialog(() => label.firstElementChild.textContent.trim(), () => settingHelp(label.dataset.settingHelp)));
    label.append(tooltipFor(button, name));
  }
}

async function showActionDialog(title, description, action) {
  const dialog = $('#confirm-action');
  if (dialog.open) return false;
  const confirmBtn = $('#confirm-ok');
  const cancelBtn = $('#confirm-cancel');
  refreshActionDialog = () => {
    $('#confirm-title').textContent = title();
    $('#confirm-description').textContent = description();
    confirmBtn.hidden = !action;
    confirmBtn.textContent = action ? action() : '';
    cancelBtn.textContent = action
      ? T('opt_set_121', '取消')
      : T('opt_setting_close', '关闭');
  };
  refreshActionDialog();
  return new Promise((resolve) => {
    let result = false;
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      refreshActionDialog = null;
      result = ok;
      confirmBtn.removeEventListener('click', onConfirm);
      cancelBtn.removeEventListener('click', onCancel);
      dialog.removeEventListener('opened', onOpened);
      dialog.removeEventListener('close', onClose);
      if (dialog.open) dialog.open = false;
      resolve(result);
    };
    const onConfirm = () => finish(true);
    const onCancel = () => finish(false);
    const onClose = () => finish(false);
    const onOpened = () => focusWhenReady(cancelBtn);
    confirmBtn.addEventListener('click', onConfirm);
    cancelBtn.addEventListener('click', onCancel);
    dialog.addEventListener('opened', onOpened, { once: true });
    dialog.addEventListener('close', onClose, { once: true });
    dialog.open = true;
    Promise.resolve(dialog.updateComplete).then(() => focusWhenReady(cancelBtn));
  });
}

function confirmAction(title, description, action = title) {
  return showActionDialog(title, description, action);
}

function syncPanelHeightMode() {
  const heightEl = $('#s-height');
  const srcMaxEl = $('#s-src-maxh');
  const resMaxEl = $('#s-maxh');
  if (!heightEl || !srcMaxEl || !resMaxEl) return;
  const fixed = clampInputNumber(heightEl, 0, 0, 2000) > 0;
  srcMaxEl.disabled = fixed;
  resMaxEl.disabled = fixed;
}

function renderSettings() {
  for (const row of SETTING_MAP) {
    const el = $(row.sel);
    const v = row.load(state.settings[row.key]);
    if (row.kind === 'checked') el.checked = v;
    else if (el.tagName === 'MDUI-SELECT' || el.tagName === 'MDUI-SEGMENTED-BUTTON-GROUP') setSingleValue(el, v);
    else el.value = String(v ?? '');
  }
  syncSlotInsertRow();
  syncPanelHeightMode();
  refreshCodeEditor(els.panelCss);
  refreshCodeEditor(els.trigSvg);

  renderTargetLang();
  renderSettingsChoices();
  updateContextMenuLabels();
  updateTriggerSvgMsg();
  renderPreview();
  renderHistory();
  applyTheme();
}

/**
 * 设置页底部那份「翻译记录」。
 *
 * 三条能力：复制译文 / 重翻这条原文 / 按关键词过滤。条数上限在「翻译记录条数」里调。
 *
 * 为什么重翻要走 runRequest 而不是「再翻一次网页选区」：记录里存的是**当时那段原文**，
 * 用户想用**当前配置**重试它 —— 和网页上选没选中文字无关。
 */
function updateHistoryExpanders() {
  const list = $('#history-list');
  if (!list || list.closest('[hidden]')) return;
  for (const block of list.querySelectorAll('.h-block')) {
    const textEl = block.querySelector('.h-text');
    const toggle = block.querySelector('.h-more');
    if (!textEl || !toggle) continue;
    const expanded = block.classList.contains('is-expanded');
    const overflowing = expanded || textEl.scrollHeight > textEl.clientHeight + 1;
    toggle.hidden = !overflowing;
    if (overflowing) {
      toggle.textContent = T(expanded ? 'opt_hist_collapse' : 'opt_hist_expand', expanded ? '收起' : '展开');
      toggle.setAttribute('aria-expanded', String(expanded));
    }
  }
}

function renderHistory() {
  const list = $('#history-list');
  if (!list) return;
  const max = Math.max(0, Number(state.settings.historyMax) || 0);
  const all = (Array.isArray(state.history) ? state.history : []).slice(0, max);

  /* 过滤：原文 / 译文 / 配置名 / 语言，任一处命中就算。大小写不敏感。 */
  const q = String($('#history-search')?.value || '').trim().toLowerCase();
  const items = q
    ? all.filter((h) =>
        [h.src, h.dst, h.configName, h.lang]
          .some((v) => String(v || '').toLowerCase().includes(q))
      )
    : all;

  const countEl = $('#history-count');
  if (countEl) {
    countEl.textContent = q && all.length
      ? T('opt_history_count_match', '匹配 $1$ / 共 $2$ 条', [String(items.length), String(all.length)])
      : T('opt_history_count_all', '$1$ 条', [String(all.length)]);
  }
  const clearBtn = $('#btn-clear-history');
  if (clearBtn) clearBtn.disabled = all.length === 0;

  if (!all.length) {
    list.innerHTML = '<p class="hint">' + inline(T('opt_hist_empty', '暂无翻译记录。')) + '</p>';
    return;
  }
  if (!items.length) {
    list.innerHTML = '<p class="hint">' + inline(T('opt_hist_nomatch_a', '没有匹配「')) + escapeHtml(q) + inline(T('opt_hist_nomatch_b', '」的记录。')) + '</p>';
    return;
  }

  const fmt = (ts) => {
    const d = new Date(ts);
    const p = (n) => String(n).padStart(2, '0');
    return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  };

  /* 「重翻」用当前选中的配置重发这条记录里的原文（不是当时那条配置 ——
     用户的意图是「换了我现在的配置再试一次」）。 */
  const redoHint = (h) => {
    const now = getConfig(state, state.activeConfigId);
    const was = h.configName || '';
    return now && was && now.name !== was
      ? T('opt_redo_with_hint', '用「$1$」重翻这条 (当时用的是「$2$」)', [now.name, was])
      : T('opt_redo_hint', '用当前配置重翻这条原文');
  };

  const expandLabel = escapeHtml(T('opt_hist_expand', '展开'));
  const copyLabel = escapeHtml(T('opt_copy_this_translation', '复制这条译文'));

  for (const tip of list.querySelectorAll('mdui-tooltip')) {
    if (tip.open) tip.open = false;
  }
  list.innerHTML = items
    .map((h) => {
      const idx = all.indexOf(h);
      const metaParts = [
        `<span class="h-time">${escapeHtml(fmt(h.ts))}</span>`,
        h.configName ? `<span class="h-cfg">${escapeHtml(h.configName)}</span>` : '',
        h.lang ? `<span class="h-lang">${escapeHtml(h.lang)}</span>` : ''
      ].filter(Boolean);
      const srcText = String(h.src || '');
      const hasSrc = srcText.trim().length > 0;
      const srcHtml = hasSrc
        ? `<div class="h-block h-src-block"><div class="h-text h-src">${escapeHtml(srcText)}</div>` +
          `<button type="button" class="h-more" data-act="toggle-expand" aria-expanded="false" hidden>${expandLabel}</button></div>`
        : '';
      const dstHtml =
        `<div class="h-block h-dst-block"><div class="h-text h-dst">${escapeHtml(h.dst)}</div>` +
        `<button type="button" class="h-more" data-act="toggle-expand" aria-expanded="false" hidden>${expandLabel}</button></div>`;
      const redoLabel = escapeHtml(redoHint(h));
      return (
        `<div class="history-item" data-hi="${idx}">` +
        `<div class="h-head">` +
        `<div class="h-meta">${metaParts.join('<span class="h-sep" aria-hidden="true">|</span>')}</div>` +
        `<div class="h-acts">` +
        `<mdui-tooltip content="${copyLabel}"><mdui-button-icon class="h-act" data-act="copy" data-ui-icon="copy" aria-label="${copyLabel}"></mdui-button-icon></mdui-tooltip>` +
        `<mdui-tooltip content="${redoLabel}"><mdui-button-icon class="h-act" data-act="redo" data-ui-icon="retry" aria-label="${redoLabel}"></mdui-button-icon></mdui-tooltip>` +
        `</div>` +
        `</div>` +
        srcHtml +
        dstHtml +
        `</div>`
      );
    })
    .join('');

  prepareScope(list, { force: true });
  requestAnimationFrame(() => updateHistoryExpanders());
}

/** 复制图标按钮就地反馈（保留图标并切到 check 状态，不破坏内部 SVG） */
function flashHistoryCopyIcon(btn, ok) {
  if (!btn) return;
  clearTimeout(btn._copyTimer);
  const restoreLabel = T('opt_copy_this_translation', '复制这条译文');
  btn.dataset.uiIcon = ok ? 'check' : 'copy';
  fillUiIcons(btn);
  btn.classList.toggle('is-done', ok);
  setUiLabel(btn, T(ok ? 'opt_copied' : 'opt_copy_failed', ok ? '已复制' : '复制失败'));
  btn._copyTimer = setTimeout(() => {
    btn.dataset.uiIcon = 'copy';
    fillUiIcons(btn);
    btn.classList.remove('is-done');
    setUiLabel(btn, restoreLabel);
  }, 1400);
}

/** 历史记录里的动作：展开长文本 / 复制译文 / 重翻。用事件委托，避免每次重渲染都绑定一遍 */
async function onHistoryAction(e) {
  const expandBtn = e.target.closest('.h-more');
  if (expandBtn) {
    const block = expandBtn.closest('.h-block');
    if (block) {
      const expanded = block.classList.toggle('is-expanded');
      expandBtn.textContent = T(expanded ? 'opt_hist_collapse' : 'opt_hist_expand', expanded ? '收起' : '展开');
      expandBtn.setAttribute('aria-expanded', String(expanded));
    }
    return;
  }

  const btn = e.target.closest('.h-act');
  if (!btn || btn.disabled) return;
  const item = btn.closest('.history-item');
  if (!item) return;
  const idx = Number(item.dataset.hi);
  const h = (state.history || [])[idx];
  if (!h) return;

  if (btn.dataset.act === 'copy') {
    try {
      await navigator.clipboard.writeText(String(h.dst || ''));
      flashHistoryCopyIcon(btn, true);
      showSnackbar(T('opt_copied', '已复制'));
    } catch {
      flashHistoryCopyIcon(btn, false);
      showSnackbar(T('opt_copy_failed', '复制失败'));
    }
    return;
  }

  if (btn.dataset.act === 'redo') {
    const cfg = getConfig(state, state.activeConfigId);
    if (!cfg) return;
    const oldLabel = btn.getAttribute('aria-label') || T('panel_retry', '重新翻译');
    btn.disabled = true;
    btn.loading = true;
    setUiLabel(btn, T('opt_translating', '翻译中…'));
    try {
      const vars = buildVars(state, String(h.src || ''), {});
      const r = await localizeResult(await runRequest({
        requestText: requestTemplateFor(cfg, {}),
        adapter: cfg.adapter,
        vars,
        path: cfg.path,
        responseMode: cfg.responseMode,
      }), T);
      if (r && r.text) {
        /* 只改匹配到的那条记录；翻译记录可能同时被后台追加，不能整份数组覆盖。 */
        await updateHistoryEntry(
          h.id ? { id: h.id } : { ts: h.ts, src: h.src, configName: h.configName },
          { dst: String(r.text).slice(0, 5000), configName: cfg.name, ts: Date.now() },
          state
        );
        renderHistory();
        return;
      }
      showSnackbar(T('opt_failed_prefix', '失败：') + String((r && r.error) || T('opt_no_translation', '没有译文')).slice(0, 48));
    } catch (err) {
      showSnackbar(T('opt_failed_prefix', '失败：') + String(err && err.message || err).slice(0, 48));
    } finally {
      btn.loading = false;
      btn.disabled = false;
      setUiLabel(btn, oldLabel);
    }
  }
}
/* ---- 翻译按钮 ---- */

const SETTING_CHOICES = [
  {
    id: 's-trigger',
    setting: 'trigger',
    choices: [
      ['button', 'opt_set_041', webChoiceScene('<span class="choice-trigger"></span>')],
      ['auto', 'opt_set_042', miniaturePanel(1, true)],
      ['off', 'opt_set_043', webChoiceScene(
        '<span class="choice-menu"><span class="choice-line"></span>' +
        '  <span class="choice-menu-action">' + uiIcon('translate') +
        '    <span data-i18n="trigger_translate"></span></span></span>'
      )]
    ]
  },
  {
    id: 'trig-previews',
    setting: 'triggerStyle',
    choices: TRIGGER_STYLES.map(({ id, key }) => [
      id, key || 'opt_preview_logo',
      webChoiceScene('<span class="choice-trigger" data-preview-style="' + id + '"></span>')
    ])
  },
  {
    id: 's-slots',
    setting: 'panelSlots',
    choices: ['opt_set_057', 'opt_set_058', 'opt_set_059', 'opt_set_060'].map((key, index) => [
      String(index + 1), key, miniaturePanel(index + 1)
    ])
  }
];

function webChoiceScene(overlay) {
  return '<span class="choice-page-toolbar"></span>' +
    '<span class="choice-page-text"><span class="choice-line"></span><span class="choice-line"></span>' +
    '<span class="choice-selection" data-i18n="opt_preview_selection"></span>' +
    '<span class="choice-line"></span></span>' + overlay;
}

function miniaturePanel(count, overlay = false) {
  const line = '<span class="choice-line"></span>';
  const panel = '<span class="choice-panel' + (overlay ? ' choice-panel--overlay' : '') + '">' +
    '<span class="choice-panel-toolbar">' + line + uiIcon('pin') + uiIcon('close') + '</span>' +
    '<span class="choice-panel-src">' + line + '</span>' +
    '<span class="choice-panel-results">' +
      ('<span class="choice-panel-result">' + line + line + '</span>').repeat(count) +
    '</span></span>';
  return overlay ? webChoiceScene(panel) : panel;
}

function renderSettingsChoices() {
  for (const { id, setting, choices } of SETTING_CHOICES) {
    const group = document.getElementById(id);
    if (!group.children.length) {
      group.innerHTML = choices.map(([value, key, scene]) => `
        <label class="setting-choice">
          <input type="radio" name="${id}" value="${value}" aria-labelledby="${id}-${value}-caption">
          <span class="choice-scene" aria-hidden="true">${scene}</span>
          <span class="choice-caption">
            <span class="choice-check" aria-hidden="true">${uiIcon('check')}</span>
            <span id="${id}-${value}-caption" class="choice-label-text" data-i18n="${key}"></span>
          </span>
        </label>`).join('');
    }
    const stored = String(state.settings[setting]);
    const value = choices.some(([id]) => id === stored) ? stored : choices[0][0];
    for (const input of group.querySelectorAll('input')) input.checked = input.value === value;
    window.RTI18n.applyI18n(group);
  }
}

function bindSettingsChoices() {
  for (const { id, setting } of SETTING_CHOICES) {
    document.getElementById(id).addEventListener('change', ({ target }) => {
      state.settings[setting] = setting === 'panelSlots' ? clampSlots(target.value) : target.value;
      scheduleSave();
      if (setting === 'panelSlots') {
        syncSlotInsertRow();
        syncCompareViews();
      } else if (setting === 'triggerStyle') {
        updateTriggerSvgMsg();
        renderPreview();
      }
    });
  }
}

/** 自定义 SVG 的检查结果 + 「选了自定义却没填图标」的提醒，都写在这一行里 */
function updateTriggerSvgMsg() {
  if (!els.trigSvgMsg) return;
  const raw = els.trigSvg.value.trim();
  const style = getTriggerStyle(state.settings.triggerStyle);
  const editor = $('#trigger-svg-card');
  const hideEditor = style.id !== 'custom';
  if (editor.hidden !== hideEditor) {
    editor.hidden = hideEditor;
    settingsDir?.refreshSearch();
  }
  if (!raw) {
    // 没填图标本身没什么好说的 —— 除非现在选的是「自定义」，那按钮上顶着的
    // 是个占位图标，得说一声（不做静默回退）
    if (style.id === 'custom') {
      els.trigSvgMsg.hidden = false;
      els.trigSvgMsg.className = 'trig-svg-msg warn';
      els.trigSvgMsg.textContent = T('opt_custom_icon_empty', '填写 SVG 前，网页上的翻译按钮使用默认翻译图标。');
    } else {
      els.trigSvgMsg.hidden = true;
      els.trigSvgMsg.textContent = '';
    }
    return;
  }
  const { svg, reason } = parseTriggerSvg(raw);
  els.trigSvgMsg.hidden = false;
  els.trigSvgMsg.className = 'trig-svg-msg' + (svg ? ' ok' : ' bad');
  els.trigSvgMsg.textContent = svg
      ? T('opt_icon_used', '这段用上了')
      : T('opt_icon_not_used', '这段没用上 —— ') + reason + T('opt_icon_not_used_tail', '。修正前，网页按钮使用默认翻译图标。');
}

/* 预览活在自己的 shadow root 里，注入的是和真实按钮**同一份** TRIGGER_CSS ——
   这里看到什么样，页面上就是什么样。顺便也不会让预览的样式漏进设置页本身。 */
function ensurePreviewRoot(preview) {
  if (preview.shadowRoot) return preview.shadowRoot;
  const root = preview.attachShadow({ mode: 'open' });
  root.innerHTML =
    '<style>' + TRIGGER_CSS + '</style>' +
    '<style>:host { display: block; } .rt-trigger { position: relative; display: flex; box-sizing: border-box; }</style>' +
    '<div class="rt-trigger"><span class="rt-ico"></span></div>';
  return root;
}

function renderPreview() {
  if (!state) return;
  const light = document.documentElement.dataset.theme === 'light';
  const size = clampTriggerSize(state.settings.triggerSize);
  // 非法的那段会被 parseTriggerSvg 拦成空串，于是自定义卡片空着、页面按钮回落到预设
  const customSvg = parseTriggerSvg(state.settings.triggerSvg).svg;
  for (const preview of document.querySelectorAll('.choice-trigger')) {
    preview.style.setProperty('--choice-trigger-size', size + 'px');
    const preset = preview.dataset.previewStyle;
    const { id, markup, defaultIcon, followsPalette } = resolveTriggerAppearance(
      preset || state.settings.triggerStyle, customSvg, state.settings.triggerSvgFollowPalette
    );
    // 自定义样式卡留空，划词行为预览展示网页实际使用的回退图标。
    const empty = Boolean(preset && defaultIcon);
    const root = ensurePreviewRoot(preview);
    const el = root.querySelector('.rt-trigger');
    el.className = 'rt-trigger s-' + id + (light ? ' light' : '');
    el.classList.toggle('default-icon', defaultIcon && !empty);
    el.classList.toggle('follows-palette', followsPalette && !empty);
    el.style.setProperty('--rt-tr-size', size + 'px');
    el.style.setProperty('--rt-tr-radius', id === 'badge' ? (size * 0.29).toFixed(2) + 'px' : '50%');
    el.style.setProperty('--rt-tr-font', (size * 0.47).toFixed(2) + 'px');
    const icon = empty ? '' : markup;
    const holder = root.querySelector('.rt-ico');
    if (holder.__markup !== icon) {
      holder.innerHTML = icon;
      holder.__markup = icon;
    }
  }
}


const colorSeeds = {purple:'#6750A4',blue:'#415F91',green:'#386A5D',warm:'#984715',rose:'#984061',gray:'#676767'};
const colorNames = {purple:['opt_palette_purple','紫色'],blue:['opt_palette_blue','蓝色'],green:['opt_palette_green','绿色'],warm:['opt_palette_warm','暖色'],rose:['opt_palette_rose','玫红色'],gray:['opt_palette_gray','中性灰']};
function updatePaletteLabels() {
  document.querySelectorAll('#palette-menu button').forEach(button => {
    const spec = colorNames[button.dataset.color];
    if (!spec) return;
    setUiLabel(button, T(...spec));
  });
}
function updatePalette() {
  const current = state?.settings?.themeColor || 'purple';
  document.querySelectorAll('#palette-menu button').forEach(button => {
    const selected = button.dataset.color === current;
    button.setAttribute('aria-pressed', String(selected));
    button.innerHTML = selected ? uiIcon('check') : '';
  });
}
function bindPalette() {
  const dropdown = $('#palette-dropdown'), toggle = $('#palette-toggle'), menu = $('#palette-menu');
  for (const [name, seed] of Object.entries(colorSeeds)) {
    const button = document.createElement('button');
    button.type = 'button'; button.dataset.color = name;
    button.style.setProperty('--swatch', seed);
    const label = T(...colorNames[name]);
    button.setAttribute('aria-label', label);
    button.addEventListener('click', () => {
      state.settings.themeColor = name;
      applyTheme();
      dropdown.open = false;
      persist(false);
    });
    menu.append(tooltipFor(button, label));
  }
  const tip = dropdown.querySelector('mdui-tooltip');
  dropdown.addEventListener('open', (e) => {
    if (e.target !== dropdown) return;
    if (tip) {
      tip.open = false;
      tip.disabled = true;
    }
    toggle.setAttribute('aria-expanded', 'true');
    requestAnimationFrame(() => (menu.querySelector('[aria-pressed=true]') || menu.firstElementChild)?.focus());
  });
  dropdown.addEventListener('close', (e) => {
    if (e.target !== dropdown) return;
    toggle.setAttribute('aria-expanded', 'false');
  });
  dropdown.addEventListener('closed', (e) => {
    if (e.target !== dropdown) return;
    if (tip) tip.disabled = false;
  });
  updatePalette();
}

const THEME_MODES = [
  ['auto', 'themeAuto', 'opt_theme_auto'],
  ['light', 'themeLight', 'opt_theme_light'],
  ['dark', 'themeDark', 'opt_theme_dark']
];

function bindTopActions() {
  const more = $('#top-more');
  const toggle = $('#top-more-toggle');
  const tip = toggle.closest('mdui-tooltip');
  const toolbar = $('#top-more-tools');
  const buttons = [...toolbar.querySelectorAll('mdui-button-icon')];
  const pickers = [$('#palette-dropdown'), $('#ui-lang-dropdown')];
  const directLink = $('.direct-top-actions .github-link');
  const toolbarLink = $('.github-tool-link');
  for (const name of ['href', 'target', 'rel']) toolbarLink.setAttribute(name, directLink.getAttribute(name));

  const cycleTheme = () => {
    const index = THEME_MODES.findIndex(([mode]) => mode === state.settings.theme);
    state.settings.theme = THEME_MODES[(index + 1) % THEME_MODES.length][0];
    applyTheme();
    persist(false);
  };
  $('#theme-toggle').addEventListener('click', cycleTheme);
  $('#top-more-theme').addEventListener('click', cycleTheme);

  let nextPicker;
  toolbar.addEventListener('click', event => {
    const button = event.target.closest('mdui-button-icon');
    if (!button || button.disabled) return;
    const picker = pickers.find(item => item.id === button.dataset.topDropdown);
    if (!picker && button !== toolbarLink) return;
    nextPicker = picker;
    more.open = false;
  });
  toolbar.addEventListener('keydown', event => {
    const enabled = buttons.filter(button => !button.disabled);
    const index = enabled.indexOf(event.target.closest('mdui-button-icon'));
    if (event.key === 'Tab') {
      if (enabled[index + (event.shiftKey ? -1 : 1)]) event.stopPropagation();
      return;
    }
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    const right = event.key === 'ArrowRight';
    const forwards = right !== (getComputedStyle(toolbar).direction === 'rtl');
    const next = index < 0 ? (forwards ? 0 : enabled.length - 1)
      : (index + (forwards ? 1 : -1) + enabled.length) % enabled.length;
    enabled[next]?.focus();
  });
  more.addEventListener('open', event => {
    if (event.target !== more) return;
    tip.open = false;
    tip.disabled = true;
    toggle.setAttribute('aria-expanded', 'true');
  });
  more.addEventListener('close', event => {
    if (event.target === more) toggle.setAttribute('aria-expanded', 'false');
  });
  more.addEventListener('opened', event => {
    if (event.target === more && document.activeElement === toolbar) buttons[0].focus();
  });

  for (const dropdown of [more, ...pickers]) {
    let returnFocus = false;
    dropdown.addEventListener('close', event => {
      if (event.target === dropdown) returnFocus = dropdown.contains(document.activeElement);
    });
    dropdown.addEventListener('closed', event => {
      if (event.target !== dropdown) return;
      const focused = document.activeElement;
      if (returnFocus && compactOptions.matches && (focused === document.body || dropdown.contains(focused))) {
        toggle.focus();
      }
    });
  }
  more.addEventListener('closed', event => {
    if (event.target !== more) return;
    tip.disabled = false;
    if (nextPicker && compactOptions.matches) nextPicker.open = true;
    nextPicker = undefined;
  });

  window.addEventListener('resize', () => {
    nextPicker = undefined;
    more.open = false;
    for (const picker of pickers) picker.open = false;
  });
}

function applyTheme() {
  const { theme, themeColor } = state.settings;
  const [configuredMode, icon, label] = THEME_MODES.find(([mode]) => mode === theme) || THEME_MODES[0];
  const mode = window.RTM3Theme.resolveMode(configuredMode);
  document.documentElement.dataset.theme = mode;
  window.RTM3Theme.apply(document.documentElement, themeColor, mode);
  const title = T(label);
  for (const button of [$('#theme-toggle'), $('#top-more-theme')]) {
    if (button.dataset.themeMode !== configuredMode) {
      button.innerHTML = uiIcon(icon);
      button.dataset.uiIcon = icon;
      button.dataset.themeMode = configuredMode;
    }
    setUiLabel(button, title);
  }
  updatePalette();
  if ($('#panel-preview')?.shadowRoot) renderPanelPreview();
  renderPreview();
}

function updateContextMenuLabels() {
  for (const label of document.querySelectorAll('[data-context-action]')) {
    label.textContent = T('opt_context_action_label', '', [T(label.dataset.contextAction)]);
  }
}

function bindSettings() {
  bindTargetLang();
  bindSettingsChoices();
  bindCodeEditor(els.panelCss, 'css', T);
  bindCodeEditor(els.trigSvg, 'svg', T);
  $('#trigsvg-palette-label').addEventListener('click', (e) => {
    e.preventDefault();
    const control = $('#s-trigsvg-palette');
    control.focus();
    control.click();
  });

  /* 快捷键：Chromium 不给扩展改快捷键的 API（只有 getAll / onCommand —— e2e 实证
     chrome.commands.update 根本不存在），所以这里只能「显示当前绑定 + 跳转浏览器设置页」。
     重载扩展不算重新安装，manifest 里新加的 commands 不会自动绑（Alt+T 空绑的根因）——
     全新安装才会带上，否则去浏览器设置页手动设一次。 */
  if (chrome.commands && chrome.commands.getAll) {
    const render = () => {
      chrome.commands.getAll((list) => {
        for (const cell of document.querySelectorAll('#hotkey-list [data-command]')) {
          const shortcut = list.find(({ name }) => name === cell.dataset.command)?.shortcut;
          if (shortcut) {
            const key = document.createElement('kbd');
            key.textContent = shortcut.split('+').join(' + ');
            cell.replaceChildren(key);
          } else {
            cell.textContent = T('opt_hotkey_unset', '未设置');
          }
        }
      });
    };
    refreshHotkeysFn = render;
    render();
    $('#btn-hotkey-open').addEventListener('click', () => {
      // Edge 和 Chromium 的快捷键设置页路径同名，只有协议头不同
      if (globalThis.browser?.commands?.openShortcutSettings) {
        globalThis.browser.commands.openShortcutSettings();
      } else {
        const scheme = /\bEdg\//i.test(navigator.userAgent) ? 'edge' : 'chrome';
        chrome.tabs.create({ url: scheme + '://extensions/shortcuts' });
      }
      // 从设置页回来时刷新一遍绑定显示（用户可能刚设完）
      chrome.windows.getCurrent((w) => {
        if (w && typeof w.id === 'number') {
          chrome.windows.onFocusChanged.addListener(function onFocus(wid) {
            if (wid === w.id) {
              chrome.windows.onFocusChanged.removeListener(onFocus);
              render();
            }
          });
        }
      });
    });
  }

  /* 翻译记录：两个按钮用事件委托（记录会重渲染，逐个绑会漏） */
  const histList = $('#history-list');
  if (histList) {
    histList.addEventListener('click', onHistoryAction);
    if (typeof ResizeObserver === 'function') {
      new ResizeObserver(() => updateHistoryExpanders()).observe(histList);
    }
  }
  /* 搜索框：输入即过滤。不防抖 —— 记录最多 200 条，同步过滤足够快 */
  const histSearch = $('#history-search');
  if (histSearch) {
    histSearch.addEventListener('input', () => renderHistory());
    histSearch.addEventListener('clear', () => renderHistory());
  }
  // 绑定也走同一张表 —— 加设置只改 SETTING_MAP 一行
  for (const row of SETTING_MAP) {
    const el = $(row.sel);
    const isSingleChoice = el.tagName === 'MDUI-SELECT' || el.tagName === 'MDUI-SEGMENTED-BUTTON-GROUP';
    const isChangeDriven = isSingleChoice || el.tagName === 'MDUI-SWITCH' || el.tagName === 'MDUI-CHECKBOX';
    el.addEventListener(isChangeDriven ? 'change' : 'input', () => {
      if (isSingleChoice && !keepSingleValue(el, String(row.load(state.settings[row.key])))) return;
      state.settings[row.key] = row.save(el);
      scheduleSave();
      if (row.after) row.after();
      /* 影响面板外观的那几项，改一下就把预览重画一遍 ——
         比给每条单独挂 after 省事，也不会漏（kniph 2026-10-17 要的实时预览）。 */
      if (PREVIEW_KEYS.has(row.key)) renderPanelPreview();
    });
  }

  /* 「自定义面板样式」的两个按钮。示例直接内置在这儿：
     它本质就是一组 CSS 变量覆盖，所以「预设」和「自定义」用的是同一套机制 ——
     以后想加第四个配色，往这里加一段示例就行，不用再动主题逻辑。 */
  const PANEL_CSS_WARM = [
    '/* 护眼暖色 (参照 Gruvbox Dark 的暖褐基调；对比度已验过：正文 11.2、次要 6.7)',
    '   只覆盖颜色变量，不动布局 —— 想微调就改这里的值 */',
    '#rt-panel {',
    '  --rt-bg: #181713;',
    '  --rt-bg-head: #1f1e19;',
    '  --rt-bg-sub: #1b1a16;',
    '  --rt-bg-diag: #151410;',
    '  --rt-border: #332f27;',
    '  --rt-border-soft: #2a2721;',
    '  --rt-slot-line: #453f34;',
    '  --rt-hover: #282520;',
    '  --rt-scroll: #3b372e;',
    '  --rt-accent: #b8863b;',
    '  --rt-accent-soft: #2a2118;',
    '  --rt-accent-text: #d9a95a;',
    '}',
  ].join('\n');

  const setPanelCss = (value) => {
    els.panelCss.value = value;
    els.panelCss.dispatchEvent(new Event('input', { bubbles: true }));
  };
  els.btnPanelCssWarm.addEventListener('click', () => setPanelCss(PANEL_CSS_WARM));

  /* 「显示面板」：把真面板浮出来 / 收回去。收起只是 hidden，位置和状态都留着。 */
  els.btnPvOpen.addEventListener('click', () => {
    setPvVisible(document.getElementById('panel-preview').hidden);
  });
  els.btnPanelCssClear.addEventListener('click', () => setPanelCss(''));

  // 示例图标 / 清空：都走 input 事件，保存和预览跟着走同一套
  const setTriggerSvg = (value) => {
    els.trigSvg.value = value;
    els.trigSvg.dispatchEvent(new Event('input', { bubbles: true }));
  };
  els.btnTrigSvgDemo.addEventListener('click', () => setTriggerSvg(TRIGGER_SVG_SAMPLE));
  els.btnTrigSvgClear.addEventListener('click', () => setTriggerSvg(''));


  // 清空翻译记录：只动 history 字段，配置 / 设置 / OCR 一概不碰
  $('#btn-clear-history').addEventListener('click', async () => {
    if (!await confirmAction(() => T('opt_clear_history_action', '清空翻译记录'),
      () => T('opt_confirm_clear_history', '清空全部翻译记录？不可恢复。'))) return;
    try {
      await clearHistory(state);
      renderHistory();
      setSaveStatus(() => T('opt_history_cleared', '已清空翻译记录'));
    } catch (err) {
      setSaveStatus(() => T('opt_save_failed', '保存失败：') + String(err.message || err).slice(0, 60), true);
    }
  });

  $('#btn-reset').addEventListener('click', async () => {
    if (!await confirmAction(() => T('opt_set_117', '恢复全部默认配置'),
      () => T('opt_confirm_restore_defaults', '清除自定义配置、变量、OCR、设置和翻译记录。'), () => T('opt_reset_action', '恢复默认'))) return;
    clearTimeout(saveTimer);
    saveTimer = null;
    ++saveSeq;
    state = await resetState();
    editingId = state.activeConfigId;
    editingOcrId = state.ocr.activeId;
    /* 编辑态的下标是指向旧列表的 —— 恢复默认后还带着的话，会把新列表同下标那条
       直接摆成编辑态（指向另一条变量），继续打字就改错了。 */
    editingVarIdx = -1;
    blockFold.clear();
    refreshReadyTabs();
    setSaveStatus(() => T('opt_restored_defaults', '已恢复默认'));
  });
}

/* ---- 导入导出 ---- */

/**
 * 导入时挑配置（F2）。
 *
 * 为什么不再用 confirm：`confirm` 只能问「全要还是全不要」，而导入的真实场景是
 * 「别人发我一份 8 条配置，我只要其中 2 条」。原来只能整体替换，等于强迫用户先备份再挑。
 *
 * 返回 null = 用户取消；否则 { configs, merge }。
 * merge 的判据是 name（分享版里的 id 两边都不同，用 id 判断会一条都合并不上）。
 */
/** 导入列表只露域名：第一行可能是带 key 的查询串或认证头片段。 */
function requestHostOf(text) {
  const m = /https?:\/\/[^\s'"\\]+/i.exec(String(text || ''));
  if (!m) return '';
  try { return new URL(m[0]).host; } catch { return ''; }
}

function templateLooksLikeSecret(text) {
  const s = String(text || '');
  return /\bsk-[A-Za-z0-9_-]{8,}/.test(s) ||
    /(?:api[-_]?key|access[-_]?token|secret)\s*[:=]\s*["']?(?!\{\{)[A-Za-z0-9._-]{12,}/i.test(s) ||
    /Authorization\s*:\s*Bearer\s+(?!\{\{)[A-Za-z0-9._-]{12,}/i.test(s);
}

function pickImportConfigs(parsed, exportedAt) {
  return new Promise((resolve) => {
    const dlg = $('#import-dialog');
    const list = $('#import-list');
    const allBox = $('#import-all');
    const mergeBox = $('#import-merge');
    const errEl = $('#import-err');
    const noteEl = $('#import-note');
    const riskEl = $('#import-risk');
    if (!dlg || !list) { resolve(null); return; }

    const mine = new Set(state.configs.map((c) => c.name));
    errEl.textContent = '';
    errEl.classList.remove('is-err');
    mergeBox.checked = false;
    const showRisk = () => {
      riskEl.textContent = settingHelp(mergeBox.checked ? 'opt_import_merge_info' : 'opt_set_112');
    };
    refreshImportDialog = () => {
      const when = exportedAt ? T('opt_exported_at', '导出于 $1$', [exportedAt.slice(0, 16).replace('T', ' ')]) : '';
      noteEl.textContent = T('opt_import_note_n', '文件里有 $1$ 条配置$2$。勾选要导入的：', [
        parsed.configs.length, when ? T('opt_import_note_when', '，$1$', [when]) : ''
      ]);
      if (errEl.classList.contains('is-err')) errEl.textContent = T('opt_pick_at_least_one', '至少勾一条');
      showRisk();
    };
    refreshImportDialog();

    list.innerHTML = parsed.configs.map((c, i) => {
      const dup = mine.has(c.name) ? `<span class="imp-sub">${localizedTextHtml('opt_import_dup', '同名，导入后会覆盖现有的这条')}</span>` : '';
      const host = requestHostOf(c.request || '');
      return (`<mdui-checkbox class="imp-row" data-ci="${i}" checked>` +
        `<span class="imp-row-copy"><span class="imp-name">${c.name ? escapeHtml(c.name) : localizedTextHtml('opt_unnamed', '未命名')}</span>` +
        (host ? '<span class="imp-sub">' + escapeHtml(host) + '</span>' : '') +
        dup +
        '</span>' +
        '</mdui-checkbox>');
    }).join('');
    allBox.checked = true;

    const boxes = () => [...list.querySelectorAll('mdui-checkbox[data-ci]')];
    const checkedCount = () => boxes().filter((b) => b.checked).length;

    const onAll = () => {
      const want = allBox.checked;
      for (const b of boxes()) b.checked = want;
    };
    const onOne = () => {
      allBox.checked = checkedCount() === boxes().length;
    };
    allBox.addEventListener('change', onAll);
    list.addEventListener('change', onOne);
    mergeBox.addEventListener('change', showRisk);

    let settled = false;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      refreshImportDialog = null;
      allBox.removeEventListener('change', onAll);
      list.removeEventListener('change', onOne);
      mergeBox.removeEventListener('change', showRisk);
      $('#import-ok').removeEventListener('click', okYes);
      $('#import-cancel').removeEventListener('click', okNo);
      dlg.removeEventListener('close', onClose);
      if (dlg.open) dlg.open = false;
      resolve(ok);
    };

    function okYes() {
      const picked = boxes()
        .map((b) => (b.checked ? parsed.configs[Number(b.dataset.ci)] : null))
        .filter(Boolean);
      if (!picked.length) {
        errEl.textContent = T('opt_pick_at_least_one', '至少勾一条');
        errEl.classList.add('is-err');
        return;
      }
      done({ configs: picked, merge: mergeBox.checked });
    }
    function okNo() { done(null); }
    function onClose() { done(null); }

    $('#import-ok').addEventListener('click', okYes);
    $('#import-cancel').addEventListener('click', okNo);
    dlg.addEventListener('close', onClose, { once: true });
    dlg.open = true;
  });
}
/* 口令小模态。`twice` = 设置口令（输两遍防手误）；取消返回 null。 */
function askPassphrase({ title, note, twice }) {
  return new Promise((resolve) => {
    const dlg = els.passDialog;
    const input = $('#pass-input');
    const again = $('#pass-again');
    const noteEl = $('#pass-note');
    const btnOk = $('#pass-ok');
    const btnCancel = $('#pass-cancel');

    let readNote = note;
    refreshPassDialog = () => {
      $('#pass-title').textContent = title();
      noteEl.textContent = readNote?.() || '';
    };
    refreshPassDialog();
    noteEl.classList.remove('is-err');
    input.value = '';
    again.value = '';
    again.hidden = !twice;

    let settled = false;
    const done = async () => {
      const a = input.value;
      if (twice && a !== again.value) {
        readNote = () => T('opt_password_mismatch', '两次输入的不一致，再试一次');
        refreshPassDialog();
        noteEl.classList.add('is-err');
        return;
      }
      if (!a) {
        readNote = () => T('opt_password_empty', '口令不能是空的');
        refreshPassDialog();
        noteEl.classList.add('is-err');
        return;
      }
      finish(a);
    };
    const cancel = () => finish(null);
    const onKey = (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        done();
      }
    };
    const onOpened = () => input.focus();
    const finish = (val) => {
      if (settled) return;
      settled = true;
      refreshPassDialog = null;
      btnOk.removeEventListener('click', done);
      btnCancel.removeEventListener('click', cancel);
      dlg.removeEventListener('keydown', onKey);
      dlg.removeEventListener('close', cancel);
      dlg.removeEventListener('opened', onOpened);
      if (dlg.open) dlg.open = false;
      resolve(val);
    };
    btnOk.addEventListener('click', done);
    btnCancel.addEventListener('click', cancel);
    dlg.addEventListener('keydown', onKey);
    dlg.addEventListener('close', cancel, { once: true });
    dlg.addEventListener('opened', onOpened, { once: true });
    dlg.open = true;
  });
}

function downloadJson(text) {
  const blob = new Blob([text], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  a.download = `request-translate-config-${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/* ---- 界面语言（即时下载，不打包）----
 *
 * 为什么不打包语言：一个语言约 10~40 KB，打包 n 种就多 n 份 —— 而绝大多数用户只用一种。
 * 现取的好处是零体积、加语言不用发版；代价是要联网一次（约 1 秒）且依赖仓库可用，
 * 所以失败时必须**保持当前语言**，不能把界面切成空白。
 */
/**
 * 界面语言：**点开下拉就现场探测仓库**，选中一项立刻下载。
 *
 * 交互定成这样（kniph 2026-11-12）：用户点下拉的那一刻就该看到「哪些语言真的能装」，
 * 而不是先选个占位项、再点一次按钮才去仓库核。所以：
 *   · 下拉「获得焦点 / 被点开」→ 取清单（index.json）→ 逐个探文件在不在 → 填进下拉
 *   · 用户改选一项 → 立刻下载那一个
 *   · 「中文（内置）」= 清掉已下载的包，回内置
 *
 * 仍然**不在页面加载时联网** —— 那不叫「点开时探测」，叫偷偷联网，
 * 而且断网时每次打开设置页都会甩一串 ERR_CONNECTION_RESET（e2e 抓过）。
 * 只在用户真的操作那个下拉时才连。
 */
async function bindUiLang() {
  const dropdown = $('#ui-lang-dropdown');
  const toggle = $('#ui-lang-toggle');
  const languageTool = $('#top-more-tools [data-top-dropdown="ui-lang-dropdown"]');
  const sel = $('#s-ui-lang');
  const status = $('#ui-lang-status');
  const statusText = $('#ui-lang-status-text');
  const closeStatus = $('#ui-lang-status-close');
  if (!sel || !dropdown) return;
  const api = window.RTI18n;
  if (!api || !api.fetchIndex) return;
  const BUILTIN = '__builtin__';

  let statusTimer;
  const dismissStatus = () => {
    clearTimeout(statusTimer);
    status.hidden = true;
    statusText.textContent = '';
    closeStatus.hidden = true;
  };
  closeStatus.addEventListener('click', dismissStatus);
  const say = (text, isErr, dismissible = false) => {
    if (!status) return;
    clearTimeout(statusTimer);
    statusText.textContent = text;
    status.hidden = !text;
    closeStatus.hidden = !dismissible;
    status.classList.toggle('is-err', !!isErr);
    if (dismissible) statusTimer = setTimeout(dismissStatus, 6000);
  };

  const cur = api.currentPack();
  const fromPreviousSource = cur?.lang && cur.source !== api.packSource;
  const cachedOption = fromPreviousSource ? 'cached:' + cur.lang : '';
  const selectedLanguage = () => {
    const installed = api.currentPack();
    if (!installed?.lang) return BUILTIN;
    return installed.source === api.packSource ? installed.lang : cachedOption;
  };
  if (cur && cur.lang) {
    const o = newMenuItem(selectedLanguage(), cur.lang);
    o.hidden = o.disabled = Boolean(fromPreviousSource);
    sel.appendChild(o);
  }
  setSingleValue(sel, selectedLanguage());
  syncUiLangSelection = () => {
    const installed = api.currentPack();
    if (installed?.lang && ![...sel.querySelectorAll('mdui-menu-item')].some((o) => o.value === installed.lang || o.value === 'cached:' + installed.lang)) {
      const o = newMenuItem(selectedLanguage(), installed.lang);
      o.hidden = o.disabled = Boolean(installed.source !== api.packSource);
      sel.appendChild(o);
    }
    setSingleValue(sel, selectedLanguage());
  };
  let localSwitch = false;
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !changes.rt_i18n || localSwitch) return;
    api.setPack?.(changes.rt_i18n.newValue || null);
    applyLiveLocale();
  });

  const langFiles = {};
  let probing = false;
  let probed = false;

  const probeOnce = async () => {
    if (probed || probing) return;
    probing = true;
    say(T('opt_ui_lang_checking', '正在核实可用的语言包…'));
    try {
      const index = await api.fetchIndex();
      const usable = api.verifyIndex ? await api.verifyIndex(index) : [];
      usable.sort((a, b) => String(a.meta.name || a.code).localeCompare(String(b.meta.name || b.code)));
      for (const item of usable) {
        if ([...sel.querySelectorAll('mdui-menu-item')].some((o) => o.value === item.code)) continue;
        const meta = item.meta;
        const pct = typeof meta.progress === 'number' ? Math.round(meta.progress * 100) : 100;
        const label = (meta.name || item.code) + (pct < 100 ? ' (' + pct + '%)' : '');
        sel.appendChild(newMenuItem(item.code, label));
      }
      for (const k of Object.keys(langFiles)) delete langFiles[k];
      for (const item of usable) langFiles[item.code] = item.meta.file || '';
      setSingleValue(sel, selectedLanguage());
      if (usable.length) {
        say(T('opt_ui_lang_count_pre', '核实到') + ' ' + usable.length + ' ' + T('opt_ui_lang_count_post', '种可用语言，选中即会下载。'), false, true);
      } else {
        say(T('opt_ui_lang_none', '清单里没有可用的语言包 (文件都取不到)。'), true);
      }
    } catch {
      say(T('opt_ui_lang_offline', '取不到语言清单 (离线或被挡)，先用内置中文。'), true);
    } finally {
      probed = true;
      probing = false;
    }
  };

  const langTip = dropdown.querySelector('mdui-tooltip');
  dropdown.addEventListener('open', (e) => {
    if (e.target !== dropdown) return;
    if (langTip) {
      langTip.open = false;
      langTip.disabled = true;
    }
    toggle?.setAttribute('aria-expanded', 'true');
    probeOnce();
  });
  dropdown.addEventListener('close', (e) => {
    if (e.target !== dropdown) return;
    toggle?.setAttribute('aria-expanded', 'false');
  });
  dropdown.addEventListener('closed', (e) => {
    if (e.target !== dropdown) return;
    if (langTip) langTip.disabled = false;
  });

  sel.addEventListener('change', async () => {
    if (!keepSingleValue(sel, selectedLanguage())) return;
    const raw = sel.value;
    const code = raw === BUILTIN ? '' : raw;
    dropdown.open = false;
    if (!probed) { await probeOnce(); }
    if (!code) {
      localSwitch = true;
      try {
        await api.clearPack();
        try {
          state.settings.targetNames = defaultTargetNames((k) => api.t(k));
          await saveState(state);
        } catch {
          /* 重置失败不该挡住切回中文本身 */
        }
        applyLiveLocale();
        say(T('opt_ui_lang_reset', '已切回内置中文').replace(/[，,]?\s*(正在重载|reloading)[…。.]*$/i, ''), false, true);
      } finally {
        localSwitch = false;
      }
      return;
    }
    const now = api.currentPack();
    const sameLanguage = now?.lang === code;
    if (sameLanguage && now.source === api.packSource) {
      say(T('opt_ui_lang_same', '这就是当前语言。'));
      return;
    }
    say(T('opt_ui_lang_dl', '正在下载…'));
    if (toggle) toggle.disabled = true;
    languageTool.disabled = true;
    localSwitch = true;
    let r;
    try {
      r = await api.downloadPack(code, langFiles[code] || '');
    } finally {
      if (toggle) toggle.disabled = false;
      languageTool.disabled = false;
      localSwitch = false;
    }
    if (r.ok) {
      if (!sameLanguage) {
        try {
          state.settings.targetNames = defaultTargetNames(key => api.t(key));
          await saveState(state);
        } catch {
          /* 重置失败不该挡住切语言本身 */
        }
      }
      applyLiveLocale();
      say((T('opt_ui_lang_ok_pre', '已装好') + ' ' + r.count + ' ' + T('opt_ui_lang_ok_post', '条')).replace(/[，,]?\s*(正在重载|reloading)[…。.]*$/i, ''), false, true);
    } else {
      setSingleValue(sel, selectedLanguage());
      say(T('opt_ui_lang_fail', '下载失败：') + r.why, true);
    }
  });
}

function bindImportExport() {
  const backupDlg = els.backupDialog;
  const backupPlainBox = $('#backup-plain-box');
  const backupEncBox = $('#backup-enc-box');
  const backupPass = $('#backup-pass-input');
  const backupAgain = $('#backup-pass-again');
  const backupNote = $('#backup-pass-note');
  const backupOk = $('#backup-ok');
  const backupCancel = $('#backup-cancel');
  let backupBusy = false;
  const passwordNote = () => T('opt_export_password_note', '请保管口令。恢复这份备份时需要它。');
  let readBackupNote = passwordNote;

  refreshBackupDialog = () => {
    if (!backupDlg?.open) return;
    syncBackupCopy();
  };

  function syncBackupCopy() {
    const label = $('#backup-ok-label');
    if (label) label.textContent = els.chkEncrypt.checked
      ? T('opt_export_encrypted_action', '导出加密备份')
      : T('opt_export_plain_action', '导出未加密备份');
    if (backupNote) backupNote.textContent = readBackupNote();
  }

  const clearBackupPass = () => {
    if (backupPass) {
      backupPass.value = '';
      backupPass.isPasswordVisible = false;
    }
    if (backupAgain) {
      backupAgain.value = '';
      backupAgain.isPasswordVisible = false;
    }
    if (backupNote) {
      readBackupNote = passwordNote;
      backupNote.classList.remove('is-err');
    }
  };

  const syncBackupDialogMode = ({ clearPass = false } = {}) => {
    const enc = Boolean(els.chkEncrypt?.checked);
    if (clearPass || !enc) clearBackupPass();
    if (backupPlainBox) backupPlainBox.hidden = enc;
    if (backupEncBox) backupEncBox.hidden = !enc;
    if (backupOk) {
      syncBackupCopy();
      backupOk.classList.toggle('danger', !enc);
    }
  };

  if (backupDlg && els.chkEncrypt && backupOk && backupCancel) {
    $('#btn-export').addEventListener('click', () => {
      if (backupDlg.open || backupBusy) return;
      syncBackupDialogMode({ clearPass: true });
      backupDlg.open = true;
    });
    backupDlg.addEventListener('opened', () => {
      focusWhenReady(els.chkEncrypt.checked ? backupPass : els.chkEncrypt, { preventScroll: true });
    });
    els.chkEncrypt.addEventListener('change', () => {
      syncBackupDialogMode({ clearPass: !els.chkEncrypt.checked });
      if (els.chkEncrypt.checked) focusWhenReady(backupPass, { preventScroll: true });
    });
    const submitBackup = async () => {
      if (backupBusy) return;
      backupBusy = true;
      backupOk.loading = true;
      backupOk.disabled = true;
      try {
        const enc = Boolean(els.chkEncrypt.checked);
        if (enc) {
          const pass = backupPass.value;
          if (!pass) {
            readBackupNote = () => T('opt_password_empty', '口令不能是空的');
            syncBackupCopy();
            backupNote.classList.add('is-err');
            focusWhenReady(backupPass, { preventScroll: true });
            return;
          }
          if (pass !== backupAgain.value) {
            readBackupNote = () => T('opt_password_mismatch', '两次输入的不一致，再试一次');
            syncBackupCopy();
            backupNote.classList.add('is-err');
            focusWhenReady(backupAgain, { preventScroll: true });
            return;
          }
          collectEditor();
          const plain = exportState(state);
          let wrapped;
          try {
            wrapped = await encryptExport(plain, pass);
          } catch (err) {
            readBackupNote = () => T('opt_export_failed', '导出失败：') + String((err && err.message) || err);
            syncBackupCopy();
            backupNote.classList.add('is-err');
            return;
          }
          downloadJson(wrapped);
          backupDlg.open = false;
          setSaveStatus(() => T('opt_exported_encrypted_n', '已导出 (加密) | $1$ 条配置', [String(state.configs.length)]));
          return;
        }
        collectEditor();
        const plain = exportState(state);
        downloadJson(plain);
        backupDlg.open = false;
        setSaveStatus(() => T('opt_exported_n', '已导出 $1$ 条配置', [String(state.configs.length)]));
      } finally {
        backupBusy = false;
        backupOk.loading = false;
        backupOk.disabled = false;
      }
    };
    backupOk.addEventListener('click', submitBackup);
    backupCancel.addEventListener('click', () => {
      backupDlg.open = false;
    });
    for (const input of [backupPass, backupAgain]) {
      input?.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.isComposing && els.chkEncrypt.checked) {
          e.preventDefault();
          submitBackup();
        }
      });
    }
    backupDlg.addEventListener('closed', () => {
      clearBackupPass();
      focusWhenReady($('#btn-export'), { preventScroll: true });
    });
  }

  $('#btn-export-share').addEventListener('click', async () => {
    if (!await confirmAction(() => T('opt_set_107', '分享配置'), () => settingHelp('opt_set_109'),
      () => T('opt_share_export', '导出分享版'))) return;
    collectEditor();
    const shared = structuredClone(state);
    let cleared = 0;
    for (const v of shared.vars || []) {
      if (isSecretVar(v.name) && v.value) {
        v.value = '';
        cleared += 1;
      }
    }
    const templates = [];
    for (const c of shared.configs || []) {
      templates.push(c.request, c.imageRequest);
      for (const f of c.fallbacks || []) templates.push(f.request, f.imageRequest);
    }
    for (const p of (shared.ocr && shared.ocr.providers) || []) templates.push(p.request);
    const hardcoded = templates.some(templateLooksLikeSecret);
    if (hardcoded && !await confirmAction(() => T('opt_set_107', '分享配置'), () => T('opt_export_share_hardcoded',
      '请求模板正文里像是写死了密钥。分享版只能清空变量里的值，无法安全改模板；仍要导出吗？'), () => T('opt_share_export', '导出分享版'))) return;
    downloadJson(exportState(shared));
    setSaveStatus(
      () => cleared
      ? T('opt_exported_shared_cleared', '已导出分享版 (清掉了 $1$ 个密钥值)', [String(cleared)])
      : T('opt_exported_shared_clean', '已导出分享版 (没有发现要清的密钥值)')
    );
  });

  const fileDialog = $('#import-file-dialog');
  const confirmFile = $('#import-file-confirm');
  const cancelFile = $('#import-file-cancel');
  let importAccepted = false;
  $('#btn-import').addEventListener('click', () => {
    importAccepted = false;
    confirmFile.disabled = !els.fileImport.files.length;
    fileDialog.open = true;
  });
  els.fileImport.addEventListener('change', () => {
    confirmFile.disabled = !els.fileImport.files.length;
  });
  cancelFile.addEventListener('click', () => {
    importAccepted = false;
    fileDialog.open = false;
  });
  confirmFile.addEventListener('click', () => {
    if (!els.fileImport.files.length) return;
    importAccepted = true;
    fileDialog.open = false;
  });
  fileDialog.addEventListener('close', async () => {
    const ok = importAccepted;
    importAccepted = false;
    const file = els.fileImport.files && els.fileImport.files[0];
    els.fileImport.value = '';
    els.fileImport.dispatchEvent(new Event('change', {bubbles: true}));
    if (!file || !ok) return;

    try {
      const text = await file.text();

      /* 加密文件先过口令，解出来的明文走下面同一套确认 + 导入 ——
         两条路在「确认覆盖」这里汇合，后面那段只写一遍。 */
      let plainText = text;
      if (isEncryptedExport(text)) {
        const pass = await askPassphrase({
          title: () => T('opt_import_password_title', '输入口令'),
          note: () => T('opt_import_password_note', '这份配置文件是加密导出的。'),
        });
        if (!pass) return;
        try {
          plainText = await decryptExport(text, pass);
        } catch (err) {
          await showActionDialog(() => T('opt_set_110', '导入'), () => T('opt_import_failed', '导入失败：') + (err && err.message));
          return;
        }
      }

      // exportedAt 只用来写提示 —— 别让它跟着进 state（否则下次导出会顶着旧日期）
      const { exportedAt, ...parsed } = importState(plainText);
      if (!parsed.configs.length) {
        await showActionDialog(() => T('opt_set_110', '导入'), () => T('opt_import_no_config', '导入失败：文件里没有配置'));
        return;
      }

      /* 先让用户挑要哪几条（F2）。原来这里是 confirm 一句「会全部替换」，
         收到别人分享的配置就只能把自己的一起搭进去。 */
      const picked = await pickImportConfigs(parsed, exportedAt);
      if (!picked) return;   // 取消

      if (picked.merge) {
        state.configs = mergeConfigs(state.configs, picked.configs);
        if (!Array.isArray(state.settings.slotConfigs)) state.settings.slotConfigs = [];
        const slotMax = clampSlots(state.settings.panelSlots);
        for (const c of state.configs) {
          if (!state.settings.slotConfigs.includes(c.id) && state.settings.slotConfigs.length < slotMax) {
            state.settings.slotConfigs.push(c.id);
          }
        }
        normalizeSlots(state.settings, state.configs);
      } else {
        const myPanelCss = (state.settings && state.settings.panelCss) || '';
        state = { ...state, ...parsed, configs: picked.configs };
        if (state.settings) state.settings.panelCss = myPanelCss;
        normalizeSlots(state.settings, state.configs);
      }
      editingId = state.activeConfigId = state.configs[0].id;
      editingOcrId = state.ocr.activeId;
      refreshReadyTabs();
      await persist();
      setSaveStatus(() => T('opt_import_done_n', '导入完成 ($1$ 条配置)', [String(state.configs.length)]));
    } catch (err) {
      await showActionDialog(() => T('opt_set_110', '导入'), () => T('opt_import_failed', '导入失败：') + (err && err.message));
    }
  });
}

/* ---- 保存 ---- */

function renderStateChanges(before) {
  const changed = (a, b) => JSON.stringify(a) !== JSON.stringify(b);
  const configsChanged = changed(before.configs, state.configs);
  const ocrChanged = changed(before.ocr, state.ocr);
  const varsChanged = changed(before.vars, state.vars);
  const settingsChanged = changed(before.settings, state.settings);
  if (configsChanged) {
    if (!currentConfig()) editingId = state.activeConfigId;
    const previous = before.configs.find(config => config.id === editingId);
    if (changed(previous, currentConfig())) renderEditor();
  }
  if (configsChanged || before.settings.panelSlots !== state.settings.panelSlots ||
      changed(before.settings.slotConfigs, state.settings.slotConfigs)) renderConfigList();
  if (readyTabs.has('ocr') && (configsChanged || ocrChanged)) {
    if (!currentOcrProvider()) editingOcrId = state.ocr.activeId;
    renderOcrList();
    renderOcrEditor();
  }
  if (varsChanged) {
    if (readyTabs.has('vars')) renderVars();
    syncModelChips();
  }
  if (settingsChanged && readyTabs.has('settings')) {
    fillTargetLangOptions();
    renderSettings();
  } else if (settingsChanged) {
    applyTheme();
  } else if (readyTabs.has('settings') && changed(before.history, state.history)) {
    renderHistory();
  }
  if (varsChanged || settingsChanged) {
    updatePreview();
    if (readyTabs.has('ocr')) renderOcrPreview();
  }
}

async function syncExternalState() {
  if (!externalStatePending || externalStateReading || saveTimer || pendingSaves) return;
  externalStatePending = false;
  externalStateReading = true;
  const generation = saveSeq;
  try {
    const saved = await loadState();
    if (generation !== saveSeq || saveTimer || pendingSaves) {
      externalStatePending = true;
      return;
    }
    const before = state;
    state = saved;
    renderStateChanges(before);
  } catch {
    // A subsequent storage change can retry synchronizing the options page.
  } finally {
    externalStateReading = false;
    if (externalStatePending) syncExternalState();
  }
}

function scheduleSave() {
  clearTimeout(saveTimer);
  setSaveStatus(() => T('opt_editing', '编辑中…'));
  saveTimer = setTimeout(() => persist(), 700);
}

function flushEditor() {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
    collectEditor();
    persist(false);
  }
}

async function persist(showStatus = true) {
  /* 保存序号：async persist 会交错 —— 先发起那次可能后落盘，把后发起那份覆盖成旧的。 */
  const mySave = ++saveSeq;
  clearTimeout(saveTimer);
  saveTimer = null;
  // 存之前把两个编辑器都收一遍：谁在打字谁就得落盘
  collectEditor();
  collectOcrEditor();
  /* saveState 只提交相对加载快照的补丁，后台串行应用到最新存档；
     面板、popup 同时写入的字段不会因为这里没改过而被旧快照顶回去。 */
  const before = structuredClone(state);
  pendingSaves += 1;
  try {
    await saveState(state);
    if (mySave === saveSeq) {
      renderStateChanges(before);
      if (showStatus) flashSaved();
    }
  } catch (err) {
    if (mySave === saveSeq) setSaveStatus(() => T('opt_save_failed', '保存失败：') + String((err && err.message) || err).slice(0, 60), true);
  } finally {
    pendingSaves -= 1;
    syncExternalState();
  }
}
function syncImageConfigUi(hasConfigs) {
  const direct = state.ocr.disabled;
  const meta = $('#image-source-meta');
  meta.hidden = !direct || !hasConfigs;
  const unavailable = direct && !hasConfigs;
  els.ocrTestBtn.disabled = unavailable;
  $('#image-test-unavailable').hidden = !unavailable;
  $('#ocr-test-hint').hidden = unavailable;
}

/** 「已保存」那行字。**两个编辑器的页脚各有一个**（配置栏 / OCR 栏），一起写 ——
    两栏共用同一个存档，提示也必须同步，不然会看见「这边说已保存、那边还空着」。
    （这条注释原来孤零零悬在 `persist` 后面、下面紧跟着别人的文档注释，2026-10-18 通读归位。） */
let saveStatus;
function setSaveStatus(renderText, saved = false) {
  saveStatus = { renderText, saved };
  refreshSaveStatus();
}

function refreshSaveStatus() {
  if (!saveStatus) return;
  const { renderText, saved } = saveStatus;
  const text = renderText();
  for (const el of document.querySelectorAll('.save-status')) {
    el.textContent = text;
    if (saved && text) el.insertAdjacentHTML('afterbegin', uiIcon('check'));
    el.classList.toggle('saved', saved);
  }
}

function flashSaved() {
  setSaveStatus(() => T('opt_ui_saved', '已保存'), true);
}

/* 目标语言：下拉挑预设，「其他」自己填                                   */
/* 候选只有一处真相源（lib/template.js 的 TARGET_PRESETS）                */
/* HTML 里那个 select 是空容器，选项在这儿填 —— 别再去 HTML 手抄一份      */

/** 下拉里只显示名字。代码不进下拉 —— 它是内部身份，用户面对的是名字。 */
function fillTargetLangOptions() {
  setSelectItems(
    els.langSelect,
    currentLangMap().map(row => ({ value: row.code, text: row.name }))
  );
}

/** 某个代码现在该显示成什么：优先用户改过的名字，没有就用内置的 */
function targetDisplayOf(code) {
  const names = (state.settings && state.settings.targetNames) || {};
  /* 「名字 === 代码」当成留空（老存档被默认值填过一遍） */
  const saved = names[code];
  if (saved) return saved;
  /* 和面板 / 弹窗同一判据：没有自定义名就显示内置名；内置也没有时显示代码本身。 */
  return langDisplayName(code, T) || code;
}

/** 当前这套「代码 → 名字」：用户的 targetNames 打底，缺的用内置名补 */
function currentLangMap() {
  /* 顺序由 lib/template.js 的 orderedLangCodes 统一给 —— 面板顶栏那个下拉
     取的是同一份数据、调的是同一个函数，两边不可能再排成两样。 */
  return orderedLangCodes(state.settings && state.settings.langOrder)
    .map((code) => ({ code, name: targetDisplayOf(code) }));
}

function renderTargetLang() {
  const cur = String(state.settings.targetLang || '');
  const items = [...els.langSelect.querySelectorAll('mdui-menu-item')];
  if (cur && !items.some((o) => o.value === cur)) {
    els.langSelect.appendChild(newMenuItem(cur, targetDisplayOf(cur)));
  }
  for (const opt of els.langSelect.querySelectorAll('mdui-menu-item')) {
    opt.textContent = targetDisplayOf(opt.value);
  }
  setSingleValue(els.langSelect, cur || TARGET_PRESETS[0]);
  if (langMapReady) renderLangMap();
}

function setTargetLang(value) {
  state.settings.targetLang = value;
  scheduleSave();
  updatePreview();
  renderPanelPreview();
}

function renderLangMap() {
  const host = document.getElementById('lang-map');
  if (!host) return;
  host.innerHTML = '';
  const rows = currentLangMap();
  for (const row of rows) {
    const div = document.createElement('div');
    div.className = 'lang-map-row';
    div.dataset.code = row.code;

    const codeEl = document.createElement('span');
    codeEl.className = 'lang-map-code';
    codeEl.textContent = row.code;

    const input = document.createElement('mdui-text-field');
    input.variant = 'outlined';
    input.value = row.name;
    input.className = 'lang-map-name';
    input.placeholder = row.code;
    input.addEventListener('input', () => setLangMapName(row.code, input.value));

    const up = document.createElement('mdui-button-icon');
    up.variant = 'standard';
    up.className = 'lang-map-btn';
    up.innerHTML = uiIcon('up');
    up.setAttribute('aria-label', T('opt_up', '上移'));
    up.disabled = rows.indexOf(row) === 0;
    up.addEventListener('click', () => moveLang(row.code, -1));

    const down = document.createElement('mdui-button-icon');
    down.variant = 'standard';
    down.className = 'lang-map-btn';
    down.innerHTML = uiIcon('down');
    down.setAttribute('aria-label', T('opt_down', '下移'));
    down.disabled = rows.indexOf(row) === rows.length - 1;
    down.addEventListener('click', () => moveLang(row.code, 1));

    div.appendChild(codeEl);
    div.appendChild(input);
    div.appendChild(up);
    div.appendChild(down);
    host.appendChild(div);
  }
}

/** 改某行的名字（写进 targetNames；清空 / 填成代码本身 = 回落） */
function setLangMapName(code, value) {
  if (!state.settings.targetNames) state.settings.targetNames = {};
  const v = String(value || '').trim();
  if (v && v !== code) state.settings.targetNames[code] = v;
  else delete state.settings.targetNames[code];
  renderPanelPreview();
  /* 下拉里那一项跟着改 */
  const opt = [...els.langSelect.querySelectorAll('mdui-menu-item')].find((o) => o.value === code);
  if (opt) {
    opt.textContent = targetDisplayOf(code);
    els.langSelect.requestUpdate?.();
  }
  scheduleSave();
  updatePreview();
}

/** 把某个 code 在表里上移/下移（顺序 = 下拉里的顺序） */
function moveLang(code, delta) {
  const order = currentLangMap().map((r) => r.code);
  const i = order.indexOf(code);
  const j = i + delta;
  if (i < 0 || j < 0 || j >= order.length) return;
  order.splice(j, 0, order.splice(i, 1)[0]);
  state.settings.langOrder = order;
  scheduleSave();
  rebuildLangSelect();
}

/** 加一行：代码 + 名字 */
const LOOKS_LIKE_CODE = /^[A-Za-z]{2,8}(?:[-_][A-Za-z0-9]{1,8})*$/;

/** 数字输入按 HTML 的 min/max 钳制；清空时用调用方给的默认值。 */
function clampInputNumber(el, fallback, min, max) {
  const raw = String(el.value ?? '').trim();
  const n = Number(raw);
  if (!raw || !Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

async function addLangRow(rawCode, rawName) {
  const code = String(rawCode || '').trim().toUpperCase();
  const name = String(rawName || '').trim();
  if (!code) return false;
  if (!LOOKS_LIKE_CODE.test(code)) {
    await showActionDialog(() => T('opt_lang_map_label', '语言代码表'), () => T('opt_lang_map_bad_code', '语言代码只能用字母开头，由字母、数字、- 或 _ 组成。'));
    return false;
  }
  if (currentLangMap().some((r) => r.code === code)) {
    await showActionDialog(() => T('opt_lang_map_label', '语言代码表'), () => T('opt_lang_map_dup', '这个代码已经在表里了。'));
    return false;
  }
  if (!state.settings.targetNames) state.settings.targetNames = {};
  state.settings.targetNames[code] = name || code;
  state.settings.langOrder = currentLangMap().map((r) => r.code).concat(code);
  scheduleSave();
  rebuildLangSelect();
  return true;
}

/** 重建下拉 + 重画表（顺序变了、或者多了行） */
function rebuildLangSelect() {
  fillTargetLangOptions();
  renderTargetLang();
}

function bindTargetLang() {
  els.langSelect.addEventListener('change', () => {
    if (!keepSingleValue(els.langSelect, state.settings.targetLang || TARGET_PRESETS[0])) return;
    setTargetLang(els.langSelect.value);
  });

  const dlg = els.langMapDialog;
  const openBtn = document.getElementById('btn-lang-map-open');
  const doneBtn = document.getElementById('btn-lang-done');
  const codeIn = document.getElementById('lang-map-code-in');
  const nameIn = document.getElementById('lang-map-name-in');
  const addBtn = document.getElementById('btn-lang-add');
  const narrowDialogMedia = matchMedia('(max-width: 480px)');

  const syncLangMapDialogFullscreen = () => {
    if (dlg) dlg.fullscreen = narrowDialogMedia.matches;
  };
  narrowDialogMedia.addEventListener('change', syncLangMapDialogFullscreen);

  if (openBtn && dlg) {
    openBtn.addEventListener('click', () => {
      if (!ensureLangMapReady()) renderLangMap();
      syncLangMapDialogFullscreen();
      dlg.open = true;
    });
    dlg.addEventListener('opened', () => {
      const firstInput = dlg.querySelector('.lang-map-name') || codeIn || doneBtn;
      focusWhenReady(firstInput, { preventScroll: true });
    });
    dlg.addEventListener('closed', () => {
      if (codeIn) codeIn.value = '';
      if (nameIn) nameIn.value = '';
      focusWhenReady(openBtn, { preventScroll: true });
    });
  }
  doneBtn?.addEventListener('click', () => {
    if (dlg) dlg.open = false;
  });

  const submitNewLang = async () => {
    if (!codeIn || !nameIn) return;
    if (await addLangRow(codeIn.value, nameIn.value)) {
      codeIn.value = '';
      nameIn.value = '';
      focusWhenReady(codeIn, { preventScroll: true });
    }
  };
  addBtn?.addEventListener('click', submitNewLang);
  for (const input of [codeIn, nameIn]) {
    input?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.isComposing) {
        e.preventDefault();
        submitNewLang();
      }
    });
  }

  const reset = document.getElementById('btn-lang-reset');
  if (reset) {
    reset.addEventListener('click', () => {
      /* 清掉所有改动：名字回内置、顺序回默认、自己加的行也一并去掉 */
      state.settings.targetNames = {};
      delete state.settings.langOrder;
      scheduleSave();
      rebuildLangSelect();
    });
  }
}

window.addEventListener('beforeunload', () => {
  /* 直接调 persist（不闪状态栏）：它自己会收两个编辑器再落盘。
     这里曾经手抄了一遍 persist 的内部 —— 两处各写各的已经漂移过
     （flushEditor 只收配置编辑器，不收 OCR 那个），改成转调就再也不会漂。 */
  if (saveTimer) persist(false);
});
