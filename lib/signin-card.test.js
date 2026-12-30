'use strict';
// public/signin.js: when the sign-in card is up, what it says and what it sends
// where (#197, #198). The page around it: e2e/chat-e2e.js, "signin".

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { Terminal } = require('@xterm/headless');
const { SigninCard, Watch, words, besideCursor, fold, marksOf, stands, allOn, GONE_MS, STALE_MS, TOLD_MS, FAR_MS, MAX_ENDED, ROOM } = require('../public/signin.js');
const D = require('../public/signin-detect.js');
const Chat = require('../public/chat-view.js');

// What something costs, in ms: const ms = cost(); ...; ms(). The clock also
// counts what a busy computer does meanwhile, the processor time also node's
// other threads. It is never more than either.
const cost = () => {
  const t = performance.now(), c = process.cpuUsage().user;
  return () => Math.min(performance.now() - t, (process.cpuUsage().user - c) / 1000);
};
const real = (n) => fs.readFileSync(path.join(__dirname, 'fixtures', 'signin', `${n}.txt`), 'utf8').split('\n');
const STATE = '5aea0000-dd3b-494b-9adb-000000000000';
const url = (redirect, state = STATE, page = 'https://signin.fakecli.test/authorize') => `${page}?response_type=code&client_id=cli-1${state ? `&state=${state}` : ''}&redirect_uri=${encodeURIComponent(redirect)}`;
const LOOP = url('http://127.0.0.1:34855/cb');
const screen = (u, ...more) => ['$ some login', 'Open this:', '', u, ...more];
const SECRET = 'SECRET-code-1234567';

// --- when it is up -------------------------------------------------------------

const see = (w, lines, more = {}) => w.step({
  found: D.findSignin(lines, 400, more), uid: 'w1', rows: 40, now: 0, busy: false,
  over: ({ url: u }) => D.isOver(lines, 400, { atPrompt: more.atPrompt, url: u }), ...more,
});

test('up while it is waited for, gone with the prompt', () => {
  const w = new Watch();
  assert.strictEqual(see(w, screen(LOOP)).signin.url, LOOP);
  assert.strictEqual(see(w, [...screen(LOOP), 'Successfully logged in', 'x']), null);
  assert.ok(see(w, screen(LOOP)));
  assert.strictEqual(see(w, [...screen(LOOP), 'me@pc:~$ ']), null);
  assert.ok(see(w, screen(LOOP)));
  assert.strictEqual(see(w, screen(LOOP), { atPrompt: true }), null, 'also with a prompt nobody could recognise');
});

test('a moment without it is a redraw; longer, and it goes', () => {
  const w = new Watch();
  see(w, screen(LOOP));
  assert.ok(see(w, ['half a frame'], { now: 1000 }));
  assert.ok(see(w, ['half a frame'], { now: 1000 + GONE_MS - 1 }));
  assert.strictEqual(see(w, ['half a frame'], { now: 1000 + GONE_MS }), null);
});

test('an open keyboard or a half-typed field keeps it, the end of the program does not', () => {
  const w = new Watch();
  see(w, screen(LOOP));
  assert.ok(see(w, ['Waiting...'], { now: 9e6, rows: 12 }), 'fewer rows: its address scrolled off');
  assert.ok(see(w, ['Waiting...'], { now: 9.1e6, busy: true }));
  assert.ok(see(w, ['Waiting...'], { now: 9.2e6, busy: true }));
  assert.strictEqual(see(w, ['Waiting...', 'me@pc:~$ '], { now: 9.3e6, busy: true, rows: 12 }), null);
});

test('the end of an earlier one is not the end of this one', () => {
  const w = new Watch();
  const ask = [...screen(url('https://signin.fakecli.test/ok')), 'Enter the code here:'];
  assert.ok(see(w, ['Successfully logged in', ...ask]));
  assert.ok(see(w, ['Successfully logged in', '$ aws login', 'Enter the code here:'], { rows: 10 }), 'its address scrolled off');
  assert.strictEqual(see(w, ['$ aws login', 'Enter the code here: x', 'Successfully logged in', 'x'], { rows: 10 }), null);
});

test('another window never has it, not for one step', () => {
  const w = new Watch();
  see(w, screen(LOOP));
  assert.strictEqual(see(w, ['$ '], { uid: 'w2', busy: true }), null);
  assert.strictEqual(see(w, ['x'], { uid: 'w1' }), null);
  assert.strictEqual(see(w, screen(LOOP), { uid: null }), null, 'nor one nobody can name');
});

test('dismissed it stays away, the next sign-in is news', () => {
  const w = new Watch();
  see(w, screen(LOOP));
  w.dismiss();
  assert.strictEqual(see(w, screen(LOOP)), null);
  assert.strictEqual(see(w, screen(LOOP)), null);
  assert.ok(see(w, screen(LOOP), { uid: 'w2' }), 'in another window it is another one');
  assert.ok(see(w, screen(url('http://127.0.0.1:34855/cb', 'second'))));
  for (let i = 0; i < 300; i++) { see(w, screen(url('http://127.0.0.1:34855/cb', `s${i}`))); w.dismiss(); }
  assert.ok(w.dismissed.size <= 100);
});

test('a tapped link that comes back to the computer gets the card, also from a sentence', () => {
  const w = new Watch();
  const said = [`Open ${LOOP} in your browser and approve it.`, 'I am waiting.'];
  assert.strictEqual(see(w, said), null);
  assert.strictEqual(w.tap('https://signin.fakecli.test/', 'w1'), false);
  assert.strictEqual(w.tap(url('https://signin.fakecli.test/ok'), 'w1'), false);
  assert.strictEqual(w.tap('javascript:alert(1)', 'w1'), false);
  assert.strictEqual(w.tap(LOOP, null), false);
  assert.strictEqual(w.tap(LOOP, 'w1'), true);
  assert.strictEqual(see(w, said).signin.url, LOOP);
  assert.ok(see(w, ['gone from the screen'], { now: 9e9 }));
  assert.strictEqual(see(w, [...said, 'Successfully logged in', '...'], { now: 9e9 }), null);
  assert.strictEqual(see(w, said), null, 'and that was it');
  w.tap(LOOP, 'w1');
  assert.strictEqual(see(w, ['x'], { uid: 'w2' }), null);
  // Dismissed, then opened after all.
  see(w, screen(LOOP)); w.dismiss(); w.tap(LOOP, 'w1');
  assert.ok(see(w, screen(LOOP)));
});

test('no card: documentation, logs, what is over', () => {
  const w = new Watch();
  const readme = ['# OAuth', '', 'Send the user to', '', `    ${LOOP.replace('cli-1', 'YOUR_CLIENT_ID')}`, '', 'and wait for the answer.'];
  for (const [name, lines] of Object.entries({
    'cat README': [...readme, 'me@pc:~$ '], less: [...readme, ':'], 'on the screen': readme,
    'finished aws login': real('aws-login').concat('', 'Updated profile default to use credentials.', 'bash-5.2$ '),
    'a log': [`2026-01-02 10:11:12 INFO opening ${LOOP}`, '2026-01-02 10:11:13 INFO waiting'],
    'an old one, output since': [...screen(LOOP), ...Array.from({ length: 30 }, (_, i) => `line ${i}`)],
  })) assert.strictEqual(see(w, lines), null, name);
});

// --- what a program has left behind ---------------------------------------------

const DEVICE = (code) => ['! First copy your one-time code: ' + code, 'Press Enter to open github.com in your browser... '];
// A terminal: its lines and what is in front at a time.
const at = (w, lines, shell, now, more = {}) => (shell ? w.atShell({ uid: 'w1', all: allOn(lines, 400), now, ...more }) || null : see(w, lines, { now, ...more }));
const NEXT = ['12:00 λ something'];

