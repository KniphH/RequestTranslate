/**
 * popup：配置快切 + 手动翻译
 */

import { loadState, updateState, sameStateValue, buildVars, getConfig, commitStateOperation } from './lib/store.js';
import './lib/lang-detect.js';
import { sniffImageMime, toDataUrl } from './lib/clipboard.js';
import { orderedLangCodes, langDisplayName } from './lib/template.js';
import { maskRequest, runRequest } from './lib/engine.js';
import { redactUrlQuery } from './lib/redact.js';
import { requestFields } from './lib/request-fields.js';
import { enrichEnPack } from './lib/i18n-msg.js';

/* store.js 已副作用导入 lib/protocol.js；弹窗只用其中的消息 type / reason。 */
const { MSG: PROTO_MSG, REASON: PROTO_REASON } = globalThis.RTProtocol;

import { setSelectItems, keepSingleValue, syncTooltips, bindClippedTextTooltip, showSnackbar, setCollapseOpen, bindCollapseA11y, bindAdaptiveSelectMenus } from './lib/mdui-helpers.js';

/* popup 不能 import lib/ui-icons.js：该模块顶部副作用会 import 全量
   lib/ui-icons.generated.js，把 51 个图标的全量清单拉进 popup，与 popup.html
   加载的子集 lib/ui-icons.popup.generated.js 冲突（同一全局会被覆盖）。这里内置一份
   只读子集全局 RT_UI_ICONS 的填充实现，行为与 lib/ui-icons.js 的 fillUiIcons 一致
   （brand 内置 SVG 特判 + 宿主 requestUpdate）。子集由 tools/generate-icons.mjs
   按 popup.html/popup.js/panel-core.js 实际用到的语义名自动扫描生成。 */
const POPUP_BRAND_MARK_SVG =
  '<svg class="icon brand-mark" viewBox="-1.5 -1.5 21 21" fill="currentColor" stroke="currentColor" stroke-width="1.45" ' +
  'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
  '<path paint-order="stroke" d="M4.4 6.5h7M13.7 6.5l-2.9-1.9v3.8zM13.6 11.5h-7M4.3 11.5l2.9 1.9V9.6z"/>' +
  '</svg>';

function popupUiIcon(name) {
  if (name === 'brand') return POPUP_BRAND_MARK_SVG;
  const map = globalThis.RT_UI_ICONS;
  if (!map || !Object.hasOwn(map, name)) {
    throw new Error(`Unknown popup UI icon: "${name}"`);
  }
  const { viewBox, body } = map[name];
  return `<svg class="icon" viewBox="${viewBox}" aria-hidden="true">${body}</svg>`;
}

function fillUiIcons(root = document) {
  for (const element of root.querySelectorAll('[data-ui-icon]')) {
    const name = element.dataset.uiIcon;
    if (!name) continue;
    let markup;
    try {
      markup = popupUiIcon(name);
    } catch (err) {
      // 单个图标名写错/子集缺项时不要把整页渲染打断成白屏。
      console.warn('[RequestTranslate] popup icon skipped:', err);
      continue;
    }
    element.innerHTML = markup;
    element.requestUpdate?.();
    const host = element.parentElement?.closest?.('mdui-button-icon, mdui-button, mdui-text-field, mdui-select, mdui-list-item');
    host?.requestUpdate?.();
  }
}

/* 冷启动只同步填充首屏（顶栏 + 输入卡片）图标；结果卡/失败卡/诊断折叠里的图标
   延迟到对应区域首次显示时再填（ensureDeferredIcons），避免首屏处理隐藏节点。 */
fillUiIcons(document.getElementById('popup-top-bar'));
fillUiIcons(document.getElementById('compose-card'));
bindCollapseA11y();
const $ = (s) => document.querySelector(s);
const fileMenu = $('#popup-file-menu');
// Keep Escape inside an open menu from dismissing the native toolbar popup window.
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  const openSelect = [...document.querySelectorAll('mdui-select')].some(
    el => el.shadowRoot?.querySelector('mdui-dropdown')?.open
  );
  if (openSelect || fileMenu.open) e.preventDefault();
}, true);

/* 耗时格式化统一走 panel-core（popup.html 已把它作为普通脚本加载）；
   万一脚本没加载成功，保留与历史一致的本地兜底，不破坏 popup 独立性。 */
const formatDuration = (ms) => {
  if (window.RTPanelCore && typeof window.RTPanelCore.formatDuration === 'function') {
    return window.RTPanelCore.formatDuration(ms);
  }
  return typeof ms === 'number' ? (ms / 1000).toFixed(2) + ' s' : '—';
};

