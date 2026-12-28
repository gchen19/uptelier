// Agent adapters, client side (#144): input box, menus and status read off
// real screens. The Gemini CLI 0.31 and Copilot CLI 0.0.421 fixtures are their
// actual output (60x24, captured with node-pty), replayed into a headless
// xterm up to each recorded step; Codex and the generic adapter use screens
// built from the upstream source's layout.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { Terminal } = require('@xterm/headless');
const AG = require('../public/agents.js');

const FX = path.join(__dirname, 'fixtures', 'agents');

async function replay(name, step, { cols = 60, rows = 24 } = {}) {
  const raw = fs.readFileSync(path.join(FX, `${name}.raw`));
  const marks = JSON.parse(fs.readFileSync(path.join(FX, `${name}.marks.json`), 'utf8'));
  const end = marks.find((m) => m.step === step).end;
  const term = new Terminal({ cols, rows, scrollback: 1000, allowProposedApi: true });
  await new Promise((ok) => term.write(raw.subarray(0, end), ok));
  return term;
}
async function screen(s, { cols = 60, rows = 12 } = {}) {
  const term = new Terminal({ cols, rows, scrollback: 100, allowProposedApi: true });
  await new Promise((ok) => term.write(s, ok));
  return term;
}
const read = (a, t) => AG.byId(a).readInput(t.buffer.active, t.rows);
const lines = (t) => AG.screenLines(t.buffer.active, t.rows);

// ---- Gemini CLI --------------------------------------------------------------
// steps: 0 idle, 2 "/he" typed, 5 "@pub" typed, 9 "hello world" typed

test('gemini: an idle box reads empty (grey placeholder, drawn cursor)', async () => {
  const t = await replay('gemini-0.31', 0);
  const r = read('gemini', t);
  assert.ok(r);
  assert.strictEqual(r.text, '');
  assert.strictEqual(r.menu, null);
  assert.strictEqual(AG.detect(t.buffer.active, t.rows).id, 'gemini');
});

test('gemini: "/he" shows its command menu below the box, selection by colour', async () => {
  const t = await replay('gemini-0.31', 2);
  const r = read('gemini', t);
  assert.strictEqual(r.text, '/he');
  assert.deepStrictEqual(r.menu.items.map((i) => i.label), ['/help', '/theme', '/shells']);
  assert.strictEqual(r.menu.selected, 0);
  assert.strictEqual(r.menu.items[0].name, 'help');
  assert.strictEqual(r.menu.items[0].desc, 'For help on gemini-cli');
});

test('gemini: "@pub" file menu stops at its scroll marker', async () => {
  const t = await replay('gemini-0.31', 5);
  const r = read('gemini', t);
  assert.strictEqual(r.text, '@pub');
  assert.ok(r.menu.items.length >= 5);
  assert.ok(r.menu.items.every((i) => i.label.startsWith('public/')), JSON.stringify(r.menu.items));
  assert.strictEqual(r.menu.selected, 0);
});

test('gemini: typed text reads back; no menu', async () => {
  const t = await replay('gemini-0.31', 9);
  const r = read('gemini', t);
  assert.strictEqual(r.text, 'hello world');
  assert.strictEqual(r.menu, null);
});

test('gemini: the Claude reader does not claim its screen', async () => {
  const t = await replay('gemini-0.31', 9);
  assert.strictEqual(AG.byId('claude').readInput(t.buffer.active, t.rows), null);
  assert.strictEqual(AG.byId('copilot').readInput(t.buffer.active, t.rows, false), null);
  assert.strictEqual(AG.detect(t.buffer.active, t.rows).id, 'gemini');
});

test('gemini: working line, mode, and the "●" choice prompt', () => {
  const g = AG.byId('gemini');
  assert.strictEqual(g.findWorking(['', '⠋ Thinking about it... (esc to cancel, 5s)', '▀▀▀▀']), '⠋ Thinking about it... (esc to cancel, 5s)');
  assert.strictEqual(g.findWorking(['nothing here']), '');
  assert.strictEqual(g.findMode(['accepting edits (shift + tab to toggle)']), 'accepting edits');
  assert.strictEqual(g.findMode(['YOLO mode (ctrl + y to toggle)']), 'YOLO mode');
  const p = g.findPrompt([
    '╭──────────────────────────╮', '│ Do you trust the files in this folder? │', '│                          │',
    '│ ● 1. Trust folder (work) │', '│   2. Trust parent folder │', '│   3. Don\'t trust         │', '╰──────────────────────────╯',
  ]);
  assert.strictEqual(p.question, 'Do you trust the files in this folder?');
  assert.deepStrictEqual(p.options.map((o) => [o.n, o.selected]), [[1, true], [2, false], [3, false]]);
});

