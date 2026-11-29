import { lstat, mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { analyzeJupiterNotes } from './jupiter-notes.js';
import { extractPdfNotePage, maxPdfPages } from './convert-pdf.js';
import { atomicJson } from './utils.js';

const jobPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const maxResultBytes = 512 * 1024;

function select({ jobId, page } = {}) {
  const numeric = typeof page === 'string' && /^[1-9][0-9]{0,4}$/u.test(page) ? Number(page) : page;
  if (typeof jobId !== 'string' || !jobPattern.test(jobId) || !Number.isInteger(numeric) || numeric < 1 || numeric > maxPdfPages) {
    throw new Error('请选择一个有效的 PDF 试转页。');
  }
  return { jobId, page: numeric, key: `${jobId}/${numeric}` };
}

export function createJupiterPreview({ dataDir, demo, asset, pdfWorkerPath, sourceForPreview, model, runtime }) {
  let active, latest, closing = false;
  const resultFile = ({ jobId, page }) => path.join(dataDir, 'jupiter-previews', jobId, `${page}.json`);

  async function saved(selected) {
    const file = resultFile(selected);
    try {
      const info = await lstat(file);
      if (!info.isFile() || info.size > maxResultBytes) return null;
      const result = JSON.parse(await readFile(file, 'utf8'));
      if (result?.state !== 'completed' || result.page !== selected.page || result.modelVersion !== asset.version
          || !Array.isArray(result.lines) || !Array.isArray(result.notes) || !Array.isArray(result.links)) return null;
      return result;
    } catch { return null; }
  }

  async function status(input) {
    const selected = select(input);
    if (demo) return { state: 'idle', page: selected.page };
    if (active?.key === selected.key) return active.result;
    if (latest?.key === selected.key) return latest.result;
    return await saved(selected) ?? { state: 'idle', page: selected.page };
  }

  async function run(task, source, profile) {
    const { page, controller, key } = task;
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(6 * 60_000)]);
    const modelVersion = asset.version;
    try {
      const { lines, boxes } = await extractPdfNotePage({ executable: pdfWorkerPath, input: source, page, signal });
      await sourceForPreview(task.jobId, page);
      const result = await analyzeJupiterNotes(lines, { boxes, signal,
        score: (prompts, labels, signal) => runtime.scoreTokens(profile.id, prompts, labels, signal),
      });
      signal.throwIfAborted();
      const completed = { state: 'completed', page, modelVersion, lines, ...result };
      const file = resultFile(task);
      if (Buffer.byteLength(JSON.stringify(completed)) > maxResultBytes) throw new Error('此页的 OCR 结果过长，无法保存注释预览。');
      await mkdir(path.dirname(file), { recursive: true });
      signal.throwIfAborted();
      await atomicJson(file, completed);
      latest = { key, result: completed };
    } catch (error) {
      const cancelled = controller.signal.aborted;
      const message = error.name === 'TimeoutError' ? '模型识别此页超时，请重试。'
        : error.code ? '注释识别失败，请检查原文件和模型后重试。' : error.message;
      latest = { key, result: { state: cancelled ? 'cancelled' : 'failed', page, modelVersion,
        ...(!cancelled && { error: message }) } };
    } finally { active = undefined; }
  }

  async function start(input) {
    const selected = select(input);
    if (closing || demo) throw new Error('当前无法识别 PDF 注释。');
    const profile = await model.profile();
    if (!profile || !await runtime.available()) throw new Error('请先在「AI配置」下载注释识别模型。');
    if (!await model.activeProfile()) throw new Error('请先在「AI配置」启用注释识别模型。');
    if (active?.key === selected.key) return active.result;
    if (active) throw new Error('模型正在识别另一页，请等待或取消该页。');
    const source = await sourceForPreview(selected.jobId, selected.page);
    if (closing || !await model.activeProfile()) throw new Error('请先在「AI配置」启用注释识别模型。');
    if (active?.key === selected.key) return active.result;
    if (active) throw new Error('模型正在识别另一页，请等待或取消该页。');
    const task = { ...selected, controller: new AbortController(),
      result: { state: 'running', page: selected.page, modelVersion: asset.version } };
    active = task;
    task.done = run(task, source, profile);
    return task.result;
  }

  async function cancel(input) {
    const { key } = select(input);
    if (active?.key === key) {
      active.controller.abort();
      await active.done;
    }
    return status(input);
  }

  async function stop() {
    if (active) {
      active.controller.abort();
      await active.done;
    }
  }

  function close() {
    closing = true;
    return stop();
  }

  return { status, start, cancel, stop, close, isWorking: () => Boolean(active) };
}
