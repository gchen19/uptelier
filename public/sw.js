// Hearthbay service worker.
//
// Deliberately minimal: hearthbay is a live proxy to ttyd over WebSocket,
// so aggressive offline caching is *worse* than failing fast — a cached
// shell paired with a dead WS endpoint would mislead the user about which
// agents are reachable, and stale session-list state would mask bells.
//
// What this SW does:
//   1. Satisfies the "installable PWA" requirement so iOS Safari's
//      Add-to-Home-Screen + Android Chrome's install prompt light up.
//   2. Falls back to a small offline.html when the user navigates and
//      the server is unreachable, instead of the browser's generic error.
//   3. Pass-through on every other request — no static-asset caching,
//      no /api caching, no terminal-proxy caching. express.static's
//      Cache-Control + ETag is plenty for fingerprintless static files.
//
// To force a refresh on a deployed phone:
//   - bump VERSION below (busts the offline-page cache name)
//   - the install handler's skipWaiting() + activate's clients.claim()
//     mean the next page load gets the new SW immediately.
const VERSION = 'hb-v1';
const OFFLINE_URL = '/offline.html';

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(VERSION).then((cache) => cache.add(OFFLINE_URL))
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    // Drop old versioned caches so a VERSION bump actually evicts.
    const names = await caches.keys();
    await Promise.all(names.filter((n) => n !== VERSION).map((n) => caches.delete(n)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  // Only intercept top-level navigations. Everything else (static assets,
  // /api, /term proxy, WebSockets, manifest) passes through to the network.
  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req).catch(() => caches.match(OFFLINE_URL))
    );
  }
});
