import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { link, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { compareVersions, feedUrl, readFeed, selectUpdate } from '../src/update-feed.js';
import { createUpdater, downloadUpdate } from '../desktop/updates.js';

const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const parse = text => readFeed(text, publicKey.export({ type:'spki', format:'der' }));
const payloadBytes = Buffer.from('sample update');
const item = { version:'1.1.22', date:'2026-12-28', tag:'v1.1.22', notes:'更新',
  size:payloadBytes.length, sha256:createHash('sha256').update(payloadBytes).digest('hex') };
function signed(sequence, target = item, platform = 'win32-x64') {
  const payload = JSON.stringify({ format:1, sequence, targets:{[platform]: target} });
  return JSON.stringify({ payload, signature:sign(null, Buffer.from(payload), privateKey).toString('base64') });
}
async function cache(t) {
  const directory = await mkdtemp(path.join(tmpdir(), 'update-test-'));
  t.after(() => rm(directory, {recursive:true,force:true}));
  return directory;
}

async function macUpdate(t, options = {}) {
  const directory = await cache(t);
  const platform = 'darwin-arm64';
  const file = path.join(directory, item.sha256 + '.dmg');
  const config = { directory, platform, current:'1.1.21', parse, notify() {},
    request: async url => new Response(url.hostname === 'raw.githubusercontent.com' ? signed(1, item, platform) : payloadBytes),
    ...options };
  const client = await createUpdater(config);
  await client.run('check');
  assert.equal((await client.run('download')).ready, true);
  return { config, client, file };
}

test('Mac update can be deferred, prepared offline once, and cleaned only after healthy startup', async t => {
  let started, finish;
  const preparing = new Promise(resolve => { started = resolve; });
  const prepared = new Promise(resolve => { finish = resolve; });
  const { config, client, file } = await macUpdate(t);
  const deferred = await client.run('ignore');
  assert.equal(deferred.dot, false);
  assert.equal(deferred.ready, true);
  assert.match(deferred.message, /稍后/);
  let attempts = 0;
  const network = [];
  const restart = await createUpdater({ ...config, request: async url => { network.push(url.href); throw Error('offline'); },
    install: async (file, offer) => {
      attempts++;
      started({ file, offer });
      await prepared;
      return '';
    } });
  assert.equal(restart.state().dot, false);
  assert.equal(restart.state().ready, true);
  const installing = restart.run('install');
  const expected = selectUpdate(parse(signed(1, item, config.platform)), config.platform, config.current);
  assert.deepEqual(await preparing, { file, offer:expected });
  for (const action of ['check', 'download', 'install', 'cancel']) {
    assert.equal((await restart.run(action)).task, 'install');
  }
  finish();
  assert.equal((await installing).message, '');
  assert.equal(attempts, 1);
  assert.deepEqual(network,[feedUrl]); // Revalidate the offer, never fetch the cached DMG again.
  const pending = await createUpdater({ ...config, current:item.version, deferCleanup:true });
  assert.equal(pending.state().item, null);
  assert.deepEqual(await readFile(file), payloadBytes);
  const rollback = await createUpdater(config);
  assert.equal(rollback.state().ready, true);
  await pending.cleanup();
  await assert.rejects(readFile(file), { code:'ENOENT' });
});

test('Mac rejects invalid saved signatures and corrupt or replaced installers, then permits redownload', async t => {
  let attempts = 0;
  const { config, client, file } = await macUpdate(t, { install: async () => { attempts++; } });
  const statePath = path.join(config.directory, 'state.json');
  const stored = await readFile(statePath, 'utf8');
  await writeFile(statePath, stored.replaceAll('1.1.22', '1.1.23'));
  const forged = await createUpdater(config);
  assert.equal((await forged.run('install')).item, undefined);
  assert.equal(attempts, 0);
  await writeFile(statePath, stored);
  await writeFile(file, Buffer.alloc(item.size));
  const corrupted = await createUpdater(config);
  assert.equal(corrupted.state().ready, false);
  assert.equal((await corrupted.run('download')).ready, true);
  const other = path.join(config.directory, 'unrelated');
  await writeFile(other, payloadBytes);
  for (const replace of [null, link, ...(process.platform === 'win32' ? [] : [symlink])]) {
    await rm(file);
    if (replace) await replace(other, file);
    const refused = await client.run('install');
    assert.equal(refused.ready, false);
    assert.equal(refused.bytes, 0);
    assert.match(refused.message, /校验失败/);
    assert.equal((await client.run('download')).ready, true);
    assert.deepEqual(await readFile(other), payloadBytes);
  }
  assert.equal(attempts, 0);
  await client.run('install');
  assert.equal(attempts, 1);
});

test('Mac preparation failures retain a verified DMG except on integrity failure', async t => {
  let error = Object.assign(Error('安装目录不可写'), { code:'MAC_UPDATE' });
  const { client, file } = await macUpdate(t, { install: async () => { throw error; } });
  const blocked = await client.run('install');
  assert.equal(blocked.message, error.message);
  assert.equal(blocked.ready, true);
  error = Error('space');
  const full = await client.run('install');
  assert.match(full.message, /空间不足/);
  assert.equal(full.ready, true);
  error = Error('digest');
  const damaged = await client.run('install');
  assert.match(damaged.message, /校验失败/);
  assert.equal(damaged.ready, false);
  await assert.rejects(readFile(file), { code:'ENOENT' });
});

test('Mac stale cleanup preserves an in-flight download and never writes through linked partial files', async t => {
  const directory = await cache(t);
  const file = path.join(directory, item.sha256 + '.dmg');
  const other = path.join(directory, 'unrelated');
  const stale = path.join(directory, '0'.repeat(64) + '.dmg');
  await writeFile(other, 'unrelated');
  await writeFile(stale, 'stale');
  await link(other, file + '.part');
  let finish, started;
  const beginning = new Promise(resolve => { started = resolve; });
  const platform = 'darwin-arm64';
  const client = await createUpdater({ directory, platform, current:'1.1.21', parse, deferCleanup:true,
    notify: state => { if (state.bytes === 3) started(); },
    request: async url => {
      if (url.hostname === 'raw.githubusercontent.com') return new Response(signed(1, item, platform));
      return new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(payloadBytes.subarray(0, 3));
          finish = () => { controller.enqueue(payloadBytes.subarray(3)); controller.close(); };
        },
      }));
    } });
  const found = await client.run('check');
  assert.equal(found.item?.version, item.version);
  assert.equal(found.bytes, 0);
  const transfer = client.run('download');
  await beginning;
  await client.cleanup();
  await assert.rejects(readFile(stale), { code:'ENOENT' });
  finish();
  assert.equal((await transfer).ready, true);
  assert.deepEqual(await readFile(file), payloadBytes);
  assert.equal(await readFile(other, 'utf8'), 'unrelated');
});

