'use strict';
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ece = require('http_ece'); // web-push's own
const webpush = require('web-push');
const PushManager = require('./push-manager');
const { loadWebPush } = PushManager;

function manager(t, opts = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hb-push-')));
  const said = [];
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', (m) => said.push(m));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // (A module's own functions can't be replaced: a copy whose can.)
  const m = new PushManager({ vapidPath: path.join(dir, 'v.json'), subsPath: path.join(dir, 's.json'), webpush: { ...webpush }, ...opts });
  m.init();
  return { m, said };
}
const sub = (n) => ({ endpoint: `https://push.example/${n}`, keys: { p256dh: 'p', auth: 'a' } });
// Every send fails with this.
const refuse = (t, m, statusCode, body) => t.mock.method(m.webpush, 'sendNotification', async () => {
  throw Object.assign(new Error('Received unexpected response code'), { statusCode, body });
});

test('the default subject is one Apple accepts; a localhost one is warned about', (t) => {
  const a = manager(t, { subject: undefined });
  assert.strictEqual(a.m.subject, 'mailto:uptelier@example.com');
  assert.deepStrictEqual(a.said, []);
});
test('a localhost subject is warned about', (t) => {
  assert.match(manager(t, { subject: 'mailto:me@localhost' }).said.join(), /VAPID_SUBJECT .*iPhones/);
});

test('a refused signature keeps the subscription and says why', async (t) => {
  const { m, said } = manager(t);
  m.addSubscription(sub(1));
  refuse(t, m, 403, '{"reason":"BadJwtToken"}');
  for (let i = 0; i < 7; i++) {
    const r = await m.fanout({ title: 'x' });
    assert.deepStrictEqual([r.failed, r.stale, r.total], [1, 0, 1]);
    assert.deepStrictEqual(r.errors, [{ id: m.subs[0].id, status: 403, reason: '{"reason":"BadJwtToken"}' }]);
  }
  assert.match(said[0], /BadJwtToken.*VAPID_SUBJECT/);
});

test('a subscription made with other keys, or gone, is dropped', async (t) => {
  for (const [code, body] of [
    [403, 'the VAPID credentials in the authorization header do not correspond to the credentials used to create the subscriptions.'],
    [401, 'VAPID public key mismatch'], [403, '{"reason":"VapidPkHashMismatch"}'], [410, ''],
  ]) {
    const { m } = manager(t);
    m.addSubscription(sub(1));
    const mock = refuse(t, m, code, body);
    assert.strictEqual((await m.fanout({})).stale, 1, body);
    assert.strictEqual(m.subscriptionCount(), 0);
    mock.mock.restore(); t.mock.restoreAll();
  }
});

test('each device is asked, gets its own message and its options', async (t) => {
  const { m } = manager(t);
  for (const i of [1, 2, 3]) m.addSubscription(sub(i));
  m.setMutes(sub(2).endpoint, { level: 'needs' });
  const sent = [];
  t.mock.method(m.webpush, 'sendNotification', async (s, body, options) => { sent.push([s.endpoint, JSON.parse(body), options]); });
  const r = await m.send((d) => (d.id === m.subs[2].id ? null : { payload: { level: d.level }, options: d.level === 'needs' ? { TTL: 9, urgency: 'high' } : undefined }));
  assert.deepStrictEqual([r.sent, r.skipped, r.failed], [2, 1, 0]);
  assert.deepStrictEqual(sent, [[sub(1).endpoint, { level: 'finished' }, { TTL: 60 }], [sub(2).endpoint, { level: 'needs' }, { TTL: 9, urgency: 'high' }]]);
});

test('what a device chose is kept, and survives subscribing again', (t) => {
  const { m } = manager(t);
  m.addSubscription(sub(1));
  const e = sub(1).endpoint;
  assert.deepStrictEqual(m.getMutes(e), { mutedSessions: [], mutedWindows: [], level: 'finished', muteAll: false });
  m.setMutes(e, { level: 'all', muteAll: true, mutedWindows: ['a:1'] });
  m.setMutes(e, { mutedSessions: ['b'], level: 'constructor' });
  m.addSubscription(sub(1));
  const again = new PushManager({ vapidPath: m.vapidPath, subsPath: m.subsPath });
  again.init();
  assert.deepStrictEqual(again.getMutes(e), { mutedSessions: ['b'], mutedWindows: ['a:1'], level: 'all', muteAll: true });
});

