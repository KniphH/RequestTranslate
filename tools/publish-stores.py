#!/usr/bin/env python3
"""把发版产物提交到 Edge 加载项与 Firefox AMO。

用法：
    python tools/publish-stores.py --check                     # 只验凭据，不传任何东西
    python tools/publish-stores.py --all                       # 两个商店都传（版本号从 manifest 读）
    python tools/publish-stores.py --edge-only dist/request-translate-1.3.5.zip
    python tools/publish-stores.py --amo-only dist/request-translate-1.3.5.xpi \
        --source dist/request-translate-1.3.5-SOURCE.zip

凭据（命令行 > 环境变量 > --env-file，后者默认 C:/Users/.../store-keys.env 由调用方指定）：
    EDGE_CLIENT_ID / EDGE_API_KEY / EDGE_PRODUCT_ID
    AMO_JWT_ISSUER / AMO_JWT_SECRET / AMO_ADDON_ID

两点必须清楚的边界：
  * 这是「提交审核」，不是「上架」。Edge 审核按天算，AMO 更新版通常 24 小时内。
  * Edge 侧只能换包 + 写审核备注；改描述、截图、权限仍然要回 Partner Center 手工做。
    首次上架也必须走 Partner Center —— 这个脚本只对「已存在的扩展」有效。

幂等：同一版本重复提交，Edge 返回 409、AMO 返回 409 / 400 已存在，
脚本按「已提交过」处理并退出 0，方便 release 重跑。

只依赖标准库（urllib / hmac / hashlib），不引入 requests —— 与本仓库「工具链零依赖」一致。
"""

import argparse
import base64
import hashlib
import hmac
import io
import json
import os
import sys
import time
import urllib.error
import urllib.request
import uuid
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
EDGE_API = "https://api.addons.microsoftedge.microsoft.com/v1"
AMO_API = "https://addons.mozilla.org/api/v5"


# ---------- 基础设施 ----------

def die(msg):
    print(f"错误：{msg}", file=sys.stderr)
    sys.exit(1)


def log(msg):
    print(msg, flush=True)


def load_env_file(path):
    env = {}
    p = Path(path)
    if not p.exists():
        die(f"凭据文件不存在：{p}")
    for line in p.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        env[k.strip()] = v.strip()
    return env


def credential(args, name):
    if getattr(args, name.lower(), None):
        return getattr(args, name.lower())
    if os.environ.get(name):
        return os.environ[name]
    if args.env_file:
        return load_env_file(args.env_file).get(name) or None
    return None


def need(args, *names):
    out = [credential(args, n) for n in names]
    missing = [n for n, v in zip(names, out) if not v]
    if missing:
        die(f"缺少凭据：{', '.join(missing)}（命令行 / 环境变量 / --env-file 都没找到）")
    return out


def http(method, url, headers=None, body=None, timeout=60, retries=2):
    """返回 (status, headers, body_bytes)。HTTP 错误码不抛异常，交给调用方判断。"""
    headers = dict(headers or {})
    for attempt in range(retries + 1):
        req = urllib.request.Request(url, data=body, headers=headers, method=method)
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return r.status, dict(r.headers), r.read()
        except urllib.error.HTTPError as e:
            return e.code, dict(e.headers), e.read()
        except (urllib.error.URLError, TimeoutError) as e:
            if attempt == retries:
                die(f"网络请求失败（{method} {url}）：{e}")
            time.sleep(2 * (attempt + 1))
    raise AssertionError("unreachable")


def json_body(raw):
    try:
        return json.loads(raw.decode("utf-8", "replace") or "{}")
    except json.JSONDecodeError:
        return {}


def multipart(fields, files):
    """fields: {name: str}；files: {name: (filename, path)}。返回 (content_type, body)。"""
    boundary = "----rt" + uuid.uuid4().hex
    buf = io.BytesIO()
    for k, v in fields.items():
        buf.write(f"--{boundary}\r\n".encode())
        buf.write(f'Content-Disposition: form-data; name="{k}"\r\n\r\n'.encode())
        buf.write(str(v).encode("utf-8"))
        buf.write(b"\r\n")
    for k, (filename, path) in files.items():
        data = Path(path).read_bytes()
        buf.write(f"--{boundary}\r\n".encode())
        buf.write(f'Content-Disposition: form-data; name="{k}"; filename="{filename}"\r\n'.encode())
        buf.write(b"Content-Type: application/octet-stream\r\n\r\n")
        buf.write(data)
        buf.write(b"\r\n")
    buf.write(f"--{boundary}--\r\n".encode())
    return f"multipart/form-data; boundary={boundary}", buf.getvalue()


