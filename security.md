# Security

Hearthbay's security posture in one sentence: **anyone who can open a TCP
connection to the dashboard port owns the account it runs as.** There is no
login, no token, no session — the network is the only gate. This document
explains why that is an acceptable design on a Tailscale tailnet, what the
remaining gaps are even there, how to tighten them, and what it would take to
expose Hearthbay on a network you don't control.

## What a connection is worth

Hearthbay is, by function, a remote shell. A client that can reach the port
can:

- attach to any monitored tmux window through the ttyd WebSocket proxy
  (`/term/:port/*`) and type arbitrary commands as the service user
- create new tmux windows (`POST /api/session/:session`), including ones that
  drop straight into bash
- kill windows and terminals (`DELETE` routes)
- read any file under a pane's working directory subtree via the file browser
  (read-only, jailed, secrets deny-listed — see [file-browser.md](file-browser.md))
- upload images and inject their paths into a pane (see [image-upload.md](image-upload.md))

The individual endpoints are carefully hardened *against malformed input* —
allowlisted actions, token-validated key chords, length-capped literal macros,
realpath-jailed file access, MIME-validated uploads, `execFile` with array
arguments everywhere (no shell interpolation). None of that matters to an
attacker who can simply open the terminal and type. Input hardening protects
against confused-deputy and injection bugs; it is not access control.

So the security question is never "what can an endpoint do" — it is "who can
reach the port."

## Current posture

| Layer | State |
|---|---|
| Transport | Plain HTTP, no TLS |
| Bind address | `0.0.0.0` — **all interfaces**, not just Tailscale (`server.js`, `server.listen`) |
| Authentication | None, on any route or WebSocket upgrade |
| Origin / Host validation | None (WebSocket upgrades check only the port range) |
| CSRF protection | None (no cookies exist, which limits classic CSRF, but no origin checks either) |
| Rate limiting | None |
| Privilege | Unprivileged user via systemd user service; ttyd instances bind `127.0.0.1` only |
| Input validation | Strong (allowlists, jails, caps — see per-feature docs) |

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
hearthbay-over-Tailscale lacks is a **second, application-level factor** — if
one of your enrolled devices is stolen or compromised, RustDesk would still
ask for a password; hearthbay would not. On a single-user tailnet of devices
you physically hold, accepting that risk is reasonable. The moment the tailnet
is shared (family members, work machines, a node you've shared with a friend),
it is not — see ACLs below.

What Tailscale does **not** protect against:

1. **Non-Tailscale interfaces.** Hearthbay binds `0.0.0.0`, so it also
   listens on your LAN/Wi-Fi address. Anyone on the same home or coffee-shop
   network can reach it directly, no tailnet membership required. This is the
   single biggest gap in the current setup.
2. **Your own browser as a confused deputy.** A malicious website you visit
   on a tailnet device can attempt cross-origin requests, and via **DNS
   rebinding** can sometimes bypass same-origin protections entirely: the
   attacker's page re-resolves its own hostname to your hearthbay IP and then
   issues same-origin reads/writes. Unauthenticated local HTTP services are
   the textbook target for this attack. Defense is cheap: validate the `Host`
   header and the `Origin` on WebSocket upgrades.
3. **A compromised tailnet device.** Malware on any enrolled device has full
   hearthbay access. Tailscale ACLs reduce which devices can reach the port at
   all.

## Hardening on a tailnet (ordered by value)

### 1. Stop listening on non-Tailscale interfaces

The one change that should be considered required. Options, best first:

- **Bind to the Tailscale IP.** Make the bind address configurable
  (`HEARTHBAY_HOST`, default `0.0.0.0` for compatibility) and set it to the
  machine's `100.x.y.z` address — or implement a `HEARTHBAY_HOST=tailscale`
  mode that resolves the IP from `tailscale ip -4` at startup, so the service
  survives IP reassignment.
- **Bind to `127.0.0.1` and front it with `tailscale serve`** (see below) —
  then nothing is reachable except through Tailscale itself.
- Stopgap, no code change: a firewall rule —
  `sudo ufw deny 7682 && sudo ufw allow in on tailscale0 to any port 7682`.

### 2. Validate Host and WebSocket Origin (DNS-rebinding defense)

Reject requests whose `Host` header isn't an expected value (the machine's
tailnet name, `localhost` for development), and reject WebSocket upgrades on
`/term/` whose `Origin` doesn't match. A few lines of middleware; closes the
rebinding hole and blocks cross-origin `fetch()` from malicious pages even
where the browser would otherwise send the request.

