import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import test from 'node:test';
import { createConversions } from '../src/conversions.js';
import { createLocalLibrary, inspectLocalConversionSource } from '../src/local-library.js';
import { createPdfWorkspaces, findPdfRunningMargins } from '../src/pdf-workspace.js';
import { readEpubForExport } from '../src/read-epub-export.js';
import { callMcpTool } from '../src/mcp-tools.js';
import { defaultMcpPermissions } from '../src/mcp-tool-access.js';

test('PDF review detects recurrent running heads beside short OCR fragments', () => {
  const pages = [
    ['君子以文會友', '以友輔仁。', '論語卷之五', '論'],
    ['行己有恥，', '使於四方，不辱君命。', '論語卷之五', '不', '卷', '君', '必', '當'],
    ['以約失之者鮮矣。', '里仁為美。', '論語卷之', '縫', '居', '朝', '食'],
    ['見賢思齊焉，', '見不賢而內自省也。', '論語卷之五', '五十國', '也', '之', '食', '音'],
  ].map((lines, index) => ({ page: index + 1, text: [
    ...Array.from({ length: 10 }, (_, line) => `本页正文的第 ${index + 1} 页第 ${line + 1} 行。`),
    ...lines,
  ].join('\n') }));
  const original = structuredClone(pages);
  assert.deepEqual([...findPdfRunningMargins(pages)], [
    [1, ['論語卷之五']], [2, ['論語卷之五']], [4, ['論語卷之五']],
  ]);
  assert.deepEqual(pages, original);
});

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
    writeFile(source, originalBytes), writeFile(pdfWorkerPath, 'fake', { mode: 0o755 }),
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
  return { root, originalBytes, source, exportRoot, library, open };
}

const initialPages = [
  { page: 1, total: 3, text: 'First line\ncontinues here.', ocr: false, lowConfidence: [] },
  { page: 2, total: 3, text: '識別前的字。', ocr: false, lowConfidence: [] },
  { page: 3, total: 3, text: '', ocr: true, lowConfidence: [], warning: 'EMPTY' },
];

test('desktop API enhances selected saved pages and builds a fresh EPUB without OCR or an Agent', async t => {
  let extracts = 0;
  const pages = initialPages.map(frame => ({ ...frame,
    ...(frame.page < 3 && { chapter: ['第一章', '第二章'][frame.page - 1] }) }));
  const { open, source, library } = await fixture(t, async ({ onPage }) => {
    extracts++;
    for (const frame of pages) await onPage(frame);
    return pages;
  });
  const service = open();
  const { selectionId } = await service.selectLocalFile(source);
  const { job: original } = await service.start({ selectionId, format: 'EPUB', requestId: randomUUID() });
  const first = await waitFor(service, original.id, 'completed');
  assert.ok(Number.isSafeInteger(first.pdfTimings.extractMs));
  const profile = { id: randomUUID(), model: 'Desktop API fixture', location: 'remote' };
  const called = [];
  await service.close();
  const reopened = open({ aiSettings: {
    profile: async () => profile,
    async formatter(id) {
      assert.equal(id, profile.id);
      return { async complete({ messages }) {
        called.push(JSON.parse(messages[1].content).lines);
        return '{"joins":[{"after":1,"separator":"space"}]}';
      } };
    },
  } });
  const input = { id: original.id, pages: '1,3', aiRevision: profile.id, requestId: randomUUID() };
  const { job: enhanced } = await reopened.enhancePdfWithApi(input);
  assert.equal((await reopened.enhancePdfWithApi(input)).job.id, enhanced.id);
  const result = await waitFor(reopened, enhanced.id, 'completed');
  assert.deepEqual(result.succeededPages, [1]);
  assert.deepEqual(result.failedPages, [3]);
  assert.deepEqual(called, [['First line', 'continues here.']]);
  assert.equal((await reopened.pdfPage(original.id, 1)).rawText, pages[0].text);
  assert.equal((await reopened.pdfPage(original.id, 2)).text, pages[1].text);
  assert.equal((await reopened.pdfWorkspace(original.id)).canRebuild, true);
  const { job: rebuilt } = await reopened.start({ pdfJobId: original.id, format: 'EPUB', requestId: randomUUID() });
  const completed = await waitFor(reopened, rebuilt.id, 'completed');
  assert.notEqual(completed.resultLibraryId, first.resultLibraryId);
  const { file } = await library.conversionSource(completed.resultLibraryId);
  const book = await readEpubForExport(file);
  assert.deepEqual(book.sections.map(section => section.title), ['第一章', '第二章']);
  assert.match(book.sections[0].blocks.map(block => block.text).join(' '), /First line continues here\./u);
  assert.equal(extracts, 1);
});

