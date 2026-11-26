import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buffer } from 'node:stream/consumers';
import { test } from 'node:test';
import yazl from 'yazl';
import { readEpubForExport, readEpubForPrint } from '../src/read-epub-export.js';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aHo8AAAAASUVORK5CYII=', 'base64');
const xhtml = (title, body) => `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><head><title>${title}</title></head><body>${body}</body></html>`;
const opf = (manifest, refs, extra = '') => `<package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>日本語の本</dc:title><dc:creator>夏目</dc:creator><dc:language>ja</dc:language></metadata><manifest>${manifest}</manifest><spine${extra}>${refs}</spine></package>`;
const manifestItem = (id, href, type = 'application/xhtml+xml', extra = '') => `<item id="${id}" href="${href}" media-type="${type}"${extra}/>`;
const itemref = (id, extra = '') => `<itemref idref="${id}"${extra}/>`;

async function fixture(t, packageXml, files) {
  const directory = await mkdtemp(path.join(tmpdir(), 'read-epub-export-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const input = path.join(directory, '原著.epub');
  const zip = new yazl.ZipFile();
  const completed = buffer(zip.outputStream);
  const add = (file, data, options) => zip.addBuffer(Buffer.from(data), file, { forceDosTimestamp: true, ...options });
  add('mimetype', 'application/epub+zip', { compress: false });
  add('META-INF/container.xml', '<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OPS/book.opf" media-type="application/oebps-package+xml"/></rootfiles></container>');
  add('OPS/book.opf', packageXml);
  for (const [file, data] of Object.entries(files)) add(file, data);
  zip.end();
  await writeFile(input, await completed);
  return input;
}

test('rebuilds printable EPUB content from reading order with local images, ruby and internal links', async t => {
  const manifest = manifestItem('end', 'end.xhtml') + manifestItem('first', 'first.xhtml')
    + manifestItem('img', 'pic.png', 'image/png');
  const input = await fixture(t, opf(manifest, itemref('first') + itemref('end')), {
    'OPS/first.xhtml': xhtml('初', '<p id="top" lang="ja">初章 <ruby>漢字<rt>かんじ</rt></ruby></p>'
      + '<img src="pic.png" alt="扉繪" onload="invalid"/><a href="end.xhtml">後記</a>'
      + '<a href="https://example.invalid/">外部</a><img src="file:///private-file" alt="外圖"/>'
      + '<style>@import "https://example.invalid/css";</style><script>bad()</script>'
      + '<iframe src="https://example.invalid/"></iframe><div style="display:none">隱藏</div>'),
    'OPS/end.xhtml': xhtml('終', '<p><a href="first.xhtml#top">回到初章</a> 最終頁。</p>'),
    'OPS/pic.png': png,
  });
  const original = await readFile(input);
  const book = await readEpubForPrint(input);
  assert.equal(book.language, 'ja');
  assert.equal(book.assets.length, 1);
  assert.equal(book.sections.length, 2);
  const [first, last] = book.sections;
  assert.match(first, /<ruby>漢字<rt>かんじ<\/rt><\/ruby>/u);
  assert.match(first, /<img src="\.\/epub-[a-f\d]+\.png" alt="扉繪">/u);
  assert.match(last, /最終頁/u);
  const sectionId = /id="([^"]+)"/u.exec(last)[1];
  assert.ok(first.includes(`href="#${sectionId}"`));
  const paragraphId = /<p id="([^"]+)"/u.exec(first)[1];
  assert.ok(last.includes(`href="#${paragraphId}"`));
  assert.doesNotMatch(first, /script|onload|private-file|example\.invalid|bad\(\)|隱藏|iframe|@import/u);
  assert.deepEqual(await readFile(input), original);
});

test('declines fixed-layout, protected, and unsupported EPUB spine formats before printing', async t => {
  const manifest = manifestItem('text', 'text.xhtml');
  const spec = opf(manifest, itemref('text'));
  const body = { 'OPS/text.xhtml': xhtml('題', '<p>正文</p>') };
  for (const [xml, files, reason] of [
    [spec.replace('</metadata>', '<meta property="rendition:layout">pre-paginated</meta></metadata>'), body, /固定版式/u],
    [spec.replace('<itemref ', '<itemref properties="rendition:layout-pre-paginated" '), body, /固定版式/u],
    [spec, { 'OPS/text.xhtml': body['OPS/text.xhtml'].replace('</head>', '<meta name="viewport" content="width=800,height=600"/></head>') }, /固定版式/u],
    [spec, { ...body, 'META-INF/rights.xml': '<rights/>' }, /加密|保护/u],
    [spec, { ...body, 'META-INF/encryption.xml': '<encryption/>' }, /加密/u],
    [spec.replace('application/xhtml+xml', 'application/octet-stream'), body, /正文格式/u],
  ]) {
    await assert.rejects(readEpubForPrint(await fixture(t, xml, files)), reason);
  }
});

