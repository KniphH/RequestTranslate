/**
 * 设置页逻辑
 */

import './lib/lang-detect.js';
import {
  normalizeTtsSource,
  normalizeTtsPrefs,
  normalizeTtsSettings,
  ttsPrefsFor,
  freettsVoicesFor,
  filterSpeechVoices,
  isEdgeBrowser,
  pickDefaultSpeechVoice,
  ttsPreviewText,
  ttsSpeechLocale,
  DEFAULT_TTS_CUSTOM_REQUEST,
  TTS_SPEED_MIN,
  TTS_SPEED_MAX,
  TTS_VOLUME_MIN,
  TTS_VOLUME_MAX
} from './lib/tts.js';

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
  normalizeHistoryDays,
  sameStateValue,
  getOrCreateHistoryKey,
  getHistoryEncryptionStatus,
  isEncryptedHistoryEntry,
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
import { newMenuItem, setSelectItems, keepSingleValue, setSingleValue, setMultiValue, keepMultiValue, focusWhenReady, syncTooltips, bindClippedTextTooltip, showSnackbar, isCollapseOpen, setCollapseOpen, bindCollapseA11y } from './lib/mdui-helpers.js';
import { NEW_TRANSLATION_REQUEST, requestFields, updateRequestField, variableReference } from './lib/request-fields.js';
import {
  bindOptionsNavigation, bindSettingsDirectory, closeOptionsDetail, compactOptions,
  narrowOptions, openOptionsDetail, switchOptionsTab
} from './lib/options-navigation.js';
import { encryptExport, decryptExport, isEncryptedExport } from './lib/crypto.js';
import { ADAPTERS } from './lib/adapters.js';
import { BUILTIN_VAR_HINTS, VAR_HINT_KEYS, TARGET_PRESETS, FILTER_LANGS, orderedLangCodes, defaultTargetNames, langDisplayName, isSecretVar, modelCandidates, modelVarFor, targetCodeOf } from './lib/template.js';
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
/** 最近一次「配置测试」的渲染快照（只存重绘所需数据，不存请求）。
 *  热切换语言时用当前语言重绘结果区，不重新发请求；null = 没有可重绘的完整结果。 */
