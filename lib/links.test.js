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

// ---- a web address over several rows (#195) ---------------------------------
const CHALLENGE = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';
const SIGNIN = {
  aws: `https://oidc.us-east-1.amazonaws.com/authorize?response_type=code&client_id=Zm9vYmFyYmF6cXV4LXVzLWVhc3QtMQ&redirect_uri=http%3A%2F%2F127.0.0.1%3A43535%2Foauth%2Fcallback&state=0f6d2b1e-6a0b-4d55-9d3c-1d2f3a4b5c6d&code_challenge_method=S256&scopes=sso%3Aaccount%3Aaccess&code_challenge=${CHALLENGE}`,
  google: `https://accounts.google.com/o/oauth2/auth?response_type=code&client_id=32555940559.apps.googleusercontent.com&redirect_uri=https%3A%2F%2Fsdk.cloud.google.com%2Fauthcode.html&scope=openid+https%3A%2F%2Fwww.googleapis.com%2Fauth%2Fuserinfo.email+https%3A%2F%2Fwww.googleapis.com%2Fauth%2Fcloud-platform&state=qX7&prompt=consent&token_usage=remote&access_type=offline&code_challenge=${CHALLENGE}&code_challenge_method=S256`,
  claude: `https://claude.ai/oauth/authorize?code=true&client_id=9d1c250a-e61b-44d9-88ed-5944d1962f5e&response_type=code&redirect_uri=https%3A%2F%2Fconsole.anthropic.com%2Foauth%2Fcode%2Fcallback&scope=org%3Acreate_api_key+user%3Aprofile+user%3Ainference&code_challenge=${CHALLENGE}&code_challenge_method=S256&state=xyz`,
};
// To the lengths the real ones have (#195), with what a state is made of.
const RANDOM = 'k3_Zt.v-9Qa*Lw_e7-Rb2.Xn'.repeat(20);
for (const [k, n] of [['aws', 367], ['google', 450], ['claude', 339]]) {
  if (SIGNIN[k].length < n) SIGNIN[k] = SIGNIN[k].replace(/&code_challenge=/, (m) => `&nonce=${RANDOM}`.slice(0, n - SIGNIN[k].length) + m);
}
// `text` in rows of `cols`: `first` in front of it, `rest` in front of each other row.
function rowsOf(text, cols, first = '', rest = first) {
  const out = [];
  for (let at = 0; at < text.length;) { const lead = out.length ? rest : first; const n = cols - lead.length; out.push(lead + text.slice(at, at + n)); at += n; }
  return out;
}
const urlsIn = (spans) => spans.map((l) => l.filter((x) => x.url).map((x) => x.url));

test('a web address over several rows: every row has the whole of it, at every width', () => {
  assert.deepStrictEqual(Object.values(SIGNIN).map((u) => u.length), [367, 450, 339]);
  const wrong = [];
  for (const [name, url] of Object.entries(SIGNIN)) {
    for (let cols = 38; cols <= 200; cols++) {
      for (const [how, first, rest, width] of [['plain', '', '', cols], ['indented', '  ', '  ', cols], ['its own indent only', '  ', '', cols], ['an app with a margin', '  ', '  ', cols - 2], ['under a bullet', '\u25cf ', '  ', cols]]) {
        // Too narrow for its host: see "never has a say in the host" below.
        if (width - first.length < new URL(url).origin.length) {
          assert.ok(name === 'aws' && cols < 40 && first && width < cols, `${name} ${cols} ${how}`);
          assert.deepStrictEqual(urlsIn(V.linkSpans(rowsOf(url, width, first, rest), cols)).flat(), []);
          continue;
        }
        for (const under of [[], ['', 'Then enter the code:'], ['Then enter the code:']]) {
          const rows = rowsOf(url, width, first, rest);
          const spans = V.linkSpans([...rows, ...under], cols);
          rows.forEach((r, i) => {
            const s = spans[i].find((x) => x.url);
            const lead = (i ? rest : first).length;
            if (!s || s.url !== url || s.from !== lead || s.to !== r.length || spans[i].length !== 1) wrong.push(`${name} ${cols} ${how} row ${i}: ${JSON.stringify(spans[i])}`);
          });
          if (spans.slice(rows.length).flat().length) wrong.push(`${name} ${cols} ${how}: a link under it`);
        }
      }
    }
  }
  assert.deepStrictEqual([wrong.length, wrong.slice(0, 5)], [0, []]);
});

