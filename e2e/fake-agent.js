#!/usr/bin/env node
// A scripted stand-in for a full-screen TUI coding agent (shaped like Claude
// Code with "tui": "fullscreen"), for the chat-view end-to-end tests. No model,
// no network: deterministic screens for the composer, menus, working state,
// questions and file references.
//
//   input box     ─── / "❯ text" / ───, mode line "⏵⏵ auto mode on"
//   "/"           command menu drawn ABOVE the box, ❯ marks the highlight
//   /model        numbered picker (❯ on the current one); a digit picks
//   /help         prints a few lines
//   /effort x     writes x into the box's upper rule, as Claude Code does: a
//                 long one takes the whole of it but the last dash
//   any prompt    "✻ Working… (Ns · esc to interrupt)" for WORK_MS, then a
//                 reply that names files (relative, absolute, path:line)
//   prompt "ask"  a permission question (1. Yes / 2. No) and a BEL
//   prompt "boxes" a question with tick boxes: a number ticks, "Submit" sends.
//                 "boxes scroll": as Gemini CLI, a window of three rows, "Done"
//                 out of sight, round at the end. "boxes space": as Qwen Code,
//                 only Space ticks, Enter sends. Both of those take only the
//                 first of several keys that arrive together
//   prompt "long" a question longer than the screen, as Claude Code: one option
//                 in view, numbers pick any of them, the last takes a text.
//                 "long later": it comes after LATER_MS, and with a draft in the
//                 box it waits for that to be sent or cleared
//   prompt "jobs" starts three background commands ("· 3 shells" under the box)
//   /stats        a page in two columns, as Claude Code: what does not fit is cut
//                 off with "…", so it needs width. Not in the "/" menu
//   /tasks        lists them, as Claude Code: Enter shows one, x stops it. A
//                 burst of arrows is taken for a scroll wheel, and it says so
//   Esc           closes a menu / interrupts work
//   --resume      a list of 15 earlier conversations first, a few at a time, as
//                 Claude Code draws it; typing filters it. Enter in one go with
//                 arrows opens the row the highlight was on before them (as
//                 Qwen Code does)
//   -p            prints for a while and exits, no screen of its own
//   mouse wheel   scrolls the conversation, faster up than down (as Claude
//                 Code can); "↓ N lines below" over the box
//   Ctrl+End      back to its end (not with FAKE_NO_END=1)
//   FAKE_LINES=n  starts with n lines of conversation
//
// Env: FAKE_WORK_MS (default 2500), FAKE_FILES (comma list to mention),
// FAKE_QUERY=1 (ask the terminal for its cursor position and attributes at
// start and after every key, as real TUIs do; the answers are dropped).

if (process.argv.includes('-p')) {
  let n = 0;
  const t = setInterval(() => { console.log(`print line ${++n}`); if (n === 8) { clearInterval(t); process.exit(0); } }, 500);
  return;
}

const WORK_MS = +process.env.FAKE_WORK_MS || 2500;
const FILES = (process.env.FAKE_FILES || 'e2e/fixtures/board.kicad_pcb,e2e/fixtures/part.stl:3').split(',');
const COMMANDS = [
  ['clear', 'Clear the conversation'],
  ['compact', 'Summarize the conversation'],
  ['exit', 'Exit the agent'],
  ['help', 'Show help'],
  ['model', 'Choose the model'],
  ['remote-control', 'Continue from another device'],
  ['review', 'Review a pull request'],
  ['rewind', 'Go back to an earlier message'],
  ['tasks', 'Show what runs in the background'],
];
const LATER_MS = 2500;
const LONG = {
  ask: ['The parts list names two suppliers', 'for the clamp, and only one of them', 'has it in stock this week. Which', 'one should I order from?'],
  options: [['Order from the first supplier and', 'wait until it is back in stock'], ['Order from the second supplier, at', 'the higher price'], ['Order nothing for now', ''], ['Ask both for a quote', '']],
};
const STATS = [
  ['Favorite model: Big model 5', 'Total tokens: 51.3m'], ['Sessions: 408', 'Longest session: 16d 1h 12m'],
  ['Active days: 85/214', 'Longest streak: 21 days'], ['Most active day: Nov 30', 'Current streak: 7 days'],
];
const MODELS = ['Default (recommended)', 'Big model', 'Small model'];

