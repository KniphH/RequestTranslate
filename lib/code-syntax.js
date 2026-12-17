import { parseCurl, parseRawHttp, repairJsonBody } from './request-parser.js';

const VARIABLE = /\{\{\s*[A-Za-z_$][\w.$-]*\s*\}\}/g;
const CLOSING = { '{': '}', '[': ']', '(': ')' };
const JSON_TOKENS = /"(?:\\[\s\S]|[^"\\])*(?:"|\\?$)|#[^\n]*|\{\{\s*[A-Za-z_$][\w.$-]*\s*\}\}|-?\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|\b(?:true|false|null)\b|[{}\[\]:,]/g;
const CSS_TOKENS = /\/\*[\s\S]*?(?:\*\/|$)|"(?:\\[\s\S]|[^"\\])*(?:"|\\?$)|'(?:\\[\s\S]|[^'\\])*(?:'|\\?$)|\burl\((?:\\[\s\S]|"[^"]*"|'[^']*'|[^)\\'"])*\)|\\(?:[\da-f]{1,6}\s?|[\s\S])|[+-]?(?:\d*\.\d+|\d+)(?:e[+-]?\d+)?(?:%|[a-z]+)?|[.#@][\w-]+|!important\b|[-\w]+|[{}\[\]():;,=]/gi;
const CSS_NAME = /^[-a-z_][\w-]*$/i;
const CSS_COLOR = /^#(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})$/i;
const SVG_TAGS = /<!--[\s\S]*?(?:-->|$)|<!\[CDATA\[[\s\S]*?(?:\]\]>|$)|<\?[\s\S]*?(?:\?>|$)|<\/?[A-Za-z_][\w.:-]*(?:[^"'<>]|"[^"]*(?:"|$)|'[^']*(?:'|$))*(?:>|(?=<)|$)/g;

function nesting(stack, token, at) {
  if (Object.hasOwn(CLOSING, token)) {
    stack.push({ at, expected: CLOSING[token] });
  } else if (stack.at(-1)?.expected === token) {
    stack.pop();
  } else {
    return { at, expected: stack.at(-1)?.expected, found: token };
  }
}

function unfinishedString(token) {
  if (token.length < 2 || !token.endsWith(token[0])) return true;
  const escapes = /\\+$/.exec(token.slice(0, -1))?.[0].length || 0;
  return escapes % 2 !== 0;
}

function jsonSyntax(body, paint) {
  const stack = [];
  let issue;
  let masked = '';
  let copied = 0;
  for (const match of body.matchAll(JSON_TOKENS)) {
    const [token] = match;
    const at = match.index;
    const end = at + token.length;
    const first = token[0];
    if (first === '"') {
      paint(at, end, /^\s*:/.test(body.slice(end)) ? 'property' : 'string');
      if (unfinishedString(token)) issue ??= { at, expected: '"' };
    } else if (first === '#') {
      paint(at, end, 'comment');
    } else if (token.startsWith('{{')) {
      paint(at, end, 'variable');
      // A stand-in value keeps all source offsets while checking a template.
      masked += body.slice(copied, at) + '0' + token.slice(1).replace(/[^\r\n]/g, ' ');
      copied = end;
    } else if (token.length === 1 && '{}[]:,'.includes(token)) {
      paint(at, end, 'punctuation');
      if ('{}[]'.includes(token)) issue ??= nesting(stack, token, at);
    } else {
      paint(at, end, /^[\d-]/.test(token) ? 'number' : 'keyword');
    }
  }
  issue ??= stack.at(-1);
  if (issue) return issue;
  masked += body.slice(copied);
  try {
    JSON.parse(masked);
  } catch (error) {
    if (!repairJsonBody(masked)) {
      const position = /position (\d+)/.exec(error.message);
      const coordinates = /line (\d+) column (\d+)/.exec(error.message);
      let at;
      if (position) at = Number(position[1]);
      else if (coordinates) {
        const prior = body.split('\n').slice(0, Number(coordinates[1]) - 1);
        at = prior.reduce((total, line) => total + line.length + 1, 0) + Number(coordinates[2]) - 1;
      } else if (/unexpected end/i.test(error.message)) {
        at = body.length;
      }
      return { at, json: true };
    }
  }
}

function requestSyntax(source, paint) {
  const trace = {};
  const raw = parseRawHttp(source, trace);
  const request = raw || parseCurl(source, trace);
  const body = request.body || '';
  const json = /^\s*[[{]/.test(body) && (raw || trace.bodyOffsets);
  const offsets = json && trace.bodyOffsets;
  const bodyStart = raw ? trace.bodyStart : offsets?.[0];
  const bodyEnd = offsets ? offsets.at(-1) + 1 : source.length;
  if (raw) {
    const headers = source.slice(0, bodyStart);
    for (const match of headers.matchAll(/^([ \t]*)(?:(#[^\r\n]*)|([\w-]+[ \t]*:)|([a-z]+)(?=[ \t]+\S))/gmi)) {
      const [, indent, comment, name, method] = match;
      if (method && method.toUpperCase() !== raw.method) continue;
      const start = match.index + indent.length;
      paint(start, match.index + match[0].length, comment ? 'comment' : name ? 'property' : 'method');
    }
  } else {
    for (const [start, end] of trace.comments) paint(start, end, 'comment');
    trace.tokens.forEach(({ start, end, positions }, index) => {
      const value = trace.values[index];
      const option = trace.optionValues.get(index);
      const flagText = option ? value.slice(0, option.offset) : value;
      const flag = flagText.match(/^--[\w.-]+|^-[A-Za-z]+|^curl(?:\.exe)?$/i);
      const flagEnd = flag && positions[flag[0].length - 1] + 1;
      if (flagEnd) paint(start, Math.min(flagEnd, bodyStart ?? end), 'property');
      const textStart = flagEnd || start;
      if (/['"]|https?:\/\//.test(source.slice(textStart, end))) {
        const nestedStart = option?.start ?? bodyStart;
        const nestedEnd = option?.end ?? bodyEnd;
        if (nestedStart == null || nestedStart >= end || nestedEnd <= textStart) {
          paint(textStart, end, 'string');
        } else {
          paint(textStart, nestedStart, 'string');
          paint(nestedEnd, end, 'string');
        }
      }
      if (option) paint(option.start, option.end, option.kind === 'method' ? 'method' : 'property');
    });
  }
  const toSource = (at) => offsets ? offsets[at] ?? bodyEnd : bodyStart + at;
  const issue = json ? jsonSyntax(body, (start, end, kind) => paint(toSource(start), toSource(end - 1) + 1, kind)) : null;
  if (trace.openQuote != null) return { at: trace.openQuote, expected: source[trace.openQuote] };
  return issue?.at == null ? issue : { ...issue, at: toSource(issue.at) };
}

function paintCssStatement(tokens, inBlock, source, paint) {
  // A declaration starts with a property and a colon. A rule followed by "{" can contain pseudo-selectors.
  const prelude = tokens[0]?.[0].startsWith('@');
  const property = inBlock && tokens[1]?.[0] === ':' && CSS_NAME.test(tokens[0][0]) ? tokens[0] : null;
  for (const match of tokens) {
    const [token] = match;
    const at = match.index;
    const end = at + token.length;
    let kind;
    if (match === property || (property && token.startsWith('--'))) kind = 'property';
    else if (/^[@!]/.test(token)) kind = 'keyword';
    else if (/^['"]|^url\(/i.test(token)) kind = 'string';
    else if (/^[+-]?(?:\d|\.\d)/.test(token)) kind = 'number';
    else if (CSS_COLOR.test(token) && (property || prelude)) kind = 'constant';
    else if (CSS_NAME.test(token) && source[end] === '(') kind = 'function';
    else if (token.length === 1 && '{}[]():;,='.includes(token)) kind = 'punctuation';
    else if (!property && !prelude) kind = 'selector';
    if (kind) paint(at, end, kind);
  }
}

function cssSyntax(source, paint) {
  const stack = [];
  let statement = [];
  let issue;
  for (const match of source.matchAll(CSS_TOKENS)) {
    const [token] = match;
    const at = match.index;
    const first = token[0];
    if (first === '\\') continue;
    if (token.startsWith('/*')) {
      paint(at, at + token.length, 'comment');
      if (!token.endsWith('*/') || token.length < 4) issue ??= { at, expected: '*/' };
      continue;
    }
    const expected = stack.at(-1)?.expected;
    if ((expected == null || expected === '}') && token.length === 1 && '{};'.includes(token)) {
      paintCssStatement(statement, expected === '}' && token !== '{', source, paint);
      paint(at, at + 1, 'punctuation');
      statement = [];
    } else {
      statement.push(match);
    }
    if (token.length === 1 && '{}[]()'.includes(token)) {
      issue ??= nesting(stack, token, at);
    } else if ((first === '"' || first === "'") && unfinishedString(token)) {
      issue ??= { at, expected: first };
    }
  }
  paintCssStatement(statement, stack.some(({ expected }) => expected === '}'), source, paint);
  return issue ?? stack.at(-1);
}

function svgSyntax(source, paint) {
  const stack = [];
  let issue;
  for (const match of source.matchAll(SVG_TAGS)) {
    const [token] = match;
    const at = match.index;
    const tag = /^<(\/?)([\w.:-]+)/.exec(token);
    if (!tag) {
      const end = token.startsWith('<!--') ? '-->' : token.startsWith('<!') ? ']]>' : '?>';
      if (!token.endsWith(end)) issue ??= { at, expected: end };
      paint(at, at + token.length, 'comment');
      continue;
    }
    const [, closing, name] = tag;
    const nameStart = at + 1 + closing.length;
    paint(at, nameStart, 'punctuation');
    paint(nameStart, nameStart + name.length, 'tag');
    for (const attr of token.slice(tag[0].length).matchAll(/"[^"]*(?:"|$)|'[^']*(?:'|$)|[\w.:-]+(?=\s*=)|=|\/?>/g)) {
      const [value] = attr;
      const start = at + tag[0].length + attr.index;
      const quoted = /^['"]/.test(value);
      if (quoted && (value.length < 2 || !value.endsWith(value[0]))) issue ??= { at: start, expected: value[0] };
      const kind = quoted ? 'string' : /^[=/>]/.test(value) ? 'punctuation' : 'property';
      paint(start, start + value.length, kind);
    }
    if (!token.endsWith('>')) {
      issue ??= { at, expected: '>' };
    } else if (closing) {
      if (stack.at(-1)?.expected === token.replace(/\s+>$/, '>')) stack.pop();
      else issue ??= { at, expected: stack.at(-1)?.expected, found: '</' + name + '>' };
    } else if (!token.endsWith('/>')) {
      stack.push({ at, expected: '</' + name + '>' });
    }
  }
  return issue ?? stack.at(-1);
}

export function inspectCode(source, language) {
  const ranges = [];
  const paint = (start, end, kind) => {
    if (start < end) ranges.push({ start, end, kind });
  };
  const scan = language === 'request' ? requestSyntax : language === 'css' ? cssSyntax : svgSyntax;
  const issue = source.trim() ? scan(source, paint) : null;
  ranges.sort((left, right) => left.start - right.start);
  return { ranges, issue };
}

export function highlightVariables(source, paint) {
  for (const match of source.matchAll(VARIABLE)) {
    paint(match.index, match.index + match[0].length);
  }
}
