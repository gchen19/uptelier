// The panel of Claude's background tasks (public/task-list.js) against a
// stand-in for its /tasks dialog over a slow link: what is on the screen is
// always a little old, and a key too many reaches Claude itself.
const test = require('node:test');
const assert = require('node:assert/strict');
const T = require('../public/task-list.js');

// As much of a page as the panel uses.
class El {
  constructor(tag) { this.tag = tag; this.childNodes = []; this.parent = null; this.dataset = {}; this.attrs = {}; this.hidden = false; this.className = ''; this.scrollTop = 0; this.text = ''; this.known = {}; this.classList = { toggle() {} }; }
  get textContent() { return this.childNodes.length ? this.childNodes.map((c) => c.textContent).join('') : this.text; }
  set textContent(s) { for (const c of this.childNodes) c.parent = null; this.childNodes = []; this.text = s; }
  get lastChild() { return this.childNodes[this.childNodes.length - 1]; }
  setAttribute(k, v) { this.attrs[k] = v; }
  remove() { if (this.parent) { this.parent.childNodes.splice(this.parent.childNodes.indexOf(this), 1); this.parent = null; if (this.has(global.document.activeElement)) global.document.activeElement = null; } }
  insertBefore(e, at) { e.remove(); const i = at ? this.childNodes.indexOf(at) : this.childNodes.length; this.childNodes.splice(i, 0, e); e.parent = this; }
  replaceChildren(...all) { while (this.childNodes.length) this.lastChild.remove(); all.forEach((e) => this.insertBefore(e, null)); }
  has(e) { return !!e && (e === this || this.childNodes.some((c) => c.has(e))); }
  contains(e) { return this.has(e) || Object.values(this.known).some((k) => k.has(e)); }
  all() { return this.childNodes.flatMap((c) => [c, ...c.all()]); }
  focus() { global.document.activeElement = this; }
  querySelector(c) { return this.known[c] || (this.known[c] = new El('div')); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// rtt: from a key to its picture. The keys that come with nothing open are in log.
function claude(names, { rtt = 60 } = {}) {
  global.document = { createElement: (t) => new El(t), activeElement: null };
  let jobs = names.map((id) => ({ id, label: 'cd /home/me/board &&…' }));
  let sel = 0, open = true, one = null, shown;
  const log = [];
  const screen = () => {
    if (!open) return ['hello', '─'.repeat(41), '❯ ', '─'.repeat(41), '  auto mode on'];
    if (one) return ['▔'.repeat(41), `  ${one.id}`, '  shell', '', '  Status:   running', '  Command:  make', '', '  Output', '  No output yet', '', '  ← to go back · x to stop ·', '  enter/space to close · esc to close'];
    return ['▔'.repeat(41), '  Background', `  ${jobs.length} shells`, '', ...jobs.map((j, i) => `${i === sel ? '  ❯ ' : '    '}● ${j.label}   running`), '', '      Earlier in this session (0)', '', '  x to stop · enter to view · esc to', '  close'];
  };
  const el = new El('div');
  const draw = () => { const s = screen(); setTimeout(() => { shown = s; const p = T.parseTasks(s); if (p) panel.show(p); else panel.hide(); }, rtt / 2); };
  const key = (k) => {
    if (!open) { log.push(`to Claude: ${JSON.stringify(k)}`); return; }
    if (k === '\x1b') open = false;
    else if (k === 'x') { const g = one || jobs[sel]; jobs = jobs.filter((j) => j !== g); log.push(`stopped ${g.id}`); one = null; sel = Math.max(0, Math.min(sel, jobs.length - 1)); if (!jobs.length) open = false; }
    else if (k === '\x1b[A') sel = Math.max(0, sel - 1);
    else if (k === '\x1b[B') sel = Math.min(jobs.length - 1, sel + 1);
    else if (k === '\r') one = jobs[sel];
    else if (k === '\x1b[D') one = null;
    draw();
  };
  const panel = T.create(el, { read: () => T.parseTasks(shown), type: (k) => { setTimeout(() => key(k), rtt / 2); return true; }, toast: (t) => log.push(`toast: ${t}`) });
  shown = screen();
  panel.show(T.parseTasks(shown));
  return {
    el, log, panel, isOpen: () => open,
    button: (act, i = 0) => [...el.known['.tk-body'].all(), ...el.known['.tk-end'].childNodes].filter((b) => b.dataset.tk === act)[i],
    close: () => panel.tap({ dataset: { tk: 'close' } }),
    ends(id) { jobs = jobs.filter((j) => j.id !== id); sel = Math.min(sel, jobs.length - 1); draw(); },
    starts(id) { jobs.unshift({ id, label: jobs[0].label }); sel++; draw(); },
  };
}

test('Close sends one Esc, however slow the link and often the tap', async () => {
  const [a, b] = [claude(['A'], { rtt: 300 }), claude(['A'], { rtt: 1700 })];
  a.close(); await sleep(150); a.close(); b.close();
  await sleep(3000);
  assert.deepEqual([a.isOpen(), a.log, b.isOpen(), b.log], [false, [], false, []]);
});

test('Close right after the only task was stopped sends nothing more', async () => {
  const c = claude(['A'], { rtt: 300 });
  c.panel.tap(c.button('stop')); await sleep(100);
  c.panel.tap(c.button('stop')); await sleep(150); c.close();
  await sleep(1500);
  assert.deepEqual([c.isOpen(), c.log], [false, ['stopped A']]);
});

test('Stop asks again when the list has changed since', async () => {
  for (const change of [(c) => c.ends('C'), (c) => c.starts('D')]) {
    const c = claude(['C', 'B', 'A']);
    c.panel.tap(c.button('stop', 1)); await sleep(50);
    assert.equal(c.button('stop', 1).textContent, 'Stop it?');
    change(c); await sleep(400);
    assert.equal(c.button('stop', 1).textContent, 'Stop');
    c.panel.tap(c.button('stop', 1)); await sleep(100);
    assert.deepEqual(c.log, []);
  }
  const c = claude(['C', 'B', 'A']);
  c.panel.tap(c.button('stop', 1)); await sleep(50); c.panel.tap(c.button('stop', 1)); await sleep(900);
  assert.deepEqual(c.log, ['stopped B']);
});

test('... and does not carry over to the next task', async () => {
  const c = claude(['B', 'A']);
  c.panel.tap(c.button('open', 0)); await sleep(700);
  c.panel.tap(c.button('stop')); await sleep(20);
  assert.equal(c.button('stop').textContent, 'Stop it?');
  c.panel.tap({ dataset: { tk: 'back' } }); await sleep(500);
  c.panel.tap(c.button('open', 1)); await sleep(900);
  assert.equal(c.button('stop').textContent, 'Stop');
  assert.deepEqual(c.log, []);
});

test('a redraw keeps the focus and the button', async () => {
  const c = claude(['B', 'A']);
  const b = c.button('stop', 1);
  b.focus();
  c.panel.tap(b); await sleep(50);
  assert.equal(c.button('stop', 1), b);
  assert.equal(global.document.activeElement, b);
  c.panel.tap(b); await sleep(900);
  assert.deepEqual(c.log, ['stopped A']);
  assert.equal(global.document.activeElement, c.el.known['.tk-close']);
  c.panel.hide();
});
