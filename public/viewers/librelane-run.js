// A whole LibreLane run on one page: what its checks found, the main numbers,
// the chip, and the way to every step's files. report.js shows it with the
// run's flow.log. The numbers are the run's own (metrics.json, or the state its
// last step was given), rounded; what is not in there is said to be missing.
import { el } from './chip-panel.js';

// ---- what the files say ----

// JSON as Python writes it, with values that are none.
export const stateOf = (text) => JSON.parse(text.replace(/([:[,]\s*)(?:-?Infinity|NaN)(?=\s*[,}\]])/g, '$1null'));

// A path as the run wrote it, seen from the run's folder.
export function inRun(p) {
  const parts = String(p || '').split(/[\\/]+/);
  // Folders above the run can look like a step's ("2024-chips").
  const from = parts.lastIndexOf('runs') + 1, i = parts.findIndex((s, k) => k >= from && k < parts.length - 1 && /^\d+-[a-z]/.test(s));
  return i < 0 || parts.includes('..') ? '' : parts.slice(i).join('/');
}

// name, the count that has to be 0, the step that made it, and which of that
// step's files says more (tried in this order).
const CHECKS = [
  ['Setup timing', ['timing__setup_vio__count'], /\.STA(?:Post|Mid|Pre)PNR/, [/^summary\.rpt$/], 'timing__setup__ws'],
  ['Hold timing', ['timing__hold_vio__count'], /\.STA(?:Post|Mid|Pre)PNR/, [/^summary\.rpt$/], 'timing__hold__ws'],
  ['Max slew', ['design__max_slew_violation__count'], /\.STA(?:Post|Mid|Pre)PNR/, [/^summary\.rpt$/], '', /^max slew\b/],
  ['Max capacitance', ['design__max_cap_violation__count'], /\.STA(?:Post|Mid|Pre)PNR/, [/^summary\.rpt$/], '', /^max cap/],
  ['Routing', ['route__drc_errors'], /DetailedRouting$/, [/\.log$/]],
  ['Antennas', ['antenna__violating__nets', 'route__antenna_violation__count'], /CheckAntennas/, [/^antenna\.rpt$/, /\.rpt$/, /\.log$/]],
  ['Magic design rules', ['magic__drc_error__count'], /^Magic\.DRC$/, [/\.lyrdb$/, /\.rpt$/, /\.log$/]],
  ['KLayout design rules', ['klayout__drc_error__count'], /^KLayout\.DRC$/, [/\.lyrdb$/, /\.log$/]],
  ['Magic and KLayout agree (XOR)', ['design__xor_difference__count'], /^KLayout\.XOR$/, [/\.log$/]],
  ['Layout matches the netlist (LVS)', ['design__lvs_error__count'], /^Netgen\.LVS$/, [/\.rpt$/, /\.log$/]],
  ['Power grid', ['design__power_grid_violation__count'], /GeneratePDN/, [/\.log$/]],
  ['Lint', ['design__lint_error__count'], /^Verilator\.Lint$/, [/\.log$/]],
];
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const short = (v) => String(Number(v.toFixed(4)));

