// Chat view renderer (#144) against a real headless xterm buffer. The DOM is a
// minimal fake: the renderer only appends line elements, removes them, and
// sets innerHTML/textContent.
const test = require('node:test');
const assert = require('node:assert');
const { Terminal } = require('@xterm/headless');
const { ChatRenderer, bufferText, rowsToHtml, buildPalette, rowsText, trimAlternate } = require('../public/chat-view.js');

function fakeEl(doc) {
  const el = {
    ownerDocument: doc, children: [], parent: null, className: '', _html: '',
    classList: { set: new Set(), toggle(c, on) { on ? this.set.add(c) : this.set.delete(c); }, contains(c) { return this.set.has(c); } },
    get innerHTML() { return this._html; },
    set innerHTML(v) { this._html = v; this.children = []; },
    set textContent(v) { this._html = v; this.children = []; },
    appendChild(c) {
      const kids = c.isFragment ? c.children.splice(0) : [c];
      for (const k of kids) { k.parent = el; el.children.push(k); }
      return c;
    },
    remove() { if (el.parent) el.parent.children.splice(el.parent.children.indexOf(el), 1); el.parent = null; },
  };
  return el;
}
function fakeDoc() {
  const doc = {
    createElement: () => fakeEl(doc),
    createDocumentFragment: () => Object.assign(fakeEl(doc), { isFragment: true }),
  };
  return doc;
}
const decode = (s) => s.replace(/<[^>]+>/g, '').replace(/​/g, '')
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');
// Visible text, one entry per rendered logical line: history then live.
function shown(r) {
  const hist = r.historyEl.children.map((c) => decode(c.innerHTML));
  const live = r.liveEl.innerHTML.split('</div>').slice(0, -1).map(decode);
  return hist.concat(live);
}

function setup({ cols = 20, rows = 5, scrollback = 1000 } = {}) {
  const term = new Terminal({ cols, rows, scrollback, allowProposedApi: true });
  const doc = fakeDoc();
  const r = new ChatRenderer(term, fakeEl(doc), fakeEl(doc), { theme: { red: '#ff0000', foreground: '#ccc', background: '#111' } });
  const write = (s) => new Promise((ok) => term.write(s, ok));
  return { term, r, write };
}
const lines = (n, from = 0) => Array.from({ length: n }, (_, i) => `line ${from + i}`).join('\r\n');

test('soft-wrapped rows render as one logical line', async () => {
  const { r, write } = setup({ cols: 20 });
  const long = 'abcdefghij'.repeat(5);
  await write(long + '\r\nnext');
  r.render();
  assert.deepStrictEqual(shown(r), [long, 'next']);
});

test('history freezes once; only the screen is live', async () => {
  const { r, write, term } = setup({ rows: 5 });
  await write(lines(30));
  r.render();
  const b = term.buffer.active;
  assert.strictEqual(r.historyEl.children.length, b.baseY);
  assert.deepStrictEqual(shown(r), Array.from({ length: 30 }, (_, i) => `line ${i}`));
  const first = r.historyEl.children[0];
  await write('\r\n' + lines(10, 30));
  r.render();
  assert.strictEqual(r.historyEl.children[0], first, 'frozen elements are reused, not rebuilt');
  assert.deepStrictEqual(shown(r), Array.from({ length: 40 }, (_, i) => `line ${i}`));
});

test('rows trimmed off the top of the scrollback leave the DOM too', async () => {
  const { r, write, term } = setup({ rows: 5, scrollback: 20 });
  for (let i = 0; i < 10; i++) {
    await write((i ? '\r\n' : '') + lines(7, i * 7));
    r.render();
  }
  const want = bufferText(term.buffer.active, 0, term.buffer.active.length).filter((l, i, a) => l || i < a.length - 1);
  const got = shown(r);
  assert.deepStrictEqual(got, want.slice(want.length - got.length));
  assert.strictEqual(got[got.length - 1], 'line 69');
  assert.ok(got.length <= 25, `kept ${got.length} lines`);
  // Contiguous, no duplicates from the trim bookkeeping.
  const nums = got.map((l) => Number(l.split(' ')[1]));
  nums.forEach((n, i) => i && assert.strictEqual(n, nums[i - 1] + 1));
});

test('clearing the scrollback starts the history over', async () => {
  const { r, write } = setup({ rows: 5 });
  await write(lines(30));
  r.render();
  assert.ok(r.historyEl.children.length > 0);
  await write('\x1b[2J\x1b[3J\x1b[Hfresh');
  r.render();
  assert.deepStrictEqual(shown(r), ['fresh']);
});

