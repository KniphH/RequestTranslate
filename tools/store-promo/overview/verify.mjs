// 自检：1) 输出 PNG 的尺寸 / 是否有透明像素；2) 矢量重绘的图标与 icons/icon128.png 的像素差。
// 用法：node tools/store-promo/overview/verify.mjs
import { createRequire } from "module";
import { homedir } from "os";
import { join, dirname } from "path";
import { fileURLToPath, pathToFileURL } from "url";
import fs from "fs";
import zlib from "zlib";

const require = createRequire(import.meta.url);
const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..", "..", "..");
const { chromium } = require(join(homedir(), ".workbuddy/binaries/node/workspace/node_modules/playwright-core"));

function readPng(p) {
  const b = fs.readFileSync(p);
  let o = 8, w, h, ct, idat = [];
  while (o < b.length) {
    const len = b.readUInt32BE(o);
    const tag = b.slice(o + 4, o + 8).toString();
    if (tag === "IHDR") { w = b.readUInt32BE(o + 8); h = b.readUInt32BE(o + 12); ct = b[o + 17]; }
    if (tag === "IDAT") idat.push(b.slice(o + 8, o + 8 + len));
    o += 12 + len;
  }
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const bpp = ct === 6 ? 4 : 3, stride = w * bpp;
  const out = Buffer.alloc(h * stride);
  let prev = Buffer.alloc(stride);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)];
    const line = raw.slice(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? out[y * stride + i - bpp] : 0, bb = prev[i], c = i >= bpp ? prev[i - bpp] : 0;
      let v = line[i];
      switch (f) {
        case 1: v += a; break;
        case 2: v += bb; break;
        case 3: v += (a + bb) >> 1; break;
        case 4: { const pp = a + bb - c, pa = Math.abs(pp - a), pb = Math.abs(pp - bb), pc = Math.abs(pp - c); v += (pa <= pb && pa <= pc) ? a : (pb <= pc ? bb : c); }
      }
      out[y * stride + i] = v & 255;
    }
    prev = out.slice(y * stride, (y + 1) * stride);
  }
  return { w, h, ct, bpp, px: (x, y) => { const i = (y * w + x) * bpp; return [out[i], out[i + 1], out[i + 2], bpp === 4 ? out[i + 3] : 255]; } };
}

// ── 1) 成品 PNG ───────────────────────────────
const shot = readPng(join(ROOT, "docs", "shots", "00-overview.png"));
let minA = 255, transparent = 0;
for (let y = 0; y < shot.h; y++) for (let x = 0; x < shot.w; x++) {
  const a = shot.px(x, y)[3];
  if (a < minA) minA = a;
  if (a < 255) transparent++;
}
console.log(`成品: ${shot.w}×${shot.h} colorType=${shot.ct} 最小alpha=${minA} 非不透明像素=${transparent}`);

// ── 2) 图标矢量重绘 vs icons/icon128.png ──────
const SVG = [
  '<!doctype html><meta charset="utf-8"><body style="margin:0;background:transparent">',
  '<svg width="128" height="128" viewBox="0 0 128 128" xmlns="http://www.w3.org/2000/svg">',
  '<rect width="128" height="128" rx="40" fill="#65558f"/>',
  '<path transform="translate(17.05 17.05) scale(5.161)" fill="#fff" stroke="#fff"',
  ' stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round" paint-order="stroke"',
  ' d="M4.4 6.5h7M13.7 6.5l-2.9-1.9v3.8zM13.6 11.5h-7M4.3 11.5l2.9 1.9V9.6z"/></svg></body>',
].join("");
const tmpHtml = join(HERE, "_icon-check.html");
const tmpPng = join(HERE, "_icon-check.png");
fs.writeFileSync(tmpHtml, SVG);

const browser = await chromium.launch({
  executablePath: "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  headless: true,
});
const page = await browser.newPage({ viewport: { width: 400, height: 400 }, deviceScaleFactor: 1 });
await page.goto(pathToFileURL(tmpHtml).href);
await page.waitForTimeout(300);
const buf = await page.screenshot({ omitBackground: true, clip: { x: 0, y: 0, width: 128, height: 128 } });
await browser.close();
fs.writeFileSync(tmpPng, buf);

const real = readPng(join(ROOT, "icons", "icon128.png"));
const mine = readPng(tmpPng);
let sum = 0, max = 0, big = 0, n = 0;
for (let y = 0; y < 128; y++) for (let x = 0; x < 128; x++) {
  const a = real.px(x, y), b = mine.px(x, y);
  const d = ((Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]) + Math.abs(a[2] - b[2])) / 3) * (Math.abs(a[3] - b[3]) / 255);
  sum += d; if (d > max) max = d; if (d > 24) big++; n++;
}
console.log(`图标重绘 vs icon128.png: 平均差 ${(sum / n).toFixed(2)} / 255, 最大 ${max.toFixed(0)}, 差值>24 的像素 ${big} (${(big / n * 100).toFixed(2)}%)`);
fs.unlinkSync(tmpPng);
fs.unlinkSync(tmpHtml);
