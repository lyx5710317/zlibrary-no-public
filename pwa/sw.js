// Only the UI and public site address/expiry. Never cache book files, pairings or desktop state.
const cacheName = 'zlibraryno-login-' + self.registration.scope + '-v11';
const files = ['./index.html', './style.css', './app.js', './pickup.js', './manifest.json',
  './send.html', './send.css', './send.js', './delivery.js', './catalog.json',
  './icon-180.png', './icon-192.png', './icon-512.png'];
const urls = new Set(files.map(file => new URL(file, self.registration.scope).href));
self.addEventListener('install', event => {
  event.waitUntil(caches.open(cacheName).then(cache => cache.addAll(files)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(names.filter(name => name.startsWith('zlibraryno-login-' + self.registration.scope + '-v')
      && name !== cacheName).map(name => caches.delete(name)));
    await self.clients.claim();
  })());
});
self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET' || !request.url.startsWith(self.registration.scope)) return;
  const url = new URL(request.url);
  if (request.mode === 'navigate') {
    url.search = '';
    if (url.href === self.registration.scope) url.pathname += 'index.html';
  }
  if (!urls.has(url.href)) return;
  if (url.pathname.endsWith('/catalog.json')) {
    event.respondWith((async () => {
      const cache = await caches.open(cacheName);
      try {
        const response = await fetch(request, { signal: AbortSignal.timeout(2500), redirect: 'error' });
        if (response.ok) await cache.put(url.href, response.clone()).catch(() => {});
        else await cache.delete(url.href);
        return response;
      } catch {
        const stored = await cache.match(url.href);
        if (!stored) return Response.error();
        return new Response(stored.body, { headers: { 'Content-Type': 'application/json', 'X-Offline-Catalog': '1' } });
      }
    })());
    return;
  }
  // Launch immediately from the installed version even when the home PC is asleep.
  event.respondWith((async () => {
    const stored = await (await caches.open(cacheName)).match(url.href);
    return stored || fetch(request);
  })());
});
