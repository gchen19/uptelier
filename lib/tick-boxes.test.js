const test = require('node:test');
const assert = require('node:assert');
const A = require('../public/agents.js');
const { mergeMenu, parseMenu } = require('../public/claude-chat.js');
const windowStatus = require('./window-status');

// Questions with tick boxes, as the real programs draw them (Claude Code
// 2.1.358, Gemini CLI 0.74, Qwen Code 0.31), and what the card makes of them.
const read = (agent, screen) => A.byId(agent).findPrompt(screen.split('\n'));
const list = (m) => m.options.map((o) => `${o.selected ? '>' : ''}${o.n}${o.checked ? '+' : '-'}${o.label}`).join(' ');
const RULE = '─'.repeat(43);

const claude = (rows) => `❯ hello\n\n${RULE}\n  Ask · Parts\n\n  Which parts should I build?\n${rows}`;

test('Claude Code: boxes, and the row that sends them', () => {
  const m = read('claude', claude(`  ❯ 1. [✔] Bracket
           About Bracket
    2. [ ] Lid
           About Lid
    3. [ ] Type something else
       Submit

  space to toggle · esc to cancel`));
  assert.equal(m.question, 'Which parts should I build?');
  assert.equal(list(m), '>1+Bracket 2-Lid 3-Type something else');
  assert.deepEqual(m.options.map((o) => o.desc), ['About Bracket', 'About Lid', '']);
  assert.deepEqual([m.multi, m.space, m.done, m.options[2].custom], [true, false, { label: 'Submit', selected: false }, true]);
});

test('Claude Code: still a question with the highlight on Submit', () => {
  const m = read('claude', claude(`    1. [✔] Bracket
           About Bracket
    2. [✔] glue
  ❯    Next

  enter to confirm · esc to cancel`));
  assert.equal(list(m), '1+Bracket 2+glue');
  assert.deepEqual(m.done, { label: 'Next', selected: true });
});

test('Claude Code: a window on a longer list, put together as it scrolls', () => {
  const top = read('claude', claude(`  ❯ 1. [✔] Bracket
           About Bracket
  ↓ 2. [ ] Lid
           About Lid
       Submit
  +1 more option
  space to toggle · esc to cancel`));
  assert.deepEqual([top.above, top.below], [false, true]);
  let seen = mergeMenu(null, top);
  assert.deepEqual([seen.more, seen.label], [true, 'Submit']);
  // (No arrow where the highlight is: the count says that there is more.)
  assert.equal(read('claude', claude(`    1. [✔] Bracket
  ❯ 2. [ ] Lid
       Submit
  +1 more option
  space to toggle`)).below, true);
  const end = read('claude', claude(`  ↑ 2. [ ] Lid
           About Lid
  ❯ 3. [ ] Type something else
       Submit
  +1 more option
  enter to confirm · esc to cancel`));
  assert.deepEqual([end.above, end.below], [true, false]);
  seen = mergeMenu(seen, end);
  assert.equal(list(seen), '1+Bracket 2-Lid >3-Type something else');
  assert.equal(seen.more, false);
  // Its text takes the label's place; it is still that row.
  seen = mergeMenu(seen, read('claude', claude(`  ↑ 2. [ ] Lid
           About Lid
  ❯ 3. [✔] glue
       Submit
  +1 more option
  enter to confirm · esc to cancel`)));
  assert.deepEqual([seen.options.length, seen.options[2].label, seen.options[2].custom, seen.more], [3, 'glue', true, false]);
  // Another question starts anew.
  assert.equal(mergeMenu(seen, { ...top, question: 'Which checks?' }).options.length, 2);
});

test('a list of one choice can be longer than its window too', () => {
  const m = read('claude', claude(`  ↑ 2. PETG
       About PETG
  ❯ 3. Type something else
  +1 more option
  enter to submit · ctrl+g to edit in Vim`));
  assert.deepEqual([m.multi, m.above, m.options.map((o) => o.n).join()], [undefined, true, '2,3']);
  // Numbers from the middle of a text are no list.
  assert.equal(parseMenu(['some text', '> 2. two', '  3. three']), null);
});

const gemini = (rows) => ['╭───────────────────────────────────────╮', ...rows.split('\n').map((l) => `│ ${l.padEnd(37)} │`), '╰───────────────────────────────────────╯'].join('\n');

