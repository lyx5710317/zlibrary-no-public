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
  const first = path.join(root, 'app-1.1.13');
  const second = path.join(root, 'app-1.1.14');
  mkdirSync(first);
  mkdirSync(second);
  const runtime = windowsMcpRuntime(root, path.join(first, 'Z-Library.exe'));
  assert.equal(realpathSync.native(runtime), first);
  // The installer may remove the previous target before the app starts again.
  renameSync(first, path.join(root, 'removed-version'));
  assert.ok(lstatSync(runtime).isSymbolicLink());
  assert.equal(windowsMcpRuntime(root, path.join(second, 'Z-Library.exe')), runtime);
  assert.equal(realpathSync.native(runtime), second);
  assert.equal(windowsMcpRuntime(root, path.join(second, 'Z-Library.exe')), runtime);
});
