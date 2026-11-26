import { lstat, readdir, realpath, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { exportFileNames } from './book-export.js';
import { chapterIndexFile, exportChapterPath, maxExportChapters } from './export-chapter-paths.js';
import { safeFilename } from './utils.js';

const windowsPublishRetryDelays = [50, 125, 250, 500];

async function inspect(file) {
  try { return await lstat(file); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

export async function selectExportRoot(directory) {
  if (typeof directory !== 'string' || !path.isAbsolute(directory) || directory.includes('\0') || directory.length > 4096) {
    throw new Error('请选择有效的导出目录。');
  }
  const root = await realpath(directory).catch(() => null);
  if (!root || root.length > 4096 || !(await inspect(root))?.isDirectory()) throw new Error('无法访问所选导出目录。');
  return root;
}

export function exportLocations(job) {
  const root = job.exportDestination.directory;
  const title = [...safeFilename(job.sourceTitle)].slice(0, 36).join('').replace(/[. ]+$/u, '');
  const name = `${title} - 导出-${job.id}`;
  return { root, name, staged: path.join(root, `.zlibrary-export-${job.id}.tmp`), final: path.join(root, name) };
}

export async function verifyExportRoot({ root }) {
  if (!(await inspect(root))?.isDirectory() || await realpath(root) !== root) {
    throw new Error('所选导出目录已移动或无法访问，请重新选择。');
  }
}

export function plannedExportFiles(formats, markdownLayout) {
  return formats.map(format => ({ format, name: format === 'markdown' && markdownLayout === 'chapters'
    ? chapterIndexFile : exportFileNames[format] }));
}

export async function hasExportFiles(directory, files, chapterCount, emptyFiles = []) {
  if (!(await inspect(directory))?.isDirectory()) return false;
  for (const { name } of files) {
    const entry = await inspect(path.join(directory, name));
    if (!entry?.isFile() || (entry.size === 0) !== emptyFiles.includes(name)) return false;
  }
  if (chapterCount !== undefined) {
    if (!Number.isSafeInteger(chapterCount) || chapterCount < 1 || chapterCount > maxExportChapters) return false;
    const chapters = path.join(directory, 'chapters');
    if (!(await inspect(chapters))?.isDirectory() || (await readdir(chapters)).length !== chapterCount) return false;
    for (let number = 1; number <= chapterCount; number++) {
      const entry = await inspect(path.join(directory, exportChapterPath(number)));
      if (!entry?.isFile() || entry.size === 0) return false;
    }
  }
  return true;
}

export async function publishExport(locations, files, chapterCount, emptyFiles) {
  for (let attempt = 0; ; attempt++) {
    await verifyExportRoot(locations);
    if (!await hasExportFiles(locations.staged, files, chapterCount, emptyFiles)) throw new Error('导出结果不完整，请重新提交。');
    if (await inspect(locations.final)) throw new Error('导出结果目录已存在，请重新提交新任务。');
    try {
      await rename(locations.staged, locations.final);
      return;
    } catch (error) {
      const wait = windowsPublishRetryDelays[attempt];
      if (process.platform !== 'win32' || wait === undefined || !['EPERM', 'EBUSY'].includes(error.code)) throw error;
      // File indexing or antivirus can briefly hold a newly written Windows export open.
      await delay(wait);
    }
  }
}

export async function discardStagedExport(locations) {
  try {
    await verifyExportRoot(locations);
    if (path.dirname(locations.staged) !== locations.root || !(await inspect(locations.staged))?.isDirectory()
        || await realpath(locations.staged) !== locations.staged) return;
    await rm(locations.staged, { recursive: true, force: true });
  } catch { /* The user may have removed the selected folder. */ }
}

export async function completedExportDirectory(locations) {
  try {
    await verifyExportRoot(locations);
    return (await inspect(locations.final))?.isDirectory() ? locations.final : null;
  } catch { return null; }
}
