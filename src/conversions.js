import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, readdir, rename, rmdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { exportFileNames, writeBookExport } from './book-export.js';
import { convertEbook, writeEpub } from './convert-ebook.js';
import { convertEpubLayout } from './epub-layout.js';
import { bookFormats, bookRoute } from './conversion-routes.js';
import { convertFb2, convertEpubToFb2 } from './convert-fb2.js';
import { convertEpubToAzw3, convertKindleToEpub, kindleUnavailable, kindleWorkerAvailable, kindleWriterUnavailable } from './convert-kindle.js';
import { plannedCorpusFiles, writeCorpusExport } from './corpus-export.js';
import { exportChapterPath, maxExportChapters } from './export-chapter-paths.js';
import { extractPdfPages, maxPdfPages, maxPdfTextBytes, parsePdfPages, pdfLanguages, pdfLayouts, pdfWorkerAvailable, pdfUnavailable,
  PdfWorkerError, renderPdfPage, validPageDetails, validPreviewPages } from './convert-pdf.js';
import { analyzeJupiterNotes, maxJupiterLines } from './jupiter-notes.js';
import { createPdfWorkspaces, findPdfRunningMargins } from './pdf-workspace.js';
import { applyPdfJoins, reflowPdfPages } from './pdf-ai.js';
import { limitDownloadFilename } from './download-name.js';
import { completedExportDirectory, discardStagedExport, exportLocations, hasExportFiles, plannedExportFiles,
  publishExport, selectExportRoot, verifyExportRoot } from './export-destination.js';
import { authorizeRecycle, publishBook, savedBook } from './conversion-output.js';
import { inspectLocalConversionSource } from './local-library.js';
import { atomicJson, safeFilename } from './utils.js';

const exportSources = new Set(['EPUB', 'TXT', 'FB2']);
const kindleSources = new Set(['MOBI', 'AZW3']);
const exportFormats = Object.keys(exportFileNames);
const statuses = new Set(['queued', 'running', 'completed', 'failed', 'cancelled', 'interrupted']);
const idPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const interruptedMessage = '转换已中断，请重新选择源文件并提交。';
const pdfInterruptedMessage = 'PDF 处理已中断，已保存的页面可在「查看逐页结果」中继续查看。';
const legacyLocalAiMessage = '此任务使用了旧版自备 GGUF。请重新选择原 PDF，使用离线规则或自定义 API Key 处理。';
const modelRequired = '请先在「AI配置」下载并启用此版本的本地小模型。';
const modelSources = new Set(['rules', 'api', 'model']);
const maxPreviewManifest = 24 * 1024 * 1024;
const corpusSourceLimit = 20;
const corpusTitle = '批量语料';
const corpusInterruptedMessage = '语料导出已中断，请重新选择书籍并提交。';
const corpusStatKeys = ['sources', 'records', 'filtered', 'duplicates', 'trainRecords', 'validationRecords'];

function isId(value) {
  return typeof value === 'string' && idPattern.test(value);
}

function pending(job) {
  return job.status === 'queued' || job.status === 'running';
}

function resumablePdf(job) {
  return Boolean(job?.pdfWorkspace && job.pageCount && !job.resultLibraryId && !job.needsOcr
    && job.aiProvider !== 'local'
    && ['failed', 'cancelled', 'interrupted'].includes(job.status));
}

function requestJob(jobs, requestId) {
  return jobs.find(job => job.requestId === requestId || job.resumeRequestIds?.includes(requestId));
}

function isPdfPreview(job) {
  return job.format === 'EPUB' && Boolean(job.pages);
}

function supportedOutput(sourceFormat, format, outputLayout) {
  if (outputLayout !== undefined) return sourceFormat === 'EPUB' && format === 'EPUB' && pdfLayouts.has(outputLayout);
  if (format === 'EXPORT') return exportSources.has(sourceFormat) || sourceFormat === 'PDF';
  if (format === 'PDF_PAGE' || format === 'PDF_PAGES') return sourceFormat === 'PDF';
  return Boolean(bookRoute(sourceFormat, format));
}

async function sourceDigest(file, signal) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file, { signal })) hash.update(chunk);
  return hash.digest('hex');
}

function validPageNumber(page, total = maxPdfPages) {
  return Number.isInteger(page) && page >= 1 && page <= total;
}

function canReflowSavedPage(page) {
  return Boolean(page?.text.trim() && page.warning !== 'PAGE_READ' && !page.modelNotes?.notes?.length);
}

function pdfPageRevision(page) {
  return createHash('sha256').update(JSON.stringify(page)).digest('hex');
}

function sourceFingerprint(source) {
  return createHash('sha256').update(JSON.stringify([source.file, source.bytes, source.mtime, source.ctime])).digest('hex');
}

function validAiSummary(summary) {
  return summary && Number.isInteger(summary.checked) && Number.isInteger(summary.fallback)
    && summary.checked >= 0 && summary.fallback >= 0 && summary.checked + summary.fallback <= 3000;
}

function validAnnotationModel(profile) {
  return profile && /^[a-f0-9]{64}$/u.test(profile.id) && typeof profile.model === 'string'
    && profile.model.length > 0 && profile.model.length <= 200
    && typeof profile.version === 'string' && /^[\w.-]{1,80}$/u.test(profile.version);
}

function currentNoteGeometry(frame) {
  if (frame.noteGeometry) return frame.noteGeometry;
  const { lines, boxes } = frame;
  if (!Array.isArray(lines) || !lines.length || lines.length > maxJupiterLines || !Array.isArray(boxes) || boxes.length !== lines.length) return undefined;
  return { lines, boxes };
}

function normalizeExportFormats(formats) {
  if (!Array.isArray(formats) || !formats.length || formats.length > exportFormats.length
      || formats.some(format => !exportFormats.includes(format)) || new Set(formats).size !== formats.length) return null;
  return exportFormats.filter(format => formats.includes(format));
}

function validPlannedFiles(files, expected) {
  return Array.isArray(files) && files.length === expected.length && expected.every(({ format, name }, index) =>
    files[index]?.format === format && files[index].name === name);
}

function validDestination(destination) {
  return isId(destination?.id) && typeof destination.directory === 'string'
    && path.isAbsolute(destination.directory) && !destination.directory.includes('\0') && destination.directory.length <= 4096;
}

function validCorpusOptions(options) {
  return typeof options?.excludeReview === 'boolean' && typeof options.deduplicate === 'boolean'
    && [0, 10, 20].includes(options.validationPercent);
}

function validCorpusSelections(sources, prepared = false) {
  if (!Array.isArray(sources) || sources.length < 2 || sources.length > corpusSourceLimit) return false;
  const keys = new Set();
  return sources.every(source => {
    if (!source || typeof source !== 'object' || Array.isArray(source)
        || Object.keys(source).length !== (prepared ? 2 : 1)) return false;
    const key = Object.hasOwn(source, 'libraryId') ? 'libraryId' : 'pdfJobId';
    if (!Object.hasOwn(source, key) || !isId(source[key])
        || (prepared && !/^[a-f0-9]{64}$/u.test(source.fingerprint))) return false;
    const id = `${key}:${source[key]}`;
    if (keys.has(id)) return false;
    keys.add(id);
    return true;
  });
}

function validCorpusStats(stats, job) {
  return stats && corpusStatKeys.every(key => Number.isSafeInteger(stats[key]) && stats[key] >= 0)
    && stats.sources === job.corpusSources.length && stats.records > 0
    && (job.corpusOptions.validationPercent ? stats.trainRecords > 0 && stats.records === stats.trainRecords + stats.validationRecords
      : stats.trainRecords === 0 && stats.validationRecords === 0);
}

function sameCorpusRequest(job, destinationId, sources, options) {
  return job.format === 'CORPUS' && job.exportDestination.id === destinationId
    && job.corpusSources.length === sources.length && sources.every(({ libraryId, pdfJobId }, index) =>
      job.corpusSources[index].libraryId === libraryId && job.corpusSources[index].pdfJobId === pdfJobId)
    && Object.keys(options).every(key => job.corpusOptions[key] === options[key]);
}

function validCorpusJob(job) {
  return job.sourceFormat === 'MULTI' && job.sourceTitle === corpusTitle && validDestination(job.exportDestination)
    && validCorpusSelections(job.corpusSources, true) && validCorpusOptions(job.corpusOptions)
    && (job.corpusStats === undefined || (job.status !== 'queued' && validCorpusStats(job.corpusStats, job)))
    && (job.status === 'completed' ? job.corpusStats && validPlannedFiles(job.exportFiles, plannedCorpusFiles(job.corpusOptions))
      : job.exportFiles === undefined);
}

function emptyCorpusFiles(job, stats = job.corpusStats) {
  return job.corpusOptions.validationPercent && stats.validationRecords === 0 ? ['validation.jsonl'] : [];
}

async function validCorpusOutput(directory, job, stats = job.corpusStats) {
  const files = plannedCorpusFiles(job.corpusOptions);
  if (!await hasExportFiles(directory, files, undefined, emptyCorpusFiles(job, stats))) return false;
  const manifestFile = path.join(directory, 'manifest.json');
  const info = await lstat(manifestFile);
  if (!info.isFile() || info.size > 128 * 1024) return false;
  const manifest = JSON.parse(await readFile(manifestFile, 'utf8'));
  return manifest?.schema_version === 1 && validPlannedFiles(manifest.files, files)
    && Object.keys(job.corpusOptions).every(key => manifest.options?.[key] === job.corpusOptions[key])
    && corpusStatKeys.every(key => manifest.stats?.[key] === stats[key]);
}

function validExportChapterCount(count) {
  return Number.isInteger(count) && count >= 1 && count <= maxExportChapters;
}

function validExportFields(job) {
  const { exportDestination, exportFormats: formats, exportFiles, exportRecords, pdfMergeAcrossPages, markdownLayout, exportChapterCount } = job;
  if (job.format !== 'EXPORT') {
    return exportDestination === undefined && formats === undefined && exportFiles === undefined
      && exportRecords === undefined && pdfMergeAcrossPages === undefined && markdownLayout === undefined && exportChapterCount === undefined;
  }
  return normalizeExportFormats(formats) && validDestination(exportDestination) && job.resultLibraryId === undefined
    && (pdfMergeAcrossPages === undefined || (pdfMergeAcrossPages === true && job.sourceFormat === 'PDF'))
    && (markdownLayout === undefined || (markdownLayout === 'chapters' && exportSources.has(job.sourceFormat) && formats.includes('markdown')))
    && (exportChapterCount === undefined ? !(markdownLayout && job.status === 'completed')
      : (markdownLayout === 'chapters' && job.status !== 'queued' && validExportChapterCount(exportChapterCount)))
    && (job.status === 'completed' ? validPlannedFiles(exportFiles, plannedExportFiles(formats, markdownLayout)) : exportFiles === undefined)
    && (exportRecords === undefined || (job.status === 'completed' && formats.includes('jsonl')
      && Number.isSafeInteger(exportRecords) && exportRecords > 0));
}

function validRerunBatch(job) {
  const { pages, succeededPages, failedPages } = job;
  if (job.format !== 'PDF_PAGES') return succeededPages === undefined && failedPages === undefined;
  if (!validPreviewPages(pages) || !Array.isArray(succeededPages) || !Array.isArray(failedPages)) return false;
  const attempted = [...succeededPages, ...failedPages];
  return attempted.length <= pages.length && new Set(attempted).size === attempted.length
    && attempted.every(page => pages.includes(page))
    && [succeededPages, failedPages].every(results => results.every((page, index) => index === 0 || page > results[index - 1]))
    && (job.status !== 'queued' || attempted.length === 0)
    && (job.status !== 'completed' || (attempted.length === pages.length && succeededPages.length > 0))
    && (job.status !== 'failed' || (attempted.length === pages.length && succeededPages.length === 0));
}

