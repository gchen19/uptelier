// A pane must not inherit the multiplexer markers of whatever started hearthd.
const test = require('node:test');
const assert = require('node:assert');
const { paneEnv } = require('./daemon');

test('pane env drops parent tmux/zellij markers and keeps the rest', () => {
  const env = paneEnv(
    { PATH: '/bin', HOME: '/h', TMUX: '/tmp/tmux-1/default,1,0', TMUX_PANE: '%3', TERM_PROGRAM: 'tmux', ZELLIJ: '0' },
    { HEARTH_WINDOW: 's:0', HEARTHD_NS: 'dev' },
  );
  assert.deepStrictEqual(env, { PATH: '/bin', HOME: '/h', HEARTH_WINDOW: 's:0', HEARTHD_NS: 'dev' });
});

test('extra env wins, and the base object is not mutated', () => {
  const base = { TMUX: 'x', FOO: 'a' };
  const env = paneEnv(base, { FOO: 'b' });
  assert.strictEqual(env.FOO, 'b');
  assert.strictEqual(base.TMUX, 'x');
});