test('a sign-in that was there while the shell was in front is nobody\'s later', () => {
  for (const [name, old, fresh] of [
    ['a device code', DEVICE('EVIL-C0DE'), DEVICE('REAL-1234')],
    ['an address', screen(LOOP), screen(url('http://127.0.0.1:34855/cb', 'fresh'))],
    ['a page with its code in it', ['', 'https://microsoft.com/devicelogin?user_code=EVILC0D1', ''], ['', 'https://microsoft.com/devicelogin?user_code=REALC0D1', '']],
    ['Microsoft\'s', ['To sign in, open https://microsoft.com/devicelogin and enter the code EVILC0D1 to authenticate.'], ['To sign in, open https://microsoft.com/devicelogin and enter the code REALC0D1 to authenticate.']],
  ]) {
    const w = new Watch();
    assert.ok(see(new Watch(), old), `${name}: would be one`);
    assert.strictEqual(at(w, old, true, 0), null, name);
    at(w, [...old, ...NEXT], true, 5000);
    for (const t of [9000, 9e6]) assert.strictEqual(at(w, [...old, ...NEXT], false, t), null, name);
    // The program's own, at the same page.
    const s = at(w, [...old, ...NEXT, ...fresh], false, 9e6 + 1);
    assert.ok(s && !JSON.stringify([s.deviceCode, s.signin]).includes('EVIL') && s.signin.state !== STATE, name);
    // When that has ended as well, both are over.
    at(w, [...old, ...NEXT, ...fresh], true, 2e7);
    assert.strictEqual(at(w, [...old, ...NEXT, ...fresh, ...NEXT], false, 3e7), null, name);
    assert.ok(see(w, old, { uid: 'w2' }), 'another window knows nothing of it');
  }
});

test('the word of who is in front comes after the first text: that one is the program\'s own', () => {
  const w = new Watch();
  at(w, ['λ aws login'], true, 0);
  at(w, screen(LOOP), true, 10000); // drawn, and still "shell"
  assert.ok(at(w, screen(LOOP), false, 10000 + STALE_MS / 3));
  // Left there for longer it was no such moment.
  const o = new Watch();
  at(o, screen(LOOP), true, 10000);
  at(o, screen(LOOP), true, 10000 + STALE_MS);
  assert.strictEqual(at(o, screen(LOOP), false, 10000 + STALE_MS + 1), null);
  // Nor does a second look at it a moment before make it new.
  at(o, screen(LOOP), true, 90000);
  assert.strictEqual(at(o, screen(LOOP), false, 90001), null);
});

test('begun while the page was in the background, it is the program\'s own', () => {
  // The text comes, the news of who is in front doesn't: still "shell", for long.
  const w = new Watch();
  at(w, ['λ aws login'], true, 0);
  w.newsStops(100);
  for (const t of [500, 3000, 9000]) at(w, screen(LOOP), true, t, { sure: false });
  assert.ok(at(w, screen(LOOP), false, 60000));
  // Drawn right before it went there, its news would have been the next.
  const n = new Watch();
  at(n, screen(LOOP), true, 10000);
  n.newsStops(10000 + STALE_MS - 1);
  assert.ok(at(n, screen(LOOP), false, 60000));
  // What had been there for longer stays over, and so does what is there on return.
  const o = new Watch();
  at(o, screen(LOOP), true, 0);
  o.newsStops(STALE_MS);
  at(o, screen(LOOP), true, 30000, { sure: false });
  assert.strictEqual(at(o, screen(LOOP), false, 60000), null);
  const b = new Watch();
  at(b, screen(LOOP), true, 0, { sure: false });
  at(b, screen(LOOP), true, 5000);
  assert.strictEqual(at(b, screen(LOOP), false, 60000), null);
  // The card asks the page how old the news is.
  const t = setup(['$ ']);
  t.front = { shell: true, sure: false };
  t.scr = { ...t.scr, lines: screen(LOOP) };
  t.card.look();
  assert.deepStrictEqual([t.card.now, [...t.card.watch.ended.values()].flatMap((m) => [...m])], [null, []]);
  t.front = { shell: true, sure: true };
  t.card.look();
  assert.strictEqual([...t.card.watch.ended.values()][0].size, 1);
});

// The card over a window whose jobs have ids, at a time of its own. go(front,
// lines): what is in front now, and on the screen (else as before).
const jobs = (ctx) => {
  let now = 1e6;
  ctx.mock.method(Date, 'now', () => now);
  const t = setup(['$ ']);
  t.go = (front, lines, ms = 0) => {
    now += ms;
    t.front = { sure: true, ...front };
    if (lines) t.scr = { ...t.scr, lines };
    t.card.look();
    return t.card.now && (t.card.now.deviceCode || t.card.now.signin.state);
  };
  t.hide = () => t.card.watch.newsStops(now);
  t.wait = (ms) => { now += ms; };
  return t;
};
const SH = { shell: true, id: '10.1' }, job = (n, more) => ({ shell: false, program: true, id: `${n}.5`, ...more });
const OLD = DEVICE('EVIL-C0DE'), OWN = DEVICE('REAL-1234');
const GH = ['? Where do you use GitHub?', '> GitHub.com', '  Other'];

test('what was there with another job in front is over, also where no shell was seen between them', (ctx) => {
  // Shown for one, which ends in the background; the next one has none yet.
  for (const back of [0, 300, 5000]) {
    const t = jobs(ctx);
    t.go(SH, ['❯ x']);
    t.go(job(1), OLD, 100);
    assert.strictEqual(t.go(job(1), OLD, 100), 'EVIL-C0DE');
    t.wait(TOLD_MS);
    t.hide();
    assert.strictEqual(t.go(job(1, { sure: false, away: true }), OLD, 50), 'EVIL-C0DE', 'nothing else is known yet');
    t.go(job(1, { sure: false, away: true }), [...OLD, '❯ gh auth login', ...GH], 3000);
    assert.strictEqual(t.go(job(2), [...OLD, '❯ gh auth login', ...GH], back), null, `news after ${back} ms`);
    assert.strictEqual(t.go(job(2), [...OLD, '❯ gh auth login', ...GH], 9000), null);
    assert.strictEqual(t.go(job(2), [...OLD, '❯ gh auth login', ...GH, ...OWN], 100), 'REAL-1234', 'its own is shown');
    assert.strictEqual(t.go(job(3), [...OLD, '❯ gh auth login', ...GH, ...OWN], 2000), null, 'and over with it');
  }
  // Back at the shell for a moment: a file, and then a program.
  const d = jobs(ctx);
  d.go(SH, ['❯ x']);
  d.hide();
  d.go({ ...SH, sure: false }, ['❯ cat d.md', ...OLD, '❯ '], 1000);
  assert.strictEqual(d.go(job(2), ['❯ cat d.md', ...OLD, '❯ gh auth login', ...GH], STALE_MS), null);
  assert.deepStrictEqual([...d.card.watch.ended.values()].flatMap((m) => [...m]), [], 'not known from the word of the shell');
  // One shown from elsewhere, or typed in, goes as well.
  for (const how of ['far', 'opened', 'busy']) {
    const t = jobs(ctx);
    if (how === 'opened') t.opened = LOOP;
    if (how === 'far') t.card.watch.fromFar({ found: D.findSignin(screen(LOOP), 400), uid: 'w1', marks: ['Waitingforit'] });
    assert.strictEqual(t.go(job(1), how === 'busy' ? screen(LOOP) : ['Waiting for it']), STATE, how);
    if (how === 'busy') t.$.field.value = SECRET;
    t.opened = null;
    assert.strictEqual(t.go(job(2), ['Waiting for it'], 5000), null, how);
    assert.strictEqual(t.$.field.value, '');
  }
});

