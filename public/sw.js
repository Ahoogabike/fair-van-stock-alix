// Keeps the app shell available offline. Data offline is handled in app.js (cached state + sync queue).
const CACHE = 'fairvans-__BUILD__';
const SHELL = ['./', 'index.html', 'app.js?v=__BUILD__', 'logic.js?v=__BUILD__', 'styles.css?v=__BUILD__', 'icon.svg', 'icon-192.png', 'apple-touch-icon.png', 'manifest.webmanifest'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

// Network first (so updates arrive), cache as fallback. API calls are never cached here.
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin || url.pathname.startsWith('/api/')) return;
  e.respondWith(
    // Revalidate with the server, so a new version shows on the next open.
    // A page load (navigate) request can't be re-fetched with options, so fetch its address instead.
    fetch(e.request.mode === 'navigate' ? e.request.url.split('#')[0] : e.request, { cache: 'no-cache' })
      .then((res) => {
        if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(e.request, copy)); }
        return res;
      })
      .catch(() => caches.match(e.request).then((r) => r || caches.match('index.html'))),
  );
});
