import { randomUUID } from 'node:crypto';
import { McpToolError, mcpErrorMessages } from './mcp-tool-access.js';
import { filtersFrom, validateBook } from './utils.js';

const pageSize = 20;
const candidateLimit = 20;
const searchLimit = 20;
const searchLifetimeMs = 15 * 60 * 1000;
const jobIdPattern = /^[a-z0-9_-]{1,128}$/i;
const failureStages = new Set(['starting', 'transferring', 'saving']);
const downloadStates = new Set(['queued', 'running', 'completed', 'failed', 'cancelled']);
const searchFailures = new Map([
  ['LOGIN_REQUIRED', 'SOURCE_LOGIN_REQUIRED'], ['SITE_VERIFICATION_REQUIRED', 'SOURCE_VERIFICATION_REQUIRED'],
  ['SITE_ACCESS_DENIED', 'SOURCE_ACCESS_DENIED'], ['SITE_RATE_LIMITED', 'SOURCE_ACCESS_DENIED'],
]);

function text(value, limit) {
  return typeof value === 'string' ? value.replace(/[\p{Cc}\p{Cf}]/gu, ' ').trim().slice(0, limit) : '';
}

function metadata(book) {
  return {
    title: text(book.title, 500), author: text(book.author, 500), year: text(book.year, 12),
    language: text(book.language, 80), format: text(book.format, 20).toUpperCase(),
  };
}

function queueView(queue) {
  const { paused, busy, autoPause, recovery, lastError, manualPause } = queue;
  const view = { paused: !!paused, busy: !!busy };
  if (!paused) return view;
  if (recovery) view.reason = 'recovery';
  else if (['quota', 'request-limit'].includes(autoPause?.kind)) view.reason = autoPause.kind;
  else if (lastError) view.reason = 'error';
  else view.reason = manualPause ? 'manual' : 'paused';
  return view;
}

function jobView(job) {
  const { id, book, status, progress, failureStage, createdAt, finishedAt } = job;
  const validCount = value => Number.isSafeInteger(value) && value >= 0;
  const percentage = Number.isFinite(progress?.percent) ? Math.max(0, Math.min(progress.percent, 100)) : undefined;
  const time = value => typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(value);
  return {
    id, status, ...metadata(book), ...(time(createdAt) && { createdAt }), ...(time(finishedAt) && { finishedAt }),
    ...(job.reused === true && { reused: true }),
    ...(status === 'running' && progress && { progress: {
      ...(validCount(progress.receivedBytes) && { receivedBytes: progress.receivedBytes }),
      ...(validCount(progress.totalBytes) && { totalBytes: progress.totalBytes }),
      ...(percentage !== undefined && { percent: percentage }),
    } }),
    ...(status === 'failed' && { errorCode: 'DOWNLOAD_FAILED', error: mcpErrorMessages.DOWNLOAD_FAILED,
      ...(failureStages.has(failureStage) && { failureStage }) }),
  };
}

function usableJob(job) {
  return typeof job?.id === 'string' && jobIdPattern.test(job.id) && job.book && downloadStates.has(job.status);
}

