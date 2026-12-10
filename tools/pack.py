#!/usr/bin/env python3
"""打包：出 zip（传商店 / 挂 Release）。

用法：
    python tools/pack.py            # 出 dist/request-translate-<版本>.zip
    python tools/pack.py --crx      # 自用：顺便出一个 crx（**不随 Release 发布**）
    python tools/pack.py --skip-test  # 跳过打包前的全量测试（应急出口，平时别用）
    python tools/pack.py --no-strip    # 包里的注释不剥（默认剥 —— 源码留着，只在包里剥）

**包里的源码是剥掉注释的，仓库里那份是完整的**（kniph 2026-10-14）：
注释是给克隆仓库的人看的，装着扩展的人不会打开 content.js。

**关于报错栈的行号**（第七版 §3 指出文档说法已过时）：
剥注释那一步**保留换行/空行**，所以只剥注释时行号仍然守恒；
但 esbuild 那一步会把整文件压成几行，随后模块入口分包、content 侧脚本合并，
**压缩过的文件行号不再能对上源码** —— 排查线上问题时请按函数名/字符串定位，
或直接对照仓库源码。`verify-pack` 的「行号守恒」只对被剥注释、未压缩的文件成立。

只收「运行时」文件：manifest 引用的那些 + lib/ + icons/ + _locales/ + 两个说明文件。
tools/ docs/ .git/ 这些开发用的东西一个都不进包。

关于 --crx（备用分支，对外不发）：
  对外只发 zip，装法在 README 里只写「商店 + 加载解压文件夹」—— 跟大多数扩展一样。
  crx 这条路 Edge 是认的（拖进 edge://extensions/ 就能装，实测过），但发出去会多出一个
  和商店版**不同 ID** 的扩展（两个图标、两份配置），对用户是负担，所以不发布。
  留着这段是为了「自己想临时装一个」的场景。
  * 用系统的 Edge 打包（`msedge --pack-extension=…`），不依赖任何第三方工具。
  * 签名私钥在 dist/key.pem（gitignore 里，不进仓库）。换一把钥匙 = 换一个扩展 ID。

为什么不用 tar：Git Bash 自带的 tar 不认 .zip，`tar -a -cf x.zip` 产出的是换了
扩展名的 tar（魔数 mani 而不是 PK），商店会直接拒。所以老老实实用 zipfile 写。
"""

import argparse
import base64
import hashlib
import io
import json
import os
import shutil
import subprocess
import sys
import uuid
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

# 根目录要收的文件。新增页面 / 脚本记得加进来 —— 下面 collect() 会盯着这件事
ROOT_FILES = [
    "manifest.json",
    "background.js",
    "content.js",
    "frame-bridge.js",
    "offscreen.html",
    "offscreen.js",
    "options.html",
    "options.js",
    "options.css",
    "popup.html",
    "popup.js",
];

# LICENSE / PRIVACY.md 不进包：manifest 不引用它们，运行时也不读。
# GitHub 仓库里留着（那是给人看的），但装扩展的人不会去翻。

DIRS = ["lib", "_locales", "icons"]

# 运行时不加载的文件不进包：panel-styles 是已退役空壳；m3-palettes.json 只是
# 生成器的中间产物，页面实际读取的是同目录的 m3-palettes.js。
EXCLUDE = {"lib/panel-styles.js", "lib/m3-palettes.json"}

EDGE_CANDIDATES = [
    r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
    r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
]


def collect():
    files = []
    for name in ROOT_FILES:
        if not (ROOT / name).is_file():
            sys.exit(f"少了个文件：{name}")

    # 兜底：根目录冒出没登记的页面 / 脚本，多半是加了文件忘了加进清单
    known = set(ROOT_FILES)
    for p in sorted(ROOT.iterdir()):
        if p.is_file() and p.suffix in {".js", ".html", ".css"} and p.name not in known:
            sys.exit(f"根目录这个文件没登记进 ROOT_FILES：{p.name}")

    files.extend(ROOT_FILES)
    for d in DIRS:
        base = ROOT / d
        if not base.is_dir():
            sys.exit(f"少了个目录：{d}")
        for p in sorted(base.rglob("*")):
            if p.is_file() and not p.name.startswith("."):
                rel = p.relative_to(ROOT).as_posix()
                if rel in EXCLUDE:
                    continue
                files.append(rel)
    return files


STRIPPABLE = (".js", ".css", ".html")


