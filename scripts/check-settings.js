#!/usr/bin/env node
'use strict';

// Would the server of THIS checkout start with the settings in a folder's .env?
//
//   node scripts/check-settings.js [folder]     default: this checkout
//
// Exit code 1, and why, if not. Asked before a running server is stopped: by
// scripts/restart-service.ps1, and by the deploy jobs, which ask the new
// version about the live folder before they change anything there. Runs without
// node_modules. Prints no other setting: a .env can hold secrets.
//
// The .env and the variables of whoever runs this are looked at one by one. For
// the server a variable wins, but it may not have the ones that are set here (a
// CI runner, a shell): a good one must not hide a bad .env, nor a bad one be
// reported as the .env's.

const path = require('path');
require('../lib/old-names').adoptEnv();
const { readDotEnv, settingsProblems } = require('../lib/settings');

const dir = path.resolve(process.argv[2] || path.join(__dirname, '..'));
const file = path.join(dir, '.env');
const problems = [
  ...settingsProblems(readDotEnv(file)).map((p) => `${file}: ${p}`),
  ...settingsProblems(process.env).map((p) => `an environment variable where this check runs, not the .env: ${p}`),
];
for (const p of problems) console.error(p);
if (problems.length) {
  console.error('The server would not start with this. Nothing was stopped or changed; correct it and try again.');
  process.exit(1);
}
console.log('settings: ok');
