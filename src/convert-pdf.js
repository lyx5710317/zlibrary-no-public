import { spawn } from 'node:child_process';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { maxJupiterLines } from './jupiter-notes.js';
import { reflowPdfPages } from './pdf-ai.js';

export const pdfUnavailable = '缺少内置 PDF 识别组件，请在设置的诊断页检查转换组件。';
export const maxPdfTextBytes = 64 * 1024 * 1024;
const maxFrame = 4 * 1024 * 1024;
export const maxPdfPages = 3000;
export const maxPreviewPages = 20;
export const pdfLayouts = new Set(['horizontal', 'vertical-rtl']);
export const pdfLanguages = new Set(['auto', 'zh-Hant', 'ja']);
const pageWarnings = new Set(['EMPTY', 'PAGE_READ']);
const messages = {
  PDF_OPEN: '无法读取 PDF，文件可能已损坏或受密码保护。',
  PAGE_READ: 'PDF 有页面无法读取或识别，转换未完成。',
  OCR_RUNTIME: '内置 OCR 组件或模型无法加载，请检查应用安装。',
  PAGE_LIMIT: 'PDF 超过 3000 页，请拆分后转换。',
  PAGE_RANGE: '指定页码超出 PDF 的实际页数，请重新填写。',
};

export class PdfWorkerError extends Error {}

export function parsePdfPages(input, { rerun = false } = {}) {
  const action = rerun ? '重跑' : '试转';
  if (typeof input !== 'string' || !input.trim() || input.length > 200) throw new Error(`请输入要${action}的页码，例如 5, 12-15。`);
  const pages = new Set();
  for (const part of input.normalize('NFKC').trim().split(/[,、]/u)) {
    const range = /^(\d{1,4})(?:\s*[-–—−]\s*(\d{1,4}))?$/u.exec(part.trim());
    if (!range) throw new Error('页码格式无效，请使用逗号分隔页码或范围，例如 5, 12-15。');
    const first = Number(range[1]), last = Number(range[2] || range[1]);
    if (first < 1 || last < first || last > maxPdfPages) throw new Error('请输入有效的 PDF 页码，范围起始页应小于或等于结束页。');
    for (let page = first; page <= last; page++) {
      pages.add(page);
      if (pages.size > maxPreviewPages) throw new Error(`每次最多${action} ${maxPreviewPages} 页，请缩小页码范围。`);
    }
  }
  return [...pages].sort((a, b) => a - b);
}

function validPdfPages(value) {
  return Array.isArray(value) && value.length > 0 && value.length <= maxPdfPages
    && value.every((page, index) => Number.isInteger(page) && page > (value[index - 1] ?? 0) && page <= maxPdfPages);
}

export function validPreviewPages(value) {
  return validPdfPages(value) && value.length <= maxPreviewPages;
}

export function validPageDetails(frame) {
  return frame && Number.isInteger(frame.page) && frame.page >= 1
    && Number.isInteger(frame.total) && frame.total >= frame.page && frame.total <= maxPdfPages
    && typeof frame.text === 'string' && typeof frame.ocr === 'boolean'
    && (frame.warning === undefined || pageWarnings.has(frame.warning))
    && (frame.image === undefined || typeof frame.image === 'boolean')
    && (frame.chapter === undefined || (typeof frame.chapter === 'string' && frame.chapter.length > 0 && frame.chapter.length <= 320))
    && (frame.possibleMargins === undefined || (Array.isArray(frame.possibleMargins) && frame.possibleMargins.length <= 2
      && frame.possibleMargins.every(line => typeof line === 'string' && line.length >= 2 && line.length <= 100)))
    && (frame.enhancedBy === undefined || ['api', 'agent'].includes(frame.enhancedBy))
    && (frame.ai === undefined || frame.ai === 'checked' || frame.ai === 'fallback')
    && (frame.aiFallback === undefined || (frame.ai === 'fallback' && ['PROVIDER', 'RESPONSE'].includes(frame.aiFallback)))
    && (frame.lowConfidence === undefined || (Array.isArray(frame.lowConfidence) && frame.lowConfidence.length <= 25
      && frame.lowConfidence.every(item => typeof item === 'string' && item.length <= 200)));
}

