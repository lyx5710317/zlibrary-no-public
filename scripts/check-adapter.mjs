// Browser adapter contract checks against local fixtures, not the real website.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { LibraryProvider } from '../src/provider.js';
const dir = await mkdtemp(path.join(os.tmpdir(), 'zlib-adapter-'));
const provider = new LibraryProvider({ getSettings: () => ({ site: 'https://fixture.example', browser: 'chrome' }), dataDir: dir, demo: false, headless: true });
try {
  const context = await provider.browser();
  const requests = [];
  const fixtureReference = 'DW-TEST-A123-B456-C789';
  await context.route('**/*', route => route.abort());
  await context.route('https://fixture.example/**', async route => {
    const url = new URL(route.request().url()); requests.push(url);
    if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: '<title>Books</title><a href="/logout">Logout</a>' });
    if (url.pathname.startsWith('/s/')) {
      const query = decodeURIComponent(url.pathname.slice(3));
      if (query === 'challenge') return route.fulfill({ contentType: 'text/html', body: '<title>Just a moment | DiamWall</title><body>Verify you are human</body>' });
      if (query === 'denied') return route.fulfill({ contentType: 'text/html', body: '<title>Access Denied | DiamWall</title><body>Denied</body>' });
      if (query === 'denied-zh') return route.fulfill({ contentType: 'text/html; charset=utf-8', body: `
        <title>正在打开 fixture.example | DiamWall</title>
        <body>即将前往 fixture.example 无法授权此次访问。如需访问，请联系该网站并提供此参考编号。
        参考编号 <span>${fixtureReference}</span></body>` });
      if (query === 'login-form') return route.fulfill({ status: 401, contentType: 'text/html',
        body: '<form action="/login"><input type="password"></form>' });
      if (query === 'server-unavailable') return route.fulfill({ status: 503, contentType: 'text/html', body: '<body>Temporarily unavailable</body>' });
      if (query === 'empty') return route.fulfill({ contentType: 'text/html', body: '<body>No books found</body>' });
      if (query === '优绩主义的危机') return route.fulfill({ contentType: 'text/html', body: `<a>书籍 (0)</a><div id="searchResultBox"><div class="notFound">按照您的查询，没有找到任何信息。</div><div class="book-item resItemBoxBooks" hidden><z-bookcard href="/book/empty-detail/hash" title="优绩主义的危机" extension="epub"></z-bookcard></div></div>` });
      if (query === 'legacy') return route.fulfill({ contentType: 'text/html', body: `<z-bookcard href="/book/navigation/hash" title="Outside Results"></z-bookcard><div id="searchResultBox"><section style="display:none"><z-bookcard href="/book/hidden/hash" title="Hidden Card"></z-bookcard></section><div class="book-item"><a aria-hidden="true" href="/book/hidden-link/hash">Hidden Link</a><a href="/book/legacy/hash">Legacy Result</a></div></div>` });
      if (query === 'mixed') {
        if (url.searchParams.get('cursor') === 'second:cursor') return route.fulfill({ contentType: 'text/html', body: `
          <main id="searchResultBox"><z-bookcard href="/book/second/hash" title="Second Page"></z-bookcard></main>
          <div class="pagination"><a rel="prev" href="/s/mixed">Previous Page</a><span aria-disabled="true"><a rel="next" href="?cursor=disabled">Next</a></span></div>` });
        return route.fulfill({ contentType: 'text/html', body: `
          <aside><z-bookcard href="/book/outside/hash" title="Outside Results"></z-bookcard></aside>
          <main id="searchResultBox" aria-busy="true">
            <div class="book-item"><z-bookcard href="/book/mixed-1/hash/modern" title="First Modern" author=" " extension="epub"></z-bookcard></div>
            <div class="resItemBox" title=" " author=" "><h3><a href="/book/mixed-2/hash">Legacy Result</a></h3><span class="authors">Legacy Author</span></div>
            <div class="book-item"><a href="/book/mixed-1/hash/duplicate">Duplicate book title</a><span class="authors">Merged Author</span></div>
            <z-bookcard href="https://foreign.example/book/not-local/hash" title="Foreign Results"></z-bookcard>
            <z-bookcard hidden href="/book/hidden/hash" title="Hidden Card"></z-bookcard>
          </main>
          <div class="pagination"><a rel="next" href="https://foreign.example/s/mixed?page=2">Foreign</a><a rel="next" href="/s/another?page=2">Other Search</a><a rel="next" href="?page=2&extensions[]=pdf">Other Format</a><a rel="next" href="/s/mixed">Self Link</a><a rel="next" href="?page=99">Wrong Page</a></div>
          <z-pagination></z-pagination>
          <script>
            setTimeout(() => {
              const results = document.querySelector('#searchResultBox');
              results.insertAdjacentHTML('beforeend', '<z-bookcard href="/book/mixed-3/hash" title="Delayed Result"></z-bookcard>');
              const pagination = document.querySelector('z-pagination').attachShadow({ mode: 'open' });
              pagination.innerHTML = '<button data-href="?cursor=second%3Acursor" aria-label="Next page">Next</button>';
              results.setAttribute('aria-busy', 'false');
            }, 1050);
          </script>` });
      }
      if (query === 'incomplete') return route.fulfill({ contentType: 'text/html', body: `<main id="searchResultBox"><z-bookcard href="/book/valid/hash" title="Readable Book"></z-bookcard><z-bookcard href="/book/missing-title/hash"></z-bookcard></main>` });
      return route.fulfill({ contentType: 'text/html', body: `<body><div class="book-item"><z-bookcard href="/book/1/hash" title="Fixture Book" author="Test Author" year="2020" language="english" extension="epub" filesize="1 MB"><img src="/placeholder.gif" data-src="https://covers.example/real-cover.jpg"></z-bookcard></div><z-bookcard href="/book/1/hash" title="duplicate"></z-bookcard><div class="pagination"><a href="?page=1">1</a><a href="?page=3">3</a></div></body>` });
    }
    if (url.pathname === '/book/empty-detail/hash') return route.fulfill({ status: 204 });
    if (url.pathname === '/book/metadata/hash') return route.fulfill({ contentType: 'text/html; charset=utf-8', body: `
      <script type="application/ld+json">{ malformed data }</script>
      <script type="application/ld+json">{"@graph":[
        {"@type":"Book","url":"/book/related/hash","description":"Related book"},
        {"@type":["CreativeWork","Book"],"url":"/book/metadata/updated-slug",
        "description":"<p>First &amp; second.</p><p>Another paragraph.</p>",
        "publisher":{"@type":"Organization","name":"Fixture Press"},"isbn":"ISBN-13: 978-1-4028-9462-6",
        "author":[{"name":"Author, First"},{"name":"作家乙"},{"name":"作家乙"}]}
      ]}</script><body><a href="/dl/1/hash">Download</a></body>` });
    if (url.pathname === '/book/metadata-dom/hash') return route.fulfill({ contentType: 'text/html; charset=utf-8', body: `
      <z-bookcard><div class="book-description">Wrong book</div></z-bookcard>
      <div class="resItemBox"><p class="book-description">Unrelated recommendation</p></div>
      <div inert><p class="book-description">Inactive description</p></div>
      <main class="bookDetailsBox resItemBox">
        <p class="book-description" hidden>Hidden description</p>
        <p class="book-description" style="display:none">Also hidden</p>
        <div class="property_publisher"><span class="property_value">出版社示例</span></div>
        <meta itemprop="isbn" content="0-8044-2957-X">
        <div itemprop="author"><a href="/author/example" itemprop="name">作者示例</a></div>
        <a href="/dl/1/hash">Download</a>
      </main><p class="book-description">Description from the visible detail.</p>` });
    if (url.pathname === '/book/reader-only/hash') return route.fulfill({ contentType: 'text/html', body: '<body><a class="btn dlButton reader-link" target="_blank" href="/read/only?download_location=/dl/1/hash">线上阅读</a></body>' });
    if (url.pathname.startsWith('/book/gateway')) return route.fulfill({ contentType: 'text/html', body: `<a class="addDownloadedBook" ${url.pathname.includes('popup') ? 'target="_blank"' : ''} href="/dl/gateway${url.pathname.includes('522') ? 522 : 504}">Download</a>` });
    if (url.pathname.startsWith('/book/')) return route.fulfill({ contentType: 'text/html', body: '<body><a class="btn btn-primary dlButton reader-link" target="_blank" href="/read/1?download_location=/dl/1/hash">线上阅读</a><a class="btn btn-default dlButton addDownloadedBook" href="/dl/1/hash">epub, 1 MB</a></body>' });
    if (/^\/dl\/gateway(?:504|522)$/.test(url.pathname)) return route.fulfill({ status: Number(url.pathname.slice(-3)), contentType: 'text/html', body: '<title>Gateway time-out</title><h1>Gateway time-out</h1>' });
    if (url.pathname.startsWith('/dl/')) return route.fulfill({ headers: { 'content-type': 'application/epub+zip', 'content-disposition': 'attachment; filename="fixture.epub"' }, body: Buffer.from('Fixture download payload, not an ebook.') });
    return route.fulfill({ status: 404, body: 'not found' });
  });
  const result = await provider.search('Fixture', { format: 'EPUB', language: 'english', yearFrom: '2000', yearTo: '2025' }, 2);
  console.log('PASS: search fixture');
  assert.equal(result.books.length, 1);
  assert.equal(result.books[0].title, 'Fixture Book');
  assert.equal(result.books[0].format, 'EPUB');
  assert.equal(result.books[0].cover, 'https://covers.example/real-cover.jpg');
  assert.equal(result.hasNext, true);
  assert.equal(new URL(result.nextPageUrl).searchParams.get('page'), '3');
  assert.equal(new URL(result.previousPageUrl).searchParams.get('page'), '1');
  assert.equal(result.warning, '');
  assert.equal(requests[0].searchParams.get('page'), '2');
  assert.equal(requests[0].searchParams.get('extensions[]'), 'epub');
  assert.equal(requests[0].searchParams.get('yearFrom'), '2000');
  const mixedFilters = { format: 'EPUB' };
  const mixed = await provider.search('mixed', mixedFilters);
  assert.deepEqual(mixed.books.map(book => book.title), ['First Modern', 'Legacy Result', 'Delayed Result']);
  assert.equal(mixed.books[0].author, 'Merged Author');
  assert.equal(mixed.books[1].author, 'Legacy Author');
  assert.equal(mixed.warning, '');
  assert.equal(new URL(mixed.nextPageUrl).searchParams.get('cursor'), 'second:cursor');
  const second = await provider.search('mixed', mixedFilters, 2, { pageUrl: mixed.nextPageUrl });
  assert.deepEqual(second.books.map(book => book.title), ['Second Page']);
  assert.equal(second.hasNext, false);
  assert.equal(new URL(second.previousPageUrl).searchParams.get('page'), null);
  assert.equal(new URL(second.previousPageUrl).searchParams.get('extensions[]'), 'epub');
  assert.ok(requests.some(url => url.searchParams.get('cursor') === 'second:cursor' && url.searchParams.get('extensions[]') === 'epub'));
  assert.deepEqual((await provider.search('mixed', mixedFilters, 1, { pageUrl: second.previousPageUrl })).books, mixed.books);
  const incomplete = await provider.search('incomplete', {});
  assert.deepEqual(incomplete.books.map(book => book.title), ['Readable Book']);
  assert.equal(incomplete.incomplete, true);
  assert.match(incomplete.warning, /尚未完整载入/);
  await assert.rejects(() => provider.search('server-unavailable', {}), /HTTP 503。书源暂时无法服务/);
  assert.equal((await provider.search('auth', {})).books[0].title, 'Fixture Book', 'Search keywords that resemble a login path must still be searchable');
  console.log('PASS: mixed and delayed results, real page links, retained filters, and incomplete results warning');
  assert.deepEqual(await provider.bookDetails('https://fixture.example/book/metadata/hash'), {
    description: 'First & second.\nAnother paragraph.', publisher: 'Fixture Press', isbn: '9781402894626', authors: ['Author, First', '作家乙'],
  });
  assert.deepEqual(await provider.bookDetails('https://fixture.example/book/metadata-dom/hash'), {
    description: 'Description from the visible detail.', publisher: '出版社示例', isbn: '080442957X', authors: ['作者示例'],
  });
  assert.deepEqual(await provider.bookDetails(result.books[0].url), {});
  assert.deepEqual(await provider.bookDetails('https://fixture.example/book/empty-detail/hash'), {});
  await assert.rejects(provider.bookDetails('https://foreign.example/book/metadata/hash'), /只能处理当前站点/);
  assert.ok(requests.every(url => !/^\/(?:dl|read)\//.test(url.pathname)), 'Opening details must never start a download or open the reader');
  assert.ok(!provider.recoveryPage, 'Opening details must not leave a page open for manual recovery');
  assert.equal(provider.active, 0);
  console.log('PASS: read-only details use structured metadata and visible page fields');
  const download = await provider.download(result.books[0], dir, new AbortController().signal, () => {});
  console.log('PASS: file saved');
  assert.equal(download.filename, 'Fixture Book(Test Author)-2020.epub');
  assert.equal(await readFile(path.join(dir, download.filename), 'utf8'), 'Fixture download payload, not an ebook.');
  assert.ok(!requests.some(url => url.pathname.startsWith('/read/')), 'Must never open the online reader, even when it precedes the download link');
  const falseMatch = await provider.search('优绩主义的危机', {});
  assert.deepEqual(falseMatch.books, []);
  assert.equal(falseMatch.hasNext, false);
  assert.equal(falseMatch.warning, '');
  assert.deepEqual((await provider.search('legacy', {})).books.map(book => book.title), ['Legacy Result']);
  await assert.rejects(provider.download({ ...result.books[0], url: 'https://fixture.example/book/empty-detail/hash' }, dir, new AbortController().signal, () => {}), {
    message: /该版本详情页无内容/,
    httpStatus: 204,
    downloadStage: 'starting',
  });
  console.log('PASS: zero-result page ignores hidden cards, legacy results ignore hidden and external cards, HTTP 204 gives an actionable download failure');
  await assert.rejects(() => provider.download({ ...result.books[0], url: 'https://fixture.example/book/reader-only/hash' }, dir, new AbortController().signal, () => {}), /已排除线上阅读/);
  assert.ok(!requests.some(url => url.pathname.startsWith('/read/')), 'Reader-only pages must fail without clicking anything');
  for (const kind of ['gateway', 'gateway-popup', 'gateway522', 'gateway522-popup']) {
    const status = kind.includes('522') ? 522 : 504;
    console.log(`Checking HTTP ${status}: ${kind}`);
    const started = Date.now();
    await assert.rejects(() => provider.download({ ...result.books[0], url: `https://fixture.example/book/${kind}/hash` }, dir, new AbortController().signal, () => {}), new RegExp(`HTTP ${status}`));
    assert.ok(Date.now() - started < 15000, 'HTTP errors must not wait for the 90-second download timeout');
  }
  await assert.rejects(() => provider.search('denied', {}), /拒绝/);
  // Simulate the visible-session lifecycle while keeping the test browser headless.
  provider.visible = true;
  await context.addCookies([{ name: 'fixture_session', value: 'logged-in', url: 'https://fixture.example' }]);
  const deniedCount = requests.length;
  await assert.rejects(() => provider.search('denied', {}), { code: 'SITE_ACCESS_DENIED' });
  assert.equal(requests.length, deniedCount + 1);
  assert.equal((await provider.login()).status, 'logged-in');
  assert.deepEqual(requests.slice(deniedCount + 1).map(url => url.href), ['https://fixture.example/']);
  const home = provider.loginPage;
  // The user dismisses the previous notice and tries a different query while signed in.
  await context.pages().find(page => new URL(page.url()).pathname === '/s/denied').close();
  let noticeId;
  await assert.rejects(provider.search('denied-zh', {}), error => {
    assert.equal(error.code, 'SITE_ACCESS_DENIED');
    noticeId = error.noticeId;
    assert.ok(noticeId);
    assert.doesNotMatch(JSON.stringify([error.message, error, provider.sessionStatus()]), /DW-TEST|fixture\.example|denied-zh/);
    return true;
  });
  const noticeCount = requests.length;
  assert.equal(provider.sessionStatus().searchAccess, 'denied');
  assert.equal(await provider.diagnoseSession(), 'logged-in');
  assert.equal(await provider.showSearchNotice(noticeId), true);
  const notice = context.pages().find(page => new URL(page.url()).pathname === '/s/denied-zh');
  assert.equal(await notice.locator('span').innerText(), fixtureReference);
  assert.equal((await provider.login()).status, 'logged-in');
  assert.equal(provider.loginPage, home);
  assert.equal(requests.length, noticeCount, 'Showing the notice and returning to the homepage must not replay either request');
  await assert.rejects(() => provider.search('challenge', {}), { code: 'SITE_VERIFICATION_REQUIRED' });
  const retained = provider.recoveryPage;
  assert.ok(retained && !retained.isClosed(), 'Blocked search page must remain open for the user');
  const requestCount = requests.length;
  await provider.login();
  assert.equal(provider.context, context, 'Login and search must share the same browser context');
  assert.equal(requests.length, requestCount, 'Opening login must not navigate away from a manual challenge');
  await retained.setContent('<title>Books</title><z-bookcard href="/book/2/verified" title="Verified Book" extension="pdf"></z-bookcard>');
  const recovered = await provider.search('challenge', {});
  assert.equal(recovered.books[0].title, 'Verified Book');
  assert.equal(requests.length, requestCount, 'Retry should read the manually recovered page without reloading');
  assert.equal(provider.sessionStatus().searchAccess, null);
  assert.equal(await provider.diagnoseSession(), 'logged-in');
  await assert.rejects(provider.search('login-form', {}), { code: 'LOGIN_REQUIRED' });
  const loginForm = provider.recoveryPage;
  const formCount = requests.length;
  await assert.rejects(provider.search('login-form', {}), { code: 'LOGIN_REQUIRED' });
  assert.equal(provider.recoveryPage, loginForm);
  assert.equal(await loginForm.locator('input[type="password"]').isVisible(), true);
  assert.equal(requests.length, formCount, 'Retry must preserve the in-place login form without reloading');
  await loginForm.close();
  assert.equal(await provider.diagnoseSession(), 'logged-in');
  assert.equal((await context.cookies()).find(c => c.name === 'fixture_session').value, 'logged-in');
  assert.deepEqual((await provider.search('empty', {})).books, []);
  console.log('PASS: Chrome extraction, metadata, deduplication, filter URL, pagination, download event + saveAs, preserved blocked page, login/search shared session, retry after manual recovery without reload, empty search. Fixtures only; live website remains unverified.');
} finally { await provider.close(); await rm(dir, { recursive: true, force: true }); }
