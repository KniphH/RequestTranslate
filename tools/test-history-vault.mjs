/**
 * 历史记录静态加密（lib/history-vault.js + lib/store.js 存储边界）自测。
 *
 * 运行：node tools/test-history-vault.mjs
 * 无外网、不依赖 IndexedDB：
 *   · 纯函数用 Node 22 自带 WebCrypto 生成测试密钥；
 *   · store 层用 mock chrome.storage.local + 注入内存 keyStore 的 vault。
 *
 * 覆盖：往返 / 密文不含明文 / 篡改失败不抛未捕获 / 密钥不落 storage /
 * 默认关闭零变化 / 开启落盘密文且 loadState 回明文 / 旧明文迁移 /
 * append·update 密文库 / clear·过期·截断无残留 / import·export 明文链路 /
 * 关闭回写明文 / 密钥丢失不销毁数据 / 环境缺失安全降级。
 */

import { readFileSync } from 'node:fs';

/* ------------------------------------------------------------------ */
/* mock chrome.storage.local（必须在 import store 之前装好全局）。        */
/* get/set 都走 JSON 深拷贝，模拟扩展存储的序列化边界，也防止 CryptoKey   */
/* 被误写进 state（结构化克隆之外的东西会被 JSON 丢掉）。                  */
/* ------------------------------------------------------------------ */

function makeChromeStorage() {
  const box = { state: undefined };
  const storage = {
    local: {
      get: async (key) => {
        if (key === 'state') {
          return { state: box.state === undefined ? undefined : JSON.parse(JSON.stringify(box.state)) };
        }
        return {};
      },
      set: async (obj) => {
        if (obj && Object.prototype.hasOwnProperty.call(obj, 'state')) {
          box.state = JSON.parse(JSON.stringify(obj.state));
        }
      },
      remove: async () => { box.state = undefined; },
      clear: async () => { box.state = undefined; }
    },
    onChanged: { addListener() {} }
  };
  return { box, storage };
}

let chromeMock = makeChromeStorage();
globalThis.chrome = { storage: chromeMock.storage };

const {
  createHistoryVault,
  getOrCreateHistoryKey,
  encryptHistoryEntry,
  decryptHistoryEntry,
  isEncryptedHistoryEntry,
  HISTORY_ENVELOPE_MARKER,
  HISTORY_ENVELOPE_VERSION
} = await import('../lib/history-vault.js');

const store = await import('../lib/store.js');
const {
  DEFAULT_SETTINGS,
  STORAGE_VERSION,
  loadState,
  saveState,
  commitStateOperation,
  updateHistoryEntry,
  clearHistory,
  importState,
  exportState,
  pruneExpiredHistory,
  getHistoryEncryptionStatus,
  __setHistoryVaultForTest
} = store;

let passed = 0;
let failed = 0;
const failures = [];

function check(name, cond, detail) {
  if (cond) {
    passed += 1;
    console.log('  ok   ' + name);
  } else {
    failed += 1;
    failures.push(name);
    console.log('  FAIL ' + name + (detail !== undefined ? '\n       ' + JSON.stringify(detail) : ''));
  }
}

function eq(name, actual, expected) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  check(name, a === e, { actual, expected });
}

function section(title) {
  console.log('\n' + title);
}

/** 内存版 IndexedDB keyStore：add 撞键抛 ConstraintError，模拟真实 IDB。 */
function makeMemKeyStore(initial = new Map()) {
  return {
    async get(id) { return initial.has(id) ? initial.get(id) : null; },
    async add(key, id) {
      if (initial.has(id)) {
        const err = new Error('Key already exists in object store');
        err.name = 'ConstraintError';
        throw err;
      }
      initial.set(id, key);
    },
    async put(key, id) { initial.set(id, key); }
  };
}

/**
 * 极简 fake IndexedDB：只实现 history-vault 用到的 open/upgrade/transaction/
 * objectStore/get/add，用来验证真实 IDB 包装层（不注入 keyStore 时走的那条路）。
 */
