import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, readdir, rename, rmdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { exportFileNames, writeBookExport } from './book-export.js';
import { convertEbook, writeEpub } from './convert-ebook.js';
import { convertEpubLayout } from './epub-layout.js';
import { convertFb2 } from './convert-fb2.js';
import { exportChapterPath, maxExportChapters } from './export-chapter-paths.js';
import { extractPdfPages, maxPdfPages, maxPdfTextBytes, parsePdfPages, pdfLanguages, pdfLayouts, pdfWorkerAvailable, pdfUnavailable,
  previewPdf, renderPdfPage, validPageDetails, validPreviewPages } from './convert-pdf.js';
import { createPdfWorkspaces } from './pdf-workspace.js';
import { reflowPdfPages } from './pdf-ai.js';
import { limitDownloadFilename } from './download-name.js';
import { completedExportDirectory, discardStagedExport, exportLocations, hasExportFiles, plannedExportFiles,
  publishExport, selectExportRoot, verifyExportRoot } from './export-destination.js';
import { inspectLocalConversionSource } from './local-library.js';
import { atomicJson, safeFilename } from './utils.js';

const formats = new Map([['TXT', 'EPUB'], ['EPUB', 'TXT'], ['PDF', 'EPUB'], ['FB2', 'EPUB']]);
const exportSources = new Set(['EPUB', 'TXT', 'FB2']);
const exportFormats = Object.keys(exportFileNames);
const statuses = new Set(['queued', 'running', 'completed', 'failed', 'cancelled', 'interrupted']);
const idPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const interruptedMessage = '转换已中断，请重新选择源文件并提交。';
const pdfInterruptedMessage = 'PDF 处理已中断，已保存的页面可在「查看逐页结果」中继续查看。';
const maxPreviewManifest = 24 * 1024 * 1024;

function isId(value) {
  return typeof value === 'string' && idPattern.test(value);
}

function pending(job) {
  return job.status === 'queued' || job.status === 'running';
}

function resumablePdf(job) {
  return Boolean(job?.pdfWorkspace && job.pageCount && !job.resultLibraryId
    && ['failed', 'cancelled', 'interrupted'].includes(job.status));
}

function requestJob(jobs, requestId) {
  return jobs.find(job => job.requestId === requestId || job.resumeRequestIds?.includes(requestId));
}

function supportedOutput(sourceFormat, format, outputLayout) {
  if (outputLayout !== undefined) return sourceFormat === 'EPUB' && format === 'EPUB' && pdfLayouts.has(outputLayout);
  if (format === 'EXPORT') return exportSources.has(sourceFormat) || sourceFormat === 'PDF';
  if (format === 'PDF_PAGE') return sourceFormat === 'PDF';
  return formats.has(sourceFormat) && formats.get(sourceFormat) === format;
}

async function sourceDigest(file, signal) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file, { signal })) hash.update(chunk);
  return hash.digest('hex');
}

function validPageNumber(page, total = maxPdfPages) {
  return Number.isInteger(page) && page >= 1 && page <= total;
}

function sourceFingerprint(source) {
  return createHash('sha256').update(JSON.stringify([source.file, source.bytes, source.mtime, source.ctime])).digest('hex');
}

function validAiSummary(summary) {
  return summary && Number.isInteger(summary.checked) && Number.isInteger(summary.fallback)
    && summary.checked >= 0 && summary.fallback >= 0 && summary.checked + summary.fallback <= 3000;
}

function normalizeExportFormats(formats) {
  if (!Array.isArray(formats) || !formats.length || formats.length > exportFormats.length
      || formats.some(format => !exportFormats.includes(format)) || new Set(formats).size !== formats.length) return null;
  return exportFormats.filter(format => formats.includes(format));
}

