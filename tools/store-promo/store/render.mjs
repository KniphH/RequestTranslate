// 导出商店详情页截图：用系统 Edge + playwright-core 打开 tools/store-promo/store/shot-*.html，
// 按精确 1280×800 截图覆盖 docs/store/shot-*.png，并顺带量版式（文字越界/裁切/重叠、截图是否等比）。
//
// 用法：node tools/store-promo/store/render.mjs         （导出四张）
//       node tools/store-promo/store/render.mjs --dry   （只量版式，不写 PNG）
import { createRequire } from "module";
import { fileURLToPath, pathToFileURL } from "url";
import { dirname, join } from "path";
import { readFileSync, writeFileSync } from "fs";

const require = createRequire(import.meta.url);
const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..", "..", "..").replace(/\\/g, "/");
const { chromium } = require(join(ROOT, "node_modules/playwright-core"));

const DRY = process.argv.includes("--dry");
const EDGE = "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
const W = 1280, H = 800;

const JOBS = [
  { html: "shot-1.html", out: "docs/store/shot-1-selection.png" },
  { html: "shot-2.html", out: "docs/store/shot-2-panel.png" },
  { html: "shot-3.html", out: "docs/store/shot-3-config.png" },
  { html: "shot-4.html", out: "docs/store/shot-4-vars.png" },
];

// 在页面里量：文字包围盒、是否越出画布、是否被祖先裁掉、截图是否等比。
function measure() {
  const canvas = document.getElementById("shot");
  const cb = canvas.getBoundingClientRect();
  const out = [];
  const walker = document.createTreeWalker(canvas, NodeFilter.SHOW_TEXT);
  let n;
  while ((n = walker.nextNode())) {
    if (!n.nodeValue.trim()) continue;
    const el = n.parentElement;
    const cs = getComputedStyle(el);
    if (cs.visibility === "hidden" || cs.display === "none") continue;
    const range = document.createRange();
    range.selectNodeContents(n);
    const r = range.getBoundingClientRect();
    if (!r.width || !r.height) continue;
    let clipped = false, p = el;
    while (p && p !== canvas) {
      const pcs = getComputedStyle(p);
      if (pcs.overflow !== "visible" || pcs.overflowX !== "visible") {
        const pr = p.getBoundingClientRect();
        if (r.right > pr.right + 0.6 || r.left < pr.left - 0.6 ||
            r.bottom > pr.bottom + 0.6 || r.top < pr.top - 0.6) clipped = true;
      }
      p = p.parentElement;
    }
    out.push({
      text: n.nodeValue.trim().slice(0, 26),
      x: +r.left.toFixed(1), y: +r.top.toFixed(1),
      w: +r.width.toFixed(1), h: +r.height.toFixed(1),
      outOfCanvas: r.left < cb.left + 0.6 || r.top < cb.top + 0.6 ||
                   r.right > cb.right - 0.6 || r.bottom > cb.bottom - 0.6,
      clipped,
    });
  }
  // 文字两两重叠
  const overlaps = [];
  for (let i = 0; i < out.length; i++) {
    for (let j = i + 1; j < out.length; j++) {
      const a = out[i], b = out[j];
      if (a.x < b.x + b.w - 0.6 && b.x < a.x + a.w - 0.6 &&
          a.y < b.y + b.h - 0.6 && b.y < a.y + a.h - 0.6) {
        overlaps.push([a.text, b.text]);
      }
    }
  }
  // 截图：渲染宽高比 vs 源图宽高比（差超过 0.2% 视为拉伸）
  const img = document.querySelector(".win img");
  const ir = img.getBoundingClientRect();
  const win = document.querySelector(".win").getBoundingClientRect();
  const nat = img.naturalWidth / img.naturalHeight;
  const ren = ir.width / ir.height;
  return {
    text: out, overlaps,
    shot: {
      natural: [img.naturalWidth, img.naturalHeight],
      rendered: [+ir.width.toFixed(2), +ir.height.toFixed(2)],
      scaleErr: +(Math.abs(nat - ren) / nat * 100).toFixed(4),
      coversWindow:
        ir.left <= win.left + 0.6 && ir.top <= win.top + 0.6 &&
        ir.right >= win.right - 0.6 && ir.bottom >= win.bottom - 0.6,
      window: [+win.width.toFixed(1), +win.height.toFixed(1)],
    },
  };
}

// 读 PNG 头：宽高 + 颜色类型（2 = 不透明 RGB，6 = 带 alpha）
function pngInfo(path) {
  const b = readFileSync(path);
  return {
    width: b.readUInt32BE(16),
    height: b.readUInt32BE(20),
    bitDepth: b[24],
    colorType: b[25],
  };
}

const browser = await chromium.launch({ executablePath: EDGE, headless: true });
const report = {};
let bad = 0;

for (const job of JOBS) {
  const ctx = await browser.newContext({ viewport: { width: W, height: H }, deviceScaleFactor: 1 });
  const page = await ctx.newPage();
  await page.goto(pathToFileURL(join(HERE, job.html)).href);
  await page.evaluate(async () => {
    await document.fonts.ready;
    await Promise.all([...document.images].map((i) => i.decode()));
  });
  await page.waitForTimeout(200);

  const m = await page.evaluate(measure);
  const issues = m.text.filter((b) => b.outOfCanvas || b.clipped);
  if (m.shot.scaleErr > 0.2) issues.push({ text: "截图比例被拉伸", outOfCanvas: false, clipped: false });
  if (!m.shot.coversWindow) issues.push({ text: "截图没铺满窗口", outOfCanvas: false, clipped: false });
  for (const [a, b] of m.overlaps) issues.push({ text: `「${a}」与「${b}」重叠`, outOfCanvas: false, clipped: false });

  report[job.out] = { size: [W, H], textBoxes: m.text.length, shot: m.shot, issues };
  for (const b of issues) {
    bad++;
    console.log(`  ! ${job.html} 「${b.text}」 ${b.outOfCanvas ? "越出画布" : b.clipped ? "被容器裁切" : "版式问题"} ` +
                `[${b.x ?? "-"},${b.y ?? "-"} ${b.w ?? "-"}×${b.h ?? "-"}]`);
  }

  if (!DRY) {
    await page.locator("#shot").screenshot({ path: join(ROOT, job.out), type: "png" });
    const info = pngInfo(join(ROOT, job.out));
    const okSize = info.width === W && info.height === H;
    const opaque = info.colorType === 2;
    if (!okSize || !opaque) {
      bad++;
      console.log(`  ! ${job.out} PNG 头 ${info.width}×${info.height} colorType=${info.colorType}`);
    }
    report[job.out].png = info;
    console.log(`  ✓ ${job.out} (${info.width}×${info.height}, colorType=${info.colorType}, ` +
                `${m.text.length} 段文字, ${issues.length} 处问题, 缩放误差 ${m.shot.scaleErr}%)`);
  } else {
    console.log(`  · ${job.html} (${m.text.length} 段文字, ${issues.length} 处问题, 缩放误差 ${m.shot.scaleErr}%)`);
  }
  await ctx.close();
}

await browser.close();
writeFileSync(join(HERE, "last-report.json"), JSON.stringify(report, null, 2));
console.log(bad ? `共 ${bad} 处版式问题` : "版式检查通过");
process.exit(bad ? 1 : 0);
