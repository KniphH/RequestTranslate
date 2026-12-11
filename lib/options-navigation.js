import { uiIcon } from './ui-icons.js';
import { focusWhenReady } from './mdui-helpers.js';

export const narrowOptions = matchMedia('(width < 960px)');
export const compactOptions = matchMedia('(960px <= width < 1200px)');
const listPositions = new WeakMap();
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
const navigationAnimations = new Set();
let pendingNavigation;

function cancelNavigationAnimations() {
  for (const animation of navigationAnimations) animation.cancel();
  navigationAnimations.clear();
}

function navigationLayers(panel, transition) {
  const settingsPage = panel.querySelector('.set-group:not([hidden])');
  if (transition === 'category') return [settingsPage];

  if (!narrowOptions.matches) {
    return panel.querySelectorAll(
      ':scope > .list > :not([hidden]), :scope > .editor:not([hidden]) > :not([hidden]), ' +
      ':scope > .settings-detail > .set-group:not([hidden]), :scope > .empty-hint:not([hidden])'
    );
  }
  if (panel.classList.contains('show-detail')) {
    return settingsPage
      ? settingsPage.querySelectorAll(':scope > .set-group-body')
      : panel.querySelectorAll(':scope > .editor:not([hidden]) > :not([data-mobile-app-bar], [hidden])');
  }
  // The list content moves independently of its sticky app bar and fixed FAB.
  return panel.querySelectorAll(
    ':scope > .list > :not([data-mobile-app-bar], mdui-fab, .list-widget, [hidden]), ' +
    ':scope > .list > .list-widget > :not([data-mobile-app-bar], mdui-fab, [hidden])'
  );
}

function startNavigationAnimation() {
  const request = pendingNavigation;
  pendingNavigation = null;
  if (!request) return;
  cancelNavigationAnimations();

  const { panel, transition } = request;
  if (transition === 'none' || reducedMotion.matches || panel.hidden) return;
  const style = getComputedStyle(panel);
  const easing = style.getPropertyValue('--mdui-motion-easing-standard').trim() || 'cubic-bezier(.2, 0, 0, 1)';
  const distance = style.direction === 'rtl' ? -12 : 12;
  const from = transition === 'detail' ? 'translateX(' + distance + 'px)'
    : transition === 'list' ? 'translateX(' + -distance + 'px)' : 'translateY(4px)';

  const layers = [...navigationLayers(panel, transition)].filter(layer => layer?.getClientRects().length);
  for (const layer of layers) {
    const animation = layer.animate(
      [{ opacity: 0.72, transform: from }, { opacity: 1, transform: 'none' }],
      { duration: 180, easing }
    );
    navigationAnimations.add(animation);
    animation.addEventListener('finish', () => navigationAnimations.delete(animation), { once: true });
  }
}

export function animateOptionsNavigation(panel, transition) {
  if (!pendingNavigation) queueMicrotask(startNavigationAnimation);
  // A deep link can change the tab and its destination in the same event.
  if (pendingNavigation?.panel === panel && pendingNavigation.transition === 'tab') return;
  pendingNavigation = { panel, transition };
}

export function openOptionsDetail(panel, listScroll = window.scrollY) {
  const opensDetail = narrowOptions.matches && !panel.classList.contains('show-detail');
  if (opensDetail) listPositions.set(panel, listScroll);
  panel.classList.add('show-detail');
  if (opensDetail) animateOptionsNavigation(panel, 'detail');
  if (narrowOptions.matches) {
    const detail = panel.querySelector('.editor:not([hidden]), .settings-detail');
    if (detail) {
      window.scrollTo(0, 0);
      focusWhenReady(detail.querySelector('[data-list-back]'), { preventScroll: true });
    }
  }
}