function makeFakeIndexedDB() {
  const dbs = new Map();
  const fire = (req, kind, payload) => queueMicrotask(() => {
    if (kind === 'success' && req.onsuccess) req.onsuccess({ target: req });
    if (kind === 'error' && req.onerror) req.onerror({ target: req });
  });
  const makeDb = (name) => ({
    objectStoreNames: { contains: (s) => dbs.get(name).stores.has(s) },
    createObjectStore(s) { dbs.get(name).stores.set(s, new Map()); return {}; },
    transaction(storeName) {
      const table = dbs.get(name).stores.get(storeName);
      return {
        objectStore() {
          return {
            get(key) {
              const req = { result: table.has(key) ? table.get(key) : undefined, onsuccess: null, onerror: null, error: null };
              fire(req, 'success');
              return req;
            },
            add(value, key) {
              const req = { result: undefined, onsuccess: null, onerror: null, error: null };
              if (table.has(key)) {
                req.error = new Error('ConstraintError');
                req.error.name = 'ConstraintError';
                fire(req, 'error');
              } else {
                table.set(key, value);
                fire(req, 'success');
              }
              return req;
            }
          };
        }
      };
    }
  });
  return {
    open(name) {
      const req = { result: null, onupgradeneeded: null, onsuccess: null, onerror: null, error: null };
      queueMicrotask(() => {
        if (!dbs.has(name)) dbs.set(name, { stores: new Map() });
        req.result = makeDb(name);
        if (req.onupgradeneeded) req.onupgradeneeded({ target: req });
        if (req.onsuccess) req.onsuccess({ target: req });
      });
      return req;
    }
  };
}

/** 注入一个用 Node WebCrypto + 内存 keyStore 的 vault，返回 vault 与 keyStore。 */
function installVault(deps = {}) {
  const keyStore = deps.keyStore || makeMemKeyStore();
  const vault = createHistoryVault({ crypto: globalThis.crypto, keyStore, ...deps });
  __setHistoryVaultForTest(vault);
  return { vault, keyStore };
}

function resetChrome() {
  chromeMock = makeChromeStorage();
  globalThis.chrome = { storage: chromeMock.storage };
  return chromeMock;
}

/** 造一份合法的最新版存档（history 可覆盖），直接放进 mock 存储。 */
function seedState(overrides = {}) {
  const state = {
    version: STORAGE_VERSION,
    configs: [{ id: 'builtin-bing', name: 'Bing (free)', adapter: 'bing', request: '', path: '', responseMode: 'auto' }],
    activeConfigId: 'builtin-bing',
    vars: [],
    settings: { ...DEFAULT_SETTINGS, imageSlotConfigs: [], ...(overrides.settings || {}) },
    history: overrides.history || [],
    ocr: {}
  };
  chromeMock.box.state = JSON.parse(JSON.stringify(state));
  return state;
}

const sampleEntry = (i, extra = {}) => ({
  id: 'h' + i,
  src: '原文 ' + i + ' hello',
  dst: '译文 ' + i + ' world',
  configName: 'Bing (free)',
  lang: 'ZH-HANS',
  ts: 1700000000000 + i * 1000,
  ...extra
});

/* ================================================================== */
section('A. vault 纯函数：往返 / 信封 / 篡改 / 密钥');
/* ================================================================== */

