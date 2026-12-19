/**
 * 配置存储
 * 一条配置 = 一个名字 + 一段请求文本。没有别的表单。
 * 所有配置存在 chrome.storage.local，可导出 / 导入 JSON。
 */

import './protocol.js';
import { OCR_PROVIDERS, defaultOcrState, normalizeOcrState } from './ocr.js';
import { uid, normalizeRequestItem, requestChain } from './requests.js';
import { imageContentPart, stripDataUrl, targetCodeOf, builtinTargetName, FILTER_LANGS } from './template.js';
import { TRIGGER_STYLE_IDS, DEFAULT_TRIGGER_STYLE } from './trigger-styles.js';
import { normalizeTtsSettings, DEFAULT_TTS_CUSTOM_REQUEST, DEFAULT_TTS_SOURCE } from './tts.js';
import {
  isEncryptedHistoryEntry,
  getHistoryVault,
  setHistoryVaultForTest,
  getOrCreateHistoryKey,
  encryptHistoryEntry,
  decryptHistoryEntry,
  HISTORY_ENVELOPE_MARKER,
  HISTORY_ENVELOPE_VERSION
} from './history-vault.js';

export const DEFAULT_VARS = [
  { name: 'apiKey', value: '' },
  { name: 'model', value: '' }
];

/** 存储结构版本。加了新的内置配置或改了默认值时 +1，老用户会走上面对应的迁移。 */
export const STORAGE_VERSION = 14;

/** 导出文件的格式版本。跟 STORAGE_VERSION 是两回事 —— 改文件长什么样时 +1。 */
export const EXPORT_FORMAT_VERSION = 1;

/**
 * 默认系统提示词。
 * 这里的 \\n 是写进请求模板里的 JSON 转义，渲染后模型看到的是真正的换行。
 */
export const DEFAULT_PROMPT =
  '你是翻译引擎，将用户发送的内容翻译成{{target}}。\\n规则：只输出译文本身，不要任何解释、注释、前后缀、引号';

export const DEFAULT_CONFIGS = [
  {
    id: 'builtin-bing',
    name: 'Bing (free)',
    note:
      '白嫖通道，什么都不用填，装上就能用。' +
      '它不是普通请求：先 GET bing.com/translator 抠出 token，再 POST 翻译（约 0.5 秒），' +
      'token 缓存一小时。嫌慢或要保质量再换下面那些填 Key 的。',
    adapter: 'bing',
    request: '',
    path: '',
    responseMode: 'auto'
  },
  {
    id: 'builtin-bilibili',
    name: 'bilibili (free)',
    note:
      'B 站官方开源的翻译模型，免费公共接口，不用填任何东西。' +
      '它同时还能翻图（多模态，内置视觉编码器，不需要 OCR）。' +
      '需要伪装 UA 和 Origin 才能过 B 站风控 —— **这两个头已直接写在下面的请求模板里**，' +
      'Chromium 和 Firefox 上行为一致，你不用管。接口是公益性质，别刷；挂了就换别的配置。',
    request: `# bilibili Index-Translate —— 官方免费公共接口，不用 Key
# 模型：Index-Translate-2B / 9B / 35B-A3B（默认 35B，质量最好也最慢）
# 风控要求 UA 和 Origin 两个头都对 —— **直接写在这儿**，不依赖任何浏览器 API，
# 所以 Chromium 和 Firefox 上都能过（kniph 2026-11-15 在火狐实测报的）。
POST https://index-translate.bilibili.com/v1/chat/completions
Content-Type: application/json
User-Agent: Index-Translate-Client/1.0 SnapCut/1.0
Origin: https://www.bilibili.com

{"model": "Index-Translate-35B-A3B",
 "messages": [
   {
     "role": "system",
     "content": "${DEFAULT_PROMPT}"
   },
   {
     "role": "user",
     "content": "{{text}}"
   }
 ],
 "stream": true}`,
    imageRequest: `# 同一条接口的图片翻译：内置视觉编码器，**不需要 OCR**，直接看懂图里的文字
# UA / Origin 同样写死在模板里（见上面文字那条的说明）
# {{image}} 是扩展自动塞进去的 data:image/png;base64,... 整串
POST https://index-translate.bilibili.com/v1/chat/completions
Content-Type: application/json
User-Agent: Index-Translate-Client/1.0 SnapCut/1.0
Origin: https://www.bilibili.com

{"model": "Index-Translate-35B-A3B",
 "messages": [{"role": "user",
   "content": [
     {"type": "image_url", "image_url": {"url": "{{image}}"}},
     {"type": "text", "text": "请把图片里的文字翻译为{{target}}，保持排版，不要解释。"}
   ]}],
 "stream": true}`,
    path: '',
    responseMode: 'auto'
  },

  {
    id: 'builtin-openai',
    name: 'OpenAI-compatible',
    note: '任何 OpenAI 格式的服务都能用，改 base url 和 model 即可。',
    request: `# OpenAI 兼容接口 —— 中转站 / 自建 gateway 大多都是这个格式
# 系统提示词里的 \\n 是 JSON 的换行，渲染后会变成真正的换行
curl https://api.openai.com/v1/chat/completions \\
  -H "Content-Type: application/json" \\
  -H "Authorization: Bearer {{apiKey}}" \\
  -d '{
  "model": "gpt-4o-mini",
  "messages": [
    {
      "role": "system",
      "content": "${DEFAULT_PROMPT}"
    },
    {
      "role": "user",
      "content": "{{text}}"
    }
  ],
  "temperature": 0.3,
  "stream": true
}'`,
    path: '',
    responseMode: 'auto'
  },
  {
    id: 'builtin-deepseek',
    name: 'DeepSeek',
    note: '注意 deepseek-reasoner 会额外返回 reasoning_content，本插件按 content 取值。',
    request: `curl https://api.deepseek.com/chat/completions \\
  -H "Content-Type: application/json" \\
  -H "Authorization: Bearer {{apiKey}}" \\
  -d '{
  "model": "deepseek-chat",
  "messages": [
    {
      "role": "system",
      "content": "${DEFAULT_PROMPT}"
    },
    {
      "role": "user",
      "content": "{{text}}"
    }
  ],
  "stream": true
}'`,
    path: '',
    responseMode: 'auto'
  },
  {
    id: 'builtin-deepl',
    name: 'DeepL',
    note: 'DeepL 的正规接口。免费版 key（以 :fx 结尾）走 api-free.deepl.com，每月 50 万字符；' +
      'Pro 的 key 把域名里的 -free 删掉。目标语言跟着设置页走，会自动变成 ZH-HANS 这种代码 —— ' +
      '写法不合适就改请求文本末尾那段 #@lang（那儿就是这张表）。',
    request: `# DeepL 官方 API：key 以 :fx 结尾的是免费版（api-free.deepl.com），Pro 的 key 把域名里的 -free 删掉
# 这里的 targetCode 是设置页「目标语言」映射出来的接口代码：简体中文 → ZH-HANS，日语 → JA（DeepL 只认代码）
curl https://api-free.deepl.com/v2/translate \\
  -H "Content-Type: application/json" \\
  -H "Authorization: DeepL-Auth-Key {{apiKey}}" \\
  -d '{
  "text": ["{{text}}"],
  "target_lang": "{{targetCode}}"
}'

#@lang
# ZH-HANS = ZH-HANS
# EN = EN
# JA = JA

# 键是**语言代码**（左边），值是**这个接口要的代码**（右边）。内置的那套就是 DeepL 的
# language code —— 所以 DeepL 这条其实一行都不用写，列在这儿只是给你照着改。
#
# 换别的服务才需要动：百度是 zh / en / jp，Google 是 zh-CN / en / ja。
# 只写和默认不一样的那几行就行，没列到的语言自动落回内置表，不用抄全。
# 整块带 # ，不会发到服务端。`,
    path: 'translations[0].text',
    responseMode: 'auto'
  },
  {
    id: 'builtin-ling',
    name: 'Ling',
    note: 'Ling 是混合推理模型，默认会先思考再作答。reasoning_effort 必须写成顶层字段，' +
      '写成 "reasoning": {"effort": "none"} 会被接口静默忽略（实测首字 7.3s vs 0.5s）。翻译这种任务关掉思考即可。',
    request: `curl https://api.ant-ling.com/v1/chat/completions \\
  -H "Content-Type: application/json" \\
  -H "Authorization: Bearer {{apiKey}}" \\
  -d '{
  "model": "Ling-3.1-flash",
  "messages": [
    {
      "role": "system",
      "content": "${DEFAULT_PROMPT}"
    },
    {
      "role": "user",
      "content": "{{text}}"
    }
  ],
  "stream": true,
  "reasoning_effort": "none"
}'`,
    path: '',
    responseMode: 'auto'
  },
  {
    id: 'builtin-ollama',
    name: 'Ollama (local)',
    note: '本地跑模型，不需要 apiKey。响应结构是 message.content。',
    request: `curl http://127.0.0.1:11434/api/chat \\
  -H "Content-Type: application/json" \\
  -d '{
  "model": "qwen2.5:7b",
  "stream": true,
  "messages": [
    {
      "role": "system",
      "content": "${DEFAULT_PROMPT}"
    },
    {
      "role": "user",
      "content": "{{text}}"
    }
  ]
}'`,
    path: '',
    responseMode: 'auto'
  },
  {
    id: 'builtin-rawhttp',
    name: 'Anthropic (raw)',
    note: '不想写 curl 的话，可以直接写 HTTP 报文：第一行「方法 URL」，然后 header，空行后是 body。',
    request: `POST https://api.anthropic.com/v1/messages
x-api-key: {{apiKey}}
anthropic-version: 2023-06-01
content-type: application/json

{
  "model": "claude-3-5-haiku-latest",
  "max_tokens": 2048,
  "system": "${DEFAULT_PROMPT}",
  "messages": [
    {
      "role": "user",
      "content": "{{text}}"
    }
  ],
  "stream": true
}`,
    path: '',
    responseMode: 'auto'
  }
];

