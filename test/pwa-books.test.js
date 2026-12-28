import test from 'node:test';
import assert from 'node:assert/strict';
import { sampleDesktop } from './pwa-book-fixture.js';

async function fixture(t, grant = '/desk/issue-book') {
  const app = await sampleDesktop();
  t.after(app.close);
  const { bridge } = app;
  assert.equal((await bridge('/desk/issue-book', false, {}))[0], 404);
  const [, { code }] = await bridge(grant, true, {});
  const [, { token }] = await bridge('/pair', false, { 'x-pair-code': code });
  const call = (route, input) => bridge(route, false, { authorization: 'Bearer ' + token }, input);
  const [status, page] = await call('/search', { query: '海边来信' });
  assert.equal(status, 200);
  assert.ok(!JSON.stringify(page).includes('catalog.invalid'));
  return { ...app, call };
}

test('the original search-only grant cannot inspect or receive a book', async t => {
  const { call, sent } = await fixture(t, '/desk/issue-search');
  for (const path of ['/details', '/download', '/progress', '/receive', '/read']) {
    assert.equal((await call(path, { index: 0 }))[0], 403);
  }
  assert.equal(sent.length, 0);
});

test('only the selected record can be queued, received and read, with no private fields', async t => {
  const { call, job, bytes, sent, bridge } = await fixture(t);
  for (const input of [{ index: 1 }, { index: -1 }, { index: 0, url: 'other' }, { index: '0' }]) {
    assert.equal((await call('/details', input))[0], 400);
  }
  assert.equal((await call('/download', { index: 0 }))[0], 403);
  const [status, details] = await call('/details', { index: 0 });
  assert.equal(status, 200);
  assert.ok(!JSON.stringify(details).includes('private'));
  assert.equal((await call('/download', { index: 0, filename: 'other' }))[0], 400);
  assert.equal((await call('/receive'))[0], 409);
  const [created, result] = await call('/download', { index: 0 });
  assert.equal(created, 200);
  assert.equal(result.status, 'completed');
  assert.ok(!JSON.stringify(result).includes(job.id));
  assert.equal((await call('/download', { index: 0 }))[0], 403);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].books[0].url, job.book.url);
  assert.equal((await call('/read'))[0], 409);
  const [received, copy, mime] = await call('/receive');
  assert.equal(received, 200);
  assert.equal(mime, 'application/epub+zip');
  assert.deepEqual(copy, bytes);
  const [read, text] = await call('/read');
  assert.equal(read, 200);
  assert.equal(text.chapters.length, 2);
  assert.match(text.chapters[1].text, /回信交给了风/);
  assert.ok(!JSON.stringify(text).includes('external()'));
  bytes[80] ^= 1;
  assert.equal((await call('/receive'))[0], 409);
  assert.equal((await call('/read'))[0], 409);
  await bridge('/desk/revoke', true, {});
  assert.equal((await call('/receive'))[0], 401);
});

test('paused queue, changed job, linked files and large files are never silently transferred', async t => {
  const { call, queue, job, sent } = await fixture(t);
  await call('/details', { index: 0 });
  queue.paused = queue.manualPause = true;
  assert.deepEqual(await call('/download', { index: 0 }), [409, { error: 'queue-held' }]);
  assert.equal(sent.length, 0);
  queue.paused = queue.manualPause = false;
  job.status = 'running';
  job.progress = { percent: 42, private: 'private' };
  assert.deepEqual(await call('/download', { index: 0 }), [200, { status: 'running', percent: 42 }]);
  assert.equal((await call('/receive'))[0], 409);
  job.status = 'completed';
  job.linkedFile = true;
  assert.equal((await call('/progress'))[0], 409);
  job.linkedFile = false;
  job.filename = 'unexpected.pdf';
  assert.deepEqual(await call('/receive'), [409, { error: 'check-queue' }]);
  job.filename = 'sample.epub';
  job.bytes = 65 * 1024 * 1024;
  assert.equal((await call('/progress'))[1].tooLarge, true);
  assert.equal((await call('/receive'))[0], 409);
  job.filename = 'different.epub';
  assert.equal((await call('/progress'))[0], 409);
  queue.jobs = [];
  assert.equal((await call('/progress'))[0], 409);
});
