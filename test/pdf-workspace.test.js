import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import test from 'node:test';
import { createConversions } from '../src/conversions.js';
import { createLocalLibrary } from '../src/local-library.js';

async function waitFor(service, id, status, { canResume = false } = {}) {
  for (let attempt = 0; attempt < 200; attempt++) {
    const job = await service.job(id);
    if (job.status === status) {
      if (!canResume || job.pdfCanResume) return job;
    } else assert.ok(['queued', 'running'].includes(job.status), `${job.status}: ${job.error || ''}`);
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
  const open = (overrides = {}) => {
    const service = createConversions({ dataDir: root, library, allowExports: true, pdfWorkerPath, extractPdf,
      async renderPdf({ page, previewDirectory }) { await writeFile(path.join(previewDirectory, `page-${page}.jpg`), 'original preview'); return true; },
      aiSettings: { profile: async () => ({ id: randomUUID(), model: 'fixture' }), formatter: async () => ({
        complete: async () => '{"joins":[{"after":1,"separator":"space"}]}',
      }) },
      ...overrides,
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

test('whole-book continuation queues the same job and extracts only absent, corrupt, or failed PDF pages', async t => {
  const frames = Array.from({ length: 5 }, (_, index) => ({ page: index + 1, total: 5, text: `Text page ${index + 1}.`,
    ocr: false, lowConfidence: [] }));
  frames[3] = { ...frames[3], text: '', warning: 'EMPTY' };
  const calls = [];
  const { source, originalBytes, open, root } = await fixture(t, async ({ pages, onPage }) => {
    calls.push(pages);
    if (!pages) {
      for (const frame of frames.slice(0, 4)) {
        await onPage(frame.page === 2 ? { ...frame, text: '', warning: 'PAGE_READ' } : frame);
      }
      throw new Error('fixture stop after four physical pages');
    }
    if (!onPage) return [{ ...frames[0], text: '保留单页修正结果。', ocr: true }];
    const extracted = frames.filter(frame => pages.includes(frame.page));
    for (const frame of extracted) await onPage(frame);
    return extracted;
  });
  const first = open();
  const original = await first.selectLocalFile(source);
  const start = { selectionId: original.selectionId, format: 'EPUB', requestId: randomUUID() };
  const initiated = await first.start(start);
  const id = initiated.job.id;
  await waitFor(first, id, 'failed');
  await first.close();

  const service = open();
  assert.equal((await service.pdfWorkspace(id)).canResume, true);
  assert.equal((await service.pdfWorkspace(id)).canRerun, false);
  assert.equal((await service.job(id)).pdfCanResume, true);
  await assert.rejects(service.resumePdf({ id, requestId: randomUUID() }), /重新选择原 PDF/u);
  const wrong = path.join(root, 'wrong.pdf');
  await writeFile(wrong, '%PDF-1.4\nDifferent fiction source');
  const invalid = await service.selectLocalFile(wrong);
  await assert.rejects(service.resumePdf({ id, requestId: randomUUID(), selectionId: invalid.selectionId }), /不一致/u);
  assert.equal((await service.job(id)).status, 'failed');

  const moved = path.join(root, 'moved.pdf');
  await writeFile(moved, originalBytes);
  const same = await service.selectLocalFile(moved);
  const { job: edited } = await service.rerunPdfPage({ id, page: 1, requestId: randomUUID(), selectionId: same.selectionId,
    layout: 'vertical-rtl', language: 'zh-Hant', ocr: true });
  await waitFor(service, edited.id, 'completed');
  const fixedPage = await service.pdfPage(id, 1);
  await writeFile(path.join(root, 'pdf-pages', id, 'page-3.json'), '{ invalid page record');

  const request = { id, requestId: randomUUID() };
  const continued = await service.resumePdf(request);
  assert.equal(continued.job.id, id);
  assert.equal((await service.resumePdf(request)).job.id, id);
  const completed = await waitFor(service, id, 'completed');
  assert.ok(completed.resultLibraryId);
  assert.deepEqual(calls, [undefined, [1], [2, 3, 5]]);
  assert.deepEqual(await service.pdfPage(id, 1), fixedPage);
  assert.equal((await service.pdfPage(id, 4)).warning, 'EMPTY');
  assert.equal((await service.pdfWorkspace(id)).canExport, true);
  assert.equal((await service.pdfWorkspace(id)).canResume, false);
  assert.equal(await readFile(moved, 'utf8'), originalBytes);
  assert.equal((await service.start(start)).job.id, id);
  await service.close();
  assert.equal((await open().resumePdf(request)).job.resultLibraryId, completed.resultLibraryId);
});

test('continuation finishes EPUB from saved pages and keeps the original AI profile even if its configuration changes', async t => {
  const originalProfile = { id: randomUUID(), model: 'original-fixture' };
  const stop = Promise.withResolvers();
  let recognized = 0;
  const { source, open } = await fixture(t, async ({ onPage }) => {
    recognized++;
    const frames = [1, 2].map(page => ({ page, total: 2, text: `First line on page ${page}\ncontinues here.`,
      ocr: false, lowConfidence: [] }));
    for (const frame of frames) await onPage(frame);
    return frames;
  });
  let requests = 0;
  const first = open({ aiSettings: { profile: async () => originalProfile, formatter: async id => {
    assert.equal(id, originalProfile.id);
    return { async complete({ signal }) {
      if (++requests === 1) return '{"joins":[{"after":1,"separator":"space"}]}';
      stop.resolve();
      return pause(2000, undefined, { signal });
    } };
  } } });
  const original = await first.selectLocalFile(source);
  const started = await first.start({ selectionId: original.selectionId, format: 'EPUB', ai: true, requestId: randomUUID() });
  await stop.promise;
  await first.close();

  const attempted = [];
  const second = open({ aiSettings: { profile: async () => ({ id: randomUUID(), model: 'new-profile' }),
    async formatter(id) { attempted.push(id); throw new Error('配置已变更'); } } });
  const id = started.job.id;
  assert.equal((await second.job(id)).status, 'interrupted');
  const saved = await second.pdfPage(id, 1);
  assert.equal(saved.ai, 'checked');
  assert.equal(saved.text, 'First line on page 1 continues here.');
  const same = await second.selectLocalFile(source);
  await second.resumePdf({ id, requestId: randomUUID(), selectionId: same.selectionId });
  const completed = await waitFor(second, id, 'completed');
  assert.equal(recognized, 1);
  assert.deepEqual(attempted, [originalProfile.id]);
  assert.deepEqual(completed.aiSummary, { checked: 1, fallback: 1 });
  assert.equal((await second.pdfPage(id, 1)).text, saved.text);
  assert.equal((await second.pdfPage(id, 2)).ai, 'fallback');
});

test('continuing a PDF keeps older queued reruns and same-request retries in order', async t => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const calls = [];
  const { source, open, exportRoot } = await fixture(t, async ({ pages, onPage }) => {
    calls.push(pages);
    if (!pages) {
      for (const frame of initialPages) await onPage(frame);
      throw new Error('fixture stopped after saving all physical pages');
    }
    if (pages[0] === 1) {
      entered.resolve();
      await release.promise;
    }
    return [{ ...initialPages[pages[0] - 1], text: `Rechecked page ${pages[0]}.` }];
  });
  const service = open();
  const picked = await service.selectLocalFile(source);
  const { job: full } = await service.start({ selectionId: picked.selectionId, format: 'EPUB', requestId: randomUUID() });
  await waitFor(service, full.id, 'failed');
  const { job: first } = await service.rerunPdfPage({ id: full.id, page: 1, requestId: randomUUID() });
  try {
    await entered.promise;
    const rerun = { id: full.id, page: 2, requestId: randomUUID() };
    const { job: second } = await service.rerunPdfPage(rerun);
    const destination = await service.selectExportDirectory(exportRoot);
    const exportRequest = { pdfJobId: full.id, format: 'EXPORT', exportFormats: ['jsonl'],
      destinationId: destination.selectionId, requestId: randomUUID() };
    const { job: exported } = await service.start(exportRequest);
    await service.resumePdf({ id: full.id, requestId: randomUUID() });
    assert.equal((await service.rerunPdfPage(rerun)).job.id, second.id);
    assert.equal((await service.start(exportRequest)).job.id, exported.id);
    release.resolve();
    await waitFor(service, first.id, 'completed');
    await waitFor(service, second.id, 'completed');
    await waitFor(service, exported.id, 'completed');
    await waitFor(service, full.id, 'completed');
    assert.deepEqual(calls, [undefined, [1], [2]]);
    assert.match((await service.pdfPage(full.id, 2)).text, /Rechecked page 2/u);
  } finally {
    release.resolve();
  }
});

test('a blank page rerun preserves existing text and can save an untouched blank page', async t => {
  const { source, open } = await fixture(t, async ({ pages, onPage }) => {
    if (!pages) {
      await onPage(initialPages[0]);
      throw new Error('fixture stopped at page one');
    }
    return [{ ...initialPages[2], page: pages[0] }];
  });
  const service = open();
  const picked = await service.selectLocalFile(source);
  const { job: full } = await service.start({ selectionId: picked.selectionId, format: 'EPUB', requestId: randomUUID() });
  await waitFor(service, full.id, 'failed');
  const original = await service.pdfPage(full.id, 1);
  const { job: blank } = await service.rerunPdfPage({ id: full.id, page: 1, requestId: randomUUID() });
  const failed = await waitFor(service, blank.id, 'failed');
  assert.match(failed.error, /保留此前的结果/u);
  assert.deepEqual(await service.pdfPage(full.id, 1), original);
  const { job: untouched } = await service.rerunPdfPage({ id: full.id, page: 3, requestId: randomUUID() });
  await waitFor(service, untouched.id, 'completed');
  assert.equal((await service.pdfPage(full.id, 3)).warning, 'EMPTY');
});

test('a source change during continuation preserves earlier PDF checkpoints', async t => {
  let mutate = true;
  const calls = [];
  const { source, originalBytes, open } = await fixture(t, async ({ pages, onPage }) => {
    calls.push(pages);
    if (!pages) {
      await onPage(initialPages[0]);
      throw new Error('fixture ended after page one');
    }
    const extracted = initialPages.filter(frame => pages.includes(frame.page));
    for (const frame of extracted) await onPage(frame);
    if (mutate) await writeFile(source, '%PDF-1.4\nA different document replaced the file during its continuation.');
    return extracted;
  });
  const service = open();
  const input = await service.selectLocalFile(source);
  const { job: full } = await service.start({ selectionId: input.selectionId, format: 'EPUB', requestId: randomUUID() });
  await waitFor(service, full.id, 'failed', { canResume: true });
  const original = await service.pdfPage(full.id, 1);
  await service.resumePdf({ id: full.id, requestId: randomUUID() });
  const failed = await waitFor(service, full.id, 'failed', { canResume: true });
  assert.match(failed.error, /识别期间原 PDF 已变更/u);
  assert.deepEqual((await service.pdfWorkspace(full.id)).savedPages, [1]);
  const retained = await service.pdfPage(full.id, 1);
  assert.equal(retained.rawText, original.rawText);
  assert.equal(retained.text, original.text);
  assert.equal(retained.imageAvailable, false);

  mutate = false;
  await writeFile(source, originalBytes);
  const restored = await service.selectLocalFile(source);
  await service.resumePdf({ id: full.id, requestId: randomUUID(), selectionId: restored.selectionId });
  await waitFor(service, full.id, 'completed');
  assert.deepEqual(calls, [undefined, [2, 3], [2, 3]]);
  assert.deepEqual(await service.pdfPage(full.id, 1), original);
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