export const DEFAULT_SETTINGS = {
  trigger: 'button',        // 'button' 选中后出现小圆点 | 'auto' 选中即翻 | 'off' 只走右键菜单
  triggerStyle: 'badge',    // 按钮长什么样，见 lib/trigger-styles.js
  triggerSize: 28,          // 按钮边长（px，100% 网页缩放下的像素）
  triggerSvg: '',           // 用户自定义图标：一段 <svg>…</svg>，替换预设里的图标 /「译」字
  triggerSvgFollowPalette: false,
  triggerIdleSec: 2,        // 按钮出现后鼠标一直不动，这么多秒就自动消失（0 = 不消失）
  triggerLeaveSec: 0.4,     // 鼠标从按钮上移开后这么多秒消失（0 = 只在上面那条到点时才消失）
  targetLang: 'ZH-HANS',   // **语言代码**（不是名字），名字在 targetNames 里
  /* 第二语言：划选文本的源语言等于目标语言时改翻成它（默认英语；'off' = 关闭）。
     划词翻译同款兜底，避免「中文选中文再翻一遍中文」。 */
  secondLang: 'EN',
  targetNames: {},         // code → 显示名（{{target}} 取它）。切语言时批量重置，用户也可手改
  maxChars: 8000,
  panelWidth: 320,
  panelHeight: 0,           // 0 = 交给 CSS 自适应
  srcMaxHeight: 33,         // 自适应时原文区的高度上限（vh，0 = 不限）
  panelMaxHeight: 50,       // 自适应时正文区的高度上限（vh，0 = 不限）
  fontSize: 16,             // 面板正文字号（px）
  fontBold: false,          // 面板文字粗体
  letterSpacing: 0,         // 面板正文字间距（px，可为负）
  lineHeight: 1.6,          // 面板正文行距（倍数）
  themeColor: 'purple',
  theme: 'auto',            // Options、Popup 和网页统一使用的主题模式

  /* 自定义面板样式（CSS），追加注入到面板的 shadow root 末尾 —— 排在预设之后，同优先级胜出 */
  panelCss: '',
  showOriginal: true,
  panelPinned: false,        // 固定面板位置（跨页面记忆，和「显示原文」一样存设置）
  /* 朗读：默认免费在线 TTS（FreeTTS）；可改用 Edge 内置 / 系统语音 / 自定义 TTS。
     ttsByLang 按目标语言分别保存 {source, voice, speed, volume}；下面的 tts* 是未单独配置时的默认值。 */
  ttsSource: DEFAULT_TTS_SOURCE,
  ttsVoice: '',
  ttsSpeed: 1,
  ttsVolume: 1,
  ttsByLang: {},
  ttsCustomRequest: DEFAULT_TTS_CUSTOM_REQUEST,
  ttsCustomApiKey: '',
  contextMenu: true,
  ocrMenu: true,            // 右键菜单里那条「翻译剪切板中的截图」
  shotMenu: true,           // 右键菜单里那条「框选截图翻译」（当场框一块区域）
  /* 点过「不再显示」的说明文字（元素上 `data-hint` 的 id）。一张表，所有说明共用一套机制。
     原来只有一个 boolean `ocrHintHidden`（只有 OCR 栏顶那一句能收），2026-10-14 换成表 ——
     老存档在 normalizeHiddenHints 里读一次，**不是迁移**（`{...默认, ...stored}` 救不了它）。 */
  hiddenHints: [],
  /* iframe 里也支持划词（frame-bridge.js 报选区、顶层出按钮）。关掉后桥报上来的
     消息在顶层被直接忽略 —— 桥那边不用同步关，开关即时生效。 */
  frameBridge: true,
  /* 文本筛选：划词触发前先判断选区，命中则不显示按钮 / 不自动翻译。
     ignoreLangs = 要忽略的语言代码（按语言识别结果判断，不再按文字体系一锅端）；
     ignoreChars = 忽略纯数字/标点/符号/空白选区（不含任何文字，覆盖中英文标点，多用于密码框）。 */
  ignoreLangs: [],
  ignoreChars: true,
  /* 对比槽位（2026-10-16）：面板同时显示几条结果。
     panelSlots = 上限（1~4）；slotConfigs = 每条用哪个配置（顺序 = 上到下的显示顺序）。
     显示 N 条和显示 1 条走**同一套逻辑**：N 只是队列长度 —— 选一条新配置时
     「顶掉队首、追加到队尾」，N=1 时这一步就等于「切换」（老行为完全兼容）。 */
  panelSlots: 1,
  slotConfigs: [],
  imageSlotConfigs: [],
  /* 新选的配置往哪边放（满了顶掉另一头）：
       'tail' = 追加到底部、顶掉**最上面**那条（默认，老行为）
       'head' = 插到顶部、顶掉**最下面**那条
     kniph 2026-10-17：与其我们替他定，不如交给他自己选。 */
  slotInsert: 'tail',
  /* 翻译记录条数上限（0 = 不记录）。历史只存本地（原文 + 译文 + 哪条配置 + 时间），
     不上传任何地方；导出的配置文件里**不含**历史（那是个人对话，不是配置）。 */
  historyMax: 10,
  /* 翻译记录保留天数（0 = 不按时间清理，只受 historyMax 条数限制，默认保持老行为）。
     >0 时在加载与写入路径清掉超过 N 天的记录；上限 3650（约 10 年，和设置页输入框一致）。
     新增带默认值的设置，向后兼容，不需要 STORAGE_VERSION 迁移。 */
  historyDays: 0,
  /* 翻译历史静态加密（默认 false：既有存档与测试行为零变化）。
     开启后 chrome.storage.local 里的 state.history 在落盘边界统一加密成 AES-GCM 信封，
     内存态始终是明文；密钥存扩展源 IndexedDB（不可导出），详见 lib/history-vault.js。
     关闭时写回明文；密钥丢失/解密失败的信封原样保留，不删数据、不覆盖。 */
  historyEncryption: false
};

export const DEFAULT_STATE = {
  version: STORAGE_VERSION,
  configs: DEFAULT_CONFIGS,
  activeConfigId: 'builtin-bing',
  vars: DEFAULT_VARS,
  settings: DEFAULT_SETTINGS,
  history: [],
  ocr: defaultOcrState()
};

/**
 * 「不再显示」的说明表（`settings.hiddenHints`）。
 *
 * 老存档里是 `ocrHintHidden: true`（那时候只有 OCR 栏顶那一句能收）—— 在这儿读一次映射成
 * `['ocr']`，然后把老键抹掉（和 `directAdapter` 同样的处理）。**这不是版本迁移**：
 * 只是把旧形状读成新形状，`{...默认, ...stored}` 那套合并救不了「改字段类型」。
 */
function normalizeHiddenHints(settings) {
  const out = Array.isArray(settings.hiddenHints)
    ? settings.hiddenHints.filter((x) => typeof x === 'string' && x)
    : [];
  if (settings.ocrHintHidden && !out.includes('ocr')) out.push('ocr');
  delete settings.ocrHintHidden;
  return out;
}

/** 对比槽位归一化（loadState / importState 共用一份，别手抄）：
    上限夹到 1~4；slotConfigs 去重、滤掉不存在的配置、按上限截断。
    空表合法（面板端用 activeConfigId 兜底成一条）—— 新装用户就是空表。 */
export function normalizeSlots(settings, configs) {
  settings.panelSlots = Math.min(4, Math.max(1, Math.round(Number(settings.panelSlots)) || 1));
  settings.slotConfigs = (Array.isArray(settings.slotConfigs) ? settings.slotConfigs : [])
    .map((x) => String(x || ''))
    .filter((id, i, arr) => id && arr.indexOf(id) === i)
    .filter((id) => configs.some((c) => c.id === id))
    .slice(0, settings.panelSlots);
  // 只认这两个值，别的一律回到默认（老存档没有这个键 → 'tail'）
  settings.slotInsert = settings.slotInsert === 'head' ? 'head' : 'tail';
  /* 图片直传那一屏的对比名单：和文字那份同形同规矩（去重、滤掉不存在的、按上限截断）。
     单独一份，两屏互不覆盖。 */
  settings.imageSlotConfigs = (Array.isArray(settings.imageSlotConfigs) ? settings.imageSlotConfigs : [])
    .map((x) => String(x || ''))
    .filter((id, i, arr) => id && arr.indexOf(id) === i)
    .filter((id) => configs.some((c) => c.id === id))
    .slice(0, settings.panelSlots);
}

/**
 * 翻译记录条数上限归一化（loadState / importState 共用）。
 *
 * 必须做：导入的文件里 `historyMax` 可能是 `-5`、`"abc"`、`null` ——
 * 负数会让 background 的 `.slice(0, -5)` **从尾部倒砍**，字符串会让 slice 走
 * 类型转换（`"abc"` → 0，静默变成「不记录」）。两个都是导入独有的坑：
 * loadState 那边因为先做过 `{...DEFAULT_SETTINGS}` 合并，老存档天然是 10。
 */
/**
 * 「单次最多发送字数」归一化（loadState / importState 共用）。
 *
 * 必须做，原因和 normalizeHistoryMax 同一类：设置页那个输入框的 save 是
 * Number(el.value) || 0 —— 用户**清空**输入框时得到 0，直接写进存档。
 * 而 0 在三个消费方那里表现不一致：
 *   content.js / background.js 有 Math.max(1, Number(x) || 8000) 兜底，退化成 8000 ✓
 *   **popup.js 直接 slice(0, x)** → slice(0, 0) = 空串，弹窗里选中的文字整个消失 ✗
 * 导入的文件里还可能是 "abc"（→ slice 出空串）、-5（→ 从尾部倒砍）。
 * 所以统一在这里归一化：非法 / <=0 → 用默认 8000，其余夹到 [1, 200000] 取整。
 */
/**
 * 主题 / 自定义样式归一化（loadState / importState 共用）。
 *
 * `theme` 原来**完全没校验** —— 任何字符串都会被收下（导入一个 theme: "blue" 的文件，
 * 面板拿不到任何主题类、设置页下拉显示空白）。这里收成白名单。
 *
 * `panelCss` 是「自定义面板样式」那段 CSS：用户写什么就注入什么，但不能无限长 ——
 * 20 万字符的样式表足以把面板渲染卡死，夹到 20000。
 */
