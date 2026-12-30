import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buffer } from 'node:stream/consumers';
import { DOMParser } from '@xmldom/xmldom';
import { parse as parseHtml } from 'parse5';
import { _electron as electron } from 'playwright-core';
import { closeTestApp } from './close-test-app.mjs';
import yauzl from 'yauzl';

const [exe, samples] = process.argv.slice(2);
assert.ok(exe && samples, 'Supply the packaged Windows executable and the libmobi 0.12 tests/samples directory.');

const epubOrigin = 'https://epub.invalid/';
const dc = 'http://purl.org/dc/elements/1.1/';
const tags = (node, name) => Array.from(node?.getElementsByTagNameNS('*', name) || []);
const hasProperty = (item, property) => (item.getAttribute('properties') || '').split(/\s+/u).includes(property);

function parseXml(bytes, label) {
  return new DOMParser({ onError: (level, message) => {
    if (level !== 'warning') throw new Error(`${label}: ${message}`);
  } }).parseFromString(bytes.toString('utf8'), 'application/xml');
}

function resolveEntry(href, from = '') {
  assert.ok(href, `Missing resource reference from ${from}`);
  const location = new URL(href, new URL(from, epubOrigin));
  assert.equal(location.origin, new URL(epubOrigin).origin, `External resource in ${from}`);
  return decodeURIComponent(location.pathname.slice(1));
}

function chapterText(node) {
  if (node.nodeName === '#text') return node.value;
  if (['head', 'script', 'style'].includes(node.tagName)) return '';
  return (node.childNodes || []).map(chapterText).join(' ');
}

function hasFragment(node, fragment) {
  return node.attrs?.some(attribute => (attribute.name === 'id' || attribute.name === 'name') && attribute.value === fragment)
    || node.childNodes?.some(child => hasFragment(child, fragment));
}

