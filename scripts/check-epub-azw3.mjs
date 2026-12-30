import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buffer } from 'node:stream/consumers';
import { promisify } from 'node:util';
import { DOMParser } from '@xmldom/xmldom';
import jpeg from 'jpeg-js';
import { parse as parseHtml } from 'parse5';
import { _electron as electron } from 'playwright-core';
import { closeTestApp } from './close-test-app.mjs';
import yauzl from 'yauzl';
import yazl from 'yazl';
import { convertKindleToEpub } from '../src/convert-kindle.js';

const args = process.argv.slice(2);
const workerMode = args[0] === '--worker';
const [executable, reverseWorker = '', evidenceDir = ''] = workerMode ? args.slice(1) : [args[0], '', args[1]];
assert.ok(executable && (!workerMode || reverseWorker),
  'Supply <packaged-app.exe> [evidence-dir] or --worker <epub3-kindle.exe> <mobitool.exe> [evidence-dir].');
const run = promisify(execFile);
const temp = await realpath(tmpdir());
const profile = await mkdtemp(path.join(temp, '离线 EPUB 到 AZW3 '));
const live = path.join(profile, 'live');
const external = path.join(profile, '本地文件');
const origin = new URL('https://epub.invalid/');
const dc = 'http://purl.org/dc/elements/1.1/';
const title = '湖畔の朝';
const author = '王明';
const chinese = '遠山映在清澈的湖面上。';
const japanese = '春の風が静かな庭を通ります。';
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  !/^(?:path|python.*|calibre.*|conda.*|.*_proxy|zlib_.*)$/i.test(key)));
const proxy = 'http://127.0.0.1:1';
Object.assign(env, {
  PATH: process.platform === 'darwin' ? '/usr/bin:/bin' : [process.env.SystemRoot, path.join(process.env.SystemRoot, 'System32')].join(path.delimiter),
  HTTP_PROXY: proxy, HTTPS_PROXY: proxy, ALL_PROXY: proxy, NO_PROXY: '127.0.0.1,localhost',
});
let app;

const tags = (node, name) => Array.from(node?.getElementsByTagNameNS('*', name) || []);
const hasProperty = (item, property) => (item.getAttribute('properties') || '').split(/\s+/u).includes(property);
const resolveEntry = (href, from = '') => {
  assert.ok(href, `Missing resource reference from ${from}`);
  const url = new URL(href, new URL(from, origin));
  assert.equal(url.origin, origin.origin, `External resource in ${from}`);
  return { file: decodeURIComponent(url.pathname.slice(1)), id: decodeURIComponent(url.hash.slice(1)) };
};
const parseXml = bytes => new DOMParser({ onError: (level, message) => {
  if (level !== 'warning') throw new Error(message);
} }).parseFromString(bytes.toString('utf8'), 'application/xml');

function picture(rgb) {
  const width = 180, height = 240;
  const data = Buffer.alloc(width * height * 4);
  for (let offset = 0; offset < data.length; offset += 4) data.set([...rgb, 255], offset);
  return jpeg.encode({ data, width, height }, 88).data;
}