test('alt screen shows below the normal history, and goes away on exit', async () => {
  const { r, write } = setup({ rows: 5 });
  await write(lines(12));
  r.render();
  await write('\x1b[?1049h\x1b[HFULLSCREEN');
  r.render();
  assert.ok(r.liveEl.classList.contains('chat-live-alt'));
  assert.deepStrictEqual(shown(r).slice(-1), ['FULLSCREEN']);
  assert.ok(shown(r).includes('line 0'));
  await write('\x1b[?1049l');
  r.render();
  assert.ok(!r.liveEl.classList.contains('chat-live-alt'));
  assert.ok(!shown(r).includes('FULLSCREEN'));
  assert.strictEqual(shown(r).slice(-1)[0], 'line 11');
});

test('colours and attributes become inline styles; text is escaped', async () => {
  const { term, write } = setup({ cols: 40 });
  await write('\x1b[31mred\x1b[0m <b>&\x1b[1;7mINV\x1b[0m');
  const pal = buildPalette({ red: '#ff0000', foreground: '#ccc', background: '#111' });
  const html = rowsToHtml(term.buffer.active, 0, 1, pal, { foreground: '#ccc', background: '#111' });
  assert.match(html, /<span style="color:#ff0000;">red<\/span>/);
  assert.match(html, / &lt;b&gt;&amp;/);
  assert.match(html, /<span style="color:#111;background:#ccc;font-weight:600;">INV<\/span>/);
});

test('render reports whether anything changed', async () => {
  const { r, write } = setup();
  await write('hello');
  assert.strictEqual(r.render(), true);
  assert.strictEqual(r.render(), false);
  await write('!');
  assert.strictEqual(r.render(), true);
});

// ---- Claude Code input box (#144) ------------------------------------------
const RULE = '─'.repeat(36);
function claudeScreen(promptLine, { rounded = false } = {}) {
  const top = rounded ? `╭${'─'.repeat(34)}╮` : RULE;
  const bot = rounded ? `╰${'─'.repeat(34)}╯` : RULE;
  return ['● Done. Tests pass.', '', '✻ Pollinating… (21s · thinking)', '', top, promptLine, bot,
    '  ⏵⏵ auto mode on · esc to interrupt'].join('\r\n');
}
async function renderScreen(text) {
  const { r, write } = setup({ cols: 40, rows: 12 });
  const statuses = [];
  r.onStatus = (s) => statuses.push(s);
  await write(text);
  r.render();
  return { r, shown: shown(r), status: r.status, statuses };
}

test('an empty Claude input box is hidden; its status line is reported', async () => {
  const { shown: s, status } = await renderScreen(claudeScreen('> '));
  assert.deepStrictEqual(s, ['● Done. Tests pass.', '', '✻ Pollinating… (21s · thinking)']);
  assert.strictEqual(status, '⏵⏵ auto mode on · esc to interrupt');
});

test('a draft in the box keeps it visible', async () => {
  const { shown: s, status } = await renderScreen(claudeScreen('> fix the flaky test'));
  assert.ok(s.includes('> fix the flaky test'));
  assert.ok(s.includes(RULE));
  assert.strictEqual(status, '');
});

test('dim placeholder text counts as empty', async () => {
  const { shown: s } = await renderScreen(claudeScreen('> \x1b[2mTry "refactor utils"\x1b[0m'));
  assert.ok(!s.some((l) => l.includes('Try')));
});

test('the rounded box variant is recognised', async () => {
  const { shown: s, status } = await renderScreen(claudeScreen('│ >                                │', { rounded: true }));
  assert.ok(!s.some((l) => l.includes('╭') || l.includes('╰')));
  assert.strictEqual(status, '⏵⏵ auto mode on · esc to interrupt');
});

test('rules in ordinary output are left alone', async () => {
  const { shown: s, status } = await renderScreen(['PS C:\> Write-Output', RULE, 'heading', RULE, 'PS C:\> '].join('\r\n'));
  assert.ok(s.includes('heading'));
  assert.strictEqual(status, '');
});

test('the status clears when the box goes away', async () => {
  const { r, write } = setup({ cols: 40, rows: 12 });
  const statuses = [];
  r.onStatus = (s) => statuses.push(s);
  await write(claudeScreen('> '));
  r.render();
  await write('\x1b[2J\x1b[HPS C:\> ');
  r.render();
  assert.deepStrictEqual(statuses, ['⏵⏵ auto mode on · esc to interrupt', '']);
});

