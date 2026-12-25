import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DOMParser } from '@xmldom/xmldom';
import { PNG } from 'pngjs';
import { createLocalLibrary } from '../src/local-library.js';
import { createLibraryImporter } from '../src/library-import.js';
import { writeEpub } from '../src/convert-ebook.js';
import { allowedReader, createOpds, opdsInterfaces } from '../src/opds.js';

const host = '127.0.0.1';
const xml = text => new DOMParser().parseFromString(text, 'application/xml');
const links = doc => Array.from(doc.getElementsByTagName('link'));
const href = (doc, rel) => links(doc).find(x => x.getAttribute('rel') === rel)?.getAttribute('href');
const acquire = 'http://opds-spec.org/acquisition';
const basic = value => 'Basic ' + Buffer.from('reader:' + value).toString('base64');

async function fixture(t) {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'opds-test-'));
  const library = await createLocalLibrary({ dataDir, getJobs: () => [] });
  const importer = createLibraryImporter({ library, getDirectory: () => dataDir });
  const credentials = { seal: v => Buffer.from(v).toString('hex'), open: v => Buffer.from(v, 'hex').toString() };
  const opds = createOpds({ library, dataDir, credentials });
  t.after(async () => {
    await opds.close();
    await importer.close();
    await rm(dataDir, { recursive: true, force: true, maxRetries: 3 });
  });
  const probe = http.createServer().listen(0, host);
  await once(probe, 'listening');
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const settings = { port, address: host };
  assert.equal(opds.isRunning(), false);
  const { url, qr } = await opds.control('start', settings);
  const pass = await opds.control('reveal');
  const req = (uri = url, headers = {}, method = 'GET') =>
    fetch(uri, { method, headers: { Authorization: basic(pass), ...headers }, redirect: 'manual' });
  const get = async uri => {
    const response = await req(uri);
    assert.equal(response.status, 200);
    return xml(await response.text());
  };
  async function add(name, content) {
    const file = path.join(dataDir, name);
    await writeFile(file, content);
    assert.equal((await importer.start([file], 'link')).added, 1);
    return file;
  }
  return { dataDir, library, opds, settings, url, qr, pass, req, get, add };
}

test('only local interfaces and peers in the selected private subnet can access OPDS', () => {
  const choices = opdsInterfaces({ wifi: [
    { address: '192.168.50.8', netmask: '255.255.255.0' },
    { address: '0.0.0.0', netmask: '0.0.0.0' },
    { address: '8.8.8.8', netmask: '255.0.0.0' },
  ] });
  assert.equal(choices.length, 2);
  assert.ok(allowedReader(choices[0], '192.168.50.99'));
  assert.ok(!allowedReader(choices[0], '192.168.51.99'));
  assert.ok(!allowedReader(choices[0], '10.1.2.3'));
  assert.ok(!allowedReader(choices[1], '192.168.50.99'));
});

test('transient network enumeration errors do not crash the OPDS service', async t => {
  const service = createOpds({ dataDir: tmpdir(), addresses() { throw new Error('network unavailable'); } });
  t.after(() => service.close());
  assert.deepEqual((await service.control('status')).choices, []);
  await assert.rejects(service.control('start', { address: host, port: 8789 }), /局域网/);
  assert.equal(service.isRunning(), false);
});

test('separate read-only listener, credential rotation, address-only QR, stop and restart', async t => {
  const { dataDir, opds, settings, url, qr, pass, req } = await fixture(t);
  assert.match(qr, /^data:image\/gif;base64,/);
  assert.equal(JSON.stringify(await opds.control('status')).includes(pass), false);
  assert.equal((await readFile(path.join(dataDir, 'opds-access.json'), 'utf8')).includes(pass), false);
  const unauth = await fetch(url);
  assert.equal(unauth.status, 401);
  assert.match(unauth.headers.get('www-authenticate'), /^Basic/);
  assert.equal((await req(url, { Authorization: basic('bad') })).status, 401);
  assert.equal((await req(url, { Origin: 'https://example.org' })).status, 403);
  assert.equal((await req(url, {}, 'POST')).status, 405);
  for (const p of ['/api/state', '/api/shutdown', '/opds/../api/state', '/opds/local-library.json', '/opds/file/foo']) {
    assert.equal((await req(new URL(p, url))).status, 404);
  }
  assert.equal((await req()).status, 200);
  await opds.control('stop');
  await assert.rejects(() => fetch(url));
  await assert.rejects(opds.control('start', { ...settings, address: '0.0.0.0' }), /局域网/);
  await assert.rejects(opds.control('start', { ...settings, port: 80 }), /端口/);
  await opds.control('start', settings);
  assert.equal(await opds.control('reveal'), pass);
  await opds.control('reset');
  assert.equal((await req()).status, 401);
  assert.equal((await req(url, { Authorization: basic(await opds.control('reveal')) })).status, 200);
});

