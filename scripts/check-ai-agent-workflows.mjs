import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as pause } from 'node:timers/promises';
import { _electron as electron } from 'playwright-core';
import { defaultMcpPermissions } from '../src/mcp-tool-access.js';

const fromSource = process.argv[2] === '--source';
const executable = !fromSource && process.argv[2] ? path.resolve(process.argv[2]) : undefined;
assert.ok(fromSource || executable, 'Supply --source or the packaged Windows executable and optionally a MOBI sample.');
const mobi = process.argv[3] && path.resolve(process.argv[3]);
const temp = await realpath(tmpdir());
const fixture = await mkdtemp(path.join(temp, 'zlib-ai-agent-测试 '));
const profile = path.join(fixture, 'profile');
const live = path.join(profile, 'live');
const pdf = path.join(fixture, '繁體書籍 PDF.pdf');
const mobiFile = path.join(fixture, '舊版測試 MOBI.mobi');
const pdfId = randomUUID(), mobiId = randomUUID();
const key = 'fixture-ai-key';
const modelName = 'fixture-api-model';
const clientName = 'ZlibraryNo external E2E';
const called = [];
let app, page, bridge;
let validProviderResponse = true;

const provider = http.createServer(async (request, response) => {
  try {
    assert.equal(request.method, 'POST');
    assert.equal(request.url, '/v1/chat/completions');
    assert.equal(request.headers.authorization, `Bearer ${key}`);
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    assert.equal(body.model, modelName);
    called.push(body.messages);
    response.writeHead(200, { 'content-type': 'application/json' });
    const content = validProviderResponse ? '{"joins":[{"after":1,"separator":"space"}]}' : 'invalid boundary response';
    response.end(JSON.stringify({ choices: [{ message: { content } }] }));
  } catch {
    response.writeHead(400);
    response.end();
  }
});
provider.listen(0, '127.0.0.1');
await once(provider, 'listening');

function pdfFixture() {
  const text = 'BT /F1 20 Tf 40 220 Td (First line continues) Tj 0 -30 Td (on the next line.) Tj ET';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count 1 /Kids [3 0 R] >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 300] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${text.length} >>\nstream\n${text}\nendstream`,
  ];
  let result = '%PDF-1.4\n';
  const offsets = ['0000000000 65535 f \n'];
  for (const [index, object] of objects.entries()) {
    offsets.push(`${String(result.length).padStart(10, '0')} 00000 n \n`);
    result += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  return `${result}xref\n0 ${offsets.length}\n${offsets.join('')}trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${result.length}\n%%EOF\n`;
}

async function until(action, label, timeout = 20_000) {
  const due = Date.now() + timeout;
  do {
    const answer = await action();
    if (answer) return answer;
    await pause(150);
  } while (Date.now() < due);
  throw new Error(label);
}

function apiPath(route) { return new URL(route, page.url()).href; }
async function request(route, data) {
  const response = data === undefined ? await page.request.get(apiPath(route))
    : await page.request.post(apiPath(route), { data, headers: { 'x-local-client': '1' } });
  const body = await response.json();
  assert.ok(response.ok(), JSON.stringify(body));
  return body;
}

async function launch() {
  app = await electron.launch({
    executablePath: executable,
    env: { ...process.env, PATH: path.join(process.env.SystemRoot, 'System32'), NO_PROXY: '127.0.0.1,localhost' },
    args: [...(fromSource ? [path.resolve(import.meta.dirname, '..')] : []), `--user-data-dir=${profile}`, '--disable-background-networking', '--proxy-server=http://127.0.0.1:1'],
  });
  page = await app.firstWindow();
  await app.evaluate(({ dialog }, file) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] });
  }, pdf);
}

async function selectDefault(source) {
  await page.locator('[data-ai-settings="preference"]').click();
  const select = page.locator('#ai-preference-source');
  await select.selectOption(source);
  const settled = page.waitForResponse(response => response.url() === apiPath('/api/ai/preference') && response.request().method() === 'POST');
  await page.locator('#ai-preference-save').click();
  assert.ok((await settled).ok());
  assert.equal((await request('/api/ai/preference')).source, source);
}

async function waitJob(id) {
  return until(async () => {
    const job = (await request('/api/conversions')).jobs.find(item => item.id === id);
    if (!job || ['queued', 'running'].includes(job.status)) return null;
    assert.equal(job.status, 'completed', job.error);
    return job;
  }, 'Desktop conversion did not finish.', 100_000);
}

async function startFromUi(button) {
  const [response] = await Promise.all([
    page.waitForResponse(res => res.url() === apiPath('/api/conversions/start') && res.request().method() === 'POST'),
    page.locator(`#conversion-dialog #${button}`).click(),
  ]);
  const accepted = await response.json();
  assert.ok(response.ok(), JSON.stringify(accepted));
  return waitJob(accepted.job.id);
}

