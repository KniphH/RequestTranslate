/* RequestTranslate UI icons backed by static Iconify output (lib/ui-icons.generated.js). */
import './ui-icons.generated.js';

/** Sole preserved custom SVG mark: RequestTranslate double-arrow brand logo. */
export const BRAND_MARK_SVG =
  '<svg class="icon brand-mark" viewBox="-1.5 -1.5 21 21" fill="currentColor" stroke="currentColor" stroke-width="1.45" ' +
  'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
  '<path paint-order="stroke" d="M4.4 6.5h7M13.7 6.5l-2.9-1.9v3.8zM13.6 11.5h-7M4.3 11.5l2.9 1.9V9.6z"/>' +
  '</svg>';

function iconEntry(name) {
  const map = globalThis.RT_UI_ICONS;
  if (!map || !Object.hasOwn(map, name)) {
    throw new Error(`Unknown UI icon: "${name}"`);
  }
  return map[name];
}

export function uiIcon(name) {
  if (name === 'brand') return BRAND_MARK_SVG;
  const { viewBox, body } = iconEntry(name);
  return `<svg class="icon" viewBox="${viewBox}" aria-hidden="true">${body}</svg>`;
}

export function fillUiIcons(root = document) {
  for (const element of root.querySelectorAll('[data-ui-icon]')) {
    const name = element.dataset.uiIcon;
    if (!name) {
      throw new Error('Element with [data-ui-icon] is missing an icon name.');
    }
    element.innerHTML = uiIcon(name);
    element.requestUpdate?.();
    const host = element.parentElement?.closest?.('mdui-button-icon, mdui-button, mdui-text-field, mdui-select, mdui-list-item');
    host?.requestUpdate?.();
  }
}
