/**
 * 翻译历史的静态加密（AES-GCM 256，Web Crypto，零依赖）。
 *
 * ── 威胁模型（先讲清楚保护什么、不保护什么）────────────────────────────
 * 保护对象：chrome.storage.local 里 state.history 的**静态内容**。
 * 防的是「随手读取」：其他扩展翻 storage、配置备份/导出文件被拿走、
 * 存储同步快照、直接读磁盘文件、内存转储里的明文。
 *
 * 不防：
 *   · 同一扩展上下文被完全攻陷（恶意代码能直接调本模块解密，或在内存里拿到明文）；
 *   · 已解锁浏览器用户权限的恶意软件（它能读 IndexedDB 里的密钥、能 hook WebCrypto）；
 *   · 用户自己清除浏览器站点数据 —— 密钥存在扩展源 IndexedDB，清数据会一起没，
 *     旧密文因此解不开（数据不删，保留为密文，见 decodeHistory 的 locked 分支）。
 *
 * ── 密钥管理 ────────────────────────────────────────────────────────────
 * · 算法 AES-GCM 256（认证加密，篡改/错密钥解密直接失败，不会出乱码）；
 * · CryptoKey 以 extractable:false 生成，**原始密钥不可导出**，也不写进
 *   chrome.storage、不硬编码、不用扩展 ID 派生（扩展 ID 是公开的，派生等于没密钥）；
 * · 密钥本体存扩展源 IndexedDB：库 rt-history-vault / store keys / 键 history-v1。
 *   扩展各上下文（background service worker、options、popup）同源共享这一份；
 * · 跨上下文并发首建用 insert-only 的 add()，撞键后回读已有密钥，避免两个上下文
 *   各建一把导致旧密文全部解不开。
 *
 * ── 密文格式（每条 history 一个信封）────────────────────────────────────
 *   { __rtEnc: 1, iv: '<base64 12 字节随机 IV>', ct: '<base64 密文+GCM tag>' }
 * 另带常量 AAD（rt-history-vault:history-v1）把密文绑死在「历史记录」这一用途上。
 *
 * ── 降级原则 ───────────────────────────────────────────────────────────
 * 没有 WebCrypto / IndexedDB（或密钥暂时不可用）时**不破坏明文、不静默丢历史**：
 * 加密失败就按明文落盘并在 status().lastError 留错误，供设置页提示；
 * 解密失败（密钥丢失/密文损坏）时**原样保留信封**，后续写入把它原样带回，
 * 绝不覆盖、不替换成空对象。
 *
 * 测试：纯函数 encrypt/decrypt 直接吃注入的 CryptoKey（Node WebCrypto 即可）；
 * store 层用 createHistoryVault({ crypto, keyStore }) 注入内存密钥库，
 * 再经 store 的 __setHistoryVaultForTest 替换单例。
 */

export const HISTORY_VAULT_DB = 'rt-history-vault';
export const HISTORY_VAULT_STORE = 'keys';
export const HISTORY_VAULT_KEY_ID = 'history-v1';

/** 信封标记字段名 / 当前格式版本。isEncryptedHistoryEntry 只认这一版。 */
export const HISTORY_ENVELOPE_MARKER = '__rtEnc';
export const HISTORY_ENVELOPE_VERSION = 1;

/** GCM 附加认证数据（公开常量，不是秘密）：防止密文被挪到别的字段/用途。 */
const AAD = new TextEncoder().encode('rt-history-vault:history-v1');
/** GCM 推荐 IV 长度 12 字节（96 bit）。 */
const IV_BYTES = 12;

export class HistoryVaultError extends Error {
  constructor(message, cause) {
    super(message);
    this.name = 'HistoryVaultError';
    if (cause !== undefined) this.cause = cause;
  }
}

/* ------------------------------------------------------------------ */
/* base64：浏览器用 btoa/atob，Node 用 Buffer 兜底；都按字节逐段转换，  */
/* 不能直接 btoa(UTF-8 字符串) —— 密文是任意字节，且中文要先经 TextEncoder。 */
/* ------------------------------------------------------------------ */

function bytesToBase64(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (typeof globalThis.btoa === 'function') {
    let binary = '';
    const CHUNK = 0x8000;
    for (let i = 0; i < u8.length; i += CHUNK) {
      binary += String.fromCharCode.apply(null, u8.subarray(i, i + CHUNK));
    }
    return globalThis.btoa(binary);
  }
  if (typeof Buffer !== 'undefined') return Buffer.from(u8).toString('base64');
  throw new HistoryVaultError('当前环境没有可用的 base64 编码能力');
}