// ---- Copilot CLI -------------------------------------------------------------
// steps: 2 idle (after trusting the folder), 4 "/he", 7 "@pub", 11 "hello world"

test('copilot: an idle box reads empty, and is told apart from Claude', async () => {
  const t = await replay('copilot-0.0.421', 2);
  const r = read('copilot', t);
  assert.strictEqual(r.text, '', 'the two-row grey placeholder is not text');
  assert.strictEqual(AG.detect(t.buffer.active, t.rows).id, 'copilot');
  // Claude's reader would take the placeholder as a draft: why Copilot goes first.
  const c = AG.byId('claude').readInput(t.buffer.active, t.rows);
  assert.ok(c && c.text.trim().startsWith('Type @'));
});

test('copilot: "/he" -- inline completion is not text; menu below, selection by colour', async () => {
  const t = await replay('copilot-0.0.421', 4);
  const r = read('copilot', t);
  assert.strictEqual(r.text, '/he', 'the grey "lp" completion after the caret is dropped');
  assert.strictEqual(r.menu.items[0].label, '/help');
  assert.strictEqual(r.menu.selected, 0);
  assert.strictEqual(r.menu.items[1].name, 'theme', 'the name without its argument hints');
  // The menu covers the footer: a sticky or server-hinted pick keeps Copilot.
  assert.strictEqual(AG.detect(t.buffer.active, t.rows, { sticky: 'copilot' }).id, 'copilot');
  assert.strictEqual(AG.detect(t.buffer.active, t.rows, { hint: 'copilot' }).id, 'copilot');
});

test('copilot: "@pub" menu rows behind a scrollbar glyph', async () => {
  const t = await replay('copilot-0.0.421', 7);
  const r = read('copilot', t);
  assert.strictEqual(r.text, '@pub');
  assert.strictEqual(r.menu.items[0].label, '@public/');
  assert.strictEqual(r.menu.selected, 0);
  assert.ok(r.menu.items.every((i) => i.label.startsWith('@public/')));
});

test('copilot: typed text reads back', async () => {
  const t = await replay('copilot-0.0.421', 11);
  const r = read('copilot', t);
  assert.strictEqual(r.text, 'hello world');
  assert.strictEqual(r.menu, null);
});

test('copilot: working line ignores the menu hint "Esc to cancel"', () => {
  const c = AG.byId('copilot');
  assert.strictEqual(c.findWorking(['◉ Thinking (Esc to cancel)', '────', '❯  Type @']), '◉ Thinking (Esc to cancel)');
  assert.strictEqual(c.findWorking(['│ ↑↓ to navigate · Enter to select · Esc to cancel │']), '');
  const p = c.findPrompt(['│ Do you trust the files in this folder? │', '│ ❯ 1. Yes │', '│   2. Yes, and remember this folder │', '│   3. No (Esc) │']);
  assert.deepStrictEqual(p.options.map((o) => o.label), ['Yes', 'Yes, and remember this folder', 'No (Esc)']);
});

// ---- Codex (layout from codex-rs; not a live capture) -------------------------

const TINT = '\x1b[48;2;40;40;48m';
const codexScreen = (input, dimPlaceholder) => [
  '• Ran npm test',
  '',
  `${TINT}${' '.repeat(60)}\x1b[0m`,
  `${TINT}\x1b[1m›\x1b[22m ${dimPlaceholder ? '\x1b[2mAsk Codex to do anything\x1b[22m' : input}${' '.repeat(dimPlaceholder ? 34 : 58 - input.length)}\x1b[0m`,
  `${TINT}${' '.repeat(60)}\x1b[0m`,
  '',
  '  ? for shortcuts                          100% context left',
].join('\r\n');

test('codex: the tinted composer block, dim placeholder, typed text', async () => {
  let t = await screen(codexScreen('', true) + '\x1b[4;3H');
  let r = read('codex', t);
  assert.ok(r);
  assert.strictEqual(r.text, '');
  assert.strictEqual(AG.detect(t.buffer.active, t.rows).id, 'codex');
  t = await screen(codexScreen('fix the failing test', false) + '\x1b[4;23H');
  r = read('codex', t);
  assert.strictEqual(r.text, 'fix the failing test');
  assert.strictEqual(AG.byId('codex').findWorking(['• Working (12s • esc to interrupt)']), '• Working (12s • esc to interrupt)');
});

