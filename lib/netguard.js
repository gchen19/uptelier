// Network guard: bind-address resolution and Host/Origin validation.
//
// Hearthbay has no authentication — the network is the only gate (see
// security.md). That makes two things matter at the HTTP layer:
//
//  1. Which interface we listen on. The historical default (0.0.0.0) also
//     exposes the dashboard on the LAN/Wi-Fi address, not just Tailscale.
//     HEARTHBAY_HOST fixes that; the special value "tailscale" resolves the
//     machine's Tailscale IPv4 at startup.
//
//  2. Which Host/Origin values we accept. An unauthenticated local HTTP
//     service is the textbook DNS-rebinding target: a malicious page
//     re-resolves its own hostname to this machine's IP and then issues
//     same-origin requests — but the browser still sends the *attacker's*
//     hostname in Host/Origin. Rejecting unknown values closes the hole.
//     The allowlist is auto-built from names that can only refer to this
//     machine (localhost, its hostname, its interface IPs, its Tailscale
//     IPs and MagicDNS name), plus HEARTHBAY_ALLOWED_HOSTS extras.

const os = require('os');
const fs = require('fs');
const { execFileSync } = require('child_process');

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

// Resolve HEARTHBAY_HOST into a bind address. "tailscale" resolves the
// Tailscale IPv4 and throws when none is found — failing fast (systemd
// restarts us in 5s) beats silently binding to the wrong interface while
// tailscaled is still coming up.
function resolveBindHost(spec, deps = {}) {
  const s = String(spec || '').trim();
  if (!s) return '0.0.0.0';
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

// Build the Host/Origin allowlist. `extraCsv` is HEARTHBAY_ALLOWED_HOSTS;
// "*" anywhere in it disables validation entirely (escape hatch).
// `deps` allows tests to inject hostname/interfaces/tailscale/clock.
function buildAllowedHosts(extraCsv, deps = {}) {
  const extras = String(extraCsv || '')
    .split(',').map((s) => s.trim()).filter(Boolean);
  if (extras.includes('*')) return { wildcard: true, hosts: new Set(), maybeRefresh() {} };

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
  for (const e of extras) hosts.add(normalizeHost(e));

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

  return { wildcard: false, hosts, maybeRefresh };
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

// Shared accept/reject decision for plain requests and WS upgrades.
// `requiredTsUser` (HEARTHBAY_REQUIRE_TS_USER) checks the identity header
// injected by `tailscale serve` — only meaningful when the server is bound
// to 127.0.0.1 so the proxy is the sole path in (a direct client could
// forge the header otherwise).
function requestAllowed(req, allowed, requiredTsUser) {
  if (!hostAllowed(req.headers.host, allowed)) {
    return { ok: false, reason: `Host "${req.headers.host || ''}" not allowed — add it to HEARTHBAY_ALLOWED_HOSTS if legitimate` };
  }
  const origin = req.headers.origin;
  if (origin !== undefined && !originAllowed(origin, allowed)) {
    return { ok: false, reason: `Origin "${origin}" not allowed` };
  }
  if (requiredTsUser) {
    const got = String(req.headers['tailscale-user-login'] || '').toLowerCase();
    if (got !== requiredTsUser.toLowerCase()) {
      return { ok: false, reason: 'Tailscale identity required' };
    }
  }
  return { ok: true };
}

// Express middleware form. Registered before static/routes so every HTTP
// request — including the /term ttyd proxy fallback — sits behind it. The
// terminal WebSocket upgrades (the native /ws/term bridge and the ttyd proxy)
// bypass Express, so they run the parallel upgradeAllowed() check instead.
function expressGuard(allowed, requiredTsUser) {
  return function netguard(req, res, next) {
    const verdict = requestAllowed(req, allowed, requiredTsUser);
    if (!verdict.ok) {
      return res.status(403).json({ error: verdict.reason });
    }
    next();
  };
}

// WebSocket upgrade form: write a real 403 before dropping the socket so
// clients see a rejection rather than a hang.
function upgradeAllowed(req, socket, allowed, requiredTsUser) {
  const verdict = requestAllowed(req, allowed, requiredTsUser);
  if (!verdict.ok) {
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
  requestAllowed,
  expressGuard,
  upgradeAllowed,
};
