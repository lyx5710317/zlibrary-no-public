import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createAiSettings } from '../src/ai-settings.js';

const cloud = { baseUrl: 'https://first.example/api/v1', model: 'example-model' };
const local = { baseUrl: 'http://127.0.0.1:11434/v1', model: 'local-model' };
const messages = [{ role: 'user', content: '繁體・日本語' }];

function success(text = 'OK') {
  return Response.json({ choices: [{ message: { content: text } }] });
}

async function fixture(t) {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'zlib-ai-config-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const secrets = new Map();
  const calls = [];
  const credentials = {
    async seal(secret) {
      const id = randomUUID();
      secrets.set(id, secret);
      return id;
    },
    async open(id) { return secrets.get(id); },
  };
  const settings = { dataDir, credentials, fetchImpl: async (url, init) => { calls.push({ url, init }); return success(); } };
  return { dataDir, calls, create: overrides => createAiSettings({ ...settings, ...overrides }) };
}

test('testing a draft never saves it or sends the old key to another endpoint', async t => {
  const { create, calls, dataDir } = await fixture(t);
  const config = create();
  await config.test({ draft: { ...local, apiKey: 'draft-only' } });
  assert.equal(calls[0].init.headers.authorization, 'Bearer draft-only');
  assert.equal(await config.profile(), null);
  await config.save({ ...cloud, apiKey: 'existing' });
  const file = path.join(dataDir, 'ai-settings.json');
  const saved = await readFile(file, 'utf8');
  await config.test({ draft: { ...cloud, model: 'try-first' } });
  assert.equal(calls[1].init.headers.authorization, 'Bearer existing');
  assert.equal(JSON.parse(calls[1].init.body).model, 'try-first');
  await config.test({ draft: local });
  assert.equal(calls[2].init.headers.authorization, undefined);
  await config.test({ draft: { ...cloud, clearApiKey: true } });
  assert.equal(calls[3].init.headers.authorization, undefined);
  await assert.rejects(config.test({ draft: { ...cloud, baseUrl: 'http://outside.example' } }), /HTTPS/);
  const denied = create({ fetchImpl: async () => new Response(null, { status: 401 }) });
  await assert.rejects(denied.test({ draft: { ...local, apiKey: 'wrong' } }), /拒绝访问/);
  assert.equal(await readFile(file, 'utf8'), saved);
});

test('only loopback connection tests allow a longer reasoning phase and still require an answer', async t => {
  const { create } = await fixture(t);
  const requests = [];
  const config = create({ fetchImpl: async (url, init) => {
    const budget = JSON.parse(init.body).max_tokens;
    requests.push(budget);
    if (url.startsWith(cloud.baseUrl)) return success();
    return success(budget >= 207 ? 'OK' : '');
  } });
  for (const origin of ['http://127.0.0.1', 'https://localhost', 'http://[::1]']) {
    const draft = { ...local, baseUrl: origin + ':11434/v1' };
    assert.deepEqual(await config.test({ draft }), { ok: true });
  }
  await config.test({ draft: cloud });
  assert.deepEqual(requests, [512, 512, 512, 64]);
  const emptyReply = create({ fetchImpl: async () => success('') });
  await assert.rejects(emptyReply.test({ draft: local }), /内容为空/);
});

test('saved credentials stay opaque, survive restart and never follow a changed API address', async t => {
  const { dataDir, calls, create } = await fixture(t);
  let config = create();
  assert.equal(await config.profile(), null);
  const first = await config.save({ ...cloud, baseUrl: cloud.baseUrl + '/chat/completions/', apiKey: 'private-fixture-key' });
  assert.deepEqual(first, { available: true, configured: true, ...cloud, hasApiKey: true });
  const saved = await readFile(path.join(dataDir, 'ai-settings.json'), 'utf8');
  assert.ok(!saved.includes('private-fixture-key'));
  assert.equal(calls.length, 0);
  const oldRevision = await config.profile();

  config = create();
  assert.deepEqual(await config.profile(), oldRevision);
  assert.deepEqual(await config.snapshot(), first);
  assert.deepEqual(await config.test(), { ok: true });
  assert.equal(calls[0].url, cloud.baseUrl + '/chat/completions');
  assert.equal(calls[0].init.headers.authorization, 'Bearer private-fixture-key');
  assert.deepEqual(JSON.parse(calls[0].init.body).messages, [{ role: 'user', content: '连接测试。请回复 OK。' }]);
  assert.equal(calls[0].init.redirect, 'error');

  const snapshot = await config.save({ ...cloud, baseUrl: cloud.baseUrl + '/', apiKey: '' });
  assert.equal(snapshot.hasApiKey, true);
  assert.deepEqual(await config.profile(), oldRevision);
  const changed = await config.save({ ...cloud, baseUrl: 'https://second.example/v1' });
  assert.equal(changed.hasApiKey, false);
  await assert.rejects(config.formatter(oldRevision.id), /配置已变化/);
  await config.test();
  assert.equal(calls[1].init.headers.authorization, undefined);
});

