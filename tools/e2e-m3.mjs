import {chromium} from 'playwright-core';
import {mkdtempSync,mkdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import http from 'node:http';
import assert from 'node:assert/strict';
const edge='C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const extension=resolve(process.argv[2] || '.');
const server=http.createServer((req,res)=>{res.writeHead(200,{'content-type':'text/html'});res.end('<p>Sample text to translate</p>')});
await new Promise(r=>server.listen(0,'127.0.0.1',r));
const ctx=await chromium.launchPersistentContext(mkdtempSync(join(tmpdir(),'rt-m3-')),{executablePath:edge,headless:true,args:['--disable-extensions-except='+extension,'--load-extension='+extension],viewport:{width:1440,height:900}});
const errors=[];

function rgb(hex) {
  const channels = hex.slice(1).match(/../g).map(channel => parseInt(channel, 16));
  return `rgb(${channels.join(', ')})`;
}

function triggerColors(element) {
  const { backgroundColor, color } = getComputedStyle(element);
  return [backgroundColor, color];
}

/* 关闭残留的 mdui-tooltip：调色板每个色块都包在 mdui-tooltip 里，上一个色块的
   tooltip 在菜单关闭后仍可能保持 open，菜单重开时浮层会挡住下一个色块的真实点击
   （Playwright 30s 超时，2026-12 实测卡在 gray）。先把鼠标移到页面空白处触发
   mouseleave（真实用户路径），再把仍 open 的 tooltip 显式收起并等其浮层隐藏。 */
async function dismissTooltips(pg) {
  // 移到视口左上角空白（顶栏品牌区/内边距，无 tooltip 触发器），触发真实 mouseleave
  await pg.mouse.move(4, 4, { steps: 4 }).catch(() => {});
  await pg.evaluate(() => {
    for (const t of document.querySelectorAll('mdui-tooltip[open]')) {
      try { t.open = false; } catch { /* 组件未就绪时忽略 */ }
    }
  }).catch(() => {});
  await pg.waitForFunction(() => {
    return [...document.querySelectorAll('mdui-tooltip')].every((t) => {
      if (t.open) return false;
      const popup = t.shadowRoot && t.shadowRoot.querySelector('.popup');
      return !popup || popup.hidden;
    });
  }, null, { timeout: 1500 }).catch(() => {});
}

/* 真实点击调色板色块：确保菜单打开 → 清掉残留 tooltip → 点击；
   若仍被浮层拦截，收起后重试（不使用 force，保持真实用户路径，不削弱断言）。 */
async function pickPaletteColor(pg, color) {
  const dropdown = pg.locator('#palette-dropdown');
  const item = pg.locator('#palette-menu button[data-color="' + color + '"]');
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await dismissTooltips(pg);
      const isOpen = await dropdown.evaluate((el) => !!el.open).catch(() => false);
      if (!isOpen) {
        await pg.locator('#palette-toggle').click({ timeout: 10000 });
        await item.waitFor({ state: 'visible', timeout: 10000 });
      }
      await dismissTooltips(pg);
      await item.click({ timeout: 15000 });
      return;
    } catch (err) {
      lastErr = err;
      await pg.waitForTimeout(250).catch(() => {});
    }
  }
  throw lastErr;
}

