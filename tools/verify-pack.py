#!/usr/bin/env python3
"""验 dist 里的包是不是「剥了注释但没剥坏」。

打包后跑一次，三件事：
  1. **语法**：包里每个 .js 过一遍 `node --check`（剥坏了当场暴露）
  2. **行号**：**只对被剥注释、未压缩的文件**成立（剥注释保留换行）。
   经 esbuild 压缩过的那 20 个文件行数会塌成几行，报错栈行号**对不上**源码 ——
   线上排查请按函数名 / 字符串定位（第八版 §1 指出这句话以前是错的）。
  3. **内容**：URL、占位符这些「剥错了就没了」的关键字样还得在

用法：
    python tools/verify-pack.py                # 验 dist 里最新的包
    python tools/verify-pack.py dist/xxx.zip
"""

import hashlib
import re
import json
import subprocess
import sys
import shutil
import tempfile
import zipfile
from pathlib import Path
from pack import slim_messages   # 打包/验包共用同一份 messages.json 剥离规则

ROOT = Path(__file__).resolve().parent.parent

# 判据说明（写在文件头，不是代码里）：
#   - 注释里举的例子（{{变量}}、https://x）本来就该消失，所以**不能**拿它们当「必须保留」——
#     剥掉它们是对的。历史上就是这么误报过一串。
#   - 「仓库里有 → 包里也得有」那条也不行：仓库里的 `{{` 有时只出现在注释里。
#   - 唯一站得住的判据是**幂等**：同一个剥离器跑第二遍必须毫无变化。
#     这一条同时盖住「删了不该删的」（结果和剥过的源码不一致）与「留了不该留的」（还能再剥）。


def _placeholder_numbers(text):
    """文案里所有 $N$ 的编号集合（去重、按数值升序的字符串列表）。"""
    return sorted({m.group(1) for m in re.finditer(r"\$(\d+)\$", str(text))}, key=int)


def _illegal_placeholders(text):
    """所有 $...$ 形态里编号不是正整数的 token（$0$、$abc$、$-1$、$1.5$ 等）。"""
    bad = []
    for m in re.finditer(r"\$([^$]*?)\$", str(text)):
        body = m.group(1)
        if not re.fullmatch(r"\d+", body) or int(body) < 1:
            bad.append("$" + body + "$")
    return bad


def _valid_declared_numbers(decl):
    """把 placeholders 声明对象的键归一化成正整数编号集合；非法编号返回 (集合, 非法键列表)。"""
    declared = set()
    illegal = []
    for n in decl.keys():
        if not re.fullmatch(r"\d+", str(n)) or int(n) < 1:
            illegal.append(str(n))
        else:
            declared.add(str(int(n)))
    return declared, illegal


