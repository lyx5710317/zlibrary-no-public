import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { link, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { discardPartial, downloadHttp, readPartial } from '../src/http-download.js';

const payload = Buffer.from('%PDF-1.7\n' + 'text'.repeat(8192));
const prefix = payload.subarray(0, 4096);
const suffix = payload.subarray(prefix.length);
const headers = { 'content-length': String(payload.length), etag: '"version-one"' };
const rangeHeaders = {
  ...headers, 'content-length': String(suffix.length),
  'content-range': `bytes ${prefix.length}-${payload.length - 1}/${payload.length}`,
};
const expected = { receivedBytes: prefix.length, totalBytes: payload.length, percent: Math.floor(100 * prefix.length / payload.length) };
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

async function fixture(t) {
  const directory = await mkdtemp(path.join(tmpdir(), 'zlib-http-resume-'));
  t.after(() => rm(directory, { force: true, recursive: true, maxRetries: 4 }));
  const options = { destination: path.join(directory, 'book.pdf'), url: 'https://files.example/book?ticket=one', resumeKey: 'job-one' };
  const partial = () => readPartial(directory, options.resumeKey);
  const files = () => readdir(directory);
  const stage = async () => path.join(directory, (await files()).find(f => f.endsWith('.part')));
  const pause = async (extra = {}) => {
    const controller = new AbortController();
    await assert.rejects(downloadHttp({
      ...options, signal: controller.signal,
      fetchImpl: async () => new Response(prefix, { headers }),
      onProgress: event => { if (event.receivedBytes) controller.abort(); },
      ...extra,
    }));
    assert.equal(controller.signal.aborted, true);
  };
  return { options, directory, partial, files, stage, pause };
}

test('HTTP interrupted stream resumes with the same job and a new authorized URL, without another full request', async t => {
  const { options, directory, partial, files } = await fixture(t);
  const requests = [];
  let drop;
  const server = http.createServer((request, reply) => {
    requests.push(request.headers);
    if (requests.length === 1) {
      drop = () => reply.destroy();
      reply.writeHead(200, headers);
      reply.write(prefix);
    } else {
      reply.writeHead(206, rangeHeaders);
      reply.end(suffix);
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = 'http://127.0.0.1:' + server.address().port + '/book?ticket=';
  await assert.rejects(downloadHttp({
    ...options, url: url + 'one', headers: { Cookie: 'private-session' },
    onProgress: update => { if (update.receivedBytes) drop(); },
  }), { code: 'DOWNLOAD_INTERRUPTED', partial: true });
  assert.deepEqual(await partial(), expected);
  const saved = (await files()).find(f => f.endsWith('.resume'));
  assert.doesNotMatch(await readFile(path.join(directory, saved), 'utf8'), /private-session|ticket=|127\.0\.0\.1|book\.pdf|job-one/);
  const updates = [];
  const destination = path.join(directory, 'another-random-stage.part');
  await downloadHttp({ ...options, destination, url: url + 'two', onProgress: update => updates.push(update) });
  assert.equal(requests.length, 2);
  assert.equal(requests[1].range, 'bytes=4096-');
  assert.equal(requests[1]['if-range'], headers.etag);
  assert.equal(hash(await readFile(destination)), hash(payload));
  assert.deepEqual(await files(), [path.basename(destination)]);
  assert.equal(await partial(), null);
  assert.ok(updates.some(update => update.message.includes('续传') && update.receivedBytes === 4096));
  assert.equal(updates.at(-1).receivedBytes, payload.length);
  assert.equal(updates.at(-1).transfer, 'internal');
});

test('pause retains only the matching job, pre-transfer failures leave the verified prefix intact, cancel cleans it', async t => {
  const { options, directory, partial, files, pause } = await fixture(t);
  await pause();
  assert.deepEqual(await partial(), expected);
  await discardPartial(directory, 'different-id');
  assert.equal(await readPartial(directory, 'different-id'), null);
  for (const fetchImpl of [
    async () => { throw Object.assign(Error('transition page'), { code: 'DOWNLOAD_PAGE' }); },
    async () => new Response(null, { status: 403 }),
    async () => new Response(null, { status: 429 }),
    async () => new Response(null, { status: 410 }),
  ]) {
    await assert.rejects(downloadHttp({ ...options, fetchImpl }));
    assert.deepEqual(await partial(), expected);
  }
  await discardPartial(directory, options.resumeKey);
  assert.deepEqual(await files(), []);
});

test('an ignored range or changed file replaces the old prefix with one complete response', async t => {
  const { options, files, pause } = await fixture(t);
  await pause();
  const replacement = Buffer.alloc(payload.length, 0x41);
  const updates = [];
  let requests = 0;
  await downloadHttp({ ...options, onProgress: p => updates.push(p), fetchImpl: async (_url, request) => {
    requests++;
    assert.equal(request.headers.range, 'bytes=4096-');
    return new Response(replacement, { headers: { ...headers, etag: '"version-two"' } });
  } });
  assert.equal(requests, 1);
  assert.ok(updates.some(p => p.message.includes('已从头下载') && p.receivedBytes === 0));
  assert.deepEqual(await files(), ['book.pdf']);
  assert.deepEqual(await readFile(options.destination), replacement);
});

test('invalid ranges, altered ETags, and non-identity encoding never splice data', async t => {
  for (const changes of [
    { 'content-range': 'bytes 0-9/10' }, { 'content-length': '12' }, { etag: '"version-two"' },
    { etag: 'W/"version-one"' }, { 'content-encoding': 'gzip' }, { status: 416 }, { status: 412 },
  ]) {
    const { options, files, pause } = await fixture(t);
    await pause();
    await assert.rejects(downloadHttp({ ...options, fetchImpl: async () =>
      new Response(suffix, { status: changes.status ?? 206, headers: { ...rangeHeaders, ...changes } }) }), /续传范围/);
    assert.deepEqual(await files(), []);
  }
});

test('a corrupt local prefix triggers a clean download, never a range append', async t => {
  const { options, stage, pause, files } = await fixture(t);
  await pause();
  await writeFile(await stage(), Buffer.alloc(prefix.length, 0x42));
  await downloadHttp({ ...options, fetchImpl: async (_url, request) => {
    assert.equal(request.headers.range, undefined);
    return new Response(payload, { headers });
  } });
  assert.deepEqual(await readFile(options.destination), payload);
  assert.deepEqual(await files(), ['book.pdf']);
});

test('cancelling or resuming never affects a replacement file or a link', async t => {
  for (const method of [rename, link, ...(process.platform !== 'win32' ? [symlink] : [])]) {
    const { options, stage, directory, pause } = await fixture(t);
    await pause();
    const file = await stage();
    const user = path.join(directory, 'user.txt');
    await writeFile(user, 'unrelated');
    if (method !== rename) await rm(file);
    await method(user, file);
    await discardPartial(directory, options.resumeKey);
    await downloadHttp({ ...options, fetchImpl: async (_url, request) => {
      assert.equal(request.headers.range, undefined);
      return new Response(payload, { headers });
    } });
    assert.deepEqual(await readFile(options.destination), payload);
    assert.equal(await readFile(file, 'utf8'), 'unrelated');
  }
});

test('unsupported weak or missing tags and sizes never record an unsafe offset', async t => {
  for (const responseHeaders of [
    { ...headers, etag: 'W/"version-one"' }, { 'content-length': headers['content-length'] },
    { etag: headers.etag }, { ...headers, 'content-encoding': 'gzip' },
  ]) {
    const { files, pause, partial } = await fixture(t);
    await pause({ fetchImpl: async () => new Response(prefix, { headers: responseHeaders }) });
    assert.equal(await partial(), null);
    assert.deepEqual(await files(), []);
  }
});

test('disguised web pages, insufficient space and short downloads cannot publish a book', async t => {
  const { options, files } = await fixture(t);
  for (const value of ['\uFEFF  <!DOCTYPE html><title>login</title>', '{"error":"invalid"}', '<head><title>sign in</title></head>']) {
    await assert.rejects(downloadHttp({ ...options, fetchImpl: async () =>
      new Response(value, { headers: { 'content-type': 'application/octet-stream' } }) }), /网页/);
    assert.deepEqual(await files(), []);
  }
  await assert.rejects(downloadHttp({ ...options, fetchImpl: async () =>
    new Response(payload, { headers: { 'content-length': String(Number.MAX_SAFE_INTEGER) } }) }), { code: 'ENOSPC' });
  assert.deepEqual(await files(), []);
});

test('a changed prefix between verification and the range response is never appended or published', async t => {
  const { options, stage, pause, directory } = await fixture(t);
  await pause();
  const original = await stage(), moved = path.join(directory, 'original');
  await assert.rejects(downloadHttp({ ...options, fetchImpl: async () => {
    await rename(original, moved);
    await writeFile(original, 'user copy');
    return new Response(suffix, { status: 206, headers: rangeHeaders });
  } }), /临时文件已变化/);
  assert.deepEqual(await readFile(moved), prefix);
  assert.equal(await readFile(original, 'utf8'), 'user copy');
  await assert.rejects(readFile(options.destination), { code: 'ENOENT' });
});

test('a SHA-256 digest from the full response still protects a later suffix on a fresh link', async t => {
  const { options, pause, files } = await fixture(t);
  const digest = createHash('sha256').update(payload).digest('base64');
  const originalHeaders = { ...headers, 'content-digest': 'sha-256=:' + digest + ':' };
  await pause({ fetchImpl: async () => new Response(prefix, { headers: originalHeaders }) });
  await assert.rejects(downloadHttp({ ...options, fetchImpl: async () =>
    new Response(Buffer.alloc(suffix.length, 0x41), { status: 206, headers: rangeHeaders }) }), /文件校验失败/);
  assert.deepEqual(await files(), []);
  await downloadHttp({ ...options, fetchImpl: async () => new Response(payload, { headers: originalHeaders }) });
  assert.deepEqual(await readFile(options.destination), payload);
});

test('uncommitted bytes beyond a durable checkpoint are discarded without advancing the range', async t => {
  const { options, stage, partial, pause } = await fixture(t);
  await pause();
  await writeFile(await stage(), Buffer.from('interrupted write'), { flag: 'a' });
  assert.deepEqual(await partial(), expected);
  await downloadHttp({ ...options, fetchImpl: async (_url, request) => {
    assert.equal(request.headers.range, 'bytes=4096-');
    return new Response(suffix, { status: 206, headers: rangeHeaders });
  } });
  assert.deepEqual(await readFile(options.destination), payload);
});
