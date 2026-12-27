// Network guard: bind-address resolution and Host/Origin validation.
//
// Hearthbay has no authentication — the network is the only gate (see
// security.md). That makes two things matter at the HTTP layer:
//
//  1. Which interface we listen on. By default only this computer
//     (127.0.0.1), with `tailscale serve` as the way in from other devices.
//     HEARTHBAY_HOST opens it wider: an address, 0.0.0.0 for every network,
//     or the special value "tailscale", which resolves the machine's
//     Tailscale IPv4 at startup.
//
//  2. Which Host/Origin values we accept. An unauthenticated local HTTP
//     service is the textbook DNS-rebinding target: a malicious page
//     re-resolves its own hostname to this machine's IP and then issues
//     same-origin requests — but the browser still sends the *attacker's*
//     hostname in Host/Origin. Rejecting unknown values closes the hole.
//     The allowlist is auto-built from names that can only refer to this
//     machine (localhost, its hostname, its interface IPs, its Tailscale
//     IPs and MagicDNS name), plus HEARTHBAY_ALLOWED_HOSTS extras.
//
//  3. Which page a request comes from. "This machine" is not enough: a dev
//     server an agent started on another port is this machine too, and its
//     page must not drive the terminals. An Origin has to be the very address
//     the request was sent to (Host), or one the operator named.

const os = require('os');
const fs = require('fs');
const { execFileSync } = require('child_process');
const peer = require('./peer-uid');

// Lowercase, strip IPv6 brackets and zone index, strip trailing dot
// (DNSName from tailscale is FQDN-with-dot; browsers may send either).
function normalizeHost(h) {
  let s = String(h || '').trim().toLowerCase();
  if (s.startsWith('[') && s.endsWith(']')) s = s.slice(1, -1);
  const zone = s.indexOf('%');
  if (zone !== -1) s = s.slice(0, zone);
  if (s.endsWith('.')) s = s.slice(0, -1);
  return s;
}

// Extract the host part of a Host header: "name:port", "[v6]:port",
// "[v6]", bare "v6" (multiple colons, no brackets), or plain "name".
function hostFromHeader(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  if (raw.startsWith('[')) {
    const end = raw.indexOf(']');
    if (end === -1) return '';
    return normalizeHost(raw.slice(0, end + 1));
  }
  const first = raw.indexOf(':');
  if (first !== -1 && raw.indexOf(':', first + 1) !== -1) {
    return normalizeHost(raw); // bare IPv6 literal, no port
  }
  return normalizeHost(first === -1 ? raw : raw.slice(0, first));
}

// MagicDNS names derived from /etc/resolv.conf search domains. Fallback
// for when the tailscale CLI is unavailable or silently empty (observed
// with the snap build under confinement). Restricted to *.ts.net domains
// on purpose: search domains handed out by an untrusted LAN's DHCP are
// attacker-influenced, and allowlisting hostname.<evil-domain> would
// reopen the rebinding hole this module exists to close.
function tsNamesFromResolvConf(hostname, deps = {}) {
  try {
    const txt = (deps.readFile || fs.readFileSync)('/etc/resolv.conf', 'utf8');
    const names = [];
    for (const line of txt.split('\n')) {
      const m = line.trim().match(/^search\s+(.+)$/);
      if (!m) continue;
      for (const domain of m[1].split(/\s+/)) {
        const d = normalizeHost(domain);
        if (d.endsWith('.ts.net')) names.push(`${normalizeHost(hostname)}.${d}`);
      }
    }
    return names;
  } catch (_) {
    return [];
  }
}

// This machine's Tailscale identity, best-effort. Returns { ips, names };
// empty arrays when tailscale isn't installed or isn't running. The CLI
// is the primary source; resolv.conf supplies the MagicDNS name when the
// CLI yields nothing (its exit code is 0 even then, so check content).
function detectTailscale() {
  let ips = [];
  let names = [];
  try {
    const out = execFileSync(
      'tailscale', ['status', '--json', '--self=true', '--peers=false'],
      { encoding: 'utf8', timeout: 3000 },
    );
    const st = JSON.parse(out);
    const self = st.Self || {};
    ips = self.TailscaleIPs || st.TailscaleIPs || [];
    const dns = normalizeHost(self.DNSName || '');
    // MagicDNS resolves both the FQDN and the bare machine label.
    if (dns) names = [dns, dns.split('.')[0]];
  } catch (_) { /* fall through to resolv.conf */ }
  if (!names.length) names = tsNamesFromResolvConf(os.hostname());
  return { ips, names };
}

// Tailscale assigns IPv4s from the CGNAT block 100.64.0.0/10. Used to find
// the tailscale interface address when the CLI is unavailable.
function isCgnat(ip) {
  const m = String(ip).match(/^100\.(\d+)\.\d+\.\d+$/);
  return !!m && +m[1] >= 64 && +m[1] <= 127;
}

