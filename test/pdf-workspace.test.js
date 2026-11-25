import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import test from 'node:test';
import { createConversions } from '../src/conversions.js';
import { createLocalLibrary } from '../src/local-library.js';

async function waitFor(service, id, status) {
  for (let attempt = 0; attempt < 200; attempt++) {
    const job = await service.job(id);
    if (job.status === status) return job;
    assert.ok(['queued', 'running'].includes(job.status), `${job.status}: ${job.error || ''}`);
    await pause(10);
  }
  assert.fail(`PDF job never reached ${status}`);
}

async function fixture(t, extractPdf) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'zlib-pdf-workspace-')));
  const source = path.join(root, '本地 原书.pdf');
  const exportRoot = path.join(root, '输出');
  const pdfWorkerPath = path.join(root, 'worker.exe');
  const modelDir = path.join(root, '_internal', 'rapidocr', 'models');
  await mkdir(modelDir, { recursive: true });
  await mkdir(exportRoot);
  const originalBytes = '%PDF-1.4\nOriginal PDF mock for exercising the saved source digest.\n';
  await Promise.all([
    writeFile(source, originalBytes), writeFile(pdfWorkerPath, 'fake'),
    ...['PP-OCRv6_det_small.onnx', 'PP-OCRv6_rec_small.onnx', 'ch_ppocr_mobile_v2.0_cls_mobile.onnx']
      .map(name => writeFile(path.join(modelDir, name), 'fake')),
  ]);
  const library = await createLocalLibrary({ dataDir: root, getJobs: () => [] });
  const opened = [];
  const open = () => {
    const service = createConversions({ dataDir: root, library, allowExports: true, pdfWorkerPath, extractPdf,
      async renderPdf({ page, previewDirectory }) { await writeFile(path.join(previewDirectory, `page-${page}.jpg`), 'original preview'); return true; },
      aiSettings: { profile: async () => ({ id: randomUUID(), model: 'fixture' }), formatter: async () => ({
        complete: async () => '{"joins":[{"after":1,"separator":"space"}]}',
      }) },
    });
    opened.push(service);
    return service;
  };
  t.after(async () => {
    await Promise.all(opened.map(service => service.close()));
    await rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 80 });
  });
  return { root, originalBytes, source, exportRoot, open };
}

const initialPages = [
  { page: 1, total: 3, text: 'First line\ncontinues here.', ocr: false, lowConfidence: [] },
  { page: 2, total: 3, text: '識別前的字。', ocr: false, lowConfidence: [] },
  { page: 3, total: 3, text: '', ocr: true, lowConfidence: [], warning: 'EMPTY' },
];

test('PDF workspaces keep raw text, replace one page, verify a reselected file and export physical page locators offline', async t => {
  const calls = [];
  const { open, root, source, originalBytes, exportRoot } = await fixture(t, async ({ pages, onPage, layout, pdfLanguage, ocr }) => {
    calls.push({ pages, layout, pdfLanguage, ocr });
    if (pages) return [{ page: 2, total: 3, text: '改用 OCR 的第二頁。', ocr: true, lowConfidence: ['第二頁'] }];
    for (const frame of initialPages) await onPage(frame);
    return initialPages;
  });
  let service = open();
  const picked = await service.selectLocalFile(source);
  const started = await service.start({ selectionId: picked.selectionId, format: 'EPUB', ai: true, requestId: randomUUID() });
  const completed = await waitFor(service, started.job.id, 'completed');
  assert.equal(completed.pdfWorkspace, true);
  assert.equal(completed.pageCount, 3);
  const first = await service.pdfPage(completed.id, 1);
  assert.equal(first.rawText, initialPages[0].text);
  assert.equal(first.text, 'First line continues here.');
  assert.equal(first.imageAvailable, true);
  assert.equal((await service.pdfPageImage(completed.id, 1)).toString(), 'original preview');
  assert.equal(await service.pdfPage(completed.id, 4), null);
  assert.equal((await service.pdfWorkspace(completed.id)).savedCount, 3);
  await service.close();
  service = open();
  assert.equal((await service.pdfWorkspace(completed.id)).canRerun, false);
  assert.equal((await service.pdfPage(completed.id, 1)).imageAvailable, false);
  const wrongFile = path.join(root, '另一份.pdf');
  await writeFile(wrongFile, '%PDF-1.4\nDifferent source');
  const wrong = await service.selectLocalFile(wrongFile);
  await assert.rejects(service.relinkPdfSource({ id: completed.id, selectionId: wrong.selectionId }), /原 PDF 不一致/);
  const same = await service.selectLocalFile(source);
  assert.equal((await service.relinkPdfSource({ id: completed.id, selectionId: same.selectionId })).canRerun, true);
  const input = { id: completed.id, page: 2, requestId: randomUUID(), ocr: true, layout: 'vertical-rtl', language: 'zh-Hant' };
  const rerun = await service.rerunPdfPage(input);
  assert.equal((await service.rerunPdfPage(input)).job.id, rerun.job.id);
  await waitFor(service, rerun.job.id, 'completed');
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1], { pages: [2], layout: 'vertical-rtl', pdfLanguage: 'zh-Hant', ocr: true });
  assert.equal((await service.pdfPage(completed.id, 1)).text, first.text);
  assert.equal((await service.pdfPage(completed.id, 2)).text, '改用 OCR 的第二頁。');
  assert.equal((await service.pdfPage(completed.id, 3)).warning, 'EMPTY');
  assert.equal(await readFile(source, 'utf8'), originalBytes);
  await service.close();
  service = open();
  const { selectionId } = await service.selectExportDirectory(exportRoot);
  const exported = await service.start({ pdfJobId: completed.id, format: 'EXPORT', exportFormats: ['markdown', 'jsonl'],
    destinationId: selectionId, requestId: randomUUID() });
  const written = await waitFor(service, exported.job.id, 'completed');
  const directory = await service.openableExportDirectory(written.id);
  const markdown = await readFile(path.join(directory, 'book.md'), 'utf8');
  assert.match(markdown, /第 3 页/u);
  const corpus = (await readFile(path.join(directory, 'corpus.jsonl'), 'utf8')).trimEnd().split('\n').map(JSON.parse);
  assert.deepEqual(corpus.map(row => row.source.locators[0].page), [1, 2]);
  assert.equal(corpus[1].review_status, 'needs_review');
  assert.equal(corpus[1].text, '改用 OCR 的第二頁。');
  assert.equal(calls.length, 2);
  assert.ok(!JSON.stringify(corpus).includes(root));
});

