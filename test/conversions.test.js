import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { bookFormats, bookRoute, conversionTargets } from '../src/conversion-routes.js';
import { createConversions } from '../src/conversions.js';
import { writeEpub } from '../src/convert-ebook.js';
import { createLocalLibrary } from '../src/local-library.js';
import { callMcpTool } from '../src/mcp-tools.js';
import { parsePdfPages } from '../src/convert-pdf.js';
import { exportChapterPath } from '../src/export-chapter-paths.js';
import { exportLocations } from '../src/export-destination.js';

async function fixture(t, convert) {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'zlib-conversion-'));
  const libraryId = randomUUID();
  const original = Buffer.from('第一章\n\n转换前保留的正文。');
  const source = { title: '测试书籍', format: 'EPUB', author: '示例作者', file: path.join(dataDir, '只读来源.epub'), bytes: original.length, mtime: 1, ctime: 1 };
  await writeFile(source.file, original);
  const published = new Map();
  const library = {
    conversionSource: async id => id === libraryId ? { ...source } : null,
    derivedIdForJob: async jobId => published.get(jobId)?.id,
    async addDerived({ sourceId, jobId, file, format }) {
      assert.equal(sourceId, libraryId);
      assert.equal(format, 'TXT');
      assert.equal(await readFile(file, 'utf8'), '转换结果');
      assert.notEqual(file, source.file);
      const id = randomUUID();
      published.set(jobId, { id, file });
      return id;
    },
  };
  const options = { dataDir, library, convert };
  const services = [];
  const open = overrides => {
    const service = createConversions({ ...options, ...overrides });
    services.push(service);
    return service;
  };
  t.after(async () => {
    for (const service of services) await service.close();
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  return { open, dataDir, libraryId, source, original, published };
}

async function waitFor(service, id, status) {
  const until = Date.now() + 3000;
  let job;
  do {
    job = (await service.snapshot()).jobs.find(item => item.id === id);
    if (job?.status === status) return job;
    await setTimeout(15);
  } while (Date.now() < until);
  assert.fail(`Expected ${status}, got ${job?.status}: ${job?.error || ''}`);
}

test('six formats have ten direct and twenty bridged routes, with independent read and write gates', () => {
  const routes = bookFormats.flatMap(from => bookFormats.map(to => bookRoute(from, to))).filter(Boolean);
  assert.equal(routes.filter(route => route.length === 2).length, 10);
  assert.equal(routes.filter(route => route.length === 3 && route[1] === 'EPUB').length, 20);
  assert.equal(bookRoute('DOCX', 'EPUB'), null);
  assert.deepEqual(conversionTargets({ available: false }), {});
  const targets = conversionTargets({ pdfAvailable: true, epubAzw3Available: true });
  assert.equal(targets.MOBI, undefined);
  assert.ok(targets.PDF.includes('MOBI'));
  assert.equal(targets.TXT.includes('PDF'), false);
  assert.ok(targets.EPUB.includes('EPUB'));
});

test('a failed second step leaves no bridge, original edits or library version', async t => {
  const { open, dataDir, libraryId, published, source, original } = await fixture(t);
  source.format = 'TXT';
  const file = path.join(dataDir, '原件.txt');
  await rename(source.file, file);
  source.file = file;
  let reached = false;
  const service = open({ epubPdfRenderer: async ({ input }) => {
    assert.equal(path.basename(input), 'bridge.epub');
    assert.equal((await readFile(input)).subarray(0, 2).toString(), 'PK');
    reached = true;
    throw new Error('排版失败');
  } });
  const { job } = await service.start({ libraryId, requestId: randomUUID(), format: 'PDF' });
  await waitFor(service, job.id, 'failed');
  assert.equal(reached, true);
  assert.equal(published.size, 0);
  assert.deepEqual(await readFile(source.file), original);
  assert.deepEqual(await readdir(path.join(dataDir, 'converted-books')), []);
});

test('format capability discovery is independent of the conversion journal', async t => {
  const { open, dataDir } = await fixture(t);
  await writeFile(path.join(dataDir, 'conversions.json'), 'incomplete');
  const service = open();

  const { conversion } = await callMcpTool({ name: 'get_app_capabilities' }, { conversions: service });
  assert.deepEqual(conversion.formats.TXT, ['EPUB', 'FB2']);
  await assert.rejects(service.snapshot(), /转换任务记录无法读取/u);
});

test('conversion requests are idempotent and finished jobs reference the derived book after restart', async t => {
  let invoked = 0;
  let libraryUpdates = 0;
  const { open, dataDir, libraryId, source, original, published } = await fixture(t, async ({ input, output }) => {
    invoked++;
    assert.equal(input, source.file);
    await writeFile(output, '转换结果');
  });
  const service = open({ onLibraryChange: () => libraryUpdates++ });
  const request = { libraryId, format: 'TXT', requestId: randomUUID() };
  const [{ job: first }, { job: second }] = await Promise.all([service.start(request), service.start(request)]);
  assert.equal(first.id, second.id);
  await assert.rejects(service.start({ ...request, format: 'EPUB' }), /已用于其他书籍或格式/);
  const completed = await waitFor(service, first.id, 'completed');
  assert.equal(completed.resultLibraryId, published.get(first.id).id);
  assert.equal(invoked, 1);
  assert.equal(libraryUpdates, 1);
  assert.deepEqual(await readFile(source.file), original);
  assert.ok(!JSON.stringify(await service.snapshot()).includes(dataDir));
  await service.close();
  assert.equal((await open().start(request)).job.resultLibraryId, completed.resultLibraryId);
});

test('cancelling a running job aborts conversion and removes its staged file before another job starts', async t => {
  const begun = Promise.withResolvers();
  const ended = Promise.withResolvers();
  let count = 0;
  const { open, libraryId, dataDir, published } = await fixture(t, async ({ output, signal }) => {
    count++;
    await writeFile(output, '转换结果');
    if (count === 1) {
      begun.resolve();
      await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
      ended.resolve();
      signal.throwIfAborted();
    }
  });
  const service = open();
  const { job: first } = await service.start({ libraryId, format: 'TXT', requestId: randomUUID() });
  await begun.promise;
  assert.ok(service.usesBooks(new Set([libraryId])));
  assert.equal(service.usesBooks(new Set([randomUUID()])), false);
  const { job: second } = await service.start({ libraryId, format: 'TXT', requestId: randomUUID() });
  assert.equal((await service.cancel({ id: first.id })).job.status, 'cancelled');
  await ended.promise;
  await waitFor(service, second.id, 'completed');
  assert.equal(service.usesBooks(new Set([libraryId])), false);
  assert.equal(published.has(first.id), false);
  assert.deepEqual(await readdir(path.join(dataDir, 'converted-books')), [second.id]);
});

test('a temporarily blocked conversion journal does not strand jobs already in the queue', async t => {
  const begun = Promise.withResolvers();
  const finish = Promise.withResolvers();
  let calls = 0;
  const { open, libraryId, dataDir } = await fixture(t, async ({ output }) => {
    if (++calls === 1) {
      begun.resolve();
      await finish.promise;
    }
    await writeFile(output, '转换结果');
  });
  const saveErrors = [];
  const service = open({ onError: error => saveErrors.push(error) });
  const start = () => service.start({ libraryId, format: 'TXT', requestId: randomUUID() });
  const first = await start();
  await begun.promise;
  const second = await start();
  const journal = path.join(dataDir, 'conversions.json');
  const backup = journal + '.saved';
  await rename(journal, backup);
  await mkdir(journal);
  finish.resolve();
  try {
    await waitFor(service, first.job.id, 'completed');
    await waitFor(service, second.job.id, 'completed');
    assert.equal(calls, 2);
    assert.ok(saveErrors.length >= 2);
  } finally {
    await rmdir(journal);
    await rename(backup, journal);
  }
  await service.close();
  assert.deepEqual(JSON.parse(await readFile(journal, 'utf8')).jobs.map(job => job.status), ['completed', 'completed']);
});

test('restart reconciles indexed output and cleans interrupted staging files', async t => {
  const { open, dataDir, libraryId, published } = await fixture(t);
  const committed = randomUUID();
  const incomplete = randomUUID();
  const resultLibraryId = randomUUID();
  published.set(committed, { id: resultLibraryId });
  const stageDir = path.join(dataDir, 'converted-books', incomplete);
  await mkdir(stageDir, { recursive: true });
  await writeFile(path.join(stageDir, 'pending.txt'), '未完成的文件');
  const jobs = [committed, incomplete].map(id => ({
    id, requestId: randomUUID(), sourceLibraryId: libraryId, sourceTitle: '测试书籍',
    sourceFormat: 'EPUB', format: 'TXT', status: 'running', fingerprint: '0'.repeat(64), createdAt: '2026-11-24', updatedAt: '2026-11-24',
  }));
  const record = path.join(dataDir, 'conversions.json');
  await writeFile(record, JSON.stringify({ version: 1, jobs }));
  const snapshot = await open().snapshot();
  assert.equal(snapshot.jobs.find(job => job.id === committed).resultLibraryId, resultLibraryId);
  assert.equal(snapshot.jobs.find(job => job.id === incomplete).status, 'interrupted');
  assert.deepEqual(await readdir(path.join(dataDir, 'converted-books')), []);
  assert.deepEqual(JSON.parse(await readFile(record, 'utf8')).jobs.map(job => job.status), ['completed', 'interrupted']);
});

test('TXT and EPUB are available without an external worker and missing PDF OCR does not enqueue work', async t => {
  const { open, libraryId, source } = await fixture(t);
  source.format = 'PDF';
  const request = { libraryId, format: 'EPUB', requestId: randomUUID() };
  const service = open();
  await assert.rejects(service.start(request), /缺少内置 PDF 识别组件/);
  const pdfAi = { available: false, source: 'rules', sources: {
    rules: { available: false, location: 'local' },
    api: { available: false, model: '', location: 'remote' },
    model: { available: false, enabled: false, model: '', location: 'local', state: 'unavailable' },
  } };
  assert.deepEqual(await service.snapshot(), { available: true, pdfAvailable: false, epubPdfAvailable: false,
    kindleAvailable: false, epubAzw3Available: false, exportAvailable: false, pdfAi, jobs: [] });
  const demo = open({ demo: true });
  await assert.rejects(demo.start(request), /演示书籍无法转换/);
  assert.deepEqual(await demo.snapshot(), { available: false, pdfAvailable: false, epubPdfAvailable: false,
    kindleAvailable: false, epubAzw3Available: false, exportAvailable: false, pdfAi, jobs: [] });
});

test('EPUB print jobs require the desktop renderer, keep their library result after restart and exclude local files from MCP', async t => {
  const { open, dataDir } = await fixture(t);
  const file = path.join(dataDir, '本地样书.epub');
  await writeEpub(file, [{ text: '离线分页样书。' }]);
  const canonicalFile = await realpath(file);
  const original = await readFile(file);
  const library = await createLocalLibrary({ dataDir, getJobs: () => [] });
  const libraryId = await library.addDerived({ sourceTitle: '本地样书', jobId: randomUUID(), file, format: 'EPUB' });
  const request = { libraryId, format: 'PDF', requestId: randomUUID() };
  const standalone = open({ library });
  await assert.rejects(standalone.start(request), /桌面版/);
  await standalone.close();
  const service = open({ library, epubPdfRenderer: async ({ input, output, signal }) => {
    assert.equal(input, canonicalFile);
    signal.throwIfAborted();
    await writeFile(output, '%PDF-1.7');
  } });
  assert.equal((await service.snapshot()).epubPdfAvailable, true);
  const capabilities = await callMcpTool({ name: 'get_app_capabilities' }, { conversions: service });
  assert.ok(capabilities.conversion.formats.EPUB.includes('PDF'));
  await assert.rejects(service.start({ ...request, outputLayout: 'horizontal' }), /不支持/);
  const { job } = await callMcpTool({ name: 'submit_conversion', arguments: request }, { conversions: service });
  await waitFor(service, job.id, 'completed');
  const { selectionId } = await service.selectLocalFile(file);
  const local = await service.start({ selectionId, format: 'PDF', requestId: randomUUID() });
  await waitFor(service, local.job.id, 'completed');
  assert.deepEqual(await readFile(file), original);
  await service.close();
  const reopened = open({ library });
  for (const id of [job.id, local.job.id]) {
    const result = await library.conversionSource((await reopened.job(id)).resultLibraryId);
    assert.equal(result.format, 'PDF');
    assert.equal(await readFile(result.file, 'utf8'), '%PDF-1.7');
  }
  const mcp = { conversions: reopened };
  const history = await callMcpTool({ name: 'list_conversion_jobs' }, mcp);
  assert.deepEqual(history.jobs.map(item => item.id), [job.id]);
  const queried = await callMcpTool({ name: 'get_conversion_job', arguments: { id: job.id } }, mcp);
  assert.equal(queried.job.result.format, 'PDF');
  await assert.rejects(callMcpTool({ name: 'get_conversion_job', arguments: { id: local.job.id } }, mcp), /找不到书库转换任务/);
});

test('AZW3 output is independent from the Kindle reader and preserves job history across restart', async t => {
  const { open, dataDir } = await fixture(t);
  const file = path.join(dataDir, '書店.epub');
  const kindleWriterPath = path.join(dataDir, 'writer.exe');
  await writeFile(kindleWriterPath, 'test worker', { mode: 0o755 });
  await writeEpub(file, [{ text: '繁體中文與日本語。' }]);
  const canonicalFile = await realpath(file);
  const original = await readFile(file);
  const library = await createLocalLibrary({ dataDir, getJobs: () => [] });
  const libraryId = await library.addDerived({ sourceTitle: '書店', jobId: randomUUID(), file, format: 'EPUB' });
  const azw3 = Buffer.alloc(68);
  azw3.write('BOOKMOBI', 60, 'ascii');
  const cancelling = Promise.withResolvers();
  let attempts = 0;
  const service = open({ library, kindleWriterPath, convertAzw3: async ({ input, output, workerPath, signal }) => {
    assert.equal(input, canonicalFile);
    assert.equal(workerPath, kindleWriterPath);
    signal.throwIfAborted();
    attempts++;
    await writeFile(output, azw3);
    if (attempts === 3) {
      cancelling.resolve(output);
      await setTimeout(3000, null, { signal });
    }
    return { hasWarnings: attempts === 1 };
  } });
  const snapshot = await service.snapshot();
  assert.equal(snapshot.epubAzw3Available, true);
  assert.equal(snapshot.kindleAvailable, false);
  const mcp = { conversions: service };
  const { conversion } = await callMcpTool({ name: 'get_app_capabilities' }, mcp);
  assert.deepEqual(conversion.formats.EPUB, ['TXT', 'EPUB', 'AZW3', 'MOBI', 'FB2']);
  assert.equal(conversion.formats.AZW3, undefined);
  const request = { libraryId, format: 'AZW3', requestId: randomUUID() };
  await assert.rejects(service.start({ ...request, outputLayout: 'horizontal' }), /不支持/);
  const submitted = { name: 'submit_conversion', arguments: request };
  const { job } = await callMcpTool(submitted, mcp);
  const completed = await waitFor(service, job.id, 'completed');
  assert.match(completed.warning, /排版、链接或媒体/);
  const { selectionId } = await service.selectLocalFile(file);
  const local = await service.start({ selectionId, format: 'AZW3', requestId: randomUUID() });
  assert.equal((await waitFor(service, local.job.id, 'completed')).warning, undefined);
  const running = await callMcpTool({ name: 'submit_conversion', arguments: { ...request, requestId: randomUUID() } }, mcp);
  const staged = await cancelling.promise;
  await callMcpTool({ name: 'cancel_conversion', arguments: { id: running.job.id } }, mcp);
  const cancelled = await waitFor(service, running.job.id, 'cancelled');
  assert.equal(cancelled.resultLibraryId, undefined);
  await service.close();
  await assert.rejects(readFile(staged), { code: 'ENOENT' });
  await rm(kindleWriterPath);
  const queuePath = path.join(dataDir, 'conversions.json');
  const stored = JSON.parse(await readFile(queuePath, 'utf8'));
  const published = stored.jobs.find(item => item.id === completed.id);
  // Simulate a shutdown after the library update and before the final queue write.
  published.status = 'running';
  delete published.resultLibraryId;
  await writeFile(queuePath, JSON.stringify(stored));
  const reopened = open({ library });
  assert.equal((await reopened.snapshot()).epubAzw3Available, false);
  assert.equal((await reopened.start(request)).job.id, completed.id, 'Retry with the same request ID returns the existing result');
  assert.equal(attempts, 3);
  for (const id of [completed.id, local.job.id]) {
    const result = await library.conversionSource((await reopened.job(id)).resultLibraryId);
    assert.equal(result.format, 'AZW3');
    assert.deepEqual(await readFile(result.file), azw3);
  }
  const history = await callMcpTool({ name: 'list_conversion_jobs', arguments: { status: 'completed' } }, { conversions: reopened });
  assert.deepEqual(history.jobs.map(item => item.id), [completed.id]);
  assert.equal(history.jobs[0].result.format, 'AZW3');
  const queried = await callMcpTool({ name: 'get_conversion_job', arguments: { id: completed.id } }, { conversions: reopened });
  assert.equal(queried.job.result.libraryId, completed.resultLibraryId);
  assert.equal(queried.job.warning, completed.warning);
  await assert.rejects(callMcpTool({ name: 'get_conversion_job', arguments: { id: local.job.id } }, { conversions: reopened }),
    /找不到书库转换任务/);
  await assert.rejects(reopened.start({ libraryId: completed.resultLibraryId, format: 'AZW3', requestId: randomUUID() }), /不支持/);
  assert.deepEqual(await readFile(file), original);
});

test('Kindle books can be selected locally but queuing requires the bundled worker and desktop scope', async t => {
  const { open, dataDir, libraryId, source } = await fixture(t);
  const service = open();
  const header = Buffer.alloc(68);
  header.write('BOOKMOBI', 60, 'ascii');
  for (const format of ['MOBI', 'AZW3']) {
    const book = path.join(dataDir, `離線样书.${format.toLowerCase()}`);
    await writeFile(book, header);
    const selected = await service.selectLocalFile(book);
    assert.equal(selected.format, format);
    assert.equal(selected.title, '離線样书');
    await assert.rejects(service.start({ selectionId: selected.selectionId, format: 'EPUB', requestId: randomUUID() }),
      /缺少内置 MOBI／AZW3 转换组件/);
    source.format = format;
    const request = { libraryId, format: 'EPUB', requestId: randomUUID() };
    await assert.rejects(service.start(request), /缺少内置 MOBI／AZW3 转换组件/);
  }
  const invalid = path.join(dataDir, 'broken.mobi');
  await writeFile(invalid, 'invalid');
  await assert.rejects(service.selectLocalFile(invalid), /无法读取所选文件/);
  assert.deepEqual((await service.snapshot()).jobs, []);
});

test('one native TXT export publishes paired files out of the library and remains openable after restart', async t => {
  const { open, dataDir } = await fixture(t);
  const source = path.join(dataDir, '混排 古籍.txt');
  const original = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('繁體正文と日本語。\r\n\r\n第二段。', 'utf16le')]);
  const destination = path.join(dataDir, '我的知识库');
  await mkdir(destination);
  await writeFile(source, original);
  const service = open({ allowExports: true });
  const picked = await service.selectLocalFile(source);
  const request = { selectionId: picked.selectionId, format: 'EXPORT', requestId: randomUUID(), exportFormats: ['markdown', 'jsonl'] };
  await assert.rejects(service.start({ ...request, destinationId: randomUUID(), directory: destination }), /重新选择导出目录/);
  const selected = await service.selectExportDirectory(destination);
  assert.deepEqual(Object.keys(selected).sort(), ['label', 'selectionId']);
  const input = { ...request, destinationId: selected.selectionId };
  const { job } = await service.start(input);
  assert.equal((await service.start({ ...input, exportFormats: ['jsonl', 'markdown'] })).job.id, job.id);
  await assert.rejects(service.start({ ...input, requestId: randomUUID() }), /重新选择导出目录/);
  const finished = await waitFor(service, job.id, 'completed');
  assert.equal(finished.resultLibraryId, undefined);
  assert.equal(finished.exportFiles.length, 2);
  const directory = await service.openableExportDirectory(job.id);
  assert.deepEqual(await readdir(destination), [path.basename(directory)]);
  assert.match(await readFile(path.join(directory, 'book.md'), 'utf8'), /繁體正文と日本語/);
  const lines = (await readFile(path.join(directory, 'corpus.jsonl'), 'utf8')).trimEnd().split('\n').map(JSON.parse);
  assert.equal(lines.length, finished.exportRecords);
  assert.match(lines.map(record => record.text).join('\n'), /繁體正文と日本語/);
  assert.ok(!JSON.stringify({ job: finished, lines }).includes(dataDir));
  assert.deepEqual(await readFile(source), original);
  await service.close();
  const restarted = open({ allowExports: true });
  assert.equal(await restarted.openableExportDirectory(job.id), directory);
  assert.equal((await restarted.snapshot()).jobs[0].exportRecords, lines.length);
});

