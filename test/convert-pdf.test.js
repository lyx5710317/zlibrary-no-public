import assert from 'node:assert/strict';
import { copyFile, link, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { extractPdfNotePage, extractPdfPages, renderPdfPage } from '../src/convert-pdf.js';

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
    if (args.includes('--note-lines')) {
      if (JSON.stringify(args) !== JSON.stringify(['ocr', '--pages', String(selected[0]), '--note-lines'])) process.exit(2);
      const page = selected[0];
      const lines = page === 1 ? [] : ['前文', '① 日本語的註。'];
      const boxes = page === 1 ? [] : [[0.12345, 0.2, 0.9, 0.25], [0.11111, 0.8, 0.92222, 0.86667]];
      process.stdout.write(JSON.stringify({page,total:3,text:'',ocr:true,lines,boxes}) + '\n');
    } else if (args.includes('--include-note-geometry')) {
      const boxes = [[0.1, 0.2, 0.9, 0.25], [0.1, 0.8, 0.9, 0.9]];
      const frames = [
        {page:1,total:3,text:'Embedded text',ocr:false},
        {page:2,total:3,text:'正文①\n① 脚注。',ocr:true,lines:['正文①','① 脚注。'],boxes},
        {page:3,total:3,text:'Preserved OCR text',ocr:true,lines:['Preserved OCR text'],boxes:[[0.2,0.2,0.1,0.1]]},
      ];
      process.stdout.write(frames.map(frame => JSON.stringify(frame)).join('\n') + '\n');
    } else if (args.includes('--image-only')) {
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

test('whole PDF extraction attaches optional aligned OCR geometry without losing other text', async t => {
  const { executable, input } = await fakePdfWorker(t);
  const pages = await extractPdfPages({ executable, input, includeNoteGeometry: true, continueOnPageError: true });
  assert.deepEqual(pages.map(({ text, lines }) => [text, lines]), [
    ['Embedded text', undefined], ['正文①\n① 脚注。', ['正文①', '① 脚注。']], ['Preserved OCR text', undefined],
  ]);
  assert.deepEqual(pages[1].boxes, [[0.1, 0.2, 0.9, 0.25], [0.1, 0.8, 0.9, 0.9]]);
});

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
  // Measure cancellation latency from the abort, independently of process startup.
  const aborting = Promise.withResolvers();
  const extraction = extractPdfPages({ executable, input, signal: controller.signal, onPage() {
    aborting.resolve();
    controller.abort();
  } });
  try {
    await Promise.race([
      assert.rejects(extraction, { name: 'AbortError' }),
      aborting.promise.then(() => setTimeout(3000, undefined, { ref: false }))
        .then(() => assert.fail('the inherited pipe delayed cancellation')),
      setTimeout(20000, undefined, { ref: false }).then(() => assert.fail('worker did not reach cancellation')),
    ]);
  } finally {
    controller.abort();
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

test('PDF note extraction forces horizontal OCR for one physical page and preserves raw geometry', async t => {
  const { executable, input } = await fakePdfWorker(t);
  assert.deepEqual(await extractPdfNotePage({ executable, input, page: 2 }), {
    page: 2, total: 3, lines: ['前文', '① 日本語的註。'],
    boxes: [[0.12345, 0.2, 0.9, 0.25], [0.11111, 0.8, 0.92222, 0.86667]],
  });
  assert.deepEqual(await extractPdfNotePage({ executable, input, page: 1 }), { page: 1, total: 3, lines: [], boxes: [] });
  const [regular] = await extractPdfPages({ executable, input, pages: [2] });
  assert.ok(!Object.hasOwn(regular, 'boxes'));
  await assert.rejects(extractPdfNotePage({ executable, input, page: 0 }), /页码超出/u);
});

test('PDF note extraction rejects malformed boxes and reports unsupported workers', async t => {
  const { executable, input } = await fakePdfWorker(t);
  const options = { executable, input, page: 2 };
  await writeFile(input, "console.log(JSON.stringify({page:2,total:3,text:'',ocr:true,lines:['note'],boxes:[[0.1,0.2,2,0.4]]}));");
  await assert.rejects(extractPdfNotePage(options), /无法读取的页面结果/u);
  await writeFile(input, 'process.exitCode = 2;');
  await assert.rejects(extractPdfNotePage(options), /不支持脚注行定位，请更新桌面应用/u);
});

test('PDF rejects an oversized multibyte worker frame before persisting its page', async t => {
  const { executable, input } = await fakePdfWorker(t);
  await writeFile(input, "process.stdout.write(JSON.stringify({page:1,total:1,text:'界'.repeat(1500000),ocr:true}) + '\\n');");
  const saved = [];
  await assert.rejects(extractPdfPages({ executable, input, onPage: frame => saved.push(frame.page) }), /无法读取的页面结果/u);
  assert.deepEqual(saved, []);
});

test('PDF worker frames preserve Unicode split across pipe reads', async t => {
  const { executable, input } = await fakePdfWorker(t);
  await writeFile(input, `
    const frame = Buffer.from(JSON.stringify({page:1,total:1,text:'界𠀀',ocr:true}) + '\\n');
    const split = frame.indexOf(Buffer.from('𠀀')) + 1;
    process.stdout.write(frame.subarray(0, split), () => {
      setTimeout(() => process.stdout.write(frame.subarray(split)), 50);
    });
  `);
  const [page] = await extractPdfPages({ executable, input });
  assert.equal(page.text, '界𠀀');
});
