/* Shared M3 roles for extension pages and the translation panel shadow host. */
(() => {
  const palettes = window.RTM3Palettes;
  function hexToRgb(hex) {
    const clean = String(hex || '').replace(/^#/, '');
    if (clean.length !== 6) return '';
    return `${parseInt(clean.slice(0, 2), 16)}, ${parseInt(clean.slice(2, 4), 16)}, ${parseInt(clean.slice(4, 6), 16)}`;
  }
  function apply(element, color, mode) {
    const name = Object.hasOwn(palettes, color) ? color : 'purple';
    const resolved = mode === 'light' ? 'light' : 'dark';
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
    return name;
  }
  function resolveMode(theme) {
    if (theme === 'light' || theme === 'dark') return theme;
    return matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }
  window.RTM3Theme = { apply, resolveMode, palettes };
  // Extension pages start hidden until the persisted theme is available.
  if (location.protocol.endsWith('-extension:')) {
    const root = document.documentElement;
    root.style.visibility = 'hidden';
    chrome.storage.local.get('state').then(({state}) => {
      const settings = state?.settings || {};
      const mode = resolveMode(settings.theme);
      root.dataset.theme = mode;
      apply(root, settings.themeColor, mode);
    }).catch(() => {
      const mode = resolveMode('auto');
      root.dataset.theme = mode;
      apply(root, 'purple', mode);
    }).finally(() => { root.style.visibility = ''; });
  }
})();