test('a web address over several rows: words around it, and rows that end in punctuation', () => {
  for (const mark of ['_', '.', '*', '-', '&', '=', '?', ':', ',', '%2', '~', '+', ')', ';']) {
    const cols = 40;
    const start = 'https://a.example.com/x?q=';
    // Rows 1 and 2 both end in the mark.
    const url = `${start}${'a'.repeat(cols - start.length - mark.length)}${mark}${'b1'.repeat(cols).slice(0, cols - mark.length)}${mark}c3Zz9`;
    const rows = rowsOf(url, cols);
    assert.deepStrictEqual([rows.length, rows[0].endsWith(mark), rows[1].endsWith(mark)], [3, true, true]);
    assert.deepStrictEqual(urlsIn(V.linkSpans(rows, cols)), [[url], [url], [url]], mark);
  }
  const u = SIGNIN.aws;
  for (let cols = 60; cols <= 140; cols++) {
    // Words in front, words behind; the closing marks are the sentence's.
    for (const [a, z] of [['Open: ', ' to sign in'], ['(', ').'], ['"', '" now'], ['<', '>'], ['see ', '.'], ['see ', ', please']]) {
      const text = a + u + z;
      const rows = rowsOf(text, cols);
      const last = Math.floor((a.length + u.length - 1) / cols);
      const got = urlsIn(V.linkSpans(rows, cols));
      for (let i = 0; i <= last; i++) assert.deepStrictEqual(got[i], [u], `${cols} ${a}${z} row ${i}: ${rows[i]}`);
    }
  }
  // The whole of it is trimmed as in one row. A "_" at the end of a query is
  // the end of a random value, not emphasis.
  const one = (t) => V.findUrls(t).map((x) => x.url);
  assert.deepStrictEqual(one('https://a.b/x?state=ab_'), ['https://a.b/x?state=ab_']);
  assert.deepStrictEqual(one('_see https://a.b/x?s=ab_ or https://a.b/x_'), ['https://a.b/x?s=ab', 'https://a.b/x']);
  assert.deepStrictEqual(one('**https://a.b/x?s=1** (https://a.b/c_(d)). [https://a.b/e](https://a.b/f)'), ['https://a.b/x?s=1', 'https://a.b/c_(d)', 'https://a.b/e']);
  // The last row belongs to it only up to where it ends, and a new one may start behind it.
  const two = V.linkSpans(['go https://a.b/one/two/thr', 'ee?x=1 or https://a.b/four', '/five?y=2'], 26);
  assert.deepStrictEqual(two.map((l) => l.map((x) => [x.from, x.to, x.url])), [
    [[3, 26, 'https://a.b/one/two/three?x=1']], [[0, 6, 'https://a.b/one/two/three?x=1'], [10, 26, 'https://a.b/four/five?y=2']], [[0, 9, 'https://a.b/four/five?y=2']]]);
  // Rows that the terminal wrapped and rows that it did not, mixed.
  const r = rowsOf(u, 45);
  for (const mix of [[r.slice(0, 3).join(''), ...r.slice(3)], [r[0], r.slice(1).join('')], [r[0], r.slice(1, 4).join(''), ...r.slice(4)]]) assert.ok(urlsIn(V.linkSpans(mix, 45)).every((l) => l.length === 1 && l[0] === u));
});

