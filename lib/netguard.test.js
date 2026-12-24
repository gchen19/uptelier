const test = require('node:test');
const assert = require('node:assert');
const netguard = require('./netguard');

// Deterministic deps so tests never shell out to tailscale or read real
// interfaces.
const deps = {
  hostname: () => 'workshop',
  interfaces: () => ({
    lo: [{ address: '127.0.0.1' }, { address: '::1' }],
    wlan0: [{ address: '192.168.1.116' }, { address: 'fe80::abcd%wlan0' }],
  }),
  detect: () => ({
    ips: ['100.101.102.110', 'fd7a:115c:a1e0::1234:5678'],
    names: ['workshop.tail0a1b2c.ts.net', 'workshop'],
  }),
};

test('normalizeHost lowercases, strips brackets, zone, trailing dot', () => {
  assert.equal(netguard.normalizeHost('LocalHost'), 'localhost');
  assert.equal(netguard.normalizeHost('[::1]'), '::1');
  assert.equal(netguard.normalizeHost('fe80::1%eth0'), 'fe80::1');
  assert.equal(netguard.normalizeHost('host.ts.net.'), 'host.ts.net');
});

test('hostFromHeader handles name:port, [v6]:port, bare v6', () => {
  assert.equal(netguard.hostFromHeader('example.com:7682'), 'example.com');
  assert.equal(netguard.hostFromHeader('example.com'), 'example.com');
  assert.equal(netguard.hostFromHeader('[fd7a::1]:7682'), 'fd7a::1');
  assert.equal(netguard.hostFromHeader('[fd7a::1]'), 'fd7a::1');
  assert.equal(netguard.hostFromHeader('fd7a:115c::1'), 'fd7a:115c::1');
  assert.equal(netguard.hostFromHeader(''), '');
  assert.equal(netguard.hostFromHeader(undefined), '');
});

test('resolveBindHost: empty → this computer only, literal passthrough, tailscale mode', () => {
  assert.equal(netguard.resolveBindHost(''), '127.0.0.1');
  assert.equal(netguard.resolveBindHost('  '), '127.0.0.1');
  assert.equal(netguard.resolveBindHost(undefined), '127.0.0.1');
  assert.equal(netguard.resolveBindHost('0.0.0.0'), '0.0.0.0', 'every network, when asked for');
  assert.equal(netguard.resolveBindHost('127.0.0.1'), '127.0.0.1');
  assert.equal(netguard.resolveBindHost('tailscale', deps), '100.101.102.110');
  assert.equal(netguard.resolveBindHost('TAILSCALE', deps), '100.101.102.110');
});

test('resolveBindHost: tailscale mode throws without a v4 address', () => {
  assert.throws(
    () => netguard.resolveBindHost('tailscale', {
      detect: () => ({ ips: [], names: [] }),
      // No CGNAT address among the interfaces either.
      interfaces: () => ({ lo: [{ address: '127.0.0.1' }], wlan0: [{ address: '192.168.1.5' }] }),
    }),
    /no Tailscale IPv4/,
  );
});

test('resolveBindHost: falls back to a CGNAT interface address when the CLI yields nothing', () => {
  const v4 = netguard.resolveBindHost('tailscale', {
    detect: () => ({ ips: [], names: [] }),
    interfaces: () => ({
      wlan0: [{ address: '192.168.1.5' }],
      tailscale0: [{ address: '100.101.102.103' }],
    }),
  });
  assert.equal(v4, '100.101.102.103');
});

test('isCgnat matches only 100.64.0.0/10', () => {
  assert.ok(netguard.isCgnat('100.64.0.1'));
  assert.ok(netguard.isCgnat('100.101.102.110'));
  assert.ok(netguard.isCgnat('100.127.255.254'));
  assert.ok(!netguard.isCgnat('100.63.255.254'));
  assert.ok(!netguard.isCgnat('100.128.0.1'));
  assert.ok(!netguard.isCgnat('10.0.0.1'));
  assert.ok(!netguard.isCgnat('192.168.1.116'));
  assert.ok(!netguard.isCgnat('not-an-ip'));
});