test('a job\'s own sign-in is never the last one\'s', (ctx) => {
  // Printed at once: its text is here before the news of it.
  for (const [name, before] of [['after the shell', SH], ['after another program', job(1)]]) for (const late of [0, 100, 400, STALE_MS - 1]) {
    const t = jobs(ctx);
    t.go(before, ['❯ x'], 0);
    t.go(before, [...OLD, 'x'], 10);
    t.go(before, [...OLD, 'x', ...OWN], 5000);
    assert.strictEqual(t.go(job(2), [...OLD, 'x', ...OWN], late), 'REAL-1234', `${name}, ${late} ms`);
    assert.strictEqual(t.go(job(2), null, 60000), 'REAL-1234');
  }
  // Begun in the background, for however long; or drawn right before it.
  for (const before of [SH, job(1)]) for (const away of [500, 60000]) {
    const t = jobs(ctx);
    t.go(before, ['❯ x']);
    t.hide();
    t.go({ ...before, sure: false, away: true }, ['❯ x', ...OWN], 100);
    t.go({ ...before, sure: false, away: true }, null, away);
    assert.strictEqual(t.go(job(2), null, 300), 'REAL-1234');
    const n = jobs(ctx);
    n.go(before, ['❯ x', ...OWN]);
    n.wait(TOLD_MS - 1);
    n.hide();
    assert.strictEqual(n.go(job(2), null, away), 'REAL-1234');
    // The same for a window that is left and opened again.
    const w = jobs(ctx);
    w.go(before, ['❯ x', ...OWN]);
    w.wait(TOLD_MS - 1);
    w.card.reset();
    assert.strictEqual(w.go(job(2), null, away), 'REAL-1234');
  }
  // Its own children are no other job; and after ^Z it is the one it was.
  const t = jobs(ctx);
  t.go(job(1), OWN);
  assert.strictEqual(t.go(job(1, { agent: null }), null, 9000), 'REAL-1234');
  t.go(SH, [...OWN, '[1]+  Stopped', '❯ '], 100);
  assert.strictEqual(t.go(job(3), [...OWN, 'x'], 9000), null);
  t.go(SH, null, 100);
  assert.strictEqual(t.go(job(1), [...OWN, 'x'], 9000), 'REAL-1234');
  // Opened by hand from the text, it is wanted.
  const o = jobs(ctx);
  o.go(job(1), screen(LOOP));
  assert.strictEqual(o.go(job(2), null, 9000), null);
  o.card.tapped(LOOP);
  assert.strictEqual(o.go(job(2), null, 9000), STATE);
});

test('the next program\'s first text, seen before the news of it, doesn\'t save the last one\'s', (ctx) => {
  // The page looks as soon as something is drawn, the word comes a moment later.
  // By then all of it is on the screen, and nothing comes to it.
  for (const text of [[...OLD, '? What account?'], [...OLD, '❯ sleep 600'], OLD]) {
    const t = jobs(ctx);
    t.go(job(1), OLD);
    assert.strictEqual(t.go(job(1), text, 4000), 'EVIL-C0DE');
    assert.strictEqual(t.go(job(2), null, 100), null);
    assert.strictEqual(t.go(job(2), null, 9000), null);
  }
});

test('without an id it is as with the word of the shell alone', (ctx) => {
  const t = jobs(ctx), none = { shell: false, program: true, id: null };
  t.go(none, OLD);
  assert.strictEqual(t.go(none, null, 9000), 'EVIL-C0DE');
  t.go(job(1), null, 9000);
  assert.strictEqual(t.go(none, null, 9000), 'EVIL-C0DE', 'not known which one: not another one');
  t.go({ shell: true, id: null }, null, 100);
  t.go({ shell: true, id: null }, null, STALE_MS);
  assert.strictEqual(t.go(none, null, 100), null);
  assert.strictEqual(jobs(ctx).card.watch.jobs.size, 0);
  // What is remembered has an end, and costs little.
  const w = new Watch();
  for (let i = 0; i < 60; i++) {
    const ms = cost();
    for (const front of ['1.1', '2.2']) { w.news({ uid: `u${i % 40}`, front: `${front}${i}`, now: i * 1e4 }); w.saw(Array.from({ length: MAX_ENDED + 1000 }, (_, k) => `code ${i}-${front}-${k}`), i * 1e4); }
    assert.ok(ms() < 200, `${ms()} ms`);
  }
  assert.ok(w.jobs.size <= 20);
  for (const j of w.jobs.values()) assert.ok(j.had.size <= MAX_ENDED && j.over.size <= MAX_ENDED);
});

test('its link opened by hand, it is wanted', () => {
  const w = new Watch();
  at(w, screen(LOOP), true, 0);
  assert.strictEqual(at(w, screen(LOOP), false, 5000), null);
  w.tap(LOOP, 'w1');
  assert.ok(at(w, screen(LOOP), false, 5001));
});

test('what is remembered of old ones has an end', () => {
  const w = new Watch();
  for (let i = 0; i < 100; i++) {
    const lines = ['https://a.test/', ...Array.from({ length: 160 }, (_, n) => Array.from({ length: 30 }, (_, k) => `CODE-${String(i * 7 + n).padStart(4, '0')}-${String(k).padStart(4, 'A')}`).join(' '))];
    const ms = cost();
    w.atShell({ uid: `u${i % 40}`, all: allOn(lines, 400), now: 0 });
    assert.ok(ms() < 200, `${ms()} ms`);
  }
  assert.ok(w.ended.size <= 20);
  for (const m of w.ended.values()) assert.ok(m.size <= MAX_ENDED);
  // All the rows that are read, very wide and full of codes: the first is kept.
  const full = [`https://github.com/login/device code: EVIL-C0DE`, ...Array.from({ length: 159 }, (_, r) => Array.from({ length: 75 }, (_, c) => `${String(r).padStart(3, '0')}-${String(c).padStart(3, '0')}`).join(' '))];
  const f = new Watch();
  f.atShell({ uid: 'w1', all: allOn(full, 600), now: 0 });
  assert.ok(f.ended.get('w1').size > 11900 && f.ended.get('w1').has('code EVIL-C0DE'), String(f.ended.get('w1').size));
  // Too many of them: the last ones are the ones that could be taken.
  const many = ['https://a.test/', ...Array.from({ length: MAX_ENDED + 1000 }, (_, n) => `AAAA-${String(n).padStart(5, '0')}`), ...DEVICE('EVIL-C0DE')];
  w.atShell({ uid: 'w1', all: allOn(many, 400), now: 0 });
  assert.strictEqual(see(w, DEVICE('EVIL-C0DE'), { now: 1e6 }), null);
});

test('whatever could be shown as a code is remembered as one, however it is written', () => {
  // What finds it (signin-detect.js) and what remembers it are two readers.
  const GHP = 'https://github.com/login/device';
  const files = {
    dash: [`open ${GHP} and enter the code: -EVIL-C0DE`], under: [`open ${GHP}`, 'code:_EVIL-C0DE'], x: [`open ${GHP}`, 'code xEVIL-C0DE'],
    alone: [`open ${GHP} and type this code`, '--EVIL-C0DE--'], percent: [`open ${GHP}?user_code=%45VIL-C0DE`], hash: [`open ${GHP}?user_code=evil-c0de#a`],
    name: [`open ${GHP}?user%5Fcode=evil-c0de`], short: [`open ${GHP}?user_code=ABC`], sso: ['open https://x.awsapps.com/start/#/device?user_code=EVIL-C0DE&x=1'],
  };
  for (const [name, lines] of Object.entries(files)) {
    const w = new Watch();
    assert.ok(see(new Watch(), [...lines, '? What now']), `${name}: it could be shown`);
    w.atShell({ uid: 'w1', all: allOn(lines, 400), now: 0 });
    assert.strictEqual(see(w, [...lines, '? What now'], { now: 1e4 }), null, name);
  }
  // Pieces of such texts in any order, the same ones each time.
  let n = 7, shown = 0;
  const any = (l) => l[(n = (n * 48271) % 2147483647) % l.length];
  const CODE = ['EVIL-C0DE', 'ABC-DEF-GH1', 'ABCD12345', 'REALCODEX', 'AB1-CD2', 'WDJBMJHT', 'evil-c0de', 'ABCDE-12345-F', 'EVIL-C0DE-X1Y2'];
  const GLUE = [' ', '  ', ': ', ':', '-', '--', '_', '.', '"', "'", '`', '(', ')', '[', '*', '**', '=', '/', '\u00a0', '\u2014', '\u200b', 'x', '1', ', ', '', '#', '&', '?'];
  const WORD = ['code', 'Code', 'enter the code', 'the code', 'one-time code', 'to sign in', 'and', GHP, `${GHP}?user_code=`, `${GHP}#/x?user_code=`, 'https://microsoft.com/devicelogin', 'https://device.sso.us-east-1.amazonaws.com/?user_code=', 'https://a.test/', '%2D', '! First copy your', 'Press Enter to open github.com in your browser'];
  for (let i = 0; i < 40000; i++) {
    const row = () => Array.from({ length: any([1, 2, 3, 4, 6, 8]) }, () => any([CODE, GLUE, GLUE, WORD])).map(any).join('');
    const lines = [`open ${any(WORD.slice(7, 12))}${any(['', ' ', ...CODE])}`, ...Array.from({ length: any([1, 2, 3, 4]) }, row)];
    const f = D.findSignin([...lines, '? What now'], 400);
    if (!f || !f.deviceCode) continue;
    shown++;
    const w = new Watch();
    w.atShell({ uid: 'w1', all: allOn(lines, 400), now: 0 });
    const s = see(w, [...lines, '? What now'], { now: 1e4 });
    assert.strictEqual(s, null, JSON.stringify([lines, s && s.deviceCode, allOn(lines, 400)]));
  }
  assert.ok(shown > 5000, String(shown));
});