function normalizeThemeAndCss(settings) {
  settings.themeColor = ['purple', 'blue', 'green', 'warm', 'rose', 'gray'].includes(settings.themeColor) ? settings.themeColor : 'purple';
  settings.theme = ['auto', 'light', 'dark'].includes(settings.theme) ? settings.theme : 'auto';
  settings.triggerSvgFollowPalette = settings.triggerSvgFollowPalette === true;
  settings.fontBold = settings.fontBold === true;
  const ls = Number(settings.letterSpacing);
  settings.letterSpacing = Number.isFinite(ls) ? Math.min(10, Math.max(-2, Math.round(ls * 10) / 10)) : 0;
  const lh = Number(settings.lineHeight);
  settings.lineHeight = Number.isFinite(lh) ? Math.min(3, Math.max(1, Math.round(lh * 100) / 100)) : 1.6;

  settings.panelCss = String(settings.panelCss == null ? '' : settings.panelCss).slice(0, 20000);
  normalizeTtsSettings(settings);
  return settings;
}

function normalizeMaxChars(settings) {
  const n = Number(settings.maxChars);
  settings.maxChars = Number.isFinite(n) && n > 0 ? Math.min(200000, Math.round(n)) : 8000;
  return settings;
}

function normalizeTextFilter(settings) {
  const valid = new Set(FILTER_LANGS);
  const seen = new Set();
  const raw = Array.isArray(settings.ignoreLangs) ? settings.ignoreLangs : [];
  settings.ignoreLangs = raw
    .map((code) => String(code == null ? '' : code).trim().toUpperCase())
    .filter((code) => {
      if (!valid.has(code) || seen.has(code)) return false;
      seen.add(code);
      return true;
    });
  settings.ignoreChars = settings.ignoreChars !== false;
  return settings;
}

function normalizeSecondLang(settings) {
  const raw = String(settings.secondLang == null ? '' : settings.secondLang).trim();
  if (!raw || raw.toLowerCase() === 'off' || raw === '不启用') {
    settings.secondLang = 'off';
    return settings;
  }
  let code = targetCodeOf(raw, '');
  const base = code.split('-')[0];
  if (!FILTER_LANGS.includes(code) && FILTER_LANGS.includes(base)) code = base;
  settings.secondLang = FILTER_LANGS.includes(code) ? code : 'off';
  return settings;
}

export function normalizeHistoryMax(settings) {
  const n = Number(settings.historyMax);
  // 缺字段 / NaN / 负数 → 0；小数取整；上限 200（和设置页输入框一致）
  settings.historyMax = Number.isFinite(n) && n > 0 ? Math.min(200, Math.round(n)) : 0;
  return settings;
}

/**
 * 翻译记录保留天数归一化（loadState / importState 共用）。
 *
 * 写法对齐 normalizeHistoryMax，但语义不同：**0 是合法值**，表示「不按时间清理」
 * （默认值，保持老行为）。所以这里不能把 0 当非法值回退成某个正数 —— 三元的 else
 * 分支落回 0 正是「关闭」，`n > 0` 只用来决定是否启用保留期。缺字段 / NaN / 负数 /
 * 非数字一律 → 0（关闭）；小数取整；上限 3650（约 10 年，和设置页输入框一致）。
 */
export function normalizeHistoryDays(settings) {
  const n = Number(settings.historyDays);
  settings.historyDays = Number.isFinite(n) && n > 0 ? Math.min(3650, Math.round(n)) : 0;
  return settings;
}

/**
 * 按保留天数过滤翻译记录（纯函数：不改入参；days>0 时返回新数组）。
 *
 * - days 非正 / 非有限数（0、负数、NaN、非数字）时**原样返回** history（不复制、
 *   不过滤）：historyDays=0 是默认值，这条路径必须零行为变化，老快照与既有测试不动。
 * - days>0 时丢弃两类记录：ts 不是有限数字（缺失 / 非数字 / NaN）的坏条目，以及
 *   ts 早于 `now - days*86400000` 的过期条目。边界上 ts 恰好等于截止时刻的保留
 *   （只删「早于」）。非法 ts 一并清掉，避免坏数据永久占着 historyMax 的名额。
 */
export function pruneExpiredHistory(history, days, now = Date.now()) {
  const d = Number(days);
  if (!Number.isFinite(d) || d <= 0) return history;
  const at = Number.isFinite(now) ? now : Date.now();
  const cutoff = at - d * 86400000;
  return (Array.isArray(history) ? history : []).filter((item) => {
    // 密文信封读不到 ts（解密前的存储态 / 解密失败保留的锁定项）：
    // 过期清理不能碰它 —— 否则密钥一丢，按天数清理会把唯一一份密文删掉。
    if (isEncryptedHistoryEntry(item)) return true;
    const ts = item && typeof item === 'object' ? item.ts : undefined;
    return Number.isFinite(ts) && ts >= cutoff;
  });
}

function normalizePanelWidth(settings) {
  const n = Number(settings.panelWidth);
  settings.panelWidth = Number.isFinite(n) && n >= 280
    ? Math.min(1600, Math.round(n))
    : DEFAULT_SETTINGS.panelWidth;
  return settings;
}

function normalizePanelHeights(settings) {
  const norm = (v, fallback) => {
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? Math.min(100, Math.round(n)) : fallback;
  };
  settings.srcMaxHeight = norm(settings.srcMaxHeight, DEFAULT_SETTINGS.srcMaxHeight);
  settings.panelMaxHeight = norm(settings.panelMaxHeight, DEFAULT_SETTINGS.panelMaxHeight);
  const ph = Number(settings.panelHeight);
  settings.panelHeight = Number.isFinite(ph) && ph > 0 ? Math.min(2000, Math.round(ph)) : 0;
  return settings;
}

function normalizeVars(list, fallback) {
  if (!Array.isArray(list)) return clone(fallback || []);
  return list
    .filter((v) => v && typeof v === 'object')
    .map((v) => ({ name: String(v.name || '').trim(), value: String(v.value ?? '') }))
    .filter((v) => v.name !== '');
}

function clone(o) {
  return JSON.parse(JSON.stringify(o));
}

function newHistoryId() {
  return globalThis.crypto.randomUUID();
}

const stateBaselines = new WeakMap();
let localStateWriteQueue = Promise.resolve();
let stateSaveQueue = Promise.resolve();

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function sameStateValue(a, b) {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length &&
      a.every((v, i) => sameStateValue(v, b[i]));
  }
  if (!isPlainObject(a) || !isPlainObject(b)) return false;
  const ak = Object.keys(a);
  const bk = Object.keys(b);
  return ak.length === bk.length && ak.every((k) =>
    Object.prototype.hasOwnProperty.call(b, k) && sameStateValue(a[k], b[k]));
}

export function diffState(before, after) {
  if (sameStateValue(before, after)) return undefined;
  if (!isPlainObject(before) || !isPlainObject(after)) return clone(after);
  const patch = {};
  for (const key of Object.keys(before)) {
    if (!Object.prototype.hasOwnProperty.call(after, key)) patch[key] = null;
  }
  for (const key of Object.keys(after)) {
    const next = diffState(before[key], after[key]);
    if (next !== undefined) patch[key] = next;
  }
  return Object.keys(patch).length ? patch : undefined;
}

export function mergeStatePatch(target, patch) {
  if (!isPlainObject(patch)) return clone(patch);
  const out = isPlainObject(target) ? clone(target) : {};
  for (const [key, value] of Object.entries(patch)) {
    if (key === '__proto__' || key === 'prototype' || key === 'constructor') continue;
    if (value === null) delete out[key];
    else out[key] = mergeStatePatch(out[key], value);
  }
  return out;
}

/**
 * Rebase edits to ID-keyed config lists onto the current list. Deletions affect
 * only IDs present in the editor snapshot; writes to a concurrently deleted
 * record do not resurrect it. Unchanged ordering stays with the current list.
 */
function rebaseConfigList(current, before, after) {
  if (![current, before, after].every(Array.isArray)) return after;
  const oldById = new Map(before.map(item => [item.id, item]));
  const editedById = new Map(after.map(item => [item.id, item]));
  const hasId = id => oldById.has(id);
  let result = current
    .filter(item => !hasId(item.id) || editedById.has(item.id))
    .map(item => {
      if (!hasId(item.id)) return item;
      const edit = diffState(oldById.get(item.id), editedById.get(item.id));
      return edit ? mergeStatePatch(item, edit) : item;
    });

  const beforeOrder = before.filter(item => editedById.has(item.id)).map(item => item.id);
  const afterOrder = after.filter(item => hasId(item.id)).map(item => item.id);
  if (!sameStateValue(beforeOrder, afterOrder)) {
    const orderedById = new Map(result.filter(item => hasId(item.id)).map(item => [item.id, item]));
    const sorted = afterOrder.filter(id => orderedById.has(id)).map(id => orderedById.get(id));
    let next = 0;
    result = result.map(item => hasId(item.id) ? sorted[next++] : item);
  }

  for (const [index, item] of after.entries()) {
    if (hasId(item.id) || result.some(saved => saved.id === item.id)) continue;
    const following = new Set(after.slice(index + 1).map(saved => saved.id));
    const position = result.findIndex(saved => following.has(saved.id));
    result.splice(position < 0 ? result.length : position, 0, item);
  }
  return clone(result);
}

function applyStatePatch(base, patch, configBaseline) {
  const next = mergeStatePatch(base, patch);
  if (Array.isArray(patch.configs) && Array.isArray(configBaseline?.configs)) {
    next.configs = rebaseConfigList(base?.configs, configBaseline.configs, patch.configs);
  }
  if (Array.isArray(patch.ocr?.providers) && Array.isArray(configBaseline?.ocrProviders)) {
    next.ocr.providers = rebaseConfigList(base?.ocr?.providers, configBaseline.ocrProviders, patch.ocr.providers);
  }
  return next;
}

function configPatchBaseline(base, patch) {
  const configBaseline = {};
  if (Array.isArray(patch.configs)) configBaseline.configs = base.configs;
  if (Array.isArray(patch.ocr?.providers)) configBaseline.ocrProviders = base.ocr?.providers;
  return configBaseline;
}