function validExportResult(files, formats, markdownLayout) {
  return Array.isArray(files) && files.length === formats.length && plannedExportFiles(formats, markdownLayout).every(({ format, name }, index) =>
    files[index]?.format === format && files[index].name === name);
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
  return normalizeExportFormats(formats) && isId(exportDestination?.id) && typeof exportDestination.directory === 'string'
    && path.isAbsolute(exportDestination.directory) && !exportDestination.directory.includes('\0')
    && exportDestination.directory.length <= 4096 && job.resultLibraryId === undefined
    && (pdfMergeAcrossPages === undefined || (pdfMergeAcrossPages === true && job.sourceFormat === 'PDF'))
    && (markdownLayout === undefined || (markdownLayout === 'chapters' && exportSources.has(job.sourceFormat) && formats.includes('markdown')))
    && (exportChapterCount === undefined ? !(markdownLayout && job.status === 'completed')
      : (markdownLayout === 'chapters' && job.status !== 'queued' && validExportChapterCount(exportChapterCount)))
    && (job.status === 'completed' ? validExportResult(exportFiles, formats, markdownLayout) : exportFiles === undefined)
    && (exportRecords === undefined || (job.status === 'completed' && formats.includes('jsonl')
      && Number.isSafeInteger(exportRecords) && exportRecords > 0));
}

function validJob(job) {
  return isId(job?.id) && isId(job.requestId) && isId(job.sourceLibraryId)
    && supportedOutput(job.sourceFormat, job.format, job.outputLayout) && validExportFields(job)
    && (job.local === undefined || job.local === true)
    && (job.ocr === undefined || (job.sourceFormat === 'PDF' && job.ocr === true))
    && (job.ai === undefined || (job.sourceFormat === 'PDF' && isId(job.ai?.id)
      && typeof job.ai.model === 'string' && job.ai.model.length > 0 && job.ai.model.length <= 200))
    && (job.aiProvider === undefined || (Boolean(job.ai) && job.aiProvider === 'local'))
    && (job.aiSummary === undefined || (job.ai && validAiSummary(job.aiSummary)))
    && (job.pages === undefined || (job.sourceFormat === 'PDF' && validPreviewPages(job.pages) && job.resultLibraryId === undefined))
    && (job.pdfWorkspace === undefined || (job.pdfWorkspace === true && job.sourceFormat === 'PDF'
      && job.format === 'EPUB' && job.pages === undefined))
    && (job.pageCount === undefined || (job.pdfWorkspace && validPageNumber(job.pageCount)))
    && (job.resumeRequestIds === undefined || (job.pdfWorkspace && Array.isArray(job.resumeRequestIds)
      && job.resumeRequestIds.length > 0 && job.resumeRequestIds.every(isId)))
    && (job.pdfJobId === undefined || (job.sourceFormat === 'PDF' && isId(job.pdfJobId)
      && (job.format === 'PDF_PAGE' || job.format === 'EXPORT')))
    && (job.format === 'PDF_PAGE' ? (job.pdfJobId && validPageNumber(job.page)) : job.page === undefined)
    && (job.format !== 'EXPORT' || job.sourceFormat !== 'PDF' || isId(job.pdfJobId))
    && (job.layout === undefined || (job.sourceFormat === 'PDF' && pdfLayouts.has(job.layout)))
    && (job.language === undefined || (job.sourceFormat === 'PDF' && pdfLanguages.has(job.language)))
    && (job.previewJobId === undefined || (job.sourceFormat === 'PDF' && job.pages === undefined && isId(job.previewJobId)))
    && statuses.has(job.status) && /^[a-f0-9]{64}$/.test(job.fingerprint)
    && typeof job.sourceTitle === 'string' && job.sourceTitle.length <= 500
    && typeof job.createdAt === 'string' && typeof job.updatedAt === 'string'
    && (job.error === undefined || typeof job.error === 'string')
    && (job.resultLibraryId === undefined || isId(job.resultLibraryId));
}

