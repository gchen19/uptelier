'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { questionIn } = require('./reply-question');

test('a reply that ends by asking', () => {
  for (const [text, q] of [
    ['Fixed.\n\nWant me to open a pull request?', 'Want me to open a pull request?'],
    ['Fixed.\n\nWant me to commit this and push? Merging it deploys to your live copy.', 'Want me to commit this and push?'],
    ['Fixed.\n\nShould I merge #133? And should I file the other one?', 'And should I file the other one?'],
    ['Two things:\n\n1. **Run it again, capped at $1?** #26 asks for it.', 'Run it again, capped at $1?'],
    ['Do you want me to delete `a?b.js`, or keep it?\n\nThe other agent is still running.', 'Do you want me to delete ab.js, or keep it?'],
    ['*Shall I go on?*', 'Shall I go on?'],
    ['Which one (the left or the right)?', 'Which one (the left or the right)?'],
  ]) assert.strictEqual(questionIn(text), q);
});

test('a reply that reports', () => {
  for (const text of [
    '', null, undefined, 'All 42 tests pass.',
    'Why did it fail? The cache was old.\n\nIt is cleared now.\n\nAll tests pass.',
    'The pattern is `colou?r`.', 'See https://example.com/?q=1 and [this](https://example.com/x?y)',
    'The form asks "Are you sure?" before it deletes.', '```js\nconst a = b ? c : d;\nwhat?\n```', 'Hm??', '?',
  ]) assert.strictEqual(questionIn(text), '', String(text));
});

test('a long question keeps its end, a long reply is quick to read', () => {
  const q = questionIn(`${'word '.repeat(100)}or not?`);
  for (const n of [1, 9, 15, 30, 65]) {
    const code = `\`\`\`js\n${'const a = 1;\n'.repeat(500)}\`\`\``;
    assert.strictEqual(questionIn(`${code}\n\n${'It does what it says here. '.repeat(n * 4)}\n\nMerge it?`), 'Merge it?', `a block cut in the middle, ${n}`);
  }
  assert.ok(q.length === 200 && q.startsWith('…') && q.endsWith('or not?'), q);
  const t = Date.now();
  for (const s of ['?'.repeat(2e5), '"'.repeat(2e5), '`'.repeat(2e5), `${'a. '.repeat(7e4)}b?`, ']('.repeat(1e5), '*'.repeat(2e5)]) questionIn(s);
  assert.ok(Date.now() - t < 1000, `${Date.now() - t} ms`);
});