// Resolve HEARTHBAY_HOST into a bind address. Unset means loopback: there is
// no login, so reaching further has to be asked for. "tailscale" resolves the
// Tailscale IPv4 and throws when none is found — failing fast (systemd
// restarts us in 5s) beats silently binding to the wrong interface while
// tailscaled is still coming up.
function resolveBindHost(spec, deps = {}) {
  const s = String(spec || '').trim();
  if (!s) return '127.0.0.1';
  if (s.toLowerCase() !== 'tailscale') return s;
  const ts = (deps.detect || detectTailscale)();
  let v4 = ts.ips.find((ip) => ip.includes('.'));
  if (!v4) {
    // CLI unavailable — look for an interface address in Tailscale's
    // CGNAT range instead (the tun device exists iff tailscaled is up).
    const ifaces = (deps.interfaces || os.networkInterfaces)();
    for (const addrs of Object.values(ifaces)) {
      const hit = (addrs || []).find((a) => isCgnat(a.address));
      if (hit) { v4 = hit.address; break; }
    }
  }
  if (!v4) {
    throw new Error(
      'HEARTHBAY_HOST=tailscale but no Tailscale IPv4 was found — is tailscaled running?',
    );
  }
  return v4;
}

// A self-heal refresh shells out to tailscale at most once per this interval,
// bounding the cost of the lazy refresh in buildAllowedHosts (see below).
const REFRESH_INTERVAL_MS = 5000;

// One HEARTHBAY_ALLOWED_HOSTS entry (or HEARTHBAY_PUBLIC_URL): a name
// ("proxy.example"), a name and port ("proxy.example:8443") or a full origin
// ("https://proxy.example:8443"). -> { host, origins }
// origins: the page addresses trusted even when Host differs, for a reverse
// proxy that rewrites it. A bare name means the standard web ports only, so
// listing the machine's own name doesn't let in every port on it.
function parseExtra(entry) {
  const e = String(entry || '').trim();
  let urls;
  if (/^https?:\/\//i.test(e)) urls = [e];
  else {
    const host = hostFromHeader(e);
    if (!host) return null;
    const h = host.includes(':') ? `[${host}]` : host;
    const port = portFromHeader(e);
    urls = [`https://${h}${port ? `:${port}` : ''}`, `http://${h}${port ? `:${port}` : ''}`];
  }
  try {
    const parsed = urls.map((u) => new URL(u));
    return { host: normalizeHost(parsed[0].hostname), origins: parsed.map(originKey) };
  } catch (_) { return null; }
}

function portFromHeader(value) {
  const raw = String(value || '').trim();
  const m = raw.startsWith('[') ? /\]:(\d+)$/.exec(raw) : /^[^:]*:(\d+)$/.exec(raw);
  return m ? m[1] : '';
}

// "https://Name.ts.net." and "https://name.ts.net:443" are the same place.
function originKey(url) {
  return `${url.protocol}//${normalizeHost(url.hostname)}:${url.port || (url.protocol === 'https:' ? '443' : '80')}`;
}

