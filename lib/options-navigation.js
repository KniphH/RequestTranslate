import { uiIcon } from './ui-icons.js';
import { focusWhenReady } from './mdui-helpers.js';

export const narrowOptions = matchMedia('(width < 768px)');
export const compactOptions = matchMedia('(768px <= width < 1200px)');
const listPositions = new WeakMap();
const tabPositions = new WeakMap();
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
const navigationEasing = 'cubic-bezier(0.2, 0, 0, 1)';
const navigationAnimations = new Set();
let pendingNavigation;
let tabTransition;
let categoryTransition;

function cancelNavigationAnimations() {
  pendingNavigation = null;
  for (const animation of navigationAnimations) animation.cancel();
  navigationAnimations.clear();
  finishTabTransition();
  finishCategoryTransition();
}

function animateNavigationPair(leaving, entering, duration, finish) {
  const timing = { duration, easing: navigationEasing, fill: 'both' };
  const animations = [leaving, entering].map(({ layer, frames }) => layer.animate(frames, timing));
  animations[0].addEventListener('finish', finish, { once: true });
  return animations;
}

function finishNavigationPair(leaving, animations) {
  leaving.hidden = true;
  leaving.inert = false;
  for (const animation of animations) animation.cancel();
}

function finishTabTransition() {
  if (!tabTransition) return;
  const { leaving, entering, animations } = tabTransition;
  tabTransition = null;
  finishNavigationPair(leaving, animations);
  leaving.classList.remove('is-leaving');
  leaving.style.removeProperty('--tab-exit-top');
  entering.classList.remove('is-entering');
}

export function switchOptionsTab(leaving, entering, direction) {
  cancelNavigationAnimations();
  const narrow = narrowOptions.matches;
  if (narrow && leaving) tabPositions.set(leaving, window.scrollY);

  if (leaving && direction && !reducedMotion.matches) {
    if (narrow) leaving.style.setProperty('--tab-exit-top', `${leaving.getBoundingClientRect().top}px`);
    leaving.inert = true;
    leaving.classList.add('is-leaving');
    entering.classList.add('is-entering');
    tabTransition = { leaving, entering, direction, animations: [] };
    queueMicrotask(startTabTransition);
  } else if (leaving) {
    leaving.hidden = true;
  }
  leaving?.classList.remove('is-active');
  entering.hidden = false;
  entering.classList.add('is-active');
  if (narrow) {
    syncMobileNavigation(entering);
    window.scrollTo(0, tabPositions.get(entering) || 0);
  }
}

function startTabTransition() {
  const transition = tabTransition;
  if (!transition || transition.animations.length) return;
  const { leaving, entering, direction } = transition;
  const distance = 28 * direction;
  const { left } = getComputedStyle(leaving);
  const origin = parseFloat(left) || 0;
  // Offsets preserve the viewport containing block of the fixed mobile FAB.
  transition.animations = animateNavigationPair(
    { layer: leaving, frames: [
      { left: `${origin}px`, opacity: 1 },
      { left: `${origin - distance}px`, opacity: 0 }
    ] },
    { layer: entering, frames: [
      { left: `${distance}px`, opacity: 0 },
      { left: '0px', opacity: 1 }
    ] },
    220,
    () => { if (tabTransition === transition) finishTabTransition(); }
  );
}

function restoreSearchRevealed(detail) {
  const temporary = detail.querySelector('[data-search-revealed]');
  if (!temporary) return;
  temporary.removeAttribute('data-search-revealed');
  temporary.hidden = Boolean(temporary.querySelector('mdui-select, select')?.disabled);
}

function finishCategoryTransition() {
  if (!categoryTransition) return;
  const { leaving, entering, animations } = categoryTransition;
  categoryTransition = null;
  finishNavigationPair(leaving, animations);
  restoreSearchRevealed(leaving);
  leaving.classList.remove('is-detail-leaving');
  leaving.style.removeProperty('--detail-exit-top');
  leaving.style.removeProperty('--detail-exit-height');
  entering.classList.remove('is-detail-entering');
}

