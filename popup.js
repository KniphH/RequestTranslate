/**
 * popup：配置快切 + 手动翻译
 */

import { loadState, updateState, buildVars, getConfig } from './lib/store.js';
import { orderedLangCodes, langDisplayName } from './lib/template.js';
import { maskRequest, runRequest } from './lib/engine.js';
import { requestFields } from './lib/request-fields.js';
import { enrichEnPack } from './lib/i18n-msg.js';

import { fillUiIcons } from './lib/ui-icons.js';
import { setSelectItems, keepSingleValue, syncTooltips, bindClippedTextTooltip, showSnackbar, setCollapseOpen, bindCollapseA11y, bindAdaptiveSelectMenus } from './lib/mdui-helpers.js';

fillUiIcons();
bindCollapseA11y();
// Keep Escape inside an open <mdui-select> from dismissing the native toolbar popup window.
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  const openSelect = [...document.querySelectorAll('mdui-select')].some(
    el => el.shadowRoot?.querySelector('mdui-dropdown')?.open
  );
  if (openSelect) e.preventDefault();
}, true);
const $ = (s) => document.querySelector(s);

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

function uiText(key, params, fallback = key) {
  let out = null;
  if (packStrings && typeof packStrings[key] === 'string') out = packStrings[key];
  if (out == null) {
    try {
      const got = chrome.i18n && chrome.i18n.getMessage(key, params);
      if (got) out = got;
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
    el.textContent = uiText(el.dataset.i18n);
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
const resultPanels = ['loading', 'translation', 'failure', 'empty-input'];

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

function showResult(panel) {
  for (const key of resultPanels) $(`#${key}`).hidden = key !== panel;
  syncClearSourceControl();
}

let retryAction = run;
let refreshFailure = null;

function showFailure(message, details, onRetry = run) {
  const diagnostic = $('#diagnostic');
  refreshFailure = () => {
    const title = message();
    const text = details?.() || '';
    $('#error-message').textContent = title;
    $('#diagnostic-text').textContent = text;
    diagnostic.hidden = !text || text === title;
  };
  refreshFailure();
  setCollapseOpen(diagnostic, false);
  retryAction = typeof onRetry === 'function' ? onRetry : null;
  $('#btn-retry').hidden = !retryAction;
  showResult('failure');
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
  lastDiagRender = result ? { result, vars } : null;
  const secs = (v) => (typeof v === 'number' ? (v / 1000).toFixed(2) + ' s' : '—');
  const rows = [];
  if (result.status) rows.push(['HTTP', String(result.status)]);
  rows.push([uiText('diag_first', null, '首字'), secs(result.firstDeltaMs)]);
  rows.push([uiText('diag_total', null, '总耗时'), secs(result.ms)]);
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
  $('#error-message').textContent = '';
  $('#diagnostic-text').textContent = '';
  const diagnostic = $('#diagnostic');
  diagnostic.hidden = true;
  setCollapseOpen(diagnostic, false);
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
  window.RTM3Theme.apply(document.documentElement, settings?.themeColor, mode);
}

async function init() {
  /* 语言包与状态并发读取，减少一次串行 storage 往返；先铺文案再渲染选择器避免闪烁。 */
  const [, state0] = await Promise.all([loadPopupPack(), loadState()]);
  applyPopupI18n();

  state = state0;
  applyTheme();
  renderSelectors();

  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tab && tab.id != null) {
      const res = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: () => String(window.getSelection() || '').trim()
      });
      const selected = res && res[0] && res[0].result;
      if (selected && !txt.value) {
        const limit = Math.max(1, Number(state.settings.maxChars) || 8000);
        txt.value = selected.slice(0, limit);
      }
    }
  } catch { /* 某些页面取不到选区，忽略 */ }

  syncClearSourceControl();
  if (txt.value.trim()) txt.focus();
}

function renderSelectors() {
  configTip.open = false;
  setSelectItems(
    sel,
    state.configs.map(c => ({ value: c.id, text: c.name })),
    state.activeConfigId
  );

  if (langSel) {
    const codes = orderedLangCodes(state.settings && state.settings.langOrder);
    const curLang = String(state.settings.targetLang || '');
    if (curLang && !codes.includes(curLang)) codes.unshift(curLang);
    setSelectItems(
      langSel,
      codes.map(code => ({ value: code, text: langNameOf(code) })),
      curLang || codes[0]
    );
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
  await preferenceWrites;
  state = await loadState();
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
    setStatus('popup_copied');
    showSnackbar(uiText('popup_copied'));
    statusTimer = setTimeout(() => setStatus(''), 1500);
  } catch {
    setStatus('popup_copy_failed', true);
  }
});

