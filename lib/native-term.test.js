// Regression tests for the native terminal bridge's resize handling.
//
// The bug (native Windows): node-pty *defers* a resize until the PTY emits its
// first byte, then flushes it from inside its own socket handler. If the PTY has
// exited by then -- a `tmux attach` that dies immediately when the tmux server
// crashes -- the deferred resize calls into a dead agent and throws "Cannot
// resize a pty that has already exited". That throw is asynchronous and inside
// node-pty, so a try/catch around our resize() call cannot catch it, and it
// crashed the whole server, taking every other session down with it.
//
// The fix: never hand node-pty a resize while it might defer (before the first
// data event) or after exit. These tests pin that contract using a fake term
// that records exactly when resize() is invoked.
//
//   node --test

const test = require('node:test');
const assert = require('node:assert');

const NativeTermManager = require('./native-term');

// A fake node-pty terminal that records resize/write calls and lets the test
// drive the data/exit lifecycle explicitly.
function makeFakeTerm() {
  const term = {
    resizeCalls: [],
    writeCalls: [],
    killed: false,
    _onData: null,
    _onExit: null,
    onData(cb) { term._onData = cb; },
    onExit(cb) { term._onExit = cb; },
    resize(c, r) { term.resizeCalls.push([c, r]); },
    write(d) { term.writeCalls.push(d); },
    kill() { term.killed = true; },
    emitData(d) { if (term._onData) term._onData(d); },
    emitExit(code = 1) { if (term._onExit) term._onExit({ exitCode: code, signal: undefined }); },
  };
  return term;
}

// Minimal WebSocket double: records sends/close and lets the test emit messages.
function makeFakeWs() {
  const handlers = {};
  return {
    OPEN: 1,
    CONNECTING: 0,
    readyState: 1,
    sent: [],
    closed: null,
    send(d) { this.sent.push(d); },
    close(code, reason) { this.closed = { code, reason }; this.readyState = 3; },
    on(ev, cb) { handlers[ev] = cb; },
    emit(ev, ...args) { if (handlers[ev]) handlers[ev](...args); },
  };
}

function attachWith(term) {
  const mgr = new NativeTermManager({
    backend: { spawnAttach: () => term },
    sessionCwd: 'C:/tmp',
  });
  const ws = makeFakeWs();
  mgr.attach(ws, 'claude-hub', '0', { cols: 100, rows: 40 });
  return { mgr, ws };
}

function resizeMsg(cols, rows) {
  return JSON.stringify({ type: 'resize', cols, rows });
}

test('resize before first data is held, not forwarded to node-pty', () => {
  const term = makeFakeTerm();
  const { ws } = attachWith(term);

  // Client asks to resize before any PTY output. If we forwarded this now,
  // node-pty would defer it and could throw on flush after a fast exit.
  ws.emit('message', resizeMsg(120, 30), false);
  assert.deepStrictEqual(term.resizeCalls, [], 'resize must be held until the PTY is ready');
});

test('a held resize is applied once the PTY produces data', () => {
  const term = makeFakeTerm();
  const { ws } = attachWith(term);

  ws.emit('message', resizeMsg(120, 30), false);
  assert.deepStrictEqual(term.resizeCalls, []);

  term.emitData('hello'); // PTY is now ready
  assert.deepStrictEqual(term.resizeCalls, [[120, 30]], 'held resize applies on first data');
});

test('resize after exit is dropped (the crash case)', () => {
  const term = makeFakeTerm();
  const { ws } = attachWith(term);

  term.emitData('x');   // ready
  term.emitExit(1);     // tmux server died, attach pty exits

  ws.emit('message', resizeMsg(120, 30), false);
  assert.deepStrictEqual(term.resizeCalls, [], 'no resize may be sent to an exited PTY');
  assert.ok(ws.closed, 'socket is closed when the pty exits');
});

test('a resize held before data is dropped if the PTY exits first (no data)', () => {
  const term = makeFakeTerm();
  const { ws } = attachWith(term);

  ws.emit('message', resizeMsg(120, 30), false); // held (never became ready)
  term.emitExit(1);                               // exits with no output

  assert.deepStrictEqual(term.resizeCalls, [], 'held resize is discarded on exit, never flushed');
});