const sel = $('#sel');
const langSel = $('#lang');
const configTip = sel.parentElement;
bindClippedTextTooltip(configTip, () => {
  if (sel.shadowRoot?.querySelector('mdui-dropdown')?.open) return '';
  const field = sel.shadowRoot?.querySelector('[part="text-field"]');
  const input = field?.shadowRoot?.querySelector('[part="input"]');
  return input && input.scrollWidth > input.clientWidth ? input.value : '';
});
sel.addEventListener('open', () => { configTip.open = false; });

/** popup 没有 content/options 那套 T()，这里保持「下载包 → chrome.i18n → fallback」。 */
let packStrings = null;

async function loadPopupPack() {
  try {
    const got = await chrome.storage.local.get('rt_i18n');
    const p = enrichEnPack(got && got.rt_i18n);
    packStrings = p && p.strings ? p.strings : null;
    document.documentElement.lang = packStrings && p.lang ? p.lang : 'zh-CN';
  } catch {
    packStrings = null;
  }
}

const popupMsgCache = new Map();

function uiText(key, params, fallback = key) {
  let out = null;
  if (packStrings && typeof packStrings[key] === 'string') out = packStrings[key];
  if (out == null) {
    try {
      if (!params && popupMsgCache.has(key)) {
        out = popupMsgCache.get(key);
      } else {
        const got = chrome.i18n && chrome.i18n.getMessage(key, params);
        if (got) {
          out = got;
          if (!params) popupMsgCache.set(key, got);
        }
      }
    } catch { /* 忽略 */ }
  }
  if (out == null) out = fallback;
  if (params && params.length) {
    out = String(out).replace(/\$(\d+)\$?/g, (m, n) => {
      const v = params[Number(n) - 1];
      return v == null ? m : String(v);
    });
  }
  return out;
}

function applyPopupI18n(root) {
  const scope = root || document;
  for (const el of scope.querySelectorAll('[data-i18n]')) {
    // 用 HTML 里的默认文案当 fallback：新 key 尚未进语言包时不至于把 key 本身显示出来。
    el.textContent = uiText(el.dataset.i18n, null, el.textContent);
  }
  for (const el of scope.querySelectorAll('[data-ui-label]')) {
    const label = uiText(el.dataset.uiLabel);
    el.setAttribute('aria-label', label);
    if (el.parentElement?.matches('mdui-tooltip')) el.parentElement.content = label;
  }
  for (const el of scope.querySelectorAll('[data-i18n-ph]')) {
    el.placeholder = uiText(el.dataset.i18nPh);
  }
  for (const el of scope.querySelectorAll('[data-i18n-label]')) {
    const label = uiText(el.dataset.i18nLabel);
    el.setAttribute('label', label);
    if ('label' in el) el.label = label;
  }
  syncTooltips(scope);
  if (scope.contains(txt)) {
    txt.updateComplete.then(() => txt.shadowRoot.querySelector('textarea')?.setAttribute('aria-label', sourceLabel.textContent));
  }
  if (scope.contains(goBtn)) syncTranslateLabel();
  if (scope.contains(requestDetailsBtn)) syncRequestDetailsControl();
}

function langNameOf(code) {
  const names = (state && state.settings && state.settings.targetNames) || {};
  return names[code] || langDisplayName(code, uiText);
}

const txt = $('#txt');
const sourceLabel = $('#popup-source-label');
const out = $('#out');
const outText = $('#out-text');
const statusEl = $('#status');
const goBtn = $('#btn-go');
const goLabel = $('#go-label');
const clearBtn = $('#btn-clear');
const clearTip = clearBtn.parentElement;
const copyBtn = $('#btn-copy');
const requestDetailsBtn = $('#btn-request-details');
const requestDetailsTip = requestDetailsBtn.parentElement;
const requestDetails = $('#success-diagnostic');
const translationCard = $('#translation');
const failureCard = $('#failure');
const resultPanels = ['loading', 'translation', 'failure', 'empty-input'];

/* 延迟填充的图标作用域：每个卡片只填一次（WeakSet 去重），
   首次显示结果/失败卡时才写入 SVG，冷启动不处理隐藏节点。 */
const deferredIconScopes = new WeakSet();
function ensureDeferredIcons(scope) {
  if (!scope || deferredIconScopes.has(scope)) return;
  deferredIconScopes.add(scope);
  fillUiIcons(scope);
}

