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

const path = require('path');
const { loadDotEnv, settingsProblems } = require('../lib/settings');

const dir = path.resolve(process.argv[2] || path.join(__dirname, '..'));
const file = path.join(dir, '.env');
const problems = settingsProblems(loadDotEnv(file, { ...process.env }));
for (const p of problems) console.error(`${file}: ${p}`);
if (problems.length) {
  console.error('The server would not start with this. Nothing was stopped or changed; correct it and try again.');
  process.exit(1);
}
console.log('settings: ok');
