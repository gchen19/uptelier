#!/usr/bin/env node
// A minimal line-prompt AI CLI for the custom-agent e2e (#144): no box, a
// bare "> " prompt (aider-style), /help, /pick (a numbered choice), /quit,
// and a working line while it "thinks" about anything else.
'use strict';
const readline = require('readline');
const rl = readline.createInterface({ input: process.stdin, output: process.stdout, prompt: '> ' });
const WORK = +(process.env.FAKE_WORK_MS || 1500);
console.log('FakeREPL v1 -- type /help');
rl.prompt();
let picking = false;
rl.on('line', (line) => {
  const t = line.trim();
  if (picking) {
    picking = false;
    console.log(`picked ${t === '2' ? 'Beta' : 'Alpha'}`);
    rl.prompt();
    return;
  }
  if (t === '/quit') { console.log('bye'); rl.close(); return; }
  if (t === '/help') {
    console.log('FakeREPL commands:\n  /help  this list\n  /pick  choose one\n  /quit  leave');
    rl.prompt();
    return;
  }
  if (t === '/pick') {
    console.log('Which one?\n❯ 1. Alpha\n  2. Beta');
    picking = true;
    return;
  }
  if (!t) { rl.prompt(); return; }
  const spin = '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏';
  let i = 0;
  const iv = setInterval(() => process.stdout.write(`\r${spin[i++ % spin.length]} Thinking (esc to interrupt)`), 120);
  setTimeout(() => {
    clearInterval(iv);
    process.stdout.write('\r\x1b[2K');
    console.log(`You said: ${t}`);
    rl.prompt();
  }, WORK);
});
rl.on('close', () => process.exit(0));