const out = process.stdout;
const ESC = '\x1b';
let cols = out.columns || 80;
let rows = out.rows || 24;
const log = [];          // transcript lines
for (let i = 1; i <= +(process.env.FAKE_LINES || 0); i++) log.push(`earlier line ${i}`);
let input = '';
let state = process.argv.includes('--resume') ? 'resume' : 'idle'; // idle | working | picker | ask | resume
const PAST = Array.from({ length: 15 }, (_, i) => `Conversation ${i + 1} about the ${i % 2 ? 'gripper' : 'bracket'}`);
const past = () => PAST.filter((c) => c.includes(filter));
let sel = 0;             // menu / picker highlight
const PARTS = ['Bracket', 'Lid', 'Base plate', 'Gasket'];
let boxes = null;        // { kind, on: Set, own: text of one's own }
let model = 1;
let workStart = 0;
let workTimer = null;
let tick = null;
let pending = '';        // the prompt being worked on
let filter = '';         // typed into the rewind overlay
let back = 0;            // lines scrolled back
let label = '';          // written into the box's upper rule
let long = null;         // { own: text of one's own, open: takes keys }
let jobs = [], job = -1; // background commands; the one that is shown
let notice = '';

function wrap(s, w) {
  const outL = [];
  for (const para of String(s).split('\n')) {
    let l = para;
    if (!l) { outL.push(''); continue; }
    while (l.length > w) { outL.push(l.slice(0, w)); l = '  ' + l.slice(w); }
    outL.push(l);
  }
  return outL;
}

function slashMenu() {
  const m = /^\/([\w:-]*)$/.exec(input);
  if (!m || state !== 'idle') return null;
  const hits = COMMANDS.filter(([n]) => n.startsWith(m[1]));
  return hits.length ? hits : null;
}

