// 生成 docs/shots/00-overview.png（1600×900，不透明）。
// 用法：node tools/store-promo/overview/shoot.mjs [--check]
import { createRequire } from "module";
import { homedir } from "os";
import { join, dirname } from "path";
import { fileURLToPath, pathToFileURL } from "url";
import fs from "fs";

const require = createRequire(import.meta.url);
const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..", "..", "..");
const OUT = join(ROOT, "docs", "shots", "00-overview.png");
const HTML = join(HERE, "overview.html");

const { chromium } = require(join(homedir(), ".workbuddy/binaries/node/workspace/node_modules/playwright-core"));

const browser = await chromium.launch({
  executablePath: "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  headless: true,
});
const page = await browser.newPage({
  viewport: { width: 1600, height: 900 },
  deviceScaleFactor: 1,
  colorScheme: "light",
});
await page.goto(pathToFileURL(HTML).href, { waitUntil: "load" });
await page.evaluate(() => document.fonts.ready);
await page.waitForTimeout(400);

await page.screenshot({ path: OUT, clip: { x: 0, y: 0, width: 1600, height: 900 } });
console.log("wrote", OUT, fs.statSync(OUT).size, "bytes");

if (process.argv.includes("--check")) {
  // 自检：尺寸、是否带透明通道、有没有元素溢出画布
  const info = await page.evaluate(() => {
    const c = document.getElementById("shot").getBoundingClientRect();
    const bad = [];
    for (const el of document.querySelectorAll("#shot *")) {
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      if (r.left < c.left - 0.5 || r.top < c.top - 0.5 || r.right > c.right + 0.5 || r.bottom > c.bottom + 0.5) {
        bad.push((el.className || el.tagName) + " " + JSON.stringify([r.left, r.top, r.right, r.bottom].map(Math.round)));
      }
    }
    return { canvas: [c.width, c.height], overflow: bad };
  });
  console.log("canvas", info.canvas, "overflow", info.overflow.length ? info.overflow : "none");
}

await browser.close();