def strip_sources(files):
    """把 .js/.css/.html 剥掉注释，产出一个临时目录（返回它；没东西可剥则返回 None）。

    **源码里注释保留，只在包里剥**（kniph 2026-10-14）：注释是给克隆仓库的人看的，
    装着扩展的人不会打开 content.js。而空行/换行**留着** —— DEFLATE 之后几乎不占体积，
    留着换行的好处是万一扩展炸了、报错栈的行号仍能对上 GitHub 上的源码。

    剥完的每个 .js 都会过一遍 `node --check`（在 minify-sources.mjs 里），
    剥坏了当场非零退出 —— 装上才发现面板打不开就晚了。
    """
    targets = [f for f in files if f.endswith(STRIPPABLE) and not f.startswith("lib/vendor/")]
    if not targets:
        return None

    # **每次用全新目录**：minify-sources 在「输出目录已有同名文件」时会把它当输入
    # （`existsSync(inOut) ? inOut : ROOT/name`），残留的 .stripped 会让新代码永远进不了包
    # —— 2026-11-16 打包实测：包里是几轮之前的 lib/*.js，verify-pack 当场报「与 HEAD 不同」。
    tmp = ROOT / "dist" / (".stripped-" + uuid.uuid4().hex[:6])
    tmp.mkdir(parents=True, exist_ok=False)

    r = subprocess.run(
        ["node", str(ROOT / "tools" / "minify-sources.mjs"), str(tmp), *targets],
        cwd=ROOT,
        capture_output=True,
        text=True,
        encoding="utf-8",
    )
    if r.returncode != 0:
        print(r.stdout)
        print(r.stderr)
        sys.exit("剥注释失败（或剥坏了语法），没有打包。")
    print(r.stderr.strip())  # 「剥注释：277,765 → 181,051 字节…」

    # 第二步：用 esbuild 把 .js/.css 再压一遍（变量名缩短 + 去空白 + 去死代码）。
    # HTML 仍只剥注释，避免改动内联元素之间可能有语义的空白。
    # 没装 esbuild 时脚本自己 exit 0 并输出 skipped，这里照常往下走。
    r2 = subprocess.run(
        ["node", str(ROOT / "tools" / "esbuild-minify.mjs"), str(tmp)],
        cwd=ROOT,
        capture_output=True,
        text=True,
        encoding="utf-8",
    )
    if r2.returncode != 0:
        print(r2.stdout)
        print(r2.stderr)
        sys.exit("esbuild 压缩失败（或压坏了语法），没有打包。")
    try:
        info = json.loads(r2.stdout.strip().splitlines()[-1])
    except (ValueError, IndexError):
        info = {"skipped": True, "reason": "输出解析不了"}
    if info.get("skipped"):
        print("  esbuild: 跳过 (%s)" % info.get("reason", ""))
    else:
        saved = info["before"] - info["after"]
        print("  esbuild: {:,} -> {:,} 字节 (省 {:,})".format(info["before"], info["after"], saved))

    return tmp


def slim_messages(data):
    """剥掉 messages.json 里给人看的 description（Chrome 不读它）。

    打包与验包共用同一份规则 —— 验包要比对「包里语言包 == git HEAD 源码剥离后的结果」，
    重写一遍规则就会两边慢慢分叉。
    """
    slim = {}
    for k, v in data.items():
        e = {"message": v.get("message", "")}
        if "placeholders" in v:
            e["placeholders"] = v["placeholders"]
        slim[k] = e
    return slim


def packaged_files(files, bundle_info):
    """用分包产物替换被 bundle 吸收的源码文件。"""
    if not bundle_info or bundle_info.get("skipped"):
        return files
    removable = set(bundle_info.get("removable", []))
    outputs = bundle_info.get("outputs", [])
    return [f for f in files if f not in removable] + [f for f in outputs if f not in files]