function render() {
  const rule = '─'.repeat(cols);
  const bottom = [];
  const menu = slashMenu();
  if (menu) {
    if (sel >= menu.length) sel = menu.length - 1;
    menu.forEach(([n, d], i) => bottom.push(`${i === sel ? '  ❯ ' : '    '}/${n.padEnd(16)}${d}`.slice(0, cols)));
  }
  if (state === 'picker') {
    bottom.push('  Select model', '  Pick the model for new sessions.');
    MODELS.forEach((m, i) => bottom.push(`${i === sel ? '  ❯ ' : '    '}${i + 1}.  ${m}${i === model ? ' ✔' : ''}`));
    bottom.push('  Enter to confirm · Esc to cancel');
  }
  if (state === 'ask') {
    bottom.push(' Bash command', '', '   rm -rf build', '', ' Do you want to proceed?');
    ['Yes', 'No, and tell me what to do differently (esc)'].forEach((o, i) => bottom.push(`${i === sel ? ' ❯ ' : '   '}${i + 1}. ${o}`));
  }
  if (state === 'boxes') {
    const { kind, on, own } = boxes, all = kind === 'space' ? PARTS.length : PARTS.length + 1; // rows after the last
    const rowsOf = [...PARTS, own || 'Type something else'].map((l, i) => {
      const at = i === sel ? '❯ ' : '  ', b = on.has(i) ? '[✓]' : '[ ]';
      return [kind === 'space' ? `  ${at}${b} ${i + 1}. ${l}` : `  ${at}${i + 1}. ${b} ${l}`, ...(i < 4 ? [`           About ${l}`] : [])];
    });
    if (kind !== 'space') rowsOf.push([`  ${sel === all ? '❯ ' : '  '}   ${kind === 'scroll' ? 'Done' : 'Submit'}`]);
    bottom.push(rule, '  Which parts should I build?', '');
    if (kind === 'scroll') {
      boxes.from = Math.max(Math.min(boxes.from, sel), sel - 2);
      bottom.push('  ▲', ...rowsOf.slice(boxes.from, boxes.from + 3).flat(), '  ▼');
    } else bottom.push(...rowsOf.flat());
    bottom.push('', kind === 'space' ? '  ↑/↓: Navigate | Space: Toggle | Enter: Confirm | Esc: Cancel' : '  space to toggle · esc to cancel');
  }
  const held = state === 'long' && !long.open;
  if (state === 'long') {
    const n = LONG.options.length, at = held ? 0 : sel;
    bottom.push(rule, '  Ask · Supplier', '', ...LONG.ask.map((l) => `  │ ${l}`));
    if (at) bottom.push(`    ↑ ${at} more`);
    if (at === n) bottom.push(`  ❯ ${n + 1}. ${long.own || 'Type something else'}`);
    else bottom.push(`  ${held ? ' ' : '❯'} ${at + 1}. ${LONG.options[at][0]}`, ...(LONG.options[at][1] ? [`       ${LONG.options[at][1]}`] : []), '       What it means, in a line', `    ↓ ${n - at} more`);
    bottom.push('', held ? `  ${input ? 'Send or clear your message to answer ·…' : 'You can answer in a moment'}` : '  enter to select · esc to cancel');
  }
  if (state === 'tasks') {
    bottom.push(notice ? ` ${notice} · … ▔` : '▔'.repeat(cols));
    if (job >= 0) bottom.push(`  ${jobs[job].what}`, '  shell', '', '  Status:   running', '  Runtime:  7s', `  Command:  ${jobs[job].cmd}`, '', '  Output', `  ╭${'─'.repeat(cols - 6)}╮`, `  │ ${'line one'.padEnd(cols - 8)} │`, `  ╰${'─'.repeat(cols - 6)}╯`, '  Showing 1 line', '', '  ← to go back · x to stop ·', '  enter/space to close · esc to close');
    else {
      bottom.push('  Background', `  ${jobs.length} shell${jobs.length === 1 ? '' : 's'}`, '', ...jobs.map((j, i) => `${i === sel ? '  ❯ ' : '    '}● ${j.cmd.padEnd(18)}running`), '', `${sel === jobs.length ? '  ❯ ' : '    '}  Earlier in this session (0)`, '');
      bottom.push(...(sel === jobs.length ? ['  ↑/↓ to navigate · esc to close'] : ['  x to stop · enter to view · esc to', '  close']));
    }
  }
  if (state === 'rewind') {
    // No box, no numbered options: something the chat can't turn into a card.
    // Anything typed shows up in its filter line.
    bottom.push('  Rewind', '  Jump back to an earlier message', '', `  filter: ${filter}`, '', '    › hello', '      earlier task', '', '  esc to close');
  }
  if (state === 'stats') {
    const w = Math.min(40, Math.floor((cols - 4) / 2) - 1), cell = (t) => (t.length > w ? t.slice(0, w - 1) + '…' : t).padEnd(w);
    bottom.push('  Overview   Models', '');
    for (const d of ['', 'Mon', '', 'Wed', '', 'Fri', '']) bottom.push(`  ${d.padEnd(4)}${'░▒▓█'.repeat(40).slice(0, Math.min(52, cols - 8))}`);
    bottom.push('', '  All time · Last 7 days · Last 30 days', '');
    for (const [a, b] of STATS) bottom.push(`  ${cell(a)}  ${cell(b)}`);
    bottom.push('', '  Esc to cancel · r to cycle dates');
  }
  if (state === 'resume') {
    const hits = past(), n = 4, from = Math.max(0, Math.min(sel - 1, hits.length - n));
    bottom.push(rule, `  Resume session${filter ? '' : ` (${sel + 1} of ${hits.length})`}`, '', `  ⌕ ${filter || 'type to search'}`, '');
    if (from) bottom.push(`    ↑ ${from} more`);
    hits.slice(from, from + n).forEach((c, i) => bottom.push(`${from + i === sel ? '  ❯ ' : '    '}${c}`, `    ${from + i + 1} hours ago · main · 9KB`, ''));
    if (!hits.length) bottom.push(`  No sessions match "${filter}".`, '');
    if (hits.length > from + n) bottom.splice(-1, 0, `    ↓ ${hits.length - from - n} more`);
    bottom.push('  space to preview · esc to close');
  }
  if (state === 'working') {
    const s = Math.floor((Date.now() - workStart) / 1000);
    bottom.push('', `✻ Working… (${s}s · esc to interrupt)`);
  }
  // The draft word-wraps inside the box, continuation rows indented 2.
  const draft = [];
  { const w = cols - 2; let first = true;
    for (let rest of input.split('\n')) do {
      let cut = rest.length <= w ? rest.length : rest.lastIndexOf(' ', w);
      if (cut <= 0) cut = Math.min(w, rest.length);
      draft.push((first ? '❯ ' : '  ') + rest.slice(0, cut));
      rest = rest.slice(cut).replace(/^ /, '');
      first = false;
    } while (rest.length); }
  const top = label.length > cols - 7 ? ` ${label.slice(0, cols - 4)}… ─` : label ? `${'─'.repeat(Math.max(2, cols - label.length - 3))} ${label} ─` : rule;
  // More rows than the box may have: its end, under "─── ↑ N more ───".
  const over = draft.length - Math.max(3, Math.floor(rows / 2) - 5);
  if (over > 0) draft.splice(0, over);
  const box = [over > 0 ? `─── ↑ ${over} more `.padEnd(cols, '─') : top, ...draft, rule, `  ⏵⏵ auto mode on${jobs.length ? ` · ${jobs.length} shell${jobs.length === 1 ? '' : 's'}` : ''}`];
  if (state === 'picker' || state === 'ask' || state === 'rewind' || state === 'stats' || state === 'resume' || state === 'boxes' || state === 'tasks' || (state === 'long' && !held)) box.length = 0;
  const avail = rows - bottom.length - box.length;
  const body = [];
  for (const l of log) body.push(...wrap(l, cols));
  back = Math.max(0, Math.min(back, body.length - avail));
  const shown = body.slice(Math.max(0, body.length - avail - back), body.length - back);
  while (shown.length < avail) shown.unshift('');
  if (back) shown[shown.length - 1] = `  ↓ ${back} lines below`;
  const screen = [...shown, ...bottom, ...box].slice(0, rows);
  let s = `${ESC}[H`;
  screen.forEach((l, i) => { s += `${ESC}[${i + 1};1H${ESC}[2K${l.slice(0, cols)}`; });
  if (box.length) s += `${ESC}[${rows - 2};${draft[draft.length - 1].length + 1}H${ESC}[?25h`;
  else s += `${ESC}[?25l`;
  out.write(s);
}