let lastTestSnapshot = null;
/** 最近一次 OCR 测试的渲染快照（结构同上，含无图错误态）。 */
let lastOcrTestSnapshot = null;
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
  panelCssExamples: $('#panelcss-examples'),
  btnPanelCssExamples: $('#btn-panelcss-examples'),
  btnPvOpen: $('#btn-pv-open'),
  btnPanelCssClear: $('#btn-panelcss-clear'),
  passDialog: $('#pass-dialog'),
  backupDialog: $('#backup-dialog'),
  langMapDialog: $('#lang-map-dialog'),
  langSelect: $('#s-lang'),
  secondLang: $('#s-second-lang'),
  ignoreLangs: $('#s-ignore-langs'),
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
    /* text 透传 fallback 与 params（搜索结果计数等带 $1$ 的文案要用）；
       单参调用时 fallback 仍默认 ''，与旧的 key => T(key, '') 行为逐字一致。 */
    settingsDir = bindSettingsDirectory(panel, (key, fallback = '', params) => T(key, fallback, params), settingHelp, key => {
      if (key === 'translation') ensureLangMapReady();
      if (key === 'panel') renderPanelPreview();
      if (key === 'history') renderHistory();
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
  // 最近一次测试结果快照 + 折叠块展开状态：切语言时用新语言重绘，而不是原样恢复旧语言节点。
  const testSnapshot = lastTestSnapshot;
  const ocrSnapshot = lastOcrTestSnapshot;
  const savedTestFoldOpen = els.testResult
    ? [...els.testResult.querySelectorAll('mdui-collapse.test-fold-collapse')].map(c => isCollapseOpen(c))
    : [];
  const savedOcrFoldOpen = els.ocrTestResult
    ? [...els.ocrTestResult.querySelectorAll('mdui-collapse.test-fold-collapse')].map(c => isCollapseOpen(c))
    : [];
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
    if (testSnapshot && !savedTestHidden) {
      // 有最近一次完整结果且结果区原本可见：用当前语言重绘（不重新发请求）；
      // 重绘若意外失败，回退到保存的旧节点，保证结果区不空白。
      els.testResult.hidden = false;
      renderTestResultSnapshot(testSnapshot, savedTestFoldOpen).catch(() => {
        els.testResult.replaceChildren(...savedTestNodes);
        els.testResult.hidden = savedTestHidden;
      });
    } else {
      els.testResult.replaceChildren(...savedTestNodes);
      els.testResult.hidden = savedTestHidden;
    }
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
      if (ocrSnapshot && !savedOcrHidden) {
        els.ocrTestResult.hidden = false;
        try {
          renderOcrTestSnapshot(ocrSnapshot, savedOcrFoldOpen);
        } catch {
          els.ocrTestResult.replaceChildren(...savedOcrNodes);
          els.ocrTestResult.hidden = savedOcrHidden;
        }
      } else {
        els.ocrTestResult.replaceChildren(...savedOcrNodes);
        els.ocrTestResult.hidden = savedOcrHidden;
      }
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
    '<pre style="padding:24px;color:#b91c1c">' + inline(T('opt_err_boot', '设置页初始化失败：')) + escapeHtml(err && err.message) + '</pre>';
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
  if (i18nApi && i18nApi.applyI18n) i18nApi.applyI18n($('#panel-configs'), { onlyMissing: true });
  bindSettingHelp($('#panel-configs'));
  /* 效果预览要跟设置页自己的页面缩放保持一致（和网页上的真面板同一套补偿）。 */
  pvInitZoom();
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
  if (tab === 'configs' && configListSignature() !== lastConfigListSignature) renderConfigList();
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
const PREVIEW_KEYS = new Set(['fontSize', 'fontBold', 'letterSpacing', 'lineHeight', 'panelWidth', 'panelHeight', 'srcMaxHeight', 'panelMaxHeight', 'panelCss']);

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

/* ============================================================================
 * 真·虚拟滚动窗口（历史记录 / 配置列表共用）
 *
 * 小数据（< VIRTUAL_LIST_THRESHOLD）走原有整表 / 分页 / 增量路径，DOM 完全不变；
 * 大数据时只渲染视口 + 上下缓冲内的行：
 *   - 一个 in-flow 的 .vlist-sizer 撑起完整滚动高度（滚动条高度稳定、滚动位置可还原）；
 *   - 行节点绝对定位到各自累计偏移，离屏行从 DOM 摘除并按 key 缓存复用（DOM 子节点数有界）；
 *   - 滚动 / resize 用 rAF 合并；行高变化（历史展开 / 收起）由 ResizeObserver 重算偏移。
 * 不依赖固定行高：高度按实测缓存，未测到的用 estimateHeight 兜底，挂载后立即校正一次。
 * ==========================================================================*/
const VIRTUAL_LIST_THRESHOLD = 60;
const VIRTUAL_BUFFER_PX = 260;
const VIRTUAL_OVERSCAN_ROWS = 6;
const VIRTUAL_POOL_CAP = 48;
// 头部前插后，锚点在随后多少帧内反复二次校正：新行内 mdui 组件升级 / ResizeObserver
// 会在首帧之后继续修正行高，单次校正会残留十几 px 漂移，需要等高度收敛。
const VIRTUAL_ANCHOR_SETTLE_FRAMES = 4;

function createVirtualList(host, opts) {
  const {
    keyOf, estimateHeight, buildRow, patchRow,
    createFooter, bottomPad = 0, rowGap = 0, onAfterRender
  } = opts;

  let items = [];
  let sizer = null;
  let footer = null;
  let hostRO = null;
  let rafId = 0;
  let resizeRaf = 0;
  let destroyed = false;
  let active = false;
  const attached = new Map();   // key -> 正在 DOM 里的行
  const pool = new Map();       // key -> 已摘除、可按同 key 复用的行
  const rowObservers = new Map();
  const heights = new Map();    // key -> 实测行高（始终是该 key 最新一次高度）
  // 未测量行的统一估计取「已实测行高的中位数」：配置行等高、折叠历史行也等高，中位数能在
  // 首帧 mdui 组件升级 / 展开按钮显隐造成的一次性测量偏差后迅速收敛到真实行高，且少数展开的
  // 高行不会把统一估计带偏。不能只锁首个同步测量值——它可能早于布局收敛（偏小），之后
  // ResizeObserver 只更新已挂载行的 per-key 缓存，未测行仍用陈旧值，滚动时 sizer 总高会
  // 持续单调增长、滚动条高度随之抖动。
  let uniformMeasured = 0;
  function recomputeUniform() {
    if (heights.size === 0) { uniformMeasured = 0; return; }
    const vals = [];
    for (const h of heights.values()) if (h > 0) vals.push(h);
    if (!vals.length) { uniformMeasured = 0; return; }
    vals.sort((a, b) => a - b);
    uniformMeasured = vals[vals.length >> 1];
  }
  let pendingEnsureKey = null;
  let anchorReq = null;         // 头部前插时保持视口锚点
  let scrollTopReq = null;      // 下一次渲染后把滚动条放到指定位置

  function resolveScroller() {
    // 桌面端两个列表自身 overflow-y:auto；窄屏可能是祖先滚动，动态找最近的可滚动祖先。
    let el = host;
    while (el && el !== document.documentElement) {
      const oy = getComputedStyle(el).overflowY;
      if (oy === 'auto' || oy === 'scroll') return el;
      el = el.parentElement;
    }
    return host;
  }

  function isHidden() {
    return !host.isConnected || host.closest('[hidden]') ||
      (host.offsetParent === null && host.getClientRects().length === 0);
  }

  function heightOf(item, index) {
    const k = keyOf(item, index);
    const cached = heights.get(k);
    if (cached) return cached;
    if (uniformMeasured > 0) return uniformMeasured;
    return estimateHeight(item, index) || 60;
  }

  function computeOffsets() {
    const off = new Array(items.length + 1);
    off[0] = 0;
    for (let i = 0; i < items.length; i++) {
      // 行间距（原 grid gap）计入累计偏移，保证绝对定位行与非虚拟布局视觉一致。
      off[i + 1] = off[i] + heightOf(items[i], i) + (i < items.length - 1 ? rowGap : 0);
    }
    return off;
  }

  function viewMetrics(sc) {
    const hostRect = host.getBoundingClientRect();
    const scRect = sc.getBoundingClientRect();
    if (sc === host) {
      return { top: sc.scrollTop, bottom: sc.scrollTop + sc.clientHeight };
    }
    // 祖先滚动：把视口换算成 host 内容坐标
    const top = Math.max(0, scRect.top - hostRect.top);
    return { top, bottom: top + sc.clientHeight };
  }

  function rangeFor(off, top, bottom) {
    const lo = Math.max(0, top - VIRTUAL_BUFFER_PX);
    const hi = bottom + VIRTUAL_BUFFER_PX;
    let start = 0;
    while (start < items.length && off[start + 1] < lo) start++;
    let end = start;
    while (end < items.length && off[end] < hi) end++;
    start = Math.max(0, start - VIRTUAL_OVERSCAN_ROWS);
    end = Math.min(items.length, end + VIRTUAL_OVERSCAN_ROWS);
    return { start, end };
  }

  function observeRow(key, el) {
    if (typeof ResizeObserver !== 'function') return;
    let ro = rowObservers.get(key);
    if (!ro) {
      ro = new ResizeObserver(() => {
        if (destroyed) return;
        const h = el.getBoundingClientRect().height;
        if (h > 0 && Math.abs((heights.get(key) || 0) - h) > 0.5) {
          heights.set(key, h);
          recomputeUniform();
          scheduleRender();
        }
      });
      rowObservers.set(key, ro);
    }
    ro.observe(el);
  }

  function unobserveRow(key) {
    const ro = rowObservers.get(key);
    if (ro) { ro.disconnect(); rowObservers.delete(key); }
  }

  function detach(key, el) {
    // 焦点在该行内时保留节点，避免滚动回收把键盘焦点弄丢
    if (el.contains(document.activeElement)) return false;
    unobserveRow(key);
    el.remove();
    attached.delete(key);
    if (pool.size >= VIRTUAL_POOL_CAP) {
      const oldest = pool.keys().next().value;
      pool.get(oldest)?.remove();
      pool.delete(oldest);
    }
    pool.set(key, el);
    return true;
  }

  function render() {
    if (destroyed || !active || isHidden()) return;
    const sc = resolveScroller();
    const off = computeOffsets();
    const total = off[items.length] + bottomPad;

    if (!sizer) {
      sizer = document.createElement('div');
      sizer.className = 'vlist-sizer';
    }
    sizer.style.height = `${total}px`;
    host.prepend(sizer);

    const { top, bottom } = viewMetrics(sc);
    const { start, end } = rangeFor(off, top, bottom);

    const wanted = new Set();
    const order = [];
    for (let i = start; i < end; i++) {
      const item = items[i];
      const key = keyOf(item, i);
      wanted.add(key);
      order.push({ i, item, key });
    }

    // 摘除离屏行（含焦点的行保留）
    for (const [key, el] of [...attached]) {
      if (!wanted.has(key)) detach(key, el);
    }

    // 挂载 / 复用 / 同步窗口内行，并定位到累计偏移。
    // 用「游标」只在节点位置不对时才移动：已按数据顺序就位的行跳过 insertBefore。
    // 对已在同一父节点下的节点反复 insertBefore 会触发 disconnected/connected，行内
    // mdui-tooltip 的 ResizeObserver 句柄在同一次渲染里可能被二次 unobserve（重连的
    // 异步 setup 尚未执行），触发 mdui 内部 coArr 异常，也造成不必要的组件拆建抖动。
    let cursor = sizer;
    for (const { i, item, key } of order) {
      let el = attached.get(key);
      if (!el) {
        el = pool.get(key);
        if (el) pool.delete(key);
        else el = buildRow(item, i);
        el.dataset.vkey = key;
        attached.set(key, el);
        observeRow(key, el);
      }
      // 先 patch（可能返回全新替换节点），再做定位移动：避免「先移动旧节点、同任务内又移除」
      // 让行内 mdui-tooltip 在重连 setup 微任务执行前被二次 unobserve（coArr 异常）。
      const replacement = patchRow ? patchRow(el, item, i) : null;
      if (replacement && replacement !== el) {
        unobserveRow(key);
        replacement.dataset.vkey = key;
        attached.set(key, replacement);
        observeRow(key, replacement);
        if (el.parentNode) el.replaceWith(replacement);
        el = replacement;
      }
      if (el.previousElementSibling !== cursor) {
        cursor.insertAdjacentElement('afterend', el);
      }
      cursor = el;
      el.style.top = `${off[i]}px`;
      el.style.left = '0';
      el.style.right = '0';
      const measured = el.getBoundingClientRect().height;
      if (measured > 0) heights.set(key, measured);
    }
    // 本窗口行已同步实测：用中位数刷新统一估计，供 off2 与后续未测行使用。
    recomputeUniform();

    // 实测高度校正后再算一次偏移，回写 sizer 与行位置（一次收敛，避免滚动条抖动）
    const off2 = computeOffsets();
    const total2 = off2[items.length] + bottomPad;
    if (Math.abs(total2 - total) > 0.5) {
      sizer.style.height = `${total2}px`;
      for (const { i, key } of order) {
        const el = attached.get(key);
        if (el) el.style.top = `${off2[i]}px`;
      }
    }

    // footer（「显示更多」）始终在最后；已在末尾就不移动，避免无谓的断开/重连。
    if (footer && footer.nextElementSibling) host.appendChild(footer);

    // 待保证可见的行（新建配置 / 移动后）：把它滚进视口
    if (pendingEnsureKey) {
      const idx = items.findIndex((it, i) => keyOf(it, i) === pendingEnsureKey);
      if (idx >= 0) {
        const target = off2[idx];
        const h = heights.get(pendingEnsureKey) || estimateHeight(items[idx], idx) || 60;
        const scRect = sc.getBoundingClientRect();
        const hostRect = host.getBoundingClientRect();
        const viewTop = sc === host ? sc.scrollTop : Math.max(0, scRect.top - hostRect.top);
        const viewBottom = viewTop + sc.clientHeight;
        if (target < viewTop + 4 || target + h > viewBottom - 4) {
          const want = Math.max(0, target - 8);
          if (sc === host) sc.scrollTop = want;
          else sc.scrollTop = Math.max(0, sc.scrollTop + (want - viewTop));
        }
      }
      pendingEnsureKey = null;
    }

    // 头部前插锚点：渲染后让锚点行保持在渲染前的视口位置（抵消插入高度）。
    // 新插入行内的 mdui 组件升级 / ResizeObserver 会在随后几帧继续修正行高，单次校正会
    // 残留漂移；因此在 VIRTUAL_ANCHOR_SETTLE_FRAMES 帧内反复二次校正，直到高度收敛。
    if (anchorReq) {
      const el = attached.get(anchorReq.key);
      if (el) {
        const sc2 = resolveScroller();
        const scRect2 = sc2.getBoundingClientRect();
        const nowTop = el.getBoundingClientRect().top - scRect2.top;
        sc2.scrollTop += nowTop - anchorReq.viewportTop;
        anchorReq.frames = (anchorReq.frames || 0) + 1;
        if (anchorReq.frames < VIRTUAL_ANCHOR_SETTLE_FRAMES) scheduleRender();
        else anchorReq = null;
      } else {
        anchorReq = null;
      }
    }
    if (scrollTopReq != null) {
      const sc3 = resolveScroller();
      sc3.scrollTop = scrollTopReq;
      scrollTopReq = null;
    }

    if (onAfterRender) onAfterRender();
  }

  function captureAnchor() {
    const sc = resolveScroller();
    const scRect = sc.getBoundingClientRect();
    for (const [key, el] of attached) {
      const r = el.getBoundingClientRect();
      if (r.bottom >= scRect.top && r.top <= scRect.bottom) {
        anchorReq = { key, viewportTop: r.top - scRect.top, frames: 0 };
        return;
      }
    }
    anchorReq = null;
  }

  function scheduleRender() {
    if (rafId) return;
    rafId = requestAnimationFrame(() => { rafId = 0; render(); });
  }

  function onScroll(e) {
    const t = e.target;
    // 只关心 host 自身 / 其内部 / 其滚动祖先的滚动，忽略页面上其它滚动容器
    if (t && t !== host && !host.contains(t) && !t.contains(host)) return;
    scheduleRender();
  }
  function onResize() {
    if (resizeRaf) return;
    resizeRaf = requestAnimationFrame(() => { resizeRaf = 0; render(); });
  }

  function activate() {
    if (active) return;
    active = true;
    host.classList.add('is-virtual');
    if (createFooter && !footer) {
      footer = createFooter();
      host.appendChild(footer);
    }
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', onResize, true);
    if (typeof ResizeObserver === 'function') {
      hostRO = new ResizeObserver(() => scheduleRender());
      hostRO.observe(host);
    }
    render();
  }

  function deactivate() {
    if (!active) return;
    active = false;
    if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
    if (resizeRaf) { cancelAnimationFrame(resizeRaf); resizeRaf = 0; }
    window.removeEventListener('scroll', onScroll, true);
    window.removeEventListener('resize', onResize, true);
    if (hostRO) { hostRO.disconnect(); hostRO = null; }
    for (const key of [...rowObservers.keys()]) unobserveRow(key);
    for (const el of attached.values()) el.remove();
    for (const el of pool.values()) el.remove();
    attached.clear();
    pool.clear();
    heights.clear();
    if (sizer) { sizer.remove(); sizer = null; }
    if (footer) { footer.remove(); footer = null; }
    host.classList.remove('is-virtual');
    items = [];
  }

  return {
    activate,
    deactivate,
    render: scheduleRender,
    renderNow(opts) {
      if (opts && opts.scrollTop != null) scrollTopReq = opts.scrollTop;
      render();
    },
    captureAnchor,
    setItems(next) {
      items = Array.isArray(next) ? next : [];
      // 丢弃已不在数据里的行高缓存（删除 / 过滤 / 前缀收缩），避免旧高度污染中位数估计。
      if (heights.size) {
        const live = new Set();
        for (let i = 0; i < items.length; i++) live.add(keyOf(items[i], i));
        for (const k of [...heights.keys()]) if (!live.has(k)) heights.delete(k);
        recomputeUniform();
      }
    },
    get active() { return active; },
    get footer() { return footer; },
    ensureKeyVisible(key) { pendingEnsureKey = key; scheduleRender(); }
  };
}

let lastConfigListSignature = '';
/** 上次全量渲染时的结构指纹（界面语言 + 对比开关）。变化时即使 id 顺序相同也走全量，
 *  保证行内闭包（对比回调 / 本地化标签）与新建行一致。 */
let lastConfigListStructKey = '';
/** 超长配置列表的分页窗口：首屏 CONFIG_PAGE_SIZE 条 + 「显示更多」。
 *  未超过阈值时窗口 = 全部，DOM 与旧版完全一致。 */
const CONFIG_PAGE_SIZE = 50;
let configVisibleCount = CONFIG_PAGE_SIZE;
/** 配置列表的虚拟滚动控制器（仅大列表启用）；configVirtualEnsureKey 是新建 / 移动后要滚入视口的行。 */
let configVList = null;
let configVirtualEnsureKey = null;
/** 控制器只创建一次，行构造 / patch 闭包读这份每次渲染刷新的上下文，避免捕获过期的 total / 对比开关。 */
let configVirtualCtx = { total: 0, compareEnabled: false };

function configListStructKey(compareEnabled) {
  return [window.RTI18n?.currentPack?.()?.lang || '', compareEnabled ? '1' : '0'].join('\u0001');
}

function configListSignature() {
  const compareEnabled = clampSlots(state.settings.panelSlots) > 1;
  const validIds = new Set(state.configs.map((c) => c.id));
  const compare = compareEnabled ? new Set(slotConfigIds().filter((id) => validIds.has(id))) : new Set();
  const rows = state.configs.map((cfg) => [
    cfg.id,
    cfg.name || '',
    cfg.adapter ? adapterLabel(cfg.adapter) : summarizeUrl(cfg.request, T('opt_empty', '空')),
    cfg.id === editingId,
    compare.has(cfg.id)
  ].join('\u0001')).join('\u0002');
  return [window.RTI18n?.currentPack?.()?.lang || '', compareEnabled, compare.size, rows].join('\u0003');
}

/** 构造一条配置行（全量重建与增量追加共用，保证两处参数一致）。 */
function createConfigRow(d, total, compareEnabled) {
  return sortableRow({
    id: d.cfg.id,
    name: d.name,
    sub: d.sub,
    active: d.active,
    inCompare: d.inCompare,
    index: d.idx,
    total,
    listEl: els.cfgList,
    onSelect: () => selectConfig(d.cfg.id),
    onMove: moveConfig,
    onAddToCompare: compareEnabled ? toggleSlotConfig : null,
    onRemoveFromCompare: compareEnabled ? (cid) => toggleSlotConfig(cid, { force: false }) : null
  });
}

/** 对比徽标增删：结构与 sortableRow 新建时一致（mdui-tooltip.cfg-compare-tip 包 .cfg-compare-badge）。 */
function syncConfigCompareBadge(item, inCompare) {
  const nameEl = item?.querySelector('.name');
  if (!nameEl) return;
  const tip = nameEl.querySelector('.cfg-compare-tip');
  if (inCompare) {
    if (tip) return;
    const compareLabel = T('opt_compare_badge', '在面板中显示结果');
    const removeHint = T('opt_compare_remove_hint', '右键此条目可移出');
    const badge = document.createElement('span');
    badge.className = 'cfg-compare-badge';
    badge.setAttribute('role', 'img');
    badge.setAttribute('aria-label', compareLabel);
    badge.innerHTML = uiIcon('compare');
    const newTip = tooltipFor(badge, `${compareLabel} | ${removeHint}`);
    newTip.classList.add('cfg-compare-tip');
    newTip.placement = 'top';
    nameEl.append(newTip);
  } else if (tip) {
    tip.remove();
  }
}

/** 就地 patch 一行：名称 / 摘要 / 选中 / 对比态 / 序号 / 按钮禁用态。
 *  节点本身不重建，行上的事件监听与焦点都保留。 */
function patchConfigRow(row, d, total) {
  const { idx, name, sub, active, inCompare } = d;
  // 同步实时全局下标，供复用行内移动按钮的点击闭包读取（虚拟滚动下节点不重建）。
  row._rowIndex = idx;
  // 名称 / 摘要 / 手柄与移动按钮的 aria-label 复用既有修补逻辑。
  patchSortableRow(els.cfgList, d.cfg.id, name, sub);

  row.classList.toggle('current', active);
  row.classList.toggle('in-compare', inCompare);
  const item = row.querySelector('.cfg-item');
  if (item) {
    item.classList.toggle('is-active', active);
    item.classList.toggle('in-compare', inCompare);
    if (item.active !== active) item.active = active;
    const pressed = String(active);
    if (item.getAttribute('aria-pressed') !== pressed) item.setAttribute('aria-pressed', pressed);
    syncConfigCompareBadge(item, inCompare);
  }

  const orderEl = row.querySelector('.order');
  if (orderEl) {
    const next = String(idx + 1).padStart(2, '0');
    if (orderEl.textContent !== next) orderEl.textContent = next;
  }
  const grip = row.querySelector('.cfg-grip');
  if (grip && grip.disabled !== (total < 2)) grip.disabled = total < 2;
  for (const button of row.querySelectorAll('.cfg-mv-btn')) {
    const delta = Number(button.dataset.mv);
    const disabled = delta < 0 ? idx === 0 : idx === total - 1;
    if (button.disabled !== disabled) button.disabled = disabled;
  }
  // 行内事件闭包读这个实时状态（sortableRow 的 activate / 右键取消），
  // 不更新它的话，就地 patch 后左键 / 右键仍按创建时的对比态走。
  if (row._rowState) row._rowState.inCompare = inCompare;
}

/** 同步「显示更多」按钮（data-act 委托；它不是 .cfg-row，不影响既有行选择器测试）。 */
function syncConfigLoadMoreButton(remaining) {
  let btn = els.cfgList.querySelector(':scope > [data-act="cfg-load-more"]');
  if (remaining > 0) {
    if (!btn) {
      btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'cfg-load-more';
      btn.dataset.act = 'cfg-load-more';
      els.cfgList.appendChild(btn);
    }
    // 复用历史列表的「显示更多（剩余 N 条）」文案，避免新增 i18n key（本任务不改语言包）。
    btn.textContent = T('opt_hist_load_more', '显示更多（剩余 $1$ 条）', [String(remaining)]);
  } else if (btn) {
    btn.remove();
  }
}

/** 增量修补：现有行是 visible 前缀、id 顺序一致且结构指纹未变时，就地 patch 已有行，
 *  窗口扩大时追加新行。返回 true 表示已处理；false 表示调用方需要全量重建。 */
function tryPatchConfigList(visible, { total, compareEnabled }) {
  if (lastConfigListStructKey !== configListStructKey(compareEnabled)) return false;
  const rows = [...els.cfgList.querySelectorAll(':scope > .cfg-row')];
  const moreBtn = els.cfgList.querySelector(':scope > [data-act="cfg-load-more"]');
  // 列表里只允许 .cfg-row 与可选的「显示更多」按钮，出现别的节点就回退全量。
  if (els.cfgList.children.length !== rows.length + (moreBtn ? 1 : 0)) return false;
  if (rows.length > visible.length) return false;
  for (let i = 0; i < rows.length; i++) {
    if (rows[i].dataset.id !== visible[i].cfg.id) return false;
  }
  for (let i = 0; i < rows.length; i++) patchConfigRow(rows[i], visible[i], total);
  // 窗口扩大（点「显示更多」/ 选中项在窗口外自动扩窗）时追加新行，插在按钮之前。
  if (rows.length < visible.length) {
    const frag = document.createDocumentFragment();
    for (const d of visible.slice(rows.length)) frag.appendChild(createConfigRow(d, total, compareEnabled));
    // insertAdjacentElement 只收 Element，DocumentFragment 要用 insertBefore。
    if (moreBtn) moreBtn.parentNode.insertBefore(frag, moreBtn);
    else els.cfgList.appendChild(frag);
  }
  return true;
}

function renderConfigList() {
  lastConfigListSignature = configListSignature();
  const total = state.configs.length;
  $('#cfg-count').textContent = total;
  syncSlotsHint();
  const compareEnabled = clampSlots(state.settings.panelSlots) > 1;
  const validIds = new Set(state.configs.map((c) => c.id));
  const compareSet = new Set(compareEnabled ? slotConfigIds().filter((id) => validIds.has(id)) : []);

  const allDescs = state.configs.map((cfg, idx) => ({
    cfg,
    idx,
    name: cfg.name || '',
    sub: cfg.adapter ? adapterLabel(cfg.adapter) : summarizeUrl(cfg.request, T('opt_empty', '空')),
    active: cfg.id === editingId,
    inCompare: compareSet.has(cfg.id)
  }));

  // 大列表走真虚拟滚动（sizer + 绝对定位 + 节点回收）；小数据保持下面的原路径，DOM 完全不变。
  if (allDescs.length >= VIRTUAL_LIST_THRESHOLD) {
    renderConfigListVirtual(allDescs, { total, compareEnabled, compareSet });
    return;
  }
  if (configVList) { configVList.deactivate(); configVList = null; }

  // 分页窗口：未超阈值时窗口 = 全部（DOM 与旧版完全一致）；超阈值时首屏 50 条，
  // 当前编辑选中的配置若在窗口外则自动扩窗，保证它在 DOM 里。
  let windowSize = allDescs.length;
  if (allDescs.length > CONFIG_PAGE_SIZE) {
    const activeIdx = allDescs.findIndex((d) => d.active);
    const minWindow = activeIdx >= 0 ? Math.max(CONFIG_PAGE_SIZE, activeIdx + 1) : CONFIG_PAGE_SIZE;
    windowSize = Math.min(allDescs.length, Math.max(configVisibleCount, minWindow));
  }
  configVisibleCount = windowSize;
  const visible = allDescs.slice(0, windowSize);
  const remaining = allDescs.length - windowSize;

  if (tryPatchConfigList(visible, { total, compareEnabled })) {
    syncConfigLoadMoreButton(remaining);
    renderConfigCompareFooter(compareSet.size);
    return;
  }

  // 全量重建（首次渲染 / 顺序变化 / 增删 / 语言或对比开关变化）。
  els.cfgList.innerHTML = '';
  for (const d of visible) els.cfgList.appendChild(createConfigRow(d, total, compareEnabled));
  syncConfigLoadMoreButton(remaining);
  lastConfigListStructKey = configListStructKey(compareEnabled);
  renderConfigCompareFooter(compareSet.size);
}

/** 配置列表虚拟滚动：在「已加载前缀」(configVisibleCount) 内再做视口窗口回收。
 *  行节点仍由 createConfigRow / patchConfigRow 构造与同步，移动按钮、对比、选中、拖拽闭包都不变。 */
function renderConfigListVirtual(allDescs, { total, compareEnabled, compareSet }) {
  configVirtualCtx = { total, compareEnabled };
  const activeIdx = allDescs.findIndex((d) => d.active);
  const minLoaded = activeIdx >= 0 ? Math.max(CONFIG_PAGE_SIZE, activeIdx + 1) : CONFIG_PAGE_SIZE;
  const loadedCount = Math.min(total, Math.max(configVisibleCount, minLoaded));
  configVisibleCount = loadedCount;
  const loaded = allDescs.slice(0, loadedCount);
  const remaining = total - loadedCount;

  if (!configVList) {
    // 从非虚拟路径（<60）首次跨入虚拟时，清掉旧的全量 / 增量行，避免孤儿节点与
    // 虚拟行叠加（控制器只回收它自己创建的节点）。
    els.cfgList.innerHTML = '';
    configVList = createVirtualList(els.cfgList, {
      keyOf: (d) => d.cfg.id,
      estimateHeight: () => 58,
      buildRow: (d) => createConfigRow(d, configVirtualCtx.total, configVirtualCtx.compareEnabled),
      patchRow: (el, d) => patchConfigRow(el, d, configVirtualCtx.total),
      createFooter: () => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'cfg-load-more';
        b.dataset.act = 'cfg-load-more';
        return b;
      },
      bottomPad: 8,
      rowGap: 6
    });
    configVList.activate();
  }
  const v = configVList;
  v.setItems(loaded);
  const footer = v.footer;
  if (footer) {
    if (remaining > 0) {
      footer.hidden = false;
      footer.textContent = T('opt_hist_load_more', '显示更多（剩余 $1$ 条）', [String(remaining)]);
    } else {
      footer.hidden = true;
    }
  }
  if (configVirtualEnsureKey) {
    v.ensureKeyVisible(configVirtualEnsureKey);
    configVirtualEnsureKey = null;
  }
  v.renderNow();
  lastConfigListStructKey = configListStructKey(compareEnabled);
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
  /** 行的实时状态：增量 patch 会就地更新它，行内事件闭包读这里而不是创建时的参数，
   *  这样不重建节点也能让「左键加入对比 / 右键移出对比」按最新对比态走。 */
  row._rowState = { id, inCompare: Boolean(inCompare), active: Boolean(active) };
  // 实时全局下标：虚拟滚动复用节点、移动后只 patch 不重建，移动按钮闭包里的 index 会过期，
  // 点击时改读这个由 patchConfigRow 维护的最新值（非虚拟列表不更新它时回退闭包 index）。
  row._rowIndex = index;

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
    // 读行上的实时状态：增量 patch 后节点不重建，闭包创建时的 inCompare 会过期。
    const liveInCompare = row._rowState ? row._rowState.inCompare : inCompare;
    if (!liveInCompare && typeof onAddToCompare === 'function') {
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
      const liveInCompare = row._rowState ? row._rowState.inCompare : inCompare;
      if (!liveInCompare) return;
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
    moveButton({ row, listEl, id, name, index, delta: -1, total, onMove }),
    moveButton({ row, listEl, id, name, index, delta: 1, total, onMove })
  );

  row.append(rowRipple, tooltipFor(grip, orderLabel), btn, mv);
  return row;
}

/** 上移 / 下移按钮。头尾各禁用一边，省得点了没反应还不知道为什么 */
function moveButton({ row, listEl, id, name, index, delta, total, onMove }) {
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
    // 虚拟复用行的闭包 index 可能已过期：优先用 patchConfigRow 维护的实时下标。
    const liveIndex = row && Number.isInteger(row._rowIndex) ? row._rowIndex : index;
    onMove(id, liveIndex + delta);
    // 按行 id 找回移动后的行：分页窗口里 listEl.children 还混着「显示更多」按钮，
    // 不能再用 children[index + delta] 下标；未分页时两种找法等价。
    const moved = listEl.querySelector(`.cfg-row[data-id="${id}"]`);
    const same = moved?.querySelector(`[data-mv="${delta}"]:not([disabled])`);
    const alternate = moved?.querySelector('.cfg-mv-btn:not([disabled])');
    (narrowOptions.matches ? moved?.querySelector('.cfg-grip') : same || alternate) &&
      focusWhenReady(narrowOptions.matches ? moved?.querySelector('.cfg-grip') : same || alternate, {preventScroll: true});
  });
  return tooltipFor(b, label);
}