function validJob(job) {
  if (!isId(job?.id) || !isId(job.requestId) || !statuses.has(job.status)
      || typeof job.createdAt !== 'string' || typeof job.updatedAt !== 'string'
      || (job.error !== undefined && typeof job.error !== 'string')) return false;
  if (job.format === 'CORPUS') return validCorpusJob(job);
  return isId(job.sourceLibraryId)
    && (job.saveTo === undefined || (validDestination(job.saveTo) && bookFormats.includes(job.format) && !job.resultLibraryId && !job.pages))
    && (job.outputName === undefined || (job.saveTo && typeof job.outputName === 'string'
      && job.outputName === path.basename(job.outputName) && !/[\\/:\0]/.test(job.outputName)
      && job.outputName.endsWith('.' + job.format.toLowerCase()) && /^[a-f0-9]{64}$/.test(job.outputDigest)))
    && (job.textOnly === undefined || (job.textOnly === true && job.pdfWorkspace && !job.ocr && !job.ai && !job.annotationModel))
    && supportedOutput(job.sourceFormat, job.format, job.outputLayout) && validExportFields(job) && validRerunBatch(job)
    && (job.azw3Warnings === undefined || (kindleSources.has(job.format) && job.azw3Warnings === true))
    && (job.local === undefined || job.local === true)
    && (job.ocr === undefined || (job.sourceFormat === 'PDF' && job.ocr === true))
    && (job.ai === undefined || (job.sourceFormat === 'PDF' && isId(job.ai?.id)
      && typeof job.ai.model === 'string' && job.ai.model.length > 0 && job.ai.model.length <= 200
      && (job.ai.location === undefined || job.ai.location === 'local' || job.ai.location === 'remote')))
    && (job.aiProvider === undefined || (Boolean(job.ai) && job.aiProvider === 'local'))
    && (job.annotationModel === undefined || (job.pdfWorkspace && !job.ai && job.previewJobId === undefined
      && (job.layout === undefined || job.layout === 'horizontal') && validAnnotationModel(job.annotationModel)))
    && (job.aiSummary === undefined || ((job.ai || job.annotationModel) && validAiSummary(job.aiSummary)))
    && (job.previewTarget === undefined || (isPdfPreview(job) && Boolean(bookRoute('PDF', job.previewTarget))))
    && (job.pages === undefined || (job.sourceFormat === 'PDF' && (isPdfPreview(job) || job.format === 'PDF_PAGES')
      && validPreviewPages(job.pages) && job.resultLibraryId === undefined))
    && (job.pdfWorkspace === undefined || (job.pdfWorkspace === true && job.sourceFormat === 'PDF'
      && bookFormats.includes(job.format) && job.pages === undefined))
    && (job.pageCount === undefined || (job.pdfWorkspace && validPageNumber(job.pageCount)))
    && (job.resumeRequestIds === undefined || (job.pdfWorkspace && Array.isArray(job.resumeRequestIds)
      && job.resumeRequestIds.length > 0 && job.resumeRequestIds.every(isId)))
    && (job.pdfJobId === undefined || (job.sourceFormat === 'PDF' && isId(job.pdfJobId)
      && (job.format === 'PDF_PAGE' || job.format === 'PDF_PAGES' || job.format === 'EXPORT'
        || (job.format === 'EPUB' && !job.pdfWorkspace && !job.pages && !job.previewJobId))))
    && (job.format === 'PDF_PAGE' ? (job.pdfJobId && validPageNumber(job.page)) : job.page === undefined)
    && (job.format !== 'PDF_PAGES' || isId(job.pdfJobId))
    && (job.pdfTimings === undefined || (job.pdfTimings && job.sourceFormat === 'PDF' && bookFormats.includes(job.format)
      && ['extractMs', 'enhanceMs', 'packageMs'].every(key => job.pdfTimings[key] === undefined
        || (Number.isSafeInteger(job.pdfTimings[key]) && job.pdfTimings[key] >= 0))))
    && (job.format !== 'EXPORT' || job.sourceFormat !== 'PDF' || isId(job.pdfJobId))
    && (job.layout === undefined || (job.sourceFormat === 'PDF' && pdfLayouts.has(job.layout)))
    && (job.language === undefined || (job.sourceFormat === 'PDF' && pdfLanguages.has(job.language)))
    && (job.previewJobId === undefined || (job.sourceFormat === 'PDF' && job.pages === undefined && isId(job.previewJobId)))
    && /^[a-f0-9]{64}$/.test(job.fingerprint)
    && typeof job.sourceTitle === 'string' && job.sourceTitle.length <= 500
    && (job.resultLibraryId === undefined || isId(job.resultLibraryId));
}

function present(job) {
  const { id, local, sourceLibraryId, sourceTitle, sourceFormat, format, status, createdAt, updatedAt, resultLibraryId, error,
    pages, layout, language, ocr, ai, aiSummary, aiProvider, annotationModel, outputLayout, exportFormats, exportFiles, exportRecords, markdownLayout,
    pdfWorkspace, pageCount, pdfJobId, page, pdfMergeAcrossPages, succeededPages, failedPages, azw3Warnings } = job;
  const aiLocation = aiProvider === 'local' ? 'local' : ai?.location;
  if (format === 'CORPUS') return { id, sourceTitle, sourceFormat, format, status, createdAt, updatedAt, sourceCount: job.corpusSources.length,
    ...(error && { error }), ...(status === 'completed' && { exportFiles, exportFolder: exportLocations(job).name,
      exportRecords: job.corpusStats.records, corpusStats: job.corpusStats }) };
  return { id, ...(local ? { local } : { sourceLibraryId }), sourceTitle, sourceFormat, format, status, createdAt, updatedAt,
    ...(isPdfPreview(job) && { preview: true, pages, ...(job.previewTarget && { previewTarget: job.previewTarget }) }), ...(format === 'PDF_PAGES' && { pages, succeededPages, failedPages }),
    ...(layout && { layout }), ...(language && { language }), ...(ocr && { ocr }),
    ...(ai && { aiModel: ai.model, ...(aiLocation && { aiLocation }),
      ...(aiProvider && { aiProvider }) }), ...(aiSummary && { aiSummary }),
    ...(annotationModel && { aiModel: annotationModel.model, aiLocation: 'local', aiProvider: 'model', aiVersion: annotationModel.version }),
    ...(outputLayout && { outputLayout }), ...(exportFormats && { exportFormats }),
    ...(markdownLayout && { markdownLayout }),
    ...(pdfMergeAcrossPages && { pdfMergeAcrossPages }),
    ...(pdfWorkspace && pageCount && { pdfWorkspace, pageCount }), ...(pdfJobId && { pdfJobId }), ...(page && { page }),
    ...(exportFiles && { exportFiles, exportFolder: exportLocations(job).name }),
    ...(exportRecords !== undefined && { exportRecords }),
    ...(status === 'completed' && azw3Warnings && { warning: '部分原书排版、链接或媒体在 ' + format + ' 中可能有变化。' }),
    ...(job.saveTo && { fileOnly: true }), ...(job.outputName && { outputName: job.outputName }),
    ...(job.originalStatus && { originalStatus: job.originalStatus }),
    ...(job.textOnly && { textOnly: true }), ...(job.needsOcr && { needsOcr: true }),
    ...(job.pdfTimings && { pdfTimings: job.pdfTimings }),
    ...(resultLibraryId && { resultLibraryId }), ...(error && { error }) };
}

function withStatus(job, status, fields = {}) {
  return { ...job, status, updatedAt: new Date().toISOString(), ...fields };
}

function completedRerunBatch(job, message = '所选 PDF 页面均未重跑成功，已保留此前的结果。') {
  const failedPages = job.pages.filter(page => !job.succeededPages.includes(page));
  return job.succeededPages.length ? withStatus(job, 'completed', { failedPages })
    : withStatus(job, 'failed', { failedPages, error: message });
}

export const epubPdfUnavailable = '请在带有内置排版引擎的桌面版中将 EPUB 转为 PDF。';

