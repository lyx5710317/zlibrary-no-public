import assert from 'node:assert/strict';
import { createHash, X509Certificate } from 'node:crypto';
import { readFile, writeFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createLocalLibrary } from '../src/local-library.js';
import { createWebdavSync } from '../src/webdav-sync.js';
import { webdavClient, webdavSettings } from '../src/webdav-client.js';

const [, , root, port] = process.argv;
const password = process.env.TEST_DAV_PASSWORD;
assert.ok(root && /^\d+$/.test(port) && password, 'Run with uv run scripts/check-webdav-server.py');
const config = { server: 'https://127.0.0.1:' + port + '/', username: 'tester', folder: '/中文 书库', password };
const share = path.join(root, 'remote', '中文 书库');
const name = '庄子 & 测试 #1.txt';
const content = Buffer.from('北冥有鱼，其名为鲲。\n'.repeat(50000));
const file = path.join(root, name);
await writeFile(file, content, { flag: 'wx' });
await writeFile(path.join(share, name), '先前的版本', { flag: 'wx' });
const sessions = [];
async function device(id) {
  const dataDir = path.join(root, id);
  const library = await createLocalLibrary({ dataDir, getJobs: () => [] });
  let secret;
  const sync = await createWebdavSync({ dataDir, library, getDirectory: () => dataDir,
    credentials: { seal: value => { secret = value; return 'test'; }, open: () => secret } });
  sessions.push(sync);
  await assert.rejects(sync.test({ ...config, password: 'invalid' }), /认证失败/);
  await sync.test(config);
  await sync.save(config);
  async function send(direction, input) {
    await sync.enqueue(direction, input);
    while (sync.isWorking()) await delay(25);
    const job = sync.snapshot().jobs[0];
    assert.ok(['completed', 'skipped'].includes(job.status), JSON.stringify(job));
    return job;
  }
  return { library, sync, send, dataDir };
}
try {
  const a = await device('first');
  const certificate = new X509Certificate(await readFile(path.join(root, 'server.pem')));
  const fingerprint = certificate.fingerprint256;
  await a.sync.test({ ...config, fingerprint: fingerprint.toLowerCase().replaceAll(':', '') });
  await assert.rejects(a.sync.test({ ...config, fingerprint: '00'.repeat(32) }), /指纹不匹配/);
  const libraryId = await a.library.addWebdav(file, createHash('sha256').update(content).digest('hex'));
  const upload = await a.send('upload', { libraryId });
  assert.notEqual(upload.relative, name);
  assert.deepEqual(await readFile(path.join(share, upload.relative)), content);
  assert.equal(await readFile(path.join(share, name), 'utf8'), '先前的版本');
  assert.equal((await a.send('upload', { libraryId })).status, 'skipped');
  const b = await device('second');
  const receipt = await b.send('import', { paths: [upload.relative] });
  assert.deepEqual(await readFile(path.join(b.dataDir, 'WebDAV', receipt.savedAs)), content);
  const client = webdavClient(webdavSettings(config), password, new AbortController().signal);
  const { self } = await client.inspect(upload.relative);
  let resumed = false;
  if (self.etag) await client.get(upload.relative, self, async (res, total, offset) => {
    const blocks = [];
    for await (const chunk of res) blocks.push(chunk);
    assert.deepEqual(Buffer.concat(blocks), content.subarray(offset));
    resumed = offset === 1024;
  }, 1024);
  assert.equal(await client.upload(name, content, content.length, async () => {}), false);
  assert.equal(await readFile(path.join(share, name), 'utf8'), '先前的版本');
  assert.ok(!(await readdir(share)).some(entry => entry.endsWith('.part')));
  assert.ok(resumed, 'expected a validated Range response');
  const managed = { ...config, managed: true, fingerprint };
  for (const device of [a, b]) {
    await device.sync.save(managed);
    await device.sync.test(device.sync.snapshot().settings);
    await assert.rejects(device.sync.test({ ...device.sync.snapshot().settings, fingerprint: '' }), /应用密码/);
    await device.sync.savePolicy({ metadata: true });
    assert.equal((await device.sync.list({})).items.length, 0);
  }
  assert.equal((await readdir(share)).length, 2);
  const submitted = await a.send('upload', { libraryId });
  assert.match(submitted.message, /已同步 1/);
  assert.deepEqual(await readFile(path.join(share, 'Books', name)), content);
  assert.equal((await readdir(path.join(share, 'Metadata'))).length, 1);
  const imported = await b.send('import', { paths: [name] });
  assert.match(imported.message, /已同步 1/);
  assert.ok(!(await readdir(share)).some(entry => entry.endsWith('.part')));
  console.log('WsgiDAV HTTPS: Basic auth, unicode, MOVE no overwrite, round trip, Range, MKCOL, managed attachments OK');
} finally {
  await Promise.all(sessions.map(sync => sync.close()));
}