function syncStateValue(target, source) {
  if (Array.isArray(target) && Array.isArray(source)) {
    target.length = source.length;
    for (let i = 0; i < source.length; i++) target[i] = syncStateValue(target[i], source[i]);
    return target;
  }
  if (isPlainObject(target) && isPlainObject(source)) {
    for (const key of Object.keys(target)) {
      if (!Object.prototype.hasOwnProperty.call(source, key)) delete target[key];
    }
    for (const [key, value] of Object.entries(source)) {
      if (key === '__proto__' || key === 'prototype' || key === 'constructor') continue;
      target[key] = syncStateValue(target[key], value);
    }
    return target;
  }
  // 原始类型不可变，直接共享即可；过去对每个叶子做 JSON 往返，一次保存会放大成数千次 stringify/parse。
  if (source === null || typeof source !== 'object') return source;
  return clone(source);
}

function freshDefaultState() {
  const fresh = clone(DEFAULT_STATE);
  fresh.configs = freshConfigs();
  return fresh;
}

function applyStateOperation(base, operation) {
  if (!operation || typeof operation !== 'object') throw new Error('invalid state operation');
  if (operation.type === 'init') {
    return isPlainObject(base) ? base : clone(operation.state);
  }
  if (operation.type === 'replace') {
    if (!isPlainObject(operation.state)) throw new Error('invalid state replacement');
    return clone(operation.state);
  }
  // 存储里的 state 缺失或损坏时，增量操作也必须从完整默认态起步，
  // 不能只写出 { history: [...] } 这种缺 configs/settings 的稀疏对象。
  const start = isPlainObject(base) ? base : freshDefaultState();
  if (operation.type === 'patch') {
    if (!isPlainObject(operation.patch)) throw new Error('invalid state patch');
    return applyStatePatch(start, operation.patch, operation.configBaseline);
  }
  if (operation.type === 'normalize') {
    return normalizeStoredState(start).state;
  }
  if (operation.type === 'appendHistory') {
    const { historyMax = DEFAULT_SETTINGS.historyMax } = start.settings || {};
    const { historyMax: max } = normalizeHistoryMax({ historyMax: operation.max ?? historyMax });
    if (!max) return base;
    // start 来自本次 storage.get，由本次写入独占；只替换 history，不整份深拷贝。
    const next = { ...start };
    // 保留期以持久化 base 的 settings 为准（background 只传 max，不传 days）。
    // 先清过期、再头部插入、最后按条数截断 —— 顺序不能反：过期条目若先占住
    // historyMax 名额，新记录会被 slice 挤掉。days=0 时 prune 原样返回，零行为变化。
    const days = normalizeHistoryDays({
      historyDays: isPlainObject(start.settings) ? start.settings.historyDays : 0
    }).historyDays;
    const baseHistory = pruneExpiredHistory(
      Array.isArray(next.history) ? next.history : [],
      days
    );
    const entry = clone(operation.entry);
    if (!entry.id) entry.id = newHistoryId();
    next.history = [entry, ...baseHistory].slice(0, max);
    return next;
  }
  if (operation.type === 'updateHistory') {
    const next = { ...start };
    const history = Array.isArray(next.history) ? next.history.slice() : [];
    // 重翻写回也是持久化写入：顺手按保留期清一次，过期条目不必等下次加载。
    // days=0 时 prune 原样返回这份 slice，后续匹配 / 合并逻辑与原来完全一致。
    const days = normalizeHistoryDays({
      historyDays: isPlainObject(start.settings) ? start.settings.historyDays : 0
    }).historyDays;
    const pruned = pruneExpiredHistory(history, days);
    const match = isPlainObject(operation.match) ? operation.match : {};
    const index = pruned.findIndex((item) => isPlainObject(item) &&
      Object.entries(match).every(([key, value]) => item[key] === value));
    if (index >= 0) pruned[index] = mergeStatePatch(pruned[index], operation.patch);
    next.history = pruned;
    return next;
  }
  throw new Error('unknown state operation');
}

/**
 * 存储边界（读）：把 raw state 里的密文 history 解成内存明文。
 * 没有密文时原样返回（零拷贝，默认关闭路径零行为变化）；vault 内部已吞掉所有
 * 解密/环境异常并降级为「信封原样保留」，这里不会抛错。
 */
async function decodeStoredState(stored) {
  if (!isPlainObject(stored) || !Array.isArray(stored.history)) return stored;
  const result = await getHistoryVault().decodeHistory(stored.history);
  if (result.history === stored.history) return stored;
  return { ...stored, history: result.history };
}

/**
 * 存储边界（写）：按 settings.historyEncryption 把内存明文 history 编码成落盘形态。
 * 关闭时原样返回（零拷贝）；开启时明文逐条加密，已是信封的条目原样保留（不二次加密）。
 * 返回的是**待落盘**对象；调用方拿到的内存态仍是明文（见 enqueueLocalStateOperation）。
 */
async function encodeStateForStorage(state) {
  if (!isPlainObject(state) || !Array.isArray(state.history)) return state;
  const enabled = isPlainObject(state.settings) && state.settings.historyEncryption === true;
  const result = await getHistoryVault().encodeHistory(state.history, enabled);
  if (result.history === state.history) return state;
  return { ...state, history: result.history };
}

function enqueueLocalStateOperation(operation) {
  const run = localStateWriteQueue.then(async () => {
    const raw = await chrome.storage.local.get('state');
    const stored = raw && raw.state;
    const base = isPlainObject(stored) ? stored : null;
    // 读边界：先把密文 history 解成明文，append/update/normalize 才能在明文上匹配、合并，
    // 绝不能拿密文信封去做 id 匹配或 diff。
    const decodedBase = await decodeStoredState(base);
    const next = applyStateOperation(decodedBase, operation);
    if (next === decodedBase) return next;
    // 写边界：落盘前按开关加密；返回给调用方的 next 始终是明文内存态，
    // baseline/diff/syncSavedHistory 看到的都不是密文。
    const storedState = await encodeStateForStorage(next);
    await chrome.storage.local.set({ state: storedState });
    return next;
  });
  localStateWriteQueue = run.catch(() => {});
  return run;
}

export async function commitStateOperation(operation, options = {}) {
  const canRoute = !options.localOnly && typeof window !== 'undefined' &&
    chrome.runtime && typeof chrome.runtime.sendMessage === 'function';
  if (!canRoute) return enqueueLocalStateOperation(operation);
  const response = await chrome.runtime.sendMessage({
    type: globalThis.RTProtocol.MSG.STATE_WRITE,
    operation,
    returnState: options.returnState !== false
  });
  if (!response || response.ok === false) {
    throw new Error(response && response.error || 'state write failed');
  }
  return response.state;
}

export function resetState() {
  return saveState(freshDefaultState(), { replace: true });
}

export async function updateHistoryEntry(match, patch, state) {
  const saved = await commitStateOperation({ type: 'updateHistory', match, patch });
  return syncSavedHistory(saved, state);
}

export async function clearHistory(state) {
  const saved = await commitStateOperation({ type: 'patch', patch: { history: [] } });
  return syncSavedHistory(saved, state);
}

function syncSavedHistory(saved, state) {
  if (state) {
    state.history = syncStateValue(state.history, saved.history || []);
    const baseline = stateBaselines.get(state);
    if (baseline) {
      baseline.history = clone(saved.history || []);
      stateBaselines.set(state, baseline);
    }
    return state;
  }
  stateBaselines.set(saved, clone(saved));
  return saved;
}

export async function updateState(updater) {
  const draft = await loadState();
  const result = await updater(draft);
  if (result === false) return null;
  return saveState(draft);
}

/** 一条**后备请求**的形状。和主请求是同一套字段（少一个 `name`）—— 主请求那几个躺在配置顶层，
    后备躺在 `config.fallbacks[]` 里（见 `mainRequest` / `requestChain`）。
    **后备没有名字这个字段**：它叫什么由**它在链里的位置**决定（`后备 1` / `后备 2`…），
    名字在 `allRequests` 里现算 —— 让用户能改名就得处理重名 / 空名，而这个名字只出现在
    状态行和块头上，改它没有任何价值（kniph 2026-10-13 定的）。 */
function normalizeConfig(c) {
  return {
    id: c && c.id ? String(c.id) : uid(),
    name: c && c.name ? String(c.name) : '未命名配置',
    note: c && c.note ? String(c.note) : '',
    adapter: c && c.adapter ? String(c.adapter) : '',
    request: c && typeof c.request === 'string' ? c.request : '',
    // 截图直传（多模态）那一次用的模板。留空 = 用上面那段（那时可以自己拼 {{image}}）
    imageRequest: c && typeof c.imageRequest === 'string' ? c.imageRequest : '',
    path: c && typeof c.path === 'string' ? c.path : '',
    responseMode: ['auto', 'sse', 'json', 'text'].includes(c && c.responseMode) ? c.responseMode : 'auto',
    // 主请求参不参与轮换（不勾 = 从第一条启用的后备开始）。老存档没这个字段 → true
    mainEnabled: !(c && c.mainEnabled === false),
    // 主请求挂了之后按顺序试的后备请求。**老存档没有这个字段 = 空数组 = 行为完全不变**
    fallbacks: (c && Array.isArray(c.fallbacks) ? c.fallbacks : []).map(normalizeRequestItem)
  };
}

/** 全新的内置配置。过一遍 normalize，保证后加的字段（例：imageRequest）也有默认值 */
export function freshConfigs() {
  return clone(DEFAULT_CONFIGS).map(normalizeConfig);
}

/**
 * 一条配置能不能翻图 —— **判据只有一个**：轮换链里随便哪一条的图片请求模板非空。
 *
 * 三处在用同一句：设置页那份「图片配置」列表、面板顶栏下拉在图片模式下列的那份、
 * `pickRequestConfig` 的入围条件。（content script 不能 import，那边 `imageCapable()` 是同一句。）
 */
export function canTranslateImage(config) {
  return requestChain(config).some((r) => !!String(r.imageRequest || '').trim());
}

