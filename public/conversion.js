import { serviceText, tr, locale } from './i18n.js';
import {
  active, statusLabels, exportLabels, rerunLabels, resumeLabels,
  previewWarnings, aiFallbackReasons, batchLabel, batchProgress, batchResult, pdfProgressLabel, unavailablePdfModelReason,
} from './conversion-status.js';
export { unavailablePdfModelReason };
import { createCorpusPicker } from './corpus.js';

const dialog = document.querySelector('#conversion-dialog');
const form = dialog.querySelector('#conversion-form');
const startButton = form.querySelector('#conversion-start');
const bookName = form.querySelector('#conversion-book');
const bookFormat = form.querySelector('#conversion-format');
const host = document.querySelector('#view-conversion');
const tabs = [...dialog.querySelectorAll('[data-conversion-tab]')];
const picker = dialog.querySelector('#conversion-picker');
const chooseLibrary = dialog.querySelector('#conversion-choose-library');
const pickerQuery = picker.querySelector('input');
const rows = picker.querySelector('#conversion-books');
const pages = picker.querySelector('#conversion-pages');
const exportOptions = form.querySelector('#conversion-export-options');
const exportFormats = form.querySelector('#conversion-export-formats');
const exportInputs = [...exportFormats.querySelectorAll('input[type="checkbox"]')];
const markdownLayoutLabel = form.querySelector('#conversion-markdown-layout-label');
const markdownLayout = form.querySelector('#conversion-markdown-layout');
const chooseDestination = form.querySelector('#conversion-export-directory');
const destinationLabel = form.querySelector('#conversion-export-destination');
const pdfOptions = form.querySelector('#conversion-pdf-options');
const epubOptions = form.querySelector('#conversion-epub-options');
const targets = form.querySelector('#convert-targets');
const cover = form.querySelector('#convert-cover');
const inputArea = dialog.querySelector('#conversion-input');
const descriptions = {
  EPUB: '可调字号，适合手机和阅读器', TXT: '仅保留文字，不含图片和样式',
  PDF: '按 A4 重新分页，适合打印', AZW3: '适用于支持 KF8 的 Kindle',
  MOBI: '现代 MOBI，早期 Kindle 可能不兼容', FB2: '保留章节和基础排版，复杂样式会简化',
  horizontal: '将 EPUB 调整为横排', 'vertical-rtl': '将 EPUB 调整为从右向左的竖排',
};

const useOcr = form.querySelector('#convert-ocr');
const ocrSettings = form.querySelector('#convert-ocr-settings');
const saveOptions = form.querySelector('#convert-saving');
const addLibrary = form.querySelector('#convert-add-library');
const keepOriginal = form.querySelector('#convert-keep-original');
const folder = form.querySelector('#convert-folder');
const folderLabel = form.querySelector('#convert-folder-label');
const chooseFolder = form.querySelector('#convert-choose-folder');
const forceOcr = form.querySelector('#conversion-force-ocr');
const aiHelp = form.querySelector('#conversion-pdf-ai-help');
const aiProvider = form.querySelector('#conversion-ai-provider');
const modelSettingsButton = form.querySelector('#conversion-pdf-model-settings');
const apiSettingsButton = form.querySelector('#conversion-pdf-api-settings');
const aiProviderLabels = new Map(Array.from(aiProvider.options, option => [option.value, option.textContent]));
const jobsList = dialog.querySelector('#conversion-jobs');
const availabilityNotice = dialog.querySelector('#conversion-availability');
const actionNotice = dialog.querySelector('#conversion-notice');
const openButton = document.querySelector('#open-conversions');
const chooseLocalButton = dialog.querySelector('#conversion-choose-local');
const chooseLocalFile = window.desktopLibrary?.chooseConversionFile;
const chooseExportDirectory = window.desktopLibrary?.chooseExportDirectory;
const openExportDirectory = window.desktopLibrary?.openExportDirectory;
const pdfLayout = form.querySelector('#conversion-pdf-layout');
const pdfLanguage = form.querySelector('#conversion-pdf-language');
const previewPane = dialog.querySelector('#conversion-preview');
const previewTitle = previewPane.querySelector('#conversion-preview-title');
const previewBack = previewPane.querySelector('#conversion-preview-back');
const previewStatus = previewPane.querySelector('#conversion-preview-status');
const previewContent = previewPane.querySelector('#conversion-preview-content');
const previewColumns = previewPane.querySelector('#conversion-preview-columns');
const previewPage = previewPane.querySelector('#conversion-preview-page');
const previewMethod = previewPane.querySelector('#conversion-preview-method');
const previewWarning = previewPane.querySelector('#conversion-preview-warning');
const previewImage = previewPane.querySelector('#conversion-preview-image');
const previewImageViewport = previewPane.querySelector('#conversion-preview-image-viewport');
const previewZoom = previewPane.querySelector('#conversion-preview-zoom');
const previewNoImage = previewPane.querySelector('#conversion-preview-no-image');
const previewText = previewPane.querySelector('#conversion-preview-text');
const previewTextTitle = previewPane.querySelector('#conversion-preview-text-title');
const previewLow = previewPane.querySelector('#conversion-preview-low');
const previewLowLines = previewPane.querySelector('#conversion-preview-low-lines');
const jupiterPreview = previewPane.querySelector('#conversion-jupiter-preview');
const jupiterStatus = jupiterPreview.querySelector('#conversion-jupiter-status');
const jupiterActions = jupiterPreview.querySelector('#conversion-jupiter-actions');
const jupiterStart = jupiterPreview.querySelector('#conversion-jupiter-start');
const jupiterCancel = jupiterPreview.querySelector('#conversion-jupiter-cancel');
const jupiterSettings = jupiterPreview.querySelector('#conversion-jupiter-settings');
const jupiterNotes = jupiterPreview.querySelector('#conversion-jupiter-notes');
const workspaceControls = previewPane.querySelector('#conversion-pdf-workspace-controls');
const workspacePrevious = previewPane.querySelector('#conversion-pdf-workspace-previous');
const workspaceNext = previewPane.querySelector('#conversion-pdf-workspace-next');
const workspaceLayout = previewPane.querySelector('#conversion-pdf-workspace-layout');
const workspaceLanguage = previewPane.querySelector('#conversion-pdf-workspace-language');
const workspaceOcr = previewPane.querySelector('#conversion-pdf-workspace-ocr');
const workspaceReselect = previewPane.querySelector('#conversion-pdf-workspace-reselect');
const workspaceRerun = previewPane.querySelector('#conversion-pdf-workspace-rerun');
const workspaceBatch = previewPane.querySelector('#conversion-pdf-workspace-batch');
const workspaceBatchPages = workspaceBatch.querySelector('#conversion-pdf-workspace-batch-pages');
const workspaceBatchReview = workspaceBatch.querySelector('#conversion-pdf-workspace-batch-review');
const workspaceBatchFailed = workspaceBatch.querySelector('#conversion-pdf-workspace-batch-failed');
const workspaceBatchSubmit = workspaceBatch.querySelector('#conversion-pdf-workspace-batch-submit');
const workspaceEnhance = workspaceBatch.querySelector('#conversion-pdf-workspace-enhance');
const workspaceEnhanceHelp = workspaceBatch.querySelector('#conversion-pdf-workspace-enhance-help');
const workspaceBatchCancel = previewPane.querySelector('#conversion-pdf-workspace-batch-cancel');
const workspaceBatchStatus = previewPane.querySelector('#conversion-pdf-workspace-batch-status');
const workspaceResume = previewPane.querySelector('#conversion-pdf-workspace-resume');
const workspaceRebuild = previewPane.querySelector('#conversion-pdf-workspace-rebuild');
const workspaceCancel = previewPane.querySelector('#conversion-pdf-workspace-cancel');
const workspaceProgress = previewPane.querySelector('#conversion-pdf-workspace-progress');
const workspaceRaw = previewPane.querySelector('#conversion-pdf-workspace-raw');
const workspaceRawText = previewPane.querySelector('#conversion-pdf-workspace-raw-text');
const workspaceExportToggle = previewPane.querySelector('#conversion-pdf-workspace-export-toggle');
const workspaceExportForm = previewPane.querySelector('#conversion-pdf-workspace-export-form');
const workspaceExportFormats = workspaceExportForm.querySelector('#conversion-pdf-workspace-export-formats');
const workspaceExportInputs = [...workspaceExportFormats.querySelectorAll('input[type="checkbox"]')];
const workspaceMerge = workspaceExportForm.querySelector('#conversion-pdf-workspace-merge');
const workspaceDirectory = workspaceExportForm.querySelector('#conversion-pdf-workspace-directory');
const workspaceDestination = workspaceExportForm.querySelector('#conversion-pdf-workspace-destination');
const workspaceExport = workspaceExportForm.querySelector('#conversion-pdf-workspace-export');

const outputs = new Map([['EPUB', 'TXT'], ['TXT', 'EPUB'], ['PDF', 'EPUB'], ['FB2', 'EPUB'], ['MOBI', 'EPUB'], ['AZW3', 'EPUB']]);

const exportableBooks = new Set(['EPUB', 'TXT', 'FB2']);
const kindleBooks = new Set(['MOBI', 'AZW3']);
const exportNames = new Map([['markdown', 'Markdown'], ['jsonl', 'JSONL']]);
const activeRefreshDelay = 1200;
const idleRefreshDelay = 5000;
const batchPageLimit = 20;
const retiredPdfModelMessage = tr('此任务使用的离线分段方式已停用。请重新打开原 PDF，用本地规则或自定义 API 新建任务。');
const dates = new Intl.DateTimeFormat(locale, { dateStyle: 'short', timeStyle: 'short' });
let current;

export function hasConversionDraft() {
  if (current?.corpus) return Boolean(current.corpus.selected.size || current.corpus.destination);
  return Boolean(current?.book && ['convert', 'export'].includes(current.section));
}

export function conversionOutputFormat(format) {
  return outputs.get(format);
}

export async function batchConversionTargets(items) {
  const { targets } = await request();
  const choices = new Map();
  for (const item of items) {
    for (const target of targets[item.format] || []) {
      if (item.format === target || (item.availability && item.availability !== 'available')) continue;
      if (!choices.has(target)) choices.set(target, new Set());
      choices.get(target).add(item.id);
    }
  }
  return choices;
}

