#!/usr/bin/env node
// Make node-pty's POSIX spawn-helper executable after install.
//
// node-pty ships prebuilt binaries; on Linux/macOS the `spawn-helper` that sits
// beside them must carry the execute bit or pty.spawn() fails. npm can strip it
// when unpacking, so we re-set it here. This replaces the old inline
// `chmod +x … 2>/dev/null || true` postinstall, which is POSIX shell and hard-
// fails `npm install` on native Windows (cmd.exe has no chmod / `2>/dev/null` /
// `|| true`). On Windows node-pty uses conpty.node and ships no spawn-helper, so
// this is a clean no-op there.
if (process.platform === 'win32') process.exit(0);

const fs = require('fs');
const path = require('path');

const prebuilds = path.join(__dirname, '..', 'node_modules', 'node-pty', 'prebuilds');
try {
  for (const dir of fs.readdirSync(prebuilds)) {
    const helper = path.join(prebuilds, dir, 'spawn-helper');
    try { fs.chmodSync(helper, 0o755); } catch (_) { /* absent on this platform */ }
  }
} catch (_) {
  // node-pty not installed / layout changed — nothing to do.
}
