'use strict';

// Uptelier was called Hearthbay, its daemon (upteld) hearthd and its command
// (uptel) hearth. What a machine has from then keeps working: settings in a
// .env or a shell profile, the state folder, terminals that are still open.
//
// Needs nothing but Node: hooks, the staged daemon and scripts that run without
// node_modules load it.

const fs = require('fs');
const os = require('os');
const path = require('path');

// Longest first: HEARTHBAY_HEARTHD_NS is UPTELIER_UPTELD_NS.
const PREFIXES = [['HEARTHBAY_HEARTHD_', 'UPTELIER_UPTELD_'], ['HEARTHBAY_', 'UPTELIER_'], ['HEARTHD_', 'UPTELD_'], ['HEARTH_', 'UPTEL_']];

const swap = (name, from, to) => {
  const p = PREFIXES.find((x) => name.startsWith(x[from]));
  return p ? p[to] + name.slice(p[from].length) : null;
};
// 'HEARTHBAY_PORT' -> 'UPTELIER_PORT'; null for a name that is not an old one.
const newName = (name) => swap(name, 0, 1);
// 'UPTELIER_PORT' -> 'HEARTHBAY_PORT'; null for a name that is not ours.
const oldName = (name) => swap(name, 1, 0);

// Settings under their old names count, unless the new one is set as well. The
// old ones stay: an older checkout may be started from here.
function adoptEnv(env = process.env) {
  for (const k of Object.keys(env)) {
    const n = newName(k);
    if (n && env[n] === undefined) env[n] = env[k];
  }
  return env;
}

// For what runs in a terminal: a shell profile copied from an older
// bashrc.example, or an older checkout, looks for the old names.
function withOldNames(env) {
  const out = { ...env };
  for (const [k, v] of Object.entries(env)) {
    const o = oldName(k);
    if (o && out[o] === undefined) out[o] = v;
  }
  return out;
}

// ~/.uptelier, or ~/.hearthbay on a machine that has that, also when both are
// there: somebody who makes the new one for a file of theirs (agents.json) would
// lose the daemon's token, the terminals' titles and the phones' push keys.
// It is not renamed here: a running daemon has its token, its socket and its own
// program in it. Move it by hand while nothing runs (docs/setup.md). A link left
// under the old name, for what still asks for that, is a folder that has moved.
function stateHome(home = os.homedir()) {
  const before = path.join(home, '.hearthbay'), now = path.join(home, '.uptelier');
  if (!fs.existsSync(before)) return now;
  try { if (fs.realpathSync(before) === fs.realpathSync(now)) return now; } catch (_) { /* no new one */ }
  return before;
}

module.exports = { newName, oldName, adoptEnv, withOldNames, stateHome };
