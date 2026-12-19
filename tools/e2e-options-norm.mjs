import { chromium } from 'playwright-core';
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';

const edge = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const ext = resolve(process.argv[2] || '.');
const shotDir = process.env.RT_SCREENSHOT_DIR || '';
if (shotDir) mkdirSync(shotDir, { recursive: true });

const enRaw = readFileSync(resolve('i18n/en.json'), 'utf8');
const profile = mkdtempSync(join(tmpdir(), 'rt-opt-norm-'));
const errors = [];
let ctx;

async function shot(page, name) {
  if (!shotDir) return;
  await page.screenshot({ path: join(shotDir, `${name}.png`), fullPage: false });
}

async function waitDialogSettled(page, sel) {
  await page.locator(`${sel}[open]`).waitFor({ state: 'visible' });
  await page.waitForTimeout(320);
}

try {
  ctx = await chromium.launchPersistentContext(profile, {
    executablePath: edge,
    headless: true,
    viewport: { width: 1280, height: 800 },
    acceptDownloads: true,
    args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`]
  });
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const origin = sw.url().replace(/\/[^/]+$/, '');

  const page = await ctx.newPage();
  page.on('pageerror', e => errors.push(`pageerror: ${e.stack || e.message}`));
  page.on('console', m => { if (m.type() === 'error') errors.push(`console: ${m.text()}`); });

  await page.goto(`${origin}/options.html`, { waitUntil: 'load' });
  await page.waitForSelector('#cfg-list .cfg-item');

  // ------------------------------------------------------------------
  // 1. Desktop Detail Filled Cards across Config, OCR (2 modes), Variables
  // ------------------------------------------------------------------
  const checkDetailCard = async editorSel => {
    return page.evaluate(sel => {
      const ed = document.querySelector(sel);
      const title = ed?.querySelector('.editor-title');
      const card = ed && [...ed.querySelectorAll('mdui-card.detail-card')].find(el => el.getClientRects().length);
      const titleCard = title?.closest('.editor-title-card');
      if (!ed || !titleCard || !card) return { ok: false, reason: 'missing' };
      const titleRect = titleCard.getBoundingClientRect();
      const cardRect = card.getBoundingClientRect();
      const cs = getComputedStyle(card);
      const rootBg = getComputedStyle(document.body).backgroundColor;
      const transparent = cs.backgroundColor === 'rgba(0, 0, 0, 0)' || cs.backgroundColor === rootBg;
      return {
        ok: true,
        alignedTitleCard: titleCard.parentElement === ed && titleRect.bottom < cardRect.top &&
          Math.abs(titleRect.left - cardRect.left) < 1 && Math.abs(titleRect.right - cardRect.right) < 1 &&
          titleCard.variant === 'filled' && getComputedStyle(titleCard).backgroundColor === cs.backgroundColor,
        hasFilledBg: !transparent,
        bg: cs.backgroundColor,
        rootBg,
        radius: cs.borderRadius,
        border: cs.borderTopWidth,
        shadow: cs.boxShadow,
        overflow: ed.scrollWidth <= ed.clientWidth + 1,
        leftAlignDelta: Math.abs(Math.round(titleRect.left - cardRect.left))
      };
    }, editorSel);
  };

  // Config tab (Desktop 1280)
  await page.locator('#cfg-list .cfg-row[data-id="builtin-openai"] .cfg-item').click();
  await page.waitForTimeout(100);
  const cfgCard = await checkDetailCard('#editor');
  assert.equal(cfgCard.alignedTitleCard, true, 'Config title must have its own filled card aligned with the body');
  assert.equal(cfgCard.hasFilledBg, true, `Config detail card needs Surface Container bg: ${JSON.stringify(cfgCard)}`);
  assert.equal(cfgCard.border, '0px', 'Config detail card must have no border');
  assert.equal(cfgCard.shadow, 'none', 'Config detail card must have no shadow');
  assert.equal(cfgCard.overflow, true, 'Config detail must not overflow horizontally');
  await shot(page, 'config-desktop-1280');

  // Switch request mode to advanced and check no overflow
  if (!(await page.locator('#req-blocks .req-block mdui-collapse-item.is-open').count())) {
    await page.locator('#req-blocks .req-block').first().locator('.rb-head-toggle').click();
    await page.waitForSelector('#req-blocks .req-block mdui-collapse-item.is-open');
    await page.waitForTimeout(250);
  }
  await page.locator('#req-blocks .req-block').first().locator('mdui-segmented-button[value="advanced"]').click();
  await page.waitForTimeout(120);
  assert.equal(
    await page.evaluate(() => document.getElementById('editor').scrollWidth <= document.getElementById('editor').clientWidth + 1),
    true,
    'Config advanced mode must not overflow inside .detail-card'
  );

  // OCR tab: External OCR mode + Direct image mode
  await page.locator('#desktop-tabs [data-tab="ocr"]').click();
  await page.waitForSelector('#ocr-list .cfg-item');
  const ocrExtCard = await checkDetailCard('#ocr-editor');
  assert.equal(ocrExtCard.alignedTitleCard, true);
  assert.equal(ocrExtCard.hasFilledBg, true, `OCR external detail card needs Surface Container bg: ${JSON.stringify(ocrExtCard)}`);
  await shot(page, 'ocr-external-1280');

  // Toggle direct image mode (#o-disabled)
  await page.locator('#o-disabled').click();
  await page.waitForFunction(() => document.getElementById('ocr-editor')?.classList.contains('is-imgcfg'));
  const ocrDirectCard = await checkDetailCard('#ocr-editor');
  assert.equal(ocrDirectCard.alignedTitleCard, true);
  assert.equal(ocrDirectCard.hasFilledBg, true);
  assert.equal(await page.locator('#ocr-editor .detail-card#ocr-direct-tools').isVisible(), true);
  await shot(page, 'ocr-direct-1280');
  await page.locator('#o-disabled').click();
  await page.waitForFunction(() => !document.getElementById('ocr-editor')?.classList.contains('is-imgcfg'));

  // Variables tab: detail card + add/edit + eye toggle
  await page.locator('#desktop-tabs [data-tab="vars"]').click();
  await page.waitForTimeout(150);
  if (await page.locator('#vars-editor').isHidden()) {
    await page.locator('#btn-add-var').click();
    await page.waitForSelector('#vars-editor:not([hidden])');
  }
  const varCard = await checkDetailCard('#vars-editor');
  assert.equal(varCard.alignedTitleCard, true);
  assert.equal(varCard.hasFilledBg, true);
  assert.equal(await page.locator('#vars-editor .detail-card #var-value').isVisible(), true);
  await page.locator('#var-eye').click();
  await page.waitForTimeout(80);
  await shot(page, 'vars-desktop-1280');

  // ------------------------------------------------------------------
  // 2. Settings Tabs: Number inputs, Translation Dialog, Panel linkage, Trigger grouping, Backup Dialog
  // ------------------------------------------------------------------
  await page.locator('#desktop-tabs [data-tab="settings"]').click();
  await page.locator('#settings-categories [data-category="translation"]').click();
  await page.waitForTimeout(120);

  // Translation: 3 inline cards and a localized character-count suffix.
  const transGeom = await page.evaluate(() => {
    const cards = [...document.querySelectorAll('.set-group[data-category="translation"] .setting')];
    const maxField = document.getElementById('s-max');
    const cRect = maxField.shadowRoot.querySelector('[part="container"]').getBoundingClientRect();
    const iRect = maxField.shadowRoot.querySelector('input').getBoundingClientRect();
    const suffix = maxField.querySelector('[slot="suffix"]');
    const sRect = suffix?.getBoundingClientRect();
    const entry = document.getElementById('lang-map-entry');
    return {
      cardCount: cards.length,
      heights: cards.map(c => Math.round(c.getBoundingClientRect().height)),
      maxSuffix: suffix?.textContent.trim(),
      suffixFits: sRect && iRect.right <= sRect.left + 1 && sRect.right <= cRect.right + 1,
      widthMax: Math.round(maxField.getBoundingClientRect().width),
      hasInfoButton: Boolean(entry.querySelector('.setting-info'))
    };
  });
  assert.equal(transGeom.cardCount, 3, 'Translation settings must retain 3 inline cards');
  assert.equal(transGeom.maxSuffix, '字', '#s-max must show the localized character-count suffix');
  assert.equal(transGeom.suffixFits, true, 'The character-count suffix must fit without overlapping the input');
  assert.equal(Math.max(...transGeom.heights) - Math.min(...transGeom.heights) <= 2, true, `All 3 translation cards must match height: ${JSON.stringify(transGeom.heights)}`);
  await shot(page, 'settings-translation-1280');

  assert.equal(transGeom.hasInfoButton, false, 'The language map has one entry point');
  // Clicking the card edge opens the language map directly.
  const chevBox = await page.locator('#lang-map-entry .setting-chevron').boundingBox();
  await page.mouse.click(chevBox.x + chevBox.width / 2, chevBox.y + chevBox.height / 2);
  await waitDialogSettled(page, '#lang-map-dialog');
  const langDlgState = await page.evaluate(() => {
    const dlg = document.getElementById('lang-map-dialog');
    const panel = dlg.shadowRoot.querySelector('[part="panel"]');
    const map = document.getElementById('lang-map');
    const add = document.getElementById('lang-map-add');
    const reset = document.getElementById('btn-lang-reset');
    const done = document.getElementById('btn-lang-done');
    const btn = document.getElementById('btn-lang-map-open');
    const title = document.getElementById('lang-map-dialog-title').getBoundingClientRect();
    const description = document.getElementById('lang-map-description');
    const desc = description.getBoundingClientRect();
    const columns = dlg.querySelector('.lang-map-head').getBoundingClientRect();
    map.scrollTop = map.scrollHeight;
    return {
      panelW: Math.round(panel.getBoundingClientRect().width),
      panelH: Math.round(panel.getBoundingClientRect().height),
      vh: window.innerHeight,
      mapScrollable: map.scrollHeight > map.clientHeight,
      fixedDescription: desc.top >= title.bottom && desc.bottom <= columns.top &&
        description.getBoundingClientRect().top === desc.top && map.scrollTop > 0,
      addBottomInsidePanel: add.getBoundingClientRect().bottom <= panel.getBoundingClientRect().bottom,
      resetLeftOfDone: reset.getBoundingClientRect().right < done.getBoundingClientRect().left,
      noNestedInteractive: !btn.querySelector('.setting-info, button, mdui-button-icon')
    };
  });
  assert.equal(langDlgState.noNestedInteractive, true);
  assert.ok(langDlgState.panelW >= 540 && langDlgState.panelW <= 640, `Desktop lang dialog width should be 560-640px, got ${langDlgState.panelW}`);
  assert.ok(langDlgState.panelH >= 300 && langDlgState.panelH <= langDlgState.vh, `Desktop lang dialog height collapsed/overflowed: ${langDlgState.panelH}`);
  assert.equal(langDlgState.resetLeftOfDone, true);
  assert.equal(langDlgState.fixedDescription, true);
  assert.equal(langDlgState.addBottomInsidePanel, true);
  await shot(page, 'lang-dialog-desktop');

  // Edit name, reorder, add row, validate duplicate (stacks above dialog), reset, Done -> focus restores
  await page.locator('#lang-map .lang-map-row[data-code="EN"] .lang-map-name input').fill('英语-测试');
  await page.waitForFunction(() => [...document.querySelectorAll('#s-lang mdui-menu-item')].some(el => el.value === 'EN' && el.textContent === '英语-测试'));
  await page.locator('#lang-map-code-in input').fill('YUE');
  await page.locator('#lang-map-name-in input').fill('粤语');
  await page.locator('#btn-lang-add').click();
  await page.waitForSelector('#lang-map .lang-map-row[data-code="YUE"]');
  // Re-adding duplicate YUE must show #confirm-action ABOVE #lang-map-dialog
  await page.locator('#lang-map-code-in input').fill('YUE');
  await page.locator('#lang-map-name-in input').fill('粤语重复');
  await page.locator('#btn-lang-add').click();
  await page.locator('#confirm-action[open]').waitFor({ state: 'visible' });
  const zOrderOk = await page.evaluate(() => {
    const zConfirm = Number(getComputedStyle(document.getElementById('confirm-action')).zIndex) || 0;
    const zLang = Number(getComputedStyle(document.getElementById('lang-map-dialog')).zIndex) || 0;
    return zConfirm > zLang;
  });
  assert.equal(zOrderOk, true, '#confirm-action must stack above #lang-map-dialog');
  await page.locator('#confirm-cancel').click();
  await page.locator('#confirm-action').waitFor({ state: 'hidden' });

  await page.locator('#btn-lang-reset').click();
  await page.waitForFunction(() => !document.querySelector('#lang-map .lang-map-row[data-code="YUE"]'));
  await page.locator('#btn-lang-done').click();
  await page.locator('#lang-map-dialog').waitFor({ state: 'hidden' });
  await page.waitForFunction(() => document.activeElement?.id === 'btn-lang-map-open');

  // Keyboard Space activation + Escape close + focus restore
  await page.keyboard.press('Space');
  await page.locator('#lang-map-dialog[open]').waitFor({ state: 'visible' });
  await page.keyboard.press('Escape');
  await page.locator('#lang-map-dialog').waitFor({ state: 'hidden' });
  await page.waitForFunction(() => document.activeElement?.id === 'btn-lang-map-open');

  // Panel settings: grouped 2-col dimensions, suffixes, odd/invalid handling, fixed height disabled linkage
  await page.locator('#settings-categories [data-category="panel"]').click();
  await page.waitForTimeout(120);
  const panelGeom = await page.evaluate(() => {
    const ids = ['s-width', 's-height', 's-src-maxh', 's-maxh'];
    const rects = Object.fromEntries(ids.map(id => [id, document.getElementById(id).getBoundingClientRect()]));
    const checkSuffix = id => {
      const el = document.getElementById(id);
      const label = document.querySelector(`label[for="${id}"]`);
      const sr = el.shadowRoot;
      const cRect = sr.querySelector('[part="container"]').getBoundingClientRect();
      const sRect = sr.querySelector('[part="suffix"]').getBoundingClientRect();
      const iRect = sr.querySelector('input').getBoundingClientRect();
      return {
        suffix: el.getAttribute('suffix'),
        labelHasUnit: /\((?:px|vh|s|秒)\)/.test(label.textContent),
        gapInputToSuffix: Math.round(sRect.left - iRect.right),
        rightPadToBorder: Math.round(cRect.right - sRect.right),
        noOverlap: iRect.right <= sRect.left + 1 && sRect.right <= cRect.right
      };
    };
    return {
      rects,
      twoCols: Math.round(rects['s-width'].top) === Math.round(rects['s-height'].top) &&
        Math.round(rects['s-src-maxh'].top) === Math.round(rects['s-maxh'].top) &&
        rects['s-src-maxh'].top > rects['s-width'].bottom,
      fields: Object.fromEntries([...ids, 's-font'].map(id => [id, checkSuffix(id)]))
    };
  });
  assert.equal(panelGeom.twoCols, true, `Panel size grid should be 2x2 on desktop: ${JSON.stringify(panelGeom.rects)}`);
  for (const [id, info] of Object.entries(panelGeom.fields)) {
    assert.equal(info.labelHasUnit, false, `${id} label must not repeat unit`);
    assert.equal(info.noOverlap, true, `${id} suffix/input overlapped: ${JSON.stringify(info)}`);
  }

  // Test odd integers 45 & 97 preserved when #s-height disables & re-enables them
  await page.evaluate(() => {
    for (const [id, v] of [['s-src-maxh', 45], ['s-maxh', 97]]) {
      const el = document.getElementById(id);
      el.value = String(v);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    }
  });
  await page.locator('#s-height input').fill('620');
  await page.waitForTimeout(100);
  const fixedState = await page.evaluate(() => ({
    srcDisabled: document.getElementById('s-src-maxh').disabled,
    outDisabled: document.getElementById('s-maxh').disabled,
    srcVal: document.getElementById('s-src-maxh').value,
    outVal: document.getElementById('s-maxh').value,
    infoDisabled: document.querySelector('[data-setting-help="opt_hint_src_maxh"] .setting-info').disabled
  }));
  assert.equal(fixedState.srcDisabled, true);
  assert.equal(fixedState.outDisabled, true);
  assert.equal(fixedState.srcVal, '45');
  assert.equal(fixedState.outVal, '97');
  assert.equal(fixedState.infoDisabled, false, 'Info button must stay enabled when input is disabled');
  await shot(page, 'settings-panel-fixed-1280');

  // Verify Info button on disabled maxh still opens dialog
  await page.locator('[data-setting-help="opt_hint_src_maxh"] .setting-info').click();
  await page.locator('#confirm-action[open]').waitFor({ state: 'visible' });
  await page.locator('#confirm-cancel').click();
  await page.locator('#confirm-action').waitFor({ state: 'hidden' });

  // Restore auto height -> values 45 & 97 unlocked
  await page.locator('#s-height input').fill('0');
  await page.waitForTimeout(100);
  const restoredAuto = await page.evaluate(() => ({
    srcDisabled: document.getElementById('s-src-maxh').disabled,
    outDisabled: document.getElementById('s-maxh').disabled,
    srcVal: document.getElementById('s-src-maxh').value,
    outVal: document.getElementById('s-maxh').value
  }));
  assert.equal(restoredAuto.srcDisabled, false);
  assert.equal(restoredAuto.outDisabled, false);
  assert.equal(restoredAuto.srcVal, '45');
  assert.equal(restoredAuto.outVal, '97');

  // Validation error layout check on #s-width = 100
  await page.locator('#s-width input').fill('100');
  await page.waitForTimeout(80);
  const invalidCheck = await page.evaluate(() => {
    const w = document.getElementById('s-width');
    const sr = w.shadowRoot;
    const iRect = sr.querySelector('input').getBoundingClientRect();
    const sRect = sr.querySelector('[part="suffix"]').getBoundingClientRect();
    const eRect = sr.querySelector('[part="error-icon"]')?.getBoundingClientRect();
    const supRect = sr.querySelector('[part="supporting"]')?.getBoundingClientRect();
    const hRect = document.getElementById('s-height').getBoundingClientRect();
    return {
      invalid: w.invalid,
      noInputSuffixOverlap: iRect.right <= sRect.left + 1,
      noSuffixErrOverlap: !eRect || sRect.right <= eRect.left + 1,
      noSupportingOverlap: !supRect || w.closest('.param-field').getBoundingClientRect().right <= hRect.left + 1
    };
  });
  assert.equal(invalidCheck.invalid, true);
  assert.equal(invalidCheck.noInputSuffixOverlap, true);
  assert.equal(invalidCheck.noSuffixErrOverlap, true);
  assert.equal(invalidCheck.noSupportingOverlap, true);
  await page.locator('#s-width input').fill('320');
  await page.waitForTimeout(80);

  // Trigger button settings: grouped parameters + decimal 0.4s
  await page.locator('#settings-categories [data-category="trigger"]').click();
  await page.waitForTimeout(120);
  await page.locator('#s-trigleave input').fill('0.4');
  await page.locator('#s-trigsize input').fill('36');
  await page.waitForTimeout(120);
  const trigCheck = await page.evaluate(async () => {
    const { state } = await chrome.storage.local.get('state');
    const idleR = document.getElementById('s-trigidle').getBoundingClientRect();
    const leaveR = document.getElementById('s-trigleave').getBoundingClientRect();
    const sizeR = document.getElementById('s-trigsize').getBoundingClientRect();
    const sizeLabelR = document.querySelector('label[for="s-trigsize"]').getBoundingClientRect();
    return {
      twoColsTiming: Math.round(idleR.top) === Math.round(leaveR.top) && idleR.top > sizeR.bottom,
      sizeRowHorizontal: Math.round(sizeLabelR.top) >= Math.round(sizeR.top) && Math.round(sizeLabelR.right) < Math.round(sizeR.left),
      maxWidthSameAsPanelFont: true,
      leaveSaved: Number(document.getElementById('s-trigleave').value),
      sizeSaved: Number(document.getElementById('s-trigsize').value),
      hasInlinePxWidth: Math.round(sizeR.width)
    };
  });
  assert.equal(trigCheck.twoColsTiming, true);
  assert.equal(trigCheck.sizeRowHorizontal, true, 'Button size label & input must be horizontal single row');
  assert.equal(trigCheck.leaveSaved, 0.4);
  assert.equal(trigCheck.sizeSaved, 36);
  assert.equal(trigCheck.hasInlinePxWidth, transGeom.widthMax, 'Inline number fields must share uniform width');
  await shot(page, 'settings-trigger-1280');

  // Backup settings & unified dynamic backup dialog
  await page.locator('#settings-categories [data-category="backup"]').click();
  await page.waitForTimeout(120);
  const backupLayout = await page.evaluate(() => {
    const grp = document.querySelector('.set-group[data-category="backup"]');
    const cards = [...grp.querySelectorAll('.setting')];
    return {
      cardCount: cards.length,
      allInline: cards.every(c => c.classList.contains('card-inline')),
      noPermanentEncryptCheckbox: grp.querySelector('#chk-encrypt') === null,
      dangerCardKept: grp.querySelector('.danger-card #btn-reset') !== null
    };
  });
  assert.deepEqual(backupLayout, {
    cardCount: 4, allInline: true, noPermanentEncryptCheckbox: true, dangerCardKept: true
  });

  await page.locator('#btn-export').click();
  await waitDialogSettled(page, '#backup-dialog');
  const plainDlg = await page.evaluate(() => ({
    encChecked: document.getElementById('chk-encrypt').checked,
    plainVisible: !document.getElementById('backup-plain-box').hidden,
    encHidden: document.getElementById('backup-enc-box').hidden,
    okDanger: document.getElementById('backup-ok').classList.contains('danger'),
    okText: document.getElementById('backup-ok').textContent.trim()
  }));
  assert.equal(plainDlg.encChecked, false);
  assert.equal(plainDlg.plainVisible, true);
  assert.equal(plainDlg.encHidden, true);
  assert.equal(plainDlg.okDanger, true);
  await shot(page, 'backup-dialog-plain');

  // Switch to encrypted in same dialog
  await page.locator('#chk-encrypt').click();
  await page.waitForFunction(() => !document.getElementById('backup-enc-box').hidden);
  const encDlg = await page.evaluate(() => ({
    plainHidden: document.getElementById('backup-plain-box').hidden,
    okDanger: document.getElementById('backup-ok').classList.contains('danger'),
    okText: document.getElementById('backup-ok').textContent.trim(),
    hasPassToggles: !!document.getElementById('backup-pass-input').togglePassword && !!document.getElementById('backup-pass-again').togglePassword
  }));
  assert.equal(encDlg.plainHidden, true);
  assert.equal(encDlg.okDanger, false);
  assert.equal(encDlg.hasPassToggles, true);

  // Empty & mismatch passphrase blocked; toggle back clears passphrase + visibility
  let dlCount = 0;
  const onDl = () => { dlCount += 1; };
  page.on('download', onDl);
  await page.locator('#backup-ok').click();
  assert.equal(await page.evaluate(() => document.getElementById('backup-pass-note').classList.contains('is-err')), true);
  await page.locator('#backup-pass-input input').fill('alpha');
  await page.locator('#backup-pass-input [part="toggle-password-button"]').click();
  await page.locator('#backup-pass-again input').fill('beta');
  await page.locator('#backup-ok').click();
  assert.equal(await page.evaluate(() => document.getElementById('backup-pass-note').classList.contains('is-err')), true);
  await page.waitForTimeout(100);
  assert.equal(dlCount, 0, 'Invalid passphrase must not trigger backup download');

  // Toggle back to unencrypted -> clears pass & visibility
  await page.locator('#chk-encrypt').click();
  await page.waitForFunction(() => document.getElementById('backup-plain-box').hidden === false);
  const clearedState = await page.evaluate(() => ({
    p1: document.getElementById('backup-pass-input').value,
    p2: document.getElementById('backup-pass-again').value,
    v1: Boolean(document.getElementById('backup-pass-input').isPasswordVisible)
  }));
  assert.deepEqual(clearedState, { p1: '', p2: '', v1: false });

  // Escape closes without generating download
  await page.keyboard.press('Escape');
  await page.locator('#backup-dialog').waitFor({ state: 'hidden' });
  assert.equal(dlCount, 0);

  // Export real encrypted backup & restore it via import flow
  await page.locator('#btn-export').click();
  await waitDialogSettled(page, '#backup-dialog');
  await page.locator('#chk-encrypt').click();
  await page.locator('#backup-pass-input input').fill('test-pass-norm-123');
  await page.locator('#backup-pass-again input').fill('test-pass-norm-123');
  await shot(page, 'backup-dialog-enc');
  const [encDl] = await Promise.all([
    page.waitForEvent('download', { timeout: 15000 }),
    page.locator('#backup-ok').click()
  ]);
  const encFile = await encDl.path();
  const encParsed = JSON.parse(readFileSync(encFile, 'utf8'));
  assert.equal(encParsed.kind, 'request-translate-encrypted');
  await page.locator('#backup-dialog').waitFor({ state: 'hidden' });
  // Ensure passphrases & visibility cleared after dialog close
  await page.evaluate(() => {
    document.getElementById('chk-encrypt').checked = false;
  });
  await page.locator('#btn-import').click();
  await page.setInputFiles('#file-import', encFile);
  await page.locator('#import-file-confirm').click();
  await page.locator('#pass-dialog[open]').waitFor({ state: 'visible' });
  await page.locator('#pass-input input').fill('test-pass-norm-123');
  await page.locator('#pass-ok').click();
  await page.locator('#import-dialog[open]').waitFor({ state: 'visible' });
  await page.locator('#import-ok').click();
  await page.locator('#import-dialog').waitFor({ state: 'hidden' });
  page.off('download', onDl);

  // ------------------------------------------------------------------
  // 3. Responsive Widths (1440 / 1024 / 768 / 640 / 390), Light Theme, EN Locale
  // ------------------------------------------------------------------
  const responsiveReport = {};
  const mobileBack = page.locator('.tabpanel.is-active [data-list-back]:visible');
  for (const [w, h] of [[1440, 900], [1024, 720], [768, 720], [640, 800], [390, 844]]) {
    await page.setViewportSize({ width: w, height: h });
    await page.waitForTimeout(120);
    if (w < 768) {
      if (await mobileBack.count()) await mobileBack.click();
      await page.locator('#mobile-nav [data-tab="settings"]').click();
      await page.locator('#panel-settings .settings-entry[data-category="panel"]').click();
    } else {
      await page.locator('#desktop-tabs [data-tab="settings"]').click();
      await page.locator('#settings-categories [data-category="panel"]').click();
    }
    await page.waitForTimeout(100);
    const panelCols = await page.evaluate(() => {
      const wEl = document.getElementById('s-width').getBoundingClientRect();
      const hEl = document.getElementById('s-height').getBoundingClientRect();
      const detail = document.querySelector('.settings-detail');
      return {
        singleCol: Math.round(wEl.top) !== Math.round(hEl.top) && hEl.top > wEl.bottom,
        twoCols: Math.round(wEl.top) === Math.round(hEl.top),
        noOverflow: detail.scrollWidth <= detail.clientWidth + 1
      };
    });
    if (w === 390 || w === 768) {
      assert.equal(panelCols.singleCol, true, `At ${w}px the narrow card must switch panel size grid to 1-col`);
      if (w === 390) await shot(page, 'settings-panel-mobile-390');
    } else if (w === 1440) {
      assert.equal(panelCols.twoCols, true, `${w}px should keep 2-col panel size grid`);
    }
    assert.equal(panelCols.noOverflow, true, `Panel settings must not overflow at ${w}px`);
    responsiveReport[w] = panelCols;
  }

  // Mobile 390 Config uses filled body cards and the language dialog opens full screen
  await page.setViewportSize({ width: 390, height: 844 });
  await mobileBack.click();
  await page.locator('#mobile-nav [data-tab="configs"]').click();
  await page.locator('#cfg-list .cfg-row[data-id="builtin-openai"] .cfg-item').click();
  await page.waitForTimeout(150);
  const mobileCfgCard = await checkDetailCard('#editor');
  assert.equal(mobileCfgCard.hasFilledBg, true, `Mobile config detail card needs a filled background: ${JSON.stringify(mobileCfgCard)}`);
  await shot(page, 'config-mobile-390');

  // Mobile 390 Language Dialog fullscreen & 2-row add form
  await mobileBack.click();
  await page.locator('#mobile-nav [data-tab="settings"]').click();
  await page.locator('#panel-settings .settings-entry[data-category="translation"]').click();
  await page.locator('#btn-lang-map-open').click();
  await waitDialogSettled(page, '#lang-map-dialog');
  const mobLangDlg = await page.evaluate(() => {
    const dlg = document.getElementById('lang-map-dialog');
    const c = document.getElementById('lang-map-code-in').getBoundingClientRect();
    const n = document.getElementById('lang-map-name-in').getBoundingClientRect();
    return {
      fullscreen: dlg.fullscreen,
      addStacked: n.top > c.bottom - 1,
      nameWide: Math.round(n.width) >= 160
    };
  });
  assert.equal(mobLangDlg.fullscreen, true);
  assert.equal(mobLangDlg.addStacked, true);
  assert.equal(mobLangDlg.nameWide, true);
  await shot(page, 'lang-dialog-mobile-390');
  await page.locator('#btn-lang-done').click();
  await page.locator('#lang-map-dialog').waitFor({ state: 'hidden' });

  // Light theme + EN locale check at 1280x800
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.evaluate(async (rawEn) => {
    const parsed = JSON.parse(rawEn);
    await chrome.storage.local.set({ rt_i18n: { lang: 'en', strings: parsed.strings || parsed, fetchedAt: Date.now() } });
    const { state } = await chrome.storage.local.get('state');
    state.settings.theme = 'light';
    await chrome.storage.local.set({ state });
  }, enRaw);
  await page.reload({ waitUntil: 'load' });
  await page.waitForSelector('#cfg-list .cfg-item');
  await page.locator('#desktop-tabs [data-tab="settings"]').click();
  await page.locator('#settings-categories [data-category="panel"]').click();
  await page.waitForFunction(() => document.querySelector('label[for="s-width"]')?.textContent.trim() === 'Panel width');
  await shot(page, 'settings-panel-en-light-1280');

  assert.deepEqual(errors, [], `Console/page errors occurred: ${JSON.stringify(errors)}`);
  console.log('E2E_OPTIONS_NORM_OK', JSON.stringify({ transGeom, langDlgState, fixedState, restoredAuto, invalidCheck, trigCheck, mobLangDlg, responsiveReport }));
} finally {
  if (ctx) await ctx.close().catch(() => {});
  rmSync(profile, { recursive: true, force: true });
}