test('batch PDF export can use an earlier complete workspace after a failed text-only retry', async t => {
  const { open, source, root, exportRoot, library } = await fixture(t, async ({ onPage, textOnly }) => {
    if (textOnly) {
      await onPage(initialPages[0]);
      throw Object.assign(new Error('请开启 OCR。'), { reason: 'OCR_REQUIRED' });
    }
    for (const frame of initialPages) await onPage(frame);
    return initialPages;
  });
  const libraryId = await library.addDerived({ sourceTitle: '扫描样本', jobId: randomUUID(), file: source, format: 'PDF' });
  const service = open();
  const { job } = await service.start({ libraryId, requestId: randomUUID(), format: 'EPUB' });
  await waitFor(service, job.id, 'completed');
  const { job: retry } = await service.start({ libraryId, requestId: randomUUID(), format: 'TXT', textOnly: true });
  const failed = await waitFor(service, retry.id, 'failed');
  assert.equal(failed.needsOcr, true);
  const exportPdf = async () => {
    const { selectionId } = await service.selectExportDirectory(exportRoot);
    const { results } = await service.startBatch({
      ids: [libraryId], format: 'EXPORT', destinationId: selectionId, exportFormats: ['markdown'],
    });
    return results[0];
  };
  const result = await exportPdf();
  assert.ok(result.jobId, result.error);
  assert.equal((await waitFor(service, result.jobId, 'completed')).pdfJobId, job.id);
  await assert.rejects(readFile(path.join(root, 'pdf-pages', retry.id, 'page-1.json')), { code: 'ENOENT' });
  await writeFile(source, '%PDF-1.4\nDifferent document.\n');
  assert.equal((await exportPdf()).jobId, undefined);
});

test('a resumed text-only pass keeps saved pages without offering another impossible resume', async t => {
  const { open, source, library } = await fixture(t, async ({ onPage, pages }) => {
    if (!pages) {
      await onPage(initialPages[0]);
      throw new Error('工作进程中断');
    }
    throw Object.assign(new Error('请开启 OCR。'), { reason: 'OCR_REQUIRED' });
  });
  const libraryId = await library.addDerived({ sourceTitle: '扫描样本', jobId: randomUUID(), file: source, format: 'PDF' });
  const service = open();
  const { job } = await service.start({ libraryId, requestId: randomUUID(), format: 'EPUB', textOnly: true });
  await waitFor(service, job.id, 'failed', { canResume: true });
  await service.resumePdf({ id: job.id, requestId: randomUUID() });
  const failed = await waitFor(service, job.id, 'failed');
  assert.equal(failed.needsOcr, true);
  assert.ok(!failed.pdfCanResume);
  assert.equal((await service.pdfWorkspace(job.id)).savedCount, 1);
  await service.close();
  const restored = open();
  const workspace = await restored.pdfWorkspace(job.id);
  assert.equal(workspace.savedCount, 1);
  assert.equal(workspace.canResume, false);
  await assert.rejects(restored.resumePdf({ id: job.id, requestId: randomUUID() }), /无法继续转换/);
});

