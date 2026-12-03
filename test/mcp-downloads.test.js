import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { createMcpDownloads } from '../src/mcp-downloads.js';
import { McpToolError } from '../src/mcp-tool-access.js';
import { createLocalLibrary } from '../src/local-library.js';
import { DownloadQueue } from '../src/queue.js';

const site = 'https://books.example.com';
const book = (id, options = {}) => ({
  title: '样书 ' + id, author: '测试作者', format: 'TXT', url: `${site}/book/${id}/source`, ...options,
});

async function complete(operation) {
  for (let tries = 0; tries < 200; tries++) {
    const value = await operation();
    if (value) return value;
    await setTimeout(10);
  }
  assert.fail('MCP download fixture did not finish');
}

async function candidates(service, args = { query: '样书' }) {
  const { search } = service.startSearch(args);
  return complete(() => {
    const found = service.getSearch({ searchId: search.id }).search;
    return found.status === 'completed' && found.candidates;
  });
}

test('Agent download status is paginated and omits private paths, URLs and diagnostics', async () => {
  const libraryId = randomUUID();
  const jobs = Array.from({ length: 23 }, (_, index) => ({
    id: `job-${index}`, status: 'completed', book: book(index), downloadRoot: 'private/root',
    filename: 'private-file.txt', message: 'Trace with private cookie',
  }));
  jobs[21].status = 'failed';
  jobs[21].failureStage = 'starting';
  jobs[22].status = 'running';
  jobs[22].progress = { percent: 25, receivedBytes: 1, totalBytes: 4, diagnostic: 'private-progress' };
  const service = createMcpDownloads({
    queue: { jobs, paused: true, busy: false, autoPause: { kind: 'quota', message: 'private-error' } },
    library: { async idForJob() { return libraryId; } },
  });
  const list = service.listJobs({ query: '测试作者', page: 1 });
  assert.equal(list.total, 23);
  assert.equal(list.pages, 2);
  assert.equal(list.jobs.length, 20);
  assert.equal(list.jobs[0].id, 'job-22');
  assert.deepEqual(list.jobs[0].progress, { percent: 25, receivedBytes: 1, totalBytes: 4 });
  assert.equal(list.jobs[1].errorCode, 'DOWNLOAD_FAILED');
  assert.equal(list.jobs[1].failureStage, 'starting');
  assert.deepEqual(list.queue, { paused: true, busy: false, reason: 'quota' });
  assert.equal(service.listJobs({ status: 'failed' }).total, 1);
  assert.equal(service.listJobs({ page: 8 }).jobs.length, 3);
  assert.doesNotMatch(JSON.stringify(list), /private|books\.example/);
  assert.equal((await service.getJob({ jobId: 'job-0' })).job.libraryId, libraryId);
  await assert.rejects(service.getJob({ jobId: 'not-found' }), { code: 'DOWNLOAD_JOB_NOT_FOUND' });
});