/* 失败卡专用的 mdui-button / mdui-collapse 放在 popup.html 的惰性 <template> 里，
   首屏不进入文档树、不触发 custom element 升级；首次 showFailure 时克隆进 #failure
   并补一次文案翻译。图标仍由紧随其后的 ensureDeferredIcons(failureCard) 填充，
   折叠的 a11y 由 bindCollapseA11y 在 document 上的事件委托覆盖（无需重复绑定）。 */
let failureComponentsInjected = false;
function ensureFailureComponents() {
  if (failureComponentsInjected) return;
  const tpl = document.getElementById('failure-components-tpl');
  if (!tpl || !failureCard) return;
  failureCard.appendChild(tpl.content.cloneNode(true));
  failureComponentsInjected = true;
  applyPopupI18n(failureCard);
}

txt.updateComplete.then(() => {
  const input = txt.shadowRoot.querySelector('textarea');
  if (!input) return;
  // Keep the clear button out of the native scrollbar track when the source overflows.
  new ResizeObserver(() => {
    txt.style.setProperty('--popup-source-scrollbar-width', `${input.offsetWidth - input.clientWidth}px`);
  }).observe(input);
});

const popupFrame = $('.popup-frame');
bindAdaptiveSelectMenus(document, {
  scrollArea: $('.popup'),
  layoutElements: [popupFrame, $('#compose-card')]
});
let popupViewportLimit = 0;
let popupViewportTimer = 0;

function syncPopupViewport() {
  const height = window.innerHeight;
  if (popupViewportLimit && height > popupViewportLimit + 1) {
    popupViewportLimit = 0;
    popupFrame.style.removeProperty('--popup-viewport-limit');
  }

  if (!height || popupFrame.offsetHeight <= height + 1) {
    clearTimeout(popupViewportTimer);
    popupViewportTimer = 0;
    return;
  }
  if (popupViewportTimer) return;

  // The toolbar resizes after layout. Use the viewport only when the host leaves the frame clipped.
  popupViewportTimer = setTimeout(() => {
    popupViewportTimer = 0;
    const available = window.innerHeight;
    if (!available || popupFrame.offsetHeight <= available + 1) return;
    popupViewportLimit = available;
    popupFrame.style.setProperty('--popup-viewport-limit', popupViewportLimit + 'px');
  }, 120);
}

new ResizeObserver(syncPopupViewport).observe(popupFrame);
window.addEventListener('resize', syncPopupViewport);
window.addEventListener('pagehide', () => {
  ++runSeq;
  controller?.abort();
  preferenceWrites = Promise.resolve(preferenceWrites).catch(() => {});
});

function showResult(panel) {
  for (const key of resultPanels) $(`#${key}`).hidden = key !== panel;
  // 卡片首次显示时再补填其中的图标（复制/请求详情/重试/诊断折叠）。
  if (panel === 'translation') ensureDeferredIcons(translationCard);
  else if (panel === 'failure') ensureDeferredIcons(failureCard);
  syncClearSourceControl();
}

let retryAction = run;
let refreshFailure = null;

function showFailure(message, details, onRetry = run, options = {}) {
  // 首次失败先把惰性模板里的失败卡组件注入文档（之后幂等），再查询其节点。
  ensureFailureComponents();
  const diagnostic = $('#diagnostic');
  const openOptionsBtn = $('#btn-open-options');
  refreshFailure = () => {
    const title = message();
    const text = details?.() || '';
    $('#error-message').textContent = title;
    $('#diagnostic-text').textContent = text;
    diagnostic.hidden = !text || text === title;
  };
  // 先取消隐藏再写入 alert，部分读屏才会播报。
  showResult('failure');
  ensureDeferredIcons(failureCard);
  refreshFailure();
  setCollapseOpen(diagnostic, false);
  retryAction = typeof onRetry === 'function' ? onRetry : null;
  $('#btn-retry').hidden = !retryAction;
  // 无配置这类「重试注定失败」的错误：隐藏重试，改显主按钮引导打开设置页。
  if (openOptionsBtn) openOptionsBtn.hidden = !options.openOptions;
}

function formatDiagBytes(b) {
  if (!b || b < 0) return '0 B';
  if (b < 1024) return b + ' B';
  if (b < 1024 * 1024) return (b / 1024).toFixed(1) + ' KB';
  return (b / 1024 / 1024).toFixed(1) + ' MB';
}