test('codex: slash popup above the composer, selected row marked "›"', async () => {
  const s = [
    '› /model     choose what model and reasoning effort to use',
    '  /review    review my current changes and find issues',
    '',
  ].join('\r\n');
  // The popup sits directly on the composer (no blank line between).
  const t = await screen(s.replace(/\r\n$/, '\r\n') + codexScreen('/', false).split('\r\n').slice(2).join('\r\n') + '\x1b[2;4H');
  const r = read('codex', t);
  assert.strictEqual(r.text, '/');
  assert.deepStrictEqual(r.menu.items.map((i) => [i.label, i.name]), [['/model', 'model'], ['/review', 'review']]);
  assert.strictEqual(r.menu.selected, 0);
});

// ---- generic -----------------------------------------------------------------

test('generic: any boxed input line with a prompt glyph, glyph-marked menu', async () => {
  const t = await screen([
    'Welcome to SomeAgent',
    '┌────────────────────────────────┐',
    '│ › deploy the thing             │',
    '└────────────────────────────────┘',
    '  › /deploy    Deploy the app',
    '    /destroy   Tear it down',
  ].join('\r\n') + '\x1b[3;19H');
  const r = read('generic', t);
  assert.strictEqual(r.text, 'deploy the thing');
  assert.deepStrictEqual(r.menu.items.map((i) => i.label), ['/deploy', '/destroy']);
  assert.strictEqual(r.menu.selected, 0);
  assert.strictEqual(AG.detect(t.buffer.active, t.rows).id, 'generic');
});

test('generic: a shell prompt (starship "❯") is not an agent box', async () => {
  const t = await screen('~/dev on main\r\n❯ ls -la\r\nfoo  bar\r\n~/dev on main\r\n❯ ');
  assert.strictEqual(AG.detect(t.buffer.active, t.rows), null);
});

test('generic: a long line the app wrapped inside its box reads as one line', async () => {
  const t = await screen([
    '╭──────────────────────╮',
    '│ > one two three four │',
    '│   five six           │',
    '╰──────────────────────╯',
  ].join('\r\n') + '\x1b[3;13H', { cols: 30 });
  assert.strictEqual(read('generic', t).text, 'one two three four five six');
});

test('Claude keeps its own reader', async () => {
  const t = await screen([
    'some output',
    '─'.repeat(40),
    '❯ write tests',
    '─'.repeat(40),
    '  ⏵⏵ auto mode on (shift+tab to cycle)',
  ].join('\r\n'), { cols: 40 });
  const r = AG.byId('claude').readInput(t.buffer.active, t.rows);
  assert.strictEqual(r.text, 'write tests');
  assert.strictEqual(AG.detect(t.buffer.active, t.rows).id, 'claude');
  assert.strictEqual(AG.byId('claude').findMode(lines(t)), '⏵⏵ auto mode on');
});

test('gemini: an @ menu with the footer right under it (phone width) still parses', async () => {
  const { Terminal } = require('@xterm/headless');
  const A = require('../public/agents.js');
  const t = new Terminal({ cols: 38, rows: 12, allowProposedApi: true });
  const acc = '\x1b[38;2;203;166;247m', grey = '\x1b[38;2;108;112;134m', R = '\x1b[0m';
  const rows = [
    '▀'.repeat(37),
    ` ${acc}> @e2e/fix${R}`,
    '▄'.repeat(37),
    ` ${acc}e2e/fixtures/${R}`,
    ` ${grey}e2e/fixtures/board.kicad_pcb${R}`,
    ` ${grey}e2e/fixtures/part.stl${R}`,
    ' .../hearthbay',
    ` -agents      no         ${acc}/model${R} Auto`,
  ];
  await new Promise((r) => t.write(rows.join('\r\n'), r));
  const r = A.byId('gemini').readInput(t.buffer.active, t.rows);
  assert.strictEqual(r.text, '@e2e/fix', 'highlighted @path is typed text, not a placeholder');
  assert.ok(r.menu, 'menu found');
  assert.deepStrictEqual(r.menu.items.map((i) => i.label), ['e2e/fixtures/', 'e2e/fixtures/board.kicad_pcb', 'e2e/fixtures/part.stl']);
});