test('tsNamesFromResolvConf derives the MagicDNS FQDN from ts.net search domains only', () => {
  const readFile = () => 'nameserver 100.100.100.100\nsearch tail0a1b2c.ts.net lan attacker.example\n';
  assert.deepEqual(
    netguard.tsNamesFromResolvConf('workshop', { readFile }),
    ['workshop.tail0a1b2c.ts.net'],
  );
  // No ts.net search domain → nothing; unreadable file → nothing.
  assert.deepEqual(
    netguard.tsNamesFromResolvConf('host', { readFile: () => 'nameserver 1.1.1.1\n' }),
    [],
  );
  assert.deepEqual(
    netguard.tsNamesFromResolvConf('host', { readFile: () => { throw new Error('EACCES'); } }),
    [],
  );
});

test('buildAllowedHosts picks up the resolv.conf MagicDNS fallback via detect', () => {
  // Simulates the snap-confined tailscale CLI yielding nothing: detect()
  // returns names from the resolv.conf path only.
  const allowed = netguard.buildAllowedHosts('', {
    ...deps,
    detect: () => ({ ips: [], names: ['workshop.tail0a1b2c.ts.net'] }),
  });
  assert.ok(allowed.hosts.has('workshop.tail0a1b2c.ts.net'));
});

test('buildAllowedHosts includes localhost, hostname, interface + tailscale identities', () => {
  const allowed = netguard.buildAllowedHosts('', deps);
  assert.equal(allowed.wildcard, false);
  for (const h of [
    'localhost', '127.0.0.1', '::1',
    'workshop', 'workshop.local',
    '192.168.1.116', 'fe80::abcd',
    '100.101.102.110', 'fd7a:115c:a1e0::1234:5678',
    'workshop.tail0a1b2c.ts.net',
  ]) {
    assert.ok(allowed.hosts.has(h), `expected allowlist to contain ${h}`);
  }
});

test('buildAllowedHosts merges extras and honors wildcard', () => {
  const allowed = netguard.buildAllowedHosts('Proxy.Example.COM, other.ts.net.', deps);
  assert.ok(allowed.hosts.has('proxy.example.com'));
  assert.ok(allowed.hosts.has('other.ts.net'));
  const wild = netguard.buildAllowedHosts('foo,*', deps);
  assert.equal(wild.wildcard, true);
});

test('hostAllowed accepts known hosts with ports, rejects unknown and missing', () => {
  const allowed = netguard.buildAllowedHosts('', deps);
  assert.ok(netguard.hostAllowed('localhost:7682', allowed));
  assert.ok(netguard.hostAllowed('100.101.102.110:7682', allowed));
  assert.ok(netguard.hostAllowed('[fd7a:115c:a1e0::1234:5678]:7682', allowed));
  assert.ok(netguard.hostAllowed('workshop.tail0a1b2c.ts.net', allowed));
  assert.ok(!netguard.hostAllowed('evil.com:7682', allowed));
  assert.ok(!netguard.hostAllowed('evil.com', allowed));
  assert.ok(!netguard.hostAllowed('', allowed));
  assert.ok(!netguard.hostAllowed(undefined, allowed));
});

test('originAllowed accepts same-machine origins, rejects others and null', () => {
  const allowed = netguard.buildAllowedHosts('', deps);
  assert.ok(netguard.originAllowed('http://localhost:7682', allowed));
  assert.ok(netguard.originAllowed('https://workshop.tail0a1b2c.ts.net', allowed));
  assert.ok(netguard.originAllowed('http://[fd7a:115c:a1e0::1234:5678]:7682', allowed));
  assert.ok(!netguard.originAllowed('http://evil.com', allowed));
  assert.ok(!netguard.originAllowed('null', allowed));
  assert.ok(!netguard.originAllowed('garbage', allowed));
});

test('wildcard disables host and origin validation', () => {
  const wild = netguard.buildAllowedHosts('*', deps);
  assert.ok(netguard.hostAllowed('evil.com', wild));
  assert.ok(netguard.originAllowed('http://evil.com', wild));
});