async function sampleEpub({ version = 3, fixed = false, protectedBook = false, scripted = false } = {}) {
  const zip = new yazl.ZipFile();
  const output = buffer(zip.outputStream);
  const add = (name, contents) => zip.addBuffer(Buffer.from(contents), name);
  const xhtml = (lang, contents) => `<?xml version="1.0" encoding="utf-8"?><html xmlns="http://www.w3.org/1999/xhtml" xml:lang="${lang}"><head><title>湖畔の朝</title><link rel="stylesheet" type="text/css" href="style.css"/></head><body>${contents}</body></html>`;
  zip.addBuffer(Buffer.from('application/epub+zip'), 'mimetype', { compress: false });
  add('META-INF/container.xml', '<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="Book/package.opf" media-type="application/oebps-package+xml"/></rootfiles></container>');
  if (protectedBook) add('META-INF/rights.xml', '<rights xmlns="urn:example:synthetic-rights"/>');
  add('Book/package.opf', `<package xmlns="http://www.idpf.org/2007/opf" version="${version}.0" unique-identifier="id">
    <metadata xmlns:dc="${dc}"><dc:identifier id="id">test-azw3</dc:identifier><dc:title>${title}</dc:title><dc:creator>${author}</dc:creator><dc:language>ja</dc:language>
    ${version === 3 ? '<meta property="dcterms:modified">2026-01-01T00:00:00Z</meta>' : '<meta name="cover" content="cover"/>'}
    ${fixed ? '<meta property="rendition:layout">pre-paginated</meta>' : ''}</metadata>
    <manifest><item id="front" href="front.xhtml" media-type="application/xhtml+xml"/><item id="jp" href="a.xhtml" media-type="application/xhtml+xml"/><item id="tw" href="z.xhtml" media-type="application/xhtml+xml"${scripted ? ' properties="scripted"' : ''}/>
    <item id="cover" href="cover.jpg" media-type="image/jpeg"${version === 3 ? ' properties="cover-image"' : ''}/><item id="inline" href="lake.jpg" media-type="image/jpeg"/>
    <item id="style" href="style.css" media-type="text/css"/>
    ${version === 3 ? '<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>' : '<item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>'}</manifest>
    <spine${version === 2 ? ' toc="ncx"' : ''}><itemref idref="front"/><itemref idref="tw"/><itemref idref="jp"/></spine>${version === 2 ? '<guide><reference type="cover" title="Cover" href="front.xhtml"/></guide>' : ''}</package>`);
  add('Book/front.xhtml', xhtml('ja', '<p><img src="cover.jpg" alt="Cover"/></p>'));
  add('Book/a.xhtml', xhtml('ja', `<h1 id="japanese">庭の朝</h1><p>${japanese}</p><p><a href="z.xhtml#chinese">湖邊へ戻る</a></p>`));
  add('Book/z.xhtml', xhtml('zh-Hant', `<h1 id="chinese">湖邊</h1><p class="body">${chinese}</p><p><img src="lake.jpg" alt="Lake illustration"/></p><h2 id="pier">木棧橋</h2><p><a href="a.xhtml#japanese">庭の朝へ</a></p>${scripted ? '<script type="application/javascript">0;</script>' : ''}`));
  if (version === 3) {
    add('Book/nav.xhtml', xhtml('ja', '<nav xmlns:epub="http://www.idpf.org/2007/ops" epub:type="toc"><ol><li><a href="z.xhtml#chinese">湖邊</a><ol><li><a href="z.xhtml#pier">木棧橋</a></li><li><a href="a.xhtml#japanese">庭の朝</a></li></ol></li></ol></nav>'));
  } else {
    add('Book/toc.ncx', '<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1"><head><meta name="dtb:uid" content="test-azw3"/></head><docTitle><text>湖畔の朝</text></docTitle><navMap><navPoint id="first" playOrder="1"><navLabel><text>湖邊</text></navLabel><content src="z.xhtml#chinese"/><navPoint id="pier" playOrder="2"><navLabel><text>木棧橋</text></navLabel><content src="z.xhtml#pier"/></navPoint><navPoint id="second" playOrder="3"><navLabel><text>庭の朝</text></navLabel><content src="a.xhtml#japanese"/></navPoint></navPoint></navMap></ncx>');
  }
  add('Book/style.css', 'p.body { font-style: italic; margin-left: 1em; }');
  add('Book/cover.jpg', picture([180, 80, 45]));
  add('Book/lake.jpg', picture([24, 140, 85]));
  zip.end();
  return output;
}

function assertKf8(bytes) {
  assert.ok(bytes.length > 120, 'Empty or truncated AZW3');
  assert.equal(bytes.toString('ascii', 60, 68), 'BOOKMOBI');
  const recordCount = bytes.readUInt16BE(76);
  const firstRecord = bytes.readUInt32BE(78);
  assert.ok(recordCount > 1 && firstRecord >= 78 + recordCount * 8 && firstRecord + 40 <= bytes.length);
  assert.equal(bytes.readUInt16BE(firstRecord + 12), 0, 'Unexpected DRM in generated book');
  assert.equal(bytes.toString('ascii', firstRecord + 16, firstRecord + 20), 'MOBI');
  assert.equal(bytes.readUInt32BE(firstRecord + 36), 8, 'Generated book should be standalone KF8');
}

function walk(node, visit) {
  visit(node);
  for (const child of node.childNodes || []) walk(child, visit);
}