function base64ToBytes(b64) {
  if (typeof b64 !== 'string' || !b64) throw new HistoryVaultError('密文参数不是合法的 base64 字符串');
  if (typeof globalThis.atob === 'function') {
    const binary = globalThis.atob(b64);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
    return out;
  }
  if (typeof Buffer !== 'undefined') return new Uint8Array(Buffer.from(b64, 'base64'));
  throw new HistoryVaultError('当前环境没有可用的 base64 解码能力');
}

/**
 * 这个值是不是本模块写出的密文信封（结构判定，不做解密）。
 * 明文历史条目、损坏的半拉对象都返回 false —— 调用方据此决定走明文还是密文分支。
 */
export function isEncryptedHistoryEntry(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value)
    && value[HISTORY_ENVELOPE_MARKER] === HISTORY_ENVELOPE_VERSION
    && typeof value.iv === 'string' && value.iv.length > 0
    && typeof value.ct === 'string' && value.ct.length > 0;
}

function getCrypto(cryptoApi) {
  const c = cryptoApi || globalThis.crypto;
  if (!c || !c.subtle || typeof c.subtle.encrypt !== 'function') {
    throw new HistoryVaultError('当前环境没有 WebCrypto（crypto.subtle），无法使用历史加密');
  }
  return c;
}

/** 生成一把不可导出的 AES-256-GCM 密钥。 */
async function generateHistoryKey(cryptoApi) {
  return cryptoApi.subtle.generateKey(
    { name: 'AES-GCM', length: 256 },
    false, // extractable=false：密钥材料永不导出
    ['encrypt', 'decrypt']
  );
}

/* ------------------------------------------------------------------ */
/* IndexedDB 密钥库（可注入 keyStore 替换，测试用内存实现）。            */
/* ------------------------------------------------------------------ */

function createIdbKeyStore(indexedDb) {
  const idb = indexedDb || globalThis.indexedDB;
  if (!idb) throw new HistoryVaultError('当前环境没有 IndexedDB，无法持久化历史加密密钥');
  let dbPromise = null;

  const openDb = () => {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      const req = idb.open(HISTORY_VAULT_DB, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(HISTORY_VAULT_STORE)) {
          // 不用 keyPath：键由 add(value, key) 显式给（history-v1）。
          db.createObjectStore(HISTORY_VAULT_STORE);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new HistoryVaultError('IndexedDB 打开失败'));
      req.onblocked = () => reject(new HistoryVaultError('IndexedDB 被其他连接阻塞'));
    });
    return dbPromise;
  };

  const requestPromise = (request) => new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new HistoryVaultError('IndexedDB 操作失败'));
  });

  return {
    async get(id) {
      const db = await openDb();
      return requestPromise(db.transaction(HISTORY_VAULT_STORE, 'readonly').objectStore(HISTORY_VAULT_STORE).get(id));
    },
    // insert-only：键已存在时抛 ConstraintError，调用方回读，避免并发覆盖。
    async add(key, id) {
      const db = await openDb();
      await requestPromise(db.transaction(HISTORY_VAULT_STORE, 'readwrite').objectStore(HISTORY_VAULT_STORE).add(key, id));
    },
    async put(key, id) {
      const db = await openDb();
      await requestPromise(db.transaction(HISTORY_VAULT_STORE, 'readwrite').objectStore(HISTORY_VAULT_STORE).put(key, id));
    }
  };
}

/**
 * 取（或首次创建）历史加密密钥。
 *
 * @param {object} [options]
 * @param {object} [options.crypto]    注入 WebCrypto（测试用 Node globalThis.crypto）
 * @param {object} [options.indexedDB]  注入 IndexedDB 全局
 * @param {object} [options.keyStore]   注入自定义密钥库（get/add/put），优先级高于 IDB
 * @param {CryptoKey} [options.key]     直接注入现成密钥（测试/特殊宿主），跳过持久化
 * @returns {Promise<CryptoKey>} 不可导出的 AES-GCM 256 CryptoKey
 */