test('hostAllowed self-heals the boot race: bounded, one-shot, never for a forged Host', () => {
  let clock = 1_000_000;
  let tsUp = false;
  let detectCalls = 0;
  const dyn = {
    hostname: () => 'workshop',
    interfaces: () => ({ lo: [{ address: '127.0.0.1' }, { address: '::1' }] }),
    now: () => clock,
    detect: () => {
      detectCalls += 1;
      return tsUp
        ? { ips: ['100.101.102.110'], names: ['workshop.tail0a1b2c.ts.net'] }
        : { ips: [], names: [] };
    },
  };
  // Built while tailscaled is still down → FQDN absent (the frozen-allowlist bug).
  const allowed = netguard.buildAllowedHosts('', dyn);
  assert.equal(detectCalls, 1);
  assert.ok(!allowed.hosts.has('workshop.tail0a1b2c.ts.net'));

  // A forged Host must NEVER provoke a detection — no CLI cost for attackers.
  assert.ok(!netguard.hostAllowed('evil.example.com', allowed));
  assert.equal(detectCalls, 1);

  // First *.ts.net miss triggers one refresh; tailscale still down → still rejected.
  assert.ok(!netguard.hostAllowed('workshop.tail0a1b2c.ts.net', allowed));
  assert.equal(detectCalls, 2);

  // Within the interval, further misses are rate-limited (no new detect call).
  clock += 1000;
  assert.ok(!netguard.hostAllowed('workshop.tail0a1b2c.ts.net', allowed));
  assert.equal(detectCalls, 2);

  // Past the interval and tailscale now up → refresh resolves; the host (with
  // a :port) now passes and the FQDN is in the set.
  clock += 5000;
  tsUp = true;
  assert.ok(netguard.hostAllowed('workshop.tail0a1b2c.ts.net:8443', allowed));
  assert.equal(detectCalls, 3);
  assert.ok(allowed.hosts.has('workshop.tail0a1b2c.ts.net'));

  // Once resolved, no further detection ever — even long past the interval.
  clock += 100_000;
  assert.ok(netguard.hostAllowed('workshop.tail0a1b2c.ts.net', allowed));
  assert.equal(detectCalls, 3);
});

test('self-heal also triggers on a CGNAT IP miss', () => {
  let detectCalls = 0;
  const allowed = netguard.buildAllowedHosts('', {
    hostname: () => 'h',
    interfaces: () => ({ lo: [{ address: '127.0.0.1' }] }),
    now: () => 2_000_000,
    detect: () => { detectCalls += 1; return { ips: [], names: [] }; },
  });
  assert.equal(detectCalls, 1);
  assert.ok(!netguard.hostAllowed('100.101.102.110', allowed)); // CGNAT → refresh
  assert.equal(detectCalls, 2);
});

test('requestAllowed: host gate, origin-when-present, tailscale identity', () => {
  const allowed = netguard.buildAllowedHosts('', deps);
  const ok = netguard.requestAllowed(
    { headers: { host: 'localhost:7682' } }, allowed, '');
  assert.equal(ok.ok, true);

  // Origin absent (curl, native apps) passes; bad origin fails.
  const badOrigin = netguard.requestAllowed(
    { headers: { host: 'localhost:7682', origin: 'http://evil.com' } }, allowed, '');
  assert.equal(badOrigin.ok, false);

  const badHost = netguard.requestAllowed(
    { headers: { host: 'evil.com' } }, allowed, '');
  assert.equal(badHost.ok, false);

  // Identity required: header must match (case-insensitive), else 403.
  const noId = netguard.requestAllowed(
    { headers: { host: 'localhost' } }, allowed, 'george@github');
  assert.equal(noId.ok, false);
  const withId = netguard.requestAllowed(
    { headers: { host: 'localhost', 'tailscale-user-login': 'George@GitHub' } },
    allowed, 'george@github');
  assert.equal(withId.ok, true);
});

// ---- which page is asking ---------------------------------------------------

const FQDN = 'workshop.tail0a1b2c.ts.net';
const ask = (headers, extra = '', o = {}) => netguard.requestAllowed(
  { method: o.method || 'GET', url: o.url || '/', headers },
  netguard.buildAllowedHosts(extra, { ...deps, publicUrl: o.publicUrl }), '', o.opts).ok;

