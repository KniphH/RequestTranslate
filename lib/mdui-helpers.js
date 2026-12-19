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

/** Sync multiple-select value without letting MDUI's async programmatic `change` echo save state. */
export function setMultiValue(el, values) {
  const arr = Array.isArray(values) ? values.map((v) => String(v)) : [];
  el.dataset.prevValue = JSON.stringify(arr);
  el.dataset.rtSyncing = '1';
  el.value = arr;
  el.requestUpdate?.();
  Promise.resolve(el.updateComplete).finally(() => {
    setTimeout(() => {
      delete el.dataset.rtSyncing;
    }, 0);
  });
}

/** Return the new array only when the user really changed a multiple-select value. */
export function keepMultiValue(el) {
  if (el.dataset.rtSyncing === '1') return null;
  const next = Array.isArray(el.value) ? el.value.map((v) => String(v)) : [];
  const sig = JSON.stringify(next);
  if (sig === (el.dataset.prevValue || '[]')) return null;
  el.dataset.prevValue = sig;
  return next;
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

let tooltipGuarded = false;

/**
 * Guard MDUI <mdui-tooltip> against async work that outlives its DOM.
 *
 * 两个入口都要挡，只挡一个就会漏：
 * - onOpenChange：开/关动画，await 之后整块 DOM 可能已被替换（例如列表整块重绘）。
 * - updatePositioner：由 onWindowScroll 的 rAF 和 ResizeObserver **直接**调用，不经过 onOpenChange。
 *   它第一句就读 this.popupRef.value.offsetHeight —— Lit 的 ref 在 part 重连时会短暂为
 *   undefined，于是抛 Cannot read properties of undefined (reading 'offsetHeight')。
 *   控制台里那条指向 mdui.global.js 第 22 行的报错就是它（整包压缩成一行，列号没有意义）。
 * 跳过一次定位没有副作用：下次 scroll / resize / 打开时会重新算。
 */
function ensureTooltipGuard() {
  if (tooltipGuarded || typeof customElements === 'undefined') return;
  tooltipGuarded = true;
  customElements.whenDefined('mdui-tooltip').then((TooltipCtor) => {
    const proto = (TooltipCtor || customElements.get('mdui-tooltip'))?.prototype;
    if (!proto) return;

    const origOpen = proto.onOpenChange;
    if (typeof origOpen === 'function' && !origOpen._rtGuarded) {
      function safeOnOpenChange(...args) {
        if (!this.isConnected || !this.popupRef?.value) return Promise.resolve();
        return Promise.resolve(origOpen.apply(this, args)).catch((err) => {
          if (!this.isConnected || !this.popupRef?.value) return;
          throw err;
        });
      }
      safeOnOpenChange._rtGuarded = true;
      proto.onOpenChange = safeOnOpenChange;
    }

    const origPosition = proto.updatePositioner;
    if (typeof origPosition === 'function' && !origPosition._rtGuarded) {
      function safeUpdatePositioner(...args) {
        if (!this.isConnected || !this.target || !this.popupRef?.value) return;
        return origPosition.apply(this, args);
      }
      safeUpdatePositioner._rtGuarded = true;
      proto.updatePositioner = safeUpdatePositioner;
    }
  });
}

/**
 * Fill unlabeled <mdui-tooltip> components from their triggers and clear native titles.
 * An explicit tooltip may explain more than the trigger's accessible name.
 */
export function syncTooltips(root = document) {
  ensureTooltipGuard();
  for (const tip of root.querySelectorAll('mdui-tooltip')) {
    const child = tip.firstElementChild;
    if (!child) continue;
    if (!tip.content || child.hasAttribute('title')) {
      tip.content = child.getAttribute('aria-label') || child.getAttribute('title') || '';
    }
    child.removeAttribute('title');
  }
}

let clippedTooltipResizeBound = false;

/** Read the current text and clipping at the moment a tooltip would open. */
export function bindClippedTextTooltip(tip, readText) {
  tip.setAttribute('data-clipped-text-tooltip', '');
  if (!clippedTooltipResizeBound) {
    window.addEventListener('resize', () => {
      for (const openTip of document.querySelectorAll('mdui-tooltip[data-clipped-text-tooltip][open]')) {
        openTip.open = false;
      }
    });
    clippedTooltipResizeBound = true;
  }
  tip.addEventListener('open', event => {
    if (event.target !== tip) return;
    const text = readText();
    if (!text) {
      event.preventDefault();
      tip.open = false;
      return;
    }
    tip.content = text;
  });
}

/**
 * Show a brief non-blocking M3 snackbar for transient feedback (e.g. copied to clipboard).
 */
export function showSnackbar(message) {
  if (!message || typeof globalThis.mdui?.snackbar !== 'function') return;
  // 短文案保持轻快 1.8s；较长的失败说明给足阅读时间但不超过 8s。
  const length = [...String(message)].length;
  const autoCloseDelay = Math.min(8000, Math.max(1800, length * 120));
  globalThis.mdui.snackbar({
    message,
    placement: 'bottom',
    autoCloseDelay,
    queue: 'rt-feedback'
  });
}

/**
 * Read whether a collapse item value is active on an <mdui-collapse>.
 */
export function isCollapseOpen(collapseEl, itemValue = 'open') {
  if (!collapseEl) return false;
  const val = collapseEl.value;
  return Array.isArray(val) ? val.includes(itemValue) : val === itemValue;
}

/**
 * Sync <mdui-collapse> expanded state and trigger aria-expanded / .is-open state.
 */
export function setCollapseOpen(collapseEl, open, itemValue = 'open') {
  if (!collapseEl) return;
  const item = collapseEl.querySelector(`mdui-collapse-item[value="${itemValue}"]`) ||
    collapseEl.querySelector('mdui-collapse-item');
  const active = Boolean(open);
  collapseEl.value = collapseEl.accordion ? (active ? itemValue : '') : (active ? [itemValue] : []);
  if (item) {
    item.classList.toggle('is-open', active);
    const trigger = item.querySelector('[slot="header"][aria-expanded], [slot="header"] [aria-expanded]');
    trigger?.setAttribute('aria-expanded', String(active));
  }
}

/**
 * Keep .is-open and aria-expanded synced whenever an <mdui-collapse> changes state.
 */
export function bindCollapseA11y(root = document) {
  root.addEventListener('change', event => {
    const collapse = event.target;
    if (!collapse || collapse.tagName !== 'MDUI-COLLAPSE') return;
    for (const item of collapse.children) {
      if (item.tagName !== 'MDUI-COLLAPSE-ITEM') continue;
      const open = isCollapseOpen(collapse, item.getAttribute('value') || 'open');
      item.classList.toggle('is-open', open);
      const trigger = item.querySelector('[slot="header"][aria-expanded], [slot="header"] [aria-expanded]');
      trigger?.setAttribute('aria-expanded', String(open));
    }
  });
  root.addEventListener('keydown', event => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    const headerBtn = event.target?.closest?.('[slot="header"][role="button"]');
    if (!headerBtn) return;
    event.preventDefault();
    headerBtn.click();
  });
}