function appendTechText(el, val) {
  const s = String(val ?? '');
  const re = /([/_:\-\]?&=]+|\.(?=[A-Za-z_$[\]]))/g;
  let last = 0, m;
  while ((m = re.exec(s))) {
    const end = m.index + m[0].length;
    if (end > last) el.append(s.slice(last, end));
    if (end < s.length) el.append(document.createElement('wbr'));
    last = end;
  }
  if (last < s.length) el.append(s.slice(last));
}

function syncRequestDetailsControl() {
  // The MDUI host opens the tooltip, while the inner button receives keyboard focus.
  Promise.resolve(requestDetailsBtn.updateComplete).then(() => {
    const control = requestDetailsBtn.focusElement;
    if (!control) return;
    control.setAttribute('aria-label', requestDetailsBtn.getAttribute('aria-label'));
    control.setAttribute('aria-expanded', String(!requestDetails.hidden));
    // 反射属性仅在较新的 Chrome 生效；同时写回普通 aria-controls 兜底。
    control.setAttribute('aria-controls', requestDetails.id);
    if ('ariaControlsElements' in control) control.ariaControlsElements = [requestDetails];
  });
}

function setRequestDetailsOpen(open) {
  requestDetails.hidden = !open;
  requestDetailsBtn.setAttribute('aria-expanded', String(open));
  requestDetailsBtn.variant = open ? 'tonal' : 'standard';
  syncRequestDetailsControl();
}

function setRequestDetailsAvailable(available) {
  requestDetailsTip.hidden = !available;
  if (!available) {
    requestDetailsTip.open = false;
    setRequestDetailsOpen(false);
  }
}

function showRequestDetails(result, vars) {
  ensureDeferredIcons(translationCard);
  lastDiagRender = result ? { result, vars } : null;
  const rows = [];
  if (result.status) rows.push(['HTTP', String(result.status)]);
  rows.push([uiText('diag_first', null, '首字'), formatDuration(result.firstDeltaMs)]);
  rows.push([uiText('diag_total', null, '总耗时'), formatDuration(result.ms)]);
  if (result.mode) rows.push([uiText('diag_mode', null, '响应格式'), String(result.mode).toUpperCase()]);
  if (typeof result.chunks === 'number') rows.push([uiText('diag_chunks', null, '分片'), String(result.chunks)]);
  if (result.bytes) rows.push([uiText('diag_bytes', null, '响应大小'), formatDiagBytes(result.bytes)]);
  if (result.usedPath) rows.push([uiText('diag_path', null, '命中路径'), result.usedPath]);
  if (result.model) rows.push([uiText('diag_model', null, '模型'), result.model]);
  if (result.reasoningChars) {
    rows.push([
      uiText('diag_think', null, '模型思考'),
      result.reasoningChars + uiText('diag_think_on', null, ' 字 —— 思考没关掉，翻译场景把 reasoning_effort 设成 "none" 会快很多'),
      'warn'
    ]);
  } else {
    rows.push([uiText('diag_think', null, '模型思考'), uiText('diag_think_off', null, '无 (直接作答)')]);
  }
  if (result.missingVars && result.missingVars.length) {
    rows.push([uiText('diag_missing', null, '缺失变量'), result.missingVars.join('、'), 'err']);
  }
  for (const warning of (result.warnings || [])) {
    rows.push([
      uiText('diag_warn', null, '提示'),
      warning?.code ? uiText(warning.code, warning.params, warning.text || '') + (warning.shape || '') : warning?.text || warning,
      'warn'
    ]);
  }
  const fields = rows.flatMap(([label, value, tone]) => {
    if (!value) return [];
    const term = document.createElement('dt');
    const data = document.createElement('dd');
    if (tone) data.className = tone;
    term.textContent = label;
    appendTechText(data, maskRequest({body: String(value)}, vars).body);
    return [term, data];
  });
  $('#request-details').replaceChildren(...fields);
  setRequestDetailsAvailable(fields.length > 0);
}

function syncTranslateLabel() {
  const label = uiText(goBtn.loading ? 'popup_translating' : 'popup_translate');
  goLabel.textContent = label;
  goBtn.setAttribute('aria-label', label);
}

function setBusy(busy) {
  goBtn.disabled = busy;
  goBtn.loading = busy;
  // 翻译进行中给按钮与加载/结果区域标 aria-busy，结束（成功/失败/取消）时清除。
  goBtn.setAttribute('aria-busy', String(busy));
  const loadingEl = $('#loading');
  if (loadingEl) loadingEl.setAttribute('aria-busy', String(busy));
  const outEl = $('#out');
  if (outEl) outEl.setAttribute('aria-busy', String(busy));
  syncTranslateLabel();
  syncClearSourceControl();
}

