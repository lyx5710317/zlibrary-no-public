import assert from 'node:assert/strict';
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { windowsMcpRuntime } from '../desktop/windows-mcp-launcher.js';

test('Windows MCP launcher keeps its path when the first installed version is removed', { skip: process.platform !== 'win32' }, t => {
  const temp = realpathSync.native(tmpdir());
  const root = mkdtempSync(path.join(temp, 'zlib-mcp-upgrade-'));
  t.after(() => {
    assert.equal(path.dirname(realpathSync.native(root)), temp);
    rmSync(root, { recursive: true, force: true });
  });
  const profile = path.join(root, 'profile');
  const installation = path.join(root, 'installation');
  mkdirSync(profile);
  mkdirSync(installation);
  const first = path.join(installation, 'app-1.1.13');
  const second = path.join(installation, 'app-1.1.14');
  mkdirSync(first);
  mkdirSync(second);
  const executable = path.join(first, 'Z-Library.exe');
  assert.throws(() => windowsMcpRuntime(installation, executable), /outside/);
  assert.throws(() => windowsMcpRuntime(first, executable), /outside/);
  const runtime = windowsMcpRuntime(profile, executable);
  assert.equal(path.dirname(runtime), profile);
  assert.equal(lstatSync(path.join(installation, 'mcp-runtime'), { throwIfNoEntry: false }), undefined);
  assert.equal(realpathSync.native(runtime), first);
  // The installer may remove the previous target before the app starts again.
  renameSync(first, path.join(root, 'removed-version'));
  assert.ok(lstatSync(runtime).isSymbolicLink());
  assert.equal(windowsMcpRuntime(profile, path.join(second, 'Z-Library.exe')), runtime);
  assert.equal(realpathSync.native(runtime), second);
  assert.equal(windowsMcpRuntime(profile, path.join(second, 'Z-Library.exe')), runtime);
});