function selectedPdfAi(view) {
  if (!useOcr.checked) return 'rules';
  const source = view.aiChoice ?? view.pdfAi?.source;
  return aiProviderLabels.has(source) ? source : 'rules';
}

function targetFormat(view) {
  return view.outputLayout ? 'EPUB' : view.format;
}

function outputAllowed(view, format) {
  const source = view.book?.format;
  if (view.targets) return Boolean(view.targets[source]?.includes(format));
  if (source === 'PDF' && !view.pdfAvailable || kindleBooks.has(source) && !view.kindleAvailable) return false;
  if (format === 'PDF') return view.epubPdfAvailable;
  return !kindleBooks.has(format) || view.epubAzw3Available;
}

function selectTarget(view, key) {
  view.outputLayout = ['vertical-rtl', 'horizontal'].includes(key) ? key : undefined;
  view.format = view.outputLayout ? 'EPUB' : key;
}

function focusBookOptions(view) {
  const field = view.section === 'export'
    ? exportFormats.querySelector('input:enabled') || chooseDestination
    : targets.querySelector('button[aria-pressed="true"]:enabled') || targets.querySelector('button:enabled');
  (field || dialog.querySelector('#convert-change')).focus();
}

function renderTargets(view) {
  const source = view.book?.format;
  if (!source) return;
  if (targets.dataset.source !== source) {
    targets.dataset.source = source;
    targets.replaceChildren();
    for (const key of Object.keys(descriptions)) {
      const layout = key === 'horizontal' || key === 'vertical-rtl';
      if (source === key || (layout && source !== 'EPUB')) continue;
      const label = layout ? (key === 'horizontal' ? tr('EPUB 横排') : tr('EPUB 右起竖排')) : key;
      const button = createNode('button', 'button', label);
      button.type = 'button';
      button.dataset.convertTo = key;
      button.addEventListener('click', () => {
        if (!current || current.busy) return;
        selectTarget(current, key);
        render(current);
      });
      targets.append(button);
    }
  }
  const selected = view.outputLayout || view.format;
  for (const button of targets.children) {
    const key = button.dataset.convertTo;
    button.setAttribute('aria-pressed', String(key === selected));
    const enabled = outputAllowed(view, outputs.has(key) ? key : 'EPUB');
    button.disabled = view.busy || !enabled;
    button.title = enabled ? tr(descriptions[key]) : tr('组件不可用，请在设置的诊断页检查');
  }
}

export function supportsBookExport(format) {
  return Boolean(chooseExportDirectory) && exportableBooks.has(format);
}

function selectedExports(inputs = exportInputs) {
  return inputs.filter(input => input.checked).map(input => input.value);
}

function notice(node, message, error = false) {
  node.hidden = !message;
  if (node.textContent !== (message || '')) node.textContent = message || '';
  node.classList.toggle('danger', error);
}

async function request(action = '', input, signal, base = '/api/conversions') {
  const timeout = AbortSignal.timeout(input === undefined ? 12_000 : 45_000);
  const response = await fetch(base + action, input === undefined ? {
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  } : {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-local-client': '1' },
    body: JSON.stringify(input), signal: timeout,
  });
  const result = await response.json().catch(() => null);
  if (!response.ok || !result) throw new Error(serviceText(result?.error) || tr('暂时无法连接转换服务。'));
  return result;
}

