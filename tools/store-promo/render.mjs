// 导出商店宣传图：用系统 Edge + playwright-core 打开 tools/store-promo/*.html，
// 按精确尺寸截图覆盖 docs/store/promo-*.png，并顺带量一遍文字包围盒。
//
// 用法：node tools/store-promo/render.mjs            （导出两张）
//       node tools/store-promo/render.mjs --dry      （只量版式，不写 PNG）
import { createRequire } from "module";
import { fileURLToPath, pathToFileURL } from "url";
import { dirname, join } from "path";
import { writeFileSync } from "fs";

const require = createRequire(import.meta.url);
const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..", "..").replace(/\\/g, "/");
const { chromium } = require(join(ROOT, "node_modules/playwright-core"));

const DRY = process.argv.includes("--dry");
const EDGE = "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";

const JOBS = [
  { html: "promo-large.html", out: "docs/store/promo-large-1400x560.png", w: 1400, h: 560 },
  { html: "promo-small.html", out: "docs/store/promo-small-440x280.png", w: 440, h: 280 },
];

// 在页面里量：所有可见文字节点的包围盒、是否越出画布、是否被父容器裁掉。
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
    // 文字是否被最近的 overflow:hidden 祖先裁掉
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
  return out;
}

const browser = await chromium.launch({ executablePath: EDGE, headless: true });
const report = {};
let bad = 0;

for (const job of JOBS) {
  const ctx = await browser.newContext({
    viewport: { width: job.w, height: job.h },
    deviceScaleFactor: 1,
  });
  const page = await ctx.newPage();
  await page.goto(pathToFileURL(join(HERE, job.html)).href);
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(200);

  const boxes = await page.evaluate(measure);
  const issues = boxes.filter((b) => b.outOfCanvas || b.clipped);
  // 整体留白：所有文字 + 主要块的最外沿离画布边缘多远
  const extent = await page.evaluate(() => {
    const cb = document.getElementById("shot").getBoundingClientRect();
    const sel = [".brand", ".headline", ".sub", ".points", ".pick", ".card", ".panel"];
    const rects = sel.map((s) => document.querySelector(s)).filter(Boolean)
      .map((el) => el.getBoundingClientRect());
    const minX = Math.min(...rects.map((r) => r.left)) - cb.left;
    const minY = Math.min(...rects.map((r) => r.top)) - cb.top;
    const maxX = cb.right - Math.max(...rects.map((r) => r.right));
    const maxY = cb.bottom - Math.max(...rects.map((r) => r.bottom));
    return { left: +minX.toFixed(1), top: +minY.toFixed(1),
             right: +maxX.toFixed(1), bottom: +maxY.toFixed(1) };
  });
  report[job.out] = { size: [job.w, job.h], textBoxes: boxes.length, margins: extent, issues };
  for (const b of issues) {
    bad++;
    console.log(`  ! ${job.html} 「${b.text}」 ${b.outOfCanvas ? "越出画布" : "被容器裁切"} ` +
                `[${b.x},${b.y} ${b.w}×${b.h}]`);
  }

  if (!DRY) {
    await page.locator("#shot").screenshot({ path: join(ROOT, job.out), type: "png" });
    console.log(`  ✓ ${job.out} (${job.w}×${job.h}, ${boxes.length} 段文字, ${issues.length} 处问题)`);
  } else {
    console.log(`  · ${job.html} (${boxes.length} 段文字, ${issues.length} 处问题)`);
  }
  console.log(`    留白 上${extent.top} 下${extent.bottom} 左${extent.left} 右${extent.right}`);
  await ctx.close();
}

await browser.close();
writeFileSync(join(HERE, "last-report.json"), JSON.stringify(report, null, 2));
console.log(bad ? `共 ${bad} 处版式问题` : "版式检查通过");
process.exit(bad ? 1 : 0);