test('the number a device shows: said by its app, then brought by messages', async (t) => {
  const { m } = manager(t);
  m.addSubscription(sub(1)); m.addSubscription(sub(2));
  assert.strictEqual(m.setBadge(sub(1).endpoint, 2), true);
  assert.strictEqual(m.setBadge(sub(9).endpoint, 2), false);
  const seen = [];
  t.mock.method(m.webpush, 'sendNotification', async () => { seen.push(m.devices().map((d) => d.badge)); throw new Error('offline'); });
  await m.send(() => ({ payload: { needs: { count: 1 } } }));
  assert.deepStrictEqual(seen[0], [1, undefined], 'before it is on its way; not for one that has not said');
  await m.fanout({ title: 'test' });
  const again = new PushManager({ vapidPath: m.vapidPath, subsPath: m.subsPath });
  again.init();
  assert.deepStrictEqual(again.devices().map((d) => d.badge), [1, undefined]);
});

test('the keys are made once, and never replaced', (t) => {
  const { m } = manager(t);
  const text = fs.readFileSync(m.vapidPath, 'utf8');
  if (process.platform !== 'win32') assert.strictEqual(fs.statSync(m.vapidPath).mode & 0o777, 0o600);
  const again = () => new PushManager({ vapidPath: m.vapidPath, subsPath: m.subsPath });
  assert.strictEqual(again().init().publicKey, m.getPublicKey());
  for (const broken of ['{"publicKey":', 'null']) {
    fs.writeFileSync(m.vapidPath, broken);
    assert.throws(() => again().init());
    assert.strictEqual(fs.readFileSync(m.vapidPath, 'utf8'), broken);
  }
  fs.writeFileSync(m.vapidPath, text);
  assert.strictEqual(again().init().publicKey, m.getPublicKey());
});

test('a Node too old for web-push: it says so, and no device is forgotten', async (t) => {
  const old = () => { throw Object.assign(new Error('require() of ES Module'), { code: 'ERR_REQUIRE_ESM' }); };
  assert.throws(() => loadWebPush(old), /need Node 20\.19, 22\.12 or newer; this is v/);
  assert.throws(() => loadWebPush(() => { throw new Error('other'); }), /^Error: other$/);
  const { m } = manager(t);
  m.addSubscription(sub(1));
  const again = new PushManager({ vapidPath: m.vapidPath, subsPath: m.subsPath, webpush: { setVapidDetails: () => { throw new Error('no'); } } });
  assert.throws(() => again.init(), /no/);
  assert.strictEqual(again.subscriptionCount(), 1);
  assert.strictEqual(again.getPublicKey(), null);
  await assert.rejects(again.fanout({}), /not initialized/);
});

test('web-push itself: what is sent is signed and encrypted for the device', async (t) => {
  const { m } = manager(t);
  const device = crypto.createECDH('prime256v1'); device.generateKeys();
  const auth = crypto.randomBytes(16);
  const got = webpush.generateRequestDetails({ endpoint: 'https://push.example/1', keys: { p256dh: device.getPublicKey('base64url'), auth: auth.toString('base64url') } }, '{"title":"x"}', { TTL: 60, urgency: 'high' });
  assert.match(got.headers.Authorization, new RegExp(`^vapid t=[\\w.-]+, k=${m.getPublicKey()}$`));
  assert.deepStrictEqual([got.method, got.headers.TTL, got.headers.Urgency, got.headers['Content-Encoding']], ['POST', 60, 'high', 'aes128gcm']);
  assert.strictEqual(String(ece.decrypt(got.body, { version: 'aes128gcm', privateKey: device, authSecret: auth.toString('base64url') })), '{"title":"x"}');
});

test('UPTELIER_PUSH_DIR: keys and devices of its own', (t) => {
  process.env.UPTELIER_PUSH_DIR = path.join(os.tmpdir(), 'elsewhere');
  t.after(() => { delete process.env.UPTELIER_PUSH_DIR; });
  const m = new PushManager();
  assert.deepStrictEqual([path.dirname(m.vapidPath), path.dirname(m.subsPath)], [process.env.UPTELIER_PUSH_DIR, process.env.UPTELIER_PUSH_DIR]);
});
