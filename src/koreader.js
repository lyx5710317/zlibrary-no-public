import path from 'node:path';
import { lstat, open, readFile, realpath } from 'node:fs/promises';
import { constants } from 'node:fs';
import { hashFile } from './library-file.js';
import { atomicJson } from './utils.js';

// Only the literal data emitted by KOReader is allowed. Never run Lua or evaluate expressions.
function luaTable(input) {
  const token = /\s*(?:--[^\r\n]*|"(?:[^"\\]|\\[\s\S])*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|[a-zA-Z_]\w*|[{}[\]=,;])/y;
  let i = 0, count = 0;
  function requireData(ok) { if (!ok) throw new Error('无法解析 KOReader 数据表'); }
  function next() {
    for (;;) {
      token.lastIndex = i;
      const match = token.exec(input);
      requireData(match && ++count <= 500000);
      i = token.lastIndex;
      const value = match[0].trimStart();
      if (!value.startsWith('--')) return value;
    }
  }
  function value(t, depth) {
    requireData(depth <= 40);
    if (t.startsWith('"')) return t.slice(1, -1).replace(/\\(\d{1,3}|\r?\n|.)/g, (_, s) =>
      /^\d/.test(s) ? String.fromCharCode(Number(s)) : ({ n: '\n', t: '\t', r: '\r' })[s] ?? s);
    if (/^[-\d]/.test(t)) return Number(t);
    if (t === 'nil' || t === 'false' || t === 'true') return t === 'nil' ? null : t === 'true';
    requireData(t === '{');
    const obj = Object.create(null);
    let key = next(), index = 0;
    while (key !== '}') {
      if (key === '[') {
        key = value(next(), depth + 1);
        requireData(['string', 'number'].includes(typeof key) && next() === ']' && next() === '=');
        obj[key] = value(next(), depth + 1);
      } else if (/^[A-Za-z_]/.test(key) && !['true', 'false', 'nil'].includes(key)) {
        requireData(next() === '=');
        obj[key] = value(next(), depth + 1);
      } else obj[++index] = value(key, depth + 1);
      key = next();
      if (key === '}') break;
      requireData(key === ',' || key === ';');
      key = next();
    }
    return obj;
  }
  requireData(next() === 'return');
  const root = value(next(), 0);
  requireData(!input.slice(i).trim());
  return root;
}

const clean = x => typeof x === 'string' || typeof x === 'number' ? String(x).trim() : '';
const values = x => x && typeof x === 'object' ? Object.values(x) : [];
export function parseKOReader(text, filename) {
  if (Buffer.byteLength(text) > 4194304) throw new Error('阅读记录超过 4 MiB');
  text = text.trim();
  const json = text.startsWith('{');
  let root = json ? JSON.parse(text) : luaTable(text);
  if (root?.documents) {
    const matching = values(root.documents).filter(item => clean(item?.file).split(/[\\/]/).pop().normalize('NFC') === filename?.normalize('NFC'));
    if (matching.length !== 1) throw new Error('未唯一匹配原文件名，请导出单本记录。');
    root = matching[0];
  }
  const percent = root?.percent_finished;
  const progress = typeof percent === 'number' && percent >= 0 && percent <= 1 ? Math.round(100 * percent) : null;
  const notes = [];
  for (const entry of values(root?.annotations ?? root?.entries ?? root?.bookmarks)) {
    if (!entry || typeof entry !== 'object') continue;
    const page = clean(entry.pageref ?? entry.pageno ?? entry.page);
    const text = clean(entry.text), note = clean(entry.note ?? entry.notes), chapter = clean(entry.chapter);
    if (!page && !text && !note && !chapter) continue;
    notes.push({ kind: entry.drawer || (json && text) ? '划线' : '书签', page, chapter, text, note,
      time: clean(entry.datetime ?? entry.time) });
  }
  if (progress === null && !notes.length) throw new Error('未找到阅读进度或笔记');
  return { progress, notes };
}

export async function readKOFile(file, filename) {
  const stat = await lstat(file);
  if (!stat.isFile() || stat.size > 4194304) throw new Error('请选择 4 MiB 以内的阅读记录文件');
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  try {
    const bytes = Buffer.alloc(stat.size + 1);
    let total = 0;
    while (total < bytes.length) {
      const { bytesRead } = await handle.read(bytes, total, bytes.length - total);
      if (!bytesRead) break;
      total += bytesRead;
    }
    if (total !== stat.size || (await handle.stat()).mtimeMs !== stat.mtimeMs) throw new Error('记录正在写入，请稍后重试。');
    return parseKOReader(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, total)), filename);
  }
  finally { await handle.close(); }
}

