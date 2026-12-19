# 隐私政策 / Privacy Policy

最后更新 / Last updated: 2026-12-19

## 中文

RequestTranslate 是一款划词翻译浏览器扩展。**开发者不收集、不存储、不上传任何用户数据到开发者自己的服务器。**

### 本扩展如何处理数据

- **翻译请求**：你选中的文字（以及截图翻译时剪切板里的图片）会被发送到**你当前选中的那条配置指向的接口** —— 要么是你自己填写的地址（自己的模型网关、任何 OpenAI 兼容服务），要么是下面说明的内置 Bing / bilibili 免费通道（默认选中的是 Bing）。这些请求由扩展直接发往目标地址，**开发者无法看到它们，也不经过任何中间服务器**。

- **内置 bilibili Index-Translate 通道**：扩展内置一条 B 站官方的免费翻译配置（`index-translate.bilibili.com`），不用填 Key。**只有当你在面板顶栏或设置里选中它时**，你选中的文字才会发送到 bilibili 的服务器并受其隐私政策约束；截图翻译时如果勾了「禁用外置 OCR」，**整张图片**也会发给它。**默认选中的是 Bing 通道**，不换就不走 bilibili。不想用可以删掉这条配置，或永远不选它。

- **关于请求头**：bilibili 通道需要特定的 `User-Agent` 和 `Origin` 才能通过其风控。**这两个头直接写在 bilibili 那条配置的请求模板里**（打开配置就能看到），所以 Chromium 和 Firefox 上行为一致，不依赖任何浏览器专有 API。扩展另外带一条 `declarativeNetRequest` 规则（`lib/ua-rules.json`，**只针对 `index-translate.bilibili.com`**）作为兜底，不影响发往其他任何站点的请求。
- **请求模板变量**：配置模板里可以使用 `{{url}}` 和 `{{title}}`，对应当前页面的地址和标题。它们只在模板里被你写出来时才会随请求发送；模板里不用就不发。`{{url}}` 可能包含当前页面的查询参数（其中的令牌也会随模板发往目标接口），使用前请确认模板指向可信地址。
- **OCR（截图识别）**：配置了 OCR 供应商时，剪切板里的截图会发送到你配置的 OCR 接口。勾选「禁用外置 OCR」时，图片直接进入你自己配置的翻译请求。
- **朗读语音**：默认使用免费在线语音（FreeTTS），你主动点击朗读或试听时，译文会发送到 `freetts.org` 并取回音频；可以在设置里改用 Edge 浏览器内置朗读、系统语音（不联网）或自定义 TTS（请求发往你自己填写的接口与 API Key）。在线朗读请求由扩展直接发往对应服务并受其隐私政策约束；不点击朗读或试听就不会发送。
- **导出与加密**：导出配置时可选用口令加密（AES-GCM + PBKDF2），口令不会保存，忘记口令无法恢复；普通导出与加密导出都把配置文件交给你自行保管，请不要把含密钥的文件发给他人。
- **本地存储**：配置、API Key、设置都保存在浏览器本地的 `chrome.storage.local`，不同步到任何账号。注意 API Key 是**明文**保存的——不要把导出的配置文件发给别人。
- **翻译记录**：最近几次翻译的**原文和译文**（默认保留 10 条、上限 200 条，可在设置里改成 0 条即完全不记录；单条原文截断 2000 字、译文截断 5000 字，不按时间自动过期）同样只存在本地的 `chrome.storage.local`，**不会**写进导出的配置文件，也不上传到任何地方。它在设置页「翻译记录」里可见、可一键清空。
- **诊断与测试展示**：设置页的请求测试与面板「请求详情」展示的是**打码后的**请求/响应片段（密钥会显示为隐藏标记）；截图/OCR 原始数据仅在当前会话内存中短暂保留，端口断开或下一次请求时释放。
- **权限用途**：`storage` 保存配置与历史；`activeTab` / `scripting` 用于在用户触发时向当前页注入面板与读取选区；`<all_urls>` / `clipboardRead` 用于页面划词与读取剪切板截图；`offscreen` 用于后台读取剪贴板图片，以及播放用户主动选择的在线朗读音频；`contextMenus` 提供右键翻译入口；`declarativeNetRequest` 仅用于内置 bilibili 通道的请求头兜底。Firefox 清单的 `data_collection_permissions.websiteContent` 与这一行为对应：仅在用户触发翻译时读取所选网页内容并发送到用户选中的接口，不向开发者收集。
- **不碰代理设置**：扩展不读取、也不修改浏览器的代理设置（权限列表里没有 `proxy`）。请求怎么走完全由你的系统和代理软件决定。
- **界面语言包完全从仓库下载**：设置页可以换界面语言，语言包（纯文案 JSON、无可执行代码）
  **不在安装包里**，**选中某门语言时**才从本仓库（`raw.githubusercontent.com` / `cdn.jsdelivr.net`）
  下载一次并缓存在本地；下载不发送任何用户数据。
  **点开（或用键盘聚焦）语言下拉框时**会核对一次仓库里有没有更新；只打开设置页、
  不碰这个下拉框不会联网。要拿最新文案，重新选一次语言即可。
- **自定义面板 CSS 可能外连**：设置里的「自定义面板样式」是给你自己写 CSS 的，
  如果那里面写了 `@import` 或 `url(...)`，浏览器会去取对应地址 —— 那是你写的，扩展不代劳也不改写。
- **关于「零构建」**：运行时零依赖（扩展直接加载解压文件夹即可跑）；打包脚本可选调用 esbuild 压缩体积，
  压缩不影响功能，也不引入任何运行时依赖。

### 不做的事

