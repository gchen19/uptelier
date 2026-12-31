// Uptelier service worker.
//
// Deliberately minimal for static content: uptelier streams a live terminal
// over WebSocket (a first-party node-pty bridge by default, or the ttyd proxy
// fallback), so aggressive offline caching is *worse* than failing fast —
// a cached shell paired with a dead WS endpoint would mislead the user about
// which agents are reachable, and stale session-list state would mask bells.
//
// What this SW does:
//   1. Satisfies the "installable PWA" requirement so iOS Safari's
//      Add-to-Home-Screen + Android Chrome's install prompt light up.
//   2. Falls back to a small offline.html when the user navigates and
//      the server is unreachable, instead of the browser's generic error.
//   3. Pass-through on every other request — no static-asset caching,
//      no /api caching, no terminal-proxy caching. express.static's
//      Cache-Control + ETag is plenty for fingerprintless static files.
//      One exception: the app's own page is always checked with the server. To
//      bring an installed app back (or go back in history) the browser takes it
//      from its cache however old it is, and there is a copy for the address of
//      each terminal: opening one showed the app of days ago.
//   4. Receives push notifications from the server (Web Push) and shows
//      them via the OS notification center. Handles taps by focusing an
//      existing dashboard window (or opening one) and routing the user
//      to the session that fired the bell.
//
// To force a refresh on a deployed phone:
//   - bump VERSION below (busts the offline-page cache name)
//   - the install handler's skipWaiting() + activate's clients.claim()
//     mean the next page load gets the new SW immediately.
const VERSION = 'hb-v5';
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
  // Not a previewed page: asked for again from here, the request no longer says
  // that it is for a tab, and the server has to know (inFrame() in lib/preview.js).
  const { pathname } = new URL(req.url);
  if (req.mode === 'navigate' && !pathname.startsWith('/preview/')) {
    const app = /^\/(index\.html)?$/.test(pathname);
    event.respondWith(
      (app ? fetch(req, { cache: 'no-cache' }) : fetch(req)).catch(() => caches.match(OFFLINE_URL))
    );
  }
});

// Web Push: server signs payloads with the VAPID private key; push service
// (FCM/APNs/Mozilla) delivers them; this handler renders the notification.
// Payload schema: { title, body, icon, badge, tag, renotify, silent, replaces,
//   needs: { count, over }, data: { session?, index?, list?, kind, tier, at } }
// renotify: sound again although one with this tag is still unread. replaces:
// tags of older ones that this one makes pointless. data.list: about several
// terminals; only the newest of those stays. data.at: when it was sent. Several
// can arrive at once, in any order, and only an older one is taken away.
// needs.count: the number for the app's icon. needs.over: terminals
// ("session:index") that no longer need the user; a request of theirs is taken
// away. data.kind 'settled': only there to bring that. It has to be shown, or the
// browser ends the subscription, and is closed right after.
// (lib/notifier.js)

// The number and the list of the newest message are kept: an older one that
// comes later must not bring its own back.
const NEEDS_URL = '/sw-needs';
async function newestNeeds(needs, at) {
  const cache = await caches.open(VERSION);
  const kept = await cache.match(NEEDS_URL).then((r) => r && r.json()).catch(() => null);
  if (kept && kept.at > at) return { ...kept, late: true };
  const it = { count: needs.count, over: Array.isArray(needs.over) ? needs.over : [], at };
  await cache.put(NEEDS_URL, new Response(JSON.stringify(it)));
  return it;
}
async function applyNeeds(data) {
  if (!data.needs || !Number.isInteger(data.needs.count)) return;
  const at = (data.data && data.data.at) || 0;
  const it = await newestNeeds(data.needs, at).catch(() => ({ ...data.needs, at }));
  if (self.navigator.setAppBadge) {
    await (it.count ? self.navigator.setAppBadge(it.count) : self.navigator.clearAppBadge()).catch(() => {});
  }
  for (const n of await self.registration.getNotifications()) {
    const its = n.data || {};
    if (its.kind === 'settled') { n.close(); continue; }
    if (its.tier !== 'high' || (its.at || 0) > it.at) continue;
    // (This very message is news, unless a newer one has said that it is over.)
    if (n.tag === data.tag && !it.late) continue;
    if ((it.over || []).includes(`${its.session}:${its.index}`)) n.close();
  }
}
self.addEventListener('push', (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch (_) {
    data = {};
  }
  const title = data.title || 'Uptelier';
  const options = {
    body: (data.body || '').slice(0, 200),
    icon: data.icon || '/icons/icon-192.png',
    badge: data.badge || '/icons/badge-96.png',
    tag: data.tag,
    data: data.data || {},
    renotify: !!(data.renotify && data.tag), // (without a tag it is an error)
    silent: data.silent === true,
  };
  const replaces = Array.isArray(data.replaces) ? data.replaces : [];
  event.waitUntil((async () => {
    await self.registration.showNotification(title, options);
    try {
      const all = await self.registration.getNotifications();
      for (const n of all) {
        const its = n.data || {};
        if (!n.tag || n.tag === data.tag || (its.at || 0) > (options.data.at || 0)) continue;
        if (replaces.includes(n.tag) || (options.data.list && its.list)) n.close();
      }
      // A list that comes after a newer one: that one has it all.
      const newer = (n) => n.data && n.data.list && n.tag !== data.tag && (n.data.at || 0) > (options.data.at || 0);
      if (options.data.list && data.tag && all.some(newer)) for (const n of all) if (n.tag === data.tag) n.close();
    } catch (_) { /* can't look them up here: they stay */ }
    try { await applyNeeds(data); } catch (_) { /* no number here */ }
  })());
});

// Notification tap: prefer focusing an existing uptelier window and posting
// a navigation message. Falls back to opening a new window with the deep-link
// URL (?s=...&i=...) for the dashboard's load handler to consume.
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const data = event.notification.data || {};
  event.waitUntil((async () => {
    const clientsList = await self.clients.matchAll({
      type: 'window',
      includeUncontrolled: true,
    });
    if (clientsList.length) {
      const target = clientsList.find((c) => c.focused) || clientsList[0];
      try { await target.focus(); } catch (_) {}
      if (data.list) { target.postMessage({ type: 'open-list' }); return; }
      target.postMessage({
        type: 'open-session',
        session: data.session,
        index: data.index,
      });
      return;
    }
    let url = data.list ? '/?list=1' : '/';
    if (data.session) {
      const params = new URLSearchParams({ s: data.session });
      if (data.index != null) params.set('i', String(data.index));
      url = `/?${params.toString()}`;
    }
    await self.clients.openWindow(url);
  })());
});