test('copilot: its footer, wrapped at phone width, is not a menu', async () => {
  const { Terminal } = require('@xterm/headless');
  const A = require('../public/agents.js');
  const t = new Terminal({ cols: 38, rows: 8, allowProposedApi: true });
  const grey = '\x1b[37m', cyan = '\x1b[36m', R = '\x1b[0m';
  const rule = '─'.repeat(37);
  const rows = [rule, '❯ @e2e/fix', rule, ` ${cyan}shift+tab switch${R} ${grey}· ctrl+s run${R}`, ` ${grey}mode               command${R}`, ` ${grey}Remaining reqs.: 0%${R}`];
  await new Promise((r) => t.write(rows.join('\r\n'), r));
  const r = A.byId('copilot').readInput(t.buffer.active, t.rows);
  assert.strictEqual(r.text, '@e2e/fix');
  assert.strictEqual(r.menu, null);
});

// ---- the versions of late 2026, on a phone-sized screen ----------------------
// Their own output, 43x30, each step after one more input. No account was
// signed in, so no conversation: idle, typing, menus and pickers.

const NOW = {
  'codex-0.180': ['codex', [
    [0, ''], [1, ''], [2, '/mo', '/model'], [3, 'hello there'], [4, '/permissions', '/permissions'],
    [5, null, 'Update Model Permissions', 'Ask for approval'],
  ]],
  'copilot-1.0.129': ['copilot', [
    [0, null, 'Do you trust the files in this folder?', 'Yes'], [1, ''], [2, '/he', '/help'], [3, 'hello there'], [4, '/model', '/model'],
  ]],
  'copilot-1.0.129-theme': ['copilot', [[3, null, 'Select a Color Mode', 'GitHub ✓'], [4, null, 'Select a Color Mode', 'Dim']]],
  'gemini-0.74': ['gemini', [[0, ''], [1, '/he', '/help'], [2, 'hello there'], [3, '/theme', '/theme'], [4, null, 'Select Theme', null]]],
  'gemini-0.74-alt': ['gemini', [[0, ''], [1, '/he', '/help'], [2, 'hello there'], [3, '/theme', '/theme'], [4, null, 'Select Theme', null]]],
  'opencode-2.6': ['opencode', [[0, ''], [1, '/he', '/help'], [2, 'hello there'], [3, '/models', '/models'], [4, null], [5, '']]],
  'opencode-1.19': ['opencode', [[0, ''], [1, '/he', '/help'], [2, 'hello there'], [3, '/models', '/models'], [4, null]]],
  'qwen-0.31': ['qwen', [[0, ''], [1, '/he', '/help'], [2, 'hello there'], [3, '/theme', '/theme'], [4, null, 'Select Theme', 'Auto Auto']]],
  'crush-1.1': ['crush', [[1, ''], [2, 'hello there'], [3, null], [4, '']]],
};
for (const [name, [id, steps]] of Object.entries(NOW)) {
  test(`${name}: its box, its menus and its questions`, async () => {
    for (const [step, text, first, current] of steps) {
      const t = await replay(name, step, { cols: 43, rows: 30 });
      const buf = t.buffer.active;
      const at = `step ${step}`;
      const known = AG.byId(id).readInput(buf, 30);
      if (text === null) {
        assert.strictEqual(known, null, `${at}: no box while something is open`);
        const p = AG.byId(id).findPrompt(lines(t));
        assert.strictEqual(p ? p.question : undefined, first, at);
        if (current) assert.strictEqual(p.options.find((o) => o.selected).label, current, at);
        continue;
      }
      assert.strictEqual(AG.detect(buf, 30).id, id, `${at}: recognised by its screen alone`);
      assert.strictEqual(known.text, text, at);
      assert.strictEqual(known.menu ? known.menu.items[known.menu.selected].label : undefined, first, `${at}: the menu`);
      if (known.menu) assert.ok(known.menu.items.every((i) => /^[/a-z]/.test(i.label)), `${at}: ${known.menu.items.map((i) => i.label)}`);
    }
  });
}