def manifest_version(of_zip=None):
    """仓库里的版本，或某个包内 manifest 的版本 —— 用来挡住「tag 与 manifest 不一致」。"""
    if of_zip:
        with zipfile.ZipFile(of_zip) as z:
            return json.loads(z.read("manifest.json").decode("utf-8-sig"))["version"]
    return json.loads((ROOT / "manifest.json").read_text(encoding="utf-8-sig"))["version"]


# ---------- Microsoft Edge ----------

def edge_headers(client_id, api_key):
    return {"Authorization": f"ApiKey {api_key}", "X-ClientID": client_id}


def edge_operation_id(resp_headers):
    loc = resp_headers.get("Location") or resp_headers.get("location") or ""
    return loc.rstrip("/").split("/")[-1] if loc else ""


def edge_wait(pid, hdr, operation_id, label, limit=90, interval=5):
    url = f"{EDGE_API}/products/{pid}/submissions/{label}/operations/{operation_id}"
    for i in range(limit):
        status, _, raw = http("GET", url, headers=hdr)
        if status == 401 or status == 403:
            die("Edge 凭据被拒（401/403）—— API key 可能已过期，去 Partner Center 重建")
        data = json_body(raw)
        state = data.get("status", "")
        if state in ("Succeeded", "Failed"):
            if state == "Failed":
                die(f"Edge {label} 失败：{json.dumps(data, ensure_ascii=False)[:600]}")
            return data
        if i and i % 6 == 0:
            log(f"  …{label} 处理中（{state or status}）")
        time.sleep(interval)
    # 202 已经代表提交被接受，operation 查不到多半是节点缓存/索引延迟（实测遇到过 404 刷到超时，
    # 但后台其实已经成功了）。这里只警告，不当失败，免得 CI 误报、也免得重复提交。
    log(f"  …{label} 的 operation 状态未取到（{operation_id}），按已接受处理，去 Partner Center 复核")
    return {}


def edge_publish(args, zip_path, version, notes):
    pid, cid, key = need(args, "EDGE_PRODUCT_ID", "EDGE_CLIENT_ID", "EDGE_API_KEY")
    hdr = edge_headers(cid, key)

    log(f"[Edge] 上传 {Path(zip_path).name}（{Path(zip_path).stat().st_size} 字节）")
    up_hdr = dict(hdr)
    up_hdr["Content-Type"] = "application/zip"
    status, resp_h, raw = http(
        "POST",
        f"{EDGE_API}/products/{pid}/submissions/draft/package",
        headers=up_hdr,
        body=Path(zip_path).read_bytes(),
        timeout=300,
    )
    if status == 401 or status == 403:
        die("Edge 凭据被拒（401/403）—— API key 可能已过期")
    if status == 409:
        log("[Edge] 该版本已提交过（409），跳过")
        return
    if status not in (200, 201, 202):
        die(f"Edge 上传被拒（{status}）：{raw.decode('utf-8', 'replace')[:600]}")

    op = edge_operation_id(resp_h)
    if op:
        edge_wait(pid, hdr, op, "draft/package")
    log("[Edge] 包已上传，提交审核")

    submit = json.dumps({"notes": notes or f"自动提交 {version}"}, ensure_ascii=False).encode()
    status, resp_h, raw = http(
        "POST",
        f"{EDGE_API}/products/{pid}/submissions",
        headers={**hdr, "Content-Type": "application/json"},
        body=submit,
    )
    if status == 409:
        log("[Edge] 审核已在进行中（409），跳过")
        return
    if status not in (200, 202):
        die(f"Edge 提交被拒（{status}）：{raw.decode('utf-8', 'replace')[:600]}")
    op = edge_operation_id(resp_h)
    if op:
        edge_wait(pid, hdr, op, "submissions")
    log(f"[Edge] 已提交审核，版本 {version}")


