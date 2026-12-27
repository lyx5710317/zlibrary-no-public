import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { adjacentSearchPages, openSearchPage, searchPageUrl } from '../src/search-page.js';

const first = new URL('https://fixture.example/s/Carroll?extensions[]=epub&languages[]=english&page=1');
const page = n => new URL(`https://fixture.example/s/Carroll?extensions%5B0%5D=epub&languages%5B0%5D=english&page=${n}`);
const links = (...pages) => pages.map(n => ({ url: page(n).href, direction: '' }));

test('filtered page two keeps the website link unchanged and page three retains the same filters', () => {
  const second = adjacentSearchPages(links(1, 2, 3), first, first, 1);
  assert.equal(second.nextPageUrl, page(2).href);
  // Desktop validates against a fresh request, Android passes the indexed landing URL.
  for (const request of [new URL(first.href.replace('page=1', 'page=2')), page(2)]) {
    assert.equal(searchPageUrl(second.nextPageUrl, request).href, page(2).href);
    const third = adjacentSearchPages(links(1, 2, 3), page(2), request, 2);
    assert.equal(third.previousPageUrl, page(1).href);
    assert.equal(third.nextPageUrl, page(3).href);
  }
});

test('aliases compare as the same page, retain a cursor and restore only missing selections', () => {
  const self = page(1);
  self.searchParams.delete('page');
  assert.equal(adjacentSearchPages([{ url: self.href, direction: 'next' }], first, first, 1).hasNext, false);
  const partial = searchPageUrl(new URL('?extensions[0]=epub&cursor=abc%3A2&languages[]=', first).href, page(2));
  assert.deepEqual([...partial.searchParams], [['extensions[0]', 'epub'], ['cursor', 'abc:2'], ['languages[]', 'english']]);
  assert.equal(searchPageUrl(new URL('?page=3&extensions[]=epub&languages[]=english', first).href, page(2)).searchParams.has('languages[0]'), false);
});

test('unexpected, conflicting, duplicate and off-site filters are rejected', () => {
  for (const bad of ['extensions[0]=pdf', 'languages[0]=chinese', 'extensions[1]=epub', 'languages[0]=english&languages[]=english',
    'extensions[]=epub&extensions[0]=pdf', 'languages[0]=english&languages[0]=english', 'extensions=pdf', 'yearFrom=2024']) {
    assert.equal(searchPageUrl(new URL('?page=2&' + bad, first).href, first), null, bad);
  }
  assert.equal(searchPageUrl(page(2).href, new URL('https://fixture.example/s/Carroll')), null);
  assert.equal(searchPageUrl(page(2).href.replace('fixture.example', 'other.example'), first), null);
  assert.equal(searchPageUrl(page(2).href.replace('Carroll', 'Other'), first), null);
});

test('transient search 503 waits for the matching document, without repeating the request', async () => {
  const tab = new EventEmitter();
  tab.mainFrame = () => tab;
  tab.url = () => first.href;
  const doc = (code, url = first.href, frame = tab) => ({
    status: () => code, url: () => url, frame: () => frame,
    request: () => ({ isNavigationRequest: () => true })
  });
  const unavailable = doc(503);
  let calls = 0;
  let next;
  tab.goto = async () => {
    calls++;
    tab.emit('response', unavailable);
    tab.emit('domcontentloaded');
    if (next) {
      tab.emit('response', next);
      tab.emit('domcontentloaded');
    }
    return unavailable;
  };
  for (next of [null, doc(200, first.href, {}), doc(200, 'https://other.example/s/Carroll'), doc(200, 'https://fixture.example/s/Other')]) {
    assert.equal(await openSearchPage(tab, first.href, undefined, 10), unavailable);
  }
  for (next of [doc(200), doc(403)]) {
    assert.equal(await openSearchPage(tab, first.href), next);
  }
  assert.equal(calls, 6);
  assert.deepEqual(tab.eventNames(), []);
  const abort = new AbortController();
  next = null;
  const pending = openSearchPage(tab, first.href, abort.signal);
  abort.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.deepEqual(tab.eventNames(), []);
});
