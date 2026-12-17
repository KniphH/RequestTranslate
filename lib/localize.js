import { errorMessageText, isHttpError, limitErrorSummary } from './request-errors.js';

/**
 * 把引擎结果里的 error / warnings 按当前语言渲染一次。
 *
 * 纯数据变换：不负责发请求、不改对象形状，调用方传进来的翻译函数可以是同步或异步。
 * problems 优先于 errorCode —— 模板解析失败时，具体问题比兜底错误更有信息量。
 *
 * @param {object|null|undefined} result
 * @param {(key: string, fallback?: string, params?: any[]) => string|Promise<string>} t
 * @returns {Promise<object|null|undefined>}
 */
export async function localizeResult(result, t) {
  if (!result) return result;
  if (Array.isArray(result.problems) && result.problems.length) {
    result.error = (await Promise.all(
      result.problems.map((p) => t(p.code, p.text, p.params || []))
    )).join('；');
  } else if (result.errorCode) {
    result.error = await t(result.errorCode, result.error, result.errorParams || []);
  }
  result.warnings = await Promise.all((result.warnings || []).map((w) =>
    (w && typeof w === 'object' && w.code) ? t(w.code, w.text, w.params || []) : w));
  return result;
}

// These existing errors include troubleshooting advice or response snippets in the full diagnostic.
const conciseErrors = {
  parse_no_url: ['err_summary_no_url', '没有解析出请求 URL。'],
  err_send_failed: ['err_summary_send', '请求发送失败。'],
  err_no_extract: ['err_summary_no_extract', '请求成功，但未提取到译文。'],
  bing_parse_failed: ['bing_summary_parse_failed', '未能解析 Bing 鉴权参数。'],
  bing_empty: ['bing_summary_empty', 'Bing 返回了空响应。'],
  bing_not_json: ['bing_summary_not_json', 'Bing 返回了非 JSON 响应。'],
  bing_no_translation: ['bing_summary_no_translation', 'Bing 未返回译文。']
};

export async function localizePanelResult(result, t) {
  if (!result) return result;
  const { raw, ...diagnostics } = result;
  const panel = await localizeResult(diagnostics, t);
  const httpError = isHttpError(panel.status);
  if (panel.errorCode === 'err_cancelled' || (panel.text && !httpError)) return panel;
  // Some response parsers return HTTP error bodies as text. Filter them on the panel port only.
  if (httpError) panel.text = '';

  const problem = panel.problems?.[0];
  const code = problem?.code || panel.errorCode;
  const params = problem?.params || panel.errorParams || [];
  const suppliedSummary = errorMessageText(panel.errorSummary);
  if (httpError && suppliedSummary) {
    panel.errorSummary = limitErrorSummary(suppliedSummary);
    return panel;
  }

  const concise = Object.hasOwn(conciseErrors, code) && conciseErrors[code];
  const reason = errorMessageText(params[0]);
  let message;
  if (code === 'err_send_failed' && reason) {
    message = await t('err_summary_send_reason', '请求发送失败：$1$', [reason]);
  } else if (concise) {
    message = await t(concise[0], concise[1]);
  } else if (problem) {
    message = await t(problem.code, problem.text, params);
  } else if (!httpError || (code && code !== 'bing_http_error')) {
    message = panel.error;
  }

  panel.errorSummary = /^HTTP\s+[123]\d\d\b/i.test(message) ? '' : errorMessageText(message);
  if (!panel.errorSummary && httpError) {
    const statusText = errorMessageText(panel.statusText);
    panel.errorSummary = statusText
      ? `HTTP ${panel.status} ${statusText}`
      : `HTTP ${panel.status} - ${await t('err_summary_missing_detail', '未获取到具体错误信息')}`;
  }
  panel.errorSummary = limitErrorSummary(panel.errorSummary || await t('err_summary_unknown', '翻译请求失败，未获取到具体错误信息。'));
  return panel;
}