/** 只更新排序列表里某一行的名字 / 描述 / 无障碍标签，避免输入时整表重建。 */
function patchSortableRow(listEl, id, name, sub) {
  if (!listEl) return false;
  const row = [...listEl.children].find((el) => el.dataset.id === String(id));
  if (!row) return false;
  const shown = name || T('opt_unnamed', '未命名');
  const nameEl = row.querySelector('.cfg-name-text');
  if (nameEl && nameEl.textContent !== shown) nameEl.textContent = shown;
  if (sub !== undefined) {
    const subEl = row.querySelector('.sub');
    if (subEl && subEl.textContent !== sub) subEl.textContent = sub;
  }
  const grip = row.querySelector('.cfg-grip');
  if (grip) {
    const orderLabel = T('opt_ui_order', '拖动或点按排序');
    const next = orderLabel + ' | ' + shown;
    if (grip.getAttribute('aria-label') !== next) grip.setAttribute('aria-label', next);
  }
  for (const button of row.querySelectorAll('.cfg-mv-btn')) {
    const label = Number(button.dataset.mv) < 0
      ? T('opt_move_up_word', '上移')
      : T('opt_move_down_word', '下移');
    const next = `${label} ${shown}`;
    if (button.getAttribute('aria-label') !== next) button.setAttribute('aria-label', next);
  }
  return true;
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
  /* 「基础配置 / 高级配置」是二选一的模式切换，不是可勾可取消的复选框：
     MDUI 的 selects="single" 分组再点一次当前选中项会把 selectedKeys 清空（高亮全灭）。
     在捕获阶段把这次点击直接拦掉，当前项保持高亮，内容也不动。 */
  container.addEventListener('click', (e) => {
    const item = e.target.closest?.('mdui-segmented-button');
    if (!item || !item.closest('.request-modes')) return;
    if (!item.selected) return;
    e.preventDefault();
    e.stopPropagation();
  }, true);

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
  // 分页窗口下把被移动的行纳入窗口，保证移动后的焦点归还能在 DOM 里找到它。
  const movedIdx = next.findIndex((c) => c.id === id);
  if (movedIdx >= 0) {
    configVisibleCount = Math.max(configVisibleCount, movedIdx + 1);
    // 虚拟滚动下把移动后的行滚进视口（非虚拟路径会忽略这个标记）。
    configVirtualEnsureKey = id;
  }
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
const sortDragEndTasks = new Set();
const sortDragCancelTasks = new Set();
let sortDragWindowBound = false;
function bindSortDragWindow() {
  if (sortDragWindowBound) return;
  sortDragWindowBound = true;
  window.addEventListener('pointerup', (e) => { for (const fn of sortDragEndTasks) fn(e); });
  window.addEventListener('pointercancel', (e) => { for (const fn of sortDragCancelTasks) fn(e); });
}

function bindSortDrag(listEl, applyMove, opts = {}) {
  const ITEM = opts.itemSel || '.cfg-row';
  const GRIP = opts.gripSel || '.cfg-grip';
  const isGrid = !!opts.grid;
  let drag = null; // { id, pointerId, y0, y, x, moved }
  let moveFrame = 0;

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
    // 合并到下一帧：pointermove 仍可高频到达，但命中计算与 bbox 读取每帧最多一次。
    if (moveFrame) return;
    moveFrame = requestAnimationFrame(() => {
      moveFrame = 0;
      if (!drag) return;
      const y = drag.y;
      const x = drag.x;
      const navTop = $('.bottom-nav')?.getBoundingClientRect().top ?? innerHeight;
      if (y < 26) window.scrollBy(0, -12);
      else if (y > navTop - 26 && y < navTop) window.scrollBy(0, 12);
      const spot = spotAt(x, y);
      clearMarks();
      if (!spot) return;
      spot.row.classList.add(spot.after ? 'drop-after' : 'drop-before');
      const self = listEl.querySelector(`[data-id="${drag.id}"]`);
      if (self) self.classList.add('dragging');
    });
  });

  const finish = () => {
    if (moveFrame) { cancelAnimationFrame(moveFrame); moveFrame = 0; }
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
    // 虚拟窗口下 DOM 里只有可见行；若调用方提供全量 id 顺序，用它算全局落点下标，
    // 否则沿用 DOM 行顺序（非虚拟列表 / OCR / 变量等其它列表行为不变）。
    const ids = opts.getAllIds
      ? opts.getAllIds()
      : [...listEl.querySelectorAll(ITEM)].map((r) => r.dataset.id);
    const to = dropIndex(ids, d.id, spot.row.dataset.id, spot.after);
    if (to < 0) return;
    applyMove(d.id, to);
  };

  listEl.addEventListener('pointerup', finish);
  const abort = () => {
    if (moveFrame) { cancelAnimationFrame(moveFrame); moveFrame = 0; }
    if (!drag) return;
    drag = null;
    listEl.classList.remove('is-dragging');
    clearMarks();
  };
  listEl.addEventListener('pointercancel', abort);
  // 指针拖到列表外面才松手时也要收尾 —— 万一 setPointerCapture 没成功，
  // 事件就落不到 listEl 上了。所有列表共用两条 window 监听，避免每绑定一次列表就多挂 4 个。
  sortDragEndTasks.add(finish);
  sortDragCancelTasks.add(abort);
  bindSortDragWindow();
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

function selectConfig(id, { makeActive = true } = {}) {
  const listScroll = window.scrollY;
  flushEditor();
  editingId = id;
  if (makeActive) state.activeConfigId = id;
  refreshConfigViews(makeActive);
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
  // 「配置」栏和 OCR 栏那份「图片配置」共用同一套拖动 —— 逻辑一样，只是挪动落到哪不同。
  // 配置列表虚拟滚动时 DOM 仅含可见行，getAllIds 提供全量顺序以计算正确的全局落点下标。
  bindSortDrag(els.cfgList, moveConfig, { getAllIds: () => state.configs.map((c) => c.id) });
  bindSortDrag(els.imgcfgList, moveImageConfig);

  // 超长配置列表的「显示更多」：事件委托，按钮不是 .cfg-row，不影响既有行选择器测试。
  els.cfgList.addEventListener('click', (e) => {
    const more = e.target.closest('[data-act="cfg-load-more"]');
    if (!more) return;
    configVisibleCount = Math.min(state.configs.length, configVisibleCount + CONFIG_PAGE_SIZE);
    renderConfigList();
  });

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
    // 虚拟滚动下新建的末尾配置要自动滚进视口并选中（非虚拟路径忽略此标记）。
    configVirtualEnsureKey = cfg.id;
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
    // 名字改了要同步左栏（只改动这一行，不整表重建，避免输入时丢焦点/强制布局）
    const cur = currentConfig();
    if (cur && !patchSortableRow(els.cfgList, cur.id, cur.name)) renderConfigList();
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
  els.testText.addEventListener('input', updatePreview);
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
    if (e.key === 'Tab') {
      /* Shift+Tab 放行，保证键盘用户能离开编辑框；Tab 仍保留缩进。 */
      if (e.shiftKey) return;
      e.preventDefault();
      insertAtCursor(el, '  ');
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'm') {
      e.preventDefault();
      el.blur();
      return;
    }
    if (e.key === 'Escape' && !e.isComposing) {
      e.preventDefault();
      el.blur();
    }
  });
}

/* ---- 预览 ---- */

