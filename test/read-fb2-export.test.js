import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { writeBookExport } from '../src/book-export.js';
import { readFb2ForExport } from '../src/read-fb2-export.js';

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aHo8AAAAASUVORK5CYII=';
const xml = `<FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0" xmlns:l="http://www.w3.org/1999/xlink">
  <description><title-info><book-title>多語原書</book-title><author><first-name>示例</first-name><last-name>作者</last-name></author>
    <lang>zh-Hant</lang><coverpage><image l:href="#figure"/></coverpage></title-info></description>
  <body><section id="first"><title><p>第一章</p><p>卷一</p></title>
    <p id="text-start">正文<strong>加粗</strong><a l:href="#foot" type="note">注一</a>。</p>
    <section><title><p>内篇</p></title><p>日本<emphasis>語</emphasis>。</p><image l:href="#figure" alt="圖"/></section>
    <p id="continued">原章續文。<a l:href="#text-start">返回段首</a> <a l:href="javascript:alert(1)">保留文字</a></p>
    <poem><stanza><v>第一行詩</v><v>第二行詩</v></stanza></poem>
  </section></body>
  <body name="notes"><section id="foot"><p>原注文字。<strong>標記</strong></p></section></body>
  <binary id="figure" content-type="image/png">${png}</binary>
</FictionBook>`;