/**
 * Keep <mdui-select> menus sized to content without overflowing the viewport edge.
 * Expands leftward (bottom-end / top-end) when right-hand space is insufficient.
 * A constrained layout can also fit the menu's height to the visible viewport.
 */
export function bindAdaptiveSelectMenus(root = document, viewportLayout = null) {
  const attach = (select) => {
    if (!select || select.tagName !== 'MDUI-SELECT' || select.dataset.rtMenuBound === '1') return;
    select.dataset.rtMenuBound = '1';
    const wireDropdown = () => {
      const dropdown = select.shadowRoot?.querySelector('mdui-dropdown');
      const menu = select.shadowRoot?.querySelector('[part="menu"]');
      if (!dropdown || !menu || dropdown.dataset.rtAlignBound === '1') return;
      dropdown.dataset.rtAlignBound = '1';
      const positionMenu = () => {
        const triggerRect = select.getBoundingClientRect();
        const triggerW = Math.ceil(triggerRect.width);
        if (!triggerW) return;
        if (viewportLayout) {
          const viewport = viewportLayout.scrollArea.getBoundingClientRect();
          if (triggerRect.bottom <= viewport.top || triggerRect.top >= window.innerHeight) {
            dropdown.open = false;
            return;
          }
        }
        select.style.setProperty('--rt-select-w', `${triggerW}px`);

        const panelEl = dropdown.shadowRoot?.querySelector('[part="panel"]');
        const needsMeasurement = panelEl?.hidden;
        if (needsMeasurement) {
          panelEl.style.visibility = 'hidden';
          panelEl.hidden = false;
        }

        const menuW = menu.offsetWidth || triggerW;
        const vw = document.documentElement.clientWidth || window.innerWidth;
        const margin = 12;
        const fitsRight = triggerRect.left + menuW <= vw - margin;
        const fitsLeft = triggerRect.right - menuW >= margin;
        const align = (!fitsRight && (fitsLeft || triggerRect.right >= vw - triggerRect.left)) ? 'end' : 'start';
        const maxAvail = Math.max(triggerW, Math.floor((align === 'end' ? triggerRect.right : vw - triggerRect.left) - margin));
        select.style.setProperty('--rt-menu-max-w', `${maxAvail}px`);

        let vertical = select.getAttribute('placement') === 'top' ? 'top' : 'bottom';
        if (viewportLayout) {
          const edge = 8;
          const above = Math.floor(triggerRect.top - edge);
          const below = Math.floor(window.innerHeight - triggerRect.bottom - edge);
          const preferredHeight = parseFloat(getComputedStyle(select).getPropertyValue('--rt-menu-height-limit'));
          const needed = Math.min(preferredHeight, menu.scrollHeight);
          vertical = below >= needed || below >= above ? 'bottom' : 'top';
          const available = Math.max(0, vertical === 'top' ? above : below);
          select.style.setProperty('--rt-menu-available-height', `${available}px`);
        }
        if (needsMeasurement) {
          panelEl.hidden = true;
          panelEl.style.removeProperty('visibility');
        }

        const placement = `${vertical}-${align}`;
        if (viewportLayout && dropdown.placement === placement) {
          // Reapply the position when the trigger or the available height changes on the same side.
          dropdown.requestUpdate('placement', undefined);
        }
        dropdown.placement = placement;
      };

      let frame = 0;
      const schedule = () => {
        if (!dropdown.open || frame) return;
        frame = requestAnimationFrame(() => {
          frame = 0;
          if (dropdown.open) positionMenu();
        });
      };
      const observer = viewportLayout ? new ResizeObserver(schedule) : null;
      dropdown.addEventListener('open', (event) => {
        if (event.target !== dropdown) return;
        positionMenu();
        if (!observer || !dropdown.open) return;
        for (const element of [select, menu, ...viewportLayout.layoutElements]) observer.observe(element);
        viewportLayout.scrollArea.addEventListener('scroll', schedule);
        window.addEventListener('resize', schedule);
      });
      if (observer) {
        dropdown.addEventListener('close', (event) => {
          if (event.target !== dropdown) return;
          observer.disconnect();
          viewportLayout.scrollArea.removeEventListener('scroll', schedule);
          window.removeEventListener('resize', schedule);
          cancelAnimationFrame(frame);
          frame = 0;
        });
      }
    };
    if (select.shadowRoot) wireDropdown();
    else customElements.whenDefined('mdui-select').then(() => select.updateComplete.then(wireDropdown));
  };

  for (const el of root.querySelectorAll('mdui-select')) attach(el);
}
