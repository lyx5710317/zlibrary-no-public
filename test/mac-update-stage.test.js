import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { prepareMacUpdate } from '../desktop/mac-update-stage.js';

const contents = Buffer.from('signed release payload');
const current = '1.0.9';
const item = { version: '1.0.10', sha256: createHash('sha256').update(contents).digest('hex'), size: contents.length };
async function app(folder) {
  const dir = path.join(folder, 'Contents', 'MacOS');
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'Z-Library'), 'binary');
  await writeFile(path.join(folder, 'Contents', 'Info.plist'), 'plist');
}

// Replace only macOS tools. Filesystem, private copy, hash and cleanup are real.
async function fixture(t, options = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'mac-update-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const appPath = path.join(root, 'My Library.app');
  const file = path.join(root, 'cache.dmg');
  await app(appPath);
  await writeFile(file, contents);
  const calls = [];
  let mount;
  async function run(tool, args) {
    const operation = path.basename(tool) + ' ' + args[0];
    calls.push(operation);
    const installed = args.at(-1) === appPath || args.at(-1).startsWith(appPath + path.sep);
    if (operation === 'plutil -convert') {
      return { stdout: JSON.stringify({
        CFBundleExecutable: 'Z-Library', CFBundlePackageType: 'APPL',
        CFBundleIdentifier: 'com.zlibrarylocallibrary.desktop', LSMinimumSystemVersion: '13.0',
        CFBundleShortVersionString: installed ? current : item.version,
        ...(installed ? options.installed : options.next),
      }) };
    }
    if (operation === 'sw_vers -productVersion') return { stdout: '14.0.1' };
    if (operation === 'codesign --verify') {
      assert.deepEqual(args.slice(0, 3), ['--verify', '--deep', '--strict']);
      if (options.tampered && !installed) throw Error('invalid signature');
    } else if (operation === 'codesign --display') {
      assert.equal(args[args.indexOf('--architecture') + 1], 'arm64');
      if (options.wrongArch && !installed) throw Error('missing arm64');
      const team = installed ? options.installedTeam : options.nextTeam;
      return { stderr: team ? 'TeamIdentifier=' + team : 'Signature=adhoc\nTeamIdentifier=not set' };
    } else if (operation === 'hdiutil attach') {
      assert.deepEqual(args.slice(1, 5), ['-readonly', '-nobrowse', '-noautoopen', '-mountpoint']);
      assert.notEqual(args.at(-1), file);
      assert.deepEqual(await readFile(args.at(-1)), contents);
      mount = args.at(-2);
      await mkdir(path.join(mount, 'Z-Library.app'), { recursive: true });
      if (options.attachFail) throw Error('interrupted attach');
    } else if (operation === 'hdiutil detach') {
      assert.equal(args[1], mount);
      if (options.busy) throw Error('busy');
      await rm(mount, { recursive: true });
    } else if (operation === 'du -sk') {
      return { stdout: options.full ? '9007199254740991' : '42' };
    } else if (tool === '/usr/bin/ditto') {
      if (options.copyFail) throw Error('permission denied');
      await app(args[1]);
    } else if (operation === 'spctl --assess') {
      if (options.untrusted) throw Error('rejected');
    } else throw Error('Unexpected tool ' + operation);
    return {};
  }
  const stage = extra => prepareMacUpdate({ file, item, current, appPath, arch: 'arm64', ...extra }, run);
  return { stage, root, file, appPath, calls, mount: () => mount };
}

test('Mac update stages next to a renamed app and leaves the installed app and cache untouched', async t => {
  const { stage, root, calls, appPath, file, mount } = await fixture(t);
  const { staged, installedInfo, stagedInfo, cleanup } = await stage();
  assert.equal(path.dirname(path.dirname(staged)), root);
  assert.equal(path.basename(staged), 'Z-Library.app');
  assert.equal(installedInfo.ino, (await lstat(appPath, { bigint: true })).ino);
  assert.equal(stagedInfo.ino, (await lstat(staged, { bigint: true })).ino);
  assert.equal(calls.filter(s => s === 'codesign --verify').length, 2);
  assert.equal(calls.includes('spctl --assess'), false);
  await assert.rejects(lstat(path.dirname(mount())), { code: 'ENOENT' });
  await cleanup();
  await cleanup();
  assert.deepEqual((await readdir(root)).sort(), [path.basename(appPath), path.basename(file)].sort());
  assert.deepEqual(await readFile(file), contents);
});