// ---- Linked composer ---------------------------------------------------------
const { composerEdit, plainPunct, cursorOffset, readShellInput, readClaudeInput } = require('../public/chat-view.js');

test('composerEdit: DEL back to the common prefix, then type the rest', () => {
  assert.strictEqual(composerEdit('', 'ls'), 'ls');
  assert.strictEqual(composerEdit('ls', 'ls -la'), ' -la');
  assert.strictEqual(composerEdit('cd Hearth', 'cd hearth'), '\x7f'.repeat(6) + 'hearth');
  assert.strictEqual(composerEdit('echo 😀x', 'echo 😀'), '\x7f');
  assert.strictEqual(composerEdit('abc', 'abc'), '');
  assert.strictEqual(composerEdit('abc', ''), '\x7f\x7f\x7f');
});

test('plainPunct undoes iOS smart punctuation', () => {
  assert.strictEqual(plainPunct('git log —oneline “x” ‘y’ a…b c'), 'git log --oneline "x" \'y\' a...b c');
});

function wr(term, s) { return new Promise((res) => term.write(s, res)); }

test('readShellInput reads the line after the prompt up to the cursor, across wraps', async () => {
  const term = new Terminal({ cols: 20, rows: 6, allowProposedApi: true });
  await wr(term, 'old output\r\n$ ');
  const promptLen = cursorOffset(term.buffer.active, term.cols);
  assert.strictEqual(promptLen, 2);
  await wr(term, 'cd hea');
  assert.strictEqual(readShellInput(term.buffer.active, term.cols, promptLen), 'cd hea');
  await wr(term, 'rthbay/ '); // a completion, with the trailing space zsh adds
  assert.strictEqual(readShellInput(term.buffer.active, term.cols, promptLen), 'cd hearthbay/ ');
  await wr(term, 'and-a-long-tail-that-wraps');
  assert.strictEqual(readShellInput(term.buffer.active, term.cols, promptLen), 'cd hearthbay/ and-a-long-tail-that-wraps');
  // History recall: the shell erases the line and redraws it.
  await wr(term, '\r\x1b[K$ git status');
  assert.strictEqual(readShellInput(term.buffer.active, term.cols, promptLen), 'git status');
  // Completion candidates listed below, prompt redrawn: still reads the line.
  await wr(term, '\r\nfoo  bar\r\n$ git st');
  assert.strictEqual(readShellInput(term.buffer.active, term.cols, promptLen), 'git st');
});

test('readShellInput: a wrapped prompt whose continuation row loses isWrapped (ConPTY redraw)', async () => {
  const term = new Terminal({ cols: 20, rows: 6, allowProposedApi: true });
  await wr(term, 'PS C:\\a-long\\folder\\x> '); // 23 cells: wraps onto row 2
  const b = term.buffer.active;
  const promptLen = cursorOffset(b, term.cols);
  assert.strictEqual(promptLen, 23);
  const startRow = b.baseY + b.cursorY - Math.floor(promptLen / term.cols);
  await wr(term, 'ech');
  assert.strictEqual(readShellInput(b, term.cols, promptLen, startRow), 'ech');
  // PSReadLine after Tab, through ConPTY: the row is repainted with cursor
  // positioning -- no wrap flag any more, the prompt's tail blanked.
  await wr(term, '\x1b[2;1H\x1b[K\x1b[2;4Hecho');
  assert.strictEqual(b.getLine(b.baseY + b.cursorY).isWrapped, false);
  assert.strictEqual(readShellInput(b, term.cols, promptLen), null, 'the isWrapped walk alone loses the line');
  assert.strictEqual(readShellInput(b, term.cols, promptLen, startRow), 'echo');
});

