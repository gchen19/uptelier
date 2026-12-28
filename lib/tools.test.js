// Unit tests for the tool registry: the id -> command allowlist that backs
// session creation. The security property under test is that only ids present
// in the registry resolve, and that the client-facing view never leaks a
// command.
//
//   node --test

const test = require('node:test');
const assert = require('node:assert');

const tools = require('./tools');

test('buildToolRegistry: ships sensible defaults', () => {
  const reg = tools.buildToolRegistry(null);
  assert.strictEqual(reg.get('shell').cmd, '');
  assert.strictEqual(reg.get('claude').cmd, 'claude');
  assert.strictEqual(reg.get('agy').cmd, 'agy');
  assert.strictEqual(reg.get('opencode').cmd, 'opencode');
  assert.strictEqual(reg.get('copilot').cmd, 'copilot');
});

test('buildToolRegistry: claude-yolo is no longer a default, but an operator can still define it', () => {
  const reg = tools.buildToolRegistry(null);
  assert.strictEqual(tools.hasTool(reg, 'claude-yolo'), false);
  assert.strictEqual(tools.commandFor(reg, 'claude-yolo'), undefined);
  assert.ok(![...reg.values()].some((t) => /dangerously-skip-permissions/.test(t.cmd)));
  const own = tools.buildToolRegistry('{"claude-yolo":{"label":"Yolo","cmd":"claude --dangerously-skip-permissions"}}');
  assert.strictEqual(tools.commandFor(own, 'claude-yolo'), 'claude --dangerously-skip-permissions');
});

test('buildToolRegistry: empty/whitespace behaves like defaults', () => {
  assert.strictEqual(tools.buildToolRegistry('').size, tools.DEFAULT_TOOLS.length);
  assert.strictEqual(tools.buildToolRegistry('   ').size, tools.DEFAULT_TOOLS.length);
});

test('buildToolRegistry: HEARTHBAY_TOOLS adds a new tool without code changes', () => {
  const reg = tools.buildToolRegistry('{"aider":{"label":"Aider","cmd":"aider --yes"}}');
  assert.strictEqual(reg.get('aider').label, 'Aider');
  assert.strictEqual(reg.get('aider').cmd, 'aider --yes');
  // Defaults are preserved alongside the addition.
  assert.strictEqual(reg.get('claude').cmd, 'claude');
});

test('buildToolRegistry: matching id overrides a default', () => {
  const reg = tools.buildToolRegistry('{"claude":{"label":"Claude X","cmd":"claude --model x"}}');
  assert.strictEqual(reg.get('claude').cmd, 'claude --model x');
  assert.strictEqual(reg.get('claude').label, 'Claude X');
});

test('buildToolRegistry: missing cmd is a shell-only entry; missing label falls back to id', () => {
  const reg = tools.buildToolRegistry('{"bare":{}}');
  assert.strictEqual(reg.get('bare').cmd, '');
  assert.strictEqual(reg.get('bare').label, 'bare');
});

test('buildToolRegistry: rejects malformed input', () => {
  assert.throws(() => tools.buildToolRegistry('not json'), /not valid JSON/);
  assert.throws(() => tools.buildToolRegistry('[1,2,3]'), /must be a JSON object/);
  assert.throws(() => tools.buildToolRegistry('{"bad id":{"cmd":"x"}}'), /invalid tool id/);
});

test('hasTool: strict allowlist', () => {
  const reg = tools.buildToolRegistry(null);
  assert.strictEqual(tools.hasTool(reg, 'claude'), true);
  assert.strictEqual(tools.hasTool(reg, 'shell'), true);
  assert.strictEqual(tools.hasTool(reg, 'nope'), false);
  assert.strictEqual(tools.hasTool(reg, ''), false);
  assert.strictEqual(tools.hasTool(reg, null), false);
  assert.strictEqual(tools.hasTool(reg, undefined), false);
  // An injection-shaped id is just an unknown id — never resolves.
  assert.strictEqual(tools.hasTool(reg, 'claude; rm -rf /'), false);
});

test('commandFor: resolves known ids, undefined for unknown', () => {
  const reg = tools.buildToolRegistry(null);
  assert.strictEqual(tools.commandFor(reg, 'claude'), 'claude');
  assert.strictEqual(tools.commandFor(reg, 'shell'), '');
  assert.strictEqual(tools.commandFor(reg, 'nope'), undefined);
});

test('publicList: exposes ids + labels only, never commands', () => {
  const list = tools.publicList(tools.buildToolRegistry(null));
  assert.strictEqual(list.length, 5);
  for (const t of list) {
    assert.deepStrictEqual(Object.keys(t).sort(), ['id', 'label']);
    assert.ok(!('cmd' in t));
  }
  assert.strictEqual(list[0].id, 'shell');
});