test('Agent can enhance a library PDF through scoped MCP tools without app API settings', async t => {
  const { open, source, library } = await fixture(t, async ({ onPage }) => {
    for (const frame of initialPages) await onPage(frame);
    return initialPages;
  });
  const libraryId = await library.addDerived({ sourceTitle: '扫描样本', jobId: randomUUID(), file: source, format: 'PDF' });
  const service = open({ aiSettings: undefined });
  const permissions = { ...defaultMcpPermissions, conversionWrite: true, pdfText: true, pdfEnhanceWrite: true };
  const invoke = (name, args, granted = permissions) => callMcpTool({ name, arguments: args }, { conversions: service, permissions: granted });
  const { job: started } = await invoke('submit_conversion', { libraryId, format: 'EPUB' });
  await waitFor(service, started.id, 'completed');
  assert.equal((await invoke('get_pdf_workspace', { id: started.id })).workspace.savedCount, 3);
  const page = { id: started.id, page: 1 };
  await assert.rejects(invoke('get_pdf_page_text', page, defaultMcpPermissions), { code: 'PERMISSION_DENIED' });
  const excerpt = await invoke('get_pdf_page_text', page);
  assert.deepEqual(excerpt.lines.map(line => line.line), [1, 2]);
  const patch = { ...page, revision: excerpt.revision, joins: [{ after: 1, separator: 'space' }] };
  await assert.rejects(invoke('apply_pdf_page_joins', patch, defaultMcpPermissions), { code: 'PERMISSION_DENIED' });
  assert.equal((await invoke('apply_pdf_page_joins', patch)).applied, true);
  await assert.rejects(invoke('apply_pdf_page_joins', patch), /页面已变更/u);
  const { job: rebuilt } = await invoke('rebuild_pdf_epub', { id: started.id });
  const completed = await waitFor(service, rebuilt.id, 'completed');
  const result = await invoke('get_conversion_job', { id: rebuilt.id });
  assert.equal(result.job.resultLibraryId, completed.resultLibraryId);
  assert.equal((await service.pdfPage(started.id, 1)).text, 'First line continues here.');
  assert.equal((await service.pdfPage(started.id, 1)).rawText, initialPages[0].text);
});

test('PDF submissions use the displayed model revision and omitted AI still uses local rules', async t => {
  const { open, source } = await fixture(t, async ({ onPage }) => {
    for (const frame of initialPages) await onPage(frame);
    return initialPages;
  });
  let api = { id: randomUUID(), model: '本机模型', location: 'local' };
  const service = open({ aiSettings: {
    getPreference: async () => 'api', profile: async () => api,
    async formatter() { assert.fail('a rule-based submission must not call a model'); },
  } });
  const displayed = await service.pdfAiPreference();
  assert.equal(displayed.source, 'api');
  assert.deepEqual(displayed.sources.api, { available: true, model: api.model, location: 'local', revision: api.id });
  assert.deepEqual(Object.keys(displayed.sources), ['rules', 'api', 'model']);
  api = { id: randomUUID(), model: '远程模型', location: 'remote' };
  const { selectionId } = await service.selectLocalFile(source);
  const input = { selectionId, format: 'EPUB', requestId: randomUUID() };
  await assert.rejects(service.start({ ...input, ai: true, aiRevision: displayed.sources.api.revision }), /AI 配置已变更/);
  const { job } = await service.start(input);
  assert.equal((await waitFor(service, job.id, 'completed')).aiModel, undefined);
});

const noteProfile = { id: '1'.repeat(64), model: 'qwen35-08b-zlibrary-pdf-reflow', version: 'test.1' };

function scanFrame(page, total = 3) {
  const lines = [`第${page}頁正文提到①。`, '第二行', '①腳註第一行', '注釋延續。', '附錄說明'];
  const boxes = [[0.125, 0.30, 0.75, 0.34], [0.125, 0.37, 0.80, 0.41], [0.08, 0.75, 0.61, 0.77],
    [0.08, 0.79, 0.53, 0.81], [0.48, 0.96, 0.51, 0.98]];
  return { page, total, lines, boxes, text: lines.join('\n'), ocr: true, lowConfidence: [] };
}

function focusNoteScores(prompts, labels) {
  return prompts.map(prompt => {
    if (labels.length === 4) return [7, 0, 0, 0];
    const data = JSON.parse(prompt.split('\n').at(-2));
    if (labels.length === 2) return data.distance === 1 ? [-7, 7] : [7, -7];
    return labels.map((label, index) => index === 3 && prompt.startsWith('Does a page footnote')
      && data.TARGET[0] === '①腳註第一行' ? 5 : label === '0' ? 0 : -7);
  });
}

