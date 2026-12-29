import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { _electron as electron } from 'playwright-core';
import { readEpubForExport } from '../src/read-epub-export.js';
import { convertKindleToEpub } from '../src/convert-kindle.js';
import { readFb2Publication } from '../src/convert-fb2.js';
import { bookFormats } from '../src/conversion-routes.js';

const source = process.argv[2] === '--source';
const executablePath = source ? undefined : path.resolve(process.argv[2]);
const mac = process.platform === 'darwin';
const resources = source ? path.resolve('.local/kindle-runtime/dist') : mac
  ? path.resolve(executablePath, '../../Resources') : path.join(path.dirname(executablePath), 'resources');
const workerPath = path.join(resources, 'kindle-runtime', mac ? 'mobitool' : 'mobitool.exe');
const pdfWorker = path.join(source ? path.resolve('.local/pdf-runtime/dist') : resources, 'pdf-ocr', mac ? 'pdf-ocr' : 'pdf-ocr.exe');
const profile = await mkdtemp(path.join(await realpath(tmpdir()), 'zlib-matrix-'));
const root = path.join(profile, 'live');
const original = 'Chapter One\n\nOrchard lantern 427. Hello world. 你好世界。\n\nAnother line.\n';
const first = { id: randomUUID(), file: path.join(root, '示例 1.txt'), filename: '示例 1.txt', title: '清晨与果园', format: 'TXT',
  author: 'ZlibraryNo', year: '', language: '', completedAt: '', jobs: [], editions: [] };
const inputs = { TXT: first.id };
let app;
try {
  await mkdir(root);
  await writeFile(first.file, original);
  const index = path.join(root, 'local-library.json');
  await writeFile(index, JSON.stringify({ version: 1, entries: [first] }));
  const launch = () => electron.launch({ executablePath, args: [...(source ? [process.cwd()] : []),
    '--user-data-dir=' + profile, '--disable-background-networking', '--proxy-server=http://127.0.0.1:1'] });
  app = await launch();
  const page = await app.firstWindow();
  await page.waitForURL('http://127.0.0.1:*/**');
  const api = new URL('/api/conversions', page.url()).href;
  const snapshot = async () => (await page.request.get(api)).json();
  const { targets } = await snapshot();
  for (const from of bookFormats) for (const to of bookFormats) if (from !== to) assert.ok(targets[from]?.includes(to), from + ' → ' + to);
  const done = new Set();
  async function run(from, to) {
    const key = from + ' → ' + to;
    if (done.has(key)) return;
    const response = await page.request.post(api + '/start', { headers: { 'x-local-client': '1' },
      data: { requestId: randomUUID(), libraryId: inputs[from], format: to } });
    const reply = await response.json();
    assert.ok(response.ok(), key + ' ' + reply.error);
    let job = reply.job;
    const limit = Date.now() + 120000;
    while (['queued', 'running'].includes(job.status) && Date.now() < limit) {
      await pause(160);
      job = (await snapshot()).jobs.find(item => item.id === job.id);
    }
    assert.equal(job.status, 'completed', key + ' ' + job.error);
    const { entries } = JSON.parse(await readFile(index, 'utf8'));
    const output = entries.find(entry => entry.id === job.resultLibraryId);
    assert.equal(output?.format, to, key);
    assert.equal(entries.length, done.size + 2, key);
    const files = await readdir(path.dirname(output.file));
    assert.deepEqual(files, [path.basename(output.file)], key);
    let input = output.file;
    if (to === 'MOBI' || to === 'AZW3') {
      input = path.join(profile, job.id + '.epub');
      await convertKindleToEpub({ input: output.file, output: input, workerPath, signal: new AbortController().signal });
    }
    if (to === 'PDF') {
      const { stdout } = await promisify(execFile)(pdfWorker, [input, 'auto'], { windowsHide: true, timeout: 60000 });
      const pages = stdout.trim().split(/\r?\n/).map(line => JSON.parse(line));
      assert.match(pages.map(page => page.text).join(' '), /Orchard/i, key);
    } else if (to === 'FB2') {
      await readFb2Publication(input);
      assert.match(await readFile(input, 'utf8'), /Orchard/i);
    } else if (to === 'TXT') assert.match(await readFile(input, 'utf8'), /Orchard/i);
    else assert.match(JSON.stringify((await readEpubForExport(input)).sections), /Orchard/i, key);
    inputs[to] ??= output.id;
    done.add(key);
    console.log('PASS', key);
  }
  await run('TXT', 'EPUB');
  for (const format of bookFormats) if (format !== 'EPUB') await run('EPUB', format);
  for (const from of bookFormats) for (const to of bookFormats) if (from !== to) await run(from, to);
  assert.equal(done.size, 30);
  const other = path.join(profile, '成品副本.epub');
  await app.evaluate(({ dialog }, filePath) => {
    dialog.showSaveDialog = async () => ({ canceled: false, filePath });
  }, other);
  const save = () => page.evaluate(id => window.desktopLibrary.saveConversionCopy(id), inputs.EPUB);
  assert.equal(await save(), true);
  assert.match(JSON.stringify((await readEpubForExport(other)).sections), /Orchard/i);
  await assert.rejects(save(), /EEXIST|already exists/i);
  await app.close();
  app = await launch();
  const restored = await app.firstWindow();
  await restored.waitForURL('http://127.0.0.1:*/**');
  const response = await restored.request.get(new URL('/api/conversions', restored.url()).href);
  assert.ok(response.ok());
  const { jobs } = await response.json();
  assert.equal(jobs.filter(job => job.status === 'completed' && job.resultLibraryId).length, 30);
  console.log('PASS: saved a separate copy, refused overwrite, restored all 30 tasks');
  assert.equal(await readFile(first.file, 'utf8'), original);
} finally {
  await app?.close();
  await rm(profile, { recursive: true, force: true, maxRetries: 4 });
}