export function bindOptionsNavigation(onViewportSync) {
  const app = document.querySelector('.app');
  const header = app.querySelector('.top');
  const desktopTabs = header.querySelector('#desktop-tabs');
  const mobileNavShell = document.getElementById('mobile-nav-shell');
  const desktopActions = header.querySelector('.end');
  const directActions = desktopActions.querySelector('.direct-top-actions');
  const settingsActions = app.querySelector('.settings-page-actions');
  const ocrSwitch = app.querySelector('.ocr-switch');
  const ocrFooter = app.querySelector('.ocr-list-foot');
  const ocrTools = app.querySelector('.ocr-list-tools');
  const listFabs = [
    [document.getElementById('btn-new'), app.querySelector('#panel-configs .list-title'), app.querySelector('#panel-configs > .list')],
    [document.getElementById('btn-ocr-new'), ocrTools, app.querySelector('#panel-ocr > .list')],
    [document.getElementById('btn-add-var'), app.querySelector('#panel-vars .list-title'), app.querySelector('#panel-vars > .list')]
  ];
  const desktopOffsets = new WeakMap();
  const desktopListScroller = new WeakMap();
  let mobileOffset = 0;
  const layout = () => {
    const narrow = narrowOptions.matches;
    const focused = document.activeElement;
    if (narrow) {
      desktopTabs.remove();
      if (!mobileNavShell.isConnected) app.append(mobileNavShell);
    } else {
      mobileNavShell.remove();
      if (!desktopTabs.isConnected) header.insertBefore(desktopTabs, desktopActions);
    }
    header.hidden = narrow;
    const actionsHost = narrow ? settingsActions : desktopActions;
    if (directActions.parentElement !== actionsHost) actionsHost.prepend(directActions);
    (narrow ? ocrTools : ocrFooter).prepend(ocrSwitch);
    for (const [fab, desktopHost, mobileHost] of listFabs) {
      if (!fab || !desktopHost || !mobileHost) continue;
      fab.size = narrow ? 'normal' : 'small';
      const target = narrow ? mobileHost : desktopHost;
      if (fab.parentElement !== target) target.append(fab);
    }
    onViewportSync?.(narrow);
    if (focused?.getClientRects().length && focused !== document.activeElement) {
      focusWhenReady(focused, { preventScroll: true });
    }
  };

  layout();
  // CSS may clamp the old scroll position before the media-query event runs.
  document.addEventListener('scroll', event => {
    const scroller = event.target;
    if (narrowOptions.matches) {
      if (scroller === document) mobileOffset = window.scrollY;
    } else if (scroller.matches?.('.list, .list-body, .builtin-entries, .settings-index-list, .editor, .settings-detail')) {
      desktopOffsets.set(scroller, scroller.scrollTop);
      const list = scroller.closest('.list');
      if (list && scroller.scrollTop) desktopListScroller.set(list, scroller);
    }
  }, { capture: true, passive: true });
  narrowOptions.addEventListener('change', () => {
    pendingNavigation = null;
    cancelNavigationAnimations();
    layout();
    const panel = app.querySelector('.tabpanel.is-active');
    const list = panel?.querySelector(':scope > .list');
    const detail = panel?.querySelector(':scope > :is(.editor, .settings-detail):not([hidden])');
    const listScroller = desktopListScroller.get(list) ||
      list?.querySelector('.list-body:not([hidden]), .settings-index-list, .builtin-entries') || list;
    const scroller = panel?.classList.contains('show-detail') && detail ? detail : listScroller;
    if (narrowOptions.matches) window.scrollTo(0, desktopOffsets.get(scroller) || 0);
    else if (scroller) scroller.scrollTop = mobileOffset;
  });
  reducedMotion.addEventListener('change', cancelNavigationAnimations);

  // Allow a popup opened during entry to use its normal positioning immediately.
  document.addEventListener('open', event => {
    if (event.target.matches?.('mdui-select, mdui-dropdown, mdui-dialog')) cancelNavigationAnimations();
  }, true);

  document.addEventListener('focusin', event => {
    if (narrowOptions.matches) return;
    const detail = event.target.closest('.editor, .settings-detail');
    detail?.closest('.tabpanel').classList.add('show-detail');
    event.target.closest('#settings-search')?.closest('.tabpanel').classList.remove('show-detail');
  });

  document.addEventListener('click', event => {
    const back = event.target.closest('[data-list-back]');
    if (!back) return;
    const panel = back.closest('.tabpanel');
    const returnsToList = narrowOptions.matches && panel.classList.contains('show-detail');
    panel.classList.remove('show-detail');
    if (narrowOptions.matches) window.scrollTo(0, listPositions.get(panel) || 0);
    if (returnsToList) animateOptionsNavigation(panel, 'list');
    const previous = panel.querySelector('[data-last-result]') ||
      panel.querySelector('.cfg-item.is-active, .settings-entry[aria-pressed=true]') ||
      panel.querySelector('.list > mdui-fab, .list-title mdui-fab, .list-title mdui-button-icon, .list-title button');
    focusWhenReady(previous, { preventScroll: true });
  });
}

const categoryIcons = {
  selection: 'pointer', translation: 'translate', trigger: 'click', panel: 'panel',
  backup: 'backup', history: 'history', appearance: 'themeAuto'
};