The allowlist is auto-built at startup from names that can only mean this
machine. Because the service can start before `tailscaled` (or even the
network) has come up — freezing the list without the MagicDNS FQDN and 403'ing
every request until a restart — it **self-heals**: a miss on a plausibly-legit
host (a `*.ts.net` name or a CGNAT IP, never an attacker's arbitrary `Host`)
triggers a rate-limited re-detection until the Tailscale identity resolves once,
then stops. `HEARTHBAY_ALLOWED_HOSTS` pins extra names belt-and-suspenders.

### 3. Serve over `tailscale serve` (TLS + identity for free)

`tailscale serve --bg https / http://127.0.0.1:7682` gives you:

- **HTTPS** with a real Let's Encrypt certificate for your
  `machine.tailnet.ts.net` name — needed anyway for PWA features
  (service worker, push) without `localhost` exceptions, and it encrypts the
  hop even on the LAN if you keep a LAN bind.
- **Identity headers**: Tailscale injects `Tailscale-User-Login` on each
  proxied request. Hearthbay could (cheaply) check this against an allowed
  user — an application-level auth check that costs no UX, because Tailscale
  already did the authentication.

### 4. Tailscale ACLs — least privilege on the tailnet

By default every tailnet device can reach every port on every node. Pin
hearthbay down in the tailnet policy file so only your client devices reach
it:

```jsonc
{
  "acls": [
    { "action": "accept",
      "src":    ["george@github"],            // or a device tag
      "dst":    ["hearthbay-host:7682,7883"] }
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
  `ProtectSystem=strict` + `ReadWritePaths=` for `~/.hearthbay` and the
  upload dir, `PrivateTmp=yes`. Limited benefit — the service's *job* is
  shell access as this user — but it contains bugs in hearthbay itself.
- **Run agent sessions as a dedicated user** (`hearthbay-agents`) if you want
  the blast radius of a hijacked terminal to be smaller than your main
  account. High friction; only worth it if the tailnet has other users.
- **Rate limiting** on push (`/api/push/test`) and session-creation routes —
  irrelevant to a real attacker (they'd use the terminal), but cheap
  protection against buggy clients and accidental loops.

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
  hearthbay normally.

If hearthbay must be directly reachable from arbitrary networks, the model to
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
     oauth2-proxy, Authelia, or Pomerium in front; hearthbay binds
     `127.0.0.1` and trusts only the proxy. You inherit MFA, session expiry,
     lockout, and audit logs without writing auth code. Verify the proxy
     authenticates *upgrade* requests too (all of the above do).
   - **mTLS**: client certificates at the proxy. Phenomenal security, no
     passwords to brute-force; certificate distribution to phones is the
     pain. This is the closest analogue to Tailscale's device-key model.
   - **Built-in token auth**: a long random bearer token (cookie after first
     visit, checked by middleware on every route *and* the upgrade handler),
     constant-time comparison, plus rate limiting/lockout on failures. Least
     moving parts, but now hearthbay owns session management, CSRF (cookies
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
prompts; hearthbay exposes a general HTTP app whose purpose is arbitrary
command execution. The richer surface means the proxy-with-MFA option (or
staying Tailscale-only) is worth more than any amount of in-app hardening.

## Checklist

Tailnet deployment (current model):

- [ ] Bind to the Tailscale IP or `127.0.0.1` — not `0.0.0.0`
- [ ] Validate `Host` header; validate `Origin` on WebSocket upgrades
- [ ] Front with `tailscale serve` for HTTPS (+ optionally check `Tailscale-User-Login`)
- [ ] Tailnet ACL restricting the hearthbay ports to your devices
- [ ] MFA on the Tailscale identity provider; device approval on
- [ ] systemd sandboxing on the service units

Any-network deployment (only if unavoidable):

- [ ] Everything above, plus:
- [ ] TLS termination (reverse proxy or Funnel)
- [ ] Authentication on every route **and** the WebSocket upgrade —
      preferably an authenticating reverse proxy with MFA
- [ ] hearthbay bound to `127.0.0.1`, proxy as sole ingress
- [ ] Rate limiting + lockout on auth
- [ ] CSRF defenses if cookie sessions are introduced
- [ ] Access logging with identity attribution