- 不包含任何分析、统计、遥测代码
- 不包含远程加载的**代码**（运行时零依赖；打包脚本可选调用 esbuild 压缩体积，那只影响包的大小、不引入运行时依赖）
- 不出售、不共享、不转移任何数据给第三方
- 不上报使用情况、不埋点

### 联系方式

GitHub Issues: <https://github.com/KniphH/RequestTranslate/issues>

---

## English

RequestTranslate is a selection-translation browser extension. **The developer does not collect, store, or transmit any user data to any developer-owned server.**

### How this extension handles data

- **Translation requests**: The text you select (and, for screenshot translation, the image in your clipboard) is sent to **the endpoint of whichever config you have selected** — either an address you filled in yourself (your own model gateway, any OpenAI-compatible service), or the built-in Bing / bilibili free channels described below (Bing is selected by default). Requests go directly from the extension to that address; the developer never sees them and no intermediary server is involved.

- **Built-in bilibili Index-Translate channel**: The extension ships one free translation config that
  uses bilibili's public endpoint (`index-translate.bilibili.com`); it needs no API key. It is only
  used if you select it in the panel header or in settings. When it is selected, the text you asked
  to translate is sent to bilibili's servers and is subject to their privacy policy.
  **With "disable external OCR" enabled, the entire screenshot is also sent to it.**
  **The default selection is the Bing channel** — bilibili is never used unless you switch to it.

- **About request headers**: The bilibili channel only passes its abuse checks with a specific
  `User-Agent` and `Origin`. **Both are written directly into that config's request template** (open
  the config and you will see them), so behaviour is identical on Chromium and Firefox and does not
  depend on any browser-specific API. The extension also ships one `declarativeNetRequest` rule
  (`lib/ua-rules.json`, **for `index-translate.bilibili.com` only**) as a fallback; it does not
  affect requests to any other site.
- **Template variables**: Request templates may reference `{{url}}` and `{{title}}` (the current page's URL and title). They are only included in a request if your template references them. Note that `{{url}}` may contain the page's query parameters (including tokens), which will be sent to the configured endpoint along with the request — make sure the template points to a trusted address.
- **OCR**: If you configure an OCR provider, screenshots are sent to that provider's endpoint. With "disable external OCR" enabled, the image goes directly into your own configured translation request.
- **Read-aloud voice**: Reading aloud uses free online TTS (FreeTTS) by default; when you click read-aloud or preview, the translated text is sent to `freetts.org` to fetch audio. You can switch to Edge browser built-in voices, system voices (offline), or a custom TTS endpoint that you configure with your own API key. Online TTS requests go directly from the extension to the selected service and are subject to its privacy policy; nothing is sent unless you click read-aloud or preview.
- **Export and encryption**: Exports can optionally be encrypted with a passphrase (AES-GCM + PBKDF2). The passphrase is not stored and cannot be recovered if forgotten; both plain and encrypted exports are files for you to keep, so do not share files containing secrets.
- **Local storage**: Configuration, API keys and settings are stored locally in the browser's `chrome.storage.local` and never synced to any account. Note that API keys are stored **in plain text** — do not share exported configuration files.
- **Translation history**: The source and translated text of your most recent translations (10 entries by default, 200 max; set it to 0 to keep none; each entry truncates source to 2000 and translation to 5000 characters, and entries do not expire by time) is also stored only in the local `chrome.storage.local`. It is **not** written into exported configuration files and is never uploaded anywhere. It can be viewed and cleared on the settings page.
- **Diagnostics and tests**: Request tests in settings and the panel's request details show **masked** request/response excerpts (secrets appear as hidden markers). Raw screenshot/OCR data is kept in session memory only briefly and is released on port disconnect or the next request.
- **Permissions**: `storage` keeps configs and history; `activeTab` / `scripting` inject the panel and read the selection when you trigger it; `<all_urls>` / `clipboardRead` support selection translation and reading clipboard screenshots; `offscreen` reads clipboard images and plays online read-aloud audio that you explicitly select in the background; `contextMenus` provides the right-click entry; `declarativeNetRequest` only supplies the header fallback for the built-in bilibili channel. Firefox's `data_collection_permissions.websiteContent` corresponds to this behaviour: selected page content is read only when you trigger translation and is sent to the endpoint you chose, not collected by the developer.
- **No proxy access**: The extension never reads or changes your browser's proxy settings (it does not request the `proxy` permission). How requests are routed is entirely up to your system and your proxy client.
- **UI language packs are downloaded in full**: The settings page lets you switch interface language. The packs (plain key-value JSON, no executable code) are **not bundled**; picking a language downloads one from this repository (`raw.githubusercontent.com` / `cdn.jsdelivr.net`) and caches it locally. Nothing is sent out. **Opening (or focusing) the language dropdown in settings** checks the repository once for an update; simply opening the settings page without touching that dropdown fetches nothing. To pick up newer wording, select the language again.
- **Custom panel CSS may load remote resources**: the "custom panel styles" setting exists so you can write your own CSS. If you put an `@import` or `url(...)` in it, your browser will fetch that address — it is your CSS, the extension neither adds nor rewrites it.
- **About "zero build"**: Zero runtime dependencies (load the unpacked folder and it runs). The packaging script may optionally invoke esbuild to shrink the bundle; that changes neither functionality nor runtime dependencies.

### What this extension does not do

- No analytics, statistics or telemetry code
- No remotely hosted code (zero runtime dependencies; the packaging script may optionally call esbuild to shrink the bundle — that only affects package size and adds no runtime dependency)
- No selling, sharing or transferring of data to third parties
- No usage reporting

### Contact

GitHub Issues: <https://github.com/KniphH/RequestTranslate/issues>