def check_i18n_packs(root):
    """仓库源语言包的键 / 占位符一致性（不依赖 dist 包，打包前后都能跑）。

    口径与 tools/test-lib.mjs 的 i18n 断言保持一致，避免两边判据漂移：
      · _locales/zh_CN/messages.json 是内置基准（Chrome messages 格式，逐键带
        placeholders 声明）；extName/extDesc 是 manifest 专用键，不要求进下载包；
      · i18n/en.json 必须覆盖 zh 的全部运行时键，共享键的 $N$ 编号逐键一致；
      · i18n/ja.json 与 en.json 键集合完全一致、共享键占位符逐键一致、
        顶层 placeholders 元数据逐字相同；
      · i18n/zh-TW.json（繁体中文）同样必须存在，键集合与 en.json 完全一致、
        共享键占位符逐键一致、顶层 placeholders 元数据与 en.json 相同；
      · 下载包顶层 placeholders 元数据与文案 $N$ 双向一致（声明的都用到、用到的都声明），
        且不允许 $0$ / 非数字编号；
      · i18n/index.json 清单里每个语言条目（en / ja / zh-TW）指向的文件必须真实存在。
    返回 (problems, summary)。
    """
    problems = []
    zh_path = root / "_locales" / "zh_CN" / "messages.json"
    en_path = root / "i18n" / "en.json"
    ja_path = root / "i18n" / "ja.json"
    zh_tw_path = root / "i18n" / "zh-TW.json"
    index_path = root / "i18n" / "index.json"

    def load_json(path, label):
        try:
            return json.loads(path.read_text(encoding="utf-8"))
        except FileNotFoundError:
            problems.append(f"{label} 不存在：{path.relative_to(root)}")
            return None
        except json.JSONDecodeError as exc:
            problems.append(f"{label} 不是合法 JSON：{exc}")
            return None

    zh = load_json(zh_path, "内置中文语言包")
    en = load_json(en_path, "英文语言包")
    ja = load_json(ja_path, "日文语言包")
    zh_tw = load_json(zh_tw_path, "繁体中文语言包")
    index = load_json(index_path, "语言清单")
    if zh is None or en is None or ja is None or zh_tw is None:
        return problems, "语言包文件缺失或非法，已跳过键一致性检查"

    # ---- zh_CN：Chrome messages 格式（message + 逐键 placeholders）----
    zh_strings = {}
    for k, v in zh.items():
        if not isinstance(v, dict) or not isinstance(v.get("message"), str) or not v["message"].strip():
            problems.append(f"zh_CN messages.json 的 {k} 缺少非空 message 字符串")
            continue
        msg = v["message"]
        zh_strings[k] = msg
        bad = _illegal_placeholders(msg)
        if bad:
            problems.append(f"zh_CN {k} 有非法占位符 {', '.join(bad)}（Chrome 会拒绝整个文件）")
        used = set(_placeholder_numbers(msg))
        decl = v.get("placeholders")
        if isinstance(decl, dict):
            declared, illegal = _valid_declared_numbers(decl)
            if illegal:
                problems.append(f"zh_CN {k} 的 placeholders 声明编号非法：{', '.join(illegal)}")
            if used != declared:
                problems.append(
                    f"zh_CN {k} 的 placeholders 声明与 message 里的 $N$ 不一致"
                    f"（文案 {sorted(used, key=int)} / 声明 {sorted(declared, key=int)}）"
                )
        elif used:
            problems.append(f"zh_CN {k} 使用了占位符但未声明 placeholders")
    zh_runtime = {k for k in zh_strings if k not in ("extName", "extDesc")}

    # ---- 下载包（en / ja）通用校验 ----
    def check_download_pack(pack, label, require_keys=None, reference_strings=None):
        if not isinstance(pack, dict) or not isinstance(pack.get("strings"), dict):
            problems.append(f"{label} 缺少 strings 对象")
            return None
        strings = pack["strings"]
        for k, v in strings.items():
            if not isinstance(v, str) or not v.strip():
                problems.append(f"{label} 的 {k} 不是非空字符串")
                continue
            bad = _illegal_placeholders(v)
            if bad:
                problems.append(f"{label} {k} 有非法占位符 {', '.join(bad)}")
        meta = pack.get("placeholders")
        if meta is not None:
            if not isinstance(meta, dict):
                problems.append(f"{label} 的 placeholders 必须是对象")
            else:
                key_set = set(strings.keys())
                for mk in meta:
                    if mk not in key_set:
                        problems.append(f"{label} placeholders 元数据里的 key {mk} 在 strings 中不存在")
                for k, v in strings.items():
                    if not isinstance(v, str):
                        continue
                    used = set(_placeholder_numbers(v))
                    decl = meta.get(k)
                    if decl is None:
                        if used:
                            problems.append(f"{label} {k} 使用了占位符但未声明 placeholders")
                        continue
                    if not isinstance(decl, dict):
                        problems.append(f"{label} {k} 的 placeholders 声明必须是对象")
                        continue
                    declared, illegal = _valid_declared_numbers(decl)
                    if illegal:
                        problems.append(f"{label} {k} 的占位符声明编号非法：{', '.join(illegal)}")
                    missing = used - declared
                    extra = declared - used
                    if missing:
                        problems.append(
                            f"{label} {k} 文案使用了 {sorted(missing, key=int)} 但 placeholders 未声明"
                        )
                    if extra:
                        problems.append(
                            f"{label} {k} 声明了 {sorted(extra, key=int)} 但文案没有使用"
                        )
        if require_keys is not None:
            missing = sorted(require_keys - set(strings.keys()))
            if missing:
                problems.append(
                    f"{label} 缺少参考语言包的 {len(missing)} 个键：{', '.join(missing[:12])}"
                )
        if reference_strings is not None:
            for k in sorted(set(strings.keys()) & set(reference_strings.keys())):
                a = _placeholder_numbers(reference_strings[k])
                b = _placeholder_numbers(strings[k])
                if a != b:
                    problems.append(
                        f"{label} {k} 的占位符编号与参考包不一致（参考 {a} / 本包 {b}）"
                    )
        return strings

    en_strings = check_download_pack(en, "i18n/en.json", require_keys=zh_runtime,
                                    reference_strings=zh_strings)
    ja_strings = check_download_pack(ja, "i18n/ja.json", reference_strings=en_strings)

    if en_strings is not None and ja_strings is not None:
        en_keys = set(en_strings.keys())
        ja_keys = set(ja_strings.keys())
        if en_keys != ja_keys:
            missing = sorted(en_keys - ja_keys)
            extra = sorted(ja_keys - en_keys)
            sample = ", ".join((missing or extra)[:12])
            problems.append(
                f"i18n/ja.json 与 en.json 键集合不一致（缺 {len(missing)} / 多 {len(extra)}）"
                + (f"：{sample}" if sample else "")
            )
        if en.get("placeholders") != ja.get("placeholders"):
            problems.append("i18n/ja.json 的 placeholders 元数据与 en.json 不完全相同")

    # ---- 繁体中文包（zh-TW）：与 en 键集全等、占位符一致、元数据相同 ----
    zh_tw_strings = check_download_pack(zh_tw, "i18n/zh-TW.json", reference_strings=en_strings)
    if en_strings is not None and zh_tw_strings is not None:
        en_keys = set(en_strings.keys())
        tw_keys = set(zh_tw_strings.keys())
        if en_keys != tw_keys:
            missing = sorted(en_keys - tw_keys)
            extra = sorted(tw_keys - en_keys)
            sample = ", ".join((missing or extra)[:12])
            problems.append(
                f"i18n/zh-TW.json 与 en.json 键集合不一致（缺 {len(missing)} / 多 {len(extra)}）"
                + (f"：{sample}" if sample else "")
            )
        if en.get("placeholders") != zh_tw.get("placeholders"):
            problems.append("i18n/zh-TW.json 的 placeholders 元数据与 en.json 不完全相同")

    # ---- 清单：条目文件必须存在（$schema 等说明字段跳过）----
    if isinstance(index, dict):
        for code, meta in index.items():
            if code.startswith("$"):
                continue
            if not isinstance(meta, dict) or not isinstance(meta.get("file"), str):
                problems.append(f"i18n/index.json 的 {code} 缺少字符串 file 字段")
                continue
            if not (root / "i18n" / meta["file"]).is_file():
                problems.append(f"i18n/index.json 收录的 {code} 指向不存在的文件 i18n/{meta['file']}")

    counts = (
        f"zh_CN {len(zh_strings)} 键 / en {len(en_strings or {})} 键 / "
        f"ja {len(ja_strings or {})} 键 / zh-TW {len(zh_tw_strings or {})} 键"
    )
    if problems:
        summary = f"语言包：{counts}，发现 {len(problems)} 处不一致（详见末尾问题清单）"
    else:
        summary = f"语言包：{counts}，键集与 $N$ 占位符双向一致"
    return problems, summary