function present(job) {
  const { id, local, sourceLibraryId, sourceTitle, sourceFormat, format, status, createdAt, updatedAt, resultLibraryId, error,
    pages, layout, language, ocr, ai, aiSummary, aiProvider, outputLayout, exportFormats, exportFiles, exportRecords, markdownLayout,
    pdfWorkspace, pageCount, pdfJobId, page, pdfMergeAcrossPages } = job;
  return { id, ...(local ? { local } : { sourceLibraryId }), sourceTitle, sourceFormat, format, status, createdAt, updatedAt,
    ...(pages && { preview: true, pages }), ...(layout && { layout }), ...(language && { language }), ...(ocr && { ocr }),
    ...(ai && { aiModel: ai.model, ...(aiProvider && { aiProvider }) }), ...(aiSummary && { aiSummary }),
    ...(outputLayout && { outputLayout }), ...(exportFormats && { exportFormats }),
    ...(markdownLayout && { markdownLayout }),
    ...(pdfMergeAcrossPages && { pdfMergeAcrossPages }),
    ...(pdfWorkspace && pageCount && { pdfWorkspace, pageCount }), ...(pdfJobId && { pdfJobId }), ...(page && { page }),
    ...(exportFiles && { exportFiles, exportFolder: exportLocations(job).name }),
    ...(exportRecords !== undefined && { exportRecords }),
    ...(resultLibraryId && { resultLibraryId }), ...(error && { error }) };
}

function withStatus(job, status, fields = {}) {
  return { ...job, status, updatedAt: new Date().toISOString(), ...fields };
}