export async function sidecar(file) {
  const { dir, name, ext } = path.parse(file);
  const folder = path.join(dir, name + '.sdr');
  try {
    if (!(await lstat(folder)).isDirectory()) return;
    return await readKOFile(path.join(folder, 'metadata' + ext.toLowerCase() + '.lua'), path.basename(file));
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
}

export function combineKORecords(data, record) {
  const progress = [...new Set([...data.progress, ...record.progress])];
  const identity = n => JSON.stringify([n.kind, n.page, n.chapter, n.text, n.note, n.time]);
  const seen = new Set(data.notes.map(identity));
  const notes = [...data.notes];
  for (const item of record.notes) {
    const key = identity(item);
    if (!seen.has(key)) { notes.push(item); seen.add(key); }
  }
  if (notes.length > 10000 || Buffer.byteLength(JSON.stringify({ notes, progress })) > 8388608) {
    throw new Error('本书阅读记录过大');
  }
  return { notes, progress };
}

// Keep untrusted notes literal in Markdown viewers, including those that allow inline HTML.
export function koMarkdown({ title, author }, { progress, notes }) {
  const text = value => value.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, ' ')
    .replace(/[\\\u0060*_{}\[\]<>#~|&]/gu, '\\$&')
    .replace(/^( {0,3}\d{1,9})([.)])(?= )/gm, '$1\\$2').replace(/^( {0,3})([-+=])/gm, '$1\\$2');
  const line = value => text(value).replaceAll('\n', ' ');
  const blocks = ['# ' + line(title)];
  if (author) blocks.push('作者 · ' + line(author));
  if (progress.length) blocks.push('阅读进度 · ' + progress.map(p => p + '%').join(' / '));
  for (const n of notes) {
    blocks.push('## ' + line([n.kind, n.chapter, n.page && '页 ' + n.page, n.time].filter(Boolean).join(' · ')));
    if (n.text) blocks.push('> ' + text(n.text).replaceAll('\n', '\n> '));
    if (n.note) blocks.push('笔记 · ' + text(n.note));
  }
  return blocks.join('\n\n') + '\n';
}

export function createKORecords(dataDir) {
  const location = sha => {
    if (!/^[a-f0-9]{64}$/.test(sha)) throw new Error('文件校验失败');
    return path.join(dataDir, 'ko-reading', sha + '.json');
  };
  async function load(sha) {
    try { return JSON.parse(await readFile(location(sha), 'utf8')); }
    catch (e) { if (e.code !== 'ENOENT') throw e; return { progress: [], notes: [] }; }
  }
  let pending = Promise.resolve();
  function mergeAll(sha, record) {
    const task = pending.then(async () => {
      const before = await load(sha);
      const data = combineKORecords(before, record);
      if (before.progress.length === data.progress.length && before.notes.length === data.notes.length) return before;
      await atomicJson(location(sha), data, { mode: 0o600 });
      return data;
    });
    pending = task.catch(() => {});
    return task;
  }
  function merge(sha, record) {
    return mergeAll(sha, { progress: record.progress === null ? [] : [record.progress], notes: record.notes });
  }
  async function automatic(sha, key, enabled) {
    const file = location(sha) + '.sync';
    if (typeof enabled === 'boolean') await atomicJson(file, enabled ? key : null, { mode: 0o600 });
    try { return !!key && JSON.parse(await readFile(file, 'utf8')) === key; }
    catch { return false; }
  }
  // This path is local only. Never accept a path from a remote note or an IPC argument.
  async function rememberSource(sha, file) {
    await atomicJson(location(sha) + '.source', file, { mode: 0o600 });
  }
  async function refresh(sha, original) {
    const before = await load(sha);
    let source;
    try { source = JSON.parse(await readFile(location(sha) + '.source', 'utf8')); }
    catch (e) { if (e.code !== 'ENOENT') throw e; return { data: before, linked: false }; }
    try {
      if (!path.isAbsolute(source) || await realpath(source) !== source) throw new Error();
      const record = await sidecar(source);
      if (!record) return { data: before, linked: true, message: '未找到记录，请先在 KOReader 关闭本书。' };
      // The current library file was verified by the caller. Verify separate copies as well.
      if (source !== original.file &&
          await hashFile(source, original.bytes, new AbortController().signal) !== sha) throw new Error();
      const data = await merge(sha, record);
      const added = data.notes.length - before.notes.length;
      return { data, linked: true, message: added ? '已新增 ' + added + ' 条记录。' : '已核对本地记录。' };
    } catch {
      return { data: before, linked: true, failed: true, message: '无法核对原书或记录，已保留原记录。' };
    }
  }
  return { load, merge, mergeAll, automatic, rememberSource, refresh };
}