async function openPdf() {
  await page.locator('.nav[data-view="library"]').click();
  await app.evaluate(({ Menu, BrowserWindow }) => {
    const files = Menu.getApplicationMenu().items.find(item => item.label === '文件').submenu;
    files.items.find(item => item.label === '转换本地电子书…').click(undefined, BrowserWindow.getAllWindows()[0]);
  });
  await page.locator('#conversion-ai-provider').waitFor();
  assert.equal(await page.locator('#conversion-preview-pages, #conversion-start-preview').count(), 0);
  assert.equal(await page.getByText('高级设置', { exact: true }).evaluate(summary => summary.parentElement.open), false);
}

async function startBridge(configuration) {
  const child = spawn(configuration.command, configuration.args, {
    env: { ...process.env, ...configuration.env }, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
  });
  bridge = child;
  const replies = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let nextId = 0;
  const send = (method, params, id) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params, id }) + '\n');
  async function rpc(method, params) {
    const id = ++nextId;
    send(method, params, id);
    const timeout = new AbortController();
    try {
      const entry = await Promise.race([replies.next(), pause(12_000, null, { signal: timeout.signal })]);
      assert.ok(entry && !entry.done, `MCP response timed out for ${method}`);
      const value = JSON.parse(entry.value);
      assert.equal(value.id, id);
      assert.ok(!value.error, JSON.stringify(value.error));
      return value.result;
    } finally { timeout.abort(); }
  }
  await rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: clientName, version: '1' } });
  send('notifications/initialized', {});
  return {
    async names() { return (await rpc('tools/list', {})).tools.map(tool => tool.name); },
    tool: (name, args = {}) => rpc('tools/call', { name, arguments: args }),
  };
}

async function stopBridge() {
  if (bridge && bridge.exitCode === null && bridge.signalCode === null) {
    const closed = once(bridge, 'close');
    bridge.kill();
    await closed;
  }
  bridge = undefined;
}

function success(response) {
  assert.ok(!response.isError, JSON.stringify(response.content));
  return response.structuredContent;
}

