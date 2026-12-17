/* Shared M3 roles for extension pages and the translation panel shadow host. */
(() => {
  const palettes = window.RTM3Palettes;
  function hexToRgb(hex) {
    const clean = String(hex || '').replace(/^#/, '');
    if (clean.length !== 6) return '';
    return `${parseInt(clean.slice(0, 2), 16)}, ${parseInt(clean.slice(2, 4), 16)}, ${parseInt(clean.slice(4, 6), 16)}`;
  }
  /* 每个元素上次 apply 的主题签名（色板名 + 实际生效模式）。
     启动引导脚本先 apply 一次后，popup/options 再用相同参数调用时可直接跳过。 */
  const lastSignatures = new WeakMap();

  function resolveTheme(color, mode) {
    const name = Object.hasOwn(palettes, color) ? color : 'purple';
    const resolved = mode === 'light' ? 'light' : 'dark';
    return { name, resolved, signature: name + '|' + resolved };
  }

  function apply(element, color, mode) {
    const { name, resolved, signature } = resolveTheme(color, mode);
    const roles = palettes[name][resolved];
    const defaultRoles = palettes.purple[resolved];
    element.style.setProperty('--m3-default-primary', defaultRoles.primary);
    element.style.setProperty('--m3-default-on-primary', defaultRoles.onPrimary);
    const isRoot = element === document.documentElement;
    if (isRoot) {
      element.classList.toggle('mdui-theme-dark', resolved === 'dark');
      element.classList.toggle('mdui-theme-light', resolved === 'light');
    }
    for (const [role, value] of Object.entries(roles)) {
      const kebab = role.replace(/[A-Z]/g, c => '-' + c.toLowerCase());
      element.style.setProperty('--m3-' + kebab, value);
      if (isRoot) {
        const rgb = hexToRgb(value);
        if (rgb) element.style.setProperty('--mdui-color-' + kebab, rgb);
      }
    }
    if (isRoot) {
      const opposite = palettes[name][resolved === 'light' ? 'dark' : 'light'];
      const map = {
        'background': roles.surface,
        'on-background': roles.onSurface,
        'surface-container-lowest': roles.surface,
        'surface-container-highest': roles.surfaceContainerHigh,
        'surface-variant': roles.surfaceContainerHigh,
        'surface-dim': resolved === 'light' ? roles.surfaceContainerHigh : roles.surface,
        'surface-bright': resolved === 'light' ? roles.surface : roles.surfaceContainerHigh,
        'surface-tint-color': roles.primary,
        'secondary': roles.primary,
        'on-secondary': roles.onPrimary,
        'inverse-surface': roles.onSurface,
        'inverse-on-surface': roles.surface,
        'inverse-primary': opposite.primary,
      };
      for (const [token, hex] of Object.entries(map)) {
        const rgb = hexToRgb(hex);
        if (rgb) element.style.setProperty('--mdui-color-' + token, rgb);
      }
      element.style.setProperty('--mdui-color-scrim', '0, 0, 0');
      element.style.setProperty('--mdui-color-shadow', '0, 0, 0');
    }
    lastSignatures.set(element, signature);
    return name;
  }

  /* 颜色 + mode 与该元素上次 apply 完全一致时跳过全部 style.setProperty / class 切换。
     返回 true 表示本次真正写入，false 表示命中缓存跳过。apply 原 API 与返回值保持不变。 */
  function applyIfChanged(element, color, mode) {
    const { signature } = resolveTheme(color, mode);
    if (lastSignatures.get(element) === signature) return false;
    apply(element, color, mode);
    return true;
  }

  function lastAppliedSignature(element) {
    return lastSignatures.get(element) || null;
  }

  function resolveMode(theme) {
    if (theme === 'light' || theme === 'dark') return theme;
    return matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }
  window.RTM3Theme = { apply, applyIfChanged, lastAppliedSignature, resolveMode, palettes };
  // Extension pages start hidden until the persisted theme is available.
  if (location.protocol.endsWith('-extension:')) {
    const root = document.documentElement;
    root.style.visibility = 'hidden';
    chrome.storage.local.get('state').then(({state}) => {
      const settings = state?.settings || {};
      const mode = resolveMode(settings.theme);
      root.dataset.theme = mode;
      // 与 popup.js init 的 applyTheme 共用签名缓存：两个 storage 回调谁先返回都只写一次。
      applyIfChanged(root, settings.themeColor, mode);
    }).catch(() => {
      const mode = resolveMode('auto');
      root.dataset.theme = mode;
      applyIfChanged(root, 'purple', mode);
    }).finally(() => { root.style.visibility = ''; });
  }
})();
