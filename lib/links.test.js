'use strict';
// What counts as a file in the text of an agent: the finders in
// public/chat-view.js and claude-chat.js, and the asking in file-links.js.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const V = require('../public/chat-view.js');
const { renderMarkdown } = require('../public/claude-chat.js');
const { LinkStates, pickLinks, kindOf } = require('../public/file-links.js');
const { classify } = require('./filebrowser');

const found = (t) => V.findPaths(t).map((x) => { assert.strictEqual(typeof x.path, 'string'); return x.path; });

test('paths in a line of text', () => {
  const table = [
    // folders
    ['Files are in hw/cad/exports/', ['hw/cad/exports/']],
    ['saved in ./exports', ['./exports']],
    ['in hw/cad/exports, and more', ['hw/cad/exports']],
    ['see ../cad.', ['../cad']],
    ['├── exports/', ['exports/']],
    // bare names of everything that has a viewer
    ['wrote bracket.step, top.gds and dump.vcd.', ['bracket.step', 'top.gds', 'dump.vcd']],
    ['deck.pptx parts.xlsx part.gcode fab-F_Cu.gbr run.ipynb', ['deck.pptx', 'parts.xlsx', 'part.gcode', 'fab-F_Cu.gbr', 'run.ipynb']],
    // other scripts, whole or not at all
    ['out/päd.kicad_pcb', ['out/päd.kicad_pcb']],
    ['päd.kicad_pcb', ['päd.kicad_pcb']],
    ['日本/部品.step。', ['日本/部品.step']],
    ['(chassis_v2).stl', ['(chassis_v2).stl']],
    // addresses
    ['file:///abs/b.stl', ['file:///abs/b.stl']],
    ['open file:///tmp/my%20part.stl now', ['file:///tmp/my%20part.stl']],
    ['file://', []],
    ['see file://C:\\proj\\out\\b.stl.', ['file://C:\\proj\\out\\b.stl']],
    ['see file://C:/proj/out/b.stl', ['file://C:/proj/out/b.stl']],
    // Markdown that the screen shows raw
    ['[the bracket](cad/bracket.step)', ['cad/bracket.step']],
    ['**cad/x.step**', ['cad/x.step']],
    // lines
    ['src/a.ts:12:4: error', ['src/a.ts:12:4']],
    ['src/a.ts:12:const x = 1', ['src/a.ts:12']],
    ['src/a.ts#L12-L30', ['src/a.ts#L12-L30']],
    // commands
    ['--out=exports/b.stl', ['exports/b.stl']],
    ['a.stl,b.stl', ['a.stl', 'b.stl']],
    ['@src/a.ts', ['src/a.ts']],
    ['app/[slug]/page.tsx', ['app/[slug]/page.tsx']],
    // Windows
    ['C:\\proj\\a.ts:3', ['C:\\proj\\a.ts:3']],
    ['hw\\cad\\plate.step', ['hw\\cad\\plate.step']],
    // as the agents write them
    ['the board is unchanged (../pcb/board.kicad_pcb)', ['../pcb/board.kicad_pcb']],
    ['[a/b.stl] {a/c.stl}', ['a/b.stl', 'a/c.stl']],
    ['Update(../fw/main.c)', ['../fw/main.c']],
    ['Read(exports/bracket.stl)', ['exports/bracket.stl']],
    ['File:plate.step', ['plate.step']],
    ['diff --git a/hw/main.c b/hw/main.c', ['hw/main.c', 'hw/main.c']],
    ['+++ b/hw/main.c', ['hw/main.c']],
    ['src/a.ts(3,9): error TS2304', ['src/a.ts:3']],
    ["plate.step's edge", ['plate.step']],
    ['plate.step→exports/b.stl', ['plate.step', 'exports/b.stl']],
    // not files
    ['e.g. v1.2 example.com node.js 3.14', []],
    ['n/a 1/2 12/24/2026 ../..', []],
    ['https://x.com/a.js user@host:/tmp/a.stl', []],
  ];
  for (const [text, want] of table) assert.deepStrictEqual(found(text), want, text);
});

