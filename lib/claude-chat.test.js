// Chat view transcript mode (#144 phase 2): public/claude-chat.js pure parts.
const test = require('node:test');
const assert = require('node:assert');
const { renderMarkdown: md, parseMenu, findWorking, findMode } = require('../public/claude-chat.js');

test('markdown: nothing in the source becomes markup of its own', () => {
  const out = md('<img src=x onerror=alert(1)> **b** `<script>` [x](javascript:alert(1)) [ok](https://e.com/?a=1&b="2")');
  assert.ok(!/<img|<script|href="javascript/.test(out), out);
  assert.ok(out.includes('&lt;img'));
  assert.ok(out.includes('<code>&lt;script&gt;</code>'));
  assert.ok(out.includes('<strong>b</strong>'));
  assert.ok(/<a class="web-link" href="https:\/\/e\.com\/\?a=1&amp;b=&quot;2&quot;"/.test(out), out);
});

test('markdown: bare URLs link (trailing punctuation left out), quotes stay escaped', () => {
  const out = md('see https://x.dev/a_(b). and "https://e.com/?q=<b>" then `https://code.only`');
  assert.ok(out.includes('<a class="web-link" href="https://x.dev/a_(b)"'), out);
  assert.ok(!/<b>/.test(out), out);
  assert.ok(out.includes('<code>https://code.only</code>'), out);
});

test('links: paths take a line range; URLs are found apart from paths', () => {
  const { findLinks, linkSpans } = require('../public/chat-view.js');
  const l = findLinks('src/a.ts:12-30, lib/b.js#L4-L9 https://x.dev/y.js (http://localhost:5173/).');
  assert.deepStrictEqual(l.map((x) => x.path || x.url), ['src/a.ts:12-30', 'lib/b.js#L4-L9', 'https://x.dev/y.js', 'http://localhost:5173/']);
  const sp = linkSpans(['open https://example.com/very/lon', 'g/path.html now'], 33);
  assert.strictEqual(sp[0][0].url, 'https://example.com/very/long/path.html');
  assert.deepStrictEqual([sp[1][0].from, sp[1][0].to], [0, 11]);
});

test('tool events carry the file they name (chip links)', () => {
  const { toolPath } = require('./claude-transcript.js');
  assert.strictEqual(toolPath({ file_path: '/r/a.ts', old_string: 'x' }), '/r/a.ts');
  assert.strictEqual(toolPath({ notebook_path: 'n.ipynb' }), 'n.ipynb');
  assert.strictEqual(toolPath({ command: 'ls' }), '');
  assert.strictEqual(toolPath({ path: 'a\nb' }), '');
  const common = require('./agents/common.js');
  assert.strictEqual(common.toolPath('{"file_path":"src/x.js"}'), 'src/x.js');
});

test('markdown: code fences keep their text verbatim and escaped', () => {
  const out = md('Run:\n```bash\necho "<hi>" && **not bold**\n```\ndone');
  assert.ok(out.includes('<pre class="cc-code"><code>echo &quot;&lt;hi&gt;&quot; &amp;&amp; **not bold**</code></pre>'), out);
  assert.ok(out.startsWith('<p>Run:</p>'));
  assert.ok(out.endsWith('<p>done</p>'));
});

test('markdown: an escaped pipe belongs to its table cell', () => {
  const row = (r) => [...md(`| H | K |\n|---|---|\n${r}`).matchAll(/<td[^>]*>(.*?)<\/td>/g)].map((m) => m[1]);
  assert.deepStrictEqual(row('| ps aux \\| grep node | b |'), ['ps aux | grep node', 'b']);
  assert.deepStrictEqual(row('| `ps aux \\| grep node` | `\\|\\|` |'), ['<code>ps aux | grep node</code>', '<code>||</code>']);
  assert.deepStrictEqual(row('| a \\\\| b |'), ['a \\\\', 'b']);
  assert.deepStrictEqual(row('| a | ends \\|'), ['a', 'ends |']);
  assert.deepStrictEqual(row('|  | b |  |'), ['', 'b', '']);
});

test('markdown: headings, lists, tables, rules, quotes', () => {
  assert.strictEqual(md('## Title'), '<h4>Title</h4>');
  assert.strictEqual(md('- a\n- b'), '<ul><li>a</li><li>b</li></ul>');
  assert.strictEqual(md('1. a\n2. b'), '<ol><li>a</li><li>b</li></ol>');
  assert.strictEqual(md('-----'), '<hr>');
  assert.ok(md('| a | b |\n|---|---|\n| 1 | 2 |').includes('<th>a</th><th>b</th></tr></thead><tbody><tr><td>1</td><td>2</td>'));
  assert.strictEqual(md('> q'), '<blockquote><p>q</p></blockquote>');
  assert.strictEqual(md('a\nb\n\nc'), '<p>a<br>b</p><p>c</p>');
});

const PERMISSION = [
  'some reply text',
  '1. a numbered list in the reply',
  '2. is not a menu',
  '────────────────────────────────',
  ' Bash command',
  '',
  '   rm -rf build',
  '   Remove the build dir',
  '',
  ' Do you want to proceed?',
  ' ❯ 1. Yes',
  '   2. Yes, and don\'t ask again for rm commands in /Users/x/proj',
  '   3. No, and tell Claude what to do differently (esc)',
  '',
];

test('a permission prompt is parsed into question + options', () => {
  const m = parseMenu(PERMISSION);
  assert.strictEqual(m.question, 'Do you want to proceed?');
  assert.deepStrictEqual(m.options.map((o) => [o.n, o.selected]), [[1, true], [2, false], [3, false]]);
  assert.strictEqual(m.options[2].label, 'No, and tell Claude what to do differently (esc)');
});

test('a boxed menu with option descriptions parses too', () => {
  const m = parseMenu([
    '╭──────────────────────────╮',
    '│ Select model             │',
    '│                          │',
    '│   1. Default             │',
    '│      Recommended         │',
    '│ ❯ 2. Opus                │',
    '│      Most capable        │',
    '│   3. Haiku               │',
    '╰──────────────────────────╯',
  ]);
  assert.strictEqual(m.question, 'Select model');
  assert.deepStrictEqual(m.options.map((o) => o.label), ['Default', 'Opus', 'Haiku']);
  assert.strictEqual(m.options[1].selected, true);
});

test('a numbered list without a selection marker is not a menu', () => {
  assert.strictEqual(parseMenu(['Plan:', '1. read', '2. fix', '3. test', '> ']), null);
  assert.strictEqual(parseMenu(PERMISSION.slice(0, 4)), null);
});

test('working and mode lines', () => {
  const s = ['', '✻ Thinking… (12s · ↓ 1.2k tokens · esc to interrupt)', '───', '❯ ', '───', '  ⏵⏵ auto mode on (shift+tab to cycle)'];
  assert.strictEqual(findWorking(s), '✻ Thinking… (12s · ↓ 1.2k tokens · esc to interrupt)');
  assert.strictEqual(findMode(s), '⏵⏵ auto mode on');
  assert.strictEqual(findWorking(['❯ ']), '');
});

test('full-screen Claude: "esc to interrupt" on the mode line -> spinner line', () => {
  const s = ['⏺ reply', '✻ Thinking… (3s)', '───', '❯ ', '───', '  ⏵⏵ auto mode on (shift+tab to cycle) · esc to interrupt'];
  assert.strictEqual(findWorking(s), '✻ Thinking… (3s)');
  assert.strictEqual(findMode(s), '⏵⏵ auto mode on');
  const noSpinner = ['───', '❯ ', '───', '  ⏵⏵ auto mode on (shift+tab to cycle) · esc to interrupt'];
  assert.strictEqual(findWorking(noSpinner), 'Working…');
  const idle = ['✻ Cogitated for 8s · done 10:00 AM', '───', '❯ ', '───', '  ⏵⏵ auto mode on (shift+tab to cycle)'];
  assert.strictEqual(findWorking(idle), '');
});

test('current Claude Code: no "shift+tab" hint, tail cut off at phone width', () => {
  const R = '─'.repeat(42);
  const working = ['✻ Levitating… (2s · ↓ 13 tokens)', '  ⎿  Tip: Just want the answer? Run /focus', '     now to hide the steps along the way', '',
    R, '> ', R, '  ⏵⏵ auto mode on · PR #147 · esc to in…'];
  assert.strictEqual(findWorking(working), '✻ Levitating… (2s · ↓ 13 tokens)');
  assert.strictEqual(findMode(working), '⏵⏵ auto mode on');
  assert.strictEqual(findWorking(working.slice(1)), 'Working…');
  const idle = ['✻ Crunched for 6s · done 8:15 PM', '', R, '> ', R, '  ⏵⏵ auto mode on · PR #147'];
  assert.strictEqual(findWorking(idle), '');
  assert.strictEqual(findMode(idle), '⏵⏵ auto mode on');
  assert.strictEqual(findMode([R, '> ', R, '  ⏸ plan mode on']), '⏸ plan mode on');
  // A finished tool line with an ellipsis isn't a spinner.
  assert.strictEqual(findWorking(['● Read 1 file… (ctrl+o to expand)', R, '> ', R, '  ? for shortcuts']), '');
});

test('what a switch of screens left behind is not work', () => {
  const R = '─'.repeat(41);
  // Claude Code 2.1.357 after /tui fullscreen, /tui classic, as drawn on a phone.
  const old = ['❯ /tui fullscreen', '· Deliberating…', R, '❯ ', R, '  ⏵⏵ auto mode on · esc to interrupt ·…', '                     ◐ medium · /effort'];
  const now = ['           Claude Code v2.1.357', '  Switched back to the classic renderer', R, '❯ Try "fix lint errors"', R, '  ⏵⏵ auto mode on (shift+tab to cycle)', '                     ◐ medium · /effort'];
  assert.strictEqual(findWorking([...old, ...now]), '');
  assert.strictEqual(findWorking(old), 'Working…');
  assert.strictEqual(findWorking([...now, ...old]), 'Working…');
  assert.strictEqual(findWorking(['✻ Thinking… (12s · esc to interrupt)', ...old.slice(2, 5), '  ⏵⏵ auto mode on', ...now]), '');
  // One footer on two rows is still one.
  assert.strictEqual(findWorking(['✻ Thinking… (3s)', R, '❯ ', R, '  ⏵⏵ auto mode on', '  (shift+tab to cycle)']), '✻ Thinking… (3s)');
});

test('the /model picker on a phone-width screen: wrapped descriptions', () => {
  const m = parseMenu([
    '▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔',
    '  Select model',
    '  Your pick is the default for new ',
    '  sessions. For other models, use ',
    '  --model.',
    '    1.  Default (reco…  Opus 5.5',
    '  ❯ 2.  Opus 5.5 ✔      For complex ',
    '                        work and ',
    '                        everyday ',
    '                        tasks',
    '    3.  Fable 5.2       For your ',
    '                        toughest ',
    '                        challenges',
    '    4.  Sonnet 5.5      Most ',
    '                        efficient ',
    '                        for simpler ',
    '                        tasks',
    '    5.  Haiku 5.5       Fastest for ',
    '                        quick ',
    '                        answers',
    '    ▸   More models      ',
    '  ◐ Medium effort (default) ←/→ to ',
    '  adjust',
    '  s to use this session only · Enter',
    '  to save · Esc to cancel',
  ]);
  assert.ok(m, 'parsed');
  assert.strictEqual(m.question, 'Select model');
  assert.deepStrictEqual(m.options.map((o) => o.label), ['Default (reco…', 'Opus 5.5 ✔', 'Fable 5.2', 'Sonnet 5.5', 'Haiku 5.5']);
  assert.strictEqual(m.options[1].selected, true);
  assert.strictEqual(m.options[1].desc, 'For complex work and everyday tasks');
  assert.strictEqual(m.options[4].desc, 'Fastest for quick answers');
});

test('markdown: file paths in replies become links, URLs do not', () => {
  global.self = global.self || {};
  const { renderMarkdown } = require('../public/claude-chat.js');
  const h = renderMarkdown('Edited `src/app.ts` and e2e/fixtures/part.stl:3 -- see https://x.com/a.js');
  assert.match(h, /<code class="file-link" data-path="src\/app.ts">/);
  assert.match(h, /data-path="e2e\/fixtures\/part.stl:3"/);
  assert.doesNotMatch(h, /data-path="[^"]*x\.com/);
});

