import { randomUUID } from 'node:crypto';
import { epubPdfUnavailable } from './conversions.js';
import { kindleUnavailable, kindleWriterUnavailable } from './convert-kindle.js';
import { parsePdfPages, pdfUnavailable } from './convert-pdf.js';
import { mcpToolsForPermissions, validMcpArguments } from './mcp-stdio.js';
import { legacyMcpPermissions, mcpCanUseTool, mcpErrorMessages, McpToolError } from './mcp-tool-access.js';

const expectedFailures = new Map([
  ['转换参数无效，请重新选择源文件。', ['INVALID_ARGUMENTS', 400]],
  ['找不到已完成的 PDF 试转。', ['PREVIEW_UNAVAILABLE', 409]],
  ['PDF 在试转后已变更，请重新试转。', ['PREVIEW_UNAVAILABLE', 409]],
  ['此转换请求已用于其他书籍或格式，请重新提交。', ['REQUEST_CONFLICT', 409]],
  ['转换队列已满，请稍后再试。', ['QUEUE_FULL', 409]],
  ['源文件无法读取，请在书库中检查或重新关联。', ['SOURCE_UNAVAILABLE', 409]],
  ['此书籍不支持所选的转换方式。', ['FORMAT_UNSUPPORTED', 409]],
  [pdfUnavailable, ['CONVERTER_UNAVAILABLE', 409]],
  [epubPdfUnavailable, ['CONVERTER_UNAVAILABLE', 409]],
  [kindleUnavailable, ['CONVERTER_UNAVAILABLE', 409]],
  [kindleWriterUnavailable, ['CONVERTER_UNAVAILABLE', 409]],
  ['找不到转换任务。', ['JOB_NOT_FOUND', 404]],
  ['该转换任务已结束。', ['JOB_FINISHED', 409]],
]);

export function mcpToolFailure(error) {
  if (error instanceof McpToolError) return { status: error.status, code: error.code };
  const [code, status] = expectedFailures.get(error?.message) ?? ['INTERNAL_ERROR', 500];
  return { status, code };
}

function mcpJob(job) {
  const { id, sourceLibraryId, sourceTitle, sourceFormat, format, status, createdAt, updatedAt, progress,
    resultLibraryId, preview, pages, canConvertAll, aiModel, outputLayout, error, warning } = job;
  const failure = error && (expectedFailures.get(error)?.[0] ?? 'JOB_FAILED');
  return {
    id, sourceLibraryId, sourceTitle, sourceFormat, format, status, createdAt, updatedAt,
    ...(progress && { progress: { phase: progress.phase, page: progress.page, total: progress.total } }),
    ...(preview && { preview: true, pages, canConvertAll: Boolean(canConvertAll && !aiModel) }),
    ...(outputLayout && { outputLayout }),
    ...(warning && { warning }),
    ...(failure && { errorCode: failure, error: mcpErrorMessages[failure] }),
    ...(resultLibraryId && { resultLibraryId, result: { libraryId: resultLibraryId, title: sourceTitle, format, location: '我的书库' } }),
  };
}

function isLibraryConversion(job) {
  return Boolean(job?.sourceLibraryId && !job.local && ['EPUB', 'TXT', 'PDF', 'AZW3'].includes(job.format));
}

async function capabilities(conversions, permissions) {
  const { pdfAvailable, kindleAvailable, epubPdfAvailable, epubAzw3Available } = await conversions.availability();
  return {
    application: 'ZlibraryNo',
    tools: mcpToolsForPermissions(permissions).map(({ name }) => name),
    permissions,
    conversion: {
      processing: '本机离线规则',
      formats: {
        EPUB: ['TXT', 'EPUB', ...(epubPdfAvailable ? ['PDF'] : []), ...(epubAzw3Available ? ['AZW3'] : [])],
        TXT: ['EPUB'], FB2: ['EPUB'],
        ...(pdfAvailable && { PDF: ['EPUB'] }), ...(kindleAvailable && { MOBI: ['EPUB'], AZW3: ['EPUB'] }),
      },
      epubLayouts: ['horizontal', 'vertical-rtl'],
      pdfPreview: Boolean(pdfAvailable),
    },
    workflow: '按书名查询并取得书库 ID，查看详情可核对原件和转换版本。PDF 可先离线试转再转换全书。'
      + '联网找书、加入下载队列和发送分别授权。用候选 ID 选择版本，用任务 ID 查状态。已发送的书要等 CalibreNo 回执确认入库。',
  };
}