def transform_manifest(data, target, bundle_info=None):
    """按目标浏览器与打包产物形态裁 manifest；zip/crx 共用。"""
    m = data
    if bundle_info and not bundle_info.get("skipped"):
        parts = set(bundle_info.get("contentParts", []))
        scripts = m.get("content_scripts") or []
        if scripts and isinstance(scripts[0].get("js"), list):
            scripts[0]["js"] = [x for x in scripts[0]["js"] if x not in parts or x == "content.js"]

    bg = m.get("background") or {}
    if target == "firefox" and bg.get("service_worker"):
        bg.pop("service_worker", None)
        bg["scripts"] = ["background.js"]
        m["background"] = bg
    if target == "firefox":
        m.pop("minimum_chrome_version", None)
        m.pop("declarative_net_request", None)
        perms = m.get("permissions")
        if isinstance(perms, list):
            perms = [x for x in perms if x not in ("offscreen", "declarativeNetRequest")]
            for extra in ("webRequest", "webRequestBlocking"):
                if extra not in perms:
                    perms.append(extra)
            m["permissions"] = perms
    else:
        m.pop("browser_specific_settings", None)
        if bg.get("scripts"):
            bg.pop("scripts", None)
            m["background"] = bg
    return m


def make_zip(files, out, stripped=None, target="chromium", bundle_info=None):
    """写 zip。`stripped` 非空时用剥过注释的版本（那个目录里没有的文件照旧读源码）。"""

    # 火狐包丢掉 Chromium 专有的配套文件。
    if target == "firefox":
        drop = {"offscreen.html", "offscreen.js", "lib/ua-rules.json"}
        files = [f for f in files if f not in drop]

    def source(name):
        if stripped is not None:
            p = stripped / name
            if p.is_file():
                return p
        return ROOT / name

    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as z:
        for name in files:
            if name.startswith("_locales/") and name.endswith("/messages.json"):
                loc = json.loads(source(name).read_text(encoding="utf-8"))
                z.writestr(name, json.dumps(slim_messages(loc), ensure_ascii=False, separators=(",", ":")) + "\n")
                continue
            if name != "manifest.json":
                z.write(source(name), name)
                continue
            m = json.loads(source(name).read_text(encoding="utf-8"))
            z.writestr(name, json.dumps(transform_manifest(m, target, bundle_info), ensure_ascii=False, indent=2) + "\n")
    if out.read_bytes()[:2] != b"PK":
        sys.exit("写出来的不是 zip（魔数不对）！")
    return len(files)


# ------------------------------------------------------------------ crx


def read_len(buf, i):
    b = buf[i]
    i += 1
    if b < 0x80:
        return b, i
    n = b & 0x7F
    return int.from_bytes(buf[i : i + n], "big"), i + n


def tlv(buf, i):
    """读一个 TLV，返回 (tag, value, 下一个位置)。只认简单长度。"""
    tag = buf[i]
    ln, j = read_len(buf, i + 1)
    return tag, buf[j : j + ln], j + ln