let state = null;
let controller = null;
let lastDiagRender = null;
let statusTimer = 0;
/** run 序号：连点两次时，旧那轮恢复后不许再写界面 */
let runSeq = 0;

let statusKey = '';
function syncClearSourceControl() {
  clearTip.hidden = !(txt.value || outText.textContent || controller || !$('#failure').hidden);
  if (clearTip.hidden) clearTip.open = false;
}

const sourceDraftKey = 'rt_popup_source_draft';
const sourceDraftStorage = chrome.storage.session;
let sourceEdited = false;

function saveSourceDraft() {
  sourceEdited = true;
  if (!sourceDraftStorage) return;
  const value = txt.value;
  // Write on input because dismissing the popup can destroy it before a timer runs.
  const write = value
    ? sourceDraftStorage.set({ [sourceDraftKey]: value })
    : sourceDraftStorage.remove(sourceDraftKey);
  write.catch(() => {});
}

function setStatus(key, isErr = false) {
  statusKey = key;
  clearTimeout(statusTimer);
  statusEl.textContent = key ? uiText(key) : '';
  statusEl.classList.toggle('error-text', isErr);
}

function setOut(text) {
  outText.textContent = text;
}

/* ---- 流式渲染节流（同 content.js） ---- */
const RENDER_INTERVAL = 50;
let pendingOut = null;
let outTimer = 0;
let outLastFlush = 0;

function cancelStreamRender() {
  if (outTimer) {
    clearTimeout(outTimer);
    outTimer = 0;
  }
  pendingOut = null;
}

function resetResult() {
  cancelStreamRender();
  setStatus('');
  setOut('');
  copyBtn.disabled = true;
  setRequestDetailsAvailable(false);
  lastDiagRender = null;
  $('#request-details').replaceChildren();
  refreshFailure = null;
  retryAction = run;
  const openOptionsBtn = $('#btn-open-options');
  if (openOptionsBtn) openOptionsBtn.hidden = true;
  // 失败卡组件首次失败时才注入；reset 早于首次失败时这些节点尚不存在，逐个判空。
  const errorMessage = $('#error-message');
  if (errorMessage) errorMessage.textContent = '';
  const diagnosticText = $('#diagnostic-text');
  if (diagnosticText) diagnosticText.textContent = '';
  const diagnostic = $('#diagnostic');
  if (diagnostic) {
    diagnostic.hidden = true;
    setCollapseOpen(diagnostic, false);
  }
}

function applyOut() {
  outTimer = 0;
  outLastFlush = performance.now();
  const text = pendingOut === null ? '' : pendingOut;
  pendingOut = null;
  if (text) {
    showResult('translation');
    copyBtn.disabled = false;
  }
  const atBottom = out.scrollHeight - out.scrollTop - out.clientHeight < 40;
  setOut(text);
  if (atBottom) out.scrollTop = out.scrollHeight;
}

function queueOut(text) {
  pendingOut = text || '';
  if (outTimer) return;
  const gap = performance.now() - outLastFlush;
  if (gap >= RENDER_INTERVAL) applyOut();
  else outTimer = setTimeout(applyOut, RENDER_INTERVAL - gap);
}

function applyTheme() {
  const settings = state?.settings;
  const mode = window.RTM3Theme.resolveMode(settings?.theme);
  document.documentElement.dataset.theme = mode;
  // 与 m3-theme.js 启动引导的首次 apply 签名一致时跳过重复 style.setProperty/class 切换。
  window.RTM3Theme.applyIfChanged(document.documentElement, settings?.themeColor, mode);
}

async function init() {
  /* 语言包与状态并发读取，减少一次串行 storage 往返；先铺文案再渲染选择器避免闪烁。 */
  const [, state0, drafts] = await Promise.all([
    loadPopupPack(), loadState(), sourceDraftStorage?.get(sourceDraftKey).catch(() => null)
  ]);
  applyPopupI18n();

  state = state0;
  applyTheme();
  renderSelectors();
  // 先把焦点交给输入框，别等标签页查询/注入往返，否则用户立刻打字会丢字。
  txt.focus();

  const draft = drafts?.[sourceDraftKey];
  if (!sourceEdited && !txt.value && typeof draft === 'string') txt.value = draft;

  if (!sourceEdited && !txt.value) {
    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (tab && tab.id != null) {
        const res = await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          func: () => String(window.getSelection() || '').trim()
        });
        const selected = res && res[0] && res[0].result;
        if (selected && !sourceEdited && !txt.value) {
          const limit = Math.max(1, Number(state.settings.maxChars) || 8000);
          txt.value = selected.slice(0, limit);
        }
      }
    } catch { /* 某些页面取不到选区，忽略 */ }
  }

  syncClearSourceControl();
  if (txt.value.trim()) txt.focus();
}