// flow: as log-parse.js read it. m: the metrics.
// -> { checks: [{ name, count, slack, step, want }], missing: [name], tiles, corners }
export function summary(flow, m) {
  const out = { checks: [], missing: [], tiles: [], corners: null };
  const stepFor = (re) => [...flow.steps].reverse().find((s) => re.test(s.id)) || null;
  for (const [name, keys, re, want, slack, list] of CHECKS) {
    const k = keys.find((q) => isNum(m[q]));
    if (k) {
      // The corner with most of them, the slowest of equals: its checks.rpt has
      // the list.
      const pre = `${k}__corner:`, ws = (c) => { const v = m[`timing__setup__ws__corner:${c}`]; return isNum(v) ? v : Infinity; };
      const corner = !list || !m[k] ? '' : Object.keys(m).filter((q) => q.startsWith(pre) && m[q] > 0).map((q) => q.slice(pre.length)).sort((a, b) => m[pre + b] - m[pre + a] || (ws(a) - ws(b) || 0))[0] || '';
      out.checks.push({ name, count: m[k], slack: slack && isNum(m[slack]) ? short(m[slack]) : '', step: stepFor(re), want, corner, list });
    }
    else out.missing.push(name);
  }
  const tile = (label, value, unit = '', bad = false) => out.tiles.push({ label, value, unit, note: '', bad });
  const big = (v) => v.toLocaleString('en-US', { maximumFractionDigits: v < 1000 ? 2 : 0 });
  for (const [k, label] of [['timing__setup__ws', 'Setup slack, worst'], ['timing__hold__ws', 'Hold slack, worst']]) if (isNum(m[k])) tile(label, short(m[k]), '', m[k] < 0);
  const box = String(m.design__die__bbox || '').trim().split(/\s+/).map(Number);
  if (box.length === 4 && box.every(Number.isFinite)) tile('Die', `${big(box[2] - box[0])} \u00d7 ${big(box[3] - box[1])}`, '\u00b5m');
  if (isNum(m.design__instance__utilization)) tile('Core in use', String(Number((m.design__instance__utilization * 100).toFixed(1))), '%', m.design__instance__utilization > 1);
  if (isNum(m.design__instance__count)) tile('Cells', big(m.design__instance__count));
  if (isNum(m.design__instance__area)) tile('Cell area', big(m.design__instance__area), '\u00b5m\u00b2');
  if (isNum(m.route__wirelength)) tile('Wires', big(m.route__wirelength), '\u00b5m');
  if (isNum(m.power__total)) { const [f, u] = m.power__total >= 1 ? [1, 'W'] : m.power__total >= 1e-3 ? [1e3, 'mW'] : [1e6, '\u00b5W']; tile('Power', String(Number((m.power__total * f).toPrecision(3))), u); }

  const names = [];
  for (const k of Object.keys(m)) { const q = /^timing__(?:setup|hold)__ws__corner:(.+)$/.exec(k); if (q && !names.includes(q[1])) names.push(q[1]); }
  if (names.length) {
    const cols = [['Setup slack', 'timing__setup__ws'], ['Setup, total', 'timing__setup__tns'], ['Violations', 'timing__setup_vio__count'], ['Hold slack', 'timing__hold__ws'], ['Hold, total', 'timing__hold__tns'], ['Violations', 'timing__hold_vio__count']];
    out.corners = { title: 'Corners', note: '', head: ['Corner', ...cols.map((c) => c[0])], line: 0, rows: names.map((c) => ({ depth: 0, cells: [c, ...cols.map(([, k]) => { const v = m[`${k}__corner:${c}`]; return isNum(v) ? short(v) : ''; })] })) };
  }
  return out;
}

// ---- its files ----

// -> { metrics, at (the step they are from), final, picture, layout } or null when the log is not in its
// run's folder.
export async function readRun(ctx, flow) {
  const here = await ctx.list('');
  const there = flow.steps.filter((s) => here.some((f) => f.type === 'dir' && f.name === s.folder)).reverse();
  if (!there.length) return null;
  const json = async (p) => { const b = await ctx.sibling(p); try { return b && stateOf(new TextDecoder().decode(b)); } catch (_) { return null; } };
  const run = { metrics: null, at: there[0], final: false, picture: null, layout: '' };
  // An earlier run's results stay while the same folder is run again.
  if (flow.saved && here.some((f) => f.type === 'dir' && f.name === 'final')) {
    const inside = await ctx.list('final'), has = (n) => inside.some((f) => f.name === n), one = async (d, re) => { const f = has(d) && (await ctx.list(`final/${d}`)).find((x) => re.test(x.name)); return f ? `final/${d}/${f.name}` : ''; };
    const [m, gds, png] = await Promise.all([has('metrics.json') ? json('final/metrics.json') : null, one('gds', /\.gds$/i), one('render', /\.png$/i)]);
    if (m) Object.assign(run, { metrics: m, final: true, layout: gds, picture: png && await ctx.sibling(png) });
  }
  if (!run.metrics) {
    // What the last step was given has all that was known before it.
    // A step that has just begun may have nothing yet: then the one before.
    for (const s of there.slice(0, 3)) {
      const files = await ctx.list(s.folder), f = ['state_out.json', 'state_in.json'].find((x) => files.some((q) => q.name === x));
      const state = f ? await json(`${s.folder}/${f}`) : null;
      if (!state) continue;
      run.at = s; run.metrics = state.metrics || {}; run.layout = inRun(typeof state.gds === 'string' ? state.gds : state.def);
      break;
    }
  }
  run.metrics = run.metrics || {};
  return run;
}

// Where a corner's list begins. -> [path, line] or null
async function listOf(ctx, k) {
  const p = `${k.step.folder}/${k.corner}/checks.rpt`;
  if (!k.corner || !(await ctx.list(`${k.step.folder}/${k.corner}`)).some((f) => f.name === 'checks.rpt')) return null;
  const b = await ctx.sibling(p), i = b ? new TextDecoder().decode(b).split('\n').findIndex((s) => k.list.test(s)) : -1;
  return i < 0 ? [p] : [p, i + 1];
}

