import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createConversions } from '../src/conversions.js';
import { exportLocations } from '../src/export-destination.js';
import { createLocalLibrary } from '../src/local-library.js';
import { createPdfWorkspaces } from '../src/pdf-workspace.js';

async function fixture(t) {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'zlib-corpus-queue-'));
  const directory = path.join(dataDir, '批量结果');
  const title = '示例书';
  const author = '示例作者';
  const entries = await Promise.all(['第一段。', '另一版的可用文字。'].map(async (text, index) => {
    const filename = `书籍-${index + 1}.txt`;
    const file = path.join(dataDir, filename);
    await writeFile(file, text);
    return { id: randomUUID(), file, filename, title, author, format: 'TXT', year: '', language: 'zh', completedAt: '', jobs: [], editions: [] };
  }));
  entries[1].derivedFrom = entries[0].id;
  entries[1].conversionJobId = randomUUID();
  await writeFile(path.join(dataDir, 'local-library.json'), JSON.stringify({ version: 1, entries }));
  await mkdir(directory);
  const library = await createLocalLibrary({ dataDir, getJobs: () => [], filePath: () => null });
  const services = [];
  function open(options) {
    const service = createConversions({ dataDir, allowExports: true, library, ...options });
    services.push(service);
    return service;
  }
  t.after(async () => {
    for (const service of services) await service.close();
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  return { dataDir, directory, entries, open, history: path.join(dataDir, 'conversions.json') };
}

async function terminal(service, id) {
  for (let tries = 0; tries < 250; tries++) {
    const job = await service.job(id);
    if (job && !['queued', 'running'].includes(job.status)) return job;
    await delay(15);
  }
  assert.fail('Corpus task did not finish');
}

async function requestFor(service, directory, sources, options = {}) {
  const destination = await service.selectExportDirectory(directory);
  return { requestId: randomUUID(), destinationId: destination.selectionId, sources,
    excludeReview: false, deduplicate: true, validationPercent: 0, ...options };
}

test('corpus exports use native folder selection, saved PDF pages and locked source selections', async t => {
  const { dataDir, directory, entries, open, history } = await fixture(t);
  const pdf = { id: randomUUID(), requestId: randomUUID(), status: 'completed', local: true, sourceLibraryId: randomUUID(),
    sourceTitle: '保存的 PDF', sourceFormat: 'PDF', format: 'EPUB', fingerprint: 'a'.repeat(64), pdfWorkspace: true, pageCount: 2,
    createdAt: '', updatedAt: '' };
  const incomplete = { ...pdf, id: randomUUID(), requestId: randomUUID(), sourceTitle: '缺页的 PDF' };
  const workspaces = createPdfWorkspaces(dataDir);
  const digest = 'b'.repeat(64);
  await workspaces.initialize(pdf.id, digest, 2, { author: '另一位作者', language: 'zh' });
  await workspaces.initialize(incomplete.id, digest, 2);
  for (const page of [1, 2]) {
    const frame = { page, total: 2, text: `原 PDF 第 ${page} 页。`, ocr: true, lowConfidence: page === 2 ? ['待复核'] : [] };
    await workspaces.savePage(pdf.id, frame, { layout: 'horizontal', language: 'auto', ocr: false });
  }
  await writeFile(history, JSON.stringify({ version: 1, jobs: [pdf, incomplete] }));

  const service = open();
  assert.deepEqual(await service.corpusPdfs(), { items: [{ id: pdf.id, title: pdf.sourceTitle, pageCount: 2 }] });
  const request = await requestFor(service, directory, [{ libraryId: entries[0].id }, { pdfJobId: pdf.id }],
    { validationPercent: 20, excludeReview: true });
  await assert.rejects(service.startCorpus({ ...request, destinationId: randomUUID() }), /重新选择导出目录/);
  await assert.rejects(service.startCorpus({ ...request, sources: [request.sources[0], request.sources[0]] }), /语料导出参数无效/);
  await assert.rejects(service.startCorpus({ ...request, sources: [{ file: entries[0].file }, request.sources[1]] }), /语料导出参数无效/);
  await assert.rejects(service.startCorpus({ ...request, sources: [request.sources[0], { pdfJobId: incomplete.id }] }), /逐页结果尚未齐全/);
  const { job } = await service.startCorpus(request);
  assert.equal((await service.startCorpus(request)).job.id, job.id);
  await assert.rejects(service.startCorpus({ ...request, deduplicate: false }), /已用于其他书籍或格式/);
  const result = await terminal(service, job.id);
  assert.equal(result.status, 'completed', result.error);
  assert.equal(result.sourceCount, 2);
  assert.equal(result.exportRecords, 2);
  assert.deepEqual(result.corpusStats, { sources: 2, records: 2, filtered: 1, duplicates: 0, trainRecords: 1, validationRecords: 1 });
  assert.ok(!JSON.stringify(result).includes(dataDir));
  const folder = await service.openableExportDirectory(job.id);
  const files = await readdir(folder);
  assert.deepEqual(files.sort(), ['manifest.json', 'train.jsonl', 'validation.jsonl']);
  const rows = await Promise.all(['train.jsonl', 'validation.jsonl'].map(async name => JSON.parse(await readFile(path.join(folder, name), 'utf8'))));
  const pdfRow = rows.find(row => row.source.format === 'PDF');
  assert.equal(pdfRow.document_id, 'sha256:' + digest);
  assert.deepEqual(pdfRow.source.locators.map(item => item.page), [1]);
  assert.ok(!JSON.stringify(rows).includes(dataDir));
});

test('only complete published corpus results recover after interruption, with an empty holdout for one work', async t => {
  const { directory, entries, open, history } = await fixture(t);
  const service = open();
  const request = await requestFor(service, directory, entries.map(({ id }) => ({ libraryId: id })), { validationPercent: 10 });
  const { job } = await service.startCorpus(request);
  const completed = await terminal(service, job.id);
  assert.equal(completed.status, 'completed', completed.error);
  const output = await service.openableExportDirectory(job.id);
  assert.equal(await readFile(path.join(output, 'validation.jsonl'), 'utf8'), '');
  assert.equal(completed.corpusStats.trainRecords, 2);
  await service.close();

  const saved = JSON.parse(await readFile(history, 'utf8'));
  const recovered = saved.jobs[0];
  recovered.status = 'running';
  delete recovered.exportFiles;
  const unfinished = { ...recovered, id: randomUUID(), requestId: randomUUID() };
  const partial = exportLocations(unfinished);
  await mkdir(partial.staged);
  await writeFile(path.join(partial.staged, 'train.jsonl'), '未完成');
  saved.jobs.push(unfinished);
  await writeFile(history, JSON.stringify(saved));

  const restarted = open();
  assert.equal((await restarted.job(job.id)).status, 'completed');
  assert.equal(await restarted.openableExportDirectory(job.id), output);
  assert.equal((await restarted.job(unfinished.id)).status, 'interrupted');
  assert.equal(await restarted.openableExportDirectory(unfinished.id), null);
  assert.deepEqual(await readdir(directory), [path.basename(output)]);
});

test('cancelling a corpus task removes temporary output and leaves library files intact', async t => {
  const { directory, entries, open } = await fixture(t);
  const started = Promise.withResolvers();
  const original = await readFile(entries[0].file);
  const service = open({ exportCorpus: async ({ directory, signal }) => {
    await writeFile(path.join(directory, 'corpus.jsonl'), '暂存记录');
    started.resolve();
    await delay(60_000, undefined, { signal });
  } });
  const request = await requestFor(service, directory, entries.map(({ id }) => ({ libraryId: id })));
  const { job } = await service.startCorpus(request);
  await started.promise;
  assert.equal((await service.cancel({ id: job.id })).job.status, 'cancelled');
  await service.close();
  assert.deepEqual(await readdir(directory), []);
  assert.deepEqual(await readFile(entries[0].file), original);
  assert.equal(await open().openableExportDirectory(job.id), null);
});