test('names with spaces: longer candidates, the longest that exists is taken', () => {
  const take = (text, ...there) => pickLinks(V.findPaths(text), V.findLonger(text), (p) => ({ ok: there.includes(p) }))
    .map((x) => x.path).filter((p) => there.includes(p));
  const F = 'cad/bracket v2.step';
  for (const t of [`wrote ${F} now`, `"${F}"`, `'${F}'.`, `(${F})`, `“${F}”`, 'cad/bracket\\ v2.step']) assert.deepStrictEqual(take(t, F, 'v2.step'), [F], t);
  assert.deepStrictEqual(take('wrote cad/bracket v2.step', 'v2.step'), ['v2.step'], 'only the short one exists');
  assert.deepStrictEqual(take('in My Parts/plate.step.', 'My Parts/plate.step'), ['My Parts/plate.step']);
  assert.deepStrictEqual(take('are in hw/new parts', 'hw/new parts'), ['hw/new parts']);
  assert.deepStrictEqual(take('a,b.step', 'a,b.step', 'b.step'), ['a,b.step']);
  assert.deepStrictEqual(take("Bob's part.step", "Bob's part.step"), ["Bob's part.step"]);
  assert.deepStrictEqual(take('cp a/x.stl b/y.stl', 'a/x.stl', 'b/y.stl'), ['a/x.stl', 'b/y.stl']);
  assert.ok(V.findLonger('a.b '.repeat(3000)).length <= 40);
});

test('folders called by a bare word, where the text says it is one', () => {
  const has = (t) => V.findLonger(t).map((x) => { assert.strictEqual(t.slice(x.from, x.to), x.path); return x.path; });
  for (const t of ['It is in the exports folder.', 'the folder exports', 'cd exports', '  cd exports && ls', 'drwxr-xr-x 2 me me 4096 Dec 22 10:00 exports', '  \u23bf  drwxr-xr-x  2 me  staff   64B Dec 22  2025 exports']) assert.ok(has(t).includes('exports'), t);
  assert.ok(has('  drwxr-xr-x 2 me me 4096 Dec 22 10:00 My Parts').includes('My Parts'));
  for (const t of ['the folder', 'this folder is new', 'cd -', 'exports are done']) assert.deepStrictEqual(has(t), [], t);
});

test('names in a drawn tree have the folders above them', () => {
  const tree = ['hw/cad', '├── exports', '│   ├── bracket.stl', '│   └── top.png', '├── README.md', '└── bracket v2.stl'];
  const paths = (l) => V.treePaths(l).map((x) => x && x.path);
  assert.deepStrictEqual(paths(tree).slice(1), ['hw/cad/exports', 'hw/cad/exports/bracket.stl', 'hw/cad/exports/top.png', 'hw/cad/README.md', 'hw/cad/bracket v2.stl']);
  // Its top is scrolled away: what is left is the end of a path.
  assert.match(paths(tree.slice(2))[0], /^…\/.*bracket\.stl$/);
  // Drawn in a reply without a code fence, too.
  assert.strictEqual(renderMarkdown(`The layout:\n${tree.join('\n')}\n\nDone.`), `<p>The layout:</p><pre class="cc-code"><code>${tree.join('\n')}</code></pre><p>Done.</p>`);
  assert.match(V.linkText(tree.join('\n')), /data-path="hw\/cad\/README\.md"[^>]*data-tree/);
});

test('a path over several rows of a narrow terminal is one path', () => {
  const long = '../fw/src/drivers/display/very_long_directory_name/another_long_directory/st7789_controller.c';
  for (const [before, after] of [['', ''], ['Saved ', ' now'], ['', '.']]) {
    const text = before + long + after;
    const rows = []; for (let i = 0; i < text.length; i += 36) rows.push('  ' + text.slice(i, i + 36));
    assert.ok(rows.length >= 3);
    const spans = V.linkSpans(rows, 38);
    for (let y = 0; y < rows.length; y++) assert.ok(spans[y].some((l) => l.path === long), `row ${y} of ${JSON.stringify(rows)}: ${JSON.stringify(spans[y])}`);
  }
  // Wide characters take two cells: this row is full, though it is short.
  const wide = ['基'.repeat(8) + '/abc', 'def.stl'];
  assert.ok(V.linkSpans(wide, 20)[0].some((l) => l.path === wide.join('')), JSON.stringify(V.linkSpans(wide, 20)));
  // Two names under each other are two names.
  assert.deepStrictEqual(V.linkSpans(['a/b.stl', 'c/d.stl'], 40).map((r) => r.map((l) => l.path)), [['a/b.stl'], ['c/d.stl']]);
});

