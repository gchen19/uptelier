// The settings agents let one pick from, read off their real screens
// (public/picker.js). Claude Code 2.1.358 as text, at 41, 56 and 110 columns;
// OpenCode 2.6.7 replayed from what it wrote, at 41 and 110.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { Terminal } = require('@xterm/headless');
const P = require('../public/picker.js');
const AG = require('../public/agents.js');

const FX = path.join(__dirname, 'fixtures', 'agents');
const CLAUDE = JSON.parse(fs.readFileSync(path.join(FX, 'claude-2.1.358-pickers.json'), 'utf8'));
const claude = (name) => P.claude(['❯ earlier', '', ...CLAUDE[name]]);
const names = (p) => p.options.map((o) => (o.selected ? '>' : '') + (o.current ? '*' : '') + o.label);
const labels = (p) => p.actions.map((a) => a.label).join();
const ALL = ['low', 'medium', 'high', 'xhigh', 'max'];

async function replay(name, step, cols) {
  const raw = fs.readFileSync(path.join(FX, `${name}.raw`));
  const { end } = JSON.parse(fs.readFileSync(path.join(FX, `${name}.marks.json`), 'utf8')).find((m) => m.step === step);
  const t = new Terminal({ cols, rows: 36, allowProposedApi: true });
  await new Promise((ok) => t.write(raw.subarray(0, end), ok));
  return t;
}
const opencode = async (step, cols = 41) => {
  const t = await replay(cols === 41 ? 'opencode-2.6-pickers' : 'opencode-2.6-pickers-wide', step, cols);
  return P.opencode(t.buffer.active, t.rows, AG.rowCells);
};

test('claude /effort: one level with arrows, or a scale, reads the same', () => {
  for (const [name, value] of [['effort', 'medium'], ['effort 56', 'medium'], ['effort max', 'max'], ['effort wide', 'max'], ['effort low', 'low']]) {
    const p = claude(name);
    assert.strictEqual(p.title, 'Effort', name);
    assert.deepStrictEqual([p.level.value, p.level.values], [value, ALL], name);
    assert.deepStrictEqual(p.toggles.map((t) => [t.label, t.key]), [['Ultracode', '\t']], name);
  }
  assert.strictEqual(claude('effort').toggles[0].on, false);
  assert.strictEqual(claude('effort wide').toggles[0].on, true);
  assert.strictEqual(claude('effort wide').toggles[0].desc, 'Dynamic workflows on every task');
});

test('claude /effort: the buttons say what the keys do now', () => {
  assert.strictEqual(labels(claude('effort')), 'Save as default,This session only,Cancel');
  const max = claude('effort max');
  assert.strictEqual(labels(max), 'This session only,Cancel');
  assert.strictEqual(max.actions[0].key, '\r');
  assert.match(max.about, /^May use excessive tokens .* hardest tasks\.$/);
});

test('claude /effort: no arrow on a side, nothing more on offer there', () => {
  const low = ['▔'.repeat(41), '  Effort', '', '                 ‹ high', '', '  ←/→ to adjust · enter to save · esc to cancel'];
  assert.deepStrictEqual(P.claude(low).level.values, ['low', 'medium', 'high']);
});

test('claude /model: wrapped columns, the one in use, the effort that goes with it', () => {
  const p = claude('model');
  assert.deepStrictEqual(names(p), ['>*Default (recommended)', 'Opus', 'Fable', 'Sonnet', 'Haiku']);
  assert.strictEqual(p.options[0].desc, 'Use the default model (currently Opus 5.6)');
  assert.deepStrictEqual([p.level.name, p.level.value, p.pick], ['Effort', 'medium', false]);
  assert.deepStrictEqual(names(claude('model other')), ['Default (recommended)', 'Opus', 'Fable', '>Sonnet', '*Haiku']);
  assert.match(claude('model wide').options[4].desc, /^Haiku 5\.5 · Fastest .* over 100k\)$/);
  const short = claude('model short');
  assert.deepStrictEqual([names(short), short.more, short.up], [['Fable', 'Sonnet', '>Haiku'], true, true]);
});

