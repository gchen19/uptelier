// Claude Code 2.1.358 as a phone shows it, 41 columns wide: its box under the
// name of a session, questions longer than the screen, questions that wait for
// a draft, and its list of background tasks. fixtures/claude-screens are its
// own screens.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const C = require('../public/claude-chat.js');
const V = require('../public/chat-view.js');
const T = require('../public/task-list.js');
const TUI = require('../public/tui-detect.js');
const W = require('./window-status.js');

const load = (name) => fs.readFileSync(path.join(__dirname, 'fixtures', 'claude-screens', `${name}.txt`), 'utf8').replace(/\n$/, '').split('\n');
// Enough of an xterm buffer for readClaudeInput.
function buffer(lines, cols = 41) {
  const cell = () => ({ c: '', getChars() { return this.c; }, isDim: () => false, isInverse: () => false });
  return {
    baseY: 0, cursorX: 2, cursorY: lines.findIndex((l) => l.startsWith('❯')), length: lines.length,
    getNullCell: cell,
    getLine(y) {
      const l = lines[y];
      if (l === undefined) return undefined;
      return { length: cols, isWrapped: false, translateToString: () => l.trimEnd(), getCell: (x, into) => { const k = into || cell(); k.c = l[x] || ''; return k; } };
    },
  };
}
const LONG = {
  question: 'The review found one design question that needs your call before I continue. The exception leaves out capacitors whose drawn wire already leads to a chip, because listing them put needless warnings on most of the dual-supply op-amp sheets that were sampled. Should I keep the exception as it is and close #417 once the pull request is merged?',
  multi: false,
  options: [
    { label: 'Yes, keep the exception and close #417 once merged (Recommended)', desc: 'Keeps the sheets readable.' },
    { label: 'Keep the exception, but leave #417 open for a later review', desc: 'The pull request goes in now.' },
    { label: 'Drop the exception', desc: 'Every capacitor is listed.' },
    { label: 'Make it a setting', desc: 'Off by default.' },
  ],
};

for (const name of ['box-named', 'box-named-emoji', 'box-named-cjk']) {
  test(`${name}: Claude's box under a name that takes the whole of its upper edge`, () => {
    const r = V.readClaudeInput(buffer(load(name)), load(name).length);
    assert.ok(r);
    assert.equal(r.text, '');
    assert.equal(r.top, 1);
    assert.equal(r.bottom, 3);
  });
}

test('the end of a long draft under a name', () => {
  const lines = load('box-named-cut');
  const r = V.readClaudeInput(buffer(lines), lines.length);
  assert.ok(r);
  assert.equal(r.cut, true);
  assert.equal(r.hidden, 6);
  assert.match(r.text, /seven eight nine ten$/);
});

test('a line of a reply that ends in a dash is no box', () => {
  const lines = ['  a long line of the reply, with a dash ─', '  and the next one', '─'.repeat(41), '  ⏸ manual mode on'];
  assert.equal(V.readClaudeInput(buffer(lines), lines.length), null);
});

test('the box under a name counts for an agent', () => {
  const lines = load('box-named');
  const r = TUI.classify({ lines, cursorRow: 2, cursorCol: 2 });
  assert.equal(r.kind, 'agent');
});

test('a question with one option in view', () => {
  const m = C.parseMenu(load('ask-long-1'));
  assert.equal(m.question, '…Should I keep the exception as it is and close #417 once the pull request is merged?');
  assert.deepEqual(m.options.map((o) => [o.n, o.selected]), [[1, true]]);
  assert.equal(m.above, false);
  assert.equal(m.below, true);
  const two = C.parseMenu(load('ask-long-2'));
  assert.deepEqual([two.options[0].n, two.above, two.below], [2, true, true]);
  // On the way down it stays one question, and what was seen stays.
  assert.ok(C.sameMenu(m, two));
  const all = C.mergeMenu(C.mergeMenu(null, m), two);
  assert.deepEqual(all.options.map((o) => o.n), [1, 2]);
  assert.equal(all.more, true);
});

test('the whole question and all options, from the transcript', () => {
  for (const name of ['ask-long-1', 'ask-long-2', 'ask-held', 'ask-long-answered', 'ask-long-own']) {
    const list = C.fullMenu(C.mergeMenu(null, C.parseMenu(load(name))), [{ ...LONG, question: 'Another one?' }, LONG]);
    assert.equal(list.question, LONG.question, name);
    assert.deepEqual(list.options.slice(0, 4).map((o) => o.label), LONG.options.map((o) => o.label), name);
    assert.deepEqual([list.options.length, list.options[4].custom, list.more], [5, true, false], name);
  }
  assert.equal(C.fullMenu(C.mergeMenu(null, C.parseMenu(load('ask-long-2'))), [LONG]).options[1].selected, true);
});

