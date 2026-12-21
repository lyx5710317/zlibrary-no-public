const fold = value => String(value || '').trim().normalize('NFKC').toLowerCase();
const collator = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' });
const languages = new Map(Object.entries({
  chinese: '中文', zh: '中文', 'zh-cn': '中文', 'zh-hans': '简体中文', 'zh-hant': '繁体中文', 'zh-tw': '繁体中文',
  english: '英语', en: '英语', japanese: '日语', ja: '日语', french: '法语', fr: '法语', german: '德语', de: '德语', es: '西班牙语', spanish: '西班牙语',
}));

export const originOf = entry => entry.source || (entry.jobs.length ? 'download' : 'conversion');
const languageOf = entry => languages.get(fold(entry.language)) || entry.language || '未标注';

function versionKeys(entry) {
  const keys = [];
  if (entry.isbn) keys.push('isbn:' + entry.isbn);
  if (entry.title && entry.author) keys.push('book:' + JSON.stringify([fold(entry.title), fold(entry.author)]));
  if (entry.derivedFrom) keys.push('source:' + entry.derivedFrom);
  keys.push('source:' + entry.id);
  return keys;
}

export function catalog(entries) {
  const versions = new Map();
  const ordered = [];
  const languages = new Set();
  for (const entry of entries) {
    if (entry.removedAt) continue;
    const text = fold([entry.title, entry.author, entry.filename, entry.isbn, entry.publisher].join(' '));
    const language = languageOf(entry);
    languages.add(language);
    ordered.push({ entry, text, language });
    for (const key of versionKeys(entry)) {
      if (!versions.has(key)) versions.set(key, []);
      versions.get(key).push(entry);
    }
  }
  function related(entry, limit = Infinity) {
    const matches = new Set();
    for (const key of versionKeys(entry)) {
      for (const other of versions.get(key) || []) {
        if (other !== entry) matches.add(other);
        if (matches.size >= limit) return [...matches];
      }
    }
    return [...matches];
  }
  return { ordered, related, languages: [...languages].sort(collator.compare) };
}

export function syncLabel(status, file) {
  if (!status || typeof status === 'string') return status || 'unknown';
  return file?.availability === 'available' && file.file === status.local && file.bytes === status.bytes
    && file.mtime === status.mtime && file.ctime === status.ctime ? 'synced' : 'changed';
}

export async function queryLibrary({ ordered }, filters, inspect, statuses, signal) {
  signal?.throwIfAborted();
  const { query, format, source, version, language, availability, sort, direction, syncStatus } = filters;
  const needle = fold(query);
  const rows = ordered.filter(({ entry, text, language: label }) => {
    // A sync receipt can only resolve to synced/changed. Exclude unrelated states
    // before touching the filesystem, especially for shelves on network volumes.
    if (syncStatus) {
      const state = statuses.get(entry.id);
      if (state && typeof state === 'object') {
        if (syncStatus !== 'synced' && syncStatus !== 'changed') return false;
      } else if (syncLabel(state) !== syncStatus) return false;
    }
    if (filters.bookId) return entry.id === filters.bookId;
    const converted = !!(entry.derivedFrom || entry.localConversionJobId);
    return (!format || entry.format === format) && text.includes(needle) && (!source || originOf(entry) === source)
      && (!version || (version === 'converted') === converted) && (!language || label === language);
  }).map(({ entry, language: label }) => ({ entry, label }));
  if (availability || sort === 'bytes' || syncStatus === 'synced' || syncStatus === 'changed') {
    for (let start = 0; start < rows.length; start += 16) {
      signal?.throwIfAborted();
      await Promise.all(rows.slice(start, start + 16).map(async row => {
        if (availability || sort === 'bytes' || typeof statuses.get(row.entry.id) === 'object') row.file = await inspect(row.entry);
      }));
    }
  }
  signal?.throwIfAborted();
  const matching = rows.filter(row => (!availability || (row.file.availability === 'available') === (availability === 'available'))
    && (!syncStatus || syncLabel(statuses.get(row.entry.id), row.file) === syncStatus));
  const value = ({ entry, file }) => {
    if (sort === 'bytes') return file.bytes;
    if (sort === 'author' || sort === 'title') return entry[sort];
    if (sort === 'downloadedAt' || sort === 'openedAt') return entry[sort];
    return entry.addedAt || entry.completedAt;
  };
  const sign = direction === 'asc' ? 1 : -1;
  return matching.sort((a, b) => {
    const left = value(a), right = value(b);
    if (!left || !right) return Number(!!right) - Number(!!left);
    return sign * (typeof left === 'number' ? left - right : collator.compare(left, right));
  });
}