function startCategoryTransition(leaving, entering, direction, button) {
  const scroller = leaving.parentElement;
  const viewport = scroller.getBoundingClientRect();
  const pane = scroller.parentElement.getBoundingClientRect();
  const body = leaving.querySelector('.set-group-body');
  const offset = body.getBoundingClientRect().top - viewport.top;
  const distance = 16 * direction;
  if (leaving.contains(document.activeElement)) focusWhenReady(button, { preventScroll: true });
  // Keep the old viewport out of the scroller's layout, with the content at its last scroll offset.
  leaving.style.setProperty('--detail-exit-top', `${viewport.top - pane.top}px`);
  leaving.style.setProperty('--detail-exit-height', `${viewport.height}px`);
  leaving.inert = true;
  leaving.classList.add('is-detail-leaving');
  entering.classList.add('is-detail-entering');
  const transition = { leaving, entering, animations: [] };
  transition.animations = animateNavigationPair(
    { layer: body, frames: [
      { transform: `translateY(${offset}px)`, opacity: 1 },
      { transform: `translateY(${offset - distance}px)`, opacity: 0 }
    ] },
    { layer: entering.querySelector('.set-group-body'), frames: [
      { transform: `translateY(${distance}px)`, opacity: 0 },
      { transform: 'none', opacity: 1 }
    ] },
    180,
    () => { if (categoryTransition === transition) finishCategoryTransition(); }
  );
  categoryTransition = transition;
}

function navigationLayers(panel) {
  const settingsPage = panel.querySelector('.set-group:not([hidden])');
  if (panel.classList.contains('show-detail')) {
    return settingsPage
      ? settingsPage.querySelectorAll(':scope > .set-group-body')
      : panel.querySelectorAll('.editor:not([hidden]) > .detail-card-body');
  }
  // The list content moves independently of its sticky app bar and fixed FAB.
  return panel.querySelectorAll(
    ':scope > .list > :not([data-mobile-app-bar], .list-fab-tooltip, .list-widget, [hidden]), ' +
    ':scope > .list > .list-widget > :not([data-mobile-app-bar], [hidden])'
  );
}

function startNavigationAnimation() {
  const request = pendingNavigation;
  pendingNavigation = null;
  if (!request) return;
  cancelNavigationAnimations();

  const { panel, transition } = request;
  if (reducedMotion.matches || panel.hidden) return;
  const style = getComputedStyle(panel);
  const easing = style.getPropertyValue('--options-navigation-easing').trim();
  const duration = parseFloat(style.getPropertyValue('--options-navigation-duration'));
  const distance = style.direction === 'rtl' ? -12 : 12;
  const offset = transition === 'list' ? -distance : distance;
  const frames = [
    { opacity: 0.72, transform: `translateX(${offset}px)` },
    { opacity: 1, transform: 'none' }
  ];

  const layers = [...navigationLayers(panel)].filter(layer => layer?.getClientRects().length);
  for (const layer of layers) {
    const animation = layer.animate(frames, { duration, easing });
    navigationAnimations.add(animation);
    animation.addEventListener('finish', () => navigationAnimations.delete(animation), { once: true });
  }
}

function animateOptionsNavigation(panel, transition) {
  // A deep link can change the tab and its destination in the same event.
  if (tabTransition?.entering === panel && !tabTransition.animations.length) return;
  if (!pendingNavigation) queueMicrotask(startNavigationAnimation);
  pendingNavigation = { panel, transition };
}

function detailBackButton(panel) {
  const detail = panel.querySelector('.editor:not([hidden]), .set-group:not([hidden])');
  return detail?.querySelector('[data-list-back]');
}

function syncMobileNavigation(panel) {
  if (!panel?.classList.contains('is-active')) return;
  const nav = document.getElementById('mobile-nav-shell');
  if (!nav) return;
  const detail = panel.classList.contains('show-detail');
  if (detail && nav.contains(document.activeElement)) {
    focusWhenReady(detailBackButton(panel), { preventScroll: true });
  }
  nav.inert = detail;
}

export function openOptionsDetail(panel, listScroll = window.scrollY) {
  const opensDetail = narrowOptions.matches && !panel.classList.contains('show-detail');
  if (opensDetail) listPositions.set(panel, listScroll);
  panel.classList.add('show-detail');
  if (opensDetail) animateOptionsNavigation(panel, 'detail');
  if (narrowOptions.matches) {
    const back = detailBackButton(panel);
    if (back) {
      window.scrollTo(0, 0);
      focusWhenReady(back, { preventScroll: true });
    }
    syncMobileNavigation(panel);
  }
}