test('Mac update rejects tampered data and downgrades before mounting anything', async t => {
  const { stage, file, calls } = await fixture(t);
  await assert.rejects(stage({ item: { ...item, version: current } }), { code: 'MAC_UPDATE' });
  await writeFile(file, Buffer.alloc(item.size));
  await assert.rejects(stage(), /digest/);
  assert.ok(!calls.includes('hdiutil attach'));
});

test('Mac update rejects translocated installs and linked roots', { skip: process.platform === 'win32' }, async t => {
  const { stage, root, appPath, file, calls } = await fixture(t);
  const relocated = path.join(root, 'AppTranslocation', 'Test.app');
  await app(relocated);
  await assert.rejects(stage({ appPath: relocated }), { code: 'MAC_UPDATE' });
  const linked = path.join(root, 'Alias.app');
  await symlink(appPath, linked);
  await assert.rejects(stage({ appPath: linked }), { code: 'MAC_UPDATE' });
  const cached = path.join(root, 'alias.dmg');
  await symlink(file, cached);
  await assert.rejects(stage({ file: cached }), /digest/);
  assert.ok(!calls.includes('hdiutil attach'));
});

test('Mac update checks app identity, version, architecture, system and signing team', async t => {
  for (const options of [
    { installed: { CFBundleIdentifier: 'another.product' } },
    { next: { CFBundleIdentifier: 'another.product' } },
    { next: { CFBundleExecutable: 'OtherBinary' } },
    { next: { CFBundleShortVersionString: '1.0.11' } },
    { next: { LSMinimumSystemVersion: '15.0' } },
    { wrongArch: true }, { tampered: true },
    { installedTeam: 'EXAMPLE1' }, { installedTeam: 'EXAMPLE1', nextTeam: 'EXAMPLE2' },
    { installedTeam: 'EXAMPLE1', nextTeam: 'EXAMPLE1', untrusted: true },
  ]) {
    const { stage, root } = await fixture(t, options);
    await assert.rejects(stage(), { code: 'MAC_UPDATE' }, JSON.stringify(options));
    assert.equal((await readdir(root)).length, 2);
  }
  const { stage, calls } = await fixture(t, { installedTeam: 'EXAMPLE1', nextTeam: 'EXAMPLE1' });
  await (await stage()).cleanup();
  assert.ok(calls.includes('spctl --assess'));
});

test('Mac update detaches its private mount after partial attach, insufficient space and copy failure', async t => {
  for (const options of [{ attachFail: true }, { full: true }, { copyFail: true }]) {
    const { stage, root, mount, calls } = await fixture(t, options);
    await assert.rejects(stage(), options.full ? /space/ : { code: 'MAC_UPDATE' });
    assert.equal(calls.at(-1), 'hdiutil detach');
    await assert.rejects(lstat(path.dirname(mount())), { code: 'ENOENT' });
    assert.equal((await readdir(root)).length, 2);
  }
});

test('Mac update never recursively removes a busy mount or a substituted staging folder', async t => {
  const { stage, mount, calls } = await fixture(t, { busy: true });
  await assert.rejects(stage(), { code: 'MAC_UPDATE' });
  t.after(() => rm(path.dirname(mount()), { recursive: true, force: true }));
  assert.equal(calls.filter(s => s === 'hdiutil detach').length, 3);
  assert.deepEqual(await readdir(mount()), ['Z-Library.app']);
  const update = await (await fixture(t)).stage();
  const folder = path.dirname(update.staged);
  await rename(folder, folder + '-old');
  await mkdir(folder);
  await update.cleanup();
  assert.ok((await lstat(folder)).isDirectory());
});