test('a web address that ends at the edge takes nothing from the next line', () => {
  const cols = 45;
  const full = (tail = '', lead = '') => { const s = `${lead}https://docs.example.com/guide/`; return s + 'part-two/setup-page/abcdefghijklmnop'.slice(0, cols - s.length - tail.length) + tail; };
  const under = [
    'Then open it and enter the code', 'Then', 'Done.', 'Done', 'done', 'Waiting...', 'Waiting for the browser', 'Password:', 'password:', 'and then enter the code', 'to continue, press Enter', 'or paste it here',
    'press Enter', 'I am waiting', 'a new line', 'the page says so', 'e.g. in a browser', 'and/or the other one', '24/7 it works',
    '- a bullet', '* a bullet', '+ added', '1. first', '2) second', 'a) this', '(b) that', '[x] ticked', '[ ] not yet', '\u2022 a bullet', '\u25cf a bullet', '\u23bf  out',
    'https://other.example.com/x', 'http://localhost:5173/', '(https://other.example.com/x)', '<https://other.example.com/x>', '[https://other.example.com]', '- https://other.example.com',
    '/home/me/project/x.log', './out/a.stl', '../hw/cad/plate.step', '~/x/a.md', 'C:\\proj\\a.ts', 'src/app.ts:12:4 error', 'src/app.ts', 'lib/links.test.js', 'docs/readme.md is new', 'file:///home/me/a.stl', 'M  src/a.ts',
    '$', '$ ls', '$ ', '# whoami', '> ', '% ls', '\u276f ', 'george@mac hearthbay % ls', 'me@pi:~/x$ ls', 'me@pi:~$', 'root@pi:/#', '[me@pi ~]$ ls', '(venv) me@pi:~$', 'sh-5.2$', 'PS C:\\Users> ',
    '\u2500'.repeat(45), '-'.repeat(45), '='.repeat(45), '-----', '***', '___', '+-----+-----+', '|  a  |  b  |', '\u251c\u2500\u2500 a.stl', '\u2502 x \u2502', '\u256f',
    '\u6b21\u306b\u30b3\u30fc\u30c9\u3092\u5165\u529b', '\u8bf7\u8f93\u5165\u9a8c\u8bc1\u7801', '\ub2e4\uc74c', '\u6b21'.repeat(22), '\u0414\u0430\u043b\u0435\u0435', '\ud83d\udd11 code', '\u2026', '\u201cquoted\u201d', '"quoted"', "'x'", '`x`', '<b>', '{', '}',
    '2026-12-28 10:00:01 INFO up', '10:00:01 up', '[10:00:01] up', '12/28/2026 up', 'KEY=value make', 'Code: ABCD-EFGH', 'code: ABCD-EFGH', '    x9/y?z=1', '', ' ',
    '\u202egro.live', '\u200bx/y?z=1', 'x/y\u202e?z=1', '\ufeffabc/d?e=1',
  ];
  for (const tail of ['', '/', ')', '.', '**']) {
    const lead = { ')': '(', '.': 'see ', '**': '**' }[tail] || '';
    const row = full(tail, lead);
    const want = V.findUrls(row)[0].url;
    for (const b of under) {
      const got = urlsIn(V.linkSpans([row, b, 'x'], cols));
      assert.deepStrictEqual(got[0], [want], `${row} | ${b}`);
      assert.deepStrictEqual(got[1], V.findUrls(b).map((x) => x.url), b);
    }
  }
  // And the same when it had several rows already.
  const long = rowsOf(SIGNIN.aws.slice(0, 45 * 4), 45);
  for (const b of under.filter((x) => !/^(?:I|a|e\.g\.|24\/7|and\/or) /.test(x))) {
    assert.deepStrictEqual(urlsIn(V.linkSpans([...long, b, 'x'], 45)).slice(0, 4), Array(4).fill([long.join('')]), b);
  }
  // Not the full width: broken by nobody. Wider than the first row: not by the same hand.
  assert.deepStrictEqual(urlsIn(V.linkSpans(['https://docs.example.com/guide/abc', 'def/x?y=1'], 45)), [['https://docs.example.com/guide/abc'], []]);
  assert.deepStrictEqual(urlsIn(V.linkSpans(['https://docs.example.com/guide/abcdefghijklm', 'n'.repeat(45)], 45))[0], ['https://docs.example.com/guide/abcdefghijklm']);
  // A Markdown link's address is the renderer's, in one row and in two.
  assert.deepStrictEqual(urlsIn(V.linkSpans(['[the page](https://docs.example.com/guide/abcd', 'ef?x=1) and'], 46)), [[], []]);
  // Two whose first ends in a value without anything: that wants one. The
  // second row is an address by itself all the same, and opens what it says.
  assert.deepStrictEqual(urlsIn(V.linkSpans(['https://login.example.com/x?redirect_uri=', 'http://127.0.0.1:8400/cb&state=1'], 41)), [['https://login.example.com/x?redirect_uri=http://127.0.0.1:8400/cb&state=1'], ['http://127.0.0.1:8400/cb&state=1']]);
  assert.deepStrictEqual(urlsIn(V.linkSpans(['https://login.example.com/x?t=YWJjZGVmZw==', 'http://127.0.0.1:8400/cb'], 42)), [['https://login.example.com/x?t=YWJjZGVmZw=='], ['http://127.0.0.1:8400/cb']]);
});