test('export cancellation and restart remove staging while a complete published pair can be recovered', async t => {
  const { open, libraryId, dataDir } = await fixture(t);
  const destination = path.join(dataDir, '导出');
  await mkdir(destination);
  const begun = Promise.withResolvers();
  const service = open({ allowExports: true, exportBook: async ({ directory, signal }) => {
    await mkdir(path.join(directory, 'assets'));
    await writeFile(path.join(directory, 'book.md'), '只写了一种格式');
    begun.resolve();
    await setTimeout(20_000, undefined, { signal });
  } });
  const { selectionId } = await service.selectExportDirectory(destination);
  const { job } = await service.start({ libraryId, format: 'EXPORT', requestId: randomUUID(), exportFormats: ['markdown', 'jsonl'], destinationId: selectionId });
  await begun.promise;
  assert.equal(await service.openableExportDirectory(job.id), null);
  await service.cancel({ id: job.id });
  await service.close();
  assert.deepEqual(await readdir(destination), []);
  const file = path.join(dataDir, 'conversions.json');
  const state = JSON.parse(await readFile(file, 'utf8'));
  state.jobs[0].status = 'running';
  const second = { ...state.jobs[0], id: randomUUID(), requestId: randomUUID() };
  const published = exportLocations(state.jobs[0]);
  const incomplete = exportLocations(second);
  await mkdir(published.final);
  await mkdir(incomplete.staged);
  await writeFile(path.join(published.final, 'book.md'), '内容');
  await writeFile(path.join(published.final, 'corpus.jsonl'), '{"text":"内容"}\n');
  await writeFile(path.join(incomplete.staged, 'book.md'), '中断');
  state.jobs.push(second);
  await writeFile(file, JSON.stringify(state));
  const restarted = open({ allowExports: true });
  assert.equal((await restarted.job(job.id)).status, 'completed');
  assert.equal((await restarted.job(second.id)).status, 'interrupted');
  assert.deepEqual(await readdir(destination), [published.name]);
});

