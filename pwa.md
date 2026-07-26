# PWA — design

Status: draft. Not started.

## Why

Hearthbay is overwhelmingly used from a phone — the whole point is to keep an
eye on agents while away from the desk. Today the only way to "open" the
dashboard on a phone is to navigate to a URL in a browser tab, which means:

- It lives behind whatever tab the user last had open, easy to lose.
- Browser chrome (URL bar, tab strip) eats vertical pixels we already fight
  for on iOS, especially with the keybar pinned above the on-screen keyboard.
- There's no app icon on the home screen — discovery is "remember the URL."
- Push notifications are impossible on iOS without it (Safari only delivers
  Web Push to PWAs added to the home screen, iOS 16.4+).

Making Hearthbay a PWA is the prerequisite for the next thing we actually
want (push when an agent rings a bell or finishes), and is a meaningful
quality-of-life improvement on its own even before push lands.

## UX flow

1. User opens hearthbay in Safari/Chrome on their phone for the first time.
2. They tap "Share → Add to Home Screen" (iOS) or get an install prompt
   (Android Chrome). v1 does **not** add a custom in-app install banner —
   the native affordance is enough.
3. Tapping the home-screen icon launches hearthbay in standalone mode: no
   URL bar, no tab strip, status bar themed to match.
4. The list view loads exactly as it does today. Sessions, terminals, and
   the keybar are unchanged from the user's perspective.
5. If the network is down at launch, the user sees a small "offline — can't
   reach hearthbay" screen instead of the browser's generic error page.

## Architecture

### Web App Manifest

New file `public/manifest.webmanifest`:

```json
{
  "name": "Hearthbay",
  "short_name": "Hearthbay",
  "start_url": "/",
  "scope": "/",
  "display": "standalone",
  "orientation": "any",
  "background_color": "#000000",
  "theme_color": "#000000",
  "icons": [
    { "src": "/icons/icon-192.png", "sizes": "192x192", "type": "image/png" },
    { "src": "/icons/icon-512.png", "sizes": "512x512", "type": "image/png" },
    { "src": "/icons/icon-512-maskable.png", "sizes": "512x512",
      "type": "image/png", "purpose": "maskable" }
  ]
}
```

`display: standalone` (not `fullscreen`) keeps the OS status bar visible —
we want the clock and battery.

