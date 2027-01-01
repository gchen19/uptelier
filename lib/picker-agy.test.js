// What Antigravity (1.6.7) opens under its box, read off its screens at 41 and 100
// columns (public/picker.js agy, public/agents.js). Who was signed in and where
// is taken out; "trust" is typed off.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { Terminal } = require('@xterm/headless');
const AG = require('../public/agents.js');
const P = require('../public/picker.js');

const FX = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'agents', 'agy-1.6.7-lists.json'), 'utf8'));
const agy = AG.byId('agy');
const card = (name) => P.agy(FX[name].lines);
const rows = (p) => p.options.map((o) => `${o.selected ? '>' : ''}${o.current ? '*' : ''}${o.label}${o.desc ? ` = ${o.desc}` : ''}`);
const labels = (p) => p.actions.map((a) => a.label).join();
const MODELS = ['Gemini Helium', 'Gemini Hydrogen', 'Gemini Carbon', 'Gemini Neon', 'Claude Opus 5.5', 'Claude Sonnet 5.5'];
async function box(name, rowsN = 36) {
  const t = new Terminal({ cols: FX[name].cols, rows: rowsN, allowProposedApi: true });
  await new Promise((ok) => t.write(FX[name].lines.join('\r\n'), ok));
  return agy.readInput(t.buffer.active, t.rows);
}

test('agy /model: the list, the one in use, the effort that goes with it', () => {
  for (const name of ['model', 'model wide']) {
    const p = card(name);
    assert.deepStrictEqual([p.title, rows(p)], ['Switch Model', ['>*Gemini Helium', ...MODELS.slice(1)]], name);
    assert.deepStrictEqual([p.search.text, labels(p), p.pick, p.more], ['', 'Select,Close', false, false], name);
    assert.deepStrictEqual([p.level.value, p.level.values], [name === 'model' ? 'high' : 'medium', ['low', 'medium', 'high', 'xhigh']], name);
  }
  assert.strictEqual(card('model wide').about, 'Balanced speed and reasoning quality for most tasks');
  const other = card('model other');
  assert.deepStrictEqual([rows(other).slice(0, 2), other.level.value], [['*Gemini Helium', '>Gemini Hydrogen'], 'medium']);
});

test('agy /model: an effort past the edge of the screen is still the one in use', () => {
  const lines = FX.model.lines.map((l) => l.replace('◉──────', '●━━━━━━'));
  assert.ok(!lines.some((l) => l.includes('◉')));
  const p = P.agy(lines);
  assert.deepStrictEqual([p.level, p.about], [{ name: 'Effort', value: 'xhigh', values: ['low', 'medium', 'high', 'xhigh'] }, '']);
});

test('agy /model: searched, and one that can\'t be had', () => {
  const p = card('model searched');
  assert.deepStrictEqual([p.search.text, rows(p), labels(p), p.level], ['neon', ['>Gemini Neon'], 'Close', null]);
  assert.match(p.about, /^Paid plan · Available on paid plans\. No… Run \/upgrade to unlock\.$/);
  assert.deepStrictEqual([rows(card('model paid'))[2], labels(card('model paid'))], ['>Gemini Carbon', 'Close']);
});

test('agy /config: names and values, more of them than in view', () => {
  const p = card('config');
  assert.deepStrictEqual([p.title, rows(p).slice(0, 2), p.step], ['Settings', ['>Agent Mode = auto', 'Agent View on Start = off'], { name: 'Agent Mode', value: 'auto' }]);
  assert.ok(rows(p).includes('Conversation Picker Grouping = none'), 'a name as long as its column');
  assert.ok(rows(p).includes('Artifact Review = asks for r…'), 'cut off at the edge');
  assert.deepStrictEqual([p.up, p.below, labels(p)], [false, true, 'Select,Close']);
  assert.ok(rows(card('config wide')).includes('Billing Plan = Antigravity Starter Quota ›'));
  const none = card('config none');
  assert.deepStrictEqual([none.search.text, none.options, none.about, labels(none)], ['theme', [], 'No matching settings found.', 'Close']);
});

test('agy: its top out of sight is part of a card; its other pages are none', () => {
  const low = P.agy(FX.model.lines.slice(-14));
  assert.deepStrictEqual([low.partial, low.title, low.options.length], [true, '', 6]);
  assert.strictEqual(P.agy(FX.model.lines.slice(-13)), null, 'the marked row is out of sight too');
  for (const name of ['permissions', 'help', 'agents', 'closed', 'commands', 'trust']) assert.strictEqual(card(name), null, name);
});

test('agy: with a page open its box takes nothing, though it is in view', async () => {
  for (const name of Object.keys(FX)) {
    const open = !['closed', 'commands', 'trust'].includes(name);
    assert.strictEqual(agy.hidesWork(FX[name].lines), open, name);
    if (name !== 'trust') assert.strictEqual(!!(await box(name)), !open, name);
  }
  // Words of a conversation that begin like its last row.
  assert.strictEqual(agy.hidesWork(['Keyboard: ↑/↓ navigate', '', '─'.repeat(41), '>', '─'.repeat(41), '? for shortcuts']), false);
});

test('agy: the keys under its command menu are no commands, and no work', async () => {
  const r = await box('commands');
  assert.deepStrictEqual(r.menu.items.map((i) => i.label), ['/add-dir', '/agents', '/artifact', '/btw', '/changelog']);
  assert.strictEqual(agy.findWorking(FX.commands.lines), '');
  assert.strictEqual(agy.findWorking(['● Thinking (esc to cancel)']), '● Thinking (esc to cancel)');
});

test('agy: whether to trust a folder is asked as a choice', () => {
  const q = agy.findPrompt(FX.trust.lines);
  assert.deepStrictEqual([q.options.map((o) => o.label), q.options[0].selected], [['Yes, I trust this folder', 'No, exit'], true]);
  assert.strictEqual(agy.findPrompt(FX.commands.lines), null);
});