export function createConversions({ dataDir, demo, library, onLibraryChange = () => {}, onError = () => {},
  pdfWorkerPath, kindleWorkerPath, kindleWriterPath, epubPdfRenderer, aiSettings, pdfNoteModel, allowExports = false,
  convert = convertEbook, convertAzw3 = convertEpubToAzw3, exportBook = writeBookExport,
  exportCorpus = writeCorpusExport, extractPdf = extractPdfPages, renderPdf = renderPdfPage }) {
  const storage = path.join(dataDir, 'conversions.json');
  const outputRoot = path.join(dataDir, 'converted-books');
  const pdfWorkspaces = createPdfWorkspaces(dataDir);
  let jobs;
  let writes = Promise.resolve();
  let worker, active, closeTask;
  let closing = false;
  let dirty = false;
  let localSelection;
  let destinationSelection;
  const localFiles = new Map();
  const removalGrants = new Map();
  const retrySources = new Map();
  const pdfSources = new Map();
  const imageRequests = new Map();
  const imageAbort = new AbortController();

  function filesFor(job) {
    const directory = path.join(outputRoot, job.id);
    if (isPdfPreview(job)) return { directory, manifest: path.join(directory, 'preview.json'), pages: job.pages };
    const extension = '.' + job.format.toLowerCase();
    const suffix = job.outputLayout === 'vertical-rtl' ? '竖排' : job.outputLayout === 'horizontal' ? '横排' : '转换';
    const filename = limitDownloadFilename(`${safeFilename(job.sourceTitle)} - ${suffix}${extension}`);
    return { directory, staged: path.join(directory, 'pending' + extension), file: path.join(directory, filename) };
  }

  function pageImage(directory, page) {
    return path.join(directory, `page-${page}.jpg`);
  }

  async function readPreview(job) {
    const { manifest, directory } = filesFor(job);
    try {
      const parent = await lstat(directory);
      const info = await lstat(manifest);
      if (!parent.isDirectory() || !info.isFile() || info.size > maxPreviewManifest) return null;
      const { pages, aiSummary } = JSON.parse(await readFile(manifest, 'utf8')) ?? {};
      if (!Array.isArray(pages) || pages.length !== job.pages.length || !pages.every((page, index) =>
        validPageDetails(page) && page.page === job.pages[index] && page.total === pages[0].total)
        || (aiSummary !== undefined && (!job.ai || !validAiSummary(aiSummary)))) return null;
      return { pages, ...(aiSummary && { aiSummary }) };
    } catch (error) {
      if (error instanceof SyntaxError || ['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(error.code)) return null;
      throw error;
    }
  }

  async function discard(files) {
    // Only clean up known paths in a real directory, including after an unclean shutdown.
    const directory = await lstat(files.directory).catch(() => null);
    if (!directory?.isDirectory()) return;
    const names = files.pages ? [files.manifest, ...files.pages.map(page => pageImage(files.directory, page))] : [files.staged, files.file, path.join(files.directory, 'bridge.epub')];
    if (files.pages) {
      const contents = await readdir(files.directory).catch(() => []);
      for (const file of contents) {
        if (file.startsWith('preview.json.') && file.endsWith('.tmp') && isId(file.slice(13, -4))) names.push(path.join(files.directory, file));
      }
    }
    await Promise.all(names.map(file => unlink(file).catch(() => {})));
    await rmdir(files.directory).catch(() => {});
  }

  async function load() {
    if (jobs) return jobs;
    if (demo) return jobs = [];
    let saved;
    try {
      saved = JSON.parse(await readFile(storage, 'utf8'));
      if (saved?.version !== 1 || !Array.isArray(saved.jobs) || !saved.jobs.every(validJob)
          || new Set(saved.jobs.map(job => job.id)).size !== saved.jobs.length) throw new Error();
      const requests = saved.jobs.flatMap(job => [job.requestId, ...(job.resumeRequestIds ?? [])]);
      if (new Set(requests).size !== requests.length) throw new Error();
    } catch (error) {
      if (error.code === 'ENOENT') return jobs = [];
      throw new Error('转换任务记录无法读取，请检查数据目录中的 conversions.json。');
    }
    const needsPageCount = job => job.pdfWorkspace && !job.pageCount && !job.needsOcr;
    if (!saved.jobs.some(job => pending(job) || needsPageCount(job))) return jobs = saved.jobs;
    const recovered = [];
    for (const job of saved.jobs) {
      if (!pending(job)) {
        const pageCount = needsPageCount(job) && (await pdfWorkspaces.metadata(job.id).catch(() => null))?.total;
        recovered.push(pageCount ? { ...job, pageCount } : job);
        continue;
      }
      if (job.format === 'PDF_PAGE') {
        const info = await pdfWorkspaces.metadata(job.pdfJobId).catch(() => null);
        const page = info && await pdfWorkspaces.loadPage(job.pdfJobId, job.page, info.total).catch(() => null);
        recovered.push(page?.updatedBy === job.id ? withStatus(job, 'completed')
          : withStatus(job, 'interrupted', { error: interruptedMessage }));
        continue;
      }
      if (job.format === 'PDF_PAGES') {
        const info = await pdfWorkspaces.metadata(job.pdfJobId).catch(() => null);
        const stored = new Set(job.succeededPages);
        if (info) for (const page of job.pages) {
          if (stored.has(page)) continue;
          const record = await pdfWorkspaces.loadPage(job.pdfJobId, page, info.total).catch(() => null);
          if (record?.updatedBy === job.id) stored.add(page);
        }
        const succeededPages = job.pages.filter(page => stored.has(page));
        const failedPages = job.failedPages.filter(page => !stored.has(page));
        const result = { ...job, succeededPages, failedPages };
        recovered.push(succeededPages.length + failedPages.length === job.pages.length ? completedRerunBatch(result)
          : withStatus(result, 'interrupted', { error: pdfInterruptedMessage }));
        continue;
      }
      if (job.format === 'EXPORT') {
        const locations = exportLocations(job);
        const exportFiles = plannedExportFiles(job.exportFormats, job.markdownLayout);
        const directory = await completedExportDirectory(locations);
        const finished = directory && (!job.markdownLayout || job.exportChapterCount)
          && await hasExportFiles(directory, exportFiles, job.exportChapterCount).catch(() => false);
        await discardStagedExport(locations);
        recovered.push(finished ? withStatus(job, 'completed', { exportFiles })
          : withStatus(job, 'interrupted', { error: interruptedMessage }));
        continue;
      }
      if (job.format === 'CORPUS') {
        const locations = exportLocations(job);
        const directory = job.corpusStats && await completedExportDirectory(locations);
        const finished = directory && await validCorpusOutput(directory, job).catch(() => false);
        await discardStagedExport(locations);
        recovered.push(finished ? withStatus(job, 'completed', { exportFiles: plannedCorpusFiles(job.corpusOptions) })
          : withStatus(job, 'interrupted', { error: corpusInterruptedMessage }));
        continue;
      }
      const preview = isPdfPreview(job) && await readPreview(job);
      const resultLibraryId = isPdfPreview(job) ? null : await library.derivedIdForJob(job.id);
      const pageCount = job.pdfWorkspace && (await pdfWorkspaces.metadata(job.id).catch(() => null))?.total;
      const workspaceFields = pageCount ? { pageCount } : {};
      if (preview || resultLibraryId) recovered.push(withStatus(job, 'completed',
        resultLibraryId ? { resultLibraryId, ...workspaceFields } : preview.aiSummary ? { aiSummary: preview.aiSummary } : {}));
      else {
        await discard(filesFor(job));
        const error = job.aiProvider === 'local' ? legacyLocalAiMessage : pageCount ? pdfInterruptedMessage : interruptedMessage;
        recovered.push(withStatus(job, 'interrupted', { error, ...workspaceFields }));
      }
    }
    if (recovered.some((job, index) => job !== saved.jobs[index])) await atomicJson(storage, { version: 1, jobs: recovered });
    return jobs = recovered;
  }

  function change(work, { keepOnError = false, flush = false } = {}) {
    const operation = writes.then(async () => {
      const current = await load();
      const { next = current, value, afterCommit } = await work(current);
      if (next !== current || (flush && dirty)) {
        try {
          await atomicJson(storage, { version: 1, jobs: next });
          dirty = false;
        } catch (error) {
          if (!keepOnError) throw error;
          dirty = true;
          onError(error);
        }
        jobs = next;
      }
      afterCommit?.();
      return value;
    });
    writes = operation.catch(() => {});
    return operation;
  }

  function replace(current, job, updated) {
    return { next: current.map(item => item.id === job.id ? updated : item), value: updated };
  }

  async function pdfAiPreference(pdfAvailable) {
    const canProcess = pdfAvailable ?? (!demo && await pdfWorkerAvailable(pdfWorkerPath));
    const [source, api, model] = await Promise.all([
      demo ? 'rules' : aiSettings?.getPreference?.().catch(() => 'rules'),
      canProcess && aiSettings?.profile?.().catch(() => null),
      canProcess && pdfNoteModel?.snapshot().catch(() => null),
    ]);
    return { available: canProcess, source: modelSources.has(source) ? source : 'rules', sources: {
      rules: { available: canProcess, location: 'local' },
      api: { available: Boolean(api), model: api?.model || '', location: api?.location || 'remote', ...(api && { revision: api.id }) },
      model: { available: Boolean(model?.available && model.enabled && model.state === 'installed'),
        enabled: Boolean(model?.enabled), model: model?.name || '', location: 'local', state: model?.state || 'unavailable',
        ...(model?.version && { version: model.version }) },
    } };
  }

  async function savePdfAiPreference(input) {
    if (input?.source === 'model') {
      const state = await pdfAiPreference();
      if (!state.sources.model.available) throw new Error(modelRequired);
    }
    await aiSettings.savePreference(input);
    return pdfAiPreference();
  }

  async function requireNoteModel(expected) {
    const profile = await pdfNoteModel?.profile();
    if (!validAnnotationModel(profile) || (expected && (profile.id !== expected.id || profile.version !== expected.version))) {
      throw new Error(modelRequired);
    }
    const { id, model, version } = profile;
    return { id, model, version };
  }

  async function annotatePdfPage(model, frame, signal) {
    signal.throwIfAborted();
    const { version } = model;
    if (!frame.ocr || !frame.text.trim() || frame.layout === 'vertical-rtl') {
      return { ...frame, noteGeometry: undefined, modelNotes: { state: 'skipped', version } };
    }
    const noteGeometry = currentNoteGeometry(frame);
    const { lines, boxes } = noteGeometry ?? {};
    if (!Array.isArray(lines) || lines.join('\n') !== frame.text) {
      const error = '本页缺少可匹配的 OCR 行，已保留正文，可重跑本页。';
      return { ...frame, noteGeometry, modelNotes: { state: 'failed', version, error } };
    }
    const analysisSignal = AbortSignal.any([signal, AbortSignal.timeout(6 * 60_000)]);
    try {
      await requireNoteModel(model);
      const result = await analyzeJupiterNotes(lines, { boxes, signal: analysisSignal,
        score: (prompts, labels, requestSignal) => pdfNoteModel.scoreTokens(model.id, prompts, labels, requestSignal) });
      const modelNotes = { state: 'completed', version, lines, ...result };
      if (Buffer.byteLength(JSON.stringify(modelNotes)) > 512 * 1024) throw new Error('PDF 注释结果超出大小限制。');
      return { ...frame, noteGeometry: undefined, modelNotes };
    } catch (error) {
      signal.throwIfAborted();
      const message = analysisSignal.reason?.name === 'TimeoutError' ? '本页模型识别超时，已保留正文，可重跑本页。'
        : error?.message === modelRequired ? '本地小模型未启用或版本已变更，已保留本页正文。'
        : '本页模型识别失败，已保留正文，可重跑本页。';
      return { ...frame, noteGeometry, modelNotes: { state: 'failed', version, error: message } };
    }
  }

  async function availability() {
    const [pdfAvailable, kindleAvailable, epubAzw3Available] = demo ? [false, false, false]
      : await Promise.all([pdfWorkerAvailable(pdfWorkerPath), kindleWorkerAvailable(kindleWorkerPath), kindleWorkerAvailable(kindleWriterPath)]);
    return { available: !demo, pdfAvailable, kindleAvailable, epubAzw3Available,
      epubPdfAvailable: !demo && typeof epubPdfRenderer === 'function', exportAvailable: !demo && allowExports };
  }

  async function snapshot({ focusJobId } = {}) {
    if (!jobs) await change(() => ({}));
    const formats = await availability();
    const pdfAi = await pdfAiPreference(formats.pdfAvailable);
    return { ...formats, pdfAi,
      ...(pdfAi.sources.api.available && { aiAvailable: true }),
      jobs: jobs.filter(job => !isPdfPreview(job)).filter((job, index, list) => pending(job) || (job.pdfWorkspace && job.pageCount)
        || index >= list.length - 30 || job.id === focusJobId).reverse().map(viewJob) };
  }

  function viewJob(job) {
    return {
      ...present(job), ...(job.status === 'completed' && removalGrants.has(job.id) && !job.originalStatus && { recycling: true }),
      ...(job.status === 'running' && active?.id === job.id && active.progress && { progress: active.progress }),
      ...(resumablePdf(job) && active?.id !== job.id && { pdfCanResume: true }),
    };
  }

  async function job(id) {
    if (!isId(id) || demo) return null;
    const found = await change(current => ({ value: current.find(item => item.id === id) }));
    return found ? viewJob(found) : null;
  }

  async function listMcpJobs({ query = '', status, libraryId, offset = 0, limit = 20 } = {}) {
    if (demo) return { jobs: [], total: 0 };
    const needle = query.normalize('NFKC').trim().toLowerCase();
    return change(current => {
      const matching = current.filter(item => !isPdfPreview(item) && item.sourceLibraryId && !item.local
        && [...bookFormats, 'PDF_PAGES'].includes(item.format)
        && (!status || item.status === status) && (!libraryId || item.sourceLibraryId === libraryId)
        && (!needle || item.id.startsWith(needle) || item.sourceTitle.normalize('NFKC').toLowerCase().includes(needle)));
      const page = matching.reverse().slice(offset, offset + limit).map(viewJob);
      return { value: { jobs: page, total: matching.length } };
    });
  }
  async function selectLocalFile(file) {
    if (demo || closing) return null;
    const source = await inspectLocalConversionSource(file);
    if (!source) throw new Error('无法读取所选文件，请选择可打开的 TXT、EPUB、PDF、FB2、MOBI 或 AZW3 文件。');
    if (closing) return null;
    const selectionId = randomUUID();
    localSelection = { selectionId, source };
    return { selectionId, title: source.title, format: source.format, bytes: source.bytes };
  }

  async function retrySource(id) {
    if (demo || closing || !isId(id)) return null;
    const previous = await change(current => ({ value: current.find(item => item.id === id && item.local && !pending(item)) }));
    const source = previous && await inspectLocalConversionSource(retrySources.get(id));
    if (!source || sourceFingerprint(source) !== previous.fingerprint) return null;
    return selectLocalFile(source.file);
  }

  // Only the native dialog can issue a one-run grant. Never accept a removal
  // flag or an arbitrary file path through the HTTP or MCP conversion API.
  async function startWithRecycle(input, confirm, move) {
    if (demo || closing || !bookFormats.includes(input?.format) || input.pdfJobId || input.pages || input.previewJobId) return null;
    const local = isId(input.selectionId);
    const source = local ? localSelection?.selectionId === input.selectionId && localSelection.source
      : isId(input.libraryId) && await library.resolveTrashable(input.libraryId);
    if (!source || (local && library.indexedFiles().some(file => path.relative(file, source.file) === ''))) {
      throw new Error('原件受书库保护或已变更，请保留原件。');
    }
    const recycle = await authorizeRecycle(source, confirm, file => {
      if (closing || (local && library.indexedFiles().some(indexed => path.relative(indexed, file) === ''))) return false;
      return move(file, input.libraryId, source);
    });
    if (!recycle || closing) return null;
    return start(input, undefined, { fingerprint: sourceFingerprint(source), recycle });
  }

  async function resolveSavedBook(id) {
    if (demo || closing || !isId(id) || !allowExports) return null;
    const found = await change(current => ({ value: current.find(item => item.id === id) }));
    return savedBook(found);
  }

  async function selectExportDirectory(file) {
    if (demo || closing || !allowExports) return null;
    const directory = await selectExportRoot(file);
    if (closing) return null;
    const id = randomUUID();
    destinationSelection = { id, directory };
    return { selectionId: id, label: path.basename(directory) || directory };
  }

  async function openableExportDirectory(id) {
    if (!isId(id) || demo || closing || !allowExports) return null;
    const found = await change(current => ({ value: current.find(item => item.id === id && item.exportFiles) }));
    return found ? completedExportDirectory(exportLocations(found)) : null;
  }

  // Only files produced by a completed, single-book export are eligible. Never
  // enumerate the user's export folder, or pick up arbitrary edits or new files.
  async function syncExports(id, digest, formats) {
    if (demo || closing || !allowExports) return [];
    const records = await change(current => ({ value: current.filter(job => job.format === 'EXPORT'
      && job.status === 'completed' && !job.local && job.sourceLibraryId === id && job.exportSourceDigest === digest)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)) }));
    const results = [];
    for (const kind of formats) {
      const job = records.find(item => item.exportDigests?.[kind]);
      if (!job) continue;
      const directory = await completedExportDirectory(exportLocations(job));
      if (!directory) throw new Error('导出目录已变化。');
      results.push({ kind, file: path.join(directory, exportFileNames[kind]), sha256: job.exportDigests[kind] });
    }
    return results;
  }

  async function readyCorpusPdf(job) {
    if (!job?.pdfWorkspace || !job.pageCount || pending(job)) return null;
    const info = await pdfWorkspaces.overview(job.id).catch(() => null);
    return info?.total === job.pageCount && info.saved.length === info.total ? info : null;
  }

  async function corpusPdfs() {
    if (demo || closing || !allowExports) return { items: [] };
    const recent = await change(current => ({ value: current.filter(job => job.pdfWorkspace && !pending(job)).reverse() }));
    const items = [];
    for (const job of recent) {
      if (closing) break;
      if (await readyCorpusPdf(job)) items.push({ id: job.id, title: job.sourceTitle, pageCount: job.pageCount });
    }
    return { items };
  }

  async function startCorpus({ requestId, destinationId, sources, excludeReview, deduplicate, validationPercent } = {}) {
    if (demo || !allowExports) throw new Error('批量语料导出仅在桌面版可用。');
    const options = { excludeReview, deduplicate, validationPercent };
    if (!isId(requestId) || !isId(destinationId) || !validCorpusOptions(options) || !validCorpusSelections(sources)) {
      throw new Error(`语料导出参数无效，请选择 2–${corpusSourceLimit} 个不同的来源并核对导出选项。`);
    }
    const job = await change(async current => {
      const previous = requestJob(current, requestId);
      if (previous) {
        if (previous.requestId !== requestId || !sameCorpusRequest(previous, destinationId, sources, options)) {
          throw new Error('此转换请求已用于其他书籍或格式，请重新提交。');
        }
        return { value: previous };
      }
      if (closing) throw new Error('程序正在退出。');
      if (current.filter(pending).length >= 20) throw new Error('转换队列已满，请稍后再试。');
      const destination = destinationSelection?.id === destinationId ? destinationSelection : null;
      if (!destination) throw new Error('请重新选择导出目录。');
      const prepared = [];
      for (const { libraryId, pdfJobId } of sources) {
        if (libraryId) {
          const source = await library.conversionSource(libraryId);
          if (!source || !exportSources.has(source.format)) throw new Error('书库来源无法读取或格式不支持，请选择可用的 EPUB、TXT 或 FB2。');
          prepared.push({ libraryId, fingerprint: sourceFingerprint(source) });
        } else {
          const info = await readyCorpusPdf(current.find(item => item.id === pdfJobId));
          if (!info) throw new Error('所选 PDF 的逐页结果尚未齐全，请先核对缺失页面。');
          prepared.push({ pdfJobId, fingerprint: info.sourceDigest });
        }
      }
      if (closing) throw new Error('程序正在退出。');
      const now = new Date().toISOString();
      const created = { id: randomUUID(), requestId, sourceTitle: corpusTitle, sourceFormat: 'MULTI', format: 'CORPUS',
        status: 'queued', createdAt: now, updatedAt: now, exportDestination: destination, corpusSources: prepared,
        corpusOptions: options };
      return { next: [...current, created], value: created, afterCommit: () => {
        if (destinationSelection === destination) destinationSelection = undefined;
      } };
    });
    kick();
    return { job: viewJob(job) };
  }

  async function startBatch({ ids, format, destinationId, exportFormats } = {}) {
    if (!Array.isArray(ids) || !ids.length || ids.length > 20 || !ids.every(isId) || new Set(ids).size !== ids.length) {
      throw new Error('每批请选择 1 到 20 本不同的书。');
    }
    let destination;
    if (format === 'EXPORT') {
      if (!isId(destinationId) || destinationSelection?.id !== destinationId) throw new Error('请重新选择导出目录。');
      destination = destinationSelection;
      destinationSelection = undefined;
    }
    const results = [];
    for (const id of ids) {
      try {
        const source = await library.conversionSource(id);
        if (!source) throw new Error('文件无法读取，请重新关联。');
        let selection = { libraryId: id };
        if (format === 'EXPORT' && source.format === 'PDF') {
          const fingerprint = sourceFingerprint(source);
          const candidates = await change(current => ({ value: current.filter(job => job.sourceLibraryId === id
            && job.pdfWorkspace && job.pageCount && !pending(job) && job.fingerprint === fingerprint).reverse() }));
          let parent;
          for (const candidate of candidates) {
            if (await readyCorpusPdf(candidate)) { parent = candidate; break; }
          }
          if (!parent) throw new Error('请先完成此 PDF 的逐页处理。');
          selection = { pdfJobId: parent.id };
        }
        const { job } = await start({ ...selection, format, requestId: randomUUID(), destinationId, exportFormats }, destination);
        results.push({ id, jobId: job.id });
      } catch (error) { results.push({ id, error: error.message }); }
    }
    return { results };
  }

  async function start({ libraryId, selectionId, previewJobId, previewTarget, pdfJobId, format, requestId, ocr, pages, layout, language, ai, aiSource, aiRevision, outputLayout,
    destinationId, exportFormats: requestedFormats, pdfMergeAcrossPages, markdownLayout, textOnly, addToLibrary } = {}, batchDestination, grant) {
    if (demo) throw new Error('演示书籍无法转换，请使用真实书库。');
    if (ai === 'local') throw new Error(legacyLocalAiMessage);
    const ids = [libraryId, selectionId, pdfJobId].filter(id => id !== undefined);
    const exporting = format === 'EXPORT';
    const rebuilding = format === 'EPUB' && pdfJobId !== undefined;
    const fileOnly = addToLibrary === false;
    const outputFormats = exporting ? normalizeExportFormats(requestedFormats) : null;
    if (ids.length !== 1 || !isId(ids[0]) || !isId(requestId) || ![...bookFormats, 'EXPORT'].includes(format)
        || (addToLibrary !== undefined && (typeof addToLibrary !== 'boolean' || exporting || rebuilding || pages !== undefined))
        || (textOnly !== undefined && (textOnly !== true || exporting || rebuilding || ocr || ai || aiSource || pages || layout || language))
        || (fileOnly && (!allowExports || !isId(destinationId)))
        || (exporting ? (!allowExports || !outputFormats || !isId(destinationId)
          || [ocr, pages, layout, language, ai, aiSource, outputLayout].some(option => option !== undefined))
          : ((!fileOnly && destinationId !== undefined) || requestedFormats !== undefined || (pdfJobId !== undefined && !rebuilding)))
        || (rebuilding && [ocr, pages, layout, language, ai, aiSource, outputLayout].some(option => option !== undefined))
        || (pdfMergeAcrossPages !== undefined && (!exporting || !pdfJobId || typeof pdfMergeAcrossPages !== 'boolean'))
        || (markdownLayout !== undefined && (markdownLayout !== 'chapters' || !outputFormats?.includes('markdown') || pdfJobId !== undefined))
        || (ocr !== undefined && typeof ocr !== 'boolean') || (layout !== undefined && !pdfLayouts.has(layout))
        || (language !== undefined && !pdfLanguages.has(language)) || (ai !== undefined && typeof ai !== 'boolean')
        || (aiSource !== undefined && (!modelSources.has(aiSource) || ai !== undefined))
        || (aiRevision !== undefined && (!isId(aiRevision) || (ai !== true && aiSource !== 'api')))
        || (outputLayout !== undefined && !pdfLayouts.has(outputLayout))
        || pages !== undefined || previewTarget !== undefined || previewJobId !== undefined) {
      throw new Error('转换参数无效，请重新选择源文件。');
    }
    const job = await change(async current => {
      const processedPdf = pdfJobId && current.find(item => item.id === pdfJobId && item.pdfWorkspace && item.pageCount);
      if (pdfJobId && !processedPdf) throw new Error('找不到可用的 PDF 逐页结果。');
      const local = Boolean(selectionId || processedPdf?.local);
      const sourceId = processedPdf?.sourceLibraryId ?? ids[0];
      const forceOcr = Boolean(ocr);
      const sourceLayout = layout ?? 'horizontal';
      const sourceLanguage = language ?? 'auto';
      const useAi = ai === true || aiSource === 'api';
      const useModel = aiSource === 'model';
      const previous = requestJob(current, requestId);
      if (previous) {
        if (previous.requestId !== requestId || previous.sourceLibraryId !== sourceId
            || Boolean(previous.local) !== local || previous.format !== format
            || previous.previewJobId || previous.pages || previous.pdfJobId !== pdfJobId || Boolean(previous.ocr) !== forceOcr
            || Boolean(previous.ai) !== useAi || (aiRevision !== undefined && previous.ai?.id !== aiRevision)
            || Boolean(previous.annotationModel) !== useModel
            || previous.aiProvider === 'local' || previous.outputLayout !== outputLayout
            || Boolean(previous.textOnly) !== Boolean(textOnly) || Boolean(previous.saveTo) !== fileOnly
            || (previous.exportDestination ?? previous.saveTo)?.id !== destinationId || previous.exportFormats?.join(',') !== outputFormats?.join(',')
            || Boolean(previous.pdfMergeAcrossPages) !== Boolean(pdfMergeAcrossPages) || previous.markdownLayout !== markdownLayout
            || (previous.layout ?? 'horizontal') !== sourceLayout || (previous.language ?? 'auto') !== sourceLanguage) {
          throw new Error('此转换请求已用于其他书籍或格式，请重新提交。');
        }
        return { value: previous };
      }
      if (processedPdf && pending(processedPdf)) throw new Error('请等待 PDF 转换任务结束，再使用逐页结果。');
      if (closing) throw new Error('程序正在退出。');
      if (current.filter(pending).length >= 20) throw new Error('转换队列已满，请稍后再试。');
      const selectedDestination = batchDestination ?? ((exporting || fileOnly) && destinationSelection?.id === destinationId ? destinationSelection : null);
      if ((exporting || fileOnly) && !selectedDestination) throw new Error('请重新选择导出目录。');
      const selected = selectionId && localSelection?.selectionId === selectionId ? localSelection : null;
      const pdfIndex = processedPdf && await pdfWorkspaces.overview(processedPdf.id);
      if (processedPdf && (!pdfIndex || pdfIndex.saved.length !== pdfIndex.total)) throw new Error('请先重跑尚未保存的 PDF 页面。');
      const source = processedPdf ? { title: processedPdf.sourceTitle, format: 'PDF' }
        : !local ? await library.conversionSource(sourceId)
        : selected?.source;
      if (!source) throw new Error(local ? '请重新选择本地文件。' : '源文件无法读取，请在书库中检查或重新关联。');
      if (grant && grant.fingerprint !== sourceFingerprint(source)) throw new Error('原件已变更，请重新选择。');
      const pdfOptions = textOnly || forceOcr || useAi || aiSource !== undefined || sourceLayout !== 'horizontal' || sourceLanguage !== 'auto';
      const kindle = kindleSources.has(source.format);
      if (!supportedOutput(source.format, format, outputLayout) || (pdfOptions && source.format !== 'PDF')
          || (exporting && source.format === 'PDF' && !processedPdf)) {
        throw new Error('此书籍不支持所选的转换方式。');
      }
      if (useModel && sourceLayout !== 'horizontal') throw new Error('本地小模型适用于横排 PDF 的全书转换。');
      if (source.format === 'PDF' && !processedPdf && !await pdfWorkerAvailable(pdfWorkerPath)) throw new Error(pdfUnavailable);
      if (kindle && !await kindleWorkerAvailable(kindleWorkerPath)) throw new Error(kindleUnavailable);
      if (format === 'PDF' && typeof epubPdfRenderer !== 'function') throw new Error(epubPdfUnavailable);
      if (kindleSources.has(format) && !await kindleWorkerAvailable(kindleWriterPath)) throw new Error(kindleWriterUnavailable);
      const aiProfile = useAi ? await aiSettings?.profile() : null;
      const annotationModel = useModel ? await requireNoteModel() : null;
      if (useAi && !aiProfile) throw new Error('请先在「AI配置」中保存自定义API Key 配置。');
      if (aiRevision !== undefined && aiProfile?.id !== aiRevision) throw new Error('AI 配置已变更，请确认目前显示的来源和模型后重试。');
      if (closing) throw new Error('程序正在退出。');
      const createdAt = new Date().toISOString();
      // Use the same source ID slot for book and local selections.
      const job = { id: randomUUID(), requestId, sourceLibraryId: sourceId, sourceTitle: source.title, sourceFormat: source.format,
        fingerprint: processedPdf?.fingerprint ?? sourceFingerprint(source), format, status: 'queued', createdAt, updatedAt: createdAt,
        ...(exporting && { exportDestination: selectedDestination, exportFormats: outputFormats }),
        ...(fileOnly && { saveTo: selectedDestination }), ...(textOnly && { textOnly: true }),
        ...(markdownLayout && { markdownLayout }),
        ...(pdfMergeAcrossPages && { pdfMergeAcrossPages }),
        ...(processedPdf && { pdfJobId }), ...(source.format === 'PDF' && !processedPdf && { pdfWorkspace: true }),
        ...(forceOcr && { ocr: true }), ...(local && { local }),
        ...(sourceLayout !== 'horizontal' && { layout: sourceLayout }), ...(sourceLanguage !== 'auto' && { language: sourceLanguage }),
        ...(aiProfile && { ai: aiProfile }),
        ...(annotationModel && { annotationModel }),
        ...(outputLayout && { outputLayout }) };
      return {
        next: [...current, job], value: job,
        afterCommit: () => {
          if (grant) removalGrants.set(job.id, grant);
          if (local && source.file) localFiles.set(job.id, source.file);
          if (selected && localSelection === selected) localSelection = undefined;
          if (selectedDestination && destinationSelection === selectedDestination) destinationSelection = undefined;
        },
      };
    });
    kick();
    return { job: present(job) };
  }

  async function cancel({ id } = {}) {
    if (!isId(id)) throw new Error('转换任务编号无效。');
    const job = await change(current => {
      const found = current.find(item => item.id === id);
      if (!found) throw new Error('找不到转换任务。');
      if (found.status === 'cancelled') return { value: found };
      if (!pending(found)) throw new Error('该转换任务已结束。');
      if (active?.id === id) active.controller.abort();
      return replace(current, found, withStatus(found, 'cancelled'));
    });
    if (active?.id !== id) { localFiles.delete(id); removalGrants.delete(id); }
    return { job: present(job) };
  }

  function resolveSource(job) {
    return job.local ? inspectLocalConversionSource(localFiles.get(job.id)) : library.conversionSource(job.sourceLibraryId);
  }

  const pageDefaults = job => ({ layout: job.layout ?? 'horizontal', language: job.language ?? 'auto', ocr: Boolean(job.ocr) });

  async function workspaceJob(id, { includePending = false } = {}) {
    if (!isId(id) || demo || closing) return null;
    return change(current => ({ value: current.find(item => item.id === id && item.pdfWorkspace
      && item.pageCount && (includePending || !pending(item))) }));
  }

  async function workspaceSource(job) {
    const source = job.local ? await inspectLocalConversionSource(pdfSources.get(job.id)?.file)
      : await library.conversionSource(job.sourceLibraryId);
    return source?.format === 'PDF' ? source : null;
  }

  function knownWorkspaceSource(job, source) {
    if (!source) return false;
    const fingerprint = sourceFingerprint(source);
    return fingerprint === job.fingerprint || fingerprint === pdfSources.get(job.id)?.fingerprint;
  }

  async function pdfWorkspace(id) {
    const job = await workspaceJob(id);
    if (!job) return null;
    const [info, source, available] = await Promise.all([
      pdfWorkspaces.overview(id, { includeReview: true }), workspaceSource(job), pdfWorkerAvailable(pdfWorkerPath),
    ]);
    if (!info) return null;
    return { pageCount: info.total, savedCount: info.saved.length, savedPages: info.saved, reviewPages: info.reviewPages,
      local: Boolean(job.local), defaults: pageDefaults(job),
      canExport: allowExports && info.saved.length === info.total,
      canRebuild: info.saved.length === info.total,
      canRerun: available && Boolean(job.local ? knownWorkspaceSource(job, source) : source),
      canResume: available && resumablePdf(job) && active?.id !== job.id,
      canReselect: available && Boolean(job.local) };
  }

  async function pdfPage(id, page) {
    if (!validPageNumber(page)) return null;
    const job = await workspaceJob(id);
    if (!job || page > job.pageCount) return null;
    const [record, source, available] = await Promise.all([
      pdfWorkspaces.loadPage(id, page, job.pageCount).catch(() => null), workspaceSource(job), pdfWorkerAvailable(pdfWorkerPath),
    ]);
    const imageAvailable = available && knownWorkspaceSource(job, source);
    const { updatedBy, noteGeometry, ...visible } = record ?? { page, total: job.pageCount, text: '', rawText: '', ocr: false, warning: 'PAGE_READ' };
    return { ...visible, saved: Boolean(record), imageAvailable,
      ...(imageAvailable && { image: `/api/conversions/pdf/${id}/${page}.jpg` }) };
  }

  async function pdfAgentPage({ id, page, firstLine = 1 }) {
    const job = await workspaceJob(id);
    if (!job || job.local || !validPageNumber(page, job.pageCount)) return null;
    const record = await pdfWorkspaces.loadPage(id, page, job.pageCount);
    if (!record) return null;
    const lines = record.text.split('\n');
    if (!Number.isSafeInteger(firstLine) || firstLine < 1 || firstLine > lines.length) return null;
    const excerpts = [];
    let size = 0;
    for (let index = firstLine - 1; index < lines.length && excerpts.length < 36 && size < 6000; index++) {
      const max = Math.min(1200, 6000 - size);
      const text = lines[index].slice(0, max);
      size += text.length;
      excerpts.push({ line: index + 1, text, ...(text.length < lines[index].length && { truncated: true }) });
    }
    return { page, revision: pdfPageRevision(record), lines: excerpts, canEnhance: canReflowSavedPage(record),
      ...(record.possibleMargins && { possibleMargins: record.possibleMargins }),
      ...(excerpts.at(-1).line < lines.length && { nextLine: excerpts.at(-1).line + 1 }) };
  }

  async function applyPdfAgentJoins({ id, page, revision, joins }) {
    return change(async current => {
      const parent = current.find(job => job.id === id && !job.local && job.pdfWorkspace && job.pageCount);
      if (!parent || !validPageNumber(page, parent.pageCount)) throw new Error('找不到可增强的 PDF 逐页结果。');
      if (closing || pending(parent) || current.some(job => job.pdfJobId === id && pending(job))) {
        throw new Error('PDF 有正在处理的任务，请结束后重试。');
      }
      const record = await pdfWorkspaces.loadPage(id, page, parent.pageCount);
      if (!canReflowSavedPage(record) || pdfPageRevision(record) !== revision) {
        throw new Error('PDF 页面已变更或不适用，请重新读取该页。');
      }
      const text = applyPdfJoins(record.text, joins, record.possibleMargins);
      if (text !== record.text) {
        await pdfWorkspaces.savePage(id, { ...record, text, enhancedBy: 'agent' },
          { ...pageDefaults(record), ocr: record.forceOcr }, record.rawText);
      }
      return { value: { page, applied: text !== record.text } };
    });
  }

  async function pdfPageImage(id, page) {
    if (!validPageNumber(page)) return null;
    const job = await workspaceJob(id);
    if (!job || page > job.pageCount || !await pdfWorkerAvailable(pdfWorkerPath)) return null;
    const source = await workspaceSource(job);
    if (!knownWorkspaceSource(job, source)) return null;
    const key = `${id}/${page}`;
    if (imageRequests.has(key)) return imageRequests.get(key);
    if (imageRequests.size >= 2 || closing) return null;
    const request = (async () => {
      const previewDirectory = await mkdtemp(path.join(pdfWorkspaces.directory(id), '.image-'));
      const image = pageImage(previewDirectory, page);
      try {
        if (!await renderPdf({ executable: pdfWorkerPath, input: source.file, signal: imageAbort.signal, page, previewDirectory })) return null;
        const [info, original] = await Promise.all([lstat(image), workspaceSource(job)]);
        return info?.isFile() && info.size > 0 && info.size <= 8 * 1024 * 1024
          && original && sourceFingerprint(original) === sourceFingerprint(source) ? await readFile(image) : null;
      } finally {
        await unlink(image).catch(() => {});
        await rmdir(previewDirectory).catch(() => {});
      }
    })().catch(() => null).finally(() => imageRequests.delete(key));
    imageRequests.set(key, request);
    return request;
  }

  async function relinkPdfSource({ id, selectionId } = {}) {
    const job = await workspaceJob(id);
    if (!job?.local || !isId(selectionId) || localSelection?.selectionId !== selectionId) {
      throw new Error('请重新选择原 PDF。');
    }
    const selected = localSelection;
    const source = await inspectLocalConversionSource(selected.source.file);
    const info = await pdfWorkspaces.metadata(id);
    if (!source || source.format !== 'PDF' || !info || await sourceDigest(source.file, imageAbort.signal) !== info.sourceDigest) {
      throw new Error('所选文件与工作区原 PDF 不一致。');
    }
    const original = await inspectLocalConversionSource(source.file);
    if (!original || sourceFingerprint(original) !== sourceFingerprint(source) || closing) throw new Error('原 PDF 已变更，请重新选择。');
    pdfSources.set(id, { file: source.file, fingerprint: sourceFingerprint(source) });
    if (localSelection === selected) localSelection = undefined;
    return pdfWorkspace(id);
  }

  function rerunPdfPage(input = {}) {
    return queuePdfRerun(input, 'PDF_PAGE');
  }

  function rerunPdfBatch(input = {}) {
    return queuePdfRerun(input, 'PDF_PAGES');
  }

  async function enhancePdfWithApi({ id, pages, aiRevision, requestId } = {}) {
    if (demo || closing || !isId(id) || !isId(requestId) || !isId(aiRevision)) {
      throw new Error('PDF 增强参数无效。');
    }
    const selectedPages = parsePdfPages(pages);
    const job = await change(async current => {
      const previous = requestJob(current, requestId);
      if (previous) {
        if (previous.requestId !== requestId || previous.pdfJobId !== id || previous.format !== 'PDF_PAGES'
            || previous.ai?.id !== aiRevision || previous.pages.join(',') !== selectedPages.join(',')) {
          throw new Error('此增强请求已用于其他页面或设置，请重新提交。');
        }
        return { value: previous };
      }
      const parent = current.find(item => item.id === id && item.pdfWorkspace && item.pageCount);
      if (!parent || pending(parent) || selectedPages.at(-1) > parent.pageCount) {
        throw new Error('找不到可增强的 PDF 逐页结果。');
      }
      if (closing || current.filter(pending).length >= 20) throw new Error('转换队列已满，请稍后再试。');
      const profile = await aiSettings?.profile();
      if (profile?.id !== aiRevision) throw new Error('AI 配置已变更，请确认目前显示的来源和模型后重试。');
      const now = new Date().toISOString();
      const next = { id: randomUUID(), requestId, pdfJobId: id, pages: selectedPages, succeededPages: [], failedPages: [],
        format: 'PDF_PAGES', ai: profile, sourceFormat: 'PDF', sourceTitle: parent.sourceTitle, sourceLibraryId: parent.sourceLibraryId,
        fingerprint: parent.fingerprint, ...(parent.local && { local: true }), status: 'queued', createdAt: now, updatedAt: now };
      return { next: [...current, next], value: next };
    });
    kick();
    return { job: viewJob(job) };
  }

  async function queuePdfRerun({ id, page, pages, requestId, ocr, layout, language, selectionId }, format) {
    const batch = format === 'PDF_PAGES';
    if (demo || closing || !isId(id) || !isId(requestId) || (batch ? page !== undefined : !validPageNumber(page) || pages !== undefined)
        || (ocr !== undefined && typeof ocr !== 'boolean') || (layout !== undefined && !pdfLayouts.has(layout))
        || (language !== undefined && !pdfLanguages.has(language)) || (selectionId !== undefined && !isId(selectionId))) {
      throw new Error('PDF 重跑参数无效。');
    }
    const selectedPages = batch ? parsePdfPages(pages) : [page];
    const job = await change(async current => {
      const parent = current.find(item => item.id === id && item.pdfWorkspace && item.pageCount);
      if (!parent || selectedPages.at(-1) > parent.pageCount) throw new Error('找不到所选的 PDF 原页，请核对物理页码。');
      const defaults = pageDefaults(parent);
      const forceOcr = ocr ?? defaults.ocr;
      const pageLayout = layout ?? defaults.layout;
      const pageLanguage = language ?? defaults.language;
      const previous = requestJob(current, requestId);
      if (previous) {
        if (previous.requestId !== requestId || previous.format !== format || previous.pdfJobId !== id || previous.page !== page
            || (batch && previous.pages.join(',') !== selectedPages.join(','))
            || Boolean(previous.ocr) !== forceOcr || previous.layout !== pageLayout || previous.language !== pageLanguage) {
          throw new Error('此重跑请求已用于其他页面或设置，请重新提交。');
        }
        return { value: previous };
      }
      if (pending(parent)) throw new Error('请等待 PDF 转换任务结束，再重跑所选页。');
      if (closing || current.filter(pending).length >= 20) throw new Error('转换任务暂时无法加入队列，请稍后再试。');
      if (!await pdfWorkerAvailable(pdfWorkerPath)) throw new Error(pdfUnavailable);
      const selected = parent.local && selectionId && localSelection?.selectionId === selectionId ? localSelection : null;
      if (selectionId && !selected) throw new Error('请重新选择原 PDF。');
      const source = selected?.source ?? await workspaceSource(parent);
      if (source?.format !== 'PDF') throw new Error(parent.local ? '请重新选择原 PDF。' : '请在书库中重新关联原 PDF。');
      const now = new Date().toISOString();
      const pageFields = batch ? { pages: selectedPages, succeededPages: [], failedPages: [] } : { page };
      const job = { id: randomUUID(), requestId, pdfJobId: id, ...pageFields, format, sourceFormat: 'PDF',
        sourceTitle: parent.sourceTitle, sourceLibraryId: parent.sourceLibraryId, fingerprint: parent.fingerprint,
        layout: pageLayout, language: pageLanguage, ...(forceOcr && { ocr: true }), ...(parent.local && { local: true }),
        status: 'queued', createdAt: now, updatedAt: now };
      return { next: [...current, job], value: job, afterCommit: () => {
        if (job.local) localFiles.set(job.id, source.file);
        if (selected && localSelection === selected) localSelection = undefined;
      } };
    });
    kick();
    return { job: viewJob(job) };
  }

  async function resumePdf({ id, requestId, selectionId } = {}) {
    if (demo || closing || !isId(id) || !isId(requestId) || (selectionId !== undefined && !isId(selectionId))) {
      throw new Error('PDF 继续转换参数无效。');
    }
    function priorRequest(current) {
      const previous = requestJob(current, requestId);
      if (previous && (previous.id !== id || !previous.resumeRequestIds?.includes(requestId))) {
        throw new Error('此请求已用于其他转换，请重新提交。');
      }
      return previous;
    }
    function availableJob(current) {
      const found = current.find(item => item.id === id);
      if (found?.aiProvider === 'local') throw new Error(legacyLocalAiMessage);
      if (!resumablePdf(found) || active?.id === id) throw new Error('此 PDF 暂时无法继续转换，请查看任务状态。');
      return found;
    }
    const initial = await change(current => ({ value: priorRequest(current) ?? availableJob(current) }));
    if (initial.resumeRequestIds?.includes(requestId)) return { job: viewJob(initial) };
    if (!await pdfWorkerAvailable(pdfWorkerPath)) throw new Error(pdfUnavailable);
    const selected = initial.local && selectionId && localSelection?.selectionId === selectionId ? localSelection : null;
    if (selectionId && !selected) throw new Error('请重新选择原 PDF。');
    const source = selected ? await inspectLocalConversionSource(selected.source.file) : await workspaceSource(initial);
    if (source?.format !== 'PDF') throw new Error(initial.local ? '请重新选择原 PDF。' : '请在书库中重新关联原 PDF。');
    const info = await pdfWorkspaces.metadata(id).catch(() => null);
    if (!info || info.total !== initial.pageCount) throw new Error('已保存的 PDF 工作区无法读取。');
    if (!knownWorkspaceSource(initial, source)) {
      const digest = await sourceDigest(source.file, imageAbort.signal).catch(() => null);
      if (!digest) throw new Error('无法读取原 PDF，请重新选择原文件。');
      if (digest !== info.sourceDigest) throw new Error('所选文件与工作区原 PDF 不一致。');
    }
    const job = await change(async current => {
      const previous = priorRequest(current);
      if (previous) return { value: previous };
      const found = availableJob(current);
      if (closing || current.filter(pending).length >= 20) throw new Error('转换任务暂时无法加入队列，请稍后再试。');
      const original = selected ? await inspectLocalConversionSource(source.file) : await workspaceSource(found);
      const fingerprint = sourceFingerprint(source);
      if (!original || sourceFingerprint(original) !== fingerprint) throw new Error('原 PDF 已变更，请重新选择原文件。');
      const resumeRequestIds = [...(found.resumeRequestIds ?? []), requestId];
      const resultLibraryId = await library.derivedIdForJob(id);
      if (resultLibraryId) {
        return replace(current, found, withStatus(found, 'completed', { resultLibraryId, error: undefined, resumeRequestIds }));
      }
      if (found.annotationModel) await requireNoteModel(found.annotationModel);
      const updated = withStatus(found, 'queued', { fingerprint, error: undefined, aiSummary: undefined, resumeRequestIds });
      // A continuation keeps its original ID but follows tasks that are already queued.
      return { next: [...current.filter(item => item.id !== id), updated], value: updated, afterCommit: () => {
        if (found.local) localFiles.set(id, source.file);
        pdfSources.set(id, { file: source.file, fingerprint });
        if (selected && localSelection === selected) localSelection = undefined;
      } };
    });
    kick();
    return { job: viewJob(job) };
  }

  async function runPdfRerun(job, signal) {
    const batch = job.format === 'PDF_PAGES';
    let message = '原 PDF 已变更或无法读取，请重新选择原文件。';
    try {
      const parent = await workspaceJob(job.pdfJobId, { includePending: true });
      const info = parent && await pdfWorkspaces.metadata(parent.id);
      if (info && job.ai) {
        message = await runPdfApiEnhancement(job, info, signal);
        return;
      }
      const source = parent && await resolveSource(job);
      if (!info || source?.format !== 'PDF') throw new Error();
      if (!knownWorkspaceSource(parent, source) && await sourceDigest(source.file, signal) !== info.sourceDigest) {
        throw new Error();
      }
      const fingerprint = sourceFingerprint(source);
      const annotationModel = job.layout === 'horizontal' ? parent.annotationModel : undefined;
      message = batch ? undefined : '无法重跑所选 PDF 页。';
      async function processPage(page, frame) {
        signal.throwIfAborted();
        if (!validPageNumber(page, info.total)) throw new Error();
        const valid = validPageDetails(frame) && frame.warning !== 'PAGE_READ' && frame.page === page && frame.total === info.total;
        const result = annotationModel && valid ? await annotatePdfPage(annotationModel, frame, signal) : frame;
        const original = await resolveSource(job);
        if (!original || sourceFingerprint(original) !== fingerprint) {
          message = '重跑时原 PDF 已变更，请重新选择原文件。';
          throw new Error();
        }
        const updated = await change(async current => {
          const found = current.find(item => item.id === job.id);
          if (!pending(found) || signal.aborted || closing) return {};
          let error;
          if (!valid) {
            error = `第 ${page} 页无法识别，已保留此前的结果。`;
          } else {
            try {
              const saved = frame.text.trim() ? null : await pdfWorkspaces.loadPage(parent.id, page, info.total).catch(error => {
                if (error.code) throw error;
                return null;
              });
              if (saved?.text.trim()) error = `第 ${page} 页未识别到文字，已保留此前的结果。`;
              else {
                if (signal.aborted || closing) return {};
                await pdfWorkspaces.savePage(parent.id, result, pageDefaults(job), frame.text, job.id);
                pdfSources.set(parent.id, { file: source.file, fingerprint });
              }
            } catch {
              error = '无法保存重跑结果，请检查应用数据目录。';
              if (batch) message ??= error;
            }
          }
          if (!batch) return replace(current, found, error ? withStatus(found, 'failed', { error }) : withStatus(found, 'completed'));
          const target = error ? 'failedPages' : 'succeededPages';
          return replace(current, found, withStatus(found, 'running', { [target]: [...found[target], page] }));
        }, { keepOnError: true });
        if (batch && updated) active.progress = { page: updated.succeededPages.length + updated.failedPages.length,
          total: job.pages.length, currentPage: page };
      }
      const options = { executable: pdfWorkerPath, input: source.file, signal, ocr: job.ocr,
        layout: job.layout, pdfLanguage: job.language, continueOnPageError: true,
        ...(annotationModel && { includeNoteGeometry: true }) };
      if (batch) {
        let index = 0;
        active.progress = { page: 0, total: job.pages.length };
        if (annotationModel) {
          const frames = await extractPdf({ ...options, pages: job.pages, onProgress: progress => { active.progress = progress; } });
          for (const frame of frames) await processPage(job.pages[index++], frame);
        } else await extractPdf({ ...options, pages: job.pages, onPage: frame => processPage(job.pages[index++], frame) });
      } else {
        const [frame] = await extractPdf({ ...options, pages: [job.page], onProgress: progress => { active.progress = progress; } });
        await processPage(job.page, frame);
      }
    } catch (error) {
      if (batch && error instanceof PdfWorkerError) message ??= error.message;
    } finally {
      try {
        await change(current => {
          const found = current.find(item => item.id === job.id);
          if (!pending(found)) return {};
          if (!closing && !signal.aborted) return replace(current, found,
            batch ? completedRerunBatch(found, message) : withStatus(found, 'failed', { error: message }));
          const terminal = closing ? withStatus(found, 'interrupted', { error: pdfInterruptedMessage }) : withStatus(found, 'cancelled');
          return replace(current, found, terminal);
        }, { keepOnError: true });
      } finally { localFiles.delete(job.id); }
    }
  }

  async function runPdfApiEnhancement(job, info, signal) {
    const formatter = await aiSettings.formatter(job.ai.id);
    active.progress = { phase: 'ai', page: 0, total: job.pages.length };
    for (const [index, number] of job.pages.entries()) {
      signal.throwIfAborted();
      const page = await pdfWorkspaces.loadPage(job.pdfJobId, number, info.total).catch(() => null);
      let updated = null;
      if (canReflowSavedPage(page)) {
        const result = await reflowPdfPages([page], { formatter, language: page.language, signal });
        if (result.aiSummary.fallback === 0) updated = result.pages[0];
      }
      await change(async current => {
        const found = current.find(item => item.id === job.id);
        if (!pending(found) || signal.aborted || closing) return {};
        if (updated) await pdfWorkspaces.savePage(job.pdfJobId, { ...updated, enhancedBy: 'api' },
          { ...pageDefaults(page), ocr: page.forceOcr }, page.rawText, job.id);
        const target = updated ? 'succeededPages' : 'failedPages';
        return replace(current, found, withStatus(found, 'running', { [target]: [...found[target], number] }));
      }, { keepOnError: true });
      active.progress = { phase: 'ai', page: index + 1, total: job.pages.length, currentPage: number };
    }
    return '所选页面均未增强成功，已保留此前的结果。请检查 API 配置或选择有文字且无已识别注释的页面。';
  }

  async function sourceForJupiterPreview(id, page) {
    const job = await workspaceJob(id);
    if (!job || job.status !== 'completed' || !validPageNumber(page, job.pageCount) || job.layout === 'vertical-rtl') {
      throw new Error('请选择已完成转换的横排 PDF 页面。');
    }
    const record = await pdfWorkspaces.loadPage(id, page, job.pageCount);
    if (!record?.text.trim()) throw new Error('此页没有可识别的正文。');
    const source = await workspaceSource(job);
    if (!knownWorkspaceSource(job, source)) throw new Error('请重新关联原 PDF。');
    return source.file;
  }

  async function convertPdfWorkspace(job, source, { onProgress, ...options }) {
    const { signal } = options;
    const extractionStart = performance.now();
    const digest = await sourceDigest(source.file, signal);
    const defaults = pageDefaults(job);
    const checkpoint = job.resumeRequestIds ? await pdfWorkspaces.metadata(job.id) : null;
    if (job.resumeRequestIds && (!checkpoint || checkpoint.sourceDigest !== digest || checkpoint.total !== job.pageCount)) {
      throw new Error('所选文件与工作区原 PDF 不一致。');
    }
    const { saved, missing } = checkpoint ? await pdfWorkspaces.checkpoints(job.id, checkpoint, signal) : { saved: [] };
    let textBytes = saved.reduce((bytes, page) => bytes + Buffer.byteLength(page.rawText), 0);
    if (textBytes > maxPdfTextBytes) throw new Error('PDF 提取的文字超过 64 MB，请拆分后转换。');
    let pageCount = checkpoint?.total;
    if (pageCount) onProgress({ phase: 'ocr', page: saved.length, total: pageCount });
    const annotationModel = job.annotationModel;
    let extracted = [];
    if (!missing || missing.length > 0) {
      const written = [];
      try {
        extracted = await extractPdf({ ...options, pages: missing, continueOnPageError: true,
          ...(annotationModel && { includeNoteGeometry: true }),
          onProgress: progress => onProgress({ phase: 'ocr', page: saved.length + progress.page, total: pageCount ?? progress.total }),
          async onPage(frame) {
            if (pageCount === undefined) {
              await pdfWorkspaces.initialize(job.id, digest, frame.total, source);
              pageCount = frame.total;
            }
            if (frame.total !== pageCount) throw new Error('PDF 页数已变更，请重新选择源文件。');
            textBytes += Buffer.byteLength(frame.text);
            if (textBytes > maxPdfTextBytes) throw new Error('PDF 提取的文字超过 64 MB，请拆分后转换。');
            const noteGeometry = annotationModel ? currentNoteGeometry(frame) : undefined;
            await pdfWorkspaces.savePage(job.id, noteGeometry ? { ...frame, noteGeometry } : frame, defaults);
            written.push(frame.page);
          },
        });
      } catch (error) {
        // A text-only pass that hits a scanned page must restart as a new OCR task.
        // Remove only this fresh pass's intermediate files, never a resumed workspace.
        if (error.reason === 'OCR_REQUIRED' && !checkpoint && pageCount) {
          await pdfWorkspaces.invalidate(job.id).catch(() => {});
          await pdfWorkspaces.discardPages(job.id, written).catch(() => {});
          await rmdir(pdfWorkspaces.directory(job.id)).catch(() => {});
          pageCount = undefined;
        }
        throw error;
      } finally {
        const original = await resolveSource(job).catch(() => null);
        if (!original || sourceFingerprint(original) !== job.fingerprint) {
          if (checkpoint) {
            await pdfWorkspaces.discardPages(job.id, written).catch(() => pdfWorkspaces.invalidate(job.id));
          } else if (pageCount) await pdfWorkspaces.invalidate(job.id);
          throw new Error('识别期间原 PDF 已变更，请重新选择源文件。');
        }
      }
    }
    const pages = [...saved, ...extracted].sort((a, b) => a.page - b.page);
    const failedPage = pages.find(frame => frame.warning === 'PAGE_READ');
    if (failedPage) throw new Error(`PDF 第 ${failedPage.page} 页无法识别，请在「查看逐页结果」中重跑该页。`);
    if (!pages.some(frame => frame.text)) throw new Error('没有识别到可转换的文字，请在「查看逐页结果」中检查扫描件。');
    const margins = findPdfRunningMargins(pages);
    for (const frame of pages) {
      signal.throwIfAborted();
      const next = margins.get(frame.page);
      if (!next?.length && !frame.possibleMargins?.length) continue;
      frame.possibleMargins = next;
      await pdfWorkspaces.savePage(job.id, frame, { layout: frame.layout ?? defaults.layout, language: frame.language ?? defaults.language,
        ocr: frame.forceOcr ?? defaults.ocr }, frame.rawText ?? frame.text, frame.updatedBy);
    }
    const extractMs = Math.round(performance.now() - extractionStart);
    const enhancementStart = performance.now();
    let aiSummary;
    if (annotationModel) {
      aiSummary = { checked: 0, fallback: 0 };
      onProgress({ phase: 'notes', page: 0, total: pages.length });
      for (const [index, frame] of pages.entries()) {
        signal.throwIfAborted();
        const savedNotes = frame.modelNotes;
        const reusable = savedNotes?.version === annotationModel.version && ['completed', 'skipped'].includes(savedNotes.state);
        if (!reusable) {
          pages[index] = await annotatePdfPage(annotationModel, frame, signal);
          const pageOptions = { layout: frame.layout ?? defaults.layout, language: frame.language ?? defaults.language,
            ocr: frame.forceOcr ?? defaults.ocr };
          await pdfWorkspaces.savePage(job.id, pages[index], pageOptions, frame.rawText ?? frame.text, frame.updatedBy);
        }
        const state = pages[index].modelNotes?.state;
        if (state === 'completed') aiSummary.checked++;
        else if (state === 'failed') aiSummary.fallback++;
        onProgress({ phase: 'notes', page: index + 1, total: pages.length });
      }
    } else if (job.ai) {
      const pendingPages = pages.filter(page => page.text && !page.ai && !page.updatedBy);
      let selectedFormatter;
      const formatter = { async complete(input) {
        selectedFormatter ??= await aiSettings.formatter(job.ai.id);
        return selectedFormatter.complete(input);
      } };
      if (pendingPages.length) {
        await reflowPdfPages(pendingPages, { formatter, language: options.pdfLanguage || options.language, signal, onProgress,
          async onPage(frame, originalPage) {
            if (frame.ai) await pdfWorkspaces.savePage(job.id, frame, defaults, originalPage.rawText ?? originalPage.text);
            pages[frame.page - 1] = frame;
          },
        });
      }
      aiSummary = { checked: 0, fallback: 0 };
      for (const frame of pages) if (frame.ai) aiSummary[frame.ai]++;
    }
    const enhanceMs = annotationModel || job.ai ? Math.round(performance.now() - enhancementStart) : undefined;
    const packageStart = performance.now();
    onProgress({ phase: 'package', page: pageCount, total: pageCount });
    await writePdfEpub(pages, { ...options, language: options.pdfLanguage || source.language });
    const pdfTimings = { extractMs, ...(enhanceMs !== undefined && { enhanceMs }), packageMs: Math.round(performance.now() - packageStart) };
    return { aiSummary, pageCount, pdfTimings };
  }

  async function writePdfEpub(pages, { output, title, author, language, signal }) {
    const unreadable = pages.find(frame => frame.warning === 'PAGE_READ');
    if (unreadable) throw new Error(`PDF 第 ${unreadable.page} 页无法识别，请先重跑该页。`);
    if (!pages.some(frame => frame.text.trim())) throw new Error('没有识别到可用于生成 EPUB 的文字。');
    const hasChapters = pages.filter(frame => frame.chapter).length >= 2;
    const sections = [];
    for (const frame of pages) {
      if (!hasChapters || frame.chapter || !sections.length) {
        sections.push({ label: frame.chapter || (hasChapters ? '卷首' : `第 ${frame.page} 页`), sourcePages: [] });
      }
      sections.at(-1).sourcePages.push({ page: frame.page, text: frame.text,
        ...(frame.modelNotes?.state === 'completed' && { annotations: frame.modelNotes }) });
    }
    await writeEpub(output, sections, { title, author, language, signal });
  }

  async function* loadCorpusSources(job, signal) {
    for (const { libraryId, pdfJobId, fingerprint } of job.corpusSources) {
      signal.throwIfAborted();
      if (libraryId) {
        const source = await library.conversionSource(libraryId);
        const missing = '所选书籍的文件已移动、修改或无法读取，请重新选择来源。';
        if (!source || !exportSources.has(source.format) || sourceFingerprint(source) !== fingerprint) throw new Error(missing);
        const digest = await sourceDigest(source.file, signal);
        const workKey = await library.conversionWorkKey?.(libraryId);
        yield { input: source.file, sourceFormat: source.format, sourceDigest: digest, workKey,
          title: source.title, author: source.author, language: source.language };
        const original = await library.conversionSource(libraryId);
        if (!original || sourceFingerprint(original) !== fingerprint) throw new Error(missing);
      } else {
        const parent = await workspaceJob(pdfJobId);
        const info = await readyCorpusPdf(parent);
        if (!info || info.sourceDigest !== fingerprint) throw new Error('所选 PDF 的逐页结果已变化或不齐全，请重新选择来源。');
        const pdfPages = await pdfWorkspaces.loadPages(pdfJobId, info, signal);
        const workKey = parent.local ? `conversion:${parent.id}` : await library.conversionWorkKey?.(parent.sourceLibraryId);
        yield { sourceFormat: 'PDF', sourceDigest: info.sourceDigest, title: parent.sourceTitle, author: info.author, language: info.language,
          pdfPages, workKey };
      }
    }
  }

  async function runCorpusExport(job, signal) {
    const locations = exportLocations(job);
    let ownsDirectory = false;
    let published = false;
    let message = '无法创建语料导出目录，请检查所选目录。';
    try {
      signal.throwIfAborted();
      await verifyExportRoot(locations);
      await mkdir(locations.staged);
      ownsDirectory = true;
      message = '无法读取所选书籍或保存语料，请检查书库和导出目录。';
      let result;
      try {
        result = await exportCorpus({ sources: loadCorpusSources(job, signal), total: job.corpusSources.length,
          options: job.corpusOptions, directory: locations.staged, signal, onProgress: progress => { active.progress = progress; } });
      } catch (error) {
        if (!error.code && typeof error.message === 'string') message = error.message.replaceAll(locations.root, '所选目录')
          .replaceAll(dataDir, '应用数据目录');
        throw error;
      }
      const { files, stats } = result;
      message = '语料导出结果不完整，请重新提交。';
      if (!validCorpusStats(stats, job) || !validPlannedFiles(files, plannedCorpusFiles(job.corpusOptions))
          || !await validCorpusOutput(locations.staged, job, stats)) throw new Error();
      const prepared = await change(current => {
        const found = current.find(item => item.id === job.id);
        if (found.status !== 'running' || signal.aborted || closing) return {};
        return replace(current, found, { ...found, corpusStats: stats });
      });
      if (!prepared) return;
      message = '无法发布语料导出结果，请检查所选目录。';
      await change(async current => {
        const found = current.find(item => item.id === job.id);
        if (found.status !== 'running' || signal.aborted || closing) return {};
        try { await publishExport(locations, files, undefined, emptyCorpusFiles(job, stats)); }
        catch (error) { if (!error.code) message = error.message; throw error; }
        published = true;
        return replace(current, found, withStatus(found, 'completed', { exportFiles: files }));
      }, { keepOnError: true });
    } catch {
      await change(current => {
        const found = current.find(item => item.id === job.id);
        if (!pending(found)) return {};
        const status = closing ? 'interrupted' : signal.aborted ? 'cancelled' : 'failed';
        const error = status === 'interrupted' ? corpusInterruptedMessage : status === 'failed' ? message : undefined;
        return replace(current, found, withStatus(found, status, { error }));
      }, { keepOnError: true });
    } finally {
      if (ownsDirectory && !published) await discardStagedExport(locations);
    }
  }

  async function run(job, signal) {
    if (job.format === 'CORPUS') return runCorpusExport(job, signal);
    if (job.format === 'PDF_PAGE' || job.format === 'PDF_PAGES') return runPdfRerun(job, signal);
    const exporting = job.format === 'EXPORT';
    const files = exporting ? exportLocations(job) : filesFor(job);
    let ownsDirectory = false;
    let published = false;
    let needsOcr = false;
    let aiSummary;
    let pdfTimings;
    let pageCount = job.pageCount;
    let workspaceSourceFile;
    let exportResult;
    let exportSourceDigest;
    const exportDigests = {};
    let exportChapterCount;
    let azw3Warnings;
    let message = '源文件已变更或无法读取，请重新选择源文件并提交。';
    try {
      const savedPdf = job.pdfJobId && await pdfWorkspaces.metadata(job.pdfJobId);
      if (job.pdfJobId && !savedPdf) throw new Error();
      const source = savedPdf ? { title: job.sourceTitle, author: savedPdf.author, language: savedPdf.language, format: 'PDF' }
        : await resolveSource(job);
      if (!source || (!savedPdf && sourceFingerprint(source) !== job.fingerprint)) throw new Error();
      if (job.pdfWorkspace) workspaceSourceFile = source.file;
      signal.throwIfAborted();
      message = exporting ? '无法创建导出文件，请检查所选目录的权限和可用空间。' : '无法创建转换文件，请检查数据目录的权限和可用空间。';
      if (exporting) await verifyExportRoot(files);
      else {
        await mkdir(outputRoot, { recursive: true });
        if (job.resumeRequestIds) await discard(files);
      }
      await mkdir(exporting ? files.staged : files.directory);
      ownsDirectory = true;
      try {
        const bridge = bookRoute(job.sourceFormat, job.format)?.length === 3
          ? path.join(files.directory, 'bridge.epub') : null;
        const options = { input: source.file, output: bridge || files.staged, signal, title: source.title, author: source.author, language: source.language };
        if (exporting) {
          const digest = savedPdf ? savedPdf.sourceDigest : await sourceDigest(source.file, signal);
          exportSourceDigest = digest;
          const pdfPages = savedPdf ? await pdfWorkspaces.loadPages(job.pdfJobId, savedPdf, signal) : undefined;
          exportResult = await exportBook({ ...options, sourceFormat: source.format, sourceDigest: digest,
            formats: job.exportFormats, directory: files.staged, pdfPages, pdfMergeAcrossPages: job.pdfMergeAcrossPages,
            markdownLayout: job.markdownLayout });
          if (!validPlannedFiles(exportResult.files, plannedExportFiles(job.exportFormats, job.markdownLayout)) || (job.exportFormats.includes('jsonl')
              && (!Number.isSafeInteger(exportResult.records) || exportResult.records < 1))) {
            throw new Error('导出结果不完整，请重新提交。');
          }
          if (job.markdownLayout) {
            const { markdownChapters } = exportResult;
            if (!Array.isArray(markdownChapters) || !validExportChapterCount(markdownChapters.length)
                || !markdownChapters.every((file, index) => file === exportChapterPath(index + 1))) {
              throw new Error('导出的章节文件清单不完整，请重新提交。');
            }
            exportChapterCount = markdownChapters.length;
          }
          if (!job.local) {
            for (const { format, name } of exportResult.files) {
              if (name !== exportFileNames[format]) continue;
              const output = path.join(files.staged, name);
              if (!(await lstat(output)).isFile()) throw new Error('导出文件无效。');
              exportDigests[format] = await sourceDigest(output, signal);
            }
          }
        } else if (savedPdf) {
          const packageStart = performance.now();
          const pdfPages = await pdfWorkspaces.loadPages(job.pdfJobId, savedPdf, signal);
          const parent = await workspaceJob(job.pdfJobId);
          await writePdfEpub(pdfPages, { ...options, language: parent?.language || options.language });
          pdfTimings = { packageMs: Math.round(performance.now() - packageStart) };
        } else if (job.sourceFormat === 'PDF') {
          const pdfOptions = { ...options, executable: pdfWorkerPath, textOnly: job.textOnly, ocr: job.ocr, layout: job.layout, pdfLanguage: job.language,
            onProgress: progress => { active.progress = progress; } };
          ({ aiSummary, pageCount, pdfTimings } = await convertPdfWorkspace(job, source, pdfOptions));
        } else if (job.outputLayout) await convertEpubLayout({ ...options, layout: job.outputLayout });
        else if (job.sourceFormat === 'FB2') await convertFb2(options);
        else if (kindleSources.has(job.sourceFormat)) {
          await convertKindleToEpub({ ...options, format: job.sourceFormat, workerPath: kindleWorkerPath });
        } else if (job.sourceFormat === 'TXT') await convert(options);

        if (!exporting && job.format !== 'EPUB') {
          signal.throwIfAborted();
          const encodeStart = performance.now();
          if (bridge) active.progress = { stage: 'encode', target: job.format };
          const final = { ...options, input: bridge || source.file, output: files.staged };
          if (job.format === 'PDF') await epubPdfRenderer(final);
          else if (kindleSources.has(job.format)) {
            const result = await convertAzw3({ ...final, workerPath: kindleWriterPath, format: job.format });
            azw3Warnings = result.hasWarnings;
          } else if (job.format === 'FB2') await convertEpubToFb2(final);
          else await convert(final);
          if (pdfTimings) pdfTimings.packageMs += Math.round(performance.now() - encodeStart);
          if (bridge) await unlink(bridge);
        }
      } catch (error) {
        needsOcr = error.reason === 'OCR_REQUIRED';
        if (!exporting || !error.code) {
          message = (source.file ? error.message.replaceAll(source.file, source.filename || path.basename(source.file)) : error.message)
            .replaceAll(exporting ? files.root : files.directory, exporting ? '所选导出目录' : '转换数据目录')
            .replaceAll(dataDir, '应用数据目录');
        }
        throw error;
      }
      message = '转换期间源文件已变更，请重新提交。';
      if (!savedPdf) {
        const original = await resolveSource(job);
        if (!original || sourceFingerprint(original) !== job.fingerprint) throw new Error();
      }
      message = exporting ? '无法发布导出结果，请检查所选目录。' : '转换结果无法登记到书库，请检查输出文件和数据目录。';
      if (job.saveTo) message = '无法保存转换文件，请检查保存位置和磁盘空间。';
      if (exportChapterCount || azw3Warnings) {
        // Save result metadata before publication so recovery can reconstruct the completed job.
        await change(current => {
          const found = current.find(item => item.id === job.id);
          if (found.status !== 'running' || signal.aborted || closing) return {};
          return replace(current, found, { ...found, ...(exportChapterCount && { exportChapterCount }),
            ...(azw3Warnings && { azw3Warnings: true }) });
        });
      }
      const grant = removalGrants.get(job.id);
      const checksum = grant && await sourceDigest(files.staged, signal);
      const completed = await change(async current => {
        const found = current.find(item => item.id === job.id);
        if (!pending(found) || signal.aborted || closing) {
          if (pageCount && (!pending(found) || closing)) {
            return replace(current, found, found.status === 'cancelled' ? { ...found, pageCount }
              : withStatus(found, 'interrupted', { error: pdfInterruptedMessage, pageCount }));
          }
          return {};
        }
        if (exporting) {
          try { await publishExport(files, exportResult.files, exportChapterCount); }
          catch (error) { if (!error.code) message = error.message; throw error; }
          published = true;
          return replace(current, found, withStatus(found, 'completed', { exportFiles: exportResult.files,
            ...(!job.local && { exportSourceDigest, exportDigests }),
            ...(job.exportFormats.includes('jsonl') && { exportRecords: exportResult.records }) }));
        }
        const summary = { ...(aiSummary && { aiSummary }), ...(pdfTimings && { pdfTimings }) };
        if (job.saveTo) {
          const result = await publishBook(files.staged, path.basename(files.file), job.saveTo);
          if (pageCount && job.local) pdfSources.set(job.id, { file: source.file, fingerprint: job.fingerprint });
          return replace(current, found, withStatus(found, 'completed', { ...result, ...summary, ...(pageCount && { pageCount }) }));
        }
        await rename(files.staged, files.file);
        const origin = job.local ? { sourceTitle: job.sourceTitle } : { sourceId: job.sourceLibraryId };
        const resultLibraryId = await library.addDerived({ ...origin, jobId: job.id, file: files.file, format: job.format });
        published = true;
        onLibraryChange(resultLibraryId);
        if (pageCount && job.local) pdfSources.set(job.id, { file: source.file, fingerprint: job.fingerprint });
        return replace(current, found, withStatus(found, 'completed', { resultLibraryId, ...summary, ...(pageCount && { pageCount }) }));
      }, { keepOnError: true });
      if (grant && completed?.status === 'completed') {
        let moved = false;
        try {
          const output = job.saveTo ? await savedBook(completed) : files.file;
          const current = await resolveSource(job);
          if (current && sourceFingerprint(current) === grant.fingerprint && output && !dirty
              && checksum === await sourceDigest(output, signal) && !closing && !signal.aborted && !azw3Warnings) {
            moved = await grant.recycle(current, output);
          }
        } catch { /* A failed OS move does not invalidate a successful conversion. */ }
        await change(current => {
          const found = current.find(item => item.id === job.id);
          return replace(current, found, { ...found, originalStatus: moved ? 'recycled' : 'retained' });
        }, { keepOnError: true });
      }
    } catch {
      if (job.local && localFiles.has(job.id)) {
        if (retrySources.size >= 30) retrySources.delete(retrySources.keys().next().value);
        retrySources.set(job.id, localFiles.get(job.id));
      }
      if (job.pdfWorkspace && workspaceSourceFile && (!needsOcr || job.resumeRequestIds)) {
        const original = await resolveSource(job).catch(() => null);
        pageCount = (await pdfWorkspaces.metadata(job.id).catch(() => null))?.total;
        if (pageCount && job.local && original && sourceFingerprint(original) === job.fingerprint) {
          pdfSources.set(job.id, { file: workspaceSourceFile, fingerprint: job.fingerprint });
        }
      }
      await change(current => {
        const found = current.find(item => item.id === job.id);
        if (found.status === 'cancelled' && job.pdfWorkspace) return replace(current, found, { ...found, pageCount });
        if (!pending(found)) return {};
        const status = closing ? 'interrupted' : signal.aborted ? 'cancelled' : 'failed';
        const fields = status === 'interrupted' ? { error: pageCount ? pdfInterruptedMessage : interruptedMessage }
          : status === 'failed' ? { error: message, ...(needsOcr && { needsOcr: true }) } : {};
        return replace(current, found, withStatus(found, status, { ...fields, ...(job.pdfWorkspace && { pageCount }) }));
      }, { keepOnError: true });
    } finally {
      removalGrants.delete(job.id);
      localFiles.delete(job.id);
      if (ownsDirectory && !published) {
        if (exporting) await discardStagedExport(files);
        else await discard(files);
      }
    }
  }

  async function pump() {
    while (!closing) {
      // The queued job is already durable. Recovery checks its output even
      // if a locked journal prevents recording the running status.
      const job = await change(current => {
        if (closing) return {};
        const found = current.find(item => item.status === 'queued');
        if (!found) return {};
        active = { id: found.id, controller: new AbortController() };
        return replace(current, found, withStatus(found, 'running'));
      }, { keepOnError: true });
      if (!job) return;
      await run(job, active.controller.signal);
      active = undefined;
    }
  }

  function kick() {
    if (worker || closing || !jobs?.some(job => job.status === 'queued')) return;
    let failed = false;
    worker = pump().catch(error => { failed = true; onError(error); }).finally(() => {
      active = undefined;
      worker = undefined;
      if (!failed) kick();
    });
  }

  function close() {
    closing = true;
    imageAbort.abort();
    localSelection = undefined;
    destinationSelection = undefined;
    active?.controller.abort();
    closeTask ??= (async () => {
      await worker;
      await Promise.all(imageRequests.values());
      await writes;
      localFiles.clear();
      removalGrants.clear();
      retrySources.clear();
      pdfSources.clear();
      if (!jobs?.some(pending) && !dirty) return;
      await change(current => ({ next: current.map(job => pending(job) ? withStatus(job, 'interrupted', {
        error: job.format === 'CORPUS' ? corpusInterruptedMessage : interruptedMessage,
      }) : job) }), { flush: true });
    })();
    return closeTask;
  }

  function usesBooks(ids) {
    return jobs?.some(job => pending(job) && (ids.has(job.sourceLibraryId) || job.corpusSources?.some(source =>
      ids.has(source.libraryId) || (source.pdfJobId && ids.has(jobs.find(parent => parent.id === source.pdfJobId)?.sourceLibraryId)))));
  }

  return { startWithRecycle, resolveSavedBook, retrySource, usesBooks, availability, snapshot, pdfAiPreference, savePdfAiPreference, job, listMcpJobs, selectLocalFile, selectExportDirectory, openableExportDirectory, syncExports, start, startBatch, startCorpus, corpusPdfs, cancel,
    sourceForJupiterPreview, pdfWorkspace, pdfPage, pdfPageImage, rerunPdfPage, rerunPdfBatch, resumePdf, relinkPdfSource,
    enhancePdfWithApi, pdfAgentPage, applyPdfAgentJoins,
    close, isWorking: () => Boolean(worker) };
}