async function fixture(t, source) {
  const root = await mkdtemp(path.join(tmpdir(), 'zlib-fb2-export-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const input = path.join(root, '私有來源.fb2');
  const directory = path.join(root, 'export');
  await writeFile(input, source);
  await mkdir(directory);
  return { root, input, directory, sourceDigest: createHash('sha256').update(source).digest('hex') };
}

test('keeps FB2 chapters, original text order, cross-references, footnotes and deduplicated images in one offline export', async t => {
  const { root, input, directory, sourceDigest } = await fixture(t, xml);
  const document = await readFb2ForExport(input);
  assert.equal(document.title, '多語原書');
  assert.equal(document.author, '示例 作者');
  assert.equal(document.language, 'zh-Hant');
  assert.deepEqual(document.toc.map(({ title, depth }) => [title, depth]), [['第一章 卷一', 1], ['内篇', 2]]);
  assert.equal(document.assets.length, 1);
  const { name, data } = document.assets[0];
  assert.deepEqual(data, Buffer.from(png, 'base64'));
  const textBlocks = document.sections.flatMap(section => section.blocks.filter(block => block.type === 'paragraph' && !block.excludeFromCorpus));
  const beginning = textBlocks.find(block => block.text === '正文加粗。');
  const nested = textBlocks.find(block => block.text === '日本語。');
  const continued = textBlocks.find(block => block.text.includes('原章續文'));
  assert.ok(beginning && nested && continued);
  assert.deepEqual([beginning.locator.section_id, nested.locator.section_id, continued.locator.section_id], ['first', '@' + document.toc[1].target, 'first']);
  assert.deepEqual([beginning.locator.fragment, continued.locator.fragment], ['text-start', 'continued']);
  assert.ok(beginning.locator.block < continued.locator.block);
  assert.match(beginning.markdown, /正文\*\*加粗\*\*\[\^fb-\d+\]。/u);
  assert.match(continued.markdown, /\[返回段首\]\(#fb-\d+\)/u);
  assert.doesNotMatch(continued.markdown, /javascript/u);
  assert.ok(document.sections.flatMap(section => section.blocks).some(block => block.type === 'footnote'
    && block.excludeFromCorpus && block.text === '原注文字。標記'));

  await writeBookExport({ input, directory, sourceDigest, sourceFormat: 'FB2', formats: ['markdown', 'jsonl'] });
  const markdown = await readFile(path.join(directory, 'book.md'), 'utf8');
  assert.match(markdown, /- \[第一章 卷一\]\(#fb-\d+\)\n  - \[内篇\]\(#fb-\d+\)/u);
  assert.match(markdown, /^### 内篇$/mu);
  assert.match(markdown, /\[\^fb-\d+\]: 原注文字。\*\*標記\*\*/u);
  assert.ok(markdown.includes(`![圖](assets/${name})`));
  assert.deepEqual(await readFile(path.join(directory, 'assets', name)), data);
  const jsonl = await readFile(path.join(directory, 'corpus.jsonl'), 'utf8');
  const records = jsonl.trimEnd().split('\n').map(JSON.parse);
  const body = records.map(record => record.text).join('\n');
  assert.ok(body.indexOf('正文加粗。') < body.indexOf('日本語。') && body.indexOf('日本語。') < body.indexOf('原章續文。'));
  assert.doesNotMatch(body, /原注文字|注一/u);
  assert.ok(records.every(record => record.source.format === 'FB2' && record.source.locators.every(locator => locator.section_id)));
  assert.ok(!jsonl.includes(root));
  assert.equal(await readFile(input, 'utf8'), xml);
});

test('FB2 JSONL reading preserves declared encoding and skips image decoding when only text is requested', async t => {
  const source = Buffer.from('\ufeff<?xml version="1.0" encoding="UTF-16"?>' + xml.replace(png, 'broken data'), 'utf16le');
  const { input } = await fixture(t, source);
  const document = await readFb2ForExport(input, { includeAssets: false });
  const repeated = await readFb2ForExport(input, { includeAssets: false });
  assert.deepEqual(document.toc, repeated.toc);
  assert.deepEqual(document.assets, []);
  assert.ok(document.sections.some(section => section.blocks.some(block => block.text === '正文加粗。')));
  await assert.rejects(readFb2ForExport(input), /内嵌图片过大或损坏/u);
  await assert.rejects(readFb2ForExport(input, { signal: AbortSignal.abort() }), { name: 'AbortError' });
  assert.deepEqual(await readFile(input), source);
});

test('chaptered FB2 preserves a parent chapter around its subsection and links to shared notes and images', async t => {
  const source = xml.replace('</section></body>', '</section><section id="second"><title><p>第二章</p></title>'
    + '<p>次章正文。<a l:href="#continued">回到前章</a> <a l:href="#foot" type="note">注一</a></p></section></body>');
  const { root, input, directory, sourceDigest } = await fixture(t, source);
  const formats = ['markdown', 'jsonl'];
  const single = path.join(root, 'single');
  await mkdir(single);
  await writeBookExport({ input, directory: single, sourceDigest, sourceFormat: 'FB2', formats });
  const result = await writeBookExport({ input, directory, sourceDigest, sourceFormat: 'FB2', formats, markdownLayout: 'chapters' });
  assert.deepEqual(result.markdownChapters, ['chapters/chapter-000001.md', 'chapters/chapter-000002.md']);
  const index = await readFile(path.join(directory, 'index.md'), 'utf8');
  const first = await readFile(path.join(directory, result.markdownChapters[0]), 'utf8');
  const second = await readFile(path.join(directory, result.markdownChapters[1]), 'utf8');
  const nestedAnchor = /  - \[内篇\]\(chapters\/chapter-000001\.md#(fb-\d+)\)/u.exec(index)?.[1];
  assert.ok(nestedAnchor && first.includes(`<a id="${nestedAnchor}"></a>`));
  assert.match(index, /!\[多語原書\]\(assets\/image-1\.png\)/u);
  assert.match(first, /正文\*\*加粗\*\*[\s\S]*日本\*語\*。[\s\S]*原章續文。/u);
  assert.match(first, /!\[圖\]\(\.\.\/assets\/image-1\.png\)/u);
  const continuedAnchor = /\[回到前章\]\(chapter-000001\.md#(fb-\d+)\)/u.exec(second)?.[1];
  assert.ok(continuedAnchor && first.includes(`<a id="${continuedAnchor}"></a>`));
  assert.ok([first, second].every(chapter => /\[\^fb-\d+\]: 原注文字。/u.test(chapter)));
  assert.deepEqual(await readFile(path.join(directory, 'corpus.jsonl')), await readFile(path.join(single, 'corpus.jsonl')));
});

test('FB2 export rejects XML entity declarations before reading book content', async t => {
  const { input } = await fixture(t, '<!DOCTYPE FictionBook [<!ENTITY x "禁止展开">]>' + xml);
  await assert.rejects(readFb2ForExport(input), /XML 类型或实体声明/u);
});
