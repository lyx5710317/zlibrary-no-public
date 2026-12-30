import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buffer } from 'node:stream/consumers';
import test from 'node:test';
import { DOMParser } from '@xmldom/xmldom';
import yauzl from 'yauzl';
import yazl from 'yazl';
import { convertEbook, writeEpub } from '../src/convert-ebook.js';

async function workdir(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'zlib-ebook-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function epubChapter(file, index = 1) {
  const archive = await yauzl.openPromise(file, { autoClose: false });
  try {
    for await (const entry of archive.eachEntry()) {
      if (entry.fileName === 'OEBPS/section-' + index + '.xhtml') {
        return (await buffer(await archive.openReadStreamPromise(entry))).toString('utf8');
      }
    }
    assert.fail('EPUB chapter is missing');
  } finally { archive.close(); }
}

test('the built-in converter round-trips Unicode text and produces an EPUB mimetype as the first ZIP file', async t => {
  const dir = await workdir(t);
  const input = path.join(dir, '原本 TXT.txt');
  const epub = path.join(dir, '电子书.epub');
  const output = path.join(dir, '正文.txt');
  const text = '繁體中文與日本語です。\n\nMath < 10 & punctuation.\n';
  const original = Buffer.from('\ufeff' + text.replaceAll('\n', '\r\n'), 'utf16le');
  await writeFile(input, original);
  await convertEbook({ input, output: epub, title: '繁體與日本語', author: '例', language: 'zh-Hant' });
  const packageBytes = await readFile(epub);
  assert.equal(packageBytes.readUInt16LE(8), 0);
  assert.equal(packageBytes.readUInt16LE(28), 0);
  assert.equal(packageBytes.subarray(30, 58).toString(), 'mimetypeapplication/epub+zip');
  await convertEbook({ input: epub, output });
  assert.equal(await readFile(output, 'utf8'), text);
  assert.deepEqual(await readFile(input), original);
});

test('TXT without line breaks preserves supplementary Unicode at EPUB section boundaries', async t => {
  const dir = await workdir(t);
  const input = path.join(dir, '长行.txt');
  const epub = path.join(dir, '分节.epub');
  const output = path.join(dir, '正文.txt');
  const text = '甲'.repeat(47_999) + '𠀀' + '乙'.repeat(60_000);
  await writeFile(input, text);
  await convertEbook({ input, output: epub });
  await convertEbook({ input: epub, output });
  assert.equal((await readFile(output, 'utf8')).replaceAll('\n', ''), text);
});

test('EPUB text uses the package spine, resolves local paths and preserves base ruby text', async t => {
  const dir = await workdir(t);
  const input = path.join(dir, 'layout.epub');
  const output = path.join(dir, 'layout.txt');
  const zip = new yazl.ZipFile();
  const documents = {
    mimetype: 'application/epub+zip',
    'META-INF/container.xml': '<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OPS/content.opf"/></rootfiles></container>',
    'OPS/content.opf': '<package xmlns="http://www.idpf.org/2007/opf"><manifest><item id="second" href="second.xhtml" media-type="application/xhtml+xml"/><item id="first" href="../第一章.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="first"/><itemref idref="second"/></spine></package>',
    'OPS/second.xhtml': '<html><body><p>Second chapter.</p></body></html>',
    '第一章.xhtml': '<html><body><nav>Menu</nav><p><ruby>日本<rt>にほん</rt></ruby>語 &amp; 中文<br/>下一行</p>'
      + '<pre><code>    indented\n\n\n\ttabbed</code></pre><p>Return to prose.</p><script>ignored</script></body></html>',
  };
  const zipBytes = buffer(zip.outputStream);
  for (const [name, data] of Object.entries(documents)) zip.addBuffer(Buffer.from(data), name);
  zip.end();
  await writeFile(input, await zipBytes);
  await convertEbook({ input, output });
  assert.equal(await readFile(output, 'utf8'), '日本語 & 中文\n下一行\n\n    indented\n\n\n\ttabbed\n\nReturn to prose.\n\nSecond chapter.\n');
});