function createNode(tag, className, text) {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

const corpusPicker = createCorpusPicker({
  dialog, getView: () => current, renderView: render, request, submit, pickDirectory: pickExportDestination,
  hasDirectoryPicker: Boolean(chooseExportDirectory), createNode, notice, clearNotice: () => notice(actionNotice, ''),
});

function resultControl(view, job) {
  const exported = job.format === 'EXPORT' || job.format === 'CORPUS';
  const id = exported || job.fileOnly ? job.id : job.resultLibraryId;
  const openResult = exported ? openExportDirectory : job.fileOnly ? window.desktopLibrary?.openConvertedFile : window.desktopLibrary?.openLibraryFile;
  if (job.fileOnly && !openResult) return null;
  if (exported && !openResult) return null;
  if (!openResult) {
    const link = createNode('a', 'button small', tr('保存副本'));
    link.href = '/api/library/files/' + encodeURIComponent(id);
    return link;
  }
  const button = createNode('button', 'button small', exported ? tr('打开导出目录') : tr('打开文件'));
  button.type = 'button';
  button.addEventListener('click', async () => {
    button.disabled = true;
    try {
      if (!await openResult(id)) {
        throw new Error(exported ? tr('无法打开导出目录，请确认文件夹仍在原位置。') : tr('无法打开转换文件，请在「我的书库」核对文件位置。'));
      }
    } catch (error) {
      if (current === view) notice(actionNotice, serviceText(error.message), true);
    } finally {
      button.disabled = false;
    }
  });
  return button;
}

function zoomPreviewImage(zoomed) {
  previewImageViewport.classList.toggle('zoomed', zoomed);
  previewImageViewport.tabIndex = zoomed ? 0 : -1;
  previewImageViewport.scrollTo(0, 0);
  previewZoom.textContent = zoomed ? tr('恢复适应') : tr('放大原页');
}

function clearPreview(view) {
  view.preview?.read.abort();
  view.preview?.pageRead?.abort();
  clearJupiterPreview(view.preview);
  view.preview = null;
  zoomPreviewImage(false);
  previewImage.removeAttribute('src');
}

function workspacePath(preview) {
  return '/pdf/' + encodeURIComponent(preview.job.id);
}

function clearJupiterPreview(preview) {
  const state = preview?.jupiter;
  state?.read.abort();
  clearTimeout(state?.timer);
  if (preview) preview.jupiter = undefined;
  jupiterPreview.hidden = true;
  jupiterNotes.replaceChildren();
  jupiterNotes.hidden = true;
}

function activeJupiterPreview(state) {
  return !host.hidden && current?.preview?.jupiter === state;
}

function renderJupiterNotes(result) {
  const lines = result?.lines || [];
  const links = result?.links || [];
  const notes = result?.state === 'completed' && Array.isArray(result.notes) ? result.notes : [];
  jupiterNotes.replaceChildren(...notes.map(({ start, end, kind }) => {
    const label = kind === 'footnote' ? tr('页脚注') : tr('尾注');
    const range = start === end ? tr`第 ${start} 行` : tr`第 ${start}–${end} 行`;
    const item = createNode('li', '');
    item.append(createNode('strong', '', `${label} · ${range}`), createNode('pre', '', lines.slice(start - 1, end).join('\n')));
    const references = links.filter(link => link.start === start && link.end === end);
    if (references.length) item.append(createNode('p', '', references.map(link => (
      tr`正文第 ${link.line} 行${link.symbol ? `（${link.symbol}）` : ''}`
    )).join(' · ')));
    return item;
  }));
  jupiterNotes.hidden = !notes.length;
}

function renderJupiterPreview(state) {
  const result = state.result;
  const installed = state.model?.state === 'installed';
  const enabled = installed && state.model.enabled === true;
  const running = result?.state === 'running';
  const statuses = {
    running: tr('正在识别本页脚注和尾注。耗时随页面行数变化，可随时取消。'), cancelled: tr('已取消识别。'),
    completed: `${result?.notes?.length ? tr`标注了 ${result.notes.length} 处注释` : tr('本页未检测到脚注或尾注')}${result?.modelVersion ? tr` · 模型 ${result.modelVersion}` : ''}`,
    failed: serviceText(result?.error) || tr('本页注释识别失败，可以重试。'),
  };
  const ready = enabled ? tr('可识别本页脚注、尾注及正文引用。') : installed ? tr('在「AI配置」打开模型开关后即可识别。')
    : state.model?.state === 'unavailable' ? tr('当前构建暂未提供此模型下载。')
      : state.model ? tr('在「AI配置」下载并启用模型后即可识别。') : tr('正在读取模型状态…');
  const resultStatus = statuses[result?.state];
  const guidance = !resultStatus || (!enabled && !running) ? ready : '';
  const message = state.actionMessage || serviceText(state.error) || [resultStatus, guidance].filter(Boolean).join(' · ');
  if (jupiterStatus.textContent !== message) jupiterStatus.textContent = message;
  jupiterStatus.classList.toggle('danger-text', Boolean(serviceText(state.error) || result?.state === 'failed'));
  jupiterActions.hidden = false;
  jupiterStart.disabled = Boolean(!enabled || state.actionMessage || running || !result);
  jupiterStart.textContent = result?.state === 'completed' ? tr('重新识别本页') : tr('识别本页脚注与尾注');
  jupiterCancel.hidden = !running;
  jupiterCancel.disabled = Boolean(state.actionMessage);
  jupiterSettings.hidden = enabled || running;
  if (state.renderedResult !== result && result?.state !== 'running') {
    state.renderedResult = result;
    renderJupiterNotes(result);
  }
}

function scheduleJupiterPreviewRefresh(state) {
  clearTimeout(state.timer);
  if (state.result?.state === 'running' && !document.hidden && activeJupiterPreview(state)) {
    state.timer = setTimeout(() => void readJupiterPreview(state), 1000);
  }
}

async function readJupiterPreview(state, readModel = false) {
  if (!state || !activeJupiterPreview(state) || state.reading || state.actionMessage || document.hidden) return;
  state.reading = true;
  const revision = state.revision;
  const modelBefore = state.model;
  const query = new URLSearchParams(state.input);
  try {
    const [result, model] = await Promise.all([
      request(`/preview?${query}`, undefined, state.read.signal, '/api/jupiter'),
      readModel || !state.model ? request('/model', undefined, state.read.signal, '/api/jupiter') : state.model,
    ]);
    if (!activeJupiterPreview(state) || revision !== state.revision) return;
    if (result.page !== state.input.page) throw new Error(tr('无法读取本页注释状态。'));
    if (state.model === modelBefore) state.model = model;
    state.result = result;
    state.error = '';
    renderJupiterPreview(state);
  } catch (error) {
    if (activeJupiterPreview(state) && revision === state.revision) {
      state.error = serviceText(error.message);
      renderJupiterPreview(state);
    }
  } finally {
    state.reading = false;
    scheduleJupiterPreviewRefresh(state);
  }
}

async function actJupiterPreview(state, cancel) {
  if (!state || state.actionMessage || !activeJupiterPreview(state)) return;
  state.actionMessage = cancel ? tr('正在取消识别…') : tr('正在提交本页识别…');
  state.error = '';
  state.revision++;
  clearTimeout(state.timer);
  renderJupiterPreview(state);
  try {
    const result = await request(cancel ? '/preview/cancel' : '/preview', state.input, undefined, '/api/jupiter');
    if (!activeJupiterPreview(state)) return;
    if (result.page !== state.input.page) throw new Error(tr('无法读取本页注释状态。'));
    state.result = result;
    if (result.state === 'running') renderJupiterNotes();
  } catch (error) {
    if (activeJupiterPreview(state)) state.error = serviceText(error.message);
  } finally {
    if (activeJupiterPreview(state)) {
      state.actionMessage = '';
      renderJupiterPreview(state);
      scheduleJupiterPreviewRefresh(state);
    }
  }
}

function showJupiterPreview(preview, page) {
  if (preview.workspace && page.modelNotes) {
    const result = page.modelNotes;
    clearJupiterPreview(preview);
    jupiterPreview.hidden = false;
    jupiterActions.hidden = true;
    const found = result.notes?.length;
    const message = result.state === 'completed' ? (found ? tr`识别到 ${found} 处注释` : tr('本页未检测到脚注或尾注'))
      : result.state === 'failed' ? (serviceText(result.error) || tr('本页注释识别失败。')) : tr('本页未运行注释识别');
    jupiterStatus.textContent = [message, result.version && tr`模型 ${result.version}`].filter(Boolean).join(' · ');
    jupiterStatus.classList.toggle('danger-text', result.state === 'failed');
    renderJupiterNotes(result);
    return;
  }
  const supported = preview.workspace && preview.job.status === 'completed'
    && preview.job.layout !== 'vertical-rtl' && !page.warning && page.text?.trim();
  if (supported && preview.jupiter?.input.page === page.page) return;
  const model = preview.jupiter?.model;
  clearJupiterPreview(preview);
  if (!supported) return;
  const state = { input: { jobId: preview.job.id, page: page.page }, read: new AbortController(), revision: 0, model };
  preview.jupiter = state;
  jupiterPreview.hidden = false;
  renderJupiterPreview(state);
  void readJupiterPreview(state);
}

function renderPreviewPage(view) {
  const preview = view.preview;
  const workspace = preview?.workspace;
  const page = preview?.page;
  if (!page) return;
  const ai = page.ai === 'checked' ? tr(' · AI 已检查分段') : page.ai === 'fallback'
    ? tr` · 已回退到本地规则（${aiFallbackReasons.get(page.aiFallback) || tr('保留原断行')}）` : '';
  const method = page.saved === false ? tr('尚无记录') : page.ocr ? 'OCR' : tr('文字层');
  const enhanced = page.enhancedBy === 'agent' ? tr(' · Agent 整理') : '';
  const savedCount = workspace && preview.metadata.savedCount < page.total ? tr` · 已保存 ${preview.metadata.savedCount} 页` : '';
  previewMethod.textContent = tr`第 ${page.page} 页，共 ${page.total} 页 · ${method}${ai}${enhanced}${savedCount}`;
  const warning = page.saved === false ? tr('此页尚无处理记录，可以重跑本页。') : previewWarnings.get(serviceText(page.warning))
    || (page.possibleMargins?.length ? tr`疑似重复页眉或页脚 · ${page.possibleMargins.join(' · ')}` : '');
  notice(previewWarning, warning, page.warning === 'PAGE_READ');
  const imagePath = `/api/conversions${workspacePath(preview)}/${page.page}.jpg`;
  const hasImage = page.imageAvailable === true;
  zoomPreviewImage(false);
  previewImageViewport.hidden = !hasImage;
  previewZoom.hidden = !hasImage;
  previewNoImage.hidden = hasImage;
  if (hasImage) {
    previewImage.alt = tr`原页图像，第 ${page.page} 页`;
    previewImage.src = imagePath;
  } else previewImage.removeAttribute('src');
  previewText.textContent = page.text || tr('此页没有可显示的文字。');
  previewTextTitle.textContent = workspace ? tr('整理后文字') : tr('提取文字');
  workspaceRaw.hidden = !workspace || typeof page.rawText !== 'string';
  workspaceRawText.textContent = workspace ? page.rawText || tr('此页没有可显示的文字。') : '';
  workspaceRaw.open = false;
  const uncertain = Array.isArray(page.lowConfidence) ? page.lowConfidence : [];
  previewLowLines.replaceChildren(...uncertain.map(line => createNode('li', '', line)));
  previewLow.hidden = !uncertain.length;
  previewLow.open = false;
  showJupiterPreview(preview, page);
}

function workspacePageOptions(preview, metadata) {
  const statuses = new Map((metadata.pageStatuses || []).map(status => [status.page, status]));
  const saved = Array.isArray(metadata.savedPages) ? new Set(metadata.savedPages) : null;
  const reviewPages = new Set(metadata.reviewPages || []);
  const options = Array.from({ length: metadata.pageCount }, (_, index) => {
    const page = index + 1;
    const status = statuses.get(page);
    const label = saved && !saved.has(page) ? tr(' · 尚未处理')
      : reviewPages.has(page) || serviceText(status?.warning) || status?.reviewStatus === 'needs_review' ? tr(' · 待复核') : '';
    const option = createNode('option', '', tr`第 ${page} 页${label}`);
    option.value = page;
    return option;
  });
  previewPage.replaceChildren(...options);
  previewPage.value = preview.pageNumber;
}

function setWorkspaceMetadata(preview, metadata) {
  if (!Number.isInteger(metadata.pageCount) || metadata.pageCount < 1 || metadata.pageCount > 3000) {
    throw new Error(tr('无法读取 PDF 的页数。'));
  }
  preview.metadata = metadata;
  workspacePageOptions(preview, metadata);
}

async function readWorkspacePage(view, preview, pageNumber) {
  if (!preview.metadata || pageNumber < 1 || pageNumber > preview.metadata.pageCount) return;
  preview.pageRead?.abort();
  const read = new AbortController();
  preview.pageRead = read;
  preview.pageNumber = pageNumber;
  preview.page = null;
  previewPage.value = pageNumber;
  previewMethod.textContent = '';
  notice(previewWarning, '');
  notice(previewStatus, tr('正在读取页面…'));
  render(view);
  try {
    const page = await request(workspacePath(preview) + '/' + pageNumber, undefined, read.signal);
    if (current !== view || view.preview !== preview || read.signal.aborted) return;
    if (page.page !== pageNumber || page.total !== preview.metadata.pageCount) throw new Error(tr('无法读取该页的处理结果。'));
    preview.page = page;
    const defaults = preview.metadata.defaults || {};
    workspaceLayout.value = page.layout || defaults.layout || 'horizontal';
    workspaceLanguage.value = page.language || defaults.language || 'auto';
    workspaceOcr.value = (page.forceOcr ?? defaults.ocr) ? 'force' : 'auto';
    renderPreviewPage(view);
    notice(previewStatus, preview.job.aiProvider === 'local' && preview.job.status !== 'completed' ? retiredPdfModelMessage : '');
    render(view);
  } catch (error) {
    if (current === view && view.preview === preview && !read.signal.aborted) notice(previewStatus, serviceText(error.message), true);
  }
}

async function readWorkspace(view, preview, reloadPage) {
  preview.read.abort();
  const read = new AbortController();
  preview.read = read;
  try {
    const metadata = await request(workspacePath(preview), undefined, read.signal);
    if (current !== view || view.preview !== preview || read.signal.aborted) return;
    setWorkspaceMetadata(preview, metadata);
    if (reloadPage && (reloadPage === preview.pageNumber || !preview.page)) {
      await readWorkspacePage(view, preview, preview.pageNumber);
    } else render(view);
  } catch (error) {
    if (current === view && view.preview === preview && !read.signal.aborted) notice(previewStatus, serviceText(error.message), true);
  }
}

async function openPreview(view, job) {
  if (current !== view || view.busy) return;
  clearPreview(view);
  workspaceControls.open = false;
  const read = new AbortController();
  const workspace = job.pdfWorkspace;
  const preview = { job, read, workspace, pageNumber: 1 };
  view.preview = preview;
  const label = tr('逐页结果');
  previewTitle.textContent = job.sourceTitle ? `${job.sourceTitle} · ${label}` : label;
  notice(actionNotice, '');
  notice(previewStatus, tr`正在读取${label}…`);
  render(view);
  previewBack.focus();
  for (const input of workspaceExportInputs) input.checked = true;
  workspaceMerge.checked = false;
  workspaceBatchPages.value = '';
  await readWorkspace(view, preview, 1);
}

function jobAiLabel(job) {
  if (job.aiProvider === 'local') return tr`历史离线分段${job.aiModel ? `（${job.aiModel}）` : ''}`;
  if (job.aiProvider === 'model') return `${aiProviderLabels.get('model')}${job.aiModel ? `（${job.aiModel}）` : ''}`;
  if (!job.aiModel) return aiProviderLabels.get('rules');
  const location = job.aiLocation ? (job.aiLocation === 'local' ? tr('，本机') : tr('，远程')) : '';
  return `${aiProviderLabels.get('api')}（${job.aiModel}${location}）`;
}

function renderJob(view, job) {
  const row = createNode('li', 'conversion-job');
  row.dataset.conversionJob = job.id;
  row.tabIndex = -1;
  const info = createNode('div', 'conversion-job-info');
  const timestamp = Date.parse(job.updatedAt || job.createdAt);
  const corpus = job.format === 'CORPUS';
  const exported = job.format === 'EXPORT' || corpus;
  const batch = job.format === 'PDF_PAGES';
  const rerun = job.format === 'PDF_PAGE' || batch;
  const arrangement = job.outputLayout === 'vertical-rtl' ? tr(' · 竖排') : job.outputLayout === 'horizontal' ? tr(' · 横排') : '';
  const target = exported ? job.exportFormats?.map(format => format === 'markdown' && job.markdownLayout === 'chapters'
    ? tr('Markdown（按章）') : exportNames.get(format)).join(' + ') || tr('文档') : job.format;
  const formats = corpus ? tr`${job.sourceCount} 本书 · JSONL` : batch ? tr`PDF · ${job.aiModel ? tr('API 整理') : tr('多页重跑')} · ${job.pages.join('、')} 页` : rerun ? tr`PDF · 第 ${job.page} 页`
    : `${job.sourceFormat} → ${target}${arrangement}${job.pdfJobId && !exported ? tr(' · 从逐页结果生成') : ''}`;
  info.append(createNode('strong', '', job.sourceTitle || tr('书库文件')),
    createNode('p', '', Number.isFinite(timestamp) ? `${formats} · ${dates.format(timestamp)}` : formats));
  if (job.error) info.append(createNode('p', '', serviceText(job.error)));
  if (job.warning) info.append(createNode('p', '', serviceText(job.warning)));
  if (job.pdfTimings) {
    const stages = [['extractMs', job.textOnly ? tr('提取文字') : tr('提取与 OCR')], ['enhanceMs', tr('模型处理')], ['packageMs', tr('生成 EPUB').replace('EPUB', job.format)]];
    const timing = stages.filter(([key]) => Number.isFinite(job.pdfTimings[key]))
      .map(([key, name]) => tr`${name} ${(job.pdfTimings[key] / 1000).toFixed(1)} 秒`).join(' · ');
    if (timing) info.append(createNode('p', '', timing));
  }
  if (job.progress) {
    const phase = pdfProgressLabel(job.progress);
    const progress = job.progress.stage === 'encode' ? tr('正在生成') + ' ' + job.format : corpus ? tr`已处理 ${job.progress.completed} / ${job.progress.total} 本 · ${job.progress.records} 条语料`
      : batch ? batchProgress(job) : tr`${phase} ${job.progress.page} / ${job.progress.total} 页`;
    info.append(createNode('p', '', progress));
  }
  const result = batch && batchResult(job);
  if (result) info.append(createNode('p', '', result));
  if (job.outputName) info.append(createNode('p', '', job.outputName));
  if (job.recycling) info.append(createNode('p', '', tr('正在核对原件…')));
  if (job.originalStatus) info.append(createNode('p', '', job.originalStatus === 'recycled' ? tr('原件已移入回收站') : tr('原件已保留，请手动检查。')));
  if (job.sourceFormat === 'PDF' && !exported && !job.textOnly) info.append(createNode('p', '', tr`处理方式 · ${jobAiLabel(job)}`));
  if (job.aiProvider === 'local' && ['failed', 'interrupted'].includes(job.status)) {
    info.append(createNode('p', '', retiredPdfModelMessage));
  }
  if (job.aiSummary) {
    const { checked, fallback } = job.aiSummary;
    const summary = job.aiProvider === 'model' ? tr`已识别 ${checked} 页${fallback ? tr`，${fallback} 页注释识别失败` : ''}`
      : tr`模型检查了 ${checked} 页${fallback ? tr`，${fallback} 页回退到本地规则` : ''}`;
    info.append(createNode('p', '', summary));
  }

  if (exported && job.exportFiles?.length) {
    if (job.exportFolder) info.append(createNode('p', '', tr`目录 ${job.exportFolder}`));
    info.append(createNode('p', '', job.exportFiles.map(file => file.name).join(' · ')));
    if (job.corpusStats) {
      const { records, filtered, duplicates, trainRecords, validationRecords } = job.corpusStats;
      info.append(createNode('p', '', tr`收录 ${records} 条 · 质量筛除 ${filtered} 条 · 去重 ${duplicates} 条`));
      if (job.exportFiles.some(file => file.format === 'validation')) {
        info.append(createNode('p', '', tr`训练集 ${trainRecords} 条 · 验证集 ${validationRecords} 条`));
      }
    } else if (Number.isSafeInteger(job.exportRecords)) info.append(createNode('p', '', tr`${job.exportRecords} 条语料`));
  }

  const controls = createNode('div', 'conversion-job-actions');
  const statusClass = statusLabels.has(job.status) ? ' status-' + job.status : '';
  const label = exported ? exportLabels.get(job.status) : batch ? batchLabel(job) : rerun ? rerunLabels.get(job.status)
    : undefined;
  const saved = job.fileOnly && job.status === 'completed';
  controls.append(createNode('span', 'status-pill' + statusClass, saved ? tr('已保存文件') : label || statusLabels.get(job.status) || tr('状态待确认')));
  if (active.has(job.status)) {
    const button = createNode('button', 'button small', exported ? tr('取消导出') : batch ? tr('取消本批') : rerun ? tr('取消重跑') : tr('取消转换'));
    button.type = 'button';
    button.addEventListener('click', () => void write(view, '/cancel', { id: job.id }, button));
    controls.append(button);
  } else if (job.status === 'completed') {
    if (job.resultLibraryId || exported || saved) {
      const result = resultControl(view, job);
      if (result) controls.append(result);
      if (job.resultLibraryId && window.desktopLibrary?.saveConversionCopy) {
        const save = createNode('button', 'button small', tr('保存副本'));
        save.type = 'button';
        save.onclick = async () => {
          save.disabled = true;
          try {
            if (await window.desktopLibrary.saveConversionCopy(job.resultLibraryId)) notice(actionNotice, tr('已保存副本'));
          } catch { notice(actionNotice, tr('请另选文件名并检查目录权限。'), true); }
          finally { save.disabled = false; }
        };
        controls.append(save);
      }
      if (saved || (job.resultLibraryId && window.desktopLibrary?.revealLibraryFile)) {
        const show = createNode('button', 'button small', tr('查看位置'));
        show.type = 'button';
        show.onclick = async () => {
          try {
            const revealed = saved ? await window.desktopLibrary.openConvertedFile(job.id, true)
              : await window.desktopLibrary.revealLibraryFile(job.resultLibraryId);
            if (revealed) return;
          } catch { /* Display the same message for moved and unreadable files. */ }
          if (current === view) notice(actionNotice, tr('无法找到转换文件。'), true);
        };
        controls.append(show);
      }
    }
  }
  if (!exported && !job.pdfJobId && outputs.has(job.format) &&
      ['failed', 'interrupted', 'cancelled'].includes(job.status)) {
    const retry = createNode('button', 'button small', job.needsOcr ? job.fileOnly ? tr('开启 OCR 并选择目录') : tr('开启 OCR 并转换') : tr('重新转换'));
    retry.type = 'button';
    retry.onclick = async () => {
      if (current !== view || view.busy) return;
      retry.disabled = true;
      try {
        const book = job.local ? await window.desktopLibrary?.retryConversionSource?.(job.id)
          : { id: job.sourceLibraryId, title: job.sourceTitle, format: job.sourceFormat };
        if (current !== view || view.busy) return;
        if (!book) { notice(actionNotice, tr('请重新选择本地文件。'), true); return; }
        setSource(view, book);
        selectTarget(view, job.outputLayout || job.format);
        useOcr.checked = book.format === 'PDF' && (job.needsOcr || !job.textOnly);
        forceOcr.value = job.ocr ? 'all' : 'auto';
        view.aiChoice = job.needsOcr ? 'rules' : job.aiProvider === 'model' ? 'model' : job.aiModel ? 'api' : 'rules';
        pdfLayout.value = job.layout || 'horizontal';
        pdfLanguage.value = job.language || 'auto';
        addLibrary.checked = !job.fileOnly;
        notice(actionNotice, '');
        render(view);
        if (job.needsOcr && !job.fileOnly && !startButton.disabled) submitSource();
        else (job.fileOnly ? chooseFolder : startButton).focus();
      } catch (error) { notice(actionNotice, serviceText(error.message), true); }
      finally { retry.disabled = false; }
    };
    controls.append(retry);
  }
  if (job.pdfWorkspace && !active.has(job.status)) {
    const button = createNode('button', 'button small conversion-view-workspace', tr('查看逐页结果'));
    button.type = 'button';
    button.addEventListener('click', () => void openPreview(view, job));
    controls.append(button);
  }
  row.append(info, controls);
  return row;
}

function workspaceJob(view, preview) {
  return view.jobs.find(job => job.format === 'PDF_PAGE' && job.pdfJobId === preview.job.id && job.page === preview.pageNumber);
}

function workspaceBatchJob(view, preview) {
  const batches = view.jobs.filter(job => job.format === 'PDF_PAGES' && job.pdfJobId === preview.job.id);
  return batches.find(job => active.has(job.status)) || batches[0];
}

function workspaceParent(view, preview) {
  return view.jobs.find(job => job.id === preview.job.id);
}

function renderWorkspace(view) {
  const preview = view.preview;
  const workspace = preview?.workspace;
  const metadata = workspace ? preview.metadata : null;
  const parent = workspace && workspaceParent(view, preview);
  const resuming = Boolean(parent && active.has(parent.status));
  workspaceControls.hidden = !workspace;
  workspacePrevious.hidden = workspaceNext.hidden = !workspace;
  previewPage.disabled = resuming;
  workspacePrevious.disabled = resuming || !metadata || preview.pageNumber <= 1;
  workspaceNext.disabled = resuming || !metadata || preview.pageNumber >= metadata.pageCount;
  previewColumns.hidden = Boolean(workspace && !preview.page);
  if (!workspace) workspaceRaw.hidden = true;

  const job = metadata && workspaceJob(view, preview);
  const batch = metadata && workspaceBatchJob(view, preview);
  const pagePending = Boolean(job && active.has(job.status));
  const batchPending = Boolean(batch && active.has(batch.status));
  const pending = resuming || pagePending;
  const canRerun = metadata?.canRerun === true;
  const canWork = Boolean(metadata && view.available && view.pdfAvailable && !view.busy && !resuming);
  const disallowRerun = !canWork || !preview.page || pagePending || (batchPending && batch.pages.includes(preview.pageNumber));
  workspaceLayout.disabled = workspaceLanguage.disabled = workspaceOcr.disabled = disallowRerun;
  workspaceRerun.disabled = disallowRerun || !canRerun;
  workspaceResume.hidden = metadata?.canResume !== true;
  workspaceRebuild.hidden = metadata?.canRebuild !== true;
  workspaceRebuild.disabled = workspaceRebuild.hidden || view.busy || resuming || pagePending || batchPending;
  workspaceResume.disabled = workspaceResume.hidden || !canWork || !canRerun || batchPending
    || view.jobs.some(item => item.format === 'PDF_PAGE' && item.pdfJobId === preview.job.id && active.has(item.status));
  workspaceReselect.hidden = metadata?.canReselect !== true || canRerun || !chooseLocalFile;
  workspaceReselect.disabled = view.busy || pending;
  workspaceCancel.hidden = !pending;
  workspaceCancel.disabled = view.busy;
  workspaceCancel.textContent = resuming ? tr('取消续转') : tr('取消重跑');
  const resumeStatus = parent && (resuming || preview.resumeRequested);
  const statusJob = resumeStatus ? parent : job;
  const labels = resumeStatus ? resumeLabels : rerunLabels;
  const progress = resumeStatus && parent.progress;
  const pages = progress?.stage === 'encode' ? ' · ' + tr('正在生成') + ' ' + parent.format : progress ? tr` · ${pdfProgressLabel(progress)} ${progress.page} / ${progress.total} 页` : '';
  workspaceProgress.textContent = statusJob
    ? serviceText(statusJob.error) || ((labels.get(statusJob.status) || statusLabels.get(statusJob.status) || '') + pages)
    : metadata?.canResume && !canRerun && metadata.canReselect ? tr('重新选择原 PDF 后可继续转换全书。')
      : metadata && !canRerun ? tr('原 PDF 不可用，仍可查看已保存的文字。') : '';
  workspaceProgress.classList.toggle('danger-text', Boolean(serviceText(statusJob?.error)));

  workspaceBatchPages.disabled = view.busy || resuming || batchPending;
  workspaceBatchReview.disabled = workspaceBatchPages.disabled || !metadata?.reviewPages?.length;
  workspaceBatchFailed.hidden = !batch?.failedPages?.length || batchPending;
  workspaceBatchFailed.disabled = workspaceBatchPages.disabled;
  workspaceBatchSubmit.disabled = disallowRerun || !canRerun || batchPending || !workspaceBatchPages.value.trim();
  const api = view.pdfAi?.sources?.api;
  workspaceEnhance.hidden = workspaceEnhanceHelp.hidden = !workspace || !api?.revision;
  workspaceEnhance.disabled = workspaceEnhance.hidden || view.busy || resuming || batchPending || !workspaceBatchPages.value.trim();
  workspaceEnhanceHelp.textContent = workspaceEnhance.hidden ? '' : tr`将这些页的文字交给已配置的模型 ${api.model} 整理。`;
  workspaceBatchCancel.hidden = !batchPending;
  workspaceBatchCancel.disabled = !batchPending || view.busy;
  const batchMessage = batch ? [batchLabel(batch), batchProgress(batch), batchResult(batch), serviceText(batch.error)].filter(Boolean).join(' · ') : '';
  notice(workspaceBatchStatus, preview?.batchError || batchMessage, Boolean(preview?.batchError || serviceText(batch?.error)));

  const canExport = metadata?.canExport === true && view.exportAvailable;
  const showingExport = canExport && preview.exportOpen;
  workspaceExportToggle.hidden = !canExport;
  workspaceExportToggle.disabled = view.busy || resuming;
  workspaceExportToggle.setAttribute('aria-expanded', String(Boolean(showingExport)));
  workspaceExportForm.hidden = !showingExport;
  workspaceExportFormats.disabled = workspaceDirectory.disabled = workspaceMerge.disabled = view.busy || resuming;
  const destination = workspace ? preview.destination : null;
  workspaceDirectory.textContent = destination ? tr('更改保存目录…') : tr('选择保存目录…');
  workspaceDestination.textContent = destination?.label || tr('请选择保存目录');
  workspaceExport.disabled = !showingExport || !destination || view.busy || resuming || !selectedExports(workspaceExportInputs).length;
}

function replaceJobs(view, jobs) {
  const previous = view.jobs;
  view.jobs = jobs;
  const preview = view.preview;
  if (!preview?.workspace) return;
  const parent = workspaceParent(view, preview);
  const prior = previous.find(job => job.id === preview.job.id);
  if (parent && active.has(prior?.status) && !active.has(parent.status)) {
    preview.resumeRequested = true;
    if (preview.metadata) preview.metadata.canResume = false;
    void readWorkspace(view, preview, preview.pageNumber);
    return;
  }
  if (parent?.pdfCanResume && !prior?.pdfCanResume && !preview.metadata?.canResume) {
    void readWorkspace(view, preview, preview.pageNumber);
    return;
  }
  if (!preview.metadata) return;
  const updated = new Set();
  for (const job of jobs) {
    if (job.pdfJobId !== preview.job.id) continue;
    const old = previous.find(item => item.id === job.id);
    if (job.format === 'PDF_PAGE' && job.status === 'completed' && old?.status !== 'completed') updated.add(job.page);
    if (job.format === 'PDF_PAGES') {
      for (const page of job.succeededPages || []) {
        if (!old?.succeededPages?.includes(page)) updated.add(page);
      }
    }
  }
  if (updated.size) void readWorkspace(view, preview, updated.has(preview.pageNumber) ? preview.pageNumber : null);
}

function render(view) {
  const preview = view.preview;
  const section = view.corpus ? 'corpus' : preview ? 'jobs' : view.section;
  const editing = section === 'convert' || section === 'export';
  for (const tab of tabs) {
    const key = tab.dataset.conversionTab;
    const group = tab.closest('.settings-navigation');
    const tabActive = key === section || (group && key === 'export' && section === 'corpus');
    if (key === 'jobs') {
      const count = view.jobs.filter(item => active.has(item.status)).length;
      tab.dataset.count = count || '';
    }
    tab.setAttribute('aria-pressed', String(Boolean(tabActive)));
    if (tabActive) dialog.querySelector('#conversion-title').textContent = tab.textContent;
    if (key === 'export') tab.hidden = !chooseExportDirectory;
    tab.disabled = Boolean(view.busy || (key === 'export' && !view.exportAvailable));
  }
  dialog.querySelector('#conversion-export-switch').hidden = !['export', 'corpus'].includes(section);
  inputArea.hidden = !editing || Boolean(view.book && picker.hidden);
  dialog.querySelector('#convert-drop-label').hidden = !chooseLocalFile || !picker.hidden || section !== 'convert';
  dialog.querySelector('#convert-change').disabled = view.busy;
  chooseLibrary.disabled = !view.available || view.busy;
  form.hidden = !editing || !view.book || !picker.hidden;
  dialog.querySelector('#conversion-hint').textContent = section === 'export'
    ? tr('选择 EPUB、TXT 或 FB2，导出 Markdown 和 JSONL。PDF 请从任务记录中的逐页结果导出。')
    : 'EPUB · PDF · TXT · AZW3 · MOBI · FB2';
  const isPdf = view.book?.format === 'PDF';
  const kindleUnavailable = kindleBooks.has(view.book?.format) && !view.kindleAvailable;
  const exporting = view.section === 'export';
  const format = targetFormat(view);
  const selected = selectedExports();
  exportOptions.hidden = !exporting;
  exportFormats.disabled = !view.exportAvailable || view.busy;
  markdownLayoutLabel.hidden = !exporting || !selected.includes('markdown');
  markdownLayout.disabled = markdownLayoutLabel.hidden || !view.exportAvailable || view.busy;
  chooseDestination.disabled = !view.exportAvailable || view.busy;
  chooseDestination.textContent = view.destination ? tr('更改保存目录…') : tr('选择保存目录…');
  destinationLabel.textContent = view.destination?.label || tr('请选择保存目录');
  epubOptions.hidden = exporting;
  if (editing && !exporting) renderTargets(view);
  saveOptions.hidden = exporting;
  addLibrary.disabled = view.busy || !view.exportAvailable || !chooseExportDirectory;
  const protectedBook = view.book?.canTrash === false;
  keepOriginal.disabled = view.busy || protectedBook || !window.desktopLibrary?.convertAndRecycle;
  keepOriginal.parentElement.title = protectedBook ? tr('原件受书库保护或已变更，请保留原件。') : '';
  form.querySelector('#convert-recycle-note').hidden = keepOriginal.checked || keepOriginal.disabled;
  folder.hidden = addLibrary.checked;
  folderLabel.textContent = view.destination?.label || tr('请选择保存目录');
  folderLabel.title = folderLabel.textContent;
  chooseFolder.disabled = view.busy;
  useOcr.disabled = view.busy;
  ocrSettings.hidden = !useOcr.checked;
  for (const field of [forceOcr, pdfLayout, pdfLanguage]) field.disabled = view.busy;
  form.dataset.pdf = String(isPdf);
  form.dataset.export = String(exporting);
  if (view.book) {
    const target = exporting ? selected.map(item => exportNames.get(item)).join(' + ') : format;
    bookFormat.textContent = target ? `${view.book.format} → ${target}` : view.book.format;
  }
  pdfOptions.hidden = !isPdf;
  const aiChoice = selectedPdfAi(view);
  const aiSources = view.pdfAi?.sources;
  const selectedAi = aiSources?.[aiChoice];
  const vertical = pdfLayout.value === 'vertical-rtl';
  const aiUnavailable = aiChoice !== 'rules' && (!selectedAi?.available || (aiChoice === 'model' && vertical));
  for (const option of aiProvider.options) {
    const info = aiSources?.[option.value];
    const local = option.value === 'model';
    const disabled = option.value !== 'rules' && (!info?.available || (local && vertical));
    if (option.disabled !== disabled) option.disabled = disabled;
    const model = info?.model ? `（${info.model}）` : '';
    const reason = local ? (vertical ? tr('暂不支持竖排') : unavailablePdfModelReason(info)) : tr('暂不可用');
    const label = aiProviderLabels.get(option.value) + model + (disabled ? ` · ${reason}` : '');
    if (option.textContent !== label) option.textContent = label;
  }
  if (aiProvider.value !== aiChoice) aiProvider.value = aiChoice;
  aiProvider.disabled = view.busy || !view.pdfAvailable;
  const model = aiSources?.model;
  modelSettingsButton.hidden = !useOcr.checked || vertical || !model?.state || model.state === 'unavailable' || model.available;
  apiSettingsButton.hidden = !useOcr.checked || !aiSources?.api || aiSources.api.available;
  apiSettingsButton.disabled = view.busy;
  modelSettingsButton.disabled = view.busy;
  let aiMessage = '';
  if (aiChoice === 'model') {
    const alternatives = modelSettingsButton.hidden ? tr('请选择其他处理方式。') : tr('请选择其他处理方式，或查看模型设置。');
    aiMessage = vertical ? tr('竖排 PDF 请选择本地规则或自定义 API。')
      : aiUnavailable ? tr`本地模型${unavailablePdfModelReason(model)}。${alternatives}`
        : tr('在本机离线识别横排扫描 PDF 的脚注、尾注及引用。');
  } else if (aiChoice === 'api') {
    aiMessage = aiUnavailable ? tr('自定义 API 暂不可用。请选择其他处理方式，或到「AI配置」检查 API。')
      : selectedAi.location === 'remote' ? tr('分段所需的书页文字会发送给已配置的服务。') : tr('使用本机配置的 API 整理断行和分段。');
  }
  notice(aiHelp, aiMessage, aiUnavailable);
  chooseLocalButton.hidden = !chooseLocalFile || view.available === false || Boolean(preview || view.corpus);
  chooseLocalButton.disabled = !view.available || view.busy;
  startButton.textContent = exporting ? tr('开始导出') : format ? tr`开始转换 · ${format}` : tr('开始转换');
  const pdfOutputUnavailable = !exporting && format === 'PDF' && !view.epubPdfAvailable;
  const azw3OutputUnavailable = !exporting && kindleBooks.has(format) && !view.epubAzw3Available;
  startButton.disabled = form.hidden || (!exporting && !addLibrary.checked && !view.destination) || !view.available || (isPdf && (!view.pdfAvailable || aiUnavailable)) || (!exporting && !outputAllowed(view, format)) || view.busy ||
    (exporting && (!view.exportAvailable || !view.destination || !selected.length));
  previewPane.hidden = !preview;
  previewContent.hidden = !preview?.metadata;
  renderWorkspace(view);
  corpusPicker.render(view);
  const recent = section === 'convert' && !view.book && picker.hidden && view.jobs.length > 0;
  dialog.querySelector('#convert-recent').hidden = !recent;
  jobsList.hidden = !recent && section !== 'jobs';
  batchReport.hidden = section !== 'jobs' || !view.batchErrors?.length;
  const unavailable = view.available === false
    ? tr('演示模式不支持文件转换。')
    : !editing && !preview ? ''
    : exporting && view.exportAvailable === false ? tr('当前版本暂不支持文件导出。')
    : !view.corpus && !preview && pdfOutputUnavailable ? tr('请在带有内置排版引擎的桌面版中将 EPUB 转为 PDF。')
    : !view.corpus && !preview && azw3OutputUnavailable ? tr('Kindle 生成组件不可用，请在设置的诊断页检查。')
    : !view.corpus && !preview && view.available && kindleUnavailable ? tr('当前版本缺少内置 MOBI／AZW3 转换组件，请在设置的诊断页检查转换组件。')
    : !view.corpus && view.available && (isPdf || preview) && !view.pdfAvailable ? tr('当前版本缺少内置 PDF 识别组件，请在设置的诊断页检查转换组件。') : '';
  notice(availabilityNotice, unavailable);

  if (jobsList.hidden) return;
  const visibleJobs = recent ? view.jobs.slice(0, 3) : view.jobs;
  const signature = JSON.stringify([view.exportAvailable, visibleJobs]);
  if (signature === view.signature) return;
  view.signature = signature;
  const focused = document.activeElement;
  const focusedJob = jobsList.contains(focused) ? focused.closest('[data-conversion-job]')?.dataset.conversionJob : null;
  const previous = new Map([...jobsList.children].map(row => [row.dataset.conversionJob, row]));
  const rows = visibleJobs.map(job => {
    const row = previous.get(job.id);
    const key = JSON.stringify([view.exportAvailable, job]);
    if (row?.jobSignature === key) return row;
    const fresh = renderJob(view, job);
    fresh.jobSignature = key;
    return fresh;
  });
  if (!rows.length) rows.push(createNode('li', 'conversion-empty', view.exportAvailable ? tr('暂无转换或导出任务') : tr('暂无转换任务')));
  const keep = new Set(rows);
  for (const row of previous.values()) if (!keep.has(row)) row.remove();
  for (const [index, row] of rows.entries()) {
    if (jobsList.children[index] !== row) jobsList.insertBefore(row, jobsList.children[index] || null);
  }
  if (focusedJob && document.activeElement !== focused) {
    const row = rows.find(item => item.dataset.conversionJob === focusedJob);
    const control = row && [...row.querySelectorAll('button:enabled, a')].find(el =>
      el.tagName === focused.tagName && el.textContent === focused.textContent);
    (control || row)?.focus({ preventScroll: true });
  }
}

async function refresh(view) {
  if (current !== view || host.hidden || document.hidden) return;
  clearTimeout(view.timer);
  view.read?.abort();
  const read = new AbortController();
  view.read = read;
  let retry = false;
  try {
    const query = view.focusJobId ? '?job=' + encodeURIComponent(view.focusJobId) : '';
    const snapshot = await request(query, undefined, read.signal);
    if (current !== view || read.signal.aborted) return;
    if (!Array.isArray(snapshot.jobs)) throw new Error(tr('无法读取转换任务。'));
    view.available = snapshot.available === true;
    view.exportAvailable = Boolean(chooseExportDirectory) && snapshot.exportAvailable === true;
    view.pdfAvailable = snapshot.pdfAvailable === true;
    view.epubPdfAvailable = snapshot.epubPdfAvailable === true;
    view.epubAzw3Available = snapshot.epubAzw3Available === true;
    view.kindleAvailable = snapshot.kindleAvailable === true;
    view.targets = snapshot.targets;
    view.pdfAi = snapshot.pdfAi;
    replaceJobs(view, snapshot.jobs);
    if (view.readFailed) notice(actionNotice, '');
    view.readFailed = false;
    render(view);
    if (view.focusJobId && !view.taskLocated) {
      view.taskLocated = true;
      const row = jobsList.querySelector(`[data-conversion-job="${CSS.escape(view.focusJobId)}"]`);
      if (row) {
        row.scrollIntoView({ block: 'nearest' });
        row.focus({ preventScroll: true });
      } else notice(actionNotice, tr('找不到该转换任务。'), true);
    }
  } catch (error) {
    if (current !== view || read.signal.aborted) return;
    view.readFailed = retry = true;
    notice(actionNotice, serviceText(error.message), true);
  } finally {
    if (current === view && view.read === read && !host.hidden && !document.hidden && (retry || view.available)) {
      const working = !retry && view.jobs.some(job => active.has(job.status) || job.recycling);
      view.timer = setTimeout(() => void refresh(view), working ? activeRefreshDelay : idleRefreshDelay);
    }
  }
}

async function write(view, action, input, button) {
  if (current !== view || view.busy) return;
  view.busy = true;
  button.disabled = true;
  render(view);
  notice(actionNotice, '');
  try {
    const response = action === '/start' && input.recycle
      ? await window.desktopLibrary.convertAndRecycle(input) : await request(action, input);
    if (!response) { keepOriginal.checked = true; return; }
    const { job } = response;
    if (current !== view) return;
    if (!job?.id) throw new Error(tr('转换服务未返回任务编号。'));
    view.readFailed = false;
    if (action === '/start') {
      // A successful submission consumes the native picker's one-use grants.
      if (input.selectionId && job.format === 'EXPORT') setSource(view, null);
      if (input.destinationId) view.destination = null;
      view.requests.delete('source');
      view.requests.delete('export');
      if (view.preview && view.preview.job.id === input.pdfJobId) clearPreview(view);
    }
    if (action === '/corpus') { view.destination = null; corpusPicker.close(view); }
    if (action === '/corpus' || action === '/start') {
      if (action === '/start' && outputs.has(job.format) && !input.pdfJobId) setSource(view, null);
      else view.section = 'jobs';
      dialog.querySelector('.settings-content').scrollTop = 0;
    }
    if (action === '/pdf/rerun') view.requests.delete('pdf-rerun');
    if (action === '/pdf/rerun-batch') view.requests.delete('pdf-rerun-batch');
    if (action === '/pdf/enhance') view.requests.delete('pdf-enhance');
    if (action === '/pdf/resume') {
      view.requests.delete('pdf-resume');
      if (view.preview?.job.id === job.id) view.preview.resumeRequested = true;
    }
    replaceJobs(view, [job, ...view.jobs.filter(previous => previous.id !== job.id)]);
    const exported = job.format === 'EXPORT' || job.format === 'CORPUS';
    const batch = job.format === 'PDF_PAGES';
    const rerun = job.format === 'PDF_PAGE';
    const message = action === '/start'
      ? (exported ? tr('已提交导出任务。') : tr('已提交转换任务。'))
      : action === '/corpus' ? tr('已提交批量语料导出任务。') : action === '/pdf/rerun' ? tr('已提交单页重跑任务。')
      : action === '/pdf/rerun-batch' ? tr('已提交多页重跑任务。')
      : action === '/pdf/enhance' ? tr('已提交 API 整理任务。')
      : action === '/pdf/resume' ? tr('已提交全书续转任务。')
      : exported ? tr('已请求取消导出。') : batch ? tr('已请求取消本批重跑。') : rerun ? tr('已请求取消重跑。') : tr('已请求取消转换。');
    notice(actionNotice, message);
    render(view);
    if (action === '/start' || action === '/corpus') jobsList.querySelector(`[data-conversion-job="${CSS.escape(job.id)}"]`)?.focus({ preventScroll: true });
    if (action === '/pdf/resume' && view.preview?.job.id === job.id && !active.has(job.status)) {
      void readWorkspace(view, view.preview, view.preview.pageNumber);
    }
    void refresh(view);
  } catch (error) {
    if (current === view) {
      if (['/pdf/rerun-batch', '/pdf/enhance'].includes(action) && view.preview?.job.id === input.id) view.preview.batchError = serviceText(error.message);
      else notice(actionNotice, serviceText(error.message.replace(/^Error invoking remote method '[^']+': Error: /, '')), true);
    }
  } finally {
    if (current === view) {
      view.busy = false;
      button.disabled = false;
      render(view);
    }
  }
}

function setSource(view, book, mode = 'convert') {
  view.book = book;
  view.format = conversionOutputFormat(book?.format);
  view.requests.clear();
  view.destination = null;
  view.section = mode;
  for (const input of exportInputs) input.checked = true;
  markdownLayout.value = 'single';
  useOcr.checked = false;
  forceOcr.value = 'auto';
  addLibrary.checked = true;
  keepOriginal.checked = true;
  view.aiChoice = undefined;
  view.outputLayout = undefined;
  cover.textContent = book?.format || '';
  if (book?.id && book.cover) {
    const img = document.createElement('img');
    img.alt = '';
    img.addEventListener('error', () => img.remove());
    img.src = '/api/library/covers/' + encodeURIComponent(book.id);
    cover.append(img);
  }
  bookName.title = book?.title || '';
  const size = book?.bytes;
  form.querySelector('#convert-size').textContent = !size ? '' : size < 1048576
    ? Math.ceil(size / 1024) + ' KB' : (size / 1048576).toFixed(1) + ' MB';
  pdfLayout.value = 'horizontal';
  pdfLanguage.value = 'auto';
  bookName.textContent = book?.title || '';
  bookFormat.textContent = '';
}

const batchReport = dialog.querySelector('#conversion-batch-report');
export function openConversion(book = null, mode = 'convert', focusJobId, batchErrors = []) {
  if (book && !conversionOutputFormat(book.format)) return;
  current?.read?.abort();
  if (current) {
    clearPreview(current);
    corpusPicker.close(current);
  }
  clearTimeout(current?.timer);
  // Task buttons capture their view. Reuse rows only within that view.
  jobsList.replaceChildren();
  current = { jobs: [], requests: new Map(), available: null, focusJobId, batchErrors };
  batchReport.querySelector('strong').textContent = tr('未提交') + ' · ' + batchErrors.length;
  batchReport.querySelector('ul').replaceChildren(...batchErrors.map(message => createNode('li', '', message)));
  hidePicker();
  setSource(current, book, book ? mode : mode === 'new' ? 'convert' : 'jobs');
  notice(actionNotice, '');
  render(current);
  dialog.querySelector('.settings-content').scrollTop = 0;
  if (host.hidden) document.dispatchEvent(new Event('zlib:show-conversion'));
  else void refresh(current);
}

export function openConversionTask(id) {
  openConversion(null, 'convert', id);
}

document.addEventListener('zlib:conversion-enter', () => {
  if (!current) openConversion(null, 'new');
  else {
    render(current);
    if (current.corpus) corpusPicker.resume(current);
    void refresh(current);
  }
});
openButton.addEventListener('click', () => openConversion());

for (const tab of tabs) tab.addEventListener('click', () => {
  const view = current;
  if (!view || view.busy) return;
  const next = tab.dataset.conversionTab;
  hidePicker();
  if (view.preview) clearPreview(view);
  if (next !== 'corpus' && view.corpus) corpusPicker.close(view);
  if (next === 'corpus') corpusPicker.open(view);
  if (next === 'export' && !supportsBookExport(view.book?.format)) setSource(view, null, next);
  view.section = next;
  notice(actionNotice, '');
  dialog.querySelector('.settings-content').scrollTop = 0;
  render(view);
});

let libraryRead;
export function forgetRemovedBooks(ids) {
  if (current?.corpus) corpusPicker.forgetBooks(current, ids);
  if (current?.book?.id && ids.includes(current.book.id)) {
    setSource(current, null, current.section);
    render(current);
  }
}

export function invalidateExportDirectory() {
  if (current) current.destination = null;
  if (current?.corpus) current.corpus.destination = null;
}

function hidePicker() {
  libraryRead?.abort();
  picker.hidden = true;
  rows.replaceChildren();
}

async function showBooks(page) {
  const view = current;
  if (!view || view.busy) return;
  hidePicker();
  const read = libraryRead = new AbortController();
  picker.hidden = false;
  pages.hidden = true;
  rows.textContent = tr('正在读取书库…');
  render(view);
  try {
    const query = new URLSearchParams({ query: pickerQuery.value.trim(), page });
    const response = await fetch('/api/library?' + query, { signal: AbortSignal.any([read.signal, AbortSignal.timeout(15000)]) });
    if (!response.ok) throw new Error(tr('无法读取书库，请重试。'));
    const data = await response.json();
    if (read.signal.aborted || current !== view) return;
    rows.replaceChildren();
    for (const book of data.items) {
      const row = createNode('button', 'conversion-choice');
      row.type = 'button';
      row.disabled = book.availability !== 'available' || !(view.section === 'export'
        ? supportsBookExport(book.format) : conversionOutputFormat(book.format));
      const thumbnail = createNode('span', 'conversion-thumbnail', book.format);
      if (book.cover) {
        const cover = new Image();
        cover.alt = '';
        cover.loading = 'lazy';
        cover.onerror = () => cover.remove();
        cover.src = book.cover;
        thumbnail.append(cover);
      }
      const info = createNode('span', '');
      info.append(createNode('strong', '', book.title), createNode('small', '',
        [book.author, book.format, row.disabled && (book.availability === 'available' ? tr('格式不支持') : tr('文件不可用'))].filter(Boolean).join(' · ')));
      row.append(thumbnail, info);
      row.onclick = () => {
        if (view.busy || current !== view) return;
        hidePicker();
        setSource(view, book, view.section);
        notice(actionNotice, '');
        render(view);
        focusBookOptions(view);
      };
      rows.append(row);
    }
    if (!data.items.length) rows.textContent = tr('未找到书籍');
    pages.hidden = data.pages <= 1;
    pages.querySelector('span').textContent = data.page + ' / ' + data.pages;
    pages.firstElementChild.disabled = data.page <= 1;
    pages.lastElementChild.disabled = data.page >= data.pages;
    pages.firstElementChild.onclick = () => showBooks(data.page - 1);
    pages.lastElementChild.onclick = () => showBooks(data.page + 1);
    rows.scrollTop = 0;
  } catch (error) {
    if (!read.signal.aborted) rows.textContent = serviceText(error.message);
  }
}
chooseLibrary.onclick = () => { pickerQuery.value = ''; void showBooks(1); pickerQuery.focus(); };
picker.onsubmit = event => { event.preventDefault(); void showBooks(1); };
picker.querySelector('#conversion-picker-close').onclick = () => {
  hidePicker();
  render(current);
  chooseLibrary.focus();
};
chooseLocalButton.addEventListener('click', () => chooseSource());
inputArea.addEventListener('dragover', event => {
  if (!window.desktopLibrary?.dropConversionFile || !event.dataTransfer.types.includes('Files')) return;
  event.preventDefault();
  inputArea.classList.add('dragging');
});
inputArea.addEventListener('dragleave', () => inputArea.classList.remove('dragging'));
inputArea.addEventListener('drop', event => {
  event.preventDefault();
  inputArea.classList.remove('dragging');
  if (!window.desktopLibrary?.dropConversionFile) return;
  if (event.dataTransfer.files.length !== 1) return notice(actionNotice, tr('请一次拖入一本书。'), true);
  void chooseSource(event.dataTransfer.files[0]);
});
async function chooseSource(dropped) {
  const view = current;
  if (!view?.available || view.busy || !chooseLocalFile) return;
  view.busy = true;
  notice(actionNotice, '');
  render(view);
  let selected = false;
  try {
    const file = dropped ? await window.desktopLibrary.dropConversionFile(dropped) : await chooseLocalFile();
    if (current !== view || !file) return;
    if (view.section === 'export' && !supportsBookExport(file.format)) {
      if (view.book?.selectionId) setSource(view, null, 'export');
      throw new Error(tr('文档导出支持 EPUB、TXT 和 FB2。'));
    }
    hidePicker();
    setSource(view, file, view.section);
    selected = true;
  } catch (error) {
    if (current === view) notice(actionNotice, error.message.replace(/^Error invoking remote method '[^']+': Error: /, ''), true);
  } finally {
    if (current === view) {
      view.busy = false;
      render(view);
      if (selected) focusBookOptions(view);
    }
  }
}
async function pickExportDestination(button, next, target = current) {
  const view = current;
  if (!view?.exportAvailable || view.busy) return;
  const isCurrent = () => current === view && (target === view || target === view.preview || target === view.corpus);
  view.busy = true;
  notice(actionNotice, '');
  render(view);
  let picked = false;
  try {
    const selected = await chooseExportDirectory();
    if (isCurrent() && selected?.selectionId) {
      if (target !== view) view.destination = null;
      target.destination = selected;
      picked = true;
    }
  } catch (error) {
    if (isCurrent()) notice(actionNotice, error.message.replace(/^Error invoking remote method '[^']+': Error: /, ''), true);
  } finally {
    if (current === view) {
      view.busy = false;
      render(view);
      if (isCurrent()) (picked && !next.disabled ? next : button).focus();
    }
  }
}
chooseDestination.addEventListener('click', () => {
  if (current?.section === 'export') void pickExportDestination(chooseDestination, startButton);
});

function submit(view, kind, input, button, action = '/start') {
  const key = JSON.stringify(input);
  let previous = view.requests.get(kind);
  if (previous?.key !== key) {
    previous = { key, requestId: crypto.randomUUID() };
    view.requests.set(kind, previous);
  }
  void write(view, action, { ...input, requestId: previous.requestId }, button);
}

function submitSource() {
  const view = current;
  if (!view?.book || startButton.disabled || form.hidden || host.hidden) return;
  const { book } = view;
  const source = book.selectionId ? { selectionId: book.selectionId } : { libraryId: book.id };
  if (view.section === 'export') {
    const formats = selectedExports();
    if (view.destination) submit(view, 'export', {
      ...source, format: 'EXPORT', exportFormats: formats, destinationId: view.destination.selectionId,
      ...(formats.includes('markdown') && markdownLayout.value === 'chapters' && { markdownLayout: 'chapters' }),
    }, startButton);
    return;
  }
  const format = targetFormat(view);
  const outputLayout = view.outputLayout;
  const aiSource = selectedPdfAi(view);
  const aiRevision = aiSource === 'api' && view.pdfAi?.sources?.api?.revision;
  if (book.format === 'PDF' && aiSource === 'api' && view.pdfAi?.sources?.api?.location !== 'local'
      && !window.confirm(tr('将把全书文字发送至已配置的远程 API。继续吗？'))) return;
  const options = book.format === 'PDF' ? !useOcr.checked ? { textOnly: true } : {
    aiSource,
    ...(forceOcr.value === 'all' && { ocr: true }),
    ...(aiRevision && { aiRevision }),
    ...(pdfLayout.value !== 'horizontal' && { layout: pdfLayout.value }),
    ...(pdfLanguage.value !== 'auto' && { language: pdfLanguage.value }),
  } : {};
  submit(view, 'source', { ...source, format, ...options, ...(outputLayout && { outputLayout }),
    ...(!addLibrary.checked && { addToLibrary: false, destinationId: view.destination.selectionId }),
    ...(!keepOriginal.checked && { recycle: true }),
  }, startButton);
}

form.addEventListener('submit', event => {
  event.preventDefault();
  submitSource();
});
chooseFolder.addEventListener('click', () => void pickExportDestination(chooseFolder, startButton));
for (const field of [useOcr, addLibrary, keepOriginal]) {
  field.addEventListener('change', () => { if (current) render(current); });
}
aiProvider.addEventListener('change', () => {
  if (!current) return;
  current.aiChoice = aiProvider.value;
  render(current);
});
dialog.querySelector('#convert-change').addEventListener('click', () => {
  if (!current || current.busy) return;
  setSource(current, null, current.section);
  render(current);
  chooseLibrary.focus();
});
for (const field of [exportFormats, pdfLayout]) {
  field.addEventListener('change', () => { if (current) render(current); });
}
previewBack.addEventListener('click', () => {
  const view = current;
  const id = view?.preview?.job.id;
  if (!id) return;
  clearPreview(view);
  notice(actionNotice, '');
  render(view);
  jobsList.querySelector(`[data-conversion-job="${CSS.escape(id)}"] :is(.conversion-view-preview,.conversion-view-workspace)`)?.focus();
});
previewPage.addEventListener('change', () => {
  const view = current;
  if (view?.preview?.workspace) void readWorkspacePage(view, view.preview, Number(previewPage.value));
  else if (view) renderPreviewPage(view);
});
jupiterStart.addEventListener('click', () => {
  if (!jupiterStart.disabled) void actJupiterPreview(current?.preview?.jupiter, false);
});
jupiterCancel.addEventListener('click', () => {
  if (!jupiterCancel.hidden && !jupiterCancel.disabled) void actJupiterPreview(current?.preview?.jupiter, true);
});
function openModelSettings() {
  document.dispatchEvent(new CustomEvent('zlib:open-ai-settings', { detail: { section: 'model' } }));
}
modelSettingsButton.addEventListener('click', openModelSettings);
apiSettingsButton.addEventListener('click', () => {
  document.dispatchEvent(new CustomEvent('zlib:open-ai-settings', { detail: { section: 'api' } }));
});
jupiterSettings.addEventListener('click', openModelSettings);
document.addEventListener('visibilitychange', () => {
  if (!current || host.hidden) return;
  if (document.hidden) {
    clearTimeout(current.timer);
    current.read?.abort();
    clearTimeout(current.preview?.jupiter?.timer);
    return;
  }
  void refresh(current);
  void readJupiterPreview(current.preview?.jupiter, true);
});
document.addEventListener('zlib:jupiter-model-change', event => {
  if (!host.hidden && current?.book?.format === 'PDF') void refresh(current);
  const state = current?.preview?.jupiter;
  if (!state || !activeJupiterPreview(state)) return;
  state.model = event.detail;
  renderJupiterPreview(state);
});
for (const [button, offset] of [[workspacePrevious, -1], [workspaceNext, 1]]) {
  button.addEventListener('click', () => {
    const view = current;
    if (view?.preview?.workspace) void readWorkspacePage(view, view.preview, view.preview.pageNumber + offset);
  });
}
function workspaceRecognitionOptions() {
  return { ocr: workspaceOcr.value === 'force', layout: workspaceLayout.value, language: workspaceLanguage.value };
}

workspaceRerun.addEventListener('click', () => {
  const view = current;
  const preview = view?.preview;
  if (!preview?.workspace || !preview.page || workspaceRerun.disabled) return;
  preview.resumeRequested = false;
  submit(view, 'pdf-rerun', {
    id: preview.job.id, page: preview.pageNumber, ...workspaceRecognitionOptions(),
  }, workspaceRerun, '/pdf/rerun');
});

function updateBatchPages(view) {
  view.preview.batchError = '';
  render(view);
}

workspaceBatchPages.addEventListener('input', () => {
  if (current?.preview?.workspace) updateBatchPages(current);
});
for (const [button, getPages] of [
  [workspaceBatchReview, (view, preview) => preview.metadata?.reviewPages],
  [workspaceBatchFailed, (view, preview) => workspaceBatchJob(view, preview)?.failedPages],
]) {
  button.addEventListener('click', () => {
    const view = current;
    if (!view?.preview?.workspace || button.disabled) return;
    const pages = getPages(view, view.preview);
    if (!pages?.length) return;
    workspaceBatchPages.value = pages.slice(0, batchPageLimit).join(', ');
    updateBatchPages(view);
    workspaceBatchPages.focus();
  });
}
workspaceBatch.addEventListener('submit', event => {
  event.preventDefault();
  const view = current;
  const preview = view?.preview;
  if (!preview?.workspace || workspaceBatchSubmit.disabled) return;
  preview.batchError = '';
  submit(view, 'pdf-rerun-batch', {
    id: preview.job.id, pages: workspaceBatchPages.value.trim(), ...workspaceRecognitionOptions(),
  }, workspaceBatchSubmit, '/pdf/rerun-batch');
});
workspaceEnhance.addEventListener('click', () => {
  const view = current;
  const preview = view?.preview;
  if (!preview?.workspace || workspaceEnhance.disabled) return;
  preview.batchError = '';
  submit(view, 'pdf-enhance', { id: preview.job.id, pages: workspaceBatchPages.value.trim(),
    aiRevision: view.pdfAi.sources.api.revision }, workspaceEnhance, '/pdf/enhance');
});
workspaceBatchCancel.addEventListener('click', () => {
  const view = current;
  if (!view?.preview?.workspace || workspaceBatchCancel.disabled) return;
  const job = workspaceBatchJob(view, view.preview);
  if (active.has(job?.status)) void write(view, '/cancel', { id: job.id }, workspaceBatchCancel);
});
workspaceResume.addEventListener('click', () => {
  const view = current;
  const preview = view?.preview;
  if (!preview?.workspace || workspaceResume.disabled) return;
  submit(view, 'pdf-resume', { id: preview.job.id }, workspaceResume, '/pdf/resume');
});

workspaceRebuild.addEventListener('click', () => {
  const view = current;
  const preview = view?.preview;
  if (!preview?.workspace || workspaceRebuild.disabled) return;
  submit(view, 'pdf-rebuild', { pdfJobId: preview.job.id, format: 'EPUB' }, workspaceRebuild, '/start');
});
workspaceCancel.addEventListener('click', () => {
  const view = current;
  const preview = view?.preview;
  if (!preview?.workspace || workspaceCancel.disabled) return;
  const parent = workspaceParent(view, preview);
  const job = active.has(parent?.status) ? parent : workspaceJob(view, preview);
  if (job && active.has(job.status)) void write(view, '/cancel', { id: job.id }, workspaceCancel);
});
workspaceReselect.addEventListener('click', async () => {
  const view = current;
  const preview = view?.preview;
  if (!preview?.workspace || workspaceReselect.disabled || !chooseLocalFile) return;
  view.busy = true;
  notice(actionNotice, '');
  render(view);
  let relinked = false;
  try {
    const selected = await chooseLocalFile();
    if (current !== view || view.preview !== preview || !selected) return;
    if (view.book?.selectionId) setSource(view, null, view.section);
    if (selected.format !== 'PDF') throw new Error(tr('请选择与任务对应的原 PDF。'));
    notice(actionNotice, tr('正在核对原 PDF…'));
    const metadata = await request('/pdf/relink', { id: preview.job.id, selectionId: selected.selectionId });
    if (current !== view || view.preview !== preview) return;
    setWorkspaceMetadata(preview, metadata);
    relinked = true;
    notice(actionNotice, tr('已恢复原 PDF。'));
    await readWorkspacePage(view, preview, preview.pageNumber);
  } catch (error) {
    if (current === view && view.preview === preview) notice(actionNotice, error.message.replace(/^Error invoking remote method '[^']+': Error: /, ''), true);
  } finally {
    if (current === view) {
      view.busy = false;
      render(view);
      if (view.preview === preview && relinked) {
        if (!workspaceResume.disabled) workspaceResume.focus();
        else if (!workspaceRerun.disabled) {
          workspaceControls.open = true;
          workspaceRerun.focus();
        }
      }
    }
  }
});
workspaceExportToggle.addEventListener('click', () => {
  const view = current;
  const preview = view?.preview;
  if (!preview?.workspace || !preview.metadata?.canExport || view.busy) return;
  preview.exportOpen = !preview.exportOpen;
  render(view);
  if (preview.exportOpen) workspaceExportInputs[0].focus();
});
workspaceDirectory.addEventListener('click', () => {
  const preview = current?.preview;
  if (preview?.workspace && preview.exportOpen) void pickExportDestination(workspaceDirectory, workspaceExport, preview);
});
workspaceExportFormats.addEventListener('change', () => { if (current) render(current); });
workspaceExportForm.addEventListener('submit', event => {
  event.preventDefault();
  const view = current;
  const preview = view?.preview;
  if (!preview?.workspace || workspaceExport.disabled) return;
  submit(view, 'pdf-export', {
    pdfJobId: preview.job.id, format: 'EXPORT', exportFormats: selectedExports(workspaceExportInputs),
    destinationId: preview.destination.selectionId,
    ...(workspaceMerge.checked && { pdfMergeAcrossPages: true }),
  }, workspaceExport);
});
previewZoom.addEventListener('click', () => zoomPreviewImage(!previewImageViewport.classList.contains('zoomed')));
previewImage.addEventListener('error', () => {
  if (!current?.preview || !previewImage.hasAttribute('src')) return;
  previewImageViewport.hidden = true;
  previewZoom.hidden = true;
  previewNoImage.hidden = false;
});

document.addEventListener('zlib:conversion-leave', () => {
  hidePicker();
  current?.read?.abort();
  if (current) {
    clearPreview(current);
    current.corpus?.read?.abort();
  }
  clearTimeout(current?.timer);
  if (current?.busy || !['convert', 'export', 'corpus'].includes(current?.section)) current = null;
  else {
    // Keep only the draft while off-screen. Re-fetch task records on return.
    current.jobs = [];
    current.signature = null;
    current.focusJobId = undefined;
    jobsList.replaceChildren();
  }
});