test('resize while ready and alive is forwarded', () => {
  const term = makeFakeTerm();
  const { ws } = attachWith(term);

  term.emitData('x'); // ready
  ws.emit('message', resizeMsg(90, 20), false);
  assert.deepStrictEqual(term.resizeCalls, [[90, 20]]);
});

test('keystrokes after exit are not written to a dead PTY', () => {
  const term = makeFakeTerm();
  const { ws } = attachWith(term);

  term.emitExit(1);
  ws.emit('message', Buffer.from('ls\r'), true);
  assert.deepStrictEqual(term.writeCalls, [], 'no writes to an exited PTY');
});

// ---- Window-size policy (#136): most recently active client sets the size ----
//
// Every attach PTY on a window is resized to the active client's own size, so
// the engine's "smallest client" rule resolves to the active client. A client releases when its tab is hidden; the size then reverts
// to the most recently active remaining client.

function attachClient(mgr, cols, rows, { session = 'claude-hub', index = 0 } = {}) {
  const term = makeFakeTerm();
  mgr.backend = { spawnAttach: () => term };
  const ws = makeFakeWs();
  mgr.attach(ws, session, index, { cols, rows });
  term.emitData('x'); // PTY ready
  const last = () => term.resizeCalls[term.resizeCalls.length - 1] || null;
  return { term, ws, last };
}
const ctl = (o) => JSON.stringify(o);
const typeKey = (c) => c.ws.emit('message', Buffer.from('a'), true);

test('size: the newest client sets the size of every client on the window', () => {
  const mgr = new NativeTermManager({ backend: null, sessionCwd: 'C:/tmp' });
  const desk = attachClient(mgr, 200, 50);
  const phone = attachClient(mgr, 50, 20);
  assert.deepStrictEqual(desk.last(), [50, 20], 'desktop PTY follows the phone');
  assert.strictEqual(phone.last(), null, 'phone PTY already spawned at its own size');
});

test('size: typing makes a client active again', () => {
  const mgr = new NativeTermManager({ backend: null, sessionCwd: 'C:/tmp' });
  const desk = attachClient(mgr, 200, 50);
  const phone = attachClient(mgr, 50, 20);
  typeKey(desk);
  assert.deepStrictEqual(phone.last(), [200, 50]);
  assert.deepStrictEqual(desk.last(), [200, 50]);
  typeKey(phone);
  assert.deepStrictEqual(desk.last(), [50, 20]);
  assert.deepStrictEqual(phone.last(), [50, 20]);
});

test('size: a hidden (released) phone reverts the window to the remaining client', () => {
  const mgr = new NativeTermManager({ backend: null, sessionCwd: 'C:/tmp' });
  const desk = attachClient(mgr, 200, 50);
  const phone = attachClient(mgr, 50, 20);
  phone.ws.emit('message', ctl({ type: 'release' }), false);
  assert.deepStrictEqual(desk.last(), [200, 50], 'desktop back to its own size');
  assert.deepStrictEqual(phone.last(), [200, 50], 'released phone must not constrain the window');
  // Phone comes back: visible again -> active -> its size wins again.
  phone.ws.emit('message', ctl({ type: 'active' }), false);
  assert.deepStrictEqual(desk.last(), [50, 20]);
  assert.deepStrictEqual(phone.last(), [50, 20]);
});

test('size: a resize from a released client is recorded but does not take the size', () => {
  const mgr = new NativeTermManager({ backend: null, sessionCwd: 'C:/tmp' });
  const desk = attachClient(mgr, 200, 50);
  const phone = attachClient(mgr, 50, 20);
  phone.ws.emit('message', ctl({ type: 'release' }), false);
  phone.ws.emit('message', ctl({ type: 'resize', cols: 30, rows: 60 }), false);
  assert.deepStrictEqual(desk.last(), [200, 50]);
  phone.ws.emit('message', ctl({ type: 'active' }), false);
  assert.deepStrictEqual(desk.last(), [30, 60], 'returns with the size it recorded while hidden');
});

