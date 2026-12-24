import { chromium } from 'playwright-core';
import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';

const script = await readFile(new URL('../android/app/src/main/assets/login-layout.js', import.meta.url), 'utf8');
const accessScript = (await readFile(new URL('../src/site-access.js', import.meta.url), 'utf8')).replace(/^export /m, '');
const browser = await chromium.launch({ channel: 'chrome', headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 392, height: 720 }, isMobile: true, hasTouch: true });
  const site = 'https://library.example';
  const html = `
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <style>
      #zlibrary-modal-auth {position:fixed;top:-220px;transform:translateY(-50%);background:white}
      #loginForm {padding:36px 16px 130px}
      input,button {display:block;padding:12px;margin:10px}
    </style>
    <a href="https://other.example/login">登录</a>
    <button id="entry" onclick="document.querySelector('#zlibrary-modal-auth').hidden=false">登录</button>
    <section hidden id="zlibrary-modal-auth">
      <div id="auth_modal_login"><form id="loginForm" onsubmit="window.submitted=true;return false">
        <input type="email"><input type="password"><button>登录</button>
      </form></div>
    </section>`;
  await page.route('**/*', route => route.request().url() === site + '/'
    ? route.fulfill({ contentType: 'text/html', body: html }) : route.abort());
  const arrange = (open, target = site, status = 200) => page.evaluate(`(() => {
    ${accessScript}
    return accessScreen(document.title, document.body.innerText, ${status}) || (${script})(${JSON.stringify(target)},${open});
  })()`);
  await page.goto(site);
  await page.locator('body').evaluate(body => body.prepend('即将前往 library.example 无法授权此次访问。'));
  assert.equal(await arrange(true), 'denied');
  assert.equal(await page.locator('#loginForm').isVisible(), false);
  await page.goto(site);
  assert.equal(await arrange(true, site, 403), 'denied');
  await page.evaluate(() => { document.title = 'Just a moment | DiamWall'; });
  assert.equal(await arrange(true, site, 403), 'verification');
  for (const direct of [false, true]) {
    await page.goto(site);
    assert.equal(await arrange(true, 'https://other.example'), 'blocked');
    assert.equal(await arrange(false), 'ready');
    assert.equal(await page.locator('#loginForm').isVisible(), false);
    if (direct) assert.equal(await arrange(true), 'opened');
    else await page.locator('#entry').click();
    await page.setViewportSize({ width: 360, height: 235 });
    for (const input of await page.locator('#loginForm input').all()) {
      await input.focus();
      await page.evaluate(() => new Promise(requestAnimationFrame));
      assert.ok(await input.evaluate(el => {
        const r = el.getBoundingClientRect();
        return r.top >= 0 && r.bottom <= innerHeight && document.elementFromPoint(r.x + 10, r.y + 10) === el;
      }));
    }
    assert.equal(await arrange(true), 'visible');
    assert.equal(await page.locator('#zlibraryno-login-layout').count(), 1);
    assert.equal(await page.evaluate(() => !!window.submitted), false);
    await page.locator('#zlibrary-modal-auth').evaluate(el => { el.hidden = true; });
    await page.locator('#entry').evaluate(el => el.remove());
    assert.equal(await arrange(true), 'missing');
    assert.equal(page.url(), site + '/');
  }
  console.log('Android login layout passed both entry points, keyboard resize, origin and submit checks');
} finally {
  await browser.close();
}
