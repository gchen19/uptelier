# Security

Uptelier's security posture in one sentence: **anyone who can open a TCP
connection to the dashboard port owns the account it runs as.** There is no
login, no token, no session — the network is the only gate, unless you turn on
the [Tailscale identity check](#tier-1--tailscale-identity-gate---done-2026-06-live--staging). This document
explains why that is an acceptable design on a Tailscale tailnet, what the
remaining gaps are even there, how to tighten them, and what it would take to
expose Uptelier on a network you don't control.

## What a connection is worth

Uptelier is, by function, a remote shell. A client that can reach the port
can:

- attach to any monitored terminal through the terminal WebSocket
  (`/ws/term/:session/:index`; with the ttyd fallback, `UPTELIER_TERM=ttyd`, the
  proxy at `/term/:port/*`) and type arbitrary commands as the service user
- type without attaching (`POST /api/paste`, `/api/key`, `/api/macro`)
- open new terminals (`POST /api/session/:session`), in any folder, including ones
  that drop straight into a shell
- close windows and terminals (`DELETE` routes)
- read what terminals show and what agents wrote (`/api/capture`, `/api/chat`), and
  list the folders (`/api/dirs`) and Claude conversations (`/api/agent-sessions`) of
  the computer
- read any file under a pane's working directory subtree, or in a git worktree of
  the same repository, via the file browser, and see what changed there in git
  (read-only, jailed, secrets deny-listed — see [file-browser.md](file-browser.md)),
  and [one confirmed file elsewhere](#a-file-outside-the-project) at a time
- open an HTML page from those folders, with its script
  ([limits](#what-is-shown-is-not-trusted))
- upload images and inject their paths into a pane (see [image-upload.md](image-upload.md))
- have the computer download a speech model, from a fixed list with checksums, and
  write down a recording ([speech.md](docs/speech.md)). It is not kept and goes
  nowhere else
- register a device for push notifications, where these are on
- have one `GET` sent to a program that listens in a window, at an address the
  window's text names as the end of a sign-in ([limits](#passing-on-a-sign-in))

The individual endpoints are carefully hardened *against malformed input* —
allowlisted actions, token-validated key chords, length-capped literal macros,
realpath-jailed file access, an allowlist of upload types, `execFile` with array
arguments everywhere (no shell interpolation). None of that matters to an
attacker who can simply open the terminal and type. Input hardening protects
against confused-deputy and injection bugs; it is not access control.

So the security question is never "what can an endpoint do" — it is "who can
reach the port."

## Administrator terminals (Windows)

Opt-in (`uptel admin install`, from an elevated prompt). They change what a connection is worth: from "this user" to "this computer". What stands in between:

- A passphrase, stored as a scrypt hash where only administrators can write. Each browser has to give it; the answer is an HttpOnly, SameSite=Strict cookie, and every route and WebSocket that names the administrator session returns 423 without it. Wrong guesses are delayed progressively, and 15 idle minutes lock every device.
- The elevated daemon runs from its own copy under `Program Files`, not from the checkout, so a program running as you can't swap its code. It starts with `NODE_OPTIONS` and `NODE_PATH` cleared, and agents' hook files (which you can write) are never handed to it.
- It does **not** protect against a program already running as you: that program can wait until you unlock, or read what you type. Windows treats elevation within one account the same way.

## Current posture

| Layer | State |
|---|---|
| Transport | App speaks plain HTTP; **TLS terminated at the edge by `tailscale serve`** (Let's Encrypt cert for the `*.ts.net` name) |
| Bind address | `UPTELIER_HOST` picks the interface (default `127.0.0.1`). **Live + staging bind `127.0.0.1`** — loopback only, `tailscale serve` is the sole ingress |
| Authentication | **`UPTELIER_REQUIRE_TS_USER` enabled (live + staging)** — every route and the WS upgrade must carry the `Tailscale-User-Login` header `tailscale serve` injects for the owner's tailnet login |
| Origin / Host validation | **Host + Origin allowlist on every request and WS upgrade** — auto-built from this machine's names, self-healing; extend via `UPTELIER_ALLOWED_HOSTS` |
| CSRF protection | `Origin` must be the address the request was sent to, and requests a browser marks as coming from another site are refused. The only cookie is the one for [administrator terminals](#administrator-terminals-windows) (HttpOnly, SameSite=Strict) |
| Rate limiting | None, but for wrong passphrases of administrator terminals |
| Privilege | Your own user: systemd user service, LaunchAgent, or a Scheduled Task with limited rights. Administrator terminals are the opt-in exception. ttyd instances bind `127.0.0.1` only |
| Input validation | Strong (allowlists, jails, caps — see per-feature docs) |

**Deployed config (live + staging), as of 2026-06:** the network guard shipped —
`UPTELIER_HOST=127.0.0.1` (loopback bind; `tailscale serve` the only door), and
the Host/Origin allowlist is on by default (self-healing; staging also pins
`UPTELIER_ALLOWED_HOSTS` against the boot race documented in §2). **Also enabled:**
`UPTELIER_REQUIRE_TS_USER`, the identity gate (Tier 1 of the roadmap below) — so
both instances now require the owner's tailnet identity on every route and the
terminal WebSocket.

### A file outside the project

The file browser stays inside the folders of a window. A link in a message may
name a file elsewhere (`/tmp/out/b.stl`), and that can be opened after a
question. What others could do with it:

- **A hostile web page** can't ask for a file or learn whether one exists:
  requests with another `Origin` are refused, and so are those of a page in the
  HTML preview.
- **An agent that was talked into it** can print any path. The person sees the
  real path (symlinks followed), not the label the agent chose, and what opens is
  shown to them alone. The agent gains nothing: it could read the file itself.
  Before the question the page only learns "exists, outside", for paths that are
  on the screen anyway. Files on the deny-list (keys, logins, `.env`) are
  reported as missing.
- **A name made to look like another**: line breaks, control characters and marks
  that turn text around are spelled out in the question (`<U+202E>`).
- **A file swapped after the question**: the grant is for one real path, looked up
  again at every read. If a link leads elsewhere by then, it is refused, also if
  it was put there between the look and the reading: the open file has to be the
  one at that path. Its neighbours and its folder never open. A second name of a
  shut file (a hard link) can't be told from a file of its own.
- **A grant that leaks** is 24 random bytes, works in one window only (not in a later
  one of the same number) and not from other sites, and ends after 30 minutes
  without use, 12 hours at most, and with the server.
- **Administrator terminals**: every route that names such a window is locked until
  its passphrase was given, these too; and the server reads with its own rights,
  not the administrator's.

An HTML page opened this way is shown alone, without the files beside it.

### What is shown is not trusted

Repositories, files, transcripts and terminal output can come from anybody. Looking
at them must not run them:

- **Script in the dashboard's origin** could type into shells. Viewers and the chat
  escape or sanitize what they show, and a Content-Security-Policy
  (`lib/page-csp.js`) names what may run: files served from here, and the inline
  scripts of our own pages by hash. Markup that gets through anyway stays dead.
- **Git** runs programs that a repository's own config names (`core.fsmonitor`,
  filters, a remote's `uploadpack`), also for `git status`. `lib/git-safe.js`
  turns those off for every git the server starts, and keeps the filters you set
  up yourself (Git LFS). Your own `git status` in the terminal, or your prompt's,
  is not covered: git trusts a folder you own.
- **A paste** loses its control characters, so text from a website or a transcript
  can't end the paste early and run what follows.
- **Terminal output** can ask for "insert two billion lines". Such counts are cut to
  the size of the screen (`public/term-limits.js`). An upteld that was running
  before an update keeps its old code until `uptel upgrade`, and administrator
  terminals until `node bin\uptel admin install` is run again (elevated).
- **A picture or drawing** can be made to repeat its parts without end. The usual
  ways are recognised and the text is shown instead; others can still make the page
  that shows it stand still, not the server or the terminals.
- **The HTML preview** runs a page's script on purpose, in an origin of its own that
  can't reach the dashboard. It can read the files of its project (no dotfiles), so
  it should not be able to send them away. Requests, forms, frames, popups and
  navigation are shut, unless `UPTELIER_PREVIEW_NETWORK=1` opens them. **Still open:** the library CDNs it may load code from, which
  can see what addresses it asks for; and WebRTC where the browser doesn't know the
  `Connection-Allowlist` header (Chrome 156 does; checked with Chromium 151, which
  doesn't). Don't preview a page you distrust from a project with files that must
  not leave.

### Passing on a sign-in

`aws login` and others wait on `http://127.0.0.1:<port>` for the browser to come
back with a code. A phone's browser can't get there, so the person pastes the
address it ended on, and `POST /api/signin/callback/:session/:index` requests it on
the computer ([how it looks](docs/phone.md#signing-in-to-other-services)). A server
that requests addresses it is handed could be turned on anything that listens
locally, and the address holds a secret. So this route sends one `GET` to a program
of that very window, and only under these conditions (`lib/signin-relay.js`):

- **The paste doesn't decide where the request goes.** The server reads the
  window's own text (or what its program gave to `$BROWSER`, below) and finds the
  sign-in there. Host, port and path come from that one's `redirect_uri`, and the
  pasted address must name the same three.
- **It must belong to this sign-in.** Its `state` has to equal the printed one,
  compared before anything is sent. Without a `state`, without a `code` or
  `error`, or with one of them twice, nothing is sent. Nor if another sign-in for
  the same port in that text has no `state`: its program would take any answer, so
  the `state` of a text next to it proves nothing.
- **The listener must be the window's.** On Linux every socket that could get the
  connection (that address, `0.0.0.0`, `::`) has to belong to a process under this
  window's, looked up in `/proc` and once more after connecting. Otherwise it is
  refused, and no answer of the person changes that. Where this can't be told
  (macOS, Windows), the port is named and the person has to say yes to that port.
- **A sign-in page Uptelier doesn't know is asked about.** That a program listens
  in the window doesn't mean that it waits for a sign-in: a README can print one
  that leads to a server of yours in there. So unless the page belongs to a service
  in the table in the code (AWS, Google, ...) and leads back to the path that
  service's own tool uses, the program's name, the port and the path are shown
  first: "node listens on port 3987 in this terminal. Pass the answer on to /api/x
  there?" Before the yes, nothing is connected to and nothing counts as used. The
  yes counts for a minute and a half, for that sign-in and for the very socket that
  was asked about: if another program listens there by then, it is asked again, with
  the other name. (Where it can't be told who listens, the yes is for the port.)
- **Loopback only**, by number: `localhost` means `127.0.0.1`, then `::1`. No name
  is looked up, no proxy used. Uptelier's own port and those of its ttyd terminals
  are never asked.
- **One plain `GET`, once.** A sign-in counts as used before the request goes out,
  also when two arrive at the same moment; it is free again only if nothing was
  sent. No cookie or header of the caller goes along and no redirect is followed.
  After 10 seconds, or once more than 64 KB have come in, whatever they consist of,
  the connection is dropped. The phone gets the status, never the page.
- **The code is a secret.** It is in no log, file, error message or answer, and the
  page doesn't keep it as a draft or in the message history. The server remembers
  a keyed hash of port and `state`, in memory, for a day, and one of what it last
  asked about for each window. An unreadable request on any route is answered
  without quoting it, as the parser would.
- **No second request can be hidden in it.** Spaces, control characters,
  backslashes, a user name, a `#` and anything not ASCII are refused.
- **The same door as typing.** Host, Origin and Tailscale identity, the
  administrator passphrase, and the window's identity: a paste meant for a terminal
  that has closed doesn't reach the next one with its number. One at a time per
  window, eight in all. Lengths are limited before anything is searched, and
  hostile text of 200 KB is read in under 0.2 seconds.

**The card** shows what a terminal printed, and anybody can print. It opens nothing by
itself, only offers `https` pages, shows the host the browser will really connect to
(`xn--…` spelled out, no hidden characters) and never calls a page safe. At a device
code it says "Only if you started this sign-in yourself". Everything goes in as text.
The command it suggests comes from a table in the code, not from the screen, and is
never run. It takes no focus, doesn't cover the line you type on (unless you open it
or write in it where there is little room), and belongs to one window: what you typed
there for one terminal goes to no other. Where there is no room for all of it, it is
one line with the real host and **Show**: the code, the warning and the button that
opens the page come only together, after a tap.

**`$BROWSER`** (`UPTELIER_BROWSER_HOOK=1`, off by default) adds no route. The
script writes a file that only you can read, one per window, and only for an
`https` address that is a sign-in; others may hold tokens. The server reads it as if
anybody had written it: no links, your own file, small, at most 10 minutes old, and
from this window's tmux, not another one that has a pane with the same number. The
checks above apply to it unchanged. The address is never put into a shell command.

What this does **not** protect against:

- **Another program running as you.** It can read the terminal, type into it, and
  write that file. It needs none of this.
- **A program in the same window.** It can print a sign-in of its own and listen for
  the answer, and what you approve goes to it. That is no different at the desk.
- **A yes without reading it.** Any text a window shows, a README or what an agent
  repeats, can name a server of yours that runs in the same window. With your yes
  to its name, port and path that server gets one `GET`, once, with a path from the
  text and a query from the address you paste. The question doesn't come if the
  text names the page of a known service and the path that service's own tool
  listens on (`/`, `/oauth/callback` or `/auth/callback`): then your server can get
  a `GET` for that path without it. A server that changes something at a
  `GET` is open to any web page in the browser at the desk as well.
- **A program whose sign-in has no `state`, unseen.** It is noticed only if its address
  is in the text that is read (the screen and 300 rows above, and there the last 40
  addresses) or was given to `$BROWSER`. Otherwise a text that names its port could
  have it take somebody else's answer, that is sign it in to another account.
- **A text you believe.** A prompt can be faked, and a device code can come from
  somebody else's computer: then *they* are signed in with your account, on the
  provider's real page, with the right host on the card. Uptelier can't tell. If
  you didn't start it, don't approve it.
- **An old text in front of a real sign-in.** A file you displayed can hold a page
  and a code of somebody else's. The card leaves out what stood there before the
  program was started, but it doesn't always know: not if that text was displayed
  while the page was in the background or not open and your prompt is one it doesn't
  recognize (a bare `❯` is enough), nor with a shell it can't recognize
  ([when](docs/limitations.md#signing-in-from-the-phone)). Compare the code with the
  one your program shows.
- **A wrong yes** on macOS and Windows, where the person's look at the port is the
  only check of who listens.
- **The phone.** The address stays in its clipboard and perhaps in the browser's
  history. The code in it works once and not for long.
- **A code you paste for the program to read** (the other style). It goes in as
  typed text, and what the program shows of it stays in the terminal's history.
  From the card it is only typed if it looks like a code, no shell is in front, and
  the window still asks for one (an agent gets one only for its own sign-in page).
  The server looks right before; what may still slip through is in
  `lib/signin-code.js`.
- **Other users of the computer, with `$BROWSER`.** A program hands the address to
  its browser on a command line, and those can be read by every local user as long
  as they run: some tens of milliseconds, longer with a browser that stays. That is
  so with any browser started that way, but with this option also where there is
  none. The address has the port and the `state`, not the code. On a computer you
  share, leave the option off, or mount `/proc` with `hidepid=2` (some system
  services don't like that).

## Is Tailscale enough?

For the intended deployment — one operator, personal devices, private tailnet
— **yes, with two caveats fixed** (next section). Here's the reasoning.

Tailscale builds WireGuard tunnels directly between your devices. Like the
peer-to-peer mode of remote-desktop tools such as RustDesk, traffic flows
device-to-device, end-to-end encrypted; Tailscale's coordination server only
exchanges public keys and endpoints (and DERP relays, used only when NAT
traversal fails, forward ciphertext they cannot read). Each packet that
arrives on the `tailscale0` interface is cryptographically attributable to a
specific device key that you enrolled. That is *device authentication at the
network layer* — stronger than an IP allowlist, comparable to mTLS.

Compare RustDesk's p2p model: it also doesn't trust the network — every
session is end-to-end encrypted *and* authenticated per-connection (permanent
password or interactive accept on the remote side). Tailscale gives you the
same two properties, just at a different layer: encryption from WireGuard,
authentication from node enrollment. What RustDesk has that bare
uptelier-over-Tailscale lacks is a **second, application-level factor** — if
one of your enrolled devices is stolen or compromised, RustDesk would still
ask for a password; uptelier would not. On a single-user tailnet of devices
you physically hold, accepting that risk is reasonable. The moment the tailnet
is shared (family members, work machines, a node you've shared with a friend),
it is not — see ACLs below.

What Tailscale does **not** protect against:

1. **Non-Tailscale interfaces.** With `UPTELIER_HOST=0.0.0.0` (the default
   before December 2026) Uptelier also listens on your LAN/Wi-Fi address.
   Anyone on the same home or coffee-shop network can then reach it directly,
   no tailnet membership required. The default now is loopback only.
2. **Your own browser as a confused deputy.** A malicious website you visit
   on a tailnet device can attempt cross-origin requests, and via **DNS
   rebinding** can sometimes bypass same-origin protections entirely: the
   attacker's page re-resolves its own hostname to your uptelier IP and then
   issues same-origin reads/writes. Unauthenticated local HTTP services are
   the textbook target for this attack. Defense is cheap: validate the `Host`
   header and the `Origin` on WebSocket upgrades.
3. **A compromised tailnet device.** Malware on any enrolled device has full
   uptelier access. Tailscale ACLs reduce which devices can reach the port at
   all.

## Hardening on a tailnet (ordered by value)

### 1. Stop listening on non-Tailscale interfaces — ✅ done (2026-06)

The one change that should be considered required. Options, best first:

- **Bind to `127.0.0.1` and front it with `tailscale serve`** — then nothing is
  reachable except through Tailscale itself. **This is the default**, and what
  live + staging do (`UPTELIER_HOST=127.0.0.1` in each `.env`, which is
  gitignored so it survives CI deploys). `tailscale serve` already proxies to
  `localhost`, so the loopback bind needs no other change; the LAN/Wi-Fi address
  refuses the port.
- **Bind to the Tailscale IP** (`UPTELIER_HOST=tailscale`, resolved from
  `tailscale ip -4` at startup, surviving IP reassignment). Use this only when
  *not* fronting with `tailscale serve` — it would break a `serve → localhost`
  proxy and leaves the port directly reachable on the tailnet, bypassing serve's
  TLS and identity header. That's why we chose `127.0.0.1` here.
- Stopgap, no code change: a firewall rule —
  `sudo ufw deny 7682 && sudo ufw allow in on tailscale0 to any port 7682`.

### 2. Validate Host and WebSocket Origin (DNS-rebinding defense) — ✅ shipped (2026-06)

Reject requests whose `Host` header isn't an expected value (the machine's
tailnet name, `localhost` for development), and reject WebSocket upgrades
(`/ws/term/`, `/term/`) whose `Origin` doesn't match. A few lines of middleware; closes the
rebinding hole and blocks cross-origin `fetch()` from malicious pages even
where the browser would otherwise send the request.

The allowlist is auto-built at startup from names that can only mean this
machine. Because the service can start before `tailscaled` (or even the
network) has come up — freezing the list without the MagicDNS FQDN and 403'ing
every request until a restart — it **self-heals**: a miss on a plausibly-legit
host (a `*.ts.net` name or a CGNAT IP, never an attacker's arbitrary `Host`)
triggers a rate-limited re-detection until the Tailscale identity resolves once,
then stops. `UPTELIER_ALLOWED_HOSTS` pins extra names belt-and-suspenders; `*` there
turns all the checks of this section off.

An `Origin` must be the address the request was sent to, port included: a page
served from another port of the same machine (a dev server an agent started) is
refused, both for HTTP and for the terminal WebSocket. `tailscale serve` passes
`Host` on unchanged, so it needs nothing. A reverse proxy that rewrites `Host`
does: name the address people open in `UPTELIER_ALLOWED_HOSTS`, as
`proxy.example` (ports 443 and 80), `proxy.example:8443` or
`https://proxy.example:8443`, or set `UPTELIER_PUBLIC_URL`.

Where the browser sends `Sec-Fetch-Site` (https and localhost), requests from
other sites are refused too, except the user following a link here. All app
responses carry `frame-ancestors 'self'`, so no other site can frame the app. Only
files of a previewed page don't; their address holds a random token.

### 3. Serve over `tailscale serve` (TLS + identity for free)

`tailscale serve --bg http://127.0.0.1:7682` gives you:

- **HTTPS** with a real Let's Encrypt certificate for your
  `machine.tailnet.ts.net` name — needed anyway for PWA features
  (service worker, push) without `localhost` exceptions, and it encrypts the
  hop even on the LAN if you keep a LAN bind.
- **Identity headers**: Tailscale injects `Tailscale-User-Login` on each
  proxied request. Uptelier checks it against an allowed user when
  `UPTELIER_REQUIRE_TS_USER` is set — an application-level auth factor that
  costs no UX, because Tailscale already did the authentication. **Enabled on
  live + staging.** It is only sound behind a `127.0.0.1` bind (so the proxy is
  the sole path and a direct client can't forge the header) — that prerequisite
  is satisfied (§1). See Tier 1 of the roadmap below.

### 4. Tailscale ACLs — least privilege on the tailnet

By default every tailnet device can reach every port on every node. Pin
uptelier down in the tailnet policy file so only your client devices reach
it:

```jsonc
{
  "acls": [
    { "action": "accept",
      "src":    ["you@github"],               // or a device tag
      "dst":    ["uptelier-host:7682,7883"] }
  ]
}
```

Anything else on the tailnet (a shared node, an exit-node experiment, a
work laptop) then can't even SYN the port.

### 5. Tailnet account hygiene

The tailnet is the perimeter, so the tailnet account is the crown jewel:
enforce MFA on the identity provider you log into Tailscale with; enable
device approval for new enrollments; leave key expiry on for devices that
roam; consider [Tailnet Lock](https://tailscale.com/kb/1226/tailnet-lock) so
even a compromised Tailscale account can't silently add a node.

### 6. Defense-in-depth extras

Worth doing, lower urgency:

- **systemd sandboxing** in the unit file: `NoNewPrivileges=yes`,
  `ProtectSystem=strict` + `ReadWritePaths=` for `~/.uptelier` and the
  upload dir, `PrivateTmp=yes`. Limited benefit — the service's *job* is
  shell access as this user — but it contains bugs in uptelier itself.
- **Run agent sessions as a dedicated user** (`uptelier-agents`) if you want
  the blast radius of a hijacked terminal to be smaller than your main
  account. High friction; only worth it if the tailnet has other users.
- **Rate limiting** on push (`/api/push/test`) and session-creation routes —
  irrelevant to a real attacker (they'd use the terminal), but cheap
  protection against buggy clients and accidental loops.

## Roadmap: application-layer authentication

The network is the gate today. That is sound for a single-user tailnet (above),
but the dashboard grants a **remote shell**, so a second, app-layer factor is
worth adding as defense-in-depth — most of all because the tailnet authenticates
*devices*, not *human presence*.

Note the **file browser does not raise this bar**: it is read-only,
realpath-jailed to a pane's subtree and its repository's worktrees (plus single files
you confirmed), and secrets-denylisted — strictly weaker
than typing `cat` into the terminal, which the dashboard already exposes. The
bar has been "remote code execution" since day one; that is what any second
factor is protecting, not the files.

Two tiers, cheapest first.

### Tier 1 — Tailscale identity gate — ✅ done (2026-06, live + staging)

Pins access to *you*, not "any device or process on the tailnet". Done with the
mechanism already built into the network guard:

1. Bind `127.0.0.1` so `tailscale serve` is the only ingress. ✅ done (§1).
2. `UPTELIER_REQUIRE_TS_USER=<owner's tailnet login>` in each `.env`. The guard
   rejects any request whose `Tailscale-User-Login` header (set by serve) doesn't
   match — on every route **and** the WebSocket upgrade.
3. Verified on both: a request through serve carries the header and 200s; a
   direct `127.0.0.1` request without it 403s (HTTP and the WS upgrade).

Caveat: this trusts the proxy to set the header, which is exactly why step 1 is
a hard prerequisite. It gates *who* may connect; it does not prove human
presence on a device that is itself logged in.

**Other users of the same machine.** The loopback bind keeps out other devices,
not other local accounts, services or containers with `--network host`: they can
open the port and write the header themselves, and it holds a login name, not a
secret. On Linux the server therefore asks the kernel who owns the other end of
each loopback connection (`lib/peer-uid.js`) and believes the header only from
root (`tailscaled`), the user `tailscaled` runs as, and its own user. What is left:

- a container that runs as **root** on the host's network looks like root. If you
  run such containers and don't trust them, don't leave the port open to them.
- on macOS and Windows, and where the other end is outside the system (WSL),
  the owner can't be told and the header is believed as before.

### Tier 2 — Passkeys / WebAuthn (Phase 2)

The one factor neither the tailnet nor the identity header provides:
**per-session human presence** (Face ID / Touch ID) and **fail-closed behavior
independent of tailnet/proxy config**. Build it when (a) an enrolled device
could be lost or shared while unlocked, or (b) you ever expose beyond the tailnet
(Funnel) — at which point app auth covering the WebSocket becomes mandatory, not
optional (see below).

Sketch:

- Platform authenticator, resident key; register on first visit and store the
  credential id + public key under `~/.uptelier/` (shared by live + staging).
- On assertion, verify it, then set a `SameSite=Strict`, `HttpOnly`, `Secure`
  session cookie. Gate **every route and the `server.on('upgrade')` handler** on
  that cookie — the WS upgrade is the crown jewel and the easiest to forget.
- HTTPS is already provided by `tailscale serve`. Add a recovery path (a second
  registered authenticator, or a one-time recovery code) before relying on it.
- Honest limits: a passkey on an unlocked, malware-driven device is still
  usable, and it adds registration/recovery friction. It is defense-in-depth,
  not a silver bullet — which is why Tier 1 (free) comes first.

## Exposing beyond Tailscale

First answer: **don't**. An unauthenticated remote shell on a public or
untrusted network is compromised the day a scanner finds it, and internet
scanners find every port within hours. There is no hardening list that makes
the current trust model safe there. If the goal is "access from a device that
can't run Tailscale," prefer one of:

- **Tailscale Funnel** with mandatory auth in front (see below) — Funnel
  gives you public HTTPS without opening your firewall, but it removes the
  device-identity gate, so the application *must* authenticate.
- A **jump box**: SSH (key-only) into the tailnet from outside, then reach
  uptelier normally.

If uptelier must be directly reachable from arbitrary networks, the model to
copy is exactly the one remote-desktop tools like RustDesk use in p2p mode:
**assume a hostile network; encrypt and authenticate every connection at the
application layer.** Concretely, all of the following become mandatory, not
optional:

1. **TLS everywhere.** Terminate at a reverse proxy (Caddy is the least
   config) or Tailscale Funnel. Without it, every keystroke — including any
   secret you type into a terminal — crosses the network in cleartext.
2. **Real authentication, covering WebSockets.** The terminal WebSocket
   (`server.on('upgrade')`) is the crown jewel and is the easiest path to
   forget. Options, in increasing implementation cost:
   - **Authenticating reverse proxy** (recommended): Cloudflare Access,
     oauth2-proxy, Authelia, or Pomerium in front; uptelier binds
     `127.0.0.1` and trusts only the proxy. You inherit MFA, session expiry,
     lockout, and audit logs without writing auth code. Verify the proxy
     authenticates *upgrade* requests too (all of the above do).
   - **mTLS**: client certificates at the proxy. Phenomenal security, no
     passwords to brute-force; certificate distribution to phones is the
     pain. This is the closest analogue to Tailscale's device-key model.
   - **Built-in token auth**: a long random bearer token (cookie after first
     visit, checked by middleware on every route *and* the upgrade handler),
     constant-time comparison, plus rate limiting/lockout on failures. Least
     moving parts, but now uptelier owns session management, CSRF (cookies
     now exist — require `SameSite=Strict` and re-check `Origin` on
     state-changing routes), token rotation, and brute-force defense.
3. **Host/Origin validation and security headers** (items from the tailnet
   list above stop being "hardening" and become baseline).
4. **Rate limiting and lockout** on whatever auth endpoint exists.
5. **Logging you actually look at**: source IP + identity on every session
   spawn, terminal attach, and file read. On a tailnet, logs are forensics;
   on the internet, they're how you find out you're being probed.
6. **Keep the bind on `127.0.0.1`** and let the proxy be the only ingress, so
   a proxy misconfiguration fails closed.

Even with all of that, the honest comparison with RustDesk lands here:
RustDesk exposes a narrow, purpose-built protocol with per-session consent
prompts; uptelier exposes a general HTTP app whose purpose is arbitrary
command execution. The richer surface means the proxy-with-MFA option (or
staying Tailscale-only) is worth more than any amount of in-app hardening.

## Checklist

Tailnet deployment (current model):

- [x] Bind to `127.0.0.1` — not `0.0.0.0` (the default, `UPTELIER_HOST`)
- [x] Validate `Host` header; validate `Origin` on WebSocket upgrades (network guard, self-healing)
- [x] Front with `tailscale serve` for HTTPS
- [x] **`UPTELIER_REQUIRE_TS_USER` enabled** (live + staging) — Tailscale identity gate (Tier 1)
- [ ] Tailnet ACL restricting the uptelier ports to your devices
- [ ] MFA on the Tailscale identity provider; device approval on
- [ ] systemd sandboxing on the service units
- [ ] Passkeys / WebAuthn second factor (Tier 2 / Phase 2)

Any-network deployment (only if unavoidable):

- [ ] Everything above, plus:
- [ ] TLS termination (reverse proxy or Funnel)
- [ ] Authentication on every route **and** the WebSocket upgrade —
      preferably an authenticating reverse proxy with MFA
- [ ] uptelier bound to `127.0.0.1`, proxy as sole ingress
- [ ] Rate limiting + lockout on auth
- [ ] CSRF defenses if cookie sessions are introduced for the whole app
- [ ] Access logging with identity attribution