test('a task formatter holds its own profile and saved keys can be explicitly removed', async t => {
  const { calls, create } = await fixture(t);
  const config = create();
  await config.save({ ...local, apiKey: 'previous-fixture-key' });
  const old = await config.profile();
  const formatter = await config.formatter(old.id);

  const [changed, removed] = await Promise.all([
    config.save({ model: 'new-local-model' }),
    config.save({ clearApiKey: true }),
  ]);
  assert.equal(changed.hasApiKey, true);
  assert.equal(removed.hasApiKey, false);
  assert.equal((await config.snapshot()).model, 'new-local-model');

  assert.equal(await formatter.complete({ messages, maxTokens: 128 }), 'OK');
  assert.equal(calls[0].init.headers.authorization, 'Bearer previous-fixture-key');
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    model: 'local-model', messages, stream: false, max_tokens: 128,
  });
  const newest = await config.formatter((await config.profile()).id);
  await newest.complete({ messages });
  assert.equal(calls[1].init.headers.authorization, undefined);
});

test('the PDF default survives restart independently of the API configuration revision', async t => {
  const { create } = await fixture(t);
  const config = create();
  assert.equal(await config.getPreference(), 'rules');
  await config.save(local);
  const profile = await config.profile();
  assert.equal(profile.location, 'local');
  await config.savePreference({ source: 'api' });
  assert.deepEqual(await config.profile(), profile);
  assert.equal(await create().getPreference(), 'api');

  const reopened = create();
  await reopened.save(cloud);
  assert.equal((await reopened.profile()).location, 'remote');
  assert.equal(await reopened.getPreference(), 'api');
  await reopened.savePreference({ source: 'model' });
  assert.equal(await create().getPreference(), 'model');
  await reopened.savePreference({ source: 'rules' });
  await assert.rejects(reopened.savePreference({ source: 'local' }), /有效的 PDF 默认处理方式/);
  await assert.rejects(reopened.savePreference({ source: 'auto' }), /有效的 PDF 默认处理方式/);
  assert.equal(await create().getPreference(), 'rules');
  const demo = create({ demo: true });
  assert.equal(await demo.getPreference(), 'rules');
  await assert.rejects(demo.savePreference({ source: 'api' }), /真实模式/);
});

test('a saved legacy GGUF default migrates to offline rules without changing the API profile', async t => {
  const { dataDir, create } = await fixture(t);
  const file = path.join(dataDir, 'pdf-ai-preference.json');
  const config = create();
  await config.save(cloud);
  const api = await config.profile();
  await writeFile(file, JSON.stringify({ version: 1, source: 'local' }));
  assert.equal(await config.getPreference(), 'rules');
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { version: 1, source: 'rules' });
  assert.deepEqual(await config.profile(), api);
  assert.equal(await create().getPreference(), 'rules');
});

test('only secure URLs and literal HTTP loopback URLs are accepted, with no settings in demo mode', async t => {
  const { calls, create } = await fixture(t);
  const config = create();
  for (const baseUrl of ['http://example.com/v1', 'http://localhost/v1', 'http://127.1/v1', 'http://2130706433/v1',
    'https://account@host.example/v1', 'https://host.example/v1?query=secret', 'file:///v1',
    'https://host.example/' + '文'.repeat(250)]) {
    await assert.rejects(config.save({ ...cloud, baseUrl }), /HTTPS API 地址/);
  }
  await assert.rejects(config.save({ ...local, apiKey: 'bad\r\nkey' }), /API Key 格式无效/);
  await assert.rejects(config.save({ baseUrl: local.baseUrl }), /同时填写/);
  assert.equal((await config.save({ ...local, baseUrl: 'http://[::1]:8080/v1' })).configured, true);
  assert.equal(calls.length, 0);
  const demo = create({ demo: true });
  assert.deepEqual(await demo.snapshot(), { available: false, configured: false, baseUrl: '', model: '', hasApiKey: false });
  assert.equal(await demo.profile(), null);
  await assert.rejects(demo.test(), /桌面版/);
  await assert.rejects(demo.save(local), /桌面版/);
});

test('response limits and error mapping hide raw provider messages, and aborted work sends no request', async t => {
  const { create } = await fixture(t);
  let response = new Response('private server output', { status: 401 });
  let requests = 0;
  const config = create({ fetchImpl: async () => { requests++; return response; } });
  await config.save(cloud);
  const formatter = await config.formatter((await config.profile()).id);
  await assert.rejects(formatter.complete({ messages }), error => /拒绝访问/.test(error.message) && !/private/.test(error.message));
  response = success('x'.repeat(262145));
  await assert.rejects(formatter.complete({ messages }), /内容为空、超长或格式不正确/);
  response = Response.json({ choices: [{ message: { content: null } }] });
  await assert.rejects(formatter.complete({ messages }), /格式不正确/);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(formatter.complete({ messages, signal: controller.signal }), { name: 'AbortError' });
  assert.equal(requests, 3);
});
