import assert from 'node:assert/strict';
import http from 'node:http';
import { chromium } from 'playwright-core';
import { createSiteNavigation } from '../src/site-navigation.js';

async function serve(handler) {
  const server = http.createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { origin: `http://127.0.0.1:${server.address().port}`, close: () => {
    server.closeAllConnections();
    return new Promise(resolve => server.close(resolve));
  } };
}

let targetHits = 0;
const other = await serve((request, response) => { targetHits++; response.end('untrusted'); });
const source = await serve((request, response) => {
  if (request.url === '/redirect' || request.url === '/local-redirect') {
    response.writeHead(302, { location: request.url === '/redirect' ? other.origin : '/' });
    return response.end();
  }
  response.setHeader('Content-Type', 'text/html; charset=utf-8');
  response.end(`<title>Trust fixture</title>
    <a href="${other.origin}/popup" target="_blank">Unexpected popup</a>
    <a href="/redirect" target="_blank">Redirecting popup</a>
    <button onclick="location.assign('${other.origin}/script')">Script navigation</button>
    <form action="${other.origin}/external-form" method="post">
      <input name="fixture" value="example"><button>Cross-site form</button>
    </form>`);
});
let browser;
try {
  browser = await chromium.launch({ channel: 'chrome', headless: true });
  const context = await browser.newContext({ serviceWorkers: 'block' });
  const blocked = [];
  const guard = await createSiteNavigation(context, url => new URL(url).origin === source.origin, url => blocked.push(url));
  async function newPage() {
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    await guard.protect(page);
    return page;
  }
  let page = await newPage();
  await page.goto(source.origin + '/local-redirect');
  assert.equal(await page.title(), 'Trust fixture');
  await assert.rejects(page.goto(source.origin + '/redirect'), /ERR_BLOCKED_BY_CLIENT/);
  assert.equal(guard.wasBlocked(page), true);
  assert.deepEqual(blocked, [other.origin + '/']);
  assert.equal(targetHits, 0);
  for (const [name, url] of [['Unexpected popup', other.origin + '/popup'], ['Redirecting popup', source.origin + '/redirect']]) {
    await page.close();
    page = await newPage();
    await page.goto(source.origin);
    await Promise.all([
      context.waitForEvent('requestfailed', { timeout: 5000, predicate: request => request.url() === url }),
      page.getByRole('link', { name, exact: true }).click(),
    ]);
    assert.equal(targetHits, 0);
  }
  for (const [name, endpoint] of [['Script navigation', '/script'], ['Cross-site form', '/external-form']]) {
    await page.close();
    page = await newPage();
    await page.goto(source.origin);
    await Promise.all([
      page.waitForEvent('requestfailed', { predicate: request => request.url() === other.origin + endpoint }),
      page.getByRole('button', { name }).click(),
    ]);
    assert.equal(guard.wasBlocked(page), true);
    assert.equal(blocked.at(-1), endpoint === '/script' ? other.origin + endpoint : null);
    assert.equal(targetHits, 0);
  }
  console.log('PASS: same-origin redirects work, and the untrusted server received no requests from redirects, scripts, forms, or popups.');
} finally {
  await browser?.close();
  await Promise.all([source.close(), other.close()]);
}
