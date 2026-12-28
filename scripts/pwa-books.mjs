import { createHash } from 'node:crypto';
import path from 'node:path';
import { validateBook } from '../src/utils.js';
import { mimeTypes } from '../src/opds-catalog.js';
import { readEpubForExport } from '../src/read-epub-export.js';

const maxBytes = 64 * 1024 * 1024;
const plain = (value, limit) => typeof value === 'string'
  ? value.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, ' ').trim().slice(0, limit) : '';
const supported = format => Object.hasOwn(mimeTypes, format);
const fail = (status, error) => [status, { error }];
const ok = data => [200, data];

// Keep result URLs on the computer. An index is valid only for this pairing's single search.
export function captureResults(data, session) {
  if (data?.source !== 'website' || data.page !== 1 || !Array.isArray(data.books)) return null;
  const books = [];
  const records = [];
  for (const item of data.books.slice(0, 8)) {
    const title = plain(item?.title, 200);
    if (!title) continue;
    books.push({ title, author: plain(item.author, 120), format: plain(item.format, 12),
      year: plain(item.year, 12), language: plain(item.language, 28) });
    let book;
    try {
      const url = new URL(item.url);
      if (url.protocol === 'https:' && !url.port) book = validateBook(item, url.origin);
    } catch { /* A malformed record can be displayed, but cannot identify a transfer. */ }
    records.push(book);
  }
  if (data.books.length && !books.length) return null;
  if (session.allowBook) session.records = records;
  return { books, pageCount: data.books.length, incomplete: data.incomplete === true };
}

