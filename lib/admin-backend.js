// Adds the administrator terminals (lib/hearthd/admin.js) to an engine.
//
// They live in a second, elevated hearthd and appear as one more session,
// ADMIN_SESSION. Every backend call names a session, so this only routes:
// that session goes to the elevated daemon, all others to the engine itself.
//
// Two locks, for two different doors:
//   - the daemon refuses anything but a bare list without a grant (guard.js),
//     which this server gets for the passphrase and keeps in memory;
//   - the server refuses requests for the session from a browser that has not
//     given the passphrase itself (`allows`), so unlocking on the phone does
//     not open administrator shells to every other device on the tailnet.

const crypto = require('crypto');
const { HearthdBackend } = require('./hearthd-backend');
const { adminPaths, adminInstalled } = require('./hearthd/admin');

const ADMIN_SESSION = 'administrator';
const COOKIE = 'hb_admin';

const sessionOf = (target) => String(target).split(':')[0];

class AdminTerminals {
  constructor({ ns, paths, connect, autostart = false } = {}) {
    const p = paths || adminPaths({ ns });
    this.grant = null;
    this.devices = new Map(); // cookie value -> last use
    this.idleMs = 15 * 60 * 1000;
    const real = connect || require('./hearthd/client').connect;
    this.backend = new HearthdBackend({
      ns: p.ns, stateDir: p.stateDir, autostart, shell: process.platform === 'win32' ? { cmd: 'powershell.exe', args: ['-NoLogo'] } : { cmd: undefined, args: [] },
      connect: (o) => real({ ...o, ...(this.grant ? { grant: this.grant } : {}) }).then((c) => {
        c.on('locked', () => this._forget());
        return c;
      }, (e) => {
        // The grant ended while no connection was there to hear about it.
        if (e.code === 'ELOCKED' && this.grant) { this._forget(); return real(o); }
        throw e;
      }),
    });
  }

  _forget() {
    this.grant = null;
    this.devices.clear();
  }

  // -> the cookie value for this device. Throws the daemon's own error.
  async unlock(passphrase) {
    const c = await this.backend._ctl(false);
    if (!c.has('guard')) throw Object.assign(new Error('the administrator daemon has no lock; reinstall it'), { code: 'ENOGUARD' });
    const r = await c.unlock(passphrase);
    this.grant = r.grant;
    if (r.idleMs) this.idleMs = r.idleMs;
    const id = crypto.randomBytes(32).toString('hex');
    this.devices.set(id, Date.now());
    return id;
  }

  async lock() {
    this._forget();
    await this.backend._call((c) => c.request('lock')).catch(() => {});
  }

  // May the browser holding this cookie use administrator terminals now?
  allows(cookie) {
    if (!this.grant || typeof cookie !== 'string') return false;
    return this.devices.has(cookie);
  }
}

const cookieOf = (req) => {
  const m = new RegExp(`(?:^|;\\s*)${COOKIE}=([0-9a-f]{64})(?:;|$)`).exec((req.headers && req.headers.cookie) || '');
  return m ? m[1] : null;
};

// Does this request name the administrator session anywhere it could act on?
// Any path segment, and the query and body fields that carry a session or a
// "session:index": broader than today's routes, so a new one starts locked.
function namesAdmin(url, body) {
  const u = new URL(url, 'http://x');
  // As written too: URL resolves "..", the router doesn't.
  for (const seg of [...u.pathname.split('/'), ...String(url).split('?')[0].split('/')]) {
    let s = seg;
    try { s = decodeURIComponent(seg); } catch (_) { /* malformed: compare raw */ }
    if (s === ADMIN_SESSION) return true;
  }
  const FIELDS = ['session', 'target', 'key', 'window', 's'];
  for (const k of FIELDS) if (u.searchParams.getAll(k).some((v) => sessionOf(v) === ADMIN_SESSION)) return true;
  if (body && typeof body === 'object') {
    for (const k of FIELDS) if (typeof body[k] === 'string' && sessionOf(body[k]) === ADMIN_SESSION) return true;
  }
  return false;
}

// The engine with the administrator session routed away.
const BY_SESSION = ['hasSession', 'newSession', 'newWindow', 'killWindow', 'paneCwd', 'capturePane', 'screenState', 'paneFacts', 'uidAt', 'spawnAttach', 'windowStartDir', 'windowSeen'];
const BY_TARGET = ['sendKeys', 'sendLiteral', 'sendChord', 'enterCopyMode', 'sendCopyCommand', 'paste'];

function withAdmin(engine, admin) {
  const other = admin.backend;
  const own = {
    admin,
    listWindows: async (sessions) => {
      const [a, b] = await Promise.all([
        engine.listWindows(sessions.filter((s) => s !== ADMIN_SESSION)),
        sessions.includes(ADMIN_SESSION) ? other.listWindows([ADMIN_SESSION]) : [],
      ]);
      return a.concat(b.map((w) => ({ ...w, admin: true, locked: !admin.grant })));
    },
    listPanes: async () => (await engine.listPanes()).concat(await other.listPanes()),
    bellSource: (sessions) => {
      const a = engine.bellSource(sessions.filter((s) => s !== ADMIN_SESSION));
      const b = other.bellSource([ADMIN_SESSION]);
      return {
        start: (...x) => { b.start(); return a.start(...x); },
        stop: (...x) => { b.stop(); return a.stop(...x); },
        hasBell: (s, i) => (s === ADMIN_SESSION ? b : a).hasBell(s, i),
      };
    },
    close: () => { other.close(); if (engine.close) engine.close(); },
  };
  for (const m of BY_SESSION) if (typeof engine[m] === 'function') own[m] = (s, ...a) => (s === ADMIN_SESSION ? other : engine)[m](s, ...a);
  for (const m of BY_TARGET) if (typeof engine[m] === 'function') own[m] = (t, ...a) => (sessionOf(t) === ADMIN_SESSION ? other : engine)[m](t, ...a);
  return new Proxy(engine, {
    get(target, k) {
      if (Object.prototype.hasOwnProperty.call(own, k)) return own[k];
      const v = target[k];
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
}

module.exports = { ADMIN_SESSION, COOKIE, AdminTerminals, withAdmin, cookieOf, namesAdmin, adminInstalled };
