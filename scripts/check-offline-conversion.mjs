import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { _electron as electron } from 'playwright-core';

const fromSource = process.argv[2] === '--source';
const executablePath = !fromSource && process.argv[2] ? path.resolve(process.argv[2]) : undefined;
assert.ok(fromSource || executablePath, 'Supply --source or the packaged Windows executable.');
const userData = await mkdtemp(path.join(await realpath(tmpdir()), 'zlib-offline-测试 '));
const dataDir = path.join(userData, 'live');
const externalDir = path.join(userData, '未入库文件');
const original = '離線轉換\n\n日本語の本。\n';
const externalText = '書庫の外にある本。\n\n檔案轉換測試。\n';

function pdfStream(options, payload) {
  return Buffer.concat([
    Buffer.from(`<< ${options} /Length ${Buffer.byteLength(payload)} >>\nstream\n`),
    Buffer.from(payload), Buffer.from('\nendstream'),
  ]);
}

function examplePdf(jpeg, { includeTextPage = true, includeBatchPages = false } = {}) {
  const pages = includeBatchPages ? '/Count 4 /Kids [3 0 R 4 0 R 9 0 R 10 0 R]'
    : includeTextPage ? '/Count 2 /Kids [3 0 R 4 0 R]' : '/Count 1 /Kids [4 0 R]';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages ${pages} >>`,
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 300] /Resources << /Font << /F1 5 0 R >> >> /Contents 6 0 R >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 300] /Resources << /XObject << /Scan 7 0 R >> >> /Contents 8 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    pdfStream('', 'BT /F1 24 Tf 40 220 Td (Text layer in the original PDF) Tj ET'),
    pdfStream('/Type /XObject /Subtype /Image /Width 1200 /Height 600 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode', jpeg),
    pdfStream('', 'q 600 0 0 300 0 0 cm /Scan Do Q'),
  ];
  if (includeBatchPages) objects.push(
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 300] >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 300] /Resources << /Font << /F1 5 0 R >> >> /Contents 6 0 R >>',
  );
  const chunks = [Buffer.from('%PDF-1.4\n')];
  let offset = chunks[0].length;
  const offsets = ['0000000000 65535 f \n'];
  for (const [index, object] of objects.entries()) {
    const encoded = Buffer.concat([Buffer.from(`${index + 1} 0 obj\n`), Buffer.from(object), Buffer.from('\nendobj\n')]);
    offsets.push(String(offset).padStart(10, '0') + ' 00000 n \n');
    chunks.push(encoded);
    offset += encoded.length;
  }
  chunks.push(Buffer.from(`xref\n0 ${offsets.length}\n${offsets.join('')}trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${offset}\n%%EOF\n`));
  return Buffer.concat(chunks);
}

function book(filename, format) {
  return { id: randomUUID(), file: path.join(dataDir, filename), title: path.parse(filename).name,
    filename, format, author: '', year: '', language: '', completedAt: '', jobs: [], editions: [] };
}

const txt = book('離線 TXT.txt', 'TXT');
const pdf = book('扫描 测试.pdf', 'PDF');
const broken = book('无法打开的扫描.pdf', 'PDF');
let application;

try {
  await mkdir(dataDir);
  await mkdir(externalDir);
  await writeFile(txt.file, original);
  await writeFile(broken.file, '%PDF-1.4\nInvalid fixture');
  await writeFile(path.join(dataDir, 'local-library.json'), JSON.stringify({ version: 1, entries: [txt, pdf, broken] }));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(?:path|python.*|conda.*|.*_proxy|zlib_pdf_build_python)$/i.test(key)));
  const deadProxy = 'http://127.0.0.1:1';
  Object.assign(env, {
    PATH: process.platform === 'darwin' ? '/usr/bin:/bin' : [path.join(process.env.SystemRoot, 'System32'), process.env.SystemRoot].join(path.delimiter),
    HTTP_PROXY: deadProxy, HTTPS_PROXY: deadProxy, ALL_PROXY: deadProxy, NO_PROXY: '127.0.0.1,localhost',
  });
  async function launchOffline() {
    application = await electron.launch({ executablePath, env, args: [
      ...(fromSource ? [process.cwd()] : []),
      `--user-data-dir=${userData}`, '--disable-background-networking', `--proxy-server=${deadProxy}`,
    ] });
    const window = await application.firstWindow();
    await application.evaluate(({ session }) => {
      session.defaultSession.webRequest.onBeforeRequest((request, complete) => {
        const url = new URL(request.url);
        complete({ cancel: (url.protocol === 'http:' || url.protocol === 'https:') && url.hostname !== '127.0.0.1' });
      });
    });
    return window;
  }

  let page = await launchOffline();
  const base64 = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 1200;
    canvas.height = 600;
    const context = canvas.getContext('2d');
    context.fillStyle = '#fff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.fillStyle = '#000';
    context.font = '54px Arial';
    context.fillText('Offline book conversion', 90, 190);
    return canvas.toDataURL('image/jpeg').split(',')[1];
  });
  const scan = Buffer.from(base64, 'base64');
  const mixedPdf = examplePdf(scan);
  await writeFile(pdf.file, mixedPdf);
  const api = endpoint => new URL('/api/' + endpoint, page.url()).href;
  const snapshot = async () => (await page.request.get(api('conversions'))).json();
  assert.equal((await snapshot()).pdfAvailable, true);
  await page.locator('.nav[data-view="library"]').click();
  await page.locator('[data-library-layout="list"]').click();

  const conversionDialog = page.locator('#conversion-dialog');
  function conversionRow(id) {
    return page.locator('#conversion-dialog').locator(`[data-conversion-job="${id}"]`);
  }

  async function readConversionResult(response, target, expected) {
    const { job, error } = await response.json();
    assert.ok(response.ok(), error);
    assert.equal(job.format, target);
    await conversionRow(job.id).locator('.status-completed, .status-failed, .status-cancelled, .status-interrupted').waitFor({ timeout: 90_000 });
    const result = (await snapshot()).jobs.find(item => item.id === job.id);
    assert.equal(result.status, expected, result.error);
    return result;
  }

  async function waitForConversion(button, target, expected = 'completed', action = 'start') {
    const [response] = await Promise.all([
      page.waitForResponse(item => item.url() === api('conversions/' + action)), button.click(),
    ]);
    return readConversionResult(response, target, expected);
  }

  async function previewLocal(pages, expected = 'completed') {
    const { selectionId } = await page.evaluate(() => window.desktopLibrary.chooseConversionFile());
    const response = await page.request.post(api('conversions/start'), {
      data: { selectionId, format: 'EPUB', requestId: randomUUID(), pages }, headers: { 'x-local-client': '1' },
    });
    await conversionDialog.locator('[data-conversion-tab="jobs"]').click();
    return readConversionResult(response, 'EPUB', expected);
  }

  async function submitConversion(target, expected, forceOcr = false) {
    if (forceOcr) {
      if (!await conversionDialog.getByLabel('所有页面使用 OCR').isVisible()) await conversionDialog.getByText('高级设置', { exact: true }).click();
      await conversionDialog.getByLabel('所有页面使用 OCR').check();
    }
    const result = await waitForConversion(conversionDialog.getByRole('button', { name: '开始转换' }), target, expected);
    if (!result.sourceLibraryId) {
      await conversionDialog.locator('[data-conversion-tab="convert"]').click();
      assert.equal(await page.isVisible('#conversion-form'), false);
    }
    await conversionDialog.locator('#conversion-close').click();
    return result;
  }

  async function convert(id, target, expected, forceOcr) {
    await page.locator(`[data-library-id="${id}"] [data-library-action="details"]`).click();
    await page.locator('#library-book-dialog [data-library-action="convert"]').click();
    return submitConversion(target, expected, forceOcr);
  }

  async function chooseLocalFile(file) {
    await application.evaluate(({ dialog }, filePath) => {
      dialog.showOpenDialog = async () => ({ canceled: !filePath, filePaths: filePath ? [filePath] : [] });
    }, file);
    await page.locator('.nav[data-view="conversion"]').click();
    await conversionDialog.locator('#conversion-choose-local').click();
  }

  async function downloadBook(id) {
    const response = await page.request.get(api('library/files/' + id));
    assert.ok(response.ok());
    return response.body();
  }

  async function readBook(id) {
    return (await downloadBook(id)).toString('utf8');
  }

  async function libraryEntries() {
    return JSON.parse(await readFile(path.join(dataDir, 'local-library.json'), 'utf8')).entries;
  }

  const epub = await convert(txt.id, 'EPUB');
  const text = await convert(epub.resultLibraryId, 'TXT');
  assert.equal(await readBook(text.resultLibraryId), original);
  const fromPdf = await convert(pdf.id, 'EPUB');
  const pdfText = await convert(fromPdf.resultLibraryId, 'TXT');
  assert.match(await readBook(pdfText.resultLibraryId), /Text layer in the original PDF\s+Offline book conversion/);
  const failure = await convert(broken.id, 'EPUB', 'failed', true);
  assert.match(failure.error, /无法读取 PDF/);
  assert.equal(failure.resultLibraryId, undefined);
  const entries = await libraryEntries();
  assert.equal(entries.length, 7);
  assert.equal(entries.find(entry => entry.id === fromPdf.resultLibraryId).derivedFrom, pdf.id);
  assert.equal(await readFile(txt.file, 'utf8'), original);
  assert.deepEqual(await readFile(pdf.file), mixedPdf);

  const externalTxt = path.join(externalDir, '待转 TXT.txt');
  const externalEpub = path.join(externalDir, '待转 EPUB.epub');
  const externalPdf = path.join(externalDir, '纯扫描 PDF.pdf');
  const externalScan = examplePdf(scan, { includeTextPage: false });
  await writeFile(externalTxt, externalText);
  await writeFile(externalPdf, externalScan);

  const beforeCancel = (await snapshot()).jobs;
  await chooseLocalFile(null);
  await conversionDialog.getByRole('button', { name: '返回' }).click();
  assert.deepEqual((await snapshot()).jobs, beforeCancel);

  await chooseLocalFile(externalTxt);
  const localEpub = await submitConversion('EPUB');
  const epubBytes = await downloadBook(localEpub.resultLibraryId);
  await writeFile(externalEpub, epubBytes);

  await chooseLocalFile(externalEpub);
  const localTxt = await submitConversion('TXT');
  assert.equal(await readBook(localTxt.resultLibraryId), externalText);

  await chooseLocalFile(externalPdf);
  assert.equal(await conversionDialog.locator('#conversion-preview-pages, #conversion-start-preview').count(), 0);
  const localPdfEpub = await submitConversion('EPUB');
  const localPdfText = await convert(localPdfEpub.resultLibraryId, 'TXT');
  assert.match(await readBook(localPdfText.resultLibraryId), /Offline book conversion/);

  const externalPreviewPdf = path.join(externalDir, '书库外 选页测试.pdf');
  await writeFile(externalPreviewPdf, mixedPdf);
  const entriesBeforePreview = await libraryEntries();
  await chooseLocalFile(externalPreviewPdf);
  await conversionDialog.locator('[data-convert-to="TXT"]').click();
  await conversionDialog.locator('#conversion-pdf-advanced summary').click();
  await conversionDialog.locator('#convert-pages').fill('2');
  const preview = await waitForConversion(conversionDialog.locator('#convert-sample'), 'EPUB');
  assert.equal(preview.previewTarget, 'TXT');
  assert.equal(preview.preview, true);
  assert.equal(preview.resultLibraryId, undefined);
  assert.deepEqual(await libraryEntries(), entriesBeforePreview, 'A preview cannot register a library item.');

  const previewUrl = api('conversions/previews/' + preview.id);
  const previewResponse = await page.request.get(previewUrl);
  assert.ok(previewResponse.ok());
  const { pages, canConvertAll } = await previewResponse.json();
  assert.equal(canConvertAll, true);
  assert.equal(pages.length, 1);
  const [selectedPage] = pages;
  assert.equal(selectedPage.page, 2);
  assert.equal(selectedPage.total, 2);
  assert.equal(selectedPage.ocr, true);
  assert.equal(selectedPage.warning, undefined);
  assert.ok(Array.isArray(selectedPage.lowConfidence));
  assert.match(selectedPage.text, /Offline book conversion/);
  assert.doesNotMatch(selectedPage.text, /Text layer in the original PDF/);
  const imageUrl = new URL(selectedPage.image, page.url());
  assert.equal(imageUrl.origin, new URL(page.url()).origin);
  assert.equal(imageUrl.href, previewUrl + '/2.jpg');
  const imageResponse = await page.request.get(imageUrl.href);
  assert.ok(imageResponse.ok());
  assert.match(imageResponse.headers()['content-type'], /^image\/jpeg(?:;|$)/);
  const jpeg = await imageResponse.body();
  assert.ok(jpeg.length > 100);
  assert.deepEqual([...jpeg.subarray(0, 3)], [0xff, 0xd8, 0xff]);

  await conversionRow(preview.id).getByRole('button', { name: '查看试转' }).click();
  const previewPane = conversionDialog.locator('#conversion-preview');
  await previewPane.locator('#conversion-preview-text').filter({ hasText: 'Offline book conversion' }).waitFor();
  assert.match(await previewPane.locator('#conversion-preview-text').innerText(), /Offline book conversion/);
  assert.match(await previewPane.locator('#conversion-preview-method').innerText(), /OCR/);
  await previewPane.locator('#conversion-preview-image').evaluate(image => image.decode());
  const previewFull = await waitForConversion(previewPane.locator('#conversion-preview-full'), 'TXT');
  assert.notEqual(previewFull.id, preview.id);
  assert.ok(previewFull.resultLibraryId);
  assert.ok(Number.isSafeInteger(previewFull.pdfTimings.packageMs));
  assert.match(await conversionRow(previewFull.id).innerText(), /生成 TXT/);
  const entriesAfterFull = await libraryEntries();
  assert.equal(entriesAfterFull.length, entriesBeforePreview.length + 1);
  assert.ok(entriesAfterFull.some(entry => entry.id === previewFull.resultLibraryId));
  await conversionDialog.getByRole('button', { name: '返回' }).click();
  const fullText = await readBook(previewFull.resultLibraryId);
  assert.match(fullText, /Text layer in the original PDF/);
  assert.match(fullText, /Offline book conversion/);

  const entriesBeforeRangeError = await libraryEntries();
  await chooseLocalFile(externalPreviewPdf);
  const invalid = await previewLocal('3', 'failed');
  assert.match(invalid.error, /页码/);
  assert.equal(invalid.resultLibraryId, undefined);
  assert.equal((await page.request.get(api('conversions/previews/' + invalid.id))).status(), 404);
  assert.deepEqual(await libraryEntries(), entriesBeforeRangeError);
  await conversionDialog.getByRole('button', { name: '返回' }).click();

  const batchFile = path.join(externalDir, '多页重跑 测试.pdf');
  const batchSource = examplePdf(scan, { includeBatchPages: true });
  await writeFile(batchFile, batchSource);
  await chooseLocalFile(batchFile);
  const batchParent = await waitForConversion(conversionDialog.getByRole('button', { name: '开始转换' }), 'EPUB');
  const originalEpub = await downloadBook(batchParent.resultLibraryId);
  const checkpoint = number => path.join(dataDir, 'pdf-pages', batchParent.id, `page-${number}.json`);
  const readCheckpoint = async number => JSON.parse(await readFile(checkpoint(number), 'utf8'));
  const blank = await readCheckpoint(3);
  assert.equal(blank.warning, 'EMPTY');
  // Simulate an older nonempty checkpoint that the new OCR result must never erase.
  const retainedText = 'Previously reviewed text for page three.';
  const { warning: _blankWarning, ...previous } = blank;
  const retained = { ...previous, text: retainedText, rawText: retainedText, lowConfidence: ['review'] };
  const retainedBytes = JSON.stringify(retained);
  await writeFile(checkpoint(3), retainedBytes);
  const unselected = await readFile(checkpoint(4));

  await conversionRow(batchParent.id).getByRole('button', { name: '查看逐页结果' }).click();
  const batchPages = previewPane.locator('#conversion-pdf-workspace-batch-pages');
  await previewPane.locator('#conversion-pdf-workspace-controls > summary').click();
  await previewPane.locator('#conversion-pdf-workspace-batch-review').click();
  assert.match(await batchPages.inputValue(), /\b3\b/u);
  await batchPages.fill('1–3');
  const [acceptedBatch] = await Promise.all([
    page.waitForResponse(response => response.url() === api('conversions/pdf/rerun-batch')),
    previewPane.locator('#conversion-pdf-workspace-batch-submit').click(),
  ]);
  const { job: batch, error: batchError } = await acceptedBatch.json();
  assert.ok(acceptedBatch.ok(), batchError);
  assert.equal(batch.format, 'PDF_PAGES');
  assert.equal(batch.pdfJobId, batchParent.id);
  assert.deepEqual(batch.pages, [1, 2, 3]);
  await previewPane.locator('#conversion-pdf-workspace-batch-status')
    .filter({ hasText: '重跑完成，部分页面失败' }).filter({ hasText: '失败 1 页' }).waitFor({ timeout: 90_000 });
  const completedBatch = (await snapshot()).jobs.find(item => item.id === batch.id);
  assert.equal(completedBatch.status, 'completed', completedBatch.error);
  assert.deepEqual(completedBatch.succeededPages, [1, 2]);
  assert.deepEqual(completedBatch.failedPages, [3]);
  await previewPane.locator('#conversion-pdf-workspace-batch-failed').click();
  assert.equal((await batchPages.inputValue()).trim(), '3');
  for (const number of completedBatch.succeededPages) assert.equal((await readCheckpoint(number)).updatedBy, batch.id);
  assert.equal(await readFile(checkpoint(3), 'utf8'), retainedBytes);
  assert.deepEqual(await readFile(checkpoint(4)), unselected);
  assert.deepEqual(await readFile(batchFile), batchSource);
  assert.deepEqual(await downloadBook(batchParent.resultLibraryId), originalEpub);

  const exportDirectory = path.join(userData, 'PDF 语料');
  await mkdir(exportDirectory);
  await application.evaluate(({ dialog }, folder) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
  }, exportDirectory);
  await previewPane.locator('#conversion-pdf-workspace-export-toggle').click();
  await previewPane.locator('#conversion-pdf-workspace-directory').click();
  const afterBatch = await waitForConversion(previewPane.locator('#conversion-pdf-workspace-export'), 'EXPORT');
  const batchOutput = path.join(exportDirectory, afterBatch.exportFolder);
  const corpus = (await readFile(path.join(batchOutput, 'corpus.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  const documentId = 'sha256:' + createHash('sha256').update(batchSource).digest('hex');
  assert.ok(corpus.every(row => row.document_id === documentId));
  assert.deepEqual([...new Set(corpus.flatMap(row => row.source.locators.map(location => location.page)))], [1, 2, 3, 4]);
  assert.ok(corpus.some(row => row.text.includes(retainedText) && row.source.locators.some(location => location.page === 3)));
  assert.match(await readFile(path.join(batchOutput, 'book.md'), 'utf8'), /第 3 页[\s\S]*Previously reviewed text/);

  await conversionDialog.locator('.settings-navigation [data-conversion-tab="export"]').click();
  await conversionDialog.locator('#conversion-open-corpus').click();
  const corpusForm = conversionDialog.locator('#conversion-corpus-form');
  await corpusForm.locator(`input[data-corpus-source][value="${txt.id}"]`).check();
  await corpusForm.locator('#conversion-corpus-source-kind').selectOption('pdf');
  await corpusForm.locator(`input[data-corpus-source][value="${batchParent.id}"]`).check();
  await corpusForm.locator('#conversion-corpus-exclude-review').check();
  assert.equal(await corpusForm.locator('#conversion-corpus-deduplicate').isChecked(), true);
  await corpusForm.locator('#conversion-corpus-validation').selectOption('20');
  await corpusForm.locator('#conversion-corpus-directory').click();
  const dataset = await waitForConversion(corpusForm.locator('#conversion-corpus-submit'), 'CORPUS', 'completed', 'corpus');
  assert.equal(dataset.sourceCount, 2);
  assert.ok(dataset.corpusStats.filtered >= 1);
  assert.ok(dataset.corpusStats.duplicates >= 1);
  const datasetOutput = path.join(exportDirectory, dataset.exportFolder);
  async function datasetRows(name) {
    const content = (await readFile(path.join(datasetOutput, name), 'utf8')).trim();
    assert.ok(content, `${name} must have a row when two works have retained text`);
    return content.split('\n').map(JSON.parse);
  }
  const train = await datasetRows('train.jsonl');
  const validation = await datasetRows('validation.jsonl');
  const datasetRowsAll = [...train, ...validation];
  const datasetManifest = await readFile(path.join(datasetOutput, 'manifest.json'), 'utf8');
  const manifest = JSON.parse(datasetManifest);
  assert.equal(manifest.schema_version, 1);
  assert.deepEqual(manifest.stats, dataset.corpusStats);
  assert.ok(!datasetManifest.includes(JSON.stringify(userData).slice(1, -1)));
  const worksByDocument = new Map(manifest.works.flatMap(work => work.documents.map(document => [document.document_id, work])));
  const trainingWorks = new Set(train.map(row => worksByDocument.get(row.document_id)?.work_id));
  assert.ok(trainingWorks.size > 0 && !trainingWorks.has(undefined));
  assert.ok(train.every(row => worksByDocument.get(row.document_id)?.split === 'train'));
  assert.ok(validation.every(row => {
    const work = worksByDocument.get(row.document_id);
    return work?.split === 'validation' && !trainingWorks.has(work.work_id);
  }));
  assert.equal(datasetRowsAll.length, dataset.corpusStats.records);
  assert.ok(datasetRowsAll.some(row => row.source.format === 'TXT' && row.source.locators.some(location => location.line_start === 1)));
  const pdfCorpusRows = datasetRowsAll.filter(row => row.source.format === 'PDF');
  assert.ok(pdfCorpusRows.some(row => row.source.locators.some(location => location.page === 1)));
  assert.ok(pdfCorpusRows.every(row => row.source.locators.every(location => ![3, 4].includes(location.page))));
  assert.ok(pdfCorpusRows.every(row => row.document_id === documentId));

  assert.equal(await readFile(externalTxt, 'utf8'), externalText);
  assert.deepEqual(await readFile(externalEpub), epubBytes);
  assert.deepEqual(await readFile(externalPdf), externalScan);
  assert.deepEqual(await readFile(externalPreviewPdf), mixedPdf);

  await application.close();
  application = undefined;
  page = await launchOffline();
  const reopenedJob = (await snapshot()).jobs.find(job => job.id === preview.id);
  assert.equal(reopenedJob.status, 'completed');
  assert.equal(reopenedJob.canConvertAll, false);
  const reopened = await page.request.get(api('conversions/previews/' + preview.id));
  assert.ok(reopened.ok());
  const reopenedPreview = await reopened.json();
  assert.equal(reopenedPreview.canConvertAll, false);
  assert.deepEqual(reopenedPreview.pages, pages);
  const reopenedImage = await page.request.get(new URL(reopenedPreview.pages[0].image, page.url()).href);
  assert.ok(reopenedImage.ok());
  assert.deepEqual(await reopenedImage.body(), jpeg);
  const reopenedBatch = (await snapshot()).jobs.find(job => job.id === batch.id);
  assert.deepEqual(reopenedBatch.succeededPages, [1, 2]);
  assert.deepEqual(reopenedBatch.failedPages, [3]);
  assert.equal(await readFile(checkpoint(3), 'utf8'), retainedBytes);
  const reopenedDataset = (await snapshot()).jobs.find(job => job.id === dataset.id);
  assert.equal(reopenedDataset.status, 'completed');
  assert.deepEqual(reopenedDataset.corpusStats, dataset.corpusStats);
  await application.evaluate(({ shell }) => {
    globalThis.corpusOpenedPath = new Promise(resolve => {
      shell.openPath = async target => { resolve(target); return ''; };
    });
  });
  await page.locator('.nav[data-view="library"]').click();
  await page.locator('#open-conversions').click();
  await conversionRow(dataset.id).getByRole('button', { name: '打开导出目录' }).click();
  const opened = await application.evaluate(() => Promise.race([globalThis.corpusOpenedPath,
    new Promise(resolve => setTimeout(resolve, 5000))]));
  assert.equal(opened, datasetOutput);
  console.log('PASS: offline conversions, PDF recognition and batch rerun, and multibook corpus filtering, deduplication, work-based split, original locators and restart recovery.');
} finally {
  await application?.close();
  await rm(userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
