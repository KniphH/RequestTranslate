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