const downloadTools = new Map([
  ['list_download_jobs', 'listJobs'], ['get_download_job', 'getJob'],
  ['search_source_books', 'startSearch'], ['get_source_search', 'getSearch'], ['enqueue_download', 'enqueue'],
]);
const handoffTools = new Map([
  ['list_calibreno_handoffs', 'list'], ['get_calibreno_handoff', 'get'], ['send_to_calibreno', 'send'],
]);

export async function callMcpTool(input, { library, conversions, downloads, handoffs, permissions = legacyMcpPermissions }) {
  const { name, arguments: args = {} } = input ?? {};
  if (!validMcpArguments(name, args)) throw new McpToolError('INVALID_ARGUMENTS', 400);
  if (!mcpCanUseTool(name, args, permissions)) throw new McpToolError('PERMISSION_DENIED', 403);
  if (name === 'get_app_capabilities') return capabilities(conversions, permissions);
  if (downloadTools.has(name)) {
    if (!downloads) throw new McpToolError('DOWNLOAD_QUEUE_UNAVAILABLE', 409);
    return downloads[downloadTools.get(name)](args);
  }
  if (handoffTools.has(name)) {
    if (!handoffs) throw new McpToolError('HANDOFF_UNAVAILABLE', 409);
    return handoffs[handoffTools.get(name)](args);
  }
  if (name === 'search_library') {
    const { query = '', format = '', page = 1 } = args;
    const books = await library.list({ query, format, page });
    return {
      page: books.page, pages: books.pages, total: books.total,
      items: books.items.map(({ id, title, author, year, language, format, availability }) =>
        ({ id, title, author, year, language, format, availability })),
    };
  }
  if (name === 'get_library_book') {
    const details = await library.bookDetails(args.libraryId, args.page);
    if (!details) throw new McpToolError('BOOK_NOT_FOUND', 404);
    return details;
  }
  if (name === 'list_conversion_jobs') {
    const { query, libraryId, status, page = 1 } = args;
    const limit = 20;
    const { jobs, total } = await conversions.listMcpJobs({ query, libraryId, status, offset: (page - 1) * limit, limit });
    return { jobs: jobs.map(mcpJob), total, page, pages: Math.max(1, Math.ceil(total / limit)) };
  }
  if (name === 'preview_conversion') {
    try { parsePdfPages(args.pages); }
    catch { throw new McpToolError('PAGE_SELECTION_INVALID', 400); }
    const { job } = await conversions.start({ ...args, format: 'EPUB', requestId: args.requestId ?? randomUUID() });
    return { job: mcpJob(job) };
  }
  if (name === 'submit_conversion') {
    if (args.previewJobId) {
      const preview = await conversions.job(args.previewJobId);
      if (!isLibraryConversion(preview) || !preview.preview || preview.status !== 'completed' || preview.aiModel) {
        throw new McpToolError('PREVIEW_UNAVAILABLE', 409);
      }
    }
    const { job } = await conversions.start({ ...args, format: args.format ?? 'EPUB', requestId: args.requestId ?? randomUUID() });
    return { job: mcpJob(job) };
  }
  const job = await conversions.job(args.id);
  if (!isLibraryConversion(job)) throw new McpToolError('JOB_NOT_FOUND', 404);
  if (name === 'cancel_conversion') return { job: mcpJob((await conversions.cancel({ id: args.id })).job) };
  const visibleJob = mcpJob(job);
  if (!args.previewText || !job.preview || job.status !== 'completed') return { job: visibleJob };
  const preview = await conversions.previewResult(job.id);
  return {
    job: visibleJob,
    preview: preview?.pages.slice(0, 5).map(({ page, text, ocr, warning }) => ({
      page, text: text.slice(0, 1200), truncated: text.length > 1200, ocr, ...(warning && { warning }),
    })) || [],
    previewHasMorePages: (preview?.pages.length || 0) > 5,
  };
}