def edge_check(args):
    pid, cid, key = need(args, "EDGE_PRODUCT_ID", "EDGE_CLIENT_ID", "EDGE_API_KEY")
    hdr = edge_headers(cid, key)
    probe = f"{EDGE_API}/products/{pid}/submissions/operations/{uuid.UUID(int=0)}"
    status, _, raw = http("GET", probe, headers=hdr)
    if status in (401, 403):
        die(f"Edge 凭据无效（{status}）：{raw.decode('utf-8', 'replace')[:300]}")
    log(f"[Edge] 凭据可用（探测返回 {status}，404 表示产品存在、只是 operation 不存在）")


# ---------- Firefox AMO ----------

def b64url(raw):
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode()


def amo_token(issuer, secret):
    """AMO 用 HS256 JWT：iss/jti/iat/exp。有效期给 5 分钟，够一次上传。"""
    now = int(time.time())
    header = b64url(json.dumps({"alg": "HS256", "typ": "JWT"}).encode())
    payload = b64url(
        json.dumps({"iss": issuer, "jti": uuid.uuid4().hex, "iat": now, "exp": now + 300}).encode()
    )
    signing_input = f"{header}.{payload}".encode()
    sig = hmac.new(secret.encode(), signing_input, hashlib.sha256).digest()
    return f"{header}.{payload}.{b64url(sig)}"


def amo_headers(issuer, secret):
    return {"Authorization": f"JWT {amo_token(issuer, secret)}"}


def amo_wait(issuer, secret, upload_uuid, limit=60, interval=3):
    # 每次请求现签一个 token：AMO 校验排队可能超过 token 有效期（实测 5 分钟不够），
    # 一次性签好复用会踩「Signature has expired」。
    url = f"{AMO_API}/addons/upload/{upload_uuid}/"
    for i in range(limit):
        status, _, raw = http("GET", url, headers=amo_headers(issuer, secret))
        if status != 200:
            die(f"AMO 查询上传状态失败（{status}）：{raw.decode('utf-8', 'replace')[:400]}")
        data = json_body(raw)
        if data.get("processed"):
            if not data.get("valid", True):
                detail = data.get("validation") or data.get("error") or data
                die(f"AMO 校验未通过：{json.dumps(detail, ensure_ascii=False)[:900]}")
            return data
        if i and i % 5 == 0:
            log("  …AMO 校验中")
        time.sleep(interval)
    die(f"AMO 校验等待超时：{upload_uuid}")


def amo_publish(args, xpi_path, source_path, version, notes, approval_notes):
    addon, issuer, secret = need(args, "AMO_ADDON_ID", "AMO_JWT_ISSUER", "AMO_JWT_SECRET")

    if not source_path:
        log("[AMO] 没给源码包 —— 压缩过的代码需要附源码，否则审核会退回")
    files = {"upload": (Path(xpi_path).name, xpi_path)}
    if source_path:
        files["source"] = (Path(source_path).name, source_path)
    ctype, body = multipart({"channel": "listed"}, files)
    log(f"[AMO] 上传 {Path(xpi_path).name}" + (f" + {Path(source_path).name}" if source_path else ""))
    status, _, raw = http(
        "POST",
        f"{AMO_API}/addons/upload/",
        headers={**amo_headers(issuer, secret), "Content-Type": ctype},
        body=body,
    )
    if status in (401, 403):
        die("AMO 凭据被拒（401/403）—— 检查 JWT issuer / secret")
    if status not in (200, 201, 202):
        die(f"AMO 上传被拒（{status}）：{raw.decode('utf-8', 'replace')[:600]}")
    upload_uuid = json_body(raw).get("uuid")
    if not upload_uuid:
        die(f"AMO 上传没返回 uuid：{raw.decode('utf-8', 'replace')[:400]}")
    amo_wait(issuer, secret, upload_uuid)
    log("[AMO] 校验通过，创建版本")

    payload = {"upload": upload_uuid}
    if notes:
        payload["release_notes"] = {"zh-CN": notes, "en-US": notes}
    if approval_notes:
        payload["approval_notes"] = approval_notes
    status, _, raw = http(
        "POST",
        f"{AMO_API}/addons/addon/{addon}/versions/",
        headers={**amo_headers(issuer, secret), "Content-Type": "application/json"},
        body=json.dumps(payload, ensure_ascii=False).encode(),
    )
    if status == 409:
        log(f"[AMO] 版本 {version} 已存在（409），跳过")
        return
    if status == 400 and "already" in raw.decode("utf-8", "replace").lower():
        log(f"[AMO] 版本 {version} 已存在，跳过")
        return
    if status not in (200, 201, 202):
        die(f"AMO 建版本被拒（{status}）：{raw.decode('utf-8', 'replace')[:700]}")
    log(f"[AMO] 已提交审核，版本 {version}")


