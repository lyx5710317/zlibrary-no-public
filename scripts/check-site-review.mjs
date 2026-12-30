import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { startLibrary } from '../src/server.js';
import { LibraryProvider } from '../src/provider.js';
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
  const other='https://also.example';
  const fixture=siteTrustFixture(trusted);
  const requests=[];
  let redirecting=false;
  const entries=[[trusted,'verified',{kind:'mirror',priority:'preferred'}],[other,'verified',{kind:'redirect'}],['https://paused.example','paused'],['https://gone.example','revoked']];
  service=await startLibrary({dataDir:root,defaultDirectory:path.join(root,'books'),
    siteTrustOptions:{...fixture,bootstrap:fixture.registry({entries}),
      fetchRegistry:async()=>new Response(fixture.registry({version:2,entries:[[trusted,'verified'],['https://added.example','verified']]})),
      fetchSite:async(url,init)=>{
        requests.push([url,init.credentials,init.redirect]);
        if(redirecting && url!==trusted) return Response.redirect(trusted+'/login?token=secret');
        return new Response(null,{status:url===other?200:503});
      }}});
  await page.goto(service.origin);
  await page.locator('.nav[data-view="settings"]').click();
  await page.locator('[data-settings="site-settings-title"]').click();
  const input=page.locator('#site-url');
  assert.equal(await input.inputValue(),trusted);
  assert.equal(await page.locator('#site-check').count(),0);
  const toggle=page.locator('#site-toggle'), choices=page.locator('#site-choice button');
  const positions = () => page.evaluate(() => ['#site-url', '#site-registry-refresh', '#site-version', '#settings-form button[type=submit]'].map(selector => {
    const { x, y } = document.querySelector(selector).getBoundingClientRect();
    return [x, y];
  }));
  await toggle.scrollIntoViewIfNeeded();
  const initial = await positions();
  await toggle.click();
  assert.deepEqual(await positions(), initial);
  const field = await page.locator('#site-picker').boundingBox();
  const menu = await page.locator('#site-menu').boundingBox();
  assert.ok(Math.abs(field.x - menu.x) < 1 && Math.abs(field.width - menu.width) < 1);
  assert.ok(Math.abs(menu.y - field.y - field.height - 5) < 1 || Math.abs(field.y - menu.y - menu.height - 5) < 1);
  assert.equal(await choices.count(),2);
  assert.match(await choices.first().innerText(),/镜像站.*当前.*推荐/);
  assert.match(await choices.last().innerText(),/跳转入口/);
  await page.keyboard.press('Escape');
  assert.equal(await toggle.evaluate(e=>e===document.activeElement),true);
  assert.deepEqual(await positions(), initial);
  await input.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  assert.equal(await input.inputValue(),other);
  assert.deepEqual(await positions(), initial);
  await page.locator('#site-probe').waitFor();
  await toggle.click();
  await page.locator('#site-batch').click();
  await page.locator('#site-batch:enabled').waitFor();
  assert.deepEqual(await choices.locator('.site-result').evaluateAll(rows => rows.map(row => row.dataset.ok)), ['false','true']);
  assert.deepEqual(await positions(), initial);
  assert.deepEqual(requests,entries.slice(0,2).map(([url])=>[url,'omit','manual']));
  await choices.first().click();
  await page.locator('#site-probe').click();
  await page.locator('#site-network').filter({hasText:'连接检测返回 503'}).waitFor();
  assert.equal(await page.locator('#site-check-source').count(),0);
  await page.route('**/site/check', route => route.abort(), {times: 1});
  await toggle.click();
  await choices.last().click();
  await page.locator('#site-check-result').filter({hasText:'暂时无法核验'}).waitFor();
  assert.equal(await page.locator('#site-check-result').getAttribute('data-status'), '');
  assert.equal(await page.locator('#site-probe').isVisible(), false);
  assert.equal(await page.locator('#settings-form button[type="submit"]').isDisabled(), true);
  await input.fill('https://review.example/');
  await page.locator('#site-review').waitFor();
  const url=new URL(await page.locator('#site-review').getAttribute('href'));
  assert.equal(url.origin+url.pathname,'https://github.com/lyx5710317/zlibraryno-sites/issues/new');
  assert.equal(url.searchParams.get('title'),'申请核验站点 https://review.example');
  assert.match(await page.locator('#site-application').innerText(),/公开/);
  assert.equal(await page.locator('#site-probe').isVisible(),false);
  const save=page.locator('#settings-form button[type="submit"]');
  assert.equal(await save.isDisabled(),true);
  assert.match(await page.locator('#site-application').innerText(),/3 天/);
  assert.equal(await page.locator('#site-application a').last().getAttribute('href'),'https://github.com/lyx5710317/zlibraryno-sites/issues');
  assert.match(await page.locator('.site-caption a').first().getAttribute('href'),/#已核验站点$/);
  for(const address of ['https://catalog.example.evil.example','https://review.example/?secret=1']) {
    await input.fill(address);
    await page.locator('#site-check-result:is([data-status="suspicious"],[data-status="invalid"])').waitFor();
    assert.equal(await page.locator('#site-review').getAttribute('href'),null);
  }
  await input.fill(trusted);
  await page.locator('#site-probe').waitFor();
  await page.locator('#site-registry-refresh').click();
  await page.locator('#site-choice button[data-url="https://added.example"]').waitFor({state:'attached'});
  assert.equal(await choices.count(),2);
  assert.equal(await input.inputValue(),trusted);
  await page.setViewportSize({width:700,height:780});
  await toggle.click();
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
  await page.locator('#site-custom').click();
  assert.equal(await input.evaluate(e=>document.activeElement===e),true);
  await toggle.click();
  await choices.last().click();
  await page.route('**/api/browser/session', route=>route.fulfill({json:{status:'logged-in'}}));
  await page.locator('#settings-recheck').click();
  await page.locator('#settings-account-status').filter({hasText:'已登录'}).waitFor();
  const cancel=page.waitForEvent('dialog').then(async dialog=>{
    assert.match(dialog.message(),/重新登录/);
    await dialog.dismiss();
  });
  await Promise.all([cancel,save.click()]);
  assert.match(await choices.first().innerText(),/当前/);
  const accept=page.waitForEvent('dialog').then(dialog=>dialog.accept());
  await Promise.all([accept,save.click()]);
  await page.unroute('**/api/browser/session');
  await page.waitForFunction(()=>document.querySelector('#site-choice button:last-child').innerText.includes('当前'));
  await page.reload();
  await page.locator('.nav[data-view="settings"]').click();
  await page.locator('[data-settings="site-settings-title"]').click();
  assert.equal(await input.inputValue(),'https://added.example');
  redirecting=true;
  await page.locator('#site-probe').click();
  const switchSite=page.locator('#site-switch');
  await switchSite.waitFor();
  assert.match(await page.locator('#site-network').innerText(),/catalog\.example.*503/);
  assert.doesNotMatch(await page.locator('#site-network').innerText(),/secret/);
  const dismiss=page.waitForEvent('dialog').then(async dialog=>{
    assert.match(dialog.message(),/重新登录/);
    assert.doesNotMatch(dialog.message(),/secret/);
    await dialog.dismiss();
  });
  await Promise.all([dismiss,switchSite.click()]);
  assert.equal(await input.inputValue(),'https://added.example');
  // A local address check may return while the active site in /state is still stale.
  let releaseState;
  const stateGate=new Promise(resolve=>{releaseState=resolve;});
  await page.route('**/api/state', async route=>{await Promise.race([stateGate,new Promise(resolve=>setTimeout(resolve,1500))]); await route.continue();});
  try {
    const checked=page.waitForResponse(res=>res.url().endsWith('/api/site/check') && res.request().postDataJSON()?.site===trusted);
    await Promise.all([page.waitForEvent('dialog').then(dialog=>dialog.accept()),switchSite.click(),checked]);
    await page.locator('#site-choice button:first-child[aria-pressed="true"]').waitFor({state:'attached'});
  } finally {
    releaseState();
  }
  await page.waitForFunction(()=>document.querySelector('#site-choice button:first-child').innerText.includes('当前'));
  await page.unroute('**/api/state');
  assert.equal(await input.inputValue(),trusted);
  assert.equal(await switchSite.isVisible(),false);
  redirecting=false;
  // Use the real protected, persistent browser with local test pages only.
  const open=LibraryProvider.prototype.browser;
  const sessions=new Set(), requestsSeen=[];
  try {
    LibraryProvider.prototype.browser=async function(...args) {
      this.headless=true;
      const context=await open.apply(this,args);
      if(!sessions.has(context)){
        sessions.add(context);
        const target='https://added.example';
        // A cookie scoped to the destination in the old profile must never appear in the new one.
        if(sessions.size===1) await context.addCookies([{name:'fixture',value:'old-profile',url:target}]);
        else assert.equal((await context.cookies(target)).some(cookie=>cookie.name==='fixture'),false);
        await context.route('**/*',async route=>{
          const request=route.request();
          if(!request.isNavigationRequest()) return route.abort();
          requestsSeen.push(request.url());
          return route.fulfill({contentType:'text/html',body:request.url()===trusted+'/'
            ? '<script>location.replace("https://added.example/private?test=secret")</script>'
            : '<p>New homepage</p>'});
        });
      }
      return context;
    };
    const banner=page.locator('#mirror-notice');
    for(const action of ['#mirror-ignore','#mirror-switch']){
      await page.locator('#settings-login').click();
      await banner.waitFor();
      assert.match(await banner.innerText(),/catalog\.example.*added\.example/);
      assert.doesNotMatch(await banner.innerText(),/private|secret/);
      assert.equal(await input.inputValue(),trusted);
      if(action==='#mirror-switch') {
        const [response]=await Promise.all([page.waitForResponse(r=>r.url().endsWith('/api/settings')),
          page.waitForEvent('dialog').then(dialog=>dialog.accept()),page.locator(action).click()]);
        assert.equal(response.status(),200,await response.text());
        await page.waitForFunction(()=>document.querySelector('#site-url').value==='https://added.example');
      } else await page.locator(action).click();
      await banner.waitFor({state:'hidden'});
    }
    assert.deepEqual(requestsSeen,[trusted+'/',trusted+'/']);
    await page.locator('#settings-login').click();
    await page.locator('#settings-login:enabled').waitFor();
    assert.equal(sessions.size,2);
    assert.deepEqual(requestsSeen,[trusted+'/',trusted+'/','https://added.example/']);
  } finally { LibraryProvider.prototype.browser=open; }
  await page.locator('[data-settings="appearance-title"]').click();
  await page.getByRole('radio', { name: 'English' }).check();
  await page.locator('html[lang="en"] #appearance-title:visible').waitFor();
  await page.locator('[data-settings="site-settings-title"]').click();
  await page.route('**/api/site/probe', route => route.fulfill({ json: {
    status: 'verified', network: 'HTTPS 连接正常', networkOk: true,
  } }));
  await toggle.click();
  await page.locator('#site-batch').click();
  await page.locator('#site-batch:enabled').waitFor();
  assert.equal(await choices.locator('.site-result[data-ok="true"]').count(), 2);
  assert.equal(await choices.first().locator('.site-result').textContent(), 'HTTPS connected');
  console.log('PASS desktop: offline address, public disclosure, verified-only probe, mirror confirmation, isolated profiles and redaction');
  if(process.argv.includes('--manager')) {
    manager=spawn(process.execPath,['scripts/site-manager/server.mjs','--no-open'],{windowsHide:true,stdio:['ignore','pipe','inherit']});
    const [chunk]=await once(manager.stdout,'data');
    const link=chunk.toString().trim().split('\n').at(-1);
    const unauth=await fetch(new URL('/load',link),{method:'POST'});
    assert.equal(unauth.status,400);
    await page.route('**/publish',route=>route.abort());
    await page.route('**/requests',route=>route.fulfill({json:{data:[{number:1,origin:'https://review.example'}]}}));
    await page.goto(link);
    await page.route('**/detect',route=>route.fulfill({json:{data:{kind:'redirect',network:'HTTP 302 · 跳转至 https://other.example'}}}));
    await page.locator('#add').click();
    const manual=page.locator('article').last();
    await manual.locator('input').first().fill('https://manual.example');
    await manual.getByText('检测首页').click();
    await manual.getByText(/建议类型为跳转入口/).waitFor();
    assert.equal(await manual.locator('[aria-label="站点类型"]').inputValue(),'redirect');
    await manual.locator('[aria-label="站点类型"]').selectOption('mirror');
    await manual.locator('input[type=checkbox]').check();
    await manual.locator('[aria-label="推荐顺序"]').selectOption('preferred');
    assert.equal(await manual.locator('input[type=checkbox]').isChecked(),false);
    assert.match(await manual.locator('.sample').textContent(),/镜像站.*推荐/);
    await manual.getByText('检测首页').click();
    await manual.locator('.drift').waitFor();
    assert.equal(await manual.locator('[aria-label="站点类型"]').inputValue(),'mirror');
    await manual.getByText('移除草稿').click();
    await page.getByText('加入待审草稿').click();
    const last=page.locator('article').last();
    assert.equal(await last.getByText('检测首页').count(),0);
    assert.equal(await last.locator('input').first().inputValue(),'https://review.example');
    assert.match(await last.locator('input').nth(1).getAttribute('placeholder'),/选填/);
    await page.locator('#review').click();
    await page.locator('#review-status.error').waitFor();
    assert.match(await page.locator('#review-status').innerText(),/逐条人工复核/);
    await last.locator('input[type=checkbox]').check();
    await last.locator('input').last().fill('private fixture');
    await page.locator('#review').click();
    await page.locator('dialog[open]').waitFor();
    assert.match(await page.locator('#changes').textContent(),/维护者人工核验/);
    assert.equal(JSON.parse(await page.locator('#payload').textContent()).sites.at(-1).reviewMethod,'manual');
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