test('size: a resize from a visible client takes the size', () => {
  const mgr = new NativeTermManager({ backend: null, sessionCwd: 'C:/tmp' });
  const desk = attachClient(mgr, 200, 50);
  const phone = attachClient(mgr, 50, 20);
  desk.ws.emit('message', ctl({ type: 'resize', cols: 180, rows: 45 }), false);
  assert.deepStrictEqual(phone.last(), [180, 45]);
  assert.deepStrictEqual(desk.last(), [180, 45]);
});

test('size: closing the active client falls back to the most recently active remaining one', () => {
  const mgr = new NativeTermManager({ backend: null, sessionCwd: 'C:/tmp' });
  const a = attachClient(mgr, 200, 50);
  const b = attachClient(mgr, 120, 40);
  const phone = attachClient(mgr, 50, 20);
  typeKey(b); typeKey(phone);           // order of activity: a < b < phone
  phone.ws.emit('close');
  assert.deepStrictEqual(a.last(), [120, 40], 'b was active more recently than a');
  assert.deepStrictEqual(b.last(), [120, 40]);
});

test('size: when every client has released, each keeps its own size', () => {
  const mgr = new NativeTermManager({ backend: null, sessionCwd: 'C:/tmp' });
  const desk = attachClient(mgr, 200, 50);
  const phone = attachClient(mgr, 50, 20);
  desk.ws.emit('message', ctl({ type: 'release' }), false);
  phone.ws.emit('message', ctl({ type: 'release' }), false);
  assert.deepStrictEqual(desk.last(), [200, 50]);
  // The phone was only ever at its own size, so it needed no resize at all.
  assert.ok(phone.last() === null || (phone.last()[0] === 50 && phone.last()[1] === 20));
});

test('size: clients on different windows never affect each other', () => {
  const mgr = new NativeTermManager({ backend: null, sessionCwd: 'C:/tmp' });
  const w0 = attachClient(mgr, 200, 50, { index: 0 });
  const w1 = attachClient(mgr, 50, 20, { index: 1 });
  typeKey(w1);
  assert.strictEqual(w0.term.resizeCalls.length, 0);
  assert.strictEqual(w1.term.resizeCalls.length, 0);
});

test('size: repeated keystrokes from the active client do not resize anything', () => {
  const mgr = new NativeTermManager({ backend: null, sessionCwd: 'C:/tmp' });
  const desk = attachClient(mgr, 200, 50);
  const phone = attachClient(mgr, 50, 20);
  const before = desk.term.resizeCalls.length + phone.term.resizeCalls.length;
  for (let i = 0; i < 20; i++) typeKey(phone);
  assert.strictEqual(desk.term.resizeCalls.length + phone.term.resizeCalls.length, before);
});

// Terminal-generated replies must not count as the user being active.
const { isTerminalReport } = NativeTermManager;
const ESC = '\x1b';
test('isTerminalReport: recognises replies the terminal sends by itself', () => {
  for (const s of [`${ESC}[O`, `${ESC}[I`, `${ESC}[12;40R`, `${ESC}[?1;2c`, `${ESC}[>0;276;0c`,
    `${ESC}[?2004;1$y`, `${ESC}[8;24;80t`, `${ESC}]11;rgb:0000/0000/0000${ESC}\\`,
    `${ESC}]10;rgb:ffff/ffff/ffff\x07`, `${ESC}P>|xterm.js(5.5)${ESC}\\`, `${ESC}[O${ESC}[12;1R`]) {
    assert.ok(isTerminalReport(s), JSON.stringify(s));
  }
});
test('isTerminalReport: keystrokes, pastes and mouse are user input', () => {
  for (const s of ['a', '\r', ESC, `${ESC}[A`, `${ESC}[3~`, `${ESC}[1;5C`, `${ESC}[<64;10;5M`,
    `${ESC}[200~hi${ESC}[201~`, `${ESC}[Oa`, `${ESC}OA`]) {
    assert.ok(!isTerminalReport(s), JSON.stringify(s));
  }
});
test('size: a focus-out report after release does not grab the size back', () => {
  const mgr = new NativeTermManager({ backend: null, sessionCwd: 'C:/tmp' });
  const desk = attachClient(mgr, 200, 50);
  const phone = attachClient(mgr, 50, 20);
  phone.ws.emit('message', ctl({ type: 'release' }), false);
  phone.ws.emit('message', Buffer.from(`${ESC}[O`), true); // tab lost focus
  desk.ws.emit('message', Buffer.from(`${ESC}[I`), true);  // desktop regains focus: not activity either
  assert.deepStrictEqual(desk.last(), [200, 50]);
  assert.deepStrictEqual(phone.last(), [200, 50]);
  assert.deepStrictEqual(phone.term.writeCalls.slice(-1), [`${ESC}[O`], 'the report still reaches the app');
});

