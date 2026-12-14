import { createHash, randomUUID } from 'node:crypto';
import { readFile, unlink } from 'node:fs/promises';
import path from 'node:path';
import { atomicJson } from './utils.js';
import { remotePath, SyncError } from './webdav-client.js';

function scope({ server, username, folder, managed, fingerprint }) {
  if (managed) folder = (folder === '/' ? '' : folder) + '/Books';
  const identity = [server, username, folder];
  if (fingerprint) identity.push(fingerprint);
  return createHash('sha256').update(JSON.stringify(identity)).digest('hex');
}

function valid(row) {
  return row && typeof row.libraryId === 'string' && typeof row.local === 'string' && path.isAbsolute(row.local)
    && typeof row.scope === 'string' && /^[a-f0-9]{64}$/.test(row.scope) && /^[a-f0-9]{64}$/.test(row.digest)
    && typeof row.etag === 'string' && Number.isSafeInteger(row.bytes) && row.bytes > 0
    && Number.isFinite(row.mtime) && Number.isFinite(row.ctime) && Number.isFinite(Date.parse(row.checkedAt))
    && row.relative && remotePath(row.relative).length > 0;
}

// Only the transfer worker writes records. The 100-row UI journal is never proof of identical content.
export async function openWebdavIndex(dataDir) {
  const file = path.join(dataDir, 'webdav-index.json');
  let device = randomUUID(), warning = '', dirty = false;
  const scopes = new Map();
  function records(key) {
    if (!scopes.has(key)) scopes.set(key, new Map());
    return scopes.get(key);
  }
  try {
    const saved = JSON.parse(await readFile(file, 'utf8'));
    if (saved.version !== 1 || typeof saved.device !== 'string' || !Array.isArray(saved.records)
      || !saved.records.every(valid)) throw new Error();
    device = saved.device;
    for (const row of saved.records) records(row.scope).set(row.relative, row);
  } catch (error) {
    if (error.code !== 'ENOENT') warning = '同步索引无法读取，下次传输将重新核对。';
  }

  async function flush() {
    if (!dirty) return;
    try {
      await atomicJson(file, { version: 1, device, records: [...scopes.values()].flatMap(rows => [...rows.values()]) }, { mode: 0o600 });
      dirty = false;
      warning = '';
    } catch { warning = '无法保存同步索引，请检查磁盘空间。已完成的传输仍保留。'; }
  }

  function session(settings) {
    const key = scope(settings);
    const rows = records(key);
    return {
      deviceKey: createHash('sha256').update(key + ':' + device).digest('hex'),
      get size() {
        let count = 0;
        for (const row of rows.values()) if (!row.invalidated) count++;
        return count;
      },
      values: () => rows.values(),
      // Missing, weak or changed validators always require a fresh comparison.
      lookup(relative, info) {
        const row = rows.get(relative);
        if (!row || row.invalidated) return;
        if (info?.etag && !info.directory && info.etag === row.etag && info.bytes === row.bytes) return row;
        // Keep the old association to prevent auto-restoring a book removed on one side.
        rows.set(relative, { ...row, invalidated: true, etag: '' });
        dirty = true;
      },
      matching(digest) {
        return [...rows.values()].filter(row => row.digest === digest).map(row => row.libraryId);
      },
      record(job, local) {
        if (!local || job.bytes !== local.bytes) return;
        rows.set(job.relative, {
          scope: key, device, direction: job.direction, libraryId: job.libraryId, local: local.file,
          relative: job.relative, digest: job.digest, bytes: local.bytes, mtime: local.mtime, ctime: local.ctime,
          etag: job.etag || '', checkedAt: job.finishedAt,
        });
        dirty = true;
      },
    };
  }

  async function clear() {
    await unlink(file).catch(error => {
      if (error.code !== 'ENOENT') throw new SyncError('无法清除同步索引，请检查数据目录权限。');
    });
    scopes.clear();
    device = randomUUID();
    dirty = false;
    warning = '';
  }
  return { session, flush, clear, get warning() { return warning; } };
}
