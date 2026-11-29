import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { LibraryProvider } from '../src/provider.js';
import { startLibrary } from '../src/server.js';

async function fixture() {
  const temp = await realpath(tmpdir());
  const dataDir = await mkdtemp(path.join(temp, 'zlibrary-lifecycle-'));
  return {
    options: { demo: true, dataDir, defaultDirectory: path.join(dataDir, 'books') },
    async remove() {
      assert.equal(path.dirname(await realpath(dataDir)), temp);
      await rm(dataDir, { recursive: true, force: true });
    },
  };
}

test('shutdown closes the browser before waiting for an in-flight search', { timeout: 8000 }, async t => {
  const { options, remove } = await fixture();
  const entered = Promise.withResolvers();
  const pending = Promise.withResolvers();
  t.mock.method(LibraryProvider.prototype, 'search', () => {
    entered.resolve();
    return pending.promise;
  });
  const closeBrowser = LibraryProvider.prototype.close;
  const close = t.mock.method(LibraryProvider.prototype, 'close', async function (options) {
    if (options?.shutdown) pending.resolve({ books: [] });
    return closeBrowser.call(this, options);
  });
  let service;
  let search;
  try {
    service = await startLibrary(options);
    search = fetch(new URL('/api/search', service.origin), {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-local-client': '1' },
      body: JSON.stringify({ query: 'Example' }), signal: AbortSignal.timeout(3000),
    }).catch(() => null);
    await Promise.race([entered.promise, search.then(() => { throw new Error('Search did not reach the provider.'); })]);
    const signal = AbortSignal.timeout(3000);
    await Promise.race([service.close(), new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    })]);
    assert.equal(close.mock.calls.some(call => call.arguments[0]?.shutdown === true), true);
  } finally {
    pending.resolve({ books: [] });
    await service?.close();
    await search;
    await remove();
  }
});

test('a damaged optional website booklist leaves the service and the saved file available', async () => {
  const { options, remove } = await fixture();
  const booklist = path.join(options.dataDir, 'website-booklist.json');
  const damaged = '{"books":';
  let service;
  try {
    await writeFile(booklist, damaged);
    service = await startLibrary(options);
    const state = await fetch(new URL('/api/state', service.origin));
    assert.equal(state.status, 200);
    assert.equal((await state.json()).websiteBooklist, null);
    assert.equal(await readFile(booklist, 'utf8'), damaged);
  } finally {
    await service?.close();
    await remove();
  }
});

test('an unavailable saved download directory does not block opening the app or changing settings', async () => {
  const { options, remove } = await fixture();
  const unavailable = path.join(options.dataDir, 'detached-drive');
  const downloadDirectory = path.join(unavailable, 'books');
  let service;
  try {
    await writeFile(unavailable, 'A disconnected path surrogate');
    await writeFile(path.join(options.dataDir, 'settings.json'), JSON.stringify({
      site: 'https://library.example', downloadDirectory,
    }));
    service = await startLibrary(options);
    assert.equal(service.directory, downloadDirectory);
    const changed = await fetch(new URL('/api/settings', service.origin), {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-local-client': '1' },
      body: JSON.stringify({ downloadDirectory: options.defaultDirectory }),
    });
    assert.equal(changed.status, 200);
    assert.equal(service.directory, options.defaultDirectory);
  } finally {
    await service?.close();
    await remove();
  }
});