/* 菜单数据签名：当前值 + 每项 value/text（配置 id/name、语言 code/显示名）。
   签名不变就不重建 mdui-select 菜单项 —— storage 无关写入也会触发 onChanged。
   语言包切换导致显示名变化时签名随之变化，仍会重建。 */
function selectItemsSignature(items, value) {
  return JSON.stringify([value, items.map(item => [item.value, item.text])]);
}

function renderSelectItemsIfChanged(select, items, value) {
  const signature = selectItemsSignature(items, value);
  if (select.dataset.rtItemsSig === signature) return false;
  select.dataset.rtItemsSig = signature;
  setSelectItems(select, items, value);
  return true;
}

function renderSelectors() {
  configTip.open = false;
  const configItems = state.configs.map(c => ({ value: c.id, text: c.name }));
  renderSelectItemsIfChanged(sel, configItems, state.activeConfigId);

  if (langSel) {
    const codes = orderedLangCodes(state.settings && state.settings.langOrder);
    const curLang = String(state.settings.targetLang || '');
    if (curLang && !codes.includes(curLang)) codes.unshift(curLang);
    const langItems = codes.map(code => ({ value: code, text: langNameOf(code) }));
    renderSelectItemsIfChanged(langSel, langItems, curLang || codes[0]);
  }
}

let preferenceWrites = Promise.resolve();
function updatePreference(apply) {
  preferenceWrites = preferenceWrites.then(async () => {
    state = await updateState(apply);
  }).catch(error => showFailure(() => uiText('popup_check_config'), () => String(error.message || error)));
}

sel.addEventListener('change', () => {
  if (!keepSingleValue(sel, state?.activeConfigId || '')) return;
  const value = sel.value;
  updatePreference(latest => { latest.activeConfigId = value; });
});
langSel.addEventListener('change', () => {
  if (!keepSingleValue(langSel, state?.settings?.targetLang || '')) return;
  const value = langSel.value;
  updatePreference(latest => { latest.settings.targetLang = value; });
});
let popupStateLoadSeq = 0;
chrome.storage.onChanged.addListener(async (changes, area) => {
  if (area !== 'local') return;
  if (changes.rt_i18n) {
    const p = enrichEnPack(changes.rt_i18n.newValue);
    packStrings = p && p.strings ? p.strings : null;
    document.documentElement.lang = packStrings && p.lang ? p.lang : 'zh-CN';
    applyPopupI18n();
    if (state) renderSelectors();
    if (lastDiagRender && !$('#translation').hidden) showRequestDetails(lastDiagRender.result, lastDiagRender.vars);
    if (!$('#failure').hidden) refreshFailure?.();
    if (statusKey) statusEl.textContent = uiText(statusKey);
  }
  if (!changes.state || !state) return;
  /* 只关心配置/变量/设置/OCR 的变化；历史记录追加等无关写入不要重读整份 state 重建菜单。 */
  const oldS = changes.state.oldValue;
  const newS = changes.state.newValue;
  if (oldS && newS && ['settings', 'configs', 'vars', 'ocr', 'activeConfigId']
    .every((k) => sameStateValue(oldS[k], newS[k]))) return;
  await preferenceWrites;
  // 连续写入会并发触发多个 onChanged；只让最后一次 loadState 结果落地，避免旧值覆盖新值。
  const seq = ++popupStateLoadSeq;
  const nextState = await loadState();
  if (seq !== popupStateLoadSeq || !state) return;
  state = nextState;
  renderSelectors();
  applyTheme();
});
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
  if (state?.settings?.theme === 'auto') applyTheme();
});

goBtn.addEventListener('click', run);
txt.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
    e.preventDefault();
    run();
  }
});

copyBtn.addEventListener('click', async () => {
  if (!out.textContent) return;
  try {
    await navigator.clipboard.writeText(out.textContent);
    // Snackbar 自带 live region，不再同时写 #status，避免读屏重复播报“已复制”。
    showSnackbar(uiText('popup_copied'));
  } catch {
    setStatus('popup_copy_failed', true);
  }
});

requestDetailsBtn.addEventListener('click', () => setRequestDetailsOpen(requestDetails.hidden));

