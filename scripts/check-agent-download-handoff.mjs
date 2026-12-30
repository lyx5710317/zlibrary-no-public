import assert from 'node:assert/strict';
import { defaultSite } from '../src/site-trust.js';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { _electron as electron } from 'playwright-core';

assert.equal(process.argv.length, 4, 'Supply --source or the packaged Windows executable, plus the CalibreNo source directory.');
const fromSource = process.argv[2] === '--source';
const executablePath = fromSource ? undefined : path.resolve(process.argv[2]);
const launchArgs = fromSource ? [path.resolve(fileURLToPath(new URL('../', import.meta.url)))] : [];
const calibreSource = path.resolve(process.argv[3]);
const temp = await realpath(tmpdir());
const fixture = await mkdtemp(path.join(temp, 'zlib-agent-calibreno-'));
const live = path.join(fixture, 'profile', 'live');
const inbox = path.join(fixture, '待整理');
const downloads = path.join(fixture, 'downloads');
const preferences = path.join(fixture, 'preferences.json');
const configurationEnv = { ...process.env, ZLIB_CALIBRENO_HANDOFF_PREFERENCES_PATH: preferences,
  HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1', NO_PROXY: '127.0.0.1,localhost' };
delete configurationEnv.ZLIB_CALIBRENO_HANDOFF_DIR;
// Exercise the real registry check. Browser traffic is intercepted below.
const fixtureOrigin = defaultSite;
const content = 'Fixture only. Traditional edition page one.\n測試正文。\n';
const title = '海窗觀測筆記';
let app, page, bridge;

async function launch() {
  app = await electron.launch({ executablePath, env: configurationEnv, timeout: 25_000, args: [
    ...launchArgs, `--user-data-dir=${path.dirname(live)}`, '--disable-background-networking', '--proxy-server=http://127.0.0.1:1',
  ] });
  page = await app.firstWindow({ timeout: 25_000 });
}

async function installBrowserFixture() {
  await app.evaluate(({ app }, { fixtureOrigin, title, content }) => {
    const requireFromPackage = process.getBuiltinModule('node:module').createRequire(app.getAppPath() + '/package.json');
    const { LibraryProvider } = requireFromPackage('./src/provider.js');
    const original = LibraryProvider.prototype.browser;
    const intercepted = new WeakSet();
    LibraryProvider.prototype.browser = async function (...args) {
      this.headless = true;
      // The queue now saves files in the application. Keep this synthetic
      // edition offline on that transport too, independent of browser routes.
      this.downloadFetch = async address => {
        if (address !== fixtureOrigin + '/dl/2/traditional') throw Error('Unexpected fixture download');
        return new Response(content, { headers: {
          'content-type': 'text/plain; charset=utf-8', 'content-disposition': 'attachment; filename="fixture.txt"',
        } });
      };
      const context = await original.apply(this, args);
      if (!intercepted.has(context)) {
        await context.route('**/*', route => {
          const url = new URL(route.request().url());
          if (url.origin !== fixtureOrigin) return route.abort();
          const page = outcome => route.fulfill({ contentType: 'text/html; charset=utf-8', body: outcome });
          if (url.pathname.startsWith('/s/')) return page(`<div id="searchResultBox">
            <div class="book-item"><z-bookcard href="/book/1/english" title="${title}" author="Fixture Author" year="2021" language="english" extension="EPUB" filesize="2 MB"></z-bookcard></div>
            <div class="book-item"><z-bookcard href="/book/2/traditional" title="${title}" author="Fixture Author" year="2026" language="chinese" extension="TXT" filesize="64 KB"></z-bookcard></div>
          </div>`);
          if (url.pathname === '/book/2/traditional') return page('<a class="btn dlButton addDownloadedBook" href="/dl/2/traditional">TXT, 64 KB</a>');
          return route.abort();
        });
        intercepted.add(context);
      }
      return context;
    };
  }, { fixtureOrigin, title, content });
}

async function request(route, data) {
  const url = new URL(route, page.url()).href;
  const response = data === undefined ? await page.request.get(url) : await page.request.post(url, {
    data, headers: { 'x-local-client': '1' },
  });
  const body = await response.json();
  assert.ok(response.ok(), JSON.stringify(body));
  return body;
}

async function connect(config) {
  bridge = spawn(config.command, config.args, {
    env: { ...configurationEnv, ...config.env }, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
  });
  const child = bridge;
  const replies = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let sequence = 0;
  function write(method, params, id) {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params, id }) + '\n');
  }
  async function rpc(method, params) {
    const id = ++sequence;
    write(method, params, id);
    const timeout = new AbortController();
    try {
      const entry = await Promise.race([replies.next(), delay(14_000, null, { signal: timeout.signal })]);
      assert.ok(entry && !entry.done, `MCP did not respond to ${method}`);
      const reply = JSON.parse(entry.value);
      assert.equal(reply.id, id);
      assert.ok(!reply.error, JSON.stringify(reply.error));
      return reply.result;
    } finally { timeout.abort(); }
  }
  await rpc('initialize', { protocolVersion: '2025-11-25', clientInfo: { name: 'ZlibraryNo cross-application acceptance', version: '1' } });
  write('notifications/initialized', {});
  return {
    async names() { return (await rpc('tools/list', {})).tools.map(tool => tool.name); },
    async call(name, args = {}) {
      const result = await rpc('tools/call', { name, arguments: args });
      assert.ok(!result.isError && result.structuredContent, `${name}: ${JSON.stringify(result)}`);
      return result.structuredContent;
    },
  };
}

