// Push notification manager. Owns VAPID key persistence, the subscription
// store, and fanout to subscribed devices. File-based (no DB) to match the
// rest of uptelier's storage model. See push.md for design rationale.
//
// On disk:
//   ~/.uptelier/vapid.json                — VAPID keypair, mode 0600
//   ~/.uptelier/push-subscriptions.json   — array of { id, endpoint, keys, ... }
// or in the folder UPTELIER_PUSH_DIR names.
//
// Concurrency: this module assumes single-process usage. All writes go
// through an atomic tmp-file + rename. No locking — if you ever fan this
// out across workers, add it.

const fs = require('fs');
const path = require('path');
const { stateHome } = require('./state-home');
const crypto = require('crypto');

const MAX_SUBS_DEFAULT = 50;
const FAILURE_CAP = 5;
const PUSH_TTL_SECONDS = 60;
const { LEVELS, DEFAULT_LEVEL } = require('./notifier');

// An ES module, which older versions of Node can't load this way. Loaded only
// where notifications are on, so that the rest of Uptelier runs there as well.
function loadWebPush(load = () => require('web-push')) {
  try { return load(); } catch (err) {
    if (err.code !== 'ERR_REQUIRE_ESM') throw err;
    throw new Error(`notifications need Node 20.19, 22.12 or newer; this is ${process.version}`);
  }
}

class PushManager {
  constructor(opts = {}) {
    const baseDir = process.env.UPTELIER_PUSH_DIR || stateHome();
    this.vapidPath = opts.vapidPath || path.join(baseDir, 'vapid.json');
    this.subsPath = opts.subsPath || path.join(baseDir, 'push-subscriptions.json');
    // Apple's web push service (used for iOS Safari) rejects VAPID JWTs whose
    // `sub` field is a mailto with a fake TLD like `.localhost`. example.com
    // is RFC 2606 reserved (real domain owned by IANA) so it always parses
    // as a valid mailto URL. Override with VAPID_SUBJECT in .env to point at
    // a real contact address.
    this.subject = opts.subject || 'mailto:uptelier@example.com';
    this.maxSubs = opts.maxSubs || MAX_SUBS_DEFAULT;
    this.enabled = opts.enabled !== false;
    this.webpush = opts.webpush || null; // (a test's)
    this.vapid = null;
    this.subs = [];
  }

  // Synchronous initialization — load/generate VAPID and load existing subs.
  // Returns { publicKey } on success, null if disabled.
  init() {
    if (!this.enabled) return null;

    fs.mkdirSync(path.dirname(this.vapidPath), { recursive: true, mode: 0o700 });

    if (fs.existsSync(this.subsPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(this.subsPath, 'utf8'));
        this.subs = Array.isArray(parsed) ? parsed : [];
      } catch (err) {
        console.warn(`Push: could not parse ${this.subsPath}: ${err.message}; starting empty`);
        this.subs = [];
      }
    }

