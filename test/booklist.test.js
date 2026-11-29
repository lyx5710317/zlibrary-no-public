import test from 'node:test';
import assert from 'node:assert/strict';
import { validateBooklistUrl, summarizeBatches, summarizeJobs } from '../src/booklist.js';

test('booklist import accepts only same-site booklists and strips search filters', () => {
  const base = 'https://zh.z-library.sk';
  assert.equal(validateBooklistUrl(`${base}/booklist/3803973/ddd1f7/ai8.html?search=foo#top`, base), `${base}/booklist/3803973/ddd1f7/ai8.html`);
  for (const value of ['https://other.example/booklist/1/x/test', `${base}/s/books`, `${base}/book/1/hash`]) assert.throws(() => validateBooklistUrl(value, base));
});
test('processed progress counts failures separately from successful downloads', () => {
  const summary = summarizeJobs([{ status: 'completed' }, { status: 'failed' }, { status: 'running' }, { status: 'queued' }]);
  assert.equal(summary.percent, 50); assert.equal(summary.completed, 1); assert.equal(summary.failed, 1); assert.equal(summary.finished, 2);
});

test('batch summaries count each attached download and preserve mixed source states', () => {
  const batches = summarizeBatches([
    { status: 'running', sources: [{ id: 'mixed', title: 'Original', state: 'cancelled' }, { id: 'cancelled', state: 'cancelled' }] },
    { status: 'completed', sources: [{ id: 'mixed', title: 'Later', state: 'paused' }, { id: 'paused', state: 'paused' }] },
    { status: 'queued', sources: [{ id: 'mixed' }] },
    { status: 'failed', sources: [{ id: 'paused', state: 'cancelled' }] },
  ]);
  assert.deepEqual(batches.map(({ id, title, state, total, finished, percent }) => ({ id, title, state, total, finished, percent })), [
    { id: 'mixed', title: 'Original', state: 'active', total: 3, finished: 1, percent: 33 },
    { id: 'cancelled', title: undefined, state: 'cancelled', total: 1, finished: 0, percent: 0 },
    { id: 'paused', title: undefined, state: 'paused', total: 2, finished: 2, percent: 100 },
  ]);
});