test('chapter exports validate the selected formats and recover only complete published chapter sets', async t => {
  const { open, libraryId, dataDir } = await fixture(t);
  const destination = path.join(dataDir, '分章');
  await mkdir(destination);
  const markdownChapters = [exportChapterPath(1), exportChapterPath(2)];
  const service = open({ allowExports: true, exportBook: async ({ directory, markdownLayout }) => {
    assert.equal(markdownLayout, 'chapters');
    await mkdir(path.join(directory, 'chapters'));
    for (const file of ['index.md', ...markdownChapters]) await writeFile(path.join(directory, file), '正文');
    return { files: [{ format: 'markdown', name: 'index.md' }], markdownChapters };
  } });
  const { selectionId } = await service.selectExportDirectory(destination);
  const request = { libraryId, format: 'EXPORT', requestId: randomUUID(), exportFormats: ['markdown'],
    destinationId: selectionId, markdownLayout: 'chapters' };
  await assert.rejects(service.start({ ...request, exportFormats: ['jsonl'] }), /转换参数无效/);
  await assert.rejects(service.start({ ...request, markdownLayout: 'invalid' }), /转换参数无效/);
  const { job } = await service.start(request);
  assert.equal((await service.start(request)).job.id, job.id);
  await assert.rejects(service.start({ ...request, markdownLayout: undefined }), /已用于其他书籍或格式/);
  const completed = await waitFor(service, job.id, 'completed');
  assert.equal(completed.markdownLayout, 'chapters');
  assert.deepEqual(completed.exportFiles, [{ format: 'markdown', name: 'index.md' }]);
  const directory = await service.openableExportDirectory(job.id);
  assert.equal(await readFile(path.join(directory, markdownChapters[1]), 'utf8'), '正文');
  await service.close();

  const history = path.join(dataDir, 'conversions.json');
  const state = JSON.parse(await readFile(history, 'utf8'));
  const published = state.jobs[0];
  assert.equal(published.exportChapterCount, 2);
  published.status = 'running';
  delete published.exportFiles;
  const partial = { ...published, id: randomUUID(), requestId: randomUUID() };
  const partialDirectory = exportLocations(partial).final;
  await mkdir(path.join(partialDirectory, 'chapters'), { recursive: true });
  await writeFile(path.join(partialDirectory, 'index.md'), '目录');
  await writeFile(path.join(partialDirectory, markdownChapters[0]), '正文');
  state.jobs.push(partial);
  await writeFile(history, JSON.stringify(state));

  const restarted = open({ allowExports: true });
  assert.equal((await restarted.job(job.id)).status, 'completed');
  assert.equal(await restarted.openableExportDirectory(job.id), directory);
  assert.equal((await restarted.job(partial.id)).status, 'interrupted');
  assert.equal(await restarted.openableExportDirectory(partial.id), null);
});

