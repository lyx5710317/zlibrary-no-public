import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { lstat, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const env = process.env;
if (process.platform !== 'win32' || env.GITHUB_ACTIONS !== 'true' || env.RUNNER_ENVIRONMENT !== 'github-hosted'
    || env.RUNNER_OS !== 'Windows' || env.GITHUB_WORKFLOW !== 'Windows install acceptance') {
  throw new Error('Run this installer check on the disposable Windows install acceptance runner.');
}

const { _electron: electron } = await import('playwright-core');
const exec = promisify(execFile);
const appId = 'zlibrary_local_library';
const uninstallKey = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\';
const legacyRoot = path.join(path.resolve(env.LOCALAPPDATA), appId);
const productionProfile = path.join(path.resolve(env.APPDATA), 'Z-Library Local Library');
const tempRoot = await realpath(env.RUNNER_TEMP);
const installRoot = path.join(tempRoot, '阅读工具 ZlibraryNo');

async function exists(file) {
  try {
    await lstat(file);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

async function readBuild(manifest, installer) {
  assert.ok(manifest && installer, 'Supply the baseline manifest and setup, then the candidate manifest and setup.');
  const { version } = JSON.parse(await readFile(manifest, 'utf8'));
  assert.match(version, /^\d+\.\d+\.\d+$/, 'Use desktop release versions of the form major.minor.patch.');
  const setupPath = await realpath(installer);
  assert.equal(path.basename(setupPath), 'Z-Library-Setup.exe');
  assert.ok((await lstat(setupPath)).isFile());
  const legacy = path.basename(path.dirname(path.dirname(setupPath))) === 'squirrel.windows';
  const root = legacy ? legacyRoot : installRoot;
  return { version, setupPath, legacy, root, executable: path.join(root, legacy ? 'app-' + version : 'program', 'Z-Library.exe') };
}

async function registryVersion(legacy = false) {
  try {
    const key = uninstallKey + (legacy ? appId : 'ZlibraryNo.Desktop_is1');
    const { stdout } = await exec('reg.exe', ['query', key, '/v', 'DisplayVersion'], { windowsHide: true, timeout: 10000 });
    const value = stdout.match(/DisplayVersion\s+REG_SZ\s+([^\r\n]+)/)?.[1];
    assert.ok(value, 'Uninstall entry has no DisplayVersion');
    return value.trim();
  } catch (error) {
    if (error.code === 1) return null;
    throw error;
  }
}

async function waitFor(description, predicate, timeout = 30000) {
  const deadline = Date.now() + timeout;
  do {
    const value = await predicate();
    if (value) return value;
    await setTimeout(200);
  } while (Date.now() < deadline);
  throw new Error('Timed out waiting for ' + description);
}

async function install({ version, setupPath, executable, root, legacy }, choosePath = true) {
  console.log('Running Windows Setup for ' + version);
  const args = legacy ? ['--silent'] : ['/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', ...(choosePath ? ['/DIR=' + root] : [])];
  await exec(setupPath, args, { timeout: 180000, windowsHide: true });
  await waitFor('Windows install ' + version, async () => (
    await exists(path.join(root, legacy ? 'Update.exe' : 'unins000.exe')) && await exists(executable) && await registryVersion(legacy) === version
  ));
  if (!legacy) {
    // Verify before first launch, when the app could otherwise repair a missing icon.
    assert.deepEqual(await readFile(path.join(root, 'app.ico')),
      await readFile(path.join(path.dirname(executable), 'resources', 'app-icon.ico')));
  }
  if (version === candidate.version && env.ZLIB_EXPECTED_ASAR) {
    const bytes = await readFile(path.join(path.dirname(executable), 'resources', 'app.asar'));
    assert.equal(createHash('sha256').update(bytes).digest('hex'), env.ZLIB_EXPECTED_ASAR);
  }
}

async function openInstalled(build, profile, operation, { demo = true } = {}) {
  const application = await electron.launch({
    executablePath: build.executable,
    args: [...(demo ? ['--demo'] : []), '--user-data-dir=' + profile, '--disable-background-networking'],
    timeout: 45000,
  });
  try {
    const page = await application.firstWindow({ timeout: 20000 });
    if (demo) await page.locator('#demo-banner:not([hidden])').waitFor({ timeout: 15000 });
    assert.match(page.url(), /^http:\/\/127\.0\.0\.1:\d+\/$/);
    assert.equal(await application.evaluate(({ app }) => app.getVersion()), build.version);
    const health = await api(page.url(), 'health');
    assert.equal(health.demo, demo);
    return await operation(page.url());
  } finally {
    const child = application.process();
    if (child.exitCode === null && child.signalCode === null) {
      const done = once(child, 'exit', { signal: AbortSignal.timeout(15000) });
      try {
        const [, [code]] = await Promise.all([application.close(), done]);
        assert.equal(code, 0, 'The installed desktop application should shut down safely.');
      } finally {
        if (child.exitCode === null && child.signalCode === null) child.kill();
      }
    }
  }
}

async function api(origin, name, body) {
  const options = { signal: AbortSignal.timeout(10000) };
  if (body !== undefined) {
    Object.assign(options, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Local-Client': '1' },
      body: JSON.stringify(body),
    });
  }
  const response = await fetch(new URL('api/' + name, origin), options);
  const result = await response.json();
  assert.ok(response.ok, name + ' returned ' + response.status + ': ' + (result.error || 'unexpected response'));
  return result;
}

const [baselineManifest, baselineSetup, candidateManifest, candidateSetup, verifyConversion] = process.argv.slice(2);
const fresh = baselineManifest === '--fresh-only';
const baseline = fresh ? null : await readBuild(baselineManifest, baselineSetup);
const candidate = await readBuild(candidateManifest, candidateSetup);
if (baseline) assert.ok(baseline.version.localeCompare(candidate.version, 'en', { numeric: true }) < 0, 'The candidate should be newer than the baseline.');
assert.equal(candidate.legacy, false);
assert.equal(await exists(installRoot), false);
assert.equal(await exists(legacyRoot), false);
assert.equal(await registryVersion(true), null);
assert.equal(await registryVersion(), null, 'The runner already has a Windows uninstall entry.');
assert.equal(await exists(productionProfile), false, 'The runner already has a desktop app profile.');

const profile = await mkdtemp(path.join(tempRoot, 'zlibrary-install-smoke-'));
assert.equal(path.dirname(profile), tempRoot, 'The temporary profile must stay inside the runner temp directory.');

async function checkFreshInstall() {
  const occupied = await mkdtemp(path.join(tempRoot, 'zlibrary-occupied-'));
  const marker = path.join(occupied, 'existing.txt');
  await writeFile(marker, 'retain');
  await assert.rejects(exec(candidate.setupPath, ['/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', '/DIR=' + occupied],
    { timeout: 60000, windowsHide: true }), error => error.code === 7);
  assert.deepEqual(await readdir(occupied), ['existing.txt'], 'Refusing an occupied folder must not add any files.');
  assert.equal(await readFile(marker, 'utf8'), 'retain');
  assert.equal(await registryVersion(), null);
  await rm(occupied, { recursive: true });
  await install(candidate);
  await install(candidate, false); // Reinstall must remember the custom path.
  await openInstalled(candidate, profile, async origin => {
    const state = await api(origin, 'state');
    assert.equal(state.version, candidate.version);
    assert.equal((await api(origin, 'mcp')).enabled, false);
    assert.equal((await api(origin, 'jupiter/model')).state, 'available');
  }, { demo: false });
  assert.equal(await exists(productionProfile), false);
  console.log('PASS: a fresh candidate install boots with MCP and the optional model awaiting user action.');
}

async function checkUpgrade() {
  const downloads = path.join(profile, 'preserved-downloads');
  await install(baseline);
  const original = await openInstalled(baseline, profile, async origin => {
    const { settings } = await api(origin, 'state');
    const { settings: stored } = await api(origin, 'settings', {
      ...settings, downloadDirectory: downloads, downloadConcurrency: 3, browserMode: 'visible',
    });
    assert.equal(await realpath(stored.downloadDirectory), await realpath(downloads));
    const { books } = await api(origin, 'search', { query: 'Pride' });
    assert.ok(books.length > 0, 'The installed baseline should return demo search results.');
    assert.equal((await api(origin, 'queue/add', { books: [books[0]] })).added, 1);
    const job = await waitFor('a completed demo download', async () => (
      (await api(origin, 'state')).queue.jobs.find(item => item.status === 'completed')
    ));
    assert.equal(path.basename(job.filename), job.filename);
    assert.match(job.filename, /\.demo\.txt$/);
    const file = path.join(downloads, job.filename);
    return { id: job.id, filename: job.filename, file, contents: await readFile(file) };
  });
  assert.ok(original.contents.length > 0, 'Baseline demo download must include an actual file.');

  const installedIcon = path.join(baseline.root, 'app.ico');
  const staleIcon = Buffer.concat([await readFile(new URL('../desktop/app-icon.ico', import.meta.url)), Buffer.from('stale')]);
  await writeFile(installedIcon, staleIcon);
  await install(candidate, baseline.legacy);
  if (baseline.legacy) {
    // The old application is kept until the user explicitly uninstalls it.
    assert.ok(await exists(baseline.executable));
    await exec(path.join(legacyRoot, 'Update.exe'), ['--uninstall', '--silent'], { timeout: 120000, windowsHide: true });
    await waitFor('legacy uninstall', async () => !await exists(baseline.executable) && await registryVersion(true) === null);
  }
  const bundledIcon = await readFile(path.join(path.dirname(candidate.executable), 'resources', 'app-icon.ico'));
  assert.deepEqual(await readFile(path.join(installRoot, 'app.ico')), bundledIcon, 'Setup must install the bundled icon.');
  await openInstalled(candidate, profile, async origin => {
    const { settings, queue } = await api(origin, 'state');
    assert.equal(await realpath(settings.downloadDirectory), await realpath(downloads));
    assert.equal(settings.downloadConcurrency, 3);
    assert.equal(settings.browserMode, 'visible');
    const job = queue.jobs.find(item => item.id === original.id);
    assert.equal(job?.status, 'completed');
    assert.equal(job.filename, original.filename);
    const response = await fetch(new URL('api/files/' + encodeURIComponent(job.id), origin), { signal: AbortSignal.timeout(10000) });
    assert.equal(response.status, 200);
    assert.ok(Buffer.from(await response.arrayBuffer()).equals(original.contents), 'The original downloaded bytes survive the upgrade.');
  });
  console.log(`PASS: per-user Setup ${baseline.version} → ${candidate.version} preserves demo settings, queue and original downloaded bytes.`);
  async function installedMcp(origin) {
    const { configuration, ready } = await api(origin, 'mcp');
    assert.equal(ready, true);
    const launcher = configuration.mcpServers.zlibrary;
    assert.equal(launcher.command, path.join(await realpath(profile), 'mcp-runtime', 'Z-Library.exe'));
    assert.equal(await exists(path.join(installRoot, 'mcp-runtime')), false);
    assert.equal(await realpath(launcher.command), await realpath(candidate.executable));
    assert.equal((await api(origin, 'mcp/test', {})).ok, true);
    return launcher;
  }
  const launcher = await openInstalled(candidate, profile, async origin => {
    await api(origin, 'mcp/settings', { enabled: true });
    return installedMcp(origin);
  }, { demo: false });
  await openInstalled(candidate, profile, async origin => {
    assert.deepEqual(await installedMcp(origin), launcher);
  }, { demo: false });
  console.log('PASS: the installed MCP launcher uses the fixed path, starts the bridge and survives restart.');
  if (verifyConversion === '--offline-conversion') {
    const smoke = fileURLToPath(new URL('./check-offline-conversion.mjs', import.meta.url));
    const { stdout } = await exec(process.execPath, [smoke, candidate.executable], { timeout: 180_000, windowsHide: true });
    console.log(stdout.trim());
  }

  await exec(path.join(installRoot, 'unins000.exe'), ['/VERYSILENT', '/NORESTART', '/SUPPRESSMSGBOXES'], { timeout: 120000, windowsHide: true });
  await waitFor('removal of installed application and Windows uninstall entry', async () => (
    !await exists(candidate.executable) && !await exists(baseline.executable) && await registryVersion() === null
  ));
  assert.ok((await readFile(original.file)).equals(original.contents), 'Uninstall should retain downloaded books.');
  assert.equal(await exists(path.join(profile, 'demo', 'settings.json')), true);
  assert.equal(await exists(productionProfile), false, 'The smoke must not create the production desktop profile.');
  console.log('PASS: uninstall removes the application and registration and retains demo data.');
}

try {
  if (fresh) await checkFreshInstall();
  else await checkUpgrade();
} finally {
  assert.equal(path.dirname(await realpath(profile)), tempRoot);
  await rm(profile, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
}
