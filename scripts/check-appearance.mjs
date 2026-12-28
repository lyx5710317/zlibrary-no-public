import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { resolveBrowser } from '../src/browser-config.js';
import { startLibrary } from '../src/server.js';

const views = [
  ['search', '#search-form'],
  ['booklist', '#website-booklist-form'],
  ['queue', '#queue-control-panel'],
  ['library', '#view-library form.panel'],
  ['settings', '#settings-form'],
];
const removedCopy = [
  '把想读的书，留在自己的书架上。',
  'LOCAL LIBRARY / 01',
  '为专注阅读留一点空间。',
  'MAKE YOURSELF AT HOME',
  '你的书房，你来设置。',
];
const accentFill = [112, 169, 201];
const tempRoot = await realpath(tmpdir());
const fixture = await mkdtemp(path.join(tempRoot, 'zlib-appearance-smoke-'));
assert.equal(path.dirname(fixture), tempRoot);
const dataDir = path.join(fixture, 'data');
const defaultDirectory = path.join(fixture, 'downloads');
const settingsFile = path.join(dataDir, 'settings.json');
const originalSettings = JSON.stringify({
  site: 'https://library.example',
  browser: 'edge',
  browserMode: 'visible',
  downloadDirectory: defaultDirectory,
  downloadConcurrency: 3,
}, null, 2);
const config = { demo: true, dataDir, defaultDirectory, port: 0 };
let service;
let browser;

