// Serve fixtures entirely in Playwright. Never launch the maintainer service or connect to GitHub.
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { manualSource, prepare } from './site-manager/review.mjs';

const browser=await chromium.launch({channel:process.env.BROWSER_CHANNEL || 'chrome',headless:true});
try {
  const page=await browser.newPage({viewport:{width:700,height:640}});
  page.setDefaultTimeout(4000);
  const manifest={version:2,updatedAt:'2026-01-01',expiresAt:'2027-01-01',sites:
    Array.from({length:30},(_,i)=>({origin:'https://site'+i+'.example',status:'verified',
      reviewedAt:'2026-01-01',source:manualSource,reviewMethod:'manual',kind:'mirror',priority:'normal'}))};
  const registry={version:manifest.version,entries:new Map(manifest.sites.map(item=>[item.origin,item]))};
  const errors=[];
  let saved;
  page.on('pageerror',e=>errors.push(e.message));
  await page.route('**/*',async route=>{
    const req=route.request();
    const {origin,pathname}=new URL(req.url());
    if(origin==='http://127.0.0.1:9876') {
      if(['/', '/app.css', '/app.js'].includes(pathname)) {
        return route.fulfill({path:fileURLToPath(new URL('./site-manager'+(pathname==='/'?'/index.html':pathname),import.meta.url))});
      }
      const reply=data=>route.fulfill({json:{data}});
      if (pathname==='/load') return reply({manifest,updatedAt:manifest.updatedAt,notes:{},sha:'fixture'});
      if (pathname==='/requests') return reply([]);
      if (pathname==='/notes') return reply(saved=req.postDataJSON());
      if (pathname==='/preview') {
        if(req.postData().includes('private-note')) errors.push('Private note included in preview request');
        try { return reply(prepare(registry,req.postDataJSON(),'2026-02-01')); }
        catch (err) { return route.fulfill({status:400,json:{error:err.message}}); }
      }
    }
    errors.push('Unexpected request '+req.url());
    await route.abort();
  });
  await page.goto('http://127.0.0.1:9876/#fixture');
  const editor=page.locator('article:visible');
  const check=editor.locator('input[type=checkbox]');
  await editor.locator('[aria-label="状态"]').selectOption('revoked');
  await check.check();
  await page.locator('#directory button').nth(1).click();
  await editor.locator('[aria-label="推荐顺序"]').selectOption('preferred');
  await check.check();
  await page.click('#add');
  await editor.locator('[aria-label="HTTPS 站点首页"]').fill('https://NEW.example/');
  await editor.locator('input').last().fill('private-note');
  await page.click('#save');
  await page.locator('#notes-status').filter({hasText:'保存在本机'}).waitFor();
  assert.deepEqual(saved,{'https://new.example':'private-note'});
  await page.fill('#expiry','2028-04-01');
  await page.click('#review');
  await page.locator('#review-status.error').filter({hasText:'逐条人工复核'}).waitFor();
  assert.equal(await page.locator('#preview').isVisible(),false);
  await check.check();
  await page.click('#review');
  await page.waitForSelector('#preview[open]');
  assert.match(await page.innerText('#change-count'),/新增 1.*变更 1.*撤销 1/);
  assert.match(await page.innerText('#expiry-change'),/2027-01-01 → 2028-04-01/);
  assert.match(await page.innerText('#changes'),/普通 → 推荐/);
  assert.doesNotMatch(await page.textContent('#preview'),/private-note/);
  assert.equal(await page.evaluate(()=>document.activeElement.id),'cancel');
  await page.click('#full-preview summary');
  assert.equal(JSON.parse(await page.textContent('#payload')).sites.length,31);
  assert.equal(await page.locator('#publish').evaluate(button=>button.getBoundingClientRect().bottom<=innerHeight),true);
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('#preview').isVisible(),false);
  assert.equal(await check.isChecked(),true);
  await editor.locator('[aria-label="HTTPS 站点首页"]').fill('https://SITE1.example/');
  await page.click('#save');
  await page.locator('#notes-status.error').filter({hasText:'地址重复'}).waitFor();
  assert.deepEqual(saved,{'https://new.example':'private-note'});
  assert.deepEqual(errors,[]);
  console.log('PASS: local notes, manual review, change summary, full public JSON and cancel. No network or publication.');
} finally {
  await browser.close();
}
