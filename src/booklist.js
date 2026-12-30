import { parseBooklist } from './utils.js';

// Keep plain drafts intact. Mixed CSV column orders require one shared header.
export function appendBooklist(draft, incoming) {
  const rows = new Map();
  for (const entry of [...parseBooklist(draft), ...parseBooklist(incoming)]) {
    const key = entry.query.toLowerCase();
    if (!rows.has(key)) rows.set(key, [entry.title, entry.author, entry.isbn]);
  }
  const joined = draft.trimEnd() + '\n' + incoming.trim();
  const values = [...rows.values()];
  try {
    const actual = parseBooklist(joined).map(entry => [entry.title, entry.author, entry.isbn]);
    if (JSON.stringify(actual) === JSON.stringify(values)) return joined;
  } catch { /* A second header may count as an extra entry in a full list. */ }
  const csv = values.map(row => row.map(value => '"' + value.replaceAll('"', '""') + '"').join(','));
  const text = ['title,author,isbn', ...csv].join('\n');
  parseBooklist(text);
  return text;
}

export function validateBooklistUrl(value, base) {
  const url = new URL(value);
  if (url.origin !== new URL(base).origin || url.username || url.password || !/^\/booklist\/\d+\/[\w-]+(?:\/|$)/.test(url.pathname)) throw new Error('请粘贴当前站点的完整书单链接，例如 /booklist/3803973/ddd1f7/ai8.html');
  url.hash = ''; url.search = '';
  return url.href;
}

function jobCounts() {
  return { queued: 0, running: 0, completed: 0, failed: 0, cancelled: 0 };
}

function summarizeCounts(total, counts) {
  const finished = counts.completed + counts.failed + counts.cancelled;
  return { total, ...counts, finished, percent: total ? Math.round(finished / total * 100) : 0 };
}

export function summarizeJobs(jobs) {
  const counts = jobCounts();
  for (const job of jobs) if (Object.hasOwn(counts, job.status)) counts[job.status]++;
  return summarizeCounts(jobs.length, counts);
}

export function summarizeBatches(jobs) {
  const groups = new Map();
  for (const job of jobs) for (const source of job.sources || []) {
    if (!groups.has(source.id)) groups.set(source.id, { source, state: 'cancelled', total: 0, counts: jobCounts() });
    const group = groups.get(source.id);
    group.total++;
    if (Object.hasOwn(group.counts, job.status)) group.counts[job.status]++;
    const state = source.state || 'active';
    if (state === 'active') group.state = 'active';
    else if (state !== 'cancelled' && group.state === 'cancelled') group.state = 'paused';
  }
  return [...groups.values()].map(({ source, state, total, counts }) => ({ ...source, state, ...summarizeCounts(total, counts) }));
}
