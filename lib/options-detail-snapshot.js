const boxProperties = [
  'backgroundColor', 'borderTop', 'borderRight', 'borderBottom', 'borderLeft',
  'borderRadius', 'boxShadow', 'opacity', 'outline', 'outlineOffset'
];
const textProperties = [
  'color', 'direction', 'fontFamily', 'fontSize', 'fontStyle', 'fontWeight',
  'letterSpacing', 'lineHeight', 'textAlign', 'textDecoration', 'textTransform',
  'whiteSpace', 'overflowWrap', 'wordBreak'
];
const svgAttributes = [
  'viewBox', 'd', 'fill', 'fill-rule', 'stroke', 'stroke-width', 'stroke-linecap',
  'stroke-linejoin', 'paint-order', 'transform', 'points', 'cx', 'cy', 'r',
  'x', 'y', 'width', 'height', 'rx'
];

function copyProperties(target, style, names) {
  for (const name of names) target.style[name] = style[name];
}

function place(target, rect, origin) {
  Object.assign(target.style, {
    position: 'absolute', margin: '0', boxSizing: 'border-box',
    left: `${rect.left - origin.left}px`, top: `${rect.top - origin.top}px`,
    width: `${rect.width}px`, height: `${rect.height}px`
  });
}

function copyIcon(source) {
  if (!['svg', 'g', 'path', 'circle', 'rect', 'polyline', 'polygon'].includes(source.localName)) return null;
  const icon = document.createElementNS('http://www.w3.org/2000/svg', source.localName);
  for (const name of svgAttributes) {
    const value = source.getAttribute(name);
    if (value && !/url\(/i.test(value)) icon.setAttribute(name, value);
  }
  for (const child of source.children) {
    const part = copyIcon(child);
    if (part) icon.append(part);
  }
  return icon;
}

function maskedLines(value) {
  return value.slice(0, 4096).replace(/\S+/g, '••••');
}

function paintText(source, parent, origin, style, mask) {
  if (!source.data.trim()) return;
  const range = document.createRange();
  range.selectNodeContents(source);
  const rect = range.getBoundingClientRect();
  const text = document.createElement('span');
  place(text, rect, origin);
  copyProperties(text, style, textProperties);
  if (range.getClientRects().length === 1) text.style.whiteSpace = 'nowrap';
  text.textContent = mask ? maskedLines(source.data) : source.data;
  parent.append(text);
}

function paintField(source, box, style, secret) {
  if (source.type === 'file') return;
  const textarea = source.localName === 'textarea';
  const value = secret && source.value ? '••••••'
    : source.matches('.rb-request, .rb-image-request') ? maskedLines(source.value)
      : source.value || source.placeholder;
  const text = document.createElement('span');
  box.style.overflow = 'hidden';
  copyProperties(text, style, textProperties);
  Object.assign(text.style, {
    position: 'absolute',
    insetInlineStart: `calc(${style.paddingInlineStart} - ${secret ? 0 : source.scrollLeft}px)`,
    insetInlineEnd: style.paddingInlineEnd,
    top: textarea ? `calc(${style.paddingTop} - ${secret ? 0 : source.scrollTop}px)` : '50%',
    transform: textarea ? 'none' : 'translateY(-50%)',
    whiteSpace: textarea ? style.whiteSpace : 'pre',
    overflow: 'hidden', textOverflow: style.textOverflow
  });
  text.textContent = value;
  box.append(text);
}

// Rebuild the visible editor as passive, styled boxes in an isolated shadow root.
export function captureOptionsDetail(editor, viewport) {
  const snapshot = document.createElement('div');
  snapshot.setAttribute('aria-hidden', 'true');
  const scene = document.createElement('div');
  snapshot.attachShadow({ mode: 'closed' }).append(scene);
  Object.assign(scene.style, { position: 'absolute', inset: '0' });
  const editorRect = editor.getBoundingClientRect();
  const origin = { left: editorRect.left, top: viewport.top };

  function paint(source, parent, parentOrigin, inheritedStyle, secret = false, code = false) {
    if (source.nodeType === Node.TEXT_NODE) {
      paintText(source, parent, parentOrigin, inheritedStyle, code);
      return;
    }
    if (source.nodeType !== Node.ELEMENT_NODE) return;
    if (source.localName === 'slot') {
      for (const child of source.assignedNodes({ flatten: true })) {
        paint(child, parent, parentOrigin, inheritedStyle, secret, code);
      }
      return;
    }
    const style = getComputedStyle(source);
    if (style.display === 'none' || style.visibility !== 'visible' || style.opacity === '0') return;
    const rect = source.getBoundingClientRect();
    const nodes = source.shadowRoot?.childNodes ?? source.childNodes;
    if (style.display === 'contents') {
      for (const child of nodes) paint(child, parent, parentOrigin, style, secret, code);
      return;
    }
    if (!rect.width || !rect.height || rect.bottom <= viewport.top || rect.top >= viewport.bottom ||
        rect.right <= editorRect.left || rect.left >= editorRect.right) return;

    const box = source.localName === 'svg' ? copyIcon(source) : document.createElement('div');
    if (!box) return;
    place(box, rect, parentOrigin);
    copyProperties(box, style, boxProperties);
    box.style.color = style.color;
    parent.append(box);
    if (source.localName === 'svg') return;
    if (style.overflowX !== 'visible') box.style.overflowX = 'clip';
    if (style.overflowY !== 'visible') box.style.overflowY = 'clip';
    if (source.matches('input, textarea')) {
      paintField(source, box, style, secret || source.type === 'password');
      return;
    }
    const inner = {
      left: rect.left + parseFloat(style.borderLeftWidth),
      top: rect.top + parseFloat(style.borderTopWidth)
    };
    const masksValue = secret || source.hasAttribute('toggle-password') ||
      (source.id === 'var-value' && !source.querySelector('#var-eye')?.hidden);
    for (const child of nodes) paint(child, box, inner, style, masksValue, code || source.localName === 'pre');
  }

  const editorStyle = getComputedStyle(editor);
  for (const card of editor.children) paint(card, scene, origin, editorStyle);
  return { snapshot, scene };
}
