'use strict';

// The checkout's .env, and the settings the server refuses to start with. In a
// file of its own, and needing nothing from node_modules, so that an update can
// ask before it stops a server that runs (scripts/check-settings.js).

const fs = require('fs');
const { engineName } = require('./terminal-backend');

// Simple KEY=value lines. -> {} without the file.
function readDotEnv(file) {
  const out = {};
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return out; throw e; }
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq < 1) continue;
    const key = trimmed.slice(0, eq).trim();
    if (!out[key]) out[key] = trimmed.slice(eq + 1).trim();
  }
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
  if (env.HEARTHBAY_PORT) {
    const port = parseInt(env.HEARTHBAY_PORT, 10);
    if (!(port >= 0 && port < 65536)) problems.push(`HEARTHBAY_PORT=${env.HEARTHBAY_PORT}: not a port number`);
  }
  return problems;
}

module.exports = { readDotEnv, loadDotEnv, settingsProblems };