export function createMcpDownloads({ queue, library, getSite, searchBooks, enqueueBook, now = Date.now }) {
  const searches = new Map();
  let activeSearch;
  let closed = false;

  function listJobs({ query = '', status, page = 1 } = {}) {
    const match = query.trim().normalize('NFKC').toLowerCase();
    const jobs = queue.jobs.filter(job => usableJob(job) && (!status || status === job.status)
      && (!match || `${job.book.title} ${job.book.author ?? ''}`.normalize('NFKC').toLowerCase().includes(match)));
    const total = jobs.length;
    const pages = Math.max(1, Math.ceil(total / pageSize));
    page = Math.min(page, pages);
    const end = total - (page - 1) * pageSize;
    return { jobs: jobs.slice(Math.max(0, end - pageSize), end).reverse().map(jobView), page, pages, total, queue: queueView(queue) };
  }

  async function getJob({ jobId }) {
    const job = queue.jobs.find(item => item.id === jobId && usableJob(item));
    if (!job) throw new McpToolError('DOWNLOAD_JOB_NOT_FOUND', 404);
    const view = jobView(job);
    if (view.status === 'completed') {
      const libraryId = await library.idForJob(job.id).catch(() => null);
      if (libraryId) view.libraryId = libraryId;
    }
    return { job: view, queue: queueView(queue) };
  }

  function prune() {
    const site = getSite();
    const time = now();
    for (const [id, entry] of searches) {
      if (entry.site !== site || entry.expiresAt <= time) searches.delete(id);
    }
  }

  async function search(entry, query, filters, pageUrl, signal) {
    try {
      const { books, hasNext, nextPageUrl, previousPageUrl, incomplete } = await searchBooks(query, filters, entry.page, { pageUrl, signal });
      if (closed || searches.get(entry.id) !== entry || entry.site !== getSite()) return;
      const urls = new Set();
      for (const raw of books) {
        let book;
        try { book = validateBook(raw, entry.site); } catch { continue; }
        if (urls.has(book.id)) continue;
        if (entry.candidates.length === candidateLimit) { entry.truncated = true; break; }
        urls.add(book.id);
        entry.candidates.push({ id: randomUUID(), book });
      }
      entry.hasNext = hasNext === true;
      entry.truncated ||= incomplete === true;
      entry.nextPageUrl = nextPageUrl;
      entry.previousPageUrl = previousPageUrl;
      entry.status = 'completed';
    } catch (error) {
      entry.status = 'failed';
      entry.errorCode = error instanceof McpToolError && error.code === 'SOURCE_SEARCH_BUSY' ? error.code
        : searchFailures.get(error?.code) ?? 'SOURCE_SEARCH_FAILED';
      entry.candidates = [];
    } finally {
      activeSearch = undefined;
      entry.expiresAt = now() + searchLifetimeMs;
    }
  }

  function startSearch({ query, format, language, page = 1 }) {
    if (closed || activeSearch) throw new McpToolError('SOURCE_SEARCH_BUSY', 409);
    const trimmed = query.trim();
    if (!trimmed) throw new McpToolError('INVALID_ARGUMENTS', 400);
    const filters = filtersFrom({ format, language });
    prune();
    const searchKey = JSON.stringify([trimmed, filters]);
    const site = getSite();
    let pageUrl;
    if (page > 1) {
      for (const previous of [...searches.values()].reverse()) {
        if (previous.site !== site || previous.searchKey !== searchKey || previous.status !== 'completed') continue;
        if (previous.page + 1 === page) pageUrl = previous.nextPageUrl;
        if (previous.page - 1 === page) pageUrl = previous.previousPageUrl;
        if (pageUrl) break;
      }
    }
    if (searches.size >= searchLimit) searches.delete(searches.keys().next().value);
    const id = randomUUID();
    const entry = { id, status: 'running', site, searchKey, page, candidates: [], expiresAt: Infinity, truncated: false };
    searches.set(id, entry);
    activeSearch = new AbortController();
    void search(entry, trimmed, filters, pageUrl, activeSearch.signal);
    return { search: { id, status: 'running', page } };
  }

  function getSearch({ searchId }) {
    prune();
    const entry = searches.get(searchId);
    if (!entry) throw new McpToolError('SOURCE_SEARCH_NOT_FOUND', 404);
    const { id, status, page, hasNext, truncated, errorCode } = entry;
    return { search: {
      id, status, page,
      ...(status === 'completed' && { hasNext, truncated, candidates: entry.candidates.map(candidate => ({
        candidateId: candidate.id, ...metadata(candidate.book), size: text(candidate.book.size, 40),
      })) }),
      ...(errorCode && { errorCode, error: mcpErrorMessages[errorCode] }),
    } };
  }

  async function enqueue({ candidateId }) {
    prune();
    const entry = [...searches.values()].find(search => search.candidates.some(candidate => candidate.id === candidateId));
    const candidate = entry?.candidates.find(candidate => candidate.id === candidateId);
    if (closed || !candidate) throw new McpToolError('SOURCE_CANDIDATE_EXPIRED', 409);
    const alreadyQueued = !!candidate.enqueue;
    candidate.enqueue ??= enqueueBook(validateBook(candidate.book, entry.site), entry.site).then(result => {
      const jobId = result?.jobIds?.[0];
      if (typeof jobId !== 'string' || !jobIdPattern.test(jobId)) throw new McpToolError('DOWNLOAD_QUEUE_UNAVAILABLE', 409);
      return { jobId, reused: result.added === 0 };
    }).catch(error => {
      if (error instanceof McpToolError) throw error;
      throw new McpToolError('DOWNLOAD_QUEUE_UNAVAILABLE', 409);
    }).finally(() => { candidate.enqueue = undefined; });
    const { jobId, reused } = await candidate.enqueue;
    return { ...await getJob({ jobId }), ...(alreadyQueued || reused ? { reused: true } : {}) };
  }

  function close() {
    closed = true;
    searches.clear();
    activeSearch?.abort();
  }

  return { listJobs, getJob, startSearch, getSearch, enqueue, close };
}
