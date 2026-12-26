import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { mkdtemp, mkdir, realpath, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createKORecords, koMarkdown, parseKOReader, sidecar } from '../src/koreader.js';
import { registerKOReader, sendBook } from '../desktop/koreader.js';

const lua = String.raw`-- we can read Lua syntax here!
return {
 ["annotations"] = {
   [1] = { ["page"] = "/body/1", ["pageno"]= 34, ["drawer"]="lighten", ["text"]="第一行\n第二行", ["note"]="摘录", ["chapter"]="卷一" },
   [2] = { ["page"] = 52, ["text"]="书签", },
 },
 ["percent_finished"] = 0.378,
}`;

test('literal KOReader metadata, including bookmarks, cannot call Lua', () => {
  const data = parseKOReader(lua);
  assert.equal(data.progress, 38);
  assert.equal(data.notes[0].page, '34');
  assert.equal(data.notes[0].text, '第一行\n第二行');
  assert.equal(data.notes[1].kind, '书签');
  assert.throws(() => parseKOReader('return {percent_finished = os.time()}'));
  assert.throws(() => parseKOReader(lua + '; os.exit()'));
  assert.throws(() => parseKOReader('return ' + '{'.repeat(65) + '}'.repeat(65)));
  assert.throws(() => parseKOReader('x'.repeat(4194305)));
});

test('Markdown keeps page references and treats markup in notes as plain text', () => {
  const { notes } = parseKOReader(lua);
  notes[0].note = '作者笔记\n# 标题\n![正文](url)<img>';
  const md = koMarkdown({ title: '随笔', author: '甲' }, { progress: [0, 38], notes });
  assert.ok(md.startsWith('# 随笔\n\n作者 · 甲\n\n阅读进度 · 0% / 38%'));
  assert.ok(md.includes('## 划线 · 卷一 · 页 34\n\n> 第一行\n> 第二行'));
  assert.ok(md.includes('## 书签 · 页 52'));
  assert.ok(md.includes('笔记 · 作者笔记\n\\# 标题'));
  assert.doesNotMatch(md, /!\[|<img>/);
});

test('JSON multi-book matching requires a unique filename', () => {
  const item = { file: '/Books/随笔.epub', entries: [{ page: 2, note: '笔记', text: '原文' }] };
  const json = documents => JSON.stringify({ documents });
  assert.equal(parseKOReader(json([item]), '随笔.epub').notes[0].note, '笔记');
  assert.throws(() => parseKOReader(json([item]), '随笔.pdf'));
  assert.throws(() => parseKOReader(json([item, item]), '随笔.epub'));
  const composed = { ...item, file: 'Café.epub' };
  const decomposed = { ...item, file: 'Cafe\u0301.epub' };
  assert.equal(parseKOReader(json([composed]), decomposed.file).notes.length, 1);
  assert.throws(() => parseKOReader(json([composed, decomposed]), composed.file));
});

test('unchanged sends skip, conflicting files survive, sidecars merge by digest across restart', async t => {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'ko-test-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const folder = path.join(dir, 'KOReader');
  const file = path.join(dir, '同名.txt');
  await mkdir(folder);
  await writeFile(file, 'book');
  const source = { file, filename: path.basename(file), bytes: 4 };
  await writeFile(path.join(folder, '同名.txt'), 'old!');
  const sent = await sendBook(source, folder);
  assert.equal(sent.filename, '同名 (2).txt');
  assert.equal((await sendBook(source, folder)).skipped, true);
  assert.equal(await readFile(path.join(folder, '同名.txt'), 'utf8'), 'old!');
  assert.equal((await readdir(folder)).length, 2);
  const sdr = path.join(folder, '同名 (2).sdr');
  await mkdir(sdr);
  await writeFile(path.join(sdr, 'metadata.txt.lua'), lua);
  const record = await sidecar(path.join(folder, sent.filename));
  const sha = 'a'.repeat(64);
  const db = createKORecords(dir);
  await Promise.all([db.merge(sha, record), db.merge(sha, record), db.merge(sha, { progress: 0, notes: [] })]);
  assert.deepEqual(await createKORecords(dir).load(sha), { notes: record.notes, progress: [38, 0] });
  assert.deepEqual((await db.load('b'.repeat(64))).notes, []);
  const copy = path.join(folder, sent.filename);
  assert.equal((await db.refresh(sent.digest, source)).linked, false);
  await db.rememberSource(sent.digest, copy);
  const restarted = createKORecords(dir);
  const initial = await restarted.refresh(sent.digest, source);
  assert.deepEqual(initial.data, { notes: record.notes, progress: [38] });
  await writeFile(path.join(sdr, 'metadata.txt.lua'), lua.replace('0.378', '0.51').replace('第一行', '新划线'));
  const next = await restarted.refresh(sent.digest, source);
  assert.equal(next.data.notes.length, 3);
  assert.deepEqual(next.data.progress, [38, 51]);
  assert.deepEqual((await restarted.refresh(sent.digest, source)).data, next.data);
  await writeFile(copy, 'fake');
  await writeFile(path.join(sdr, 'metadata.txt.lua'), lua.replace('第一行', '另一版本的笔记'));
  const failed = await restarted.refresh(sent.digest, source);
  assert.ok(failed.failed);
  assert.deepEqual(failed.data, next.data);
});

test('sending a new edition leaves orphaned KOReader history untouched', async t => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'ko-orphan-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const folder = path.join(root, 'reader');
  const old = path.join(folder, '旧书.sdr');
  await mkdir(old, { recursive: true });
  await writeFile(path.join(old, 'metadata.txt.lua'), lua);
  const file = path.join(root, '旧书.txt');
  await writeFile(file, 'new');
  const book = { file, filename: '旧书.txt', bytes: 3 };
  assert.equal((await sendBook(book, folder)).filename, '旧书 (2).txt');
  assert.equal((await sendBook(book, folder)).skipped, true);
  assert.equal(await readFile(path.join(old, 'metadata.txt.lua'), 'utf8'), lua);
});

test('KOReader remains busy until the asynchronous exchange has actually settled', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'ko-reader-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'book.txt');
  await writeFile(file, 'hello');
  const entered = Promise.withResolvers(), completed = Promise.withResolvers();
  const service = {
    resolveLibraryFile: async () => ({ file, bytes: 5 }),
    koExchange() { entered.resolve(); return completed.promise; },
  };
  let invoke;
  const pending = registerKOReader({ ipcMain: { handle: (_, cb) => { invoke = cb; } },
    current: () => service, valid: () => true });
  const first = invoke({}, 'exchange', 'one', {});
  await entered.promise;
  assert.ok(pending());
  await assert.rejects(invoke({}, 'exchange', 'two', {}), /正在处理/);
  completed.resolve('done');
  assert.equal(await first, 'done');
  assert.equal(pending(), undefined);
});