/**
 * **合并导入**：把一批配置并进现有列表。
 *
 * 判据是 **name**（用户认识的是名字，不是 id —— 分享版里的 id 两边都不同）。
 * 同名覆盖，不同名追加。id 撞车时重新生成，保证列表里没有两条同 id
 * （同 id 会让面板按 id 找配置时拿错、删一条连坐另一条）。
 *
 * 抽到这儿是为了**能被行为测试**：以前这段写在 options.js 的点击回调里，
 * 只能靠源码正则断言，而至第十七版那次事故（寄了 byName 却忘了写回 state.configs，
 * 合并导入整体失效却仍弹「导入完成」）正是正则断言看不出来的。
 *
 * @param {Array} current  现有配置列表
 * @param {Array} incoming 导入文件里的配置列表
 * @returns {Array} 新列表（不改动入参）
 */
export function mergeConfigs(current, incoming) {
  const list = Array.isArray(current) ? current : [];
  const add = Array.isArray(incoming) ? incoming : [];
  const usedIds = new Set(list.map((c) => c.id));
  const byName = new Map(list.map((c) => [c.name, c]));
  for (const c of add) {
    if (!c || typeof c !== "object") continue;
    const copy = normalizeConfig(c);
    const prev = byName.get(copy.name);
    // 同名覆盖也会替换旧条目：先释放被覆盖条目的 id，再让新条目避开剩余配置的 id，
    // 否则外来 id 可能与另一条不同名配置撞车，破坏「列表里无重复 id」不变量。
    if (prev) usedIds.delete(prev.id);
    let n = 0;
    while (usedIds.has(copy.id)) {
      n += 1;
      copy.id = String(c.id || "cfg") + "-" + n;
    }
    usedIds.add(copy.id);
    byName.set(copy.name, copy);
  }
  return [...byName.values()];
}

/**
 * 这次请求该用哪条**配置**（`requestTemplateFor` 管的是「用哪段模板」，这里管「用哪条」）。
 *
 * - 普通划词：顶栏那条（页面带上来的 configId，没有就 activeConfigId）。
 * - **图片直传**：优先 OCR 栏选定的那条「图片配置」，和顶栏那条互不干扰。
 * - 没选 / 那条被删了 / 图片模板被清空了，一律退回顶栏那条（**老行为**）。
 *
 * 注意：图片模式下 `msg.configId` **会被忽略** —— 面板顶栏那个下拉在图片模式下改的是
 * `state.ocr.imageConfigId`，所以只有它也挑不出东西时才轮到 `configId`。
 */
export function pickRequestConfig(state, configId, hasImage, multiSlot) {
  if (!state) return null;
  /* 图片模式用哪条：
       · **单条**（multiSlot 为假）→ 一律用 state.ocr.imageConfigId。
         这是图片这一屏「选中的那条」，和文字那条互不干扰（老行为，别动）。
       · **多槽对比**（multiSlot 为真）→ 每槽用自己的 cid，否则全部收敛到同一个 id：
         后台 runCtrls 以 id 为键，同 cid 撞 Map，只有一条流能回包，
         其余槽永久「翻译中…」（第七版 §3.2）。 */
  if (hasImage) {
    const wantId = state.ocr ? state.ocr.imageConfigId : '';
    if (multiSlot) {
      /* **多槽时绝不退回 imageConfigId**：那会让两个槽拿到同一个 id，
         而后台 runCtrls 以 id 为键 → 互相覆盖、只有一个能回包（第八版 §1 P1-2）。
         这里只认自己那个 cid；它不是图片配置就走下面的 getConfig，
         让这一槽用「按文字规则挑出来的那条」—— 行为可能不完美，但不会串台。 */
      const asked = state.configs.find((c) => c.id === configId);
      if (asked && canTranslateImage(asked)) return asked;
      return getConfig(state, configId || state.activeConfigId);
    }
    /* 单条：一律用图片这一屏选中的那条（老行为） */
    if (wantId) {
      const want = state.configs.find((c) => c.id === wantId);
      if (want && canTranslateImage(want)) return want;
    }
  }
  return getConfig(state, configId || state.activeConfigId);
}