test('direct model PDF conversion preserves the original text, records page fallbacks and supports page reruns', async t => {
  const frames = [scanFrame(1), scanFrame(2), { page: 3, total: 3, text: '原生正文。', ocr: false }];
  const { open, source } = await fixture(t, async ({ pages, onPage, includeNoteGeometry }) => {
    assert.equal(includeNoteGeometry, true);
    const selected = pages ? pages.map(page => frames[page - 1]) : frames;
    for (const frame of selected) await onPage?.(frame);
    return selected;
  });
  let enabled = false, failSecond = true, savedDefault = 'rules';
  const service = open({
    aiSettings: { getPreference: async () => savedDefault, async savePreference({ source }) { savedDefault = source; } },
    pdfNoteModel: {
      async snapshot() { return { ...noteProfile, name: noteProfile.model, available: true, enabled, state: 'installed' }; },
      async profile() { return enabled ? noteProfile : null; },
      async scoreTokens(id, prompts, labels) {
        assert.equal(id, noteProfile.id);
        if (failSecond && prompts.some(prompt => prompt.includes('第2頁正文'))) throw new Error('scorer unavailable');
        return focusNoteScores(prompts, labels);
      },
    },
  });
  const input = { ...(await service.selectLocalFile(source)), requestId: randomUUID(), format: 'EPUB', aiSource: 'model' };
  await assert.rejects(service.savePdfAiPreference({ source: 'model' }), /下载并启用/);
  await assert.rejects(service.start(input), /下载并启用/);
  enabled = true;
  const preference = await service.savePdfAiPreference({ source: 'model' });
  assert.equal(preference.source, 'model');
  assert.deepEqual(preference.sources.model, { available: true, enabled: true, model: noteProfile.model,
    location: 'local', state: 'installed', version: noteProfile.version });
  await assert.rejects(service.start({ ...input, layout: 'vertical-rtl' }), /横排 PDF 的全书转换/);
  await assert.rejects(service.start({ ...input, pages: '1' }), /转换参数无效/);
  const { job } = await service.start(input);
  assert.equal(job.aiProvider, 'model');
  assert.equal(job.aiVersion, noteProfile.version);
  assert.equal((await service.start(input)).job.id, job.id);
  await assert.rejects(service.start({ ...input, aiSource: 'rules' }), /已用于其他/);
  const completed = await waitFor(service, job.id, 'completed');
  assert.deepEqual(completed.aiSummary, { checked: 1, fallback: 1 });
  const [accepted, fallback, skipped] = await Promise.all([1, 2, 3].map(page => service.pdfPage(job.id, page)));
  assert.deepEqual(accepted.modelNotes.notes, [{ start: 3, end: 4, kind: 'footnote' }]);
  assert.equal(accepted.modelNotes.links[0].symbol, '①');
  assert.equal(accepted.rawText, frames[0].text);
  assert.equal(fallback.text, frames[1].text);
  assert.equal(fallback.modelNotes.state, 'failed');
  assert.equal(fallback.noteGeometry, undefined);
  assert.equal(skipped.modelNotes.state, 'skipped');
  assert.deepEqual((await service.pdfWorkspace(job.id)).reviewPages, [2]);
  failSecond = false;
  const { job: rerun } = await service.rerunPdfPage({ id: job.id, page: 2, requestId: randomUUID() });
  await waitFor(service, rerun.id, 'completed');
  assert.equal((await service.pdfPage(job.id, 2)).modelNotes.state, 'completed');
  assert.deepEqual((await service.pdfWorkspace(job.id)).reviewPages, []);
});

test('an interrupted model PDF reuses finished annotations and OCR checkpoints with the same model version', async t => {
  const frames = [scanFrame(1, 2), scanFrame(2, 2)];
  const processingSecond = Promise.withResolvers();
  let extractionCalls = 0;
  const { open, source } = await fixture(t, async ({ onPage, includeNoteGeometry }) => {
    assert.equal(includeNoteGeometry, true);
    extractionCalls++;
    for (const frame of frames) await onPage(frame);
    return frames;
  });
  const first = open({ pdfNoteModel: { profile: async () => noteProfile,
    async scoreTokens(_id, prompts, labels, signal) {
      if (prompts.some(prompt => prompt.includes('第2頁正文'))) {
        processingSecond.resolve();
        return pause(2000, undefined, { signal });
      }
      return focusNoteScores(prompts, labels);
    },
  } });
  const { selectionId } = await first.selectLocalFile(source);
  const { job: { id } } = await first.start({ selectionId, format: 'EPUB', aiSource: 'model', requestId: randomUUID() });
  await processingSecond.promise;
  assert.deepEqual((await first.job(id)).progress, { phase: 'notes', page: 1, total: 2 });
  await first.close();
  let profile = { ...noteProfile, version: 'test.2' };
  let firstPageReprocessed = false;
  const service = open({ pdfNoteModel: { profile: async () => profile,
    async scoreTokens(id, prompts, labels) {
      assert.equal(id, noteProfile.id);
      if (prompts.some(prompt => prompt.includes('第1頁正文'))) firstPageReprocessed = true;
      return focusNoteScores(prompts, labels);
    },
  } });
  const selected = await service.selectLocalFile(source);
  assert.equal((await service.job(id)).status, 'interrupted');
  assert.equal((await service.pdfPage(id, 1)).modelNotes.state, 'completed');
  assert.equal((await service.pdfPage(id, 2)).modelNotes, undefined);
  const resume = { id, selectionId: selected.selectionId, requestId: randomUUID() };
  await assert.rejects(service.resumePdf(resume), /下载并启用/);
  profile = noteProfile;
  await service.resumePdf(resume);
  const completed = await waitFor(service, id, 'completed');
  assert.deepEqual(completed.aiSummary, { checked: 2, fallback: 0 });
  assert.equal(extractionCalls, 1);
  assert.equal(firstPageReprocessed, false);
});