export async function pdfWorkerAvailable(executable) {
  if (typeof executable !== 'string' || !path.isAbsolute(executable)) return false;
  const [worker, ...models] = await Promise.all([executable, ...[
    'PP-OCRv6_det_small.onnx', 'PP-OCRv6_rec_small.onnx', 'ch_ppocr_mobile_v2.0_cls_mobile.onnx',
  ].map(model => path.join(path.dirname(executable), '_internal', 'rapidocr', 'models', model))].map(file => stat(file).catch(() => null)));
  return Boolean(worker?.isFile() && worker.size && (process.platform === 'win32' || (worker.mode & 0o111))
    && models.every(model => model?.isFile() && model.size));
}

function validNoteGeometry({ lines, boxes }) {
  return Array.isArray(lines) && Array.isArray(boxes) && lines.length === boxes.length
    && lines.every(line => typeof line === 'string' && line.trim())
    && boxes.every(box => Array.isArray(box) && box.length === 4
      && box.every(value => Number.isFinite(value) && value >= 0 && value <= 1) && box[0] < box[2] && box[1] < box[3]);
}

function cleanPdfText(text) {
  return text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/gu, '').trim();
}

async function readPdf({ executable, input, signal = new AbortController().signal, ocr, onProgress, layout, language,
  pages, previewDirectory, continueOnPageError, onPage, imageOnly = false, noteLines = false, includeNoteGeometry = false }) {
  signal.throwIfAborted();
  if (pages !== undefined && !validPdfPages(pages)) throw new Error(messages.PAGE_RANGE);
  if (previewDirectory !== undefined && (typeof previewDirectory !== 'string' || !path.isAbsolute(previewDirectory)
      || !validPreviewPages(pages))) throw new Error('无效的 PDF 原页预览目录或页码。');
  const args = [input, ocr ? 'ocr' : 'auto'];
  if (layout) args.push('--layout', layout);
  if (language) args.push('--language', language);
  if (pages) args.push('--pages', pages.join(','));
  if (previewDirectory) args.push('--preview-dir', previewDirectory);
  if (continueOnPageError) args.push('--continue-on-page-error');
  if (imageOnly) args.push('--image-only');
  if (noteLines) args.push('--note-lines');
  if (includeNoteGeometry) args.push('--include-note-geometry');
  const child = spawn(executable, args, {
    cwd: path.dirname(executable), windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
  });
  const allPages = [];
  const textLimit = previewDirectory ? 8 * 1024 * 1024 : maxPdfTextBytes;
  let total = 0, textSize = 0, workerError;
  let frameChunks = [];
  let frameBytes = 0;
  const completed = new Promise(resolve => child.once('close', resolve));
  child.once('error', () => { workerError ??= new PdfWorkerError('无法启动内置 PDF 识别组件，请检查应用安装。'); });
  const invalidFrame = () => new PdfWorkerError('内置 PDF 组件返回了无法读取的页面结果。');

  async function accept(line) {
    let frame;
    try { frame = JSON.parse(line); } catch { throw invalidFrame(); }
    if (Object.hasOwn(messages, frame?.error)) throw new PdfWorkerError(messages[frame.error]);
    const processed = allPages.length;
    if (!validPageDetails(frame) || (total && total !== frame.total)
        || frame.page !== (pages ? pages[processed] : processed + 1)
        || (noteLines && (!frame.ocr || !validNoteGeometry(frame)))) throw invalidFrame();
    total = frame.total;
    textSize += Buffer.byteLength(frame.text);
    if (textSize > textLimit) {
      throw new PdfWorkerError(previewDirectory ? '试转文字过多，请缩小页码范围。' : 'PDF 提取的文字超过 64 MB，请拆分后转换。');
    }
    const text = cleanPdfText(frame.text);
    const { page, ocr, lowConfidence = [], image, warning, chapter } = frame;
    const record = { page, total, text, ocr, lowConfidence, ...(image && { image }), ...(warning && { warning }),
      ...(chapter && { chapter: cleanPdfText(chapter).replace(/\s+/gu, ' ').trim() || undefined }),
      ...(noteLines && { lines: frame.lines, boxes: frame.boxes }) };
    if (includeNoteGeometry && ocr && text && frame.lines?.length <= maxJupiterLines && validNoteGeometry(frame)) {
      const lines = frame.lines.map(cleanPdfText);
      if (lines.every(line => line && !/[\r\n]/u.test(line)) && lines.join('\n') === text) {
        Object.assign(record, { lines, boxes: frame.boxes });
      }
    }
    timer.refresh();
    allPages.push(record);
    // Pause pipe consumption while the caller writes an ordered page checkpoint.
    await onPage?.(record);
    signal.throwIfAborted();
    if (workerError) throw workerError;
    onProgress?.({ page: allPages.length, total: pages?.length ?? total });
  }
  const abort = () => {
    child.kill('SIGKILL');
    // An inherited worker pipe can stay open after the direct child exits.
    child.stdout.destroy();
  };
  signal.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(() => {
    workerError ??= new PdfWorkerError(noteLines ? 'PDF 本页脚注文字识别超时，请重试。'
      : imageOnly ? '读取 PDF 原页超时，请重试。' : 'PDF 识别长时间没有返回新页面，可从已保存的页面继续转换。');
    abort();
  }, (imageOnly || noteLines ? 1 : 5) * 60 * 1000);
  try {
    for await (const chunk of child.stdout) {
      signal.throwIfAborted();
      if (workerError) throw workerError;
      let start = 0;
      while (start < chunk.length) {
        const newline = chunk.indexOf(0x0a, start);
        const segment = chunk.subarray(start, newline === -1 ? chunk.length : newline);
        frameBytes += segment.length;
        if (frameBytes > maxFrame) throw invalidFrame();
        if (newline === -1) {
          frameChunks.push(segment);
          break;
        }
        const line = (frameChunks.length ? Buffer.concat([...frameChunks, segment], frameBytes) : segment).toString('utf8');
        frameChunks = [];
        frameBytes = 0;
        await accept(line);
        start = newline + 1;
      }
    }
    const code = await completed;
    signal.throwIfAborted();
    if (workerError) throw workerError;
    if ((noteLines || includeNoteGeometry) && code === 2 && !total) throw new PdfWorkerError('当前 PDF 识别组件不支持脚注行定位，请更新 Windows 应用。');
    if (code !== 0 || !total || allPages.length !== (pages?.length ?? total) || frameBytes) {
      throw new PdfWorkerError('内置 PDF 组件未能完成所有页面，请检查文件或应用安装。');
    }
    return allPages;
  } catch (error) {
    abort();
    await completed;
    signal.throwIfAborted();
    if (workerError) throw workerError;
    throw error;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', abort);
  }
}

