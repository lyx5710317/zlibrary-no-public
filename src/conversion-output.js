import { constants, createReadStream } from 'node:fs';
import { copyFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { verifyExportRoot } from './export-destination.js';
import { inspectLocalConversionSource } from './local-library.js';

async function digest(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

// A one-use directory selection is issued by the desktop picker. The renderer
// never supplies a path, including when reopening a completed job.
export async function publishBook(staged, filename, destination) {
  const root = destination.directory;
  await verifyExportRoot({ root });
  // Reject unusable results before publishing. A file in the chosen folder
  // may already have been replaced by the user by the time validation fails.
  if (!await inspectLocalConversionSource(staged)) throw new Error('保存文件校验失败。');
  const { name, ext } = path.parse(filename);
  const expected = await digest(staged);
  for (let n = 1; n <= 100; n++) {
    const outputName = n === 1 ? filename : name + ' (' + n + ')' + ext;
    const output = path.join(root, outputName);
    try {
      await copyFile(staged, output, constants.COPYFILE_EXCL);
    } catch (error) {
      if (error.code === 'EEXIST') continue;
      throw error;
    }
    await verifyExportRoot({ root });
    const saved = await inspectLocalConversionSource(output);
    if (!saved || saved.file !== output || await digest(output) !== expected) throw new Error('保存文件校验失败。');
    return { outputName, outputDigest: expected };
  }
  throw new Error('请更换保存位置。');
}

export async function savedBook(job) {
  if (!job?.saveTo || !job.outputName || job.status !== 'completed') return null;
  const root = job.saveTo.directory;
  await verifyExportRoot({ root });
  const file = path.join(root, job.outputName);
  const inspected = await inspectLocalConversionSource(file);
  if (inspected?.file !== file || inspected.format !== job.format || await digest(file) !== job.outputDigest) return null;
  return file;
}

// A grant lives only in memory for one run. A crash, retry or restart must
// never reapply a previous decision to discard the source.
export async function authorizeRecycle(source, confirm, move) {
  const original = await digest(source.file);
  if (!await confirm(source.file)) return null;
  return async (current, output) => {
    if (!current || source.file !== current.file || await digest(current.file) !== original) return false;
    if (!output || output === current.file || !await inspectLocalConversionSource(output)) return false;
    const inspected = await inspectLocalConversionSource(current.file);
    if (!inspected || ['file', 'bytes', 'mtime', 'ctime'].some(key => inspected[key] !== current[key])) return false;
    return move(current.file);
  };
}