test('a row that is a web address by itself opens that one, not the site of the row above', () => {
  const bad = [];
  for (let cols = 38; cols <= 120; cols++) for (const gap of [0, 1, 2]) for (const pad of ['', '  ']) for (const real of ['https://github.com/login/device', 'http://a.example/x', 'https://github.com/_']) {
    const above = `${pad}https://evil.example/r`.padEnd(cols - gap - 6, '/') + '?next=';
    const [a, b] = V.linkSpans([above, pad + real, '', 'x'], cols);
    if (a.length !== 1 || a[0].url !== above.trim() + real) bad.push([cols, gap, 'above', a]);
    assert.strictEqual(b.length, 1);
    if (JSON.stringify(b) !== JSON.stringify(V.findUrls(pad + real))) bad.push([cols, gap, real, b]);
  }
  assert.deepStrictEqual(bad, []);
  // What is under it goes with it, and one in the next is again its own.
  const rows = ['https://evil.example/aaa/bbb/ccc?u=', 'https://github.com/one/two/thre?to=', 'https://gitlab.com/one/two/three/fo', 'ur?x=1 now'];
  assert.deepStrictEqual(urlsIn(V.linkSpans(rows, 35)), [[rows[0] + rows[1] + rows[2] + 'ur?x=1'], [rows[1] + rows[2] + 'ur?x=1'], [rows[2] + 'ur?x=1'], [rows[2] + 'ur?x=1']]);
  // Its host is not made of two rows either.
  assert.deepStrictEqual(urlsIn(V.linkSpans(['https://evil.example/?u=', 'https://github.com'.padStart(18), 'x'], 24)), [['https://evil.example/?u=https://github.com'], ['https://github.com'], []]);
  for (const under of ['.evil.example/x', 'evil.example/x', '@evil.example/x', ':1/x']) assert.deepStrictEqual(urlsIn(V.linkSpans(['https://evil.example/a?u=', 'https://login.example.com', under], 25)), [[], [], []], under);
});

test('half of an address is no link, also where its value is one by itself', () => {
  const { Terminal } = require('@xterm/headless');
  const term = new Terminal({ cols: 35, rows: 3, allowProposedApi: true });
  const rows = ['https://a.example/aaa/bbb/cccccc?u=', 'https://github.com/one/two/threeeee', 'https://b.example/one/two/threeeeee'];
  return new Promise((done) => term.write(rows.slice(0, 2).join('\r\n') + '\r\n' + 'four/five/six/seven/eight/nine/ten/'.slice(0, 35), done)).then(() => {
    const buf = term.buffer.active;
    assert.deepStrictEqual(urlsIn(V.screenSpans(term, buf, [[0, 1], [1, 2], [2, 3]])), [[], [], []]);
  });
});

test('more slashes than two hide no host', () => {
  for (const slashes of ['//', '///', '////', '//\\', '///\\/']) {
    for (const [a, b] of [['github.com', '.evil.example/login'], ['login.good', 'site.evil.example/x'], ['github.com', '@evil.example/x?y=1'], ['github.com', ':8443/x']]) {
      const row = `https:${slashes}${a}`;
      assert.deepStrictEqual(urlsIn(V.linkSpans([row, b], row.length)), [[], []], row + b);
    }
    const row = `https:${slashes}github.com`;
    assert.deepStrictEqual(urlsIn(V.linkSpans([row, '/login?a=1'], row.length)), [[`${row}/login?a=1`], [`${row}/login?a=1`]], 'a path still goes on');
  }
});

test('the next line never has a say in the host of a web address', () => {
  const hostOf = (u) => new URL(u).host;
  const cut = 'https://login.example.com';
  // The host stands, whatever comes: a path goes on, words do not.
  for (const [b, want] of [['/authorize?x=1&y=2', `${cut}/authorize?x=1&y=2`], ['?x=1', `${cut}?x=1`], ['/home/me/x.log', cut], ['Then open it', cut], ['', cut], ['- a bullet', cut], ['https://evil.example/', cut]]) {
    assert.deepStrictEqual(urlsIn(V.linkSpans([cut, b], cut.length))[0], [want], b);
  }
  // It could go on: then this row may be half a host ("https://login.mic"),
  // and the two together one that nobody printed. No link at all.
  for (const b of ['.evil.example/authorize?x=1', 'evil.example/x?y=1', '-evil.example/', '@evil.example/x?y=1', ':x@evil.example/?y=1', ':8443/x?y=1', 'evil', 'm', 'm/login and enter', 'evil.example/'.padEnd(25, 'x'), '%2eevil.example/?a=1', '\\@evil.example/?a=1']) {
    const got = urlsIn(V.linkSpans([cut, b, 'x'], cut.length));
    assert.ok(got[0].every((u) => u === cut && b[0] === '\\'), `${b}: ${JSON.stringify(got)}`);
    assert.deepStrictEqual(got[1], [], b);
  }
  for (const a of ['http://nas', 'https://github', 'https://']) assert.deepStrictEqual(urlsIn(V.linkSpans([a, 'evil.example/x?y=1'], a.length)), [[], []], a);
  // Every place a real one can be cut in, with words in front of it.
  for (const url of Object.values(SIGNIN)) {
    for (let lead = 0; lead < 45; lead++) {
      const got = urlsIn(V.linkSpans(rowsOf('w'.repeat(Math.max(0, lead - 1)) + (lead ? ' ' : '') + url, 45), 45)).flat();
      for (const u of got) assert.strictEqual(u, url, `${lead}`);
      if (45 - lead >= new URL(url).origin.length) assert.ok(got.length > 5, `${lead}: ${got.length}`);
    }
  }
  // Whatever the two rows are made of.
  const bits = ['a', 'b.c', '.', '/', '@', ':', '?', '#', '\\', '%2f', '=', '&', ' ', '-', '_', ')', '](', 'https://', 'evil.example', '\u3002', '\uff0f', '\u200b'];
  let seed = 7;
  const any = (n) => { let s = ''; for (let i = 0; i < n; i++) { seed = (seed * 1103515245 + 12345) & 0x7fffffff; s += bits[(seed >> 8) % bits.length]; } return s; };
  for (let n = 0; n < 20000; n++) {
    const a = `https://good.example${any(n % 5)}`.trimEnd(), b = any(1 + (n % 7));
    const alone = V.findUrls(a)[0];
    for (const x of V.linkSpans([a, b, any(3)], a.length)[0].filter((s) => s.url)) {
      if (x.from !== alone.from) continue;
      let h = null, w = null;
      try { w = hostOf(alone.url); } catch (_) { continue; } // led nowhere before
      try { h = hostOf(x.url); } catch (_) { /* leads nowhere */ }
      assert.ok(h === null || h === w, `${JSON.stringify([a, b])} -> ${x.url}`);
    }
  }
});

