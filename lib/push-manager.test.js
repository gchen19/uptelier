'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const webpush = require('web-push');
const PushManager = require('./push-manager');

function manager(t, opts = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hb-push-')));
  const said = [];
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', (m) => said.push(m));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const m = new PushManager({ vapidPath: path.join(dir, 'v.json'), subsPath: path.join(dir, 's.json'), ...opts });
  m.init();
  return { m, said };
}
const sub = (n) => ({ endpoint: `https://push.example/${n}`, keys: { p256dh: 'p', auth: 'a' } });
// Every send fails with this.
const refuse = (t, statusCode, body) => t.mock.method(webpush, 'sendNotification', async () => {
  throw Object.assign(new Error('Received unexpected response code'), { statusCode, body });
});

test('the default subject is one Apple accepts; a localhost one is warned about', (t) => {
  const a = manager(t, { subject: undefined });
  assert.strictEqual(a.m.subject, 'mailto:hearthbay@example.com');
  assert.deepStrictEqual(a.said, []);
});
test('a localhost subject is warned about', (t) => {
  assert.match(manager(t, { subject: 'mailto:me@localhost' }).said.join(), /VAPID_SUBJECT .*iPhones/);
});

test('a refused signature keeps the subscription and says why', async (t) => {
  const { m, said } = manager(t);
  m.addSubscription(sub(1));
  refuse(t, 403, '{"reason":"BadJwtToken"}');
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
    const mock = refuse(t, code, body);
    assert.strictEqual((await m.fanout({})).stale, 1, body);
    assert.strictEqual(m.subscriptionCount(), 0);
    mock.mock.restore(); t.mock.restoreAll();
  }
});