test('claude /model: Ultracode, which it only tells about, is a switch for later', () => {
  const sw = (name) => claude(name).toggles.map((t) => [t.label, t.on, t.later]);
  // At 41, 60 and 100 columns: the row wraps anywhere.
  for (const name of ['model ultracode', 'model ultracode max', 'model ultracode 60', 'model ultracode wide', 'model ultracode low']) {
    assert.deepStrictEqual(sw(name), [['Ultracode', true, true]], name);
    assert.doesNotMatch(claude(name).about, /Ultracode|[·↓]/, name);
  }
  for (const name of ['model', 'model ultracode wide off', 'model ultracode low off']) assert.deepStrictEqual(sw(name), [['Ultracode', false, true]], name);
  // (43 columns: no room for more on that row, and none below it.)
  const at = (cols, ...end) => P.claude(['❯ earlier', '', '▔'.repeat(cols), ...CLAUDE['model ultracode low'].slice(1, -2), ...end]).toggles.map((t) => t.on);
  const row = '  ◐ Medium effort (default) ←/→ to adjust';
  assert.deepStrictEqual([at(43, `${row} ↓`), at(44, row), at(45, `${row}   ↓`), at(43, row, '', '  s to use this session only · enter to')], [[], [], [false], [false]]);
  assert.match(claude('model ultracode max').about, /^\$4\/\$20 per Mtok May use excessive tokens/);
  // Its row is out of view, or ends in the middle of it: not known.
  assert.deepStrictEqual(sw('model ultracode cut'), []);
  const low = CLAUDE['model ultracode low'];
  assert.deepStrictEqual(P.claude(['❯ earlier', '', ...low.slice(0, -1)]).toggles, []);
  // In /effort it is Claude's own.
  assert.deepStrictEqual(claude('effort').toggles.map((t) => [t.key, !!t.later]), [['\t', false]]);
});