    // The devices first: whatever fails from here on, they are not forgotten.
    // Without this.vapid nothing is sent, so none is dropped for it either.
    const webpush = this.webpush = this.webpush || loadWebPush();
    let vapid = null;
    try { vapid = JSON.parse(fs.readFileSync(this.vapidPath, 'utf8')); } catch (err) { if (err.code !== 'ENOENT') throw err; }
    if (!vapid) {
      vapid = webpush.generateVAPIDKeys();
      // wx: never over keys that are there; every device is registered with them.
      fs.writeFileSync(this.vapidPath, JSON.stringify(vapid, null, 2), { mode: 0o600, flag: 'wx' });
      console.log(`Push: generated VAPID keypair at ${this.vapidPath}`);
    }
    if (/localhost|\.local\b|@127\./i.test(this.subject)) {
      console.warn(`Push: VAPID_SUBJECT ${this.subject} is a local address; Apple refuses those, so iPhones get no notifications`);
    }
    webpush.setVapidDetails(this.subject, vapid.publicKey, vapid.privateKey);
    this.vapid = vapid;
    return { publicKey: this.vapid.publicKey };
  }

  getPublicKey() {
    return this.vapid && this.vapid.publicKey;
  }

  subscriptionCount() {
    return this.subs.length;
  }

  _persist() {
    const tmp = `${this.subsPath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.subs, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.subsPath);
  }

  // Add or update a subscription. Dedupes by endpoint so re-subscribing
  // (after revoke + re-allow) updates keys rather than appending a duplicate.
  addSubscription(sub, userAgent) {
    if (!sub || typeof sub.endpoint !== 'string' || !sub.keys
        || typeof sub.keys.p256dh !== 'string' || typeof sub.keys.auth !== 'string') {
      const err = new Error('Invalid subscription: need endpoint + keys.p256dh + keys.auth');
      err.status = 400;
      throw err;
    }
    const existing = this.subs.find((s) => s.endpoint === sub.endpoint);
    if (existing) {
      existing.keys = sub.keys;
      existing.lastSeen = Date.now();
      existing.failures = 0;
      this._persist();
      return { id: existing.id, created: false };
    }
    if (this.subs.length >= this.maxSubs) {
      this.subs.sort((a, b) => (a.created || 0) - (b.created || 0));
      const dropped = this.subs.shift();
      console.log(`Push: evicted oldest sub ${dropped.id} (cap ${this.maxSubs})`);
    }
    const id = crypto.randomBytes(4).toString('hex');
    this.subs.push({
      id,
      endpoint: sub.endpoint,
      keys: sub.keys,
      created: Date.now(),
      userAgent: typeof userAgent === 'string' ? userAgent.slice(0, 200) : null,
      lastSent: null,
      failures: 0,
    });
    this._persist();
    console.log(`Push: registered sub ${id} (total ${this.subs.length})`);
    return { id, created: true };
  }

  removeSubscription(id) {
    const before = this.subs.length;
    this.subs = this.subs.filter((s) => s.id !== id);
    const removed = this.subs.length !== before;
    if (removed) {
      this._persist();
      console.log(`Push: removed sub ${id} (total ${this.subs.length})`);
    }
    return removed;
  }

  // What a device wants to hear of (lib/notifier.js): its level, its mute lists,
  // and whether muted terminals are silent even when they need the user. Keyed by subscription endpoint because that's what
  // the client already has on hand (`reg.pushManager.getSubscription().endpoint`)
  // and matches the existing "possession of endpoint = capability" auth model
  // used by /api/push/subscribe.
  getMutes(endpoint) {
    const sub = this.subs.find((s) => s.endpoint === endpoint);
    if (!sub) return null;
    return this.prefs(sub);
  }

  prefs(sub) {
    return {
      mutedSessions: Array.isArray(sub.mutedSessions) ? sub.mutedSessions.slice() : [],
      mutedWindows:  Array.isArray(sub.mutedWindows)  ? sub.mutedWindows.slice()  : [],
      level: Object.hasOwn(LEVELS, sub.level) ? sub.level : DEFAULT_LEVEL,
      muteAll: sub.muteAll === true,
    };
  }

  // Every device as send() asks for it.
  devices() {
    return this.subs.map((sub) => this._device(sub));
  }

  // badge: the number on its icon, as far as is known: what the app there said
  // it shows, or what a message has brought since. Undefined until the app has
  // said one: an older service worker would show a "settled" message for good.
  _device(sub) {
    return { id: sub.id, badge: sub.badge, ...this.prefs(sub) };
  }

  // The app has put this number on its icon. -> is there such a device?
  setBadge(endpoint, count) {
    const sub = this.subs.find((s) => s.endpoint === endpoint);
    if (!sub) return false;
    if (sub.badge !== count) { sub.badge = count; this._persist(); }
    return true;
  }

  // Replace-semantics: any array provided overwrites the stored one. Omit a
  // field to leave it untouched. Caller is responsible for validation.
  setMutes(endpoint, patch) {
    const sub = this.subs.find((s) => s.endpoint === endpoint);
    if (!sub) return null;
    if (Array.isArray(patch.mutedSessions)) sub.mutedSessions = patch.mutedSessions.slice();
    if (Array.isArray(patch.mutedWindows))  sub.mutedWindows  = patch.mutedWindows.slice();
    if (Object.hasOwn(LEVELS, patch.level)) sub.level = patch.level;
    if (typeof patch.muteAll === 'boolean') sub.muteAll = patch.muteAll;
    this._persist();
    return this.getMutes(endpoint);
  }

  // The same payload to every subscription, whatever it has muted.
  async fanout(payload) {
    return this.send(() => ({ payload }));
  }

  // One payload per subscription: build({ id, badge, ...prefs }) -> { payload, options }
  // or null to leave that device out (counted under `skipped`). Every device is
  // asked before anything is sent. options: web-push's TTL, urgency, topic.
  // Returns { sent, failed, stale, skipped, total, errors }; errors:
  // [{ id, status, reason }] for the failed.
  // Stale subscriptions (404/410, made with another key pair, or N consecutive
  // other failures) are pruned from the store as a side effect. Any other
  // 401/403 is about how this server signs (its subject, its clock): the
  // subscription is fine and works again once that is put right.
  async send(build) {
    if (!this.vapid) {
      throw new Error('PushManager not initialized — call init() first');
    }
    const stale = [];
    let sent = 0;
    let failed = 0;
    let skipped = 0;
    const errors = [];
    let numbered = false;

    const done = Promise.all(this.subs.map(async (sub) => {
      const m = build(this._device(sub));
      if (!m) {
        skipped++;
        return;
      }
      // Counted as shown from here on, delivered or not: a message that only
      // lowers the number is not worth trying again and again.
      if (m.payload.needs && sub.badge !== undefined && sub.badge !== m.payload.needs.count) {
        sub.badge = m.payload.needs.count;
        numbered = true;
      }
      try {
        await this.webpush.sendNotification(
          { endpoint: sub.endpoint, keys: sub.keys },
          JSON.stringify(m.payload),
          { TTL: PUSH_TTL_SECONDS, ...m.options },
        );
        sub.lastSent = Date.now();
        sub.failures = 0;
        sent++;
      } catch (err) {
        failed++;
        const code = err.statusCode;
        const reason = String(err.body || err.code || err.message || '').replace(/\s+/g, ' ').trim().slice(0, 200);
        errors.push({ id: sub.id, status: code || null, reason });
        if (code === 404 || code === 410) {
          console.log(`Push: sub ${sub.id} expired (${code}); pruning`);
          stale.push(sub.id);
        } else if (code === 401 || code === 403) {
          const rotated = /mismatch|do not correspond/i.test(reason);
          console.warn(`Push: sub ${sub.id} refused (${code}: ${reason})${rotated ? '; made with another key pair, pruning' : '; check VAPID_SUBJECT and this machine\'s clock'}`);
          if (rotated) stale.push(sub.id);
        } else {
          sub.failures = (sub.failures || 0) + 1;
          console.warn(`Push: sub ${sub.id} send failed (${code || err.code || err.message}); failure ${sub.failures}/${FAILURE_CAP}`);
          if (sub.failures >= FAILURE_CAP) {
            console.warn(`Push: sub ${sub.id} hit failure cap; pruning`);
            stale.push(sub.id);
          }
        }
      }
    }));
    if (numbered) this._persist();
    await done;

    if (stale.length) {
      this.subs = this.subs.filter((s) => !stale.includes(s.id));
      this._persist();
    }
    return { sent, failed, stale: stale.length, skipped, total: this.subs.length, errors };
  }
}

module.exports = PushManager;
module.exports.loadWebPush = loadWebPush;
