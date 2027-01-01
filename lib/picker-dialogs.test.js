// Claude Code's dialogs, read off their screens with the colours (2.1.358 at 41
// and 95 columns; public/picker.js claudeAny). The title is bold, the page that
// is shown has a background, what is said about a row is grey.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { Terminal } = require('@xterm/headless');
const AG = require('../public/agents.js');

const FX = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'agents', 'claude-2.1.358-dialogs.json'), 'utf8'));
const plain = (l) => l.replace(/\x1b\[[0-9;]*m/g, '');
async function read(lines, cols = 41, rows = 40) {
  const t = new Terminal({ cols, rows, allowProposedApi: true });
  await new Promise((ok) => t.write(lines.join('\x1b[0m\r\n'), ok));
  const b = t.buffer.active, text = [];
  for (let y = b.baseY; y < b.baseY + rows; y++) text.push(b.getLine(y).translateToString(true));
  return AG.byId('claude').findPicker(b, rows, text);
}
const card = (name) => read(['\x1b[0m❯ earlier', '', ...FX[name].lines], FX[name].cols);
const tabs = (p) => p.tabs.map((t) => (t.on ? '*' : '') + t.label).join();
const rows = (p) => p.options.map((o) => `${o.selected ? '>' : ''}${o.current ? '*' : ''}${o.label}${o.desc ? ` = ${o.desc}` : ''}`);
const labels = (p) => p.actions.map((a) => a.label).join();

test('every dialog is a card with a title and a way out', async () => {
  for (const name of Object.keys(FX)) {
    const p = await card(name);
    assert.ok(p, name);
    assert.ok(p.title && !/\s{2}/.test(p.title), `${name}: ${p.title}`);
    assert.ok(p.actions.some((a) => a.cancel && a.key === '\x1b'), name);
    assert.ok(p.options.length || (p.text && p.text.length) || p.level || p.step || p.field, `${name}: nothing in it`);
  }
});

test('the classic renderer draws its edge as a rule: the same cards', async () => {
  for (const name of Object.keys(FX)) {
    const lines = FX[name].lines.map((l) => (/^[▔─]{20,}\s*$/.test(plain(l)) ? '─'.repeat(FX[name].cols) : l));
    const now = await read(['\x1b[0m❯ earlier', '', ...lines], FX[name].cols);
    assert.deepStrictEqual(now, await card(name), name);
  }
});

test('/config: pages, a field, names over their values', async () => {
  const p = await card('config');
  assert.strictEqual(tabs(p), 'Status,*Config,Usage,Stats');
  assert.deepStrictEqual(p.search, { text: '', on: true, key: '' });
  assert.deepStrictEqual(rows(p).slice(0, 4), ['Auto-compact = on', 'Auto-compact window = auto (400k tokens) ›', 'Idle compaction = on', 'Continue automatically at usage limit = on']);
  assert.ok(rows(p).includes('Thinking mode = on'), 'a row that is off, in grey');
  assert.deepStrictEqual([p.pick, p.more, labels(p)], [true, true, 'Close']);
  assert.ok(rows(await card('config wide')).includes('Continue automatically at usage limit = on'));
});

test('lists: the one in use, wrapped names, marks, two lists in one', async () => {
  assert.deepStrictEqual(rows(await card('theme')).slice(0, 3), ['Auto (match terminal)', '>*Dark mode', 'Light mode']);
  assert.deepStrictEqual(rows(await card('sandbox')), ['Sandbox commands, with auto-allow', 'Sandbox commands, with regular permissions', '*No sandbox']);
  assert.deepStrictEqual(rows(await card('memory')).map((r) => r.replace(/ = .*/, '')), ['Auto-memory', '>User instructions', 'Project instructions', 'Open auto-memory folder']);
  const p = await card('plugin');
  assert.strictEqual(tabs(p), '*Discover,Installed,Built-in,Marketplaces,Errors');
  assert.deepStrictEqual([p.options[0].tick, p.tapKey, p.search.key], [false, ' ', '/']);
  assert.strictEqual(rows(await card('export'))[1], 'Save to file = Save the conversation to a file in the current directory');
});

test('a name that begins like a key ("Copy to clipboard") is a row, not the keys', async () => {
  // As it is with the second row highlighted: the list is the last there is.
  const p = await read(['▔'.repeat(41), '  \x1b[1mExport conversation\x1b[0m', '', '    Copy to clipboard', '  \x1b[38;2;177;185;249m❯\x1b[0m Save to file', '', '  enter to select · esc to cancel']);
  assert.deepStrictEqual(rows(p), ['Copy to clipboard', '>Save to file']);
});

test('a title whose spaces are not bold; a field to type in', async () => {
  const p = await read(['▔'.repeat(41), '  \x1b[1mAdd\x1b[0m \x1b[1mdirectory\x1b[0m', '', '  Directory path', '  \x1b[38;2;168;168;168m>\x1b[0m \x1b[7m.\x1b[0;2m./other\x1b[0m', '', '  enter to add · esc to cancel']);
  assert.strictEqual(p.title, 'Add directory');
  assert.deepStrictEqual(p.field, { name: 'Directory path', text: '', hint: '../other' });
  assert.strictEqual(labels(p), 'Add,Cancel');
  const typed = await read(['▔'.repeat(41), '  \x1b[1mAdd\x1b[0m', '', '  Directory path', '  \x1b[38;2;168;168;168m>\x1b[0m /tmp/x\x1b[7m \x1b[0m', '', '  enter to add · esc to cancel']);
  assert.strictEqual(typed.field.text, '/tmp/x');
});

test('a value with arrows, plain words as they stand', async () => {
  assert.deepStrictEqual((await card('autocompact')).step, { name: 'Window', value: 'auto (400k tokens)' });
  assert.strictEqual(labels(await card('autocompact')), 'Apply,Cancel');
  const s = await card('status');
  assert.deepStrictEqual([s.options.length, s.scrolls, s.text[0]], [0, true, 'Version:']);
});

test('not a card: numbered questions; rows that read the same are told apart while all are in view', async () => {
  const q = ['▔'.repeat(41), '  \x1b[1mLogin\x1b[0m', '', '  ❯ 1. This', '    2. That', '', '  esc to cancel'];
  assert.strictEqual(await read(q), null);
  const twice = (...more) => ['▔'.repeat(41), '  \x1b[1mRewind\x1b[0m', '', '  ❯ hello', '    hello', ...more, '', '  enter to select · esc to cancel'];
  assert.deepStrictEqual((await read(twice())).options.map((o) => o.id), ['#0', '#1']);
  assert.strictEqual(await read(twice('    ↓ 3 more')), null);
});
