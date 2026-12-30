import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
const origin = process.env.TEST_ORIGIN || 'http://127.0.0.1:3210';
const browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL || 'chrome', headless: true });
const errors = [];
try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 1080 }, acceptDownloads: true });
  const page = await context.newPage();
  page.on('pageerror', e => errors.push(e.message));
  await page.goto(origin);
  await page.waitForFunction(() => !document.querySelector('#demo-banner').hidden);
  assert.equal(await page.locator('#breadcrumb').count(), 0);
  assert.equal(await page.getByText('LIBRARY WORKSPACE', { exact: true }).count(), 0);
  assert.equal(await page.locator('#exit-app').count(), 0);
  await page.locator('.brand img[src="/brand-logo.png"]').evaluate(image => image.decode());
  const tagline = await page.locator('.brand small em').innerText();
  assert.equal(tagline, '通往知识和文化的门户\n每个人都可以使用');
  const initialState = await (await context.request.get(`${origin}/api/state`)).json();
  if (initialState.queue.batches?.length) {
    const deleted = await context.request.post(`${origin}/api/queue/action`, { headers: { 'X-Local-Client': '1' }, data: { action: 'batch-delete-selected', ids: initialState.queue.batches.map(batch => batch.id) } });
    assert.equal(deleted.status(), 200);
  }
  const cleared = await context.request.post(`${origin}/api/queue/action`, { headers: { 'X-Local-Client': '1' }, data: { action: 'clear' } });
  assert.equal(cleared.status(), 200);
  await page.locator('.nav[data-view="queue"]').click();
  await page.locator('#queue-empty').waitFor();
  assert.equal(await page.locator('#queue-control-panel').isVisible(), false);
  await page.locator('#queue-empty [data-view="search"]').click();
  assert.equal(await page.locator('#search-filters').isVisible(), false);
  await page.locator('#query').fill('a');
  await page.locator('#search-submit').click();
  await page.waitForSelector('.book-card');
  assert.ok(await page.locator('.book-card').count() >= 4);
  await mkdir('test-results', { recursive: true });
  await page.screenshot({ path: 'test-results/search-desktop.png', fullPage: true });
  await page.locator('#toggle-filters').click();
  await page.locator('#search-filters [name="format"]').selectOption('PDF');
  await page.locator('#toggle-filters').click();
  await page.getByRole('button', { name: '清除筛选 PDF' }).waitFor();
  await page.locator('#query').fill('Pride');
  await page.locator('#search-submit').click();
  await page.waitForFunction(() => document.querySelector('#results-title').textContent.includes('Pride') && document.querySelectorAll('.book-card').length === 1);
  assert.equal(await page.locator('.book-card .format-tag').innerText(), 'PDF');
  await page.locator('#select-all').check();
  await page.locator('#download-selected').click();
  await page.locator('.nav[data-view="queue"]').click();
  await page.waitForSelector('#queue-list .status-completed');
  const [download] = await Promise.all([page.waitForEvent('download'), page.locator('#queue-list a').first().click()]);
  assert.match(download.suggestedFilename(), /\.demo\.txt$/);
  await page.locator('#queue-list [data-transfer-job]').first().click();
  await page.waitForFunction(() => !document.querySelector('#transfer-send').disabled);
  assert.match(await page.locator('#transfer-book-name').innerText(), /\.demo\.txt$/);
  assert.equal(await page.locator('#transfer-target input[value="koreader"]').count(), 0);
  await page.locator('#transfer-target input[value="boox"]').check();
  await page.locator('#transfer-send').click();
  await page.waitForFunction(() => document.querySelector('#transfer-result').textContent.includes('演示传书完成'));
  await page.locator('#transfer-close').click();
  await page.locator('.nav[data-view="library"]').click();
  await page.locator('.library-cover-open').first().click();
  await page.locator('#library-book-dialog [data-transfer-library]').click();
  await page.waitForFunction(() => !document.querySelector('#transfer-send').disabled);
  await page.locator('#transfer-target input[value="boox"]').check();
  await page.locator('#transfer-send').click();
  await page.waitForFunction(() => document.querySelector('#transfer-send').textContent === '确认重新发送');
  await page.locator('#transfer-close').click();
  await page.locator('#library-book-dialog').getByRole('button', { name: '关闭' }).click();
  const coverArt = page.locator('#local-library-results .library-cover-art').first();
  const desktopCover = await coverArt.boundingBox();
  await page.setViewportSize({ width: 390, height: 844 });
  const mobileCover = await coverArt.boundingBox();
  await page.locator('[data-library-layout="grid"]').click();
  await page.waitForFunction(() => document.querySelector('[data-library-layout="grid"]').getAttribute('aria-pressed') === 'true');
  await page.locator('#local-library-results [data-transfer-library]').first().waitFor();
  assert.ok(mobileCover.width < (await coverArt.boundingBox()).width);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.setViewportSize({ width: 1440, height: 1080 });
  assert.ok(desktopCover.width < (await coverArt.boundingBox()).width);
  assert.ok((await page.locator('.library-grid-card').first().boundingBox()).width < 180);
  await page.locator('[data-library-layout="list"]').click();
  await page.locator('#local-library-results .library-row').first().waitFor();
  const demoDates = page.locator('.library-row .library-book-dates').first();
  assert.deepEqual(await demoDates.locator('dt').allTextContents(), ['添加时间', '下载时间']);
  assert.equal(await demoDates.locator('time').count(), 2);

  const longTitle = '拉普拉斯的魔女【' + '这是一段用来验证超长书名自动省略的内容。'.repeat(10) + '】';
  const libraryItems = Array.from({ length: 12 }, (_, index) => {
    const title = index ? `书籍 ${index + 1}` : longTitle;
    return { id: `layout-${index}`, title, filename: title + '.epub', format: 'EPUB', author: '作者', availability: index === 10 ? 'missing' : 'available' };
  });
  libraryItems[1] = {
    ...libraryItems[1], format: 'TXT', filename: '书籍 2.txt', derivedFrom: libraryItems[0].id,
    addedAt: '2026-11-12T00:00:00.000Z', addedAtEstimated: true, downloadedAt: null,
  };
  const libraryRoute = '**/api/library?*';
  await page.route(libraryRoute, route => route.fulfill({ json: { items: libraryItems, page: 1, pages: 1, total: libraryItems.length } }));
  await page.locator('#local-library-refresh').click();
  await page.waitForFunction(() => document.querySelectorAll('#local-library-results .library-row').length === 12);
  for (const width of [700, 1024, 1280]) {
    await page.setViewportSize({ width, height: 760 });
    const fits = await page.locator('#local-library-results').evaluate(list => {
      const { left, right } = list.getBoundingClientRect();
      return list.scrollWidth <= list.clientWidth + 1 && [...list.querySelectorAll('.library-row button, .library-row a')].every(item => {
        const box = item.getBoundingClientRect();
        return !box.width || (box.left >= left && box.right <= right + 1);
      });
    });
    assert.ok(fits, 'Long titles must keep library actions within ' + width);
  }
  await page.setViewportSize({ width: 390, height: 844 });
  const savedDates = page.locator('.library-row .library-book-dates').nth(1);
  assert.equal(await savedDates.locator('time').getAttribute('datetime'), libraryItems[1].addedAt);
  assert.match(await savedDates.locator('dd').first().innerText(), /（约）$/);
  assert.equal(await savedDates.locator('dd').count(), 1, 'Omit a missing download timestamp');
  assert.ok(await savedDates.evaluate(dates => dates.scrollWidth <= dates.clientWidth));
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.setViewportSize({ width: 1440, height: 1080 });
  const unavailable = page.locator('.library-row').nth(10);
  await unavailable.scrollIntoViewIfNeeded();
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await unavailable.click({ button: 'right' });
  assert.deepEqual(await page.getByRole('menuitem').allTextContents(), ['查看详情', '移出书库']);
  await page.keyboard.press('Escape');
  const secondBook = page.locator('.library-row').nth(1);
  const menuTrigger = secondBook.locator('.book-menu-trigger');
  await menuTrigger.scrollIntoViewIfNeeded();
  // Let the pending scroll event settle before opening a menu that dismisses on scroll.
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await menuTrigger.click();
  await page.getByRole('menuitem', { name: '查看详情' }).click();
  const details = page.locator('#library-book-dialog');
  assert.equal(await details.locator('h2').innerText(), libraryItems[1].title);
  const booksBox = await page.locator('.library-collection').boundingBox();
  assert.ok((await details.boundingBox()).x >= booksBox.x + booksBox.width);
  await page.setViewportSize({ width: 700, height: 800 });
  await page.waitForFunction(() => document.querySelector('#library-book-dialog').matches(':modal'));
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.keyboard.press('Escape');
  await details.waitFor({ state: 'hidden' });
  await page.setViewportSize({ width: 1440, height: 1080 });
  const listTitle = page.locator('.library-row h3').first();
  assert.equal(await listTitle.getAttribute('title'), longTitle);
  assert.ok(await listTitle.evaluate(node => getComputedStyle(node).textOverflow === 'ellipsis' && (node.scrollWidth > node.clientWidth || node.scrollHeight > node.clientHeight)));
  assert.equal(await page.locator('.library-row .format-tag').nth(1).textContent(), 'TXT · 转换版');

  const conversionRoute = /\/api\/conversions(?:\/(?:start|cancel))?$/;
  const conversionJobs = [];
  const conversionRequests = new Set();
  await page.route(conversionRoute, route => {
    const pathname = new URL(route.request().url()).pathname;
    if (pathname.endsWith('/start')) {
      const { libraryId, format, requestId } = route.request().postDataJSON();
      assert.equal(route.request().headers()['x-local-client'], '1');
      assert.match(requestId, /^[0-9a-f-]{36}$/i);
      assert.ok(!conversionRequests.has(requestId));
      conversionRequests.add(requestId);
      const source = conversionJobs.length ? libraryItems[1] : libraryItems[0];
      assert.equal(libraryId, source.id);
      assert.equal(format, source.format === 'EPUB' ? 'TXT' : 'EPUB');
      const job = { id: `conversion-${conversionJobs.length}`, sourceLibraryId: source.id, sourceTitle: source.title,
        sourceFormat: source.format, format, status: 'queued', createdAt: new Date().toISOString() };
      conversionJobs.unshift(job);
      return route.fulfill({ json: { job } });
    }
    if (pathname.endsWith('/cancel')) {
      assert.equal(route.request().postDataJSON().id, conversionJobs[0].id);
      conversionJobs[0].status = 'cancelled';
      return route.fulfill({ json: { job: conversionJobs[0] } });
    }
    return route.fulfill({ json: { available: true, jobs: conversionJobs, targets: { EPUB: ['TXT'], TXT: ['EPUB'] } } });
  });
  const conversion = page.locator('#conversion-dialog');
  const tabs = conversion.locator(':scope > .settings-navigation button');
  const libraryNav = page.locator('.nav[data-view="library"]');
  await page.locator('.library-row').first().locator('[data-library-action="details"]').click();
  await page.locator('#library-book-dialog .library-more > summary').click();
  await page.locator('#library-book-dialog [data-library-action="convert"]').click();
  assert.deepEqual(await tabs.evaluateAll(buttons => buttons.map(button => button.dataset.conversionTab)), ['convert', 'export', 'jobs']);
  for (const width of [320, 700, 1440]) {
    await page.setViewportSize({ width, height: 820 });
    const [start, controls, options] = await Promise.all(
      ['#conversion-start', '.conversion-submit-actions', '.convert-checks'].map(selector =>
        conversion.locator('#conversion-form ' + selector).boundingBox()));
    assert.ok(start.width >= 125 && start.width <= 150 && Math.abs(start.height - 32) <= 1);
    assert.ok(Math.abs(controls.x + controls.width - start.x - start.width) < 1);
    if (width === 320) assert.ok(start.y >= options.y + options.height);
    else assert.ok(Math.abs(start.y - options.y) < 1);
  }
  assert.equal(await conversion.locator('#conversion-format').textContent(), 'EPUB → TXT');
  await conversion.getByRole('button', { name: '开始转换' }).click();
  await conversion.getByRole('button', { name: '取消转换' }).click();
  await conversion.getByText('已取消', { exact: true }).waitFor();
  await libraryNav.click();
  await page.locator('.library-row').nth(1).locator('[data-library-action="details"]').click();
  await page.locator('#library-book-dialog .library-more > summary').click();
  await page.locator('#library-book-dialog [data-library-action="convert"]').click();
  assert.equal(await conversion.locator('#conversion-format').textContent(), 'TXT → EPUB');
  await conversion.getByRole('button', { name: '开始转换' }).click();
  await conversion.getByText('等待转换', { exact: true }).waitFor();
  conversionJobs[0].status = 'completed';
  conversionJobs[0].resultLibraryId = libraryItems[2].id;
  const convertedCopy = conversion.getByRole('link', { name: '保存副本' });
  await convertedCopy.waitFor();
  assert.equal(await convertedCopy.getAttribute('href'), `/api/library/files/${libraryItems[2].id}`);
  await libraryNav.click();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator('#open-conversions').click();
  await conversion.getByText('已加入书库', { exact: true }).waitFor();
  assert.ok(await conversion.evaluate(node => node.scrollWidth <= node.clientWidth));
  await libraryNav.click();
  await page.setViewportSize({ width: 1440, height: 1080 });

  await page.locator('[data-library-layout="grid"]').click();
  const cards = page.locator('.library-grid-card');
  const gridTitle = cards.first().locator('h3');
  assert.equal(await gridTitle.getAttribute('title'), longTitle);
  assert.ok(await gridTitle.evaluate(node => {
    const style = getComputedStyle(node);
    return style.webkitLineClamp === '2' && Math.abs(node.getBoundingClientRect().height - 2 * parseFloat(style.lineHeight)) < 1;
  }));
  for (const viewport of [{ width: 1440, height: 1080 }, { width: 390, height: 844 }]) {
    await page.setViewportSize(viewport);
    const bounds = await cards.evaluateAll(nodes => nodes.map(node => {
      const { width, height, top } = node.getBoundingClientRect();
      return { width, height, top };
    }));
    assert.ok(new Set(bounds.map(bound => bound.top)).size > 1, 'Fixture should span multiple rows');
    assert.ok(bounds.every(bound => bound.width === bounds[0].width && bound.height === bounds[0].height));
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  }
  await cards.first().locator('.library-cover-open').click();
  assert.equal(await page.locator('#library-book-title').textContent(), longTitle);
  await page.locator('#library-book-dialog .library-more > summary').click();
  await page.locator('#library-book-dialog').getByRole('button', { name: '转换…' }).click();
  assert.equal(await conversion.locator('#conversion-format').textContent(), 'EPUB → TXT');
  await libraryNav.click();
  assert.equal(await page.locator('#library-book-dialog').isVisible(), false);
  await page.locator('[data-library-layout="cover"]').click();
  assert.equal(await page.locator('.library-cover-tile .library-cover-open').first().getAttribute('title'), longTitle);
  await page.reload();
  await page.locator('.nav[data-view="library"]').click();
  await page.locator('#open-conversions').click();
  await conversion.getByText('已加入书库', { exact: true }).waitFor();
  await libraryNav.click();
  // A mixed batch must keep both skipped and rejected books selected when returning.
  await page.setViewportSize({ width: 700, height: 800 });
  await page.locator('#local-library-refresh').click();
  await page.locator('[data-library-layout="cover"]').click();
  await page.locator('[data-library-id="layout-0"] .library-cover-open').waitFor({ timeout: 5000 });
  await page.locator('#library-select').click();
  const choices = page.locator('.library-choice input');
  await page.locator('label.library-cover-open').first().click({ timeout: 5000 });
  assert.ok(await choices.first().isChecked());
  await choices.nth(1).check();
  await choices.nth(2).check();
  await page.locator('[data-batch-book="convert"]').click();
  await page.locator('#library-target').selectOption('EPUB');
  assert.equal(await page.locator('#library-target-count').textContent(), '可转换 1 本 · 跳过 2 本');
  await page.locator('#library-target').selectOption('TXT');
  assert.equal(await page.locator('#library-target-count').textContent(), '可转换 2 本 · 跳过 1 本');
  let submitted;
  const batchRoute = '**/api/conversions/batch';
  await page.route(batchRoute, route => {
    submitted = route.request().postDataJSON();
    return route.fulfill({ json: { results: [
      { id: libraryItems[0].id, jobId: 'test-conversion' },
      { id: libraryItems[2].id, error: '模拟提交失败' },
    ] } });
  });
  await page.locator('#library-action-go').click();
  await page.locator('#conversion-batch-report').waitFor();
  assert.deepEqual(submitted, { format: 'TXT', ids: [libraryItems[0].id, libraryItems[2].id] });
  assert.deepEqual(await page.locator('#conversion-batch-report li').allTextContents(), [
    libraryItems[2].title + ' · 模拟提交失败', libraryItems[1].title + ' · 已是目标格式',
  ]);
  await page.locator('#conversion-reselect').click();
  await page.locator('#library-selected-count').waitFor();
  assert.equal(await page.locator('#library-selected-count').textContent(), '已选 2 本');
  assert.deepEqual(await choices.evaluateAll(nodes => nodes.slice(0, 3).map(node => node.checked)), [false, true, true]);
  await page.locator('#library-select').click();
  await page.unroute(batchRoute);
  await page.unroute(conversionRoute);
  await page.unroute(libraryRoute);
  await page.setViewportSize({ width: 1440, height: 1080 });

  await page.locator('.nav[data-view="booklist"]').click();
  await page.locator('[data-source="text"]').click();
  await page.locator('#booklist-text').fill('红楼梦\nWalden\n红楼梦');
  await page.locator('#parse-list').click();
  await page.waitForFunction(() => document.querySelector('#match-meta').textContent.includes('已导入 2 本'));
  await page.locator('#match-list').click();
  await page.waitForFunction(() => document.querySelectorAll('#match-results [data-match-id]').length === 3);
  for (const option of await page.locator('#match-results [data-match-id]').all()) await option.check();
  assert.equal(await page.locator('#download-matches').isEnabled(), true);
  await page.screenshot({ path: 'test-results/booklist-desktop.png', fullPage: true });
  await page.locator('#download-matches').click();
  let beforeBooklist;
  for (let attempt = 0; attempt < 80; attempt++) {
    const state = await (await context.request.get(`${origin}/api/state`)).json();
    if (!state.queue.busy && state.queue.jobs.every(job => job.status !== 'queued' && job.status !== 'running')
      && state.queue.batches.some(batch => batch.title === '本地导入书单' && batch.completed === 3)) {
      beforeBooklist = state;
      break;
    }
    await delay(100);
  }
  assert.ok(beforeBooklist, 'The three confirmed versions must finish before changing settings');
  const setSerial = await context.request.post(`${origin}/api/settings`, { headers: { 'X-Local-Client': '1' }, data: { ...beforeBooklist.settings, downloadConcurrency: 1 } });
  assert.equal(setSerial.status(), 200, setSerial.ok() ? undefined : (await setSerial.json()).error);
  await page.locator('.nav[data-view="booklist"]').click();
  await page.locator('[data-source="website"]').click();
  await page.locator('#website-booklist-url').fill('https://zh.z-library.sk/booklist/123/abc/test.html');
  await page.locator('#import-website-booklist').click();
  await page.waitForFunction(() => document.querySelector('#website-booklist-meta').textContent.includes('读取完成'));
  await page.locator('#download-website-selected').click();
  await page.waitForSelector('#pause-website-downloads:not([hidden])');
  await page.locator('#pause-website-downloads').click();
  await page.waitForSelector('#resume-website-downloads:not([hidden])');
  const pausedState = await (await context.request.get(`${origin}/api/state`)).json();
  assert.equal(pausedState.queue.paused, false);
  assert.equal(pausedState.queue.batches.find(batch => batch.id === pausedState.websiteBooklist.id).state, 'paused');
  assert.ok(pausedState.queue.jobs.some(job => job.status === 'queued'));
  await page.locator('#resume-website-downloads').click();
  await page.waitForFunction(() => document.querySelector('#website-booklist-progress').textContent.includes('100%'));
  await page.locator('#website-booklist-url').fill('https://zh.z-library.sk/booklist/124/def/second.html');
  await page.locator('#import-website-booklist').click();
  await page.waitForFunction(() => document.querySelector('#website-booklist-title').textContent === 'second' && document.querySelector('#website-booklist-meta').textContent.includes('读取完成'));
  await page.locator('#download-website-selected').click();
  await page.waitForSelector('#website-ready:not([hidden])');
  const secondInProgress = await page.locator('#cancel-website-downloads').isVisible();
  if (secondInProgress) await page.locator('#cancel-website-downloads').click();
  else assert.match(await page.locator('#website-ready-text').textContent(), /已复用/);
  await page.reload();
  await page.locator('.nav[data-view="queue"]').click();
  await page.waitForFunction(() => document.querySelectorAll('.batch-record').length === 3);
  const completedBatch = page.locator('.batch-record').filter({ hasText: 'test' });
  await completedBatch.locator('summary').click();
  await completedBatch.locator('.batch-book-row').first().waitFor();
  assert.ok(await completedBatch.locator('.status-completed').count());
  const secondBatch = page.locator('.batch-record').filter({ hasText: 'second' });
  await secondBatch.locator('summary').click();
  if (await secondBatch.locator('[data-search-title]').count()) {
    const failedTitle = await secondBatch.locator('[data-search-title]').first().getAttribute('data-search-title');
    await secondBatch.locator('[data-search-title]').first().click();
    await page.waitForFunction(title => document.querySelector('#results-title').textContent.includes(title), failedTitle);
  }
  await page.locator('.nav[data-view="queue"]').click();
  await secondBatch.locator('[data-batch-select]').check();
  const queueSaved = Promise.withResolvers();
  const releaseResponse = Promise.withResolvers();
  await page.route('**/api/queue/action', async route => {
    const response = await route.fetch();
    queueSaved.resolve(response.status());
    await releaseResponse.promise;
    await route.fulfill({ response });
  }, { times: 1 });
  await page.locator('#delete-selected-batches').click();
  try {
    assert.equal(await queueSaved.promise, 200);
    assert.equal(await page.locator('#settings-form button[type="submit"]').isDisabled(), true);
    assert.equal(await page.locator('#download-settings-form button[type="submit"]').isDisabled(), true);
  } finally { releaseResponse.resolve(); }
  await page.locator('#download-settings-form button[type="submit"]:enabled').waitFor({ state: 'attached' });
  await page.waitForFunction(() => document.querySelectorAll('.batch-record').length === 2);
  await page.screenshot({ path: 'test-results/queue-desktop.png', fullPage: true });
  await page.locator('.nav[data-view="settings"]').click();
  await page.waitForSelector('#view-settings:not([hidden])');
  assert.deepEqual(await page.locator('#view-settings .settings-section-title').allTextContents(), ['账号', '下载', '传书', '通用', '同步', '诊断']);
  assert.deepEqual(await page.locator('[data-ai-settings="preference"], #ai-preference-title').allTextContents(), ['PDF 处理方式', 'PDF 处理方式']);
  assert.equal(await page.locator('#quota-recovery-options').evaluate(element => element.open), false);
  const priorSettings = await (await context.request.get(`${origin}/api/state`)).json();
  await page.locator('[data-settings="download-settings-title"]').click();
  await page.locator('#download-concurrency').selectOption('3');
  await page.locator('[data-settings="site-settings-title"]').click();
  await page.waitForFunction(() => document.querySelector('#site-check-result').dataset.status === 'demo');
  await page.locator('#site-registry-refresh').click();
  await page.getByText(/^已检查站点名单 · \d{4}-\d{2}-\d{2}$/).waitFor();
  const advancedBrowser = page.getByText('高级浏览器设置', { exact: true });
  assert.equal(await advancedBrowser.evaluate(summary => summary.parentElement.open), false);
  await advancedBrowser.click();
  await page.locator('#browser-mode').selectOption('visible');
  const [accountResult] = await Promise.all([
    page.waitForResponse(response => response.url() === origin + '/api/settings' && response.request().method() === 'POST'),
    page.locator('#settings-form button[type="submit"]').click(),
  ]);
  assert.ok(accountResult.ok(), accountResult.ok() ? undefined : await accountResult.text());
  await page.getByText('账号设置已保存', { exact: true }).waitFor();
  const accountSaved = await (await context.request.get(`${origin}/api/state`)).json();
  assert.equal(accountSaved.settings.browserMode, 'visible');
  assert.equal(accountSaved.settings.downloadConcurrency, priorSettings.settings.downloadConcurrency);
  assert.equal(await page.locator('#download-concurrency').inputValue(), '3');
  await page.locator('[data-settings="download-settings-title"]').click();
  await page.locator('#download-settings-form button[type="submit"]').click();
  await page.getByText('下载设置已保存', { exact: true }).waitFor();
  const savedState = await (await context.request.get(`${origin}/api/state`)).json();
  assert.equal(savedState.settings.downloadConcurrency, 3);
  assert.equal(savedState.settings.browserMode, 'visible');
  assert.equal(savedState.queue.concurrency, 3);
  await page.screenshot({ path: 'test-results/settings-desktop.png', fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'Mobile settings layout must not overflow horizontally');
  await page.locator('.nav[data-view="queue"]').click();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'Mobile queue layout must not overflow horizontally');
  await page.screenshot({ path: 'test-results/queue-mobile.png', fullPage: true });
  await page.locator('.nav[data-view="search"]').click();
  await page.locator('#query').fill('a');
  await page.locator('#search-submit').click();
  await page.waitForSelector('.book-card');
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'Mobile layout must not overflow horizontally');
  await page.screenshot({ path: 'test-results/search-mobile.png', fullPage: true });
  assert.deepEqual(errors, []);
  const crossSite = await context.request.post(`${origin}/api/queue/action`, { headers: { Origin: 'https://untrusted.example', 'X-Local-Client': '1' }, data: { action: 'resume' } });
  assert.equal(crossSite.status(), 403);
  const invalidBook = await context.request.post(`${origin}/api/queue/add`, { headers: { 'X-Local-Client': '1' }, data: { books: [{ title: 'Invalid', url: 'https://untrusted.example/book/1/x' }] } });
  assert.equal(invalidBook.status(), 400);
  console.log('PASS: format filter, selection, download + file retrieval, reader transfer from queue and library, conversion submission/cancellation/history, deduplicated booklist, candidate selection, multiple booklist records, independent pause/resume/cancel, expandable details, failed-resource actions, selected batch deletion, configurable concurrency, persisted state, mobile layout, cross-site rejection, URL validation; no browser errors.');
} finally { await browser.close(); }