test('signed app releases compare numeric platform versions and reject foreign keys, edits and unsafe links', async () => {
  const feed = readFeed(await readFile(new URL('../updates.json', import.meta.url),'utf8'));
  assert.ok(feed.targets.android.code > 0);
  assert.equal(compareVersions('1.1.10','1.1.9'), 1);
  assert.equal(selectUpdate(parse(signed(1)), 'win32-x64','1.1.23'), null);
  assert.throws(() => readFeed(signed(1)));
  assert.throws(() => parse(signed(1).replaceAll('1.1.22','1.1.24')));
  assert.throws(() => parse(signed(1,{...item,mirror:'https://example.com/'})));
  assert.throws(() => selectUpdate(parse(signed(1)),'darwin-arm64','1.1.21'));
});
for (const platform of ['win32-x64', 'darwin-arm64']) {
  test(platform + ' skips cached intermediate releases on resume and install', async t => {
    const directory = await cache(t);
    const current = '1.1.21';
    const latestBytes = Buffer.from('latest package');
    const latest = { ...item, version:'1.1.28', tag:'v1.1.28', size:latestBytes.length,
      sha256:createHash('sha256').update(latestBytes).digest('hex') };
    const installed = [], downloads = [];
    const config = { directory, platform, current, parse, notify() {},
      request: async url => {
        if (url.hostname === 'raw.githubusercontent.com') return new Response(signed(7,latest,platform));
        downloads.push(url.pathname);
        return new Response(latestBytes);
      },
      confirm: async () => true,
      install: async (_, target) => { installed.push(target.version); } };
    for (const ready of [false,true]) {
      await writeFile(path.join(directory,'state.json'),JSON.stringify({signed:signed(1,item,platform),
        lastAttempt:Date.now(),last:Date.now(),ignored:item.version}));
      const file = path.join(directory,item.sha256 + (platform === 'win32-x64' ? '.exe' : '.dmg'));
      await writeFile(ready ? file : file+'.part',ready ? payloadBytes : payloadBytes.subarray(0,3));
      const client = await createUpdater(config);
      assert.equal(client.state().ready,ready);
      const changed = await client.run(ready ? 'install' : 'download');
      assert.equal(changed.item.version,latest.version);
      assert.equal((await createUpdater(config)).state().item.version,latest.version);
      assert.equal(changed.dot,true);
      assert.equal(changed.bytes,0);
      assert.match(changed.message,/确认后下载/);
      assert.deepEqual(downloads,[]);
      assert.deepEqual(installed,[]);
    }
    const client = await createUpdater(config);
    assert.equal((await client.run('download')).ready,true);
    await client.run('install');
    assert.deepEqual(installed,['1.1.28']);
    assert.equal(downloads.length,1);
    assert.match(downloads[0],/\/download\/v1\.1\.28\/ZlibraryNo-1\.1\.28-/);
  });
}

