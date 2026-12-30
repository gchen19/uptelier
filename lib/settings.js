'use strict';

// The checkout's .env, and the settings the server refuses to start with. In a
// file of its own, and needing nothing from node_modules, so that an update can
// ask before it stops a server that runs (scripts/check-settings.js).

const fs = require('fs');
const { engineName } = require('./terminal-backend');
const { newName } = require('./old-names');

// Simple KEY=value lines. -> {} without the file. A setting under its name from
// before Uptelier (HEARTHBAY_PORT) counts where the new one isn't there.
function readDotEnv(file) {
  const out = {};
  const before = {};
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return out; throw e; }
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq < 1) continue;
    const key = trimmed.slice(0, eq).trim();
    const into = newName(key) ? before : out;
    const name = newName(key) || key;
    if (!into[name]) into[name] = trimmed.slice(eq + 1).trim();
  }
  for (const [k, v] of Object.entries(before)) if (!out[k]) out[k] = v;
  return out;
}

// What is set in the environment itself wins.
function loadDotEnv(file, env = process.env) {
  for (const [key, val] of Object.entries(readDotEnv(file))) if (!env[key]) env[key] = val;
  return env;
}

// -> why the server would not start with these settings, one line each. Only
// what is wrong whatever else happens on the machine: not a port that is taken
// or a Tailscale that is not up, which can be different a moment later.
function settingsProblems(env = process.env, platform = process.platform) {
  const problems = [];
  try { engineName(env, platform); } catch (e) {
    if (e.code !== 'EENGINEREMOVED') throw e;
    problems.push(e.message);
  }
  if (env.UPTELIER_PORT) {
    const port = parseInt(env.UPTELIER_PORT, 10);
    if (!(port >= 0 && port < 65536)) problems.push(`UPTELIER_PORT=${env.UPTELIER_PORT}: not a port number`);
  }
  return problems;
}

module.exports = { readDotEnv, loadDotEnv, settingsProblems };