function say(...lines) { log.push(...lines); }

function startWork(prompt) {
  say('', '❯ ' + prompt);
  if (/^long\b/.test(prompt)) {
    const open = () => { sel = 0; state = 'long'; long = { own: '', open: !input }; render(); };
    if (/later/.test(prompt)) { render(); setTimeout(open, LATER_MS); } else open();
    return;
  }
  if (/^jobs\b/.test(prompt)) {
    jobs = [['npm run watch', 'Rebuild on every change'], ['sleep 900', 'Wait for the order'], ['tail -f a.log', 'Follow the log']].map(([cmd, what]) => ({ cmd, what }));
    say('  ⎿  Started 3 commands'); render(); return;
  }
  if (/^boxes\b/.test(prompt)) { state = 'boxes'; sel = 0; boxes = { kind: prompt.slice(6), on: new Set(), own: '', from: 0 }; render(); return; }
  if (/\bask\b/i.test(prompt)) { state = 'ask'; sel = 0; out.write('\x07'); render(); return; }
  state = 'working';
  pending = prompt;
  workStart = Date.now();
  tick = setInterval(render, 1000);
  workTimer = setTimeout(finishWork, WORK_MS);
  render();
}
function finishWork() {
  clearInterval(tick); tick = null; workTimer = null;
  state = 'idle';
  say('', '● Done. I looked at ' + FILES.map((f) => '`' + f + '`').join(' and ') + '.',
    '  Full path: ' + require('path').resolve(FILES[0].replace(/:\d+$/, '')), '');
  out.write('\x07');
  render();
}
function interrupt() {
  if (workTimer) clearTimeout(workTimer);
  clearInterval(tick); tick = null; workTimer = null;
  state = 'idle';
  say('  ⎿  Interrupted · What should I do instead?');
  render();
}

