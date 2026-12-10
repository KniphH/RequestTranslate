#!/usr/bin/env python3
"""重拍文档截图（docs/shots/01~04）。

01~04 是真实截图（Playwright 起 Edge 加载扩展 + 假接口），界面一改就得重拍。
  01-selection  选词 + 小按钮
  02-panel      面板出译文
  03-config     设置页配置 / 请求预览
  04-vars       变量页

为什么截图用假接口而不是真接口：
  - 不依赖网络，也不烧用户的 API 额度
  - 译文内容可控，不会把别人的数据拍进仓库
  - 页面用本地 HTTP 服务渲染一篇假文章，避免拍到真实网站的版权内容

00-overview 是设计过的首图，不在这里画：源码在 tools/store-promo/overview/，
用 `node tools/store-promo/overview/shoot.mjs` 出图。

要求：playwright-core（已有）、Edge（已有）

用法：  python tools/make-shots.py
"""

import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def run_shots():
    script = ROOT / "tools" / "shots-impl.mjs"
    if not script.is_file():
        sys.exit("缺 " + str(script))
    r = subprocess.run(["node", str(script)], cwd=str(ROOT),
                       capture_output=True, text=True,
                       encoding="utf-8", errors="replace")
    print((r.stdout or "").strip())
    if r.returncode != 0:
        print((r.stderr or "")[-1500:])
        sys.exit("截图失败")


def main():
    print("拍截图 …")
    run_shots()


if __name__ == "__main__":
    main()