test('another question is not taken for the one in the transcript', () => {
  const list = C.mergeMenu(null, C.parseMenu(load('ask-long-1')));
  assert.equal(C.fullMenu(list, []), list);
  assert.equal(C.fullMenu(list, [{ ...LONG, multi: true }]), list);
  assert.equal(C.fullMenu(list, [{ ...LONG, options: LONG.options.slice(1) }]), list);
  const perm = C.mergeMenu(null, C.parseMenu(load('permission-named')));
  assert.equal(C.fullMenu(perm, [LONG]), perm);
});

test('tick boxes longer than the screen', () => {
  const m = C.parseMenu(load('ask-long-ticks'));
  assert.equal(m.multi, true);
  assert.deepEqual(m.options.map((o) => [o.n, o.checked]), [[2, true]]);
  assert.deepEqual([m.above, m.below, m.done.label], [true, true, 'Submit']);
});

test('the row for an answer of one\'s own, with something typed on it', () => {
  const m = C.parseMenu(load('ask-long-own'));
  assert.deepEqual(m.options.map((o) => [o.n, o.label, o.custom]), [[5, 'own', true]]);
  const older = load('ask-long-own').filter((l) => !/↑ \d more/.test(l));
  older.splice(-2, 0, '  +4 more options');
  assert.deepEqual([C.parseMenu(older).options[0].n, C.parseMenu(older).above], [5, true]);
});

test('a question that waits for the text in the box', () => {
  for (const name of ['ask-held', 'ask-held-moment', 'permission-held']) {
    assert.equal(C.isHeld(load(name)), true, name);
    const m = C.parseMenu(load(name));
    assert.equal(m.held, true, name);
    assert.equal(m.options.some((o) => o.selected), false, name);
  }
  assert.deepEqual(C.parseMenu(load('permission-held')).options.map((o) => o.label.slice(0, 5)), ['Yes', 'Yes, ', 'Yes, ', 'No']);
  assert.equal(C.isHeld(load('ask-long-1')), false);
  // Without numbers, there is nothing to pick yet.
  const odd = load('permission-held').map((l) => l.replace(/^ {3}\d\. /, '   '));
  assert.equal(C.parseMenu(odd).gate, true);
  // Claude saying it is no such question.
  assert.equal(C.isHeld(['  Send or clear your message to answer', '', '  and so on']), false);
});

test('... under the name of the session, and on a narrower phone', () => {
  assert.equal(C.isHeld(load('ask-held-named')), true);
  assert.equal(C.parseMenu(load('ask-held-named')).options.length, 4);
  for (const cut of ['  Send or clear your message to answe…', '  Send or clear your message to…']) {
    const lines = load('ask-held').map((l) => (/Send or clear/.test(l) ? cut : l));
    assert.equal(C.isHeld(lines), true, cut);
  }
});

test('a reply that says the same words is no question', () => {
  for (const words of ['You can answer in a moment', 'Send or clear your message to answer']) {
    const lines = ['● It waits for you.', '', `  ${words}`, '', '✻ Baked for 2s', '', '─'.repeat(41), '❯ ', '─'.repeat(41), '  ⏸ manual mode on'];
    assert.equal(C.isHeld(lines), false, words);
    assert.equal(C.parseMenu(lines), null, words);
  }
});

test('... with a command for the shell in the box', () => {
  assert.equal(C.isHeld(load('ask-held-named').map((l) => l.replace('❯ desk text', '! ls -la'))), true);
});

test('what the screen shows otherwise than the transcript is still one question', () => {
  const lines = ['  │ How should the log be kept?', '  ❯ 1. Write it to a file and show', '       the end', '       Runs `npm run build |', '       | tail -5`\ufffdon every push', '    2. Not at all', '    3. Type something else', '', '  enter to select · esc to cancel'];
  const m = C.parseMenu(lines);
  const list = C.fullMenu(C.mergeMenu(null, m), [{ question: 'How should the log be kept?', options: [{ label: 'Write it to a file and show the end', desc: 'Runs `npm run build | | tail -5`\non every push' }, { label: 'Not at all' }] }]);
  assert.match(list.options[0].desc, /\n/);
  assert.ok(C.sameMenu(list, m));
});

