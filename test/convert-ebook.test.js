import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buffer } from 'node:stream/consumers';
import test from 'node:test';
import yazl from 'yazl';
import { convertEbook } from '../src/convert-ebook.js';

async function workdir(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'zlib-ebook-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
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