export async function getOrCreateHistoryKey(options = {}) {
  const cryptoApi = getCrypto(options.crypto);
  if (options.key) return options.key;

  const keyStore = options.keyStore || createIdbKeyStore(options.indexedDB);
  const existing = await keyStore.get(HISTORY_VAULT_KEY_ID);
  if (existing) return existing;

  const key = await generateHistoryKey(cryptoApi);
  try {
    await keyStore.add(key, HISTORY_VAULT_KEY_ID);
  } catch (err) {
    // 并发首建：另一个上下文已经写入同一 id（ConstraintError）。回读它，
    // 保证扩展内所有上下文用的是同一把钥匙，而不是各自生成一把。
    const raced = await keyStore.get(HISTORY_VAULT_KEY_ID).catch(() => null);
    if (raced) return raced;
    throw err;
  }
  return key;
}

/* ------------------------------------------------------------------ */
/* 单条历史的加解密（纯函数风格：key 由调用方传入，不碰存储）。           */
/* ------------------------------------------------------------------ */

/**
 * 明文历史条目 → 密文信封。
 * @param {object} entry 明文历史条目（会被 JSON 序列化，不修改入参）
 * @param {CryptoKey} key AES-GCM 256 密钥
 * @returns {Promise<{__rtEnc:number, iv:string, ct:string}>}
 */
export async function encryptHistoryEntry(entry, key) {
  if (!key) throw new HistoryVaultError('缺少加密密钥');
  const cryptoApi = getCrypto();
  const iv = cryptoApi.getRandomValues(new Uint8Array(IV_BYTES));
  const plain = new TextEncoder().encode(JSON.stringify(entry == null ? null : entry));
  const cipher = await cryptoApi.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: AAD },
    key,
    plain
  );
  return {
    [HISTORY_ENVELOPE_MARKER]: HISTORY_ENVELOPE_VERSION,
    iv: bytesToBase64(iv),
    ct: bytesToBase64(new Uint8Array(cipher))
  };
}

/**
 * 密文信封 → 明文历史条目。
 * 密钥错误 / 密文或 IV 被篡改 / AAD 不符时 GCM 校验失败，Promise reject
 * （调用方必须 catch，不能让一条坏记录炸掉整个 loadState）。
 */
export async function decryptHistoryEntry(envelope, key) {
  if (!isEncryptedHistoryEntry(envelope)) {
    throw new HistoryVaultError('不是合法的历史密文信封');
  }
  if (!key) throw new HistoryVaultError('缺少解密密钥');
  const cryptoApi = getCrypto();
  const iv = base64ToBytes(envelope.iv);
  const ct = base64ToBytes(envelope.ct);
  const plain = await cryptoApi.subtle.decrypt(
    { name: 'AES-GCM', iv, additionalData: AAD },
    key,
    ct
  );
  return JSON.parse(new TextDecoder().decode(plain));
}

/* ------------------------------------------------------------------ */
/* 批量编解码 + 安全降级的 vault（store.js 用这一层）。                  */
/* ------------------------------------------------------------------ */

/**
 * 创建一个带密钥缓存与降级策略的 vault。
 *
 * 接口（store.js 只依赖这三个）：
 *   decodeHistory(history) → { history, locked, error }
 *       存储态 → 内存明文态。密文逐条解密；解不开的信封**原样保留**（locked 计数）。
 *   encodeHistory(history, enabled) → { history, encrypted, error }
 *       内存明文态 → 存储态。enabled!==true 时原样返回；开启时明文加密、
 *       已是信封的原样保留（不二次加密）；密钥不可用则降级为明文并报 error。
 *   getStatus() → { available, keyReady, lastError } 供设置页提示。
 *
 * @param {object} [deps] 同 getOrCreateHistoryKey 的注入项（测试用）
 */
