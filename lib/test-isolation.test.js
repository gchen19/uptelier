'use strict';

// The tests run on machines people work on, some of them from a terminal that
// is itself in tmux. None may end a tmux server but the one it started.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { endTmux } = require('../scripts/lib/end-tmux');

const ROOT = path.join(__dirname, '..');
const noTmux = process.platform === 'win32' || spawnSync('tmux', ['-V']).status !== 0;

test('tests end tmux servers with endTmux() only', () => {
  const files = ['lib', 'lib/hearthd', 'e2e', 'scripts'].flatMap((d) => fs.readdirSync(path.join(ROOT, d)).filter((f) => /\.js$/.test(f)).map((f) => `${d}/${f}`));
  assert.ok(files.length > 100);
  const bad = files.filter((f) => f !== 'lib/test-isolation.test.js' && f !== 'scripts/verify-win-bell.js' // by hand, on Windows
    && /['"`]kill-server/.test(fs.readFileSync(path.join(ROOT, f), 'utf8')));
  assert.deepStrictEqual(bad, []);
});

test('a test that starts the server keeps its records and its tmux to itself', () => {
  const files = ['lib', 'lib/hearthd'].flatMap((d) => fs.readdirSync(path.join(ROOT, d)).filter((f) => /\.test\.js$/.test(f)).map((f) => `${d}/${f}`));
  // Started with the environment of whoever runs the tests: ~/.hearthbay is the
  // live server's, whose agents would then run their hooks from here.
  const starts = files.filter((f) => /spawn\(process\.execPath, \[(?:path\.join\([^)]*)?'?server\.js/.test(fs.readFileSync(path.join(ROOT, f), 'utf8')));
  assert.ok(starts.includes('lib/hearthd-backend.integration.test.js') && starts.length > 2, String(starts));
  for (const f of starts) {
    const s = fs.readFileSync(path.join(ROOT, f), 'utf8');
    assert.match(s, /HEARTHBAY_AGENT_SESSIONS_DIR|\bHOME:/, `${f}: its own records`);
    assert.match(s, /HEARTHBAY_TMUX_MIRROR: '0'|TMUX_TMPDIR/, `${f}: its own tmux`);
  }
});

test('endTmux ends its own server, and none when its folder is gone', { skip: noTmux && 'needs tmux' }, () => {
  assert.throws(() => endTmux({}));
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hb-end-')));
  // What it asks tmux for, with a stand-in that only writes it down.
  const bin = path.join(dir, 'bin'), log = path.join(dir, 'log');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'tmux'), `#!/bin/sh\necho "$*" >> "${log}"\n`, { mode: 0o755 });
  const PATH = process.env.PATH;
  const gone = path.join(dir, 'gone');
  try {
    process.env.PATH = `${bin}:${PATH}`;
    endTmux({ ...process.env, TMUX: '/tmp/tmux-0/real,1,0', TMUX_TMPDIR: gone });
    process.env.PATH = PATH;
    assert.strictEqual(fs.readFileSync(log, 'utf8').trim(), `-S ${gone}/tmux-${process.getuid()}/default kill-server`);
    const env = { ...process.env, TMUX_TMPDIR: dir };
    delete env.TMUX;
    const has = () => spawnSync('tmux', ['-S', path.join(dir, `tmux-${process.getuid()}`, 'default'), 'has-session'], { env }).status === 0;
    assert.strictEqual(spawnSync('tmux', ['new-session', '-d', 'sleep 60'], { env }).status, 0);
    assert.ok(has());
    endTmux(env);
    assert.ok(!has());
  } finally { process.env.PATH = PATH; fs.rmSync(dir, { recursive: true, force: true }); }
});