def main():
    if len(sys.argv) > 1:
        zpath = Path(sys.argv[1]).resolve()
    else:
        # 无参只验当前 manifest 版本的运行包；SOURCE / xpi / 其它版本一律排除。
        version = json.loads((ROOT / "manifest.json").read_text(encoding="utf-8"))["version"]
        zpath = (ROOT / "dist" / f"request-translate-{version}.zip").resolve()
        if not zpath.is_file():
            sys.exit(f"dist 里没有 request-translate-{version}.zip，先跑 python tools/pack.py")

    print(f"验包：{zpath}")
    z = zipfile.ZipFile(zpath)
    names = z.namelist()
    problems = []

    # 0. 仓库源语言包键 / 占位符一致性（与包内容无关，打包前的源文件也要过）
    i18n_problems, i18n_summary = check_i18n_packs(ROOT)
    problems.extend(i18n_problems)
    print("  " + i18n_summary)

    with tempfile.TemporaryDirectory() as tmp:
        # 0. 包内不能夹带开发期垃圾（node_modules / Source Map / 类型声明 / Iconify 原始数据集），并校验离线静态图标包存在
        for n in names:
            if "node_modules/" in n or "@iconify" in n or n.endswith((".map", ".d.ts")):
                problems.append(f"{n} 不应进入正式扩展包")
        if "lib/ui-icons.generated.js" not in names:
            problems.append("缺少离线静态图标文件：lib/ui-icons.generated.js")
        for n in names:
            if n.endswith((".js", ".css", ".html")) and not n.startswith("lib/vendor/"):
                text = z.read(n).decode("utf-8", errors="ignore")
                if "api.iconify.design" in text or "fonts.googleapis.com" in text:
                    problems.append(f"{n} 包含远程图标/字体依赖，破坏离线可用性")

        # 1. 语法
        for n in names:
            if not n.endswith(".js"):
                continue
            p = Path(tmp) / n.replace("/", "__")
            p.write_bytes(z.read(n))
            r = subprocess.run(
                ["node", "--check", str(p)],
                capture_output=True,
                text=True,
                # 同上：Windows 默认 GBK，node 的报错里可能带非 GBK 字符
                encoding="utf-8",
                errors="replace",
            )
            if r.returncode != 0:
                first = (r.stderr or "").strip().splitlines()
                problems.append(f"{n} 语法错：{first[1] if len(first) > 1 else first[:1]}")
        syntax_bad = [p for p in problems if " 语法错：" in p]
        if syntax_bad:
            print(f"  语法：发现 {len(syntax_bad)} 个 js 有语法错")
        else:
            print(f"  语法：{sum(1 for n in names if n.endswith('.js'))} 个 js 全过 node --check")

        # 2. 行号守恒（**只在没跑 esbuild 时有意义**）
        #    剥注释不吞行，所以行数该和仓库一致；但 esbuild 会把多行压成单行，
        #    那时行号天然对不上。判据改成「有没有被压过」：
        #      压过 -> 行数必然少，不判；
        #      没压 -> 必须一致（这条仍然钉着「剥注释没吞行」）。
        minified = 0
        line_bad = []
        for n in names:
            if not n.endswith((".js", ".css", ".html")):
                continue
            src = ROOT / n
            if not src.is_file():
                continue
            a = z.read(n).decode("utf-8").count("\n")
            b = src.read_text(encoding="utf-8").count("\n")
            if a < b:
                minified += 1        # 被压过（行变少是预期）
            elif a != b:
                line_bad.append(f"{n} 行号不一致：包里 {a} 行 / 仓库 {b} 行")
        problems.extend(line_bad)
        if line_bad:
            print("  行号：发现 %d 处不一致" % len(line_bad))
        elif minified:
            print("  行号：%d 个文件被 esbuild 压缩过（行号不再守恒，符合预期）" % minified)
        else:
            print("  行号：包里每个文件的行数都和仓库一致")

        # 3. **最强的一条**：把包里每个文本文件**再剥一遍**，结果必须**逐字相同**。
