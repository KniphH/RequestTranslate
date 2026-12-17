import {chromium} from 'playwright-core';
import {mkdtempSync,mkdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import http from 'node:http';
import assert from 'node:assert/strict';
let failAll=false;
let emptyHttpError = false;
let summaryFails = true;
const summaryCredential = 'fixture-key-for-redaction';
const providerCalls = [];
const server=http.createServer((req,res)=>{
 if (emptyHttpError && req.url.startsWith('/translate')) {
   res.writeHead(401, '', {'content-type':'application/json'});
   res.end();
 } else if (req.url === '/translate?summary-fail=1' && summaryFails) {
   res.writeHead(401, {'content-type':'application/json; charset=utf-8'});
   res.end(JSON.stringify({ error: {
     message: 'Incorrect API key provided: ' + summaryCredential + ' ' + 'LongError'.repeat(45),
     diagnostic: 'provider-debug-id'
   }}));
 } else if(req.url.startsWith('/fail') || (failAll && req.url.startsWith('/translate'))){
   setTimeout(()=>res.destroy(),failAll ? 400 : 0);
 } else if(req.url.startsWith('/translate')){
   res.writeHead(200,{'content-type':'application/json; charset=utf-8'});
   res.end(JSON.stringify({choices:[{message:{content:'我教授的课程'}}]}));
 } else {
   res.writeHead(200,{'content-type':'text/html; charset=utf-8'});
   res.end('<style>*{color:red;scrollbar-color:red yellow} button{font-size:48px}</style><p id="sample">我教的课</p>');
 }
});
await new Promise(r=>server.listen(0,'127.0.0.1',r)); const port=server.address().port, ext=resolve(process.argv[2] || '.');
server.on('request', req => {
  if (req.url.startsWith('/translate?provider=')) providerCalls.push(req.url);
});
const ctx=await chromium.launchPersistentContext(mkdtempSync(join(tmpdir(),'rt-panel-')),{executablePath:'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',headless:true,viewport:{width:1000,height:700},args:['--disable-extensions-except='+ext,'--load-extension='+ext]});
try {
 const sw=ctx.serviceWorkers()[0]||await ctx.waitForEvent('serviceworker');const origin=sw.url().replace(/\/[^/]+$/,'');const opt=await ctx.newPage();await opt.goto(origin+'/options.html');await opt.waitForSelector('#cfg-list .cfg-item');
 await opt.evaluate(async port=>{const {state}=await chrome.storage.local.get('state'); const tplReq=`curl http://127.0.0.1:${port}/translate`; const billi=state.configs.find(c=>c.name.includes('bilibili')); const bing=state.configs.find(c=>c.name.includes('Bing')); if(billi){billi.request=tplReq;billi.path='choices[0].message.content';billi.responseMode='json';delete billi.adapter;} if(bing){bing.request=tplReq;bing.path='choices[0].message.content';bing.responseMode='json';delete bing.adapter;} const cfg={id:'visual-fixture',name:'示例接口名称',request:`curl http://127.0.0.1:${port}/fail`,path:'choices[0].message.content',responseMode:'json',fallbacks:[{id:'backup',enabled:true,request:tplReq,path:'choices[0].message.content',responseMode:'json'}]};state.configs.push(cfg, {...cfg,id:'long-name',name:'这是特别长而且需要在菜单中完整展示的示例配置名称'}, {...cfg,id:'very-long-name',name:'超长配置名称'.repeat(20)});state.activeConfigId=cfg.id;Object.assign(state.settings,{panelWidth:320,fontSize:20,theme:'dark',themeColor:'green',slotConfigs:[],showOriginal:true});await chrome.storage.local.set({state});},port);
 await opt.reload(); await opt.waitForSelector('#cfg-list .cfg-item'); await opt.locator('[data-tab=settings]').click(); await opt.locator('.settings-entry').filter({hasText:'面板'}).first().click(); await opt.locator('#btn-pv-open').click();
 await opt.waitForFunction(()=>!!document.querySelector('#panel-preview')?.shadowRoot?.querySelector('.rt-panel'));
 const preview=await opt.evaluate(()=>{const panel=document.querySelector('#panel-preview').shadowRoot.querySelector('.rt-panel');return {width:panel.getBoundingClientRect().width,top:[...panel.querySelectorAll('.rt-head [data-act]')].map(x=>x.dataset.act),actions:[...panel.querySelectorAll('.rt-out .rt-slot .rt-acts [data-act]')].map(x=>x.dataset.act),footHidden:panel.querySelector('.rt-foot').hidden}});
 assert.equal(preview.width,320); assert.deepEqual(preview.top,['pin','src','close']);assert(preview.actions.includes('copy')&&preview.actions.includes('retry-one')&&preview.actions.includes('detail-one'));assert.equal(preview.footHidden,true);
 const page=await ctx.newPage();const errors=[];page.on('pageerror',e=>errors.push(e.message));await page.goto(`http://127.0.0.1:${port}/`);await page.waitForSelector('#request-translate-host',{state:'attached'});await page.waitForTimeout(600);
 await page.evaluate(()=>{const node=document.querySelector('#sample').firstChild;const range=document.createRange();range.selectNodeContents(node);const sel=getSelection();sel.removeAllRanges();sel.addRange(range);const r=range.getBoundingClientRect();document.dispatchEvent(new MouseEvent('mouseup',{bubbles:true,clientX:r.right-1,clientY:r.top+4}));});
 await page.locator('.rt-trigger').waitFor({state:'visible'});await page.locator('.rt-trigger').click({force:true});await page.locator('.rt-slot-b').waitFor({state:'visible'});await page.waitForFunction(()=>document.querySelector('#request-translate-host').shadowRoot.querySelector('.rt-slot-b')?.textContent.includes('我教授的课程'));
 const data=await page.evaluate(()=>{const root=document.querySelector('#request-translate-host').shadowRoot;const box=e=>{const r=e.getBoundingClientRect();return {x:r.x,y:r.y,right:r.right,w:r.width,h:r.height}};return {panel:box(root.querySelector('.rt-panel')),head:box(root.querySelector('.rt-head')),controls:[...root.querySelectorAll('.rt-head .rt-select-button,.rt-actions button')].map(box),name:getComputedStyle(root.querySelector('.rt-slot-name')).display,status:root.querySelector('.rt-slot-st').textContent,footHidden:root.querySelector('.rt-foot').hidden,foot:getComputedStyle(root.querySelector('.rt-foot')).display,detailDisabled:root.querySelector('.rt-slot [data-act=detail-one]').disabled};});
 const bar=await page.locator('.rt-slot .rt-acts').evaluate(e=>{const copy=e.querySelector('[data-act=copy]').getBoundingClientRect(), retry=e.querySelector('[data-act=retry-one]').getBoundingClientRect(), detail=e.querySelector('[data-act=detail-one]').getBoundingClientRect(); return {copyY:copy.y,detailY:detail.y,retryRight:retry.right,detailX:detail.x}}); assert(Math.abs(bar.copyY-bar.detailY)<3 && bar.retryRight<=bar.detailX,JSON.stringify(bar));
 const labels=await page.locator('.rt-select-value').evaluateAll(nodes=>nodes.map(n=>({text:n.textContent,client:n.clientWidth,scroll:n.scrollWidth}))); assert(labels.every(x=>x.scroll<=x.client),JSON.stringify(labels));
 assert.equal(data.panel.w,320);assert.notEqual(data.name,'none');assert.equal(data.status,'');assert.equal(data.footHidden,true);assert.equal(data.foot,'none');assert.equal(data.detailDisabled,false);assert(data.controls.every(x=>x.right<=data.panel.right));assert(data.controls.every(x=>x.w>0));
 mkdirSync('test-results/panel',{recursive:true});await page.locator('.rt-panel').screenshot({path:'test-results/panel/desktop-320.png'});await page.locator('.rt-slot [data-act=detail-one]').click();await page.waitForFunction(()=>!document.querySelector('#request-translate-host').shadowRoot.querySelector('.rt-diag').hidden);const diag=await page.locator('.rt-diag').innerText();assert(diag.includes('后备 1'),diag);assert(diag.includes('HTTP'),diag);await page.locator('.rt-panel').screenshot({path:'test-results/panel/details.png'});
 await page.locator('.rt-select-config .rt-select-button').click();
 assert(await page.locator('.rt-select-menu:not([hidden])').isVisible());
 const menuMetrics=await page.locator('.rt-select-menu:not([hidden])').evaluate(el=>{const item=[...el.querySelectorAll('[role=option]')].find(x=>x.textContent.startsWith('这是特别长'));const canvas=document.createElement('canvas');const ctx=canvas.getContext('2d');const style=getComputedStyle(item);ctx.font=style.fontSize+' '+style.fontFamily;return {width:el.clientWidth,needed:ctx.measureText(item.textContent).width+16,right:el.getBoundingClientRect().right};});
 const longOption=page.locator('.rt-select-menu:not([hidden]) [role=option]').filter({hasText:'超长配置名称'});
 const ellipsis=await longOption.evaluate(el=>({overflow:getComputedStyle(el).textOverflow,whiteSpace:getComputedStyle(el).whiteSpace,scroll:el.scrollWidth,client:el.clientWidth,text:el.textContent}));
 assert.equal(ellipsis.overflow,'ellipsis'); assert.equal(ellipsis.whiteSpace,'nowrap'); assert(ellipsis.scroll>ellipsis.client);
 await longOption.hover();
 const menuTooltip=page.locator('.rt-tooltip');
 assert(await menuTooltip.isVisible()); assert.equal(await menuTooltip.textContent(),ellipsis.text);
 for (const theme of ['light','dark']) {
   await opt.evaluate(async theme=>{const {state}=await chrome.storage.local.get('state');state.settings.theme=theme;await chrome.storage.local.set({state});},theme);
   await page.waitForFunction(theme=>document.querySelector('#request-translate-host').shadowRoot.querySelector('.rt-panel').dataset.rtTheme===theme,theme);
   const swatch=await page.locator('.rt-select-menu:not([hidden])').evaluate(el=>{const host=el.getRootNode().host; const css=getComputedStyle(el); const convert=value=>{const node=document.createElement('i');node.style.color=value;document.body.append(node);const out=getComputedStyle(node).color;node.remove();return out;};return {actual:css.scrollbarColor,expected:convert(host.style.getPropertyValue('--m3-outline'))+' '+convert(host.style.getPropertyValue('--m3-surface-container-high')),scroll:el.scrollHeight,client:el.clientHeight};});
   assert.equal(swatch.actual,swatch.expected,JSON.stringify(swatch));assert(swatch.scroll>swatch.client);
   await page.screenshot({path:`test-results/panel/scrollbar-${theme}.png`});
 }
 assert(menuMetrics.width>=menuMetrics.needed,JSON.stringify(menuMetrics)); assert(menuMetrics.right<=1000,JSON.stringify(menuMetrics)); assert(menuMetrics.width<=360,JSON.stringify(menuMetrics)); await page.screenshot({path:'test-results/panel/menu.png'});
 await page.keyboard.press('ArrowDown'); await page.keyboard.press('Escape');
 assert.equal(await page.locator('.rt-select-menu:not([hidden])').count(),0);
 assert.equal(await page.locator('.rt-select-config .rt-select-button').evaluate(e=>e.getAttribute('aria-expanded')),'false');
 await opt.evaluate(async()=>{const {state}=await chrome.storage.local.get('state'); state.settings.targetNames.EN='English'; await chrome.storage.local.set({state});});
 await page.waitForFunction(()=>Array.from(document.querySelector('#request-translate-host').shadowRoot.querySelector('.rt-lang').options).some(o=>o.textContent==='English'));
 await page.locator('.rt-select-language .rt-select-button').click(); await page.locator('.rt-select-menu:not([hidden]) [role=option]').getByText('English',{exact:true}).click();
 await page.waitForFunction(()=>document.querySelector('#request-translate-host').shadowRoot.querySelector('.rt-select-language .rt-select-value').textContent==='English');
 const english=await page.locator('.rt-select-language .rt-select-value').evaluate(e=>({scroll:e.scrollWidth,client:e.clientWidth})); assert(english.scroll<=english.client,JSON.stringify(english));
 await page.locator('[data-act=src]').click();assert.equal(await page.locator('.rt-src').isVisible(),false);await page.locator('[data-act=pin]').click();assert(await page.locator('.rt-pin').evaluate(e=>e.classList.contains('on')));await page.waitForFunction(()=>document.querySelector('#request-translate-host').shadowRoot.querySelector('.rt-slot')?.dataset.state==='done'); failAll=true; await page.locator('[data-act=retry-one]').click();
 await page.waitForFunction(()=>document.querySelector('#request-translate-host').shadowRoot.querySelector('.rt-slot')?.dataset.state==='busy');
 assert(await page.locator('.rt-pin').isEnabled()); assert(await page.locator('[data-act=src]').isEnabled()); assert(await page.locator('.rt-pin').isVisible()); assert(await page.locator('[data-act=src]').isVisible());
 await page.waitForFunction(()=>document.querySelector('#request-translate-host').shadowRoot.querySelector('.rt-slot')?.dataset.state==='fail');
 assert(await page.locator('.rt-slot-b.err').isVisible()); assert(await page.locator('[data-act=retry-one]').isEnabled()); assert(await page.locator('.rt-pin').isEnabled()); assert(await page.locator('[data-act=src]').isEnabled()); await page.locator('.rt-panel').screenshot({path:'test-results/panel/error.png'});
 failAll = false;
 emptyHttpError = true;
 await page.locator('[data-act=retry-one]').click();
 await page.locator('.rt-slot-b.err').filter({hasText: /^HTTP 401 - 未获取到具体错误信息$/}).waitFor();
 await page.locator('[data-act=detail-one]').click();
 assert.equal(await page.locator('.rt-diag:not([hidden]) .d-v.err').innerText(), '未获取到具体错误信息');
 emptyHttpError = false;
 await page.locator('[data-act=retry-one]').click();
 await page.locator('.rt-slot[data-state=done]').waitFor();
 await opt.evaluate(async()=>{const {state}=await chrome.storage.local.get('state');state.settings.panelCss='.rt-cfg { border-color: rgb(1, 2, 3); }';await chrome.storage.local.set({state});});
 await page.waitForFunction(()=>getComputedStyle(document.querySelector('#request-translate-host').shadowRoot.querySelector('.rt-select-button.rt-cfg')).borderTopColor==='rgb(1, 2, 3)');
 await opt.evaluate(async key=>{
   const { state } = await chrome.storage.local.get('state');
   state.settings.panelCss = '';
   state.settings.panelSlots = 2;
   state.settings.slotConfigs = ['visual-fixture','long-name'];
   const failure = state.configs.find(config => config.id === 'long-name');
   failure.fallbacks[0].request += `?summary-fail=1 -H 'Authorization: Bearer ${key}'`;
   await chrome.storage.local.set({state});
 }, summaryCredential);
 await page.reload(); await page.waitForSelector('#request-translate-host',{state:'attached'}); await page.waitForTimeout(500);
 await page.evaluate(()=>{const range=document.createRange();range.selectNodeContents(document.querySelector('#sample'));const sel=getSelection();sel.removeAllRanges();sel.addRange(range);const r=range.getBoundingClientRect();document.dispatchEvent(new MouseEvent('mouseup',{bubbles:true,clientX:r.right-1,clientY:r.top+4}));});
 await page.locator('.rt-trigger').waitFor({state:'visible'}); await page.locator('.rt-trigger').click({force:true});
 const failedResult = page.locator('.rt-slot[data-cid="long-name"][data-state=fail]');
 const successResult = page.locator('.rt-slot[data-cid="visual-fixture"][data-state=done]');
 await failedResult.waitFor();
 await successResult.waitFor();
 const failureBody = failedResult.locator('.rt-slot-b');
 const summary = await failureBody.innerText();
 assert.match(summary, /^HTTP 401 - Incorrect API key provided:/);
 assert(!summary.includes(summaryCredential));
 assert(!summary.includes('{"error"'));
 const clamp = await failureBody.evaluate(el => {
   const css = getComputedStyle(el);
   return { lines: css.webkitLineClamp, width: el.clientWidth, height: el.clientHeight,
     lineHeight: parseFloat(css.lineHeight), scrollWidth: el.scrollWidth, scrollHeight: el.scrollHeight };
 });
 assert.equal(clamp.lines, '2');
 assert(clamp.scrollWidth <= clamp.width && clamp.scrollHeight > clamp.height);
 assert(clamp.height <= Math.ceil(clamp.lineHeight * 2));
 assert.equal(await page.locator('.rt-head .rt-actions [data-act=pin]').count(),1); assert.equal(await page.locator('.rt-head .rt-actions [data-act=src]').count(),1);
 assert.equal(await page.locator('.rt-slot [data-act=pin],.rt-slot [data-act=src]').count(),0); await page.locator('.rt-panel').screenshot({path:'test-results/panel/compare.png'});
 const secondResult = page.locator('.rt-slot[data-cid="long-name"]');
 assert.equal(await page.locator('.rt-slot [data-act=detail-one]:visible').count(), 2);
 const failureInfo = failedResult.locator('[data-act=detail-one]');
 const successInfo = successResult.locator('[data-act=detail-one]');
 async function roleColors(button) {
   return button.evaluate(el => {
     const css = getComputedStyle(el);
     const color = token => {
       const probe = document.createElement('i');
       probe.style.color = `var(--m3-${token})`;
       el.append(probe);
       const value = getComputedStyle(probe).color;
       probe.remove();
       return value;
     };
     return { fg: css.color, bg: css.backgroundColor, error: color('error'),
       onErrorContainer: color('on-error-container'), errorContainer: color('error-container') };
   });
 }
 const openDetails = page.locator('.rt-diag:not([hidden])');
 for (const theme of ['light', 'dark']) {
   await opt.evaluate(async theme => {
     const {state} = await chrome.storage.local.get('state');
     state.settings.theme = theme;
     await chrome.storage.local.set({state});
   }, theme);
   await page.locator(`.rt-panel[data-rt-theme="${theme}"]`).waitFor();
   await successInfo.click();
   assert.equal(await openDetails.getAttribute('data-config-id'), 'visual-fixture');
   await page.waitForFunction(() => {
     const root = document.querySelector('#request-translate-host').shadowRoot;
     const button = root.querySelector('.rt-slot[data-state=fail] [data-act=detail-one]');
     return getComputedStyle(button).color === getComputedStyle(root.querySelector('.rt-slot-b.err')).color;
   });
   const closed = await roleColors(failureInfo);
   assert.equal(closed.fg, closed.error);
   await failureInfo.click();
   await failureInfo.evaluate(el => Promise.all(el.getAnimations().map(a => a.finished)));
   const expanded = await roleColors(failureInfo);
   assert.equal(expanded.fg, expanded.onErrorContainer);
   assert.equal(expanded.bg, expanded.errorContainer);
   assert.equal(await openDetails.count(), 1);
   assert.equal(await successInfo.getAttribute('aria-expanded'), 'false');
   const error = await openDetails.locator('.d-v.err').innerText();
   assert(error.includes('{"error"') && !error.includes(summaryCredential));
   await failureInfo.click();
   assert.equal(await openDetails.count(), 0);
 }
 summaryFails = false;
 await failedResult.locator('[data-act=retry-one]').click();
 await secondResult.and(page.locator('[data-state=done]')).waitFor();
 assert.equal(await secondResult.locator('.rt-slot-b.err').count(), 0);
 const recoveredInfo = secondResult.locator('[data-act=detail-one]');
 await recoveredInfo.evaluate(el => Promise.all(el.getAnimations().map(a => a.finished)));
 const recovered = await roleColors(recoveredInfo);
 assert.notEqual(recovered.fg, recovered.error);
 await recoveredInfo.click();
 assert.equal(await openDetails.count(), 1);
 assert(await secondResult.locator('.rt-acts + .rt-diag:not([hidden])').isVisible());
 assert.equal(await openDetails.getAttribute('data-config-id'), 'long-name');
 await secondResult.locator('.rt-slot-x').click();
 assert.equal(await page.locator('.rt-slot').count(), 1);
 assert.equal(await openDetails.count(), 0);
 const singleDetail = page.locator('.rt-slot [data-act=detail-one]');
 assert(await singleDetail.isVisible());
 assert(await singleDetail.isEnabled());
 // Verify common presets (bilibili (free) / Bing (free) + 简体中文 / 繁體中文 / English) fit completely at 320px
 await opt.evaluate(async()=>{const {state}=await chrome.storage.local.get('state'); const billi=state.configs.find(c=>c.name.includes('bilibili')); if(billi) state.activeConfigId=billi.id; state.settings.panelSlots=1; state.settings.slotConfigs=[]; state.settings.targetLang='ZH-HANT'; state.settings.targetNames['ZH-HANT']='繁體中文'; await chrome.storage.local.set({state});});
 await page.reload(); await page.waitForSelector('#request-translate-host',{state:'attached'}); await page.waitForTimeout(400);
 await page.evaluate(()=>{const range=document.createRange();range.selectNodeContents(document.querySelector('#sample'));const sel=getSelection();sel.removeAllRanges();sel.addRange(range);const r=range.getBoundingClientRect();document.dispatchEvent(new MouseEvent('mouseup',{bubbles:true,clientX:r.right-1,clientY:r.top+4}));});
 await page.locator('.rt-trigger').waitFor({state:'visible'}); await page.locator('.rt-trigger').click({force:true});
 await page.waitForFunction(()=>document.querySelector('#request-translate-host').shadowRoot.querySelector('.rt-slot')?.dataset.state==='done');
 const fit320 = await page.locator('.rt-select-value').evaluateAll(nodes=>nodes.map(n=>({text:n.textContent,client:n.clientWidth,scroll:n.scrollWidth})));
 assert(fit320.every(x=>x.scroll<=x.client), 'Expected bilibili (free) + 繁體中文 to fit at 320px: '+JSON.stringify(fit320));

 // A comparison list can remain in storage after switching back to one result.
 await opt.evaluate(async url => {
   const { state } = await chrome.storage.local.get('state');
   for (const [id, name] of [['builtin-bilibili', 'bilibili'], ['builtin-openai', 'openai']]) {
     const config = state.configs.find(item => item.id === id);
     config.request = 'GET ' + url + '/translate?provider=' + name;
     config.responseMode = 'json';
     config.path = 'choices[0].message.content';
     config.mainEnabled = true;
     config.fallbacks = [];
   }
   state.activeConfigId = 'builtin-bilibili';
   state.settings.slotConfigs = ['builtin-openai'];
   await chrome.storage.local.set({ state });
 }, `http://127.0.0.1:${port}`);
 await opt.reload();
 await opt.locator('#cfg-list [data-id=builtin-bilibili].current').waitFor();
 await page.reload();
 const configSelect = page.locator('.rt-head select.rt-cfg');
 await page.waitForFunction(() => document.getElementById('request-translate-host')?.shadowRoot
   .querySelector('select.rt-cfg')?.value === 'builtin-bilibili');

 async function chooseOptionsConfig(id) {
   await opt.locator(`#cfg-list [data-id="${id}"] .cfg-item`).click();
   await opt.waitForFunction(async id => (await chrome.storage.local.get('state')).state.activeConfigId === id, id);
 }
 await chooseOptionsConfig('builtin-openai');
 await chooseOptionsConfig('builtin-bilibili');
 await page.evaluate(() => {
   const range = document.createRange();
   range.selectNodeContents(document.querySelector('#sample'));
   const selection = getSelection();
   selection.removeAllRanges();
   selection.addRange(range);
   const rect = range.getBoundingClientRect();
   document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, clientX: rect.right - 1, clientY: rect.top + 4 }));
 });
 await page.locator('.rt-trigger').click();
 await page.locator('.rt-slot[data-state=done]').waitFor();
 assert.equal(await configSelect.inputValue(), 'builtin-bilibili');
 assert.equal(await page.locator('.rt-slot').getAttribute('data-cid'), 'builtin-bilibili');
 assert.deepEqual(providerCalls, ['/translate?provider=bilibili']);

 await chooseOptionsConfig('builtin-openai');
 await page.locator('.rt-slot').waitFor({ state: 'hidden' });
 assert.equal(await configSelect.inputValue(), 'builtin-openai');
 await chooseOptionsConfig('builtin-bilibili');
 await page.locator('.rt-slot[data-cid=builtin-bilibili][data-state=done]').waitFor();
 assert.deepEqual(providerCalls, ['/translate?provider=bilibili']);
 console.log('Single-result panel follows the saved configuration, including the request and displayed result.');
 await page.locator('.rt-slot [data-act=detail-one]').click();
 assert.equal(await openDetails.count(), 1);
 await page.locator('.rt-head [data-act=close]').click();
 assert.equal(await openDetails.count(), 0);
 await page.locator('.rt-panel').waitFor({state:'hidden'});

 assert.deepEqual(errors,[]);console.log(JSON.stringify({passed:'320px layout, single/multi unified slot actions, topbar controls, fallback diagnostics, host isolation',data,diag,fit320}));
}finally{await ctx.close();server.close();}