const RULE30 = '─'.repeat(30);
test('readClaudeInput: text in the box, the rows drawn under it, empty when only a placeholder', async () => {
  const term = new Terminal({ cols: 30, rows: 10, allowProposedApi: true });
  await wr(term, `reply\r\n${RULE30}\r\n❯ \x1b[2mTry "fix lint"\x1b[22m\r\n${RULE30}\r\n  ⏵⏵ auto mode on (shift+tab to cycle)`);
  let r = readClaudeInput(term.buffer.active, term.rows);
  assert.strictEqual(r.text, '');
  await wr(term, `\x1b[2J\x1b[H${RULE30}\r\n❯ /cl\r\n${RULE30}\r\n  /clear     Clear history\r\n  /cost      Show cost`);
  r = readClaudeInput(term.buffer.active, term.rows);
  assert.strictEqual(r.text, '/cl');
  assert.deepStrictEqual(r.below.map((s) => s.trim()), ['/clear     Clear history', '/cost      Show cost']);
  await wr(term, `\x1b[2J\x1b[H${RULE30}\r\n❯ line one\r\n  line two\r\n${RULE30}\r\n`);
  assert.strictEqual(readClaudeInput(term.buffer.active, term.rows).text, 'line one\nline two');
  await wr(term, '\x1b[2J\x1b[H$ no box here');
  assert.strictEqual(readClaudeInput(term.buffer.active, term.rows), null);
});

test('parseSuggestMenu: Claude "/" menu with wrapped descriptions', () => {
  const { parseSuggestMenu } = require('../public/chat-view.js');
  const m = parseSuggestMenu([
    '  ❯ /cd                      Move this session to a new working directory',
    '    /copy                    Copy the last response to clipboard',
    '                             (/copy 2 for the one before)',
    '    /clear                   Start a new session',
  ]);
  assert.equal(m.selected, 0);
  assert.deepEqual(m.items.map((i) => i.label), ['/cd', '/copy', '/clear']);
  assert.equal(m.items[1].desc, 'Copy the last response to clipboard (/copy 2 for the one before)');
});

test('parseSuggestMenu: needs a selection marker', () => {
  const { parseSuggestMenu } = require('../public/chat-view.js');
  assert.equal(parseSuggestMenu(['Here is some reply text', '  indented line']), null);
  assert.equal(parseSuggestMenu([]), null);
  const m = parseSuggestMenu(['    @src/a.js', '  ❯ @src/b.js']);
  assert.equal(m.selected, 1);
  assert.equal(m.items[1].label, '@src/b.js');
});

test('readClaudeInput: menu drawn above the box (fullscreen Claude)', () => {
  const t = new Terminal({ cols: 60, rows: 12, allowProposedApi: true });
  const rule = '─'.repeat(60);
  const lines = ['', '', '', '', '  ❯ /cd       Move session', '    /copy     Copy reply', rule, '❯ /c', rule, '  ⏵⏵ auto mode on (shift+tab to cycle)'];
  return new Promise((res) => t.write(lines.join('\r\n'), res)).then(() => {
    const r = require('../public/chat-view.js').readClaudeInput(t.buffer.active, t.rows);
    assert.equal(r.text, '/c');
    assert.deepEqual(r.menu.items.map((i) => i.label), ['/cd', '/copy']);
    assert.equal(r.menu.selected, 0);
  });
});

test('filterCommands: prefix, then word/namespace prefix, then substring', () => {
  const { filterCommands } = require('../public/chat-view.js');
  const L = ['clear', 'compact', 'code-review:code-review', 'anthropic-skills:chrome-browser', 'claude-in-chrome', 'security-review'].map((name) => ({ name }));
  assert.deepEqual(filterCommands(L, 'co').map((c) => c.name), ['compact', 'code-review:code-review']);
  assert.deepEqual(filterCommands(L, 'chr').map((c) => c.name), ['anthropic-skills:chrome-browser', 'claude-in-chrome']);
  assert.deepEqual(filterCommands(L, 'view').map((c) => c.name), ['code-review:code-review', 'security-review']);
  assert.equal(filterCommands(L, '').length, L.length);
  assert.equal(filterCommands(L, '', 2).length, 2);
  assert.deepEqual(filterCommands(L, 'zzz'), []);
});

test('readClaudeInput: a draft word-wrapped at phone width reads back as one line', () => {
  const { readClaudeInput, joinWrapped } = require('../public/chat-view.js');
  const t = new Terminal({ cols: 39, rows: 8, allowProposedApi: true });
  const rule = '─'.repeat(39);
  const rows = ['', rule, '❯ fast typing over a slow link plus', '  more words here', rule, '  ⏵⏵ auto mode on'];
  return new Promise((res) => t.write(rows.join('\r\n'), res)).then(() => {
    assert.equal(readClaudeInput(t.buffer.active, t.rows).text, 'fast typing over a slow link plus more words here');
    // A short row followed by a word that would have fit is a real newline.
    assert.equal(joinWrapped(['first line', 'second'], 37), 'first line\nsecond');
    // A word cut at the edge rejoins without a space.
    assert.equal(joinWrapped(['a'.repeat(37), 'bcd'], 37), 'a'.repeat(37) + 'bcd');
  });
});