async function local(target, route, signal, body) {
  const response = await fetch('http://127.0.0.1:' + target.port + route, {
    signal, redirect: 'error',
    ...(body && { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Local-Client': '1' },
      body: JSON.stringify(body) }),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error('Desktop request failed');
  }
  return response;
}

// Installed desktop versions return only counters from queue/add. Resolve a single
// matching job locally and bind all subsequent requests to its id and exact book URL.
async function matching(target, book, signal) {
  const state = await (await local(target, '/api/state', signal)).json();
  if (state.settings.site !== new URL(book.url).origin || !Array.isArray(state.queue.jobs)) throw new Error('Site changed');
  const { jobs, paused, manualPause, autoPause, recovery } = state.queue;
  return {
    held: paused && Boolean(manualPause || autoPause || recovery || jobs.some(job => job.status === 'queued')),
    matches: jobs.filter(job => job.book?.url === book.url && job.book.format === book.format),
    paused: Boolean(paused),
  };
}

function selectedJob(ticket, matches) {
  const possible = matches.filter(job => {
    if (ticket.id) return job.id === ticket.id && job.createdAt === ticket.createdAt;
    if (ticket.added) return !ticket.prior.has(job.id) || ['cancelled', 'failed'].includes(ticket.prior.get(job.id));
    return ticket.prior.has(job.id) && ['completed', 'running', 'queued'].includes(job.status);
  });
  if (possible.length !== 1) return;
  const job = possible[0];
  if (!/^[a-f0-9-]{36}$/i.test(job.id) || job.foreignDownloadRoot || job.linkedFile) return;
  ticket.id = job.id;
  ticket.createdAt = job.createdAt;
  return job;
}

function transferInfo(job, paused, ticket) {
  if (!['completed', 'failed', 'cancelled', 'queued', 'running'].includes(job.status)) return null;
  const percent = job.progress?.percent;
  const ready = job.status === 'completed';
  const bytes = ready && Number.isSafeInteger(job.bytes) ? job.bytes : 0;
  const format = path.extname(job.filename || '').slice(1).toUpperCase();
  if (ready) {
    if (format !== ticket.book.format || bytes <= 0 || (ticket.filename && (ticket.filename !== job.filename ||
        ticket.bytes !== bytes || ticket.finishedAt !== job.finishedAt))) return null;
    Object.assign(ticket, { filename: job.filename, bytes, finishedAt: job.finishedAt });
  }
  return { status: job.status === 'queued' && paused ? 'paused' : job.status,
    percent: Number.isFinite(percent) ? Math.max(0, Math.min(100, Math.floor(percent))) : null,
    ...(ready && { bytes, format, tooLarge: bytes > maxBytes }) };
}

async function fileBytes(target, job, info, signal) {
  const response = await local(target, '/api/files/' + encodeURIComponent(job.id), signal);
  if (response.headers.get('content-encoding') || Number(response.headers.get('content-length')) !== info.bytes) {
    await response.body?.cancel();
    throw new Error('File changed');
  }
  const buffer = Buffer.from(await response.arrayBuffer());
  if (buffer.length !== info.bytes) throw new Error('Incomplete file');
  return buffer;
}

async function textChapters(buffer, title, signal) {
  if (buffer.length > 16 * 1024 * 1024) throw new Error('Open in external reader');
  const { sections } = await readEpubForExport(buffer, { title, includeAssets: false, signal });
  let length = 0;
  return sections.map(section => {
    const text = section.blocks.map(block => block.text).filter(Boolean).join('\n\n');
    length += text.length;
    if (length > 4_000_000) throw new Error('Open in external reader');
    return { title: plain(section.title, 180), text };
  });
}

export const bookRoutes = new Set(['/details', '/download', '/progress', '/receive', '/read']);

export async function bookAction(route, session, input, signal, act) {
  if (!session.allowBook || !session.records) return fail(403, 'no-book');
  const { target } = session;
  if (route === '/details' || route === '/download') {
    const index = input?.index;
    if (!Number.isInteger(index) || index < 0 || Object.keys(input).length !== 1 ||
        !session.records[index]) return fail(400, 'bad-selection');
    const book = session.records[index];
    if (route === '/details' && session.details.has(index)) return ok(session.details.get(index));
    if (session.ticket) return fail(403, 'already-submitted');
    if (route === '/download' && (!session.details.has(index) || !supported(book.format))) return fail(403, 'bad-selection');
    const login = await act(target, 'read');
    if (login !== 'logged-in') {
      const status = ['login-required', 'denied', 'rate-limited', 'verification', 'unreachable'].includes(login) ? login : 'unconfirmed';
      return [409, { error: 'check-login', status }];
    }
    signal.throwIfAborted();
    if (route === '/details') {
      const { details } = await (await local(target, '/api/search/book-details', signal, { url: book.url })).json();
      const result = {
        size: plain(book.size, 40), publisher: plain(details.publisher, 150), isbn: plain(details.isbn, 60),
        description: plain(details.description, 1400), supported: supported(book.format),
      };
      session.details.set(index, result);
      return ok(result);
    }
    const before = await matching(target, book, signal);
    if (before.held) return fail(409, 'queue-held');
    signal.throwIfAborted();
    // A timeout after dispatch is ambiguous: never submit a second job on this grant.
    const ticket = session.ticket = {
      book, index, prior: new Map(before.matches.map(job => [job.id, job.status])),
    };
    const result = await (await local(target, '/api/queue/add', signal, { books: [book] })).json();
    if (![0, 1].includes(result.added) || result.added + result.skipped !== 1) return fail(409, 'check-queue');
    ticket.added = result.added === 1;
  }
  const { ticket } = session;
  if (!ticket || typeof ticket.added !== 'boolean') return fail(409, 'check-queue');
  const { matches, paused } = await matching(target, ticket.book, signal);
  const job = selectedJob(ticket, matches);
  const info = job && transferInfo(job, paused, ticket);
  if (!info) return fail(409, 'check-queue');
  if (route === '/download' || route === '/progress') return ok(info);
  if (info.status !== 'completed' || info.tooLarge) return fail(409, 'not-ready');
  if (route === '/read' && (!ticket.digest || info.format !== 'EPUB')) return fail(409, 'not-ready');
  const buffer = await fileBytes(target, job, info, signal);
  const digest = createHash('sha256').update(buffer).digest('hex');
  if (ticket.digest && digest !== ticket.digest) return fail(409, 'check-queue');
  if (route === '/read') return ok({ chapters: await textChapters(buffer, ticket.book.title, signal) });
  ticket.digest = digest;
  return [200, buffer, mimeTypes[info.format]];
}
