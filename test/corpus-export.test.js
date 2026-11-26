import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { writeBookExport } from '../src/book-export.js';
import { plannedCorpusFiles, writeCorpusExport } from '../src/corpus-export.js';

const digest = value => createHash('sha256').update(value).digest('hex');
const defaults = { excludeReview: false, deduplicate: true, validationPercent: 0 };

async function workspace(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'zlib-corpus-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const makeDirectory = name => mkdir(path.join(root, name)).then(() => path.join(root, name));
  async function book(name, text, options = {}) {
    const input = path.join(root, name + '.txt');
    await writeFile(input, text);
    return { input, sourceFormat: 'TXT', sourceDigest: digest(text), title: name, ...options };
  }
  return { root, book, makeDirectory };
}

async function rows(directory, name) {
  const content = (await readFile(path.join(directory, name), 'utf8')).trim();
  return content ? content.split('\n').map(line => JSON.parse(line)) : [];
}

async function report(directory) {
  return JSON.parse(await readFile(path.join(directory, 'manifest.json'), 'utf8'));
}

test('batch filters review-marked PDF text and preserves the original rows and locators of retained chunks', async t => {
  const { root, book, makeDirectory } = await workspace(t);
  const first = await book('同一本', 'Ａ   fullwidth word');
  const pdf = { sourceFormat: 'PDF', sourceDigest: digest('saved PDF'), title: '已处理的 PDF', pdfPages: [
    { page: 1, total: 4, text: 'A fullwidth word', ocr: false },
    { page: 2, total: 4, text: '需要人工复核。', ocr: true, lowConfidence: ['待确认'] },
    { page: 3, total: 4, text: '保留原页定位。', ocr: true },
    { page: 4, total: 4, text: '', ocr: false, warning: 'EMPTY' },
  ] };
  const directory = await makeDirectory('combined');
  const oneBook = await makeDirectory('single');
  await writeBookExport({ ...pdf, directory: oneBook, formats: ['jsonl'] });
  const progress = [];
  const options = { ...defaults, excludeReview: true };
  const sources = (async function* () { yield first; yield { ...first, title: '别名' }; yield pdf; })();
  const result = await writeCorpusExport({ sources, total: 3, directory, options, onProgress: value => progress.push(value) });
  assert.deepEqual(result, { files: plannedCorpusFiles(options), stats: {
    sources: 3, records: 2, filtered: 1, duplicates: 2, trainRecords: 0, validationRecords: 0,
  } });
  assert.deepEqual(progress.map(({ completed, total }) => [completed, total]), [[0, 3], [1, 3], [2, 3], [3, 3]]);
  assert.deepEqual((await readdir(directory)).sort(), ['corpus.jsonl', 'manifest.json']);
  const actual = await rows(directory, 'corpus.jsonl');
  assert.equal(actual[0].text, 'Ａ   fullwidth word');
  assert.deepEqual(actual[0].source.locators, [{ line_start: 1, line_end: 1 }]);
  assert.deepEqual(actual[1], (await rows(oneBook, 'corpus.jsonl'))[2]);
  assert.deepEqual(actual[1].source.locators, [{ page: 3, block: 1 }]);
  const manifest = await report(directory);
  assert.equal(manifest.schema_version, 1);
  assert.deepEqual(manifest.stats, result.stats);
  assert.deepEqual(manifest.files, result.files);
  assert.equal(manifest.works.flatMap(work => work.documents).length, 2);
  assert.ok(!JSON.stringify(manifest).includes(root));
});

test('a stable split groups work relationships and normalized title metadata across editions', async t => {
  const { book, makeDirectory } = await workspace(t);
  const original = await book('原版', 'Original edition contents.', { title: '第一种题名', author: 'Same Author', workKey: 'root-id' });
  const second = await book('衍生版', 'Derived edition contents.', { title: 'Ａ book', author: 'Same   Author', workKey: 'root-id' });
  const third = await book('另一来源', 'Third edition contents.', { title: 'a   BOOK', author: 'same author' });
  const different = await book('另一作品', 'Unrelated book contents.', { title: '另一作品', author: 'Different Author' });
  const sources = [original, second, third, different];
  const options = { ...defaults, validationPercent: 20 };
  const first = await makeDirectory('first');
  const reversed = await makeDirectory('reversed');
  const result = await writeCorpusExport({ sources, directory: first, options });
  await writeCorpusExport({ sources: [...sources].reverse(), directory: reversed, options });
  assert.equal(result.stats.records, 4);
  assert.ok(result.stats.trainRecords && result.stats.validationRecords);
  const assignments = manifest => Object.fromEntries(manifest.works.flatMap(work =>
    work.documents.map(document => [document.document_id, { work: work.work_id, split: work.split }])));
  const expected = assignments(await report(first));
  assert.deepEqual(assignments(await report(reversed)), expected);
  const key = `sha256:${original.sourceDigest}`;
  assert.deepEqual(expected[`sha256:${second.sourceDigest}`], expected[key]);
  assert.deepEqual(expected[`sha256:${third.sourceDigest}`], expected[key]);
  assert.notEqual(expected[`sha256:${different.sourceDigest}`].split, expected[key].split);
  for (const split of ['train', 'validation']) {
    const records = await rows(first, `${split}.jsonl`);
    assert.ok(records.every(record => expected[record.document_id].split === split));
  }
});

test('work splitting follows filters and always keeps exact versions unique even with text deduplication disabled', async t => {
  const { book, makeDirectory } = await workspace(t);
  const original = await book('作品甲', 'Same   content.');
  const another = await book('作品乙', 'Same content.');
  const split = await makeDirectory('split');
  const result = await writeCorpusExport({ sources: [original, another], directory: split,
    options: { ...defaults, validationPercent: 30 } });
  assert.equal(result.stats.trainRecords, 1);
  assert.equal(result.stats.validationRecords, 0);
  assert.equal(result.stats.duplicates, 1);
  assert.equal(await readFile(path.join(split, 'validation.jsonl'), 'utf8'), '');
  assert.deepEqual((await report(split)).works.map(work => work.split).sort(), ['excluded', 'train']);

  const noDedup = await makeDirectory('no-text-dedup');
  const unique = await writeCorpusExport({ sources: [original, original, another], directory: noDedup,
    options: { ...defaults, deduplicate: false } });
  assert.equal(unique.stats.records, 2);
  assert.equal(unique.stats.duplicates, 1);
  const records = await rows(noDedup, 'corpus.jsonl');
  assert.equal(new Set(records.map(record => record.chunk_id)).size, records.length);
});

test('cancellation stops further source loading and removes temporary corpus fragments', async t => {
  const { book, makeDirectory } = await workspace(t);
  const first = await book('第一本', 'Text for a cancellable export.');
  const directory = await makeDirectory('aborted');
  const controller = new AbortController();
  let requested = 0;
  const sources = (async function* () { requested++; yield first; requested++; yield first; })();
  await assert.rejects(writeCorpusExport({ sources, total: 2, directory, options: defaults, signal: controller.signal,
    onProgress: ({ completed }) => { if (completed === 1) controller.abort(); } }), { name: 'AbortError' });
  assert.equal(requested, 1);
  assert.deepEqual(await readdir(directory), []);
});