test('parseMenu: the question is the paragraph that asks, rejoined (Gemini/Copilot trust dialogs)', () => {
  const { parseMenu } = require('../public/claude-chat.js');
  const gem = [
    ' ╭─────────────────────────────────╮', ' │                                 │',
    ' │ Do you trust the files in this  │', ' │ folder?                         │', ' │                                 │',
    ' │ Trusting a folder allows Gemini │', ' │ CLI to load its local           │', ' │ configurations, including       │',
    ' │ custom commands, hooks, MCP     │', ' │ servers, agent skills, and      │', ' │ settings. These configurations  │',
    ' │ could execute code on your      │', ' │ behalf or change the behavior   │', ' │ of the CLI.                     │',
    ' │                                 │', ' │                                 │',
    ' │ ● 1. Trust folder (uptelier-a… │', ' │   2. Trust parent folder (dev)  │', ' │   3. Don\'t trust                │',
    ' │                                 │', ' ╰─────────────────────────────────╯',
  ];
  const g = parseMenu(gem, { markers: '●' });
  assert.strictEqual(g.question, 'Do you trust the files in this folder?');
  assert.strictEqual(g.options.length, 3);
  const cop = [
    '│ ╰───────────────────────────────╯ │', '│                                   │',
    '│ Copilot may read files in this    │', '│ folder. Reading untrusted files   │', '│ is unsafe.                        │',
    '│                                   │', '│ Do you trust the files in this    │', '│ folder?                           │', '│                                   │',
    '│ ❯ 1. Yes                          │', '│  2. Yes, and remember this folder │', '│   for future sessions             │', '│   3. No (Esc)                     │',
  ];
  assert.strictEqual(parseMenu(cop).question, 'Do you trust the files in this folder?');
});