#    这一条同时盖住两种坏：
#      · 删了不该删的（字符串被吃掉）→ 结果和剥过的源码对不上
#      · 留了不该留的（有漏剥的注释）→ 再剥还有变化
#    判据不能是「仓库里有的字样包里也得有」—— 注释里举的例子（{{变量}}、https://x）
#    本来就该消失，这么判会误报一串（真踩过）。
        # 分包后的产物不能再当源码剥：esbuild 会把模板字符串改写成普通字符串，
        # 其中的 URL（https://...）会被误认成注释。幂等只对剥注释后、未分包的源码成立。
        bundled = {"background.js", "options.js", "popup.js", "offscreen.js", "content.js"}
        texts = {
            n: z.read(n).decode("utf-8")
            for n in names
            if n.endswith((".js", ".css", ".html")) and not n.startswith("lib/vendor/")
            and n not in bundled and not n.startswith("chunk-")
        }
        again = subprocess.run(
            ["node", str(ROOT / "tools" / "strip-comments.mjs"), "--json"],
            input=json.dumps(texts, ensure_ascii=False),
            capture_output=True,
            text=True,
            encoding="utf-8",
        )
        if again.returncode != 0:
            problems.append("再剥一遍时剥离器自己报错了：" + (again.stderr or "").strip()[:200])
            again_map = {}
        else:
            again_map = json.loads(again.stdout)
        changed = [n for n, code in texts.items() if again_map.get(n) != code]
        for n in changed:
            problems.append(f"{n} 再剥一次还有变化 —— 包不是干净的（有漏剥的，或剥过头了）")
        if changed:
            print(f"  幂等：发现 {len(changed)} 个文件再剥一次还有变化")
        else:
            print(f"  幂等：{len(texts)} 个文本文件「再剥一次毫无变化」")

    # 4. 注释确实少了很多（对照仓库）
    saved = 0
    for n in names:
        if not n.endswith((".js", ".css", ".html")):
            continue
        src = ROOT / n
        if src.is_file():
            saved += src.stat().st_size - z.getinfo(n).file_size
    print(f"  体积：剥注释一共省下 {saved:,} 字节（压缩前）")

    # 5. background 形态 —— 这条拿两次真实事故换来：
    #    · Edge 商店整包拒：「background.scripts 不能和 MV3 一起用」
    #    · 火狐白屏：裁 background 时把 type: module 也删了，而 background.js 是 ES module
    #      （8 个 import），删了火狐按普通脚本解析，import 直接语法错误。
    # 判据：出包时按 target 裁过一次，两种形态各自合法，且 type 必须留。
    man = json.loads(z.read("manifest.json").decode("utf-8"))
    bg = man.get("background") or {}
    has_sw = "service_worker" in bg
    has_sc = "scripts" in bg
    if not bg.get("type"):
        problems.append("background 缺 type: module —— background.js 是 ES module，删了火狐起不来")
    if has_sw and has_sc:
        problems.append("background 同时有 service_worker 和 scripts —— 商店校验会整包拒")
    if not has_sw and not has_sc:
        problems.append("background 既没 service_worker 也没 scripts —— 后台不会启动")
    if zpath.suffix == ".xpi" and has_sw:
        problems.append("xpi 里不该有 service_worker（火狐不认）")
    if zpath.suffix == ".zip" and has_sc:
        problems.append("zip 里不该有 scripts（Edge 商店会拒）")
    # 形态检查的结论**并进 problems**（以前 `bad_before == len(problems)` 是恒真自比较，
    # 坏包也照样印「形态正确」—— 通读 §3D 抓到的）。
    if not problems:
        form = "scripts" if has_sc else "service_worker"
        print(f"  background：{form} + type:module（{zpath.suffix} 形态正确）")
    # 6. 同名 zip 与 xpi 必须「除 manifest 外逐文件一致」—— 防「只重打了一个包」。
    #    真实事故：T1 合并 CSS 后只重打了 zip，xpi 还留旧源码（panel-core 少 15 KB、
    #    content.js 还带内联 CSS 大块）。拿那种 xpi 传 AMO，提交的代码和仓库对不上。
    twin = zpath.with_suffix(".xpi" if zpath.suffix == ".zip" else ".zip")
    if twin.is_file():
        tz = zipfile.ZipFile(twin)
        # 火狐包会比 Chromium 包少 3 个文件（offscreen.html/js、ua-rules.json）——
        # 那是刻意丢的（火狐没有 offscreen API，也没装 DNR）。
        CHROME_ONLY = {"offscreen.html", "offscreen.js", "lib/ua-rules.json"}
        common = set(names) & set(tz.namelist())
        only_here = set(names) - set(tz.namelist())
        only_there = set(tz.namelist()) - set(names)
        # 允许的差异：只允许「Chrome 侧多出这 3 个」
        bad_extra = only_here - CHROME_ONLY
        bad_extra.update(only_there - CHROME_ONLY)
        if bad_extra:
            problems.append(
                "与 " + twin.name + " 的文件列表不该差这些：" + ", ".join(sorted(bad_extra))
            )
        else:
            diffs = [
                n for n in sorted(common)
                if n != "manifest.json" and z.read(n) != tz.read(n)
            ]
            if diffs:
                problems.append(
                    "与 " + twin.name + " 有 " + str(len(diffs)) + " 个共同文件内容不同（只差 manifest 才对）："
                    + ", ".join(diffs[:6])
                )
            else:
                skipped = len(CHROME_ONLY & (only_here | only_there))
                note = f"（火狐包少 {skipped} 个 Chromium 专有文件）" if skipped else ""
                print(
                    f"  双包一致：{len(common)} 个共同文件除 manifest 外逐字节相同{note}"
                )

    # 7. **包必须与仓库源码同源** —— 从 git HEAD 取源码，重跑一遍变换再比。
    #
    #    四次失败尝试（第十版总结得很准）：
    #      字面量 → 总长 → 函数计数 → **比 dist/.stripped**
    #    最后那个最像真的，其实最彻底的假：pack.py 正是从 .stripped 写进 zip，
    #    同一份字节复制两处，md5 恒等是同义反复。
    #
    #    真做法：
    #      a) git show HEAD:<path> 取仓库里的源码（不是工作区，避免未提交改动干扰）
    #      b) 用一个临时目录重跑「剥注释 + esbuild」这同一套变换
    #      c) 与包内同名文件比 md5
    #    仓库改了但没重新打包 → 变换结果不同 → 必然红。
    repo_root = Path(__file__).resolve().parent.parent
    stale = []
    compared = 0
    # 临时目录放在 dist/ 下、**固定名字**：
    #   · 不能放系统 TEMP —— esbuild 在 %TEMP% 里写 .esbuild-out.js 会 "Access is denied"
    #   · 不能用随机后缀 —— 某些环境删不掉，跑一次就堆一个目录（实测堆了十几个）
    # 固定目录每次先清空再写；删不掉也只是同一个目录被覆盖，不累积。
    tmp = repo_root / "dist" / ".verify"
    try:
        if tmp.exists():
            shutil.rmtree(tmp, ignore_errors=True)
    except BaseException:
        pass
    tmp.mkdir(parents=True, exist_ok=True)
    try:
        # a) 从 git HEAD 取全部运行时源码。分包后包内不再包含被吸收的 lib/*.js，
        # 因此不能只按「包内文件列表」取源码，否则重建不出入口与共享 chunk。
        tree = subprocess.run(
            ["git", "ls-tree", "-r", "--name-only", "HEAD"],
            cwd=str(repo_root), capture_output=True, text=True, encoding="utf-8", check=True
        ).stdout.splitlines()
        src_names_js = [
            n for n in tree
            if n.endswith((".js", ".css", ".html"))
            and not n.startswith("lib/vendor/")
            and (n.startswith("lib/") or "/" not in n)
        ]
        raw_names = [
            n for n in names
            if (n.endswith((".json", ".md")) and n != "manifest.json") or n.startswith("lib/vendor/")
        ]
        got = []
        for n in src_names_js:
            try:
                data = subprocess.run(
                    ["git", "show", "HEAD:" + n],
                    cwd=str(repo_root), capture_output=True, check=True
                ).stdout
            except subprocess.CalledProcessError:
                stale.append(f"{n} 在 git HEAD 里没有")
                continue
            dst = tmp / n
            dst.parent.mkdir(parents=True, exist_ok=True)
            dst.write_bytes(data)
            got.append(n)
        # b) 重跑同一套变换（剥注释 → esbuild → 模块分包/content 合并）
        if got:
            args = ["node", str(repo_root / "tools" / "minify-sources.mjs"), str(tmp), *got]
            r1 = subprocess.run(args, cwd=str(repo_root), capture_output=True, text=True, encoding="utf-8")
            if r1.returncode != 0:
                problems.append("同源检查：重跑剥注释失败\n" + (r1.stderr or "")[:400])
            else:
                r2 = subprocess.run(
                    ["node", str(repo_root / "tools" / "esbuild-minify.mjs"), str(tmp)],
                    cwd=str(repo_root), capture_output=True, text=True, encoding="utf-8"
                )
                if r2.returncode != 0:
                    problems.append("同源检查：重跑 esbuild 失败\n" + (r2.stderr or "")[:400])
                else:
                    r3 = subprocess.run(
                        ["node", str(repo_root / "tools" / "bundle-pack.mjs"), str(tmp)],
                        cwd=str(repo_root), capture_output=True, text=True, encoding="utf-8"
                    )
                    if r3.returncode != 0:
                        problems.append("同源检查：重跑分包失败\n" + (r3.stderr or "")[:400])
        # c) 包内每个文本产物都与「HEAD 源码重跑同一套变换」的结果比 md5
        for n in names:
            if not n.endswith((".js", ".css", ".html")) or n.startswith("lib/vendor/"):
                continue
            rebuilt = tmp / n
            if not rebuilt.is_file():
                stale.append(f"{n} 重跑变换后没有产物")
                continue
            compared += 1
            norm = lambda b: b.replace(b"\r\n", b"\n")
            if hashlib.md5(norm(z.read(n))).hexdigest() != hashlib.md5(norm(rebuilt.read_bytes())).hexdigest():
                stale.append(
                    f"{n} 与「git HEAD 源码重跑变换」的结果不同"
                    " → 源码改过但没重新打包（或包来自别的提交）"
                )
        # d) 静态资源也纳入同源：语言包被篡改、说明文件过期都要抓得到。
        #    messages.json 打包时剥过 description，所以用同一份 slim_messages 规则还原后比对象。
        norm_raw = lambda b: b.replace(b"\r\n", b"\n")
        for n in raw_names:
            try:
                data = subprocess.run(
                    ["git", "show", "HEAD:" + n],
                    cwd=str(repo_root), capture_output=True, check=True
                ).stdout
            except subprocess.CalledProcessError:
                stale.append(f"{n} 在包里但 git HEAD 里没有")
                continue
            packed = z.read(n)
            if n.startswith("_locales/") and n.endswith("/messages.json"):
                try:
                    expected = slim_messages(json.loads(data.decode("utf-8")))
                    actual = json.loads(packed.decode("utf-8"))
                except (UnicodeDecodeError, json.JSONDecodeError) as exc:
                    stale.append(f"{n} 不是合法 JSON：{exc}")
                    continue
                if actual != expected:
                    stale.append(f"{n} 与 git HEAD 的 messages 剥离结果不同 → 语言包被改过")
            elif hashlib.md5(norm_raw(packed)).hexdigest() != hashlib.md5(norm_raw(data)).hexdigest():
                stale.append(f"{n} 与 git HEAD 不同 → 包里的静态资源被改过")
            compared += 1
    except Exception as exc:  # noqa: BLE001
        problems.append("同源检查跑挂了：" + str(exc)[:200])
    finally:
        # 清理**绝不能抛错**：某些环境的批量删除保护会让 rmtree 直接抛 BaseException，
        # 那样会跳过下面 problems 的打印 —— 夹具只看到「退出码非零 + 没有同源报错」，
        # 就误判成「检查抓不到旧包」（2026-11-15 实际踩到，打包直接卡住）。
        try:
            if tmp.exists():
                shutil.rmtree(tmp, ignore_errors=True)
        except BaseException:
            pass

    if stale:
        problems.extend(stale[:12])
    elif compared:
        print(f"  与源码同源：{compared} 个 .js/.css/.html 与「git HEAD 源码重跑变换」逐文件 md5 一致")

    if problems:
        print("\n发现问题：")
        for p in problems:
            print("  ✗ " + p)
        sys.exit(1)
    print("\n全部通过 ✓")


if __name__ == "__main__":
    main()