<div align="center">

<img src="icons/logo.svg" width="96" alt="RequestTranslate 图标">

# RequestTranslate

划词翻译，配置是一段你自己的 HTTP 请求。

**简体中文** | [English](README.en.md)

[![Microsoft Edge](https://img.shields.io/badge/dynamic/json?label=Microsoft%20Edge&query=%24.version&url=https%3A%2F%2Fmicrosoftedge.microsoft.com%2Faddons%2Fgetproductdetailsbycrxid%2Fkbkgflnmkghalnfhgdjefbalgbljlpod&style=for-the-badge&logo=microsoftedge&logoColor=white&color=0078D7)](https://microsoftedge.microsoft.com/addons/detail/kbkgflnmkghalnfhgdjefbalgbljlpod)
[![Firefox Add-ons](https://img.shields.io/amo/v/requesttranslate?style=for-the-badge&logo=firefoxbrowser&logoColor=white)](https://addons.mozilla.org/firefox/addon/requesttranslate/)

</div>

![RequestTranslate 概览](docs/shots/00-overview.png)

RequestTranslate 是一个浏览器扩展：在网页上选中文字，点击旁边出现的按钮，扩展就按你写好的请求把原文发出去，再把译文流式显示在面板里。请求直接发往目标接口，不经过任何第三方中转。

它适合想接自己的模型网关、OpenAI 兼容接口或免费翻译通道，又不想被固定表单限制的场景。一条配置就是一整段 `curl` 命令或原始 HTTP 报文，除了 `{{占位符}}` 之外，内容不会被改写。OCR、划词翻译和截图翻译共用同一套配置方式。

## 功能

- **划词翻译**：选中文字后按钮自动出现，点击即可流式查看译文；支持快捷键（默认 `Alt+T`）、右键菜单和 iframe 内划词。
- **请求即配置**：直接粘贴 `curl`、原始 HTTP 报文或请求体，按 `{{占位符}}` 替换原文与上下文，响应路径可自动识别或手动填写。
- **后备与重试**：一条配置可以挂多条后备请求，主请求失败时按顺序尝试；模型变量填多行时逐个尝试，哪个先返回译文就用哪个。
- **多配置对比**：面板可同时显示最多 4 条配置的结果，每槽独立展开详情、复制、重试和朗读，并保留首字耗时、总耗时、模型思考时间与命中的提取路径等诊断信息。
- **截图与图片翻译**：支持框选截图翻译、翻译剪切板里的截图，以及弹窗上传图片；OCR 同样是可编辑的请求模板，也可以禁用外置 OCR，直接通过图片请求模板把图片交给多模态模型。
- **弹窗**：在工具栏弹窗中输入文本、上传图片或翻译剪切板图片，查看译文和请求详情。
- **翻译记录**：本地保存最近翻译记录，可搜索、重新翻译，支持设置保留条数和加密保存。
- **备份与恢复**：支持导出备份、带口令加密导出、导出分享版（自动清空密钥类变量并检查模板中的硬编码密钥）以及选择配置合并导入。
- **面板定制**：支持固定位置、显示原文、流式高度过渡、宽度 / 高度 / 字号 / 字间距 / 行距 / 粗体、深浅色主题和自定义面板 CSS；支持复制、重试、朗读译文。
- **界面语言**：内置简体中文，支持下载 English、日本語、繁體中文语言包。

## 演示与预览

选中文字后按钮贴在选区旁边，点击即可在面板中查看流式译文；结果区的「查看详细信息」会展示首字时间、耗时、分片和响应路径。

![划词到流式译文演示](docs/demo.gif)

![网页内翻译面板](docs/shots/02-panel.png)

![配置编辑页](docs/shots/03-config.png)

![变量管理页](docs/shots/04-vars.png)

## 安装

| 浏览器 | 商店 |
| --- | --- |
| Edge / Chrome | [Microsoft Edge 加载项](https://microsoftedge.microsoft.com/addons/detail/kbkgflnmkghalnfhgdjefbalgbljlpod) |
| Firefox | [Firefox Add-ons](https://addons.mozilla.org/firefox/addon/requesttranslate/) |

两个商店的版本功能一致。也可以手动安装 Releases 里的压缩包：

### Edge / Chrome

1. 打开 [Releases](https://github.com/KniphH/RequestTranslate/releases)，下载最新版本的 `request-translate-<版本>.zip` 并解压到一个固定文件夹。
2. 打开 `edge://extensions/` 或 `chrome://extensions/`，开启「开发人员模式」。
3. 点击「加载解压缩的扩展」，选中解压出来的文件夹。
4. 更新版本后，重新加载扩展并刷新已经打开的网页。

### Firefox

推荐直接安装 [Firefox Add-ons 正式版](https://addons.mozilla.org/firefox/addon/requesttranslate/)。

临时试用时：

1. 下载最新版本的 `request-translate-<版本>.xpi` 并解压。
2. 打开 `about:debugging#/runtime/this-firefox`，点击「临时载入附加组件…」，选择解压目录里的 `manifest.json`。
3. 仓库根目录的 `manifest.json` 是 Chromium 的 `service_worker` 写法，Firefox 不认，不要选它。
4. 临时载入的扩展在重启 Firefox 后失效，需要重新载入。

Releases 里的 `-SOURCE.zip` 是未压缩、未剥离注释的源码包，只用于对照排查问题。

系统要求：Chromium 110+（Edge / Chrome）或 Firefox 140+。

## 首次使用

### 开箱即用

默认选中的是 **Bing 翻译（免费 · 无需 Key）**。安装后在任意网页选中文字，旁边出现按钮，点击即可直接翻译。

### 使用自定义模型

1. 打开设置页 →「变量」页签，把 `apiKey` 的值填成你自己的 Key，把 `model` 填成模型名；使用多家服务时可以保存多个 Key。
2. 回到「配置」页签，选择内置示例（OpenAI-compatible / DeepSeek / DeepL / Ling / Ollama / Anthropic）或新建配置并修改。
3. 点击「发送」测试，确认请求能正常返回译文。
4. 如果同一个服务商有多个模型可用，可以把模型变量的值一行填一个，翻译时会按顺序尝试，哪个先成功用哪个。

### 翻译截图

- 先截图，然后右键选择「翻译剪切板中的截图」；或直接右键「框选截图翻译」拖选区域。
- 默认 OCR 是硅基流动的 **DeepSeek-OCR**（免费，填 Key 即可，识别出的文字再按当前配置翻译）。
- 另内置 **百度 OCR（高精度版）**，个人认证每月 1000 次免费。OCR 和翻译配置一样是一段可直接编辑的请求，任何能收图的接口都能写。
- 百度 OCR 请求体默认带 `language_type=auto_detect`。不指定语言时百度会按中英混合识别，日文假名容易被当成中文；识别日语可把 `auto_detect` 换成 `JAP`（韩语 `KOR`、德语 `GER`，其余见百度文档）。
- 点「原文」可以看到截图翻译的原始内容：走 OCR 时是识别出的文字，勾选「禁用外置 OCR」（图片直传）时就是那张截图本身。
- 识别或直传失败后点「↻」会重发刚才那张图，不会重新读取剪切板。

设置页里每一项设置旁边都有说明，这里不再逐条重复。

## 切换界面语言

扩展内置简体中文，其他语言包（English、日本語、繁體中文）不在安装包里，首次选择时从本仓库下载并缓存：

1. 打开扩展设置页，在「界面语言」分组中选择目标语言。
2. 首次选择需要联网下载语言包，下拉框下方会显示下载结果。
3. 下载完成后，设置页、面板和弹窗会切换为该语言；之后离线也可使用，重启后保留。

如果切换后发现仍有旧文案或个别中文，重新选择一次该语言即可拉取最新语言包。语言包只影响界面文案，不会改变发送到翻译接口的内容。

## 配置怎么写

请求模板支持 `curl` 命令和原始 HTTP 报文两种写法，例如：

```http
POST https://api.example.com/v1/chat/completions
Authorization: Bearer {{apiKey}}
Content-Type: application/json

{
"model": "{{model}}",
"stream": true,
"messages": [
  {
    "role": "system",
    "content": "你是翻译引擎，将用户发送的内容翻译成{{target}}。\n规则：只输出译文本身，不要任何解释、注释、前后缀、引号"
  },
  {
    "role": "user",
    "content": "{{text}}"
  }
]
}
```

也可以直接粘贴一段 `curl`：

```bash
curl https://api.ant-ling.com/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer {{apiKey}}" \
  -d '{
  {
  "model": "Ling-3.1-flash",
  "messages": [
    {
      "role": "system",
      "content": "你是翻译引擎，将用户发送的内容翻译成{{target}}。\n规则：只输出译文本身，不要任何解释、注释、前后缀、引号"
    },
    {
      "role": "user",
      "content": "{{text}}"
    }
  ],
  "stream": true,
  "reasoning_effort": "none"
}'
```

- 除 `{{占位符}}` 外，请求模板内容按原样发出。
- 引号和换行会按占位符所在的嵌套层级（JSON、shell）自动转义，选区带撇号或换行也不会破坏请求。
- 模板框上方提供占位符快捷按钮，点击即可插入到光标处。
- 响应提取路径留空时会自动尝试常见结构（OpenAI、Anthropic、Gemini、DeepL 等）；特殊结构可按 `data.translations[0].translatedText` 这样的路径手填。
- 配置可以建立多条并调整顺序，面板下拉和右键菜单都会按该顺序显示。
- 每条配置的「发送」按钮会运行与真实翻译相同的链路（主请求、后备请求、多模型重试），并列出状态、耗时、命中路径、提取结果和原始响应，方便排查。

### 内置占位符

| 占位符 | 含义 |
| --- | --- |
| `{{text}}` | 当前选中或待翻译的文本 |
| `{{selection}}` | 同 `{{text}}` |
| `{{target}}` | 设置中选择的目标语言显示名称 |
| `{{targetLang}}` | 同 `{{target}}` |
| `{{targetCode}}` | 映射后的接口语言代码，可在「语言代码表」中自定义 |
| `{{url}}` | 当前页面地址 |
| `{{title}}` | 当前页面标题 |
| `{{date}}` | 今天的日期（`YYYY-MM-DD`） |
| `{{image}}` | 图片直传模式下的图片 data URL；普通翻译时为空 |
| `{{imageBase64}}` | 不带 `data:` 前缀的裸 base64 |
| `{{imageUrlEncoded}}` | 再经过 URL 编码的 base64 |
| `{{imagePart}}` | 图片内容段（含前导逗号）；没有图片时为空 |

也可以创建任意自定义变量，在模板里用 `{{变量名}}` 引用。

### 内置配置

扩展自带一组可以直接修改的示例配置：

- **Bing 翻译**：默认配置，免费，无需 Key。
- **bilibili Index-Translate**：免费公共接口，无需 Key，支持文字和图片多模态翻译。
- **OpenAI-compatible**：适配任何 OpenAI 格式接口、中转站或自建网关。
- **DeepSeek**、**DeepL 官方 API**、**Ling / ant-ling**、**Ollama 本地**、**Anthropic（原始报文示例）**。
- **OCR**：SiliconFlow（默认 DeepSeek-OCR）、百度 OCR 高精度版、OpenAI 兼容视觉接口。

所有内置配置都只是起点，可以复制、修改或删除，也可以新建任意 HTTP 请求。

## 语言代码映射

`{{targetCode}}` 是设置页「目标语言」映射出的接口语言代码。内置映射采用 DeepL 的 language code；其他服务要求不同（如百度用 `zh`、Google 用 `zh-CN`）时，可以在配置里附加一张 `#@lang` 映射表：

```text
#@lang
# ZH-HANS = zh
# EN = en
# JA = jp
```

规则：

- 左边是键，写语言代码（`ZH-HANS`）或语言名（`简体中文`）都认，不区分大小写。
- 右边是该接口需要发送的值。
- `#@lang` 单独占一行，下面紧跟 `# 键 = 值`，遇到空行结束。
- 没有命中的语言会回落到内置默认值，不需要把整张表抄全。
- 整块内容都以 `#` 开头，不会发送到服务端，放在请求模板任意位置都可以。

内置语言代码（即 DeepL 代码）：

| 语言 | 代码 | 语言 | 代码 | 语言 | 代码 |
| --- | --- | --- | --- | --- | --- |
| 简体中文 | ZH-HANS | 繁體中文 | ZH-HANT | 英语 | EN |
| 日语 | JA | 韩语 | KO | 法语 | FR |
| 德语 | DE | 西班牙语 | ES | 俄语 | RU |
| 葡萄牙语 | PT | 意大利语 | IT | 阿拉伯语 | AR |
| 泰语 | TH | 越南语 | VI | 印尼语 | ID |
| 土耳其语 | TR | 荷兰语 | NL | 波兰语 | PL |
| 乌克兰语 | UK | 捷克语 | CS | 瑞典语 | SV |
| 挪威语 | NB | 丹麦语 | DA | 芬兰语 | FI |
| 希腊语 | EL | 匈牙利语 | HU | 罗马尼亚语 | RO |

> 挪威语使用 `NB` 而不是通用 ISO 代码 `NO`，因为 DeepL 只认 `NB`。
> 地区变体（`EN-US`、`EN-GB`、`PT-BR`、`PT-PT`）无法仅靠语言名区分，需要直接在目标语言中填写对应代码。

## 模型重试与后备请求

### 一个模型不稳定就多填几个

请求模板里用占位符引用模型名（例如 `"model": "{{model}}"`），然后在「变量」页签给这个变量一行填一个模型：

```text
Gemma-4-31B-IT
Qwen3-32B
deepseek-ai/DeepSeek-V3
```

变量名包含 `model` 即可（不区分大小写，`model`、`GEMINI_MODEL`、`Model` 都识别）。翻译时会从第一行开始尝试，报错、超时或返回为空时自动切到下一个模型，面板状态行会显示当前正在尝试的模型。只填一行时就是普通单模型请求。

### 一条接口整个不行就挂后备请求

在一条配置中可以添加多条后备请求，每条都是完整请求，拥有自己的模板、响应格式和提取路径：

- 主请求失败时，按从上到下的顺序尝试已勾选的后备请求，拿到译文即停止。
- 后备请求可以折叠编辑、调整顺序和删除，名称按位置自动生成（后备 1、后备 2…）。
- 每条请求前的勾选框控制是否启用；全部不勾选时只运行主请求。
- 状态行切换到后备时会显示其名称和当前模型，便于确认正在运行哪一条。
- 图片请求模板可以填在主请求或任意一条后备上；设置页「图片配置」会列出所有能翻译图片的配置。

## 常见问题

### 开着代理时 Bing 翻不出来

在代理软件中让 Bing / 微软翻译相关域名直连。使用支持自定义规则的客户端（如 mihomo / Clash 系）时，把以下规则放在 `GEOSITE,microsoft` 这类分组规则之前：

```text
DOMAIN-SUFFIX,bing.com,DIRECT
DOMAIN-SUFFIX,bing.net,DIRECT
DOMAIN-SUFFIX,bing.com.cn,DIRECT
DOMAIN-SUFFIX,bingj.com,DIRECT
DOMAIN-SUFFIX,edge.microsoft.com,DIRECT
DOMAIN-SUFFIX,microsofttranslator.com,DIRECT
DOMAIN-SUFFIX,microsofttranslator-int.cn,DIRECT
```

> 规则只能按域名匹配，`bing.com` 直连后 Bing 搜索也会变成国内版。

### 模型响应时间过长

推理模型默认先思考再作答，翻译场景建议在请求体中关闭思考：

```json
"reasoning_effort": "none"
```

可在面板「…」中检查模型思考耗时是否为 0。

### 提示词里的换行

JSON 字符串中不能直接写裸换行，需要写成 `\n`。忘记转义时扩展会自动修复并在结果中给出提示。

### 其他

- 部分请求头由浏览器管理，写在模板里会被忽略：`Host`、`Content-Length`、`Origin`、`Cookie`、`User-Agent`。鉴权请使用 `Authorization`、`x-api-key` 等允许自定义的请求头。
- 请求由扩展后台发出，不受网页 CORS 限制，不需要处理跨域问题。
- API Key 明文保存在扩展本地存储中，只在本机；导出文件里也会包含。担心泄露可以使用「加密导出」，口令不会保存，丢失后无法恢复文件。

## 限制与注意事项

- **主要按 Edge 开发和验证**：Chrome / Firefox 可以运行，但可能存在差异，例如 Firefox 使用事件页、浏览器语音能力不同。
- **朗读译文**：每条译文下方提供朗读按钮，设置页可按目标语言分别选择语音源、音色、语速和音量，并支持试听。默认使用免费在线语音（FreeTTS，会把译文发送到 `freetts.org`）；也可以改用 Edge 浏览器内置朗读、系统语音（不联网）或自定义 TTS（自己填写请求模板与 API Key）。当前引擎失败时会自动回退到下一个可用引擎，停止朗读会同时取消在线和本地引擎；长文本会自动切分后逐段朗读。在线语音会受对应服务限流或网络状况影响，系统 / Edge 语音则取决于浏览器和系统是否安装了对应语言包。
- iframe 内划词由桥接脚本上报选区，按钮和面板仍只有一份，可在设置页关闭「iframe 划词」。
- 知乎、微博等页面的普通富文本编辑框中划词不会弹出按钮，避免修改文字时误触。
- 面板是覆盖层，页面进入全屏视频播放时可能不可见。
- 不支持 `-F` / `--form` / `-T` 上传文件和 `-d @file` 读取本地文件：`-d @file` 会把 `@file` 原样作为请求体发送，`-F` / `-T` 会被忽略，并在面板和请求预览中给出提示。
- `--data-urlencode` 目前按普通 `-d` 处理，不做 URL 编码，需要编码时请在模板里自行写入 `%20` 等形式。
- 截图翻译只读取剪切板中的第一张图片，且需要浏览器允许读取剪切板。
- 框选截图只截取当前视口范围，滚动条外或浏览器窗口外的内容不会被包含。
- 截图翻译使用的配置只能在设置页选择，右键菜单不提供临时切换。

## 隐私

- 不包含统计、埋点或遥测代码，不向开发者服务器上传数据。
- 配置、变量、API Key 和翻译记录保存在浏览器本地存储中，不会同步到账号。
- 选中的文字或截图只会发往你在当前配置中指定的接口；使用默认在线朗读（FreeTTS）或自定义在线 TTS 时，朗读的译文会发往对应语音服务。
- API Key 在本地以明文保存；导出文件可能包含密钥，请妥善保管或使用加密导出。
- 界面语言包在选择语言时从本仓库下载并缓存，不携带用户数据。
- 自定义面板 CSS 中如果写了 `@import` 或 `url(...)`，浏览器会按该地址加载资源，这属于你自行添加的样式。
- 扩展不会读取或修改浏览器代理设置。

完整说明见 [PRIVACY.md](PRIVACY.md)。

## 开发与打包

扩展运行时零依赖，可以直接加载源码目录调试。开发脚本和测试依赖见 `package.json`：

```bash
npm install
npm test

python tools/pack.py --skip-test --xpi
python tools/pack-source.py
python tools/verify-pack.py
```

更多开发说明见 [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md)。

## 许可证

[MIT](LICENSE)