test('an interrupted full extraction keeps prior pages and can fill an absent page without restarting the book', async t => {
  const { source, open, exportRoot, root } = await fixture(t, async ({ pages, onPage }) => {
    if (pages) return initialPages.filter(frame => pages.includes(frame.page));
    await onPage(initialPages[0]);
    throw new Error('Sample worker interruption');
  });
  let service = open();
  const picked = await service.selectLocalFile(source);
  const started = await service.start({ selectionId: picked.selectionId, format: 'EPUB', requestId: randomUUID() });
  const full = await waitFor(service, started.job.id, 'failed');
  assert.equal(full.pdfWorkspace, true);
  await service.close();
  const history = path.join(root, 'conversions.json');
  const saved = JSON.parse(await readFile(history, 'utf8'));
  const [originalJob] = saved.jobs;
  // Simulate a process exiting just after recording cancellation and before publishing pageCount.
  originalJob.status = 'cancelled';
  delete originalJob.pageCount;
  saved.jobs.push(...Array.from({ length: 30 }, () => ({ id: randomUUID(), requestId: randomUUID(),
    sourceLibraryId: originalJob.sourceLibraryId, sourceTitle: originalJob.sourceTitle, sourceFormat: 'PDF', format: 'PDF_PAGE',
    pdfJobId: originalJob.id, page: 1, status: 'completed', fingerprint: originalJob.fingerprint,
    createdAt: originalJob.createdAt, updatedAt: originalJob.updatedAt, local: true })));
  await writeFile(history, JSON.stringify(saved));
  service = open();
  const found = (await service.snapshot()).jobs.find(job => job.id === full.id);
  assert.equal(found?.pageCount, 3);
  assert.equal(found.status, 'cancelled');
  assert.equal((await service.pdfWorkspace(full.id)).savedCount, 1);
  assert.equal((await service.pdfPage(full.id, 2)).saved, false);
  const { selectionId } = await service.selectExportDirectory(exportRoot);
  await assert.rejects(service.start({ pdfJobId: full.id, format: 'EXPORT', exportFormats: ['markdown', 'jsonl'],
    destinationId: selectionId, requestId: randomUUID() }), /尚未保存/u);
  const same = await service.selectLocalFile(source);
  const retry = await service.rerunPdfPage({ id: full.id, page: 2, requestId: randomUUID(), selectionId: same.selectionId });
  await waitFor(service, retry.job.id, 'completed');
  assert.equal((await service.pdfWorkspace(full.id)).savedCount, 2);
  assert.equal((await service.pdfPage(full.id, 1)).text, initialPages[0].text);
  await writeFile(path.join(root, 'pdf-pages', full.id, 'page-2.json'), '{ incomplete');
  assert.equal((await service.pdfPage(full.id, 2)).saved, false);
  const repaired = await service.rerunPdfPage({ id: full.id, page: 2, requestId: randomUUID() });
  await waitFor(service, repaired.job.id, 'completed');
  assert.equal((await service.pdfPage(full.id, 2)).text, initialPages[1].text);
  const last = await service.rerunPdfPage({ id: full.id, page: 3, requestId: randomUUID() });
  await waitFor(service, last.job.id, 'completed');
  assert.equal((await service.pdfWorkspace(full.id)).canExport, true);
});