test('findPaths: file references, not versions, hosts or URLs', () => {
  const { findPaths, linkSpans } = require('../public/chat-view.js');
  const got = (s) => findPaths(s).map((m) => m.path);
  assert.deepEqual(got('see e2e/fixtures/board.kicad_pcb and part.stl:3'), ['e2e/fixtures/board.kicad_pcb', 'part.stl:3']);
  assert.deepEqual(got('at /abs/x/y.ts:12:3, ~/p/q.md, ./r/s.py, ../t.json'), ['/abs/x/y.ts:12:3', '~/p/q.md', './r/s.py', '../t.json']);
  assert.deepEqual(got('e.g. v1.2 example.com https://x.com/a.js node.js'), []);
  // A path the terminal hard-wrapped at the edge is one link.
  const spans = linkSpans(['  Full path: /Users/me/dev/proj/e2e/fix', 'tures/board.kicad_pcb'], 39);
  assert.equal(spans[0][0].path, '/Users/me/dev/proj/e2e/fixtures/board.kicad_pcb');
});

test('findPaths: Windows paths (drive, backslashes), wrapped too', () => {
  const { findPaths, linkSpans } = require('../public/chat-view.js');
  const got = (s) => findPaths(s).map((m) => m.path);
  assert.deepEqual(got('Read C:\\Users\\me\\proj\\package.json then src\\a.ts:12'), ['C:\\Users\\me\\proj\\package.json', 'src\\a.ts:12']);
  assert.deepEqual(got('at D:/w/board.kicad_pcb and .\\x\\y.py'), ['D:/w/board.kicad_pcb', '.\\x\\y.py']);
  assert.deepEqual(got('e.g. v1.2 https://x.com/a.js C: drive'), []);
  // Claude Code wraps a long path at the screen edge (42 columns here).
  const spans = linkSpans(['  Full path: C:\\Users\\you\\hearthbay-chat', '  \\e2e\\fixtures\\board.kicad_pcb'], 42);
  assert.equal(spans[0][0].path, 'C:\\Users\\you\\hearthbay-chat\\e2e\\fixtures\\board.kicad_pcb');
  assert.equal(spans[1][0].path, 'C:\\Users\\you\\hearthbay-chat\\e2e\\fixtures\\board.kicad_pcb');
});

test('linkSpans: a wrapped path glued to a label ("file:/...") and a wrapped Windows path both join', () => {
  const { linkSpans } = require('../public/chat-view.js');
  const one = (a, b) => (linkSpans([a, b], 39)[0] || []).map((x) => x.path);
  assert.deepEqual(one('see file:/Users/me/dev/proj/e2e/fixture', 's/board.kicad_pcb'), ['/Users/me/dev/proj/e2e/fixtures/board.kicad_pcb']);
  assert.deepEqual(one('  Path: C:\\Users\\me\\dev\\proj\\e2e\\fixtur', 'es\\board.kicad_pcb'), ['C:\\Users\\me\\dev\\proj\\e2e\\fixtures\\board.kicad_pcb']);
});

test('linkSpans: a line the terminal wrapped, ending mid-row, joins nothing onto the next', () => {
  const { linkSpans } = require('../public/chat-view.js');
  const cols = 43;
  const a = 'Real: lib/netguard.js:242-246 and e2e/fixtures/preview/index.html'; // 66: ends at col 23 of row 2
  const sp = linkSpans([a, 'Missing: docs/x.md', 'Web: https://example.com/docs and http://localhost:5173/', 'george@mac hearthbay %'], cols);
  assert.deepStrictEqual(sp[0].map((x) => x.path), ['lib/netguard.js:242-246', 'e2e/fixtures/preview/index.html']);
  assert.deepStrictEqual(sp[2].map((x) => x.url), ['https://example.com/docs', 'http://localhost:5173/']);
});