test('prints visible navigation documents in the spine, including editorial matter sharing the same file', async t => {
  const manifest = manifestItem('nav', 'toc.xhtml', 'application/xhtml+xml', ' properties="nav"') + manifestItem('ch', 'ch.xhtml');
  const input = await fixture(t, opf(manifest, itemref('nav') + itemref('ch')), {
    'OPS/toc.xhtml': xhtml('目錄', '<nav epub:type="toc"><ol><li><a href="ch.xhtml">正文</a></li></ol></nav>'
      + '<nav hidden="hidden">隱藏清單</nav><p>出版者前言</p>'),
    'OPS/ch.xhtml': xhtml('章', '<p>紙本內容。</p>'),
  });
  const book = await readEpubForPrint(input);
  assert.equal(book.sections.length, 2);
  assert.match(book.sections[0], /<nav><ol><li><a href="#epub-[a-f\d]+">正文/u);
  assert.match(book.sections[0], /出版者前言/u);
  assert.doesNotMatch(book.sections[0], /隱藏清單/u);
  assert.equal((await readEpubForExport(input)).sections.length, 1);
});

test('extracts EPUB reading order, nested navigation, notes, images and Markdown from the original archive', async t => {
  const manifest = manifestItem('later', 'details.xhtml') + manifestItem('c1', 'text/章.xhtml')
    + manifestItem('nav', 'toc.xhtml', 'application/xhtml+xml', ' properties="nav"') + manifestItem('note', 'notes.xhtml')
    + manifestItem('img', 'Images/%E5%9C%96.png', 'image/png');
  const input = await fixture(t, opf(manifest, itemref('c1') + itemref('later')), {
    'OPS/toc.xhtml': xhtml('目录', '<nav epub:type="toc"><ol><li><a href="text/章.xhtml#first">第一章</a><ol><li><a href="text/章.xhtml#second">第二節</a></li></ol></li><li><a href="details.xhtml">後記</a></li></ol></nav><nav epub:type="landmarks"><a href="notes.xhtml">Skip this</a></nav>'),
    'OPS/text/章.xhtml': xhtml('本の一', '<h1 id="first">第一章</h1><nav><p>示例菜单</p></nav><p id="start">繁體 <ruby>日本<rp>（</rp><rt>にほん</rt><rp>）</rp></ruby>語。<a epub:type="noteref" href="../notes.xhtml#n1">1</a> <a href="../details.xhtml#p2">後記へ</a> <a href="javascript:evil()">不安全</a></p><section id="second"><h2>第二節</h2><img src="../Images/%E5%9C%96.png" alt="圖"/><img src="https://example.com/missing.png" alt="遠端圖"/><ul><li>項目一<ul><li>子項目</li></ul></li></ul><table><tr><th>項目</th><th>價格</th></tr><tr><td>A</td><td>3 元</td></tr></table><pre>line one\n  indented</pre><p hidden="hidden">不可見</p></section>'),
    'OPS/details.xhtml': xhtml('後記', '<p id="p2"><a href="text/章.xhtml#start">第一章へ</a> 写真。</p>'),
    'OPS/notes.xhtml': xhtml('脚注', '<aside epub:type="footnote" id="n1"><p>腳註說明。</p></aside>'),
    'OPS/Images/圖.png': png,
  });
  const original = await readFile(input);
  const book = await readEpubForExport(input, { title: 'filename', author: 'other', language: 'zh' });
  assert.deepEqual([book.title, book.author, book.language], ['日本語の本', '夏目', 'ja']);
  assert.deepEqual(book.sections.map(section => section.title), ['第一章', '後記', '脚注']);
  assert.deepEqual(book.toc.map(item => [item.title, item.depth]), [['第一章', 1], ['第二節', 2], ['後記', 1]]);
  assert.equal(book.sections[0].target, book.toc[0].target);
  assert.match(book.sections[0].blocks[0].markdown, /\n\n## 第一章$/u);
  assert.match(book.sections[0].blocks.find(block => block.text === '第二節').markdown, /\n\n### 第二節$/u);
  const contents = book.sections[0].blocks.find(block => block.locator.fragment === 'start');
  assert.equal(contents.text, '繁體 日本語。 後記へ 不安全');
  assert.equal(contents.locator.href, 'OPS/text/章.xhtml');
  assert.match(contents.markdown, /<ruby>日本<rp>（<\/rp><rt>にほん<\/rt><rp>）<\/rp><\/ruby>語/u);
  assert.match(contents.markdown, /\[後記へ\]\(#epub-[0-9a-f]{24}\)/u);
  const footnote = /\[\^(epub-[0-9a-f]{24})\]/u.exec(contents.markdown)[1];
  assert.deepEqual(book.sections[2].blocks.map(block => [block.type, block.text, block.excludeFromCorpus]), [['note', '腳註說明。', true]]);
  assert.ok(book.sections[2].blocks[0].markdown.startsWith(`[^${footnote}]: `));
  assert.equal(book.assets.length, 1);
  assert.match(book.assets[0].name, /^epub-[0-9a-f]{24}\.png$/u);
  assert.deepEqual(book.assets[0].data, png);
  const markdown = book.sections.flatMap(section => section.blocks.map(block => block.markdown)).join('\n\n');
  assert.ok(markdown.includes(`![圖](assets/${book.assets[0].name})`));
  assert.match(markdown, /- 項目一\n    - 子項目/u);
  assert.match(markdown, /\| 項目 \| 價格 \|\n\| --- \| --- \|/u);
  assert.match(markdown, /~~~\nline one\n  indented\n~~~/u);
  assert.doesNotMatch(markdown, /https:\/\/example\.com|javascript:|示例菜单|不可見/u);
  assert.deepEqual(await readFile(input), original);
  const corpusOnly = await readEpubForExport(input, { includeAssets: false });
  assert.deepEqual(corpusOnly.assets, []);
  assert.equal(corpusOnly.sections[0].blocks.find(block => block.locator.fragment === 'start').text, contents.text);
});

test('reads EPUB 2 NCX labels and keeps non-linear spine content out of corpus', async t => {
  const manifest = manifestItem('body', 'body.xhtml') + manifestItem('ncx', 'old.ncx', 'application/x-dtbncx+xml')
    + manifestItem('supplement', 'extras.xhtml');
  const input = await fixture(t, opf(manifest, itemref('body') + itemref('supplement', ' linear="no"'), ' toc="ncx"').replace('version="3.0"', 'version="2.0"'), {
    'OPS/old.ncx': '<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/"><navMap><navPoint id="chap"><navLabel><text>章標題</text></navLabel><content src="body.xhtml#h"/><navPoint id="appendix"><navLabel><text>補編</text></navLabel><content src="extras.xhtml"/></navPoint></navPoint></navMap></ncx>',
    'OPS/body.xhtml': xhtml('fallback', '<h1 id="h">其他標題</h1><p>正文</p>'),
    'OPS/extras.xhtml': xhtml('補編', '<p>參考材料</p>'),
  });
  const book = await readEpubForExport(input);
  assert.deepEqual(book.sections.map(section => section.title), ['章標題', '補編']);
  assert.deepEqual(book.toc.map(item => item.depth), [1, 2]);
  assert.ok(book.sections[1].blocks.every(block => block.excludeFromCorpus));
  await assert.rejects(readEpubForExport(input, { signal: AbortSignal.abort() }), { name: 'AbortError' });
});

test('reads EPUB notes that begin with a separate HTML anchor inside the note paragraph', async t => {
  const input = await fixture(t, opf(manifestItem('body', 'body.xhtml'), itemref('body')), {
    'OPS/body.xhtml': xhtml('章节', '<p id="body">正文<a class="noteref" href="#foot">1</a>。</p>'
      + '<p>\n<!-- Legacy named anchors occur in EPUB 2 notes. --><a name="foot"></a>注释文字。</p><p>后文。</p>'),
  });
  const [{ blocks }] = (await readEpubForExport(input)).sections;
  const note = blocks.find(block => block.type === 'note');
  assert.deepEqual([note.text, note.locator.fragment, note.excludeFromCorpus], ['注释文字。', 'foot', true]);
  const id = /^\[\^(epub-[a-f0-9]+)\]: 注释文字。$/u.exec(note.markdown)?.[1];
  assert.ok(id && blocks[0].markdown.includes(`正文[^${id}]。`));
  assert.deepEqual(blocks.filter(block => !block.excludeFromCorpus).map(block => block.text), ['正文。', '后文。']);
});

test('a nested EPUB table keeps the inner text once inside its parent cell', async t => {
  const input = await fixture(t, opf(manifestItem('body', 'body.xhtml'), itemref('body')), {
    'OPS/body.xhtml': xhtml('章节', '<table><thead><tr><th>明细</th><th>数字</th></tr></thead>'
      + '<tbody><tr><td>总计<table><tr><td>内表文字</td></tr></table></td><td>42</td></tr></tbody></table>'),
  });
  const [{ blocks }] = (await readEpubForExport(input)).sections;
  const table = blocks.find(block => block.type === 'table');
  assert.equal(table.text, '明细\t数字\n总计 内表文字\t42');
  assert.equal(table.markdown.match(/内表文字/gu).length, 1);
  assert.match(table.markdown, /\| 总计 内表文字 \| 42 \|/u);
});

test('skips encrypted font data and rejects content marked as encrypted', async t => {
  const text = xhtml('正文', '<p>正文。</p>');
  const encrypted = target => `<encryption xmlns="urn:oasis:names:tc:opendocument:xmlns:container" xmlns:e="http://www.w3.org/2001/04/xmlenc#"><e:EncryptedData><e:CipherData><e:CipherReference URI="${target}"/></e:CipherData></e:EncryptedData></encryption>`;
  const publication = opf(manifestItem('body', 'body.xhtml'), itemref('body'));
  const fontProtected = await fixture(t, publication, { 'OPS/body.xhtml': text, 'META-INF/encryption.xml': encrypted('OPS/font.otf') });
  const contentProtected = await fixture(t, publication, { 'OPS/body.xhtml': text, 'META-INF/encryption.xml': encrypted('OPS/body.xhtml') });
  assert.equal((await readEpubForExport(fontProtected)).sections[0].blocks[0].text, '正文。');
  await assert.rejects(readEpubForExport(contentProtected), /无法导出的加密内容/u);
});