async function inspectRoundTrip(bytes) {
  const zip = await yauzl.fromBufferPromise(bytes, { autoClose: false, strictFileNames: true });
  try {
    const entries = new Map();
    for await (const entry of zip.eachEntry()) entries.set(entry.fileName, entry);
    async function read(entry) {
      assert.ok(entries.has(entry), `Missing resource ${entry}`);
      return buffer(await zip.openReadStreamPromise(entries.get(entry)));
    }
    const container = parseXml(await read('META-INF/container.xml'));
    const opf = tags(container, 'rootfile')[0].getAttribute('full-path');
    const book = parseXml(await read(opf));
    assert.equal(book.getElementsByTagNameNS(dc, 'title')[0].textContent.trim(), title);
    assert.equal(book.getElementsByTagNameNS(dc, 'creator')[0].textContent.trim(), author);
    assert.match(book.getElementsByTagNameNS(dc, 'language')[0].textContent.trim(), /^(?:ja|jpn)(?:[-_].+)?$/i);
    const items = tags(book, 'item');
    const manifest = new Map(items.map(item => [item.getAttribute('id'), item]));
    const fileFor = (item, base = opf) => resolveEntry(item.getAttribute('href'), base).file;
    const spine = tags(book, 'spine')[0];
    const docs = new Map();
    async function document(file) {
      if (!docs.has(file)) docs.set(file, parseHtml((await read(file)).toString('utf8')));
      return docs.get(file);
    }
    let text = '';
    let foundCjkLink = false;
    let foundInlineImage = false;
    let foundStyle = false;
    for (const ref of tags(spine, 'itemref')) {
      const file = fileFor(manifest.get(ref.getAttribute('idref')));
      const anchors = [];
      walk(await document(file), node => {
        assert.notEqual(node.tagName, 'script', 'Interactive scripts should be stripped from AZW3');
        if (node.nodeName === '#text') text += node.value;
        if (node.tagName === 'a') anchors.push(node);
        if (node.tagName === 'p' && node.attrs?.some(attr => attr.name === 'class' && attr.value.split(/\s+/u).includes('body'))) foundStyle = true;
        if (node.tagName === 'img' && node.attrs?.some(a => a.name === 'alt' && a.value === 'Lake illustration')) {
          const src = node.attrs.find(a => a.name === 'src')?.value;
          foundInlineImage = !!src && entries.has(resolveEntry(src, file).file);
        }
      });
      for (const anchor of anchors) {
        const href = anchor.attrs?.find(attr => attr.name === 'href')?.value;
        if (!href || !anchor.childNodes?.some(node => node.value === '庭の朝へ')) continue;
        const target = resolveEntry(href, file);
        let matchingHeading = false;
        let matchingAnchor = !target.id;
        walk(await document(target.file), node => {
          if (node.tagName === 'h1' && node.childNodes.some(child => child.value === '庭の朝')) matchingHeading = true;
          if (node.attrs?.some(attr => ['id', 'name'].includes(attr.name) && attr.value === target.id)) matchingAnchor = true;
        });
        foundCjkLink ||= matchingHeading && matchingAnchor;
      }
    }
    assert.ok(text.includes(chinese) && text.indexOf(chinese) < text.indexOf(japanese), 'Expected both CJK paragraphs in spine order');
    assert.ok(foundInlineImage, 'Inline illustration survived and is linked');
    assert.ok(foundCjkLink, 'Cross-chapter link should resolve to a real target');
    const stylesheet = items.find(item => item.getAttribute('media-type') === 'text/css');
    assert.ok(foundStyle && stylesheet, 'Stylesheet and associated source class should be preserved');
    assert.match((await read(fileFor(stylesheet))).toString('utf8'), /font-style\s*:\s*italic/u);
    const coverId = tags(book, 'meta').find(meta => meta.getAttribute('name') === 'cover')?.getAttribute('content');
    const cover = items.find(item => hasProperty(item, 'cover-image')) || manifest.get(coverId);
    assert.ok(cover, 'Missing cover metadata');
    const { data } = jpeg.decode(await read(fileFor(cover)));
    assert.ok(data[0] > 140 && data[1] < 105 && data[2] < 65, 'Cover differs from the original');
    const nav = items.find(item => hasProperty(item, 'nav'));
    const ncx = manifest.get(spine.getAttribute('toc')) || items.find(item => item.getAttribute('media-type') === 'application/x-dtbncx+xml');
    assert.ok(nav || ncx, 'Missing navigation');
    const toc = fileFor(nav || ncx);
    const nodes = parseXml(await read(toc));
    const tocLinks = nav
      ? tags(tags(nodes, 'nav').find(node => node.getAttribute('epub:type') === 'toc'), 'a').map(a => [a.getAttribute('href'), a.textContent])
      : tags(nodes, 'navPoint').map(point => [tags(point, 'content')[0]?.getAttribute('src'), tags(point, 'navLabel')[0]?.textContent]);
    for (const wanted of ['湖邊', '木棧橋', '庭の朝']) {
      const link = tocLinks.find(([, label]) => label?.trim() === wanted);
      assert.ok(link, `TOC lost ${wanted}`);
      const target = resolveEntry(link[0], toc);
      let matchingHeading = false;
      let matchingAnchor = !target.id;
      walk(await document(target.file), node => {
        if (/^h[1-6]$/u.test(node.tagName || '') && node.childNodes.some(child => child.value === wanted)) matchingHeading = true;
        if (node.attrs?.some(attr => ['id', 'name'].includes(attr.name) && attr.value === target.id)) matchingAnchor = true;
      });
      assert.ok(matchingHeading && matchingAnchor, `TOC link ${link[0]} has no destination for ${wanted}`);
    }
  } finally { zip.close(); }
}

