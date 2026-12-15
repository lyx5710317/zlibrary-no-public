import { randomUUID } from 'node:crypto';
import { SyncError } from './webdav-client.js';
import { bookName, fileStamp } from './webdav-files.js';
import { maxBytes } from './webdav-stage.js';
import { syncLabel } from './library-query.js';

const defaults = Object.freeze({
  enabled: false, mode: 'both', originals: true, converted: true,
  startup: false, afterDownload: true, afterConversion: true, wifiOnly: false,
  metadata: false, covers: false, markdown: false, jsonl: false,
});

export function syncPolicy(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new SyncError('同步设置无效。');
  const policy = { ...defaults };
  for (const key of Object.keys(policy)) {
    if (!Object.hasOwn(input, key)) continue;
    if (key === 'mode' ? !['upload', 'download', 'both'].includes(input[key]) : typeof input[key] !== 'boolean') {
      throw new SyncError('同步设置无效。');
    }
    policy[key] = input[key];
  }
  if (policy.mode !== 'download' && !policy.originals && !policy.converted) throw new SyncError('请选择要上传的书籍类型。');
  if (policy.enabled && !policy.startup && (policy.mode === 'download' ||
    !(policy.afterDownload && policy.originals || policy.afterConversion && policy.converted))) {
    throw new SyncError('请至少开启一种适用的自动同步时机。');
  }
  return policy;
}

const fold = name => name.normalize('NFC').toLowerCase();
const supported = name => { try { return bookName(name) === name; } catch { return false; } };
const validSize = bytes => bytes === null || bytes > 0 && bytes <= maxBytes;

function byKey(list, key) {
  const groups = new Map();
  for (const item of list) {
    const id = key(item);
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id).push(item);
  }
  return groups;
}

// Preview is read-only. A name or byte count alone never proves a match.
// Keep file stamps and server validators in the main process, outside the renderer.
export async function buildSyncPlan({ library, client, index, policy, jobs, ids, signal }) {
  const upload = policy.mode !== 'download';
  const download = policy.mode !== 'upload' && !ids;
  const books = await library.syncCandidates(ids);
  const { items, self } = await client.inspect('', { directory: true, list: true });
  const remote = items.filter(item => !item.directory && supported(item.name));
  const remoteByName = new Map(remote.map(item => [item.name, item]));
  const remoteGroups = byKey(items, item => fold(item.name));
  const localGroups = byKey(books, book => fold(book.filename));
  const records = [...index.values()].filter(row => !row.relative.includes('/'));
  const recordsByBook = byKey(records, row => row.libraryId);
  const recordsByName = new Map(records.map(row => [row.relative, row]));
  const matched = new Set();
  const rows = [];
  const pending = new Set(), previous = new Map();
  for (const job of jobs) {
    const key = job.direction === 'upload' ? job.libraryId : job.relative;
    if (['queued', 'running', 'paused'].includes(job.status)) pending.add(key);
    if (!previous.has(key)) previous.set(key, job.status);
  }

  function add(status, book, file, other, record) {
    const id = randomUUID();
    const actions = {};
    const local = book?.filename;
    const name = other?.name;
    const busy = pending.has(book?.id) || pending.has(name);
    if (busy) status = 'pending';
    const selectable = !busy && (status !== 'same' || policy.metadata || policy.covers || policy.markdown || policy.jsonl);
    if (selectable && upload && file && supported(local) && validSize(file.bytes) &&
      (book.converted ? policy.converted : policy.originals)) {
      actions.upload = { direction: 'upload', name: local, libraryId: book.id, stamp: fileStamp(file) };
    }
    if (selectable && download && other && validSize(other.bytes)) {
      actions.import = { direction: 'import', name, relative: name, expected: { etag: other.etag, tagHint: other.tagHint, bytes: other.bytes } };
    }
    if (status === 'same') {
      // A request to supplement an existing pair must never recreate a missing book.
      for (const action of Object.values(actions)) {
        action.receipt = { libraryId: book.id, relative: name, digest: record.digest,
          etag: record.etag, bytes: record.bytes, skipped: true };
      }
    }
    const prior = previous.get(book?.id || name);
    if (['localOnly', 'remoteOnly'].includes(status) && ['failed', 'cancelled'].includes(prior)) status = 'review';
    const suggested = status === 'localOnly' && actions.upload ? 'upload' :
      status === 'remoteOnly' && actions.import ? 'import' : '';
    rows.push({ actions, view: { id, local, remote: name, localBytes: file?.bytes, remoteBytes: other?.bytes,
      converted: book?.converted, status, choices: Object.keys(actions), suggested } });
  }

  for (let start = 0; start < books.length; start += 12) {
    signal.throwIfAborted();
    const group = books.slice(start, start + 12);
    const files = await Promise.all(group.map(book => library.resolve(book.id)));
    for (const [i, book] of group.entries()) {
      const file = files[i];
      const links = recordsByBook.get(book.id) || [];
      const record = links.find(row => remoteByName.has(row.relative) && syncLabel(row, file) === 'synced')
        || links.find(row => remoteByName.has(row.relative)) || links[0];
      const key = fold(book.filename);
      const candidates = remoteGroups.get(key) || [];
      const remoteFile = remoteByName.get(record?.relative) || remoteByName.get(book.filename)
        || candidates.find(item => !item.directory && supported(item.name));
      if (remoteFile) matched.add(remoteFile.name);
      const localOk = file && supported(book.filename) && validSize(file.bytes);
      let status;
      if (!localOk || (remoteFile && !validSize(remoteFile.bytes))) status = 'unavailable';
      else if (!remoteFile) {
        if (record || book.source === 'webdav') status = 'remoteMissing';
        else if (localGroups.get(key).length > 1 || candidates.length) status = 'conflict';
        else status = 'localOnly';
      } else if (record && record.relative === remoteFile.name) {
        const sameLocal = syncLabel(record, file) === 'synced';
        const sameRemote = remoteFile.etag && remoteFile.etag === record.etag && remoteFile.bytes === record.bytes;
        status = (record.invalidated || !record.etag || !remoteFile.etag) && remoteFile.bytes === record.bytes && sameLocal ? 'unchecked'
          : sameLocal && sameRemote ? 'same' : sameLocal ? 'remoteChanged' : sameRemote ? 'localChanged' : 'conflict';
      } else {
        status = remoteFile.bytes === file.bytes && candidates.length === 1 && localGroups.get(key).length === 1
          ? 'unchecked' : 'conflict';
      }
      add(status, book, file, remoteFile, record);
    }
  }
  if (!ids) for (const item of remote) {
    if (matched.has(item.name)) continue;
    const key = fold(item.name);
    const status = !validSize(item.bytes) ? 'unavailable' : recordsByName.has(item.name) ? 'localMissing'
      : remoteGroups.get(key).length > 1 || localGroups.has(key) ? 'conflict' : 'remoteOnly';
    add(status, null, null, item);
  }
  rows.sort((a, b) => Number(!!b.view.suggested) - Number(!!a.view.suggested)
    || Number(a.view.status === 'same') - Number(b.view.status === 'same'));
  return { rows, folders: items.filter(item => item.directory && item.name !== '.zlibraryno').length, availableBytes: self.availableBytes };
}
