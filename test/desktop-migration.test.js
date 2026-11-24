import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { migrateLegacyData, recoverInterruptedLegacyImport } from '../src/desktop-migration.js';
import { startLibrary } from '../src/server.js';
import { APP_ID } from '../src/startup.js';

async function workspace(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'zlib-migration-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const projectDirectory = path.join(root, 'old');
  const source = path.join(projectDirectory, '.data', 'live');
  const dataDirectory = path.join(root, 'desktop', 'live');
  const oldDownloads = path.join(projectDirectory, 'downloads', 'books');
  const defaultDownloadDirectory = path.join(root, 'new-books');
  await Promise.all([source, dataDirectory, oldDownloads].map(directory => mkdir(directory, { recursive: true })));
  return {
    root, source, oldDownloads,
    args: { projectDirectory, dataDirectory, defaultDownloadDirectory, checkSourceActive: async () => false },
  };
}

const writeJson = (directory, file, value) => writeFile(path.join(directory, file), JSON.stringify(value));
const readJson = async (directory, file) => JSON.parse(await readFile(path.join(directory, file), 'utf8'));
function job(id, fields = {}) {
  return { id, status: 'completed', book: { title: `书 ${id}`, url: `https://library.example/book/${id}` }, ...fields };
}

test('imports metadata while keeping books, browser profiles and logs at their original locations', async t => {
  const { args, source, oldDownloads } = await workspace(t);
  const originalJobs = [
    job('finished', { filename: 'test.epub', sources: [{ id: 'list', title: '书单' }] }),
    job('waiting', { status: 'queued', autoPause: { kind: 'quota', message: '等待额度' } }),
  ];
  const state = { version: 1, autoPause: { kind: 'quota', message: '等待额度' } };
  const booklist = { id: 'list', title: '书单', books: [], pages: 1, running: true };
  await writeJson(source, 'settings.json', { site: 'https://library.example', downloadDirectory: oldDownloads, quotaAutoResume: true });
  await writeJson(source, 'queue.json', originalJobs);
  await writeJson(source, 'queue.json.bak', [originalJobs[0]]);
  await writeJson(source, 'queue.json.state.json', state);
  await writeJson(source, 'queue.json.state.json.bak', state);
  await writeJson(source, 'website-booklist.json', booklist);
  await mkdir(path.join(source, 'browser-chrome-profile'));
  await mkdir(path.join(source, 'logs'));
  await writeFile(path.join(oldDownloads, 'test.epub'), 'original bytes');

  const result = await migrateLegacyData(args);
  assert.equal(result.status, 'imported');
  assert.equal(result.unavailableHistory, 0);
  assert.equal(result.backupDirectory, null);
  assert.equal(result.importedFiles.length, 6);
  const imported = await readJson(args.dataDirectory, 'queue.json');
  assert.equal(imported[0].downloadRoot, oldDownloads);
  assert.equal(imported[0].folder, undefined);
  assert.equal(imported[1].autoPause.manual, true);
  assert.equal((await readJson(args.dataDirectory, 'queue.json.state.json.bak')).autoPause.manual, true);
  assert.equal((await readJson(args.dataDirectory, 'settings.json')).quotaAutoResume, true);
  assert.equal((await readJson(args.dataDirectory, 'website-booklist.json')).running, false);
  assert.deepEqual(await readJson(source, 'queue.json'), originalJobs);
  assert.equal(await readFile(path.join(oldDownloads, 'test.epub'), 'utf8'), 'original bytes');
  assert.deepEqual((await readdir(args.dataDirectory)).sort(), [...result.importedFiles, 'legacy-import.json'].sort());

  const service = await startLibrary({ demo: true, dataDir: args.dataDirectory, defaultDirectory: args.defaultDownloadDirectory, port: 0 });
  try {
    const response = await fetch(`${service.origin}/api/files/finished`);
    assert.equal(response.status, 200);
    assert.equal(await response.text(), 'original bytes');
    assert.deepEqual(await readdir(oldDownloads), ['test.epub']);
  } finally { await service.close(); }
});

test('requires confirmation to replace desktop data, backs up exact originals and ignores duplicate source imports', async t => {
  const { args, source, oldDownloads } = await workspace(t);
  const previousQueue = Buffer.from(JSON.stringify([job('desktop')]) + '\n\n');
  await writeFile(path.join(args.dataDirectory, 'queue.json'), previousQueue);
  await writeJson(args.dataDirectory, 'website-booklist.json', { id: 'desktop-list' });
  await mkdir(path.join(args.dataDirectory, 'browser-chrome-profile'));
  await writeJson(source, 'queue.json', [job('legacy', { downloadRoot: oldDownloads })]);

  await assert.rejects(migrateLegacyData(args), { code: 'MIGRATION_DESTINATION_NOT_EMPTY' });
  assert.deepEqual(await readFile(path.join(args.dataDirectory, 'queue.json')), previousQueue);
  const result = await migrateLegacyData({ ...args, replaceExisting: true });
  assert.deepEqual(await readFile(path.join(result.backupDirectory, 'queue.json')), previousQueue);
  assert.deepEqual(await readJson(result.backupDirectory, 'website-booklist.json'), { id: 'desktop-list' });
  await assert.rejects(readFile(path.join(args.dataDirectory, 'website-booklist.json')), { code: 'ENOENT' });
  assert.ok((await readdir(args.dataDirectory)).includes('browser-chrome-profile'));
  await writeJson(source, 'queue.json', [job('updated-in-old-app')]);
  assert.equal((await migrateLegacyData({ ...args, replaceExisting: true })).status, 'already-imported');
  assert.equal((await readJson(args.dataDirectory, 'queue.json'))[0].id, 'legacy');
});

