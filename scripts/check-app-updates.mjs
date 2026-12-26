import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { _electron as electron } from 'playwright-core';

const root = await mkdtemp(path.join(tmpdir(), 'zlib-update-'));
const executablePath = process.argv[2] && path.resolve(process.argv[2]);
const args = ['--user-data-dir=' + root, '--disable-background-networking'];
if (!executablePath) args.unshift(process.cwd());
let app;
try {
  const directory = path.join(root, 'app-updates');
  await mkdir(directory);
  const signed = await readFile(new URL('../updates.json', import.meta.url), 'utf8');
  await writeFile(path.join(directory, 'state.json'), JSON.stringify({ auto: false, signed, last: Date.now() }));
  app = await electron.launch({ executablePath, args });
  const page = await app.firstWindow();
  page.setDefaultTimeout(16000);
  await page.click('.nav[data-view="settings"]');
  await page.click('[data-settings="diagnostics-title"]');
  await page.waitForSelector('#update-check');
  assert.equal(await page.isChecked('#update-auto'), false);
  await page.click('#update-auto');
  await page.waitForSelector('#update-auto:enabled:checked');
  await page.click('#update-auto');
  await page.waitForSelector('#update-auto:enabled:not(:checked)');
  assert.ok((await page.innerText('#app-version')).includes('当前版本'));
  assert.ok((await page.innerText('#update-last')).includes('上次检查'));
  await app.evaluate(({session}) => session.defaultSession.webRequest.onBeforeRequest(
    {urls:['https://raw.githubusercontent.com/*']}, (_details, reply) => reply({ cancel:true })));
  await page.click('#update-check');
  await page.getByText('未能获取或验证更新', { exact:false }).waitFor();
  assert.equal(await page.isDisabled('#update-check'), false);
  assert.equal(JSON.parse(await readFile(path.join(directory, 'state.json'), 'utf8')).auto, false);
  console.log('PASS: version entry, signed cache, preferences and offline recovery');
} finally {
  await app?.close();
  await rm(root,{recursive:true,force:true,maxRetries:4});
}