test('failed preflight blocks obsolete downloads and invalid manifests cannot authorize an install', async t => {
  const directory = await cache(t);
  let feed = signed(1), installs = 0, downloads = 0;
  const config = {directory, current:'1.1.21',platform:'win32-x64',parse,notify(){},
    request: async url => {
      if (url.hostname !== 'raw.githubusercontent.com') { downloads++; return new Response(payloadBytes); }
      if (!feed) throw Error('offline');
      return new Response(feed);
    }, install:async()=>{installs++;} };
  const client = await createUpdater(config);
  await client.run('check');
  feed = null;
  const cached = await createUpdater(config);
  assert.match((await cached.run('download')).message,/验证/);
  assert.equal(downloads,0);
  feed = signed(1);
  await cached.run('download');
  const ready = await createUpdater(config);
  feed = 'invalid';
  assert.match((await ready.run('install')).message,/验证/);
  assert.equal(installs,0);
  feed = null;
  await ready.run('install');
  assert.equal(installs,1);
});
test('checks never download, ignore persists, old manifests fail, install rechecks bytes', async t => {
  const directory = await cache(t);
  let sequence = 2, downloads = 0, installed = 0;
  const config = { directory, current:'1.1.21', platform:'win32-x64', notify() {}, parse,
    request: async url => {
      if (url.hostname === 'raw.githubusercontent.com') return new Response(signed(sequence));
      downloads++;
      return new Response(payloadBytes);
    }, install: async () => { installed++; } };
  const first = await createUpdater(config);
  assert.equal((await first.run('check')).dot, true);
  await first.run('ignore');
  const second = await createUpdater(config);
  assert.equal(second.state().dot, false);
  sequence = 1;
  assert.match((await second.run('check')).message, /验证/);
  assert.equal(downloads, 0);
  sequence = 3;
  await second.run('check');
  assert.equal((await second.run('download')).ready, true);
  await second.run('install');
  assert.equal(installed, 1);
  await writeFile(path.join(directory,item.sha256+'.exe'),Buffer.alloc(item.size));
  assert.match((await second.run('install')).message,/校验失败/);
  assert.equal(installed, 1);
});
test('cached installers and incomplete files report consistent progress after restart', async t => {
  const directory = await cache(t);
  const config = { directory, current: '1.1.21', platform: 'win32-x64', parse, notify() {},
    request: async url => new Response(url.hostname === 'raw.githubusercontent.com' ? signed(1) : payloadBytes) };
  const client = await createUpdater(config);
  await client.run('check');
  await client.run('download');
  const restarted = await createUpdater(config);
  assert.equal(restarted.state().ready, true);
  assert.equal(restarted.state().bytes, item.size);
  const file = path.join(directory, item.sha256 + '.exe');
  await rm(file);
  await writeFile(file + '.part', Buffer.alloc(item.size + 1));
  const broken = await createUpdater(config);
  assert.equal(broken.state().ready, false);
  assert.equal(broken.state().bytes, 0);
  assert.equal((await broken.run('download')).ready, true);
});