// A sign-in address that is broken by itself, 9 rows of 45 (#195).
const SIGNIN = `https://oidc.us-east-1.amazonaws.com/authorize?response_type=code&client_id=Zm9vYmFyYmF6cXV4&redirect_uri=http%3A%2F%2F127.0.0.1%3A43535%2Foauth%2Fcallback&state=0f6d2b1e-6a0b-4d55-9d3c-1d2f3a4b5c6d&code_challenge_method=S256&scopes=sso%3Aaccount%3Aaccess&code_challenge=${'aB3_'.repeat(26)}Zq`;
const broken = (url, cols, indent = '') => url.match(new RegExp(`.{1,${cols - indent.length}}`, 'g')).map((r) => indent + r);
const hrefs = (html) => [...html.matchAll(/<a class="web-link" href="([^"]*)"[^>]*>(.*?)<\/a>/g)].map((m) => [decode(m[1]), decode(m[2]).trim()]);

test('an address of several rows is whole in every row that is drawn, also where the history ends in it', async () => {
  const cols = 45;
  for (const indent of ['', '  ']) {
    const rows = broken(SIGNIN, cols, indent);
    assert.ok(rows.length >= 8);
    // How many lines came after it decides which of its rows are history already.
    for (let after = 0; after < 14; after++) {
      const { term, r, write } = setup({ cols, rows: 10 });
      await write(`${lines(4)}\r\nOpen this page:\r\n${rows.join('\r\n')}\r\n\r\n`);
      r.render();
      if (after) { await write(lines(after)); r.render(); }
      const got = [...r.historyEl.children.map((c) => c.innerHTML), ...r.liveEl.innerHTML.split('</div>')].flatMap(hrefs);
      // Printed in one go, part of it can be history before the rest is seen.
      assert.deepStrictEqual(got, rows.map((t) => [SIGNIN, t.trim()]), `after ${after}, indent ${indent.length}`);
      term.dispose();
    }
  }
  // Wrapped by the terminal: one line, one link.
  const { r, write } = setup({ cols, rows: 24 });
  await write(`Open ${SIGNIN} now\r\n$ `);
  r.render();
  assert.deepStrictEqual(hrefs(r.liveEl.innerHTML), [[SIGNIN, SIGNIN]]);
});

test('an address of several rows: the terminal has the same link for each, or none when its end is off the screen', async (t) => {
  const { TermLinks, pickLinks } = require('../public/file-links.js');
  const { screenSpans, logicalLines } = require('../public/chat-view.js');
  const self0 = globalThis.self; // where file-links.js finds the finders on a page
  globalThis.self = { HearthChat: require('../public/chat-view.js') };
  t.after(() => { globalThis.self = self0; });
  const cols = 45, rows = broken(SIGNIN, cols);
  const { term, write } = setup({ cols, rows: 30 });
  await write(`\x1b[?1049h\x1b[HOpen this page:\r\n${rows.join('\r\n')}\r\n\r\nThen enter the code:`);
  const buf = term.buffer.active;
  const all = screenSpans(term, buf, logicalLines(buf, 0, 30));
  const box = (l) => pickLinks(l.found, l.longer, () => null).filter((x) => x.url).map((x) => [x.url, x.from, x.to]);
  for (let y = 0; y < 30; y++) {
    const want = y >= 1 && y <= rows.length ? [[SIGNIN, 0, rows[y - 1].length]] : [];
    assert.deepStrictEqual(all[y].filter((x) => x.url).map((x) => [x.url, x.from, x.to]), want, `${y}`);
    // One row, as under a mouse, and the rows from here on, as under a finger.
    assert.deepStrictEqual(box(TermLinks.prototype.lines.call({ term }, y, y + 1)[0]), want, `row ${y}`);
    assert.deepStrictEqual(box(TermLinks.prototype.lines.call({ term }, y, 30)[0]), want, `rows from ${y}`);
  }
  // The longest there can be, asked for one row at a time.
  const long = `https://a.example.com/x?t=${'aB3'.repeat(1000)}`.slice(0, 2048);
  const big = setup({ cols, rows: 60 });
  await big.write(`\x1b[?1049h\x1b[H${broken(long, cols).join('\r\n')}\r\n`);
  for (const y of [0, 1, 20, 45]) assert.deepStrictEqual(box(TermLinks.prototype.lines.call({ term: big.term }, y, y + 1)[0]).map((x) => x[0]), [long], `${y}`);
  // Scrolled so that its end is below the screen, or its first row above it.
  const low = setup({ cols, rows: 6 });
  await low.write(`\x1b[?1049h\x1b[Hhttps://x.dev/a\r\n${rows.slice(0, 5).join('\r\n')}`);
  assert.deepStrictEqual(screenSpans(low.term, low.term.buffer.active, logicalLines(low.term.buffer.active, 0, 6)).map((l) => l.filter((x) => x.url).map((x) => x.url)), [['https://x.dev/a'], [], [], [], [], []]);
  // xterm gives the first row when asked for the one below the last.
  assert.deepStrictEqual([0, 1, 5].map((y) => box(TermLinks.prototype.lines.call({ term: low.term }, y, y + 1)[0]).map((x) => x[0])), [['https://x.dev/a'], [], []]);
  await low.write(`\x1b[2J\x1b[H${rows.slice(-4).join('\r\n')}\r\n`);
  assert.deepStrictEqual(screenSpans(low.term, low.term.buffer.active, logicalLines(low.term.buffer.active, 0, 6)).flat().filter((x) => x.url), []);
});

