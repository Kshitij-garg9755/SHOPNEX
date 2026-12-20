const CACHE_NAME = 'shopnex-shell-v22';
const SHELL_ASSETS = ['/', '/index.html', '/styles.css?v=20261220-realmap', '/app.js?v=20261220-realmap', '/realmap.js?v=20261220-realmap', '/qr.js', '/engine3d.js?v=20261220-gallery', '/favicon.svg?v=20261219-logo3', '/icon-192.png?v=20261219-logo3', '/icon-512.png?v=20261219-logo3', '/icon-maskable-192.png?v=20261219-logo3', '/icon-maskable-512.png?v=20261219-logo3', '/manifest.webmanifest?v=20261219-logo3'];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE_NAME).then((cache) => cache.addAll(SHELL_ASSETS)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== self.location.origin || url.pathname.startsWith('/api/') || url.pathname.startsWith('/admin') || url.pathname.startsWith('/health')) return;
  event.respondWith(
    fetch(event.request, { cache: 'no-store' })
      .then((res) => {
        if (res.ok && url.origin === self.location.origin) {
          const copy = res.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copy));
        }
        return res;
      })
      .catch(() => caches.match(event.request))
  );
});