requestDetailsBtn.addEventListener('click', () => setRequestDetailsOpen(requestDetails.hidden));

txt.addEventListener('input', () => {
  if (!$('#empty-input').hidden) showResult();
  else syncClearSourceControl();
});

clearBtn.addEventListener('click', () => {
  ++runSeq;
  controller?.abort();
  controller = null;
  txt.value = '';
  resetResult();
  setBusy(false);
  showResult();
  txt.focus();
});

$('#btn-retry').addEventListener('click', () => {
  if (retryAction) retryAction();
});
$('#link-options').addEventListener('click', () => chrome.runtime.openOptionsPage());

let shortcutPending = false;
async function queryPopupActiveTab() {
  const [current] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (current && typeof current.id === 'number') return current;
  const [focused] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  return focused && typeof focused.id === 'number' ? focused : null;
}

async function triggerPageShortcut(type, button) {
  if (shortcutPending) return;
  shortcutPending = true;
  if (button) button.disabled = true;
  let tab = null;
  try {
    tab = await queryPopupActiveTab();
    const payload = {
      type,
      tabId: tab && typeof tab.id === 'number' ? tab.id : undefined,
      windowId: tab && typeof tab.windowId === 'number' ? tab.windowId : undefined
    };
    let res = await chrome.runtime.sendMessage(payload);
    if (res == null) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      res = await chrome.runtime.sendMessage(payload);
    }
    if (res && res.ok) {
      window.close();
      return;
    }
    const fallbackError = () => uiText(
      'popup_shortcut_no_response',
      undefined,
      '扩展后台未响应快捷操作请求，请重试或重新加载扩展。'
    );
    const diagParts = [];
    if (res && res.detail) {
      diagParts.push(String(res.detail));
    } else {
      diagParts.push(`type=${type}`);
      if (tab && typeof tab.id === 'number') diagParts.push(`tabId=${tab.id}`);
      diagParts.push(`res=${res === undefined ? 'undefined' : JSON.stringify(res)}`);
    }
    showFailure(
      () => {
        const error = res?.error;
        switch (res?.reason) {
          case 'unsupported-page': return uiText('popup_page_unsupported', undefined, error);
          case 'need-refresh': return uiText('popup_page_refresh', undefined, error);
          case 'no-tab': return uiText('popup_tab_unavailable', undefined, error);
          case 'capture-failed': return uiText('popup_page_capture_failed', undefined, error);
          default: return error || fallbackError();
        }
      },
      () => diagParts.join(' | '),
      () => triggerPageShortcut(type, button)
    );
  } catch (error) {
    const fallbackError = () => uiText(
      'popup_shortcut_no_response',
      undefined,
      '扩展后台未响应快捷操作请求，请重试或重新加载扩展。'
    );
    const detail = String((error && error.message) || error || '').trim();
    showFailure(
      fallbackError,
      () => detail || `type=${type} | tabId=${tab && typeof tab.id === 'number' ? tab.id : 'none'}`,
      () => triggerPageShortcut(type, button)
    );
  } finally {
    shortcutPending = false;
    if (button) button.disabled = false;
  }
}

$('#btn-ocr-clipboard').addEventListener('click', () => {
  triggerPageShortcut('rt-popup-ocr-clipboard', $('#btn-ocr-clipboard'));
});
$('#btn-shot-translate').addEventListener('click', () => {
  triggerPageShortcut('rt-popup-shot-translate', $('#btn-shot-translate'));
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
    showFailure(() => uiText('popup_no_config'));
    return;
  }

  const myRun = ++runSeq;
  controller?.abort();
  controller = new AbortController();
  resetResult();
  setBusy(true);
  showResult('loading');
  const vars = buildVars({ ...state, settings: { ...state.settings, targetLang: langSel.value } }, text, { url: 'popup', title: document.title });
  const key = requestFields(cfg.request)?.fields.find(field => field.secret)?.value;
  const diagnosticVars = key ? { ...vars, requestApiKey: key } : vars;

  try {
    const result = await runRequest({
      requestText: cfg.request,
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

    setOut(result.text);
    copyBtn.disabled = false;
    showRequestDetails(result, diagnosticVars);
    showResult('translation');
  } catch (error) {
    if (myRun !== runSeq) return;
    cancelStreamRender();
    showFailure(() => uiText('popup_check_config'), () => maskRequest({ body: String(error.message || error) }, diagnosticVars).body);
  } finally {
    if (myRun === runSeq) {
      controller = null;
      setBusy(false);
    }
  }
}

init().catch((error) => showFailure(() => uiText('popup_init_failed'), () => String(error.message || error)));
