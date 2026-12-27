import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { startLibrary } from '../src/server.js';
import { siteTrustFixture } from '../test/fixtures/site-trust.js';

const root = await mkdtemp(path.join(tmpdir(),'zlib-review-'));
const browser = await chromium.launch({channel:process.env.BROWSER_CHANNEL || 'chrome', headless:true});
let service, manager;
try {
  const page = await browser.newPage({viewport:{width:1100,height:850}});
  page.setDefaultTimeout(25000);
  const errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  const trusted='https://catalog.example';
  service=await startLibrary({dataDir:root,defaultDirectory:path.join(root,'books'),
    siteTrustOptions:{...siteTrustFixture(trusted),fetchSite:async()=>new Response(null,{status:503})}});
  await page.goto(service.origin);
  await page.locator('.nav[data-view="settings"]').click();
  await page.locator('[data-settings="site-settings-title"]').click();
  const input=page.locator('#site-url');
  assert.equal(await input.inputValue(),trusted);
  await page.locator('#site-probe').click();
  await page.getByText('连接检测返回 503，网页仍可能打开，请在登录页确认',{exact:true}).waitFor();
  assert.equal(await page.locator('#site-check-source').count(),0);
  await input.fill('https://review.example/');
  await page.locator('#site-review').waitFor();
  const url=new URL(await page.locator('#site-review').getAttribute('href'));
  assert.equal(url.origin+url.pathname,'https://github.com/lyx5710317/zlibraryno-sites/issues/new');
  assert.equal(url.searchParams.get('title'),'申请核验站点 https://review.example');
  assert.match(await page.locator('#site-application').innerText(),/公开/);
  assert.equal(await page.locator('#site-probe').isVisible(),false);
  for(const address of ['https://catalog.example.evil.example','https://review.example/?secret=1']) {
    await input.fill(address);
    await page.locator('#site-check').click();
    await page.locator('#site-check-result:is([data-status="suspicious"],[data-status="invalid"])').waitFor();
    assert.equal(await page.locator('#site-review').getAttribute('href'),null);
  }
  await input.fill(trusted);
  await page.locator('#site-probe').waitFor();
  assert.equal(await page.locator('#site-choice option').count(),1);
  console.log('PASS desktop: offline address, public disclosure, verified-only probe, no private query in link');
  if(process.argv.includes('--manager')) {
    manager=spawn(process.execPath,['scripts/site-manager/server.mjs','--no-open'],{windowsHide:true,stdio:['ignore','pipe','inherit']});
    const [chunk]=await once(manager.stdout,'data');
    const link=chunk.toString().trim().split('\n').at(-1);
    const unauth=await fetch(new URL('/load',link),{method:'POST'});
    assert.equal(unauth.status,400);
    await page.route('**/publish',route=>route.abort());
    await page.route('**/requests',route=>route.fulfill({json:{data:[{number:1,origin:'https://review.example'}]}}));
    await page.goto(link);
    await page.getByText('加入待审草稿').click();
    const last=page.locator('article').last();
    assert.equal(await last.locator('input').first().inputValue(),'https://review.example');
    assert.match(await last.locator('input').nth(1).getAttribute('placeholder'),/选填/);
    await page.locator('#review').click();
    await page.locator('#notice.error').waitFor();
    assert.match(await page.locator('#notice').innerText(),/逐条人工复核/);
    await last.locator('input[type=checkbox]').check();
    await last.locator('input').last().fill('private fixture');
    await page.locator('#review').click();
    await page.locator('dialog[open]').waitFor();
    assert.match(await page.locator('#payload').textContent(),/维护者人工核验/);
    assert.doesNotMatch(await page.locator('#payload').textContent(),/private fixture/);
    await page.locator('#cancel').click();
    await page.locator('#history').click();
    await page.locator('#log .row').first().waitFor();
    console.log('PASS manager: signed list, issue import, review gate, redaction, history. No public writes.');
  }
  assert.deepEqual(errors,[]);
} finally {
  manager?.kill();
  await browser.close();
  await service?.close();
  if (path.dirname(root)===tmpdir() && path.basename(root).startsWith('zlib-review-')) await rm(root,{recursive:true,force:true});
}