function book(file) {
  return { id: randomUUID(), file, filename: path.basename(file), title, author, language: 'ja',
    format: 'EPUB', year: '', completedAt: '', jobs: [], editions: [] };
}

try {
  await mkdir(live);
  await mkdir(external);
  const sourceFiles = new Map();
  async function writeFixture(filename, options) {
    const file = path.join(external, filename);
    const bytes = await sampleEpub(options);
    await writeFile(file, bytes);
    sourceFiles.set(file, bytes);
    return file;
  }
  const epub3 = await writeFixture('圖書庫 日文 EPUB 3.epub');
  const epub2 = await writeFixture('本地文件 繁體 EPUB 2.epub', { version: 2 });
  const fixed = await writeFixture('固定排版 EPUB.epub', { fixed: true });
  const protectedFile = await writeFixture('权限说明 EPUB.epub', { protectedBook: true });
  const scripted = await writeFixture('脚本内容 EPUB.epub', { scripted: true });
  const fixtures = new Map([['epub3', epub3], ['epub2', epub2], ['scripted-epub3', scripted]]);
  const raw = path.join(live, 'book.azw3');
  const reverse = path.join(live, 'reverse.epub');
  async function verify(file, worker, label) {
    assertKf8(await readFile(file));
    await convertKindleToEpub({ input: file, output: reverse, workerPath: worker });
    if (evidenceDir) {
      await mkdir(evidenceDir, { recursive: true });
      await copyFile(file, path.join(evidenceDir, `${label}.azw3`));
      await copyFile(reverse, path.join(evidenceDir, `${label}-roundtrip.epub`));
      await copyFile(fixtures.get(label), path.join(evidenceDir, `${label}-source.epub`));
    }
    await inspectRoundTrip(await readFile(reverse));
    await rm(reverse);
    console.log(`PASS: ${label} generated standalone unencrypted KF8, libmobi recovered metadata, CJK text, cover, illustrations and navigable chapters`);
  }
  if (workerMode) {
    for (const [label, source] of fixtures) {
      await copyFile(source, path.join(live, 'book.epub'));
      const invoke = run(path.resolve(executable), ['book.epub', '-o', 'book.azw3', '-dont_append_source'], {
        cwd: live, env, windowsHide: true, timeout: 60_000,
      });
      if (source === scripted) await assert.rejects(invoke, error => error.code === 1 && /script/i.test(error.stdout + error.stderr));
      else await invoke;
      await verify(raw, path.resolve(reverseWorker), label);
      await rm(raw);
    }
  } else {
    const libraryBook = book(epub3);
    const library = path.join(live, 'local-library.json');
    await writeFile(library, JSON.stringify({ version: 1, entries: [libraryBook] }));
    const executablePath = path.resolve(executable);
    const worker = process.platform === 'darwin' ? path.resolve(executablePath, '../../Resources/kindle-runtime/mobitool') : path.join(path.dirname(executablePath), 'resources', 'kindle-runtime', 'mobitool.exe');
    async function launch() {
      app = await electron.launch({ executablePath, env, args: [
        '--user-data-dir=' + profile, '--disable-background-networking', '--proxy-server=' + proxy,
      ] });
      const page = await app.firstWindow();
      await app.evaluate(({ session, BrowserWindow }) => {
        const partition = BrowserWindow.getAllWindows()[0]?.webContents.session || session.defaultSession;
        partition.webRequest.onBeforeRequest((details, done) => {
          const url = new URL(details.url);
          done({ cancel: /^https?:$/u.test(url.protocol) && url.hostname !== '127.0.0.1' });
        });
      });
      await page.locator('.nav[data-view="library"]').click();
      await page.locator('[data-library-layout="list"]').click();
      return page;
    }
    let page = await launch();
    const api = endpoint => new URL('/api/' + endpoint, page.url()).href;
    const snapshot = async () => (await page.request.get(api('conversions'))).json();
    const libraryEntries = async () => JSON.parse(await readFile(library, 'utf8')).entries;
    const capabilities = await snapshot();
    assert.equal(capabilities.epubAzw3Available, true, 'Packaged AZW3 writer unavailable');
    assert.equal(capabilities.kindleAvailable, true, 'Packaged libmobi reader unavailable');
    const completed = [];
    const cases = [
      { filename: epub3, label: 'epub3', library: true },
      { filename: epub2, label: 'epub2' },
      { filename: scripted, label: 'scripted-epub3', warning: true },
      { filename: fixed, error: /固定版式|固定排版|不受支持的版式/ },
      { filename: protectedFile, error: /DRM|保护|加密/ },
    ];
    for (const spec of cases) {
      if (spec.library) {
        await page.locator(`[data-library-id="${libraryBook.id}"] [data-library-action="details"]`).click();
        await page.locator('#library-book-dialog .library-more > summary').click();
        await page.locator('#library-book-dialog [data-library-action="convert"]').click();
      } else {
        await app.evaluate(({ dialog }, filename) => {
          dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [filename] });
        }, spec.filename);
        await page.locator('.nav[data-view="conversion"]').click();
        await page.locator('#conversion-choose-local').click();
      }
      const form = page.locator('#conversion-dialog');
      await form.locator('[data-convert-to="AZW3"]').click();
      const [response] = await Promise.all([
        page.waitForResponse(r => r.request().method() === 'POST' && r.url() === api('conversions/start')),
        form.getByRole('button', { name: '开始转换' }).click(),
      ]);
      const { job, error } = await response.json();
      assert.ok(response.ok(), error);
      assert.equal(job.sourceFormat, 'EPUB');
      assert.equal(job.format, 'AZW3');
      await form.locator(`[data-conversion-job="${job.id}"] :is(.status-completed,.status-failed,.status-interrupted)`).waitFor({ timeout: 90_000 });
      const result = (await snapshot()).jobs.find(item => item.id === job.id);
      if (spec.error) {
        assert.equal(result.status, 'failed');
        assert.match(result.error, spec.error);
        assert.equal(result.resultLibraryId, undefined);
        assert.equal((await libraryEntries()).length, completed.length + 1);
      } else {
        assert.equal(result.status, 'completed', result.error);
        if (spec.warning) {
          assert.match(result.warning, /排版、链接或媒体/);
          await form.locator(`[data-conversion-job="${job.id}"]`).getByText(result.warning, { exact: true }).waitFor();
        } else {
          assert.equal(result.warning, undefined);
        }
        const derived = (await libraryEntries()).find(item => item.id === result.resultLibraryId);
        assert.equal(derived?.format, 'AZW3');
        assert.equal(derived.derivedFrom, spec.library ? libraryBook.id : undefined);
        assert.equal(result.local === true, !spec.library);
        await verify(derived.file, worker, spec.label);
        completed.push(result);
      }
      await page.locator('.nav[data-view="library"]').click();
    }
    await closeTestApp(app, profile);
    app = undefined;
    page = await launch();
    const { jobs } = await snapshot();
    for (const result of completed) {
      const restored = jobs.find(job => job.id === result.id);
      assert.equal(restored?.resultLibraryId, result.resultLibraryId);
      assert.equal(restored?.warning, result.warning);
      const response = await page.request.get(api('library/files/' + result.resultLibraryId));
      assert.ok(response.ok());
      assertKf8(await response.body());
    }
    console.log('PASS: offline library and native picker, supported warnings and unsupported input, results remain available after restart');
  }
  for (const [file, bytes] of sourceFiles) assert.deepEqual(await readFile(file), bytes);
} finally {
  await closeTestApp(app, profile);
  const resolved = await realpath(profile);
  assert.equal(path.dirname(resolved).toLowerCase(), temp.toLowerCase());
  await rm(resolved, { recursive: true, force: true, maxRetries: 6, retryDelay: 200 });
}
