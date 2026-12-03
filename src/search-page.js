import { setTimeout as delay } from 'node:timers/promises';
import { extractBooksDom } from './book-extract.js';

const filterKeys = ['extensions[]', 'languages[]', 'yearFrom', 'yearTo'];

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
  for (const key of filterKeys) {
    const expected = search.searchParams.get(key);
    const supplied = url.searchParams.getAll(key).filter(Boolean);
    if (supplied.length && (supplied.length !== 1 || supplied[0] !== expected)) return null;
    if (expected) url.searchParams.set(key, expected);
    else url.searchParams.delete(key);
  }
  url.hash = '';
  return url;
}

export function adjacentSearchPages(links, landing, search, pageNumber) {
  const numericPage = url => /^\d+$/.test(url.searchParams.get('page') || '') ? Number(url.searchParams.get('page')) : null;
  const canonical = url => {
    const params = new URLSearchParams(url.search);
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