test('Gemini CLI: "Done" comes into view at the end of the list', () => {
  const at = read('gemini', gemini(`Answer Questions

Which parts should I build?
(Select all that apply)

▲
● 1. [x] Bracket
         About Bracket
  2. [ ] Lid
         About Lid
▼

Enter to select · ↑/↓ to navigate · Esc
to cancel`));
  assert.equal(at.question, 'Which parts should I build?');
  assert.deepEqual([list(at), at.multi, at.below, at.done], ['>1+Bracket 2-Lid', true, true, null]);
  const end = read('gemini', gemini(`Which parts should I build?
(Select all that apply)

▲
  2. [x] Lid
         About Lid
  3. [x] All of the above
         Select all options
●  Done
   Finish selection
▼

Enter to select · ↑/↓ to navigate · Esc
to cancel`));
  assert.deepEqual([list(end), end.below, end.done], ['2+Lid 3+All of the above', false, { label: 'Done', selected: true }]);
  assert.equal(end.options[1].desc, 'Select all options');
  const all = mergeMenu(mergeMenu(null, { ...at, options: at.options.map((o) => ({ ...o, checked: false })) }), end);
  assert.equal(list(all), '1+Bracket 2+Lid 3+All of the above'); // out of sight, ticked with the rest
});

test('Gemini CLI: its last page is one button, not work in progress', () => {
  const s = gemini(`Answer Questions

← ✓ Parts │ ✓ Material │ ≡ Review →

Review your answers:

Parts → Bracket, Gasket
Material → Nylon

Enter to submit · Tab/Shift+Tab to
edit answers · Esc to cancel`);
  const m = read('gemini', s);
  assert.deepEqual([m.nav, m.question, m.options.map((o) => o.label)], [true, 'Parts → Bracket, Gasket\nMaterial → Nylon', ['Submit answers']]);
  assert.equal(A.byId('gemini').findWorking(s.split('\n')), '');
  assert.ok(A.byId('gemini').findWorking(['⠋ Thinking... (esc to cancel, 5s)']));
});

test('Qwen Code: the box comes first, only Space ticks, a scroll bar at the edge', () => {
  const bar = (rows) => rows.split('\n').map((l) => `${l.padEnd(41)}█`).join('\n');
  const m = read('qwen', bar(`   Which parts should I build?

     [✓] 1. Bracket
            About Bracket
   ❯ [ ] 2. Lid
            About Lid
     [ ] 3. Type something...

   ↑/↓: Navigate | Space: Toggle |
   Enter: Confirm | Esc: Cancel`));
  assert.deepEqual([list(m), m.space, m.done, m.below], ['1+Bracket >2-Lid 3-Type something...', true, null, false]);
  assert.equal(m.options[0].desc, 'About Bracket');
  // Its text row breaks in two on a phone.
  for (const [row, label] of [['❯ [✓]  > glue and tape', 'glue and tape'], ['❯ [ ]  >', 'Type something...']]) {
    const own = read('qwen', bar(`   Which parts should I build?

     [✓] 1. Bracket
            About Bracket
     [ ] 2. Lid
            About Lid
   ${row}
   3.

   ↑/↓: Navigate | Space: Toggle |
   Enter: Confirm | Esc: Cancel`));
    assert.deepEqual([own.options[2].label, own.options[2].selected, own.options[2].custom], [label, true, true]);
  }
});

test('the page that asks to submit says what will be sent, and takes Enter', () => {
  const m = read('claude', `${RULE}\n  Ask  Parts ✔   Material ✔   Submit\n\n  Parts:     Bracket\n  Material:  PLA\n\n  ❯ 1. Submit answers\n    2. Cancel\n\n  enter to select · esc to cancel`);
  assert.deepEqual([m.question, m.enter], ['Parts: Bracket\nMaterial: PLA', true]);
});

test('without boxes, "Next" under an option is its description', () => {
  const m = parseMenu(['Which way?', '❯ 1. Left', '  2. Right', '       Next', '', 'Enter to confirm']);
  assert.deepEqual([m.multi, m.options[1].desc], [undefined, 'Next']);
});

test('the list of terminals knows that one key does not answer it', () => {
  const lines = claude(`  ❯ 1. [ ] Bracket\n    2. [ ] Lid\n       Submit\n\n  space to toggle`).split('\n');
  const t = windowStatus.derive(null, { agent: 'claude', lines, running: false, viewed: false, hook: null, now: 1 });
  assert.equal(t.ask.multi, true);
  assert.deepEqual(t.ask.options.map((o) => o.label), ['Bracket', 'Lid']);
});