test('an agent known to run here: its box is found around the cursor, whatever its edges; nobody else\'s is', async () => {
  const s = `hello\r\n ▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔\r\n > fix the hole\r\n ▁▁▁▁▁▁▁▁▁▁▁▁▁▁▁▁▁▁▁▁\r\n model x\x1b[3;16H`;
  const t = await screen(s);
  assert.strictEqual(read('gemini', t).text, 'fix the hole');
  assert.strictEqual(AG.byId('gemini').readInput(t.buffer.active, t.rows, false), null);
  // A shell under a table is no agent.
  const sh = await screen('name\r\n━━━━━━━━━━━━━━━━━━━━\r\n> ls\r\n━━━━━━━━━━━━━━━━━━━━\r\n$ ');
  const d = AG.detect(sh.buffer.active, sh.rows);
  assert.ok(!d || d.id === 'claude' || d.id === 'generic', d && d.id);
});

test('qwen: on a phone the rule that names the mode has a single dash left in front, and the box is still found', async () => {
  const rule = '─'.repeat(37);
  const t = await screen(`  from Qwen Code using ! (e.g. !ls).\r\n  ${rule}\r\n  > fix it\r\n  ─ Auto mode (shift + tab to cycle) ──\r\n  ➜ robot · x\x1b[3;11H`, { cols: 41 });
  assert.strictEqual(AG.byId('qwen').readInput(t.buffer.active, t.rows).text, 'fix it');
});

// ---- what OpenCode asks (2.6.7, against a stand-in for the model) --------------
test('opencode: permission, by keys that never turn into "always"', async () => {
  const oc = AG.byId('opencode');
  const at = async (step) => oc.findPrompt(lines(await replay('opencode-2.6-asks', step, { cols: 43, rows: 30 })));
  const keys = (p) => p.options.map((o) => [o.label, o.keys, o.seq]);

  const p = await at(1);
  assert.strictEqual(p.question, 'Permission required: $ echo from-the-shell; exit 3');
  assert.deepStrictEqual(keys(p), [['Allow once', '\r', 'Enter'], ['Always allow', '\x1b[C\r', 'Right Enter'], ['Reject', '\x1b', 'Escape']]);
  // Somebody moved to "Always allow" on the computer: a plain Enter is that now.
  const moved = await at(2);
  assert.match(moved.question, /This will always allow the following patterns/);
  assert.deepStrictEqual(keys(moved), [['Allow once', '\x1b[D\r', 'Left Enter'], ['Always allow', '\r', 'Enter'], ['Reject', '\x1b', 'Escape']]);
  assert.strictEqual(await at(3), null, 'refused: nothing is asked');
});

test('opencode: a question, an answer of one\'s own, tick boxes and the last page', async () => {
  const oc = AG.byId('opencode');
  const at = async (step) => oc.findPrompt(lines(await replay('opencode-2.6-asks', step, { cols: 43, rows: 30 })));

  const q = await at(4);
  assert.strictEqual(q.question, 'Tea or coffee?');
  assert.deepStrictEqual(q.options.map((o) => [o.n, o.label, o.desc, !!o.custom]),
    [[1, 'Tea', 'Hot leaves', false], [2, 'Coffee', 'Hot beans', false], [3, 'Type your own answer', '', true]]);
  assert.ok(!q.multi && !q.options.some((o) => o.selected));
  assert.deepStrictEqual((await at(5)).options[2], { n: 3, label: 'Type your own answer', desc: '', selected: true, custom: true });
  assert.strictEqual((await at(6)).options[2].label, 'green tea');
  assert.strictEqual(await at(7), null, 'answered: what stays on the screen is no question');

  const first = await at(8);
  assert.deepStrictEqual([first.question, !!first.multi], ['Tea or coffee?', false]);
  const ticks = await at(9);
  assert.deepStrictEqual([ticks.question, ticks.multi, ticks.send, ticks.done.label], ['Which parts?', true, '\t', 'Next']);
  assert.deepStrictEqual(ticks.options.map((o) => [o.label, o.checked, o.desc]), [['Bracket', false, 'one'], ['Plate', false, 'two']]);
  assert.deepStrictEqual((await at(10)).options.map((o) => o.checked), [false, true]);
  const last = await at(11);
  assert.strictEqual(last.question, 'Submit these answers? Drink: Tea Parts: Plate');
  assert.deepStrictEqual(last.options.map((o) => [o.label, o.keys]), [['Submit', '\r']]);
  assert.strictEqual(await at(12), null);
  const working = lines(await replay('opencode-2.6-asks', 13, { cols: 43, rows: 30 }));
  assert.strictEqual(oc.findWorking(working), 'Working…');
});

