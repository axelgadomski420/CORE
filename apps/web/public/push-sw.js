/**
 * RADAR push handlers, imported into the generated service worker
 * (workbox importScripts). The worker sends only generic payloads
 * ({ title, body, type, url }) — no confidential content ever leaves the
 * server in a push message; details are behind login in the app.
 */
self.addEventListener('push', (event) => {
  let data = { title: 'RADAR', body: '', type: 'generic', url: '/' };
  try {
    if (event.data) data = { ...data, ...event.data.json() };
  } catch {
    /* keep defaults — a malformed payload still yields a generic notice */
  }
  event.waitUntil(
    self.registration.showNotification(data.title, {
      body: data.body,
      icon: '/icon-192.png',
      badge: '/icon-192.png',
      tag: `radar-${data.type}`,
      data: { url: data.url || '/' },
    }),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = (event.notification.data && event.notification.data.url) || '/';
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
      for (const client of list) {
        if ('focus' in client) {
          if ('navigate' in client) client.navigate(url);
          return client.focus();
        }
      }
      return self.clients.openWindow(url);
    }),
  );
});
