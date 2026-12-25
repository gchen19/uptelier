'use strict';
// The unit scripts/install-systemd.sh writes, with a stand-in systemctl.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

test('the systemd unit leaves the terminals running when the service stops', { skip: process.platform === 'win32' }, (t) => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hb-systemd-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.mkdirSync(path.join(home, 'bin'));
  fs.writeFileSync(path.join(home, 'bin', 'systemctl'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  execFileSync('bash', [path.join(__dirname, '..', 'scripts', 'install-systemd.sh')], {
    env: { ...process.env, HOME: home, PATH: `${home}/bin:${process.env.PATH}` }, stdio: 'ignore',
  });
  const unit = fs.readFileSync(path.join(home, '.config', 'systemd', 'user', 'hearthbay.service'), 'utf8');
  const service = unit.slice(unit.indexOf('[Service]'), unit.indexOf('[Install]'));
  assert.match(service, /^KillMode=process$/m);
  assert.match(service, /^OOMPolicy=continue$/m);
});
