# 导出后自检：尺寸精确、PNG 不透明、文字没有贴边（外圈没有深色墨迹）。
# 用法："C:/Program Files/Python314/python.exe" tools/store-promo/check.py
from PIL import Image
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
JOBS = [
    ("docs/store/promo-large-1400x560.png", (1400, 560)),
    ("docs/store/promo-small-440x280.png", (440, 280)),
]
BRAND = (101, 85, 143)   # 图标紫 #65558f
RING = 10                # 外圈安全边距（像素）
DARK = 140               # 亮度低于此值视为文字墨迹

ok = True
for rel, size in JOBS:
    im = Image.open(ROOT / rel)
    problems = []
    if im.size != size:
        problems.append(f"尺寸 {im.size} != {size}")
    if im.mode != "RGB":
        problems.append(f"模式 {im.mode} 不是不透明 RGB")
    rgba = im.convert("RGBA")
    if min(rgba.getchannel("A").getextrema()) < 255:
        problems.append("存在透明像素")

    px = rgba.convert("RGB").load()
    w, h = im.size
    hits = 0
    for y in range(h):
        for x in range(w):
            if RING <= x < w - RING and RING <= y < h - RING:
                continue
            r, g, b = px[x, y]
            if (r * 299 + g * 587 + b * 114) / 1000 < DARK:
                hits += 1
    if hits:
        problems.append(f"外圈 {RING}px 内有 {hits} 个深色像素（文字贴边）")

    # 图标紫是否还在（图标是主角，不能被背景吃掉）
    near = 0
    for y in range(0, h, 2):
        for x in range(0, w, 2):
            r, g, b = px[x, y]
            if abs(r - BRAND[0]) < 10 and abs(g - BRAND[1]) < 10 and abs(b - BRAND[2]) < 10:
                near += 1
    if near < 200:
        problems.append(f"图标紫像素过少（{near}），图标可能被淹没")

    print(("✓ " if not problems else "✗ ") + rel + f" {im.size} {im.mode} 图标紫采样 {near}")
    for p in problems:
        print("   ! " + p)
    ok = ok and not problems

print("自检通过" if ok else "自检未通过")
raise SystemExit(0 if ok else 1)
