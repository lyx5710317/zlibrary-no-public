import { createHash } from 'node:crypto';
import { SyncError } from './webdav-client.js';
import { remoteHash } from './webdav-files.js';
import { combineKORecords } from './koreader.js';

const limit = 8 * 1024 * 1024;
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const invalid = () => new SyncError('网盘阅读记录无效或版本不兼容，未覆盖数据。');
const conflict = () => new SyncError('另一台设备已更新阅读记录，请重新读取后选择。');
const percent = value => Number.isInteger(value) && value >= 0 && value <= 100;
const noteFields = ['kind', 'page', 'chapter', 'text', 'note', 'time'];

export function readingScope(settings) {
  if (!settings) return null;
  const { server, folder, username, fingerprint, managed } = settings;
  return { key: hash(JSON.stringify([server, folder, username, fingerprint, !!managed])),
    label: new URL(server).host + decodeURIComponent(new URL(server).pathname).replace(/\/$/, '') + folder };
}

function folder(kind, digest) {
  if (!/^[a-f0-9]{64}$/.test(digest)) throw invalid();
  return '.zlibraryno/' + kind + '/' + digest;
}

async function latest(client, kind, digest) {
  const dir = folder(kind, digest);
  const list = await client.inspect(dir, { directory: true, optional: true, list: true });
  const file = list?.items.filter(x => !x.directory && /^\d{12}\.json$/.test(x.name))
    .sort((a, b) => b.name.localeCompare(a.name))[0];
  if (!file) return null;
  const max = kind === 'progress' ? 4096 : limit;
  if (file.bytes > max) throw invalid();
  const body = await client.get(dir + '/' + file.name, file, async (res, size) => {
    const chunks = [];
    let bytes = 0;
    for await (const chunk of res) {
      bytes += chunk.length;
      if (bytes > max) throw invalid();
      chunks.push(chunk);
    }
    if (size !== null && size !== bytes) throw invalid();
    return Buffer.concat(chunks);
  });
  let data;
  try { data = JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(body)); }
  catch { throw invalid(); }
  const revision = Number(file.name.slice(0, 12));
  if (!revision || data?.revision !== revision || data.version !== 1 || data.sha256 !== digest) throw invalid();
  return data;
}

async function append(client, kind, digest, revision, record) {
  if (revision > 999999999999) throw invalid();
  const dir = folder(kind, digest);
  const body = Buffer.from(JSON.stringify({ version: 1, sha256: digest, revision, ...record }));
  if (body.length > limit) throw invalid();
  const checksum = hash(body);
  await client.ensureFolder(dir);
  const name = dir + '/' + String(revision).padStart(12, '0') + '.json';
  return client.upload(name, body, body.length, async (temp, info) => {
    if ((await remoteHash(client, temp, info, () => {}, body.length)).digest !== checksum) throw invalid();
  });
}

function decodeRecords(data) {
  if (!data) return { progress: [], notes: [] };
  if (Object.keys(data).length !== 5 || !Array.isArray(data.progress) || data.progress.length > 101 || !data.progress.every(percent)
      || !Array.isArray(data.notes) || data.notes.length > 10000) throw invalid();
  const notes = data.notes.map(row => {
    if (!Array.isArray(row) || row.length !== 6 || !row.every(x => typeof x === 'string')
        || !['书签', '划线'].includes(row[0])) throw invalid();
    return Object.fromEntries(noteFields.map((key, i) => [key, row[i]]));
  });
  return combineKORecords({ progress: [], notes: [] }, { progress: data.progress, notes });
}

export async function syncRecords(client, store, digest, upload) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const latestData = await latest(client, 'koreader', digest);
    const remote = decodeRecords(latestData);
    const data = await store.mergeAll(digest, remote);
    if (!upload) return { data, sent: false };
    // Preserve the remote order so different local insertion orders do not cause endless writes.
    const merged = combineKORecords(remote, data);
    if (merged.notes.length === remote.notes.length && merged.progress.length === remote.progress.length) {
      return { data, sent: false };
    }
    const record = { progress: merged.progress, notes: merged.notes.map(n => noteFields.map(key => n[key])) };
    if (await append(client, 'koreader', digest, (latestData?.revision || 0) + 1, record)) return { data, sent: true };
  }
  throw conflict();
}

// The active reading position is shared with the Android text reader. Never advance or rewind it during a merge.
export async function readPosition(client, digest) {
  const value = await latest(client, 'progress', digest);
  if (!value) return { revision: 0, point: null };
  const { revision, percent: p, label, block = null, offset = 0 } = value;
  if (!percent(p) || typeof label !== 'string' || label.length > 100 || /\p{Cc}/u.test(label) ||
      (block !== null && (!Number.isInteger(block) || block < 0 || block > 99999)) ||
      !Number.isInteger(offset) || offset < 0 || offset > 159 || (offset && block === null)) throw invalid();
  return { revision, point: { percent: p, label, block, offset } };
}

export async function publishPosition(client, digest, compared, p) {
  if (!percent(p)) throw invalid();
  const current = await readPosition(client, digest);
  if (current.point?.percent === p) return current;
  if (current.revision !== compared?.revision || JSON.stringify(current.point) !== JSON.stringify(compared.point)) throw conflict();
  const revision = current.revision + 1;
  const point = { percent: p, label: 'KOReader', block: null, offset: 0 };
  if (!await append(client, 'progress', digest, revision, { percent: p, label: point.label })) throw conflict();
  return { revision, point };
}