// ---- connections: the window ending, pings, slow readers, the pane feed ----

const { CLOSE_GONE, CLOSE_SLOW } = NativeTermManager;
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const controls = (ws, type) => ws.sent.filter((d) => Buffer.isBuffer(d)).map((d) => JSON.parse(d.toString())).filter((m) => m.type === type);
function connectWith(term, opts = {}, mgrOpts = {}) {
  const mgr = new NativeTermManager({ backend: { spawnAttach: () => term }, sessionCwd: '/', ...mgrOpts });
  const ws = makeFakeWs();
  mgr.attach(ws, 's', 0, { cols: 80, rows: 24, ctl: true, ...opts });
  return { mgr, ws };
}

test('close: 4404 when the window ended, a plain close when only the view did', async () => {
  for (const [gone, code] of [[() => true, CLOSE_GONE], [() => false, 1000], [async () => true, CLOSE_GONE], [async () => { throw new Error('x'); }, 1000]]) {
    const term = Object.assign(makeFakeTerm(), { windowGone: gone });
    const { mgr, ws } = connectWith(term);
    term.emitExit(0);
    await pause(1);
    assert.strictEqual(ws.closed.code, code);
    assert.strictEqual(mgr.connections.size, 0);
  }
});

test('pings: a client that stops answering is dropped and no longer counts as looking', async () => {
  const term = makeFakeTerm();
  const { mgr, ws } = connectWith(term, {}, { pingMs: 40 });
  let answers = true; let pings = 0;
  ws.ping = () => { pings++; if (answers) ws.emit('pong'); };
  await pause(150);
  assert.ok(pings >= 2);
  assert.ok(mgr.isViewed('s', 0));
  answers = false;
  await pause(120);
  assert.strictEqual(ws.closed.code, CLOSE_SLOW);
  assert.ok(!mgr.isViewed('s', 0));
  assert.ok(term.killed);
  await pause(50);
  assert.strictEqual(mgr.pingTimer, null, 'no timer without connections');
});

test('a slow reader: the engine is paused past the limit and resumed when it has caught up', async () => {
  const calls = [];
  const term = Object.assign(makeFakeTerm(), { pause: () => calls.push('pause'), resume: () => calls.push('resume') });
  const { mgr, ws } = connectWith(term);
  ws.bufferedAmount = 0;
  term.emitData('x');
  assert.deepStrictEqual(calls, []);
  ws.bufferedAmount = 3 * 1024 * 1024;
  term.emitData('x'); term.emitData('x');
  assert.deepStrictEqual(calls, ['pause'], 'once');
  await pause(150);
  assert.deepStrictEqual(calls, ['pause']);
  ws.bufferedAmount = 1000;
  const n = term.resizeCalls.length;
  await pause(150);
  assert.deepStrictEqual(calls, ['pause', 'resume']);
  assert.strictEqual(term.resizeCalls.length, n + 1, 'the active client claims its size again');
  assert.strictEqual(ws.closed, null);
  mgr.killAll();
});

