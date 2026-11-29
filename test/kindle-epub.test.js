import assert from 'node:assert/strict';
import { createWriteStream } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import test from 'node:test';
import yauzl from 'yauzl';
import yazl from 'yazl';
import { writeKindleEpub } from '../src/kindle-epub.js';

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
