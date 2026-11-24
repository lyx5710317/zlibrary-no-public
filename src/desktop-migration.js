import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { access, lstat, mkdir, readFile, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { browserPreference } from './browser-config.js';
import { parseQueueJobs, parseQueueState } from './queue-storage.js';
import { quotaRecoverySettings } from './quota-recovery.js';
import { APP_ID, readLocalJson } from './startup.js';
import { atomicJson, browserMode, downloadConcurrency, safeFilename, siteUrl } from './utils.js';

const queueFile = 'queue.json';
const stateFile = 'queue.json.state.json';
const dataFiles = ['settings.json', queueFile, queueFile + '.bak', stateFile, stateFile + '.bak', 'website-booklist.json'];
const historyFile = 'legacy-import.json';
const pendingFile = 'legacy-import-pending.json';
const migrations = new Set();
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function migrationError(code, message, cause) {
  return Object.assign(new Error(message, { cause }), { code });
}

function isNativePath(value) {
  if (typeof value !== 'string' || value.includes('\0')) return false;
  return process.platform === 'win32'
    ? /^(?:[a-z]:[\\/]|[\\/]{2}[^.?\\/][^\\/]*[\\/][^\\/]+)/i.test(value)
    : value.startsWith('/') && !value.startsWith('//');
}

function isPathSegment(value) {
  return typeof value === 'string' && value !== '' && value !== '.' && value !== '..' && !/[\\/\0]/.test(value);
}

function sameDirectory(first, second) {
  return isNativePath(first) && path.relative(first, second) === '';
}

function isAtOrBelow(directory, candidate) {
  const relative = path.relative(directory, candidate);
  return relative === '' || !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
}

function verifySeparateDirectories(source, destination) {
  if (isAtOrBelow(source, destination) || isAtOrBelow(destination, source)) {
    throw migrationError('MIGRATION_SAME_DIRECTORY', '请选择与桌面数据目录分开的旧版项目。');
  }
}

async function requireDirectory(directory) {
  if (!(await lstat(directory)).isDirectory()) {
    throw migrationError('MIGRATION_INVALID_PATH', '迁移数据目录必须是普通目录。');
  }
  return realpath(directory);
}

async function resolveDestination(directory) {
  try { return await realpath(directory); }
  catch (error) {
    const parent = path.dirname(directory);
    if (error.code !== 'ENOENT' || parent === directory) throw error;
    return path.join(await resolveDestination(parent), path.basename(directory));
  }
}

async function readOptional(file) {
  try {
    if (!(await lstat(file)).isFile()) {
      throw migrationError('MIGRATION_INVALID_PATH', '迁移数据必须是普通文件。');
    }
    return await readFile(file);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function readJson(bytes, filename, parse = JSON.parse) {
  try { return parse(bytes.toString('utf8')); }
  catch (error) { throw migrationError('MIGRATION_INVALID_DATA', `无法导入 ${filename}，请先在旧版检查数据。`, error); }
}

async function readFiles(directory) {
  const files = new Map();
  for (const name of dataFiles) {
    const bytes = await readOptional(path.join(directory, name));
    if (bytes) files.set(name, bytes);
  }
  return files;
}

async function trackedPorts(sourceDataDirectory) {
  const ports = new Set([3210]);
  for (const name of ['runtime.jsonl', 'runtime.jsonl.1']) {
    const bytes = await readOptional(path.join(sourceDataDirectory, 'logs', name)).catch(() => null);
    for (const line of (bytes?.toString('utf8') || '').split('\n')) {
      let entry;
      try { entry = JSON.parse(line); } catch { continue; }
      if (entry?.event === 'ready' && Number.isInteger(entry.port) && entry.port > 0 && entry.port <= 65535) {
        ports.add(entry.port);
      }
    }
  }
  return ports;
}

export async function isLegacyServiceRunning({ projectDirectory, sourceDataDirectory, downloadDirectory }) {
  const ports = await trackedPorts(sourceDataDirectory);
  // Older copies may have selected a nearby port before recording startup logs.
  for (let port = 3210; port <= 3409; port++) ports.add(port);
  const candidates = [...ports];
  for (let offset = 0; offset < candidates.length; offset += 24) {
    const matches = await Promise.all(candidates.slice(offset, offset + 24).map(async port => {
      const health = await readLocalJson(port, '/api/health');
      if (health?.app === APP_ID) {
        if (health.demo !== false) return false;
        if (health.workspace) {
          if (sameDirectory(health.workspace, projectDirectory)) return true;
          if (!isNativePath(health.workspace)) return false;
          const workspace = await realpath(health.workspace).catch(() => null);
          return sameDirectory(workspace, projectDirectory);
        }
        return sameDirectory(health.directory, downloadDirectory);
      }
      if (health) return false;
      const state = await readLocalJson(port, '/api/state');
      return state?.demo === false && sameDirectory(state.directory, downloadDirectory)
        && typeof state.settings?.site === 'string' && Array.isArray(state.queue?.jobs);
    }));
    if (matches.some(Boolean)) return true;
  }
  return false;
}

function restoreGeneration(files, filename, parse) {
  const primary = files.get(filename);
  const backup = files.get(filename + '.bak');
  if (!primary && !backup) return { value: null, backup: null, recovered: false };
  const validBackup = backup ? tryParseBackup(backup, parse) : null;
  if (primary) {
    try {
      return { value: parse(primary.toString('utf8')), backup: validBackup, recovered: false };
    } catch (error) {
      if (!validBackup) throw migrationError('MIGRATION_INVALID_DATA', `无法导入 ${filename}，请先在旧版检查数据。`, error);
    }
  }
  if (!validBackup) throw migrationError('MIGRATION_INVALID_DATA', `无法从 ${filename} 的备份恢复。`);
  return { value: validBackup, backup: validBackup, recovered: true };
}

function tryParseBackup(bytes, parse) {
  try { return parse(bytes.toString('utf8')); } catch { return null; }
}

async function availableDirectory(directory, write = false) {
  if (!isNativePath(directory)) return false;
  try {
    if (!(await stat(directory)).isDirectory()) return false;
    if (write) await access(directory, constants.W_OK);
    return true;
  } catch { return false; }
}

function normalizeSettings(saved) {
  if (!isObject(saved)) throw new Error('无效设置');
  return {
    site: siteUrl(saved.site),
    browser: browserPreference(saved.browser),
    browserMode: browserMode(saved.browserMode),
    downloadConcurrency: downloadConcurrency(saved.downloadConcurrency),
    ...quotaRecoverySettings(saved),
  };
}

function normalizeBooklist(text) {
  const job = JSON.parse(text);
  if (!isObject(job) || typeof job.id !== 'string' || typeof job.title !== 'string'
      || !Array.isArray(job.books) || !job.books.every(book => isObject(book) && typeof book.title === 'string')
      || !Number.isInteger(job.pages) || job.pages < 0) throw new Error('无效书单');
  return { ...job, running: false };
}

function manualPause(value) {
  return isObject(value) ? { ...value, manual: true } : value;
}

async function normalizeJobs(jobs, sourceDirectory, targetDirectory, writableRoots) {
  const normalized = [];
  for (const job of jobs) {
    if (job.folder && (!isPathSegment(job.folder) || safeFilename(job.folder) !== job.folder)
        || job.filename && !isPathSegment(job.filename)
        || job.downloadRoot != null && typeof job.downloadRoot !== 'string') {
      throw migrationError('MIGRATION_INVALID_DATA', '下载记录中的文件位置格式错误，请先在旧版检查数据。');
    }
    const downloadRoot = job.downloadRoot || sourceDirectory;
    const updated = { ...job, downloadRoot };
    if (updated.autoPause) updated.autoPause = manualPause(updated.autoPause);
    if (job.status === 'completed') {
      if (!isNativePath(downloadRoot)) updated.foreignDownloadRoot = true;
    } else {
      if (!writableRoots.has(downloadRoot)) writableRoots.set(downloadRoot, await availableDirectory(downloadRoot, true));
      if (!writableRoots.get(downloadRoot)) {
        updated.originalDownloadRoot = downloadRoot;
        updated.downloadRoot = targetDirectory;
        delete updated.foreignDownloadRoot;
      }
    }
    normalized.push(updated);
  }
  return normalized;
}

async function unavailableCompletedJobs(jobs) {
  const completed = (jobs || []).filter(job => job.status === 'completed');
  let unavailable = 0;
  for (let offset = 0; offset < completed.length; offset += 24) {
    const available = await Promise.all(completed.slice(offset, offset + 24).map(async job => {
      if (job.foreignDownloadRoot || !job.filename) return false;
      const file = path.join(job.downloadRoot, job.folder || '', job.filename);
      return (await stat(file).catch(() => null))?.isFile() || false;
    }));
    unavailable += available.filter(value => !value).length;
  }
  return unavailable;
}

function legacyDownloadDirectory(saved, projectDirectory) {
  const savedDirectory = saved?.downloadDirectory;
  if (savedDirectory != null && savedDirectory !== ''
      && (typeof savedDirectory !== 'string' || savedDirectory.includes('\0') || !path.posix.isAbsolute(savedDirectory) && !path.win32.isAbsolute(savedDirectory))) {
    throw migrationError('MIGRATION_INVALID_DATA', '旧版下载目录格式错误，请先在旧版检查数据。');
  }
  return savedDirectory || path.join(projectDirectory, 'downloads', 'books');
}

async function incomingData(files, saved, oldDownloads, defaultDownloadDirectory) {
  const updates = new Map();
  const oldDownloadsWritable = await availableDirectory(oldDownloads, true);
  const newDownloads = oldDownloadsWritable ? path.normalize(oldDownloads) : defaultDownloadDirectory;
  if (files.has('settings.json')) {
    try { updates.set('settings.json', { ...normalizeSettings(saved), downloadDirectory: newDownloads }); }
    catch (error) { throw migrationError('MIGRATION_INVALID_DATA', '无法导入 settings.json，请先在旧版检查数据。', error); }
  } else if (oldDownloadsWritable) {
    // The CLI may have used its default without ever writing a settings file.
    updates.set('settings.json', { site: 'https://zh.z-library.sk', downloadDirectory: newDownloads });
  }
  const queue = restoreGeneration(files, queueFile, parseQueueJobs);
  const metadata = restoreGeneration(files, stateFile, parseQueueState);
  const writableRoots = new Map([[oldDownloads, oldDownloadsWritable]]);
  if (queue.value) updates.set(queueFile, await normalizeJobs(queue.value, oldDownloads, newDownloads, writableRoots));
  if (queue.backup) updates.set(queueFile + '.bak', await normalizeJobs(queue.backup, oldDownloads, newDownloads, writableRoots));
  if (metadata.value) updates.set(stateFile, { ...metadata.value, autoPause: manualPause(metadata.value.autoPause) });
  if (metadata.backup) updates.set(stateFile + '.bak', { ...metadata.backup, autoPause: manualPause(metadata.backup.autoPause) });
  const latest = files.get('website-booklist.json');
  if (latest) updates.set('website-booklist.json', readJson(latest, 'website-booklist.json', normalizeBooklist));
  return {
    updates,
    unavailableHistory: await unavailableCompletedJobs(updates.get(queueFile)),
    downloadDirectoryChanged: !oldDownloadsWritable,
    recoveredFromBackup: queue.recovered || metadata.recovered,
  };
}

function backupName(transactionId) {
  return 'legacy-backup-' + transactionId;
}

async function removeFile(file) {
  try { await unlink(file); } catch (error) { if (error.code !== 'ENOENT') throw error; }
}

async function restoreBackup(file, bytes) {
  const temporary = file + '.' + randomUUID() + '.restore';
  try {
    await writeFile(temporary, bytes, { flag: 'wx', flush: true });
    await rename(temporary, file);
  } finally { await removeFile(temporary); }
}

function parseHistory(text) {
  const history = JSON.parse(text);
  if (history?.version !== 1 || !Array.isArray(history.sources)
      || !history.sources.every(source => typeof source === 'string' && /^[a-f0-9]{64}$/.test(source))) throw new Error('无效迁移记录');
  return history;
}

function parsePending(text) {
  const pending = JSON.parse(text);
  if (pending?.version !== 1 || typeof pending.transactionId !== 'string'
      || !/^[a-f0-9-]{36}$/.test(pending.transactionId)
      || !Array.isArray(pending.originals) || !pending.originals.every(name => dataFiles.includes(name))) throw new Error('无效迁移日志');
  return pending;
}

export async function recoverInterruptedLegacyImport(dataDirectory) {
  const journal = path.join(dataDirectory, pendingFile);
  const pendingBytes = await readOptional(journal);
  if (!pendingBytes) return false;
  const pending = readJson(pendingBytes, pendingFile, parsePending);
  const historyBytes = await readOptional(path.join(dataDirectory, historyFile));
  const history = historyBytes ? readJson(historyBytes, historyFile, parseHistory) : null;
  if (history?.transactionId !== pending.transactionId) {
    const originals = new Map();
    if (pending.originals.length) {
      const backup = await requireDirectory(path.join(dataDirectory, backupName(pending.transactionId)));
      for (const name of pending.originals) {
        const bytes = await readOptional(path.join(backup, name));
        if (!bytes) throw migrationError('MIGRATION_ROLLBACK_REQUIRED', '迁移备份不完整，无法自动恢复桌面数据。');
        originals.set(name, bytes);
      }
    }
    for (const name of dataFiles) {
      const file = path.join(dataDirectory, name);
      if (originals.has(name)) await restoreBackup(file, originals.get(name));
      else await removeFile(file);
    }
  }
  await removeFile(journal);
  return true;
}

export async function migrateLegacyData({
  projectDirectory, dataDirectory, defaultDownloadDirectory, replaceExisting = false,
  checkSourceActive = isLegacyServiceRunning,
}) {
  if (!isNativePath(projectDirectory) || !isNativePath(dataDirectory) || !isNativePath(defaultDownloadDirectory)) {
    throw migrationError('MIGRATION_INVALID_PATH', '请选择完整的旧项目目录和桌面数据目录。');
  }
  const project = await realpath(projectDirectory);
  const source = await requireDirectory(path.join(await requireDirectory(path.join(project, '.data')), 'live'));
  verifySeparateDirectories(source, dataDirectory);
  const projectedDestination = await resolveDestination(path.resolve(dataDirectory));
  verifySeparateDirectories(source, projectedDestination);
  await mkdir(dataDirectory, { recursive: true });
  const destination = await requireDirectory(dataDirectory);
  verifySeparateDirectories(source, destination);
  if (migrations.has(destination)) throw migrationError('MIGRATION_BUSY', '该桌面数据目录正在迁移。');
  migrations.add(destination);
  try {
    await recoverInterruptedLegacyImport(destination);
    const historyPath = path.join(destination, historyFile);
    const historyBytes = await readOptional(historyPath);
    const history = historyBytes ? readJson(historyBytes, historyFile, parseHistory) : { sources: [] };
    const sourceId = createHash('sha256').update(process.platform === 'win32' ? project.toLowerCase() : project).digest('hex');
    if (history.sources.includes(sourceId)) {
      return { status: 'already-imported', importedFiles: [], backupDirectory: null, unavailableHistory: 0, downloadDirectoryChanged: false, recoveredFromBackup: false };
    }
    const files = await readFiles(source);
    if (!files.size) throw migrationError('MIGRATION_NO_DATA', '旧项目没有可导入的正式模式数据。');
    const settingsBytes = files.get('settings.json');
    const saved = settingsBytes ? readJson(settingsBytes, 'settings.json') : null;
    const oldDownloads = legacyDownloadDirectory(saved, project);
    if (await checkSourceActive({ projectDirectory: project, sourceDataDirectory: source, downloadDirectory: oldDownloads })) {
      throw migrationError('MIGRATION_SOURCE_RUNNING', '旧版仍在运行。请在旧版点击「退出程序」，待退出完成后再导入。');
    }
    const { updates, ...details } = await incomingData(files, saved, oldDownloads, defaultDownloadDirectory);
    const existing = await readFiles(destination);
    if (existing.size && !replaceExisting) {
      throw migrationError('MIGRATION_DESTINATION_NOT_EMPTY', '桌面版已有本地数据。请确认覆盖后再导入，现有数据会先备份。');
    }
    const transactionId = randomUUID();
    const backupDirectory = existing.size ? path.join(destination, backupName(transactionId)) : null;
    if (backupDirectory) {
      await mkdir(backupDirectory);
      for (const [name, bytes] of existing) await writeFile(path.join(backupDirectory, name), bytes, { flag: 'wx', flush: true });
    }
    const journal = path.join(destination, pendingFile);
    await atomicJson(journal, { version: 1, transactionId, originals: [...existing.keys()] });
    try {
      for (const name of dataFiles) {
        const file = path.join(destination, name);
        if (updates.has(name)) await atomicJson(file, updates.get(name));
        else if (existing.has(name)) await removeFile(file);
      }
      await atomicJson(historyPath, { version: 1, transactionId, sources: [...history.sources, sourceId] });
    } catch (error) {
      try { await recoverInterruptedLegacyImport(destination); }
      catch (rollbackError) {
        throw migrationError('MIGRATION_ROLLBACK_REQUIRED', '迁移未完成，旧数据备份已保留。请修复桌面数据目录权限后再启动。', new AggregateError([error, rollbackError]));
      }
      throw migrationError('MIGRATION_FAILED', '迁移失败，桌面原数据已恢复。', error);
    }
    await removeFile(journal);
    return { status: 'imported', importedFiles: [...updates.keys()], backupDirectory, ...details };
  } finally { migrations.delete(destination); }
}