test('a device code in an address, or a page to type one on, always has the warning', () => {
  const back = 'redirect_uri=http%3A%2F%2F127.0.0.1%3A3000%2Fcb&state=x1';
  const sso = 'https://device.sso.us-east-1.amazonaws.com/';
  for (const u of [`${sso}?user_code=EVIL-C0DE&${back}`, `https://github.com/login/device?user_code=EVIL-C0DE&${back}`, `https://a.test/x?${back}&response_type=code&client_id=c1&user_code=EVIL-C0DE`,
    `https://a.test/x?${back}#/device?user_code=EVIL-C0DE`, `https://a.test/x?user%5Fcode=EVIL-C0DE&${back}`]) {
    const s = D.parseSignin(u);
    assert.deepStrictEqual([s.kind, s.callback], ['device', null], u);
    const f = D.findSignin([`Open ${u}`, 'Waiting'], 400), w = words(f);
    assert.deepStrictEqual([w.code, !!w.warn, w.field], ['EVIL-C0DE', true, null], u);
  }
  // One that can't be read, or none: no card that keeps quiet about it.
  for (const u of [`${sso}?user_code=ABCDEFGHIJ&${back}`, `${sso}?user_code=EVIL-C0DE%20&${back}&response_type=code&client_id=x`, `https://github.com/login/device?${back}`, `https://a.test/x?${back}#user_code=EVIL-C0DE`]) {
    assert.strictEqual(D.parseSignin(u).kind, 'device', u);
    assert.strictEqual(D.findSignin([`Open ${u}`, 'Paste the code here: '], 400), null, u);
  }
  // As good as such a page: nothing is said about it.
  for (const u of [`https://github.com/login/device/?${back}`, `https://microsoft.com/DeviceLogin?${back}`, `https://login.microsoftonline.com/common/oauth2/deviceauth?${back}`, `https://www.google.com/device?${back}`, `${sso}?${back}`]) assert.strictEqual(D.parseSignin(u), null, u);
  assert.strictEqual(D.parseSignin(`https://a.test/x?user-code=EVIL-C0DE&${back}`).kind, 'device');
  // A customer's name is none of this.
  assert.strictEqual(D.parseSignin(LOOP).kind, 'loopback');
  for (const tenant of ['contosodevices.onmicrosoft.com', 'medicaldevice.com', 'device.com']) {
    const s = D.parseSignin(`https://login.microsoftonline.com/${tenant}/oauth2/v2.0/authorize?client_id=04b07795-8ddb-461a-bbee-02f9e1bf7b46&response_type=code&redirect_uri=http%3A%2F%2Flocalhost%3A41234&state=x1`);
    assert.deepStrictEqual([s.kind, s.tool, s.callback.port], ['loopback', 'az', 41234], tenant);
  }
});

test('a job whose first process has ended is another one all the same, and stays the one it is', (ctx) => {
  const t = jobs(ctx);
  t.go(job(1), OLD);
  assert.strictEqual(t.go(job(1, { id: '1.?' }), null, 5000), 'EVIL-C0DE', 'asked for by a new connection');
  assert.strictEqual(t.go(job(1), null, 5000), 'EVIL-C0DE');
  assert.strictEqual(t.go(job(12, { id: '12.?' }), [...OLD, 'x'], 100), null);
  assert.strictEqual(t.go(job(12, { id: '12.?' }), [...OLD, 'x', ...OWN], 9000), 'REAL-1234');
});

test('exec: the next program has the shell\'s id, and nothing that was seen at the shell is its', (ctx) => {
  const t = jobs(ctx), exec = (more) => ({ shell: false, program: true, id: SH.id, ...more });
  t.go(SH, ['❯ cat d.md', ...OLD, '❯ ']);
  t.go(SH, null, 5000);
  t.go(job(2), ['❯ cat d.md', ...OLD, '❯ sleep 3'], 100);
  t.go(job(2), null, 3000);
  t.go(SH, null, 100);
  assert.strictEqual(t.go(exec(), ['❯ cat d.md', ...OLD, '❯ exec gh auth login', ...GH], 5000), null);
  assert.strictEqual(t.go(exec(), ['❯ cat d.md', ...OLD, '❯ exec gh auth login', ...GH, ...OWN], 5000), 'REAL-1234');
  // Also from a program that ended at once: the shell is back within the time in
  // which a text is taken for that of whoever comes next.
  const q = jobs(ctx), all = ['❯ sh q.sh', ...OLD, '❯ '];
  q.go(SH, ['❯ sh q.sh']);
  q.go(job(2), ['❯ sh q.sh', ...OLD], 100);
  q.go(SH, all, 700);
  q.go(SH, all, 6000);
  q.go(job(3), [...all, '❯ sleep 3'], 100);
  q.go(SH, null, 3000);
  assert.strictEqual(q.go(exec(), [...all, '❯ exec gh auth login', ...GH], 5000), null);
});

test('scrolled back, a card doesn\'t outlive its program', (ctx) => {
  const t = jobs(ctx);
  t.go(job(1), OLD);
  assert.strictEqual(t.go(job(1), null, 5000), 'EVIL-C0DE');
  const was = t.scr;
  t.scr = null;
  assert.strictEqual(t.go(job(1), null, 5000), 'EVIL-C0DE', 'it still waits');
  assert.strictEqual(t.go(job(2), null, 100), null);
  t.scr = was;
  assert.strictEqual(t.go(job(2), [...OLD, 'x'], 5000), null);
});

test('no card while the shell is in front, known or not by its prompt', () => {
  const t = setup(screen(LOOP));
  assert.strictEqual(t.root.hidden, false);
  t.$.field.value = SECRET;
  t.front = { shell: true };
  t.card.look();
  assert.deepStrictEqual([t.root.hidden, t.$.field.value], [true, '']);
  t.scr = null; // scrolled back
  t.front = { shell: false };
  t.card.look();
  t.front = { shell: true };
  t.card.look();
  assert.strictEqual(t.root.hidden, true);
  // Nor for one that $BROWSER was given; and that is over with its program.
  const o = setup(['x']);
  o.opened = LOOP;
  o.front = { shell: true };
  o.card.look();
  assert.strictEqual(o.card.now, null);
  o.front = {};
  o.card.look();
  assert.ok(o.card.now, 'a moment ago: the program\'s own');
  o.front = { shell: true };
  o.card.look();
  for (const m of o.card.watch.ended.values()) for (const k of m.keys()) m.set(k, -1e6);
  o.front = {};
  o.card.look();
  assert.strictEqual(o.card.now, null);
});

// --- what it says --------------------------------------------------------------

