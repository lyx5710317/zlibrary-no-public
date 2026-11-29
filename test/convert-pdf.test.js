import assert from 'node:assert/strict';
import { copyFile, link, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { extractPdfPages, renderPdfPage } from '../src/convert-pdf.js';

async function fakePdfWorker(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'zlib-pdf-pages-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 160 }));
  const executable = path.join(root, path.basename(process.execPath));
  await link(process.execPath, executable).catch(() => copyFile(process.execPath, executable));
  const models = path.join(root, '_internal', 'rapidocr', 'models');
  await mkdir(models, { recursive: true });
  await Promise.all(['PP-OCRv6_det_small.onnx', 'PP-OCRv6_rec_small.onnx', 'ch_ppocr_mobile_v2.0_cls_mobile.onnx']
    .map(model => writeFile(path.join(models, model), 'fixture')));
  const input = path.join(root, 'worker-fixture.cjs');
  const previewDirectory = path.join(root, 'images');
  await mkdir(previewDirectory);
  await writeFile(input, String.raw`
    const { writeFileSync } = require('node:fs');
    const path = require('node:path');
    const args = process.argv.slice(2);
    const selected = args.includes('--pages') ? args[args.indexOf('--pages') + 1].split(',').map(Number) : [1, 2, 3];
    if (args.includes('--image-only')) {
      writeFileSync(path.join(args[args.indexOf('--preview-dir') + 1], 'page-' + selected[0] + '.jpg'), 'fixture image');
      process.stdout.write(JSON.stringify({page:selected[0],total:3,text:'',ocr:false,image:true}) + '\n');
    } else if (!args.includes('--continue-on-page-error') && selected.includes(3)) {
      process.stdout.write('{"error":"PAGE_READ"}\n');
      process.exitCode = 1;
    } else {
      const frames = selected.map(page => ({page,total:3,text:'',ocr:true,warning:page === 3 ? 'PAGE_READ' : 'EMPTY'}));
      process.stdout.write(frames.map(frame => JSON.stringify(frame)).join('\n') + '\n');
    }
  `);
  return { executable, input, previewDirectory, root };
}

test('PDF checkpoints await each physical page and retain blank and failed selected pages', async t => {
  const { executable, input } = await fakePdfWorker(t);
  const options = { executable, input, pages: [2, 3], continueOnPageError: true };
  const events = [];
  const result = await extractPdfPages({ ...options,
    async onPage(page) {
      events.push(`save:${page.page}`);
      await setTimeout(15);
      events.push(`saved:${page.page}`);
    },
    onProgress: ({ page, total }) => events.push(`progress:${page}/${total}`),
  });
  assert.deepEqual(result.map(({ page, total, text, warning }) => [page, total, text, warning]),
    [[2, 3, '', 'EMPTY'], [3, 3, '', 'PAGE_READ']]);
  assert.deepEqual(events, ['save:2', 'saved:2', 'progress:1/2', 'save:3', 'saved:3', 'progress:2/2']);
  await assert.rejects(extractPdfPages({ executable, input }), /有页面无法读取/);

  const controller = new AbortController();
  const aborted = [];
  await assert.rejects(extractPdfPages({ ...options, signal: controller.signal, onPage(page) {
    aborted.push(page.page);
    controller.abort();
  } }), { name: 'AbortError' });
  assert.deepEqual(aborted, [2]);
});

test('PDF cancellation closes a worker pipe even when a descendant inherited it', async t => {
  const { executable, input, root } = await fakePdfWorker(t);
  const pidFile = path.join(root, 'descendant.pid');
  await writeFile(input, `
    const { spawn } = require('node:child_process');
    const { writeFileSync } = require('node:fs');
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], { stdio: ['ignore', process.stdout, 'ignore'], windowsHide: true });
    writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
    child.unref();
    process.stdout.write(JSON.stringify({page:1,total:1,text:'text',ocr:false}) + '\\n');
    setTimeout(() => {}, 5000);
  `);
  const controller = new AbortController();
  const extraction = extractPdfPages({ executable, input, signal: controller.signal, onPage: () => controller.abort() });
  try {
    await Promise.race([
      assert.rejects(extraction, { name: 'AbortError' }),
      setTimeout(3000, undefined, { ref: false }).then(() => assert.fail('the inherited pipe delayed cancellation')),
    ]);
  } finally {
    const pid = Number(await readFile(pidFile, 'utf8').catch(() => ''));
    if (pid) {
      try { process.kill(pid); } catch (error) { if (error.code !== 'ESRCH') throw error; }
    }
  }
});

test('PDF image-only rendering runs separately without recognizing text', async t => {
  const { executable, input, previewDirectory } = await fakePdfWorker(t);
  assert.equal(await renderPdfPage({ executable, input, page: 2, previewDirectory }), true);
  assert.equal(await readFile(path.join(previewDirectory, 'page-2.jpg'), 'utf8'), 'fixture image');
  await assert.rejects(renderPdfPage({ executable, input, page: 0, previewDirectory }), /页码超出/);
});

test('PDF rejects an oversized multibyte worker frame before persisting its page', async t => {
  const { executable, input } = await fakePdfWorker(t);
  await writeFile(input, "process.stdout.write(JSON.stringify({page:1,total:1,text:'界'.repeat(1500000),ocr:true}) + '\\n');");
  const saved = [];
  await assert.rejects(extractPdfPages({ executable, input, onPage: frame => saved.push(frame.page) }), /无法读取的页面结果/u);
  assert.deepEqual(saved, []);
});