test('arrow-key menu without numbers (folder trust) -> nav menu', () => {
  const trust = [
    'PS C:\Users\me> claude --settings "C:\Users\me\.uptelier\claude-chat-settings.json"',
    '─'.repeat(40),
    ' Accessing workspace:',
    '',
    ' C:\Users\me',
    '',
    ' Quick safety check: Is this a project you created or one you trust?',
    '',
    ' Security guide',
    '',
    ' > No, exit',
    '   Yes, I trust this folder',
    '',
    ' Enter to confirm · Esc to cancel',
  ];
  const m = parseMenu(trust);
  assert.ok(m && m.nav);
  assert.deepStrictEqual(m.options.map((o) => [o.n, o.label, o.selected]), [[1, 'No, exit', true], [2, 'Yes, I trust this folder', false]]);
  assert.strictEqual(m.question, 'Is this a project you created or one you trust?');
  // Marker moved down.
  const moved = trust.slice(); moved[10] = '   No, exit'; moved[11] = ' ❯ Yes, I trust this folder';
  assert.deepStrictEqual(parseMenu(moved).options.map((o) => o.selected), [false, true]);
  // No footer, or no marker: not a menu.
  assert.strictEqual(parseMenu(trust.slice(0, -2)), null);
  const noMark = trust.slice(); noMark[10] = '   No, exit';
  assert.strictEqual(parseMenu(noMark), null);
});