test('each kind has its own way to finish', () => {
  const of = (n, at) => words(D.findSignin(real(n), 45), at);
  const aws = of('aws-login', { phone: true });
  assert.strictEqual(aws.host, 'us-east-1.signin.aws.amazon.com');
  assert.strictEqual(aws.command, 'aws login --remote');
  assert.match(aws.note, /tries to reach the computer, which your phone can't/);
  assert.strictEqual(aws.field.placeholder, 'http://127.0.0.1:43210/…');
  assert.match(of('aws-login', { phone: true, android: true }).note, /tap the address bar/);
  assert.match(of('aws-login', { phone: true, android: true }).note, /hold it/, 'where Chrome shows it over the app, a tap does nothing');
  assert.doesNotMatch(aws.note, /tap the address bar/, 'untested on an iPhone, so not said there');
  assert.match(of('aws-login', { local: true }).note, /If it can't be reached/);
  const remote = of('aws-login-remote');
  assert.deepStrictEqual([remote.field.send, remote.command, remote.code], ['Send', null, null]);
  const gh = of('gh-auth-login');
  assert.deepStrictEqual([gh.code, gh.url, gh.open, gh.field], ['AB12-CD34', 'https://github.com/login/device', 'Copy code and open page', null]);
  assert.match(gh.warn, /^Only if you started this sign-in yourself\./);
  assert.match(gh.note, /press Enter in the terminal/);
  assert.strictEqual(of('claude').host, 'claude.ai');
  // Nothing says that an address belongs to it: no field that can only fail.
  const bare = words(D.findSignin(screen(url('http://localhost:8976/cb', '')), 400));
  assert.strictEqual(bare.field, null);
  assert.match(bare.note, /can't be passed on/);
});

test('it never says that a page is safe', () => {
  for (const n of ['aws-login', 'aws-login-remote', 'gh-auth-login', 'claude']) assert.doesNotMatch(JSON.stringify(words(D.findSignin(real(n), 45), {})), /verified|safe|trusted|official|secure/i);
  const x = words(D.findSignin(screen(url('http://127.0.0.1:1234/cb', STATE, 'https://signin.\u0430ws.amazon.com/v1/authorize')), 400));
  assert.match(x.host, /^signin\.xn--/);
  assert.strictEqual(x.command, null, 'and no command for a name that only looks like one');
});

test('over the terminal it leaves the line with the cursor alone', () => {
  const at = (cursorTop, card = 200) => besideCursor({ height: 700, cursorTop, cursorBottom: cursorTop + 17, card });
  assert.strictEqual(at(600).top, true);
  assert.strictEqual(at(40).top, false);
  assert.ok(at(40).room <= 700 - 57 - 8);
  for (let y = 0; y < 683; y++) for (const card of [150, 300, 640]) {
    const r = at(y, card), h = Math.min(card, r.room);
    assert.ok(r.top ? 8 + h <= y : 700 - 8 - h >= y + 17, `${y} ${card}`);
  }
  assert.strictEqual(besideCursor({ height: 700, cursorTop: 10, cursorBottom: 27, card: 300, typing: true }).top, true);
});

test('with little room it is one line, until it is opened', () => {
  const f = (room, more, using) => { const r = fold({ room, more, using }); return [r.little, r.short, r.more]; };
  assert.deepStrictEqual(f(ROOM, false, false), [false, false, false]);
  assert.deepStrictEqual(f(ROOM - 1, false, false), [true, true, false]);
  assert.deepStrictEqual(f(50, true, false), [true, false, true], 'opened by hand');
  assert.deepStrictEqual(f(50, false, true), [true, false, false], 'never under the hand that types in it');
  assert.deepStrictEqual(f(900, true, false), [false, false, false], 'with room again the next keyboard folds it');
  assert.deepStrictEqual(f(900, true, true), [false, false, true]);

  const t = setup(real('gh-auth-login'));
  assert.strictEqual(t.card.fold(60), true);
  assert.deepStrictEqual([t.root.classes.has('signin-short'), t.$.show.hidden, t.$.show.textContent, t.$.show.attrs['aria-expanded']], [true, false, 'Show', 'false']);
  t.press('show');
  assert.strictEqual(t.card.fold(60), false);
  assert.deepStrictEqual([t.root.classes.has('signin-short'), t.$.show.textContent], [false, 'Less']);
  t.card.look();
  assert.strictEqual(t.card.fold(60), false, 'a redraw doesn\'t fold it');
  t.press('show');
  assert.strictEqual(t.card.fold(60), true);
  assert.deepStrictEqual([t.posts, t.copied], [[], []]);
  // Another sign-in: folded again.
  t.press('show');
  t.scr = { ...t.scr, lines: screen(LOOP) };
  t.card.look();
  assert.strictEqual(t.card.fold(60), true);
  t.$.field.value = 'half';
  assert.strictEqual(t.card.fold(60), false);
  assert.strictEqual(t.$.show.hidden, true, 'nothing to fold while it is typed in');
  assert.strictEqual(t.card.fold(900), false);
  assert.strictEqual(t.$.show.hidden, true);
});

test('an agent\'s question goes first; what was typed waits', async () => {
  const t = setup(screen(LOOP)), $ = t.$;
  const state = () => [t.card.short, $.show.hidden, $.show.textContent, $.kept.hidden];
  let asks = false;
  t.card.deps.place = () => t.card.fold(60, asks);
  t.card.fold(60);
  t.press('show');
  assert.deepStrictEqual(state(), [false, false, 'Less', true]);
  // Opened by hand, then it asks: folded. Opened again, it stays.
  asks = true;
  t.card.deps.place();
  assert.deepStrictEqual(state(), [true, false, 'Show', true]);
  t.press('show');
  t.card.deps.place();
  assert.deepStrictEqual(state(), [false, false, 'Less', true]);
  // Typed in: it stays under the hand, but it can be folded; and it folds
  // without the focus. What was typed is kept, and said.
  $.field.value = SECRET;
  t.root.ownerDocument.activeElement = $.field;
  t.press('show');
  assert.strictEqual($.field.blurred, true);
  assert.deepStrictEqual(state(), [false, false, 'Less', true], 'while it has the focus');
  t.root.ownerDocument.activeElement = null;
  t.card.deps.place();
  assert.deepStrictEqual([state(), $.field.value], [[true, false, 'Show', false], SECRET]);
  t.card.look();
  assert.strictEqual($.field.value, SECRET);
  // Answered: there it is again.
  asks = false;
  t.card.deps.place();
  assert.deepStrictEqual([state(), $.field.value, t.posts.length], [[false, true, 'Less', true], SECRET, 0]);
  // The same with a paste that waits for a yes.
  const c = setup(screen(LOOP), { answer: () => ({ ok: false, json: { error: 'who?', code: 'CONFIRM', port: 34855 } }) });
  await c.paste(CB);
  assert.strictEqual(c.card.fold(60), false);
  assert.deepStrictEqual([c.card.fold(60, true), c.$.kept.hidden, c.$.confirm.hidden], [true, false, false]);
  c.card.drop(); // (its minute would keep the tests waiting)
});

test('folded meanwhile, the answer is still said', async () => {
  const t = setup(screen(LOOP));
  t.card.deps.place = () => t.card.fold(60);
  await t.paste(CB);
  assert.strictEqual(t.card.short, true);
  assert.deepStrictEqual(t.toasts, ['Passed on. The terminal shows the result.']);
});

test('another sign-in is read from its top, the same one stays where it is', () => {
  const t = setup(screen(LOOP));
  t.root.scrollTop = 84;
  t.card.look();
  assert.strictEqual(t.root.scrollTop, 84);
  t.scr = { ...t.scr, lines: DEVICE('REAL-1234') };
  t.card.look();
  assert.deepStrictEqual([t.$.code.textContent, t.root.scrollTop], ['REAL-1234', 0]);
});

test('"copied" only when it was', () => {
  const t = setup(real('gh-auth-login'));
  t.$.open.fire('click');
  assert.strictEqual(t.$.say.textContent, 'Code copied.');
  t.noCopy = true;
  t.$.open.fire('click');
  assert.strictEqual(t.$.say.textContent, 'Could not copy. Type the code.');
  t.press('copy');
  assert.deepStrictEqual(t.toasts, ['Could not copy the link.']);
});

// --- what this screen has only the end of -----------------------------------------

const FULL = [...screen(url('https://signin.fakecli.test/ok')), '', 'Enter the authorization code displayed in your browser: '];
const REST = ['tion%26x%3D1', '', 'Enter the authorization code displayed in your browser: '];
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const far = (lines, text, more = {}) => {
  const t = setup(['x'], { front: { shell: false, program: true } });
  t.asked = 0;
  t.card.deps.text = async () => { t.asked++; return typeof text === 'function' ? text(t) : text; };
  t.scr = { ...t.scr, cols: 41, lines, ...more };
  t.card.look();
  return t;
};

test('begun in a wider terminal: looked for once in what the server has', async () => {
  const t = far(REST, FULL.join('\n'));
  assert.strictEqual(t.card.now, null);
  for (let i = 0; i < 5; i++) t.card.look();
  await wait(FAR_MS + 50);
  assert.deepStrictEqual([t.root.hidden, t.$.host.textContent, t.asked], [false, 'signin.fakecli.test', 1]);
  for (let i = 0; i < 5; i++) t.card.look();
  // It goes on (a spinner under it), it says that it is over, or it has gone up.
  t.scr = { ...t.scr, lines: [...REST, '⠋ waiting'] };
  t.card.look();
  assert.strictEqual(t.root.hidden, false);
  await t.paste(SECRET);
  assert.deepStrictEqual([t.posts.length, t.posts[0].body.host], [1, 'signin.fakecli.test'], 'and it is as good as any');
  t.scr = { ...t.scr, lines: [...REST, 'Successfully logged in', 'x'] };
  t.card.look();
  assert.strictEqual(t.root.hidden, true);
  await wait(FAR_MS + 50);
  assert.strictEqual(t.asked, 1);
  // Another width: once more.
  t.scr = { ...t.scr, cols: 60, lines: REST };
  t.card.look(); t.card.look();
  await wait(FAR_MS + 50);
  assert.deepStrictEqual([t.asked, t.root.hidden], [2, false]);
  const g = far(REST, FULL.join('\n'));
  await wait(FAR_MS + 50);
  g.scr = { ...g.scr, lines: Array.from({ length: 60 }, (_, i) => `building ${i}`) };
  g.card.look();
  for (const k of ['goneAt']) g.card.watch[k] -= GONE_MS;
  g.card.look();
  assert.strictEqual(g.root.hidden, true, 'the program does something else now');
  assert.strictEqual(g.card.timer, 0, 'and nothing looks for it any more');
  // Off this screen since it has another size: the server is asked while the card
  // is still there, so that it doesn't go and come back.
  const o = far(FULL, FULL.join('\n'));
  assert.deepStrictEqual([o.root.hidden, o.asked], [false, 0]);
  o.card.lookAgain();
  o.scr = { ...o.scr, lines: REST };
  o.card.look();
  const seen = [];
  for (let n = 0; n < 34; n++) { await wait(50); o.card.look(); seen.push(o.root.hidden); }
  assert.deepStrictEqual([o.asked, seen.includes(true)], [1, false]);
});

test('... not where it can\'t be this window\'s, or is over', async () => {
  const text = FULL.join('\n');
  const all = {
    'another window meanwhile': far(REST, (t) => { t.win = { session: 'main', index: 3, uid: 'w2' }; return text; }),
    'another width meanwhile': far(REST, (t) => { t.scr = { ...t.scr, cols: 80 }; return text; }),
    'the shell meanwhile': far(REST, (t) => { t.front = { shell: true }; return text; }),
    'the text of something else': far(['npm run dev', 'listening on 3000'], text),
    'over': far(REST, [...FULL, 'Successfully logged in', ...REST].join('\n')),
    'a prompt since': far(REST, ['me@pc:~$ x login', ...FULL, 'me@pc:~$ sleep 9', ...REST].join('\n')),
    'an error': far(REST, () => { throw new Error('no'); }),
    'nothing': far(REST, null),
    'an editor': far(REST, text, { full: () => true }),
    'scrolled back meanwhile': far(REST, (t) => { t.scr = null; return text; }),
  };
  const ended = far(REST, text);
  ended.card.watch.atShell({ uid: 'w1', all: allOn(FULL, 400), now: -1e6 });
  all['seen under the shell'] = ended;
  await wait(FAR_MS + 50);
  for (const [name, t] of Object.entries(all)) assert.deepStrictEqual([t.root.hidden || !t.card.now, t.asked <= 1, t.asked === 0], [true, true, name === 'an editor'], name);
  // The answer is slow, and meanwhile the shell was in front, or it is another
  // job: what it speaks of is over, whatever runs now.
  const slow = async (meanwhile) => {
    let say;
    const t = far(REST, () => new Promise((r) => { say = () => r(text); }));
    t.go = (front) => { t.front = { shell: false, program: true, ...front }; t.card.look(); };
    t.go({ id: '1.1' });
    await wait(FAR_MS + 50);
    meanwhile(t);
    say();
    await wait(20);
    return [t.asked, !t.card.now];
  };
  assert.deepStrictEqual(await Promise.all([
    slow(() => {}), slow((t) => { t.go({ id: '1.1' }); }),
    slow((t) => { t.go({ shell: true }); t.go({}); }), slow((t) => { t.go({ id: '2.2' }); }), slow((t) => { t.card.reset(); }),
    slow((t) => { t.card.newsStops(); }), slow((t) => { t.go({ id: '1.1', away: true }); }),
  ]), [[1, false], [1, false], [1, true], [1, true], [1, true], [1, true], [1, true]]);
  // Back from the background it is asked again; so with another size.
  for (const again of ['newsStops', 'lookAgain']) {
    const b = far(REST, null);
    await wait(FAR_MS + 50);
    b.card.look();
    b.card[again]();
    b.card.look();
    await wait(FAR_MS + 50);
    assert.strictEqual(b.asked, 2, again);
  }
  // Nor is it asked at all, if that was before the question.
  const q = far(REST, text);
  q.front = { shell: true };
  q.card.look();
  q.front = { shell: false, program: true };
  q.card.look();
  await wait(FAR_MS + 50);
  assert.deepStrictEqual([q.asked, q.card.now], [0, null]);
  // Put away it stays away; nobody is asked while the shell is in front, nor for
  // what starts there and is seen here from its first line.
  const d = far(REST, text);
  await wait(FAR_MS + 50);
  d.press('close');
  d.scr = { ...d.scr, cols: 60 };
  d.card.look();
  await wait(FAR_MS + 50);
  assert.deepStrictEqual([d.asked, d.root.hidden], [2, true]);
  const s = far(REST, text);
  s.card.reset();
  s.front = { shell: true };
  s.card.look();
  s.front = { shell: false, program: true };
  s.card.look();
  await wait(FAR_MS + 50);
  assert.strictEqual(s.asked, 0);
});

test('a text is known by its end, however it is broken', () => {
  const marks = marksOf(FULL);
  assert.strictEqual(stands(['tion%26x%3D1', '', 'Enter the authorization code displayed in', ' your browser: '], marks), true);
  assert.strictEqual(stands(['Waiting', '$ '], marks), false);
  assert.strictEqual(stands([], marks), false);
  assert.deepStrictEqual([marksOf([]), marksOf(['', 'ab', ' '])], [[], []]);
  // Ten times what it can be given (MAX_FAR). The fastest of three.
  const took = [1, 2, 3].map(() => {
    const ms = cost();
    stands(Array(100).fill('x y '.repeat(5000)), marksOf(Array(100).fill('x y '.repeat(5000))));
    return ms();
  });
  assert.ok(Math.min(...took) < 200, took.join(' '));
});

// --- what it sends ---------------------------------------------------------------

function el(over = {}) {
  const on = {};
  const e = {
    hidden: false, textContent: '', value: '', dataset: {}, attrs: {}, disabled: false,
    setAttribute(k, v) { this.attrs[k] = v; }, removeAttribute(k) { delete this.attrs[k]; delete this[k]; }, blur() { this.blurred = true; },
    classes: new Set(), classList: { toggle(c, on) { this.of.classes[on ? 'add' : 'delete'](c); } },
    addEventListener(t, f) { (on[t] = on[t] || []).push(f); }, fire: (t, e = { preventDefault() {} }) => (on[t] || []).forEach((f) => f(e)), ...over,
  };
  e.classList.of = e;
  return e;
}
// The card over a made-up window. answer(url, body) -> { ok, json }
function setup(lines, { answer = () => ({ ok: true, json: { ok: true } }), online = true, front } = {}) {
  const names = ['host', 'close', 'show', 'kept', 'code', 'warn', 'open', 'copy', 'note', 'form', 'field', 'send', 'say', 'confirm', 'yes', 'no', 'command', 'name'];
  const parts = names.map((n) => el({ dataset: { si: n } }));
  const root = el({ querySelectorAll: () => parts, ownerDocument: { activeElement: null } });
  const t = { win: { session: 'main', index: 3, uid: 'w1' }, scr: { lines, cols: 400, rows: 40, atPrompt: false, full: () => false }, posts: [], toasts: [], copied: [], commands: [], root, online, front };
  t.card = new SigninCard(root, {
    window: () => t.win, screen: () => t.scr, front: () => t.front, opened: () => t.opened, online: () => t.online, at: {}, place() {},
    post: async (u, body) => { t.posts.push({ url: u, body }); return answer(u, body, t); },
    copy: (s, done, failed) => { if (t.noCopy) { failed(); return; } t.copied.push(s); if (done) done(); }, toast: (s) => t.toasts.push(s), command: (s) => t.commands.push(s),
  });
  t.$ = t.card.$;
  t.press = (n) => t.card.press(t.$[n]);
  t.paste = async (s) => { t.$.field.value = s; t.press('send'); assert.strictEqual(t.$.field.value, '', 'cleared at once'); await new Promise((r) => setTimeout(r, 5)); };
  t.leaks = () => JSON.stringify([parts.map((p) => [p.textContent, p.value, p.attrs]), t.toasts, t.copied, t.commands]) + JSON.stringify(t.card, (k, v) => (k === 'deps' || k === 'el' || k === '$' || k === 'heldTimer' || k === 'timer' || k === 'farTimer' ? undefined : v));
  t.card.look();
  return t;
}
const CB = `http://127.0.0.1:34855/cb?code=${SECRET}&state=${STATE}`;

test('the address goes to the relay with the window it was found in, once, and is forgotten', async () => {
  const t = setup(screen(LOOP));
  assert.strictEqual(t.root.hidden, false);
  assert.strictEqual(t.$.host.textContent, 'signin.fakecli.test');
  await t.paste(` ${CB}\n`);
  assert.deepStrictEqual(t.posts, [{ url: '/api/signin/callback/main/3', body: { url: CB, uid: 'w1' } }]);
  assert.match(t.$.say.textContent, /^Passed on\./);
  assert.doesNotMatch(t.leaks(), /SECRET/);
  t.press('send');
  assert.strictEqual(t.posts.length, 1, 'an empty field sends nothing');
});

test('what the server says is shown; what the network says is not', async () => {
  const t = setup(screen(LOOP), { answer: () => ({ ok: false, json: { error: 'This is from an earlier attempt. Open the page again.', code: 'OTHER_STATE' } }) });
  await t.paste(CB);
  assert.strictEqual(t.$.say.textContent, 'This is from an earlier attempt. Open the page again.');
  const n = setup(screen(LOOP), { answer: () => { throw new Error(`failed: ${CB}`); } });
  await n.paste(CB);
  assert.match(n.$.say.textContent, /^No answer from Hearthbay/);
  assert.doesNotMatch(n.leaks() + t.leaks(), /SECRET/);
  const g = setup(screen(LOOP), { answer: () => ({ ok: false, json: null }) });
  await g.paste(CB);
  assert.ok(g.$.say.textContent);
});

test('where the port has to be confirmed, it is named and asked about', async () => {
  const answer = (u, body) => (body.confirmPort ? { ok: true, json: { ok: true } } : { ok: false, json: { error: 'which program listens on port 34855', code: 'CONFIRM', port: 34855 } });
  const t = setup(screen(LOOP), { answer });
  await t.paste(CB);
  assert.deepStrictEqual([t.$.confirm.hidden, t.$.form.hidden, t.$.yes.textContent], [false, true, 'Pass on to port 34855']);
  t.card.look(); // a redraw meanwhile
  assert.deepStrictEqual([t.$.confirm.hidden, t.$.form.hidden], [false, true]);
  t.press('yes');
  await new Promise((r) => setTimeout(r, 5));
  assert.deepStrictEqual(t.posts[1].body, { url: CB, uid: 'w1', confirmPort: 34855 });
  assert.match(t.$.say.textContent, /^Passed on/);
  assert.doesNotMatch(t.leaks(), /SECRET/);
  // A yes can be answered with another question: asked again, with what was pasted.
  const twice = setup(screen(LOOP), { answer: (u, body, x) => (x.posts.length < 3 ? { ok: false, json: { error: `question ${x.posts.length}`, code: 'CONFIRM', port: 34855 } } : { ok: true, json: { ok: true } }) });
  await twice.paste(CB);
  twice.press('yes');
  await new Promise((r) => setTimeout(r, 5));
  assert.deepStrictEqual([twice.$.confirm.hidden, twice.$.form.hidden, twice.$.yes.disabled, twice.$.say.textContent], [false, true, false, 'question 2']);
  twice.press('yes');
  await new Promise((r) => setTimeout(r, 5));
  assert.deepStrictEqual(twice.posts.map((p) => p.body), [{ url: CB, uid: 'w1' }, { url: CB, uid: 'w1', confirmPort: 34855 }, { url: CB, uid: 'w1', confirmPort: 34855 }]);
  assert.match(twice.$.say.textContent, /^Passed on/);
  assert.doesNotMatch(twice.leaks(), /SECRET/);
  // No: forgotten, and nothing more is sent.
  const n = setup(screen(LOOP), { answer });
  await n.paste(CB);
  n.press('no');
  n.press('yes');
  await new Promise((r) => setTimeout(r, 5));
  assert.strictEqual(n.posts.length, 1);
  assert.deepStrictEqual([n.$.confirm.hidden, n.$.form.hidden], [true, false]);
  assert.doesNotMatch(n.leaks(), /SECRET/);
  // A port that is not the one on the screen is not asked about.
  const o = setup(screen(LOOP), { answer: () => ({ ok: false, json: { error: 'no', code: 'CONFIRM', port: 22 } }) });
  await o.paste(CB);
  assert.strictEqual(o.$.confirm.hidden, true);
  assert.doesNotMatch(o.leaks(), /SECRET/);
  // Nor does the yes work in another window.
  const s = setup(screen(LOOP), { answer });
  await s.paste(CB);
  s.win = { session: 'main', index: 4, uid: 'w2' };
  s.press('yes');
  await new Promise((r) => setTimeout(r, 5));
  assert.strictEqual(s.posts.length, 1);
  s.card.look();
  assert.doesNotMatch(s.leaks(), /SECRET/);
});

test('a paste that waits for a yes is forgotten after a while, also the second time', async (ctx) => {
  const answer = () => ({ ok: false, json: { error: 'who?', code: 'CONFIRM', port: 34855 } });
  const tick = async () => { for (let i = 0; i < 20; i++) await null; };
  ctx.mock.timers.enable({ apis: ['setTimeout'] });
  const t = setup(screen(LOOP), { answer });
  t.$.field.value = CB;
  t.press('send');
  await tick();
  ctx.mock.timers.tick(50000);
  t.press('yes');
  await tick();
  ctx.mock.timers.tick(59000);
  assert.deepStrictEqual([t.$.confirm.hidden, !!t.card.held], [false, true]);
  ctx.mock.timers.tick(1000);
  assert.deepStrictEqual([t.$.confirm.hidden, t.card.held, t.$.say.textContent, t.posts.length], [true, null, 'Nothing was sent.', 2]);
  assert.doesNotMatch(t.leaks(), /SECRET/);
});

test('another window meanwhile: nothing goes there, and nothing is left behind', async () => {
  const t = setup(screen(LOOP));
  t.$.field.value = CB;
  t.win = { session: 'main', index: 3, uid: 'w2' }; // the same number, another window
  t.press('send');
  await new Promise((r) => setTimeout(r, 5));
  assert.strictEqual(t.posts.length, 0);
  t.$.field.value = CB;
  t.scr = null; // nothing can be read of it yet
  t.card.look();
  assert.deepStrictEqual([t.$.field.value, t.root.hidden, t.$.open.href], ['', true, undefined]);
  const r = setup(screen(LOOP));
  r.$.field.value = CB;
  r.card.reset();
  assert.strictEqual(r.$.field.value, '');
  // The window has another number now: that is where it goes.
  const m = setup(screen(LOOP));
  m.win = { session: 'main', index: 7, uid: 'w1' };
  await m.paste(CB);
  assert.strictEqual(m.posts[0].url, '/api/signin/callback/main/7');
});

test('the program can be quicker than its answer', async () => {
  const t = setup(screen(LOOP), { answer: (u, b, x) => { x.scr = { ...x.scr, lines: [...screen(LOOP), 'Successfully logged in', '$ '] }; x.card.look(); return { ok: true, json: { ok: true } }; } });
  await t.paste(CB);
  assert.strictEqual(t.root.hidden, true);
  assert.deepStrictEqual(t.toasts, ['Passed on. The terminal shows the result.']);
});

test('a code goes into the program that asks for it, and into nothing else', async () => {
  const ask = [...screen(url('https://signin.fakecli.test/ok')), '', 'Enter the authorization code displayed in your browser: '];
  const t = setup(ask);
  await t.paste(SECRET);
  assert.deepStrictEqual(t.posts, [{ url: '/api/paste/main/3', body: { text: SECRET, submit: true, uid: 'w1', signinCode: true, host: 'signin.fakecli.test' } }]);
  assert.doesNotMatch(t.leaks(), /SECRET/);
  // It has ended since, and the card has not heard: a shell would run this.
  for (const scr of [{ ...t.scr, lines: [...ask, 'me@pc:~$ '] }, { ...t.scr, atPrompt: true }, { ...t.scr, lines: ['something else'] }, null]) {
    const n = setup(ask);
    n.scr = scr;
    await n.paste(SECRET);
    assert.deepStrictEqual([n.posts.length, !!n.$.say.textContent], [0, true]);
  }
  // The shell is in front, whatever its prompt looks like: known since the last look.
  const f = setup(ask);
  f.front = { shell: true, agent: null };
  await f.paste(SECRET);
  assert.deepStrictEqual([f.posts.length, !!f.$.say.textContent], [0, true]);
  for (const bad of ['two words', 'a\nrm -rf x', 'a\u202eb', 'x'.repeat(5000), 'a\x1b[201~b']) {
    const n = setup(ask);
    await n.paste(bad);
    assert.strictEqual(n.posts.length, 0, JSON.stringify(bad.slice(0, 20)));
  }
  const off = setup(ask, { online: false });
  off.$.field.value = SECRET;
  off.press('send');
  assert.deepStrictEqual([off.posts.length, off.$.field.value], [0, SECRET], 'offline it stays in its field');
});

test('with an agent in front there is a field for its own page only', async () => {
  const ask = (page) => [...screen(url('https://platform.claude.com/oauth/code/callback', STATE, page)), '', 'Paste code here if prompted > '];
  const own = setup(ask('https://claude.ai/oauth/authorize')), other = setup(ask('https://signin.fakecli.test/authorize'));
  for (const t of [own, other]) { t.front = { shell: false, agent: 'claude' }; t.card.look(); }
  assert.deepStrictEqual([own.$.form.hidden, own.card.asksCode()], [false, true]);
  await own.paste(SECRET);
  assert.strictEqual(own.posts[0].body.host, 'claude.ai');
  assert.deepStrictEqual([other.root.hidden, other.$.form.hidden, other.card.asksCode()], [false, true, false]);
  assert.match(other.$.note.textContent, /Paste it in the terminal/);
  // Its message box is back: that would get the code, also one of its own page.
  const box = [...ask('https://claude.ai/oauth/authorize').slice(0, -1), 'Then paste the code here:', '', '─'.repeat(40), '❯ ', '─'.repeat(40)];
  for (const foot of [[], ['  ? for shortcuts'], ['  ⏵⏵ auto mode on (shift+tab to cycle)']]) {
    const b = setup([...box, ...foot]);
    assert.strictEqual(b.$.form.hidden, false, 'known by its agent alone');
    b.front = { shell: false, agent: 'claude' };
    b.card.look();
    assert.deepStrictEqual([b.root.hidden, b.$.form.hidden, b.card.asksCode()], [false, true, false]);
    assert.match(b.$.note.textContent, /would get it as a message/);
  }
  // It came to the front while a code was typed here: that is not kept.
  const late = setup(ask('https://signin.fakecli.test/authorize'));
  late.$.field.value = SECRET;
  late.front = { shell: false, agent: 'claude' };
  late.card.look();
  assert.deepStrictEqual([late.$.form.hidden, late.$.field.value], [true, '']);
  late.press('send');
  assert.strictEqual(late.posts.length, 0);
});

test('nothing is opened, sent or suggested by itself', () => {
  for (const lines of [screen(LOOP), real('aws-login').slice(0, -1), real('gh-auth-login'), real('claude')]) {
    const t = setup(lines);
    assert.strictEqual(t.root.hidden, false);
    assert.deepStrictEqual([t.posts, t.copied, t.commands, t.toasts], [[], [], [], []]);
  }
  const aws = setup(real('aws-login').slice(0, -1));
  aws.press('command');
  assert.deepStrictEqual(aws.commands, ['aws login --remote']);
  const gh = setup(real('gh-auth-login'));
  gh.$.open.fire('click');
  assert.deepStrictEqual(gh.copied, ['AB12-CD34']);
  // Its field appears nowhere for a page that takes the code itself.
  assert.strictEqual(gh.$.form.hidden, true);
});

test('an editor or a pager that shows one gets no card', () => {
  const t = setup(['x']);
  t.scr = { ...t.scr, lines: screen(LOOP), full: () => true };
  t.card.look();
  assert.strictEqual(t.root.hidden || !t.card.now, true);
});

// --- cost ----------------------------------------------------------------------

test('a look at a busy screen costs next to nothing', async () => {
  const term = new Terminal({ cols: 120, rows: 50, scrollback: 5000, allowProposedApi: true });
  await new Promise((ok) => term.write(Array.from({ length: 400 }, (_, i) => `${i} ${'lib/some/file.js:12 passed '.repeat(4)}`).join('\r\n'), ok));
  const t = setup(['x']);
  const look = () => {
    const b = term.buffer.active, end = b.baseY + term.rows;
    t.scr = { lines: Chat.bufferText(b, end - 160, end), cols: 120, rows: 50, atPrompt: false, full: () => false };
    t.card.look();
  };
  for (let i = 0; i < 50; i++) look();
  const all = cost();
  for (let i = 0; i < 100; i++) look();
  const ms = all() / 100;
  assert.ok(ms < 8, `${ms.toFixed(2)} ms each, once a second at most`);
  for (const line of ['code ', 'enter paste code ', '$ ', ' successfully', 'https://a.dev/)', `${LOOP} `]) {
    const rows = Array(1000).fill(line.repeat(Math.ceil(200 / line.length)));
    const rowsMs = cost();
    D.isOver(rows, 200, {}); D.isOver(rows, 200, { url: LOOP }); D.asksCode(rows);
    assert.ok(rowsMs() < 200, line);
  }
  // With one on it, and 200 KB of text around it.
  t.scr = { ...t.scr, cols: 200, lines: [...Array.from({ length: 1000 }, () => 'https://a.dev/?x=1 '.repeat(10)), ...screen(LOOP)] };
  const oneMs = cost();
  t.card.look();
  assert.ok(oneMs() < 200);
});