test('update resumes only exact byte ranges, restarts on 200, refuses tampering and foreign redirects', async t => {
  const file = path.join(await cache(t), 'app.exe');
  const options = { file, item:selectUpdate(parse(signed(1)), 'win32-x64','1.0.0'),
    signal:new AbortController().signal, progress(){} };
  const run = request => downloadUpdate({...options,request});
  await writeFile(file+'.part',payloadBytes.subarray(0,3));
  await run(async (_url, { headers }) => {
    assert.equal(headers.Range,'bytes=3-');
    return new Response(payloadBytes.subarray(3),{status:206,headers:{'content-range':'bytes 3-12/13'}});
  });
  assert.deepEqual(await readFile(file),payloadBytes);
  await rm(file);
  await writeFile(file+'.part','bad');
  await run(async () => new Response(payloadBytes));
  assert.deepEqual(await readFile(file),payloadBytes);
  await rm(file);
  await assert.rejects(run(async () => new Response(Buffer.alloc(item.size))),/digest/);
  await writeFile(file+'.part',payloadBytes.subarray(0,3));
  await assert.rejects(run(async () => new Response(payloadBytes.subarray(3), {
    status:206, headers:{ 'content-range':'bytes 3-12/13', 'content-length':'9' }
  })), /length/);
  await assert.rejects(readFile(file+'.part'), { code:'ENOENT' });
  await assert.rejects(run(async () => Response.redirect('https://example.org/a')),/host/);
  const other = path.join(path.dirname(file), 'unrelated');
  await writeFile(other, 'keep me');
  await assert.rejects(run(async () => {
    await link(other, file + '.part');
    return new Response(payloadBytes);
  }), /Invalid cache/);
  assert.equal(await readFile(other, 'utf8'), 'keep me');
  await assert.rejects(readFile(file));
});

test('background checks are opt-out, do not fetch installers, and respect 24 hours across restart', async t => {
  const directory = await cache(t);
  let checks = 0;
  const config = { directory, current:'1.1.21', platform:'win32-x64', notify() {}, parse,
    request: async url => {
      assert.equal(url.hostname,'raw.githubusercontent.com');
      checks++;
      return new Response(signed(2));
    } };
  const first = await createUpdater(config);
  await first.run('disable');
  await first.run('automatic');
  assert.equal(checks, 0);
  await first.run('enable');
  assert.equal((await first.run('automatic')).dot, true);
  await first.run('automatic');
  const reopened = await createUpdater(config);
  await reopened.run('automatic');
  assert.equal(checks, 1);
  await reopened.run('check');
  assert.equal(checks, 2);
});

test('cancel retains a resumable prefix, install must be explicitly confirmed, old files expire after upgrade', async t => {
  const directory = await cache(t);
  let started;
  const prefix = new Promise(resolve => { started = resolve; });
  let calls = 0, installed = 0;
  const config = { directory, current:'1.1.21', platform:'win32-x64', parse,
    notify: ({ bytes }) => { if (bytes === 3) started(); },
    confirm: async () => false, install: async () => { installed++; },
    request: async url => {
      if (url.hostname === 'raw.githubusercontent.com') return new Response(signed(1));
      if (calls++) return new Response(payloadBytes);
      return new Response(new ReadableStream({ start(controller) { controller.enqueue(payloadBytes.subarray(0, 3)); } }));
    } };
  const client = await createUpdater(config);
  await client.run('check');
  const transfer = client.run('download');
  await prefix;
  await client.run('cancel');
  assert.match((await transfer).message,/暂停/);
  assert.equal((await client.run('download')).ready,true);
  assert.equal((await client.run('install')).task,'');
  assert.equal(installed, 0);
  const upgraded = await createUpdater({ ...config, current:item.version });
  assert.equal(upgraded.state().item, null);
  await assert.rejects(readFile(path.join(directory,item.sha256+'.exe')), { code:'ENOENT' });
});