`orientation` shipped as `portrait` and is now **`any`** (#124). The field is a
hard lock: Android honours it, and nothing in the page can lift it for one
screen. Portrait is still the app's posture — it is just imposed a layer down,
by `screen.orientation.lock('portrait')` at startup, so a file-browser viewer
overlay (board, schematic, 3D model, image, PDF, source) can `unlock()` for as
long as it is open and give ECAD content the wide aspect it is drawn for. iOS
ignores both the manifest field and the lock API, so there the posture rests
entirely on the CSS "Rotate to portrait" cover, which the same viewers suppress.
If `lock()` is refused (unsupported, or not an installed PWA) the device simply
rotates and lands on that cover — the same lock by other means.

### Service worker

New file `public/sw.js`. The minimum the install prompt requires is a
registered service worker with a `fetch` handler. Hearthbay specifically
**should not** do aggressive offline caching because:

- The whole UI is a live proxy to ttyd over WebSocket. A cached `index.html`
  paired with a dead WS endpoint is worse UX than a clean error.
- Session list and bell state are server-driven and stale-by-default would
  mislead the user about which agents need attention.

So v1 ships a deliberately minimal SW:

```js
const VERSION = 'hb-v1';

self.addEventListener('install', (e) => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

self.addEventListener('fetch', (e) => {
  // Network-first for navigation requests, with a tiny offline fallback.
  if (e.request.mode === 'navigate') {
    e.respondWith(
      fetch(e.request).catch(() => caches.match('/offline.html'))
    );
    return;
  }
  // Everything else: pass through, no cache. ttyd WS, /api/*, static assets.
  // (Static assets are small and cache headers on express.static are fine.)
});

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.add('/offline.html')));
});
```

`/offline.html` is a single static file: black background, "Can't reach
hearthbay" message, retry button that does `location.reload()`.

`skipWaiting` + `clients.claim` means a deploy of a new SW takes over on the
next page load instead of waiting until every tab closes. We're a
single-user app — version skew between tabs isn't a real concern.

### Wiring in `index.html`

Add to `<head>`:

```html
<link rel="manifest" href="/manifest.webmanifest">
<link rel="apple-touch-icon" href="/icons/icon-180.png">
<meta name="theme-color" content="#000000">
```

Add before `</body>`:

```html
<script>
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('/sw.js').catch(() => { /* ignore */ });
    });
  }
</script>
```

The existing `apple-mobile-web-app-capable` and
`apple-mobile-web-app-status-bar-style` meta tags stay — they were added
preemptively and do the right thing once installed.

### Icons

New directory `public/icons/`:

- `icon-192.png` — 192×192, used by Android install + generic
- `icon-512.png` — 512×512, used for splash screens and high-DPI
- `icon-512-maskable.png` — 512×512 with safe zone inside ~80% radius,
  for Android adaptive icons (otherwise Android crops square icons into
  circles and clips edges)
- `icon-180.png` — 180×180, iOS `apple-touch-icon`

Source artwork: TBD. Until real art exists, generate placeholders with a
solid color + "H" glyph at the right size. The maskable variant needs
visible padding so the glyph isn't clipped when the OS renders it inside a
circle/squircle mask.

### Server changes

`public/` is already served by `express.static`, so the new files are
picked up automatically. One thing to verify:

- `.webmanifest` should be served as `application/manifest+json`. Express
  static's built-in mime db handles this in current versions; worth
  confirming with `curl -I` once the file exists.
- The service worker file **must** be served from the same origin and from
  a path that's an ancestor of `scope`. Serving `/sw.js` with scope `/` is
  fine. Do not move it under `/static/` without also setting the
  `Service-Worker-Allowed` header.

No new express routes needed.

## Config knobs

None for v1. The manifest is static. If multi-host deployments become a
thing later, `start_url` and `theme_color` could be templated from env,
but that's premature.

## HTTPS / install on a phone

This is the single biggest operational implication, and it's not a code
change — it's a deployment requirement.

**PWAs require a secure context.** `http://192.168.x.x:7682` does not
count, even on the local network. The browser will register the SW on
`localhost` only; on any other host it refuses without TLS.

Options, in rough order of friction:

1. **Tailscale Funnel** — exposes the local port over HTTPS with a
   `*.ts.net` hostname, no extra config. Zero ongoing cost. Recommended
   for the single-user case hearthbay is built for.
2. **Cloudflare Tunnel** — same shape, requires a domain on Cloudflare.
3. **Caddy / nginx reverse proxy** with Let's Encrypt — works if the host
   has a public DNS name and port 80/443 reachable. Heavier setup.
4. **mkcert + self-signed** — works for testing but iOS will not install
   a PWA whose cert chain it doesn't trust, so this is dev-only.

The README's "self-hosted dashboard" framing should note this. Today the
only documented path is plain HTTP on the LAN — that's fine for a tab in
Safari but blocks PWA install.

## Platform-specific notes

### iOS (Safari 16.4+)

- "Add to Home Screen" is manual — there is no install prompt API on iOS.
  We can detect that the app isn't installed and show a one-time hint
  ("Tap Share → Add to Home Screen"), but v1 doesn't bother.
- Once installed, the standalone window has **no back button**. Hearthbay's
  list/session navigation is already in-app (the `← back` button in
  `session-view`), so this is fine.
- Standalone mode breaks `target=_blank` and some history APIs in subtle
  ways. Hearthbay doesn't open external links from the dashboard, so this
  shouldn't bite us — but worth a smoke test.
- iOS treats the standalone PWA as a **separate browser context** from
  Safari, including cookies and localStorage. If the user is logged into
  some future auth flow in Safari, they'll have to log in again in the
  installed app. Currently there's no auth, so moot today.
- iOS keyboard handling in standalone mode is subtly different from Safari
  tabs. We already did keybar work for iOS keyboard in `2ebf728` —
  **re-test that flow in standalone before declaring done**. The
  `interactive-widget=resizes-content` viewport setting should still apply.

### Android (Chrome / Edge)

- Install prompt fires automatically once engagement heuristics are met
  (a few seconds on page, returning visit). We don't need to do anything
  to opt in beyond shipping a valid manifest + SW.
- Maskable icon matters here. Without it, Android crops the square icon
  into a circle and clips the corners.

### Desktop

- Chrome/Edge will offer install on desktop too. Harmless. The standalone
  window is just a Chromium window without tabs.
- Firefox doesn't install PWAs as desktop apps, but the manifest is
  ignored cleanly — no regression.

## Implications (read this section carefully)

1. **HTTPS becomes a hard requirement for the primary use case.** Today
   hearthbay works fine over plain HTTP on the LAN. After this change,
   *that path still works* — the app degrades to a regular tab — but
   "install on phone" requires HTTPS. README needs an updated install
   path or this becomes a support question.

2. **Service worker is a foot-gun if we ever do offline caching wrong.**
   A misbehaving SW can serve stale UI forever, including stale SW code
   itself, because SWs cache themselves. Mitigations: keep v1's SW
   minimal, version the cache name (`hb-v1` → `hb-v2`), and have an
   `/unregister` debug page that does `registration.unregister()` for the
   emergency case. Worth adding before we ship even the minimal SW.

3. **Standalone mode changes navigation semantics.** The OS no longer
   provides a back gesture in some cases (Android handles it, iOS
   doesn't). Audit the session-view back button on iOS once installed.

4. **Push notifications become possible — but are out of scope here.**
   This doc lands the foundation. A separate `push.md` will cover VAPID
   keys, subscription storage, the bell→push pipeline, and the iOS-only
   "must be installed to receive push" constraint. Don't conflate the
   two.

5. **Icons need real art eventually.** Placeholders are fine to land the
   plumbing, but the maskable icon especially is the user's permanent
   home-screen impression of the app. Worth a real pass before announcing
   the feature.

6. **Lighthouse / "Installable" criteria will start being measurable.**
   After this lands, `lighthouse --preset=desktop` (and equivalent on
   mobile) becomes a useful smoke test. Not wiring it into CI for v1 but
   the option exists.

7. **No data migration, no breaking changes.** Existing bookmarks keep
   working. Users who never install the PWA see zero behavior change
   beyond a slightly different (cached) offline error page.

## Out of scope for v1

- Push notifications (separate spec).
- Offline mode for terminals (impossible — they're live).
- Background sync (no use case yet).
- Custom install prompt UI / "Install Hearthbay" banner.
- Splash screen tuning beyond what the manifest gives for free.
- Per-session deep links (`/s/claude-hub`) — would be nice for the
  home-screen shortcut feature but needs router work first.
- App shortcuts (`shortcuts` field in manifest) — same dependency.

## Testing

Manual, on real devices, in this order:

1. Desktop Chrome: DevTools → Application → Manifest shows no errors;
   "Installable" badge appears in the address bar.
2. Desktop Chrome: install, launch, verify standalone window, verify
   service worker is active (Application → Service Workers).
3. Android Chrome over the Tailscale Funnel URL: install prompt appears
   after a few seconds, install, launch, list + session views work,
   keybar works, image upload works.
4. iOS Safari 16.4+ over the Tailscale Funnel URL: Share → Add to Home
   Screen, launch, verify status bar style, verify keybar above keyboard
   still works (regression check against `2ebf728`).
5. Kill the server, reload the installed app, verify the offline page
   appears and "Retry" works once the server is back.
6. Bump `VERSION` in `sw.js`, reload twice, verify the new SW takes over
   and the old cache is evicted (or just accept the cache name change is
   enough since the old name is never queried again).

No automated tests for v1. Playwright in `scripts/e2e.js` could check
manifest fetchability and SW registration, but the meaningful failure
modes are platform-specific and not reachable from headless Chromium.

## File layout summary

```
public/
  manifest.webmanifest       # new
  sw.js                      # new
  offline.html               # new
  icons/
    icon-180.png             # new (iOS)
    icon-192.png             # new (Android)
    icon-512.png             # new (splash / high-DPI)
    icon-512-maskable.png    # new (Android adaptive)
  index.html                 # +3 head tags, +1 script tag
```

No changes to `server.js`. No new dependencies.
