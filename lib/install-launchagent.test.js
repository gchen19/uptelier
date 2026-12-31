'use strict';
// The LaunchAgent scripts/install-launchagent.sh writes, with a stand-in launchctl.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

function install(t) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hb-launchagent-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const agents = path.join(home, 'Library', 'LaunchAgents');
  fs.mkdirSync(agents, { recursive: true });
  fs.mkdirSync(path.join(home, 'bin'));
  fs.writeFileSync(path.join(home, 'bin', 'launchctl'), '#!/bin/sh\necho "$1 $(basename "$2")" >> "$HOME/did.txt"\n', { mode: 0o755 });
  execFileSync('bash', [path.join(__dirname, '..', 'scripts', 'install-launchagent.sh')], {
    env: { ...process.env, HOME: home, CLAUDE_CONFIG_DIR: path.join(home, '.claude'), PATH: `${home}/bin:${process.env.PATH}` }, stdio: 'ignore',
  });
  const log = path.join(home, 'did.txt');
  return { plist: fs.readFileSync(path.join(agents, 'com.uptelier.plist'), 'utf8'), did: fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : [] };
}

test('the LaunchAgent is com.uptelier, and a new one is not started', { skip: process.platform === 'win32' }, (t) => {
  const r = install(t);
  assert.match(r.plist, /<string>com\.uptelier<\/string>/);
  assert.deepStrictEqual(r.did, []);
});