test('where a Markdown link leads', () => {
  const table = {
    'cad/bracket.step': 'cad/bracket.step', '<my part.step>': 'my part.step', 'my%20part.step "title"': 'my part.step', 'a.ts#L12': 'a.ts#L12', 'a.md#top': 'a.md',
    'file:///a/b.stl': 'file:///a/b.stl', 'C:/a/b.ts': 'C:/a/b.ts', 'exports/': 'exports/',
    'javascript:alert(1)': '', 'data:text/html,x': '', 'mailto:a@b.c': '', '#top': '', '//evil/x': '', 'https://a.b/c': '', 'a%00b': '', 'java%73cript:alert(1)': '', 'a\u202eb.step': '',
  };
  for (const [to, want] of Object.entries(table)) assert.strictEqual(V.linkTarget(to), want, to);
});

test('a reply: the label is the link, code keeps what is in it', () => {
  const links = (md) => [...renderMarkdown(md).matchAll(/data-path="([^"]*)"[^>]*>([^<]*)</g)].map((m) => [m[1], m[2]]);
  assert.deepStrictEqual(links('See [the bracket](cad/bracket.step).'), [['cad/bracket.step', 'the bracket']]);
  assert.deepStrictEqual(links('[a](<my part.step>) [`b`](my%20part.step) ![](out/a.png)'), [['my part.step', 'a'], ['my part.step', 'b'], ['out/a.png', 'out/a.png']]);
  assert.deepStrictEqual(links('`openscad -o out/a.stl b.scad`'), [['out/a.stl', 'out/a.stl'], ['b.scad', 'b.scad']]);
  assert.deepStrictEqual(links('`exports/` and `päd.kicad_pcb`'), [['exports/', 'exports/'], ['päd.kicad_pcb', 'päd.kicad_pcb']]);
  assert.ok(!/<script|<img|href="javascript/i.test(renderMarkdown('[x](javascript:alert(1)) [<img src=x>](a/b.step) [y](<"onclick=alert(1) x.step>) `<script>/a.ts`')));
  assert.ok(!/data-path="[^"]*" ?onclick/.test(renderMarkdown('[y](<" onclick="alert(1)/x.step>)')));
  assert.ok(!/undefined/.test(renderMarkdown('\u00007\u0000 \u00033\u0003 a/b.ts')), 'marks of our own in the text');
});

test('hostile text costs next to nothing', () => {
  const big = {
    a: 'a'.repeat(1e6), slash: '/'.repeat(1e5), dots: 'a.'.repeat(1e5), open: '['.repeat(1e5), pairs: '('.repeat(5e4) + ')'.repeat(5e4), quotes: '"'.repeat(1e5),
    words: 'a.b '.repeat(5e4), colons: 'a:'.repeat(5e4) + '/', md: ']('.repeat(5e4), md2: '[a]('.repeat(3e4), back: '\\ '.repeat(5e4), eq: 'a/b='.repeat(3e4),
    urls: 'http://'.repeat(3e4), url: 'http://a' + ')'.repeat(1e5), under: '_a'.repeat(5e4), deep: 'a/'.repeat(5e4), blank: ' '.repeat(1e5) + 'x', ticks: '`'.repeat(1e5),
    folder: 'folder '.repeat(2e4), named: 'folder' + ' '.repeat(1e5) + 'x', ls: 'drwxr-xr-x' + ' 1000'.repeat(2e4) + ':', wide: '\u57fa'.repeat(1e5) + '.stl',
    tree: ('\u2502   '.repeat(20) + '\u251c\u2500\u2500 a\n').repeat(1500), bars: '\u2502'.repeat(1e5), wrapped: ('a('.repeat(20) + '\n').repeat(2500),
  };
  for (const [name, text] of Object.entries(big)) {
    for (const [what, run] of Object.entries({
      findPaths: () => V.findPaths(text), findLonger: () => V.findLonger(text), linkSpans: () => V.linkSpans([text, text], 80),
      linkText: () => V.linkText(text), linkTarget: () => V.linkTarget(text), markdown: () => renderMarkdown(text),
    })) {
      const t0 = process.cpuUsage().user;
      const out = run();
      const ms = (process.cpuUsage().user - t0) / 1000;
      assert.ok(ms < 600, `${what}(${name}): ${ms} ms`);
      if (what === 'findPaths') assert.ok(out.length <= 310, name);
    }
  }
});