test('preserves foreign historical paths and rebases waiting transfers to a native download directory', async t => {
  const { args, source } = await workspace(t);
  const foreign = process.platform === 'win32' ? '/Volumes/legacy/books' : 'C:\\LegacyLibrary\\books';
  await writeJson(source, 'settings.json', { site: 'https://library.example', downloadDirectory: foreign });
  await writeJson(source, 'queue.json', [
    job('finished', { filename: 'book.epub' }),
    job('waiting', { status: 'queued', downloadRoot: foreign }),
  ]);
  const result = await migrateLegacyData(args);
  assert.equal(result.unavailableHistory, 1);
  assert.equal(result.downloadDirectoryChanged, true);
  assert.equal((await readJson(args.dataDirectory, 'settings.json')).downloadDirectory, args.defaultDownloadDirectory);
  const [completed, waiting] = await readJson(args.dataDirectory, 'queue.json');
  assert.equal(completed.downloadRoot, foreign);
  assert.equal(completed.foreignDownloadRoot, true);
  assert.equal(waiting.originalDownloadRoot, foreign);
  assert.equal(waiting.downloadRoot, args.defaultDownloadDirectory);
});

test('importing a previously foreign path on its native system makes that file available', async t => {
  const { args, source, oldDownloads } = await workspace(t);
  await writeFile(path.join(oldDownloads, 'saved.epub'), 'saved book');
  await writeJson(source, 'queue.json', [
    job('finished', { filename: 'saved.epub', downloadRoot: oldDownloads, foreignDownloadRoot: true }),
    job('waiting', { status: 'queued', downloadRoot: oldDownloads, foreignDownloadRoot: true }),
  ]);

  const result = await migrateLegacyData(args);
  assert.equal(result.unavailableHistory, 0);
  const jobs = await readJson(args.dataDirectory, 'queue.json');
  assert.ok(jobs.every(item => !item.foreignDownloadRoot && item.downloadRoot === oldDownloads));
});

test('detects an active legacy service on a custom port from its own runtime logs', async t => {
  const { args, source, oldDownloads } = await workspace(t);
  const server = createServer((request, response) => {
    assert.equal(request.url, '/api/health');
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify({ app: APP_ID, demo: false, workspace: args.projectDirectory, directory: oldDownloads }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  await mkdir(path.join(source, 'logs'));
  await writeFile(path.join(source, 'logs', 'runtime.jsonl'), JSON.stringify({ event: 'ready', port: server.address().port }) + '\n');
  await writeJson(source, 'queue.json', []);
  await assert.rejects(migrateLegacyData({ ...args, checkSourceActive: undefined }), { code: 'MIGRATION_SOURCE_RUNNING' });
  assert.deepEqual(await readdir(args.dataDirectory), []);
});

test('restores valid legacy backups and leaves invalid source data unchanged', async t => {
  const { args, source } = await workspace(t);
  await writeFile(path.join(source, 'queue.json'), 'damaged queue');
  await assert.rejects(migrateLegacyData(args), { code: 'MIGRATION_INVALID_DATA' });
  assert.deepEqual(await readdir(args.dataDirectory), []);
  await writeJson(source, 'queue.json.bak', [job('recovered')]);
  const result = await migrateLegacyData(args);
  assert.equal(result.recoveredFromBackup, true);
  assert.equal((await readJson(args.dataDirectory, 'queue.json'))[0].id, 'recovered');
  assert.equal(await readFile(path.join(source, 'queue.json'), 'utf8'), 'damaged queue');
});

test('rejects overlapping directories before writing into the legacy profile', async t => {
  const { args, root, source } = await workspace(t);
  await writeJson(source, 'queue.json', []);
  await assert.rejects(migrateLegacyData({ ...args, dataDirectory: path.join(source, 'overlap') }), { code: 'MIGRATION_SAME_DIRECTORY' });
  const alias = path.join(root, 'legacy-alias');
  await symlink(source, alias, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(migrateLegacyData({ ...args, dataDirectory: path.join(alias, 'overlap') }), { code: 'MIGRATION_SAME_DIRECTORY' });
  assert.deepEqual(await readdir(source), ['queue.json']);
});

test('restores a partially applied import and discards a journal for an already committed import', async t => {
  const { args } = await workspace(t);
  const { dataDirectory } = args;
  const transactionId = randomUUID();
  const backup = path.join(dataDirectory, `legacy-backup-${transactionId}`);
  await mkdir(backup);
  await writeFile(path.join(backup, 'queue.json'), '[{"old":true}]\n');
  await writeJson(dataDirectory, 'queue.json', [{ old: false }]);
  await writeJson(dataDirectory, 'settings.json', { imported: true });
  await writeJson(dataDirectory, 'legacy-import-pending.json', { version: 1, transactionId, originals: ['queue.json'] });
  assert.equal(await recoverInterruptedLegacyImport(dataDirectory), true);
  assert.equal(await readFile(path.join(dataDirectory, 'queue.json'), 'utf8'), '[{"old":true}]\n');
  await assert.rejects(readFile(path.join(dataDirectory, 'settings.json')), { code: 'ENOENT' });
  assert.equal(await recoverInterruptedLegacyImport(dataDirectory), false);

  await writeJson(dataDirectory, 'queue.json', [{ committed: true }]);
  await writeJson(dataDirectory, 'legacy-import.json', { version: 1, transactionId, sources: [] });
  await writeJson(dataDirectory, 'legacy-import-pending.json', { version: 1, transactionId, originals: ['queue.json'] });
  assert.equal(await recoverInterruptedLegacyImport(dataDirectory), true);
  assert.deepEqual(await readJson(dataDirectory, 'queue.json'), [{ committed: true }]);
});
