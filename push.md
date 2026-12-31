# Push notifications — design

Status: built, May 2026, and changed since: notifications now follow what each
agent is doing, not the terminal bell. This is the original design. The section
below says what differs; where the two disagree, it is the one that is right.

## What was built

How to use it: [Notifications](docs/notifications.md). On an iPhone, first
[install the app](docs/setup.md#install-on-iphone-as-a-pwa-optional).

| | Planned below | Now |
|---|---|---|
| **On or off** | on by default | off until `PUSH_ENABLED=1` is in `.env`. While off, the `/api/push/*` routes answer 503 |
| **What sets one off** | the bell, polled every `PUSH_POLL_MS` | `statusTick()` in `server.js` reads every window each `UPTELIER_STATUS_POLL_MS` (2 s). `lib/window-status.js` says what each agent is doing, `lib/notifier.js` what is sent, to whom and when: what needs you at once, "Done" after 2 minutes and grouped. The bell only speaks for what the status can't see |
| **When not** | not mentioned | while someone has that terminal open, or for what was already waiting when the server started |
| **What it says** | "Claude is waiting", session and window | the terminal's name, and for example "Needs permission", "Needs a choice" or "Done" with the details |
| **Per terminal** | tag `bell-…` | tag `win-<session>-<index>`, and `ask-<session>-<index>` for what needs you: a newer one takes the older away |
| **Which ones** | all | a level for each device: "Needs me", "+ Finished" or "Everything" |
| **On the icon** | not mentioned | the number of terminals that need you, also lowered from afar: [The number on the icon](docs/notifications.md#the-number-on-the-icon) |
| **Turning it on** | a banner in the installed app | the same banner, and **Settings → Notifications**, which also works in a browser tab and has **Turn off** and **Send a test** (`POST /api/push/test`) |
| **Muting** | out of scope | swipe a row right. Tap mutes the terminal, hold mutes its session; what needs you still comes through, unless the device says otherwise. Kept per device (`GET`/`PATCH /api/push/mutes`) |

A plain shell can send one too: **Tell me when it goes quiet**, in Name and
details. It is one notification, then off again.

The keys, the subscription store and the fanout are close to the design
(`lib/push-manager.js`). At most 50 devices are kept; the oldest goes first.

**Not built:** the "tap to manage" line, buttons on the notification, quiet
hours. An unanswered permission or choice is repeated once.

## Why

(Written before it was built. The BellWatcher named here is gone; bells are
now read by [`lib/bell-sniffer.js`](lib/bell-sniffer.js).)

The whole reason uptelier's PWA work happened ([pwa.md](pwa.md)) was to
unlock this. The dashboard already detects when an agent is waiting on the
user — windows with `window_bell_flag` set pulse red, and the
BellWatcher keeps tmux's flag-tracking alive on
headless Linux. But seeing the bell still requires either having the
dashboard open or noticing the missed-tab badge.

Push notifications close the loop: when Claude / Gemini / Copilot asks for
input, your phone buzzes with a small banner, you tap, and you're inside
that exact session. No keeping the dashboard in a foreground tab, no
checking back periodically, no missed prompts.

This is also the *only* way uptelier can notify on iOS at all, today.
Tab-level mechanisms (`Notification.requestPermission()` from a Safari tab,
audio cues from a backgrounded tab) don't reach the OS notification center
on iOS. The Web Push standard does — but only for PWAs that have been
added to the home screen, on iOS 16.4+. The PWA scaffolding landed in
[pwa.md](pwa.md) is the prerequisite this spec builds on.

## UX flow

The plan. Steps 5 to 7 came out differently, see [above](#what-was-built).

1. User opens uptelier in the installed PWA for the first time.
2. A small "Get notified when an agent needs you" banner appears at the
   top of the list view — only when display-mode is `standalone` AND
   `'PushManager' in window` AND `Notification.permission === 'default'`.
   In a regular browser tab, the banner stays hidden (push wouldn't reach
   the OS notification center anyway).
3. User taps **Enable notifications**.
4. Browser shows the native permission prompt. User taps Allow.
5. Dashboard registers a push subscription with the SW, POSTs it to
   `/api/push/subscribe`. Banner is replaced with a single-line
   "Notifications enabled — tap to manage" affordance, which opens a
   small drawer with a Disable button.
6. Agent later rings a bell in `claude-hub:3`. Server detects the
   false→true transition on the next poll tick, fans out a push to every
   registered subscription.
7. Phone's notification center shows:
   ```
   ▶ Uptelier
     claude-hub:3 — my-project
     2s ago
   ```
8. User taps the notification. Uptelier opens in standalone mode,
   already navigated into the `claude-hub:3` session view.

## Architecture

### Server

#### VAPID keys

[Web Push](https://web.dev/articles/push-notifications-web-push-protocol)
requires the server to sign push messages with a VAPID keypair so the
push service (FCM/APNs/Mozilla) can identify the origin. Generate once on
first start, store on disk, reuse forever.

```js
// On startup:
const VAPID_PATH = path.join(os.homedir(), '.uptelier', 'vapid.json');
let vapid;
if (fs.existsSync(VAPID_PATH)) {
  vapid = JSON.parse(fs.readFileSync(VAPID_PATH, 'utf8'));
} else {
  vapid = webpush.generateVAPIDKeys(); // { publicKey, privateKey }
  fs.writeFileSync(VAPID_PATH, JSON.stringify(vapid, null, 2), { mode: 0o600 });
}
webpush.setVapidDetails(
  process.env.VAPID_SUBJECT || 'mailto:uptelier@example.com',
  vapid.publicKey,
  vapid.privateKey,
);
```

The private key never leaves the server. The public key is read by the
dashboard via a new endpoint:

```
GET /api/push/key → { key: "<base64url-encoded VAPID public key>" }
```

If the user rotates `~/.uptelier/vapid.json` (file deleted), all existing
subscriptions become invalid — push service rejects messages signed with a
new key for subscriptions registered under the old one. The server should
drop those subs when the push service says the keys don't match (same cleanup
path as below). Any other 401 / 403 is about the signature itself (a subject
the service refuses, a wrong clock): keep the sub, log the service's reason and
return it from `POST /api/push/test`.

#### Subscription store

Match the rest of uptelier: file-based, no DB. Single JSON file:
`~/.uptelier/push-subscriptions.json`. Loaded into memory on startup,
written back atomically (write to `.tmp`, rename) on changes.

```json
[
  {
    "id": "ba8f0d2e",
    "endpoint": "https://fcm.googleapis.com/...",
    "keys": { "p256dh": "...", "auth": "..." },
    "created": 1735000000000,
    "userAgent": "...",
    "lastSent": null,
    "failures": 0
  }
]
```

An entry can also hold `lastSeen`, `mutedSessions` and `mutedWindows`.

`id` is a random hex used as a stable handle for unsubscribe (sending the
full endpoint back from the client works too, but `id` is shorter and
easier to debug).

Endpoints:

```js
app.post('/api/push/subscribe', (req, res) => {
  // body: { endpoint, keys: { p256dh, auth } }
  const sub = validateAndStore(req.body, req.get('user-agent'));
  res.json({ id: sub.id });
});
app.delete('/api/push/subscribe/:id', (req, res) => {
  removeSubscription(req.params.id);
  res.json({ ok: true });
});
```

Dedupe on `endpoint`: if a sub with the same endpoint already exists
(user re-allows after revoking), update its `keys` rather than appending.

#### Bell-transition detection

The original plan; `statusTick()` replaced this loop (see
[What was built](#what-was-built)).

The dashboard polls `/api/windows` every 3s when open, but that's
client-side and doesn't help when no one is watching. Push needs a
server-side poll loop.

```js
let lastBellState = new Map();   // `${session}:${index}` -> boolean
let lastWindowMeta = new Map();  // `${session}:${index}` -> { name, path }

async function pushPollTick() {
  const windows = (await listWindows(SESSIONS))
    .filter((w) => w.name !== SENTINEL_WINDOW);
  for (const w of windows) {
    const key = `${w.session}:${w.index}`;
    const prev = lastBellState.get(key) || false;
    if (w.hasBell && !prev) {
      fanoutBellPush(w);  // false → true transition
    }
    lastBellState.set(key, w.hasBell);
    lastWindowMeta.set(key, { name: w.name, path: w.path });
  }
  // Drop entries for windows that have been killed.
  const live = new Set(windows.map((w) => `${w.session}:${w.index}`));
  for (const k of [...lastBellState.keys()]) if (!live.has(k)) lastBellState.delete(k);
}
setInterval(pushPollTick, PUSH_POLL_MS);
```

`PUSH_POLL_MS` default: **5000** (5s). Faster than that buys little — bell
flags don't clear themselves — and the cost is one extra `tmux list-windows`
per session every 5s, which is negligible.

**Coalescing is implicit:** since a bell stays flagged until the user opens
the window in tmux, `prev` will be true on every subsequent tick and the
push only fires once per bell event. Re-bells for the same window after
the user acknowledged it (cleared the flag) and the agent rings again will
fire a fresh push — which is what we want.

#### Push fanout

The original plan. The sending, the 404/410 clean-up, the limit of five failures
and the TTL are now in `PushManager.fanout()` (`lib/push-manager.js`); the text
comes from `notification()` in `lib/window-status.js`, not from `titleFor()`.

```js
async function fanoutBellPush(w) {
  const payload = JSON.stringify({
    title: titleFor(w.session),  // "Claude is waiting" / "Gemini needs attention"
    body: `${w.session}:${w.index} — ${w.name}`,
    icon: '/icons/icon-192.png',
    badge: '/icons/icon-192.png',
    tag: `bell-${w.session}-${w.index}`,
    data: { session: w.session, index: w.index },
  });
  const stale = [];
  await Promise.all(subscriptions.map(async (sub) => {
    try {
      await webpush.sendNotification(sub, payload, { TTL: 60 });
      sub.lastSent = Date.now();
      sub.failures = 0;
    } catch (err) {
      // 404 / 410 = subscription is permanently gone (user revoked,
      // uninstalled the PWA, or the push service expired it). Drop it.
      if (err.statusCode === 404 || err.statusCode === 410) {
        stale.push(sub.id);
      } else {
        sub.failures = (sub.failures || 0) + 1;
        // Another key pair (VAPID rotation) — also drop after one failure.
        if (/mismatch|do not correspond/i.test(err.body) || sub.failures >= 5) {
          stale.push(sub.id);
        }
      }
    }
  }));
  if (stale.length) {
    removeSubscriptions(stale);
    persistSubscriptions();
  }
}
```

`TTL: 60` (seconds) — if the push service can't deliver within a minute,
the notification is no longer relevant; better to drop than queue.

`titleFor(session)` picks a human title from the session name:
`claude-hub` → "Claude is waiting", `gemini-hub` → "Gemini needs attention",
`copilot-hub` → "Copilot needs attention", anything else → "Uptelier".

#### Dependencies

Add `web-push` to `package.json` (`^3.6` or current). It's the canonical
Node implementation of the Web Push protocol — handles VAPID signing,
payload encryption, and the HTTP requests to FCM/Mozilla/APNs. ~1MB
installed, no native deps. Justified: rolling VAPID + AES-128-GCM payload
encryption by hand is asking for footguns.

### Client (dashboard)

#### `/api/push/key` fetch

The page fetches the VAPID public key when a device subscribes, and doesn't
keep it.

#### Permission UI

Only render the banner when:

- `'serviceWorker' in navigator && 'PushManager' in window` (capability check)
- The page is in standalone mode: `window.matchMedia('(display-mode: standalone)').matches`
- `Notification.permission === 'default'` (haven't been asked yet)

Otherwise, hide entirely. In a regular browser tab on iOS, push is
non-functional, so showing the banner would just be a dead-end. On
desktop in a Chrome tab, push *works*, but the user would be opted into
notifications that fire even when the dashboard isn't open — not the
intended UX. v1 shipped PWA-only; since then **Settings → Notifications** offers
it in any browser that can, and only the banner keeps to these rules.

```html
<div id="push-banner" class="push-banner" hidden>
  <span>Get notified when an agent needs you</span>
  <button onclick="enablePush()">Enable</button>
  <button class="dismiss" onclick="dismissPushBanner()" aria-label="Dismiss">×</button>
</div>
```

Dismissals set `localStorage['uptelier:push-banner-dismissed'] = '1'` so
the banner doesn't keep nagging. After that, notifications are turned on in
**Settings → Notifications**.

#### Subscribe flow

```js
async function enablePush() {
  const result = await Notification.requestPermission();
  if (result !== 'granted') return;
  const { key } = await fetch('/api/push/key').then((r) => r.json());
  const reg = await navigator.serviceWorker.ready;
  const sub = await reg.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: urlBase64ToUint8Array(key),
  });
  await fetch('/api/push/subscribe', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(sub.toJSON()),
  });
  localStorage.setItem('uptelier:push-sub-id', /* response.id */);
  // ... swap banner for "enabled" state
}
```

`userVisibleOnly: true` is mandatory — silent push is not allowed without
user-visible notification.

#### Disable flow

The page keeps no sub-id: `disablePush()` subscribes once more, which is
harmless and answers with the id, then calls `DELETE /api/push/subscribe/:id`
and `pushSubscription.unsubscribe()`. Order matters: server unregister
first so the next bell doesn't try to push to a stale endpoint.

### Service worker

Two event handlers in `public/sw.js`. As built, the badge is
`/icons/badge-96.png`, the text is cut at 200 characters, and a tap goes to any
open Uptelier window, whatever its address:

```js
self.addEventListener('push', (event) => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch (_) {}
  const title = data.title || 'Uptelier';
  const options = {
    body: data.body || '',
    icon: data.icon || '/icons/icon-192.png',
    badge: data.badge || '/icons/icon-192.png',
    tag: data.tag,        // tag === same → replaces previous notification
    data: data.data,      // { session, index }
    renotify: false,
  };
  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const { session, index } = event.notification.data || {};
  // Prefer focusing an existing tab if open, else open a new one.
  const url = session ? `/?s=${encodeURIComponent(session)}&i=${index}` : '/';
  event.waitUntil((async () => {
    const clientsList = await self.clients.matchAll({ type: 'window' });
    for (const c of clientsList) {
      if (c.url.endsWith(url) || c.url.endsWith('/')) {
        await c.focus();
        c.postMessage({ type: 'open-session', session, index });
        return;
      }
    }
    await self.clients.openWindow(url);
  })());
});
```

The dashboard listens for the `'open-session'` postMessage and calls
`openSession(session, index, ...)` if it isn't already on that view.

For the URL-based deep-link path (`/?s=...&i=...`), the dashboard checks
`location.search` on startup and opens that terminal (`openAtLaunch()` in
`public/index.html`). This work also enables app shortcuts
later (out of scope here — see [pwa.md](pwa.md)).

## Config knobs

| Env var | Default | Description |
|---|---|---|
| `VAPID_SUBJECT` | `mailto:uptelier@example.com` | The `mailto:` or `https:` URL push services use to contact the operator if there's an abuse issue. Per spec, must be set; the default is fine for self-host. Not a `localhost` address: Apple refuses those, and iPhones get nothing. |
| `PUSH_POLL_MS` | `5000` | Has no effect any more: it is only printed in the startup log. The interval is `UPTELIER_STATUS_POLL_MS` (default `2000`). |
| `PUSH_ENABLED` | `0` | Set to `1` to turn notifications on. Otherwise nothing is sent and the endpoints answer 503. The status loop runs either way, because the list needs it. |

The VAPID keys live in `~/.uptelier/vapid.json` (file mode 0600).
Subscription store: `~/.uptelier/push-subscriptions.json`. There is no
setting for either path.

## Security

1. **VAPID private key has filesystem-level protection only.** It's
   written with mode `0600`. Same threat model as `~/.claude.json`. Don't
   commit it; the path is already outside the repo.

2. **The subscription store contains push service endpoints**, not
   credentials. Worst case if leaked: the leaker can send notifications
   *to your phone* by forging VAPID-signed pushes — which requires the
   private key, not just the endpoint. So endpoint exposure on its own is
   inert. Still, mode `0600` is the right default.

3. **No multi-user authorization.** Uptelier is single-user; anyone who
   can reach the dashboard can register a push subscription. The endpoints
   sit behind the same guard as every other route, `UPTELIER_REQUIRE_TS_USER`
   included.

4. **No payload signing on the client side.** The SW trusts the
   server-sent payload to be JSON in the agreed schema. Push payloads
   are encrypted in transit (Web Push spec), so the only attacker who
   could feed a malicious payload is the server itself — and at that
   point you have bigger problems.

5. **The notification includes the terminal's name and text from the agent's
   screen**, such as the command it asks permission for.
   `showNotification` does *not* render HTML, so XSS isn't a concern;
   but extremely long or unicode-shenanigan names could look weird on
   the lock screen. The name is cut at 60 characters, the text at 180.

## Implications

Written for the bell design. Points 1, 5 and 6 describe the loop that
`statusTick()` replaced; the first pass after a start is a baseline now, as
point 6 asks for.

1. **One more long-lived background loop.** `setInterval(pushPollTick,
   PUSH_POLL_MS)` runs forever on the server. If `tmux` becomes
   unresponsive, this just sees stale data; no user-visible failure.
   But it adds one tmux process spawn per poll per session — at default
   5s / 4 sessions, ~48 spawns/min. Negligible, but noticeable in
   `htop` if you're looking.

2. **iOS-only PWA install requirement.** Push doesn't reach iOS Safari
   tabs ever. Users must install to home screen first. The banner code
   gates on display-mode = standalone to avoid confusion.

3. **Subscription lifecycle is messy.** Subscriptions expire silently
   (push services age them out, users uninstall PWAs, OS clears storage).
   The 410/404 cleanup keeps the store from bloating, but there's no
   way for the server to know a subscription is *about to* fail. Expect
   to see occasional "I tapped Allow but never get notified" reports
   that resolve with re-enable.

4. **No silent push, no batching.** `userVisibleOnly: true` is non-
   negotiable on modern browsers; every push must show a notification.
   This means we can't use push for "refresh your data" or "agent is
   thinking" updates — only for things worth interrupting the user.
   Bells qualified then; now an agent that asks, is done or has stopped does.

5. **Notification tag = replace, not stack.** Using
   `tag: bell-${session}-${index}` means consecutive bells on the same
   window replace each other instead of stacking 5-deep on your lock
   screen. Bells on *different* windows still stack normally. This is
   the desired UX but worth documenting because someone will ask.

6. **Server-side bell detection diverges from client-side.** The
   dashboard's red-pulse logic reads `window_bell_flag` from each
   `/api/windows` response and shows the latest snapshot. The push
   detector compares against the *server's* in-memory last-state. If
   the server restarts, the next tick re-baselines and every currently-
   flagged window's "first observation" is treated as no-transition
   (since prev defaults to false → true counts as a transition). Fix:
   on first tick after startup, just populate `lastBellState` without
   emitting. (See `pushPollTick` — needs a `firstRun` flag.)

7. **No throttling, no rate limiting.** A misbehaving agent that rings
   the bell, gets acknowledged, rings again in a loop would fire a push
   on each cycle. v1 doesn't try to detect this; if it becomes a real
   problem, add a min-interval-between-pushes per window in v2.

## Out of scope for v1

Two of these exist now: muting a terminal or a session, per device, and push in
a desktop browser, from Settings.

- Per-session notification routing ("only notify me about claude-hub,
  not gemini-hub"). Would require a settings drawer entry + storage.
- Quiet hours / do-not-disturb scheduling. OS-level DND already covers
  most cases.
- Notification action buttons (e.g., "Dismiss" / "Open" on the
  notification itself). Web Push supports them; not needed in v1.
- Web Push on desktop browsers. v1 gates on standalone-mode because
  desktop push without an installed PWA opts the user into
  notifications-from-a-tab which is jarring UX.
- Multi-device sync of subscription preferences. Each device manages
  its own subscription; the server stores them independently.
- Snooze / re-bell-after-interval. The agent's own bell-firing
  cadence is the source of truth.

## Testing

Difficult parts:

- **Real push delivery to a real phone** is the only meaningful end-to-
  end test, and it's manual. Playwright can dispatch synthetic push
  events to a SW context (`context.serviceWorkers()[0].dispatchEvent`),
  but that bypasses the push service entirely — useful for verifying
  the SW handler, useless for proving FCM/APNs delivery.

Today `lib/push-manager.test.js` covers the subject, refused signatures and
dropped subscriptions, and `lib/window-status.test.js` what is announced and in
which words. The browser suites run with `PUSH_ENABLED=0`, so the list below,
the original plan for `scripts/e2e.js`, was not written:

- `GET /api/push/key` returns a base64url-encoded value.
- `POST /api/push/subscribe` with a synthetic subscription stores it
  (check `~/.uptelier/push-subscriptions.json`).
- `DELETE /api/push/subscribe/:id` removes it.
- Force a bell on a throwaway window (`tmux send-keys -t target $'\\a'`),
  wait one poll tick, verify the SW received a `push` event by stubbing
  `self.registration.showNotification` and checking the call args.
  Playwright can do this via `page.evaluate` in the SW global scope.
- Notification-click postMessage: dispatch a synthetic
  `notificationclick`, verify the dashboard receives the `open-session`
  message and navigates.

Manual checklist:

- Install PWA on iOS Safari → enable notifications → ring a bell from
  a different device → notification appears on lock screen.
- Tap notification → uptelier opens to the right session.
- Lock the phone, ring two bells on different windows → both
  notifications stack.
- Ring the same bell twice (after ack) → second notification replaces
  the first (same `tag`).
- Uninstall PWA → server's next push to that sub gets 410 → sub
  removed from store.
- Rotate `~/.uptelier/vapid.json` → next push is refused for a key mismatch → sub
  removed from store.

## File layout summary

As planned. Added since: `lib/window-status.js` and `public/icons/badge-96.png`.

```
server.js                       # +VAPID load/init, +PushManager, +poll loop, +endpoints
lib/
  push-manager.js               # new: load/save store, fanout, cleanup
public/
  sw.js                         # +push handler, +notificationclick handler
  index.html                    # +push banner, +enablePush()/disablePush(),
                                #   +deep-link routing for ?s=…&i=…
package.json                    # +web-push dep
~/.uptelier/
  vapid.json                    # new, mode 0600
  push-subscriptions.json       # new, mode 0600
```

No new express middleware (the existing `express.json()` handles the
subscribe body). The PWA icon is also the notification icon, in the
[color of the computer](docs/setup.md#a-color-for-each-computer).