const H = require('../public/claude-chat.js');
// ---- first start: theme, notes, trust (Claude Code 2.1.357, 43 columns) ------

const TRUST = ` Trust this folder?

 /home/dev/robot

 ❯ No, exit
   Yes, I trust this folder

 enter to confirm · esc to cancel`.split('\n');
const THEME = ` Let's get started.

 Choose the text style that looks best with
 your terminal
 To change this later, run /theme

 ❯ ✔ Auto (match terminal)
     Dark mode
     Light mode
     Dark mode (ANSI colors only)

 ╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌
  1  function greet() {
  2 -  console.log("Hello, World!");
  2 +  console.log("Hello, Claude!");
  3  }
 ╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌
`.split('\n');
const blank = (n) => Array(n).fill('');

test('parseMenu: the trust question, also with the rest of the screen empty', () => {
  for (const n of [0, 3, 14, 30]) {
    const m = H.parseMenu([...TRUST, ...blank(n)]);
    assert.strictEqual(m.question, 'Trust this folder?', `${n} blank rows`);
    assert.strictEqual(m.nav, true);
    assert.deepStrictEqual(m.options.map((o) => [o.n, o.label, o.selected]), [[1, 'No, exit', true], [2, 'Yes, I trust this folder', false]]);
  }
});

test('parseMenu: the theme picker, with a footer and without one', () => {
  for (const foot of [[' enter to continue · ctrl+t to disable', ' highlighting'], [' Syntax theme: Monokai (ctrl+t to disable)'], []]) {
    const m = H.parseMenu([...THEME, ...foot, ...blank(5)]);
    assert.ok(m, foot.join());
    assert.strictEqual(m.question, 'Choose the text style that looks best with your terminal');
    assert.deepStrictEqual(m.options.map((o) => o.label), ['Auto (match terminal)', 'Dark mode', 'Light mode', 'Dark mode (ANSI colors only)']);
    assert.deepStrictEqual(m.options.map((o) => o.selected), [true, false, false, false]);
  }
});