export function closeOptionsDetail(panel) {
  const wasDetail = panel.classList.contains('show-detail');
  panel.classList.remove('show-detail');
  if (!wasDetail || !narrowOptions.matches || !panel.classList.contains('is-active')) return;
  syncMobileNavigation(panel);
  window.scrollTo(0, listPositions.get(panel) || 0);
  animateOptionsNavigation(panel, 'list');
  const previous = panel.querySelector('[data-last-result]') ||
    panel.querySelector('.cfg-item.is-active, .settings-entry[aria-pressed=true]') ||
    panel.querySelector('.list-fab-tooltip > mdui-fab, .list-title mdui-button-icon, .list-title button');
  focusWhenReady(previous, { preventScroll: true });
}

function bindDetailScrollExtension(app, header) {
  const scrollers = [...app.querySelectorAll('.detail-pane > :is(.editor-scroll, .settings-detail)')];
  const observer = new ResizeObserver(() => {
    if (narrowOptions.matches) return;
    const bar = header.getBoundingClientRect();
    const center = bar.top + bar.height / 2;
    for (const scroller of scrollers) {
      if (!scroller.clientHeight) continue;
      const pane = scroller.parentElement.getBoundingClientRect();
      const distance = pane.top - center;
      // The laid-out rows include their gaps, independent of the scrollport's compensation padding.
      const rows = [...scroller.children].filter(row => !row.classList.contains('is-detail-leaving') && row.getClientRects().length);
      const contentHeight = rows.length
        ? rows.at(-1).getBoundingClientRect().bottom - rows[0].getBoundingClientRect().top
        : 0;
      const extendsUnderBar = distance > 0 && contentHeight - pane.height >= distance &&
        getComputedStyle(scroller).overflowY === 'auto';
      const extension = extendsUnderBar ? `${distance}px` : '';
      if (extension !== scroller.style.getPropertyValue('--detail-scroll-extension')) {
        scroller.style.setProperty('--detail-scroll-extension', extension);
      }
    }
  });
  observer.observe(header, { box: 'border-box' });
  for (const scroller of scrollers) {
    observer.observe(scroller.parentElement, { box: 'border-box' });
    for (const child of scroller.children) observer.observe(child, { box: 'border-box' });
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
  const cfgList = document.getElementById('cfg-list');
  const cfgFooter = document.getElementById('cfg-list-foot');
  const ocrSwitch = app.querySelector('.ocr-switch');
  const ocrFooter = app.querySelector('.ocr-list-foot .sidebar-footer-row');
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
    if (narrow) cfgList.before(cfgFooter);
    else cfgList.after(cfgFooter);
    (narrow ? ocrTools : ocrFooter).prepend(ocrSwitch);
    for (const [fab, desktopHost, mobileHost] of listFabs) {
      if (!fab || !desktopHost || !mobileHost) continue;
      fab.size = narrow ? 'normal' : 'small';
      const target = narrow ? mobileHost : desktopHost;
      const tooltip = fab.parentElement;
      if (tooltip.parentElement !== target) target.append(tooltip);
    }
    onViewportSync?.(narrow);
    if (narrow) syncMobileNavigation(app.querySelector('.tabpanel.is-active'));
    if (focused?.getClientRects().length && focused !== document.activeElement) {
      focusWhenReady(focused, { preventScroll: true });
    }
  };

  layout();
  bindDetailScrollExtension(app, header);
  // CSS may clamp the old scroll position before the media-query event runs.
  document.addEventListener('scroll', event => {
    const scroller = event.target;
    if (narrowOptions.matches) {
      if (scroller === document) mobileOffset = window.scrollY;
    } else if (scroller.matches?.('.list, .list-body, .builtin-entries, .settings-index-list, .editor-scroll, .settings-detail')) {
      desktopOffsets.set(scroller, scroller.scrollTop);
      const list = scroller.closest('.list');
      if (list && scroller.scrollTop) desktopListScroller.set(list, scroller);
    }
  }, { capture: true, passive: true });
  narrowOptions.addEventListener('change', () => {
    cancelNavigationAnimations();
    layout();
    const panel = app.querySelector('.tabpanel.is-active');
    const list = panel?.querySelector(':scope > .list');
    const detail = panel?.querySelector('.detail-pane > :is(.editor-scroll:has(.editor:not([hidden])), .settings-detail)');
    const listScroller = desktopListScroller.get(list) ||
      list?.querySelector('.list-body:not([hidden]), .settings-index-list, .builtin-entries') || list;
    const scroller = panel?.classList.contains('show-detail') && detail ? detail : listScroller;
    if (narrowOptions.matches) window.scrollTo(0, desktopOffsets.get(scroller) || 0);
    else if (scroller) scroller.scrollTop = mobileOffset;
  });
  window.addEventListener('resize', () => {
    finishTabTransition();
    finishCategoryTransition();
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
    if (back) closeOptionsDetail(back.closest('.tabpanel'));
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
  'lang-map-entry': 'opt_lang_map_hint',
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
  const setCategoryLabel = detail => {
    const title = caption(detail.querySelector('.set-group-t'));
    detail.setAttribute('aria-label', title);
    return title;
  };
  const categories = [...panel.querySelectorAll('.set-group')].map(detail => ({
    detail,
    key: detail.dataset.category,
    title: setCategoryLabel(detail),
    summary: text('opt_ui_summary_' + detail.dataset.category)
  }));
  let active = categories[0];
  let highlighted, highlightTimer;

  function select(category, target, itemEl, fromDirectory = false) {
    if (target?.hidden && target.id !== 'row-slotinsert') return;
    const changedCategory = active !== category;
    if (changedCategory || !fromDirectory) finishCategoryTransition();
    const animate = changedCategory && fromDirectory && panel.classList.contains('is-active') &&
      !narrowOptions.matches && !reducedMotion.matches && !tabTransition;
    if (changedCategory) {
      if (animate) {
        const direction = Math.sign(categories.indexOf(category) - categories.indexOf(active));
        startCategoryTransition(active.detail, category.detail, direction, itemEl);
      } else {
        restoreSearchRevealed(active.detail);
      }
    }
    active = category;
    for (const item of categories) {
      const isActive = item === category;
      item.detail.hidden = !isActive && item.detail !== categoryTransition?.leaving;
      item.button.active = isActive;
      item.button.setAttribute('aria-pressed', String(isActive));
    }
    if (itemEl) {
      panel.querySelector('[data-last-result]')?.removeAttribute('data-last-result');
      itemEl.setAttribute('data-last-result', '');
      openOptionsDetail(panel);
    }
    onSelect(category.key);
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
    const desktopPane = !narrowOptions.matches && category.detail.closest('.detail-pane');
    const block = desktopPane && target.offsetHeight > desktopPane.clientHeight ? 'start' : 'center';
    target.scrollIntoView({ block });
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

    const endIcon = doc.createElement('span');
    endIcon.slot = 'end-icon';
    endIcon.className = 'settings-entry-chevron';
    endIcon.innerHTML = uiIcon('right');

    item.append(icon, titleEl, desc, endIcon);
    const activate = () => {
      if (category.key === 'appearance') {
        focusWhenReady(compactOptions.matches ? doc.getElementById('top-more-toggle') : themeControl);
      }
      else select(category, target, item, item.parentElement === byCategory);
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
          const keywords = [target, ...controls].map(control => aliases[control.id] ? text(aliases[control.id]) : '');
          const shortcutLink = target.querySelector('#btn-hotkey-open');
          if (shortcutLink) {
            const linkLabel = text(shortcutLink.dataset.uiLabel);
            titles.push(linkLabel);
            keywords.push(text(aliases[shortcutLink.id]));
            match(category, linkLabel, [title, ...keywords, description].join(' '), target);
          }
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
      category.title = setCategoryLabel(category.detail);
      category.summary = text('opt_ui_summary_' + category.key);
      if (category.button) {
        const tEl = category.button.querySelector('.settings-entry-title');
        const dEl = category.button.querySelector('[slot="description"]');
        if (tEl) tEl.textContent = category.title;
        if (dEl) dEl.textContent = category.summary;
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