test('legacy GGUF previews and checkpoints remain readable without running their retired provider', async t => {
  const { root, source, originalBytes, open } = await fixture(t);
  const sourceInfo = await inspectLocalConversionSource(source);
  const { file, bytes, mtime, ctime } = sourceInfo;
  const fingerprint = createHash('sha256').update(JSON.stringify([file, bytes, mtime, ctime])).digest('hex');
  const now = new Date().toISOString();
  const sourceLibraryId = randomUUID();
  const historic = { sourceLibraryId, sourceTitle: '旧版自备模型 PDF', sourceFormat: 'PDF', format: 'EPUB', fingerprint,
    ai: { id: randomUUID(), model: '旧版模型' }, aiProvider: 'local', createdAt: now, updatedAt: now };
  const preview = { ...historic, id: randomUUID(), requestId: randomUUID(), status: 'completed', pages: [1] };
  const running = { ...historic, id: randomUUID(), requestId: randomUUID(), status: 'running', pdfWorkspace: true };
  const queued = { ...historic, id: randomUUID(), requestId: randomUUID(), status: 'queued', pages: [1] };
  const saved = { page: 1, total: 1, text: '旧版模型保留的正文。', ocr: true, ai: 'checked' };
  const previewDirectory = path.join(root, 'converted-books', preview.id);
  const workspaces = createPdfWorkspaces(root);
  await mkdir(previewDirectory, { recursive: true });
  await workspaces.initialize(running.id, createHash('sha256').update(originalBytes).digest('hex'), 1);
  await Promise.all([
    writeFile(path.join(root, 'conversions.json'), JSON.stringify({ version: 1, jobs: [preview, running, queued] })),
    writeFile(path.join(previewDirectory, 'preview.json'), JSON.stringify({ pages: [saved], aiSummary: { checked: 1, fallback: 0 } })),
    workspaces.savePage(running.id, saved, { layout: 'horizontal', language: 'auto', ocr: true }, '旧版原始文字。'),
  ]);

  const service = open({ library: {
    async derivedIdForJob() { return null; },
    async conversionSource(id) { return id === sourceLibraryId ? sourceInfo : null; },
  }, aiSettings: { async formatter() { assert.fail('the custom API must not be used for a legacy GGUF job'); } } });
  const oldPreview = await service.job(preview.id);
  assert.equal(oldPreview.aiProvider, 'local');
  assert.equal(oldPreview.aiLocation, 'local');
  assert.equal(oldPreview.aiModel, historic.ai.model);
  await assert.rejects(service.sourceForJupiterPreview(preview.id, 1), /横排 PDF/);
  await assert.rejects(service.start({ previewJobId: preview.id, requestId: randomUUID(), format: 'EPUB' }), /转换参数无效/u);
  await assert.rejects(service.start({ libraryId: sourceLibraryId, requestId: randomUUID(), format: 'EPUB', ai: 'local' }), /旧版自备 GGUF/u);

  const recovered = await service.job(running.id);
  assert.equal(recovered.status, 'interrupted');
  assert.equal(recovered.pageCount, 1);
  assert.match(recovered.error, /重新选择原 PDF/u);
  assert.ok(!recovered.pdfCanResume);
  const skipped = await service.job(queued.id);
  assert.equal(skipped.status, 'interrupted');
  assert.match(skipped.error, /旧版自备 GGUF/u);
  const workspace = await service.pdfWorkspace(running.id);
  assert.equal(workspace.canResume, false);
  assert.equal(workspace.canExport, true);
  assert.equal(workspace.canRerun, true);
  assert.equal((await service.pdfPage(running.id, 1)).rawText, '旧版原始文字。');
  await assert.rejects(service.resumePdf({ id: running.id, requestId: randomUUID() }), /旧版自备 GGUF/u);
});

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
  assert.equal((await second.pdfPage(id, 2)).aiFallback, 'PROVIDER');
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