function normalizeStoredState(stored, migrateHistoryIds = true) {
  if (!stored || typeof stored !== 'object') {
    return { state: freshDefaultState(), migrated: true, fresh: true };
  }

  let migrated = false;
  const seenConfigIds = new Set();
  const configs = Array.isArray(stored.configs) && stored.configs.length
    ? stored.configs.map((raw) => {
        const c = normalizeConfig(raw);
        if (seenConfigIds.has(c.id)) {
          let n = 1;
          const base = String(c.id || 'cfg');
          while (seenConfigIds.has(c.id)) {
            c.id = `${base}-${n}`;
            n += 1;
          }
          migrated = true;
        }
        seenConfigIds.add(c.id);
        return c;
      })
    : freshConfigs();

  const settings = { ...DEFAULT_SETTINGS, ...(stored.settings || {}) };
  /* targetNames 只保证是对象；**键不补齐** —— 缺的那个由 UI 层用内置名兜底
     （langDisplayName(code, T)）。这里补不了：loadState 在后台也跑，拿不到 t。 */
  if (!settings.targetNames || typeof settings.targetNames !== "object") settings.targetNames = {};
  settings.hiddenHints = normalizeHiddenHints(settings);
  normalizeSlots(settings, configs);
  normalizeHistoryMax(settings);
  normalizeHistoryDays(settings);
  normalizeMaxChars(settings);
  normalizeTextFilter(settings);
  normalizeSecondLang(settings);
  normalizePanelHeights(settings);
  normalizeThemeAndCss(settings);
  // 翻译记录：先按保留期过期清理（historyDays=0 时 prune 原样返回，零行为变化），
  // 再走原有「合法性过滤 → 条数截断 → 白名单构造 / id 迁移」顺序。
  // 必须先过期过滤再 slice：否则过期条目会占掉 historyMax 名额，把新记录挤出截断窗口。
  const historyIds = new Set();
  const rawHistory = Array.isArray(stored.history) ? stored.history : [];
  const prunedHistory = pruneExpiredHistory(rawHistory, settings.historyDays);
  // 真的清掉了条目就标 migrated，让 loadState 走一次 normalize 把清理结果写回存储，
  // 而不是只在内存里干净、下次 append 才落盘。days=0 时长度不变，不会多写。
  if (prunedHistory.length !== rawHistory.length) migrated = true;
  const history = prunedHistory
    .filter((h) => h && typeof h === 'object')
    .slice(0, settings.historyMax)
    .map((h) => {
      // 密文信封（存储态直接走 normalize，或解密失败后保留的锁定项）必须原样透传：
      // 下面的白名单构造只留 id/src/dst/...，会把 iv/ct 剥掉，等于静默销毁唯一一份密文。
      if (isEncryptedHistoryEntry(h)) return { ...h };
      let id = typeof h.id === 'string' ? h.id : '';
      if ((!id || historyIds.has(id)) && migrateHistoryIds) {
        id = newHistoryId();
        migrated = true;
      }
      historyIds.add(id);
      return {
        id,
        src: String(h.src || '').slice(0, 2000),
        dst: String(h.dst || '').slice(0, 5000),
        configName: String(h.configName || ''),
        lang: String(h.lang || ''),
        ts: Number(h.ts) || 0
      };
    });

  /* ---- 版本迁移 ---- */
  const from = Number(stored.version) || 1;

  if (from < 2) {
    // v1 → v2：新增了内置的免费 Bing 通道，给老用户补上
    if (!configs.some((c) => c.id === 'builtin-bing')) {
      const bing = DEFAULT_CONFIGS.find((d) => d.id === 'builtin-bing');
      if (bing) configs.unshift(normalizeConfig(clone(bing)));
    }
    migrated = true;
  }
  if (from < 4) {
    // v3 → v4：新增 DeepL 官方 API 预设，给老用户补上。
    // 插在内置 DeepSeek 那条后面（内置那几条的相对顺序不变）；找不到锚点就挂到末尾。
    // 用户自己排好的顺序一概不动，已有的配置也不会被动位置。
    if (!configs.some((c) => c.id === 'builtin-deepl')) {
      const deepl = DEFAULT_CONFIGS.find((d) => d.id === 'builtin-deepl');
      if (deepl) {
        const anchor = configs.findIndex((c) => c.id === 'builtin-deepseek');
        if (anchor >= 0) configs.splice(anchor + 1, 0, normalizeConfig(clone(deepl)));
        else configs.push(normalizeConfig(clone(deepl)));
      }
    }
    migrated = true;
  }
  if (from < 5) {
    /* v4 → v5：原本是把「还停在老默认值」的硅基流动条目强制归位成 DeepSeek-OCR。
       v7 起 OCR 供应商模板化 —— 老字段（模型/提示词/Key）会被 normalizeOcrProvider
       **无损转换成等价的请求模板**，用户手里的 PaddleOCR 原样保留成一段可编辑的
       模板，想换 DeepSeek 自己改模板就行。这里不再动任何字段，只标迁移。 */
    migrated = true;
  }
  if (from < 6) {
    /* v5 → v6：删掉「临时直连」（不再改浏览器代理设置，见 README「代理与 Bing」）。

       字段本身已经从 DEFAULT_SETTINGS 里去掉了，但 settings 是 spread 合并出来的
       （`{ ...DEFAULT_SETTINGS, ...stored.settings }`），老存档里那个键会**原样残留**，
       所以这里显式删一次。configs 那边走 normalizeConfig 白名单构造，天然进不来，不用管。 */
    delete settings.directAdapter;
    migrated = true;
  }
  if (from < 7) {
    /* v6 → v7：OCR 供应商模板化（request / responsePath 字段）。
       老供应商（只有 endpoint / model / apiKey / prompt 那几个字段）在这里被打成
       等价的 curl 模板。转换逻辑只有一处：normalizeOcrProvider，见 lib/ocr.js 的
       ocrProviderToTemplate —— 所以迁移本身什么都不用改，标个「动过了」就行。
       normalizeOcrState 每次都会跑，新装的用户不走迁移也照样得到模板形。 */
    migrated = true;
  }
  if (from < 8) {
    /* v7 → v8：两条内置供应商的默认模板改了 ——
         · 硅基流动：提示词补上 `<image>\n` 前缀（不带它会退化，2026-10-09 实测）
         · 百度：body 补上 `language_type=auto_detect`（不写就是 CHN_ENG，日文假名会被当成中文）

       供应商存在存档里，normalizeOcrState 的 `{...默认, ...stored}` 救不了 —— 用户自己改过的
       模板绝不能被冲掉。判据是**逐字还等于老默认值**，是才写上新默认。

       这两条老值必须是**冻死的字面量**：不能从 OCR_PROVIDERS 反推，那个早就被改过了。

       这里也**不能像 configs 那样 `delete` 字段**：request 一没，normalizeOcrState 会把它当成
       「老形状」走 ocrProviderToTemplate，拿空 endpoint 重新拼一段废模板出来。
       note 不归位 —— 纯文案、进的不是请求体，多留一条判据就多一处会写错。 */
    const OLD_DEFAULT_REQUEST = {
      'builtin-siliconflow': `# DeepSeek-OCR 在硅基流动上免费；Key 在「变量」页签的 apiKey 里填，和翻译配置共用
curl https://api.siliconflow.cn/v1/chat/completions \\
  -H "Content-Type: application/json" \\
  -H "Authorization: Bearer {{apiKey}}" \\
  -d '{
  "model": "deepseek-ai/DeepSeek-OCR",
  "messages": [
    {"role": "user", "content": [
      {"type": "image_url", "image_url": {"url": "{{image}}"}},
      {"type": "text", "text": "Free OCR."}
    ]}
  ],
  "temperature": 0.01
}'`,
      'builtin-baidu-ocr': `# 百度高精度版：个人认证每月 1000 次免费，QPS 2/秒
# access_token = API Key + Secret Key 换来的（30 天过期）：
#   https://aip.baidubce.com/oauth/2.0/token?grant_type=client_credentials&client_id=你的AK&client_secret=你的SK
# 换到后把 token 粘进下面 URL，过期了重换一次
POST https://aip.baidubce.com/rest/2.0/ocr/v1/accurate_basic?access_token=把access_token粘到这里
Content-Type: application/x-www-form-urlencoded

image={{imageUrlEncoded}}`
    };
    const saved8 = stored.ocr && Array.isArray(stored.ocr.providers) ? stored.ocr.providers : [];
    for (const p of saved8) {
      const old = p && OLD_DEFAULT_REQUEST[p.id];
      if (!old || p.request !== old) continue;
      const d = OCR_PROVIDERS.find((x) => x.id === p.id);
      if (d) p.request = d.request;
    }
    migrated = true;
  }
  if (from < 10) {
    /* v9 → v10：五个**外观默认值**调小了（kniph 2026-11-10 定的新观感）：
         triggerSize 45→28、triggerIdleSec 5→2、triggerLeaveSec 0.5→0.4、
         panelWidth 460→320、fontSize 20→16。

       判据和 v7→v8 一样：**逐字还等于老默认值**才写新默认。用户自己调过的绝不能被冲掉 ——
       一个人把按钮调到 60、字号调到 24，升级后突然变回 28/16 是明确的 bug。

       老值必须是**冻死的字面量**，不能写成 DEFAULT_SETTINGS.triggerSize —— 那早就变成新值了。 */
    const OLD_DEFAULTS = {
      triggerSize: 45,
      triggerIdleSec: 5,
      triggerLeaveSec: 0.5,
      panelWidth: 460,
      fontSize: 20
    };
    const NEW_DEFAULTS = {
      triggerSize: 28,
      triggerIdleSec: 2,
      triggerLeaveSec: 0.4,
      panelWidth: 320,
      fontSize: 16
    };
    for (const key of Object.keys(OLD_DEFAULTS)) {
      // 缺字段也算「还停在老默认」—— 老存档里这些字段一定有，但导入的文件可能没有
      const cur = settings[key];
      if (cur === undefined || Number(cur) === OLD_DEFAULTS[key]) {
        settings[key] = NEW_DEFAULTS[key];
        migrated = true;
      }
    }
  }
  if (from < 11) {
    /* v10 → v11：两条内置配置的默认名把「免费 · 无需 Key」换成「free」。
       理由：这是**内置数据**，不经过界面文案查表 —— 界面语言切成英文时它还是中文，
       而配置名是用户天天在面板顶栏看到的，中英混排最扎眼。用 free 一个词两端都读得懂。

       判据仍是「逐字还等于老默认值」：用户自己改过名字的绝不能被冲掉。
       老值必须是冻死的字面量，不能从 DEFAULT_CONFIGS 反推（那已经是新值了）。 */
    const OLD_NAMES = {
      'builtin-bing': 'Bing 翻译（免费 · 无需 Key）',
      'builtin-bilibili': 'bilibili Index-Translate（免费 · 无需 Key）'
    };
    const NEW_NAMES = {
      'builtin-bing': 'Bing 翻译（free）',
      'builtin-bilibili': 'bilibili Index-Translate（free）'
    };
    for (const c of configs) {
      if (c && OLD_NAMES[c.id] && c.name === OLD_NAMES[c.id]) {
        c.name = NEW_NAMES[c.id];
        migrated = true;
      }
    }
  }

  /* v11 → v12：内置配置 / OCR 供应商的**默认名**全改成简短英文（kniph 2026-11-12：
     「默认的配置尽量不要用中文，用英文即可，简单易懂的英文，比如 bing (free)」）。

     理由和 v11 一样：这是**内置数据**，不走界面文案查表 —— 中文界面下它还是
     那一串中文，看着像没翻译干净；而配置名是面板顶栏和设置页左栏天天出现的东西。
     短英文两端都读得懂，也不占横向空间。

     判据依旧是「逐字还等于老默认值」：用户自己改过名字的绝不能被冲掉。
     老值必须是冻死的字面量，不能从 DEFAULT_CONFIGS 反推（那里已经是新值了）。 */
  if (from < 12) {
    const OLD_CONFIG_NAMES = {
      'builtin-bing': 'Bing 翻译（free）',
      'builtin-bilibili': 'bilibili Index-Translate（free）',
      'builtin-openai': 'OpenAI 兼容（通用）',
      'builtin-deepseek': 'DeepSeek',
      'builtin-deepl': 'DeepL 官方 API',
      'builtin-ling': 'Ling / ant-ling',
      'builtin-ollama': 'Ollama 本地',
      'builtin-rawhttp': 'Anthropic（原始报文写法）'
    };
    const NEW_CONFIG_NAMES = {
      'builtin-bing': 'Bing (free)',
      'builtin-bilibili': 'bilibili (free)',
      'builtin-openai': 'OpenAI-compatible',
      'builtin-deepseek': 'DeepSeek',
      'builtin-deepl': 'DeepL',
      'builtin-ling': 'Ling',
      'builtin-ollama': 'Ollama (local)',
      'builtin-rawhttp': 'Anthropic (raw)'
    };
    for (const c of configs) {
      if (c && OLD_CONFIG_NAMES[c.id] && c.name === OLD_CONFIG_NAMES[c.id]) {
        c.name = NEW_CONFIG_NAMES[c.id];
        migrated = true;
      }
    }

    const OLD_OCR_NAMES = {
      'builtin-siliconflow': '硅基流动',
      'builtin-baidu-ocr': '百度 OCR（高精度版）',
      'builtin-openai-vl': 'OpenAI 兼容（任意视觉模型）'
    };
    const NEW_OCR_NAMES = {
      'builtin-siliconflow': 'SiliconFlow',
      'builtin-baidu-ocr': 'Baidu OCR (accurate)',
      'builtin-openai-vl': 'OpenAI-compatible (vision)'
    };
    const ocrProviders = (stored.ocr && stored.ocr.providers) || [];
    for (const p of ocrProviders) {
      if (p && OLD_OCR_NAMES[p.id] && p.name === OLD_OCR_NAMES[p.id]) {
        p.name = NEW_OCR_NAMES[p.id];
        migrated = true;
      }
    }
  }

  /* v12 → v13：目标语言从「存名字」改成「存代码 + 一份可编辑的显示名表」。

     旧：settings.targetLang = "简体中文"（名字既是身份又是显示名）
     新：settings.targetLang = "ZH-HANS"（身份）
         settings.targetNames = { "ZH-HANS": "简体中文", ... }（显示名，{{target}} 取它）

     为什么要分：名字是**给人看的**，界面切英文它该跟着变；而 {{target}} 又确实是
     "用户当前选的那个名字"。存名字的话这两件事打架 —— 切了界面语言，模型收到的
     提示词还是中文（kniph 2026-11-13 报的）。

     判据：老存档里的 targetLang 一律用 targetCodeOf 归一成代码；
     原来那个名字留住填进 targetNames（用户看到的一直是它，突然换掉会莫名其妙）。 */
  if (from < 13) {
    const oldLang = String(settings.targetLang || "");
    const code = targetCodeOf(oldLang, "ZH-HANS");
    if (oldLang && oldLang !== code) {
      settings.targetLang = code;
      migrated = true;
    }
    if (!settings.targetNames || typeof settings.targetNames !== "object") {
      settings.targetNames = {};
    }
    /* 只有**老值本身是个名字**时才把它留住。
       老值已经是代码（新装的用户，默认就是 ZH-HANS）→ 不写，让 UI 用内置名。
       之前漏了这个判断，结果 targetNames["ZH-HANS"] = "ZH-HANS"，
       下拉里 ZH-HANS 那一项显示成代码（kniph 2026-11-13 抓到）。 */
    if (oldLang && oldLang !== code && !settings.targetNames[code]) {
      settings.targetNames[code] = oldLang;
      migrated = true;
    }
  }

  /* v13 → v14：内置对话模板的提示词统一换成 system + user 两段式。
     只替换逐字仍等于旧默认模板的条目；用户改过模板（模型、地址、提示词等）的不碰。 */
  if (from < 14) {
    const OLD_PROMPT =
      '仅输出{{target}}译文：\\n\\"\\"\\"\\n{{text}}\\n\\"\\"\\"\\n输出示例：\\nThe translated text itself';
    const OLD_REQUESTS = {
      'builtin-bilibili': `# bilibili Index-Translate —— 官方免费公共接口，不用 Key
# 模型：Index-Translate-2B / 9B / 35B-A3B（默认 35B，质量最好也最慢）
# 风控要求 UA 和 Origin 两个头都对 —— **直接写在这儿**，不依赖任何浏览器 API，
# 所以 Chromium 和 Firefox 上都能过（kniph 2026-11-15 在火狐实测报的）。
POST https://index-translate.bilibili.com/v1/chat/completions
Content-Type: application/json
User-Agent: Index-Translate-Client/1.0 SnapCut/1.0
Origin: https://www.bilibili.com

{"model": "Index-Translate-35B-A3B",
 "messages": [{"role": "user",
   "content": "请将以下文本翻译为{{target}}，直接输出翻译结果，不要进行任何解释。\\n\\n{{text}}"}],
 "stream": true}`,
      'builtin-openai': `# OpenAI 兼容接口 —— 中转站 / 自建 gateway 大多都是这个格式
# 提示词里的 \\n 是 JSON 的换行、\\" 是 JSON 的双引号，渲染后会变成真正的换行和三引号
curl https://api.openai.com/v1/chat/completions \\
  -H "Content-Type: application/json" \\
  -H "Authorization: Bearer {{apiKey}}" \\
  -d '{
  "model": "gpt-4o-mini",
  "messages": [
    {"role": "user", "content": "${OLD_PROMPT}"}
  ],
  "temperature": 0.3,
  "stream": true
}'`,
      'builtin-deepseek': `curl https://api.deepseek.com/chat/completions \\
  -H "Content-Type: application/json" \\
  -H "Authorization: Bearer {{apiKey}}" \\
  -d '{
  "model": "deepseek-chat",
  "messages": [
    {"role": "user", "content": "${OLD_PROMPT}"}
  ],
  "stream": true
}'`,
      'builtin-ling': `curl https://api.ant-ling.com/v1/chat/completions \\
  -H "Content-Type: application/json" \\
  -H "Authorization: Bearer {{apiKey}}" \\
  -d '{
  "model": "Ling-3.1-flash",
  "messages": [
    {"role": "user", "content": "${OLD_PROMPT}"}
  ],
  "stream": true,
  "reasoning_effort": "none"
}'`,
      'builtin-ollama': `curl http://127.0.0.1:11434/api/chat \\
  -H "Content-Type: application/json" \\
  -d '{
  "model": "qwen2.5:7b",
  "stream": true,
  "messages": [
    {"role": "user", "content": "${OLD_PROMPT}"}
  ]
}'`,
      'builtin-rawhttp': `POST https://api.anthropic.com/v1/messages
x-api-key: {{apiKey}}
anthropic-version: 2023-06-01
content-type: application/json

{
  "model": "claude-3-5-haiku-latest",
  "max_tokens": 2048,
  "system": "You are a translation engine. Output only the translation, no explanation.",
  "messages": [{"role": "user", "content": "${OLD_PROMPT}"}],
  "stream": true
}`
    };
    for (const c of configs) {
      const old = c && OLD_REQUESTS[c.id];
      if (!old || c.request !== old) continue;
      const fresh = DEFAULT_CONFIGS.find((d) => d.id === c.id);
      if (!fresh) continue;
      c.request = fresh.request;
      migrated = true;
    }
  }

  /* 已经删掉的按钮预设会在老存档里留一个不存在的 id（1.1.0 去掉了「笔尖」）。
     这里顺手写正成默认那个 —— content.js 和设置页各自也兜着底（认不出的 id 回退
     到第一个预设），但存档里挂着一个不存在的值终究是个坑，能写正就写正。 */
  if (!TRIGGER_STYLE_IDS.includes(settings.triggerStyle)) {
    settings.triggerStyle = DEFAULT_TRIGGER_STYLE;
    migrated = true;
  }

  const prevPanelWidth = settings.panelWidth;
  normalizePanelWidth(settings);
  if (settings.panelWidth !== prevPanelWidth) {
    migrated = true;
  }
  /* 早期存档没有 imageSlotConfigs：补成空数组后落盘一次，避免页面状态与原始存档键集不一致，
     导致每次保存都被误判成 settings 变化。 */
  const rawSettings = stored.settings && typeof stored.settings === 'object' ? stored.settings : null;
  if (!rawSettings || !Object.prototype.hasOwnProperty.call(rawSettings, 'imageSlotConfigs')) {
    migrated = true;
  }

  const state = {
    version: STORAGE_VERSION,
    configs,
    activeConfigId: configs.some((c) => c.id === stored.activeConfigId)
      ? stored.activeConfigId
      : configs[0].id,
    // vars 里混进 null / 非对象（存档被手改、导入文件损坏）时 v.name 会抛 TypeError ——
    // 其他字段都有白名单构造兜着，就这条裸 map，一炸整个 loadState reject、页面收不到任何回复
    vars: normalizeVars(stored.vars, DEFAULT_VARS),
    history,
    settings,
    // OCR 是后加的一整块。这里每次都过一遍 normalizeOcrState，内置供应商会被补齐，
    // 所以**新增**字段 / 新增内置供应商不用写迁移。
    // 但改的是**已有内置供应商的默认值**（v4→v5 把硅基流动换成 DeepSeek-OCR）就得写 ——
    // 老存档里那个字段已经存了旧值，合并救不了，只能显式归位。
    ocr: normalizeOcrState(stored.ocr)
  };

  return { state, migrated, fresh: false };
}

