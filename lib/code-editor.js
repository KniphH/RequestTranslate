import { highlightVariables, inspectCode } from './code-syntax.js';

const editors = new WeakMap();
let nextId = 0;
const sizes = new ResizeObserver((entries) => {
  for (const { target } of entries) editors.get(target)?.fit();
});

function locationOf(source, at) {
  const lines = source.slice(0, at).split('\n');
  return [lines.length, lines.at(-1).length + 1];
}

function issueText(source, issue, t) {
  if (issue.at == null) return t('opt_code_json_invalid', 'JSON 格式无效。');
  const position = locationOf(source, issue.at);
  if (issue.json) return t('opt_code_json', '第 $1$ 行，第 $2$ 列：JSON 格式无效。', position);
  if (issue.expected && issue.found) {
    return t('opt_code_mismatch', '第 $1$ 行，第 $2$ 列：应为 $3$，实际为 $4$。', [...position, issue.expected, issue.found]);
  }
  return issue.expected
    ? t('opt_code_unclosed', '第 $1$ 行，第 $2$ 列：此处开始的结构缺少 $3$。', [...position, issue.expected])
    : t('opt_code_unexpected', '第 $1$ 行，第 $2$ 列：多余的 $3$。', [...position, issue.found]);
}

function paintCode(mirror, source, ranges, template) {
  const fragment = document.createDocumentFragment();
  const append = (text, kind) => {
    if (!text) return;
    if (!kind) {
      fragment.append(text);
    } else {
      const span = document.createElement('span');
      span.dataset.token = kind;
      span.textContent = text;
      fragment.append(span);
    }
  };
  const segment = (text, kind) => {
    let copied = 0;
    if (template && kind !== 'comment') {
      highlightVariables(text, (start, end) => {
        append(text.slice(copied, start), kind);
        append(text.slice(start, end), 'variable');
        copied = end;
      });
    }
    append(text.slice(copied), kind);
  };
  let copied = 0;
  for (const { start, end, kind } of ranges) {
    segment(source.slice(copied, start));
    segment(source.slice(Math.max(copied, start), end), kind);
    copied = Math.max(copied, end);
  }
  segment(source.slice(copied));
  if (source.endsWith('\n')) fragment.append('\u200b');
  mirror.replaceChildren(fragment);
}

export function bindCodeEditor(editor, language, t) {
  if (editor.hidden || editors.has(editor)) return;
  const input = document.createElement('div');
  input.className = 'code-input';
  if (editor.wrap === 'off') input.classList.add('code-nowrap');
  const mirror = document.createElement('pre');
  mirror.className = 'code-highlight';
  mirror.setAttribute('aria-hidden', 'true');
  const outline = editor.closest('.code-box') || editor;
  const message = document.createElement('p');
  message.id = 'code-diagnostic-' + ++nextId;
  message.className = 'code-diagnostic';
  message.setAttribute('role', 'status');
  message.hidden = true;
  editor.before(input);
  input.append(mirror, editor);
  (outline === editor ? input : outline).after(message);

  const describedBy = editor.getAttribute('aria-describedby');
  let source;
  let issue;
  let frame = 0;
  let timer = 0;
  let composing = false;
  let lastWidth = -1;
  let lastHeight = -1;
  const scroll = () => {
    mirror.scrollTop = editor.scrollTop;
    mirror.scrollLeft = editor.scrollLeft;
  };
  const fit = () => {
    const width = editor.clientWidth;
    const height = editor.clientHeight;
    if (width !== lastWidth) {
      lastWidth = width;
      mirror.style.width = width + 'px';
    }
    if (height !== lastHeight) {
      lastHeight = height;
      mirror.style.height = height + 'px';
    }
    scroll();
  };
  const diagnose = () => {
    clearTimeout(timer);
    const text = issue ? issueText(source, issue, t) : '';
    message.hidden = !text;
    if (message.textContent !== text) message.textContent = text;
    outline.toggleAttribute('data-code-warning', Boolean(text));
    if (text) {
      editor.setAttribute('aria-invalid', 'true');
      editor.setAttribute('aria-describedby', [describedBy, message.id].filter(Boolean).join(' '));
    } else {
      editor.removeAttribute('aria-invalid');
      if (describedBy) editor.setAttribute('aria-describedby', describedBy);
      else editor.removeAttribute('aria-describedby');
    }
  };
  const refresh = (immediate = true) => {
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
    if (composing) return;
    if (source !== editor.value) {
      source = editor.value;
      // Extremely long pasted data stays editable as plain text.
      const highlighted = source.length > 0 && source.length <= 50000;
      const result = highlighted ? inspectCode(source, language) : null;
      issue = result?.issue;
      if (result) paintCode(mirror, source, result.ranges, language === 'request');
      else mirror.replaceChildren();
      input.classList.toggle('code-painted', highlighted);
      fit();
    }
    if (immediate) diagnose();
    else {
      clearTimeout(timer);
      timer = setTimeout(diagnose, 220);
    }
  };
  editor.addEventListener('input', () => {
    if (!composing && !frame) frame = requestAnimationFrame(() => refresh(false));
  });
  editor.addEventListener('scroll', scroll, { passive: true });
  editor.addEventListener('blur', () => refresh());
  editor.addEventListener('compositionstart', () => {
    composing = true;
    clearTimeout(timer);
    input.classList.add('code-composing');
  });
  editor.addEventListener('compositionend', () => {
    composing = false;
    refresh(false);
    input.classList.remove('code-composing');
  });
  editors.set(editor, { fit, refresh, cancel: () => {
    if (frame) cancelAnimationFrame(frame);
    clearTimeout(timer);
  } });
  sizes.observe(editor);
  refresh();
}

export function refreshCodeEditor(editor) {
  editors.get(editor)?.refresh();
}

export function forgetCodeEditors(container) {
  for (const editor of container.querySelectorAll('.code-input textarea')) {
    sizes.unobserve(editor);
    editors.get(editor)?.cancel();
    editors.delete(editor);
  }
}