test('a PDF batch recognizes a normalized range, preserves failed pages and refreshes review flags', async t => {
  const initial = Array.from({ length: 6 }, (_, index) => ({ page: index + 1, total: 6, text: `Original page ${index + 1}`,
    ocr: false, lowConfidence: [] }));
  initial[0].lowConfidence = ['Original'];
  Object.assign(initial[2], { text: '', warning: 'EMPTY' });
  Object.assign(initial[3], { text: '', warning: 'PAGE_READ' });
  const calls = [];
  const { open, source, root } = await fixture(t, async ({ pages, onPage, ocr, layout, pdfLanguage }) => {
    if (!pages) {
      for (const frame of initial.filter(frame => frame.page !== 5)) await onPage(frame);
      throw new Error('fixture deliberately omits page five');
    }
    calls.push({ pages, ocr, layout, pdfLanguage });
    const result = pages.map(page => {
      const frame = initial[page - 1];
      if (page === 2) return { ...frame, text: '', warning: 'EMPTY' };
      if (page === 3 || page === 4) return frame;
      return { ...frame, text: `Recognized page ${page}`, ocr: true, lowConfidence: [] };
    });
    for (const frame of result) await onPage(frame);
    return result;
  });
  const service = open();
  const picked = await service.selectLocalFile(source);
  const { job: full } = await service.start({ selectionId: picked.selectionId, format: 'EPUB', requestId: randomUUID() });
  await waitFor(service, full.id, 'failed');
  const original = await service.pdfPage(full.id, 2);
  await writeFile(path.join(root, 'pdf-pages', full.id, 'page-6.json'), '{ invalid checkpoint');
  assert.deepEqual((await service.pdfWorkspace(full.id)).reviewPages, [1, 4, 5, 6]);
  const request = { id: full.id, requestId: randomUUID(), pages: '2，1、3-4,6', ocr: true, layout: 'vertical-rtl', language: 'zh-Hant' };
  await assert.rejects(service.rerunPdfBatch({ ...request, pages: '1-21' }), /最多重跑 20 页/u);
  await assert.rejects(service.rerunPdfBatch({ ...request, pages: '5-7' }), /核对物理页码/u);
  const { job: batch } = await service.rerunPdfBatch(request);
  assert.equal(batch.format, 'PDF_PAGES');
  assert.equal(batch.pdfJobId, full.id);
  assert.equal(batch.preview, undefined);
  assert.deepEqual(batch.pages, [1, 2, 3, 4, 6]);
  assert.equal((await service.rerunPdfBatch({ ...request, pages: '1-4,6' })).job.id, batch.id);
  await assert.rejects(service.rerunPdfBatch({ ...request, pages: '1-4' }), /其他页面或设置/u);
  await assert.rejects(service.rerunPdfPage({ id: full.id, requestId: request.requestId, page: 2 }), /其他页面或设置/u);
  const result = await waitFor(service, batch.id, 'completed');
  assert.deepEqual(result.succeededPages, [1, 3, 6]);
  assert.deepEqual(result.failedPages, [2, 4]);
  assert.deepEqual(calls, [{ pages: [1, 2, 3, 4, 6], ocr: true, layout: 'vertical-rtl', pdfLanguage: 'zh-Hant' }]);
  assert.deepEqual(await service.pdfPage(full.id, 2), original);
  assert.equal((await service.pdfPage(full.id, 6)).text, 'Recognized page 6');
  assert.deepEqual((await service.pdfWorkspace(full.id)).reviewPages, [4, 5]);
  await assert.rejects(service.start({ previewJobId: batch.id, requestId: randomUUID(), format: 'EPUB' }), /转换参数无效/u);

  const { job: failed } = await service.rerunPdfBatch({ ...request, requestId: randomUUID(), pages: '2,4' });
  const terminal = await waitFor(service, failed.id, 'failed');
  assert.deepEqual(terminal.failedPages, [2, 4]);
  assert.deepEqual(terminal.succeededPages, []);
  assert.match(terminal.error, /已保留此前的结果/u);
});