test('two questions of which one ends like the other', () => {
  const opts = ['  ❯ 1. Yes', '    2. No', '', '  enter to select · esc to cancel'];
  const long = ['─'.repeat(41), '  │ The log file is 2 GB. Should I', '  │ remove it now?', ...opts], short = ['─'.repeat(41), '  │ Should I remove it now?', ...opts];
  const [a, b] = [C.parseMenu(long), C.parseMenu(short)];
  assert.equal(C.sameMenu(a, b), false);
  const O = [{ label: 'Yes' }, { label: 'No' }], asks = [{ question: a.question, options: O }, { question: b.question, options: O }];
  assert.equal(C.fullMenu(C.mergeMenu(C.mergeMenu(null, a), b), asks).question, 'Should I remove it now?');
  const t = new W.StatusTracker();
  t.update('a:0', { agent: 'claude', lines: load('box-named'), now: 1000 });
  assert.equal(t.update('a:0', { agent: 'claude', lines: short, now: 2000 }).entered, 'asking');
  assert.equal(t.update('a:0', { agent: 'claude', lines: long, now: 3000 }).entered, 'asking');
});

test('a list inside the question is not its options', () => {
  assert.deepEqual(C.parseMenu(load('ask-list-3')).options.map((o) => o.label), ['Copy it', 'Drop it', 'Ask me later']);
  const m = C.parseMenu(load('ask-list-4'));
  assert.deepEqual(m.options.map((o) => [o.n, !!o.custom]), [[3, false], [4, false], [5, true]]);
  assert.match(m.question, /1\. Keep the old table .*next release\?$/);
});

test('an answer that is longer than the screen', () => {
  const p = C.parseMenu(load('permission-no-long'));
  assert.deepEqual([p.options.map((o) => o.n), p.options[1].selected, p.above], [[3, 4], true, true]);
  assert.match(p.options[1].label, /^No, Do not delete/);
  const seen = C.mergeMenu(null, C.parseMenu(load('ask-held-named')));
  const lines = load('ask-own-long');
  assert.equal(C.parseMenu(lines), null);
  const m = C.typedRest(lines, seen);
  assert.deepEqual([m.options.length, m.options[0].n, m.options[0].selected, m.options[0].custom], [1, 4, true, true]);
  assert.match(m.options[0].label, /ask me first\.$/);
  assert.ok(C.sameMenu(seen, m));
  assert.equal(C.mergeMenu(seen, m).question, seen.question);
  // Nothing of the kind.
  assert.equal(C.typedRest(lines, null), null);
  assert.equal(C.typedRest(load('box-named'), seen), null);
  assert.equal(C.typedRest(load('tasks-shell'), seen), null);
});

test('ticks that were never in view are not known, but on a new question', () => {
  const lines = load('ask-long-ticks');
  const asks = [{ ...LONG, multi: true, question: 'Which of these should go into the next revision of the dual-supply board? Pick everything that is worth the respin, the rest is left for later.' }];
  const m = C.fullMenu(C.mergeMenu(null, C.parseMenu(lines)), asks);
  assert.deepEqual(m.options.map((o) => o.checked), [undefined, true, undefined, undefined, undefined]);
  assert.equal(m.more, true);
  const top = lines.filter((l) => !/↑ 1 more/.test(l)).map((l) => l.replace('2. [✔]', '1. [ ]').replace('↓ 3', '↓ 4'));
  const [o1, o2, ...rest] = LONG.options;
  const fresh = C.fullMenu(C.mergeMenu(null, C.parseMenu(top), true), [{ ...asks[0], options: [o2, o1, ...rest] }]);
  assert.deepEqual([fresh.options.map((o) => o.checked), fresh.more], [[false, false, false, false, false], false]);
  // Something is ticked: so may others be.
  const again = C.fullMenu(C.mergeMenu(null, C.parseMenu(top.map((l) => l.replace('1. [ ]', '1. [✔]'))), true), [{ ...asks[0], options: [o2, o1, ...rest] }]);
  assert.deepEqual([again.options.map((o) => o.checked), again.more], [[true, undefined, undefined, undefined, undefined], true]);
});

test('an option with a long description keeps all of it', () => {
  const lines = ['  │ Which?', '    1. Short', '  ❯ 2. The label', '       goes on', ...Array.from({ length: 16 }, (_, i) => `       row ${i}`), '', '  enter to select · esc to cancel'];
  assert.match(C.parseMenu(lines).options[1].desc, /^goes on row 0 .*row 15$/);
});

test('a long command that asks for leave is still a permission', () => {
  const s = W.derive(null, { agent: 'gemini', now: 1, lines: ['╭' + '─'.repeat(60) + '╮', ...`Allow execution of: 'npm run build ${'-- --mode production '.repeat(9)}'?`.match(/.{1,56}/g).map((l) => `│ ${l.padEnd(58)} │`), '│ ' + ' '.repeat(58) + ' │', '│ ● 1. Allow once' + ' '.repeat(43) + ' │', '│   2. No' + ' '.repeat(51) + ' │', '╰' + '─'.repeat(60) + '╯'] });
  assert.equal(s.ask && s.ask.type, 'permission');
  assert.match(s.ask.question, /^Allow execution/);
  // One that only mentions the word is not, and shows what it asks.
  const text = 'The deploy script wants to change the firewall. I would allow port 8443 for the backup host only, since nothing else needs it, and leave the older rule as it is. Should I go on like that, or do you want something else this week?';
  const q = W.derive(null, { agent: 'claude', now: 1, lines: [...text.match(/.{1,34}(?: |$)/g).map((l) => `  │ ${l.trim()}`), '  ❯ 1. Go on', '    2. Stop', '', '  enter to select · esc to cancel'] });
  assert.equal(q.ask.type, 'choice');
  assert.match(q.ask.question, /^….*this week\?$/);
});

