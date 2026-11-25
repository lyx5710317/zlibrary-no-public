import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { createConversions } from '../src/conversions.js';
import { createLocalLibrary } from '../src/local-library.js';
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
  const { job: second } = await service.start({ libraryId, format: 'TXT', requestId: randomUUID() });
  assert.equal((await service.cancel({ id: first.id })).job.status, 'cancelled');
  await ended.promise;
  await waitFor(service, second.id, 'completed');
  assert.equal(published.has(first.id), false);
  assert.deepEqual(await readdir(path.join(dataDir, 'converted-books')), [second.id]);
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
  assert.deepEqual(await service.snapshot(), { available: true, pdfAvailable: false, exportAvailable: false, jobs: [] });
  const demo = open({ demo: true });
  await assert.rejects(demo.start(request), /演示书籍无法转换/);
  assert.deepEqual(await demo.snapshot(), { available: false, pdfAvailable: false, exportAvailable: false, jobs: [] });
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
  assert.deepEqual(Object.keys(picked).sort(), ['format', 'selectionId', 'title']);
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

test('PDF preview accepts physical pages and mixed ranges in ascending order without duplicates', () => {
  assert.deepEqual(parsePdfPages('５、12–15, 14, ２'), [2, 5, 12, 13, 14, 15]);
  for (const pages of ['', '0', '2,', '4-2', '3001', '3-6-9']) assert.throws(() => parsePdfPages(pages), /页码/);
  assert.throws(() => parsePdfPages('1-21'), /最多试转 20 页/);
});

test('restart recovers a published PDF preview and discards incomplete preview images without changing the library', async t => {
  const { open, dataDir, published } = await fixture(t);
  const jobs = Array.from({ length: 2 }, () => ({
    id: randomUUID(), requestId: randomUUID(), sourceLibraryId: randomUUID(), sourceTitle: '本地扫描',
    local: true, sourceFormat: 'PDF', format: 'EPUB', status: 'running', pages: [5],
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
  const preview = snapshot.jobs.find(job => job.id === finished.id);
  assert.equal(preview.preview, true);
  assert.equal(preview.status, 'completed');
  assert.equal(preview.canConvertAll, false);
  assert.equal(preview.resultLibraryId, undefined);
  assert.equal(snapshot.jobs.find(job => job.id === unfinished.id).status, 'interrupted');
  assert.deepEqual(await readdir(path.join(dataDir, 'converted-books')), [finished.id]);
  assert.equal(published.size, 0);
  const image = `/api/conversions/previews/${finished.id}/5.jpg`;
  assert.deepEqual(await service.previewResult(finished.id), { pages: [{ ...page, image }], canConvertAll: false });
  assert.equal((await service.previewImage(finished.id, 5)).bytes, 4);
  assert.equal(await service.previewImage(finished.id, 6), null);
  await assert.rejects(service.start({ previewJobId: finished.id, format: 'EPUB', requestId: randomUUID() }), /重新选择本地文件/);
});