// Build the Host/Origin allowlist. `extraCsv` is HEARTHBAY_ALLOWED_HOSTS;
// "*" anywhere in it disables validation entirely (escape hatch).
// `deps` allows tests to inject hostname/interfaces/tailscale/clock;
// deps.publicUrl is HEARTHBAY_PUBLIC_URL, trusted like an entry of the list.
function buildAllowedHosts(extraCsv, deps = {}) {
  const extras = String(extraCsv || '')
    .split(',').map((s) => s.trim()).filter(Boolean);
  if (extras.includes('*')) return { wildcard: true, hosts: new Set(), origins: new Set(), maybeRefresh() {} };
  if (deps.publicUrl) extras.push(String(deps.publicUrl));

  const hosts = new Set(['localhost', '127.0.0.1', '::1']);

  const hostname = normalizeHost((deps.hostname || os.hostname)());
  if (hostname) {
    hosts.add(hostname);
    if (!hostname.includes('.')) hosts.add(`${hostname}.local`);
  }

  const interfacesFn = deps.interfaces || os.networkInterfaces;
  const detect = deps.detect || detectTailscale;
  const now = deps.now || Date.now;

  // Every address assigned to a local interface can only mean "this
  // machine", so accepting them preserves direct-by-IP access (LAN or
  // Tailscale) without weakening the rebinding defense — an attacker's
  // rebound page always carries the attacker's *hostname*, never our IP.
  // Re-runnable: at early boot the network stack may not have assigned
  // addresses yet (network.target does not guarantee it), so even the
  // LAN/Tailscale IPs can be absent on the first pass.
  function addInterfaceAddrs() {
    const ifaces = interfacesFn();
    for (const addrs of Object.values(ifaces)) {
      for (const a of addrs || []) hosts.add(normalizeHost(a.address));
    }
  }

  // Add this machine's Tailscale identity. Returns true once anything is
  // found — our signal that tailscaled is finally up and we can stop probing.
  function addTailscale() {
    const ts = detect();
    let found = false;
    for (const ip of ts.ips) { hosts.add(normalizeHost(ip)); found = true; }
    for (const name of ts.names) { hosts.add(normalizeHost(name)); found = true; }
    return found;
  }

  addInterfaceAddrs();
  let resolved = addTailscale();
  const origins = new Set();
  for (const e of extras) {
    const x = parseExtra(e);
    if (!x) continue;
    hosts.add(x.host);
    for (const o of x.origins) origins.add(o);
  }

  // Self-heal the boot race. The allowlist is built once, but the service can
  // start before tailscaled (or even the network) is ready — which freezes the
  // list WITHOUT the MagicDNS FQDN / Tailscale IP, so every phone request then
  // 403s until a manual restart. On a miss that could plausibly be a Tailscale
  // name — a *.ts.net host or a CGNAT IP, never an attacker's arbitrary Host,
  // which must not be able to provoke a CLI call — re-detect (rate-limited)
  // until we resolve once, then stop. The rebinding defense is unchanged: we
  // only ever add names that provably mean this machine.
  let lastRefresh = 0;
  function maybeRefresh(missedHost) {
    if (resolved) return;
    if (!(missedHost.endsWith('.ts.net') || isCgnat(missedHost))) return;
    const t = now();
    if (t - lastRefresh < REFRESH_INTERVAL_MS) return;
    lastRefresh = t;
    addInterfaceAddrs();
    if (addTailscale()) resolved = true;
  }

  return { wildcard: false, hosts, origins, maybeRefresh };
}

function hostAllowed(hostHeader, allowed) {
  if (allowed.wildcard) return true;
  const host = hostFromHeader(hostHeader);
  if (!host) return false;
  if (allowed.hosts.has(host)) return true;
  // Miss: the allowlist may be stale from a boot-time race. Attempt a bounded
  // self-heal (a no-op once resolved, or for hosts that can't be Tailscale)
  // and re-check.
  if (allowed.maybeRefresh) allowed.maybeRefresh(host);
  return allowed.hosts.has(host);
}

// Origin must parse and its hostname must be allowlisted. "null" origins
// (sandboxed iframes, some redirect tricks) are rejected. Callers only
// invoke this when an Origin header is present — non-browser clients
// don't send one and aren't the rebinding/CSRF threat.
function originAllowed(origin, allowed) {
  if (allowed.wildcard) return true;
  let url;
  try {
    url = new URL(String(origin));
  } catch (_) {
    return false;
  }
  return allowed.hosts.has(normalizeHost(url.hostname));
}