// A viewer added to the server's tables without its extension here would leave
// "wrote part.xyz" as plain text, which is how the list went stale before.
test('every type that something opens is known to the finder', () => {
  const src = ['filebrowser.js', 'viewer-types.js'].map((f) => fs.readFileSync(path.join(__dirname, f), 'utf8')).join('\n');
  const exts = new Set([...src.matchAll(/['"`]([a-z0-9_ ]+)['"`]|\b([a-z0-9_]+):/g)].flatMap((m) => (m[1] || m[2]).split(' ')).filter(Boolean));
  const known = [...exts].filter((e) => classify(`x.${e}`).kind !== 'other');
  assert.ok(known.length > 100 && known.includes('step') && known.includes('kicad_pcb') && known.includes('py'), known.join(' '));
  // "Node.js" and "ASP.NET" are names; such a file is a link with a "/" or in quotes.
  assert.deepStrictEqual(known.filter((e) => !V.LINK_EXT.has(e)).sort(), ['js', 'net']);
  // And every viewer has a word for its card.
  const { VIEWERS } = require('./viewer-types');
  for (const viewer of Object.keys(VIEWERS)) assert.ok(kindOf({ kind: 'view', viewer }), viewer);
  assert.deepStrictEqual(['image', 'text', 'other'].map((kind) => !!kindOf({ kind })), [true, false, false]);
});

test('asking: grouped by place, bounded, asked again when missing', async () => {
  let now = 1e6, win = 's/1', changed = 0;
  const asked = [];
  const there = new Set(['a.step']);
  const st = new LinkStates({
    window: () => win, now: () => now, changed: () => { changed++; },
    ask: async (w, groups) => { asked.push([w, groups.map((g) => [g.from, g.paths.length])]); return groups.map((g) => Object.fromEntries(g.paths.map((p) => [p, { ok: there.has(p) }]))); },
  });
  const A = { from: '/a', near: [] };
  st.want('a.step', A); st.want('b.step', A); st.want('b.step', null); st.want('b.step', A);
  await st.send();
  assert.deepStrictEqual(asked, [['s/1', [['/a', 2], [undefined, 1]]]]);
  assert.deepStrictEqual([st.get('a.step', A).ok, st.get('b.step', A).ok, st.get('a.step', null), changed], [true, false, null, 1]);
  st.want('b.step', A);
  assert.strictEqual(st.wanted.size, 0, 'known just now');
  there.add('b.step');
  now += 16000;
  st.want('b.step', A); st.want('a.step', A);
  await st.send();
  assert.deepStrictEqual([asked.length, asked[1][1], st.get('b.step', A).ok], [2, [['/a', 1]], true], 'the missing one only');
  for (let i = 0; i < 250; i++) st.want(`${i}.step`, null);
  await st.send();
  assert.deepStrictEqual(asked.slice(2).map((x) => x[1][0][1]), [100, 100, 50]);
  // Another window is on the screen: its links are its own.
  st.want('z.step', null);
  win = 's/2';
  await st.send();
  assert.strictEqual(asked.length, 5);
  assert.strictEqual(st.get('a.step', A), null);
});
