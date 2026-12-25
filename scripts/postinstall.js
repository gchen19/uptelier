#!/usr/bin/env node
// Two repairs of node-pty after install: its helper on macOS and Linux, and its
// console module on Windows.
//
// Make node-pty's POSIX spawn-helper executable after install.
//
// node-pty ships prebuilt binaries; on Linux/macOS the `spawn-helper` that sits
// beside them must carry the execute bit or pty.spawn() fails. npm can strip it
// when unpacking, so we re-set it here. This replaces the old inline
// `chmod +x … 2>/dev/null || true` postinstall, which is POSIX shell and hard-
// fails `npm install` on native Windows (cmd.exe has no chmod / `2>/dev/null` /
// `|| true`). On Windows node-pty uses conpty.node and ships no spawn-helper.
//
// Windows: node-pty 1.1.0 waits for each terminal's end on a thread of its own,
// and those threads change one list without a lock. When terminals end at the same
// moment hearthd can crash (0xC0000005), and every terminal in it is gone. Or an
// assert() fails, which without a console is an error box ("Microsoft Visual C++
// Runtime Library") that holds up the thread: that terminal never goes away.
// Measured with scripts/probe-exit.js --together, 60 times 8 terminals: 5 crashes
// and one box; with the module below none in 120.
// 1.2.0-beta.13 has the lock. Its console module takes the same calls, so
// only that one file is taken from it (installed as node-pty-fixed) and the rest
// stays 1.1.0. Goes away with an update to a node-pty 1.2.
const fs = require('fs');
const path = require('path');

const BROKEN = '1.1.0'; // the version whose module is replaced; any other is left alone
const MODULES = path.join(__dirname, '..', 'node_modules');

function makeHelpersRunnable(modules) {
  const prebuilds = path.join(modules, 'node-pty', 'prebuilds');
  try {
    for (const dir of fs.readdirSync(prebuilds)) {
      const helper = path.join(prebuilds, dir, 'spawn-helper');
      try { fs.chmodSync(helper, 0o755); } catch (_) { /* absent on this platform */ }
    }
  } catch (_) {
    // node-pty not installed / layout changed — nothing to do.
  }
}

// -> the files replaced
function replaceConsoleModule(modules, arch = process.arch) {
  const pty = path.join(modules, 'node-pty');
  if (JSON.parse(fs.readFileSync(path.join(pty, 'package.json'), 'utf8')).version !== BROKEN) return [];
  const fixed = fs.readFileSync(path.join(modules, 'node-pty-fixed', 'prebuilds', `win32-${arch}`, 'conpty.node'));
  const done = [];
  // node-pty loads the first of these that is there.
  for (const dir of [path.join('build', 'Release'), path.join('prebuilds', `win32-${arch}`)]) {
    const file = path.join(pty, dir, 'conpty.node');
    if (!fs.existsSync(file) || fs.readFileSync(file).equals(fixed)) continue;
    fs.writeFileSync(file, fixed);
    done.push(file);
  }
  return done;
}

if (require.main === module) {
  if (process.platform !== 'win32') makeHelpersRunnable(MODULES);
  else {
    try { replaceConsoleModule(MODULES); } catch (e) {
      // Terminals work without it, but for the fault above.
      console.warn(`postinstall: node-pty keeps its console module (${e.message}). Terminals that end at the same moment can crash hearthd.`);
    }
  }
}

module.exports = { makeHelpersRunnable, replaceConsoleModule };
