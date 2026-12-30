'use strict';
// A sign-in address in a real tmux, at the width of a phone (#195): printed,
// scrolled away and scrolled back to. tmux draws its rows one by one then, so
// nothing tells the terminal that they are one line. A tap on any of them must
// still open the whole address. Its own tmux server; skipped without tmux.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { endTmux } = require('../scripts/lib/end-tmux');
const { Terminal } = require('@xterm/headless');
const HearthChat = require('../public/chat-view.js');
const { TermLinks, pickLinks } = require('../public/file-links.js');

const COLS = 45, ROWS = 24;
const URL_AWS = 'https://oidc.us-east-1.amazonaws.com/authorize?response_type=code&client_id=Zm9vYmFyYmF6cXV4LXVzLWVhc3QtMQ&redirect_uri=http%3A%2F%2F127.0.0.1%3A43535%2Foauth%2Fcallback&state=0f6d2b1e-6a0b-4d55-9d3c-1d2f3a4b5c6d&code_challenge_method=S256&scopes=sso%3Aaccount%3Aaccess&code_challenge=E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';
const inRows = (indent) => URL_AWS.match(new RegExp(`.{1,${COLS - indent.length}}`, 'g')).map((r) => indent + r).join('\n');
const noTmux = process.platform === 'win32' || spawnSync('tmux', ['-V']).status !== 0;

test('tmux: printed, scrolled away, scrolled back: every row opens the whole address', { skip: noTmux && 'needs tmux' }, async (t) => {
  const pty = require('node-pty');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hb-lw-'));
  const env = { PATH: process.env.PATH, HOME: dir, TMUX_TMPDIR: dir, TERM: 'xterm-256color', LANG: 'C.UTF-8', PS1: '$ ', HISTFILE: '/dev/null' };
  const tmux = (...a) => { const r = spawnSync('tmux', ['-f', '/dev/null', ...a], { env, encoding: 'utf8' }); assert.strictEqual(r.status, 0, `${a}: ${r.stderr}`); return r.stdout; };
  const self0 = globalThis.self; // where file-links.js finds the finders on a page
  globalThis.self = { HearthChat };
  const ptys = [];
  t.after(() => {
    globalThis.self = self0;
    for (const p of ptys) { try { p.kill(); } catch (_) {} }
    endTmux(env);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  // The terminal breaks it, or the program did, with and without an indent.
  const kinds = { terminal: URL_AWS, program: inRows(''), indented: inRows('  ') };
  for (const [kind, text] of Object.entries(kinds)) {
    fs.writeFileSync(path.join(dir, kind), `Open this page:\n\n${text}\n\nThen enter the code:\n`);
    const s = `s-${kind}`;
    tmux('new-session', '-d', '-s', s, '-x', String(COLS), '-y', String(ROWS), '-c', dir, 'sh');
    tmux('set-option', '-t', s, 'status', 'off'); // as Hearthbay's own views
    const term = new Terminal({ cols: COLS, rows: ROWS, allowProposedApi: true });
    const p = pty.spawn('tmux', ['-T', '256,RGB,hyperlinks', 'attach', '-t', s], { name: 'xterm-256color', cols: COLS, rows: ROWS, env });
    ptys.push(p);
    p.onData((d) => term.write(d));
    const buf = () => term.buffer.active;
    const screen = () => Array.from({ length: ROWS }, (_, y) => { const l = buf().getLine(buf().viewportY + y); return l ? l.translateToString(true) : ''; });
    const until = async (what, fn) => {
      for (const t0 = Date.now(); Date.now() - t0 < 10000;) { if (fn(screen())) return; await new Promise((r) => setTimeout(r, 25)); }
      assert.fail(`${kind}: ${what}\n${screen().join('\n')}`);
    };
    const at = (rows, start) => rows.findIndex((r) => r.trimStart().startsWith(start));
    // The links of each row the address is on, asked for one by one.
    const check = (when) => {
      const rows = screen();
      const first = at(rows, 'https://oidc.'), last = rows.findIndex((r, y) => y > first && URL_AWS.endsWith(r.trim()) && r.trim());
      assert.ok(first >= 0 && last - first >= 7, `${kind}, ${when}:\n${rows.join('\n')}`);
      for (let y = first; y <= last; y++) {
        const l = TermLinks.prototype.lines.call({ term }, y, y + 1)[0];
        assert.deepStrictEqual(pickLinks(l.found, l.longer, () => null).filter((x) => x.url).map((x) => x.url), [URL_AWS], `${kind}, ${when}, row ${y - first}: ${rows[y]}`);
      }
      const spans = HearthChat.screenSpans(term, buf(), HearthChat.logicalLines(buf(), 0, ROWS));
      assert.deepStrictEqual([...new Set(spans.flat().filter((x) => x.url).map((x) => x.url))], [URL_AWS], `${kind}, ${when}`);
    };
    await until('the prompt', (r) => /[$#%>]/.test(r[0]));
    tmux('send-keys', '-t', s, `clear; cat ${kind}`, 'Enter');
    await until('the address', (r) => at(r, 'https://oidc.') >= 0 && at(r, 'Then enter') >= 0);
    check('as printed');
    tmux('send-keys', '-t', s, 'for i in 1 2 3 4 5 6 7 8 9; do echo; echo; echo; echo; echo away $i; done', 'Enter');
    await until('scrolled away', (r) => at(r, 'https://oidc.') < 0 && at(r, 'away 9') >= 0);
    tmux('copy-mode', '-t', s);
    // Row by row up to its first one, which comes in at the top of the screen,
    // under what tmux writes there: then there is no link. Never half of one.
    let seen = 0;
    for (let n = 0; n < 70 && seen < 4; n++) {
      tmux('send-keys', '-t', s, '-X', 'scroll-up');
      const pos = tmux('display-message', '-p', '-t', s, '#{scroll_position}').trim();
      await until(`scrolled to ${pos}`, (r) => r[0].includes(`[${pos}/`));
      const spans = HearthChat.screenSpans(term, buf(), HearthChat.logicalLines(buf(), 0, ROWS));
      for (const x of spans.flat()) assert.ok(!x.url || x.url === URL_AWS, `${kind}, ${pos} rows up: ${x.url}\n${screen().join('\n')}`);
      const y = at(screen(), 'https://oidc.');
      if (y === 0) assert.deepStrictEqual(spans.flat().filter((x) => x.url), [], screen().join('\n'));
      if (y > 0) { check(`${pos} rows up`); seen++; }
    }
    assert.strictEqual(seen, 4, `${kind}: never came back\n${screen().join('\n')}`);
    const wrapped = Array.from({ length: ROWS }, (_, y) => buf().getLine(y).isWrapped).filter(Boolean).length;
    assert.strictEqual(wrapped, 0, `${kind}: this tmux tells which rows are one line`);
    p.kill();
    term.dispose();
  }
});