function relativeLuminance(rgb) {
  const [red, green, blue] = rgb.map(value => {
    const sRGB = value / 255;
    return sRGB <= 0.04045 ? sRGB / 12.92 : ((sRGB + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

async function colors(page, selector) {
  return page.locator(selector).evaluate(element => {
    const pixel = document.createElement('canvas');
    pixel.width = 1;
    pixel.height = 1;
    const context = pixel.getContext('2d', { willReadFrequently: true });
    const chain = [];
    for (let node = element; node; node = node.parentElement) chain.unshift(getComputedStyle(node));
    const sample = () => [...context.getImageData(0, 0, 1, 1).data.slice(0, 3)];
    for (const style of chain) {
      context.fillStyle = style.backgroundColor;
      context.fillRect(0, 0, 1, 1);
    }
    const background = sample();
    context.fillStyle = chain.at(-1).color;
    context.fillRect(0, 0, 1, 1);
    return { background, text: sample() };
  });
}

function assertContrast({ background, text }, name, minimum = 4.5) {
  const levels = [relativeLuminance(background), relativeLuminance(text)].sort((a, b) => a - b);
  const ratio = (levels[1] + 0.05) / (levels[0] + 0.05);
  assert.ok(ratio >= minimum, `${name} contrast is ${ratio.toFixed(2)}:1`);
}

async function openView(page, view) {
  await page.locator(`nav [data-view="${view}"]`).click();
  await page.locator(`#view-${view}:not([hidden])`).waitFor();
}

async function appearance(page, theme) {
  await page.locator(`html[data-theme="${theme}"]`).waitFor({ state: 'attached' });
  const response = await page.request.get(new URL('/api/state', page.url()).href);
  assert.equal(response.status(), 200);
  const state = await response.json();
  assert.equal(state.demo, true);
  assert.equal(state.appearance.theme, theme);
  return state;
}

async function selectTheme(page, theme) {
  await page.locator('[data-settings="appearance-title"]').click();
  const saved = page.waitForResponse(response => new URL(response.url()).pathname === '/api/appearance' &&
    response.request().method() === 'POST');
  await page.locator(`input[name="appearance-theme"][value="${theme}"]`).check();
  const response = await saved;
  assert.equal(response.status(), 200);
  assert.deepEqual(await response.json(), { theme });
  await appearance(page, theme);
}

async function checkPalette(page, scheme) {
  await page.waitForFunction(expected => getComputedStyle(document.documentElement).colorScheme === expected, scheme);
  const paint = await colors(page, 'body');
  assert.deepEqual(paint.background, scheme === 'dark' ? [17, 17, 16] : [249, 249, 248]);
}

async function checkBrand(page, theme) {
  const image = page.getByRole('img', { name: 'ZlibraryNo', exact: true });
  await image.waitFor();
  await image.evaluate(image => image.decode());
  const tagline = page.locator('.brand small em');
  await tagline.waitFor();
  assert.equal(await tagline.innerText(), '通往知识和文化的门户\n每个人都可以使用');
  assert.equal(await tagline.evaluate(element => getComputedStyle(element).fontStyle), 'italic');
  assert.equal(await tagline.evaluate(element => getComputedStyle(element).textAlign), 'center');
  const logo = await page.locator('.brand-logo').boundingBox();
  const caption = await page.locator('.brand small').boundingBox();
  assert.ok(Math.abs(logo.x + logo.width / 2 - caption.x - caption.width / 2) < 1);
  assertContrast(await colors(page, '.brand small em'), `${theme} brand tagline`);
}

async function prepareDownloadProgress(page) {
  await page.locator('#query').fill('Pride');
  await page.locator('#search-submit').click();
  await page.locator('.book-card').first().waitFor();
  await page.locator('#select-all').check();
  await page.locator('#download-selected').click();
  await openView(page, 'queue');
  await page.locator('.download-overall-meter[value="1"][max="1"]').waitFor();
}

async function checkProgressFill(page, theme) {
  // Queue refreshes replace the meter node even when the completed value is unchanged.
  const meter = page.locator('.download-overall-meter[value="1"][max="1"]');
  await meter.evaluate(el => el.scrollIntoView({ block: 'center' }));
  const clip = await meter.boundingBox();
  assert.ok(clip && clip.height > 0);
  const image = await page.screenshot({ clip });
  // A progress element's pseudo-element color is not exposed reliably by Chromium.
  const fill = await page.evaluate(async base64 => {
    const preview = new Image();
    preview.src = 'data:image/png;base64,' + base64;
    await preview.decode();
    const canvas = document.createElement('canvas');
    canvas.width = preview.width;
    canvas.height = preview.height;
    const context = canvas.getContext('2d');
    context.drawImage(preview, 0, 0);
    const center = context.getImageData(Math.floor(canvas.width / 2), Math.floor(canvas.height / 2), 1, 1);
    return [...center.data.slice(0, 3)];
  }, image.toString('base64'));
  assert.deepEqual(fill, accentFill, `${theme} rendered download progress fill`);
}

async function checkAccentInteractions(page, theme) {
  const primary = page.locator('#search-submit');
  await page.mouse.move(1, 1);
  const primaryPaint = await colors(page, '#search-submit');
  assert.deepEqual(primaryPaint.background, accentFill, `${theme} primary button fill`);
  assertContrast(primaryPaint, `${theme} primary action`);

  const selected = await colors(page, 'nav .nav.active');
  const unselected = await colors(page, 'nav [data-view="settings"]');
  assert.deepEqual(await colors(page, 'nav .nav.active .ui-icon').then(paint => paint.text),
    theme === 'light' ? [52, 107, 137] : [146, 198, 225], `${theme} selected navigation icon`);
  assert.notDeepEqual(selected.background, unselected.background, `${theme} navigation selection background`);
  assertContrast(selected, `${theme} selected navigation`);
  assertContrast(await colors(page, '#toggle-filters'), `${theme} secondary action`);

  await primary.hover();
  const hover = await colors(page, '#search-submit');
  assert.notDeepEqual(hover.background, accentFill, `${theme} primary hover fill`);
  assertContrast(hover, `${theme} hovered primary action`);

  await page.locator('#query').focus();
  await page.keyboard.press('Tab');
  const focus = await primary.evaluate(button => {
    const style = getComputedStyle(button);
    return {
      visible: button.matches(':focus-visible') && style.outlineStyle === 'solid',
      color: style.outlineColor.match(/\d+/g)?.slice(0, 3).map(Number),
    };
  });
  assert.equal(focus.visible, true, `${theme} primary keyboard focus`);
  const panel = await colors(page, '#search-form');
  assertContrast({ background: panel.background, text: focus.color }, `${theme} focus outline`, 3);
}

async function paintViews(page, theme) {
  const shell = await colors(page, 'body');
  if (theme === 'light') assert.deepEqual(shell.background, [249, 249, 248]);
  else assert.ok(relativeLuminance(shell.background) < 0.15);
  assertContrast(shell, `${theme} body`);
  await checkBrand(page, theme);
  for (const [view, selector] of views) {
    await openView(page, view);
    if (view === 'settings') await page.locator('[data-settings="site-settings-title"]').click();
    const paint = await colors(page, selector);
    assert.ok(theme === 'light'
      ? relativeLuminance(paint.background) > 0.7
      : relativeLuminance(paint.background) < 0.15, `${theme} ${view} panel background`);
    assertContrast(paint, `${theme} ${view} panel`);
    assertContrast(await colors(page, 'nav [data-view="settings"]'), `${theme} navigation`);
    if (view === 'queue') await checkProgressFill(page, theme);
  }
  await openView(page, 'search');
  await checkAccentInteractions(page, theme);
}

try {
  await mkdir(dataDir);
  await writeFile(settingsFile, originalSettings, 'utf8');
  service = await startLibrary(config);
  const originalOrigin = service.origin;
  const { executablePath } = await resolveBrowser('auto');
  browser = await chromium.launch({ executablePath, headless: true });
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const pageErrors = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  await page.goto(originalOrigin);
  await page.locator('#demo-banner:not([hidden])').waitFor();
  const initial = await appearance(page, 'light');
  await prepareDownloadProgress(page);
  await paintViews(page, 'light');

  await openView(page, 'settings');
  assert.match(await page.locator('nav [data-view="settings"]').textContent(), /设置\s*$/);
  assert.doesNotMatch(await page.locator('nav [data-view="settings"]').textContent(), /站点设置/);
  await page.getByRole('region', { name: '设置', exact: true }).waitFor();
  for (const name of ['账号', '下载', '传书', '通用', '同步', '诊断']) {
    await page.locator('[data-settings]').filter({ hasText: new RegExp('^' + name + '$') }).click();
    await page.getByRole('heading', { name, exact: true }).waitFor();
  }
  const copy = (await page.locator('body').textContent()).replace(/\s+/g, '');
  for (const phrase of removedCopy) assert.ok(!copy.includes(phrase.replace(/\s+/g, '')), phrase);
  assert.equal(await page.locator('#site-url').inputValue(), initial.settings.site);
  assert.equal(await page.locator('#download-directory-input').inputValue(), defaultDirectory);
  await page.locator('[data-settings="site-settings-title"]').click();
  await page.locator('#site-url').fill('https://draft.example');
  await selectTheme(page, 'dark');
  assert.equal(await page.locator('#site-url').inputValue(), 'https://draft.example');
  await paintViews(page, 'dark');

  await page.reload();
  await page.locator('#demo-banner:not([hidden])').waitFor();
  await appearance(page, 'dark');
  assert.ok(relativeLuminance((await colors(page, 'body')).background) < 0.15);
  assert.deepEqual(pageErrors, []);
  await page.close();
  await service.close();

  service = await startLibrary(config);
  assert.notEqual(service.origin, originalOrigin, 'restart assigned a separate origin');
  const reopened = await browser.newPage({ viewport: { width: 390, height: 844 } });
  reopened.on('pageerror', error => pageErrors.push(error.message));
  await reopened.goto(service.origin);
  await reopened.locator('#demo-banner:not([hidden])').waitFor();
  assert.deepEqual((await appearance(reopened, 'dark')).settings, initial.settings);
  await checkBrand(reopened, 'dark mobile');
  assert.ok(await reopened.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await openView(reopened, 'settings');
  assert.equal(await reopened.locator('#site-url').inputValue(), initial.settings.site);
  assert.equal(await reopened.locator('#browser-choice').inputValue(), 'edge');
  assert.equal(await reopened.locator('#download-concurrency').inputValue(), '3');
  assert.equal(await reopened.locator('#download-directory-input').inputValue(), defaultDirectory);
  assert.equal(await reopened.locator('input[name="appearance-theme"][value="dark"]').isChecked(), true);
  await reopened.emulateMedia({ colorScheme: 'light' });
  await selectTheme(reopened, 'system');
  await checkPalette(reopened, 'light');
  assert.ok(await reopened.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await reopened.emulateMedia({ colorScheme: 'dark' });
  await checkPalette(reopened, 'dark');
  await reopened.emulateMedia({ colorScheme: 'light' });
  await checkPalette(reopened, 'light');
  assert.ok(await reopened.getByRole('radio', { name: '跟随系统' }).isChecked());
  const english = reopened.getByRole('radio', { name: 'English' });
  for (const selector of ['#site-auto', '#download-directory-input']) {
    const toggle = () => reopened.locator(selector).evaluate(field => {
      if (field.type === 'checkbox') field.click();
      else field.value = field.value.endsWith('-draft') ? field.value.slice(0, -6) : field.value + '-draft';
    });
    await toggle();
    let prompt;
    reopened.once('dialog', async dialog => { prompt = dialog.message(); await dialog.dismiss(); });
    await english.click();
    assert.match(prompt, /未保存/);
    assert.ok(await reopened.getByRole('radio', { name: '简体中文' }).isChecked());
    await toggle();
  }
  await english.check();
  await reopened.locator('html[lang="en"] #appearance-title:visible').waitFor();
  assert.equal(await reopened.locator('#appearance-title').textContent(), 'General');
  assert.ok(await reopened.getByRole('radio', { name: 'System' }).isChecked());
  assert.ok(await reopened.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await reopened.close();
  await service.close();

  service = await startLibrary(config);
  const systemPage = await browser.newPage({ colorScheme: 'dark' });
  systemPage.on('pageerror', error => pageErrors.push(error.message));
  await systemPage.goto(service.origin);
  await systemPage.locator('#demo-banner:not([hidden])').waitFor();
  assert.equal((await appearance(systemPage, 'system')).appearance.language, 'en');
  assert.equal(await systemPage.locator('html').getAttribute('lang'), 'en');
  assert.equal(await systemPage.locator('nav [data-view="library"]').textContent(), 'My library');
  await openView(systemPage, 'settings');
  await systemPage.locator('[data-settings="appearance-title"]').click();
  await systemPage.getByRole('radio', { name: '简体中文' }).check();
  await systemPage.locator('html[lang="zh-CN"] #appearance-title:visible').waitFor();
  assert.equal(await systemPage.locator('#appearance-title').textContent(), '通用');
  assert.equal((await appearance(systemPage, 'system')).appearance.language, 'zh-CN');
  await checkPalette(systemPage, 'dark');
  await openView(systemPage, 'settings');
  await selectTheme(systemPage, 'light');
  await checkPalette(systemPage, 'light');
  await systemPage.emulateMedia({ colorScheme: 'light' });
  await systemPage.locator('html:not([data-system-dark])').waitFor({ state: 'attached' });
  await systemPage.emulateMedia({ colorScheme: 'dark' });
  await systemPage.locator('html[data-system-dark]').waitFor({ state: 'attached' });
  await checkPalette(systemPage, 'light');
  assert.equal(await readFile(settingsFile, 'utf8'), originalSettings);
  assert.deepEqual(pageErrors, []);
  console.log('PASS: manual and live system themes, accent colors, readable interaction states, rendered progress, desktop/mobile brand, settings layout, restart persistence, and legacy configuration.');
} finally {
  await browser?.close();
  await service?.close();
  await rm(fixture, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