test('a narrower alternate screen: nothing from past the edge gets into a wrapped line', async () => {
  const term = new Terminal({ cols: 41, rows: 5, allowProposedApi: true });
  const put = (s) => new Promise((r) => term.write(s, r));
  const line = `see /${'abcdefghij'.repeat(6)}/x.stl`;
  term.onResize(() => trimAlternate(term));
  await put(`\x1b[?1049h\x1b[H${line}`);
  term.resize(40, 5);
  await put(`\x1b[H${line}\x1b[K`); // tmux draws it again at the new width
  const read = () => rowsText(term.buffer.active, 0, 2);
  assert.strictEqual(read(), line);
  term.resize(60, 5);
  await put(`\x1b[H\x1b[J${line}`);
  assert.strictEqual(read(), line);
});

test('readClaudeInput: a placeholder under a drawn cursor is no draft; one letter under it is', async () => {
  const rule = '─'.repeat(30);
  const read = async (row) => {
    const term = new Terminal({ cols: 30, rows: 8, allowProposedApi: true });
    await new Promise((ok) => term.write(`${rule}\r\n${row}\r\n${rule}\r\n  auto mode on`, ok));
    return readClaudeInput(term.buffer.active, term.rows).text;
  };
  assert.strictEqual(await read('\u276f \x1b[7mT\x1b[27m\x1b[2mry "fix it"\x1b[22m'), '');
  assert.strictEqual(await read('\u276f \x1b[2mTry "fix it"\x1b[22m'), '');
  assert.strictEqual(await read('\u276f \x1b[7mT\x1b[27m'), 'T');
  assert.strictEqual(await read('\u276f \x1b[7mT\x1b[27mry'), 'Try');
});

test('rows that only count as wrapped stay rows; text that goes on is joined', async () => {
  const { logicalLines, continues } = require('../public/chat-view.js');
  const { term, write } = setup({ cols: 41, rows: 12 });
  const rule = '─'.repeat(41);
  // Every row printed through the edge, as Windows' console repaints them.
  const rows = ['  ⎿  Current renderer: fullscreen. Usage:', '     /tui <classic|fullscreen>', '', '❯ /tui classic', '  ⎿  Already using the classic renderer.', '', rule, '❯ ', rule, '  ⏵⏵ auto mode on (shift+tab to cycle)'];
  await write(rows.map((l) => l.padEnd(41)).join(''));
  const b = term.buffer.active;
  assert.ok(b.getLine(1).isWrapped && b.getLine(7).isWrapped, 'the stand-in works');
  assert.deepStrictEqual(logicalLines(b, 0, 10), rows.map((_, i) => [i, i + 1]));
  // Real wraps: in a word, at a space on either side, a wide character that
  // did not fit, a rule longer than the screen.
  for (const text of ['x'.repeat(60), `${'x'.repeat(40)} yy`, `${'x'.repeat(41)} yy`, `${'x'.repeat(40)}漢字`, '─'.repeat(60)]) {
    await write(`\x1bc${text}`);
    assert.ok(continues(term.buffer.active, 1), JSON.stringify(text));
  }
});

test('an input box glued to the rows around it is hidden all the same', async () => {
  const { r, write } = setup({ cols: 30, rows: 8 });
  r.hideInputBox = true;
  const rule = '─'.repeat(30);
  await write(['hello', '', '', rule, '❯ ', rule, '  ⏵⏵ auto mode on'].map((l) => l.padEnd(30)).join('') + '\x1b[5;3H');
  r.render();
  assert.match(r.liveEl.innerHTML, /hello/);
  assert.doesNotMatch(r.liveEl.innerHTML, /─|❯/);
});

