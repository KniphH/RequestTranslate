<div align="center">

<img src="icons/logo.svg" width="96" alt="RequestTranslate icon">

# RequestTranslate

Selection translation, configured as your own HTTP request.

[中文](README.md) | **English**

[![Microsoft Edge](https://img.shields.io/badge/dynamic/json?label=Microsoft%20Edge&query=%24.version&url=https%3A%2F%2Fmicrosoftedge.microsoft.com%2Faddons%2Fgetproductdetailsbycrxid%2Fkbkgflnmkghalnfhgdjefbalgbljlpod&style=for-the-badge&logo=microsoftedge&logoColor=white&color=0078D7)](https://microsoftedge.microsoft.com/addons/detail/kbkgflnmkghalnfhgdjefbalgbljlpod)
[![Firefox Add-ons](https://img.shields.io/amo/v/requesttranslate?style=for-the-badge&logo=firefoxbrowser&logoColor=white)](https://addons.mozilla.org/firefox/addon/requesttranslate/)

</div>

![RequestTranslate overview](docs/shots/00-overview.png)

RequestTranslate is a browser extension: select text on a web page, click the small button beside it, and the extension sends the selection using the request you configured, then streams the translation into a panel. Requests go directly to the endpoint you choose — there is no third-party relay.

It is built for people who want to use their own model gateway, any OpenAI-compatible endpoint, or free translation channels without being limited by a fixed settings form. A config is a complete `curl` command or raw HTTP message; nothing is rewritten except `{{placeholders}}`. OCR, selection translation and screenshot translation share the same config system.

## Features

- **Selection translation**: a button appears next to selected text and opens a streaming panel in one click; supports a keyboard shortcut (default `Alt+T`), context menu and selection inside iframes.
- **Request as config**: paste a `curl` command, raw HTTP message or request body, substitute the source text and context via `{{placeholders}}`, and let response extraction detect the path or set it manually.
- **Fallback and retries**: attach multiple fallback requests to one config and try them in order when the main request fails; put several model names on separate lines in a model variable and they are tried one by one until one returns a translation.
- **Compare configs**: show results from up to 4 configs side by side, with independent details, copy, retry and read-aloud per slot, plus time to first text, total time, model thinking time and the matched extraction path.
- **Screenshot and image translation**: translate a selected screen region, the clipboard image, or an uploaded image in the popup; OCR is also an editable request template, and external OCR can be disabled to send the image directly to a multimodal model through an image request template.
- **Popup**: translate text, upload an image or translate the clipboard image, and inspect request details.
- **Translation history**: keeps recent translations locally with search and re-translate, configurable retention and optional local encryption.
- **Backup and restore**: export backups, export with passphrase encryption, export a shareable copy (secret variables are cleared and hardcoded template secrets are scanned), and import selected configs with merge support.
- **Panel customization**: persistent pinning, source text toggle, smooth height transitions, width / height / font size / letter spacing / line height / bold, dark and light themes, and custom panel CSS; supports copy, retry and read-aloud.
- **Interface languages**: Simplified Chinese built in, with downloadable English, Japanese and Traditional Chinese packs.

## Demo and screenshots

After selecting text, the button sits next to the selection; click it to stream the translation into the panel. The details view shows time to first text, total time, chunks and the matched response path.

![Selection to streaming translation demo](docs/demo.gif)

![In-page translation panel](docs/shots/02-panel.png)

![Config editor](docs/shots/03-config.png)

![Variables page](docs/shots/04-vars.png)

## Installation

| Browser | Store |
| --- | --- |
| Edge / Chrome | [Microsoft Edge Add-ons](https://microsoftedge.microsoft.com/addons/detail/kbkgflnmkghalnfhgdjefbalgbljlpod) |
| Firefox | [Firefox Add-ons](https://addons.mozilla.org/firefox/addon/requesttranslate/) |

Both store builds have the same features. You can also install a package from Releases manually:

### Edge / Chrome

1. Open [Releases](https://github.com/KniphH/RequestTranslate/releases), download the latest `request-translate-<version>.zip` and extract it to a permanent folder.
2. Open `edge://extensions/` or `chrome://extensions/` and enable Developer mode.
3. Click **Load unpacked** and select the extracted folder.
4. After updating, reload the extension and refresh any open pages.

### Firefox

Installing the [Firefox Add-ons release](https://addons.mozilla.org/firefox/addon/requesttranslate/) is recommended.

For a temporary trial:

1. Download the latest `request-translate-<version>.xpi` and extract it.
2. Open `about:debugging#/runtime/this-firefox`, click **Load Temporary Add-on…** and select `manifest.json` inside the extracted directory.
3. Do not select the repository root `manifest.json` — it uses the Chromium `service_worker` form, which Firefox does not accept.
4. Temporary add-ons disappear when Firefox restarts and must be loaded again.

The `-SOURCE.zip` asset in Releases is an unminified source archive with comments preserved, intended for inspection and troubleshooting.

Requirements: Chromium 110+ (Edge / Chrome) or Firefox 140+.

## First run

### Works out of the box

The default config is **Bing Translate (free, no key required)**. Select text on any page, click the button that appears beside it, and it translates right away.

### Using a custom model

1. Open **Settings → Variables**, fill in your key as the value of `apiKey`, and enter a model name for `model`. You can keep multiple keys for different services.
2. Go to **Configs**, choose a built-in example (OpenAI-compatible / DeepSeek / DeepL / Ling / Ollama / Anthropic) or create a new config and edit it.
3. Click **Send** to test and confirm the request returns a translation.
4. If a provider offers several models, put one model name per line in the model variable; they are tried in order and the first successful translation wins.

### Translating screenshots

- Take a screenshot, then right-click and choose **Translate the screenshot in the clipboard**; or right-click **Translate a selected area** and drag out a region.
- The default OCR provider is SiliconFlow's **DeepSeek-OCR** (free; add a key and the recognized text is translated by the active config).
- **Baidu OCR (high accuracy)** is also built in, with 1,000 free calls per month for verified individual accounts. OCR is an editable request like a translation config, so any endpoint that accepts images works.
- Baidu OCR's request body includes `language_type=auto_detect` by default. Without a language set, Baidu may treat Japanese kana as Chinese; change `auto_detect` to `JAP` for Japanese (`KOR` for Korean, `GER` for German; see Baidu's docs for the rest).
- Click **Source** to view what was translated: recognized text when using OCR, or the screenshot itself when **Disable external OCR** (direct image mode) is enabled.
- If recognition or direct image translation fails, **↻** resends the same image without reading the clipboard again.

Every setting has an explanation next to it in the settings page, so it is not repeated here.

## Switching the interface language

Simplified Chinese is built in. Other language packs (English, Japanese, Traditional Chinese) are not bundled; the first time you select one it is downloaded from this repository and cached locally:

1. Open the extension settings and choose a language in the **Interface language** group.
2. The first selection needs network access; the status below the dropdown shows the result.
3. Once downloaded, settings, the panel and the popup switch to that language. The pack works offline afterwards and survives restarts.

If some labels still look outdated after switching, select the language again to fetch the latest pack. Language packs only change interface text and never alter what is sent to translation endpoints.

## Writing a config

A request template can be written as a raw HTTP message:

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

Or as a `curl` command:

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

- Except for `{{placeholders}}`, the template is sent as written.
- Quotes and newlines are escaped automatically for the nesting level of each placeholder (JSON, shell), so selections with apostrophes or line breaks will not break the request.
- A row of placeholder buttons above the template inserts them at the cursor.
- If the response path is left empty, common structures are detected automatically (OpenAI, Anthropic, Gemini, DeepL, etc.). For unusual structures, enter a path such as `data.translations[0].translatedText`.
- You can create multiple configs and reorder them; the panel dropdown and context menu follow that order.
- The **Send** button runs the same chain as real translation (main request, fallback requests, multi-model retries) and lists status, duration, matched path, extracted result and raw response for debugging.

### Built-in placeholders

| Placeholder | Description |
| --- | --- |
| `{{text}}` | Selected or current text to translate |
| `{{selection}}` | Alias for `{{text}}` |
| `{{target}}` | Display name of the target language selected in settings |
| `{{targetLang}}` | Alias for `{{target}}` |
| `{{targetCode}}` | Mapped API language code; customizable in the language code table |
| `{{url}}` | Current page URL |
| `{{title}}` | Current page title |
| `{{date}}` | Today's date (`YYYY-MM-DD`) |
| `{{image}}` | Image data URL in direct image mode; empty for text translation |
| `{{imageBase64}}` | Raw base64 without the `data:` prefix |
| `{{imageUrlEncoded}}` | URL-encoded base64 |
| `{{imagePart}}` | Image content part (including a leading comma); empty when there is no image |

You can also create custom variables and reference them as `{{name}}`.

### Built-in configs

The extension ships with editable example configs:

- **Bing Translate**: default config, free, no key required.
- **bilibili Index-Translate**: free public endpoint, no key required, supports text and image translation.
- **OpenAI-compatible**: works with any OpenAI-format API, relay or self-hosted gateway.
- **DeepSeek**, **DeepL official API**, **Ling / ant-ling**, **local Ollama**, **Anthropic (raw HTTP example)**.
- **OCR**: SiliconFlow (DeepSeek-OCR by default), Baidu OCR (high accuracy), OpenAI-compatible vision endpoint.

All built-in configs are starting points — copy, edit or delete them, or create any HTTP request of your own.

## Language code mapping

`{{targetCode}}` is the API language code mapped from the target language selected in settings. The built-in mapping follows DeepL language codes. If another provider expects different values (for example Baidu uses `zh`, Google uses `zh-CN`), append a `#@lang` mapping table to the config:

```text
#@lang
# ZH-HANS = zh
# EN = en
# JA = jp
```

Rules:

- The left side is the key: either a language code (`ZH-HANS`) or a language name (`简体中文`); matching is case-insensitive.
- The right side is the value sent to that endpoint.
- `#@lang` must be on its own line, followed by `# key = value` lines; the block ends at a blank line.
- Languages not listed fall back to the built-in default; you do not need to copy the full table.
- The whole block is commented out and never sent to the server. It can appear anywhere in the request template.

Built-in language codes (DeepL codes):

| Language | Code | Language | Code | Language | Code |
| --- | --- | --- | --- | --- | --- |
| Simplified Chinese | ZH-HANS | Traditional Chinese | ZH-HANT | English | EN |
| Japanese | JA | Korean | KO | French | FR |
| German | DE | Spanish | ES | Russian | RU |
| Portuguese | PT | Italian | IT | Arabic | AR |
| Thai | TH | Vietnamese | VI | Indonesian | ID |
| Turkish | TR | Dutch | NL | Polish | PL |
| Ukrainian | UK | Czech | CS | Swedish | SV |
| Norwegian | NB | Danish | DA | Finnish | FI |
| Greek | EL | Hungarian | HU | Romanian | RO |

> Norwegian uses `NB` instead of the generic ISO code `NO` because DeepL only recognizes `NB`.
> Regional variants (`EN-US`, `EN-GB`, `PT-BR`, `PT-PT`) cannot be distinguished by display name alone; enter the code directly as the target language.

## Model retries and fallback requests

### Unstable model? List a few

Reference the model name with a placeholder in the request template (for example `"model": "{{model}}"`), then put one model per line in that variable on the **Variables** tab:

```text
Gemma-4-31B-IT
Qwen3-32B
deepseek-ai/DeepSeek-V3
```

Any variable name containing `model` is recognized (case-insensitive: `model`, `GEMINI_MODEL`, `Model`). Translation starts with the first line and moves to the next when a request fails, times out or returns empty; the panel status shows which model is currently being tried. With one line, behavior is a normal single-model request.

### Whole endpoint down? Add fallback requests

A config can hold multiple fallback requests. Each fallback is a complete request with its own template, response format and extraction path:

- When the main request fails, enabled fallbacks are tried from top to bottom and the first translation returned wins.
- Fallbacks can be collapsed for editing, reordered and deleted; names are generated by position (Fallback 1, Fallback 2…).
- Each request has a checkbox to enable or disable it. If none are checked, only the main request runs.
- When a fallback is running, the status line shows its name and current model.
- An image request template can be attached to the main request or any fallback; the settings **Image configs** list includes every config capable of translating images.

## Troubleshooting

### Bing stops working behind a proxy

Configure your proxy client to route Bing / Microsoft Translator domains directly. For clients supporting custom rules (mihomo / Clash family), put these rules before grouped rules such as `GEOSITE,microsoft`:

```text
DOMAIN-SUFFIX,bing.com,DIRECT
DOMAIN-SUFFIX,bing.net,DIRECT
DOMAIN-SUFFIX,bing.com.cn,DIRECT
DOMAIN-SUFFIX,bingj.com,DIRECT
DOMAIN-SUFFIX,edge.microsoft.com,DIRECT
DOMAIN-SUFFIX,microsofttranslator.com,DIRECT
DOMAIN-SUFFIX,microsofttranslator-int.cn,DIRECT
```

> Domain rules match the whole site: making `bing.com` direct will also switch Bing Search to its China edition.

### Responses take too long

Reasoning models think before answering by default. For translation, disable thinking in the request body:

```json
"reasoning_effort": "none"
```

Check the panel's **…** details to see whether model thinking time is 0.

### Line breaks in the prompt

JSON strings cannot contain bare newlines; write `\n` instead. If you forget, the extension repairs it automatically and reports a hint in the result.

### Other notes

- Some request headers are managed by the browser and ignored if written in a template: `Host`, `Content-Length`, `Origin`, `Cookie`, `User-Agent`. Use allowed headers such as `Authorization` or `x-api-key` for authentication.
- Requests are sent from the extension background, so page CORS does not apply.
- API keys are stored locally in plain text on this machine, and are also included in exported files. Use **Encrypted export** if you are concerned; the passphrase is not stored and cannot be recovered if lost.

## Limitations and notes

- **Primarily developed and verified on Edge**: Chrome and Firefox work, but differences may appear — Firefox uses an event page, and browser voice capabilities differ.
- **Read aloud**: each translation has a read-aloud button using the browser's built-in speech with a voice matching the target language. Edge includes online voices and works out of the box; Chrome / Firefox use system voices, so a missing language pack may result in no sound (on Windows: Settings → Time & language → Speech → Add voices).
- Selection inside iframes is reported by a bridge script; there is still only one button and one panel. It can be disabled with **iframe selection** in settings.
- Selection inside regular rich-text editors (such as Zhihu or Weibo) does not show the button, to avoid accidental triggers while editing text.
- The panel is an overlay and may be hidden while a page plays a fullscreen video.
- `-F` / `--form` / `-T` file uploads and `-d @file` local file reads are not supported: `-d @file` sends the literal `@file` as the request body, and `-F` / `-T` are ignored, with a hint shown in the panel and request preview.
- `--data-urlencode` is currently treated as plain `-d` without URL encoding. Write `%20`-style encoding yourself in the template if needed.
- Screenshot translation only reads the first image in the clipboard and requires clipboard access from the browser.
- Region screenshot captures only the current viewport; content outside the scroll viewport or browser window is not included.
- The config used for screenshot translation can only be chosen in settings; the context menu cannot switch it temporarily.

## Privacy

- No analytics, tracking or telemetry code; nothing is uploaded to the developer's servers.
- Configs, variables, API keys and translation history are stored locally in the browser and are not synced to an account.
- Selected text or screenshots are only sent to the endpoint configured in the active config.
- API keys are stored locally in plain text; exported files may contain secrets, so keep them safe or use encrypted export.
- Interface language packs are downloaded from this repository when you select a language and cached locally; they include no user data.
- If custom panel CSS contains `@import` or `url(...)`, the browser will load that resource; it is CSS you added yourself.
- The extension never reads or changes browser proxy settings.

See [PRIVACY.md](PRIVACY.md) for the full policy.

## Development and packaging

The extension has zero runtime dependencies and can be loaded from the source directory for debugging. Development scripts and test dependencies are listed in `package.json`:

```bash
npm install
npm test

python tools/pack.py --skip-test --xpi
python tools/pack-source.py
python tools/verify-pack.py
```

More details are in [docs/DEVELOPMENT.en.md](docs/DEVELOPMENT.en.md).

## License

[MIT](LICENSE)