try {
  await mkdir(live, { recursive: true });
  await writeFile(pdf, pdfFixture());
  const legacyPreference = path.join(live, 'pdf-ai-preference.json');
  await writeFile(legacyPreference, JSON.stringify({ version: 1, source: 'local' }));
  const asset = (id, title, file, format) => ({ id, title, file, format, filename: path.basename(file), author: '', year: '',
    language: 'en', jobs: [], editions: [], completedAt: '' });
  const entries = [asset(pdfId, '繁體書籍 PDF', pdf, 'PDF')];
  if (mobi) {
    await copyFile(mobi, mobiFile);
    entries.push(asset(mobiId, '舊版測試 MOBI', mobiFile, 'MOBI'));
  }
  await writeFile(path.join(live, 'local-library.json'), JSON.stringify({ version: 1, entries }));
  await launch();
  await page.locator('.nav[data-view="ai"]').click();
  await page.locator('#ai-preference-pane').waitFor();
  assert.equal(await page.locator('[data-ai-settings="preference"]').getAttribute('aria-pressed'), 'true');
  const migrated = await request('/api/ai/preference');
  assert.equal(migrated.source, 'rules');
  assert.deepEqual(Object.keys(migrated.sources).sort(), ['api', 'model', 'rules']);
  assert.equal(migrated.sources.model.available, false);
  assert.equal(JSON.parse(await readFile(legacyPreference, 'utf8')).source, 'rules');
  assert.equal(await page.locator('#ai-custom-gguf-title, #local-model-import').count(), 0);
  assert.equal(await page.evaluate(() => window.desktopLibrary.installLocalModel), undefined);
  assert.equal((await page.request.get(new URL('/api/local-model', page.url()).href)).status(), 404);
  await page.locator('[data-ai-settings="api"]').click();
  await page.getByLabel('API 地址', { exact: true }).fill(`http://127.0.0.1:${provider.address().port}/v1`);
  await page.getByLabel('模型名称', { exact: true }).fill(modelName);
  await page.getByLabel('API Key', { exact: true }).fill(key);
  await page.getByRole('button', { name: '保存 API 配置' }).click();
  await until(async () => (await request('/api/ai/preference')).sources.api.available, 'API configuration was not saved');
  await selectDefault('api');
  await openPdf();
  assert.equal(await page.locator('#conversion-ai-provider').inputValue(), 'api');
  await page.locator('#conversion-ai-provider').selectOption('rules');
  const baseline = await startFromUi('conversion-start');
  assert.equal(baseline.aiModel, undefined);
  assert.equal(called.length, 0);
  await page.locator(`[data-conversion-job="${baseline.id}"]`).getByRole('button', { name: '查看逐页结果' }).click();
  await page.locator('#conversion-pdf-workspace-controls > summary').click();
  await page.locator('#conversion-pdf-workspace-batch-pages').fill('1');
  const [enhanceResponse] = await Promise.all([
    page.waitForResponse(res => res.url() === apiPath('/api/conversions/pdf/enhance')),
    page.locator('#conversion-pdf-workspace-enhance').click(),
  ]);
  const enhanced = await enhanceResponse.json();
  assert.ok(enhanceResponse.ok(), JSON.stringify(enhanced));
  assert.deepEqual((await waitJob(enhanced.job.id)).succeededPages, [1]);
  const updated = await startFromUi('conversion-pdf-workspace-rebuild');
  assert.notEqual(updated.resultLibraryId, baseline.resultLibraryId);
  assert.ok(Number.isSafeInteger(updated.pdfTimings.packageMs));
  assert.match((await request(`/api/conversions/pdf/${baseline.id}/1`)).text, /First line continues on the next line/u);
  await page.locator('#conversion-dialog').getByRole('button', { name: '返回', exact: true }).click();

  await openPdf();
  assert.equal(await page.locator('#conversion-ai-provider').inputValue(), 'api');
  const direct = await startFromUi('conversion-start');
  assert.equal(direct.aiModel, modelName);
  assert.deepEqual(direct.aiSummary, { checked: 1, fallback: 0 });
  const preview = await waitJob((await request('/api/conversions/start', {
    libraryId: pdfId, format: 'EPUB', requestId: randomUUID(), pages: '1', ai: true,
  })).job.id);
  assert.equal(preview.aiModel, modelName);
  assert.deepEqual(preview.aiSummary, { checked: 1, fallback: 0 });
  await request('/api/ai/preference', { source: 'rules' });
  await page.locator(`[data-conversion-job="${preview.id}"]`).getByRole('button', { name: '查看试转' }).click();
  assert.equal((await startFromUi('conversion-preview-full')).aiModel, modelName);
  assert.equal(called.length, 4);
  await page.locator('#conversion-dialog').getByRole('button', { name: '返回', exact: true }).click();
  await request('/api/ai/preference', { source: 'api' });
  validProviderResponse = false;
  await openPdf();
  assert.deepEqual((await startFromUi('conversion-start')).aiSummary, { checked: 0, fallback: 1 });
  validProviderResponse = true;
  await page.locator('#conversion-dialog').getByRole('button', { name: '返回', exact: true }).click();
  const apiCallsBeforeMcp = called.length;

  await page.locator('.nav[data-view="ai"]').click();
  await page.locator('[data-ai-settings="mcp"]').click();
  assert.equal((await request('/api/mcp')).toolCatalog.availableCount, 0);
  await page.locator('#mcp-toggle').click();
  const ready = await until(async () => { const status = await request('/api/mcp'); return status.ready && status; }, 'MCP not enabled');
  assert.deepEqual(ready.permissions, defaultMcpPermissions);
  assert.equal(ready.lastAgentCall, undefined);
  await page.locator('#mcp-test').click();
  await until(async () => (await request('/api/mcp')).lastBridgeTest?.ok, 'MCP built-in bridge test did not succeed');
  const afterSelfTest = await request('/api/mcp');
  assert.equal(afterSelfTest.lastAgentCall, undefined, 'Self-test is not an external client invocation');
  assert.equal(afterSelfTest.agentActivity?.length ?? 0, 0);

  const client = await startBridge(ready.configuration.mcpServers.zlibrary);
  const readTools = await client.names();
  const exposed = status => status.toolCatalog.groups.flatMap(group => group.tools)
    .filter(tool => tool.status === 'available').map(tool => tool.name).sort();
  assert.equal(ready.toolCatalog.totalCount, 22);
  assert.equal(ready.toolCatalog.availableCount, 10);
  assert.deepEqual(exposed(ready), [...readTools].sort());
  assert.ok(readTools.includes('list_conversion_jobs'));
  assert.ok(readTools.includes('get_library_book'));
  assert.ok(!(await client.names()).includes('submit_conversion'));
  assert.equal(success(await client.tool('get_app_capabilities')).permissions.conversionWrite, false);
  assert.ok((await client.tool('submit_conversion', { libraryId: pdfId, format: 'EPUB' })).isError);
  const found = success(await client.tool('search_library', { query: '繁體書籍', format: 'PDF' }));
  assert.equal(found.items[0].id, pdfId);
  const original = success(await client.tool('get_library_book', { libraryId: pdfId }));
  assert.equal(original.book.id, pdfId);
  assert.equal(original.lineage.original.id, pdfId);
  assert.equal(original.lineage.parent, null);
  assert.ok(!Object.hasOwn(original.book, 'file'));
  assert.ok((await client.tool('get_library_book', { libraryId: randomUUID() })).isError);
  await until(async () => (await request('/api/mcp')).lastAgentCall?.clientName === clientName, 'No external-client invocation recorded');
  const activity = (await request('/api/mcp')).agentActivity;
  assert.ok(activity.some(call => call.tool === 'submit_conversion' && call.outcome === 'denied'));
  assert.ok(activity.some(call => call.tool === 'get_library_book' && call.outcome === 'failed'));
  assert.ok(activity.some(call => call.tool === 'get_library_book' && call.outcome === 'succeeded' && call.libraryId === pdfId));

  await page.locator('#mcp-permissions input[name="conversionWrite"]').check();
  await page.locator('#mcp-save-permissions').click();
  // Permission changes suspend authorization until the new registration is durable.
  await until(async () => {
    const status = await request('/api/mcp');
    return status.ready && status.permissions.conversionWrite;
  }, 'MCP write permission was not registered');
  const writeTools = await client.names();
  const afterWrite = await request('/api/mcp');
  assert.ok(writeTools.includes('submit_conversion'));
  assert.equal(afterWrite.toolCatalog.availableCount, 15);
  assert.deepEqual(exposed(afterWrite), [...writeTools].sort());
  const trial = success(await client.tool('preview_conversion', { libraryId: pdfId, pages: '1' })).job;
  assert.equal((await waitJob(trial.id)).aiModel, undefined);
  assert.ok((await client.tool('get_conversion_job', { id: trial.id, previewText: true })).isError);
  await page.locator('#mcp-permissions input[name="previewText"]').check();
  await page.locator('#mcp-save-permissions').click();
  await until(async () => {
    const status = await request('/api/mcp');
    return status.ready && status.permissions.previewText;
  }, 'MCP preview-text permission was not registered');
  const recovered = success(await client.tool('get_conversion_job', { id: trial.id, previewText: true }));
  assert.match(recovered.preview[0].text, /First line continues/);
  const full = success(await client.tool('submit_conversion', { previewJobId: trial.id })).job;
  const finished = await waitJob(full.id);
  assert.equal(success(await client.tool('get_conversion_job', { id: full.id })).job.result.libraryId, finished.resultLibraryId);
  const derived = success(await client.tool('get_library_book', { libraryId: finished.resultLibraryId }));
  assert.equal(derived.book.format, 'EPUB');
  assert.equal(derived.lineage.original.id, pdfId);
  assert.equal(derived.lineage.parent.id, pdfId);
  assert.equal(derived.book.conversionJobId, full.id);
  assert.ok((await request('/api/mcp')).agentActivity.some(call => call.taskId === full.id && call.resultLibraryId === finished.resultLibraryId));
  assert.equal(called.length, apiCallsBeforeMcp, 'Agent conversions must use local rules even with a saved API preference');
  assert.ok(success(await client.tool('list_conversion_jobs', { query: '繁體書籍', status: 'completed' })).jobs.some(item => item.id === full.id));
  const formats = success(await client.tool('get_app_capabilities')).conversion.formats;
  assert.ok(formats.EPUB.includes('PDF'));
  const printJob = success(await client.tool('submit_conversion', { libraryId: finished.resultLibraryId, format: 'PDF' })).job;
  const printed = await waitJob(printJob.id);
  const { result } = success(await client.tool('get_conversion_job', { id: printJob.id })).job;
  assert.equal(result.format, 'PDF');
  assert.equal(result.libraryId, printed.resultLibraryId);
  assert.equal(called.length, apiCallsBeforeMcp);
  assert.ok(formats.EPUB.includes('AZW3'));
  const kindleJob = success(await client.tool('submit_conversion', { libraryId: finished.resultLibraryId, format: 'AZW3' })).job;
  const kindleResult = await waitJob(kindleJob.id);
  const kindle = success(await client.tool('get_conversion_job', { id: kindleJob.id })).job.result;
  assert.equal(kindle.format, 'AZW3');
  assert.equal(kindle.libraryId, kindleResult.resultLibraryId);
  assert.equal(called.length, apiCallsBeforeMcp);
  if (mobi) {
    const converted = success(await client.tool('submit_conversion', { libraryId: mobiId, format: 'EPUB' })).job;
    assert.ok((await waitJob(converted.id)).resultLibraryId);
  }
  await stopBridge();
  await app.close();
  app = undefined;

  await launch();
  await page.locator('.nav[data-view="ai"]').click();
  await page.waitForFunction(() => document.querySelector('#ai-preference-source')?.value === 'api');
  assert.equal((await request('/api/ai/preference')).source, 'api');
  const current = await request('/api/mcp');
  assert.equal(current.permissions.previewText, true);
  assert.equal(current.lastAgentCall, undefined);
  assert.equal(current.agentActivity?.length ?? 0, 0);
  const reconnected = await startBridge(current.configuration.mcpServers.zlibrary);
  assert.ok(success(await reconnected.tool('list_conversion_jobs', { libraryId: pdfId })).jobs.some(item => item.id === full.id));
  await request('/api/ai/settings', { baseUrl: '', model: '', clearApiKey: true });
  assert.equal((await request('/api/ai/preference')).sources.api.available, false);
  await request('/api/mcp/settings', { enabled: true, permissions: { ...current.permissions, pdfText: true, pdfEnhanceWrite: true } });
  const workspace = success(await reconnected.tool('get_pdf_workspace', { id: full.id })).workspace;
  assert.equal(workspace.canRebuild, true);
  const agentPage = success(await reconnected.tool('get_pdf_page_text', { id: full.id, page: 1 }));
  const changed = success(await reconnected.tool('apply_pdf_page_joins', { id: full.id, page: 1, revision: agentPage.revision,
    joins: [{ after: 1, separator: 'space' }] }));
  assert.equal(changed.applied, true);
  const rebuilt = success(await reconnected.tool('rebuild_pdf_epub', { id: full.id })).job;
  assert.notEqual((await waitJob(rebuilt.id)).resultLibraryId, finished.resultLibraryId);
  assert.equal(called.length, apiCallsBeforeMcp);
  await stopBridge();

  console.log('PASS', fromSource ? 'source' : 'packaged', 'API-only enhancement and EPUB rebuild, Agent-only enhancement without an app API key, MCP scopes and restart recovery.');
} finally {
  await stopBridge();
  await app?.close();
  await new Promise(resolve => provider.close(resolve));
  assert.equal(path.dirname(await realpath(fixture)), temp);
  await rm(fixture, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
}
