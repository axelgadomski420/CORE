/* CORE service worker (CF-9 PWA; cache bumped for the LUMEN shell, CF-13).
 *
 * Rules:
 *  - API traffic is NEVER cached and never intercepted:
 *    /v1/* (the Worker API) and /api/* (the approvals alias) pass
 *    straight to the network, as do WebSocket upgrades and any
 *    non-GET request.
 *  - The static shell ('/', '/index.html', '/app.js', '/style.css',
 *    '/manifest.json', '/icon.svg') is cache-first with a network
 *    refresh in the background, so the cockpit opens offline and
 *    updates when the Worker ships a new version (cache name bump).
 */
const CACHE = 'core-shell-v28-rejestracja-abonament';
const SHELL = ['/', '/index.html', '/app.js', '/legal.js', '/style.css', '/manifest.json', '/icon.svg'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE).then((cache) => cache.addAll(SHELL)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  // API and realtime traffic: hands off.
  if (url.pathname.startsWith('/v1/') || url.pathname.startsWith('/api/')) return;
  if (event.request.method !== 'GET') return;
  if (event.request.headers.get('upgrade') === 'websocket') return;
  if (url.protocol === 'ws:' || url.protocol === 'wss:') return;
  event.respondWith(
    caches.match(event.request).then((hit) => {
      const network = fetch(event.request)
        .then((res) => {
          if (res.ok && url.origin === self.location.origin) {
            const copy = res.clone();
            caches.open(CACHE).then((cache) => cache.put(event.request, copy)).catch(() => undefined);
          }
          return res;
        })
        .catch(() => hit);
      return hit || network;
    })
  );
});

// Web Push (CF-3/CF-6 payloads are generic by design): show the
// notification exactly as delivered; a click focuses the cockpit.
self.addEventListener('push', (event) => {
  let data = { title: 'CORE', body: 'Nowe zdarzenie w CORE.', url: '/' };
  try {
    if (event.data) data = { ...data, ...event.data.json() };
  } catch {
    /* a non-JSON payload still shows the generic notification */
  }
  event.waitUntil(
    self.registration.showNotification(data.title, { body: data.body, icon: '/icon.svg', data: { url: data.url || '/' } })
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = (event.notification.data && event.notification.data.url) || '/';
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
      for (const client of clients) {
        if ('focus' in client) return client.focus();
      }
      return self.clients.openWindow(target);
    })
  );
});