test('EPUB text retains prose alongside navigation and follows chapter fallbacks without silently dropping chapters', async t => {
  const dir = await workdir(t);
  const input = path.join(dir, '原书.epub');
  const output = path.join(dir, '正文.txt');
  async function prepare(fallback) {
    const zip = new yazl.ZipFile();
    const documents = {
      mimetype: 'application/epub+zip',
      'META-INF/container.xml': '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      'book.opf': '<package><manifest>'
        + '<item id="cover" href="cover.svg" media-type="image/svg+xml"/>'
        + '<item id="nav" href="toc.xhtml" media-type="application/xhtml+xml" properties="nav"/>'
        + '<item id="foreign" href="chapter.xml" media-type="application/xml" fallback="' + fallback + '"/>'
        + '<item id="body" href="chapter.xhtml" media-type="application/xhtml+xml"/>'
        + '<item id="end" href="end.xhtml" media-type="application/xhtml+xml"/>'
        + '</manifest><spine><itemref idref="cover"/><itemref idref="nav"/><itemref idref="foreign"/><itemref idref="end"/></spine></package>',
      'cover.svg': '<svg xmlns="http://www.w3.org/2000/svg"/>',
      'toc.xhtml': '<html><body><nav>目录</nav><p>序言</p></body></html>',
      'chapter.xml': '<chapter>正文</chapter>',
      'chapter.xhtml': '<html><body><p>正文</p></body></html>',
      'end.xhtml': '<html><body><p>后记</p></body></html>',
    };
    const bytes = buffer(zip.outputStream);
    for (const [name, data] of Object.entries(documents)) zip.addBuffer(Buffer.from(data), name);
    zip.end();
    await writeFile(input, await bytes);
  }
  await prepare('foreign');
  await assert.rejects(convertEbook({ input, output }), /循环引用/u);
  await prepare('missing');
  await assert.rejects(convertEbook({ input, output }), /缺失文件/u);
  await prepare('body');
  await convertEbook({ input, output });
  assert.equal(await readFile(output, 'utf8'), '序言\n\n正文\n\n后记\n');
});

test('PDF note markup preserves OCR lines in order and links only unambiguous same-page footnotes', async t => {
  const epub = path.join(await workdir(t), '注释.epub');
  const lines = ['甲<&① 与乙⑤。', '这里有②和③。', '又有②和③。', '① 第一条 <注>', '续行 & 校记', '② 脚注无唯一引用',
    '③ 第一条尾注', '④ 第二条尾注', '尾注之后的正文。', '⑤ 第二条脚注'];
  const notes = [{ start: 4, end: 5, kind: 'footnote' }, { start: 6, end: 6, kind: 'footnote' },
    { start: 7, end: 7, kind: 'endnote' }, { start: 8, end: 8, kind: 'endnote' }, { start: 10, end: 10, kind: 'footnote' }];
  const links = [{ start: 10, end: 10, line: 1, offset: lines[0].indexOf('⑤'), symbol: '⑤' },
    { start: 4, end: 5, line: 1, offset: lines[0].indexOf('①'), symbol: '①' },
    { start: 6, end: 6, line: 2, offset: lines[1].indexOf('②'), symbol: '②' },
    { start: 7, end: 7, line: 2, offset: lines[1].indexOf('③'), symbol: '③' }];
  await writeEpub(epub, [{ text: lines.join('\r\n'), annotations: { lines, notes, links } }]);
  const chapter = new DOMParser().parseFromString(await epubChapter(epub), 'application/xml');
  const body = chapter.getElementsByTagName('body')[0];
  assert.equal(body.textContent, lines.join(''));
  const ops = 'http://www.idpf.org/2007/ops';
  assert.deepEqual([...body.getElementsByTagName('aside')].map(node => node.getAttributeNS(ops, 'type')),
    ['footnote', 'footnote', 'footnote']);
  const endnotes = body.getElementsByTagName('section')[0];
  assert.equal(endnotes.getAttributeNS(ops, 'type'), 'endnotes');
  assert.deepEqual([...endnotes.getElementsByTagName('li')].map(node => node.textContent), lines.slice(6, 8));
  assert.deepEqual([...body.getElementsByTagName('a')].map(node => [node.getAttributeNS(ops, 'type'), node.getAttribute('href'), node.textContent]),
    [['noteref', '#note-4', '①'], ['noteref', '#note-10', '⑤'], ['backlink', '#note-ref-4', '①'], ['backlink', '#note-ref-10', '⑤']]);
});

test('PDF annotations with different OCR or overlapping note ranges preserve the plain chapter', async t => {
  const epub = path.join(await workdir(t), '保留原文.epub');
  const lines = ['正文 <&①', '① 注释'];
  const text = lines.join('\n');
  const note = { start: 2, end: 2, kind: 'footnote' };
  await writeEpub(epub, [
    { text, annotations: { lines: [lines[0], '① 错误内容'], notes: [note] } },
    { text, annotations: { lines, notes: [note, { start: 2, end: 2, kind: 'endnote' }] } },
  ]);
  for (const index of [1, 2]) {
    const chapter = await epubChapter(epub, index);
    assert.match(chapter, /<body><p>正文 &lt;&amp;①<br\/>① 注释<\/p><\/body>/u);
    assert.doesNotMatch(chapter, /epub:type|错误内容/u);
  }
});