export function createHistoryVault(deps = {}) {
  let keyPromise = null;
  let lastError = null;

  const getKey = () => {
    if (!keyPromise) {
      keyPromise = getOrCreateHistoryKey(deps).catch((err) => {
        // 失败后清掉缓存，允许下一次写入/加载重试（如 IDB 临时被占）。
        keyPromise = null;
        lastError = err && err.message ? err.message : String(err);
        throw err;
      });
    }
    return keyPromise;
  };

  const setError = (err) => {
    lastError = err && err.message ? err.message : String(err);
  };

  return {
    /**
     * 存储态 history（可能混有明文与信封）→ 内存明文数组。
     * 永不抛错：任何异常都退化为「原样返回 + locked 计数」，保证 loadState 不白屏。
     */
    async decodeHistory(history) {
      const list = Array.isArray(history) ? history : [];
      const envelopeCount = list.reduce((n, item) => n + (isEncryptedHistoryEntry(item) ? 1 : 0), 0);
      if (envelopeCount === 0) return { history: list, locked: 0, error: null };

      let key;
      try {
        key = await getKey();
      } catch (err) {
        // 密钥整体不可用：所有信封原样保留，等密钥恢复后下次再解。
        setError(err);
        return { history: list.slice(), locked: envelopeCount, error: lastError };
      }

      const out = new Array(list.length);
      let locked = 0;
      for (let i = 0; i < list.length; i += 1) {
        const item = list[i];
        if (!isEncryptedHistoryEntry(item)) {
          out[i] = item; // 明文条目（迁移中间态）原样透传
          continue;
        }
        try {
          out[i] = await decryptHistoryEntry(item, key);
        } catch (err) {
          // 密钥丢失/被换、密文损坏、被篡改：保留原信封，绝不丢数据、不覆盖。
          out[i] = item;
          locked += 1;
          setError(err);
        }
      }
      return { history: out, locked, error: locked ? 'some-entries-locked' : null };
    },

    /**
     * 内存明文 history → 存储态数组。
     * @param {Array} history 内存态（明文，可能含解密失败后保留的信封）
     * @param {boolean} enabled settings.historyEncryption
     */
    async encodeHistory(history, enabled) {
      const list = Array.isArray(history) ? history : [];
      if (enabled !== true) {
        // 关闭加密：原样落盘。其中若有解不开的锁定信封，它本身就是信封，原样带回。
        return { history: list, encrypted: 0, error: null };
      }

      const plaintextCount = list.reduce(
        (n, item) => n + (item && typeof item === 'object' && !isEncryptedHistoryEntry(item) ? 1 : 0),
        0
      );
      if (plaintextCount === 0) {
        // 全是信封（或空数组）：没有需要加密的明文，零改动，避免重复加密。
        return { history: list, encrypted: 0, error: null };
      }

      let key;
      try {
        key = await getKey();
      } catch (err) {
        // 安全降级：密钥拿不到就写明文，不破坏数据、不静默丢历史；错误留给 UI 提示。
        setError(err);
        return { history: list, encrypted: 0, error: lastError };
      }

      const out = new Array(list.length);
      let encrypted = 0;
      let itemError = null;
      for (let i = 0; i < list.length; i += 1) {
        const item = list[i];
        if (isEncryptedHistoryEntry(item)) {
          // 已是信封（含密钥丢失后保留的锁定项）：原样保留，禁止二次加密。
          out[i] = item;
          continue;
        }
        if (item && typeof item === 'object') {
          try {
            out[i] = await encryptHistoryEntry(item, key);
            encrypted += 1;
          } catch (err) {
            // 单条加密失败不拖垮整次写入：该条保留明文，其余照常加密。
            setError(err);
            itemError = lastError;
            out[i] = item;
          }
        } else {
          out[i] = item;
        }
      }
      return { history: out, encrypted, error: itemError };
    },

    /** 取（或创建）本 vault 缓存的密钥；测试/预检可用。 */
    getKey: getKey,

    getStatus() {
      // 与 getOrCreateHistoryKey 的解析口径一致：显式注入了 deps.crypto（哪怕是坏的）
      // 就以它为准，不能再回退全局，否则测试/特殊宿主里会误报 available。
      const cryptoApi = Object.prototype.hasOwnProperty.call(deps, 'crypto') ? deps.crypto : globalThis.crypto;
      const cryptoOk = !!(cryptoApi && cryptoApi.subtle);
      const idbOk = !!(deps.keyStore || deps.indexedDB || globalThis.indexedDB);
      return {
        available: cryptoOk && idbOk,
        cryptoAvailable: cryptoOk,
        storageAvailable: idbOk,
        keyReady: !!keyPromise,
        lastError
      };
    },

    /** 测试用：清掉密钥缓存与错误状态。 */
    resetForTest() {
      keyPromise = null;
      lastError = null;
    }
  };
}

/* ------------------------------------------------------------------ */
/* 模块级单例：store.js 默认用它；测试通过 setHistoryVaultForTest 注入。 */
/* ------------------------------------------------------------------ */

let singletonVault = null;

export function getHistoryVault() {
  if (!singletonVault) singletonVault = createHistoryVault();
  return singletonVault;
}

/** 测试注入点（传 null 恢复默认单例）。生产代码不要调用。 */
export function setHistoryVaultForTest(vault) {
  singletonVault = vault || null;
}
