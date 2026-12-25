#!/usr/bin/env node
'use strict';

// After an update: does the server answer, and is it the new version? Another
// copy, or an old process that kept the port, answers just as well.
//
//   node scripts/check-serving.js [folder] [--port=N] [--timeout=SECONDS]
//
// The port is the one in the folder's .env. A 403 counts as an answer: it is
// HEARTHBAY_REQUIRE_TS_USER turning away a request without an identity. The
// server names its version to this machine alone (netguard.fromThisMachine).
// Exit code 1, and what answered instead, if not. Runs without node_modules.

const http = require('http');
const path = require('path');
const { readDotEnv } = require('../lib/settings');
const { readCommit, HEADER } = require('../lib/version');

const opts = Object.fromEntries(process.argv.slice(2).filter((a) => a.startsWith('--')).map((a) => a.slice(2).split('=')));
const dir = path.resolve(process.argv.slice(2).find((a) => !a.startsWith('--')) || path.join(__dirname, '..'));
const port = Number(opts.port || readDotEnv(path.join(dir, '.env')).HEARTHBAY_PORT) || 7682;
const timeout = Number(opts.timeout) || 20;
const want = readCommit(dir).commit;

const ask = () => new Promise((resolve) => {
  const req = http.get({ host: 'localhost', port, path: '/', agent: false, timeout: 5000 }, (res) => {
    res.resume();
    resolve({ code: res.statusCode, version: res.headers[HEADER.toLowerCase()] || null });
  });
  req.on('timeout', () => req.destroy());
  req.on('error', () => resolve(null));
});

(async () => {
  const end = Date.now() + timeout * 1000;
  let last = null;
  for (;;) {
    last = await ask();
    if (last && (last.code === 200 || last.code === 403) && (!want || last.version === want)) {
      console.log(`service is serving on ${port} (HTTP ${last.code}), version ${want ? want.slice(0, 7) : 'not known: this folder is no git checkout'}`);
      return;
    }
    if (Date.now() >= end) break;
    await new Promise((r) => setTimeout(r, 500));
  }
  if (!last) console.error(`nothing answers on ${port}`);
  else if (last.code !== 200 && last.code !== 403) console.error(`what answers on ${port} says HTTP ${last.code}`);
  else console.error(`port ${port} is answered by ${last.version ? `version ${last.version.slice(0, 7)}` : 'something that names no version (an older copy?)'}, not by ${want.slice(0, 7)} from ${dir}. Another process holds the port.`);
  process.exitCode = 1;
})();