let previewTimer = null;
let previewSeq = 0;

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
  const seq = ++previewSeq;
  previewTimer = setTimeout(async () => {
    // 预览必须和点「测试」那一瞬间真正发出去的一致：同样的测试原文、同样的上下文、
    // 同样的第二语言判断。测试原文没填时测试默认发 Hello, world!，这里也用同一段。
    const typedText = els.testText ? els.testText.value.trim() : '';
    const sampleText = typedText || 'Hello, world!';
    const testCtx = { url: location.href, title: T('opt_test_page', 'RequestTranslate 测试') };
    let effectiveTarget = state.settings.targetLang || '';
    const detect = globalThis.RTLangDetect;
    const secondLang = String(state.settings.secondLang || '').trim().toUpperCase();
    if (detect && secondLang && secondLang !== 'OFF') {
      try {
        effectiveTarget = detect.resolveTargetLang(
          state.settings.targetLang, state.settings.secondLang, await detect.detectLang(sampleText)
        );
      } catch (_) { /* 检测失败按主目标语言预览 */ }
    }
    if (seq !== previewSeq) return;

    const nodes = [...els.blocks.querySelectorAll('.req-block')];
    if (!nodes.length) {
      els.preview.textContent = T('opt_t_noreq', '(没有请求)');
      return;
    }

    // 两套 vars：文字那次和图片那次的占位符值不一样（{{image}} 只在那一次有值）
    let vars;
    let ivars;
    try {
      vars = buildVars(state, sampleText, testCtx, effectiveTarget);
      ivars = buildVars(state, '', {
        url: location.href,
        title: T('opt_sample_page', '示例页面'),
        image: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg=='
      });
    } catch {
      vars = { text: sampleText };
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
  btn.setAttribute('aria-busy', 'true');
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
    const detect = globalThis.RTLangDetect;
    const ctx = { url: location.href, title: T('opt_test_page', 'RequestTranslate 测试') };
    let effectiveTarget = state.settings.targetLang || '';
    const secondLang = String(state.settings.secondLang || '').trim().toUpperCase();
    if (detect && secondLang && secondLang !== 'OFF') {
      try {
        effectiveTarget = detect.resolveTargetLang(
          state.settings.targetLang, state.settings.secondLang, await detect.detectLang(text)
        );
      } catch (_) {}
    }
    vars = buildVars(state, text, ctx, effectiveTarget);
  } catch {
    vars = { text };
  }

  /* 先把整条链要发什么排出来：每条请求自己的模板 / 管模型的变量 / 候选列表。
     **在循环外一次算好**，这样徽章里的「一共几次」和实际发出去的次数是同一份数。 */
  const plan = chain.map((item) => {
    return { item, ...planRequestAttempts(item, vars, {}) };
  });
  const total = plan.reduce((n, p) => n + p.attempts.length, 0);
  const rotating = total > plan.length;

  els.testResult.hidden = false;
  els.testResult.innerHTML = '';
  // 新一轮测试开始：旧快照作废，跑完后再存新的（语言切换若发生在请求途中，走旧节点恢复）。
  lastTestSnapshot = null;
  const testSnapshot = { chainLength: chain.length, total, rotating, got: false, success: null, items: [] };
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
      const itemOpts = {
        model: attempts.length > 1 ? model : '',
        fallbackNumber: cfg.fallbacks.findIndex(fallback => fallback.id === item.id) + 1,
        displayError: displayResult.error
      };
      els.testResult.insertAdjacentHTML(
        'beforeend',
        testItemHtml(item, result, itemOpts)
      );
      // 存重绘所需的最小数据：原始结果 + 当时的本地化错误 + 渲染参数（不存请求 / 不重发）。
      testSnapshot.items.push({ item, result, displayError: displayResult.error, ...itemOpts });

      if (result && result.text) {
        /* 和面板上一样：拿到译文就收工，后面压根不会发 —— 明说「第几条成的、后面多少没跑」，
           别让人以为漏跑了（也别让人以为上面那条「共 N 条」是「发了 N 条」）。 */
        got = true;
        const left = total - sent;
        const multiModel = attempts.length > 1;
        const at = multiModel
          ? localizedTextHtml('opt_attempt_n_m', '第 $1$ 条第 $2$ 个 model 拿到译文', [i + 1, j + 1])
          : localizedTextHtml('opt_attempt_n', '第 $1$ 条拿到译文', [i + 1]);
        const tail = left ? localizedTextHtml(rotating ? 'opt_left_rotating' : 'opt_left_queued', '', [left]) : '';
        head.insertAdjacentHTML('beforeend', `<span class="badge ok">${at}${tail}</span>`);
        testSnapshot.got = true;
        testSnapshot.success = { i, j, multiModel, left };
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
  // 完整跑完才存快照；中途异常 / early return 时保持 null，语言切换走旧节点恢复。
  lastTestSnapshot = testSnapshot;

  } finally {
    /* 任何 early return 都要把按钮还回去，否则「发送中…」永久卡住 */
    btn.disabled = false;
    btn.removeAttribute('aria-busy');
    setTestCaption('#btn-test-label', 'opt_send');
  }
}

/**
 * 用最近一次 runTest 的快照按**当前语言**重绘配置测试结果区（不重新发请求 / 消息）。
 * 结构与 runTest 收尾时的 DOM 完全一致：头部徽章 + 每块 testItemHtml + 成功 / 失败状态行。
 * 错误文案用 localizeResult 按当前 T 重新本地化（纯数据变换，无网络）。
 * foldOpen 是重绘前各错误折叠块的展开状态，按序恢复，避免切语言后用户展开的错误块被收起。
 */
async function renderTestResultSnapshot(snap, foldOpen = []) {
  const box = els.testResult;
  if (!box || !snap) return;
  const head = document.createElement('div');
  head.className = 'result-head test-head';
  head.innerHTML =
    `<i class="spin" aria-hidden="true"></i><span class="badge">${localizedTextHtml('opt_chain', '链上共 $1$ 条请求', [snap.chainLength])}</span>` +
    (snap.rotating ? `<span class="badge">${localizedTextHtml('opt_tryall', 'model 逐个试，最多发 $1$ 次', [snap.total])}</span>` : '');
  box.replaceChildren(head);

  for (const rec of snap.items) {
    const displayResult = await localizeResult({ ...rec.result }, T);
    box.insertAdjacentHTML(
      'beforeend',
      testItemHtml(rec.item, rec.result, {
        model: rec.model,
        fallbackNumber: rec.fallbackNumber,
        displayError: displayResult.error
      })
    );
  }

  head.querySelector('.spin')?.remove();
  if (snap.got && snap.success) {
    const { i, j, multiModel, left } = snap.success;
    const at = multiModel
      ? localizedTextHtml('opt_attempt_n_m', '第 $1$ 条第 $2$ 个 model 拿到译文', [i + 1, j + 1])
      : localizedTextHtml('opt_attempt_n', '第 $1$ 条拿到译文', [i + 1]);
    const tail = left ? localizedTextHtml(snap.rotating ? 'opt_left_rotating' : 'opt_left_queued', '', [left]) : '';
    head.insertAdjacentHTML('beforeend', `<span class="badge ok">${at}${tail}</span>`);
  } else {
    head.insertAdjacentHTML(
      'beforeend',
      `<span class="badge err">${snap.rotating
        ? localizedTextHtml('opt_test_fail_n', '$1$ 次都没拿到译文', [snap.total])
        : localizedTextHtml('opt_test_fail_chain_n', '$1$ 条都没拿到译文', [snap.chainLength])}</span>`
    );
  }

  window.RTI18n?.applyI18n?.(box);
  prepareScope(box);
  const folds = box.querySelectorAll('mdui-collapse.test-fold-collapse');
  folds.forEach((collapse, idx) => {
    if (foldOpen[idx]) setCollapseOpen(collapse, true);
  });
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
    // 空白变量不落盘（store 规范化会过滤空名）；等用户输入名字后由 input 的 scheduleSave 保存。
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
    if (!patchSortableRow(els.varsBody, String(editingVarIdx), row.name, varValueSummary(row))) renderVariableList();
    syncModelChips();
    scheduleSave();
    updatePreview();
  });
  $('#var-value').addEventListener('input', event => {
    const row = state.vars[editingVarIdx];
    if (!row || event.target.readonly || event.target.readOnly) return;
    row.value = event.target.value;
    if (!patchSortableRow(els.varsBody, String(editingVarIdx), row.name, varValueSummary(row))) renderVariableList();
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
  $('#ocr-count').textContent = list.length;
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

  const config = imageTestConfig();
  const imageName = config.name;
  const item = imageItem(config);
  const index = config.fallbacks.findIndex(fallback => fallback.id === item.id);
  const source = item.main ? T('opt_main_req', '主请求')
    : T('opt_ui_fallback_index', '后备 $1$', [String(index + 1)]);
  $('#image-request-source').textContent = source;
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
  // 分页窗口下把被移动的行纳入窗口（图片列表是过滤视图，动的仍是 state.configs 顺序）。
  const movedIdx = next.findIndex((c) => c.id === id);
  if (movedIdx >= 0) {
    configVisibleCount = Math.max(configVisibleCount, movedIdx + 1);
    // 虚拟滚动下把移动后的行滚进视口（非虚拟路径会忽略这个标记）。
    configVirtualEnsureKey = id;
  }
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
  $('#ocr-request-section').hidden = off;
  $('#ocr-direct-section').hidden = !off;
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

  const imageSource = $('#image-source-meta');
  imageSource.addEventListener('click', () => {
    const config = imageTestConfig();
    if (!config) return;
    activateTab('configs');
    selectConfig(config.id, { makeActive: false });
    if (!narrowOptions.matches) {
      els.cfgList.querySelector('.cfg-item.is-active')?.scrollIntoView({ block: 'nearest' });
    }
  });
  imageSource.addEventListener('keydown', event => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      imageSource.click();
    }
  });

  els.oName.addEventListener('input', () => {
    if (els.oName.readOnly) return;
    const p = currentOcrProvider();
    if (!p) return;
    p.name = els.oName.value;
    // 名称出现在列表那行：只更新当前行，避免输入时重建整个供应商列表。
    if (!patchSortableRow(els.ocrList, p.id, p.name, summarizeOcr(p))) renderOcrList();
    scheduleSave();
  });

  /* 请求块是动态画的 → 事件挂容器上（委托），和配置栏同一套写法。 */
  /* 和配置栏共用一套输入委托（`bindBlockInputs`）—— 只差收尾刷什么 */
  bindBlockInputs(els.ocrBlocks, () => {
    collectOcrEditor();
    const p = currentOcrProvider();
    if (p && !patchSortableRow(els.ocrList, p.id, p.name, summarizeOcr(p))) renderOcrList();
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
  btn0.setAttribute('aria-busy', 'true');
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
  // 新一轮测试开始：旧快照作废，跑完（含无图错误态）再存新的。
  lastOcrTestSnapshot = null;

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
    lastOcrTestSnapshot = { kind: 'no-image', err, label };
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
  // 是后备成的就带上那一跳：不然只看到供应商名，不知道该改哪段
  const ocrName = label + (ocrFallback ? ' | ' + localizedTextHtml('opt_ui_fallback_index', '后备 $1$', [ocrFallback[1]]) : '');
  const ocrTextTitle = off ? localizedTextHtml('opt_translation', '译文') : localizedTextHtml('opt_recognized_text', '识别到的文字');
  renderOcrTestResult({ name: ocrName, srcLabel, r, err, textTitle: ocrTextTitle });
  // 存重绘所需数据：语言切换时用同一渲染函数按当前语言重画，不重新发请求。
  lastOcrTestSnapshot = { kind: 'result', name: ocrName, srcLabel, r, err, textTitle: ocrTextTitle };
  } finally {
    /* 任何一条 early return 都要把按钮还回去，否则「测试中…」永久卡住 */
    btn0.disabled = false;
    btn0.removeAttribute('aria-busy');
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

/**
 * 用最近一次 runOcrTest 的快照按当前语言重绘 OCR 结果区（不重新发请求）。
 * 最终结果直接复用 renderOcrTestResult（标题 / 状态行 / 错误文案 / 折叠块全部走当前 T）；
 * name / srcLabel / textTitle 里嵌的 data-i18n 片段再由 applyI18n 按新语言刷新。
 */
function renderOcrTestSnapshot(snap, foldOpen = []) {
  const box = els.ocrTestResult;
  if (!box || !snap) return;
  if (snap.kind === 'no-image') {
    box.innerHTML =
      '<div class="result-head"><span class="badge err">' + localizedTextHtml('opt_no_image', '没拿到图片') + '</span>' +
      `<span class="badge">${snap.label}</span></div>` +
      '<div class="result-body"><div class="row"><div class="row-title">' + localizedTextHtml('opt_reason', '原因') + '</div>' +
      `<pre class="err-text">${resultErrorHtml(snap.err)}</pre></div></div>`;
  } else {
    renderOcrTestResult({
      name: snap.name,
      srcLabel: snap.srcLabel,
      r: snap.r,
      err: snap.err,
      textTitle: snap.textTitle
    });
  }
  window.RTI18n?.applyI18n?.(box);
  prepareScope(box);
  const folds = box.querySelectorAll('mdui-collapse.test-fold-collapse');
  folds.forEach((collapse, idx) => {
    if (foldOpen[idx]) setCollapseOpen(collapse, true);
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
    sel: '#s-ignore-langs', key: 'ignoreLangs', kind: 'multi',
    load: (v) => cleanIgnoreLangs(v),
    save: (el, value) => cleanIgnoreLangs(value)
  },
  {
    sel: '#s-ignore-chars', key: 'ignoreChars', kind: 'checked',
    load: (v) => v !== false, save: (el) => !!el.checked
  },
  {
    sel: '#s-second-lang', key: 'secondLang', kind: 'value',
    load: (v) => {
      const raw = String(v == null ? '' : v).trim().toUpperCase();
      const base = raw.split('-')[0];
      if (raw && raw !== 'OFF' && FILTER_LANGS.includes(raw)) return raw;
      if (raw !== 'ZH-HANS' && raw !== 'ZH-HANT' && base && FILTER_LANGS.includes(base)) return base;
      return 'off';
    },
    save: (el) => {
      const v = String(el.value || 'off').trim().toUpperCase();
      return v && v !== 'OFF' && FILTER_LANGS.includes(v) ? v : 'off';
    },
    // 第二语言决定预览里 {{target}} 是否切换，改完立刻刷预览
    after: () => updatePreview()
  },
  {
    sel: '#s-slotinsert', key: 'slotInsert', kind: 'value',
    load: (v) => (v === 'head' ? 'head' : 'tail'),
    save: (el) => (el.value === 'head' ? 'head' : 'tail')
  },
    {
    sel: '#s-historymax', key: 'historyMax', kind: 'number',
    load: (v) => v, save: (el) => Math.min(200, Math.max(0, Math.round(Number(el.value) || 0))),
    after: () => renderHistory()
  },
  {
    // 历史保留天数（天）：0 = 不按时间清理；范围 0..3650 整数。
    // 输入时先本地 clamp，persist 前还会再跑一次 normalizeHistoryDays 兜底。
    sel: '#s-historydays', key: 'historyDays', kind: 'number',
    load: (v) => (v == null ? 0 : v),
    save: (el) => {
      const n = Number(el.value);
      return Number.isFinite(n) ? Math.min(3650, Math.max(0, Math.round(n))) : 0;
    }
  },
  {
    // 历史静态加密：开启前先确保不可导出的 AES-GCM 密钥已在扩展源 IndexedDB 中就绪；
    // 密钥不可用时不翻转开关、不写设置，提示用户记录仍按明文保存没有丢失。
    sel: '#s-historyencryption', key: 'historyEncryption', kind: 'checked',
    load: (v) => v === true, save: (el) => el.checked === true,
    beforeSave: async (el) => {
      if (!el.checked) return true;
      try {
        await getOrCreateHistoryKey();
        return true;
      } catch (err) {
        el.checked = false;
        const detail = String((err && err.message) || err || '').trim();
        say(T('opt_hist_encrypt_failed', '历史记录加密开启或迁移失败：密钥暂时不可用，记录仍按明文保存、没有丢失。请稍后重试；若多次失败，请检查浏览器是否允许本扩展使用 IndexedDB。') + (detail ? ' (' + detail + ')' : ''), true, true);
        return false;
      }
    },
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
    sel: '#s-letterspacing', key: 'letterSpacing', kind: 'number',
    load: (v) => v ?? DEFAULT_SETTINGS.letterSpacing,
    save: (el) => clampInputNumber(el, DEFAULT_SETTINGS.letterSpacing, -2, 10, 1)
  },
  {
    sel: '#s-lineheight', key: 'lineHeight', kind: 'number',
    load: (v) => v ?? DEFAULT_SETTINGS.lineHeight,
    save: (el) => clampInputNumber(el, DEFAULT_SETTINGS.lineHeight, 1, 3, 2)
  },
  {
    sel: '#s-fontbold', key: 'fontBold', kind: 'checked',
    load: (v) => v === true, save: (el) => !!el.checked
  },

  {
    sel: '#s-panelpin', key: 'panelPinned', kind: 'checked',
    load: (v) => v === true, save: (el) => !!el.checked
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
    load: (v) => clampTriggerSize(v), save: (el) => clampInputNumber(el, DEFAULT_SETTINGS.triggerSize, 20, 96),
    // 按钮大小是即时可见的，改一下就刷预览
    after: () => renderPreview()
  },
  {
    // 缺席按 5 算 —— 这条是新加的，老存档里没有（5 就是它的默认值）
    sel: '#s-trigidle', key: 'triggerIdleSec', kind: 'number',
    load: (v) => v ?? 5, save: (el) => { const n = Number(el.value); return Number.isFinite(n) ? Math.min(60, Math.max(0, n)) : DEFAULT_SETTINGS.triggerIdleSec; }
  },
  {
    // 缺席按 0.5 算 —— 同上
    sel: '#s-trigleave', key: 'triggerLeaveSec', kind: 'number',
    load: (v) => v ?? 0.5, save: (el) => { const n = Number(el.value); return Number.isFinite(n) ? Math.min(10, Math.max(0, n)) : DEFAULT_SETTINGS.triggerLeaveSec; }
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

function cleanIgnoreLangs(value) {
  const valid = new Set(FILTER_LANGS);
  const seen = new Set();
  const raw = Array.isArray(value) ? value : [];
  return raw
    .map((code) => String(code == null ? '' : code).trim().toUpperCase())
    .filter((code) => {
      if (!valid.has(code) || seen.has(code)) return false;
      seen.add(code);
      return true;
    });
}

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

/* ---- 效果预览：直接运行 manifest 里同一套 content 面板代码 ----
   options.html 按 manifest 顺序加载 content 状态 / 面板 / 交互脚本；content-dom.js
   在 RT_OPTIONS_PREVIEW 模式下把真实宿主挂到 #panel-preview。这里只负责把设置里的
   state 喂给真实 applyState()，并用真实预览样本槽位渲染结果，不再复制一套面板实现。 */
const PV_SAMPLE_DIAG = {
  status: 200,
  firstDeltaMs: 1020,
  ms: 1150,
  mode: "sse",
  chunks: 4,
  bytes: 1843,
  usedPath: "choices[0].delta.content",
  model: "deepseek-v4-flash-0731"
};

let pvZoomFactor = 1;
let pvZoomTabId = null;
let pvZoomWired = false;
let pvObserverWired = false;

function pvContentReady() {
  return typeof window.applyState === "function" &&
    typeof window.previewShowSample === "function" &&
    typeof window.showPanel === "function";
}

function pvApplyZoom(next) {
  const z = Math.min(5, Math.max(0.25, Number(next) || 1));
  pvZoomFactor = z;
  if (typeof window.setZoom === "function") window.setZoom(z);
  // 触发按钮样式卡片不是 content 栈里的真节点，得自己按同样的 1/zoom 重算尺寸。
  renderPreview();
}

/** 拿当前设置页标签的 zoom，并订阅后续缩放变化；缩放补偿由真实 content-dom 的 setZoom 完成。 */
function pvInitZoom() {
  if (pvZoomWired) return;
  pvZoomWired = true;
  try {
    chrome.tabs.onZoomChange.addListener((info) => {
      if (!info) return;
      if (pvZoomTabId != null && info.tabId !== pvZoomTabId) return;
      pvApplyZoom(info.newZoomFactor);
    });
  } catch {
    /* 环境不支持就按 100% 算 */
  }
  try {
    chrome.tabs.getCurrent((tab) => {
      if (!tab || tab.id == null) return;
      pvZoomTabId = tab.id;
      try {
        chrome.tabs.getZoom(tab.id, (z) => {
          if (typeof z === "number") pvApplyZoom(z);
        });
      } catch {
        /* 忽略 */
      }
    });
  } catch {
    /* 忽略 */
  }
}

const pvLabel = (on) => (on ? T('opt_hide_panel', '收起面板') : T('opt_show_panel', '显示面板'));

function pvWirePanelObserver(host) {
  if (pvObserverWired || !host || !host.shadowRoot) return;
  const panel = host.shadowRoot.querySelector('[id="rt-panel"]');
  if (!panel) return;
  pvObserverWired = true;
  /* 真面板自己的 ✕ / Esc 会走 content 的 hidePanel() 移除 .show；同步预览按钮状态。 */
  new MutationObserver(() => {
    const shown = panel.classList.contains('show');
    if (!shown && !host.hidden) host.hidden = true;
    const label = document.getElementById('pv-open-label');
    if (label) label.textContent = pvLabel(shown && !host.hidden);
  }).observe(panel, { attributes: true, attributeFilter: ['class'] });
}

/** 效果预览：设置变化 / 切到设置页时即时重绘，直接驱动真实 content 面板。 */
function renderPanelPreview() {
  const host = document.getElementById('panel-preview');
  if (!host || !state || !pvContentReady()) return;
  const s = state.settings || {};
  window.applyState({
    configs: state.configs || [],
    vars: state.vars || {},
    settings: s,
    activeConfigId: state.activeConfigId || '',
    ocr: state.ocr || {}
  });
  const cfgs = state.configs || [];
  const cfgId = state.activeConfigId || (cfgs.find((c) => c && c.name) || {}).id || '';
  window.previewShowSample(PV_SAMPLE_SRC, PV_SAMPLE_OUT, cfgId, PV_SAMPLE_DIAG);
  if (typeof window.setZoom === 'function') window.setZoom(pvZoomFactor);
  pvWirePanelObserver(host);
}

/** 显示 / 收起预览面板：由真实 content 面板的 showPanel / hidePanel 开关。 */
function setPvVisible(on) {
  const host = document.getElementById('panel-preview');
  const label = document.getElementById('pv-open-label');
  if (!host) return;
  host.hidden = !on;
  if (label) label.textContent = pvLabel(on);
  pvWirePanelObserver(host);
  if (on) {
    renderPanelPreview();
    if (typeof window.showPanel === 'function') window.showPanel();
  } else if (host.shadowRoot) {
    const panel = host.shadowRoot.querySelector('[id="rt-panel"]');
    if (panel && panel.classList.contains('show') && typeof window.hidePanel === 'function') window.hidePanel();
  }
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

function settingHelpLabel(label) {
  if (label.dataset.settingHelpLabel) return T(label.dataset.settingHelpLabel, '');
  return T('opt_setting_info_label', '查看「$1$」的说明', [label.firstElementChild.textContent.trim()]);
}

function updateSettingHelpLabels(root = document) {
  for (const label of root.querySelectorAll('[data-setting-help]')) {
    const button = label.querySelector('.setting-info');
    if (!button) continue;
    setUiLabel(button, settingHelpLabel(label));
  }
  for (const field of root.querySelectorAll('mdui-text-field[type=number]')) {
    const label = field.id ? root.querySelector(`label[for="${field.id}"]`) : null;
    const text = label?.textContent.trim();
    const suffix = field.getAttribute('suffix') || field.querySelector(':scope > [slot=suffix]')?.textContent.trim();
    if (text) field.setAttribute('aria-label', suffix ? `${text} (${suffix})` : text);
  }
}

function bindSettingHelp(root) {
  for (const label of root.querySelectorAll('[data-setting-help]')) {
    const name = settingHelpLabel(label);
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

/* ---- 朗读设置（按目标语言分别记忆语音源 / 音色 / 语速 / 音量） ---- */

function ttsLangKey() {
  return targetCodeOf(String(state.settings.targetLang || 'ZH-HANS').trim() || 'ZH-HANS', 'ZH-HANS');
}

function ttsPrefsCurrent() {
  return ttsPrefsFor(state.settings, ttsLangKey());
}

function saveTtsPrefs(patch) {
  const lang = ttsLangKey();
  const cur = ttsPrefsFor(state.settings, lang);
  const next = normalizeTtsPrefs({ ...cur, ...patch });
  const map = { ...(state.settings.ttsByLang && typeof state.settings.ttsByLang === 'object' ? state.settings.ttsByLang : {}) };
  map[lang] = next;
  state.settings.ttsByLang = map;
  // 同时镜像到全局字段，兼容旧存档和 content 在无该语言记录时的回落。
  state.settings.ttsSource = next.source;
  state.settings.ttsVoice = next.voice;
  state.settings.ttsSpeed = next.speed;
  state.settings.ttsVolume = next.volume;
  normalizeTtsSettings(state.settings);
  scheduleSave();
}

function ttsVoiceOptionsFor(pref) {
  const out = [];
  if (pref.source === 'freetts') {
    for (const v of freettsVoicesFor(ttsLangKey())) out.push({ value: v, text: v });
    return out;
  }
  if (pref.source === 'edge' || pref.source === 'system') {
    const all = typeof window.speechSynthesis?.getVoices === 'function' ? window.speechSynthesis.getVoices() : [];
    for (const v of filterSpeechVoices(all, pref.source, navigator.userAgent)) {
      out.push({ value: v.voiceURI || v.name, text: v.name || v.voiceURI });
    }
  }
  return out;
}

function renderTtsSettings() {
  const sourceSel = $('#s-tts-source');
  if (!state || !sourceSel) return;
  const pref = ttsPrefsCurrent();
  setSingleValue(sourceSel, pref.source);

  const voiceSel = $('#s-tts-voice-select');
  const voiceCustom = $('#s-tts-voice-custom');
  const isCustom = pref.source === 'custom';
  if (voiceSel && voiceCustom) {
    voiceSel.hidden = isCustom;
    voiceCustom.hidden = !isCustom;
    if (isCustom) {
      if (document.activeElement !== voiceCustom) voiceCustom.value = pref.voice;
    } else {
      const options = ttsVoiceOptionsFor(pref);
      const items = [{ value: '', text: T('opt_tts_voice_auto', '自动（按语言选择）') }, ...options];
      if (pref.voice && !items.some((it) => it.value === pref.voice)) {
        items.push({ value: pref.voice, text: pref.voice });
      }
      setSelectItems(voiceSel, items, pref.voice);
    }
  }

  const speedEl = $('#s-tts-speed');
  if (speedEl && document.activeElement !== speedEl) speedEl.value = String(pref.speed);
  const volumeEl = $('#s-tts-volume');
  if (volumeEl && document.activeElement !== volumeEl) volumeEl.value = String(Math.round(pref.volume * 100));

  for (const card of document.querySelectorAll('.tts-custom-card')) card.hidden = !isCustom;

  const keyEl = $('#s-tts-custom-key');
  if (keyEl && document.activeElement !== keyEl) keyEl.value = String(state.settings.ttsCustomApiKey || '');
  const reqEl = $('#s-tts-custom-request');
  if (reqEl) {
    if (document.activeElement !== reqEl) reqEl.value = String(state.settings.ttsCustomRequest == null ? DEFAULT_TTS_CUSTOM_REQUEST : state.settings.ttsCustomRequest);
    refreshCodeEditor(reqEl);
  }
}

/** 设置页「试听」：在线源走后台端口（与面板播放同一链路），Edge/系统源直接用页面 speechSynthesis。 */
let ttsPreview = null;

function waitForSpeechVoices(synth, timeout = 800) {
  return new Promise((resolve) => {
    const read = () => {
      try { return synth?.getVoices?.() || []; } catch { return []; }
    };
    const cur = read();
    if (cur.length || !synth?.addEventListener) { resolve(cur); return; }
    let done = false;
    let timer = 0;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { synth.removeEventListener('voiceschanged', onChanged); } catch { /* ignore */ }
      resolve(read());
    };
    const onChanged = () => { if (read().length) finish(); };
    synth.addEventListener('voiceschanged', onChanged);
    timer = setTimeout(finish, timeout);
  });
}

function updateTtsPreviewButton(playing) {
  const btn = $('#btn-tts-preview');
  const label = $('#btn-tts-preview-label');
  if (!btn || !label) return;
  label.textContent = T(playing ? 'opt_tts_preview_playing' : 'opt_tts_preview', playing ? '停止试听' : '试听');
  const icon = btn.querySelector('[data-ui-icon]');
  if (icon) {
    icon.dataset.uiIcon = playing ? 'stop' : 'play';
    fillUiIcons(btn);
  }
  btn.setAttribute('aria-pressed', playing ? 'true' : 'false');
}

function stopTtsPreview() {
  const p = ttsPreview;
  ttsPreview = null;
  if (p) {
    clearTimeout(p.timer);
    if (p.type === 'online') {
      const MSG = globalThis.RTProtocol?.MSG || { TTS_STOP: 'tts-stop' };
      try { p.port?.postMessage({ type: MSG.TTS_STOP }); } catch { /* ignore */ }
      try { p.port?.disconnect?.(); } catch { /* ignore */ }
    } else if (p.type === 'local') {
      try { window.speechSynthesis?.cancel?.(); } catch { /* ignore */ }
    }
  }
  updateTtsPreviewButton(false);
}

function ttsPreviewErrorText(code) {
  switch (code) {
    case 'network': return T('panel_tts_network', '在线语音服务网络异常');
    case 'language-unavailable': return T('panel_tts_language_unavailable', '当前语言的语音不可用');
    case 'voice-unavailable': return T('panel_tts_voice_unavailable', '所选语音不可用');
    case 'audio-unavailable': return T('panel_tts_audio_unavailable', '音频输出不可用');
    case 'not-allowed': return T('panel_tts_not_allowed', '浏览器阻止了朗读');
    case 'synthesis-failed':
    case 'start-timeout': return T('opt_tts_preview_local_failed', '本地语音合成失败，请检查系统和浏览器的语音/音频设置，或换用 Edge 内置朗读或免费在线语音');
    default: return T('opt_tts_preview_failed', '试听失败');
  }
}

async function previewTts() {
  if (ttsPreview) {
    stopTtsPreview();
    return;
  }
  const pref = ttsPrefsCurrent();
  const lang = ttsLangKey();
  const text = ttsPreviewText(lang);
  const btn = $('#btn-tts-preview');
  if (btn) btn.disabled = true;
  try {
    if (pref.source === 'freetts' || pref.source === 'custom') {
      if (pref.source === 'custom') {
        const reqEl = $('#s-tts-custom-request');
        const keyEl = $('#s-tts-custom-key');
        if (reqEl) state.settings.ttsCustomRequest = reqEl.value;
        if (keyEl) state.settings.ttsCustomApiKey = keyEl.value.trim();
        await persist(false);
      }
      if (ttsPreview) return;
      const MSG = globalThis.RTProtocol?.MSG || {
        TTS_SPEAK: 'tts-speak', TTS_STOP: 'tts-stop', TTS_STATE: 'tts-state'
      };
      let port;
      try {
        port = chrome.runtime.connect({ name: (globalThis.RTProtocol?.CHANNEL?.TRANSLATE_PORT) || 'rt-translate' });
      } catch {
        showSnackbar(T('opt_tts_preview_failed', '试听失败') + '：' + T('panel_tts_network', '在线语音服务网络异常'));
        return;
      }
      const id = 'tts-preview-' + Date.now().toString(36);
      const p = { type: 'online', port, id, timer: 0 };
      ttsPreview = p;
      updateTtsPreviewButton(true);
      port.onMessage.addListener((m) => {
        if (!ttsPreview || ttsPreview.id !== id || !m || m.type !== MSG.TTS_STATE) return;
        if (m.state === 'ended' || m.state === 'stopped') {
          stopTtsPreview();
        } else if (m.state === 'error') {
          const code = m.code || 'failed';
          stopTtsPreview();
          showSnackbar(ttsPreviewErrorText(code));
        }
      });
      port.onDisconnect.addListener(() => {
        if (ttsPreview && ttsPreview.id === id) stopTtsPreview();
      });
      p.timer = setTimeout(() => {
        if (ttsPreview && ttsPreview.id === id) {
          stopTtsPreview();
          showSnackbar(ttsPreviewErrorText('network'));
        }
      }, 30000);
      try {
        port.postMessage({
          type: MSG.TTS_SPEAK,
          id,
          text,
          lang,
          source: pref.source,
          prefs: { voice: pref.voice, speed: pref.speed, volume: pref.volume }
        });
      } catch {
        stopTtsPreview();
        showSnackbar(ttsPreviewErrorText('network'));
      }
      return;
    }

    const synth = window.speechSynthesis;
    if (!synth || typeof window.SpeechSynthesisUtterance !== 'function') {
      showSnackbar(T('panel_tts_service_unavailable', '语音合成服务不可用'));
      return;
    }
    if (pref.source === 'edge' && !isEdgeBrowser(navigator.userAgent)) {
      showSnackbar(T('opt_tts_edge_unavailable', '当前浏览器不是 Edge，无法使用 Edge 内置朗读'));
      return;
    }
    const allVoices = await waitForSpeechVoices(synth);
    const voice = pickDefaultSpeechVoice(allVoices, pref.source, lang, navigator.userAgent, pref.voice);
    if (!voice && Array.isArray(allVoices) && allVoices.length) {
      showSnackbar(T('opt_tts_no_matching_voice', '没有找到匹配当前语言和语音源的语音'));
      return;
    }
    let utterance;
    try {
      utterance = new window.SpeechSynthesisUtterance(text);
    } catch {
      showSnackbar(ttsPreviewErrorText('audio-unavailable'));
      return;
    }
    utterance.lang = voice ? String(voice.lang || '').replace(/_/g, '-') : ttsSpeechLocale(lang);
    if (voice) utterance.voice = voice;
    utterance.rate = pref.speed;
    utterance.volume = pref.volume;
    const p = { type: 'local', utterance, timer: 0 };
    let started = false;
    ttsPreview = p;
    updateTtsPreviewButton(true);
    utterance.onstart = () => { started = true; };
    utterance.onend = () => { if (ttsPreview && ttsPreview.utterance === utterance) stopTtsPreview(); };
    utterance.onerror = (event) => {
      if (!ttsPreview || ttsPreview.utterance !== utterance) return;
      const code = event?.error;
      stopTtsPreview();
      if (code !== 'canceled' && code !== 'interrupted') showSnackbar(ttsPreviewErrorText(code));
    };
    p.timer = setTimeout(() => {
      if (!ttsPreview || ttsPreview.utterance !== utterance) return;
      if (!started) {
        stopTtsPreview();
        showSnackbar(ttsPreviewErrorText('synthesis-failed'));
      }
    }, 12000);
    try { synth.cancel(); } catch { /* ignore */ }
    try { synth.resume?.(); } catch { /* ignore */ }
    try { synth.speak(utterance); } catch (err) {
      stopTtsPreview();
      const code = err?.name === 'NotAllowedError' ? 'not-allowed' : 'audio-unavailable';
      showSnackbar(ttsPreviewErrorText(code));
    }
  } finally {
    if (btn) btn.disabled = false;
  }
}

function bindTtsSettings() {
  const sourceSel = $('#s-tts-source');
  if (!sourceSel) return;
  sourceSel.addEventListener('change', () => {
    if (!keepSingleValue(sourceSel, ttsPrefsCurrent().source)) return;
    saveTtsPrefs({ source: normalizeTtsSource(sourceSel.value), voice: '' });
    if (!state.settings.ttsCustomRequest) state.settings.ttsCustomRequest = DEFAULT_TTS_CUSTOM_REQUEST;
    renderTtsSettings();
  });

  const voiceSel = $('#s-tts-voice-select');
  voiceSel?.addEventListener('change', () => {
    if (!keepSingleValue(voiceSel, ttsPrefsCurrent().voice)) return;
    saveTtsPrefs({ voice: String(voiceSel.value || '') });
  });

  const voiceCustom = $('#s-tts-voice-custom');
  voiceCustom?.addEventListener('input', () => {
    saveTtsPrefs({ voice: voiceCustom.value });
  });

  const speedEl = $('#s-tts-speed');
  speedEl?.addEventListener('change', () => {
    let n = Number(speedEl.value);
    if (!Number.isFinite(n)) n = 1;
    n = Math.min(TTS_SPEED_MAX, Math.max(TTS_SPEED_MIN, Math.round(n * 10) / 10));
    speedEl.value = String(n);
    saveTtsPrefs({ speed: n });
  });

  const volumeEl = $('#s-tts-volume');
  volumeEl?.addEventListener('change', () => {
    let n = Number(volumeEl.value);
    if (!Number.isFinite(n)) n = 100;
    n = Math.min(TTS_VOLUME_MAX * 100, Math.max(TTS_VOLUME_MIN * 100, Math.round(n / 5) * 5));
    volumeEl.value = String(n);
    saveTtsPrefs({ volume: n / 100 });
  });

  const keyEl = $('#s-tts-custom-key');
  keyEl?.addEventListener('input', () => {
    state.settings.ttsCustomApiKey = keyEl.value.trim();
    scheduleSave();
  });

  const reqEl = $('#s-tts-custom-request');
  reqEl?.addEventListener('input', () => {
    state.settings.ttsCustomRequest = reqEl.value;
    scheduleSave();
  });

  $('#btn-tts-preview')?.addEventListener('click', () => { previewTts(); });

  try { window.speechSynthesis?.getVoices?.(); } catch { /* ignore */ }
  if (window.speechSynthesis?.addEventListener) {
    window.speechSynthesis.addEventListener('voiceschanged', () => {
      const src = ttsPrefsCurrent().source;
      if (src === 'edge' || src === 'system') renderTtsSettings();
    });
  }
  window.addEventListener('pagehide', stopTtsPreview);
}

function renderSettings() {
  fillIgnoreLangOptions();
  fillSecondLangOptions();
  for (const row of SETTING_MAP) {
    const el = $(row.sel);
    const v = row.load(state.settings[row.key]);
    const isMultiSelect = el.tagName === 'MDUI-SELECT' && (el.multiple || el.hasAttribute('multiple'));
    if (row.kind === 'checked') el.checked = v;
    else if (isMultiSelect) setMultiValue(el, v);
    else if (el.tagName === 'MDUI-SELECT' || el.tagName === 'MDUI-SEGMENTED-BUTTON-GROUP') setSingleValue(el, v);
    else el.value = String(v ?? '');
  }
  syncSlotInsertRow();
  syncPanelHeightMode();
  refreshCodeEditor(els.panelCss);
  refreshCodeEditor(els.trigSvg);
  refreshCodeEditor($('#s-tts-custom-request'));

  renderTargetLang();
  renderSecondLang();
  renderTtsSettings();
  renderSettingsChoices();
  updateContextMenuLabels();
  updateTriggerSvgMsg();
  renderHistory();
  // applyTheme 末尾会统一刷新面板预览与当前预览项，这里不再重复 renderPreview 一次。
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
let historySearchTimer = 0;
let historyVisibleCount = 40;
const HISTORY_PAGE_SIZE = 40;
/** 最近一次成功渲染（整表或增量）的快照，供下一次 renderHistory 判断能否只插新增节点。
 *  items 是当时的**完整过滤视图**（未按可见窗口截断），shownCount 是实际挂在 DOM 里的
 *  .history-item 条数。搜索词 / 语言 / 上限变化，或旧序列无法作为连续块嵌入新序列时，
 *  一律回退整表重建，宁可慢也不能漏删 / 错序。 */
let lastHistoryRender = null;

function currentHistoryLang() {
  return window.RTI18n?.currentPack?.()?.lang || '';
}

/** 记录内容指纹：id / 时间 / 原文 / 译文 / 配置名 / 语言任一变化都算「同一条被改过」。
 *  重翻写回会改 dst/configName/ts，指纹随之变化 → 不视为纯新增，回退整表。 */
function historyEntryFingerprint(h) {
  return [
    h?.id ?? '', h?.ts ?? '', String(h?.src ?? ''), String(h?.dst ?? ''),
    String(h?.configName ?? ''), String(h?.lang ?? '')
  ].join('\u0001');
}

/** 一条记录的不可变签名（身份 key + 内容指纹）。
 *  注意：不能只存条目对象引用 —— store.syncStateValue 会**原地突变** state.history
 *  里的对象（重翻写回就是这样改 dst/ts/configName 的），浅引用快照会跟着变成新值，
 *  把「内容被改写」误判成「无变化」，增量路径就会跳过 DOM 更新。 */
function historyEntrySig(h) {
  return { key: historyEntryKey(h), fp: historyEntryFingerprint(h) };
}

function historyEntrySigEqual(sig, h) {
  return Boolean(sig && h) &&
    sig.key === historyEntryKey(h) &&
    sig.fp === historyEntryFingerprint(h);
}

/** 旧过滤视图的签名序列 oldSigs 能否作为**连续块**嵌入新视图 newItems；能则返回块起点下标，否则 -1。
 *  只允许头部新增（起点 >0）、尾部追加（块后还有）或两者同时；中间删除 / 重排 / 截断 / 改写都返回 -1。 */
function findHistoryBlockOffset(oldSigs, newItems) {
  if (!oldSigs.length || oldSigs.length > newItems.length) return -1;
  const first = oldSigs[0];
  for (let start = 0; start + oldSigs.length <= newItems.length; start++) {
    if (!historyEntrySigEqual(first, newItems[start])) continue;
    let matched = true;
    for (let i = 1; i < oldSigs.length; i++) {
      if (!historyEntrySigEqual(oldSigs[i], newItems[start + i])) { matched = false; break; }
    }
    if (matched) return start;
  }
  return -1;
}
/** 已展开的历史记录长文本块：entryKey（记录 id；老记录回退 ts+原文+配置名）→ 块类型集合。
 *  纯界面状态、不进存档。搜索重绘 / 重翻写回 / 语言切换整表重建后按它恢复
 *  .is-expanded、aria-expanded 与按钮文案；记录被清空或移除时在 renderHistory 里清理失效键。 */
const historyExpanded = new Map();

function historyEntryKey(h) {
  if (h && h.id) return 'id:' + h.id;
  return 'k:' + [h?.ts, String(h?.src || ''), String(h?.configName || '')].join('|');
}
function historyBlockExpanded(h, kind) {
  return historyExpanded.get(historyEntryKey(h))?.has(kind) === true;
}

/** 密钥丢失时 store 会把无法解密的条目保留为密文信封（不删用户数据）。
 *  这类记录不能按普通明文行渲染（src/dst 都是空的），只显示一条提示。 */
function lockedHistoryItemHtml(h, idx) {
  return (
    `<div class="history-item history-item-locked" data-hi="${idx}" data-hk="${escapeHtml(historyEntryKey(h))}">` +
    `<p class="hint">${escapeHtml(T('opt_hist_encrypt_locked', '这条记录已加密，但当前密钥不可用，暂时无法解密。'))}</p>` +
    `</div>`
  );
}
function setHistoryBlockExpandedKey(key, kind, expanded) {
  if (!key || !kind) return;
  let kinds = historyExpanded.get(key);
  if (expanded) {
    if (!kinds) { kinds = new Set(); historyExpanded.set(key, kinds); }
    kinds.add(kind);
  } else if (kinds) {
    kinds.delete(kind);
    if (!kinds.size) historyExpanded.delete(key);
  }
}
function setHistoryBlockExpanded(h, kind, expanded) {
  setHistoryBlockExpandedKey(historyEntryKey(h), kind, expanded);
}
/** 整表 innerHTML 重建前，把当前 DOM 里展开的块收进缓存（点击时已实时写过，这里兜底）。
 *  同时按 data-hi（当前 all 视图下标）+ 原文采集一份：无 id 的旧记录在「重翻」后
 *  ts/configName 会被 updateHistoryEntry 改掉，身份 key 随之变化，靠这份下标兜底迁移。 */
function harvestHistoryExpanded(list) {
  const byIndex = new Map();
  for (const item of list.querySelectorAll('.history-item')) {
    const key = item.dataset.hk;
    const hi = item.dataset.hi;
    const src = item.querySelector('.h-src')?.textContent || '';
    const kinds = new Set();
    for (const block of item.querySelectorAll('.h-block')) {
      const kind = block.classList.contains('h-src-block') ? 'src'
        : block.classList.contains('h-dst-block') ? 'dst' : '';
      if (!kind) continue;
      if (block.classList.contains('is-expanded')) {
        kinds.add(kind);
        if (key) {
          let cached = historyExpanded.get(key);
          if (!cached) { cached = new Set(); historyExpanded.set(key, cached); }
          cached.add(kind);
        }
      } else if (key) {
        historyExpanded.get(key)?.delete(kind);
      }
    }
    if (hi !== undefined && hi !== '') byIndex.set(Number(hi), { src, kinds });
  }
  return byIndex;
}
/** 清掉已经不在 state.history 里的记录的展开状态（清空 / 删除 / 外部同步移除）。 */
function pruneHistoryExpanded() {
  const valid = new Set((Array.isArray(state?.history) ? state.history : []).map(historyEntryKey));
  for (const key of [...historyExpanded.keys()]) {
    if (!valid.has(key)) historyExpanded.delete(key);
  }
}

function updateHistoryExpanders() {
  const list = $('#history-list');
  if (!list || list.closest('[hidden]')) return;
  /* 先统一读高度，再统一写 DOM，避免逐条读写交错触发强制布局。 */
  const pending = [];
  for (const block of list.querySelectorAll('.h-block')) {
    const textEl = block.querySelector('.h-text');
    const toggle = block.querySelector('.h-more');
    if (!textEl || !toggle) continue;
    const expanded = block.classList.contains('is-expanded');
    const overflowing = expanded || textEl.scrollHeight > textEl.clientHeight + 1;
    pending.push({ toggle, expanded, overflowing });
  }
  for (const { toggle, expanded, overflowing } of pending) {
    if (toggle.hidden !== !overflowing) toggle.hidden = !overflowing;
    if (overflowing) {
      const label = T(expanded ? 'opt_hist_collapse' : 'opt_hist_expand', expanded ? '收起' : '展开');
      if (toggle.textContent !== label) toggle.textContent = label;
      const aria = String(expanded);
      if (toggle.getAttribute('aria-expanded') !== aria) toggle.setAttribute('aria-expanded', aria);
    }
  }
}

/** 当前历史视图：按 historyMax 截断后的全部记录 + 搜索过滤结果（整表渲染与增量追加共用）。 */
function getHistoryView() {
  const max = Math.max(0, Number(state.settings.historyMax) || 0);
  const all = (Array.isArray(state.history) ? state.history : []).slice(0, max);

  /* 过滤：原文 / 译文 / 配置名 / 语言，任一处命中就算。大小写不敏感。 */
  const q = String($('#history-search')?.value || '').trim().toLowerCase();
  const items = q
    ? all.filter((h) =>
        !isEncryptedHistoryEntry(h) &&
        [h.src, h.dst, h.configName, h.lang]
          .some((v) => String(v || '').toLowerCase().includes(q))
      )
    : all;
  return { all, items, q };
}

function historyTimeText(ts) {
  /* 优先走 panel-core 的本地化时间：en/ja/zh-TW 用 Intl.DateTimeFormat，跨年带年份；
     zh（含缺省）由它返回与下面逐字一致的 MM-DD HH:mm。拿不到或抛错时回退内置实现，
     保证中文默认输出不发生任何变化。语言热切换后 applyLiveLocale → renderSettings →
     renderHistory 会整表重绘，这里自然跟随新语言。 */
  try {
    const lang = window.RTI18n?.currentPack?.()?.lang;
    const localized = window.RTPanelCore?.formatTimestamp?.(ts, lang);
    if (typeof localized === 'string' && localized) return localized;
  } catch { /* 落到内置格式 */ }
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/* 「重翻」用当前选中的配置重发这条记录里的原文（不是当时那条配置 ——
   用户的意图是「换了我现在的配置再试一次」）。 */
function redoHint(h) {
  const now = getConfig(state, state.activeConfigId);
  const was = h.configName || '';
  return now && was && now.name !== was
    ? T('opt_redo_with_hint', '用「$1$」重翻这条 (当时用的是「$2$」)', [now.name, was])
    : T('opt_redo_hint', '用当前配置重翻这条原文');
}

/** 单条历史记录 HTML。展开状态从 historyExpanded 缓存恢复（整表重绘 / 增量追加共用同一份模板）。 */
function historyItemHtml(h, idx) {
  if (isEncryptedHistoryEntry(h)) return lockedHistoryItemHtml(h, idx);
  const expandLabel = escapeHtml(T('opt_hist_expand', '展开'));
  const collapseLabel = escapeHtml(T('opt_hist_collapse', '收起'));
  const copyLabel = escapeHtml(T('opt_copy_this_translation', '复制这条译文'));
  const srcText = String(h.src || '');
  const dstText = String(h.dst || '');
  const hasSrc = srcText.trim().length > 0;
  const srcExpanded = historyBlockExpanded(h, 'src');
  const dstExpanded = historyBlockExpanded(h, 'dst');
  const metaParts = [
    `<span class="h-time">${escapeHtml(historyTimeText(h.ts))}</span>`,
    h.configName ? `<span class="h-cfg">${escapeHtml(h.configName)}</span>` : '',
    h.lang ? `<span class="h-lang">${escapeHtml(h.lang)}</span>` : ''
  ].filter(Boolean);
  const srcHtml = hasSrc
    ? `<div class="h-block h-src-block${srcExpanded ? ' is-expanded' : ''}"><div class="h-text h-src">${escapeHtml(srcText)}</div>` +
      `<button type="button" class="h-more" data-act="toggle-expand" data-block="src" aria-expanded="${srcExpanded ? 'true' : 'false'}" hidden>${srcExpanded ? collapseLabel : expandLabel}</button></div>`
    : '';
  const dstHtml =
    `<div class="h-block h-dst-block${dstExpanded ? ' is-expanded' : ''}"><div class="h-text h-dst">${escapeHtml(dstText)}</div>` +
    `<button type="button" class="h-more" data-act="toggle-expand" data-block="dst" aria-expanded="${dstExpanded ? 'true' : 'false'}" hidden>${dstExpanded ? collapseLabel : expandLabel}</button></div>`;
  const redoLabel = escapeHtml(redoHint(h));
  return (
    `<div class="history-item" data-hi="${idx}" data-hk="${escapeHtml(historyEntryKey(h))}">` +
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
}

/** 增量快路径：仅当 DOM 现有节点与快照一致、且新视图只是在头部 / 尾部新增时，
 *  插入新增 .history-item 并就地更新计数与「显示更多」剩余数；已有节点对象不重建，
 *  滚动位置 / 焦点 / 展开状态自然保留。返回 true 表示已处理（调用方不再整表重建）。 */
function tryIncrementalHistory(list, { all, items, q }) {
  const snap = lastHistoryRender;
  if (!snap) return false;
  // 搜索词 / 语言 / 条数上限任一变化都可能要求重排或重绘时间文案，回退整表。
  if (snap.q !== q || snap.lang !== currentHistoryLang()) return false;
  const max = Math.max(0, Number(state.settings.historyMax) || 0);
  if (snap.max !== max) return false;

  const domItems = [...list.querySelectorAll(':scope > .history-item')];
  const moreBtn = list.querySelector(':scope > [data-act="load-more"]');
  // DOM 结构必须与快照一致：只有条目 + 可选的「显示更多」按钮，数量与 data-hk 对得上。
  if (domItems.length !== snap.shownCount) return false;
  if (list.children.length !== domItems.length + (moreBtn ? 1 : 0)) return false;
  for (let i = 0; i < domItems.length; i++) {
    if (domItems[i].dataset.hk !== snap.sigs[i].key) return false;
  }

  // 旧视图必须作为连续块嵌在新视图里：头部新增 / 尾部追加 / 两者同时才放行；
  // 删除、重排、超上限截断、重翻改写都会让这里找不到连续块。
  const offset = findHistoryBlockOffset(snap.sigs, items);
  if (offset < 0) return false;

  const headAdd = offset;
  const tailAdd = items.length - offset - snap.sigs.length;
  // 旧列表当时已全部展示（没有「显示更多」窗口）时，尾部新条目直接挂出来；
  // 窗口模式下尾部新条目仍在「显示更多」之后，只更新剩余数。
  const wasFullyShown = snap.shownCount === snap.sigs.length;

  // 头部插入前记录首个旧节点的视口位置与滚动位置；插入后做滚动锚定，
  // 让用户正在看的内容不被顶走。滚动条本来就在顶部时不锚定，新条目自然露出来。
  const firstOld = domItems[0] || null;
  const prevScrollTop = list.scrollTop;
  const anchorTopBefore = firstOld ? firstOld.getBoundingClientRect().top : 0;

  const addedNodes = [];
  if (headAdd > 0) {
    const headHtml = items.slice(0, headAdd)
      .map((h) => historyItemHtml(h, all.indexOf(h))).join('');
    if (firstOld) firstOld.insertAdjacentHTML('beforebegin', headHtml);
    else list.insertAdjacentHTML('beforeend', headHtml);
    const allNow = [...list.querySelectorAll(':scope > .history-item')];
    addedNodes.push(...allNow.slice(0, headAdd));
  }

  if (tailAdd > 0 && wasFullyShown) {
    const tailItems = items.slice(offset + snap.sigs.length);
    const tailHtml = tailItems.map((h) => historyItemHtml(h, all.indexOf(h))).join('');
    if (moreBtn) moreBtn.insertAdjacentHTML('beforebegin', tailHtml);
    else list.insertAdjacentHTML('beforeend', tailHtml);
    const allNow = [...list.querySelectorAll(':scope > .history-item')];
    addedNodes.push(...allNow.slice(allNow.length - tailItems.length));
  }

  // 头部插入会让旧条目的 all 下标整体后移：按 DOM 顺序重新对齐 data-hi，
  // 事件委托 onHistoryAction 仍用它索引 state.history。
  const renderedNodes = [...list.querySelectorAll(':scope > .history-item')];
  renderedNodes.forEach((node, i) => {
    const h = items[i];
    if (h) node.dataset.hi = String(all.indexOf(h));
  });

  // 只对新增范围补图标 / 标签 / tooltip，不重扫已有节点。
  for (const node of addedNodes) prepareScope(node);

  if (headAdd > 0 && firstOld && prevScrollTop > 0) {
    const anchorTopAfter = firstOld.getBoundingClientRect().top;
    list.scrollTop = prevScrollTop + (anchorTopAfter - anchorTopBefore);
  }

  // 计数与「显示更多」剩余数（按钮节点保留，焦点不丢）。
  const renderedCount = renderedNodes.length;
  historyVisibleCount = Math.max(historyVisibleCount, renderedCount);
  const remaining = items.length - renderedCount;
  let btn = list.querySelector(':scope > [data-act="load-more"]');
  if (remaining > 0) {
    if (!btn) {
      btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'history-load-more';
      btn.dataset.act = 'load-more';
      list.appendChild(btn);
    }
    btn.textContent = T('opt_hist_load_more', '显示更多（剩余 $1$ 条）', [String(remaining)]);
  } else if (btn) {
    btn.remove();
  }

  lastHistoryRender = {
    q,
    lang: snap.lang,
    max,
    sigs: items.map(historyEntrySig),
    shownCount: renderedCount
  };
  return true;
}

function renderHistory() {
  clearTimeout(historySearchTimer);
  historySearchTimer = 0;
  const list = $('#history-list');
  if (!list) return;
  // 历史分类默认隐藏；切到该分类时再渲染，避免仅打开设置页就构建 200 条记录的重组件 DOM。
  if (list.closest('.set-group')?.hidden) return;
  const encWarn = $('#history-encrypt-warning');
  if (encWarn) {
    let warn = '';
    if (state.settings && state.settings.historyEncryption === true) {
      try {
        const encStatus = getHistoryEncryptionStatus();
        if (encStatus && (!encStatus.available || !encStatus.cryptoAvailable ||
            !encStatus.storageAvailable || encStatus.lastError)) {
          warn = T('opt_hist_encrypt_failed', '历史记录加密开启或迁移失败：密钥暂时不可用，记录仍按明文保存、没有丢失。请稍后重试；若多次失败，请检查浏览器是否允许本扩展使用 IndexedDB。') +
            (encStatus.lastError ? ' (' + encStatus.lastError + ')' : '');
        }
      } catch { /* 状态查询失败不影响历史列表渲染 */ }
    }
    encWarn.hidden = !warn;
    encWarn.textContent = warn;
  }
  const { all, items, q } = getHistoryView();

  const countEl = $('#history-count');
  if (countEl) {
    countEl.textContent = q && all.length
      ? T('opt_history_count_match', '匹配 $1$ / 共 $2$ 条', [String(items.length), String(all.length)])
      : T('opt_history_count_all', '$1$ 条', [String(all.length)]);
  }
  const clearBtn = $('#btn-clear-history');
  if (clearBtn) clearBtn.disabled = all.length === 0;

  // 清掉已删除记录的失效展开缓存（增量路径只增不删，这里是兜底；整表路径同样需要）。
  pruneHistoryExpanded();
  for (const tip of list.querySelectorAll('mdui-tooltip')) {
    if (tip.open) tip.open = false;
  }

  // 大列表走真虚拟滚动（sizer + 绝对定位 + 节点回收）；小数据保持原增量 / 整表路径，DOM 完全不变。
  if (items.length >= VIRTUAL_LIST_THRESHOLD) {
    renderHistoryVirtual(list, { all, items, q });
    return;
  }
  if (historyVList) { historyVList.deactivate(); historyVList = null; }

  // 增量快路径：纯头部 / 尾部新增时只插节点，保留已有 DOM、滚动、焦点与展开状态。
  if (tryIncrementalHistory(list, { all, items, q })) {
    requestAnimationFrame(() => updateHistoryExpanders());
    return;
  }

  // 整表 innerHTML 重建前先采集当前 DOM 的展开状态（搜索 / 删除 / 重排 / 语言切换 /
  // 清空 / 超上限截断等不满足增量条件的变更都走这里）。
  const harvestedByIndex = harvestHistoryExpanded(list);

  if (!all.length) {
    list.innerHTML = '<p class="hint history-empty">' + inline(T('opt_hist_empty', '暂无翻译记录。')) + '</p>';
    lastHistoryRender = null;
    return;
  }
  if (!items.length) {
    list.innerHTML = '<p class="hint">' + inline(T('opt_hist_nomatch_a', '没有匹配「')) + escapeHtml(q) + inline(T('opt_hist_nomatch_b', '」的记录。')) + '</p>';
    lastHistoryRender = null;
    return;
  }

  const shown = items.slice(0, historyVisibleCount);
  // 无 id 旧记录重翻后 key 会变（ts/configName 被更新）：用采集到的「下标 + 原文一致」
  // 把展开态迁移到新 key；有 id 的记录 key 稳定，走不到这里。
  for (const h of shown) {
    const key = historyEntryKey(h);
    if (historyExpanded.has(key)) continue;
    const fb = harvestedByIndex.get(all.indexOf(h));
    if (fb && fb.kinds.size && fb.src === String(h.src || '')) {
      historyExpanded.set(key, new Set(fb.kinds));
    }
  }
  const remaining = items.length - shown.length;
  list.innerHTML = shown.map((h) => historyItemHtml(h, all.indexOf(h))).join('');

  if (remaining > 0) {
    const more = document.createElement('button');
    more.type = 'button';
    more.className = 'history-load-more';
    more.dataset.act = 'load-more';
    more.textContent = T('opt_hist_load_more', '显示更多（剩余 $1$ 条）', [String(remaining)]);
    list.appendChild(more);
  }

  prepareScope(list, { force: true });
  lastHistoryRender = {
    q,
    lang: currentHistoryLang(),
    max: Math.max(0, Number(state.settings.historyMax) || 0),
    sigs: items.map(historyEntrySig),
    shownCount: shown.length
  };
  requestAnimationFrame(() => updateHistoryExpanders());
}

/** 历史列表虚拟滚动控制器（仅大列表启用）。 */
let historyVList = null;
/** 控制器只创建一次，行构造 / patch 闭包读这份每次渲染刷新的 all（data-hi 必须是 all 下标）。 */
let historyVirtualAll = [];
let historyVirtualPrevAllKeys = [];
let historyVirtualMeta = { q: null, lang: '', max: 0 };

/** 若 prevKeys 作为连续块完整出现在 nextKeys 中，返回其起始下标；否则 -1。
 *  用于区分「头部前插」（块整体后移）与搜索 / 删除 / 重排（序列被破坏）。 */
function findKeyBlockOffset(prevKeys, nextKeys) {
  if (!prevKeys.length || prevKeys.length > nextKeys.length) return -1;
  const first = prevKeys[0];
  for (let start = 0; start + prevKeys.length <= nextKeys.length; start++) {
    if (nextKeys[start] !== first) continue;
    let ok = true;
    for (let i = 1; i < prevKeys.length; i++) {
      if (nextKeys[start + i] !== prevKeys[i]) { ok = false; break; }
    }
    if (ok) return start;
  }
  return -1;
}

/** 把一条历史行同步到外层复用节点：data-hi 随头部插入整体后移必须每次对齐；
 *  内容指纹变化（重翻写回）时返回一个全新行节点，由虚拟器整节点替换（不能用 el.innerHTML
 *  拆子节点：行内 mdui-tooltip/dropdown 被拆时会在 disconnectedCallback 里触发 mdui 的
 *  ResizeObserver unobserve coArr 异常）。展开态由 historyItemHtml 读 historyExpanded 缓存恢复。 */
function syncHistoryVirtualRow(el, h) {
  const idx = historyVirtualAll.indexOf(h);
  const tpl = document.createElement('template');
  tpl.innerHTML = historyItemHtml(h, idx).trim();
  const fresh = tpl.content.firstElementChild;
  if (!fresh) return null;
  const fp = historyEntryFingerprint(h);
  if (el._histFp !== fp) {
    fresh._histFp = fp;
    prepareScope(fresh);
    return fresh;
  }
  // 内容未变：仅对齐可能因头部前插而后移的 data-hi / data-hk（节点复用、不重建）。
  el.dataset.hi = fresh.dataset.hi || '';
  el.dataset.hk = fresh.dataset.hk || '';
  return null;
}

/** 历史列表虚拟滚动：在「已加载前缀」(historyVisibleCount) 内做视口窗口回收。
 *  行仍由 historyItemHtml 生成，事件委托 onHistoryAction / 重翻 / 复制 / 展开都不变。 */
function renderHistoryVirtual(list, { all, items, q }) {
  historyVirtualAll = all;
  const max = Math.max(0, Number(state.settings.historyMax) || 0);
  const lang = currentHistoryLang();
  const loadedCount = Math.min(items.length, Math.max(historyVisibleCount, HISTORY_PAGE_SIZE));
  historyVisibleCount = loadedCount;
  const loaded = items.slice(0, loadedCount);
  const remaining = items.length - loadedCount;

  // 结构 / 滚动模式判定（基于完整过滤序列，避免前缀截断误判）。
  const nextAllKeys = items.map(historyEntryKey);
  let mode = 'keep';
  if (!historyVirtualPrevAllKeys.length ||
      historyVirtualMeta.q !== q || historyVirtualMeta.lang !== lang || historyVirtualMeta.max !== max) {
    mode = 'top';
  } else {
    const offset = findKeyBlockOffset(historyVirtualPrevAllKeys, nextAllKeys);
    if (offset > 0) mode = 'anchor';
    else if (offset < 0) mode = 'top';
  }
  historyVirtualPrevAllKeys = nextAllKeys;
  historyVirtualMeta = { q, lang, max };

  if (!historyVList) {
    // 从非虚拟路径（搜索 / 小数据）首次或重新进入虚拟时，清掉旧的整表 / 增量节点，
    // 避免孤儿行与虚拟窗口行叠加（控制器只回收它自己创建的节点）。
    list.innerHTML = '';
    historyVList = createVirtualList(list, {
      keyOf: (h) => historyEntryKey(h),
      estimateHeight: () => 96,
      buildRow: (h) => {
        const tpl = document.createElement('template');
        tpl.innerHTML = historyItemHtml(h, historyVirtualAll.indexOf(h)).trim();
        const el = tpl.content.firstElementChild;
        el._histFp = historyEntryFingerprint(h);
        prepareScope(el);
        return el;
      },
      patchRow: (el, h) => syncHistoryVirtualRow(el, h),
      createFooter: () => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'history-load-more';
        b.dataset.act = 'load-more';
        return b;
      },
      bottomPad: 16,
      rowGap: 8,
      onAfterRender: () => requestAnimationFrame(() => updateHistoryExpanders())
    });
    historyVList.activate();
  }

  if (mode === 'anchor') historyVList.captureAnchor();
  historyVList.setItems(loaded);
  const footer = historyVList.footer;
  if (footer) {
    if (remaining > 0) {
      footer.hidden = false;
      footer.textContent = T('opt_hist_load_more', '显示更多（剩余 $1$ 条）', [String(remaining)]);
    } else {
      footer.hidden = true;
    }
  }
  historyVList.renderNow(mode === 'top' ? { scrollTop: 0 } : {});
  lastHistoryRender = {
    q,
    lang,
    max,
    sigs: items.map(historyEntrySig),
    shownCount: loadedCount
  };
}

/** 「显示更多」只追加下一页的新条目：不重建已有节点，展开状态 / 滚动位置 / 焦点都不丢。 */
function appendHistoryPage() {
  const list = $('#history-list');
  if (!list || !state) return;
  const { all, items, q } = getHistoryView();
  // 虚拟模式：「显示更多」只扩大已加载前缀，视口窗口由控制器回收，不做手工 insertAdjacentHTML。
  if (historyVList && historyVList.active) {
    historyVisibleCount = Math.min(items.length, historyVisibleCount + HISTORY_PAGE_SIZE);
    renderHistory();
    return;
  }
  const currentCount = list.querySelectorAll('.history-item').length;
  const next = items.slice(currentCount, currentCount + HISTORY_PAGE_SIZE);
  if (!next.length) return;
  historyVisibleCount = Math.max(historyVisibleCount, currentCount + next.length);
  const moreBtn = list.querySelector('[data-act="load-more"]');
  const html = next.map((h) => historyItemHtml(h, all.indexOf(h))).join('');
  if (moreBtn) {
    moreBtn.insertAdjacentHTML('beforebegin', html);
  } else {
    list.insertAdjacentHTML('beforeend', html);
  }
  const added = [...list.querySelectorAll('.history-item')].slice(currentCount, currentCount + next.length);
  // 只对新增范围补图标 / 标签 / tooltip，不重扫已有节点。
  for (const node of added) prepareScope(node);
  // 同步增量快照：下一次 storage 增量前插时，DOM 数量与过滤视图要对得上。
  if (lastHistoryRender) {
    lastHistoryRender = {
      q,
      lang: currentHistoryLang(),
      max: lastHistoryRender.max,
      sigs: items.map(historyEntrySig),
      shownCount: currentCount + next.length
    };
  }
  const remaining = items.length - currentCount - next.length;
  if (moreBtn) {
    if (remaining > 0) {
      moreBtn.textContent = T('opt_hist_load_more', '显示更多（剩余 $1$ 条）', [String(remaining)]);
      // 按钮未被重建，焦点本就留在它上面；显式兜底，避免部分浏览器在插入兄弟节点后丢焦点。
      try { moreBtn.focus({ preventScroll: true }); } catch { /* 忽略 */ }
    } else {
      moreBtn.remove();
      // 最后一页加载完：把焦点交给新追加最后一条的「重翻」钮，键盘用户不丢上下文。
      // mdui-button-icon 首次渲染前 focus() 可能是空操作，用 focusWhenReady 等它就绪。
      const lastRedo = added[added.length - 1]?.querySelector('[data-act="redo"]');
      try { focusWhenReady(lastRedo, { preventScroll: true }); } catch { /* 忽略 */ }
    }
  }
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
  if (e.target.closest('[data-act="load-more"]')) {
    appendHistoryPage();
    return;
  }
  const expandBtn = e.target.closest('.h-more');
  if (expandBtn) {
    const block = expandBtn.closest('.h-block');
    if (block) {
      const expanded = block.classList.toggle('is-expanded');
      expandBtn.textContent = T(expanded ? 'opt_hist_collapse' : 'opt_hist_expand', expanded ? '收起' : '展开');
      expandBtn.setAttribute('aria-expanded', String(expanded));
      // 实时写缓存：之后任何整表重绘（搜索 / 重翻 / 切语言）都能恢复这条展开状态。
      const item = expandBtn.closest('.history-item');
      const kind = block.classList.contains('h-src-block') ? 'src'
        : block.classList.contains('h-dst-block') ? 'dst' : '';
      if (item?.dataset.hk && kind) setHistoryBlockExpandedKey(item.dataset.hk, kind, expanded);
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
      const srcText = String(h.src || '');
      const detect = globalThis.RTLangDetect;
      let effectiveTarget = state.settings.targetLang || '';
      const secondLang = String(state.settings.secondLang || '').trim().toUpperCase();
      if (detect && secondLang && secondLang !== 'OFF') {
        try {
          effectiveTarget = detect.resolveTargetLang(
            state.settings.targetLang, state.settings.secondLang, await detect.detectLang(srcText)
          );
        } catch (_) {}
      }
      const vars = buildVars(state, srcText, {}, effectiveTarget);
      const requestText = requestTemplateFor(cfg, {});
      const r = await localizeResult(await runRequest({
        requestText,
        adapter: cfg.adapter,
        vars,
        path: cfg.path,
        responseMode: cfg.responseMode,
      }), T);
      if (r && r.text) {
        const entryId = h.id || '';
        const entryTs = h.ts;
        const entrySrc = h.src;
        /* 只改匹配到的那条记录；翻译记录可能同时被后台追加，不能整份数组覆盖。 */
        await updateHistoryEntry(
          h.id ? { id: h.id } : { ts: h.ts, src: h.src, configName: h.configName },
          { dst: String(r.text).slice(0, 5000), configName: cfg.name, lang: effectiveTarget, ts: Date.now() },
          state
        );
        renderHistory();
        // 列表重画会替换掉原按钮，把焦点还给同一条记录的重翻钮（键盘连续重翻不丢位置）。
        const idx = (state.history || []).findIndex((x) => (entryId ? x.id === entryId : x.ts === entryTs && x.src === entrySrc));
        let nextBtn = idx >= 0 ? document.querySelector('#history-list .history-item[data-hi="' + idx + '"] [data-act="redo"]') : null;
        if (!nextBtn && idx >= 0 && historyVList && historyVList.active) {
          // 目标行在虚拟窗口外：先滚入视口并立即渲染，再把焦点还给重翻钮。
          historyVList.ensureKeyVisible(historyEntryKey(state.history[idx]));
          historyVList.renderNow();
          nextBtn = document.querySelector('#history-list .history-item[data-hi="' + idx + '"] [data-act="redo"]');
        }
        try { nextBtn?.focus({ preventScroll: true }); } catch { /* ignore */ }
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
  const { svg, reason, reasonKey } = parseTriggerSvg(raw);
  els.trigSvgMsg.hidden = false;
  els.trigSvgMsg.className = 'trig-svg-msg' + (svg ? ' ok' : ' bad');
  els.trigSvgMsg.textContent = svg
      ? T('opt_icon_used', '这段用上了')
      : T('opt_icon_not_used', '这段没用上 —— ') + (reasonKey ? T(reasonKey, reason) : reason) + T('opt_icon_not_used_tail', '。修正前，网页按钮使用默认翻译图标。');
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
  // 和真实 content-dom 的 applyZoom() 一样按 1/zoom 反向补偿：设置页被放大时
  // 卡片里的按钮物理尺寸保持不变，而不是跟着页面一起变大变小。
  const z = Math.min(5, Math.max(0.25, Number(pvZoomFactor) || 1));
  const k = 1 / z;
  // 非法 / 空输入会被 parseTriggerSvg 拦成空串；此时和网页上的真按钮一样，
  // resolveTriggerAppearance 给回默认翻译图标（defaultIcon=true），预览必须照实画出来。
  const customSvg = parseTriggerSvg(state.settings.triggerSvg).svg;
  for (const preview of document.querySelectorAll('.choice-trigger')) {
    preview.style.setProperty('--choice-trigger-size', (size * k).toFixed(2) + 'px');
    const preset = preview.dataset.previewStyle;
    const { id, markup, defaultIcon, followsPalette } = resolveTriggerAppearance(
      preset || state.settings.triggerStyle, customSvg, state.settings.triggerSvgFollowPalette
    );
    const root = ensurePreviewRoot(preview);
    const el = root.querySelector('.rt-trigger');
    el.className = 'rt-trigger s-' + id + (light ? ' light' : '');
    el.classList.toggle('default-icon', defaultIcon);
    el.classList.toggle('follows-palette', followsPalette);
    el.style.setProperty('--rt-tr-size', (size * k).toFixed(2) + 'px');
    el.style.setProperty('--rt-tr-radius', id === 'badge' ? (size * 0.29 * k).toFixed(2) + 'px' : '50%');
    el.style.setProperty('--rt-tr-font', (size * 0.47 * k).toFixed(2) + 'px');
    const icon = markup;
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
  bindTtsSettings();
  bindCodeEditor(els.panelCss, 'css', T);
  bindCodeEditor(els.trigSvg, 'svg', T);
  bindCodeEditor($('#s-tts-custom-request'), 'request', T);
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
  /* 搜索框：输入即过滤。记录少时同步更新；大列表（>50 条）才轻量防抖，避免逐键重建整表。 */
  const histSearch = $('#history-search');
  if (histSearch) {
    const onHistorySearch = () => {
      clearTimeout(historySearchTimer);
      const count = Array.isArray(state.history) ? state.history.length : 0;
      if (count <= 50) {
        renderHistory();
      } else {
        historySearchTimer = setTimeout(() => {
          historySearchTimer = 0;
          renderHistory();
        }, 150);
      }
    };
    histSearch.addEventListener('input', onHistorySearch);
    histSearch.addEventListener('clear', () => renderHistory());
  }
  // 绑定也走同一张表 —— 加设置只改 SETTING_MAP 一行
  for (const row of SETTING_MAP) {
    const el = $(row.sel);
    const isMultiChoice = el.tagName === 'MDUI-SELECT' && (el.multiple || el.hasAttribute('multiple'));
    const isSingleChoice = !isMultiChoice && (el.tagName === 'MDUI-SELECT' || el.tagName === 'MDUI-SEGMENTED-BUTTON-GROUP');
    const isChangeDriven = isSingleChoice || isMultiChoice || el.tagName === 'MDUI-SWITCH' || el.tagName === 'MDUI-CHECKBOX';
    el.addEventListener(isChangeDriven ? 'change' : 'input', async () => {
      let nextMulti = null;
      if (isMultiChoice) {
        nextMulti = keepMultiValue(el);
        if (!nextMulti) return;
      } else if (isSingleChoice && !keepSingleValue(el, String(row.load(state.settings[row.key])))) return;
      if (row.beforeSave && !(await row.beforeSave(el))) return;
      state.settings[row.key] = row.save(el, nextMulti);
      scheduleSave();
      if (row.after) row.after();
      /* 影响面板外观的那几项，改一下就把预览重画一遍 ——
         比给每条单独挂 after 省事，也不会漏（kniph 2026-10-17 要的实时预览）。 */
      if (PREVIEW_KEYS.has(row.key)) renderPanelPreview();
    });
  }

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
  const PANEL_CSS_GLASS = `/* ═══════════════════════════════════════════════════════════════
   从「划词翻译（hcfy）」那套自定义 CSS 移植过来，适配 RequestTranslate。
   用法：设置页 →「面板」→「自定义面板样式（CSS）」→ 整段粘贴。

   移植说明（原选择器 → 本插件的选择器）：
     #translate-panel            → #rt-panel
     #popper-container（模糊+底色+圆角） → #rt-panel 自己（本插件没有外层壳）
     #translate-panel .header    → .rt-head         悬停才展开
     .header .left / .right      → .rt-cfg / .rt-lang / .rt-actions   随之淡入
     .quick-links                → .rt-acts         悬停才展开
     .legend                     → .rt-foot         悬停才展开
     .source-text                → .rt-src
     .general-result p           → .rt-slot-b
     .result-block               → .rt-slot
     #popper-container svg       → .rt-btn svg / .rt-act svg / .rt-select-button svg
     .body::-webkit-scrollbar    → .rt-out / .rt-src / .rt-diag
     .drag-block user-select     → .rt-head（本来就是拖动面）
   无对应、已跳过：#translate-btn（划词图标在另一个 shadow root，
                     用户 CSS 进不去）、.phonetic-item、.dict、.arrow、
                     .result-block h6、.fixed
   ═══════════════════════════════════════════════════════════════ */

#rt-panel {
  /* 面板本体：原文件是把「模糊 + 0.7 黑 + 8px 圆角」放在 #popper-container 上的，
     本插件没有外层壳，所以直接落在面板上 */
  background: rgba(0, 0, 0, .70) !important;
  -webkit-backdrop-filter: blur(5px);
  backdrop-filter: blur(5px);
  border-radius: 8px !important;

  /* .bp4-card { box-shadow: none } */
  border: 0 !important;
  box-shadow: none !important;

  padding-bottom: 0;

  /* 底色固定成深色的，所以文字色也固定成浅色，深浅两套主题共用一份 */
  --rt-bg: transparent;
  --rt-bg-head: transparent;
  --rt-bg-sub: transparent;
  --rt-bg-diag: transparent;
  --rt-text: #ededed;
  --rt-text-dim: #aaa;
  --rt-text-out: #ccc;
  --rt-text-foot: #999;
  --rt-placeholder: #8a8a8a;
  --rt-border: transparent;
  --rt-border-soft: rgba(255, 255, 255, .08);
  --rt-slot-line: rgba(255, 255, 255, .08);
  --rt-hover: rgba(255, 255, 255, .10);
  --rt-scroll: transparent;
}

/* 深色主题里原本的圆角/描边阴影也一并压掉（原文件在这两块是空注释） */
#rt-panel[data-rt-theme="light"] {
  background: rgba(0, 0, 0, .70) !important;
  border: 0 !important;
  box-shadow: none !important;
  --rt-text: #ededed;
  --rt-text-dim: #aaa;
  --rt-text-out: #ccc;
  --rt-text-foot: #999;
  --rt-placeholder: #8a8a8a;
  --rt-border: transparent;
  --rt-border-soft: rgba(255, 255, 255, .08);
  --rt-slot-line: rgba(255, 255, 255, .08);
  --rt-hover: rgba(255, 255, 255, .10);
}

/* ---- 1. 顶栏：默认收起，鼠标进面板才展开 ---- */
#rt-panel .rt-head {
  box-sizing: border-box;
  height: 0;
  padding: 0 6px 0 8px;
  overflow: hidden;
  border-bottom: 0 !important;
  background: transparent !important;
  user-select: none;
  -webkit-user-select: none;
  transition: height .4s cubic-bezier(.2, 0, 0, 1), padding .4s cubic-bezier(.2, 0, 0, 1);
}
#rt-panel:hover .rt-head,
#rt-panel:has(:focus-visible) .rt-head {
  height: 46px;
  padding: 8px 5px 6px;
}

/* 顶栏里的控件随之淡入（原 .header .left / .right） */
#rt-panel .rt-head > * {
  opacity: 0;
  transition: opacity .3s;
}
#rt-panel:hover .rt-head > *,
#rt-panel:has(:focus-visible) .rt-head > * {
  opacity: 1;
}

/* 顶栏两个下拉：原来就是透明底、无边框，只留文字和灰色箭头 */
#rt-panel .rt-select-button {
  background: transparent !important;
  border-color: transparent !important;
  box-shadow: none !important;
  color: #ddd !important;
}
#rt-panel .rt-select-button:hover { background: rgba(255, 255, 255, .10) !important; }
#rt-panel .rt-select-button[aria-expanded="true"] {
  border-color: var(--rt-accent) !important;
  box-shadow: inset 0 0 0 1px var(--rt-accent) !important;
}

/* ---- 2. 每条译文的操作条（原 .quick-links）：默认高度 0，指针进这条才展开 ---- */
#rt-panel .rt-acts {
  box-sizing: border-box;
  height: 0;
  margin-top: 0 !important;
  overflow: hidden;
  opacity: 0;
  transition: height .4s cubic-bezier(.2, 0, 0, 1), opacity .3s, margin-top .4s cubic-bezier(.2, 0, 0, 1);
}
#rt-panel .rt-slot:hover .rt-acts,
#rt-panel .rt-acts:hover,
#rt-panel .rt-slot:has(:focus-visible) .rt-acts {
  height: 32px;
  margin-top: .35em !important;
  opacity: 1;
}

/* 某条译文的详情展开时，只把**这一条**的操作条留住 ——
   否则 ⓘ 会跟着操作条一起收起，想再点一下关掉它还得把鼠标挪回那条译文；
   用 aria-expanded 定位到"是哪一条"，别的条不会被带出来。 */
#rt-panel .rt-slot:has(.rt-act.rt-detail[aria-expanded="true"]) .rt-acts {
  height: 32px;
  margin-top: .35em !important;
  opacity: 1;
}

/* 操作图标统一压成 #999，指针上去才亮（#popper-container svg { color: #999 }） */
#rt-panel .rt-act { color: #999 !important; }
#rt-panel .rt-act:hover { color: #eee !important; background: rgba(255, 255, 255, .10) !important; }
#rt-panel .rt-btn svg,
#rt-panel .rt-act svg,
#rt-panel .rt-select-button svg { color: #999; }

/* ---- 3. 底部那行状态（原 .legend）：默认 0 高，悬停展开 ---- */
#rt-panel .rt-foot {
  box-sizing: border-box;
  height: 0;
  padding: 0 16px;
  overflow: hidden;
  opacity: 0;
  border: 0;
  background: transparent !important;
  transition: height .4s cubic-bezier(.2, 0, 0, 1), padding .4s cubic-bezier(.2, 0, 0, 1), opacity .3s;
}
#rt-panel:hover .rt-foot,
#rt-panel .rt-foot:has(:focus-visible) {
  /* 高度按小字号算出来，字号调大也不会把这一行截断 */
  height: calc(var(--rt-fs-xs, 14px) * 1.7 + 13px);
  padding: 4px 16px 8px;
  opacity: 1;
}

/* ---- 4. 原文 / 译文（.source-text #aaa、.general-result p #ccc） ---- */
#rt-panel .rt-src {
  color: #aaa !important;
  border-bottom-color: rgba(255, 255, 255, .08) !important;
}
#rt-panel .rt-out { color: #ccc !important; }
#rt-panel .rt-slot-b { color: #ccc !important; }
#rt-panel .rt-slot-name { color: #ddd !important; }
#rt-panel .rt-slot-st { color: #8a8a8a; }
#rt-panel .rt-slot-x { color: #999; opacity: .5; }

/* ---- 5. 槽位（原 .result-block）：4px 内边距、8px 圆角、无底色 ---- */
#rt-panel .rt-slot {
  padding: 4px;
  border-radius: 8px;
  background: transparent;
}
/* 第一条槽位不需要再垫一层，避免原文和译文之间空出双份间距 */
#rt-panel .rt-out > .rt-slot { margin: 0 !important; }
#rt-panel .rt-slot + .rt-slot::before {
  background: rgba(255, 255, 255, .08) !important;
}

/* ---- 6. 滚动条全部藏掉（原 .body { scrollbar-width: none }） ---- */
#rt-panel .rt-out,
#rt-panel .rt-src,
#rt-panel .rt-diag {
  -ms-overflow-style: none;
  scrollbar-width: none;
}
#rt-panel .rt-out::-webkit-scrollbar,
#rt-panel .rt-src::-webkit-scrollbar,
#rt-panel .rt-diag::-webkit-scrollbar {
  display: none;
}

/* ---- 7. 诊断区：跟着面板一起透，去掉自己的底色 ---- */
#rt-panel .rt-diag {
  background: transparent !important;
  border-top-color: rgba(255, 255, 255, .08) !important;
  color: #999;
}

/* ---- 8. 下拉菜单：同一份 0.7 黑 + 模糊 ---- */
.rt-select-menu {
  background: rgba(0, 0, 0, .82) !important;
  border-color: rgba(255, 255, 255, .10) !important;
  border-radius: 8px !important;
  box-shadow: none !important;
  -webkit-backdrop-filter: blur(5px);
  backdrop-filter: blur(5px);
}
.rt-select-option { color: #ddd; }
.rt-select-option:hover,
.rt-select-option:focus-visible {
  background: rgba(255, 255, 255, .10) !important;
  color: #fff;
}

/* ---- 9. 配置名行（配置名 + × + 状态）：默认收起，指针进这条译文才展开。
        位置和原版完全一样：配置名在左、× 紧跟其后、状态靠右；
        这里只做高度折叠，不动任何子元素的排版 ---- */
#rt-panel .rt-slot-h {
  box-sizing: border-box;
  height: 0;
  margin-bottom: 0 !important;
  overflow: hidden;
  opacity: 0;
  transition: height .4s cubic-bezier(.2, 0, 0, 1), margin-bottom .4s cubic-bezier(.2, 0, 0, 1), opacity .3s;
}
#rt-panel .rt-slot:hover .rt-slot-h,
#rt-panel .rt-slot:has(:focus-visible) .rt-slot-h {
  /* 这一行的自然高度：正文字号(1.04×--rt-fs) × .72 × 行高 1.6，字号调大也撑得住 */
  height: calc(var(--rt-fs, 20px) * .72 * 1.04 * 1.6);
  margin-bottom: .25em !important;
  opacity: 1;
}

/* ═══════════════════════════════════════════════════════════════
   可选：原文件里 .query-text { display: none } 是把「原文」整块藏掉的。
   本插件的原文是可切换的（顶栏那只眼睛），所以默认保留、只压成灰字；
   想跟原版一样彻底不显示，把下面两行前的注释去掉即可
   （代价：眼睛按钮就没作用了）。
   ═══════════════════════════════════════════════════════════════ */
/*
#rt-panel .rt-src { display: none !important; }
*/`;

  const setPanelCss = (value) => {
    els.panelCss.value = value;
    els.panelCss.dispatchEvent(new Event('input', { bubbles: true }));
  };
  const panelCssExamples = new Map([
    ['warm', PANEL_CSS_WARM],
    ['glass', PANEL_CSS_GLASS]
  ]);
  for (const event of ['open', 'close']) {
    els.panelCssExamples.addEventListener(event, (e) => {
      if (e.target === els.panelCssExamples) {
        els.btnPanelCssExamples.setAttribute('aria-expanded', String(event === 'open'));
      }
    });
  }
  els.panelCssExamples.addEventListener('click', async (e) => {
    const css = panelCssExamples.get(e.target.closest('mdui-menu-item')?.value);
    if (!css) return;
    els.panelCssExamples.open = false;
    const current = els.panelCss.value;
    if (current === css) return;
    if (current.trim() && !await confirmAction(
      () => T('opt_panel_css_replace', '替换自定义面板样式？'),
      () => T('opt_panel_css_replace_description', '插入示例会覆盖编辑器中已有的 CSS。'),
      () => T('opt_panel_css_replace_action', '替换')
    )) return;
    if (els.panelCss.value === current) setPanelCss(css);
  });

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
    const varEntries = parsed.vars && typeof parsed.vars === 'object' ? Object.entries(parsed.vars) : [];
    const secretCount = varEntries.filter(([k, v]) => isSecretVar(k) && String(v || '').trim()).length;
    const ocrCount = Array.isArray(parsed.ocr && parsed.ocr.providers) ? parsed.ocr.providers.length : 0;
    const importHosts = [...new Set(parsed.configs.map((c) => requestHostOf(c.request || '')).filter(Boolean))];
    const riskExtra = T('opt_import_risk_extra', '该文件包含 $1$ 个变量（其中 $2$ 个是疑似密钥）和 $3$ 条 OCR 配置；所选配置可能把你的变量/密钥发送到这些域名：$4$。请只导入可信来源的配置。', [
      varEntries.length, secretCount, ocrCount, importHosts.length ? importHosts.join('、') : T('opt_import_nohost', '（未填写地址）')
    ]);
    const showRisk = () => {
      riskEl.textContent = settingHelp(mergeBox.checked ? 'opt_import_merge_info' : 'opt_set_112') + '\n' + riskExtra;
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

  /* 浏览器语言探测提示：当前没有已装语言包时，按浏览器 UI 语言提示可去上方语言菜单下载
     对应语言包。只在初始化时探测一次、只提示不联网、不自动下载；菜单打开时的 probeOnce
     仍独立触发，互不阻塞。已有语言包（cur.lang）时不提示。 */
  if (!cur?.lang && typeof api.detectLanguage === 'function') {
    Promise.resolve()
      .then(() => api.detectLanguage())
      .then((obj) => {
        const code = obj && obj.code;
        if (code === 'en' || code === 'ja' || code === 'zh-TW') {
          say(T('opt_ui_detect_lang', '检测到你的浏览器语言是 $1$，可在上方语言菜单下载对应的语言包。', [obj.tag || obj.code]), false, true);
        }
      })
      .catch(() => { /* 探测不可用 / 抛错时静默，不影响设置页 */ });
  }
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
    for (const p of (shared.ocr && shared.ocr.providers) || []) {
      templates.push(p.request);
      if (p.apiKey) {
        p.apiKey = '';
        cleared += 1;
      }
    }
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
      if (file.size > 5 * 1024 * 1024) {
        await showActionDialog(() => T('opt_set_110', '导入'), () => T('opt_import_too_large', '导入失败：文件超过 5MB 上限'));
        return;
      }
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
      if (parsed.configs.length > 200) {
        await showActionDialog(() => T('opt_set_110', '导入'), () => T('opt_import_too_many', '导入失败：配置数量超过 200 条上限'));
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
  const changed = (a, b) => !sameStateValue(a, b);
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
  // 保存前再归一化一次历史保留天数（0..3650 整数，0=不按时间清理）；
  // store.loadState / importState 也会归一化，这里是设置页输入路径的兜底。
  try { normalizeHistoryDays(state.settings); } catch { /* 归一化失败不阻塞保存 */ }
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
  $('#ocr-direct-tools').hidden = !direct || !hasConfigs;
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

/** 第二语言候选：不启用 + 当前语言代码表（默认 EN）。 */
function fillSecondLangOptions() {
  if (!els.secondLang) return;
  setSelectItems(els.secondLang, [
    { value: 'off', text: T('opt_second_lang_off', '不启用') },
    ...currentLangMap().filter(row => FILTER_LANGS.includes(row.code))
      .map(row => ({ value: row.code, text: row.name }))
  ]);
}

function renderSecondLang() {
  if (!els.secondLang) return;
  let cur = String(state.settings.secondLang || '').trim().toUpperCase();
  if (!FILTER_LANGS.includes(cur)) {
    const base = cur.split('-')[0];
    if (cur !== 'ZH-HANS' && cur !== 'ZH-HANT' && FILTER_LANGS.includes(base)) cur = base;
    else cur = 'off';
  }
  const items = [...els.secondLang.querySelectorAll('mdui-menu-item')];
  if (!items.some((o) => o.value === cur)) {
    els.secondLang.appendChild(newMenuItem(cur, cur === 'off' ? T('opt_second_lang_off', '不启用') : targetDisplayOf(cur)));
  }
  for (const opt of els.secondLang.querySelectorAll('mdui-menu-item')) {
    opt.textContent = opt.value === 'off' ? T('opt_second_lang_off', '不启用') : targetDisplayOf(opt.value);
  }
  setSingleValue(els.secondLang, cur);
}

/** 文本筛选的「忽略语言」候选：只列能按文字特征识别的语言，顺序跟随语言代码表。 */
function fillIgnoreLangOptions() {
  if (!els.ignoreLangs) return;
  const items = orderedLangCodes(state.settings && state.settings.langOrder)
    .filter((code) => FILTER_LANGS.includes(code))
    .map((code) => ({ value: code, text: targetDisplayOf(code) }));
  setSelectItems(els.ignoreLangs, items);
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
  renderTtsSettings();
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
function clampInputNumber(el, fallback, min, max, decimals = 0) {
  const raw = String(el.value ?? '').trim();
  const n = Number(raw);
  if (!raw || !Number.isFinite(n)) return fallback;
  const factor = 10 ** decimals;
  return Math.min(max, Math.max(min, Math.round(n * factor) / factor));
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
  fillSecondLangOptions();
  renderSecondLang();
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
