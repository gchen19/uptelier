// FPGA and ASIC tool reports: what matters on top, the paths under it, and the
// whole text below. The numbers come from report-parse.js and are shown as the
// report has them; what it doesn't say is said to be missing.
import { logText } from './log-parse.js';
import { parseReport } from './report-parse.js';
import { el } from './chip-panel.js';
import { readRun, showRun } from './librelane-run.js';

const LINE = 17; // px, as in report.css
const n = (v) => (v === null || v === undefined ? '' : v.toLocaleString('en-US', { maximumFractionDigits: 4 }));
// Slack keeps its sign and its digits.
const fix = (v) => (v === null ? '\u2013' : String(v).replace('-', '\u2212'));
const NAMES = { setup: 'Setup', hold: 'Hold', recovery: 'Recovery', removal: 'Removal' };

function parse(text, ctx) {
  if (text.length < 1.5e6) return parseReport(text);
  return new Promise((resolve, reject) => {
    const w = new Worker(new URL('./report-worker.js', import.meta.url), { type: 'module' });
    const end = (f, v) => { w.terminate(); ctx.signal.removeEventListener('abort', stop); f(v); };
    const stop = () => end(reject, new DOMException('closed', 'AbortError'));
    ctx.signal.addEventListener('abort', stop);
    w.onerror = (e) => { e.preventDefault(); end(reject, new Error(e.message || 'The report could not be read.')); };
    w.onmessage = ({ data }) => { if (data.f !== undefined) ctx.status(`Reading the report… ${Math.round(data.f * 100)}%`); else if (data.error) end(reject, new Error(data.error)); else end(resolve, data.ok); };
    w.postMessage(text);
  });
}

// How many rows a line takes when it is wrapped at `cols` letters: words stay
// whole if they can. Near enough; what is on screen is measured.
function guessRows(s, cols) {
  if (s.length <= cols && !s.includes('\t')) return 1;
  if (s.length > 4000) return Math.ceil(s.length / cols);
  let rows = 1, col = 0, word = 0; // letters in this row, and since it could last break
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 32) { col++; word = 0; continue; } // spaces hang over the edge
    if (c === 9) { col += 8 - (col % 8); word = 0; continue; }
    if (col >= cols) { rows++; if (word >= cols) word = 0; col = word; }
    col++; word = c === 45 ? 0 : word + 1;
  }
  return rows;
}

