import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';

const run = promisify(execFile);
const helperSource = fileURLToPath(new URL('../scripts/mac-update.c', import.meta.url));
const handoff = new URL('../desktop/mac-update.js', import.meta.url).href;

// Use a separate short-lived parent to exercise the actual wait-for-exit protocol.
const parent = `
  import { lstat, rename, mkdir } from 'node:fs/promises';
  import { startMacHelper } from ${JSON.stringify(handoff)};
  const [helper, appPath, staged, output, mode] = process.argv.slice(1);
  const installedInfo = await lstat(appPath, { bigint: true });
  const stagedInfo = await lstat(staged, { bigint: true });
  const child = await startMacHelper({helper, appPath, staged, installedInfo, stagedInfo, args: [output]});
  if (mode === 'cancel') child.abort();
  else {
    if (mode === 'changed') {
      await rename(appPath, appPath + '.moved');
      await mkdir(appPath);
    }
    await child.commit();
    if (mode !== 'changed' && (await lstat(appPath, { bigint: true })).ino !== installedInfo.ino)
      throw Error('Replaced before parent had exited');
  }
`;

test('native Mac updater swaps only after exit, rolls back failed launches and respects cancellation', {
  skip: process.platform !== 'darwin', timeout: 60000,
}, async t => {
  const root = await mkdtemp(path.join(await realpath(tmpdir()), 'mac-handoff-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const helper = path.join(root, 'zlibrary-update');
  await run('/usr/bin/xcrun', ['clang', '-Wall', '-Wextra', '-Werror', helperSource, '-o', helper]);
  for (const mode of ['success', 'crash', 'cancel', 'changed']) {
    const folder = await mkdtemp(path.join(root, mode));
    const staging = await mkdtemp(path.join(folder, '.zlibrary-update-'));
    const app = path.join(folder, '本地 书库.app'), staged = path.join(staging, 'Z-Library.app');
    const output = path.join(folder, 'result');
    const binary = location => path.join(location, 'Contents', 'MacOS', 'Z-Library');
    for (const location of [app, staged]) {
      await mkdir(path.dirname(binary(location)), { recursive: true });
      const script = location === app ? 'echo "$ZLIB_MAC_UPDATE" > "$1"'
        : mode === 'crash' ? 'exit 1' : 'echo "$ZLIB_MAC_UPDATE" > "$1"\nprintf Y >&3';
      await writeFile(binary(location), '#!/bin/sh\n' + script + '\n', { mode: 0o700 });
    }
    const old = await lstat(app), next = await lstat(staged);
    await run(process.execPath, ['--input-type=module', '-e', parent, helper, app, staged, output, mode], { timeout: 15000 });
    if (mode === 'cancel' || mode === 'changed') {
      await delay(300);
      assert.equal((await lstat(staged)).ino, next.ino);
      assert.equal((await lstat(mode === 'changed' ? app + '.moved' : app)).ino, old.ino);
      assert.equal(await lstat(output).catch(() => null), null);
      continue;
    }
    // The restored process and the helper's staging cleanup run independently.
    for (let i = 0; i < 100; i++) {
      if (await readFile(output, 'utf8').catch(() => '') && !await lstat(staging).catch(() => null)) break;
      await delay(50);
    }
    await assert.rejects(lstat(staging), { code: 'ENOENT' });
    assert.equal((await lstat(app)).ino, mode === 'crash' ? old.ino : next.ino);
    assert.equal((await readFile(output, 'utf8')).trim(), mode === 'crash' ? 'rollback' : 'launch');
  }
});
