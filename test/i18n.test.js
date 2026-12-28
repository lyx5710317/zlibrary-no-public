import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { englishPage, setLanguage, serviceText, tr } from '../public/i18n.js';
import { downloadHttpError } from '../src/download-errors.js';
import { startLibrary } from '../src/server.js';

test('English covers page text and accessible labels without changing control values', async () => {
  const original = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
  const page = englishPage(original);
  assert.match(page, /<html lang="en"/);
  assert.match(page, /id="appearance-title"[^>]*>General</);
  assert.match(page, /aria-label="Main navigation"/);
  assert.match(page, /placeholder="Search by title, author or ISBN…"/);
  assert.match(page, /<span lang="zh-CN">简体中文<\/span>/);
  assert.deepEqual(page.match(/\b(?:id|value|name|href)="[^"]*"/g), original.match(/\b(?:id|value|name|href)="[^"]*"/g));
  assert.doesNotMatch(page.replace('>简体中文<', '><').replace(/href="[^"]+"/g, ''), /[\u3400-\u9fff]/);
});

test('localized templates keep book data unchanged, even if it matches a UI label', () => {
  const title = '下载';
  try {
    setLanguage('en');
    assert.equal(tr`“${title}” 的搜索结果`, 'Results for “下载”');
    assert.equal(tr`<span>下载</span><strong>${title}</strong>`, '<span>Download</span><strong>下载</strong>');
    assert.equal(tr`${1} 本`, '1 book');
    assert.equal(tr`${3} 本`, '3 books');
    for (const code of [206, 403, 410, 502, 503, 504, 522]) {
      const message = serviceText(downloadHttpError(code).message);
      assert.ok(message.includes('HTTP ' + code));
      assert.doesNotMatch(message, /[\u3400-\u9fff]/);
    }
    assert.equal(serviceText('HTTPS 已连接，站点返回 HTTP 513'), 'Connected · HTTP 513');
    assert.equal(serviceText('书单内容为空'), 'The book list is empty.');
    assert.equal(serviceText('导入校验失败。'), 'Import verification failed.');
    assert.equal(serviceText('演示模式使用本地数据。'), 'Demo mode uses local data.');
    assert.equal(serviceText('下载磁盘剩余 20 GiB。'), '20 GiB free on the download disk.');
  } finally { setLanguage('zh-CN'); }
  assert.equal(tr`“${title}” 的搜索结果`, '“下载” 的搜索结果');
});

test('language preference is validated and persists independently of theme and layout', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'zlibrary-locale-'));
  const changes = [];
  const config = { demo: true, dataDir: path.join(root, 'data'), defaultDirectory: path.join(root, 'books'),
    onLanguageChange: language => changes.push(language) };
  let service;
  try {
    service = await startLibrary(config);
    const post = (route, data) => fetch(service.origin + '/api/' + route, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Local-Client': '1' },
      body: JSON.stringify(data),
    });
    assert.equal((await post('language', { language: 'zh-invalid' })).status, 400);
    const responses = await Promise.all([post('appearance', { theme: 'dark' }), post('language', { language: 'en' })]);
    assert.ok(responses.every(r => r.ok));
    await service.close();
    service = await startLibrary(config);
    const page = await (await fetch(service.origin)).text();
    assert.match(page, /lang="en" data-theme="dark"/);
    assert.deepEqual(changes, ['zh-CN', 'en', 'en']);
    assert.ok((await post('language', { language: 'zh-CN' })).ok);
    assert.match(await (await fetch(service.origin)).text(), /lang="zh-CN" data-theme="dark"/);
  } finally {
    await service?.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  }
});