// A link that takes everything at once (bufferedAmount stays 0), holds it, and
// brings it to the page in order at its own pace. deliver(n): n messages arrive.
function heldLink(ws) {
  const queue = [];
  ws.bufferedAmount = 0;
  const send = ws.send.bind(ws);
  ws.send = (d) => { send(d); queue.push(null); };
  ws.ping = (d) => queue.push(d);
  return (n = Infinity) => { while (n-- > 0 && queue.length) { const m = queue.shift(); if (m !== null) ws.emit('pong', Buffer.from(m)); } };
}

test('a slow link behind big buffers: paused by what the page has read, and not taken for a dead one', async () => {
  const calls = [];
  const term = Object.assign(makeFakeTerm(), { pause: () => calls.push('pause'), resume: (o) => calls.push(o) });
  const { mgr, ws } = connectWith(term, {}, { pingMs: 500 });
  const deliver = heldLink(ws);
  // The page is silent long enough for the ping after its first one to be due.
  const part = 'x'.repeat(16 * 1024);
  for (let i = 0; i < 40; i++) term.emitData(part);
  await pause(300);
  deliver(6);
  assert.deepStrictEqual(calls, [], 'a lot at once is no reason');
  await pause(300);
  deliver(6);
  for (let i = 0; i < 3; i++) { await pause(450); deliver(6); term.emitData(part); }
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0], 'pause');
  assert.strictEqual(ws.closed, null, 'its pongs come late, but they come');
  await pause(200);
  assert.strictEqual(calls.length, 1, 'not before the page has caught up');
  deliver();
  await pause(150);
  assert.strictEqual(calls.length, 2);
  assert.strictEqual(typeof calls[1].quick, 'boolean');
  mgr.killAll();
});

test('a page that answers at once is never paused, however much there is; an idle ping leaves no trace', async () => {
  const calls = [];
  const term = Object.assign(makeFakeTerm(), { pause: () => calls.push('pause'), resume() {} });
  const { mgr, ws } = connectWith(term, {}, { pingMs: 100 });
  const deliver = heldLink(ws);
  for (let i = 0; i < 17; i++) { await pause(100); deliver(); }
  for (let i = 0; i < 400; i++) { term.emitData('x'.repeat(32 * 1024)); if (i % 20 === 19) deliver(); }
  assert.deepStrictEqual(calls, []);
  assert.strictEqual(ws.closed, null);
  mgr.killAll();
});

test('a reader that never catches up is disconnected', async () => {
  const term = Object.assign(makeFakeTerm(), { pause() {}, resume() {} });
  const { mgr, ws } = connectWith(term, {}, { stuckMs: 200 });
  ws.bufferedAmount = 3 * 1024 * 1024;
  term.emitData('x');
  await pause(450);
  assert.strictEqual(ws.closed.code, CLOSE_SLOW);
  assert.ok(term.killed);
  assert.strictEqual(mgr.connections.size, 0);
});

test('size frames: told when another client owns the size, on an engine that does not report it', () => {
  const mgr = new NativeTermManager({ backend: null, sessionCwd: '/' });
  const add = (cols, rows) => {
    const term = makeFakeTerm(); const ws = makeFakeWs();
    mgr.backend = { spawnAttach: () => term };
    mgr.attach(ws, 's', 0, { cols, rows, ctl: true });
    term.emitData('x');
    return { term, ws, sizes: () => controls(ws, 'size').map((m) => [m.cols, m.rows]) };
  };
  const phone = add(45, 20);
  const desk = add(120, 30);
  assert.deepStrictEqual(phone.sizes(), [[45, 20], [120, 30]]);
  assert.deepStrictEqual(desk.sizes(), [[120, 30]]);
  typeKey(phone);
  assert.deepStrictEqual(phone.sizes(), [[45, 20], [120, 30], [45, 20]]);
  assert.deepStrictEqual(desk.sizes(), [[120, 30], [45, 20]]);
});