// The card itself, over a stand-in for that dialog. As much of a page as it uses:
class El {
  constructor(tag) { this.tag = tag; this.children = []; this.dataset = {}; this.attrs = {}; this.hidden = false; this.text = ''; this.known = {}; this.scrollTop = 0; this.offsetTop = 0; this.classList = { toggle() {} }; }
  get textContent() { return this.children.length ? this.children.map((c) => c.textContent).join('') : this.text; }
  set textContent(s) { this.children = []; this.text = s; }
  setAttribute(k, v) { this.attrs[k] = v; }
  getAttribute(k) { return this.attrs[k]; }
  removeAttribute(k) { delete this.attrs[k]; }
  append(...all) { this.children.push(...all); }
  replaceChildren(...all) { this.children = all; }
  addEventListener() {}
  blur() {}
  get step() { return [new El('button'), new El('span'), new El('button')]; }
  querySelector(c) {
    const own = this.children.flatMap((x) => [x, ...x.children, ...x.children.flatMap((y) => y.children)]).find((x) => `.${x.className}` === c);
    return own || (this.known[c] = this.known[c] || Object.assign(new El('div'), c === '.pk-step' ? { children: this.step } : {}));
  }
  querySelectorAll(c) { const k = { '[data-pk]': 'pk', '[data-level]': 'level' }[c]; return this.children.filter((x) => x.dataset[k] !== undefined); }
}
// then: the screen after the key that confirms (null: the box is back).
function modelCard(name, then = () => null) {
  global.document = { createElement: (t) => new El(t), activeElement: null };
  const log = [];
  let screen = CLAUDE[name];
  const read = () => (screen ? P.claude(['❯ earlier', '', ...screen]) : null);
  const el = new El('div');
  el.hidden = true;
  const card = P.create(el, {
    read, online: () => true, toast: (t) => log.push(`toast: ${t}`),
    type: (k) => { log.push(JSON.stringify(k)); screen = then(k, screen); return true; },
    later: (on) => { log.push(`asked: ${on}`); return () => log.push(`later: ${on}`); },
  });
  card.show(read());
  const sw = () => el.querySelector('.pk-switches').children[0];
  return {
    log, card,
    is: () => sw().getAttribute('aria-checked'),
    flip: async () => { card.tap(sw()); await new Promise((r) => setTimeout(r, 20)); },
    press: (label) => card.tap(el.querySelector('.pk-end').children.find((b) => b.textContent === label)),
    shows: (n) => { screen = CLAUDE[n]; card.show(read()); },
  };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('the card of /model: its Ultracode switch waits for the button that confirms', async () => {
  for (const [label, key] of [['Save as default', '"\\r"'], ['This session only', '"s"']]) {
    const c = modelCard('model');
    assert.strictEqual(c.is(), 'false');
    await c.flip();
    assert.deepStrictEqual([c.is(), c.log], ['true', []], 'a tap sends nothing');
    c.press(label);
    await sleep(300);
    assert.deepStrictEqual(c.log, [key, 'asked: true'], 'not before the dialog is gone');
    await sleep(700);
    assert.deepStrictEqual(c.log, [key, 'asked: true', 'later: true']);
  }
  const off = modelCard('model ultracode');
  await off.flip();
  off.press('This session only');
  await sleep(900);
  assert.deepStrictEqual(off.log, ['"s"', 'asked: false', 'later: false']);
});

test('the card of /model: nothing for later after Cancel, or when it is as it was', async () => {
  const cancel = modelCard('model');
  await cancel.flip();
  cancel.press('Cancel');
  const same = modelCard('model ultracode');
  await same.flip(); await same.flip();
  assert.strictEqual(same.is(), 'true');
  same.press('Save as default');
  await sleep(900);
  assert.deepStrictEqual([cancel.log, same.log], [['"\\u001b"'], ['"\\r"']]);
});

test('the card of /model: the answer to the key that confirms takes long', async () => {
  const late = async (between) => {
    const c = modelCard('model', (k, screen) => screen);
    await c.flip();
    c.press('This session only');
    await sleep(3200);
    assert.ok(c.log.some((l) => /^toast: No answer/.test(l)) && !c.log.includes('later: true'));
    await between(c);
    c.card.show(null);
    return c.log.filter((l) => /^later/.test(l));
  };
  assert.deepStrictEqual(await Promise.all([
    late(async () => {}),
    late(async (c) => { c.press('Cancel'); await sleep(100); }),
    late((c) => c.flip()),
  ]), [['later: true'], [], []]);
});

test('the card of /model: no answer keeps the choice, another terminal drops it', async () => {
  const c = modelCard('model', (k, screen) => screen);
  await c.flip();
  c.press('This session only');
  await sleep(3300);
  assert.deepStrictEqual([c.is(), c.log.length, c.log.some((l) => /^later/.test(l))], ['true', 3, false]);
  // A row or a low screen that doesn't tell leaves the switch as it was.
  c.shows('model ultracode cut');
  assert.strictEqual(c.is(), 'true');
  c.shows('model ultracode');
  await c.flip();
  c.shows('model');
  assert.strictEqual(c.is(), 'false');
  c.card.reset();
  c.shows('model');
  assert.strictEqual(c.is(), 'false');
  c.press('Save as default');
  await sleep(100);
  assert.strictEqual(c.log.filter((l) => /^asked/.test(l)).length, 1);
});

test('claude: what is not such a picker is left to the question card or the screen', () => {
  for (const name of ['theme', 'permissions', 'config']) assert.strictEqual(claude(name), null, name);
  assert.strictEqual(P.claude(['', '─'.repeat(41), '❯ ', '─'.repeat(41), '  ⏵⏵ auto mode on (shift+tab to cycle)']), null);
});

test('opencode: lists with groups, a mark and what is highlighted', async () => {
  const p = await opencode('models');
  assert.deepStrictEqual([p.title, p.search, p.pick, p.more], ['Models', { text: '' }, true, true]);
  assert.strictEqual(names(p)[0], '>*Mock Model');
  assert.deepStrictEqual([p.options[0].head, p.options[1].head], ['Mock', 'Free']);
  assert.strictEqual(names(await opencode('down'))[1].startsWith('>'), true);
  const a = await opencode('agents');
  assert.deepStrictEqual([names(a), a.more], [['>*build', 'plan'], false]);
  assert.match(a.options[1].desc, /^Read-only agent/);
  assert.deepStrictEqual(names(await opencode('variants')), ['>*Default', 'low', 'medium', 'high']);
  assert.strictEqual((await opencode('variants')).search, null);
});

test('opencode: what is typed in its field, where the title was or under it', async () => {
  assert.deepStrictEqual((await opencode('typed')).search, { text: 'nemo' });
  const none = await opencode('none');
  assert.deepStrictEqual([none.search, none.options.length, none.about], [{ text: 'nemozzz' }, 0, 'No results found']);
  const c = await opencode('ctyped');
  assert.deepStrictEqual([c.title, c.search], ['Connect an integration', { text: 'git' }]);
});

test('opencode: over the rest of a wide screen only the dialog is read', async () => {
  const p = await opencode('models', 110);
  assert.deepStrictEqual(p.options.map((o) => o.label), (await opencode('models')).options.map((o) => o.label));
  assert.deepStrictEqual(names(await opencode('agents', 110)), ['>*build', 'plan']);
  assert.strictEqual((await opencode('themes', 110)).options.length, 12);
});

// The list of /models with its footer as given: x -> rows of a column.
async function withFooter(cols, columns) {
  const at = (y, x, s) => `\x1b[${y};${x}H${s}`, on = '\x1b[48;2;20;20;20m', out = '\x1b[48;2;30;30;30m';
  const row = (y, s, fg = '238;238;238', bg = on) => at(y, 2, `${bg}\x1b[38;2;${fg}m${s.padEnd(cols - 2)}\x1b[0m`);
  let s = '\x1b[48;2;5;5;5m\x1b[2J' + row(2, '') + row(3, `    Search models${'esc'.padStart(cols - 23)}`, '128;128;128') + row(4, '')
    + row(5, '\u2503 \u25aa Mock Model') + row(6, '    Other Model') + row(7, '');
  const high = Math.max(...columns.map((c) => c.rows.length));
  for (let k = 0; k < high; k++) {
    let line = '';
    for (const c of columns) line = line.padEnd(4 + c.x) + (c.rows[k] || '');
    s += row(8 + k, line, '128;128;128', out);
  }
  const t = new Terminal({ cols, rows: 24, allowProposedApi: true });
  await new Promise((ok) => t.write(s, ok));
  return P.opencode(t.buffer.active, t.rows, AG.rowCells);
}
test('opencode: what its footer offers, also where it wraps within a word', async () => {
  const keys = (p) => p.actions.map((a) => [a.label, a.key]);
  const want = [['Connect integration', '\x01'], ['Unfavorite', '\x06'], ['Cancel', '\x1b']];
  assert.deepStrictEqual(keys(await withFooter(41, [{ x: 0, rows: ['connect', 'integratio', 'n ctrl+a'] }, { x: 14, rows: ['unfavorite ctrl+f'] }])), want);
  assert.deepStrictEqual(keys(await withFooter(70, [{ x: 0, rows: ['connect integration ctrl+a'] }, { x: 30, rows: ['unfavorite ctrl+f'] }])), want);
  assert.deepStrictEqual(keys(await withFooter(41, [{ x: 0, rows: ['connect', 'provider', 'ctrl+a'] }])), [['Connect provider', '\x01'], ['Cancel', '\x1b']]);
});

test('opencode: no list, no picker; an open one hides its box and its working line', async () => {
  for (const step of ['start', 'esc']) assert.strictEqual(await opencode(step), null, step);
  const h = await opencode('help'); // (words only)
  assert.deepStrictEqual([h.title, h.text.length, h.search, h.actions.map((a) => a.label)], ['Help', 3, null, ['Close']]);
  const oc = AG.byId('opencode');
  const at = async (step) => { const t = await replay('opencode-2.6-pickers', step, 41); return [!!oc.readInput(t.buffer.active, t.rows), oc.hidesWork(AG.screenLines(t.buffer.active, t.rows))]; };
  assert.deepStrictEqual(await at('start'), [true, false]);
  assert.deepStrictEqual(await at('agents'), [false, true]); // (the box can still be seen under it)
  assert.deepStrictEqual(await at('models'), [false, true]);
});

test('a list longer than its window is put together', () => {
  const rows = (s, head = '') => [...s].map((label) => ({ label, head, selected: false }));
  const text = (j) => j && j.rows.map((o) => o.label).join('');
  assert.strictEqual(text(P.join(rows('abcd'), rows('cdef'))), 'abcdef');
  assert.strictEqual(text(P.join(rows('cdef'), rows('abcd'))), 'abcdef');
  assert.strictEqual(P.join(rows('abcd'), rows('bc')).news, 0);
  assert.strictEqual(P.join(rows('abcd'), rows('xyz')), null);
  // A heading out of view is known from before.
  assert.strictEqual(P.join(rows('ab', 'Free'), rows('bc', null)).rows[1].head, 'Free');
  assert.strictEqual(P.join(rows('ab', 'Free'), rows('bc', 'Paid')), null);
});