// Claude Code writes labels into the upper rule of its box: the effort
// ("ultracode"), the session's name.
const labelled = (label, cols) => '─'.repeat(cols - label.length - 3) + ` ${label} ─`;

test('readClaudeInput: a box with a label in its upper rule', async () => {
  for (const [label, cols] of [['ultracode', 42], ['ultracode', 80], ['my session ── ultracode', 42], ['a session name that is long', 31]]) {
    const read = async (draft, bottom = '─'.repeat(cols)) => {
      const term = new Terminal({ cols, rows: 12, allowProposedApi: true });
      await wr(term, ['● Done.', '', labelled(label, cols), '❯\u00a0' + draft, bottom, '  ⏵⏵ auto mode on (shift+tab to cycle)'].join('\r\n') + '\x1b[4;3H');
      return readClaudeInput(term.buffer.active, term.rows);
    };
    assert.strictEqual((await read('')).text, '', `${label} at ${cols}`);
    assert.strictEqual((await read('fix it')).text, 'fix it');
    assert.strictEqual(await read('', 'no rule under it'), null);
  }
});

test('an empty box with a labelled upper rule is hidden, label and all', async () => {
  const { shown: s, status } = await renderScreen(['● Done.', '', labelled('ultracode', 36), '❯ ', RULE, '  ⏵⏵ auto mode on'].join('\r\n'));
  assert.deepStrictEqual(s, ['● Done.']);
  assert.strictEqual(status, '⏵⏵ auto mode on');
});

test('a titled rule in ordinary output is no input box', async () => {
  const { shown: s } = await renderScreen([labelled('Results', 36), 'heading', RULE, '$ '].join('\r\n'));
  assert.ok(s.includes('heading'));
});

test('readClaudeInput: a draft longer than its box shows its end, and says so', async () => {
  // As Claude Code 2.1 draws it on a phone with the keyboard up.
  const term = new Terminal({ cols: 41, rows: 10, allowProposedApi: true });
  const rows = ['● Done.', '─── ↑ 17 more ───────────────────────────', '  word080 word081 word082 word083', '  word084 word085 word086 word', '─'.repeat(41), '  ⏵⏵ auto mode on (shift+tab to cycle)'];
  await wr(term, rows.join('\r\n') + '\x1b[4;31H');
  const r = readClaudeInput(term.buffer.active, term.rows);
  assert.strictEqual(r.cut, true);
  assert.strictEqual(r.text.replace(/\s+/g, ' '), 'word080 word081 word082 word083 word084 word085 word086 word');
  await wr(term, '\x1b[2J\x1b[H' + ['● Done.', labelled('ultracode', 41), '❯ hi', '─'.repeat(41)].join('\r\n') + '\x1b[3;5H');
  assert.ok(!readClaudeInput(term.buffer.active, term.rows).cut);
});

test('readClaudeInput: the other ways Claude Code draws a scrolled box', async () => {
  // Captured from 2.1.358: a recalled message, and the caret moved up in a draft.
  const end = '─'.repeat(42);
  const read = async (top, first, bottom) => {
    const term = new Terminal({ cols: 42, rows: 10, allowProposedApi: true });
    await wr(term, ['● Done.', top.padEnd(42, '─'), first, '  word040 word041 word042 word043', bottom.padEnd(42, '─'), '  ⏵⏵ auto mode on (shift+tab to cycle)'].join('\r\n') + '\x1b[4;5H');
    const { cut, cutEnd, hidden, text } = readClaudeInput(term.buffer.active, term.rows) || {};
    return [cut, cutEnd, hidden, /^word036 .*word043$/s.test(text)];
  };
  const mid = '  word036 word037 word038 word039';
  assert.deepStrictEqual(await read('─── ↑ 9 more ', mid, '─── ↓ 7 more '), [true, true, 16, true]);
  assert.deepStrictEqual(await read('─── History 3/3 · ↑ 6 more lines ', mid, end), [true, false, 6, true]);
  assert.deepStrictEqual(await read('─── History 3/3 · ↑ 1 more line ', mid, '─── ↓ 5 more lines '), [true, true, 6, true]);
  assert.deepStrictEqual(await read(end, '❯ word036 word037 word038 word039', '─── ↓ 6 more '), [true, true, 6, true]);
  assert.deepStrictEqual(await read(end, '❯ word036 word037 word038 word039', end), [false, false, 0, true]);
});
