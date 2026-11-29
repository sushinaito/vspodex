// Tsubaki service worker — caches hashed Next.js static assets so repeat
// navigations don't re-download JS/CSS. Image requests (yt3/ytimg/jtvnw) are
// intentionally NOT intercepted: they're handled by the browser's HTTP cache,
// which already honours the CDNs' Cache-Control headers and avoids a CSP
// foot-gun — when the SW re-issues an image fetch via fetch(request), Chrome
// classifies it as connect-src (not img-src), so any host this SW fetched
// from would also need to live on connect-src in next.config.mjs. Same-origin
// HTML is also pass-through because the shell contains auth-dependent RSC
// payloads; replaying it after login/logout can expose stale personal UI.

const VERSION = 'v3';
const STATIC_CACHE = `ts-static-${VERSION}`;

self.addEventListener('install', (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      // Drops anything from the previous SW (ts-static-v2, ts-images-v2, …).
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter((k) => k.startsWith('ts-') && !k.endsWith(VERSION))
          .map((k) => caches.delete(k)),
      );
      await self.clients.claim();
    })(),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);

  // Hashed Next.js static assets — immutable, cache-forever.
  if (url.origin === self.location.origin && url.pathname.startsWith('/_next/static/')) {
    event.respondWith(cacheFirst(req, STATIC_CACHE));
    return;
  }

  // Everything else (images, HTML, RSC, API routes, third-party JS) —
  // pass through to the network.
});

async function cacheFirst(request, cacheName) {
  let cache;
  try {
    cache = await caches.open(cacheName);
    const cached = await cache.match(request);
    if (cached) return cached;
  } catch {
    // CacheStorage is optional; a storage failure must not block app assets.
  }
  const response = await fetch(request);
  if (response.ok && cache) {
    // Do not delay asset delivery or turn a quota/storage write failure into
    // an unhandled rejection. The network response is already usable.
    void cache.put(request, response.clone()).catch(() => {});
  }
  return response;
}
