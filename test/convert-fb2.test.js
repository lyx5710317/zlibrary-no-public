import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buffer } from 'node:stream/consumers';
import { test } from 'node:test';
import yauzl from 'yauzl';
import { convertFb2, matchesFb2Signature } from '../src/convert-fb2.js';

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aHo8AAAAASUVORK5CYII=';
const gif = 'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
const book = `<?xml version="1.0" encoding="UTF-8"?>
<FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0" xmlns:l="http://www.w3.org/1999/xlink">
  <description><title-info>
    <author><first-name>夏目</first-name><last-name>漱石</last-name></author>
    <book-title>日本 &amp; 中國</book-title><annotation><p>題解</p></annotation>
    <coverpage><image l:href="#cover-image"/></coverpage><lang>ja</lang>
  </title-info></description>
  <body>
    <title><p>正文</p></title>
    <section id="first"><title><p>第一章</p></title>
      <section id="sub"><title><p>第一節</p></title><p>日本<emphasis>語</emphasis><a l:href="#footnote-1" type="note">注</a></p>
        <image l:href="#figure" alt="頁面"/>
      </section>
    </section>
    <section id="second"><p><a l:href="#first">返回</a> <a l:href="javascript:alert(1)">無効</a></p></section>
  </body>
  <body name="notes"><section id="footnote-1"><p>注的内容</p></section></body>
  <binary id="cover-image" content-type="image/png">${png}</binary>
  <binary id="figure" content-type="image/gif">${gif}</binary>
</FictionBook>`;

async function temp(t) {
  const folder = await mkdtemp(path.join(os.tmpdir(), 'zlib-fb2-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  return { input: path.join(folder, 'book.fb2'), output: path.join(folder, 'book.epub') };
}

async function unzip(file) {
  const zip = await yauzl.openPromise(file);
  const entries = new Map();
  for await (const entry of zip.eachEntry()) {
    const data = await buffer(await zip.openReadStreamPromise(entry));
    entries.set(entry.fileName, { data, method: entry.compressionMethod });
  }
  return entries;
}

test('converts FB2 chapters, images, notes, and navigation to EPUB in book order', async t => {
  const { input, output } = await temp(t);
  await writeFile(input, book);
  await convertFb2({ input, output, title: 'Filename', author: 'Unspecified', language: 'en' });
  const entries = await unzip(output);
  const text = file => entries.get(file).data.toString();
  assert.equal(entries.keys().next().value, 'mimetype');
  assert.equal(entries.get('mimetype').method, 0);
  assert.equal(text('mimetype'), 'application/epub+zip');
  assert.match(text('META-INF/container.xml'), /full-path="OEBPS\/book\.opf"/);
  const packageXml = text('OEBPS/book.opf');
  assert.match(packageXml, /<dc:title>日本 &amp; 中國<\/dc:title><dc:creator>夏目 漱石<\/dc:creator><dc:language>ja<\/dc:language>/);
  assert.match(packageXml, /<dc:description>題解<\/dc:description>/);
  assert.match(packageXml, /<item id="img-1" href="image-1\.png" media-type="image\/png" properties="cover-image"\/>/);
  assert.match(packageXml, /<spine><itemref idref="cover"\/><itemref idref="c1"\/><itemref idref="c2"\/><itemref idref="c3" linear="no"\/>/);
  assert.match(text('OEBPS/cover.xhtml'), /<img src="image-1\.png" alt="日本 &amp; 中國"\/>/);
  assert.deepEqual(entries.get('OEBPS/image-1.png').data, Buffer.from(png, 'base64'));
  assert.deepEqual(entries.get('OEBPS/image-2.gif').data, Buffer.from(gif, 'base64'));
  const navigation = text('OEBPS/nav.xhtml');
  assert.match(navigation, /<a href="chapter-1\.xhtml">第一章<\/a><ol><li><a href="chapter-1\.xhtml#fb-\d+">第一節<\/a>/);
  const chapter = text('OEBPS/chapter-1.xhtml');
  const noteTarget = /epub:type="noteref" href="chapter-3\.xhtml#(fb-\d+)"/.exec(chapter)?.[1];
  assert.ok(noteTarget);
  assert.match(chapter, /日本<em class="fb-emphasis">語<\/em>/);
  assert.match(chapter, /<img src="image-2\.gif" alt="頁面"\/>/);
  assert.match(text('OEBPS/chapter-3.xhtml'), new RegExp(`<aside epub:type="footnote" id="${noteTarget}">`));
  assert.match(text('OEBPS/chapter-2.xhtml'), /<a href="chapter-1\.xhtml#fb-\d+">返回<\/a> <span>無効<\/span>/);
  assert.equal(await readFile(input, 'utf8'), book);
});

test('reads the original declared encoding and uses supplied metadata when missing', async t => {
  const { input, output } = await temp(t);
  const alphabet = new TextDecoder('windows-1251').decode(Uint8Array.from({ length: 256 }, (_entry, index) => index));
  const windows1251 = new Map(Array.from(alphabet, (letter, index) => [letter, index]));
  const source = '<?xml version="1.0" encoding="windows-1251"?><FictionBook><body><section><p>Тёмная ночь</p></section></body></FictionBook>';
  const encoded = Buffer.from(Array.from(source, letter => windows1251.get(letter)));
  assert.ok(matchesFb2Signature(encoded));
  await writeFile(input, encoded);
  await convertFb2({ input, output, title: 'Название', author: 'Писатель', language: 'ru' });
  const entries = await unzip(output);
  assert.match(entries.get('OEBPS/book.opf').data.toString(), /<dc:title>Название<\/dc:title><dc:creator>Писатель<\/dc:creator><dc:language>ru<\/dc:language>/);
  assert.match(entries.get('OEBPS/chapter-1.xhtml').data.toString(), /Тёмная ночь/);
});

test('identifies UTF-16 and prefixed FictionBook roots from a local file header', () => {
  const utf16 = Buffer.from('\ufeff<?xml version="1.0" encoding="UTF-16"?><!-- intro -->\r\n<fb:FictionBook xmlns:fb="http://www.gribuser.ru/xml/fictionbook/2.0">', 'utf16le');
  assert.ok(matchesFb2Signature(utf16));
  assert.ok(matchesFb2Signature(Buffer.from('\ufeff<FictionBook>')));
  assert.equal(matchesFb2Signature(Buffer.from('<!--comment-->'.repeat(500) + '<FictionBooks>')), false);
});

test('leaves source and preexisting output intact when a conversion is rejected', async t => {
  const { input, output } = await temp(t);
  const protectedMarkup = book.replace('<FictionBook ', '<!DOCTYPE FictionBook [<!ENTITY injected "external">]><FictionBook ');
  await writeFile(input, protectedMarkup);
  await assert.rejects(convertFb2({ input, output }), /XML 类型或实体声明/);
  await assert.rejects(readFile(output), { code: 'ENOENT' });
  const corruptImage = book.replace(png, gif);
  await writeFile(input, corruptImage);
  await assert.rejects(convertFb2({ input, output }), /内嵌图片过大或损坏/);
  await assert.rejects(readFile(output), { code: 'ENOENT' });
  assert.equal(await readFile(input, 'utf8'), corruptImage);

  await writeFile(input, book);
  await writeFile(output, 'original contents');
  await assert.rejects(convertFb2({ input, output }), /目标文件已存在/);
  await assert.rejects(convertFb2({ input, output, signal: AbortSignal.abort() }), { name: 'AbortError' });
  assert.equal(await readFile(output, 'utf8'), 'original contents');
  assert.equal(await readFile(input, 'utf8'), book);
});
