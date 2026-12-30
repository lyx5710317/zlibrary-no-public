import assert from 'node:assert/strict';
import { createWriteStream } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import yauzl from 'yauzl';
import yazl from 'yazl';
import { writeEpub } from '../src/convert-ebook.js';
import { convertEpubToAzw3 } from '../src/convert-kindle.js';
import { writeKindleEpub } from '../src/kindle-epub.js';

test('MOBI cancellation preserves the abort reason after the native writer starts', { skip: process.platform === 'win32' }, async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'zlib-kindle-cancel-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const input = path.join(directory, 'book.epub');
  const output = path.join(directory, 'book.mobi');
  const workerPath = path.join(directory, 'writer');
  await writeEpub(input, [{ text: '正文' }]);
  await writeFile(workerPath, '#!/bin/sh\necho ready > "$0.ready"\nexec sleep 10\n', { mode: 0o755 });
  const controller = new AbortController();
  const result = convertEpubToAzw3({ input, output, workerPath, format: 'MOBI', signal: controller.signal }).catch(error => error);
  try {
    const until = Date.now() + 5000;
    while (await readFile(workerPath + '.ready', 'utf8').catch(() => '') !== 'ready\n') {
      assert.ok(Date.now() < until, 'the writer did not start');
      await wait(20);
    }
  } finally {
    controller.abort();
    await result;
  }
  assert.equal(await result, controller.signal.reason);
  await assert.rejects(readFile(output), { code: 'ENOENT' });
});

test('legacy MOBI page breaks remain siblings and retain the text of a long book', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'zlib-kindle-pagebreak-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const source = path.join(directory, 'raw.epub'), output = path.join(directory, 'book.epub');
  const zip = new yazl.ZipFile();
  zip.addBuffer(Buffer.from('application/epub+zip'), 'mimetype', { compress: false });
  zip.addBuffer(Buffer.from('<container><rootfiles><rootfile full-path="OEBPS/content.opf"/></rootfiles></container>'), 'META-INF/container.xml');
  zip.addBuffer(Buffer.from('<package xmlns="http://www.idpf.org/2007/opf"><manifest><item id="text" href="part00000.html"/></manifest><spine><itemref idref="text"/></spine></package>'), 'OEBPS/content.opf');
  const chapters = Array.from({ length: 220 }, (_, index) => `<p>第 ${index + 1} 頁</p><mbp:pagebreak />`).join('');
  zip.addBuffer(Buffer.from(`<html><body>${chapters}<p>最後一頁</p></body></html>`), 'OEBPS/part00000.html');
  const written = pipeline(zip.outputStream, createWriteStream(source));
  zip.end();
  await written;

  await writeKindleEpub(source, output);
  const archive = await yauzl.openPromise(output, { autoClose: false });
  try {
    let html;
    for await (const entry of archive.eachEntry()) {
      if (entry.fileName !== 'OEBPS/part00000.html') continue;
      const chunks = [];
      for await (const chunk of await archive.openReadStreamPromise(entry)) chunks.push(chunk);
      html = Buffer.concat(chunks).toString('utf8');
    }
    assert.equal([...html.matchAll(/page-break-before: always/g)].length, 220);
    assert.match(html, /第 1 頁[\s\S]+第 220 頁[\s\S]+最後一頁/);
  } finally { archive.close(); }
});

test('a corrupt streamed Kindle asset fails without leaving a partial EPUB', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'zlib-kindle-corrupt-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const source = path.join(directory, 'raw.epub'), output = path.join(directory, 'book.epub');
  const zip = new yazl.ZipFile();
  zip.addBuffer(Buffer.from('application/epub+zip'), 'mimetype', { compress: false });
  zip.addBuffer(Buffer.from('<container><rootfiles><rootfile full-path="OEBPS/content.opf"/></rootfiles></container>'), 'META-INF/container.xml');
  zip.addBuffer(Buffer.from('<package xmlns="http://www.idpf.org/2007/opf"><manifest><item id="text" href="part.html"/><item id="cover" href="cover.png"/></manifest><spine><itemref idref="text"/></spine></package>'), 'OEBPS/content.opf');
  zip.addBuffer(Buffer.from('<html><body><p>Sample text</p><img src="cover.png"/></body></html>'), 'OEBPS/part.html');
  const image = Buffer.from('fixture image bytes');
  zip.addBuffer(image, 'OEBPS/cover.png', { compress: false });
  const written = pipeline(zip.outputStream, createWriteStream(source));
  zip.end();
  await written;
  const bytes = await readFile(source);
  const offset = bytes.indexOf(image);
  assert.ok(offset > 0);
  bytes[offset] ^= 1;
  await writeFile(source, bytes);

  await assert.rejects(writeKindleEpub(source, output), /资源校验失败/u);
  await assert.rejects(readFile(output), { code: 'ENOENT' });
});