txt.addEventListener('input', () => {
  saveSourceDraft();
  if (!$('#empty-input').hidden) showResult();
  else syncClearSourceControl();
});

clearBtn.addEventListener('click', () => {
  ++runSeq;
  controller?.abort();
  controller = null;
  txt.value = '';
  saveSourceDraft();
  resetResult();
  setBusy(false);
  showResult();
  txt.focus();
});

// #btn-retry / #btn-open-options 是首次失败才从模板注入的节点，启动时直接
// addEventListener 会拿到 null；改为委托到常驻的 #failure 卡片，注入前后都生效。
failureCard.addEventListener('click', (event) => {
  if (event.target.closest?.('#btn-retry')) {
    if (retryAction) retryAction();
    return;
  }
  if (event.target.closest?.('#btn-open-options')) {
    chrome.runtime.openOptionsPage();
  }
});
$('#link-options').addEventListener('click', () => chrome.runtime.openOptionsPage());

let shortcutPending = false;
const fileButton = $('#btn-file-translate');
const fileInput = $('#popup-image-file');
const uploadImageTypes = new Set(['image/jpeg', 'image/png', 'image/webp']);

fileMenu.addEventListener('open', event => {
  if (event.target !== fileMenu) return;
  fileButton.setAttribute('aria-expanded', 'true');
  fileButton.parentElement.open = false;
});
fileMenu.addEventListener('close', event => {
  if (event.target !== fileMenu) return;
  fileButton.setAttribute('aria-expanded', 'false');
  if ($('#popup-file-actions').contains(document.activeElement)) fileButton.focus();
});

function chooseImage() {
  if (shortcutPending) return;
  fileInput.click();
}

async function readUploadImage(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const mime = sniffImageMime(bytes);
  if (!uploadImageTypes.has(mime)) return '';

  const image = await window.createImageBitmap(new Blob([bytes], { type: mime }));
  image.close();
  return toDataUrl(bytes, mime);
}

async function queryPopupActiveTab() {
  const [current] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (current && typeof current.id === 'number') return current;
  const [focused] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  return focused && typeof focused.id === 'number' ? focused : null;
}

async function triggerPageShortcut(type, button, file) {
  if (shortcutPending) return;
  shortcutPending = true;
  button.disabled = true;
  const retry = file ? chooseImage : () => triggerPageShortcut(type, button);
  let tab = null;
  try {
    const payload = { type };
    if (file) {
      try {
        payload.dataUrl = await readUploadImage(file);
      } catch { /* Unreadable or undecodable images use the same error card. */ }
      if (!payload.dataUrl) {
        showFailure(() => uiText('popup_invalid_image'), null, retry);
        return;
      }
    }
    tab = await queryPopupActiveTab();
    payload.tabId = tab?.id;
    payload.windowId = tab?.windowId;
    let res = await chrome.runtime.sendMessage(payload);
    if (res == null) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      res = await chrome.runtime.sendMessage(payload);
    }
    if (res && res.ok) {
      window.close();
      return;
    }
    const diagParts = [];
    if (res && res.detail) {
      diagParts.push(redactUrlQuery(String(res.detail)));
    } else {
      diagParts.push(`type=${type}`);
      if (tab && typeof tab.id === 'number') diagParts.push(`tabId=${tab.id}`);
      diagParts.push(`res=${res === undefined ? 'undefined' : redactUrlQuery(JSON.stringify(res))}`);
    }
    showFailure(
      () => {
        const error = res?.error;
        switch (res?.reason) {
          case PROTO_REASON.UNSUPPORTED_PAGE: return uiText('popup_page_unsupported', undefined, error);
          case PROTO_REASON.NEED_REFRESH: return uiText('popup_page_refresh', undefined, error);
          case PROTO_REASON.NO_TAB: return uiText('popup_tab_unavailable', undefined, error);
          case PROTO_REASON.CAPTURE_FAILED: return uiText('popup_page_capture_failed', undefined, error);
          case PROTO_REASON.INVALID_IMAGE: return uiText('popup_invalid_image');
          default: return error || shortcutNoResponse();
        }
      },
      () => diagParts.join(' | '),
      retry
    );
  } catch (error) {
    const detail = String((error && error.message) || error || '').trim();
    showFailure(
      shortcutNoResponse,
      () => detail || `type=${type} | tabId=${tab?.id ?? 'none'}`,
      retry
    );
  } finally {
    shortcutPending = false;
    button.disabled = false;
  }
}