test('origin: every way the owner opens the app passes', () => {
  // tailscale serve: Host preserved, https origin without a port.
  assert.ok(ask({ host: FQDN, origin: `https://${FQDN}`, 'x-forwarded-proto': 'https', 'sec-fetch-site': 'same-origin' }));
  assert.ok(ask({ host: `${FQDN}:8443`, origin: `https://${FQDN}:8443`, 'x-forwarded-proto': 'https' }));
  // Straight to the port, by any name, on plain http.
  for (const h of ['workshop:7682', 'localhost:7682', '127.0.0.1:7682', '100.101.102.110:7682', '[fd7a:115c:a1e0::1234:5678]:7682']) {
    assert.ok(ask({ host: h, origin: `http://${h}` }), h);
    assert.ok(ask({ host: h, origin: `http://${h}` }, '', { method: 'POST' }), h);
  }
  assert.ok(ask({ host: 'workshop:7682', origin: 'http://workshop:7682' }), 'case does not matter');
  assert.ok(ask({ host: 'localhost', origin: 'http://localhost' }), 'port 80');
  assert.ok(ask({ host: 'localhost:9000', origin: 'http://localhost:9000' }), 'an ssh port forward');
});

test('origin: another port, scheme or name on the same machine is refused', () => {
  for (const origin of ['http://workshop:3000', 'http://workshop', 'https://workshop:7683', 'http://localhost:7682']) {
    assert.ok(!ask({ host: 'workshop:7682', origin }), origin);
    assert.ok(!ask({ host: 'workshop:7682', origin }, '', { method: 'POST' }), origin);
  }
  assert.ok(!ask({ host: FQDN, origin: `https://${FQDN}:3000` }));
  assert.ok(!ask({ host: FQDN, origin: `http://${FQDN}`, 'x-forwarded-proto': 'https' }), 'port 80 page against the https app');
});

test('origin: proxies that rewrite Host work through ALLOWED_HOSTS, PUBLIC_URL or X-Forwarded-Host', () => {
  const host = '127.0.0.1:7682';
  assert.ok(!ask({ host, origin: 'https://proxy.example' }));
  assert.ok(ask({ host, origin: 'https://proxy.example' }, 'proxy.example'));
  assert.ok(ask({ host, origin: 'https://proxy.example:8443' }, 'proxy.example:8443'));
  assert.ok(ask({ host, origin: 'https://proxy.example:8443' }, 'https://proxy.example:8443/'));
  assert.ok(ask({ host, origin: 'https://proxy.example' }, '', { publicUrl: 'https://proxy.example/' }));
  assert.ok(ask({ host: 'proxy.example', origin: 'https://proxy.example' }, '', { publicUrl: 'https://proxy.example' }));
  assert.ok(ask({ host, origin: 'https://proxy.example:9443', 'x-forwarded-host': 'proxy.example:9443' }, 'proxy.example'));
  // The machine's own name in the list must not open its other ports.
  assert.ok(!ask({ host: `${FQDN}:7682`, origin: `http://${FQDN}:3000` }, FQDN));
  // A forwarded name still has to be an allowed one.
  assert.ok(!ask({ host, origin: 'http://evil.com', 'x-forwarded-host': 'evil.com' }));
});

test('sec-fetch-site: other sites may link here, and nothing else', () => {
  const x = (site, mode, dest, o) => ask({ host: 'localhost:7682', 'sec-fetch-site': site, 'sec-fetch-mode': mode, 'sec-fetch-dest': dest }, '', o);
  assert.ok(x('cross-site', 'navigate', 'document'), 'a link in a mail');
  assert.ok(x('none', 'navigate', 'document'), 'typed, or the home screen icon');
  assert.ok(x('same-origin', 'cors', 'empty'));
  assert.ok(x('same-origin', 'cors', 'empty', { method: 'POST' }));
  assert.ok(!x('cross-site', 'no-cors', 'image', { url: '/api/dirs?path=x' }));
  assert.ok(!x('cross-site', 'navigate', 'iframe'));
  for (const s of ['cross-site', 'same-site']) assert.ok(!x(s, 'no-cors', 'empty', { method: 'POST' }), s);
  assert.ok(!x('same-site', 'websocket', 'websocket', { opts: { upgrade: true } }));
  // The preview's sandboxed page is "another site" to its own files.
  const opts = { nullOriginPath: /^\/preview\/[A-Za-z0-9_-]{32}\// };
  assert.ok(x('cross-site', 'no-cors', 'style', { opts, url: `/preview/${'a'.repeat(32)}/style.css` }));
  assert.ok(!x('cross-site', 'no-cors', 'script', { opts, url: '/api/windows' }));
  // "*" stays the way out.
  assert.ok(ask({ host: 'evil.com', origin: 'http://other.com', 'sec-fetch-site': 'cross-site' }, '*', { method: 'POST' }));
});
