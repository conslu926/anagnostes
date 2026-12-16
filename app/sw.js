// Anagnostes service worker: app-shell cache only (ARCHITECTURE.md §1, §4.3).
//
// Audio, timings and manifests live in IndexedDB (store.js), never here. This worker only
// keeps the static shell available offline. Strategy is network-first with a cache fallback,
// so while online (and during development) the newest code is always used; offline, the last
// good copy is served. Registered by main.js; bump CACHE_VERSION when the shell list changes.

const CACHE_VERSION = 'v11';
const CACHE_PREFIX = 'anagnostes-shell-';
const CACHE = CACHE_PREFIX + CACHE_VERSION;

// Paths relative to the worker's scope (the app/ folder; a sub-path on GitHub Pages).
const SHELL = [
  './',
  'index.html',
  'manifest.webmanifest',
  'css/app.css',
  'css/library.css',
  'css/reader.css',
  'css/toc.css',
  'css/controls.css',
  'css/upload.css',
  'css/settings.css',
  'css/shelves.css',
  'css/remove.css',
  'css/pronounce.css',
  'css/bookmarks.css',
  'css/voices.css',
  'js/main.js',
  'js/formats.js',
  'js/timeline.js',
  'js/player.js',
  'js/progress.js',
  'js/sync.js',
  'js/source.js',
  'js/store.js',
  'js/drive.js',
  'js/auth.js',
  'js/config.js',
  'js/tone.js',
  'js/shelves.js',
  'js/pronunciations.js',
  'js/bookmarks.js',
  'js/voices.js',
  'js/ui/cover.js',
  'js/ui/library.js',
  'js/ui/reader.js',
  'js/ui/toc.js',
  'js/ui/controls.js',
  'js/ui/upload.js',
  'js/ui/settings.js',
  'js/ui/shelves.js',
  'js/ui/remove.js',
  'js/ui/pronounce.js',
  'js/ui/bookmarks.js',
  'js/ui/selection.js',
  'js/ui/voices.js',
  'fonts/literata-latin.woff2',
  'fonts/instrument-sans-latin.woff2',
  'icons/icon.svg',
  'icons/icon-180.png',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'icons/icon-maskable-512.png',
  'icons/favicon-32.png',
];

// On a slow connection, give a navigation this long before answering from the cache.
const NETWORK_TIMEOUT_MS = 4000;

const scopeUrl = new URL(self.registration.scope);
const shellUrls = new Set(SHELL.map((p) => new URL(p, scopeUrl).href));

self.addEventListener('install', (event) => {
  event.waitUntil(precache().then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const names = await caches.keys();
      await Promise.all(
        names
          .filter((n) => n.startsWith(CACHE_PREFIX) && n !== CACHE)
          .map((n) => caches.delete(n)),
      );
      await self.clients.claim();
    })(),
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  // Google sign-in, Drive API and every other origin go straight to the network, never into
  // the cache: Drive responses carry the user's data and would go stale.
  if (url.origin !== scopeUrl.origin) return;
  if (url.pathname.includes('/testdata/')) return; // local test library: always live
  if (!url.href.startsWith(scopeUrl.href)) return;

  const key = url.origin + url.pathname;
  if (request.mode === 'navigate') {
    event.respondWith(networkFirst(event, { fallbackPath: './', useTimeout: true }));
  } else if (shellUrls.has(key)) {
    event.respondWith(networkFirst(event));
  }
  // Anything else falls through to the network untouched.
});

/** Add each shell file on its own so one missing file (e.g. during development) is harmless. */
async function precache() {
  const cache = await caches.open(CACHE);
  await Promise.all(
    SHELL.map(async (path) => {
      try {
        const res = await fetch(new Request(new URL(path, scopeUrl), { cache: 'reload' }));
        if (res.ok) await cache.put(new URL(path, scopeUrl).href, res);
      } catch {
        // Offline or missing: the fetch handler will fill it in later.
      }
    }),
  );
}

/**
 * Network-first. A good network response is returned at once and copied into the cache in
 * the background (event.waitUntil), so a failing cache write (e.g. storage full of audio)
 * never costs the user the fresh response. The cache answers only when the network fails,
 * or, for navigations only, when it is slower than NETWORK_TIMEOUT_MS. Sub-resources get no
 * timeout: racing JS/CSS could mix fresh and cached modules and break the module graph.
 * @param {FetchEvent} event
 * @param {{ fallbackPath?: string, useTimeout?: boolean }} [opts]
 */
async function networkFirst(event, { fallbackPath, useTimeout = false } = {}) {
  const { request } = event;
  const cache = await caches.open(CACHE);

  const network = (async () => {
    // Navigation requests cannot be re-created with init options; others revalidate so a
    // stale HTTP-cached module is never used while online.
    const res =
      request.mode === 'navigate'
        ? await fetch(request)
        : await fetch(request, { cache: 'no-cache' });
    // A redirected response must not be served for a navigation (Safari rejects it).
    if (res.ok && res.type === 'basic' && !res.redirected) {
      const url = new URL(request.url);
      const copy = res.clone();
      event.waitUntil(cache.put(url.origin + url.pathname, copy).catch(() => {}));
    }
    return res;
  })();
  // If the cache wins a navigation race, the network still finishes and refreshes the cache.
  network.catch(() => {});

  try {
    if (!useTimeout) return await network;
    const cached = await cache.match(request, { ignoreSearch: true });
    if (!cached) return await network;
    try {
      return await Promise.race([network, timeout(NETWORK_TIMEOUT_MS)]);
    } catch {
      return cached;
    }
  } catch {
    const cached = await cache.match(request, { ignoreSearch: true });
    if (cached) return cached;
    if (fallbackPath) {
      const page = await cache.match(new URL(fallbackPath, scopeUrl).href);
      if (page) return page;
    }
    return new Response('Offline', { status: 503, headers: { 'Content-Type': 'text/plain' } });
  }
}

function timeout(ms) {
  return new Promise((_, reject) => setTimeout(() => reject(new Error('network timeout')), ms));
}