function shortcutNoResponse() {
  return uiText('popup_shortcut_no_response', undefined, '扩展后台未响应快捷操作请求，请重试或重新加载扩展。');
}

$('#btn-upload-image').addEventListener('click', () => {
  fileMenu.open = false;
  chooseImage();
});
fileInput.addEventListener('change', () => {
  const [file] = fileInput.files;
  fileInput.value = '';
  if (file) triggerPageShortcut(PROTO_MSG.POPUP_UPLOAD_IMAGE, fileButton, file);
});
$('#btn-ocr-clipboard').addEventListener('click', () => {
  fileMenu.open = false;
  triggerPageShortcut(PROTO_MSG.POPUP_OCR_CLIPBOARD, fileButton);
});
$('#btn-shot-translate').addEventListener('click', () => {
  triggerPageShortcut(PROTO_MSG.POPUP_SHOT_TRANSLATE, $('#btn-shot-translate'));
});

async function run() {
  const text = txt.value.trim();
  if (!text) {
    showResult('empty-input');
    txt.focus();
    return;
  }
  const cfg = state && getConfig(state, sel.value);
  if (!cfg) {
    // 无配置时重试没有意义：隐藏 #btn-retry，改显「打开设置」主按钮。
    showFailure(() => uiText('popup_no_config'), null, null, { openOptions: true });
    return;
  }

  const myRun = ++runSeq;
  controller?.abort();
  controller = new AbortController();
  resetResult();
  setBusy(true);
  showResult('loading');
  const primaryTarget = langSel.value;
  let effectiveTarget = primaryTarget;
  const secondLang = String(state.settings.secondLang || '').trim().toUpperCase();
  if (secondLang && secondLang !== 'OFF') {
    try {
      const srcLang = await RTLangDetect.detectLang(text);
      effectiveTarget = RTLangDetect.resolveTargetLang(primaryTarget, state.settings.secondLang, srcLang);
    } catch (_) { /* 检测失败按原目标语言翻译 */ }
  }
  if (myRun !== runSeq) return;
  const baseState = { ...state, settings: { ...state.settings, targetLang: primaryTarget } };
  const popupContext = { url: 'popup', title: document.title };
  const vars = buildVars(baseState, text, popupContext, effectiveTarget);
  const requestText = cfg.request;
  const key = requestFields(requestText)?.fields.find(field => field.secret)?.value;
  const diagnosticVars = key ? { ...vars, requestApiKey: key } : vars;

  try {
    const result = await runRequest({
      requestText,
      adapter: cfg.adapter,
      vars,
      path: cfg.path,
      responseMode: cfg.responseMode,
      signal: controller.signal,
      onDelta: (translation, _piece, status) => {
        if (myRun === runSeq && !(status >= 400)) queueOut(translation);
      }
    });
    if (myRun !== runSeq) return;
    cancelStreamRender();
    if (!result.text || result.status >= 400) {
      const diagnostic = () => result.errorCode ? uiText(result.errorCode, result.errorParams, result.error)
        : result.error || [result.status && 'HTTP ' + result.status, result.statusText].filter(Boolean).join(' - ');
      const details = () => maskRequest({ body: diagnostic() || '' }, diagnosticVars).body.slice(0, 1200);
      const reason = () => result.status === 401 || result.status === 403
        ? uiText('popup_auth_failed')
        : result.status >= 400 ? 'HTTP ' + result.status + (result.statusText ? ' - ' + result.statusText : '')
          : uiText('popup_check_config');
      showFailure(() => maskRequest({ body: reason() }, diagnosticVars).body, details);
      return;
    }

    if (state.settings.historyMax > 0) {
      commitStateOperation({
        type: 'appendHistory',
        entry: {
          src: text.slice(0, 2000),
          dst: String(result.text).slice(0, 5000),
          configName: cfg.name,
          lang: vars.targetLang,
          ts: Date.now()
        }
      }, { returnState: false }).catch(() => {});
    }
    showResult('translation');
    copyBtn.disabled = false;
    setOut(result.text);
    showRequestDetails(result, diagnosticVars);
  } catch (error) {
    if (myRun !== runSeq) return;
    cancelStreamRender();
    showFailure(() => uiText('popup_check_config'), () => redactUrlQuery(maskRequest({ body: String(error.message || error) }, diagnosticVars).body));
  } finally {
    if (myRun === runSeq) {
      controller = null;
      setBusy(false);
    }
  }
}

init().catch((error) => showFailure(() => uiText('popup_init_failed'), () => redactUrlQuery(String(error.message || error))));