export async function loadState(options = {}) {
  let stored = null;
  try {
    const raw = await chrome.storage.local.get('state');
    stored = raw && raw.state;
  } catch {
    stored = null;
  }
  // 读边界：存储里的密文 history 先解成内存明文（解不开的信封原样保留），
  // 之后 normalize / baseline / 调用方拿到的都是明文态。
  stored = await decodeStoredState(stored);

  const normalized = normalizeStoredState(stored);
  const rememberBaseline = (value) => {
    if (!options.skipBaseline) stateBaselines.set(value, clone(value));
    return value;
  };
  if (normalized.fresh) {
    try {
      const saved = await commitStateOperation({ type: 'init', state: normalized.state }, options);
      return rememberBaseline(saved);
    } catch {
      /* 存储不可用（隐私模式/配额满/模拟失败）时给一份可用的默认状态，别让页面白屏。 */
      return rememberBaseline(normalized.state);
    }
  }
  if (normalized.migrated) {
    try {
      const saved = await commitStateOperation({ type: 'normalize' }, options);
      return rememberBaseline(saved);
    } catch {
      /* 存不下也无所谓，下次再迁；别返回未落盘的临时历史 ID。 */
      return rememberBaseline(normalizeStoredState(stored, false).state);
    }
  }

  return rememberBaseline(normalized.state);
}

export function saveState(state, options = {}) {
  const run = stateSaveQueue.then(() => saveStateNow(state, options));
  stateSaveQueue = run.catch(() => {});
  return run;
}

async function saveStateNow(state, options) {
  const baseline = stateBaselines.get(state);
  if (!baseline || options.replace) {
    const saved = await commitStateOperation({ type: 'replace', state });
    syncStateValue(state, saved);
    // baseline 只读，不参与修改，state 与 saved 两个键可共享同一份快照，少一次全量 clone。
    const snapshot = clone(saved);
    stateBaselines.set(state, snapshot);
    stateBaselines.set(saved, snapshot);
    return saved;
  }

  const base = clone(baseline);
  const requested = clone(state);
  const patch = diffState(base, requested);
  if (!patch) return state;
  const saved = await commitStateOperation({
    type: 'patch', patch, configBaseline: configPatchBaseline(base, patch)
  });
  const pending = diffState(requested, state);
  syncStateValue(state, pending ? applyStatePatch(saved, pending, configPatchBaseline(requested, pending)) : saved);
  const snapshot = clone(saved);
  stateBaselines.set(state, snapshot);
  stateBaselines.set(saved, snapshot);
  return saved;
}

export function getConfig(state, id) {
  return state.configs.find((c) => c.id === id) || state.configs[0] || null;
}

/**
 * 把 arr[from] 挪到位置 to，返回新数组（不改原数组）。
 *
 * `to` 是**移除之后**的坐标。上下移和拖动算出来的都是这个口径 ——
 * 换成「移除之前」的坐标，往下挪时就会差一位（经典 off-by-one）。
 * 下标会被夹进 `[0, n-1]`；算下来还在原位就把原数组原样返回，
 * 调用方用 `next === arr` 就能判断「没动，不用重渲染」。
 */
export function moveItem(arr, from, to) {
  const list = Array.isArray(arr) ? arr : [];
  const n = list.length;
  if (n < 2) return list;
  const a = Math.min(Math.max(Number(from) || 0, 0), n - 1);
  const b = Math.min(Math.max(Number(to) || 0, 0), n - 1);
  if (a === b) return list;
  const out = list.slice();
  const [item] = out.splice(a, 1);
  out.splice(b, 0, item);
  return out;
}

/**
 * **过滤视图**里的「挪一位」，落到完整数组上（返回新数组，不改原数组）。
 *
 * 「图片配置」是 `state.configs` 的过滤视图，排序只能去动 `state.configs` 本身 ——
 * 另存一份顺序就是第二个真相源。副作用是「配置」栏的先后跟着变，同一份数据，预期内的。
 *
 * `all` 完整数组；`visibleIds` 屏幕上看得见的那些（顺序和屏幕一致）；
 * `from` / `to` 都是**过滤视图里的下标**，`to` 按 `moveItem` 的口径（「移除之后」的坐标）。
 *
 * 落点：插在「挪完之后占住 `to` 那个位子的可见项」前面；挪到末尾时插最后一条可见项的后面。
 * **看不见的那些一条都不动**。
 */
export function moveVisibleItem(all, visibleIds, from, to) {
  const list = Array.isArray(all) ? all : [];
  const ids = list.map((c) => c && c.id);
  const vis = (Array.isArray(visibleIds) ? visibleIds : []).filter((id) => ids.includes(id));
  const n = vis.length;
  if (n < 2) return list;

  const a = Math.min(Math.max(Number(from) || 0, 0), n - 1);
  const b = Math.min(Math.max(Number(to) || 0, 0), n - 1);
  if (a === b) return list;   // 原地没动

  const moving = list[ids.indexOf(vis[a])];
  const rest = vis.slice();
  rest.splice(a, 1);
  // 移完之后 b 这个位子上坐着谁；b 越过末尾就是「插到最后一条后面」
  const tail = b >= rest.length;
  const anchorId = rest[Math.min(b, rest.length - 1)];

  const out = list.filter((c) => c !== moving);
  const at = out.findIndex((c) => c && c.id === anchorId);
  if (at < 0) return list;
  out.splice(tail ? at + 1 : at, 0, moving);
  return out;
}