test('pane frames: after attach and on change, only with ctl; a window that is gone closes', async () => {
  let facts = { alt: false, copyMode: false, uid: 'u1', command: 'bash' };
  const term = Object.assign(makeFakeTerm(), { paneFacts: async () => facts });
  const { mgr, ws } = connectWith(term);
  term.emitData('x');
  await pause(200);
  assert.deepStrictEqual(controls(ws, 'pane'), [{ type: 'pane', alt: false, fg: 'shell', cmd: 'bash', agent: null, start: null, noEcho: null, copyMode: false, uid: 'u1' }]);
  facts = { ...facts, alt: true, command: 'vim' };
  term.emitData('x');
  await pause(400);
  assert.strictEqual(controls(ws, 'pane').length, 2);
  assert.strictEqual(controls(ws, 'pane')[1].cmd, 'vim');
  facts = { gone: true };
  term.emitData('x');
  await pause(400);
  assert.strictEqual(ws.closed.code, CLOSE_GONE);
  mgr.killAll();

  const plain = Object.assign(makeFakeTerm(), { paneFacts: async () => ({ alt: false, uid: 'u' }) });
  const old = connectWith(plain, { ctl: false });
  plain.emitData('x');
  await pause(200);
  assert.deepStrictEqual(old.ws.sent, ['x'], 'a page that did not ask gets only output');
  old.mgr.killAll();
});

test('uid: a page coming back to an index that is another window now sees and types nothing', async () => {
  const make = () => Object.assign(makeFakeTerm(), { paneFacts: async () => ({ alt: false, uid: 'new', command: 'sh' }) });
  const term = make();
  const { ws } = connectWith(term, { uid: 'old' });
  term.emitData('secret');
  ws.emit('message', Buffer.from('rm x\r'), true);
  await pause(200);
  assert.strictEqual(ws.closed.code, CLOSE_GONE);
  assert.ok(!ws.sent.includes('secret'));
  assert.deepStrictEqual(term.writeCalls, []);

  const same = make();
  const ok = connectWith(same, { uid: 'new' });
  same.emitData('hello');
  ok.ws.emit('message', Buffer.from('ls\r'), true);
  await pause(200);
  assert.ok(ok.ws.sent.includes('hello'));
  assert.deepStrictEqual(same.writeCalls, ['ls\r']);
  ok.mgr.killAll();
});

test('pane feed: nothing is asked for a page in the background, until it is back', async () => {
  let asked = 0;
  const term = Object.assign(makeFakeTerm(), { paneIdleMs: 30, paneGapMs: 20, paneFacts: async () => { asked++; return { alt: false, uid: 'u', command: 'sh' }; } });
  const { mgr, ws } = connectWith(term);
  await pause(900);
  assert.ok(asked > 1);
  ws.emit('message', JSON.stringify({ type: 'release' }), false);
  await pause(50);
  const n = asked;
  term.emitData('x');
  await pause(300);
  assert.strictEqual(asked, n);
  ws.emit('message', JSON.stringify({ type: 'active' }), false);
  await pause(300);
  assert.ok(asked > n);
  mgr.killAll();
});

test('pane frames: a page that comes back is told again, one that is only touched is not', async () => {
  const term = Object.assign(makeFakeTerm(), { paneFacts: async () => ({ alt: false, uid: 'u', command: 'sh' }) });
  const { mgr, ws } = connectWith(term), panes = () => controls(ws, 'pane').length;
  const say = async (type) => { ws.emit('message', typeof type === 'string' ? JSON.stringify({ type }) : type, typeof type !== 'string'); await pause(400); return panes(); };
  await pause(900);
  assert.strictEqual(panes(), 1);
  assert.strictEqual(await say('active'), 1);
  assert.strictEqual(await say('release'), 1);
  assert.strictEqual(await say('active'), 2);
  assert.strictEqual(await say('active'), 2);
  // Typed in before it says that it is back.
  await say('release');
  await say(Buffer.from('x'));
  assert.strictEqual(await say('active'), 3);
  mgr.killAll();
});

test('uid: checked when the engine answers late, too', async () => {
  let facts = null;
  const term = Object.assign(makeFakeTerm(), { paneFacts: async () => facts });
  const { ws } = connectWith(term, { uid: 'old' });
  term.emitData('x');
  await pause(3100); // the page is not kept waiting any longer
  assert.ok(ws.sent.includes('x'));
  facts = { alt: false, uid: 'new', command: 'sh' };
  term.emitData('x');
  await pause(500);
  assert.strictEqual(ws.closed && ws.closed.code, CLOSE_GONE);
});