test('Agent search is non-blocking and publishes only current-site expiring candidates', async () => {
  const gate = Promise.withResolvers();
  let lookup, activeSite = site, clock = 1;
  const service = createMcpDownloads({ getSite: () => activeSite, now: () => clock, searchBooks(query, filters) {
    lookup = { query, filters };
    return gate.promise;
  } });
  const request = service.startSearch({ query: ' 样书 ', format: 'TXT', language: 'chinese' });
  assert.equal(request.search.status, 'running');
  const { id } = request.search;
  assert.deepEqual(lookup, { query: '样书', filters: { format: 'TXT', language: 'chinese', yearFrom: '', yearTo: '' } });
  assert.throws(() => service.startSearch({ query: '同时搜索' }), { code: 'SOURCE_SEARCH_BUSY' });
  gate.resolve({ books: [book('valid'), book('valid', { url: `${site}/book/valid/source?private=1` }),
    book('foreign', { url: 'https://other.example/book/1' }), book('wrong-path', { url: `${site}/download/outside` })] });
  const result = await complete(() => {
    const { search } = service.getSearch({ searchId: id });
    return search.status === 'completed' && search;
  });
  assert.equal(result.candidates.length, 1);
  assert.doesNotMatch(JSON.stringify(result), /https|private|\/book\//);
  assert.equal(result.candidates[0].title, '样书 valid');
  const candidateId = result.candidates[0].candidateId;
  activeSite = 'https://next.example.com';
  assert.throws(() => service.getSearch({ searchId: id }), { code: 'SOURCE_SEARCH_NOT_FOUND' });
  await assert.rejects(service.enqueue({ candidateId }), { code: 'SOURCE_CANDIDATE_EXPIRED' });

  activeSite = site;
  const newResult = await candidates(service);
  clock += 15 * 60 * 1000;
  await assert.rejects(service.enqueue({ candidateId: newResult[0].candidateId }), { code: 'SOURCE_CANDIDATE_EXPIRED' });
  service.close();
  assert.throws(() => service.startSearch({ query: '已关闭' }), { code: 'SOURCE_SEARCH_BUSY' });
});

test('Agent search reports a fixed browser action and never exposes browser diagnostics', async () => {
  const siteError = Object.assign(new Error('private URL, token and profile path'), { code: 'LOGIN_REQUIRED' });
  const settingsError = new McpToolError('SOURCE_SEARCH_BUSY', 409);
  for (const [error, expectedCode] of [[siteError, 'SOURCE_LOGIN_REQUIRED'], [settingsError, 'SOURCE_SEARCH_BUSY']]) {
    const service = createMcpDownloads({ getSite: () => site, async searchBooks() { throw error; } });
    const { search: { id } } = service.startSearch({ query: '样书' });
    const failure = await complete(() => {
      const { search } = service.getSearch({ searchId: id });
      return search.status === 'failed' && search;
    });
    assert.equal(failure.errorCode, expectedCode);
    assert.doesNotMatch(JSON.stringify(failure), /token|private|profile|URL/);
    assert.throws(() => service.startSearch({ query: '  ' }), { code: 'INVALID_ARGUMENTS' });
  }
});

test('Agent source search preserves site pagination and reports capped candidate lists', async () => {
  let searchedPage;
  const service = createMcpDownloads({ getSite: () => site, async searchBooks(_query, _filters, page) {
    searchedPage = page;
    return { books: Array.from({ length: 25 }, (_, index) => book(index)), hasNext: true };
  } });
  const { search: initial } = service.startSearch({ query: '样书', page: 2 });
  assert.equal(initial.page, 2);
  const search = await complete(() => {
    const result = service.getSearch({ searchId: initial.id }).search;
    return result.status === 'completed' && result;
  });
  assert.equal(searchedPage, 2);
  assert.equal(search.page, 2);
  assert.equal(search.hasNext, true);
  assert.equal(search.truncated, true);
  assert.equal(search.candidates.length, 20);
});

test('Agent searches follow the site page link for the same query and filters without exposing it', async () => {
  const nextPageUrl = `${site}/s/example?cursor=page-two`;
  const calls = [];
  const service = createMcpDownloads({ getSite: () => site, async searchBooks(query, filters, page, { pageUrl }) {
    calls.push({ query, format: filters.format, page, pageUrl });
    return { books: [book(page)], hasNext: page === 1, ...(page === 1 && { nextPageUrl }) };
  } });
  await candidates(service, { query: '样书', format: 'EPUB' });
  const { search: { id: searchId } } = service.startSearch({ query: '样书', format: 'EPUB', page: 2 });
  const result = await complete(() => {
    const { search } = service.getSearch({ searchId });
    return search.status === 'completed' && search;
  });
  assert.equal(calls[1].pageUrl, nextPageUrl);
  assert.doesNotMatch(JSON.stringify(result), /https|cursor/);
  await candidates(service, { query: '样书', format: 'PDF', page: 2 });
  assert.equal(calls[2].pageUrl, undefined);
});

test('Closing the desktop MCP service aborts an active source search', async () => {
  let activeSignal;
  const service = createMcpDownloads({ getSite: () => site, async searchBooks(_query, _filters, _page, { signal }) {
    activeSignal = signal;
    await setTimeout(60_000, undefined, { signal, ref: false });
    return { books: [] };
  } });
  const { search } = service.startSearch({ query: '样书' });
  assert.equal(activeSignal?.aborted, false);
  service.close();
  assert.equal(activeSignal.aborted, true);
  assert.throws(() => service.getSearch({ searchId: search.id }), { code: 'SOURCE_SEARCH_NOT_FOUND' });
});

test('Agent selection creates one real queue job, resolves library ID and keeps an existing manual pause', async t => {
  const parent = await realpath(os.tmpdir());
  const directory = await mkdtemp(path.join(parent, 'zlib-agent-downloads-'));
  let library, downloads = 0;
  const queue = new DownloadQueue({ file: path.join(directory, 'queue.json'), directory, delayMs: 0,
    provider: { async download(entry, destination) {
      downloads++;
      const filename = `${entry.title}.txt`;
      await writeFile(path.join(destination, filename), 'ZlibraryNo Agent isolation fixture');
      return { filename, bytes: 33 };
    } },
    onPersist: jobs => library?.sync(jobs),
  });
  t.after(async () => {
    await queue.close();
    const resolved = await realpath(directory);
    assert.equal(path.dirname(resolved), parent);
    await rm(resolved, { recursive: true, force: true, maxRetries: 5 });
  });
  await queue.init();
  library = await createLocalLibrary({ dataDir: directory, getJobs: () => queue.jobs, filePath: job => queue.filePath(job) });
  const service = createMcpDownloads({ queue, library, getSite: () => site,
    async searchBooks() { return { books: [book('one'), book('two')] }; },
    enqueueBook: async validated => queue.add([validated], {
      existingFiles: await library.findExisting([validated]), includeJobs: true, preservePause: true,
    }),
  });
  const [first, second] = await candidates(service);
  const [added, repeated] = await Promise.all([service.enqueue(first), service.enqueue(first)]);
  assert.equal(added.job.id, repeated.job.id);
  assert.equal(repeated.reused, true);
  const completed = await complete(async () => {
    const { job } = await service.getJob({ jobId: added.job.id });
    return job.status === 'completed' && job.libraryId && job;
  });
  assert.equal(downloads, 1);
  assert.equal((await library.bookDetails(completed.libraryId)).book.title, first.title);
  assert.equal((await service.enqueue(first)).job.libraryId, completed.libraryId);
  await queue.action('clear-selected', undefined, [completed.id]);
  const restored = await service.enqueue(first);
  assert.notEqual(restored.job.id, completed.id);
  assert.equal(restored.job.libraryId, completed.libraryId);
  assert.equal(restored.reused, true);

  await queue.action('pause');
  const queued = await service.enqueue(second);
  assert.equal(queued.job.status, 'queued');
  assert.equal(queued.queue.reason, 'manual');
  assert.equal(downloads, 1);
  assert.equal(service.listJobs({ status: 'queued' }).jobs[0].id, queued.job.id);
});