async function until(check, message) {
  const end = Date.now() + 28_000;
  do {
    const value = await check();
    if (value) return value;
    await delay(200);
  } while (Date.now() < end);
  assert.fail(message);
}

const receiverTest = `package app

import (
  "os"
  "path/filepath"
  "testing"

  "dalibre/internal/calibre"
  "dalibre/internal/localhandoff"
)

func TestZlibraryAgentHandoffAcceptance(t *testing.T) {
  inbox, err := localhandoff.DefaultRoot()
  if err != nil || inbox != os.Getenv("ZLIB_AGENT_FIXTURE_INBOX") {
    t.Fatalf("fixture inbox: %q %v", inbox, err)
  }
  data := t.TempDir()
  library := filepath.Join(data, "书库")
  created, err := calibre.Create(library)
  if err != nil { t.Fatal(err) }
  created.Close()
  a := New(filepath.Join(data, "settings.json"))
  a.run = func(fn func()) { fn() }
  a.openLibrary(library)
  if a.lib == nil { t.Fatal("fixture library failed to open") }
  t.Cleanup(func() { a.batchStore.Close(); a.lib.Close() })
  a.receiveZlibraryInbox(inbox)
  a.receiveZlibraryInbox(inbox)
  books, err := a.lib.Books()
  if err != nil || len(books) != 1 { t.Fatalf("expected one imported book: %v %v", books, err) }
}
`;

