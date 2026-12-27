import { setTimeout as delay } from 'node:timers/promises';
import { extractBooksDom } from './book-extract.js';

// The site switches from [] in a new search to [0] on pager links.
// These are aliases for one selection. Sending both can produce a false empty page.
const searchFilters = [
  ['extensions[]', 'extensions[0]'], ['languages[]', 'languages[0]'], ['yearFrom'], ['yearTo'],
];

function supportedFilterKeys(params) {
  for (const key of params.keys()) {
    if (/^(extensions|languages)(?:$|\[)/.test(key) && !/^(extensions|languages)\[0?\]$/.test(key)) return false;
  }
  return true;
}

export function sameSearchPath(url, search) {
  try {
    const keyword = pathname => {
      const match = pathname.match(/^\/s\/([^/]+)\/?$/);
      return match ? decodeURIComponent(match[1]) : null;
    };
    const expected = keyword(search.pathname);
    return url.origin === search.origin && !url.username && !url.password
      && expected !== null && keyword(url.pathname) === expected;
  } catch { return false; }
}

export function searchPageUrl(value, search) {
  if (typeof value !== 'string' || !value || value.length > 8192) return null;
  let url;
  try { url = new URL(value); } catch { return null; }
  if (!sameSearchPath(url, search)) return null;
  if (!supportedFilterKeys(search.searchParams) || !supportedFilterKeys(url.searchParams)) return null;
  for (const keys of searchFilters) {
    const expected = keys.flatMap(key => search.searchParams.getAll(key)).filter(Boolean);
    const supplied = keys.flatMap(key => url.searchParams.getAll(key)).filter(Boolean);
    if (expected.length > 1 || supplied.length > 1 || (supplied.length && supplied[0] !== expected[0])) return null;
    // Preserve the site's spelling and cursor. Only fill in omitted filters.
    const activeKey = keys.find(key => url.searchParams.getAll(key).some(Boolean)) || keys[0];
    for (const key of keys) {
      if (key !== activeKey && url.searchParams.has(key)) url.searchParams.delete(key);
    }
    if (!expected.length) {
      if (url.searchParams.has(activeKey)) url.searchParams.delete(activeKey);
    } else if (url.searchParams.getAll(activeKey).length !== 1 || !supplied.length) {
      url.searchParams.set(activeKey, expected[0]);
    }
  }
  url.hash = '';
  return url;
}

export function adjacentSearchPages(links, landing, search, pageNumber) {
  const numericPage = url => /^\d+$/.test(url.searchParams.get('page') || '') ? Number(url.searchParams.get('page')) : null;
  const canonical = url => {
    const params = new URLSearchParams(url.search);
    for (const [key, indexed] of searchFilters) {
      if (indexed && params.has(indexed)) {
        params.set(key, params.get(indexed));
        params.delete(indexed);
      }
    }
    if (params.get('page') === '1') params.delete('page');
    params.sort();
    return params.toString();
  };
  const current = searchPageUrl(landing.href, search) || landing;
  const currentParams = canonical(current);
  const currentNumber = numericPage(current) ?? pageNumber;
  const pages = links.flatMap(link => {
    const url = searchPageUrl(link.url, search);
    return url && canonical(url) !== currentParams ? [{ direction: link.direction, url, number: numericPage(url) }] : [];
  });
  const adjacent = (direction, offset) => (pages.find(page => page.direction === direction && (page.number === null || page.number === currentNumber + offset))
    || pages.find(page => !page.direction && page.number === currentNumber + offset))?.url.href;
  const nextPageUrl = adjacent('next', 1);
  const previousPageUrl = pageNumber > 1 ? adjacent('previous', -1) : undefined;
  return { hasNext: Boolean(nextPageUrl), ...(nextPageUrl ? { nextPageUrl } : {}), ...(previousPageUrl ? { previousPageUrl } : {}) };
}

// A transient 503 can be replaced by a real search document without user action.
// Observe the original tab only. Never reload, or infer success from error-page text.
export async function openSearchPage(page, target, signal, graceMs = 8000) {
  const expected = new URL(target);
  let latest, loaded;
  const observe = response => {
    if (response.request().isNavigationRequest() && response.frame() === page.mainFrame()) {
      latest = response;
      loaded = null;
    }
  };
  const ready = () => { loaded = latest; };
  page.on('response', observe);
  page.on('domcontentloaded', ready);
  try {
    const first = await page.goto(target, { waitUntil: 'domcontentloaded', timeout: 45000 });
    if (first?.status() !== 503) return first;
    const deadline = performance.now() + graceMs;
    while (performance.now() < deadline) {
      signal?.throwIfAborted();
      if (!sameSearchPath(new URL(page.url()), expected)) break;
      if (loaded && loaded !== first && loaded.status() !== 503) {
        if (!sameSearchPath(new URL(loaded.url()), expected)) break;
        return loaded;
      }
      await delay(100, undefined, { signal });
    }
    return first;
  } finally {
    page.off('response', observe);
    page.off('domcontentloaded', ready);
  }
}

export async function readStableSearch(page, signal) {
  const deadline = Date.now() + 7000;
  let previous = '', unchangedSince = Date.now(), result;
  do {
    signal?.throwIfAborted();
    result = await page.evaluate(extractBooksDom);
    const now = Date.now();
    const fingerprint = JSON.stringify(result);
    if (fingerprint !== previous) {
      previous = fingerprint;
      unchangedSince = now;
    }
    if (!result.busy && !result.missing && (result.books.length || result.noResults) && now - unchangedSince >= 700) {
      return { ...result, incomplete: false };
    }
    if (now < deadline) await delay(Math.min(150, deadline - now), undefined, { signal });
  } while (Date.now() < deadline);
  return { ...result, incomplete: result.busy || result.missing > 0 || Date.now() - unchangedSince < 700 };
}