// The file of a step that says most about it, '' when none does.
async function fileOf(ctx, step, want) {
  const own = (await ctx.list(step.folder)).filter((f) => f.type === 'file' || f.name === 'reports');
  const all = own.filter((f) => f.type === 'file').map((f) => `${step.folder}/${f.name}`);
  if (own.some((f) => f.name === 'reports')) for (const f of await ctx.list(`${step.folder}/reports`)) if (f.type === 'file') all.unshift(`${step.folder}/reports/${f.name}`);
  for (const re of want) { const p = all.find((x) => re.test(x.slice(x.lastIndexOf('/') + 1))); if (p) return p; }
  return '';
}

// ---- the page ----

// Its parts, for report.js to put in their place. card(title, small) -> element;
// failed: the log says that it did not get to its end; { all, files }: what state() gave.
export function showRun(ctx, flow, run, card, failed, { all = false, files = [] } = {}) {
  const s = summary(flow, run.metrics), urls = [], rows = []; let picture = null;
  const number = (x) => Number.parseInt(x.folder, 10), going = !flow.done && !flow.saved && !failed, at = flow.steps[flow.steps.length - 1];
  const link = (text, title, fn) => { const b = el('button', 'rep-jump', text); b.type = 'button'; b.title = title; b.onclick = fn; return b; };
  // Its log. One with a log for every corner has a summary of them, or they are
  // listed; the last is what a run ended in.
  const logOf = async (x) => {
    const own = x.logs.filter((p) => p.split('/').length === 2);
    if (own.length || x.logs.length === 1 || (failed && x === at)) return (own.length ? own : x.logs).slice(-1)[0] || '';
    return x.logs.length ? fileOf(ctx, x, [/^summary\.rpt$/]) : '';
  };
  // The files of a step, under its row; a second tap closes them.
  const unfold = async (box, x) => {
    const b = box.firstChild, was = box.querySelector('.rep-files');
    if (was) { was.remove(); b.setAttribute('aria-expanded', 'false'); return; }
    const list = el('div', 'rep-files rep-go'), all = [], inside = await ctx.list(x.folder);
    for (const f of inside) if (f.type === 'file') all.push(f.name);
    for (const d of inside.filter((f) => f.type === 'dir').slice(0, 12)) for (const f of await ctx.list(`${x.folder}/${d.name}`)) if (f.type === 'file') all.push(`${d.name}/${f.name}`);
    if (!box.isConnected || box.querySelector('.rep-files')) return;
    // What it wrote; behind a button what every step has. By the folder it is in.
    const usual = (n) => /^(?:config|state_in|state_out|_env\w*)[-.]|^COMMANDS$|^runtime\.txt$|\.process_stats\.json$/.test(n.slice(n.lastIndexOf('/') + 1));
    const show = (names) => {
      const out = [];
      let dir = '';
      for (const n of names.slice(0, 60)) {
        const k = n.lastIndexOf('/') + 1;
        if (n.slice(0, k) !== dir) { dir = n.slice(0, k); out.push(el('p', 'rep-note', dir)); }
        out.push(link(n.slice(k), `${x.folder}/${n}`, () => ctx.openFile(`${x.folder}/${n}`)));
      }
      if (names.length > 60) out.push(el('p', 'rep-note', `The first 60 of ${names.length} files.`));
      return out;
    };
    const own = all.filter((n) => !usual(n)), rest = all.filter(usual);
    if (!all.length) list.append(el('p', 'rep-note', 'No files here.'));
    list.append(...show(own.length ? own : rest));
    if (own.length && rest.length) { const more = link(`Show ${rest.length} more`, 'Settings, states and the like', () => more.replaceWith(...show(rest))); more.className = 'rep-more'; list.append(more); }
    b.setAttribute('aria-expanded', 'true');
    box.append(list);
  };
  const lead = async (box, x, file) => { const f = await file; if (f) ctx.openFile(...[f].flat()); else await unfold(box, x); };
  // A row that leads somewhere, or none.
  const row = (key, x, parts, title, fn) => {
    const box = Object.assign(el('div', 'rep-check'), { unfold: () => unfold(box, x) }), b = el(fn ? 'button' : 'div', 'rep-rule'), go = el('span', 'rep-to', fn ? '\u203a' : '');
    go.setAttribute('aria-hidden', 'true');
    b.append(...parts, go);
    if (fn) { b.type = 'button'; b.title = title; b.onclick = () => fn(box); }
    box.append(b);
    box.dataset.key = key;
    rows.push(box);
    return box;
  };

  return {
    tiles: s.tiles, corners: s.corners,
    // All as it was, and as high: a place on the page can be scrolled to.
    async ready() {
      await Promise.all(rows.filter((q) => files.includes(q.dataset.key)).map((q) => q.unfold()));
      if (picture) await picture.decode().catch(() => {});
    },
    findings: s.checks.filter((k) => k.count > 0).map((k) => k.name),
    state: () => ({ all, files: rows.filter((q) => q.isConnected && q.querySelector('.rep-files')).map((q) => q.dataset.key) }),
    logButton: () => link('Open its log', at.id, () => ctx.openFile(at.logs.length ? at.logs[at.logs.length - 1] : at.folder)),

    checks() {
      if (!s.checks.length) return;
      const c = card('Checks', run.final ? '' : `so far, at step ${number(run.at)}`);
      for (const k of [...s.checks].sort((a, b) => (b.count > 0) - (a.count > 0))) {
        const bad = k.count > 0, t = el('span'), v = el('span', `rep-count${bad ? '' : ' rep-good'}`, bad ? k.count.toLocaleString('en-US') : '\u2713');
        t.append(el('b', '', k.name));
        // In a run under way the numbers are of different steps.
        const sub = [k.slack && `worst slack ${k.slack.replace('-', '\u2212')}`, !run.final && k.step && `at step ${number(k.step)}`].filter(Boolean).join(', ');
        if (sub) t.append(el('em', '', sub));
        if (!bad) { v.setAttribute('role', 'img'); v.setAttribute('aria-label', 'nothing found'); }
        const q = row(k.name, k.step, [t, v], k.step && `What ${k.step.id} wrote`, k.step && ((box) => lead(box, k.step, listOf(ctx, k).then((f) => f || fileOf(ctx, k.step, k.want)))));
        if (bad) q.classList.add('bad');
        c.append(q);
      }
      if (s.missing.length) c.append(el('p', 'rep-note', `${going ? 'Not checked yet' : 'Not checked'}: ${s.missing.join(', ')}.`));
    },

    chip() {
      if (!run.picture && !run.layout) return;
      const c = card('The chip', run.final ? '' : `as step ${number(run.at)} got it`), go = el('div', 'rep-go'), open = () => ctx.openFile(run.layout);
      if (run.picture) {
        const url = URL.createObjectURL(new Blob([run.picture], { type: 'image/png' })), b = el(run.layout ? 'button' : 'div', 'rep-chip'), im = el('img');
        urls.push(url);
        picture = im;
        im.src = url; im.alt = 'Picture of the finished layout';
        if (run.layout) { b.type = 'button'; b.title = 'Open the layout'; b.onclick = open; }
        b.append(im);
        c.append(b);
      }
      if (run.layout) go.append(link('Open the layout', run.layout, open));
      c.append(go);
    },

    steps() {
      const c = card('Steps', String(flow.steps.length)), line = (x) => { const t = el('span'); t.append(el('small', 'rep-no', String(number(x))), x.id); return row(x.folder, x, [t, el('span')], x.logs.length ? 'Open its log' : 'Its files', (box) => lead(box, x, logOf(x))); };
      // In a run that is going, or stopped, one looks for the latest.
      const latest = flow.done ? [] : flow.steps.slice(-3);
      c.append(...latest.map(line));
      if (flow.steps.length === latest.length) return;
      const b = el('button', 'rep-more', `Show all ${flow.steps.length} steps`);
      b.type = 'button';
      b.onclick = () => { all = true; c.querySelectorAll('.rep-check').forEach((x) => x.remove()); b.replaceWith(...flow.steps.map(line)); };
      c.append(b);
      if (all) b.onclick();
    },

    dispose() { for (const u of urls) URL.revokeObjectURL(u); },
    context() {
      const bad = s.checks.filter((k) => k.count > 0).map((k) => `${k.name}: ${k.count}`);
      return [run.final ? 'results of the whole run' : `results up to step ${run.at.folder}`, bad.length ? `checks with findings: ${bad.join(', ')}` : s.checks.length ? 'no check has findings' : '', s.missing.length ? `not checked: ${s.missing.join(', ')}` : ''].filter(Boolean).join('; ');
    },
  };
}