let page;
let fatal = null;
try {
 const worker=ctx.serviceWorkers()[0]||await ctx.waitForEvent('serviceworker'); const origin=worker.url().replace(/\/[^/]+$/,'');
 page=await ctx.newPage();page.on('pageerror',e=>errors.push(e.message));
 await page.goto(origin+'/options.html'); await page.locator('#palette-toggle').waitFor(); await page.locator('#palette-menu button').first().waitFor({state:'attached'});
 await page.locator('[data-tab=settings]').click();
 await page.locator('#settings-categories [data-category=trigger]').click();
 const popup=await ctx.newPage();popup.on('pageerror',e=>errors.push(e.message));await popup.goto(origin+'/popup.html');
 const web=await ctx.newPage();web.on('pageerror',e=>errors.push(e.message));await web.goto('http://127.0.0.1:'+server.address().port);await web.locator('#request-translate-host').waitFor({state:'attached',timeout:10000});
 mkdirSync('test-results/m3',{recursive:true});
 const colors=['purple','blue','green','warm','rose','gray'];
 const setTheme = async mode => {
   const toggle = page.locator('#theme-toggle');
   for (let clicks = 0; clicks < 3 && await toggle.getAttribute('data-theme-mode') !== mode; clicks++) {
     await dismissTooltips(page);
     await toggle.click();
   }
   await page.waitForFunction(expected => document.documentElement.dataset.theme === expected, mode);
 };
 for (const mode of ['dark','light']) {
   await setTheme(mode);
   for(const color of colors){
     await pickPaletteColor(page, color);
     await page.waitForFunction(c=>document.documentElement.style.getPropertyValue('--m3-primary')===window.RTM3Palettes[c][document.documentElement.dataset.theme].primary,color);
     await popup.waitForFunction(c=>document.documentElement.style.getPropertyValue('--m3-primary')===window.RTM3Palettes[c][document.documentElement.dataset.theme].primary,color);
     const { primary, onPrimary, defaultPrimary, defaultOnPrimary } = await page.evaluate(() => {
       const { style } = document.documentElement;
       return {
         primary: style.getPropertyValue('--m3-primary'),
         onPrimary: style.getPropertyValue('--m3-on-primary'),
         defaultPrimary: style.getPropertyValue('--m3-default-primary'),
         defaultOnPrimary: style.getPropertyValue('--m3-default-on-primary')
       };
     });
     assert.equal(await page.locator('.brand .mark').evaluate(el => getComputedStyle(el).backgroundColor), rgb(primary));
     await web.waitForFunction(expected => document.querySelector('#request-translate-host').style.getPropertyValue('--m3-primary') === expected, primary);
     const expected = [rgb(primary), rgb(onPrimary)];
     for (const preset of ['badge', 'globe']) {
       const preview = page.locator(`[data-preview-style=${preset}] .rt-trigger`);
       assert.deepEqual(await preview.evaluate(triggerColors), expected, `${preset} preview, ${color}/${mode}`);
     }
     assert.deepEqual(await web.locator('.rt-trigger.s-badge').evaluate(triggerColors), expected, `web Logo, ${color}/${mode}`);
     const custom = page.locator('[data-preview-style=custom] .rt-trigger');
     assert.equal(await custom.evaluate(el => el.classList.contains('default-icon')), true, `custom preview default-icon, ${color}/${mode}`);
     assert.equal(await custom.locator('.rt-ico svg').count(), 1, `custom preview fallback svg, ${color}/${mode}`);
     assert.deepEqual(await custom.evaluate(triggerColors), [
       rgb(defaultPrimary), rgb(defaultOnPrimary)
     ], `custom preview, ${color}/${mode}`);
     await page.waitForFunction(c=>chrome.storage.local.get('state').then(x=>x.state.settings.themeColor===c),color);
     await page.screenshot({path:`test-results/m3/options-${color}-${mode}.png`});
     await popup.screenshot({path:`test-results/m3/popup-${color}-${mode}.png`});
   }
 }
 await page.reload();await page.waitForFunction(()=>document.documentElement.style.getPropertyValue('--m3-primary')===window.RTM3Palettes.gray.light.primary);
 await page.evaluate(async () => { const {state} = await chrome.storage.local.get('state'); state.settings.panelCss = '.rt-panel { --rt-bg: rgb(1, 2, 3); }'; await chrome.storage.local.set({state}); });
 await web.waitForFunction(() => getComputedStyle(document.querySelector('#request-translate-host').shadowRoot.querySelector('.rt-panel')).getPropertyValue('--rt-bg').trim() === 'rgb(1, 2, 3)');
 for (const width of [1440,390]) {
   await page.setViewportSize({width,height:900});
   for (const mode of ['light','dark']) {
     if (width === 390) await page.locator('[data-tab=settings]').click();
     await setTheme(mode);
     for (const tab of ['configs','ocr','vars','settings']) {
       await page.locator(`[data-tab=${tab}]`).click();
       await page.screenshot({path:`test-results/m3/${tab}-${width}-${mode}.png`});
     }
   }
 }
 await page.setViewportSize({width:390,height:844}); await page.locator('[data-tab=settings]').click(); await dismissTooltips(page); await page.locator('#palette-toggle').click();assert.equal(await page.locator('#palette-menu button').count(),6);await page.keyboard.press('Escape');await page.locator('#palette-menu').waitFor({state:'hidden'});assert.equal(await page.locator('#palette-menu').isHidden(),true); await dismissTooltips(page);
 for (const width of [768,1024,1440]) { await page.setViewportSize({width,height:900}); await page.screenshot({path:`test-results/m3/options-${width}.png`}); }
 await page.setViewportSize({width:390,height:844}); await page.screenshot({path:'test-results/m3/options-mobile.png'});await popup.screenshot({path:'test-results/m3/popup.png'});
 console.log(JSON.stringify({passed:'12 palette/mode combinations, trigger colors, popup and content sync, custom CSS priority, persistence, mobile menu and Escape',errors,contentHosts:await web.evaluate(()=>Array.from(document.querySelectorAll('*')).filter(e=>e.shadowRoot).map(e=>e.id))}));
 if(errors.length)process.exitCode=1;
} catch (err) {
 fatal = err;
 // 明确报错：打出失败步骤/原因与页面错误，并留一张现场截图，保持非零退出码
 console.error('[e2e-m3] 运行失败：' + (err && err.message ? err.message : err));
 if (err && err.stack) console.error(err.stack);
 if (errors.length) console.error('[e2e-m3] 期间页面错误 ' + errors.length + ' 条：\n' + errors.join('\n'));
 try {
   mkdirSync('test-results/m3', { recursive: true });
   if (page) await page.screenshot({ path: 'test-results/m3/m3-error.png' });
 } catch { /* 截图失败不掩盖原始错误 */ }
 process.exitCode = 1;
} finally {
 await ctx.close().catch(() => {});
 server.close();
}
if (fatal) {
 console.error('[e2e-m3] 未通过（退出码 1）：' + (fatal && fatal.message ? fatal.message : fatal));
} else if (errors.length) {
 console.error('[e2e-m3] 存在 ' + errors.length + ' 条页面错误（退出码 1）');
} else {
 console.log('[e2e-m3] 全部通过');
}