export async function mount(body, ctx) {
  await ctx.css('report.css');
  const text = logText(await ctx.bytes());
  if (ctx.signal.aborted) throw new DOMException('closed', 'AbortError');
  let r = null;
  try { r = await parse(text, ctx); } finally { ctx.status(''); }
  if (!r) throw Object.assign(new Error(ctx.ext === 'log' ? 'This log names no tool this view knows.' : 'This is not a report from a tool this view knows.'), { useSource: true });
  // LibreLane stopped there if its error.log, next to this one, ends the same.
  if (r.log && r.log.unsure) {
    const list = await ctx.siblings().catch(() => []), e = list.some((f) => f.name === 'error.log') && await ctx.sibling('error.log');
    if (ctx.signal.aborted) throw new DOMException('closed', 'AbortError');
    if (e && logText(e).trimEnd().split(/\r?\n/).pop() === r.log.unsure.line) r.log.result = { head: `The flow did not get past ${r.log.unsure.step}`, state: 'bad' };
  }
  const run = r.log && r.log.flow ? await readRun(ctx, r.log.flow) : null;
  if (ctx.signal.aborted) throw new DOMException('closed', 'AbortError');
  const lines = text.split(/\r?\n/);
  const saved = ctx.state || {};
  const root = el('div', 'rep'), page = el('div', 'rep-in');
  root.tabIndex = -1;
  root.append(page);
  body.append(root);

  // ---- verdict ----
  const failing = (r.setup && r.setup.met === false) || r.clocks.some((c) => c.met === false) || r.paths.some((p) => p.met === false && p.check === 'setup'), holdBad = (r.hold && r.hold.met === false) || r.paths.some((p) => p.met === false && p.check === 'hold');
  const others = ['recovery', 'removal'].filter((k) => r.paths.some((p) => p.met === false && p.check === k)).map((k) => NAMES[k]);
  const partial = r.timing && r.missing.includes('hold timing'), noSetup = r.timing && r.missing.includes('setup timing') && !r.missing.includes('hold timing');
  let [state, head] = !r.timing && r.about ? [r.about.state, r.about.head] : !r.timing ? ['', r.usage.length ? 'Resource use' : r.cells ? 'Cell statistics' : 'Report']
    : r.met === false ? ['bad', failing && holdBad ? 'Setup and hold are violated' : holdBad ? 'Hold is violated' : failing && r.clocks.some((c) => c.met === false && c.target) && !r.setup ? 'Too slow for the clock' : failing ? 'Setup is violated' : others.length ? `${others.join(' and ')} ${others.length > 1 ? 'are' : 'is'} violated` : 'Timing is not met']
      : r.met === true ? ['met', noSetup ? 'Hold is met' : partial ? (r.setup || r.paths.some((p) => p.slack !== null) ? 'Setup is met' : 'Fast enough for the clock') : 'Timing is met'] : ['', r.unconstrained ? 'No timing constraints' : 'Timing without a verdict'];
  // A log: how the run went comes before what it says about the design.
  const log = r.log, many = (k, one) => `${n(k)} ${one}${k === 1 ? '' : 's'}`;
  let went = '';
  if (log) {
    const guess = r.timing && r.setup && /estimate/.test(r.setup.of || '');
    if (guess) head += ', by the tool\u2019s estimate';
    const bad = log.failed ? `${log.failed} failed` : log.errors ? many(log.errors, 'error') : '', design = r.met === false ? head : '';
    const talk = log.critical ? many(log.critical, 'critical warning') : log.warnings ? many(log.warnings, 'warning') : '';
    if (log.result && log.result.state === 'bad') { [state, head] = ['bad', log.result.head]; if (log.flow && !log.flow.saved) went = log.flow.last; }
    else if (bad) { [state, head] = ['bad', bad]; went = design; } else if (log.ended === false && run) {
      [state, head] = ['', `At ${log.flow.step}`];
      went = 'The flow is still running, or it was stopped.';
    } else if (log.ended === false) {
      [state, head] = [design ? 'bad' : '', 'The log has no end yet'];
      went = [`The tool is still running, or it was stopped${log.at ? `. Last step named: ${log.at}` : ''}.`, design].filter(Boolean).join(' ');
    } else if (log.result) [state, head] = [log.result.state, log.result.head];
    else if (r.met === null) [state, head] = [log.critical ? '' : log.ended ? 'met' : '', log.ended ? `${r.about && /succeeded$/.test(r.about.head) ? r.about.head : 'Finished'}${talk ? `, ${talk}` : ' without warnings'}` : talk || 'No errors or warnings in this log'];
    r.checked = 'Messages';
  }
  const v = el('section', `rep-card rep-verdict ${state}`), mark = el('span', 'rep-mark', state === 'met' ? '\u2713' : state === 'bad' ? '!' : 'i'), vt = el('div');
  mark.setAttribute('aria-hidden', 'true');
  const design = (r.facts.find((f) => f[0] === 'Design') || [])[1], says = r.verdict && `The tool says: ${r.verdict}`;
  vt.append(el('h2', '', head), el('p', '', [r.tools.join(' + '), design].filter(Boolean).join(' · ')));
  if (went) vt.append(el('p', '', went));
  if (says) vt.append(el('p', '', says));
  if (r.unconstrained) vt.append(el('p', '', 'Without constraints the tool checks no slack, so this is no statement about speed.'));
  v.append(mark, vt);
  page.append(v);
  // Where the tool says it is, and the file it is about.
  const goTo = (line, at) => {
    const d = el('div', 'rep-go'), j = el('button', 'rep-jump', 'Show in the text');
    j.type = 'button';
    j.onclick = () => jump(line);
    d.append(j);
    if (at && ctx.openRef) {
      const o = el('button', 'rep-jump', `Open ${at.replace(/^.*[\\/]/, '')}`);
      o.type = 'button'; o.title = at;
      o.onclick = () => ctx.openRef(at);
      d.append(o);
    }
    return d;
  };
  function card(title, small) { const c = el('section', 'rep-card'), h = el('h3', '', title); if (small) h.append(el('small', '', small)); c.append(h); page.append(c); return c; }
  if (log && log.first) {
    const c = el('section', 'rep-card rep-first');
    c.append(el('h3', '', log.errors > 1 ? 'The first error' : 'The error'), el('p', '', log.first.text));
    if (log.first.at) c.append(el('p', 'rep-at', log.first.at));
    c.append(goTo(log.first.line, log.first.at));
    page.append(c);
  }

  // The folder this log is in: a whole LibreLane run.
  const lane = run && showRun(ctx, log.flow, run, card, !!log.result && log.result.state === 'bad', saved.run);
  if (lane) { if (log.result && log.result.state === 'bad' && !log.flow.saved) vt.append(lane.logButton()); else if (run.final && state === 'met' && lane.findings.length) vt.append(el('p', 'rep-bad', `With findings: ${lane.findings.join(', ')}`)); r.tiles.push(...lane.tiles); if (lane.corners) r.tables.unshift(lane.corners); }

  // ---- tiles ----
  const tiles = [], tile = (label, value, unit, note, bad) => tiles.push({ label, value, unit, note, bad });
  if (log) for (const [name, k, bad] of [['Errors', log.errors, true], ['Critical warnings', log.critical, true], ['Warnings', log.warnings, false]]) if (k || (name !== 'Critical warnings' && !lane)) tile(name, n(k), '', '', bad && k > 0);
  for (const [k, name, a, b] of [['setup', 'Setup', 'WNS', 'TNS'], ['hold', 'Hold', 'WHS', 'THS']]) {
    const s = r[k];
    if (!s) continue;
    if (s.wns !== null) tile(s.clipped ? `${name}, ${a}` : s.of === 'worst path listed' ? `${name}, worst listed path` : `${name} slack, worst (${a})`, fix(s.wns), s.unit, s.clipped ? ['0 when nothing fails', s.of].filter(Boolean).join(' \u00b7 ') : s.of && s.of !== 'worst path listed' ? s.of : '', s.wns < 0);
    if (s.tns !== null && s.tns !== undefined) tile(`${name} slack, total (${b})`, fix(s.tns), s.unit, s.wns === null && s.of ? s.of : '', s.tns < 0);
    if (s.failing !== null && s.failing !== undefined && s.total) tile(`${name} endpoints failing`, n(s.failing), `of ${n(s.total)}`, '', s.failing > 0);
  }
  for (const k of ['recovery', 'removal']) {
    const l = r.paths.filter((p) => p.sta && p.check === k && p.slack !== null), w = l.length ? Math.min(...l.map((p) => p.slack)) : 0;
    if (l.length) tile(`${NAMES[k]}, worst listed path`, fix(w), l[0].unit, '', w < 0);
  }
  if (r.pulse && r.pulse.wns !== null) tile('Pulse width slack', fix(r.pulse.wns), r.pulse.unit, '', r.pulse.wns < 0);
  const fastest = r.clocks.filter((c) => c.fmax).sort((a, b) => (a.target ? a.fmax / a.target : 9) - (b.target ? b.fmax / b.target : 9))[0];
  if (fastest) tile(r.clocks.filter((c) => c.fmax).length > 1 ? `Fmax, ${fastest.name}` : 'Fmax', String(fastest.fmax), 'MHz', fastest.target ? `target ${fastest.target} MHz` : '', fastest.met === false);
  for (const [a, b] of r.extra) tile(a, b, '', '', /errors/i.test(a) && b !== '0');
  if (r.cells) { if (r.cells.count !== null) tile('Cells', n(r.cells.count), ''); if (r.cells.area !== null) tile('Chip area', n(r.cells.area), ''); for (const s of r.cells.sums) tile(s.label, n(s.n), '', 'counted by cell name'); if (r.cells.lcs) tile('Logic cells, estimated', n(r.cells.lcs), ''); }
  for (const t of r.tiles) tile(t.label, t.value.replace(/^-/, '\u2212'), t.unit, t.note, t.bad);
  if (tiles.length) {
    const g = el('section', 'rep-tiles');
    for (const t of tiles) { const q = el('div', 'rep-tile' + (t.bad ? ' bad' : '')), b = el('b', '', t.value); if (t.unit) b.append(el('small', '', t.unit)); q.append(el('span', '', t.label), b); if (t.note) q.append(el('span', '', t.note)); g.append(q); }
    page.append(g);
  }
  if ((r.setup && !r.setup.unit && r.setup.unit !== undefined) || (lane && lane.corners)) page.append(el('p', 'rep-note', 'This report doesn\u2019t name its time unit. It is the one of the cell library: usually ns, for some processes ps.'));

  if (lane) { lane.checks(); lane.chip(); }

  function bar(label, right, frac, cls, mark2) {
    const b = el('div', 'rep-bar'), val = el('span');
    val.append(...right);
    b.append(el('span', '', label), val);
    if (frac !== null) { const t = el('div', 'rep-track'), i = el('i', cls); i.style.width = `${Math.max(0, Math.min(100, frac * 100))}%`; if (!frac) i.style.minWidth = '0'; t.append(i); if (mark2) { const u = el('u'); u.style.left = `calc(${mark2 * 100}% - 1px)`; t.append(u); } b.append(t); }
    return b;
  }
  // A long list shows its first rows and a button for the rest.
  function rest(c, rows, first, what) {
    c.append(...rows.slice(0, first));
    if (rows.length <= first) return;
    const b = el('button', 'rep-more', rows.length - first === 1 ? 'Show 1 more' : `Show ${rows.length - first} more ${what}`);
    b.onclick = () => b.replaceWith(...rows.slice(first));
    c.append(b);
  }

  // ---- findings of the rule checks, and tables ----
  if (r.unread) page.append(el('p', 'rep-note', 'This view knows the tool, but not this kind of report. The text is below.'));
  if (r.checks.length) {
    const c = card(r.checked || 'Findings', 'the serious ones first');
    // Critical before warnings before the rest, in a log errors before all; the
    // tool's order otherwise.
    const rank = (k) => (log && k.severity === 'Error' ? 0 : k.bad ? 1 : /^Warn/i.test(k.severity) ? 2 : 3);
    rest(c, [...r.checks].sort((a, b) => rank(a) - rank(b)).map(finding), 12, log ? 'kinds' : 'rules');
  }
  function finding(k) {
    const box = el('div', 'rep-check' + (k.bad ? ' bad' : '')), b = el(k.items.length ? 'button' : 'div', 'rep-rule'), t = el('span');
    t.append(el('b', '', k.rule), ' ', el('small', k.bad ? 'rep-bad' : '', k.severity), el('em', '', k.text));
    b.append(t, el('span', 'rep-count', k.count === null ? '' : n(k.count)));
    box.append(b);
    if (!k.items.length) return box;
    b.type = 'button';
    b.append(el('span', 'rep-chev', '\u25b6'));
    b.lastChild.setAttribute('aria-hidden', 'true');
    b.setAttribute('aria-expanded', 'false');
    let open = null;
    b.onclick = () => {
      if (open) { open.remove(); open = null; } else {
        open = el('div', 'rep-items');
        rest(open, k.items.map((x) => {
          const q = el('div', 'rep-item');
          q.append(el('b', '', x.title));
          if (x.text) q.append(el('p', '', x.text));
          q.append(goTo(x.line, x.at));
          return q;
        }), 10, 'of these');
        if (k.count > k.items.length) open.append(el('p', 'rep-note', `The first ${n(k.items.length)} of ${n(k.count)}; all are in the text below.`));
        box.append(open);
      }
      b.setAttribute('aria-expanded', String(!!open));
    };
    return box;
  }
  function grid(t) {
    const c = card(t.title, t.note), sc = el('div', 'rep-table'), tb = el('table'), hd = el('tr');
    // A column is a column of numbers when all it has is numbers.
    const right = t.head.map((_, k) => k > 0 && t.rows.every((x) => /^(<?-?[\d.,]+%?|---|NA|)$/.test(x.cells[k])));
    t.head.forEach((h, k) => { const q = el('th', right[k] ? 'num' : '', h); q.scope = 'col'; hd.append(q); });
    const th = el('thead'), body2 = el('tbody');
    th.append(hd); tb.append(th, body2); sc.append(tb); c.append(sc);
    sc.tabIndex = 0;
    sc.setAttribute('role', 'region');
    sc.setAttribute('aria-label', t.title);
    const rows = t.rows.map((x) => {
      const q = el('tr');
      x.cells.forEach((v, k) => { const d = el('td', right[k] ? 'num' : v.length > 48 ? 'long' : '', v.replace(/^-(?=\d)/, '\u2212')); if (!k && x.depth) d.style.paddingLeft = `${10 + Math.min(x.depth, 8) * 14}px`; q.append(d); });
      return q;
    });
    const first = rows.length > 16 ? 12 : rows.length;
    body2.append(...rows.slice(0, first));
    if (first < rows.length) { const b = el('button', 'rep-more', `Show ${n(rows.length - first)} more`); b.type = 'button'; b.onclick = () => { body2.append(...rows.slice(first)); b.remove(); }; c.append(b); }
  }
  for (const t of r.tables) grid(t);
  if (lane) lane.steps();
  if (r.notes.length) { const c = card(log ? 'Also in the log' : 'Also in the report'); for (const x of r.notes.slice(0, 20)) c.append(el('p', 'rep-note', x)); }

  // ---- clocks ----
  if (r.clocks.length) {
    const c = card('Clocks', r.clocks.some((x) => x.fmax && x.target) ? 'reached against target' : '');
    const rows = [...r.clocks].sort((a, b) => (a.met === false ? 0 : 1) - (b.met === false ? 0 : 1)).map((k) => {
      const right = [];
      if (k.fmax) { right.push(el('b', k.met === false ? 'rep-bad' : '', `${k.fmax} MHz`)); if (k.target) right.push(` of ${k.target}`); } else {
        const bits = [];
        if (k.target) bits.push(`${k.target} MHz`); if (k.wns !== null && k.wns !== undefined) bits.push(`setup ${fix(k.wns)}`); if (k.whs !== null && k.whs !== undefined) bits.push(`hold ${fix(k.whs)}`);
        right.push(bits.join(' · ') || (k.met === null ? 'nothing timed' : ''));
        if (k.met === false) right.push(' ', el('b', 'rep-bad', 'failed')); else if (k.met === true && !bits.length) right.push(el('b', 'rep-good', 'met'));
      }
      const top = k.fmax && k.target ? Math.max(k.fmax, k.target) : 0;
      const b = bar(k.name, right, top ? k.fmax / top : null, k.met === false ? 'bad' : 'ok', top && k.target < top ? k.target / top : 0);
      if (k.note) { const s = b.firstChild; s.append(' ', el('small', 'rep-note', k.note)); }
      return b;
    });
    rest(c, rows, 8, 'clocks');
  }

  // ---- resources ----
  if (r.usage.length) {
    const main = r.usage.filter((u) => u.main), others = r.usage.filter((u) => !u.main), c = card('Resources');
    const row = (u) => {
      const f = u.total ? u.used / u.total : null, right = [el('b', '', n(u.used))];
      if (u.total) right.push(` of ${n(u.total)}`);
      if (u.pct !== null) right.push(` · ${u.less ? '<' : ''}${u.pct}%`);
      const b = bar(u.label, right, f, f >= 0.9 ? 'full' : f >= 0.75 ? 'high' : '');
      if (u.depth) b.style.paddingLeft = `${Math.min(u.depth, 5) * 14}px`;
      return b;
    };
    const rows = main.map(row), all = rows.concat(others.filter((u) => u.used || !main.length).map(row));
    rest(c, all, main.length || 10, 'rows');
    const zero = others.filter((u) => !u.used).length;
    if (main.length && zero) c.append(el('p', 'rep-note', zero === 1 ? 'One other kind of block is not used at all.' : `${zero} other kinds of block are not used at all.`));
  }
  if (r.cells && r.cells.list.length) {
    const c = card('Cells', r.cells.module ? `in ${r.cells.module}` : ''), top = r.cells.list.reduce((a, x) => Math.max(a, x.n), 1);
    rest(c, r.cells.list.map((x) => bar(x.name, [el('b', '', n(x.n))], x.n / top, '')), 8, 'kinds');
  }

  // ---- paths ----
  const cards = [];
  const pathHead = el('span');
  pathHead.id = 'rep-paths';
  let hasPaths = false;
  const order = [...new Set(r.paths.map((p) => p.check))].sort((a, b) => worst(a) - worst(b) || (a === 'hold') - (b === 'hold'));
  function worst(k) { return r.paths.some((p) => p.check === k && p.met === false) ? 0 : 1; }
  for (const k of order) {
    const list = r.paths.filter((p) => p.check === k), h = el('h3', 'rep-out', list[0].slack === null ? 'Slowest paths' : `${NAMES[k] || k} paths`);
    if (list[0].slack !== null) h.append(el('small', '', 'worst first'));
    if (!hasPaths) { h.id = 'rep-paths-head'; hasPaths = true; }
    const box = el('section', 'rep-paths'), els = list.map((p) => pathCard(p));
    page.append(h, box);
    rest(box, els, 5, 'paths');
  }
  if (r.more) page.append(el('p', 'rep-note', `${n(r.more)} more paths are in the text below.`));

  function pathCard(p) {
    const box = el('article', 'rep-path' + (p.met === false ? ' bad' : '')), b = el('button'), s = el('div', 'rep-slack' + (p.met === false ? ' rep-bad' : '')), ends = el('div', 'rep-ends'), chev = el('span', 'rep-chev', '\u25b6'), meta = el('div', 'rep-meta');
    if (p.slack !== null) s.append(fix(p.slack), el('small', '', p.met === false ? 'violated' : 'slack' + (p.unit ? `, ${p.unit}` : ''))); else s.append(p.delay === null ? '\u2013' : String(p.delay), el('small', '', `${p.unit || ''} delay`.trim()));
    if (p.title) { const t = el('div', '', p.title); t.dataset.k = ''; t.style.fontFamily = 'var(--font-sans)'; t.classList.add('rep-title'); ends.append(t); }
    for (const [k, x] of [['from', p.from], ['to', p.to]]) { const d = el('div', '', tail(x)); d.dataset.k = k; ends.append(d); }
    const m = [];
    if (p.group && !p.title) m.push(p.group); if (p.delay !== null && p.slack !== null) m.push(`${p.delay} ${p.unit} delay`); if (p.requirement !== null) m.push(`${p.requirement} ${p.unit} allowed`); if (p.levels !== null) m.push(`${p.levels} level${p.levels === 1 ? '' : 's'}`); if (p.corner) m.push(p.corner);
    for (const x of m) meta.append(el('span', '', x));
    if (p.logic !== null && p.route !== null) { meta.append(el('span', 'rep-key', `logic ${p.logic}`), el('span', 'rep-key net', `wires ${p.route}`)); }
    chev.setAttribute('aria-hidden', 'true');
    b.append(s, ends, chev, meta);
    if (p.logic !== null && p.route !== null && p.logic + p.route > 0) { const sp = el('div', 'rep-split'), a = el('i'), c = el('i'); a.style.flex = String(Math.max(0, p.logic)); c.style.flex = String(Math.max(0, p.route)); sp.append(a, c); b.append(sp); }
    b.setAttribute('aria-expanded', 'false');
    let open = null;
    const flip = () => { if (open) { open.remove(); open = null; } else { open = steps(p); box.append(open); } b.setAttribute('aria-expanded', String(!!open)); };
    b.onclick = flip;
    box.append(b);
    cards.push({ p, flip, isOpen: () => !!open });
    return box;
  }
  // Long hierarchical names differ at their end.
  function tail(s) { return s.length > 60 ? '\u2026' + s.slice(-58) : s || '\u2013'; }
  function steps(p) {
    const d = el('div', 'rep-steps');
    for (const [k, x] of [['From', p.from], ['To', p.to]]) { const q = el('p'); q.append(el('span', '', k + ' '), x); d.append(q); }
    let part = '';
    const max = p.steps.reduce((a, s) => Math.max(a, s.part.startsWith('Data') || s.part === '' ? s.incr || 0 : 0), 0);
    if (p.steps.length) { const h = el('div', 'rep-step head'); h.append(el('div', '', 'Step'), el('span', '', 'adds'), el('span', '', 'so far')); d.append(h); } else d.append(el('p', 'rep-note', 'The report gives no single steps for this path.'));
    for (const s of p.steps) {
      if (s.part !== part && (part || s.part !== 'Data path')) d.append(el('h4', '', s.part));
      part = s.part;
      const q = el('div', `rep-step ${s.kind}`), a = el('div');
      const name = s.name || s.what || '\u2013', nb = el('b', '', name.length > 84 ? `${name.slice(0, 32)}\u2026${name.slice(-48)}` : name);
      nb.title = name;
      a.append(nb);
      const sub = [s.name ? s.what : '', s.net ? `drives ${s.net}` : ''].filter(Boolean).join(' · ');
      if (sub) a.append(el('em', '', sub));
      if (max > 0 && s.incr > 0 && part === 'Data path' && s.kind !== 'other') { const i = el('s'); i.style.width = `${Math.max(1, s.incr / max * 100)}%`; a.append(i); }
      q.append(a, el('span', '', s.incr === null ? '' : fix(s.incr)), el('span', '', s.total === null ? '' : fix(s.total)));
      d.append(q);
    }
    const j = el('button', 'rep-jump', 'Show in the text');
    j.onclick = () => jump(p.line);
    d.append(j);
    return d;
  }

  // ---- about, and what is missing ----
  if (r.facts.length || r.missing.length) {
    const c = card(log ? 'About this run' : 'About this report');
    if (r.facts.length) { const dl = el('dl', 'rep-facts'); for (const [a, b] of r.facts) dl.append(el('dt', '', a), el('dd', '', b)); c.append(dl); }
    if (r.about) { const q = el('p', 'rep-note', 'These are the main parts of the report. All of it is in the text below.'); q.style.marginTop = '10px'; c.append(q); }
    if (r.missing.length) { const q = el('p', 'rep-note', `Not in this file: ${r.missing.join(', ')}.`); if (r.facts.length) q.style.marginTop = '10px'; c.append(q); }
  }

  // ---- the text: only the lines on screen are in the page ----
  const tc = el('section', 'rep-card rep-text'), th = el('h3', '', 'Full text'), sc = el('div', 'rep-scroll'), pre = el('pre', 'rep-lines');
  th.append(el('small', '', `${n(lines.length)} lines`));
  let wide = 0;
  for (const s of lines) if (s.length > wide) wide = s.length;
  // Browsers stop at about 16 million pixels of height.
  const ROWS = 900000, TOP = 10, short = el('small');
  let shown = 0;
  sc.append(pre);
  tc.append(th, sc);
  page.append(tc);
  let a0 = -1, b0 = -1, hit = -1, raf = 0;
  const top = () => sc.getBoundingClientRect().top - root.getBoundingClientRect().top;
  // Not wrapped, a line is a row and rows is null. Wrapped, rows[i] is a guess
  // until the line has been drawn, and at[i] the number of rows above it.
  // seen: the line at the top of the screen, and how far it is scrolled out.
  let rows = null, at = null, slip = 0, cols = 0, wideAt = 0, seen = null;
  const wrapOn = () => ctx.wrap.on(!!log); // a report is mostly tables: they keep their columns
  const rowOf = (i) => (rows ? at[i] + slip : i);
  function lineOf(row) {
    if (!rows) return Math.floor(row);
    if (row < slip) return Math.floor(row - slip);
    let a = 0, b = shown;
    while (a < b) { const m = (a + b + 1) >> 1; if (rowOf(m) <= row) a = m; else b = m - 1; }
    return a;
  }
  const size = () => { sc.style.height = `${rowOf(shown) * LINE + 24}px`; };
  const move = (i) => { pre.style.transform = `translateY(${rowOf(i) * LINE + TOP}px)`; };
  function layout() {
    const wrap = wrapOn();
    a0 = b0 = -1; slip = 0; rows = null; wideAt = sc.clientWidth;
    shown = Math.min(lines.length, ROWS);
    pre.classList.toggle('wrap', wrap);
    // The box keeps the width of the longest line, so it doesn't jump sideways.
    pre.style.minWidth = wrap ? '' : `${Math.min(wide, 4000) + 4}ch`;
    if (wrap) {
      sc.scrollLeft = 0;
      cols = columns();
      rows = new Uint32Array(shown); at = new Uint32Array(shown + 1);
      let i = 0;
      for (; i < shown && at[i] < ROWS; i++) at[i + 1] = at[i] + (rows[i] = guessRows(lines[i], cols));
      shown = i;
    }
    size();
    short.textContent = `the first ${n(shown)} shown here`;
    if (shown < lines.length) th.append(short); else short.remove();
  }
  function columns() {
    pre.textContent = '0'.repeat(10);
    const r = document.createRange(), cs = getComputedStyle(pre);
    r.selectNodeContents(pre);
    return Math.max(1, Math.floor((pre.clientWidth - 2 * parseFloat(cs.paddingLeft)) / r.getBoundingClientRect().width * 10 + 0.01));
  }
  // The same line at the top as before the lines were laid out anew.
  function toSeen(s) {
    if (!s) return;
    const i = Math.min(s.line, shown - 1), off = s.off < LINE ? s.off : rows ? Math.min(s.off, (rows[i] - 1) * LINE) : 0;
    root.scrollTop += top() + TOP + rowOf(i) * LINE + off;
  }
  // The guesses for the lines a..b, which are in the page now, put right. That
  // must not move what is being read, nor touch the scrolling: the difference is
  // kept in slip until the first line is near.
  function measure(a, b, y) {
    const r = document.createRange(), keep = Math.min(b - 1, Math.max(a, lineOf(y / LINE))), before = rowOf(keep);
    let from = -1;
    for (let i = a; i < b; i++) {
      const s = lines[i], node = pre.childNodes[i - a];
      if (s.length <= cols / 2 && !s.includes('\t')) continue; // one row, also with wide letters
      r.setStart(node.firstChild || node, 0); r.setEnd(node.firstChild || node, s.length);
      const k = Math.max(1, Math.round(r.getBoundingClientRect().height / LINE));
      if (k !== rows[i]) { rows[i] = k; if (from < 0) from = i; }
    }
    if (from < 0 && !(slip && a === 0)) return;
    if (from >= 0) for (let i = from; i < shown; i++) at[i + 1] = at[i] + rows[i];
    slip += before - rowOf(keep);
    const d = a === 0 ? slip : 0;
    slip -= d;
    size(); move(a);
    if (d && y > 0) root.scrollTop -= d * LINE;
    later();
  }
  function draw() {
    raf = 0;
    const y = -top() - TOP, h = root.clientHeight;
    wrapBtn.hidden = y + h < 0;
    if (y + h < 0) slip = 0; // all of it is below the screen
    const a = Math.max(0, lineOf(y / LINE) - 30), b = Math.min(shown, lineOf((y + h) / LINE) + 31), l = lineOf(y / LINE);
    seen = y > 0 && l < shown ? { line: l, off: y - rowOf(l) * LINE } : null;
    if (b <= a) { if (a0 !== -1) { pre.replaceChildren(); a0 = b0 = -1; } return; }
    if (a === a0 && b === b0) return;
    a0 = a; b0 = b;
    move(a);
    if (rows) {
      // A text node for each line, so that each can be measured.
      pre.replaceChildren(...lines.slice(a, b).map((s, i) => (a + i === hit ? el('span', 'hit', `${s || ' '}\n`) : document.createTextNode(`${s}\n`))));
      measure(a, b, y);
    } else if (hit >= a && hit < b) { const m = el('span', 'hit', lines[hit] || ' '); pre.replaceChildren(lines.slice(a, hit).join('\n') + (hit > a ? '\n' : ''), m, '\n' + lines.slice(hit + 1, b).join('\n')); } else pre.textContent = lines.slice(a, b).join('\n');
  }
  const later = () => { if (!raf) raf = requestAnimationFrame(draw); };
  root.addEventListener('scroll', later, { passive: true });
  const relayout = () => { if (!sc.clientWidth) return; const s = seen; layout(); toSeen(s); later(); };
  const ro = new ResizeObserver(() => { if (rows && sc.clientWidth && sc.clientWidth !== wideAt) relayout(); else later(); });
  ro.observe(root); ro.observe(page);
  function to(elm, dy = 12) { root.scrollTop += elm.getBoundingClientRect().top - root.getBoundingClientRect().top - dy; }
  function jump(line) { hit = line; a0 = -1; sc.scrollLeft = 0; root.scrollTop += top() + rowOf(line) * LINE - root.clientHeight * 0.2; later(); }

  window.addEventListener('textwrap', () => { wrapBtn.setAttribute('aria-pressed', String(wrapOn())); relayout(); }, { signal: ctx.signal });

  // ---- toolbar ----
  ctx.button({ label: 'Summary', icon: 'chart', title: 'Back to the summary', onClick: () => { root.scrollTop = 0; } });
  if (hasPaths) ctx.button({ label: 'Paths', icon: 'wave', title: 'The worst paths', onClick: () => to(page.querySelector('#rep-paths-head')) });
  ctx.button({ label: 'Full text', icon: 'file', title: log ? 'The log itself' : 'The report itself', onClick: () => to(tc) });
  const wrapBtn = ctx.button({ label: 'Wrap', title: 'Wrap long lines', pressed: wrapOn(), onClick: () => ctx.wrap.set(!wrapOn()) });
  wrapBtn.classList.add('rep-wrap');
  wrapBtn.hidden = true; // until the text is on the screen
  layout();

  if (saved.open) for (const k of saved.open) { const c = cards.find((x) => key(x.p) === k); if (c && !c.isOpen()) c.flip(); }
  function key(p) { return `${p.check} ${p.from} ${p.to}`; }
  // The place on the page: what is at the top of the screen, and how far from it.
  // More may have come above it since.
  function places() {
    const seen = {};
    return [...page.querySelectorAll('.rep-card, .rep-check')].map((e) => {
      const q = e.matches('.rep-check') ? e.dataset.key || e.querySelector('b').textContent : (e.querySelector('h3') || { firstChild: { data: '' } }).firstChild.data;
      const k = `${e.matches('.rep-check')} ${q}`;
      seen[k] = (seen[k] || 0) + 1;
      return { e, k: `${k} ${seen[k]}` };
    });
  }
  const from = (e) => e.getBoundingClientRect().top - root.getBoundingClientRect().top;
  function anchor() {
    if (!lane || root.scrollTop < 40) return null;
    const all = places().map(({ e, k }) => ({ k, y: from(e) })), p = all.find((x) => x.y >= 0 && x.y < root.clientHeight) || all.filter((x) => x.y < 0).pop();
    return p || null;
  }
  if (lane) await lane.ready();
  if (saved.scroll) root.scrollTop = saved.scroll;
  if (rows) toSeen(saved.seen);
  if (saved.at && lane) { const p = places().find((x) => x.k === saved.at.k); if (p) root.scrollTop += from(p.e) - saved.at.y; }
  later();

  return {
    dispose() { cancelAnimationFrame(raf); ro.disconnect(); if (lane) lane.dispose(); root.remove(); },
    state: () => ({ scroll: root.scrollTop, seen, open: cards.filter((c) => c.isOpen()).map((c) => key(c.p)), run: lane ? lane.state() : undefined, at: anchor() }),
    snapshot: () => snapshot(),
    context() {
      const out = [`${r.tools.join(' + ')} ${log ? 'log' : 'report'}${design ? ` of ${design}` : ''}: ${head.toLowerCase()}`];
      out.push(...tiles.slice(0, 10).map((t) => `${t.label} ${t.value}${t.unit ? ' ' + t.unit : ''}`));
      if (went) out.push(went);
      if (lane) out.push(lane.context());
      if (log && log.first) out.push(`first error (line ${log.first.line + 1}): ${log.first.at ? `${log.first.at}: ` : ''}${log.first.text.slice(0, 300)}`);
      out.push(...r.usage.filter((u) => u.main).slice(0, 6).map((u) => `${u.label} ${u.used}${u.total ? `/${u.total}` : ''}`));
      const o = cards.filter((c) => c.isOpen()).slice(0, 3);
      for (const c of o) out.push(`open path (line ${c.p.line + 1}) from ${c.p.from} to ${c.p.to}${c.p.slack === null ? '' : `, slack ${c.p.slack}`}`);
      out.push(...r.checks.filter((k) => k.count).slice(0, 8).map((k) => `${k.rule} (${k.severity}) ${k.count}\u00d7 ${k.text}`));
      if (r.missing.length) out.push(`not in the file: ${r.missing.join(', ')}`);
      return out.join('; ');
    },
  };

  // A picture of the summary, drawn from the numbers (a page can't photograph
  // its own HTML).
  function snapshot() {
    const cs = getComputedStyle(root), C = (x) => cs.getPropertyValue(x).trim(), W = 720, k = 2, font = (w, s) => `${w} ${s}px -apple-system, system-ui, sans-serif`;
    const bars = r.usage.filter((u) => u.main).slice(0, 8), ps = r.paths.slice(0, 5), clocks = r.clocks.filter((c) => c.fmax).slice(0, 4), rows = Math.ceil(tiles.length / 4);
    const H = 90 + rows * 74 + (clocks.length + bars.length) * 34 + (ps.length ? 20 + ps.length * 46 : 0) + 24;
    const c = document.createElement('canvas'), g = c.getContext('2d');
    c.width = W * k; c.height = H * k;
    g.scale(k, k); g.fillStyle = C('--bg'); g.fillRect(0, 0, W, H);
    const cut = (s, w) => { if (g.measureText(s).width <= w) return s; while (s && g.measureText(s + '\u2026').width > w) s = s.slice(0, -1); return s + '\u2026'; };
    const put = (s, x, y, f, col, w = W) => { g.font = f; g.fillStyle = col; g.fillText(cut(s, w), x, y); };
    const ink = C('--text'), dim = C('--text-dim'), bad = C('--danger');
    put(head, 20, 40, font(650, 22), state === 'bad' ? bad : state === 'met' ? C('--st-done') : ink, W - 40);
    put([ctx.name, r.tools.join(' + '), design].filter(Boolean).join(' · '), 20, 62, font(400, 13), dim, W - 40);
    let y = 82;
    tiles.forEach((t, i) => {
      const w = (W - 40 - 24) / 4, x = 20 + (i % 4) * (w + 8), ty = y + Math.floor(i / 4) * 74;
      g.fillStyle = C('--surface'); g.fillRect(x, ty, w, 66);
      put(t.label, x + 10, ty + 20, font(400, 10.5), dim, w - 20); put(`${t.value} ${t.unit || ''}`, x + 10, ty + 46, font(650, 18), t.bad ? bad : ink, w - 20);
    });
    y += rows * 74 + 10;
    const line = (l, right, f, col) => { put(l, 20, y + 10, font(500, 12.5), ink, W * 0.55); g.font = font(500, 12.5); const w = g.measureText(right).width; put(right, W - 20 - w, y + 10, font(500, 12.5), dim); if (f !== null) { g.fillStyle = C('--surface'); g.fillRect(20, y + 16, W - 40, 6); g.fillStyle = col; g.fillRect(20, y + 16, (W - 40) * Math.min(1, f), 6); } y += 34; };
    for (const q of clocks) line(q.name, `${q.fmax} MHz${q.target ? ` of ${q.target}` : ''}`, q.target ? q.fmax / Math.max(q.fmax, q.target) : null, q.met === false ? bad : C('--st-done'));
    for (const u of bars) line(u.label, `${n(u.used)}${u.total ? ` of ${n(u.total)}` : ''}${u.pct !== null ? ` · ${u.less ? '<' : ''}${u.pct}%` : ''}`, u.total ? u.used / u.total : null, C('--st-work'));
    if (ps.length) { put('Paths', 20, y + 14, font(650, 14), ink); y += 28; }
    for (const p of ps) { put(p.slack === null ? `${p.delay} ${p.unit}` : fix(p.slack), 20, y + 12, font(650, 15), p.met === false ? bad : ink, 90); put(`from ${tail(p.from)}`, 120, y + 6, '11px monospace', ink, W - 140); put(`to   ${tail(p.to)}`, 120, y + 22, '11px monospace', dim, W - 140); y += 46; }
    return new Promise((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error('No picture'))), 'image/png'));
  }
}