async function inspectEpub(bytes, spec) {
  const archive = await yauzl.fromBufferPromise(bytes, { autoClose: false, strictFileNames: true });
  try {
    const entries = new Map();
    let firstEntry;
    for await (const entry of archive.eachEntry()) {
      firstEntry ??= entry;
      assert.ok(!entries.has(entry.fileName), `Duplicate ZIP entry ${entry.fileName}`);
      entries.set(entry.fileName, entry);
    }
    assert.equal(firstEntry?.fileName, 'mimetype');
    assert.equal(firstEntry.compressionMethod, 0);
    async function read(name) {
      const entry = entries.get(name);
      assert.ok(entry && entry.uncompressedSize <= 8 * 1024 * 1024, `Missing or oversized ZIP entry ${name}`);
      return buffer(await archive.openReadStreamPromise(entry));
    }
    assert.equal((await read('mimetype')).toString(), 'application/epub+zip');
    const container = parseXml(await read('META-INF/container.xml'), 'container');
    const root = tags(container, 'rootfile').find(item => item.getAttribute('media-type') === 'application/oebps-package+xml');
    const opf = resolveEntry(root?.getAttribute('full-path'));
    const publication = parseXml(await read(opf), 'package');
    const metadata = key => publication.getElementsByTagNameNS(dc, key)[0]?.textContent?.trim();
    assert.equal(metadata('title'), spec.title);
    assert.equal(metadata('creator'), spec.author);
    assert.match(metadata('language') || '', /^(?:en|eng)(?:[-_].+)?$/i);

    const items = tags(publication, 'item');
    const manifest = new Map(items.map(item => [item.getAttribute('id'), item]));
    assert.equal(manifest.size, items.length);
    const location = item => resolveEntry(item?.getAttribute('href'), opf);
    for (const item of manifest.values()) assert.ok(entries.has(location(item)), `Missing manifest entry ${location(item)}`);

    const spine = tags(publication, 'spine')[0];
    const chapters = tags(spine, 'itemref');
    assert.ok(chapters.length > 0, 'EPUB spine is empty');
    const documents = new Map();
    async function bookDocument(file) {
      if (!documents.has(file)) documents.set(file, parseHtml((await read(file)).toString('utf8')));
      return documents.get(file);
    }
    const content = [];
    for (const reference of chapters) content.push(chapterText(await bookDocument(location(manifest.get(reference.getAttribute('idref'))))));
    assert.match(content.join(' ').replace(/\s+/gu, ' '), spec.content);

    const nav = items.find(item => hasProperty(item, 'nav'));
    const ncx = manifest.get(spine.getAttribute('toc')) || items.find(item => item.getAttribute('media-type') === 'application/x-dtbncx+xml');
    const toc = location(nav || ncx);
    const tocDocument = parseXml(await read(toc), 'navigation');
    const navToc = nav && tags(tocDocument, 'nav').find(element => element.getAttribute('epub:type') === 'toc');
    const links = nav ? tags(navToc, 'a').map(element => element.getAttribute('href'))
      : tags(tocDocument, 'content').map(element => element.getAttribute('src'));
    assert.ok(links.length > 0, 'TOC is empty');
    for (const href of links) {
      const file = resolveEntry(href, toc);
      assert.ok(entries.has(file), `Missing TOC target ${href}`);
      const fragment = new URL(href, new URL(toc, epubOrigin)).hash.slice(1);
      if (fragment) assert.ok(hasFragment(await bookDocument(file), decodeURIComponent(fragment)), `Missing TOC target ${href}`);
    }

    if (spec.cover) {
      const coverId = tags(publication, 'meta').find(meta => meta.getAttribute('name') === 'cover')?.getAttribute('content');
      const cover = manifest.get(coverId) || items.find(item => hasProperty(item, 'cover-image'));
      assert.match(cover?.getAttribute('media-type') || '', /^image\//u);
      assert.equal((await read(location(cover))).subarray(0, 3).toString('hex'), 'ffd8ff');
      assert.ok(items.filter(item => /^image\//u.test(item.getAttribute('media-type'))).length >= 2);
    }
    if (spec.font) {
      const font = items.find(item => /\.(?:otf|ttf|woff2?)$/i.test(location(item)));
      assert.ok(font, 'Missing embedded font');
      assert.ok((await read(location(font))).length > 0);
    }
  } finally { archive.close(); }
}

const fixtures = [
  { name: 'sample-cp1252.mobi', format: 'MOBI', label: '中文路径 經典', title: 'Libmobi test sample', author: 'Bartek Fabiszewski',
    content: /This is a sample for testing libmobi project\./u, cover: true },
  { name: 'sample-obfuscated-fonts.mobi', format: 'AZW3', label: '日本語 原本', title: 'font', author: 'Unknown',
    content: /Font obfuscation test/u, font: true },
  { name: 'sample-unicode-huffdic.mobi', format: 'MOBI', label: '混合格式 測試', title: 'Libmobi', author: 'Bartek Fabiszewski',
    content: /This is a sample for testing libmobi project\./u, cover: true },
];
const protectedFixture = 'sample-drm_pidLTKULBB^5V-v2.mobi';
const temp = await realpath(tmpdir());
const profile = await mkdtemp(path.join(temp, '离线 Kindle 转换 '));
const live = path.join(profile, 'live');
const local = path.join(profile, '本地电子书');
const originals = new Map();
let app;

function entry(file, format) {
  return { id: randomUUID(), file, filename: path.basename(file), title: path.parse(file).name,
    format, author: '', year: '', language: '', completedAt: '', jobs: [], editions: [] };
}

try {
  await mkdir(live);
  await mkdir(local);
  const files = await Promise.all(fixtures.map(async spec => {
    const bytes = await readFile(path.join(samples, spec.name));
    assert.equal(bytes.subarray(60, 68).toString(), 'BOOKMOBI');
    assert.equal(bytes.readUInt32BE(bytes.readUInt32BE(78) + 36), spec.format === 'AZW3' ? 8 : 6);
    const source = entry(path.join(local, `${spec.label}.${spec.format.toLowerCase()}`), spec.format);
    await writeFile(source.file, bytes);
    originals.set(source.file, bytes);
    return { ...spec, source };
  }));
  const protectedFile = path.join(local, '受保护 电子书.mobi');
  const protectedBytes = await readFile(path.join(samples, protectedFixture));
  const brokenFile = path.join(local, '损坏 文件.azw3');
  originals.set(protectedFile, protectedBytes);
  originals.set(brokenFile, Buffer.from('Invalid book'));
  await writeFile(protectedFile, protectedBytes);
  await writeFile(brokenFile, originals.get(brokenFile));
  const [classic, modern, hybrid] = files;
  await writeFile(path.join(live, 'local-library.json'), JSON.stringify({
    version: 1, entries: [classic.source, modern.source],
  }));

  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(?:path|python.*|conda.*|calibre.*|.*_proxy|zlib_.*)$/i.test(key)));
  const proxy = 'http://127.0.0.1:1';
  Object.assign(env, {
    PATH: process.platform === 'darwin' ? '/usr/bin:/bin' : [path.join(process.env.SystemRoot, 'System32'), process.env.SystemRoot].join(path.delimiter),
    HTTP_PROXY: proxy, HTTPS_PROXY: proxy, ALL_PROXY: proxy, NO_PROXY: '127.0.0.1,localhost',
  });

  async function start() {
    app = await electron.launch({ executablePath: path.resolve(exe), env, args: [
      '--user-data-dir=' + profile, '--disable-background-networking', '--proxy-server=' + proxy,
    ] });
    const page = await app.firstWindow();
    await app.evaluate(({ session }) => {
      session.defaultSession.webRequest.onBeforeRequest((request, complete) => {
        const url = new URL(request.url);
        complete({ cancel: /^https?:$/.test(url.protocol) && url.hostname !== '127.0.0.1' });
      });
    });
    await page.locator('.nav[data-view="library"]').click();
    await page.locator('[data-library-layout="list"]').click();
    return page;
  }

  let page = await start();
  const api = endpoint => new URL('/api/' + endpoint, page.url()).href;
  const snapshot = async () => (await page.request.get(api('conversions'))).json();
  const libraryEntries = async () => JSON.parse(await readFile(path.join(live, 'local-library.json'), 'utf8')).entries;
  assert.equal((await snapshot()).kindleAvailable, true, 'Packaged Kindle conversion runtime is unavailable');

  async function submit(format, ok = true) {
    const form = page.locator('#conversion-dialog');
    const [response] = await Promise.all([
      page.waitForResponse(response => response.url() === api('conversions/start') && response.request().method() === 'POST'),
      form.getByRole('button', { name: '开始转换' }).click(),
    ]);
    const { error, job } = await response.json();
    assert.ok(response.ok(), error);
    assert.equal(job.sourceFormat, format);
    assert.equal(job.format, 'EPUB');
    await form.locator(`[data-conversion-job="${job.id}"] .status-completed, [data-conversion-job="${job.id}"] .status-failed`).waitFor({ timeout: 90_000 });
    const result = (await snapshot()).jobs.find(item => item.id === job.id);
    assert.equal(result?.status, ok ? 'completed' : 'failed', result?.error);
    if (!ok) assert.equal(result?.resultLibraryId, undefined);
    await page.locator('.nav[data-view="library"]').click();
    return result;
  }

  async function pick(file) {
    await app.evaluate(({ dialog }, filename) => {
      dialog.showOpenDialog = async (_window, options) => {
        globalThis.kindlePickerExtensions = options.filters.flatMap(filter => filter.extensions);
        return { canceled: !filename, filePaths: filename ? [filename] : [] };
      };
    }, file);
    await page.locator('.nav[data-view="conversion"]').click();
    await page.locator('#conversion-choose-local').click();
    const filters = await app.evaluate(() => globalThis.kindlePickerExtensions);
    assert.ok(filters?.includes('mobi') && filters.includes('azw3'), 'Native dialog should accept both Kindle extensions');
  }

  async function bookBytes(id) {
    const response = await page.request.get(api('library/files/' + id));
    assert.ok(response.ok(), `Missing derived EPUB ${id}`);
    return response.body();
  }

  const completed = [];
  for (const spec of [classic, modern]) {
    const { source } = spec;
    await page.locator(`[data-library-id="${source.id}"] [data-library-action="details"]`).click();
    await page.locator('#library-book-dialog .library-more > summary').click();
    await page.locator('#library-book-dialog [data-library-action="convert"]').click();
    const result = await submit(spec.format);
    const derived = (await libraryEntries()).find(item => item.id === result.resultLibraryId);
    assert.equal(derived?.derivedFrom, source.id);
    assert.equal(derived.format, 'EPUB');
    await inspectEpub(await bookBytes(result.resultLibraryId), spec);
    completed.push(result);
    console.log(`PASS: offline library ${spec.format} conversion`);
  }
  for (const spec of [hybrid, modern]) {
    await pick(spec.source.file);
    const result = await submit(spec.format);
    assert.equal(result.local, true);
    await inspectEpub(await bookBytes(result.resultLibraryId), spec);
    completed.push(result);
    console.log(`PASS: offline native picker ${spec.format} conversion`);
  }

  const beforeFailure = await libraryEntries();
  await pick(protectedFile);
  assert.match((await submit('MOBI', false)).error, /DRM|版权保护|加密/i);
  const jobsBeforeInvalidSelection = (await snapshot()).jobs;
  await pick(brokenFile);
  const dialog = page.locator('#conversion-dialog');
  await dialog.locator('#conversion-notice').filter({ hasText: '无法读取所选文件' }).waitFor();
  await page.locator('.nav[data-view="library"]').click();
  assert.deepEqual((await snapshot()).jobs, jobsBeforeInvalidSelection);
  assert.deepEqual(await libraryEntries(), beforeFailure);
  for (const [file, bytes] of originals) assert.deepEqual(await readFile(file), bytes);

  await closeTestApp(app, profile);
  app = undefined;
  page = await start();
  const { jobs } = await snapshot();
  for (const result of completed) {
    assert.equal(jobs.find(job => job.id === result.id)?.resultLibraryId, result.resultLibraryId);
    assert.ok((await bookBytes(result.resultLibraryId)).length > 0);
  }
  console.log('PASS: protected and corrupt inputs rejected, sources preserved, outputs available after restart');
} finally {
  await closeTestApp(app, profile);
  const resolved = await realpath(profile);
  assert.equal(path.dirname(resolved).toLowerCase(), temp.toLowerCase());
  await rm(resolved, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
}