// Is `origin` the address this request was sent to? Browsers always send the
// page's own host:port in Host, and `tailscale serve` passes it on unchanged;
// X-Forwarded-Host covers proxies that rewrite it. (A page can't add that
// header to a request for another origin: we never answer a CORS preflight.)
// Neither header carries a scheme: a missing port means the origin's default.
function sameOrigin(origin, req, allowed) {
  if (allowed.wildcard) return true;
  let url;
  try { url = new URL(String(origin)); } catch (_) { return false; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  if (allowed.origins && allowed.origins.has(originKey(url))) return true;
  const h = req.headers;
  // Served over https, so a page on plain http is another site even where
  // both leave the port out.
  if (url.protocol === 'http:' && firstOf(h['x-forwarded-proto']) === 'https') return false;
  const dflt = url.protocol === 'https:' ? '443' : '80';
  return [h.host, firstOf(h['x-forwarded-host'])].some((v) => v
    && hostFromHeader(v) === normalizeHost(url.hostname)
    && (portFromHeader(v) || dflt) === (url.port || dflt));
}
function firstOf(v) { return String(v || '').split(',')[0].trim().toLowerCase(); }

// What the browser itself says about who is asking (Sec-Fetch-*, sent to
// https and localhost addresses). It covers the requests that carry no
// Origin, such as an <img> on any website pointing here.
//   writes, WebSockets   only from our own pages
//   reads                not from other sites, except the user following a link
function fetchSiteAllowed(req, upgrade) {
  const h = req.headers;
  const site = h['sec-fetch-site'];
  if (site !== 'cross-site' && site !== 'same-site') return true;
  if (upgrade || (req.method !== 'GET' && req.method !== 'HEAD')) return false;
  if (site === 'same-site') return true;
  return h['sec-fetch-mode'] === 'navigate' && !/^(iframe|frame|embed|object|fencedframe)$/.test(h['sec-fetch-dest'] || '');
}

// Shared accept/reject decision for plain requests and WS upgrades.
// `requiredTsUser` (HEARTHBAY_REQUIRE_TS_USER) checks the identity header
// injected by `tailscale serve` — only meaningful when the server is bound
// to 127.0.0.1 so the proxy is the sole path in from outside (a direct client
// could forge the header otherwise). Other users of this machine are told
// apart by who owns their end of the connection (peer-uid.js, Linux).
// opts.nullOriginPath: a RegExp of paths whose GET/HEAD may carry
// "Origin: null", or come from "another site" (the HTML preview's sandboxed
// pages loading their own files; those routes check their own capability
// token).
// opts.upgrade: a WebSocket handshake, a GET that opens a live terminal.
function requestAllowed(req, allowed, requiredTsUser, opts) {
  if (!hostAllowed(req.headers.host, allowed)) {
    return { ok: false, reason: `Host "${req.headers.host || ''}" not allowed — add it to HEARTHBAY_ALLOWED_HOSTS if legitimate` };
  }
  const origin = req.headers.origin;
  const preview = !!(opts && opts.nullOriginPath)
    && (req.method === 'GET' || req.method === 'HEAD') && opts.nullOriginPath.test(String(req.url || '').split('?')[0]);
  const nullOk = origin === 'null' && preview;
  if (origin !== undefined && !nullOk && !(originAllowed(origin, allowed) && sameOrigin(origin, req, allowed))) {
    return { ok: false, reason: `Origin "${origin}" not allowed — if a proxy serves Hearthbay there, add it to HEARTHBAY_ALLOWED_HOSTS` };
  }
  if (!allowed.wildcard && !preview && !fetchSiteAllowed(req, !!(opts && opts.upgrade))) {
    return { ok: false, reason: 'Request from another site' };
  }
  if (requiredTsUser) {
    const got = String(req.headers['tailscale-user-login'] || '').toLowerCase();
    if (got !== requiredTsUser.toLowerCase()) {
      return { ok: false, reason: 'Tailscale identity required' };
    }
  }
  return { ok: true };
}

// The right name, but from whom? Any program here can send it. Whoever lets a
// request in asks this too, after requestAllowed().
async function identityProven(req, requiredTsUser) {
  return !requiredTsUser || (await peer.trusted(req.socket)) !== false;
}
const NOT_PROVEN = 'Tailscale identity not from tailscale serve';

// Express middleware form. Registered before static/routes so every HTTP
// request — including the /term ttyd proxy fallback — sits behind it. The
// terminal WebSocket upgrades (the native /ws/term bridge and the ttyd proxy)
// bypass Express, so they run the parallel upgradeAllowed() check instead.
function expressGuard(allowed, requiredTsUser, opts) {
  return function netguard(req, res, next) {
    const verdict = requestAllowed(req, allowed, requiredTsUser, opts);
    if (!verdict.ok) {
      return res.status(403).json({ error: verdict.reason });
    }
    if (!requiredTsUser) return next();
    identityProven(req, requiredTsUser).then((ok) => { if (ok) next(); else res.status(403).json({ error: NOT_PROVEN }); }, next);
  };
}

// A request made on this machine itself (an update checking the server it just
// started): not one a proxy such as `tailscale serve` passed on, which comes
// from here too but says for whom, and not a page's that had a foreign name
// point here.
function fromThisMachine(req) {
  const ip = String((req.socket && req.socket.remoteAddress) || '').replace(/^::ffff:/, '');
  if (!/^127\./.test(ip) && ip !== '::1') return false;
  if (Object.keys(req.headers).some((h) => /^(x-forwarded-|x-real-ip$|forwarded$|via$|tailscale-|cf-)/.test(h))) return false;
  return ['localhost', '127.0.0.1', '::1'].includes(hostFromHeader(req.headers.host));
}

// WebSocket upgrade form: write a real 403 before dropping the socket so
// clients see a rejection rather than a hang. -> Promise
async function upgradeAllowed(req, socket, allowed, requiredTsUser) {
  const verdict = requestAllowed(req, allowed, requiredTsUser, { upgrade: true });
  if (!verdict.ok || !(await identityProven(req, requiredTsUser))) {
    try {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    } catch (_) {}
    socket.destroy();
    return false;
  }
  return true;
}

module.exports = {
  normalizeHost,
  hostFromHeader,
  detectTailscale,
  tsNamesFromResolvConf,
  isCgnat,
  resolveBindHost,
  buildAllowedHosts,
  hostAllowed,
  originAllowed,
  sameOrigin,
  requestAllowed,
  expressGuard,
  fromThisMachine,
  upgradeAllowed,
};