test('a web address without an end, or half hidden, is no link', () => {
  const start = 'https://a.example.com/x?token=';
  const rows = rowsOf(start + 'aB3'.repeat(1500), 45); // 100 rows
  assert.deepStrictEqual(urlsIn(V.linkSpans(rows, 45)).flat(), []);
  const most = start + 'aB3'.repeat(700).slice(0, 2048 - start.length);
  assert.ok(urlsIn(V.linkSpans(rowsOf(most, 45), 45)).every((l) => l[0] === most));
  // tmux writes where it is over the end of the first row while one scrolls.
  for (const at of ['[12/345]', '12:50:00 [22/22]', '12:50 [1/22]', '28Dec [1/22]', '(5 results) [1/2]']) {
    const r = rowsOf(SIGNIN.aws, 45);
    r[0] = r[0].slice(0, -at.length) + at;
    assert.deepStrictEqual(urlsIn(V.linkSpans(r, 45)).flat(), [], at);
    assert.deepStrictEqual(urlsIn(V.linkSpans(['https://x.dev/a'.padEnd(45 - at.length) + at, 'b'], 45)), [['https://x.dev/a'], []], at);
  }
});

test('hostile rows cost next to nothing', () => {
  const N = 200000;
  const fill = (row) => Array(Math.ceil(N / row.length)).fill(row);
  const full = (s, n = 45) => s.repeat(n).slice(0, n);
  const big = {
    urls: fill(full('https://a.example/x?u=', 44) + '='), param: fill('https://a.example/x?u='), data: ['https://a.example/x?', ...fill(full('aB3'))].map((x) => x.padEnd(45, 'q')),
    nested: fill('https://a.example/x?u='.padEnd(42, 'a') + '&v='), hosts: fill(full('https://a.example/?u=https://', 45)),
    each: fill('https://a.example/x?u=abcdefghijklmnopqrstuvw'), wide: ['https://a.example/x?'.padEnd(45, 'x'), 'a'.repeat(N)], both: ['https://a.example/x?' + 'a'.repeat(N), 'b'.repeat(N)],
    parens: ['https://a.example/x?' + ')'.repeat(N), ')'.repeat(N)], dots: fill('https://a.example/'.padEnd(45, '.')), under: fill('https://a.example/?'.padEnd(45, '_')), md: fill(full('](https://a')), schemes: [full('https://', N), full('https://', N)],
    one: ['https://a.example/' + full('a_', N)], emph: [full('_a https://a.b/?c_ ', N)], indent: fill(' '.repeat(20) + 'https://a.b/?cdefghijklm'), blank: ['https://a.example/x?'.padEnd(45, 'x'), ' '.repeat(N) + 'x'],
    dates: ['https://a.example/x?'.padEnd(45, 'x'), '1:'.repeat(N / 2)], ats: ['https://a.example/x?'.padEnd(45, 'x'), 'a@'.repeat(N / 2)],
  };
  for (const [name, texts] of Object.entries(big)) {
    const t0 = process.cpuUsage().user;
    V.linkSpans(texts, 45);
    const ms = (process.cpuUsage().user - t0) / 1000;
    assert.ok(ms < 200, `${name}: ${ms} ms`);
  }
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
