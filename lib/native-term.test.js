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
