const { test } = require('node:test');
const assert = require('node:assert');
const { diagnoseExit } = require('./ttyd-manager');

test('diagnoseExit flags the libwebsockets/ttyd skew with a remedy', () => {
  const stderr = [
    '[N] ttyd 1.7.7-unknown (libwebsockets 4.5.2-unknown)',
    'E: lws_create_context: failed to load evlib_uv',
    'E: libwebsockets context creation failed',
  ].join('\n');
  const msg = diagnoseExit(stderr, 1, null);
  assert.match(msg, /version skew/i);
  // Platform-appropriate remedy is surfaced so the user knows the fix.
  if (process.platform === 'darwin') {
    assert.match(msg, /brew upgrade ttyd/);
  } else {
    assert.match(msg, /reinstall ttyd/i);
  }
});

test('diagnoseExit reports a generic exit code when stderr is unremarkable', () => {
  const msg = diagnoseExit('some unrelated warning', 2, null);
  assert.match(msg, /exit code 2/);
  assert.doesNotMatch(msg, /skew/i);
});

test('diagnoseExit reports the signal when killed by one', () => {
  const msg = diagnoseExit('', null, 'SIGSEGV');
  assert.match(msg, /signal SIGSEGV/);
});