function submit() {
  const menu = slashMenu();
  let text = input;
  if (menu && !COMMANDS.some(([n]) => '/' + n === text.trim())) text = '/' + menu[sel][0];
  input = '';
  sel = 0;
  const cmd = /^\/([\w:-]+)\s*(.*)$/.exec(text.trim());
  if (cmd) {
    say('', '❯ /' + cmd[1] + (cmd[2] ? ' ' + cmd[2] : ''));
    if (cmd[1] === 'exit') { bye(); return; }
    if (cmd[1] === 'model') { state = 'picker'; sel = model; render(); return; }
    if (cmd[1] === 'rewind') { state = 'rewind'; filter = ''; render(); return; }
    if (cmd[1] === 'stats') { log.splice(-2); state = 'stats'; render(); return; }
    if (cmd[1] === 'tasks') { log.splice(-2); state = 'tasks'; job = jobs.length === 1 ? 0 : -1; notice = ''; render(); return; }
    if (cmd[1] === 'effort') { label = cmd[2]; render(); return; }
    if (cmd[1] === 'help') say('  ⎿  Commands: ' + COMMANDS.map(([n]) => '/' + n).join(' '));
    else if (cmd[1] === 'clear') log.length = 0;
    else if (!COMMANDS.some(([n]) => n === cmd[1])) say('  ⎿  Unknown command: /' + cmd[1]);
    else say('  ⎿  Ran /' + cmd[1]);
    render();
    return;
  }
  if (!text.trim()) { render(); return; }
  startWork(text.trim());
}

function onBoxes(k) {
  const { kind, on } = boxes, own = PARTS.length, n = own + (kind === 'space' ? 1 : 2);
  const flip = (i) => { if (on.has(i)) on.delete(i); else on.add(i); };
  const typed = (t) => { boxes.own = t; if (t) on.add(own); else on.delete(own); };
  if (k === '\x1b[A') sel = kind === 'scroll' ? (sel + n - 1) % n : Math.max(0, sel - 1);
  else if (k === '\x1b[B') sel = kind === 'scroll' ? (sel + 1) % n : Math.min(n - 1, sel + 1);
  else if (k === '\r') {
    if (kind === 'space' || sel === own + 1) {
      say(`  ⎿  Building: ${[...on].sort().map((i) => PARTS[i] || boxes.own).join(', ') || 'nothing'}`);
      state = 'idle'; sel = 0;
    } else flip(sel);
  } else if (sel === own) {
    if (k === '\x15') typed(''); else if (k === '\x7f') typed(boxes.own.slice(0, -1)); else if (!k.startsWith('\x1b')) typed(boxes.own + k);
  } else if (k === ' ') flip(sel);
  else if (/^[1-5]$/.test(k) && kind !== 'space') { flip(+k - 1); if (kind === 'scroll') sel = +k - 1; }
  render();
}