const testKey = await globalThis.crypto.subtle.generateKey(
  { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']
);
check('测试密钥不可导出（extractable=false）', testKey.extractable === false);

{
  const entry = sampleEntry(1, { note: '含中文、引号 " 和换行\n的内容' });
  const env = await encryptHistoryEntry(entry, testKey);
  check('信封带版本标记 __rtEnc=1', env[HISTORY_ENVELOPE_MARKER] === HISTORY_ENVELOPE_VERSION);
  check('信封含非空 iv/ct 字符串', typeof env.iv === 'string' && env.iv.length > 0 &&
    typeof env.ct === 'string' && env.ct.length > 0);
  check('isEncryptedHistoryEntry 识别合法信封', isEncryptedHistoryEntry(env) === true);

  const back = await decryptHistoryEntry(env, testKey);
  eq('加密→解密往返得到原条目', back, entry);

  const env2 = await encryptHistoryEntry(entry, testKey);
  check('同一明文两次加密 IV/密文不同（随机 IV）', env.iv !== env2.iv && env.ct !== env2.ct);

  const serialized = JSON.stringify(env);
  check('密文序列化结果不含明文原文片段',
    !serialized.includes('原文') && !serialized.includes('译文') &&
    !serialized.includes('hello') && !serialized.includes('world'));
}

{
  const env = await encryptHistoryEntry(sampleEntry(2), testKey);
  const tamperedCt = { ...env, ct: env.ct.slice(0, -2) + (env.ct.slice(-2) === 'AA' ? 'BB' : 'AA') };
  let threw = false;
  try { await decryptHistoryEntry(tamperedCt, testKey); } catch { threw = true; }
  check('篡改 ct 解密失败并抛错（不返回乱码）', threw);

  const tamperedIv = { ...env, iv: env.iv.slice(0, -2) + 'AA' };
  threw = false;
  try { await decryptHistoryEntry(tamperedIv, testKey); } catch { threw = true; }
  check('篡改 iv 解密失败并抛错', threw);

  const wrongKey = await globalThis.crypto.subtle.generateKey(
    { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']
  );
  threw = false;
  try { await decryptHistoryEntry(env, wrongKey); } catch { threw = true; }
  check('错误密钥解密失败', threw);
}

{
  check('isEncryptedHistoryEntry 拒绝明文条目', isEncryptedHistoryEntry(sampleEntry(3)) === false);
  check('isEncryptedHistoryEntry 拒绝 null/数组/数字',
    isEncryptedHistoryEntry(null) === false &&
    isEncryptedHistoryEntry([]) === false &&
    isEncryptedHistoryEntry(1) === false);
  check('isEncryptedHistoryEntry 拒绝缺 ct 的畸形对象',
    isEncryptedHistoryEntry({ __rtEnc: 1, iv: 'aa' }) === false);
  check('isEncryptedHistoryEntry 拒绝错误版本',
    isEncryptedHistoryEntry({ __rtEnc: 9, iv: 'aa', ct: 'bb' }) === false);
}

{
  const keyStore = makeMemKeyStore();
  const k1 = await getOrCreateHistoryKey({ crypto: globalThis.crypto, keyStore });
  const k2 = await getOrCreateHistoryKey({ crypto: globalThis.crypto, keyStore });
  check('getOrCreateHistoryKey 首次创建、二次返回同一把', k1 === k2);
  check('IDB/keyStore 里存的是 CryptoKey 且不可导出', k1.extractable === false);

  // 模拟跨上下文并发：add 撞 ConstraintError 后回读已有密钥
  const racingStore = {
    async get() { return k1; },
    async add() { const e = new Error('exists'); e.name = 'ConstraintError'; throw e; }
  };
  const k3 = await getOrCreateHistoryKey({ crypto: globalThis.crypto, keyStore: racingStore });
  check('并发首建撞键后回读已有密钥（不生成第二把）', k3 === k1);

  let threw = false;
  try { await getOrCreateHistoryKey({ crypto: { subtle: undefined } }); } catch { threw = true; }
  check('无 WebCrypto 环境 getOrCreateHistoryKey 明确抛错（不静默）', threw);
}

/* ================================================================== */
section('B. 默认关闭：行为与明文存储零变化');
/* ================================================================== */

{
  resetChrome();
  installVault();
  const state = await loadState();
  check('DEFAULT_SETTINGS.historyEncryption 默认 false',
    DEFAULT_SETTINGS.historyEncryption === false && state.settings.historyEncryption === false);

  await commitStateOperation({ type: 'appendHistory', max: 10, entry: sampleEntry(10) });
  const stored = chromeMock.box.state;
  check('默认关闭：落盘 history 是明文（无信封标记）',
    Array.isArray(stored.history) && stored.history.length === 1 &&
    !isEncryptedHistoryEntry(stored.history[0]) && stored.history[0].src === '原文 10 hello');

  const reloaded = await loadState();
  check('默认关闭：loadState 回明文且内容一致',
    reloaded.history.length === 1 && reloaded.history[0].dst === '译文 10 world');
}

/* ================================================================== */
section('C. 开启加密：落盘密文 + loadState 回明文 + 混合中间态');
/* ================================================================== */

{
  resetChrome();
  const { keyStore } = installVault();
  // 预置：开关已开 + 两条明文旧记录（模拟 false→true 后第一次写入前的存储态）
  seedState({
    settings: { historyEncryption: true },
    history: [sampleEntry(20), sampleEntry(21)]
  });

  const loaded = await loadState();
  check('开启时 loadState 把明文旧记录原样读成内存明文',
    loaded.history.length === 2 && loaded.history[0].src === '原文 20 hello');

  // 一次 append 触发落盘加密（enqueue 读明文 base → 追加 → 全量加密写回）
  await commitStateOperation({ type: 'appendHistory', max: 10, entry: sampleEntry(22) });
  const stored = chromeMock.box.state;
  check('开启后落盘 history 全部是密文信封',
    stored.history.length === 3 && stored.history.every(isEncryptedHistoryEntry));
  check('密文存储不含任何明文片段',
    !JSON.stringify(stored.history).includes('原文 20') &&
    !JSON.stringify(stored.history).includes('译文 22'));

  const reloaded = await loadState();
  check('开启后 loadState 解密回明文，顺序与内容正确',
    reloaded.history.length === 3 &&
    reloaded.history[0].id === 'h22' &&
    reloaded.history[1].id === 'h20' &&
    reloaded.history[2].id === 'h21' &&
    reloaded.history[0].dst === '译文 22 world');
}

{
  // 开关通过 saveState 从 false 切到 true：补丁写也要把存量明文迁移成密文
  resetChrome();
  installVault();
  const state = await loadState();
  await commitStateOperation({ type: 'appendHistory', max: 10, entry: sampleEntry(30) });
  check('切换前存储为明文', !isEncryptedHistoryEntry(chromeMock.box.state.history[0]));

  state.settings.historyEncryption = true;
  await saveState(state);
  const stored = chromeMock.box.state;
  check('false→true 保存后存量明文一并迁移为密文',
    stored.history.length === 1 && isEncryptedHistoryEntry(stored.history[0]));
  const reloaded = await loadState();
  check('迁移后 loadState 仍能解回原记录', reloaded.history[0].src === '原文 30 hello');
}

{
  // 混合中间态：同一数组里既有明文又有信封，逐条兼容
  resetChrome();
  const { vault } = installVault();
  const env = await encryptHistoryEntry(sampleEntry(40), await vault.getKey());
  seedState({
    settings: { historyEncryption: true },
    history: [sampleEntry(41), env]
  });
  const loaded = await loadState();
  check('明文+密文混合数组读取为两条明文（顺序保持）',
    loaded.history.length === 2 &&
    loaded.history[0].id === 'h41' &&
    loaded.history[1].id === 'h40' &&
    loaded.history[1].dst === '译文 40 world');
}

/* ================================================================== */
section('D. 密文库上的读改写：append / update / clear / 过期 / 截断');
/* ================================================================== */

{
  resetChrome();
  installVault();
  seedState({ settings: { historyEncryption: true }, history: [] });
  await commitStateOperation({ type: 'appendHistory', max: 10, entry: sampleEntry(50) });
  await commitStateOperation({ type: 'appendHistory', max: 10, entry: sampleEntry(51) });
  await commitStateOperation({ type: 'appendHistory', max: 10, entry: sampleEntry(52) });

  const stored = chromeMock.box.state;
  check('密文库 append 后全部为信封且最新在前',
    stored.history.length === 3 && stored.history.every(isEncryptedHistoryEntry));

  const state = await loadState();
  const targetId = state.history.find((h) => h.id === 'h51').id;
  await updateHistoryEntry({ id: targetId }, { dst: '重翻后的译文 51' }, state);

  const after = chromeMock.box.state;
  check('updateHistoryEntry 后存储仍全是信封（重加密）',
    after.history.length === 3 && after.history.every(isEncryptedHistoryEntry));
  const reloaded = await loadState();
  const updated = reloaded.history.find((h) => h.id === 'h51');
  check('按 id 在密文库上正确匹配并更新', updated && updated.dst === '重翻后的译文 51');
  check('更新不影响其他记录',
    reloaded.history.some((h) => h.id === 'h50' && h.dst === '译文 50 world') &&
    reloaded.history.some((h) => h.id === 'h52'));
}

{
  // 老数据没有 id：按内容匹配（updateHistoryEntry 的 match 走字段相等）
  resetChrome();
  installVault();
  seedState({ settings: { historyEncryption: true }, history: [] });
  await commitStateOperation({
    type: 'appendHistory', max: 10,
    entry: { ts: 1, src: '老原文', dst: '老译文', configName: 'Bing (free)' }
  });
  await updateHistoryEntry({ ts: 1, src: '老原文' }, { dst: '内容匹配重翻' });
  const reloaded = await loadState();
  check('无 id 老记录可按内容匹配更新',
    reloaded.history.length === 1 && reloaded.history[0].dst === '内容匹配重翻');
}

{
  // clearHistory：密文存储态也要清空，不残留已删密文
  resetChrome();
  installVault();
  seedState({ settings: { historyEncryption: true }, history: [sampleEntry(60), sampleEntry(61)] });
  const state = await loadState();
  await clearHistory(state);
  check('clearHistory 后内存态为空', Array.isArray(state.history) && state.history.length === 0);
  check('clearHistory 后存储 history 为空数组（无残留信封）',
    Array.isArray(chromeMock.box.state.history) && chromeMock.box.state.history.length === 0);
}

{
  // 过期清理：密文存储态解密后按 days 清理，写回时旧密文不残留
  resetChrome();
  installVault();
  const oldTs = Date.now() - 10 * 86400000;
  const newTs = Date.now();
  seedState({
    settings: { historyEncryption: true, historyDays: 1 },
    history: [
      { id: 'old', src: '过期', dst: 'old', ts: oldTs },
      { id: 'new', src: '新鲜', dst: 'new', ts: newTs }
    ]
  });
  const loaded = await loadState();
  check('loadState 解密后过期条目被清理',
    loaded.history.length === 1 && loaded.history[0].id === 'new');
  // loadState 发现 migrated 会走 normalize 写回；等它落盘后检查存储
  await new Promise((r) => setTimeout(r, 50));
  const stored = chromeMock.box.state;
  check('过期清理写回后存储只剩新条目且为密文',
    stored.history.length === 1 && isEncryptedHistoryEntry(stored.history[0]));
  const reloaded = await loadState();
  check('清理后重新加载无旧条目残留',
    reloaded.history.length === 1 && reloaded.history[0].id === 'new');
}

{
  // 条数截断：historyMax 上限在密文库同样生效
  resetChrome();
  installVault();
  seedState({ settings: { historyEncryption: true, historyMax: 2 }, history: [] });
  for (let i = 0; i < 5; i++) {
    await commitStateOperation({ type: 'appendHistory', max: 2, entry: sampleEntry(70 + i) });
  }
  const stored = chromeMock.box.state;
  check('密文库条数截断到 historyMax',
    stored.history.length === 2 && stored.history.every(isEncryptedHistoryEntry));
  const reloaded = await loadState();
  check('截断后保留最新两条',
    reloaded.history.map((h) => h.id).join(',') === 'h74,h73');
}

/* ================================================================== */
section('E. 开关回写：true→false 写回明文；关闭后新记录也是明文');
/* ================================================================== */

{
  resetChrome();
  installVault();
  seedState({ settings: { historyEncryption: true }, history: [sampleEntry(80), sampleEntry(81)] });
  const state = await loadState();
  check('加密态加载为明文', state.history.every((h) => !isEncryptedHistoryEntry(h)));

  state.settings.historyEncryption = false;
  await saveState(state);
  const stored = chromeMock.box.state;
  check('true→false 保存后存储写回明文（无信封）',
    stored.history.length === 2 && stored.history.every((h) => !isEncryptedHistoryEntry(h)));
  const reloaded = await loadState();
  check('关闭后内容完整可读',
    reloaded.history.length === 2 && reloaded.history[0].src === '原文 80 hello');

  await commitStateOperation({ type: 'appendHistory', max: 10, entry: sampleEntry(82) });
  check('关闭后新追加记录直接明文落盘',
    chromeMock.box.state.history.length === 3 &&
    chromeMock.box.state.history.every((h) => !isEncryptedHistoryEntry(h)));
}

/* ================================================================== */
section('F. 导入 / 导出明文链路');
/* ================================================================== */

{
  // importState 是纯函数：不带 history；旧文件无该设置时默认 false
  const imported = importState(JSON.stringify({
    kind: 'request-translate',
    version: 1,
    configs: [{ id: 'c1', name: 'C1', request: 'GET https://x' }],
    vars: [],
    settings: {}
  }));
  check('importState 结果不含 history 字段', !Object.prototype.hasOwnProperty.call(imported, 'history'));
  check('importState 缺省 historyEncryption=false', imported.settings.historyEncryption === false);

  const importedOn = importState(JSON.stringify({
    kind: 'request-translate',
    configs: [{ id: 'c1', name: 'C1', request: 'GET https://x' }],
    settings: { historyEncryption: true }
  }));
  check('importState 保留文件里的 historyEncryption=true', importedOn.settings.historyEncryption === true);

  // exportState 永远输出明文、不含 history/信封
  const plainState = {
    ...DEFAULT_SETTINGS,
    configs: [{ id: 'c1', name: 'C1' }],
    vars: [],
    settings: { ...DEFAULT_SETTINGS, historyEncryption: true },
    history: [sampleEntry(90)]
  };
  const text = exportState(plainState);
  const parsed = JSON.parse(text);
  check('exportState 不含 history 字段', !Object.prototype.hasOwnProperty.call(parsed, 'history'));
  check('exportState 输出明文 JSON（无信封标记）', !text.includes(HISTORY_ENVELOPE_MARKER));
  check('exportState 保留 settings.historyEncryption 供下次导入', parsed.settings.historyEncryption === true);
}

{
  // 模拟 options 导入合并 → persist(saveState)：原有 history 不丢，落盘仍加密
  resetChrome();
  installVault();
  seedState({ settings: { historyEncryption: true }, history: [sampleEntry(95)] });
  const state = await loadState();
  const parsed = importState(JSON.stringify({
    kind: 'request-translate',
    configs: [{ id: 'imported', name: 'Imported', request: 'GET https://y' }],
    settings: { historyEncryption: true }
  }));
  const merged = { ...state, ...parsed, configs: parsed.configs };
  await saveState(merged);
  const stored = chromeMock.box.state;
  check('导入合并保存后原有 history 仍在且为密文',
    stored.history.length === 1 && isEncryptedHistoryEntry(stored.history[0]));
  check('导入的配置已落盘', stored.configs.some((c) => c.id === 'imported'));
  const reloaded = await loadState();
  check('导入后历史内容可解密', reloaded.history[0].src === '原文 95 hello');
}

/* ================================================================== */
section('G. 密钥丢失 / 环境缺失：不销毁数据、安全降级');
/* ================================================================== */

{
  // 用 vaultA 加密写入，再换一把不同的 key（模拟密钥丢失/被换）
  resetChrome();
  const vaultA = installVault();
  seedState({ settings: { historyEncryption: true }, history: [sampleEntry(100)] });
  await commitStateOperation({ type: 'appendHistory', max: 10, entry: sampleEntry(101) });
  const envelopesBefore = JSON.parse(JSON.stringify(chromeMock.box.state.history));
  check('前置：两条密文已落盘', envelopesBefore.length === 2 && envelopesBefore.every(isEncryptedHistoryEntry));

  // 换 vaultB：空 keyStore → 新密钥，解不开 A 的信封
  const vaultB = installVault();
  const lockedResult = await vaultB.vault.decodeHistory(envelopesBefore);
  check('密钥丢失时 decodeHistory 不抛错且 locked=2、信封原样保留',
    lockedResult.locked === 2 &&
    lockedResult.history.length === 2 &&
    lockedResult.history.every(isEncryptedHistoryEntry));
  const loaded = await loadState();
  check('密钥丢失时 loadState 不抛错，信封原样保留在内存态',
    loaded.history.length === 2 && loaded.history.every(isEncryptedHistoryEntry));

  // 一次新写入：旧信封必须逐字保留，不能被覆盖/二次加密
  await commitStateOperation({ type: 'appendHistory', max: 10, entry: sampleEntry(102) });
  const stored = chromeMock.box.state;
  check('密钥丢失后写入不删除旧密文（仍为 3 条）', stored.history.length === 3);
  const oldKept = stored.history.filter((h) => isEncryptedHistoryEntry(h) && h.ct === envelopesBefore[0].ct);
  check('旧信封逐字保留（iv/ct 未被重写）', oldKept.length === 1);
  check('新记录用新密钥加密成信封',
    stored.history.some((h) => isEncryptedHistoryEntry(h) && h.ct !== envelopesBefore[0].ct && h.ct !== envelopesBefore[1].ct));

  // 切回 vaultA（原密钥还在它的 keyStore 里）：旧信封可解，新信封解不开 → 各自保留
  __setHistoryVaultForTest(vaultA.vault);
  const recovered = await loadState();
  check('切回原密钥后旧记录恢复明文、新密钥记录保留信封',
    recovered.history.some((h) => h && h.id === 'h100') &&
    recovered.history.some((h) => isEncryptedHistoryEntry(h)));
}

{
  // 篡改单条密文：loadState 不炸，损坏项保留为信封，其余正常
  resetChrome();
  installVault();
  seedState({ settings: { historyEncryption: true }, history: [sampleEntry(110), sampleEntry(111)] });
  await commitStateOperation({ type: 'appendHistory', max: 10, entry: sampleEntry(112) });
  const stored = chromeMock.box.state;
  stored.history[0].ct = stored.history[0].ct.slice(0, -3) + 'AAA';
  const tamperedCt = stored.history[0].ct;

  const loaded = await loadState();
  check('篡改后 loadState 不抛错且条数不变', loaded.history.length === 3);
  check('损坏条目以信封形式保留（不丢数据）',
    loaded.history.some((h) => isEncryptedHistoryEntry(h) && h.ct === tamperedCt));
  check('未损坏条目正常解密', loaded.history.some((h) => h && h.id === 'h111'));

  // 一次普通保存：损坏信封原样带回存储，不被覆盖
  loaded.settings.panelWidth = 340;
  await saveState(loaded);
  const after = chromeMock.box.state;
  check('后续写入不覆盖损坏信封（ct 原样）',
    after.history.some((h) => isEncryptedHistoryEntry(h) && h.ct === tamperedCt));
}

{
  // 环境无 WebCrypto：开启加密也不抛，降级明文落盘并记录 lastError
  resetChrome();
  const noCryptoVault = createHistoryVault({ crypto: { subtle: undefined }, keyStore: makeMemKeyStore() });
  __setHistoryVaultForTest(noCryptoVault);
  const status0 = getHistoryEncryptionStatus();
  check('无 crypto 环境状态标记 available=false', status0.available === false);

  seedState({ settings: { historyEncryption: true }, history: [sampleEntry(120)] });
  let writeThrew = false;
  try {
    await commitStateOperation({ type: 'appendHistory', max: 10, entry: sampleEntry(121) });
  } catch { writeThrew = true; }
  check('密钥不可用时写入不抛错', writeThrew === false);
  check('降级为明文落盘（不丢历史）',
    chromeMock.box.state.history.length === 2 &&
    chromeMock.box.state.history.every((h) => !isEncryptedHistoryEntry(h)));
  check('状态里留下 lastError 供 UI 提示', !!getHistoryEncryptionStatus().lastError);
}

/* ================================================================== */
section('H. 密钥管理：不落 chrome.storage / 不硬编码 / 不用扩展 ID 派生');
/* ================================================================== */

{
  resetChrome();
  const { keyStore } = installVault();
  seedState({ settings: { historyEncryption: true }, history: [sampleEntry(130)] });
  await commitStateOperation({ type: 'appendHistory', max: 10, entry: sampleEntry(131) });

  const storageJson = JSON.stringify(chromeMock.box.state);
  check('chrome.storage 序列化结果不含密钥库 id 字样', !storageJson.includes('history-v1'));
  check('chrome.storage 里没有 CryptoKey/extractable 痕迹',
    !storageJson.includes('extractable') && !storageJson.includes('CryptoKey'));
  const storedKey = await keyStore.get('history-v1');
  check('密钥只存在于注入的 keyStore，且是不可导出 CryptoKey',
    !!storedKey && storedKey.extractable === false);

  // 源码层面：不读 chrome.runtime.id 派生密钥、不硬编码密钥常量
  const vaultSrc = readFileSync(new URL('../lib/history-vault.js', import.meta.url), 'utf8');
  check('vault 不使用扩展 ID 派生密钥', !/runtime\.id/.test(vaultSrc));
  check('vault 明确 extractable:false', /extractable:\s*false/.test(vaultSrc));
  check('vault 使用 AES-GCM 256', /AES-GCM/.test(vaultSrc) && /length:\s*256/.test(vaultSrc));
  check('vault 密钥库独立于 chrome.storage（IDB 库名/库 store 常量）',
    /rt-history-vault/.test(vaultSrc) && /'keys'/.test(vaultSrc));
}

/* ================================================================== */
section('I. 边界：pruneExpiredHistory 对信封的保护');
/* ================================================================== */

{
  const env = await encryptHistoryEntry(sampleEntry(140), testKey);
  const out = pruneExpiredHistory([env, { id: 'old', ts: 1 }], 1, 1000000000000);
  check('pruneExpiredHistory 保留密文信封（读不到 ts 也不删）',
    out.length === 1 && out[0] === env);
  const out2 = pruneExpiredHistory([{ id: 'old', ts: 1 }, { id: 'new', ts: 999999999999 }], 1, 1000000000000);
  check('pruneExpiredHistory 明文过期行为不变', out2.length === 1 && out2[0].id === 'new');
  const zeroArr = [env];
  check('days=0 时原样返回同一数组引用（零行为变化）', pruneExpiredHistory(zeroArr, 0) === zeroArr);
}

/* ================================================================== */
section('J. 消息往返：模拟 background rt-state-write → localOnly enqueue');
/* ================================================================== */

{
  resetChrome();
  installVault();
  seedState({ settings: { historyEncryption: true }, history: [sampleEntry(150)] });

  // 模拟 options 页面：window 存在且 chrome.runtime.sendMessage 可用；
  // 对端（background.js 的 rt-state-write）用 localOnly 调同一个 enqueue。
  const prevWindow = globalThis.window;
  const prevRuntime = globalThis.chrome.runtime;
  globalThis.window = {};
  globalThis.chrome.runtime = {
    sendMessage: async (msg) => {
      const state = await store.commitStateOperation(msg.operation, { localOnly: true });
      return { ok: true, state };
    }
  };
  try {
    const saved = await store.commitStateOperation({ type: 'appendHistory', max: 10, entry: sampleEntry(151) });
    check('消息往返返回给调用方的是明文内存态（不是密文）',
      Array.isArray(saved.history) && saved.history.length === 2 &&
      saved.history.every((h) => !isEncryptedHistoryEntry(h)));
    check('消息往返后存储仍是密文',
      chromeMock.box.state.history.length === 2 &&
      chromeMock.box.state.history.every(isEncryptedHistoryEntry));

    // 经消息通道关闭加密：saveState 走 patch → background enqueue 解密后写明文
    const state = await loadState();
    state.settings.historyEncryption = false;
    await saveState(state);
    check('经消息通道 true→false 后存储写回明文',
      chromeMock.box.state.history.every((h) => !isEncryptedHistoryEntry(h)));
  } finally {
    if (prevWindow === undefined) delete globalThis.window; else globalThis.window = prevWindow;
    globalThis.chrome.runtime = prevRuntime;
  }
}

/* ================================================================== */
section('K. 真实 IndexedDB 包装层（fake IDB，不注入 keyStore）');
/* ================================================================== */

{
  const fakeIdb = makeFakeIndexedDB();
  const k1 = await getOrCreateHistoryKey({ crypto: globalThis.crypto, indexedDB: fakeIdb });
  check('IDB 包装：首次创建不可导出密钥', k1 && k1.extractable === false);
  const k2 = await getOrCreateHistoryKey({ crypto: globalThis.crypto, indexedDB: fakeIdb });
  check('IDB 包装：再次打开读到同一把密钥', k1 === k2);

  // 用 IDB 里的密钥走一遍加密/解密
  const env = await encryptHistoryEntry(sampleEntry(160), k1);
  const back = await decryptHistoryEntry(env, k2);
  eq('IDB 密钥加解密往返', back, sampleEntry(160));
}

/* ================================================================== */
/* 汇总与退出码                                                        */
/* ================================================================== */

console.log('\n' + '='.repeat(60));
if (failed === 0) {
  console.log(`RESULT: PASS  通过 ${passed} 项，失败 0 项`);
} else {
  console.log(`RESULT: FAIL  通过 ${passed} 项，失败 ${failed} 项`);
  console.log('失败项：' + failures.join('、'));
}
console.log('='.repeat(60));

try {
  const { writeCount } = await import('./count-utils.mjs');
  writeCount('test-history-vault', passed);
} catch { /* 计数失败不影响结论 */ }

if (failed) process.exitCode = 1;
