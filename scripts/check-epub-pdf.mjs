import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buffer } from 'node:stream/consumers';
import { promisify } from 'node:util';
import jpeg from 'jpeg-js';
import { PNG } from 'pngjs';
import { _electron as electron } from 'playwright-core';
import { closeTestApp } from './close-test-app.mjs';
import yazl from 'yazl';

const [exe, evidenceDir] = process.argv.slice(2);
assert.ok(exe, 'Supply --source or the packaged Windows executable and optionally a directory to save the sample PDF.');
const fromSource = exe === '--source';
const executablePath = fromSource ? undefined : path.resolve(exe);
const project = path.resolve(import.meta.dirname, '..');
const resources = fromSource ? path.join(project, '.local', 'pdf-runtime', 'dist') : process.platform === 'darwin' ? path.resolve(executablePath, '../../Resources') : path.join(path.dirname(executablePath), 'resources');
const worker = path.join(resources, 'pdf-ocr', process.platform === 'darwin' ? 'pdf-ocr' : 'pdf-ocr.exe');
const temp = await realpath(tmpdir());
const profile = await mkdtemp(path.join(temp, 'EPUB 到 PDF '));
const live = path.join(profile, 'live');
const external = path.join(profile, '本地文件');
const firstSentence = '遠山映在清澈的湖面上。';
const secondSentence = '春の風が静かな庭を通ります。';
let app;

async function sampleEpub({ fixedLayout = false } = {}) {
  const image = new PNG({ width: 140, height: 78 });
  for (let i = 0; i < image.data.length; i += 4) image.data.set([16, 143, 99, 255], i);
  const zip = new yazl.ZipFile();
  const output = buffer(zip.outputStream);
  const add = (name, contents) => zip.addBuffer(Buffer.from(contents), name);
  const xhtml = (lang, contents) => `<html xmlns="http://www.w3.org/1999/xhtml" lang="${lang}"><head><title>Sample</title></head><body>${contents}</body></html>`;
  zip.addBuffer(Buffer.from('application/epub+zip'), 'mimetype', { compress: false });
  add('META-INF/container.xml', '<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="Book/package.opf" media-type="application/oebps-package+xml"/></rootfiles></container>');
  add('Book/package.opf', `<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id">
    <metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="id">test-print</dc:identifier><dc:title>湖與庭</dc:title><dc:language>zh-Hant</dc:language><meta property="dcterms:modified">2026-01-01T00:00:00Z</meta>${fixedLayout ? '<meta property="rendition:layout">pre-paginated</meta>' : ''}</metadata>
    <manifest><item id="jp" href="a.xhtml" media-type="application/xhtml+xml"/><item id="tw" href="z.xhtml" media-type="application/xhtml+xml"/><item id="image" href="lake.png" media-type="image/png"/><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/></manifest>
    <spine><itemref idref="tw"/><itemref idref="jp"/></spine></package>`);
  add('Book/nav.xhtml', xhtml('zh-Hant', '<nav xmlns:epub="http://www.idpf.org/2007/ops" epub:type="toc"><ol><li><a href="z.xhtml">湖</a></li><li><a href="a.xhtml">庭</a></li></ol></nav>'));
  add('Book/a.xhtml', xhtml('ja', `<h1>庭の朝</h1><p>${secondSentence}</p><p>End of the second chapter.</p>`));
  const paragraphs = Array.from({ length: 55 }, (_, i) => `<p>第 ${i + 1} 段　山脈的輪廓逐漸清晰，湖邊的人慢慢收起漁網。</p>`);
  add('Book/z.xhtml', xhtml('zh-Hant', `<h1>湖邊</h1><p>${firstSentence}</p><p><img src="lake.png" alt="色樣"/></p>${paragraphs.join('')}<p>End of the first chapter.</p>`));
  add('Book/lake.png', PNG.sync.write(image));
  zip.end();
  return output;
}

async function inspectPdf(file) {
  const pdf = await readFile(file);
  assert.equal(pdf.subarray(0, 5).toString(), '%PDF-');
  const document = pdf.toString('latin1');
  assert.match(document, /\/FontName\s*\/[^\s/]*NotoSerifTC/);
  assert.match(document, /\/FontName\s*\/[^\s/]*NotoSerifJP/);
  const boxes = [...document.matchAll(/\/MediaBox\s*\[\s*0\s+0\s+([\d.]+)\s+([\d.]+)\s*\]/g)];
  assert.ok(boxes.length && boxes.every(([, w, h]) => Math.abs(w - 595.28) < 2 && Math.abs(h - 841.89) < 2), 'Expected portrait A4 pages');
  const { stdout } = await promisify(execFile)(worker, [file, 'auto', '--preview-dir', external], { windowsHide: true, timeout: 60_000 });
  const pages = stdout.trim().split(/\r?\n/).map(line => JSON.parse(line));
  assert.ok(pages.length >= 3 && pages.every(p => p.total === pages.length && !p.ocr && p.text && p.image && !p.warning));
  const compact = text => text.replace(/\s+/gu, '');
  assert.ok(compact(pages[0].text).includes(firstSentence), 'Traditional Chinese text should be selectable on the first page');
  assert.ok(compact(pages.at(-1).text).includes(secondSentence), 'Japanese text should be selectable on the last page');
  assert.ok(pages.slice(0, -1).some(page => compact(page.text).includes('Endofthefirstchapter.')));
  assert.ok(!pages.slice(0, -1).some(page => compact(page.text).includes(secondSentence)), 'The second chapter should start on a new page');
  const { data } = jpeg.decode(await readFile(path.join(external, 'page-1.jpg')));
  let green = 0;
  for (let i = 0; i < data.length; i += 4) {
    if (data[i] < 50 && data[i + 1] > 115 && data[i + 1] < 165 && data[i + 2] > 72 && data[i + 2] < 120) green++;
  }
  assert.ok(green > 500, 'The embedded illustration should be visible on the first printed page');
  return pages.length;
}