test('KOReader Atom navigation, OpenSearch, author filter, EPUB conversion, ranges and live removal', async t => {
  const { dataDir, url, get, req, add, library } = await fixture(t);
  const home = await get(url);
  const search = await get(href(home, 'search'));
  const template = search.getElementsByTagName('Url')[0].getAttribute('template');
  const query = value => template.replace('{searchTerms}', encodeURIComponent(value));
  assert.equal((await get(query('甲'))).getElementsByTagName('entry').length, 0);
  const body = '书名：灯 & 影 <光>\n作者：甲 & 乙\n这是供跨设备测试的正文。';
  await add('原书 #1.txt', body);
  const [original] = (await library.list()).items;
  const results = await get(query('灯 & 影'));
  const src = href(results, acquire);
  assert.ok(src);
  assert.ok(results.getElementsByTagName('entry')[0].textContent.includes('灯 & 影 <光>'));
  assert.ok(!results.toString().includes(dataDir));
  const authors = await get(url + '/authors');
  const books = await get(href(authors, 'subsection'));
  assert.equal(href(books, acquire), src);
  assert.equal(await (await req(src)).text(), body);
  const head = await req(src, {}, 'HEAD');
  assert.equal(Number(head.headers.get('content-length')), Buffer.byteLength(body));
  const part = await req(src, { Range: 'bytes=0-7' });
  assert.equal(part.status, 206);
  assert.deepEqual(Buffer.from(await part.arrayBuffer()), Buffer.from(body).subarray(0, 8));
  assert.equal((await req(src, { Range: 'bytes=99999-' })).status, 416);
  const epub = path.join(dataDir, '转换结果.epub');
  await writeEpub(epub, [{ text: '测试' }], { title: '灯与影', author: '甲' });
  await library.addDerived({ sourceId: original.id, jobId: randomUUID(), file: epub, format: 'EPUB' });
  const converted = await get(url + '/books?version=converted');
  const file = await req(href(converted, acquire));
  assert.equal(file.headers.get('content-type'), 'application/epub+zip');
  assert.deepEqual(Buffer.from(await file.arrayBuffer()), await readFile(epub));
  await library.remove([original.id]);
  assert.equal((await req(src)).status, 404);
  assert.ok(!(await get(url + '/books')).toString().includes(src));
});

test('KOReader shows known languages only and downloads the original Chinese filename', async t => {
  const { dataDir, url, add, get, req } = await fixture(t);
  for (const language of ['und', 'zh-CN']) {
    const source = path.join(dataDir, 'source-' + language + '.epub');
    const title = '书库通信测试 ' + language;
    const filename = '中文 # ' + language + '.epub';
    await writeEpub(source, [{ text: title }], { title, author: '测试作者', language });
    const bytes = await readFile(source);
    await add(filename, bytes);
    const result = await get(url + '/books?q=' + encodeURIComponent(title));
    const summary = result.getElementsByTagName('summary')[0].textContent;
    const tags = result.getElementsByTagName('dc:language');
    if (language === 'und') {
      assert.doesNotMatch(summary, /\bund\b/i);
      assert.equal(tags.length, 0);
    } else {
      assert.match(summary, /zh-CN/i);
      assert.equal(tags[0].textContent.toLowerCase(), 'zh-cn');
    }
    const download = await req(href(result, acquire));
    assert.equal(download.headers.get('content-disposition'), "attachment; filename*=UTF-8''" + encodeURIComponent(filename));
    assert.deepEqual(Buffer.from(await download.arrayBuffer()), bytes);
  }
});

test('local thumbnails, pagination and XML escaping', async t => {
  const { add, url, get, req } = await fixture(t);
  const image = PNG.sync.write(new PNG({ width: 4, height: 5 }));
  await add('A.fb2', '<FictionBook xmlns:l="http://www.w3.org/1999/xlink"><description><title-info>' +
    '<book-title>含图</book-title><author><nickname>甲</nickname></author><coverpage><image l:href="#front"/></coverpage>' +
    '</title-info></description><body><section><p>测试</p></section></body>' +
    '<binary id="front" content-type="image/png">' + image.toString('base64') + '</binary></FictionBook>');
  const catalog = await get(url + '/books');
  const cover = await req(href(catalog, 'http://opds-spec.org/image/thumbnail'));
  assert.equal(cover.headers.get('content-type'), 'image/jpeg');
  assert.equal(Buffer.from(await cover.arrayBuffer())[0], 255);
  for (let i = 0; i < 24; i++) await add('标题 ' + i + '.txt', '书名：标题 ' + i + '\n正文 ' + i);
  const first = await get(url + '/books?sort=title');
  assert.equal(first.getElementsByTagName('entry').length, 24);
  const last = await get(href(first, 'next'));
  assert.equal(last.getElementsByTagName('entry').length, 1);
  assert.ok(href(last, 'previous'));
});