test('only a native selection can queue an unindexed file and its path stays out of conversion history', async t => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'zlib-conversion-picker-'));
  const library = await createLocalLibrary({ dataDir, getJobs: () => [] });
  const service = createConversions({ dataDir, library });
  t.after(async () => {
    await service.close();
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const file = path.join(dataDir, '离线 原稿.txt');
  const original = '離線轉換のテスト。\n';
  await writeFile(file, original);
  const request = { format: 'EPUB', requestId: randomUUID() };
  await assert.rejects(service.start({ ...request, selectionId: randomUUID(), file }), /请重新选择本地文件/);
  const picked = await service.selectLocalFile(file);
  assert.deepEqual(Object.keys(picked).sort(), ['bytes', 'format', 'selectionId', 'title']);
  assert.equal(picked.format, 'TXT');
  request.selectionId = picked.selectionId;
  await assert.rejects(service.start({ ...request, format: 'TXT' }), /不支持所选的转换方式/);
  const { job } = await service.start(request);
  assert.equal((await service.start(request)).job.id, job.id);
  await assert.rejects(service.start({ ...request, requestId: randomUUID() }), /请重新选择本地文件/);

  const result = await waitFor(service, job.id, 'completed');
  assert.equal(await library.derivedIdForJob(job.id), result.resultLibraryId);
  assert.deepEqual((await library.list()).items.map(item => [item.format, item.converted]), [['EPUB', true]]);
  assert.equal(await readFile(file, 'utf8'), original);
  assert.ok(!(await readFile(path.join(dataDir, 'conversions.json'), 'utf8')).includes(dataDir));
});