try {
  await mkdir(live);
  await mkdir(external);
  const bytes = await sampleEpub();
  const file = path.join(external, '兩章 日本語.epub');
  const fixed = path.join(external, '固定版式.epub');
  const fixedBytes = await sampleEpub({ fixedLayout: true });
  await writeFile(fixed, fixedBytes);
  const libraryFile = path.join(live, '書庫 EPUB.epub');
  await writeFile(file, bytes);
  await writeFile(libraryFile, bytes);
  const book = { id: randomUUID(), file: libraryFile, filename: path.basename(libraryFile), title: '書庫 EPUB',
    format: 'EPUB', author: '', year: '', language: '', completedAt: '', jobs: [], editions: [] };
  const library = path.join(live, 'local-library.json');
  await writeFile(library, JSON.stringify({ version: 1, entries: [book] }));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(?:path|python.*|calibre.*|conda.*|.*_proxy|zlib_.*)$/i.test(key)));
  const proxy = 'http://127.0.0.1:1';
  Object.assign(env, { PATH: process.platform === 'darwin' ? '/usr/bin:/bin' : [process.env.SystemRoot, path.join(process.env.SystemRoot, 'System32')].join(path.delimiter),
    HTTP_PROXY: proxy, HTTPS_PROXY: proxy, ALL_PROXY: proxy, NO_PROXY: '127.0.0.1,localhost' });
  async function launch() {
    app = await electron.launch({ executablePath, env, args: [
      ...(fromSource ? [project] : []), '--user-data-dir=' + profile, '--disable-background-networking', '--proxy-server=' + proxy,
    ] });
    const page = await app.firstWindow();
    await page.locator('.nav[data-view="library"]').click();
    await page.locator('[data-library-layout="list"]').click();
    return page;
  }
  let page = await launch();
  const api = endpoint => new URL('/api/' + endpoint, page.url()).href;
  const snapshot = async () => (await page.request.get(api('conversions'))).json();
  const completed = [];
  for (const source of [book, file, fixed]) {
    const local = source !== book;
    if (local) {
      await app.evaluate(({ dialog }, filename) => {
        dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [filename] });
      }, source);
      await page.locator('.nav[data-view="conversion"]').click();
      await page.locator('#conversion-choose-local').click();
    } else {
      await page.locator(`[data-library-id="${book.id}"] [data-library-action="details"]`).click();
      await page.locator('#library-book-dialog .library-more > summary').click();
      await page.locator('#library-book-dialog [data-library-action="convert"]').click();
    }
    const form = page.locator('#conversion-dialog');
    await form.locator('[data-convert-to="PDF"]').click();
    const [response] = await Promise.all([
      page.waitForResponse(r => r.request().method() === 'POST' && r.url() === api('conversions/start')),
      form.getByRole('button', { name: '开始转换' }).click(),
    ]);
    const { job, error } = await response.json();
    assert.ok(response.ok(), error);
    assert.equal(job.format, 'PDF');
    await form.locator(`[data-conversion-job="${job.id}"] :is(.status-completed,.status-failed,.status-interrupted)`).waitFor({ timeout: 90_000 });
    const result = (await snapshot()).jobs.find(item => item.id === job.id);
    if (source === fixed) {
      assert.equal(result?.status, 'failed');
      assert.match(result.error, /固定版式|固定排版/);
      assert.equal(result.resultLibraryId, undefined);
      assert.equal(JSON.parse(await readFile(library, 'utf8')).entries.length, 3);
      await page.locator('.nav[data-view="library"]').click();
      continue;
    }
    assert.equal(result?.status, 'completed', result?.error);
    const derived = JSON.parse(await readFile(library, 'utf8')).entries.find(item => item.id === result.resultLibraryId);
    assert.equal(derived?.format, 'PDF');
    if (!local) assert.equal(derived.derivedFrom, book.id);
    const pageCount = await inspectPdf(derived.file);
    if (evidenceDir && !local) {
      await mkdir(evidenceDir, { recursive: true });
      await copyFile(derived.file, path.join(evidenceDir, 'epub-print-sample.pdf'));
    }
    completed.push(result);
    await page.locator('.nav[data-view="library"]').click();
    console.log(`PASS: ${local ? 'native picker' : 'library'} EPUB printed offline, ${pageCount} A4 pages with selectable CJK text and embedded illustration`);
  }
  assert.deepEqual(await readFile(file), bytes);
  assert.deepEqual(await readFile(libraryFile), bytes);
  assert.deepEqual(await readFile(fixed), fixedBytes);
  await closeTestApp(app, profile);
  app = undefined;
  page = await launch();
  const { jobs } = await snapshot();
  for (const result of completed) {
    assert.equal(jobs.find(job => job.id === result.id)?.resultLibraryId, result.resultLibraryId);
    const response = await page.request.get(api('library/files/' + result.resultLibraryId));
    assert.ok(response.ok());
    assert.equal((await response.body()).subarray(0, 5).toString(), '%PDF-');
  }
  console.log('PASS: both originals preserved, both PDFs retrievable after restart');
} finally {
  await closeTestApp(app, profile);
  const resolved = await realpath(profile);
  assert.equal(path.dirname(resolved).toLowerCase(), temp.toLowerCase());
  await rm(resolved, { recursive: true, force: true, maxRetries: 6, retryDelay: 200 });
}