test('agy: its footer names it and its mode; an elsewhere-drawn box is found around the cursor', async () => {
  const foot = '                auto · Gemini Helium · high';
  const rule = '─'.repeat(43);
  const t = await screen(`hi\r\n${rule}\r\n> fix it\r\n${rule}\r\n${foot}\x1b[3;9H`, { cols: 43 });
  assert.strictEqual(AG.detect(t.buffer.active, t.rows).id, 'agy');
  assert.strictEqual(read('agy', t).text, 'fix it');
  assert.strictEqual(AG.byId('agy').findMode(lines(t)), 'auto');
  assert.strictEqual(AG.byId('agy').findMode(['  Gemini Helium · high']), '');
  const p = AG.byId('agy').findPrompt(['Create file', '', 'Allow creation of this file?', '> 1. Yes, allow creation', '  2. No, deny creation']);
  assert.deepStrictEqual(p.options.map((o) => o.label), ['Yes, allow creation', 'No, deny creation']);
});

// ---- the first start of agy (1.6.4) --------------------------------------------
test('agy: signing in, by arrows and Enter, with a link to open and a code to paste', () => {
  const agy = AG.byId('agy');
  const login = agy.findPrompt([' Select login method:', ' > 1. Continue with Google', '   2. Use enterprise SSO', '', '   ↑/↓ Navigate · enter Select']);
  assert.deepStrictEqual([login.question, login.enter, login.options.map((o) => [o.label, o.selected])],
    ['Select login method:', true, [['Continue with Google', true], ['Use enterprise SSO', false]]]);
  const google = agy.findPrompt(['https://accounts.google.com/o/oauth2/auth?a', 'ccess_type=x', '', ' → Click here to authenticate', '  (1–26 of 33 lines)', '  shift+up/down Navigate']);
  assert.ok(google.text && new RegExp(google.options[0].link).test('https://accounts.google.com/o/oauth2/auth?x=1'));
  assert.ok(!new RegExp(google.options[0].link).test('https://accounts.google.com.evil.example/'));
});

test('agy: the terms are shown whole, chosen by nobody but the user', () => {
  const agy = AG.byId('agy');
  const pages = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'agents', 'agy-1.6-terms.json'), 'utf8'));
  const labels = (p) => p.options.map((o) => o.label);

  const p = agy.findPrompt(pages.terms);
  assert.match(p.note, /^AI coding agents are known .* taken by the agent\.$/);
  assert.deepStrictEqual(p.options.filter((o) => o.href).map((o) => o.href), ['https://antigravity.google/terms', 'https://policies.google.com/privacy']);
  const box = p.options.find((o) => o.checked !== undefined);
  assert.match(box.label, /^Yes, I agree to help improve .* opt out later whenever I want via my settings\.$/);
  assert.strictEqual(box.checked, false);
  assert.deepStrictEqual(labels(p).slice(-2), ['Done', 'Previous']);

  // Too small for the page: the sentence is cut off, so there is no box to tick,
  // and no "Done" before the end of it was there.
  const small = agy.findPrompt(pages.small);
  assert.deepStrictEqual(labels(small), ['Read on', 'Previous']);
  assert.strictEqual(small.options[0].keys, '\x1b[1;2B'.repeat(12));
  assert.deepStrictEqual(labels(agy.findPrompt(pages.smallEnd)), ['Terms of Service', 'Privacy Policy', 'Show the start of the page', 'Done', 'Previous']);

  // Which key leads to a button depends on where the marker is.
  const at = (row) => Object.fromEntries(agy.findPrompt(pages.terms.map((l) => (/\[Previous\]/.test(l) ? row : l.replace('> [ ]', '  [ ]')))).options.filter((o) => o.to).map((o) => [o.label.slice(0, 4), [o.to, o.selected]]));
  assert.deepStrictEqual(at('  >  Previous       [Done]'), { 'Yes,': ['\x1b[A', false], Done: ['\x1b[C', false], Prev: ['\x1b[B', true] });
  assert.deepStrictEqual(at('    [Previous]    >  Done '), { 'Yes,': ['\x1b[A', false], Done: ['\x1b[B', true], Prev: ['\x1b[D', false] });
});

test('agy: a first page is no question to answer from the list', () => {
  const ST = require('./window-status');
  const lines = [' Select login method:', ' > 1. Continue with Google', '   2. Use enterprise SSO', '', '   ↑/↓ Navigate · enter Select'];
  const seen = ST.derive(null, { agent: 'agy', lines, running: false, viewed: false, hook: null, now: 1e6 });
  assert.deepStrictEqual([seen.status, seen.ask.nav], ['asking', true]);
});