test('a permission prompt over the name of the session', () => {
  const m = C.parseMenu(load('permission-named'));
  assert.equal(m.question, 'Do you want to proceed?');
  assert.equal(m.options.length, 4);
  assert.equal(m.amend, true);
});

test('a long question notifies once, with its end', () => {
  const t = new W.StatusTracker();
  t.update('a:0', { agent: 'claude', lines: load('box-named'), now: 1000 });
  const first = t.update('a:0', { agent: 'claude', lines: load('ask-long-1'), now: 2000 });
  assert.equal(first.entered, 'asking');
  assert.match(first.state.ask.question, /close #417 once the pull request is merged\?$/);
  assert.equal(t.update('a:0', { agent: 'claude', lines: load('ask-long-answered'), now: 3000 }).entered, null);
  assert.equal(t.update('a:0', { agent: 'claude', lines: load('ask-held'), now: 4000 }).state.ask.nav, true);
});

test('background tasks: the list', () => {
  const p = T.parseTasks(load('tasks-list'));
  assert.deepEqual(p.rows, [{ label: 'sleep 950', status: 'running', group: 'Shells' }, { label: 'Look for antenna parts', status: 'running', group: 'Background agents' }]);
  assert.equal(p.sel, 1);
  const s = T.parseTasks(load('tasks-scrolled'));
  assert.deepEqual([s.up, s.rows.length, s.sel, s.down], [3, 5, 4, 4]); // ("↓ 5 more" counts the row under the list)
  assert.equal(T.parseTasks(load('tasks-earlier')).sel, -1);
  assert.deepEqual(T.parseTasks(load('tasks-none')).rows, []);
});

test('background tasks: with a notice in the dialog\'s edge', () => {
  const lines = load('tasks-list');
  lines[lines.findIndex((l) => /^─+$/.test(l))] = ' scroll wheel is sending arrow keys · … ▔';
  assert.equal(T.parseTasks(lines).rows.length, 2);
});

test('background tasks: one of them', () => {
  const p = T.parseTasks(load('tasks-shell'));
  assert.equal(p.title, 'Train the relay gate');
  assert.deepEqual(p.facts.map((f) => f.name), ['Status', 'Runtime', 'Command']);
  assert.equal(p.facts[2].value, 'for i in $(seq 1 600); do echo "epoch $i loss 0.$i and some more words to make the line long"; sleep 1; done');
  assert.equal(p.parts[0].lines.length, 8);
  assert.equal(p.parts[0].note, 'Showing 8 lines');
  // Its end, with the keys, is out of sight.
  assert.equal(T.parseTasks(load('tasks-shell-cut')).facts[0].value, 'running');
  const a = T.parseTasks(load('tasks-agent'));
  assert.equal(a.title, 'Look for antenna parts');
  assert.match(a.kind, /^general-purpose · 5s .* Opus 5\.6$/);
  assert.deepEqual(a.parts.map((x) => x.name), ['Progress', 'Prompt']);
});

test('no list of tasks: Claude\'s box, a question, a reply about tasks', () => {
  for (const name of ['box-named', 'box-named-cut', 'ask-long-1', 'ask-held', 'permission-named', 'tasks-foot-agents']) assert.equal(T.parseTasks(load(name)), null, name);
  assert.equal(T.parseTasks(['─'.repeat(41), '  Background', '  3 shells', '', '  ● sleep 7   running', '', 'That is what it said.']), null);
});

test('how many run in the background, from the rows under the box', () => {
  const below = (name) => { const l = load(name); return l.slice(l.findIndex((x, i) => i && /^─+$/.test(x) && l[i - 1].startsWith('❯')) + 1); };
  assert.equal(T.countTasks(below('tasks-foot-agents')), 2);
  assert.equal(T.countTasks(below('tasks-foot-agent')), 1);
  assert.equal(T.countTasks(below('box-named')), 1);
  assert.equal(T.countTasks(['  ⏵⏵ auto mode on (shift+tab to cycle) · ← 1 agent']), 0);
  assert.equal(T.countTasks(['  ⏵⏵ bypass permissions on · PR #193 · 12 s…']), 12);
  assert.equal(T.countTasks(['  ⏸ manual mode on · ? for shortcuts']), 0);
});