export async function extractPdfPages({ pdfLanguage, ...options }) {
  if (!await pdfWorkerAvailable(options.executable)) throw new PdfWorkerError(pdfUnavailable);
  return readPdf({ ...options, language: pdfLanguage });
}

export async function extractPdfNotePage({ executable, input, page, signal }) {
  if (!await pdfWorkerAvailable(executable)) throw new PdfWorkerError(pdfUnavailable);
  const [{ total, lines, boxes }] = await readPdf({ executable, input, signal, pages: [page], ocr: true, noteLines: true });
  return { page, total, lines, boxes };
}

export async function renderPdfPage({ executable, input, signal, page, previewDirectory }) {
  if (typeof executable !== 'string' || !path.isAbsolute(executable) || !(await stat(executable).catch(() => null))?.isFile()) {
    throw new Error(pdfUnavailable);
  }
  if (previewDirectory === undefined) throw new Error('无效的 PDF 原页预览目录。');
  const [result] = await readPdf({ executable, input, signal, pages: [page], previewDirectory, imageOnly: true });
  return result.image === true;
}

export async function previewPdf({ pdfLanguage, formatter, ...options }) {
  const pages = await extractPdfPages({ ...options, pdfLanguage });
  return reflowPdfPages(pages, { ...options, formatter, language: pdfLanguage || options.language });
}