def der_len(n):
    if n < 0x80:
        return bytes([n])
    b = n.to_bytes((n.bit_length() + 7) // 8, "big")
    return bytes([0x80 | len(b)]) + b


def der_int(v):
    b = v.to_bytes((v.bit_length() + 7) // 8 or 1, "big")
    if b[0] & 0x80:
        b = b"\x00" + b
    return b"\x02" + der_len(len(b)) + b


def ext_id_from_pem(pem_path):
    """从 PKCS#8 私钥反推扩展 ID —— 就是公钥 SHA256 的前 16 字节，0-15 映射成 a-p。

    跟 Chromium 的算法一致；首次打包时也用它确认「这把钥匙还在，ID 没变」。
    """
    text = pem_path.read_text(encoding="ascii")
    der = base64.b64decode("".join(l for l in text.splitlines() if "-----" not in l))

    _, seq, _ = tlv(der, 0)  # PrivateKeyInfo
    _, _ver, idx = tlv(seq, 0)  # version（别跳过它，否则后面全错位）
    _, _algo, idx = tlv(seq, idx)  # AlgorithmIdentifier
    _, octets, _ = tlv(seq, idx)  # privateKey OCTET STRING
    _, rsa, _ = tlv(octets, 0)  # RSAPrivateKey

    pos = 0
    _, _ver, pos = tlv(rsa, pos)
    _, n, pos = tlv(rsa, pos)
    _, e, pos = tlv(rsa, pos)
    n = int.from_bytes(n, "big")
    e = int.from_bytes(e, "big")

    pub = der_int(n) + der_int(e)
    pub = b"\x30" + der_len(len(pub)) + pub
    alg = bytes.fromhex("300d06092a864886f70d0101010500")
    bits = b"\x03" + der_len(len(pub) + 1) + b"\x00" + pub
    spki = b"\x30" + der_len(len(alg) + len(bits)) + alg + bits

    digest = hashlib.sha256(spki).digest()[:16]
    return "".join(chr(97 + (b >> 4)) + chr(97 + (b & 0x0F)) for b in digest)


def crx_inner_zip(crx_path):
    data = crx_path.read_bytes()
    if data[:4] != b"Cr24":
        sys.exit("打出来的不是 crx（魔数不对）！")
    ver = int.from_bytes(data[4:8], "little")
    if ver == 3:
        hdr = int.from_bytes(data[8:12], "little")
        return data[12 + hdr :]
    pk = int.from_bytes(data[8:12], "little")
    sig = int.from_bytes(data[12:16], "little")
    return data[16 + pk + sig :]


def make_crx(files, version, out_dir, stripped=None, bundle_info=None):
    edge = next((p for p in EDGE_CANDIDATES if Path(p).is_file()), None)
    if not edge:
        sys.exit("没找到 Edge，没法打 crx（zip 已经出好了）")

    staging = out_dir / "staging"
    profile = out_dir / ".pack-profile"
    key = out_dir / "key.pem"

    shutil.rmtree(staging, ignore_errors=True)
    for name in files:
        dst = staging / name
        dst.parent.mkdir(parents=True, exist_ok=True)
        # 和 zip 用同一份内容（剥过注释的），否则 zip 和 crx 里是两个东西
        src = stripped / name if (stripped and (stripped / name).is_file()) else ROOT / name
        shutil.copy2(src, dst)

    manifest_path = staging / "manifest.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    manifest_path.write_text(
        json.dumps(transform_manifest(manifest, "chromium", bundle_info), ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )

    cmd = [edge, f"--pack-extension={staging}", "--no-message-box", f"--user-data-dir={profile}"]
    if key.is_file():
        cmd.append(f"--pack-extension-key={key}")
    subprocess.run(cmd, check=True, timeout=300)

    produced = staging.with_suffix(".crx")  # Edge 按目录名命名
    if not produced.is_file():
        sys.exit("Edge 没吐出 crx，看看上面有没有报错")
    out = out_dir / f"request-translate-{version}.crx"
    produced.replace(out)

    fresh_pem = staging.with_suffix(".pem")
    if fresh_pem.is_file() and not key.is_file():
        fresh_pem.replace(key)
        print(f"新生成签名私钥 → {key}（**别删别丢**，换钥匙就等于换一个扩展）")
    fresh_pem.unlink(missing_ok=True)

    shutil.rmtree(staging, ignore_errors=True)
    shutil.rmtree(profile, ignore_errors=True)

    # 拆开验一遍：内嵌 zip 的 CRC 全过才算真的好
    inner = zipfile.ZipFile(io.BytesIO(crx_inner_zip(out)))
    bad = inner.testzip()
    print(f"crx 版本 3，内嵌 {len(inner.infolist())} 个条目，CRC {'全通过' if bad is None else '有坏文件 ' + str(bad)}")
    if bad is not None:
        sys.exit("crx 内容坏了")

    eid = ext_id_from_pem(key)
    print(f"crx 版扩展 ID：{eid}")
    print("（和商店版的 ID 不一样，这是正常的 —— 商店的私钥在微软手里。两条路选一条走。）")
    return out


def run_tests():
    """打包前跑一遍全量测试 —— 出去了就收不回来，别带着挂掉的测试发版。
    `skip-npm` 是应急出口：测试环境和打包环境不是一台机器时（比如在别的机器上只管出包）。"""
    print("跑全量测试（npm test）…")
    r = subprocess.run(
        ["npm", "test", "--silent"],
        cwd=ROOT,
        shell=True,
        capture_output=True,
        text=True,
        # 必须显式指定：Windows 上默认用 ANSI（GBK）解码，而测试输出里有
        # 「=」「·」这类 UTF-8 字符 —— 解码线程会抛 UnicodeDecodeError，
        # 虽然不影响结论，但会刷一屏吓人的红字（kniph 2026-10-17 换环境时撞到）。
        encoding="utf-8",
        errors="replace",
        env={ **os.environ, "RT_REQUIRE_E2E": "1" },
    )
    if r.returncode != 0:
        print(r.stdout[-4000:])
        print(r.stderr[-2000:])
        sys.exit("测试没过，没有打包。")
    # 只把结论那几行打出来，全量输出刷屏没意义
    for line in (r.stdout or "").splitlines():
        if "失败" in line or "通过" in line:
            print("  " + line.strip())


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default=None, help="zip 输出路径，默认 dist/request-translate-<版本>.zip")
    ap.add_argument("--crx", action="store_true", help="顺便打一个 crx")
    ap.add_argument(
        "--skip-test", action="store_true", help="跳过打包前的全量测试（默认是要跑的）"
    )
    ap.add_argument(
        "--no-strip",
        action="store_true",
        help="包里的注释不剥（默认是剥掉的 —— 源码保留，只在包里剥）",
    )
    ap.add_argument(
        "--xpi",
        action="store_true",
        help="顺便出一个 .xpi（火狐 / AMO 用）。注意：它的 manifest 会裁成火狐形态（只留 background.scripts）",
    )
    ap.add_argument(
        "--target",
        choices=["chromium", "firefox"],
        default="chromium",
        help="zip 给谁用：chromium（Edge/Chrome，默认）或 firefox。会据此裁 manifest 的 background 段",
    )
    args = ap.parse_args()

    if not args.skip_test:
        run_tests()

    version = json.loads((ROOT / "manifest.json").read_text(encoding="utf-8"))["version"]
    # 一定要 resolve 成绝对路径 —— Edge 的 --pack-extension 不认相对路径（直接退 22）
    # 输出名跟着 target 走 —— 以前 --target firefox 会把火狐形态写进 Chromium 命名的 zip，
    # 两个包混在一起分不清（通读 §3D）。
    suffix = "-firefox" if args.target == "firefox" else ""
    out = Path(args.out) if args.out else ROOT / "dist" / f"request-translate-{version}{suffix}.zip"
    out = out.resolve()
    out.parent.mkdir(parents=True, exist_ok=True)

    source_files = collect()
    stripped = None if args.no_strip else strip_sources(source_files)
    bundle_info = None
    if stripped:
        r3 = subprocess.run(
            ["node", str(ROOT / "tools" / "bundle-pack.mjs"), str(stripped)],
            cwd=ROOT,
            capture_output=True,
            text=True,
            encoding="utf-8",
        )
        if r3.returncode != 0:
            print(r3.stdout)
            print(r3.stderr)
            sys.exit("分包失败，没有打包。")
        try:
            bundle_info = json.loads(r3.stdout.strip().splitlines()[-1])
        except (ValueError, IndexError):
            sys.exit("分包结果解析不了，没有打包。")
        if bundle_info.get("skipped"):
            print("  bundle: 跳过 (%s)" % bundle_info.get("reason", ""))
        else:
            print("  bundle: %d → %d 个文件（移除 %d 个被吸收的源码文件）" % (
                len(source_files), len(packaged_files(source_files, bundle_info)), len(bundle_info.get("removable", []))
            ))
    files = packaged_files(source_files, bundle_info)
    zip_count = make_zip(files, out, stripped, args.target, bundle_info)
    size = out.stat().st_size
    print(f"版本 {version} → {out}")
    print(f"zip：{zip_count} 个文件，{size:,} 字节（{size / 1024:.1f} KB），魔数 PK ✓")

    # 火狐包：**不能再直接拷 zip** —— 两者的 manifest 必须不同。
    #
    # 仓库里那份 manifest 只写 Chromium 的 service_worker；火狐包在出包时注入 scripts。
    # 商店/AMO 校验不接受另一种浏览器的后台字段（Edge 实测直接拒整包）。
    # 所以 zip 和 xpi 各自按自己的 target 出包，manifest 分别裁一次。
    if args.xpi:
        xpi = out.with_suffix(".xpi")
        xpi_count = make_zip(files, xpi, stripped, "firefox", bundle_info)
        xsize = xpi.stat().st_size
        if xpi.read_bytes()[:2] != b"PK":
            sys.exit("xpi 魔数不对！")
        print(f"xpi：{xpi}，{xpi_count} 个文件，{xsize:,} 字节（{xsize / 1024:.1f} KB），魔数 PK ✓")

    if args.crx:
        crx = make_crx(files, version, out.parent, stripped, bundle_info)
        csize = crx.stat().st_size
        print(f"crx：{crx}，{csize:,} 字节（{csize / 1024:.1f} KB）")


    # 收尾：删掉剥注释的临时目录（删不掉就算了，dist/ 已在 .gitignore 里）
    if stripped:
        try:
            shutil.rmtree(stripped, ignore_errors=True)
        except BaseException:
            pass


if __name__ == "__main__":
    main()