def amo_check(args):
    addon, issuer, secret = need(args, "AMO_ADDON_ID", "AMO_JWT_ISSUER", "AMO_JWT_SECRET")
    status, _, raw = http("GET", f"{AMO_API}/addons/addon/{addon}/", headers=amo_headers(issuer, secret))
    if status in (401, 403):
        die(f"AMO 凭据无效（{status}）：{raw.decode('utf-8', 'replace')[:300]}")
    if status == 404:
        die(f"AMO 上找不到 {addon} —— GUID 不对，或者这个扩展还没在 AMO 上架")
    data = json_body(raw)
    log(f"[AMO] 凭据可用；当前最新版本 {data.get('current_version', {}).get('version', '未知')}")


# ---------- 主流程 ----------

def main():
    ap = argparse.ArgumentParser(description="提交 Edge / AMO 商店审核（只提交，不上架）")
    ap.add_argument("--check", action="store_true", help="只验凭据")
    ap.add_argument("--all", action="store_true", help="两个商店都提交")
    ap.add_argument("--edge-only", action="store_true", help="只提交 Edge")
    ap.add_argument("--amo-only", action="store_true", help="只提交 AMO")
    ap.add_argument("--zip", help="Edge 用的 zip，默认 dist/request-translate-<版本>.zip")
    ap.add_argument("--xpi", help="AMO 用的 xpi，默认 dist/request-translate-<版本>.xpi")
    ap.add_argument("--source", help="AMO 源码包，默认 dist/request-translate-<版本>-SOURCE.zip")
    ap.add_argument("--notes", default="", help="提交说明 / release notes（纯文本）")
    ap.add_argument("--notes-file", help="从文件读 release notes")
    ap.add_argument("--approval-notes", default="", help="AMO 审核员可见的说明（可选）")
    ap.add_argument("--expect-version", help="期望版本，与 manifest 不符就退出")
    ap.add_argument("--env-file", help="凭据文件（KEY=VALUE 一行一个）")
    # 也允许直接命令行给凭据
    for k in ("edge_product_id", "edge_client_id", "edge_api_key", "amo_addon_id", "amo_jwt_issuer", "amo_jwt_secret"):
        ap.add_argument("--" + k.replace("_", "-"), dest=k)
    args = ap.parse_args()

    if args.notes_file:
        args.notes = Path(args.notes_file).read_text(encoding="utf-8").strip()

    if args.check:
        edge_check(args)
        amo_check(args)
        return

    version = manifest_version()
    if args.expect_version and args.expect_version != version:
        die(f"版本不一致：manifest 是 {version}，期望 {args.expect_version}")
    log(f"版本 {version}")

    # 不给任何开关时两边都提交；给了就按给的来
    do_edge = args.all or args.edge_only or not (args.amo_only)
    do_amo = args.all or args.amo_only or not (args.edge_only)

    if do_edge:
        zip_path = Path(args.zip or ROOT / "dist" / f"request-translate-{version}.zip")
        if not zip_path.exists():
            die(f"找不到 Edge 包：{zip_path}")
        inside = manifest_version(zip_path)
        if inside != version:
            die(f"包内版本 {inside} 与仓库 {version} 不一致，先重新打包")
        edge_publish(args, zip_path, version, args.notes)

    if do_amo:
        xpi_path = Path(args.xpi or ROOT / "dist" / f"request-translate-{version}.xpi")
        if not xpi_path.exists():
            die(f"找不到 AMO 包：{xpi_path}（pack.py --xpi 才会出）")
        source_path = Path(args.source or ROOT / "dist" / f"request-translate-{version}-SOURCE.zip")
        if not source_path.exists():
            log(f"提示：源码包不存在（{source_path}），用 pack-source.py 生成后重跑更稳")
            source_path = None
        amo_publish(args, xpi_path, source_path, version, args.notes, args.approval_notes)

    log("完成：已提交，等商店审核")


if __name__ == "__main__":
    main()