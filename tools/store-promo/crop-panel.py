# 从真实面板截图 docs/shots/02-panel.png 裁出「扩展面板」本体，供 promo-large.html 直接引用。
# 宣传图里凡是表现面板/译文的画面都必须来自这张真实截图，不许在 HTML 里手写假 UI。
# 用法："C:/Program Files/Python314/python.exe" tools/store-promo/crop-panel.py
from PIL import Image
import numpy as np
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
SRC = ROOT / "docs" / "shots" / "02-panel.png"
OUT = HERE / "panel-crop.png"

# 面板在 2560×1600 截图里的像素包围盒（自动探测：连续深色大块）。
DARK = 45          # 亮度低于此值算面板底色
MIN_RUN = 600      # 一行里至少这么长的连续深色才算面板


def runs(mask):
    d = np.diff(np.concatenate(([0], mask.astype(int), [0])))
    return list(zip(np.where(d == 1)[0], np.where(d == -1)[0]))


im = Image.open(SRC).convert("RGB")
a = np.asarray(im).astype(int)
lum = (a[:, :, 0] * 299 + a[:, :, 1] * 587 + a[:, :, 2] * 114) / 1000
dark = lum < DARK

rows = [max(runs(dark[y]), key=lambda t: t[1] - t[0]) if dark[y].any() else (0, 0)
        for y in range(dark.shape[0])]
lens = np.array([e - s for s, e in rows])
ys = int(np.where(lens > MIN_RUN)[0].min())
ye = int(np.where(lens > MIN_RUN)[0].max())

band = dark[ys:ye + 1, :]
cols = np.where(band.sum(0) > (ye - ys) * 0.8)[0]
xs, xe = int(cols.min()), int(cols.max())

box = (xs, ys, xe + 1, ye + 1)
crop = im.crop(box)
crop.save(OUT, optimize=True)

# 自检：裁出来的必须整块是面板（绝大部分是深色），不能把网页背景带进来。
ca = np.asarray(crop).astype(int)
cl = (ca[:, :, 0] * 299 + ca[:, :, 1] * 587 + ca[:, :, 2] * 114) / 1000
print(f"{SRC.name} 面板包围盒 {box} → {crop.size[0]}×{crop.size[1]}")
print(f"  深色占比 {float((cl < DARK).mean()):.3f} → {OUT.relative_to(ROOT)}")