const aliases = {
  's-trigger': 'opt_ui_alias_selection', 'btn-hotkey-open': 'opt_ui_alias_shortcuts',
  's-lang': 'opt_ui_alias_language',
  's-panelcss': 'opt_ui_alias_css', 'btn-import': 'opt_ui_alias_import',
  'btn-clear-history': 'opt_ui_alias_history'
};

const normalize = text => String(text ?? '').normalize('NFKC').toLowerCase().trim();
const caption = element => (element?.querySelector('.choice-label-text') || element)?.textContent.trim() || '';

export function bindSettingsDirectory(panel, text, helpText, onSelect) {
  const doc = panel.ownerDocument;
  const query = panel.querySelector('#settings-search');
  const byCategory = panel.querySelector('#settings-categories');
  const resultList = panel.querySelector('#settings-results');
  const empty = panel.querySelector('#settings-empty');
  const themeControl = doc.querySelector('#theme-toggle');
  const categories = [...panel.querySelectorAll('.set-group')].map(detail => ({
    detail,
    key: detail.dataset.category,
    title: caption(detail.querySelector('.set-group-t')),
    summary: text('opt_ui_summary_' + detail.dataset.category)
  }));
  let active = categories[0];
  let highlighted, highlightTimer;

  function select(category, target, itemEl) {
    if (target?.hidden && target.id !== 'row-slotinsert') return;
    const changedCategory = active !== category;
    if (changedCategory) {
      const temporary = active.detail.querySelector('[data-search-revealed]');
      if (temporary) {
        temporary.removeAttribute('data-search-revealed');
        const ctrl = temporary.querySelector('mdui-select, select');
        temporary.hidden = Boolean(ctrl?.disabled);
      }
    }
    active = category;
    for (const item of categories) {
      const isActive = item === category;
      item.detail.hidden = !isActive;
      item.button.active = isActive;
      item.button.setAttribute('aria-pressed', String(isActive));
    }
    if (itemEl) {
      panel.querySelector('[data-last-result]')?.removeAttribute('data-last-result');
      itemEl.setAttribute('data-last-result', '');
      openOptionsDetail(panel);
    }
    onSelect(category.key);
    if (changedCategory && !narrowOptions.matches && !panel.hidden) animateOptionsNavigation(panel, 'category');
    if (!itemEl) return;
    if (!target) {
      if (narrowOptions.matches) focusWhenReady(category.detail.querySelector('[data-list-back]'), { preventScroll: true });
      return;
    }
    if (target.hidden) {
      if (target.id !== 'row-slotinsert') return;
      target.setAttribute('data-search-revealed', '');
      target.hidden = false;
      const ctrl = target.querySelector('mdui-select, select');
      if (ctrl) ctrl.disabled = true;
    }
    highlighted?.classList.remove('search-hit');
    clearTimeout(highlightTimer);
    highlighted = target;
    target.classList.add('search-hit');
    target.tabIndex = -1;
    target.focus({ preventScroll: true });
    target.scrollIntoView({ block: 'center' });
    highlightTimer = setTimeout(() => target.classList.remove('search-hit'), 2000);
  }

  function entry(category, title, subtitle, target) {
    const item = doc.createElement('mdui-list-item');
    item.className = 'settings-entry';
    item.rounded = true;
    item.headlineLine = 1;
    item.descriptionLine = 1;
    item.dataset.category = category.key;

    const icon = doc.createElement('span');
    icon.slot = 'icon';
    icon.className = 'settings-entry-icon';
    icon.innerHTML = uiIcon(categoryIcons[category.key]);

    const titleEl = doc.createElement('span');
    titleEl.className = 'settings-entry-title';
    titleEl.textContent = title;

    const desc = doc.createElement('span');
    desc.slot = 'description';
    desc.textContent = subtitle;
    desc.title = subtitle;

    const endIcon = doc.createElement('span');
    endIcon.slot = 'end-icon';
    endIcon.className = 'settings-entry-chevron';
    endIcon.innerHTML = uiIcon('right');

    item.append(icon, titleEl, desc, endIcon);
    const activate = () => {
      if (category.key === 'appearance') {
        focusWhenReady(compactOptions.matches ? doc.getElementById('top-more-toggle') : themeControl);
      }
      else select(category, target, item);
    };
    item.addEventListener('click', activate);
    item.addEventListener('keydown', event => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        activate();
      }
    });
    return item;
  }

  function renderSearch() {
    const terms = normalize(query.value).split(/[\s/]+/).filter(Boolean);
    const matches = [];
    byCategory.hidden = Boolean(terms.length);
    if (terms.length) {
      function match(category, title, related, target) {
        const name = normalize(title);
        const own = name + ' ' + normalize(related);
        if (!terms.some(term => own.includes(term))) return;
        const searchText = own + (target ? ' ' + normalize(category.title) : '');
        if (!terms.every(term => searchText.includes(term))) return;
        const rank = name === terms.join(' ') ? 0 : terms.every(term => name.includes(term)) ? 1 : 2;
        matches.push({ category, title, target, rank });
      }
      if (themeControl) {
        const title = text('opt_ui_theme');
        match({ key: 'appearance', title, summary: text('opt_theme_search_hint') }, title, text('opt_ui_alias_theme'));
      }
      for (const category of categories) {
        match(category, category.title, category.summary);
        for (const target of category.detail.querySelectorAll('.setting')) {
          if (target.hidden && target.id !== 'row-slotinsert') continue;
          const label = target.querySelector(':scope > .card-label > :is(label,span,button), :scope > label:not(.switch)');
          const description = helpText(label?.parentElement.dataset.settingHelp);
          const controls = [...target.querySelectorAll(
            'input[id], select[id], textarea[id], button[data-i18n], [role=radiogroup][id], mdui-button[id], ' +
            'mdui-text-field[id], mdui-select[id], mdui-switch[id], mdui-checkbox[id], mdui-segmented-button-group[id], mdui-button[data-i18n]'
          )];
          const titles = [...target.querySelectorAll(
            'label, button[data-i18n], mdui-button[data-i18n], mdui-checkbox, mdui-segmented-button, mdui-menu-item, option, .help-details summary, .help-details p, .shortcut-action'
          )].map(caption);
          const title = caption(label) || titles.find(Boolean);
          const keywords = controls.map(control => aliases[control.id] ? text(aliases[control.id]) : '');
          if (title) match(category, title, titles.concat(keywords, description).join(' '), target);
          for (const control of controls) {
            const param = control.closest('.param-field');
            const paramLabel = param?.querySelector(':scope > .card-label > :is(label,span)');
            const own = control.matches('mdui-checkbox, mdui-button, button')
              ? caption(control.closest('tr')?.querySelector('.shortcut-action') || control)
              : caption(paramLabel || control.closest('label'));
            const ownRelated = paramLabel ? helpText(paramLabel.parentElement?.dataset.settingHelp) : '';
            if (own && own !== title) match(category, own, ownRelated, param || control.closest('tr, label') || target);
          }
        }
      }
    }
    empty.hidden = !terms.length || Boolean(matches.length);
    resultList.hidden = !matches.length;
    resultList.replaceChildren(...matches.sort((a, b) => a.rank - b.rank).map(({ category, title, target }) =>
      entry(category, title, target ? category.title : category.summary, target)
    ));
  }

  for (const category of categories) {
    category.button = entry(category, category.title, category.summary);
    byCategory.append(category.button);
  }
  select(active);
  const onQueryUpdate = () => {
    renderSearch();
    if (narrowOptions.matches) window.scrollTo(0, 0);
    else panel.querySelector('.settings-index-list').scrollTop = 0;
  };
  query.addEventListener('input', onQueryUpdate);
  query.addEventListener('clear', onQueryUpdate);
  const reset = () => {
    query.value = '';
    renderSearch();
    query.focus();
  };
  query.addEventListener('keydown', event => {
    if (event.isComposing) return;
    if (event.key === 'Escape' && query.value) {
      event.preventDefault();
      reset();
    } else if (event.key === 'Enter' && !resultList.hidden) {
      event.preventDefault();
      resultList.firstElementChild?.click();
    }
  });

  function refresh() {
    for (const category of categories) {
      category.title = caption(category.detail.querySelector('.set-group-t'));
      category.summary = text('opt_ui_summary_' + category.key);
      if (category.button) {
        const tEl = category.button.querySelector('.settings-entry-title');
        const dEl = category.button.querySelector('[slot="description"]');
        if (tEl) tEl.textContent = category.title;
        if (dEl) {
          dEl.textContent = category.summary;
          dEl.title = category.summary;
        }
      }
    }
    renderSearch();
  }

  function selectCategory(key, { reveal = true } = {}) {
    const category = categories.find(item => item.key === key);
    if (!category) return false;
    select(category, null, reveal ? category.button : null);
    return true;
  }

  return { refresh, refreshSearch: renderSearch, selectCategory };
}