/**
 * 拖动落点 → 目标下标（喂给 `moveItem` 的那个 `to`）。
 *
 * `ids` 是当前列表里的 id，顺序和屏幕上一致；`dragId` 是正在拖的那条；
 * `overId` 是指针压住的那条；`after` 表示压在它下半区（要插到它后面）。
 *
 * 被拖走的那一行在计算时已经从名单里剔掉了，所以「往下拖」和「往上拖」
 * 差一位 —— 就是这里补的。id 认不出来时返回 -1，调用方直接放弃。
 */
export function dropIndex(ids, dragId, overId, after) {
  const list = Array.isArray(ids) ? ids : [];
  const from = list.indexOf(dragId);
  const over = list.indexOf(overId);
  if (from < 0 || over < 0) return -1;
  let to = over + (after ? 1 : 0);
  if (to > from) to -= 1;
  return to;
}

/** 变量表 → 对象（同时把用户误加的 {{ }} 剥掉，省得填重复） */
export function varsToObject(vars, extra = {}) {
  const out = {};
  for (const v of vars || []) {
    if (!v || !v.name) continue;
    const key = String(v.name).replace(/^\{\{\s*|\s*\}\}$/g, '').trim();
    if (key) out[key] = v.value ?? '';
  }
  return { ...out, ...extra };
}

/* 变量名上的两个约定（`model` 填多行 = 换 model 重试；名字含 key = 密钥）都在
   lib/template.js 那一节里 —— engine 也要用，而 store 不能反向被 engine 依赖。 */

export function buildVars(state, text, context = {}, targetOverride = '') {
  const today = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  /* targetLang 是**代码**（ZH-HANS），target 是**显示名**（简体中文 / Simplified Chinese）。
     名字在 settings.targetNames[code] 里 —— 切界面语言会重置，用户也能手改。
     targetOverride = 本次请求自动切换后的目标语言（源语言撞目标时改用第二语言）。 */
  const baseTargetCode = targetCodeOf(state.settings.targetLang, 'ZH-HANS');
  const targetLanguageCode = targetOverride
    ? targetCodeOf(targetOverride, baseTargetCode)
    : baseTargetCode;
  const settingsNames = (state.settings && state.settings.targetNames) || {};
  /* 兜底顺序：用户改过的名字 → 内置中文名 → 代码本身。
     targetNames 空着是常态（新装 / 迁移后没切过语言），不能直接拿代码当名字喂模型。 */
  const targetDisplayName = settingsNames[targetLanguageCode]
    || builtinTargetName(targetLanguageCode)
    || targetLanguageCode;
  const image = context.image || '';
  // 大图 base64 只拆一次 data URL，避免 stripDataUrl 反复复制整段字符串。
  const imageBase64 = image ? stripDataUrl(image) : '';
  return varsToObject(state.vars, {
    text,
    selection: text,
    // 截图翻译「直传」模式：图片以 data URL 塞进请求模板，普通翻译时是空串
    image,
    // 同一个东西的「整段 content」版本：有图时是 `,{"type":"image_url",…}`，没图时是空串。
    // 让一段模板既能翻文字、又能翻图（图片那一段可选地出现）。
    imagePart: imageContentPart(image),
    imageBase64,
    // base64 里的 + 不转 %2B 会被服务端当空格（百度 OCR 的 image 参数要这种）
    imageUrlEncoded: imageBase64 ? encodeURIComponent(imageBase64) : '',
    target: targetDisplayName,          // 给人看的 / 给模型看的那个名字
    // 同一个意思的「接口写法」：聊天模型看得懂「简体中文」，DeepL 只认 ZH-HANS。
    // 映射表在 lib/template.js 的 TARGET_LANG_CODES，Bing 适配器也吃那一张。
    targetCode: targetLanguageCode,     // 接口要的代码
    targetLang: targetLanguageCode,     // 老模板里写 {{targetLang}} 的，给代码（同 targetCode）
    url: context.url || '',
    title: context.title || '',
    date: `${today.getFullYear()}-${pad(today.getMonth() + 1)}-${pad(today.getDate())}`
  });
}

/**
 * 导出为可读 JSON。
 *
 * 导的是**整份存档**（配置 + 顺序 + 变量 + 设置 + OCR），里面有明文 API Key —— 分享前先清掉。
 *
 * 关于历史静态加密（settings.historyEncryption）：
 *   · 导出的是**内存明文态**（loadState 已在存储边界解密），且本函数本来就不带 history，
 *     所以无论加密开关是否开启，导出文件都保持可读、不受静态加密保护；
 *   · 加密只保护 chrome.storage.local 里的静态 history，不保护导出文件 —— 文档/UI 需讲明。
 *
 * 三个元字段必须写在 `...state` **后面**：`version` 是**文件格式**版本，不是 `STORAGE_VERSION`。
 * 顺序反过来，导进来的 `exportedAt` 会顶掉这次新写的那个时间 —— 踩过一次。
 */
export function exportState(state) {
  // history（翻译记录）是个人对话内容，不属于「配置」—— 两个导出口径都不带它。
  // 即便开启了静态加密，这里拿到的也是 loadState 解密后的明文，且不会写进导出文件。
  const { history, ...configOnly } = state || {};
  return JSON.stringify(
    {
      ...configOnly,
      kind: 'request-translate',
      version: EXPORT_FORMAT_VERSION,
      exportedAt: new Date().toISOString()
    },
    null,
    2
  );
}

export function importState(jsonText) {
  let data;
  try {
    data = JSON.parse(jsonText);
  } catch {
    // 别把引擎那句英文原文抛给用户（"Expected property name or '}' at position 2 …"）
    throw new Error('这不是一段合法的 JSON —— 文件可能坏了，或者选错了文件');
  }
  if (!data || typeof data !== 'object') throw new Error('不是合法的配置 JSON');
  // kind 是导出时写的标记。老版本（1.0.0 起就带这个字段）和手写的文件都可能没有，
  // 所以只在「有、但不是我们的」时候拦一下 —— 拿别的软件的 JSON 进来只会更乱。
  if (data.kind && data.kind !== 'request-translate') {
    throw new Error('这不是 RequestTranslate 导出的配置文件 (kind = ' + data.kind + ')');
  }
  if (!Array.isArray(data.configs) || data.configs.length === 0) throw new Error('JSON 里没有 configs 数组');

  const seenImportIds = new Set();
  const configs = data.configs.map((raw) => {
    const c = normalizeConfig(raw);
    if (seenImportIds.has(c.id)) {
      let n = 1;
      const base = String(c.id || 'cfg');
      while (seenImportIds.has(c.id)) c.id = `${base}-${n++}`;
    }
    seenImportIds.add(c.id);
    return c;
  });
  const vars = normalizeVars(data.vars, []);

  // 老导出文件里可能带着已经删掉的设置项（例：临时直连的 directAdapter），
  // spread 合并会把它一起带进来 —— 显式抹掉。
  const settings = { ...DEFAULT_SETTINGS, ...(isPlainObject(data.settings) ? data.settings : {}) };
  delete settings.directAdapter;
  settings.hiddenHints = normalizeHiddenHints(settings);
  if (!settings.targetNames || typeof settings.targetNames !== 'object') settings.targetNames = {};
  // 旧导出里的 targetLang 可能还是中文名：导入时补跑 v13 语言代码迁移，别让下拉回显失配。
  {
    const oldLang = String(settings.targetLang || '');
    const code = targetCodeOf(oldLang, 'ZH-HANS');
    if (oldLang && oldLang !== code) {
      settings.targetLang = code;
      if (!settings.targetNames[code]) settings.targetNames[code] = oldLang;
    }
  }
  normalizeSlots(settings, configs);
  normalizeHistoryMax(settings);
  normalizeHistoryDays(settings);
  normalizeMaxChars(settings);
  normalizeTextFilter(settings);
  normalizeSecondLang(settings);
  normalizePanelWidth(settings);
  normalizePanelHeights(settings);
  normalizeThemeAndCss(settings);

  return {
    version: STORAGE_VERSION,
    configs,
    vars,
    settings,
    ocr: normalizeOcrState(data.ocr),
    // 导出时间给导入的确认框用（告诉用户「这份是什么时候导的」）
    exportedAt: typeof data.exportedAt === 'string' ? data.exportedAt : ''
  };
}

/* ------------------------------------------------------------------ */
/* 历史静态加密：对外接口（供 options UI 开关 / 状态提示使用）。          */
/*                                                                     */
/* UI 接入方式（后续 options 开关由 UI 代理实现）：                       */
/*   1. 开关就是普通设置项 state.settings.historyEncryption（默认 false），*/
/*      改完走既有 saveState(state) 即可：落盘边界自动加密/解密/迁移，      */
/*      无需 UI 直接调加密函数。                                          */
/*   2. 开启前可 await getOrCreateHistoryKey() 预检密钥/IndexedDB 是否可用，*/
/*      失败时用 opt_hist_encrypt_failed 提示，且不要把开关留在「已开启」。*/
/*   3. 读取/展示历史时，内存态一般是明文；若某条是 isEncryptedHistoryEntry */
/*      为真的信封（密钥丢失/损坏的锁定项），UI 应跳过或显示「无法解密」，  */
/*      不要把信封当普通记录渲染。                                        */
/*   4. getHistoryEncryptionStatus() 给最近一次降级/失败原因（lastError）。 */
/* ------------------------------------------------------------------ */

/** 历史加密运行状态：{ available, cryptoAvailable, storageAvailable, keyReady, lastError }。 */
export function getHistoryEncryptionStatus() {
  return getHistoryVault().getStatus();
}

export {
  isEncryptedHistoryEntry,
  getOrCreateHistoryKey,
  encryptHistoryEntry,
  decryptHistoryEntry,
  HISTORY_ENVELOPE_MARKER,
  HISTORY_ENVELOPE_VERSION
};

/**
 * 测试注入点：替换 store 内部使用的 vault（传 null 恢复默认单例）。
 * 生产代码不要调用；测试用它注入 Node WebCrypto + 内存 keyStore。
 */
export function __setHistoryVaultForTest(vault) {
  setHistoryVaultForTest(vault);
}
