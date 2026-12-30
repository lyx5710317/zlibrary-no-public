import { tr } from '../public/i18n.js';
import { lstat, mkdtemp, open, readFile, realpath, rm, unlink } from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { atomicJson, safeFilename } from '../src/utils.js';
import { hashFile } from '../src/library-file.js';
import { fileStamp } from '../src/webdav-files.js';
import { readKOFile, koMarkdown } from '../src/koreader.js';
import { publish } from '../src/library-import.js';

export async function sendBook(book, folder, signal = new AbortController().signal) {
  if (!book || path.basename(book.file) !== book.filename) throw new Error(tr('请重新关联原书。'));
  if (await realpath(folder) !== folder || !(await lstat(folder)).isDirectory()) throw new Error(tr('请重新选择目录。'));
  const stage = await mkdtemp(path.join(folder, '.zlibraryno-'));
  try {
    const temp = path.join(stage, 'book.part');
    const digest = await hashFile(book.file, book.bytes, signal, temp);
    const result = await publish(temp, folder, book.filename, digest, book.bytes, signal, { protectSidecar: true });
    return { filename: path.basename(result.file), skipped: !result.created, digest };
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

async function programIdentity(command) {
  if (!path.isAbsolute(command) || !/^koreader(?:\.exe|\.AppImage)?$/i.test(path.basename(command))) throw new Error(tr('请选择 KOReader 程序。'));
  const file = await realpath(command);
  const info = await lstat(file);
  if (!info.isFile() || file !== command) throw new Error(tr('请选择 KOReader 程序。'));
  return { file, digest: await hashFile(file, info.size, new AbortController().signal) };
}

export function registerKOReader({ ipcMain, dialog, credentials, window, valid, current, data }) {
  let pending, lastBook;
  const config = () => path.join(data(), 'koreader.json');
  const launcherConfig = () => path.join(data(), 'koreader-program.json');

  async function launcher() {
    try {
      const entry = JSON.parse(await readFile(launcherConfig(), 'utf8'));
      const saved = JSON.parse(await credentials.open(entry.sealed));
      const actual = await programIdentity(saved.file);
      return actual.digest === saved.digest ? actual.file : '';
    } catch { return ''; }
  }

  async function chooseProgram(active, fromSettings) {
    const selection = await dialog.showOpenDialog(window(), {
      title: tr('选择已安装的 KOReader 启动程序'), properties: ['openFile'],
      filters: process.platform === 'win32' ? [{ name: 'KOReader', extensions: ['exe'] }] : [],
    });
    if (selection.canceled || !active()) return null;
    const identity = await programIdentity(selection.filePaths[0]);
    if (!active()) return null;
    const answer = await dialog.showMessageBox(window(), {
      type: 'question', message: tr('记住此 KOReader 程序？'), detail: identity.file,
      buttons: fromSettings ? [tr('取消'), tr('记住此程序')] : [tr('取消'), tr('仅本次'), tr('记住并打开')],
      defaultId: 1, cancelId: 0,
    });
    if (!answer.response || !active()) return null;
    const confirmed = await programIdentity(identity.file);
    if (!active()) return null;
    if (confirmed.digest !== identity.digest) throw new Error(tr('KOReader 程序已更改，请重新选择。'));
    if (fromSettings || answer.response === 2) {
      const sealed = await credentials.seal(JSON.stringify(identity));
      if (!active()) return null;
      await atomicJson(launcherConfig(), { sealed });
    }
    return identity.file;
  }
  async function folder() {
    try { return JSON.parse(await readFile(config(), 'utf8')).folder || ''; }
    catch (error) { if (error.code !== 'ENOENT') throw error; return ''; }
  }
  ipcMain.handle('desktop-library:koreader', async (event, action, ids, request) => {
    if (!valid(event)) return null;
    const service = current();
    const active = () => current() === service && valid(event);
    if (action === 'folder') return folder();
    if (action === 'program') return process.platform === 'darwin' ? null : launcher();
    if (pending) throw new Error(tr('KOReader 正在处理书籍，请稍后再试。'));
    const { promise, resolve } = Promise.withResolvers();
    pending = promise;
    try {
      if (action === 'choose-program' && process.platform !== 'darwin') return await chooseProgram(active, true);
      if (action === 'forget-program' && process.platform !== 'darwin') {
        await rm(launcherConfig(), { force: true });
        return true;
      }
      if (action === 'choose' || action === 'send') {
        if (action === 'send' && (!Array.isArray(ids) || !ids.length || ids.length > 50)) {
          throw new Error(tr('每批请选择 1 至 50 本书。'));
        }
        let dir = await folder();
        if (!dir || action === 'choose') {
          const selection = await dialog.showOpenDialog(window(), {
            title: tr('选择 KOReader 书籍目录'), properties: ['openDirectory', 'createDirectory'],
          });
          if (selection.canceled || !active()) return null;
          dir = await realpath(selection.filePaths[0]);
          await atomicJson(config(), { folder: dir });
        }
        if (action === 'choose') return dir;
        return await service.sendKOReader(ids, async (book, signal) => {
          const { digest, filename, skipped } = await sendBook(book, dir, signal);
          try {
            await service.koRecords.rememberSource(digest, path.join(dir, filename));
          } catch {
            return { filename, skipped, warning: tr('未能记住阅读记录位置，请手动导入。') };
          }
          return { filename, skipped };
        }, active);
      }
      if (typeof ids !== 'string') return null;
      const book = await service.resolveLibraryFile(ids);
      if (!book || !active()) throw new Error(tr('请重新关联原书。'));
      if (action === 'export-markdown') {
        if (lastBook?.stamp !== fileStamp(book) || request?.digest !== lastBook.digest) {
          throw new Error(tr('原书已变化，请重新打开阅读记录。'));
        }
        const { book: meta } = await service.koBook(ids);
        const data = await service.koRecords.load(lastBook.digest);
        if (!data.progress.length && !data.notes.length) throw new Error(tr('暂无可导出的阅读记录。'));
        const result = await dialog.showSaveDialog(window(), {
          title: tr('导出 KOReader 阅读记录'), defaultPath: safeFilename(meta.title || path.parse(book.filename).name) + ' - KOReader.md',
          filters: [{ name: 'Markdown', extensions: ['md'] }],
        });
        if (result.canceled || !result.filePath || !active()) return null;
        const file = result.filePath;
        if (path.extname(file).toLowerCase() !== '.md') throw new Error(tr('请使用 .md 扩展名。'));
        const md = koMarkdown({ title: meta.title || book.filename, author: meta.author }, data);
        const handle = await open(file, 'wx', 0o600).catch(error => {
          if (error.code === 'EEXIST') throw new Error(tr('已存在同名文件，请换一个文件名。'));
          throw error;
        });
        try {
          try { await handle.writeFile(md); await handle.sync(); }
          finally { await handle.close(); }
        } catch (error) { await unlink(file).catch(() => {}); throw error; }
        return true;
      }
      if (action === 'records' || action === 'import-records' || action === 'exchange') {
        let record;
        if (action === 'import-records') {
          const result = await dialog.showOpenDialog(window(), {
            title: tr('为《') + book.filename + tr('》选择 KOReader 记录'),
            properties: ['openFile'], filters: [{ name: 'KOReader', extensions: ['json', 'lua'] }],
          });
          if (result.canceled || !active()) return null;
          record = await readKOFile(result.filePaths[0], book.filename);
          const answer = await dialog.showMessageBox(window(), {
            message: tr('合并到《') + book.filename + '》？',
            detail: path.basename(result.filePaths[0]) + ' · ' + record.notes.length + tr(' 条摘录或书签') +
              (record.progress === null ? '' : tr(' · 进度 ') + record.progress + '%') + tr('。请核对版本，已有进度会保留。'),
            buttons: [tr('取消'), tr('合并')], defaultId: 0, cancelId: 0,
          });
          if (answer.response !== 1 || !active()) return null;
        }
        const stamp = fileStamp(book);
        const digest = action === 'exchange' && lastBook?.stamp === stamp
          ? lastBook.digest : await hashFile(book.file, book.bytes, new AbortController().signal);
        lastBook = { stamp, digest };
        if (!active()) return null;
        if (action === 'exchange') return await service.koExchange(digest, request);
        const result = record ? { data: await service.koRecords.merge(digest, record) }
          : await service.koRecords.refresh(digest, book);
        const target = service.koTarget();
        return { ...result, target, digest, auto: await service.koRecords.automatic(digest, target?.key) };
      }
      if (action === 'open') {
        let command = '/usr/bin/open', args = ['-a', 'KOReader', book.file];
        if (process.platform !== 'darwin') {
          command = await launcher();
          if (!active()) return null;
          if (!command) command = await chooseProgram(active, false);
          if (!command || !active()) return null;
          args = [book.file];
        }
        const child = spawn(command, args, { detached: true, stdio: 'ignore', shell: false });
        await once(child, 'spawn');
        if (process.platform === 'darwin' && (await once(child, 'exit'))[0]) throw new Error(tr('请检查 KOReader 是否已安装。'));
        child.unref();
        await service.markLibraryOpened(ids);
        return true;
      }
      return null;
    } finally { pending = undefined; resolve(); }
  });
  return () => pending;
}