test('parseMenu: a page that waits for Enter is one button', () => {
  const m = H.parseMenu([' Security notes:', '', ' 1. Claude can make mistakes', '    Review its answers.', ' 2. Only use it with code you trust', '', ' Press Enter to continue…', ...blank(9)]);
  assert.strictEqual(m.nav, true);
  assert.deepStrictEqual(m.options.map((o) => o.label), ['Continue']);
});

test('parseMenu: an input box, a shell prompt and an answer are no arrow-key menu', () => {
  const rule = '─'.repeat(40);
  assert.strictEqual(H.parseMenu(['● Which one would you like?', rule, '❯ first', '  second', rule, '  ⏵⏵ auto mode on']), null);
  assert.strictEqual(H.parseMenu(['~/robot', '❯ ls', '  a.stl', '❯ ']), null);
  assert.strictEqual(H.parseMenu(['~/robot', '❯ ls', 'a.stl  b.stl']), null);
  assert.strictEqual(H.parseMenu(['The build has finished.', '❯ make', '  done']), null);
});

test('wantsKeys and wantsText: what is open, by its own hints', () => {
  assert.ok(H.wantsKeys(['  Config', '', '  ↑/↓ to navigate · Esc to close']));
  assert.ok(H.wantsKeys(['Plugins', 'enter select · esc back']));
  assert.ok(!H.wantsKeys(['✻ Working… (12s · esc to interrupt)']));
  assert.ok(!H.wantsKeys(['the escape key is broken', '$ ']));
  assert.ok(H.wantsText(['Browser didn\'t open? Use the url below', 'https://example.com/x', '', 'Paste code here if prompted >']));
  assert.strictEqual(H.wantsText(['│ Enter your API key below │', '│ > │']), 'code');
  assert.ok(H.wantsText(['│ Enter Gemini API Key │', ...blank(3), '│ Please enter it. │', '│ It is stored │', '│ in your │', '│ keychain. │', '│ get one at │', '│ https://example.com │', '│ ╭──╮ │', '│ │ dummy │ │', '│ ╰──╯ │', '│ (Press Enter to submit, Esc to cancel) │', '╰──╯']));
  assert.ok(!H.wantsText(['I pasted the token into the file.', '❯ ']));
  assert.strictEqual(H.wantsText(['  Fullscreen feedback', '', '  what made you switch back?', '  >', '', '  enter to send · esc to skip']), 'answer');
  assert.ok(!H.wantsText(['> press enter to send it', 'and that was all', 'of it', '❯ ']));
});

