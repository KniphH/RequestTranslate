const SUMMARY_LIMIT = 512;

export function isHttpError(status) {
  return Number.isInteger(status) && status >= 400 && status < 600;
}

export function errorMessageText(value) {
  if (typeof value !== 'string') return '';
  const text = value.trim();
  if (!/\p{L}/u.test(text) || /^[<{\[]/.test(text) ||
      /^(?:undefined|null|nan|true|false|ok|success|n\/a|https?:\/\/\S+)[.!]?$/i.test(text)) return '';
  return text;
}

export function structuredErrorMessage(data) {
  return [data?.error?.message, data?.error, data?.message, data?.detail]
    .map(errorMessageText).find(Boolean) || '';
}

export function responseErrorMessage(raw, contentType) {
  if (!raw) return '';
  try {
    const data = JSON.parse(raw);
    return structuredErrorMessage(data) || errorMessageText(data);
  } catch {
    return /^text\/plain(?:\s*;|$)/i.test(contentType || '') && !/^\s*"/.test(raw)
      ? errorMessageText(raw)
      : '';
  }
}

// Limit the extra field sent to the page after its credentials have been masked.
export function limitErrorSummary(text) {
  if (text.length <= SUMMARY_LIMIT) return text;
  return text.slice(0, SUMMARY_LIMIT - 1).replace(/[\uD800-\uDBFF]$/, '') + '…';
}