function onLong(k) {
  const own = LONG.options.length;
  const done = (t) => { say(`  ⎿  Supplier: ${t}`); state = 'idle'; sel = 0; };
  if (k === '\x1b[A') sel = Math.max(0, sel - 1);
  else if (k === '\x1b[B') sel = Math.min(own, sel + 1);
  else if (k === '\r') { if (sel < own) done(LONG.options[sel].join(' ').trim()); else if (long.own) done(`"${long.own}"`); }
  else if (sel === own) { if (k === '\x15') long.own = ''; else if (k === '\x7f') long.own = long.own.slice(0, -1); else if (!k.startsWith('\x1b')) long.own += k; }
  else if (+k === own + 1) sel = own;
  else if (/^[1-4]$/.test(k)) done(LONG.options[k - 1].join(' ').trim());
  render();
}
function onTasks(k) {
  const end = () => { state = 'idle'; job = -1; sel = 0; };
  if (k === '\x1b') end();
  else if (k === '\x1b[D') job = -1;
  else if (k === 'x' && (job >= 0 || sel < jobs.length)) { jobs.splice(job >= 0 ? job : sel, 1); job = -1; if (!jobs.length) end(); }
  else if (job >= 0) { if (k === '\r' || k === ' ') end(); }
  else if (k === '\x1b[A') sel = Math.max(0, sel - 1);
  else if (k === '\x1b[B') sel = Math.min(jobs.length, sel + 1);
  else if (k === '\r' && sel < jobs.length) job = sel;
  render();
}

let selWas = 0; // the highlight when the keys now handled arrived
function onKey(k) {
  if (k === '\x1b' && state === 'resume') bye();
  if (k === '\x03') { if (state === 'working') { interrupt(); return; } input = ''; render(); return; }
  if (k === '\x1b') {
    if (state === 'tasks') return onTasks(k);
    if (state === 'working') return interrupt();
    if (state === 'picker' || state === 'ask' || state === 'rewind' || state === 'stats' || state === 'boxes' || (state === 'long' && long.open)) { state = 'idle'; say('  ⎿  Cancelled'); render(); return; }
    input = ''; render(); return;
  }
  if (state === 'picker' || state === 'ask') {
    const n = state === 'picker' ? MODELS.length : 2;
    if (k === '\x1b[A' || k === '\x1bOA') sel = (sel + n - 1) % n;
    else if (k === '\x1b[B' || k === '\x1bOB') sel = (sel + 1) % n;
    else if (/^[1-9]$/.test(k) && +k <= n) { sel = +k - 1; k = '\r'; }
    if (k === '\r') {
      if (state === 'picker') { model = sel; say('  ⎿  Set model to ' + MODELS[sel]); state = 'idle'; }
      else if (sel === 0) { state = 'idle'; startWork('(approved) rm -rf build'); return; }
      else { state = 'idle'; say('  ⎿  Declined'); }
    }
    render();
    return;
  }
  if (state === 'boxes') return onBoxes(k);
  if (state === 'tasks') return onTasks(k);
  if (state === 'long') {
    if (long.open) return onLong(k);
    // Not yet: this is for the box.
    if (k === '\x13') input = ''; else if (k === '\x7f') input = input.slice(0, -1); else if (k === '\r') { say('❯ ' + input); input = ''; } else if (!k.startsWith('\x1b')) input += k;
    if (!input) setTimeout(() => { if (state === 'long' && !input && !long.open) { long.open = true; sel = 0; render(); } }, 500);
    render(); return;
  }
  if (state === 'stats') return;
  if (state === 'rewind') { if (k === '\x7f') filter = filter.slice(0, -1); else if (k === '\r') say('  ⎿  REWOUND (filter: ' + filter + ')'); else if (!k.startsWith('\x1b')) filter += k; if (k === '\r') state = 'idle'; render(); return; }
  if (state === 'resume') {
    if (k === '\x1b[A') sel = Math.max(0, sel - 1);
    else if (k === '\x1b[B') sel = Math.min(past().length - 1, sel + 1);
    else if (k === '\r') { say(`❯ ${past()[selWas]}`, '', '● Welcome back.'); state = 'idle'; sel = 0; filter = ''; }
    else if (k === '\x7f') { filter = filter.slice(0, -1); sel = 0; }
    else if (!k.startsWith('\x1b')) { filter += k; sel = 0; }
    render(); return;
  }
  if (state === 'working') return; // typing while working is ignored, like a busy agent
  const menu = slashMenu();
  if (menu && (k === '\x1b[A' || k === '\x1bOA')) { sel = (sel + menu.length - 1) % menu.length; render(); return; }
  if (menu && (k === '\x1b[B' || k === '\x1bOB')) { sel = (sel + 1) % menu.length; render(); return; }
  if (menu && k === '\t') { input = '/' + menu[sel][0] + ' '; sel = 0; render(); return; }
  if (k === '\r') return submit();
  if (k === '\x7f' || k === '\b') { input = input.slice(0, -1); render(); return; }
  if (k.startsWith('\x1b')) return; // other keys
  input += k;
  sel = 0;
  render();
}