test('quotes within quotes without end still show, and what follows them', () => {
  const h = md(`${'>'.repeat(30000)} deep\n\nafter`);
  assert.ok(h.includes('deep') && h.endsWith('<p>after</p>'));
  assert.strictEqual(md('> a\n>> b'), '<blockquote><p>a</p><blockquote><p>b</p></blockquote></blockquote>');
});

// ---- while Claude works (2.1.358, as drawn on a phone) ----------------------
const { hidesWork, parseDialog, TranscriptView } = require('../public/claude-chat.js');
const RULE41 = '─'.repeat(41);
const SPIN = '✢ Generating… (7s · ↓ 20 tokens)';
const EFFORT = ['● Working on it.', '', SPIN, '  ⎿  Tip: Use plan mode to prepare for a ', '     complex request before making ', '▔'.repeat(41), '  Effort', '',
  '                 ‹ high ›', '                    ', '', '              Ultracode  off', '              tab to toggle', '', '  ←/→ to adjust · s to use this session',
  '  only · enter to save · esc to cancel', '', '', '', '', ''];

test('the working line is found over a dialog, however tall', () => {
  assert.strictEqual(findWorking(EFFORT), SPIN);
  const notice = EFFORT.map((l) => (l.startsWith('▔') ? ' Set effort level to high (saved as yo… ▔' : l));
  assert.strictEqual(findWorking(notice), SPIN);
  assert.ok(parseDialog(notice));
});

test('hidesWork: a dialog and an open command list say nothing about work, an empty box does', () => {
  const box = (text, mode = '  ⏵⏵ auto mode on (shift+tab to cycle)') => ['● Waiting', '', RULE41, `❯ ${text}`, RULE41, mode];
  assert.strictEqual(hidesWork(EFFORT), true);
  assert.strictEqual(hidesWork(['  Settings  Status   Config', '', '  ⌕ Search settings…', '    ↓ 32 more']), true);
  for (const t of ['/', '/compact ', '/effort high', 'look at @src/ma']) assert.strictEqual(hidesWork(box(t)), true, t);
  for (const t of ['', 'a message', 'mail a@b.c now', 'and/or']) assert.strictEqual(hidesWork(box(t)), false, t);
  assert.strictEqual(hidesWork([`${'─'.repeat(28)} ultracode ─`, '❯ ', RULE41, '  ⏵⏵ auto mode on']), false);
});

test('parseDialog: its rows, and the keys it names', () => {
  const d = parseDialog(EFFORT);
  assert.deepStrictEqual(d.keys.map((k) => [k.key, k.name, k.does]), [['s', 'S', 'use this session only'], ['\r', 'Enter', 'save'], ['\x1b', 'Esc', 'cancel'], ['\t', 'Tab', 'toggle']]
    .map(([k, n, w]) => [k, k === 's' ? 's' : n, w]));
  assert.deepStrictEqual([EFFORT[d.from], EFFORT[d.to - 2]], ['  Effort', '              tab to toggle'], 'without the line that only names keys');
  // One that names a key we have no button for keeps it in view.
  const p = ['▔'.repeat(41), '  Permissions', '', '  ❯ Add a new rule…', '', '  / to search · esc to close'];
  assert.strictEqual(p[parseDialog(p).to - 1], '  / to search · esc to close');
  assert.strictEqual(parseDialog(['text', RULE41, '❯ ', RULE41, '  ⏵⏵ auto mode on']), null);
  assert.strictEqual(parseDialog([...EFFORT, RULE41, '❯ ', RULE41, '  ⏵⏵ auto mode on']), null, 'one left behind further up');
});