test('copy-mode: after the wheel or a click the pane may be in it; the engine is asked before the next key', async () => {
  const log = [];
  const term = Object.assign(makeFakeTerm(), { inMode: () => false, leaveMode: async (o) => { log.push(o); }, write: (d) => log.push(d) });
  const { mgr, ws } = connectWith(term);
  const type = (s) => ws.emit('message', Buffer.from(s), true);
  type('a');
  type('\x1b[<64;10;10M');
  type('b');
  await pause(5);
  type('c');
  type('\x1b[<0;10;10M'); type('\x1b[<0;10;10m');
  type('\x1b');
  await pause(5);
  assert.deepStrictEqual(log, ['a', '\x1b[<64;10;10M', { escape: false }, 'b', 'c',
    '\x1b[<0;10;10M', '\x1b[<0;10;10m', { escape: true }]);
  mgr.killAll();
});

test('copy-mode: typing leaves it first and arrives in order; Escape only leaves', async () => {
  let mode = true; const log = [];
  const term = Object.assign(makeFakeTerm(), {
    inMode: () => mode,
    leaveMode: async () => { await pause(20); mode = false; log.push('leave'); },
    write: (d) => log.push(d),
  });
  const { mgr, ws } = connectWith(term);
  const type = (s) => ws.emit('message', Buffer.from(s), true);
  type('\x1b[I'); // focus: not the user
  type('a'); type('b');
  await pause(50);
  type('c');
  assert.deepStrictEqual(log, ['\x1b[I', 'leave', 'a', 'b', 'c']);
  mode = true;
  type('\x1b');
  await pause(50);
  assert.deepStrictEqual(log.slice(5), ['leave']);
  type('\x1b');
  assert.deepStrictEqual(log.slice(6), ['\x1b'], 'out of the mode it is a key like any other');
  mgr.killAll();
});

test('size: a covered terminal gives up the size, also to a client only the engine knows', () => {
  const mgr = new NativeTermManager({ backend: null, sessionCwd: 'C:/tmp' });
  const desk = attachClient(mgr, 200, 50);
  const phone = attachClient(mgr, 50, 20);
  let told = 0;
  for (const c of mgr.connections.values()) c.term.yieldSize = () => { told++; };
  phone.ws.emit('message', ctl({ type: 'yield' }), false);
  assert.deepStrictEqual(desk.last(), [200, 50], 'the other browser has it');
  assert.strictEqual(told, 0, 'one still wants it');
  phone.ws.emit('message', ctl({ type: 'resize', cols: 50, rows: 9 }), false); // the keyboard of a name field
  assert.deepStrictEqual(desk.last(), [200, 50]);
  desk.ws.emit('message', ctl({ type: 'release' }), false);
  assert.ok(told > 0, 'nobody here is looking: the engine may give it to someone else');
  phone.ws.emit('message', ctl({ type: 'active' }), false);
  assert.deepStrictEqual(phone.last(), [50, 9], 'uncovered: its own size, as it is now');
});

test('the bell of a window is seen when it is opened and when it is left', () => {
  const mgr = new NativeTermManager({ backend: null });
  const seen = [];
  const open = () => {
    const term = makeFakeTerm();
    mgr.backend = { spawnAttach: () => term, windowSeen: (s, i) => seen.push(`${s}:${i}`) };
    const ws = makeFakeWs();
    mgr.attach(ws, 'hub', 2, { cols: 80, rows: 24 });
    return ws;
  };
  let ws = open();
  assert.deepEqual(seen, ['hub:2']);
  ws.emit('close', 1005);
  assert.deepEqual(seen, ['hub:2', 'hub:2']);
  // A link that broke, or a hidden page: nobody saw what rang since.
  ws = open();
  ws.emit('close', 1006);
  assert.equal(seen.length, 3);
  ws = open();
  ws.emit('message', Buffer.from(ctl({ type: 'release' })), false);
  ws.emit('close', 1005);
  assert.equal(seen.length, 4);
});