export function createConversions({ dataDir, demo, library, onLibraryChange = () => {}, onError = () => {},
  pdfWorkerPath, aiSettings, localModel, allowExports = false, convert = convertEbook, exportBook = writeBookExport,
  extractPdf = extractPdfPages, renderPdf = renderPdfPage }) {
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
  const previewSources = new Map();
  const pdfSources = new Map();
  const imageRequests = new Map();
  const imageAbort = new AbortController();

  function filesFor(job) {
    const directory = path.join(outputRoot, job.id);
    if (job.pages) return { directory, manifest: path.join(directory, 'preview.json'), pages: job.pages };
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
    const names = files.pages ? [files.manifest, ...files.pages.map(page => pageImage(files.directory, page))] : [files.staged, files.file];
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
    const needsPageCount = job => job.pdfWorkspace && !job.pageCount;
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
      const preview = job.pages && await readPreview(job);
      const resultLibraryId = job.pages ? null : await library.derivedIdForJob(job.id);
      const pageCount = job.pdfWorkspace && (await pdfWorkspaces.metadata(job.id).catch(() => null))?.total;
      const workspaceFields = pageCount ? { pageCount } : {};
      if (preview || resultLibraryId) recovered.push(withStatus(job, 'completed',
        resultLibraryId ? { resultLibraryId, ...workspaceFields } : preview.aiSummary ? { aiSummary: preview.aiSummary } : {}));
      else {
        await discard(filesFor(job));
        recovered.push(withStatus(job, 'interrupted', { error: pageCount ? pdfInterruptedMessage : interruptedMessage, ...workspaceFields }));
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

  async function snapshot() {
    await change(() => ({}));
    const pdfAvailable = !demo && await pdfWorkerAvailable(pdfWorkerPath);
    const aiProfile = pdfAvailable && await aiSettings?.profile().catch(() => null);
    const localAiProfile = pdfAvailable && await localModel?.profile().catch(() => null);
    return { available: !demo, pdfAvailable, exportAvailable: !demo && allowExports, ...(aiProfile && { aiAvailable: true }),
      ...(localAiProfile && { localAiAvailable: true }),
      jobs: jobs.filter((job, index) => pending(job) || (job.pdfWorkspace && job.pageCount)
        || index >= jobs.length - 30).reverse().map(viewJob) };
  }

  function viewJob(job) {
    return {
      ...present(job), ...(job.status === 'running' && active?.id === job.id && active.progress && { progress: active.progress }),
      ...(resumablePdf(job) && active?.id !== job.id && { pdfCanResume: true }),
      ...(job.pages && job.status === 'completed' && { canConvertAll: !job.local || previewSources.has(job.id) }),
    };
  }

  async function job(id) {
    if (!isId(id) || demo) return null;
    const found = await change(current => ({ value: current.find(item => item.id === id) }));
    return found ? viewJob(found) : null;
  }
  async function selectLocalFile(file) {
    if (demo || closing) return null;
    const source = await inspectLocalConversionSource(file);
    if (!source) throw new Error('无法读取所选文件，请选择可打开的 TXT、EPUB、PDF 或 FB2 文件。');
    if (closing) return null;
    const selectionId = randomUUID();
    localSelection = { selectionId, source };
    return { selectionId, title: source.title, format: source.format };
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

  async function start({ libraryId, selectionId, previewJobId, pdfJobId, format, requestId, ocr, pages, layout, language, ai, outputLayout,
    destinationId, exportFormats: requestedFormats, pdfMergeAcrossPages, markdownLayout } = {}) {
    if (demo) throw new Error('演示书籍无法转换，请使用真实书库。');
    const ids = [libraryId, selectionId, previewJobId, pdfJobId].filter(id => id !== undefined);
    const exporting = format === 'EXPORT';
    const outputFormats = exporting ? normalizeExportFormats(requestedFormats) : null;
    if (ids.length !== 1 || !isId(ids[0]) || !isId(requestId) || !['EPUB', 'TXT', 'EXPORT'].includes(format)
        || (exporting ? (!allowExports || !outputFormats || !isId(destinationId) || previewJobId !== undefined
          || [ocr, pages, layout, language, ai, outputLayout].some(option => option !== undefined))
          : (destinationId !== undefined || requestedFormats !== undefined || pdfJobId !== undefined))
        || (pdfMergeAcrossPages !== undefined && (!exporting || !pdfJobId || typeof pdfMergeAcrossPages !== 'boolean'))
        || (markdownLayout !== undefined && (markdownLayout !== 'chapters' || !outputFormats?.includes('markdown') || pdfJobId !== undefined))
        || (ocr !== undefined && typeof ocr !== 'boolean') || (layout !== undefined && !pdfLayouts.has(layout))
        || (language !== undefined && !pdfLanguages.has(language)) || (ai !== undefined && typeof ai !== 'boolean' && ai !== 'local')
        || (outputLayout !== undefined && !pdfLayouts.has(outputLayout))
        || (previewJobId && (pages !== undefined || ocr !== undefined || layout !== undefined || language !== undefined
          || ai !== undefined || outputLayout !== undefined))) {
      throw new Error('转换参数无效，请重新选择源文件。');
    }
    const pageNumbers = pages === undefined ? undefined : parsePdfPages(pages);
    const job = await change(async current => {
      const parent = previewJobId && current.find(item => item.id === previewJobId && item.status === 'completed' && item.pages);
      if (previewJobId && !parent) throw new Error('找不到已完成的 PDF 试转。');
      const processedPdf = pdfJobId && current.find(item => item.id === pdfJobId && item.pdfWorkspace && item.pageCount);
      if (pdfJobId && !processedPdf) throw new Error('找不到可导出的 PDF 逐页结果。');
      const local = Boolean(selectionId || parent?.local || processedPdf?.local);
      const sourceId = parent?.sourceLibraryId ?? processedPdf?.sourceLibraryId ?? ids[0];
      const forceOcr = Boolean(parent ? parent.ocr : ocr);
      const sourceLayout = (parent ? parent.layout : layout) ?? 'horizontal';
      const sourceLanguage = (parent ? parent.language : language) ?? 'auto';
      const useAi = parent ? Boolean(parent.ai) : ai === true || ai === 'local';
      const localAi = parent ? parent.aiProvider === 'local' : ai === 'local';
      const previous = requestJob(current, requestId);
      if (previous) {
        if (previous.requestId !== requestId || previous.sourceLibraryId !== sourceId
            || Boolean(previous.local) !== local || previous.format !== format
            || previous.previewJobId !== previewJobId || previous.pdfJobId !== pdfJobId || Boolean(previous.ocr) !== forceOcr
            || Boolean(previous.ai) !== useAi
            || (previous.aiProvider === 'local') !== localAi || previous.outputLayout !== outputLayout
            || previous.exportDestination?.id !== destinationId || previous.exportFormats?.join(',') !== outputFormats?.join(',')
            || Boolean(previous.pdfMergeAcrossPages) !== Boolean(pdfMergeAcrossPages) || previous.markdownLayout !== markdownLayout
            || (previous.layout ?? 'horizontal') !== sourceLayout || (previous.language ?? 'auto') !== sourceLanguage
            || previous.pages?.join(',') !== pageNumbers?.join(',')) {
          throw new Error('此转换请求已用于其他书籍或格式，请重新提交。');
        }
        return { value: previous };
      }
      if (processedPdf && pending(processedPdf)) throw new Error('请等待 PDF 转换任务结束，再导出逐页结果。');
      if (closing) throw new Error('程序正在退出。');
      if (current.filter(pending).length >= 20) throw new Error('转换队列已满，请稍后再试。');
      const selectedDestination = exporting && destinationSelection?.id === destinationId ? destinationSelection : null;
      if (exporting && !selectedDestination) throw new Error('请重新选择导出目录。');
      const selected = selectionId && localSelection?.selectionId === selectionId ? localSelection : null;
      const pdfIndex = processedPdf && await pdfWorkspaces.overview(processedPdf.id);
      if (processedPdf && (!pdfIndex || pdfIndex.saved.length !== pdfIndex.total)) throw new Error('请先重跑尚未保存的 PDF 页面。');
      const source = processedPdf ? { title: processedPdf.sourceTitle, format: 'PDF' }
        : !local ? await library.conversionSource(sourceId)
        : parent ? await inspectLocalConversionSource(previewSources.get(parent.id)) : selected?.source;
      if (!source) throw new Error(local ? '请重新选择本地文件。' : '源文件无法读取，请在书库中检查或重新关联。');
      if (parent && sourceFingerprint(source) !== parent.fingerprint) throw new Error('PDF 在试转后已变更，请重新试转。');
      const pdfOptions = pageNumbers || forceOcr || useAi || sourceLayout !== 'horizontal' || sourceLanguage !== 'auto';
      if (!supportedOutput(source.format, format, outputLayout) || (pdfOptions && source.format !== 'PDF')
          || (exporting && source.format === 'PDF' && !processedPdf)) {
        throw new Error('此书籍不支持所选的转换方式。');
      }
      if (source.format === 'PDF' && !processedPdf && !await pdfWorkerAvailable(pdfWorkerPath)) throw new Error(pdfUnavailable);
      const provider = localAi ? localModel : aiSettings;
      const aiProfile = useAi ? await provider?.profile() : null;
      if (useAi && !aiProfile) throw new Error(localAi ? '请先在「AI配置」中导入离线模型。' : '请先在「AI配置」中保存自定义API Key 配置。');
      if (parent?.ai && parent.ai.id !== aiProfile.id) throw new Error('AI 配置已变更，请用新配置重新试转。');
      if (closing) throw new Error('程序正在退出。');
      const createdAt = new Date().toISOString();
      // Use the same source ID slot for book and local selections.
      const job = { id: randomUUID(), requestId, sourceLibraryId: sourceId, sourceTitle: source.title, sourceFormat: source.format,
        fingerprint: processedPdf?.fingerprint ?? sourceFingerprint(source), format, status: 'queued', createdAt, updatedAt: createdAt,
        ...(selectedDestination && { exportDestination: selectedDestination, exportFormats: outputFormats }),
        ...(markdownLayout && { markdownLayout }),
        ...(pdfMergeAcrossPages && { pdfMergeAcrossPages }),
        ...(processedPdf && { pdfJobId }), ...(source.format === 'PDF' && !exporting && !pageNumbers && { pdfWorkspace: true }),
        ...(forceOcr && { ocr: true }), ...(local && { local }), ...(pageNumbers && { pages: pageNumbers }),
        ...(sourceLayout !== 'horizontal' && { layout: sourceLayout }), ...(sourceLanguage !== 'auto' && { language: sourceLanguage }),
        ...(previewJobId && { previewJobId }), ...(aiProfile && { ai: aiProfile }),
        ...(localAi && { aiProvider: 'local' }), ...(outputLayout && { outputLayout }) };
      return {
        next: [...current, job], value: job,
        afterCommit: () => {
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
    if (active?.id !== id) localFiles.delete(id);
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
      pdfWorkspaces.overview(id), workspaceSource(job), pdfWorkerAvailable(pdfWorkerPath),
    ]);
    if (!info) return null;
    return { pageCount: info.total, savedCount: info.saved.length, savedPages: info.saved,
      local: Boolean(job.local), defaults: pageDefaults(job),
      canExport: allowExports && info.saved.length === info.total,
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
    const { updatedBy, ...visible } = record ?? { page, total: job.pageCount, text: '', rawText: '', ocr: false, warning: 'PAGE_READ' };
    return { ...visible, saved: Boolean(record), imageAvailable,
      ...(imageAvailable && { image: `/api/conversions/pdf/${id}/${page}.jpg` }) };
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

  async function rerunPdfPage({ id, page, requestId, ocr, layout, language, selectionId } = {}) {
    if (demo || closing || !isId(id) || !isId(requestId) || !validPageNumber(page)
        || (ocr !== undefined && typeof ocr !== 'boolean') || (layout !== undefined && !pdfLayouts.has(layout))
        || (language !== undefined && !pdfLanguages.has(language)) || (selectionId !== undefined && !isId(selectionId))) {
      throw new Error('PDF 重跑参数无效。');
    }
    const job = await change(async current => {
      const parent = current.find(item => item.id === id && item.pdfWorkspace && item.pageCount);
      if (!parent || page > parent.pageCount) throw new Error('找不到所选的 PDF 原页。');
      const defaults = pageDefaults(parent);
      const forceOcr = ocr ?? defaults.ocr;
      const pageLayout = layout ?? defaults.layout;
      const pageLanguage = language ?? defaults.language;
      const previous = requestJob(current, requestId);
      if (previous) {
        if (previous.requestId !== requestId || previous.format !== 'PDF_PAGE' || previous.pdfJobId !== id || previous.page !== page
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
      const job = { id: randomUUID(), requestId, pdfJobId: id, page, format: 'PDF_PAGE', sourceFormat: 'PDF',
        sourceTitle: parent.sourceTitle, sourceLibraryId: parent.sourceLibraryId, fingerprint: parent.fingerprint,
        layout: pageLayout, language: pageLanguage, ...(forceOcr && { ocr: true }), ...(parent.local && { local: true }),
        status: 'queued', createdAt: now, updatedAt: now };
      return { next: [...current, job], value: job, afterCommit: () => {
        if (job.local) localFiles.set(job.id, source.file);
        if (selected && localSelection === selected) localSelection = undefined;
      } };
    });
    kick();
    return { job: present(job) };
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
    let message = '原 PDF 已变更或无法读取，请重新选择原文件。';
    try {
      const parent = await workspaceJob(job.pdfJobId, { includePending: true });
      const info = parent && await pdfWorkspaces.metadata(parent.id);
      const source = parent && await resolveSource(job);
      if (!info || source?.format !== 'PDF') throw new Error();
      if (!knownWorkspaceSource(parent, source) && await sourceDigest(source.file, signal) !== info.sourceDigest) {
        throw new Error();
      }
      message = '无法重跑所选 PDF 页。';
      const [frame] = await extractPdf({ executable: pdfWorkerPath, input: source.file, signal, ocr: job.ocr,
        layout: job.layout, pdfLanguage: job.language, pages: [job.page],
        onProgress: progress => { active.progress = progress; }, continueOnPageError: true });
      if (!frame || frame.warning === 'PAGE_READ' || frame.page !== job.page || frame.total !== info.total) {
        message = `第 ${job.page} 页无法识别，已保留此前的结果。`;
        throw new Error();
      }
      const original = await resolveSource(job);
      if (!original || sourceFingerprint(original) !== sourceFingerprint(source)) {
        message = '重跑时原 PDF 已变更，请重新选择原文件。';
        throw new Error();
      }
      message = '无法保存重跑结果，请检查应用数据目录。';
      await change(async current => {
        const found = current.find(item => item.id === job.id);
        if (!pending(found) || signal.aborted || closing) return {};
        if (!frame.text.trim()) {
          const saved = await pdfWorkspaces.loadPage(parent.id, job.page, info.total).catch(error => {
            if (error.code) throw error;
            return null;
          });
          if (saved?.text.trim()) {
            message = `第 ${job.page} 页未识别到文字，已保留此前的结果。`;
            throw new Error();
          }
          if (signal.aborted || closing) return {};
        }
        await pdfWorkspaces.savePage(parent.id, frame, pageDefaults(job), frame.text, job.id);
        pdfSources.set(parent.id, { file: source.file, fingerprint: sourceFingerprint(source) });
        return replace(current, found, withStatus(found, 'completed'));
      }, { keepOnError: true });
    } catch {
      await change(current => {
        const found = current.find(item => item.id === job.id);
        if (!pending(found)) return {};
        const status = closing ? 'interrupted' : signal.aborted ? 'cancelled' : 'failed';
        return replace(current, found, withStatus(found, status, status === 'failed' ? { error: message } : {}));
      }, { keepOnError: true });
    } finally { localFiles.delete(job.id); }
  }

  async function previewResult(id) {
    if (!isId(id) || demo) return null;
    const job = await change(current => ({ value: current.find(item => item.id === id && item.status === 'completed' && item.pages) }));
    const result = job && await readPreview(job);
    return result && {
      pages: result.pages.map(({ image, ...page }) => ({
        ...page, ...(image && { image: `/api/conversions/previews/${id}/${page.page}.jpg` }),
      })),
      canConvertAll: !job.local || previewSources.has(job.id),
    };
  }

  async function previewImage(id, page) {
    if (!isId(id) || !Number.isInteger(page) || demo) return null;
    const job = await change(current => ({
      value: current.find(item => item.id === id && item.status === 'completed' && item.pages?.includes(page)),
    }));
    if (!job) return null;
    const { directory } = filesFor(job);
    const file = pageImage(directory, page);
    const [parent, info] = await Promise.all([directory, file].map(name => lstat(name).catch(() => null)));
    if (!parent?.isDirectory() || !info?.isFile() || !info.size || info.size > 8 * 1024 * 1024) return null;
    return { file, bytes: info.size };
  }

  async function convertPdfWorkspace(job, source, { onProgress, ...options }) {
    const { signal } = options;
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
    let extracted = [];
    if (!missing || missing.length > 0) {
      const written = [];
      try {
        extracted = await extractPdf({ ...options, pages: missing, continueOnPageError: true,
          onProgress: progress => onProgress({ phase: 'ocr', page: saved.length + progress.page, total: pageCount ?? progress.total }),
          async onPage(frame) {
            if (pageCount === undefined) {
              await pdfWorkspaces.initialize(job.id, digest, frame.total, source);
              pageCount = frame.total;
            }
            if (frame.total !== pageCount) throw new Error('PDF 页数已变更，请重新选择源文件。');
            textBytes += Buffer.byteLength(frame.text);
            if (textBytes > maxPdfTextBytes) throw new Error('PDF 提取的文字超过 64 MB，请拆分后转换。');
            if (checkpoint) written.push(frame.page);
            await pdfWorkspaces.savePage(job.id, frame, defaults);
          },
        });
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
    let aiSummary;
    if (job.ai) {
      const pendingPages = pages.filter(page => page.text && !page.ai && !page.updatedBy);
      const provider = job.aiProvider === 'local' ? localModel : aiSettings;
      let selectedFormatter;
      const formatter = { async complete(input) {
        selectedFormatter ??= await provider.formatter(job.ai.id);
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
    const sections = pages.filter(frame => frame.text).map(frame => ({ text: frame.text, label: `第 ${frame.page} 页` }));
    await writeEpub(options.output, sections, { title: source.title, author: source.author,
      language: options.pdfLanguage || source.language, signal });
    return { aiSummary, pageCount };
  }

  async function run(job, signal) {
    if (job.format === 'PDF_PAGE') return runPdfRerun(job, signal);
    const exporting = job.format === 'EXPORT';
    const files = exporting ? exportLocations(job) : filesFor(job);
    let ownsDirectory = false;
    let published = false;
    let preview;
    let aiSummary;
    let pageCount = job.pageCount;
    let workspaceSourceFile;
    let exportResult;
    let exportChapterCount;
    let message = '源文件已变更或无法读取，请重新选择源文件并提交。';
    try {
      const savedPdf = exporting && job.pdfJobId && await pdfWorkspaces.metadata(job.pdfJobId);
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
        const options = { input: source.file, output: files.staged, signal, title: source.title, author: source.author, language: source.language };
        if (exporting) {
          const digest = savedPdf ? savedPdf.sourceDigest : await sourceDigest(source.file, signal);
          const pdfPages = savedPdf ? await pdfWorkspaces.loadPages(job.pdfJobId, savedPdf, signal) : undefined;
          exportResult = await exportBook({ ...options, sourceFormat: source.format, sourceDigest: digest,
            formats: job.exportFormats, directory: files.staged, pdfPages, pdfMergeAcrossPages: job.pdfMergeAcrossPages,
            markdownLayout: job.markdownLayout });
          if (!validExportResult(exportResult.files, job.exportFormats, job.markdownLayout) || (job.exportFormats.includes('jsonl')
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
        } else if (job.sourceFormat === 'PDF') {
          const pdfOptions = { ...options, executable: pdfWorkerPath, ocr: job.ocr, layout: job.layout, pdfLanguage: job.language,
            onProgress: progress => { active.progress = progress; } };
          if (job.pages) {
            const provider = job.aiProvider === 'local' ? localModel : aiSettings;
            const formatter = job.ai ? await provider.formatter(job.ai.id) : undefined;
            const result = await previewPdf({ ...pdfOptions, formatter, pages: job.pages, previewDirectory: files.directory });
            preview = result.pages;
            aiSummary = result.aiSummary;
          } else ({ aiSummary, pageCount } = await convertPdfWorkspace(job, source, pdfOptions));
        } else if (job.outputLayout) await convertEpubLayout({ ...options, layout: job.outputLayout });
        else if (job.sourceFormat === 'FB2') await convertFb2(options);
        else await convert(options);
      } catch (error) {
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
      message = exporting ? '无法发布导出结果，请检查所选目录。' : preview ? '无法保存试转结果，请检查数据目录。' : '转换结果无法登记到书库，请检查输出文件和数据目录。';
      if (exportChapterCount) {
        // Save the expected file count before the rename so recovery can verify the entire book.
        await change(current => {
          const found = current.find(item => item.id === job.id);
          if (found.status !== 'running' || signal.aborted || closing) return {};
          return replace(current, found, { ...found, exportChapterCount });
        });
      }
      await change(async current => {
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
            ...(job.exportFormats.includes('jsonl') && { exportRecords: exportResult.records }) }));
        }
        const summary = aiSummary ? { aiSummary } : {};
        if (preview) {
          await atomicJson(files.manifest, { pages: preview, ...summary });
          if (job.local) previewSources.set(job.id, source.file);
          published = true;
          return replace(current, found, withStatus(found, 'completed', summary));
        }
        await rename(files.staged, files.file);
        const origin = job.local ? { sourceTitle: job.sourceTitle } : { sourceId: job.sourceLibraryId };
        const resultLibraryId = await library.addDerived({ ...origin, jobId: job.id, file: files.file, format: job.format });
        published = true;
        onLibraryChange();
        if (pageCount && job.local) pdfSources.set(job.id, { file: source.file, fingerprint: job.fingerprint });
        return replace(current, found, withStatus(found, 'completed', { resultLibraryId, ...summary, ...(pageCount && { pageCount }) }));
      }, { keepOnError: true });
    } catch {
      if (job.pdfWorkspace && workspaceSourceFile) {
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
          : status === 'failed' ? { error: message } : {};
        return replace(current, found, withStatus(found, status, { ...fields, ...(job.pdfWorkspace && { pageCount }) }));
      }, { keepOnError: true });
    } finally {
      localFiles.delete(job.id);
      if (ownsDirectory && !published) {
        if (exporting) await discardStagedExport(files);
        else await discard(files);
      }
    }
  }

  async function pump() {
    while (!closing) {
      const job = await change(current => {
        if (closing) return {};
        const found = current.find(item => item.status === 'queued');
        if (!found) return {};
        active = { id: found.id, controller: new AbortController() };
        return replace(current, found, withStatus(found, 'running'));
      });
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
      previewSources.clear();
      pdfSources.clear();
      if (!jobs?.some(pending) && !dirty) return;
      await change(current => ({ next: current.map(job => pending(job) ? withStatus(job, 'interrupted', { error: interruptedMessage }) : job) }), { flush: true });
    })();
    return closeTask;
  }

  return { snapshot, job, selectLocalFile, selectExportDirectory, openableExportDirectory, start, cancel,
    previewResult, previewImage, pdfWorkspace, pdfPage, pdfPageImage, rerunPdfPage, resumePdf, relinkPdfSource,
    close, isWorking: () => Boolean(worker) };
}
