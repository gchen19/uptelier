// The lock on an administrator hearthd (--guard=FILE).
//
// An elevated hearthd gives whoever controls it an administrator shell, and
// its token file is readable by the unelevated user (the Hearthbay server and
// the `hearth` CLI run as them). So the token alone only proves "this user";
// opening, reading or typing into a window also needs a grant, which the
// daemon hands out for the passphrase chosen at setup. The daemon checks it
// itself, against a file only administrators can read, so nothing running
// unelevated can skip the check by talking to the pipe directly.
//
// A grant ends after IDLE_MS without anyone typing, on `lock`, and with the
// daemon. Wrong passphrases are slowed down: after FREE_TRIES in a row each
// further try waits, doubling up to MAX_WAIT_MS.

const crypto = require('crypto');
const fs = require('fs');

const IDLE_MS = 15 * 60 * 1000;
const FREE_TRIES = 3;
const MAX_WAIT_MS = 5 * 60 * 1000;
const MIN_LENGTH = 8;
const SCRYPT = { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const KEY_LEN = 32;

class GuardError extends Error {
  constructor(message, code, extra) { super(message); this.code = code; Object.assign(this, extra); }
}

function scrypt(pass, salt, o) {
  return new Promise((res, rej) => crypto.scrypt(String(pass).normalize('NFKC'), salt, KEY_LEN, o, (e, k) => (e ? rej(e) : res(k))));
}

async function hashPassphrase(pass) {
  if (typeof pass !== 'string' || [...pass].length < MIN_LENGTH) {
    throw new GuardError(`the passphrase needs at least ${MIN_LENGTH} characters`, 'EWEAK');
  }
  const salt = crypto.randomBytes(16);
  const { N, r, p } = SCRYPT;
  return JSON.stringify({ v: 1, N, r, p, salt: salt.toString('hex'), hash: (await scrypt(pass, salt, SCRYPT)).toString('hex') });
}

class Guard {
  constructor({ file, idleMs = IDLE_MS, now = Date.now } = {}) {
    this.file = file;
    this.idleMs = idleMs;
    this.now = now;
    this.grants = new Map(); // grant -> last activity
    this.fails = 0;
    this.waitUntil = 0;
    this.busy = false;
  }

  _read() {
    let j;
    try { j = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch (_) {
      throw new GuardError('no passphrase is set up for administrator terminals', 'ENOPASS');
    }
    if (!j || j.v !== 1 || !/^[0-9a-f]{32}$/.test(j.salt) || !/^[0-9a-f]{64}$/.test(j.hash)) {
      throw new GuardError('the administrator passphrase file is damaged; run the setup again', 'ENOPASS');
    }
    return j;
  }

  // -> a grant (secret string). Throws EBADPASS, EWAIT { waitMs } or ENOPASS.
  async unlock(pass) {
    const left = this.waitUntil - this.now();
    if (left > 0) throw new GuardError(`too many wrong tries; wait ${Math.ceil(left / 1000)} s`, 'EWAIT', { waitMs: left });
    // One check at a time, or parallel tries would all pass the wait above.
    if (this.busy) throw new GuardError('another try is being checked', 'EWAIT', { waitMs: 1000 });
    this.busy = true;
    try {
      const j = this._read();
      const key = await scrypt(typeof pass === 'string' ? pass : '', Buffer.from(j.salt, 'hex'), { N: j.N, r: j.r, p: j.p, maxmem: SCRYPT.maxmem });
      if (!crypto.timingSafeEqual(key, Buffer.from(j.hash, 'hex'))) {
        this.fails++;
        if (this.fails >= FREE_TRIES) this.waitUntil = this.now() + Math.min(MAX_WAIT_MS, 1000 * 2 ** (this.fails - FREE_TRIES + 1));
        throw new GuardError('wrong passphrase', 'EBADPASS');
      }
      this.fails = 0;
      this.waitUntil = 0;
      const grant = crypto.randomBytes(32).toString('hex');
      this.grants.set(grant, this.now());
      return grant;
    } finally {
      this.busy = false;
    }
  }

  valid(grant) {
    const at = typeof grant === 'string' ? this.grants.get(grant) : undefined;
    if (at === undefined) return false;
    if (this.now() - at <= this.idleMs) return true;
    this.grants.delete(grant);
    return false;
  }

  touch(grant) { if (this.valid(grant)) this.grants.set(grant, this.now()); }

  // Forget one grant, or all of them.
  lock(grant) { if (grant === undefined) this.grants.clear(); else this.grants.delete(grant); }

  get locked() {
    for (const g of [...this.grants.keys()]) if (this.valid(g)) return false;
    return true;
  }
}

module.exports = { Guard, GuardError, hashPassphrase, IDLE_MS, FREE_TRIES, MIN_LENGTH };