// Split a chunk of input into keys: escape sequences whole, the rest by char.
function keys(s) {
  const ks = [];
  for (let i = 0; i < s.length;) {
    const del = /^\x1b\[\d+~/.exec(s.slice(i, i + 6)); // eslint-disable-line no-control-regex
    if (del) { ks.push(del[0]); i += del[0].length; }
    else if (s[i] === '\x1b' && (s[i + 1] === '[' || s[i + 1] === 'O') && i + 2 < s.length) { ks.push(s.slice(i, i + 3)); i += 3; }
    else { const cp = String.fromCodePoint(s.codePointAt(i)); ks.push(cp); i += cp.length; }
  }
  return ks;
}

out.write(`${ESC}[?1049h${ESC}[?1000h${ESC}[?1006h${ESC}[?2004h${ESC}[2J`);
say(' ▐▛███▜▌   Fake Agent v1', '', '  Type a prompt, "/" for commands, "ask" for a question.', '');
render();
process.stdin.setRawMode(true);
process.stdin.setEncoding('utf8');
// Pasted text comes in brackets, so its line breaks don't send it.
const PASTE = [`${ESC}[200~`, `${ESC}[201~`];
let held = '';
const QUERY = process.env.FAKE_QUERY === '1';
// eslint-disable-next-line no-control-regex
const MOUSE = /\x1b\[<(\d+);\d+;\d+[Mm]/g;
const ask = () => { if (QUERY) out.write(`${ESC}[6n${ESC}[c`); };
process.stdin.on('data', (d) => {
  // eslint-disable-next-line no-control-regex
  const typed = QUERY ? d.replace(/\x1b\[[?>]?[\d;]*[Rc]/g, '') : d;
  const keyed = typed.replace(MOUSE, (_, b) => { if (b === '64') back += 4; else if (b === '65') back -= 3; return ''; })
    .replace(`${ESC}[1;5F`, () => { if (process.env.FAKE_NO_END !== '1') back = 0; return ''; });
  if (keyed !== typed) render();
  held += keyed;
  selWas = sel;
  for (;;) {
    const a = held.indexOf(PASTE[0]), b = held.indexOf(PASTE[1]);
    if (a === -1) {
      const ks = keys(held);
      if (state === 'boxes' && boxes.kind) ks.length = Math.min(1, ks.length);
      if (state === 'tasks' && ks.filter((k) => /^\x1b\[[AB]$/.test(k)).length > 7) notice = 'scroll wheel is sending arrow keys'; // eslint-disable-line no-control-regex
      for (const k of ks) onKey(k);
      held = ''; break;
    }
    if (b === -1) break; // the rest is still coming
    const [before, text] = [held.slice(0, a), held.slice(a + PASTE[0].length, b)];
    held = held.slice(b + PASTE[1].length);
    for (const k of keys(before)) onKey(k);
    if (state === 'boxes' && sel === PARTS.length) { boxes.own += text; boxes.on.add(sel); render(); }
    if (state === 'long' && long.open && sel === LONG.options.length) { long.own += text; render(); }
    if (state === 'idle') { input += text.replace(/\r\n?/g, '\n'); sel = 0; render(); }
  }
  if (typed) ask();
});
ask();
out.on('resize', () => { cols = out.columns; rows = out.rows; render(); });
function bye() { out.write(`${ESC}[?2004l${ESC}[?1000l${ESC}[?1006l${ESC}[?1049l${ESC}[?25h`); process.exit(0); }
process.on('SIGTERM', bye);
process.on('SIGHUP', bye);
