/**
 * Focused helpers for MDUI 2 Web Components used across Options and Popup.
 * Keeps component adaptation minimal without creating a wrapper framework.
 */

export function newMenuItem(value, text) {
  const item = document.createElement('mdui-menu-item');
  item.value = value;
  item.textContent = text;
  return item;
}

/**
 * Sync <mdui-select>, <mdui-menu>, or <mdui-segmented-button-group> programmatic value
 * without letting MDUI's async programmatic `change` echo trigger saves or side effects.
 */
export function setSingleValue(el, value) {
  const v = String(value ?? '');
  el.dataset.prevValue = v;
  el.dataset.rtSyncing = '1';
  el.value = v;
  el.requestUpdate?.();
  Promise.resolve(el.updateComplete).finally(() => {
    setTimeout(() => {
      delete el.dataset.rtSyncing;
    }, 0);
  });
}

/**
 * Replace <mdui-menu-item> children on an <mdui-select> and keep its value/display in sync.
 */
export function setSelectItems(select, items, value) {
  select.dataset.rtSyncing = '1';
  const keepSlotted = [...select.children].filter(el => el.hasAttribute('slot'));
  select.replaceChildren(...keepSlotted, ...items.map(({ value: v, text, disabled, hidden }) => {
    const item = newMenuItem(v, text);
    if (disabled) item.disabled = true;
    if (hidden) item.hidden = true;
    return item;
  }));
  if (value !== undefined) {
    setSingleValue(select, value);
  } else {
    select.requestUpdate?.();
    Promise.resolve(select.updateComplete).finally(() => {
      setTimeout(() => {
        delete select.dataset.rtSyncing;
      }, 0);
    });
  }
}

/**
 * Guard single-choice MDUI controls (<mdui-select>, <mdui-menu>, <mdui-segmented-button-group>):
 * - Ignores programmatic sync echoes emitted asynchronously by MDUI.
 * - Prevents clicking the already-selected item from clearing value to "".
 * Returns true only when the user actually changed the selection to a valid value.
 */
export function keepSingleValue(el, fallback = '') {
  if (el.dataset.rtSyncing === '1') return false;
  const current = String(el.value ?? '');
  if (!current) {
    const restore = el.dataset.prevValue || fallback;
    if (restore) setSingleValue(el, restore);
    return false;
  }
  if (current === el.dataset.prevValue) return false;
  el.dataset.prevValue = current;
  return true;
}

/**
 * Focus an MDUI Web Component safely even immediately after creation (before Lit first render).
 */
export function focusWhenReady(el, options) {
  if (!el) return;
  if (el.updateComplete && !el.hasUpdated) {
    Promise.resolve(el.updateComplete).then(() => el.focus?.(options));
  } else {
    el.focus?.(options);
  }
}

/**
 * Sync <mdui-tooltip> content from its wrapped trigger's aria-label / title,
 * clearing redundant native title on the trigger so tooltips don't double-render.
 */
export function syncTooltips(root = document) {
  for (const tip of root.querySelectorAll('mdui-tooltip')) {
    const child = tip.firstElementChild;
    if (!child) continue;
    const text = child.getAttribute('aria-label') || child.getAttribute('title') || '';
    if (text) {
      tip.content = text;
      child.removeAttribute('title');
    }
  }
}

/**
 * Show a brief non-blocking M3 snackbar for transient feedback (e.g. copied to clipboard).
 */
export function showSnackbar(message) {
  if (!message || typeof globalThis.mdui?.snackbar !== 'function') return;
  globalThis.mdui.snackbar({
    message,
    placement: 'bottom',
    autoCloseDelay: 1800,
    queue: 'rt-feedback'
  });
}
