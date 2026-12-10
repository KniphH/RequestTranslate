#!/usr/bin/env python3
"""生成商店图标 docs/store/logo-300.png。

仓库里的扩展图标只有 128px，商店要求 300×300；这里按原始比例放大，
不重绘图形（图标本体在 icons/，改动请改那边）。

用法：  python tools/make-logo.py
"""

from pathlib import Path

from PIL import Image

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "docs" / "store" / "logo-300.png"


def main():
    OUT.parent.mkdir(parents=True, exist_ok=True)
    im = Image.open(ROOT / "icons" / "icon128.png").convert("RGBA")
    im.resize((300, 300), Image.LANCZOS).save(OUT, optimize=True)
    print("  logo-300.png  %s" % format(OUT.stat().st_size, ","))


if __name__ == "__main__":
    main()