// Just enough of a page for TranscriptView.
function fakeDoc() {
  const make = () => ({
    kids: [], parent: null, className: '', textContent: '', dataset: {}, ownerDocument: null,
    get firstChild() { return this.kids[0] || null; },
    appendChild(c) { return this.insertBefore(c, null); },
    insertBefore(c, ref) { if (c.parent) c.remove(); const k = ref ? this.kids.indexOf(ref) : this.kids.length; this.kids.splice(k, 0, c); c.parent = this; return c; },
    remove() { if (this.parent) this.parent.kids.splice(this.parent.kids.indexOf(this), 1); this.parent = null; },
  });
  const el = make();
  el.ownerDocument = { createElement: make };
  return el;
}
function talk() {
  const el = fakeDoc(), told = [];
  let now = 1000;
  const v = new TranscriptView(el, { onUser: (t) => told.push(t), now: () => now });
  const leaf = (n) => (n.className === 'cc-waiting' ? n.kids.flatMap(leaf) : [`${n.className.replace(/cc-/g, '')}:${n.textContent}${n.dataset.wait ? `(${n.dataset.wait})` : ''}`]);
  return { v, told, feed: (...events) => v.apply({ available: true, sid: 's', offset: 1, events }), seen: () => el.kids.flatMap(leaf), later: (ms) => { now += ms; } };
}

test('a queued message stays in view at the end, and takes its place once it is read', () => {
  const t = talk();
  t.feed({ k: 'user', id: '1', text: 'go' }, { k: 'queue', op: 'add', text: 'and the blue one' }, { k: 'note', id: '2', text: 'n' });
  assert.deepStrictEqual(t.seen(), ['user:go', 'note:n', 'user queued:and the blue one(Queued)']);
  assert.strictEqual(t.v.open, true);
  t.feed({ k: 'user', id: '3', text: 'and the blue one' }, { k: 'end', id: '4' });
  assert.deepStrictEqual(t.seen(), ['user:go', 'note:n', 'user:and the blue one']);
  assert.deepStrictEqual(t.told, ['go', 'and the blue one'], 'the composer\'s copy is dropped once, not that of a second one like it');
  assert.strictEqual(t.v.open, false);
});

test('a queued message brought twice, by two requests at once, waits once', () => {
  const t = talk();
  const add = { k: 'queue', id: 'q1', op: 'add', text: 'x' };
  t.feed(add, add);
  assert.deepStrictEqual(t.seen(), ['user queued:x(Queued)']);
  t.feed({ k: 'user', id: '9', text: 'x' });
  assert.deepStrictEqual(t.seen(), ['user:x']);
});

test('queued messages taken back to be edited are gone; one never read says so', () => {
  const t = talk();
  t.feed({ k: 'queue', op: 'add', text: 'a' }, { k: 'queue', op: 'add', text: 'b' }, { k: 'queue', op: 'clear' });
  assert.deepStrictEqual(t.seen(), []);
  t.feed({ k: 'queue', op: 'add', text: 'c' });
  t.v.settle();
  assert.deepStrictEqual(t.seen(), ['user queued:c(Not confirmed)']);
});

test('commands: a queued one runs before its record, one without a record is shown, never twice', () => {
  const t = talk();
  t.feed({ k: 'queue', op: 'add', text: '/compact' }, { k: 'queue', op: 'next' });
  assert.deepStrictEqual(t.seen(), ['cmd:/compact']);
  t.later(5000);
  t.feed({ k: 'note', id: '1', text: 'Conversation compacted' }, { k: 'cmd', id: '2', text: '/compact' });
  assert.deepStrictEqual(t.seen(), ['note:Conversation compacted', 'cmd:/compact']);
  t.v.tell('/effort high');
  assert.strictEqual(t.seen().at(-1), 'cmd:/effort high');
  t.later(200000);
  t.feed({ k: 'cmd', id: '3', text: '/effort high' });
  assert.strictEqual(t.seen().filter((x) => x === 'cmd:/effort high').length, 2, 'said again much later: another one');
  // What is taken out may be something else that waits there.
  t.feed({ k: 'queue', op: 'add' }, { k: 'queue', op: 'add', text: '/clear' }, { k: 'queue', op: 'next' });
  assert.strictEqual(t.seen().at(-1), 'cmd queued:/clear(Queued)');
});