test('cancelled and interrupted PDF batches retain only attempted results across restart', async t => {
  let saved = Promise.withResolvers();
  const { open, source } = await fixture(t, async ({ pages, onPage, signal }) => {
    if (!pages) {
      for (const frame of initialPages) await onPage(frame);
      return initialPages;
    }
    await onPage({ ...initialPages[0], text: 'Atomically saved before stop.' });
    await onPage({ ...initialPages[1], warning: 'PAGE_READ' });
    const blocker = pause(3000, undefined, { signal });
    saved.resolve();
    await blocker;
    return [];
  });
  const first = open();
  const picked = await first.selectLocalFile(source);
  const { job: full } = await first.start({ selectionId: picked.selectionId, format: 'EPUB', requestId: randomUUID() });
  await waitFor(first, full.id, 'completed');
  const input = { id: full.id, pages: '1-3', requestId: randomUUID() };
  const { job: batch } = await first.rerunPdfBatch(input);
  await saved.promise;
  const active = await first.job(batch.id);
  assert.deepEqual(active.progress, { page: 2, total: 3, currentPage: 2 });
  const { job: cancelled } = await first.cancel({ id: batch.id });
  assert.equal(cancelled.status, 'cancelled');
  assert.deepEqual(cancelled.succeededPages, [1]);
  assert.deepEqual(cancelled.failedPages, [2]);
  await first.close();

  saved = Promise.withResolvers();
  const second = open();
  assert.deepEqual(await second.job(batch.id), cancelled);
  await assert.rejects(second.rerunPdfBatch({ ...input, requestId: randomUUID() }), /重新选择原 PDF/u);
  const { selectionId } = await second.selectLocalFile(source);
  const { job: newBatch } = await second.rerunPdfBatch({ ...input, requestId: randomUUID(), selectionId });
  await saved.promise;
  await second.close();
  const reopened = open();
  const interrupted = await reopened.job(newBatch.id);
  assert.equal(interrupted.status, 'interrupted');
  assert.deepEqual(interrupted.succeededPages, [1]);
  assert.deepEqual(interrupted.failedPages, [2]);
  assert.equal((await reopened.pdfPage(full.id, 1)).text, 'Atomically saved before stop.');
  assert.equal((await reopened.pdfPage(full.id, 2)).text, initialPages[1].text);
  assert.equal((await reopened.pdfPage(full.id, 3)).warning, 'EMPTY');
});

test('restart reconciles batch pages committed by the worker before the job journal was flushed', async t => {
  const { open, source, root } = await fixture(t, async ({ pages, onPage }) => {
    const result = pages ? [initialPages[0], { ...initialPages[1], warning: 'PAGE_READ' }] : initialPages;
    for (const frame of result) await onPage(frame);
    return result;
  });
  const first = open();
  const picked = await first.selectLocalFile(source);
  const { job: full } = await first.start({ selectionId: picked.selectionId, format: 'EPUB', requestId: randomUUID() });
  await waitFor(first, full.id, 'completed');
  const input = { id: full.id, pages: '1,2', requestId: randomUUID() };
  const { job: batch } = await first.rerunPdfBatch(input);
  await waitFor(first, batch.id, 'completed');
  await first.close();
  const historyFile = path.join(root, 'conversions.json');
  const history = JSON.parse(await readFile(historyFile, 'utf8'));
  const saved = history.jobs.find(item => item.id === batch.id);
  saved.status = 'running';
  saved.succeededPages = [];
  assert.deepEqual(saved.failedPages, [2]);
  await writeFile(historyFile, JSON.stringify(history));
  const second = open();
  const result = await second.job(batch.id);
  assert.equal(result.status, 'completed');
  assert.deepEqual(result.succeededPages, [1]);
  assert.deepEqual(result.failedPages, [2]);
  assert.equal((await second.rerunPdfBatch(input)).job.id, batch.id);
});
