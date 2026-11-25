import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { exportChapterPath } from '../src/export-chapter-paths.js';
import { hasExportFiles, plannedExportFiles } from '../src/export-destination.js';

test('chaptered export publication requires a valid count and exactly the prepared numbered chapters', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'zlib-export-destination-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const files = plannedExportFiles(['markdown'], 'chapters');
  await writeFile(path.join(directory, files[0].name), '# 目录');
  await mkdir(path.join(directory, 'chapters'));
  await writeFile(path.join(directory, exportChapterPath(1)), '# 正文');
  assert.equal(await hasExportFiles(directory, files, 1), true);
  assert.equal(await hasExportFiles(directory, files, 0), false);
  assert.equal(await hasExportFiles(directory, files, 2), false);
  await writeFile(path.join(directory, exportChapterPath(2)), '# 追加文件');
  assert.equal(await hasExportFiles(directory, files, 1), false);
  assert.equal(await hasExportFiles(directory, files, 2), true);
});