test('PDF rerun accepts physical pages and mixed ranges in ascending order without duplicates', () => {
  assert.deepEqual(parsePdfPages('５、12–15, 14, ２'), [2, 5, 12, 13, 14, 15]);
  for (const pages of ['', '0', '2,', '4-2', '3001', '3-6-9']) assert.throws(() => parsePdfPages(pages), /页码/);
  assert.throws(() => parsePdfPages('1-21'), /最多重跑 20 页/);
});

test('restart recovers a published PDF preview and discards incomplete preview images without changing the library', async t => {
  const { open, dataDir, published } = await fixture(t);
  const jobs = Array.from({ length: 2 }, () => ({
    id: randomUUID(), requestId: randomUUID(), sourceLibraryId: randomUUID(), sourceTitle: '本地扫描',
    local: true, sourceFormat: 'PDF', format: 'EPUB', previewTarget: 'AZW3', status: 'running', pages: [5],
    fingerprint: '0'.repeat(64), createdAt: '2026-11-25', updatedAt: '2026-11-25',
  }));
  const [finished, unfinished] = jobs;
  for (const job of jobs) {
    const folder = path.join(dataDir, 'converted-books', job.id);
    await mkdir(folder, { recursive: true });
    await writeFile(path.join(folder, 'page-5.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
  }
  const page = { page: 5, total: 8, text: '第五页', ocr: true, lowConfidence: [], image: true };
  await writeFile(path.join(dataDir, 'converted-books', finished.id, 'preview.json'), JSON.stringify({ pages: [page] }));
  const incomplete = path.join(dataDir, 'converted-books', unfinished.id);
  await writeFile(path.join(incomplete, 'preview.json'), 'null');
  await writeFile(path.join(incomplete, `preview.json.${randomUUID()}.tmp`), '部分预览文字');
  await writeFile(path.join(dataDir, 'conversions.json'), JSON.stringify({ version: 1, jobs }));

  const service = open();
  const snapshot = await service.snapshot();
  assert.equal(snapshot.jobs.length, 0);
  assert.equal((await service.job(finished.id)).status, 'completed');
  assert.equal((await service.job(unfinished.id)).status, 'interrupted');
  assert.deepEqual(await readdir(path.join(dataDir, 'converted-books')), [finished.id]);
  assert.equal(published.size, 0);
  assert.equal(service.previewResult, undefined);
  await assert.rejects(service.start({ previewJobId: finished.id, format: 'EPUB', requestId: randomUUID() }), /转换参数无效/);
  await assert.rejects(service.start({ libraryId: randomUUID(), pages: '1', format: 'EPUB', requestId: randomUUID() }), /转换参数无效/);
});

test('saving to a selected folder is exclusive, verified, independent of the library and survives restart', async t => {
  const { open, libraryId, source, dataDir, published, original } = await fixture(t, ({ output }) => writeFile(output, '转换结果'));
  const service = open({ allowExports: true });
  const folder = path.join(dataDir, '输出 位置');
  await mkdir(folder);
  const input = { requestId: randomUUID(), libraryId, format: 'TXT', addToLibrary: false };
  await assert.rejects(service.start(input), /参数无效/);
  await assert.rejects(service.start({ ...input, destinationId: randomUUID() }), /选择导出目录/);
  const { selectionId: destinationId } = await service.selectExportDirectory(folder);
  const name = source.title + ' - 转换.txt';
  await writeFile(path.join(folder, name), '既有文件');
  const { job } = await service.start({ ...input, destinationId });
  const done = await waitFor(service, job.id, 'completed');
  assert.equal(done.fileOnly, true);
  assert.equal(done.resultLibraryId, undefined);
  assert.equal(done.outputName, source.title + ' - 转换 (2).txt');
  assert.equal(published.size, 0);
  assert.equal(await readFile(path.join(folder, name), 'utf8'), '既有文件');
  assert.deepEqual(await readFile(source.file), original);
  assert.equal((await service.start({ ...input, destinationId })).job.id, job.id);
  await assert.rejects(service.start({ ...input, destinationId, requestId: randomUUID() }), /选择导出目录/);
  await service.close();
  const again = open({ allowExports: true });
  const saved = await again.resolveSavedBook(job.id);
  assert.equal(await readFile(saved, 'utf8'), '转换结果');
  await writeFile(saved, '已被替换');
  assert.equal(await again.resolveSavedBook(job.id), null);
});

test('a failed file-only conversion never publishes an unreadable book beside existing files', async t => {
  const { open, dataDir, libraryId } = await fixture(t, ({ output }) => writeFile(output, ''));
  const service = open({ allowExports: true });
  const folder = path.join(dataDir, '等待保存');
  await mkdir(folder);
  const original = path.join(folder, '测试书籍 - 转换.txt');
  await writeFile(original, '既有文件');
  const { selectionId: destinationId } = await service.selectExportDirectory(folder);
  const { job } = await service.start({ requestId: randomUUID(), libraryId, format: 'TXT', addToLibrary: false, destinationId });
  await waitFor(service, job.id, 'failed');
  assert.deepEqual(await readdir(folder), [path.basename(original)]);
  assert.equal(await readFile(original, 'utf8'), '既有文件');
});

test('a plain conversion request cannot authorize recycling', async t => {
  const { open, libraryId, source, published, original } = await fixture(t, ({ output }) => writeFile(output, '转换结果'));
  const service = open();
  const input = { requestId: randomUUID(), libraryId, format: 'TXT', recycle: true };
  const { job } = await service.start(input);
  await waitFor(service, job.id, 'completed');
  assert.deepEqual(await readFile(source.file), original);
  assert.equal(published.size, 1);
  assert.equal((await service.job(job.id)).originalStatus, undefined);
});

for (const scenario of ['confirm', 'decline', 'failed', 'changed', 'invalid', 'unavailable']) {
  test('original file guard for local files · ' + scenario, async t => {
    const { open, dataDir } = await fixture(t);
    const file = path.join(dataDir, '原书.txt');
    await writeFile(file, '开篇正文');
    let moved = 0;
    const service = open({
      library: { indexedFiles: () => [], derivedIdForJob: async () => null, addDerived: async () => randomUUID() },
      convert: async ({ output }) => {
        if (scenario === 'failed') throw new Error('写入失败');
        if (scenario === 'changed') await writeFile(file, '替换内容，不能删除');
        if (scenario === 'invalid') return writeFile(output, '无效的 EPUB');
        await writeEpub(output, [{ text: '开篇正文' }]);
      },
    });
    const { selectionId } = await service.selectLocalFile(file);
    const input = { requestId: randomUUID(), selectionId, format: 'EPUB' };
    const result = await service.startWithRecycle(input, () => scenario !== 'decline', async target => {
      assert.equal(target, await realpath(file));
      moved++;
      return scenario !== 'unavailable';
    });
    if (scenario === 'decline') { assert.equal(result, null); return; }
    for (let i = 0; service.isWorking() && i < 250; i++) await setTimeout(10);
    const completed = await service.job(result.job.id);
    assert.equal(moved, ['confirm', 'unavailable'].includes(scenario) ? 1 : 0, completed.error);
    if (scenario === 'confirm') assert.equal(completed.originalStatus, 'recycled');
    if (scenario === 'unavailable') assert.equal(completed.originalStatus, 'retained');
    if (scenario === 'changed' || scenario === 'failed') assert.equal(completed.status, 'failed');
  });
}
