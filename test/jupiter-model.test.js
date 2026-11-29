import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { createJupiterModel } from '../src/jupiter-model.js';

const contents = Buffer.from('GGUF fixture bytes for a pinned model artifact');
const asset = { name: 'qwen35-08b-zlibrary-pdf-reflow', version: 'test', bytes: contents.length,
  sha256: createHash('sha256').update(contents).digest('hex') };

async function fixture(t) {
  const temporary = await realpath(tmpdir());
  const directory = await mkdtemp(path.join(temporary, 'zlibrary-jupiter-'));
  const source = path.join(directory, 'source.gguf');
  const models = path.join(directory, 'jupiter-model');
  const part = path.join(models, asset.sha256 + '.part');
  const services = [];
  t.after(async () => {
    await Promise.all(services.map(service => service.close()));
    assert.equal(path.dirname(await realpath(directory)), temporary);
    await rm(directory, { recursive: true, force: true });
  });
  await writeFile(source, contents);
  const open = options => {
    const service = createJupiterModel({ dataDir: directory, asset, source, runtimeAvailable: async () => true, ...options });
    services.push(service);
    return service;
  };
  return { open, source, part, models };
}

async function transferFinished(model) {
  const deadline = performance.now() + 3000;
  while (performance.now() < deadline) {
    const snapshot = await model.snapshot();
    if (snapshot.state !== 'downloading') return snapshot;
    await wait(20);
  }
  throw new Error('Model transfer did not finish.');
}

test('checking the Jupiter card does not install the model and a click resumes a verified artifact', async t => {
  const { open, part, models } = await fixture(t);
  const model = open();
  assert.equal((await model.snapshot()).state, 'available');
  await assert.rejects(lstat(models), { code: 'ENOENT' });
  await mkdir(models);
  await writeFile(part, contents.subarray(0, 12));
  assert.deepEqual(await model.snapshot(), { name: asset.name, version: 'test', bytes: asset.bytes,
    enabled: false, available: true, state: 'paused', receivedBytes: 12 });
  await model.download();
  assert.equal((await transferFinished(model)).state, 'installed');
  assert.deepEqual(await readFile((await model.profile()).file), contents);
  await assert.rejects(lstat(part), { code: 'ENOENT' });
  await model.close();
  const reopened = open();
  assert.equal((await reopened.snapshot()).state, 'installed');
  assert.equal((await reopened.remove()).state, 'available');
});

test('explicit opt-in persists across restarts and removing a model clears the opt-in', async t => {
  const { open, models } = await fixture(t);
  let inactive = 0;
  const onInactive = async () => { inactive++; };
  let model = open({ onInactive });
  await assert.rejects(model.setEnabled({ enabled: true }), /请先下载并安装/);
  await assert.rejects(lstat(models), { code: 'ENOENT' });
  await model.download();
  const installed = await transferFinished(model);
  assert.equal(installed.state, 'installed');
  assert.equal(installed.enabled, false);
  assert.equal(await model.activeProfile(), null);
  await assert.rejects(model.setEnabled({ enabled: 'true' }), /无效/);

  assert.equal((await model.setEnabled({ enabled: true })).enabled, true);
  assert.equal((await model.activeProfile()).id, asset.sha256);
  await model.close();
  model = open({ onInactive });
  assert.equal((await model.snapshot()).enabled, true);
  assert.equal((await model.setEnabled({ enabled: false })).enabled, false);
  assert.equal(await model.activeProfile(), null);
  assert.deepEqual(await readFile((await model.profile()).file), contents);
  assert.equal(inactive, 1);

  await model.close();
  model = open({ onInactive });
  assert.equal((await model.snapshot()).enabled, false);
  await model.setEnabled({ enabled: true });
  assert.equal((await model.remove()).enabled, false);
  assert.equal(inactive, 2);
  await model.download();
  assert.equal((await transferFinished(model)).enabled, false);
});

test('an HTTPS model request starts only after a click and uses the exact remaining range', async t => {
  const { open, part, models } = await fixture(t);
  await mkdir(models);
  await writeFile(part, contents.subarray(0, 10));
  const fetchMock = t.mock.method(globalThis, 'fetch', async (_url, options) => {
    assert.equal(options.headers.range, 'bytes=10-');
    return new Response(contents.subarray(10), { status: 206, headers: {
      'content-range': `bytes 10-${contents.length - 1}/${contents.length}`,
      'content-length': String(contents.length - 10),
    } });
  });
  const model = open({ source: 'https://example.invalid/model.gguf' });
  assert.equal((await model.snapshot()).state, 'paused');
  assert.equal(fetchMock.mock.callCount(), 0);
  await model.download();
  assert.equal((await transferFinished(model)).state, 'installed');
  assert.equal(fetchMock.mock.callCount(), 1);
});

test('a corrupt weight file cannot be installed', async t => {
  const { open, source, part } = await fixture(t);
  await writeFile(source, Buffer.from(contents).fill('x', contents.length - 3));
  const model = open();
  await model.download();
  const failed = await transferFinished(model);
  assert.equal(failed.state, 'failed');
  assert.match(failed.error, /校验失败/);
  assert.equal(await model.profile(), null);
  await assert.rejects(lstat(part), { code: 'ENOENT' });
});
