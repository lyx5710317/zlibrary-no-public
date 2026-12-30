import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { installMacUpdate, macRestartArgs, startMacHelper } from '../desktop/mac-update.js';

test('Mac restart preserves explicit profile isolation and drops other launch arguments', () => {
  const flags = new Set(['use-mock-keychain', 'disable-background-networking', 'inspect', 'remote-debugging-port']);
  const app = {
    commandLine: { hasSwitch: flag => flags.has(flag) },
    getPath(name) { assert.equal(name, 'userData'); return '/local/书库 Test'; },
  };
  assert.deepEqual(macRestartArgs(app), []);
  flags.add('user-data-dir');
  assert.deepEqual(macRestartArgs(app), [
    '--user-data-dir=/local/书库 Test', '--use-mock-keychain', '--disable-background-networking',
  ]);
  flags.delete('use-mock-keychain');
  flags.delete('disable-background-networking');
  assert.deepEqual(macRestartArgs(app), ['--user-data-dir=/local/书库 Test']);
});

// Record completion of each asynchronous operation to detect an early commit or exit.
function handoff({ busyAfter, failure } = {}) {
  const steps = [];
  const error = Error(failure);
  async function step(name) {
    await Promise.resolve();
    steps.push(name);
    if (failure === name) throw error;
  }
  const run = () => installMacUpdate({
    appPath: 'Installed.app',
    blocked: () => busyAfter && steps.at(-1) === busyAfter ? 'busy' : undefined,
    shutdown: () => step('shutdown'),
    failed(cause) { assert.equal(cause, error); steps.push('failed'); },
    finish() { steps.push('finish'); },
  }, {
    async prepare() {
      await step('prepare');
      return { staged: 'Next.app', cleanup: () => step('cleanup') };
    },
    async start({ appPath, staged }) {
      assert.equal(appPath, 'Installed.app');
      assert.equal(staged, 'Next.app');
      await step('start');
      return { commit: () => step('commit'), abort() { steps.push('abort'); } };
    },
  });
  return { run, steps, error };
}

test('Mac update waits for service shutdown and helper commit before quitting, leaving cleanup to the helper', async () => {
  const { run, steps } = handoff();
  assert.equal(await run(), '');
  assert.deepEqual(steps, ['prepare', 'start', 'shutdown', 'commit', 'finish']);
});

test('Mac update stops if a download starts while staging or OPDS starts during the helper handshake', async () => {
  const download = handoff({ busyAfter: 'prepare' });
  assert.equal(await download.run(), 'busy');
  assert.deepEqual(download.steps, ['prepare', 'cleanup']);
  const opds = handoff({ busyAfter: 'start' });
  assert.equal(await opds.run(), 'busy');
  assert.deepEqual(opds.steps, ['prepare', 'start', 'abort', 'cleanup']);
});

test('Mac staging or helper startup failure leaves the current service running', async () => {
  const stage = handoff({ failure: 'prepare' });
  await assert.rejects(stage.run(), stage.error);
  assert.deepEqual(stage.steps, ['prepare']);
  const start = handoff({ failure: 'start' });
  await assert.rejects(start.run(), start.error);
  assert.deepEqual(start.steps, ['prepare', 'start', 'cleanup']);
});

test('Mac shutdown or commit failure cancels the helper and cleans staging before exiting for recovery', async () => {
  for (const failure of ['shutdown', 'commit']) {
    const { run, steps } = handoff({ failure });
    await run();
    assert.deepEqual(steps, ['prepare', 'start', 'shutdown', ...(failure === 'commit' ? ['commit'] : []),
      'failed', 'abort', 'cleanup', 'finish']);
  }
});

test('Mac helper must launch and acknowledge readiness before handoff', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'zlib-handoff-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const options = {
    appPath: 'Installed.app', staged: 'Next.app', args: [],
    installedInfo: { dev: 1n, ino: 2n }, stagedInfo: { ino: 3n },
  };
  await assert.rejects(startMacHelper({ ...options, helper: path.join(root, 'missing') }),
    error => error.code === 'MAC_UPDATE' && error.cause?.code === 'ENOENT');
  // A process that writes unrelated output is not an update helper.
  await assert.rejects(startMacHelper({ ...options, helper: process.execPath, appPath: '--version' }),
    { code: 'MAC_UPDATE' });
});

test('Mac launch acknowledges only a renderer showing the exact expected version', { skip: process.platform === 'win32' }, () => {
  // Give the child its own channel on fd 3. Never write to the test runner's descriptors.
  const module = new URL('../desktop/mac-update.js', import.meta.url).href;
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', `
    import { acknowledgeMacUpdate } from ${JSON.stringify(module)};
    const labels = [null, '1.1.280', '1.1.28'];
    const webContents = { async executeJavaScript() {
      if (!labels.length) throw Error('Unexpected extra readiness check');
      return labels.shift();
    } };
    await acknowledgeMacUpdate({ webContents }, '1.1.28');
    if (labels.length) throw Error('Acknowledged before exact version was shown');
  `], { stdio: ['ignore', 'ignore', 'pipe', 'pipe'], encoding: 'utf8', timeout: 10_000 });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
  assert.equal(result.output[3], 'Y');
});
