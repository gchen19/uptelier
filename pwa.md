# PWA — design

Status: built, May 2026, and push notifications followed ([push.md](push.md)).
This is the original design; "today" in it means before that.

## What was built

How to install it: [Install on iPhone as a PWA](docs/setup.md#install-on-iphone-as-a-pwa-optional).
What it can't do: [known limitations](docs/limitations.md#notifications-and-the-installed-app).

- **Files:** `public/manifest.webmanifest`, `public/sw.js`, `public/offline.html`
  and `public/icons/`, as laid out below.
- **The service worker** still keeps nothing but the offline page. Added since:
  it receives notifications and opens the terminal of one you tap, it always
  checks the app's own page with the server, and it removes its old caches.
- **After an update** the page reloads by itself, but not while you are writing,
  a dialog is open or a picture is on its way (`followUpdates()` in
  `public/index.html`).
- **Icons** are real drawings now, made from [`brand/`](brand/README.md) by
  `scripts/generate-icons.js`. Each computer can have
  [its own color](docs/setup.md#a-color-for-each-computer).
- **The status bar:** `apple-mobile-web-app-status-bar-style` was taken out. From
  iOS 26 on, drawing under the bar blurs the top of the app.
- **Colors:** the start color is `#12100e` (Ember). The status bar and the offline
  page follow the theme you chose.
- **Terminals have an address** (`/?s=<session>&i=<index>`), and Android's Back
  closes what is open before it leaves the app.
- **Not built:** the `/unregister` page, a hint to install the app, app shortcuts,
  settings for the manifest.

## Why

Uptelier is overwhelmingly used from a phone — the whole point is to keep an
eye on agents while away from the desk. Today the only way to "open" the
dashboard on a phone is to navigate to a URL in a browser tab, which means:

- It lives behind whatever tab the user last had open, easy to lose.
- Browser chrome (URL bar, tab strip) eats vertical pixels we already fight
  for on iOS, especially with the keybar pinned above the on-screen keyboard.
- There's no app icon on the home screen — discovery is "remember the URL."
- Push notifications are impossible on iOS without it (Safari only delivers
  Web Push to PWAs added to the home screen, iOS 16.4+).

Making Uptelier a PWA is the prerequisite for the next thing we actually
want (push when an agent rings a bell or finishes), and is a meaningful
quality-of-life improvement on its own even before push lands.

## UX flow

1. User opens uptelier in Safari/Chrome on their phone for the first time.
2. They tap "Share → Add to Home Screen" (iOS) or get an install prompt
   (Android Chrome). v1 does **not** add a custom in-app install banner —
   the native affordance is enough.
3. Tapping the home-screen icon launches uptelier in standalone mode: no
   URL bar, no tab strip, status bar themed to match.
4. The list view loads exactly as it does today. Sessions, terminals, and
   the keybar are unchanged from the user's perspective.
5. If the network is down at launch, the user sees a small "offline — can't
   reach uptelier" screen instead of the browser's generic error page.

## Architecture

### Web App Manifest

New file `public/manifest.webmanifest`:

```json
{
  "name": "Uptelier",
  "short_name": "Uptelier",
  "start_url": "/",
  "scope": "/",
  "display": "standalone",
  "orientation": "any",
  "background_color": "#12100e",
  "theme_color": "#12100e",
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
registered service worker with a `fetch` handler. Uptelier specifically
**should not** do aggressive offline caching because:

- The whole UI is a live terminal over a WebSocket. A cached `index.html`
  paired with a dead WS endpoint is worse UX than a clean error.
- Session list and bell state are server-driven and stale-by-default would
  mislead the user about which agents need attention.

So v1 shipped a deliberately minimal SW (`VERSION` is `hb-v5` by now):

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
uptelier" message, retry button that does `location.reload()`.

`skipWaiting` + `clients.claim` means a deploy of a new SW takes over on the
next page load instead of waiting until every tab closes. We're a
single-user app — version skew between tabs isn't a real concern.

### Wiring in `index.html`

Add to `<head>`:

```html
<link rel="manifest" href="/manifest.webmanifest">
<link rel="apple-touch-icon" href="/icons/icon-180.png">
<meta name="theme-color" content="#12100e">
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

The existing `apple-mobile-web-app-capable` meta tag stays. (So did
`apple-mobile-web-app-status-bar-style` at first; see
[What was built](#what-was-built).)

### Icons

New directory `public/icons/`:

- `icon-192.png` — 192×192, used by Android install + generic
- `icon-512.png` — 512×512, used for splash screens and high-DPI
- `icon-512-maskable.png` — 512×512 with safe zone inside ~80% radius,
  for Android adaptive icons (otherwise Android crops square icons into
  circles and clips edges)
- `icon-180.png` — 180×180, iOS `apple-touch-icon`

The source artwork is in [`brand/`](brand/README.md). The maskable variant needs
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

1. **`tailscale serve`** — HTTPS with a `*.ts.net` hostname, for the devices in
   your tailnet only. Zero ongoing cost. This is what the
   [setup](docs/setup.md#setting-up-tailscale) describes. (The plan named
   Tailscale Funnel here. Don't use that: it puts the page on the public
   internet, and Uptelier has no login. See [security.md](security.md).)
2. **Cloudflare Tunnel** — same shape, requires a domain on Cloudflare.
3. **Caddy / nginx reverse proxy** with Let's Encrypt — works if the host
   has a public DNS name and port 80/443 reachable. Heavier setup.
4. **mkcert + self-signed** — works for testing but iOS will not install
   a PWA whose cert chain it doesn't trust, so this is dev-only.

The setup guide says so now. Plain HTTP is still fine for a tab in Safari, but
blocks PWA install.

## Platform-specific notes

### iOS (Safari 16.4+)

- "Add to Home Screen" is manual — there is no install prompt API on iOS.
  We can detect that the app isn't installed and show a one-time hint
  ("Tap Share → Add to Home Screen"), but v1 doesn't bother.
- Once installed, the standalone window has **no back button**. Uptelier's
  list/session navigation is already in-app (the ☰ button in
  `session-view` opens the list), so this is fine.
- Standalone mode breaks `target=_blank` and some history APIs in subtle
  ways. When this was written Uptelier opened no external links; now it does,
  for [web links in a terminal](docs/files.md#web-links) and sign-in pages.
- iOS treats the standalone PWA as a **separate browser context** from
  Safari, including cookies and localStorage. If the user is logged into
  some future auth flow in Safari, they'll have to log in again in the
  installed app. Uptelier still has no login of its own, so moot today.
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

1. **HTTPS becomes a hard requirement for the primary use case.** Over plain
   HTTP the app still works as a regular tab, but
   "install on phone" requires HTTPS, and so do notifications, speaking a
   message and copying a debug snapshot.

2. **Service worker is a foot-gun if we ever do offline caching wrong.**
   A misbehaving SW can serve stale UI forever, including stale SW code
   itself, because SWs cache themselves. Mitigations: keep v1's SW
   minimal and version the cache name (`hb-v1` → `hb-v2`). The planned
   `/unregister` debug page, for the emergency case, was never made.

3. **Standalone mode changes navigation semantics.** The OS no longer
   provides a back gesture in some cases (Android handles it, iOS
   doesn't). Audit the session-view back button on iOS once installed.

4. **Push notifications become possible — but are out of scope here.**
   This doc lands the foundation. [push.md](push.md) covers VAPID
   keys, subscription storage, the bell→push pipeline, and the iOS-only
   "must be installed to receive push" constraint. Don't conflate the
   two.

5. **Icons need real art eventually.** Done: see `brand/`.

6. **Lighthouse / "Installable" criteria will start being measurable.**
   After this lands, `lighthouse --preset=desktop` (and equivalent on
   mobile) becomes a useful smoke test. Not wiring it into CI for v1 but
   the option exists.

7. **No data migration, no breaking changes.** Existing bookmarks keep
   working. Users who never install the PWA see zero behavior change
   beyond a slightly different (cached) offline error page.

## Out of scope for v1

Built since: push notifications, and an address for each terminal
(`/?s=…&i=…`, not `/s/…`).

- Push notifications (separate spec).
- Offline mode for terminals (impossible — they're live).
- Background sync (no use case yet).
- Custom install prompt UI / "Install Uptelier" banner.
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
3. Android Chrome over the `tailscale serve` URL: install prompt appears
   after a few seconds, install, launch, list + session views work,
   keybar works, image upload works.
4. iOS Safari 16.4+ over the `tailscale serve` URL: Share → Add to Home
   Screen, launch, verify status bar style, verify keybar above keyboard
   still works (regression check against `2ebf728`).
5. Kill the server, reload the installed app, verify the offline page
   appears and "Retry" works once the server is back.
6. Bump `VERSION` in `sw.js`, reload twice, verify the new SW takes over
   and the old cache is evicted (or just accept the cache name change is
   enough since the old name is never queried again).

`scripts/e2e.js` checks the manifest and that it names a 192 px and a maskable
512 px icon (not that those files load), that the service worker is active and that
the offline page is there. The meaningful failure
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

The first version needed no changes to `server.js` and no new dependencies. Since
then the server fills in the icon color (`lib/page.js`, `lib/icon-color.js`).
