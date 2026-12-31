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
  const unit = fs.readFileSync(path.join(home, '.config', 'systemd', 'user', 'uptelier.service'), 'utf8');
  const service = unit.slice(unit.indexOf('[Service]'), unit.indexOf('[Install]'));
  assert.match(service, /^KillMode=process$/m);
  assert.match(service, /^OOMPolicy=continue$/m);
});

test('a unit from before the name Uptelier is replaced, not doubled', { skip: process.platform === 'win32' }, (t) => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hb-systemd-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const units = path.join(home, '.config', 'systemd', 'user');
  fs.mkdirSync(path.join(home, 'bin'));
  fs.mkdirSync(units, { recursive: true });
  fs.writeFileSync(path.join(units, 'hearthbay.service'), '[Service]\nExecStart=/old\n');
  fs.writeFileSync(path.join(home, 'bin', 'systemctl'), `#!/bin/sh\necho "$*" >> "${home}/did"\n[ "$2" != is-active ] || echo active\nexit 0\n`, { mode: 0o755 });
  const install = () => execFileSync('bash', [path.join(__dirname, '..', 'scripts', 'install-systemd.sh')], {
    env: { ...process.env, HOME: home, PATH: `${home}/bin:${process.env.PATH}` }, stdio: 'ignore',
  });
  const did = () => fs.readFileSync(path.join(home, 'did'), 'utf8');
  install();
  assert.match(did(), /disable --now hearthbay\.service[^]*enable uptelier\.service\n[^]*start uptelier\.service/);
  assert.strictEqual(fs.readlinkSync(path.join(units, 'hearthbay.service')), 'uptelier.service');
  assert.doesNotMatch(fs.readFileSync(path.join(units, 'uptelier.service'), 'utf8'), /ExecStart=\/old/);
  fs.writeFileSync(path.join(home, 'did'), '');
  install(); // again: the link is not an old unit
  assert.doesNotMatch(did(), /disable|start/);
});