try {
  await mkdir(live, { recursive: true });
  await mkdir(inbox);
  await writeFile(preferences, JSON.stringify({ version: 1, directory: inbox }));
  await writeFile(path.join(live, 'settings.json'), JSON.stringify({ site: fixtureOrigin, browser: 'chrome', downloadDirectory: downloads }));
  await launch();
  await installBrowserFixture();
  const baseline = await request('/api/mcp/settings', { enabled: true });
  let client = await connect(baseline.configuration.mcpServers.zlibrary);
  const names = await client.names();
  for (const read of ['list_download_jobs', 'get_download_job', 'list_calibreno_handoffs', 'get_calibreno_handoff']) assert.ok(names.includes(read), read);
  for (const write of ['search_source_books', 'enqueue_download', 'send_to_calibreno']) assert.ok(!names.includes(write), write);
  assert.deepEqual((await client.call('list_download_jobs')).jobs, []);
  assert.deepEqual((await client.call('list_calibreno_handoffs')).items, []);
  const permissions = Object.fromEntries(Object.keys(baseline.permissions).map(key => [key, true]));
  await request('/api/mcp/settings', { enabled: true, permissions });

  const { search: discovery } = await client.call('search_source_books', { query: title });
  assert.equal(discovery.status, 'running');
  const chosen = await until(async () => {
    const { search } = await client.call('get_source_search', { searchId: discovery.id });
    if (search.status === 'running') return;
    assert.equal(search.status, 'completed', JSON.stringify(search));
    assert.equal(search.candidates.length, 2);
    assert.ok(!JSON.stringify(search).includes(fixtureOrigin));
    return search.candidates.find(({ year, format }) => String(year) === '2026' && format === 'TXT');
  }, 'The requested synthetic edition did not appear');
  assert.equal(chosen.title, title);
  const { job: download } = await client.call('enqueue_download', { candidateId: chosen.candidateId });
  assert.equal((await client.call('enqueue_download', { candidateId: chosen.candidateId })).job.id, download.id);
  const downloaded = await until(async () => {
    const { job } = await client.call('get_download_job', { jobId: download.id });
    assert.ok(!['failed', 'cancelled'].includes(job.status), JSON.stringify(job));
    if (job.status === 'completed' && job.libraryId) return job;
  }, 'Download did not finish and enter the local library');
  assert.equal(downloaded.format, 'TXT');
  assert.ok((await client.call('list_download_jobs', { query: title })).jobs.some(job => job.id === download.id));
  assert.ok(!JSON.stringify(downloaded).includes(downloads));

  const { attempt } = await client.call('send_to_calibreno', { jobId: download.id });
  assert.equal(attempt.state, 'sending');
  const pending = await until(async () => {
    const result = await client.call('get_calibreno_handoff', { attemptId: attempt.id });
    if (result.attempt.state === 'sending') return;
    assert.equal(result.attempt.state, 'published', JSON.stringify(result));
    return result.item;
  }, 'The CalibreNo packet was not published');
  assert.equal(pending.state, 'waiting');
  assert.equal(pending.libraryId, downloaded.libraryId);
  assert.ok(!JSON.stringify(pending).includes(inbox));
  const packet = path.join(inbox, pending.id);
  const manifest = JSON.parse(await readFile(path.join(packet, 'manifest.json'), 'utf8'));
  const files = await readdir(downloads);
  assert.ok(files.includes(manifest.filename));
  assert.equal(manifest.filename, pending.filename);
  assert.equal(await readFile(path.join(packet, manifest.filename), 'utf8'), content);
  assert.equal(await readFile(path.join(downloads, manifest.filename), 'utf8'), content);
  assert.equal(manifest.sha256, createHash('sha256').update(content).digest('hex'));

  // Run the production CalibreNo importer in a separate Go test process and library.
  const goTest = path.join(fixture, 'agent_handoff_acceptance_test.go');
  const overlay = path.join(fixture, 'overlay.json');
  await writeFile(goTest, receiverTest);
  await writeFile(overlay, JSON.stringify({ Replace: { [path.join(calibreSource, 'internal', 'app', path.basename(goTest))]: goTest } }));
  const receiver = await promisify(execFile)('go', ['test', '-overlay', overlay, './internal/app', '-run', '^TestZlibraryAgentHandoffAcceptance$', '-count=1', '-v'], {
    cwd: calibreSource, env: { ...configurationEnv, ZLIB_AGENT_FIXTURE_INBOX: inbox }, timeout: 200_000, windowsHide: true,
  });
  assert.ok(receiver.stdout.includes('--- PASS: TestZlibraryAgentHandoffAcceptance'));
  const { item: received } = await client.call('get_calibreno_handoff', { handoffId: pending.id });
  assert.equal(received.state, 'added');
  assert.ok(received.targetLibraryId && Number.isSafeInteger(received.targetBookId));
  const { attempt: repeat } = await client.call('send_to_calibreno', { libraryId: downloaded.libraryId });
  await until(async () => {
    const result = await client.call('get_calibreno_handoff', { attemptId: repeat.id });
    if (result.attempt.state === 'sending') return;
    assert.equal(result.attempt.state, 'published', JSON.stringify(result));
    assert.equal(result.item.id, pending.id);
    return result;
  }, 'The repeated send did not settle');

  bridge.kill();
  bridge = undefined;
  await app.close();
  app = undefined;
  await launch();
  const liveMcp = await request('/api/mcp');
  client = await connect(liveMcp.configuration.mcpServers.zlibrary);
  assert.deepEqual((await client.call('get_calibreno_handoff', { handoffId: pending.id })).item, received);
  assert.equal((await client.call('get_download_job', { jobId: download.id })).job.libraryId, downloaded.libraryId);
  assert.deepEqual((await client.call('list_calibreno_handoffs', { libraryId: downloaded.libraryId })).items, [received]);
  console.log(`PASS ${fromSource ? 'source' : 'packaged'} Agent search, exact edition, download status, CalibreNo import and receipt recovery. Synthetic browser fixture.`);
} finally {
  bridge?.kill();
  await app?.close();
  const checked = await realpath(fixture);
  assert.equal(path.dirname(checked), temp);
  assert.ok(path.basename(checked).startsWith('zlib-agent-calibreno-'));
  await rm(checked, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
}
