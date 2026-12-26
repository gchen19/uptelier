// Reads the text reports of FPGA and ASIC tools into one shape. The rule for all
// of it: only numbers that stand in the file. Nothing is worked out from other
// numbers, and what a report doesn't say is listed in `missing`.
//
// -> null when no tool is recognised, else
// { tools: ['Vivado', …], facts: [[label, text]],
//   setup, hold, pulse: { wns, tns, failing, total, unit, met, where } | null
//   met: true | false | null, verdict: the tool's own sentence, if any
//   clocks: [{ name, fmax, target, met, period, wns, tns, note }]   MHz, ns
//   usage: [{ label, used, total, pct, group, main }]
//   cells: { module, count, area, list: [{ name, n }], sums: [{ label, n }] } | null
//   paths: [{ check, slack, met, unit, from, to, group, corner, delay, logic, route,
//             levels, requirement, title, line, steps: [{ part, kind, what, name, incr, total }] }]
//   about, tiles, checks, tables, notes: other reports, see report-vivado.js and
//   report-hls.js, report-librelane.js
//   log: how the run went, when the text is a tool's log, see log-parse.js
//   more: paths left out, extra: [[label, text]], missing: [text] }
// Pure code, no DOM.

import { routeStatus, vivadoMore } from './report-vivado.js';
import { hls } from './report-hls.js';
import { librelane } from './report-librelane.js';
import { readLog } from './log-parse.js';

export const MAX_PATHS = 100;
const MAX_STEPS = 400;
const MAX_LINE = 5000;

const num = (s) => { const v = Number(String(s).replace(/,/g, '')); return s !== undefined && s !== null && String(s).trim() !== '' && Number.isFinite(v) ? v : null; };

export function parseReport(text, progress = () => {}) {
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    // No tool writes such long lines, and some patterns below take time that
    // grows with the square of the length.
    if (lines[i].length > MAX_LINE) lines[i] = lines[i].slice(0, MAX_LINE);
    if (lines[i].endsWith('\r')) lines[i] = lines[i].slice(0, -1);
  }
  const r = {
    tools: [], facts: [], setup: null, hold: null, pulse: null, met: null, verdict: '', clocks: [], usage: [], cells: null, paths: [], more: 0, extra: [], missing: [],
    timing: false, resources: false, about: null, tiles: [], checks: [], tables: [], notes: [], unread: false, log: null,
  };
  const readers = [vivado, ise, quartus, nextpnr, icetime, sta, yosys];
  readers.forEach((f, i) => { progress(i / readers.length); f(lines, r); });
  hls(lines, r, { tool, fact, use });
  librelane(lines, r, { tool });
  readLog(lines, r, { tool, fact });
  if (!r.tools.length) return null;
  finish(r);
  return r;
}

const tool = (r, name) => { if (!r.tools.includes(name)) r.tools.push(name); };
const fact = (r, label, v) => { v = (v || '').trim(); if (v && !r.facts.some((f) => f[0] === label)) r.facts.push([label, v]); };
function addPath(r, p) { r.timing = true; if (r.paths.length >= 5000) r.more++; else r.paths.push(p); }
function use(r, label, used, total, pct, group, main) { if (used === null) return; r.resources = true; r.usage.push({ label, used, total, pct, group, main: !!main }); }

function finish(r) {
  // Worst first; a path without slack goes last.
  r.paths.forEach((p, i) => { p.i = i; });
  r.paths.sort((a, b) => (a.slack === null) - (b.slack === null) || a.slack - b.slack || a.i - b.i);
  const n = new Map();
  r.paths = r.paths.filter((p) => { const k = (n.get(p.check) || 0) + 1; n.set(p.check, k); if (k > MAX_PATHS / 2) r.more++; return k <= MAX_PATHS / 2; });
  for (const k of ['setup', 'hold', 'pulse']) {
    const s = r[k];
    if (s && s.met === undefined) s.met = s.wns === null ? null : s.wns >= 0;
  }
  if (r.met === null) {
    const says = [r.setup, r.hold, r.pulse].filter((s) => s && s.met !== null).map((s) => s.met);
    const clocks = r.clocks.filter((c) => c.met === true || c.met === false).map((c) => c.met);
    const all = says.concat(clocks, r.paths.filter((p) => p.met !== null).map((p) => p.met));
    if (all.includes(false)) r.met = false; else if (all.length) r.met = true;
  }
  const no = (cond, s) => { if (cond) r.missing.push(s); };
  // A report on something else isn't missing its timing, nor is a log.
  if (!r.timing && (r.about || r.log)) return;
  if (!r.timing && !r.resources && !r.cells && !r.usage.length) { r.unread = true; return; }
  if (r.timing) {
    no(!r.setup && !r.paths.some((p) => p.check === 'setup') && !r.clocks.some((c) => c.fmax !== undefined && c.fmax !== null), 'setup timing');
    no(!r.hold && !r.paths.some((p) => p.check === 'hold'), 'hold timing');
    no(!r.clocks.some((c) => c.fmax), 'maximum frequency');
    no(!r.paths.length, 'single paths');
  } else no(true, 'timing');
  no(!r.resources && !r.cells, 'resource use');
}

// ---- Vivado ---------------------------------------------------------------

function vivado(L, r) {
  let on = false;
  for (let i = 0; i < Math.min(L.length, 4000) && !on; i++) on = /^\| Tool Version\s*: Vivado|^\| Design Timing Summary|^Slack(?: \((?:MET|VIOLATED)\))\s+:\s+-?[\d.]+ns|^Slack:\s+inf\b/.test(L[i]) || /^\|\s+Site Type\s+\| Used \|/.test(L[i]);
  if (!on) { if (routeStatus(L, r)) tool(r, 'Vivado'); return; }
  tool(r, 'Vivado');
  vivadoMore(L, r);
  let ck = 'setup', group = '';
  const periods = new Map();
  for (let i = 0; i < L.length; i++) {
    const s = L[i];
    let m;
    if (s[0] === '|') {
      if ((m = /^\| (Tool Version|Date|Design|Device|Speed File|Design State)\s*: (.*)/.exec(s))) {
        if (m[1] === 'Tool Version') fact(r, 'Tool', m[2].replace(/\s*\(.*$/, '')); else if (m[1] === 'Design State') fact(r, 'State', m[2]); else fact(r, m[1], m[2].replace(/\s+/g, ' '));
      } else if (/^\| Design Timing Summary/.test(s)) i = summary(i);
      else if (/^\| Clock Summary/.test(s)) i = table(i, /^Clock\s+Waveform/, (row) => { const q = /^\s*(\S+)\s+\{[^}]*\}\s+([\d.]+)\s+([\d.]+)/.exec(row); if (q) periods.set(q[1], { p: num(q[2]), f: num(q[3]) }); });
      else if (/^\| Intra Clock Table/.test(s)) {
        i = table(i, /^Clock\s+WNS/, (line, h) => {
          // Names may be wider than their heading: take the name off first.
          const name = (/^\s*(\S+)/.exec(line) || [])[1], row = line.replace(/^\s*\S+/, (x) => ' '.repeat(x.length)), wns = num(cell(row, h, 'WNS(ns)')), whs = num(cell(row, h, 'WHS(ns)'));
          if (!name) return;
          const q = periods.get(name);
          r.clocks.push({ name, period: q ? q.p : null, target: q ? q.f : null, wns, whs, tns: num(cell(row, h, 'TNS(ns)')), met: wns === null && whs === null ? null : (wns === null || wns >= 0) && (whs === null || whs >= 0) });
        });
      } else if (/^\|\s*Site Type\s*\|/.test(s) || /^\|\s*Ref Name\s*\|/.test(s)) i = site(i);
      continue;
    }
    if (/^(Max|Min) Delay Paths/.test(s)) { ck = s[1] === 'a' ? 'setup' : 'hold'; continue; }
    if (s.startsWith('Slack') && (m = /^Slack\s*(?:\((MET|VIOLATED)\))?\s*:\s+(-?[\d.]+)ns/.exec(s))) { i = path(i, m); continue; }
    if (/^(All user specified timing constraints are met|Timing constraints are not met|There are no user specified timing constraints)/.test(s)) {
      r.timing = true; r.verdict = s.trim();
      r.met = /are met/.test(s) ? true : /not met/.test(s) ? false : null;
      if (/no user/.test(s)) r.unconstrained = true;
    }
  }
  // Columns by where the dashes under the headings are.
  function heads(i) {
    const h = [], d = L[i + 1] || '';
    for (const m of d.matchAll(/-+/g)) h.push([m.index, m.index + m[0].length]);
    return h.map(([a, b], k) => ({ name: L[i].slice(k ? h[k - 1][1] : 0, k + 1 < h.length ? h[k + 1][0] : undefined).trim(), a, b })).map((c, k, all) => { const n = L[i].slice(c.a, c.b).trim(); return { ...c, name: n || c.name, prev: k ? all[k - 1].b : 0 }; });
  }
  // The names in the first columns are left-aligned, numbers right-aligned.
  function cell(row, h, name) {
    const c = h.find((x) => x.name === name);
    if (!c) return undefined;
    if (!name.includes('(') && !/Endpoints$/.test(name)) return row.slice(c.a, c.b).trim();
    // A number that doesn't end under its heading belongs to another column:
    // better no number than the wrong one.
    if (/\S/.test(row[c.b] || '') || !/\S/.test(row[c.b - 1] || '')) return undefined;
    return row.slice(c.prev, c.b).trim();
  }
  function table(i, head, each) {
    let k = i + 1;
    while (k < L.length && k < i + 12 && !head.test(L[k].trim())) k++;
    if (k >= L.length || k >= i + 12) return i;
    const h = heads(k);
    for (k += 2; k < L.length && L[k].trim(); k++) each(L[k], h);
    return k - 1;
  }
  function summary(i) {
    return table(i, /^WNS\(ns\)/, (row, h) => {
      r.timing = true;
      const one = (a, b, c) => { const wns = num(cell(row, h, a)); return wns === null ? null : { wns, tns: num(cell(row, h, b)), failing: num(cell(row, h, `${c} Failing Endpoints`)), total: num(cell(row, h, `${c} Total Endpoints`)), unit: 'ns' }; };
      r.setup = one('WNS(ns)', 'TNS(ns)', 'TNS'); r.hold = one('WHS(ns)', 'THS(ns)', 'THS'); r.pulse = one('WPWS(ns)', 'TPWS(ns)', 'TPWS');
      if (!r.setup) r.unconstrained = true;
    });
  }
  function site(i) {
    const cols = (s) => s.split('|').slice(1, -1).map((x) => x.trim()), raw = (s) => (s.split('|')[1] || '');
    const h = cols(L[i]), iu = h.indexOf('Used'), ia = h.indexOf('Available'), ip = h.findIndex((x) => /^Util/.test(x));
    // The section's name stands above, underlined.
    let g = '';
    for (let k = i - 1; k > i - 8 && k > 0; k--) if (/^-{3,}$/.test(L[k]) && L[k - 1]) { g = L[k - 1].replace(/^[\d.]+\s*/, ''); break; }
    let k = i + 1;
    if (!/^\+/.test(L[k] || '')) return i;
    if (h[0] === 'Ref Name') {
      const list = [];
      for (k++; k < L.length && L[k][0] === '|'; k++) { const c = cols(L[k]); if (num(c[iu]) !== null) list.push({ name: c[0], n: num(c[iu]) }); }
      if (list.length && /Primitives/.test(g) && !r.cells) r.cells = { module: '', count: null, area: null, list, sums: [], from: 'primitives' };
      return k - 1;
    }
    for (k++; k < L.length && L[k][0] === '|'; k++) {
      const c = cols(L[k]), name = raw(L[k]).replace(/\s+$/, '').replace(/^ /, ''), depth = Math.floor((name.length - name.trimStart().length) / 2);
      const label = (c[0] || '').replace(/\*$/, ''), used = num(c[iu]);
      if (used === null || (/Distribution|Summary/.test(g) && !/^(Slice|CLB)$/.test(label))) continue;
      const main = depth === 0 && /^(Slice LUTs|CLB LUTs|Slice Registers|CLB Registers|Block RAM Tile|DSPs?|Bonded IOB|URAM|LUTs|Registers)$/.test(label);
      const pct = String(c[ip] || '').replace(/^</, '');
      use(r, label, used, num(c[ia]), num(pct), g, main);
      const u = r.usage[r.usage.length - 1];
      u.depth = depth;
      if (/^</.test(c[ip] || '')) u.less = true;
    }
    return k - 1;
  }
  function path(i, m) {
    const p = { check: ck, slack: num(m[2]), met: m[1] ? m[1] === 'MET' : null, unit: 'ns', from: '', to: '', group, corner: '', delay: null, logic: null, route: null, levels: null, requirement: null, title: '', line: i, steps: [] };
    if (/\(arrival time - required time\)/.test(L[i])) p.check = 'hold'; else if (/\(required time - arrival time\)/.test(L[i])) p.check = 'setup';
    let k = i + 1, x;
    for (; k < L.length; k++) {
      const s = L[k];
      if (/^\s+Location\s+Delay type/.test(s)) break;
      if (/^Slack|^-{20}/.test(s)) return finishPath(p, k - 1);
      if ((x = /^  (Source|Destination|Path Group|Path Type|Requirement|Data Path Delay|Logic Levels):\s+(.*)/.exec(s))) {
        const v = x[2].trim();
        if (x[1] === 'Source') p.from = v; else if (x[1] === 'Destination') p.to = v; else if (x[1] === 'Path Group') p.group = v; else if (x[1] === 'Path Type') { p.corner = v; if (/^Hold|^Min/.test(v)) p.check = 'hold'; else if (/^Setup|^Max/.test(v)) p.check = 'setup'; else if (/^(Recovery|Removal)/.test(v)) p.check = v.split(' ')[0].toLowerCase(); } else if (x[1] === 'Requirement') p.requirement = num((/^(-?[\d.]+)ns/.exec(v) || [])[1]); else if (x[1] === 'Logic Levels') p.levels = num(v.split(' ')[0]); else {
          p.delay = num((/^(-?[\d.]+)ns/.exec(v) || [])[1]);
          const q = /logic (-?[\d.]+)ns.*route (-?[\d.]+)ns/.exec(v);
          if (q) { p.logic = num(q[1]); p.route = num(q[2]); }
        }
      }
    }
    // Launch clock, data and capture clock stand between dashed lines; the
    // launch clock is left out for paths from an input port.
    if (k >= L.length) return finishPath(p, k - 1); // cut off
    const col = L[k].indexOf('Delay type'), parts = [[]];
    let pend = null;
    for (k++; k < L.length; k++) {
      const s = L[k];
      if (/^Slack|^\s+slack\s/.test(s)) break;
      if (/^\s+-{20}/.test(s)) { pend = null; parts.push([]); continue; }
      if (/^\s+(required|arrival) time/.test(s)) break;
      if (!s.trim()) continue;
      const v = /^(.*?)\s+(-?\d+\.\d+)\s+(-?\d+\.\d+)(?:\s+([rf]))?(?:\s+(.*))?$/.exec(s);
      if (!v) { pend = s.slice(col).trim(); continue; }
      let what = v[1].slice(Math.min(col, v[1].length)).trim();
      if (!what && pend) what = pend;
      pend = null;
      const net = /^net \(/.test(what), clock = /^\(?clock /.test(what);
      const cur = parts[parts.length - 1];
      if (cur.length < MAX_STEPS) cur.push({ kind: net ? 'net' : clock || !what ? 'other' : 'cell', what, name: (v[5] || '').trim(), incr: num(v[2]), total: num(v[3]) });
    }
    const got = parts.filter((q) => q.length), names = got.length >= 3 ? ['Launch clock', 'Data path', 'Capture clock'] : ['Data path', 'Capture clock'];
    got.slice(0, 3).forEach((q, n) => q.forEach((st) => p.steps.push({ part: names[n] || '', ...st })));
    return finishPath(p, k - 1);
  }
  function finishPath(p, k) { if (p.met === null && p.slack !== null) p.met = p.slack >= 0; if (p.from || p.steps.length) addPath(r, p); return k; }
}

// ---- ISE (.twr, .par, .mrp, .syr) ------------------------------------------

function ise(L, r) {
  let on = false;
  for (let i = 0; i < Math.min(L.length, 200) && !on; i++) on = /^Release \d+\.\d+.*(Trace|par|Map|xst)|^Xilinx Mapping Report|^Release .* - (xst|par|trce)/i.test(L[i]);
  if (!on) return;
  tool(r, 'Xilinx ISE');
  const parts = [[/^Slice Registers/, 1], [/^Slice LUTs/, 1], [/^RAMB(16|18|36)/, 1], [/^DSP48/, 1], [/^bonded IOBs/, 1], [/^MULT18/, 1]];
  let curName = '', worst = null, errors = null, setupErr = null, holdErr = null;
  for (let i = 0; i < L.length; i++) {
    const s = L[i];
    let m;
    if ((m = /^Release (\S+)/.exec(s))) fact(r, 'Tool', `ISE ${m[1]}`);
    else if ((m = /^Device,package,speed:\s+(.*)/.exec(s))) fact(r, 'Device', m[1].replace(/\s*\(.*/, '')); else if ((m = /^Target Device\s*:\s*(.*)/.exec(s))) fact(r, 'Device', m[1]); else if ((m = /^Design file:\s+(.*)/.exec(s))) fact(r, 'Design', m[1]); else if ((m = /^(?:Mapped Date\s*:|Analysis completed)\s*(.*)/.exec(s))) fact(r, 'Date', m[1]);
    if ((m = /^\s*Number (?:of|used as) (.+?):\s+([\d,]+)(?:\s+out of\s+([\d,]+)\s+(\d+)%)?/.exec(s)) && m[3]) {
      // The first mention counts: a map report repeats them.
      const label = m[1].replace(/^occupied/, 'Occupied').replace(/^bonded/, 'Bonded');
      if (!r.usage.some((u) => u.label === label)) use(r, label, num(m[2]), num(m[3]), num(m[4]), 'Device utilisation', parts.some(([q]) => q.test(m[1])));
    } else if ((m = /^Timing constraint:\s*(.*)/.exec(s))) {
      let t = m[1];
      for (let k = i + 1; k < i + 6 && L[k] && !/^For more|^\s*\d+ (paths|items)/.test(L[k]); k++) t += ' ' + L[k].trim();
      const c = { name: t.replace(/;$/, '').trim(), met: null, fmax: null, target: null, period: null };
      curName = c.name;
      for (let k = i + 1; k < Math.min(L.length, i + 14) && !/^-{20}/.test(L[k]); k++) {
        if ((m = /(\d+) timing errors? detected/.exec(L[k]))) c.met = m[1] === '0';
        if ((m = /Minimum period is\s+([\d.]+)ns/.exec(L[k]))) c.note = `minimum period ${m[1]} ns`;
      }
      r.timing = true; r.clocks.push(c);
    } else if ((m = /^Slack(?: \((setup|hold)[^)]*\))?:\s+(-?[\d.]+)ns/.exec(s)) && /^\s+Source:/.test(L[i + 1] || '')) i = path(i, m);
    else if ((m = /^Timing errors:\s+(\d+)\s+Score:\s+\d+\s*(?:\(Setup\/Max:\s*(\d+), Hold:\s*(\d+)\))?/.exec(s))) { errors = num(m[1]); r.timing = true; if (m[2] !== undefined) { setupErr = m[2] !== '0'; holdErr = m[3] !== '0'; } } else if ((m = /^\s*Minimum period:\s+([\d.]+)ns.*?\(Maximum [Ff]requency:\s*([\d.]+)MHz\)/.exec(s))) { worst = { name: 'All clocks', fmax: num(m[2]), target: null, met: null, note: `minimum period ${m[1]} ns` }; } else if (/^(All constraints were met|\d+ constraints? not met)/.test(s.trim())) { r.timing = true; r.verdict = s.trim(); r.met = /^All/.test(s.trim()); }
  }
  if (worst) { r.timing = true; r.clocks.unshift(worst); }
  if (errors !== null) {
    r.extra.push(['Timing errors', errors.toLocaleString('en-US')]);
    if (r.met === null) r.met = errors === 0;
    // The score says which checks failed, not by how much.
    const s = r.paths.filter((p) => p.check === 'setup' && p.slack !== null), h = r.paths.filter((p) => p.check === 'hold' && p.slack !== null), low = (l) => l.reduce((a, p) => Math.min(a, p.slack), Infinity);
    if (s.length) r.setup = { wns: low(s), tns: null, failing: null, total: null, unit: 'ns', met: setupErr === null ? undefined : !setupErr, of: 'worst path listed' };
    if (h.length) r.hold = { wns: low(h), tns: null, failing: null, total: null, unit: 'ns', met: holdErr === null ? undefined : !holdErr, of: 'worst path listed' };
  }
  function path(i, m) {
    const p = { check: m[1] || 'setup', slack: num(m[2]), met: num(m[2]) >= 0, unit: 'ns', from: '', to: '', group: curName, corner: '', delay: null, logic: null, route: null, levels: null, requirement: null, title: '', line: i, steps: [] };
    let k = i + 1, x, sum = 0;
    for (; k < L.length && !/^\s+Location\s+Delay type/.test(L[k]); k++) {
      if (/^Slack|^-{20}/.test(L[k])) { addPath(r, p); return k - 1; }
      if ((x = /^\s+Source:\s+(\S+)/.exec(L[k]))) p.from = x[1]; else if ((x = /^\s+Destination:\s+(\S+)/.exec(L[k]))) p.to = x[1]; else if ((x = /^\s+Requirement:\s+(-?[\d.]+)ns/.exec(L[k]))) p.requirement = num(x[1]); else if ((x = /^\s+Data Path Delay:\s+(-?[\d.]+)ns \(Levels of Logic = (\d+)\)/.exec(L[k]))) { p.delay = num(x[1]); p.levels = num(x[2]); } else if ((x = /(?:Maximum|Minimum) Data Path at (.*?):/.exec(L[k]))) p.corner = x[1];
    }
    const res = (L[k] || '').indexOf('Physical Resource');
    for (k++; k < L.length; k++) {
      const s = L[k];
      if ((x = /^\s+Total\s+(-?[\d.]+)ns \((-?[\d.]+)ns logic, (-?[\d.]+)ns route\)/.exec(s))) { p.logic = num(x[2]); p.route = num(x[3]); break; }
      if (/^Slack/.test(s)) { k--; break; }
      if ((x = /^\s{4}(\S+)\s+(net \(fanout=\d+\)|\S+)\s+(e?-?[\d.]+)\s+(.*)$/.exec(s))) { const d = num(x[3].replace(/^e/, '')); sum += d; p.steps.push({ part: 'Data path', kind: /^net/.test(x[2]) ? 'net' : 'cell', what: `${x[2]} · ${x[1]}`, name: x[4].trim(), incr: d, total: null }); } else if (p.steps.length && res > 0 && s.length > res && !s.slice(0, res).trim()) { const q = p.steps[p.steps.length - 1]; if (q.kind === 'cell') q.name = s.trim(); }
    }
    addPath(r, p);
    return k;
  }
}

// ---- Quartus ---------------------------------------------------------------

function quartus(L, r) {
  const tables = [];
  for (let i = 0; i + 1 < L.length; i++) {
    // +---+ / ; Title ; / +---+---+ / ; head ; head ; / +---+---+ / rows
    if (L[i][0] !== '+' || !/^\+-+\+$/.test(L[i].trim()) || (L[i + 1] || '')[0] !== ';') continue;
    const title = L[i + 1].split(';')[1].trim();
    if (!/^\+[-+]+\+$/.test((L[i + 2] || '').trim())) continue;
    const row = (s) => s.split(';').slice(1, -1);
    const rows = [];
    let k = i + 3;
    const first = k;
    let head = null;
    if ((L[k + 1] || '')[0] === '+') { head = row(L[k]).map((x) => x.trim()); k += 2; }
    for (; k < L.length && L[k][0] === ';'; k++) rows.push({ c: row(L[k]).map((x) => x.trim()), raw: (L[k].split(';')[1] || ''), line: k });
    tables.push({ title, head, rows, line: first });
    i = k - 1;
  }
  // A .summary file has the same without the lines around it.
  const START = /^(Fitter|Flow|Analysis & Synthesis|Assembler|(?:PowerPlay )?Power Analyzer) Status : /, top = L.findIndex((s, i) => i < 10 && START.test(s));
  if (top >= 0) {
    const rows = [];
    for (let i = top, m; i < L.length && (m = /^(\s*)(\S.*?) : (.*)$/.exec(L[i])); i++) rows.push({ c: [m[2], m[3].trim()], raw: ` ${m[1]}${m[2]}`, line: i });
    tables.push({ title: `${START.exec(L[top])[1]} Summary`, head: null, rows, line: top });
  }
  const corners = [];
  for (let i = 0; i + 1 < L.length; i++) {
    const m = /^Type\s+: (.*?)\s*(?:Model )?(Setup|Hold|Recovery|Removal|Minimum Pulse Width) '(.*)'$/.exec(L[i]), s = m && /^Slack\s*: (-?[\d.]+)/.exec(L[i + 1]), t = s && /^TNS\s*: (-?[\d.]+)/.exec(L[i + 2] || '');
    if (s) corners.push([m[2], { clock: m[3], wns: num(s[1]), tns: t ? num(t[1]) : null, corner: m[1] }]);
  }
  const known = tables.filter((t) => /(?:Assembler|Power Analyzer) Summary$|Fitter Summary|Flow Summary|Analysis & Synthesis Summary|Fmax Summary|(Timing|TimeQuest).*(Analyzer|Analysis) Summary|Model (Setup|Hold|Recovery|Removal) Summary/.test(t.title));
  if (!known.length && !corners.length) return;
  tool(r, 'Quartus');
  const version = L.slice(0, 10).map((s) => /^Quartus (?:Prime|II).* Version (\S+)/.exec(s)).find(Boolean);
  const ratio = (s) => { const m = /^([\d,]+)\s*\/\s*([\d,]+)(?:\s*\(\s*(<?)\s*(\d+)\s*%\s*\))?/.exec(s); return m ? { used: num(m[1]), total: num(m[2]), pct: num(m[4]), less: m[3] === '<' } : /^[\d,]+$/.test(s) ? { used: num(s), total: null, pct: null } : null; };
  const fm = new Map(), sums = { Setup: [], Hold: [], Recovery: [], Removal: [], 'Minimum Pulse Width': [] };
  if (corners.length) { r.timing = true; for (const [k, s] of corners) sums[k].push(s); }
  for (const t of tables) {
    let m;
    if (/^(Fitter|Flow|Analysis & Synthesis|Assembler|(PowerPlay )?Power Analyzer|(Timing|TimeQuest Timing) Analyzer|TimeQuest Timing Analyzer) Summary$/.test(t.title)) {
      const rows = t.head ? [{ c: t.head, raw: ' ' + t.head[0] }, ...t.rows] : t.rows;
      for (const { c, raw } of rows) {
        const [k, v = ''] = c;
        if (/^(Quartus .*Version|Quartus Prime Version|Quartus II.*Version)$/.test(k)) fact(r, 'Tool', `Quartus ${v.replace(/^Version /, '').replace(/ SJ.*| Build.*/, '')}`); else if (/^(Device|Device Name)$/.test(k)) fact(r, 'Device', v); else if (/^(Top-level Entity Name|Revision Name)$/.test(k)) fact(r, 'Design', v); else if ((m = /^(Fitter|Flow|Analysis & Synthesis|Assembler|(?:PowerPlay )?Power Analyzer) Status$/.exec(k))) {
          fact(r, 'Status', v);
          const what = m[1] === 'Flow' ? 'The run' : m[1], bad = /\bfailed\b/i.test(v);
          if (bad || /^Successful\b/.test(v)) r.about = { head: bad ? `${what} failed` : m[1] === 'Flow' ? 'The run succeeded' : `${what} succeeded`, state: bad ? 'bad' : 'met' };
        } else if (/Power Dissipation$/.test(k)) { if ((m = /^([\d.,]+) (\S+)$/.exec(v))) r.tiles.push({ label: k.replace(/ Dissipation$/, '').replace(/^Total Thermal Power$/, 'Total power'), value: m[1], unit: m[2], note: '', bad: false }); }
        else if (k === 'Power Estimation Confidence') r.notes.push(`Confidence of the power estimate: ${v}`);
        else if (!/Timing/.test(t.title)) {
          const q = ratio(v), depth = Math.max(0, Math.floor((raw.length - raw.trimStart().length - 1) / 4));
          if (!q || /^(Total virtual pins|Device|Family)$/.test(k) || (q.total === null && !/registers|LUT|logic|RAM|DSP|memory|ALM|pins|multiplier/i.test(k))) continue;
          if (r.usage.some((u) => u.label === k)) continue;
          use(r, k, q.used, q.total, q.pct, t.title.replace(' Summary', ''), /^(Logic utilization|Total logic elements|Total registers|Dedicated logic registers|Total RAM Blocks|Total DSP Blocks|Embedded Multiplier|Total (block )?memory bits|Total pins)/.test(k));
          Object.assign(r.usage[r.usage.length - 1], { depth, less: q.less });
        }
      }
    } else if ((m = /^(.*?)\s*(?:Model )?Fmax Summary$/.exec(t.title)) && t.head) {
      const f = t.head.indexOf('Fmax'), q = t.head.indexOf('Restricted Fmax'), n = t.head.indexOf('Clock Name');
      for (const { c } of t.rows) {
        const x = num((/^([\d.]+)\s*MHz/.exec(c[q >= 0 ? q : f] || '') || [])[1]), name = c[n];
        if (x === null || !name) continue;
        if (!fm.has(name) || x < fm.get(name).fmax) fm.set(name, { fmax: x, corner: m[1].trim(), all: f >= 0 ? num(((c[f] || '').match(/[\d.]+/) || [])[0]) : null });
      }
      r.timing = true;
    } else if (/^Multicorner Timing Analysis Summary$/.test(t.title) && t.head) {
      const worst = t.rows.find((x) => /^Worst-case Slack/.test(x.c[0])), tns = t.rows.find((x) => /^Design-wide TNS/.test(x.c[0]));
      for (const k of Object.keys(sums)) { const i = t.head.indexOf(k), w = worst && i > 0 ? num(worst.c[i]) : null; if (w !== null) sums[k].multi = { wns: w, tns: tns ? num(tns.c[i]) : null }; }
      r.timing = true;
    } else if ((m = /^(.*?)\s*(?:Model )?(Setup|Hold|Recovery|Removal|Minimum Pulse Width) Summary$/.exec(t.title)) && t.head) {
      const si = t.head.indexOf('Slack'), ti = t.head.findIndex((x) => /TNS/.test(x));
      for (const { c } of t.rows) if (num(c[si]) !== null) sums[m[2]].push({ clock: c[0], wns: num(c[si]), tns: num(c[ti]), corner: m[1].trim() });
      r.timing = true;
    } else if ((m = /^(.*?)\s*(?:Model )?(Setup|Hold|Recovery|Removal):\s*'(.*)'$/.exec(t.title)) && t.head) {
      const at = (n) => t.head.indexOf(n), S = at('Slack'), A = at('From Node'), B = at('To Node'), D = at('Data Delay'), R = at('Relationship');
      if (S < 0 || A < 0 || B < 0) continue;
      for (const { c, line } of t.rows) {
        const slack = num(c[S]);
        if (slack === null) continue;
        const check = m[2].toLowerCase();
        // The same path turns up once per corner: keep its worst.
        const old = seen(r, check, c[A], c[B]);
        if (old && old.slack <= slack) continue;
        const p = { check, slack, met: slack >= 0, unit: 'ns', from: c[A], to: c[B], group: m[3], corner: m[1].trim(), delay: num(c[D]), logic: null, route: null, levels: null, requirement: num(c[R]), title: '', line, steps: [] };
        if (old) Object.assign(old, p); else addPath(r, p);
      }
    } else if (/^Clocks$/.test(t.title) && t.head) {
      const n = t.head.indexOf('Clock Name'), P = t.head.indexOf('Period'), F = t.head.indexOf('Frequency');
      for (const { c } of t.rows) { const name = c[n]; if (name) r.clocks.push({ name, period: num(c[P]), target: num((/^([\d.]+)/.exec(c[F] || '') || [])[1]), fmax: null, met: null }); }
    }
  }
  if (version) fact(r, 'Tool', `Quartus ${version[1]}`); // not every report has it in its table
  delete r.seen;
  for (const [name, f] of fm) {
    let c = r.clocks.find((x) => x.name === name);
    if (!c) { c = { name, target: null, period: null, met: null }; r.clocks.push(c); }
    c.fmax = f.fmax; c.note = f.corner;
  }
  for (const s of sums.Setup) { const c = r.clocks.find((x) => x.name === s.clock); if (c && (c.wns === undefined || s.wns < c.wns)) { c.wns = s.wns; c.met = s.wns >= 0; } }
  const make = (k) => {
    const l = sums[k];
    if (l.multi) return { wns: l.multi.wns, tns: l.multi.tns, failing: null, total: null, unit: 'ns' };
    if (!l.length) return null;
    // Without the table over all corners: the worst corner of those listed.
    const w = l.reduce((a, b) => (b.wns < a.wns ? b : a)), same = l.filter((x) => x.corner === w.corner);
    return { wns: w.wns, tns: same.length === 1 ? w.tns : null, failing: null, total: null, unit: 'ns', of: w.corner };
  };
  r.setup = r.setup || make('Setup'); r.hold = r.hold || make('Hold'); r.pulse = r.pulse || make('Minimum Pulse Width');
  for (const k of ['Recovery', 'Removal']) { const s = make(k); if (s) { r.extra.push([`${k} slack`, `${s.wns} ns`]); if (s.wns < 0) r.met = false; } }
}
function seen(r, check, a, b) {
  if (!r.seen) r.seen = { m: new Map(), n: 0 };
  for (; r.seen.n < r.paths.length; r.seen.n++) { const p = r.paths[r.seen.n]; r.seen.m.set(`${p.check}\n${p.from}\n${p.to}`, p); }
  return r.seen.m.get(`${check}\n${a}\n${b}`);
}

// ---- nextpnr ----------------------------------------------------------------

function nextpnr(L, r) {
  const X = (s) => s.replace(/^(?:Info|Warning|ERROR|Error): ?/, '');
  if (!L.some((s) => /^(Info|Warning|ERROR): (Max frequency for clock|Critical path report for|Device utilisation:|Routing globals|Packing constants)/.test(s))) return;
  tool(r, 'nextpnr');
  const clocks = new Map(), paths = new Map();
  let fails = 0;
  for (let i = 0; i < L.length; i++) {
    const s = L[i];
    if (!/^(Info|Warning|ERROR|Error):/.test(s)) continue;
    const t = X(s);
    let m;
    if ((m = /^Max frequency for clock\s+'(.*)':\s+([\d.]+) MHz(?: \((PASS|FAIL) at ([\d.]+) MHz\))?/.exec(t))) {
      // Printed after placing and again after routing: the last one counts.
      clocks.set(m[1], { name: m[1], fmax: num(m[2]), target: num(m[4]), period: null, met: m[3] ? m[3] === 'PASS' : null });
      r.timing = true;
    } else if (/^Device utilisation:/.test(t)) {
      r.usage = r.usage.filter((u) => u.group !== 'Device utilisation');
      for (i++; i < L.length && (m = /^\s*(\S+):\s+(\d+)\/\s*(\d+)\s+(\d+)%/.exec(X(L[i]))); i++) use(r, m[1], num(m[2]), num(m[3]), num(m[4]), 'Device utilisation', /^(ICESTORM_(LC|RAM|DSP|SPRAM)|SB_IO|TRELLIS_(COMB|FF|SLICE|IO)|DP16KD|MULT18X18D|LUT4|DFF|IOB|BSRAM|OXIDE_(COMB|FF)|.*_LUT4?)$/.test(m[1]));
      i--;
    } else if ((m = /^Critical path report for (?:(clock) '(.*)' \((.*)\)|cross-domain path (.*)):$/.exec(t))) {
      const p = { check: 'setup', slack: null, met: null, unit: 'ns', from: '', to: '', group: m[1] ? m[2] : '', corner: '', delay: null, logic: null, route: null, levels: null, requirement: null, title: m[1] ? `Clock ${m[2]}` : `Between domains: ${m[4]}`, line: i, steps: [] };
      const key = p.title;
      for (i++; i < L.length; i++) {
        const u = X(L[i]);
        if ((m = /^\s*([\d.]+) ns logic, ([\d.]+) ns routing/.exec(u))) { p.logic = num(m[1]); p.route = num(m[2]); break; }
        if (/^curr\s+total/.test(u)) continue; // heading of the older form, not indented
        if (!/^(Info|Warning):/.test(L[i]) || !/^\s/.test(u)) { i--; break; }
        if ((m = /^\s*(?:(clk-to-q|logic|routing|setup|source|hold)\s+)?(-?[\d.]+)\s+(-?[\d.]+)\s+(Source|Net|Setup|Hold)\s+(.*)$/.exec(u))) {
          const net = m[4] === 'Net', q = net ? /^(\S+)(.*?)(\(.*\) -> \(.*\))?$/.exec(m[5]) : null;
          p.steps.push({ part: 'Data path', kind: net ? 'net' : 'cell', what: (m[1] || (net ? 'routing' : m[4] === 'Source' ? 'logic' : m[4].toLowerCase())) + (q && q[3] ? ` ${q[3].replace('->', '\u2192')}` : ''), name: net ? q[1] : m[5].trim(), incr: num(m[2]), total: num(m[3]) });
          p.delay = num(m[3]);
          if (!net) { if (!p.from) p.from = m[5].trim(); p.to = m[5].trim(); }
        } else if ((m = /^\s*Sink (.*)$/.exec(u))) p.to = m[1].trim();
      }
      paths.set(key, p); r.timing = true;
    } else if ((m = /^Program finished normally|^(\d+) warnings?, (\d+) errors?/.exec(t)) && m[2] !== undefined) fails = num(m[2]);
  }
  r.clocks.push(...clocks.values());
  for (const p of paths.values()) addPath(r, p);
  if (fails) r.extra.push(['Errors in the log', String(fails)]);
}

// ---- icetime ----------------------------------------------------------------

function icetime(L, r) {
  const at = L.findIndex((s) => /icetime topological timing analysis report/.test(s));
  if (at < 0 && !L.some((s) => /^(?:\/\/ )?Timing estimate: [\d.]+ ns \(/.test(s))) return;
  tool(r, 'icetime');
  r.timing = true;
  let c = null, p = null;
  for (let i = Math.max(0, at); i < L.length; i++) {
    const s = L[i];
    let m;
    if ((m = /^(?:\/\/ )?(?:Total path delay|Timing estimate): ([\d.]+) ns \(([\d.]+) MHz\)/.exec(s))) { c = c || { name: 'Whole design', target: null, period: null, met: null }; c.fmax = num(m[2]); if (p) p.delay = num(m[1]); } else if ((m = /^(?:\/\/ )?Checking ([\d.]+) ns \(([\d.]+) MHz\) clock constraint: (PASSED|FAILED)/.exec(s))) { c = c || { name: 'Whole design', fmax: null, period: null, met: null }; c.target = num(m[2]); c.met = m[3] === 'PASSED'; } else if ((m = /^Total number of logic levels: (\d+)/.exec(s))) { if (p) p.levels = num(m[1]); } else if (/^Report for critical path:/.test(s)) p = { check: 'setup', slack: null, met: null, unit: 'ns', from: '', to: '', group: '', corner: '', delay: null, logic: null, route: null, levels: null, requirement: null, title: 'Critical path', line: i, steps: [] };
    else if (p && (m = /^\s+(\S+) \((\w+)\) (.*?)(?:\s*->\s*(\S+?))?:\s+(-?[\d.]+) ns\s*$/.exec(s))) {
      const wire = /Mux|Odrv|Sp12|Span|Glb|Io.*Mux|DummyBuf|Local|CascadeMux|IoInMux|InMux|IoSpan/i.test(m[2]) && !/LogicCell|SB_/.test(m[2]);
      p.steps.push({ part: 'Data path', kind: wire ? 'net' : 'cell', what: `${m[2]} ${m[3]}${m[4] ? ` \u2192 ${m[4]}` : ''}`, name: m[1], incr: num(m[5]), total: null });
      if (!p.from) p.from = m[1]; p.to = m[1];
    } else if (p && p.steps.length && (m = /^\s+([\d.]+) ns (\S+)(?: \((.*)\))?\s*$/.exec(s))) { const q = p.steps[p.steps.length - 1]; q.total = num(m[1]); if (m[3]) q.net = m[3]; }
  }
  if (c) r.clocks.push(c);
  if (p && p.steps.length) addPath(r, p);
}

// ---- OpenSTA / OpenROAD, and other tools with the same path layout -----------

function sta(L, r) {
  if (!L.some((s) => /^\s*Startpoint:/.test(s)) && !L.some((s) => /^(?:wns|tns|worst slack)(?: (?:max|min))?\s+-?[\d.]+\s*$|^(?:Worst|Total Negative|Worst Negative) Slack \((?:Setup|Hold)\)$/.test(s))) return;
  // These reports never say which unit they are in: it is the library's.
  const unit = '';
  const point = L.some((s) => /^\s*Point\s+.*\bIncr\b.*\bPath\b/.test(s)), prime = L.find((s) => /^Version\s*:\s*[A-Z]-\d{4}/.test(s));
  tool(r, point || prime ? 'Static timing report' : 'OpenSTA');
  r.timing = true;
  const agg = {};
  let corner = '', about = null;
  for (let i = 0; i < L.length; i++) {
    const s = L[i];
    let m;
    // LibreLane's headings: the corner, and one number for each of them.
    if ((m = /^=+ (\S+) Corner =+$/.exec(s))) { corner = m[1]; about = null; continue; }
    if ((m = /^(Worst|Total Negative|Worst Negative) Slack \((Setup|Hold)\)$/.exec(s))) { about = [m[2].toLowerCase(), { Worst: 'worst slack', 'Total Negative': 'tns', 'Worst Negative': 'wns' }[m[1]]]; continue; }
    if (about && (m = /^(\S+): (-?[\d.]+)\s*$/.exec(s))) {
      const a = agg[about[0]] = agg[about[0]] || {}, v = num(m[2]);
      if (a[about[1]] === undefined || v < a[about[1]]) { a[about[1]] = v; a.of = m[1]; }
      continue;
    }
    if ((m = /^(wns|tns|worst slack)(?: (max|min))?\s+(-?[\d.]+)\s*$/.exec(s))) { const k = m[2] === 'min' ? 'hold' : 'setup'; agg[k] = agg[k] || {}; agg[k][m[1]] = num(m[3]); continue; }
    if ((m = /^(\S+) period_min = ([\d.]+) fmax = ([\d.]+)/.exec(s))) { r.clocks.push({ name: m[1], fmax: num(m[3]), target: null, period: null, met: null, note: `minimum period ${m[2]}` }); continue; }
    if ((m = /^Design area ([\d.]+) u\^2 ([\d.]+)% utilization/.exec(s))) { r.extra.push(['Design area', `${m[1]} \u00b5m\u00b2`], ['Core utilisation', `${m[2]}%`]); r.resources = true; continue; }
    if (/^\s*Startpoint:/.test(s)) i = path(i);
  }
  for (const k of ['setup', 'hold']) {
    const a = agg[k];
    if (!a) continue;
    // "worst slack" may be positive; "wns" is 0 when nothing fails.
    const w = a['worst slack'] !== undefined ? a['worst slack'] : a.wns;
    if (w === undefined && a.tns === undefined) continue;
    r[k] = { wns: w === undefined ? null : w, tns: a.tns === undefined ? null : a.tns, failing: null, total: null, unit, of: a.of, met: (w !== undefined ? w : a.tns) >= 0, clipped: a['worst slack'] === undefined && a.wns === 0 };
  }
  for (const k of ['setup', 'hold']) if (!r[k]) { const l = r.paths.filter((p) => p.check === k && p.slack !== null && p.sta); if (l.length) r[k] = { wns: l.reduce((a, p) => Math.min(a, p.slack), Infinity), tns: null, failing: null, total: null, unit, of: 'worst path listed' }; }

  function path(i) {
    const p = { sta: true, check: '', slack: null, met: null, unit, from: '', to: '', group: '', corner, delay: null, logic: null, route: null, levels: null, requirement: null, title: '', line: i, steps: [] };
    let k = i, cols = null, desc = 0, m, part = 'Data path', first = true;
    for (; k < L.length; k++) {
      const s = L[k];
      if (k > i && /^\s*Startpoint:/.test(s)) { k--; break; }
      if ((m = /^\s*(Startpoint|Endpoint|Path Group|Path Type|Corner):\s+(.*)/.exec(s))) {
        const v = m[2].trim();
        if (m[1] === 'Startpoint') p.from = v.split(/\s+\(/)[0]; else if (m[1] === 'Endpoint') { p.to = v.split(/\s+\(/)[0]; const q = /\((recovery|removal) check/.exec(v); if (q) p.check = q[1]; } else if (m[1] === 'Path Group') p.group = v; else if (m[1] === 'Corner') p.corner = v; else p.check = p.check || (/^min/.test(v) ? 'hold' : 'setup');
        continue;
      }
      if (!cols && /\bDescription\b/.test(s) && /\b(Delay|Time)\b/.test(s)) {
        desc = s.indexOf('Description'); cols = [...s.slice(0, desc).matchAll(/\S+/g)].map((x) => ({ n: x[0], e: x.index + x[0].length }));
        continue;
      }
      if (!cols && /^\s*Point\b.*\bIncr\b.*\bPath\b/.test(s)) { cols = 'point'; continue; }
      if ((m = /^\s*(-?[\d.]+)?\s*slack \((MET|VIOLATED)[^)]*\)\s*(-?[\d.]+)?\s*$/.exec(s))) { p.slack = num(m[1] !== undefined ? m[1] : m[3]); p.met = m[2] === 'MET'; break; }
      if (/^\s*(No paths found|\(Path is unconstrained\))/.test(s)) { p.group = p.group || 'unconstrained'; if (/unconstrained/.test(s)) break; continue; }
      if (!cols || !s.trim() || /^\s*-{5,}\s*$/.test(s)) continue;
      let incr = null, total = null, name = '';
      if (cols === 'point') {
        m = /^\s*(.+?)\s+(-?\d+\.\d+)(?:\s*[&*@~+H])?(?:\s+(-?\d+\.\d+))?\s*[rf]?\s*$/.exec(s);
        if (!m) continue;
        name = m[1]; if (m[3] !== undefined) { incr = num(m[2]); total = num(m[3]); } else total = num(m[2]);
      } else {
        // Numbers are right-aligned under their headings; the net rows of a
        // report with fan-outs leave the delay column empty.
        const end = /[A-Za-z_\\([{]/.exec(s), cut = end ? Math.min(end.index, Math.max(desc, 0) || end.index) : s.length;
        for (const t of s.slice(0, cut).matchAll(/-?\d+(?:\.\d+)?/g)) {
          const e = t.index + t[0].length, c = cols.reduce((a, b) => (Math.abs(b.e - e) < Math.abs(a.e - e) ? b : a));
          if (Math.abs(c.e - e) > 2) continue;
          if (c.n === 'Delay' || c.n === 'Incr') incr = num(t[0]); else if (c.n === 'Time' || c.n === 'Path') total = num(t[0]);
        }
        name = s.slice(desc).split(/\s{3,}/)[0].trim();
      }
      if (/^data arrival time/.test(name)) { if (first) { p.arrival = total; first = false; part = 'Required'; } continue; }
      if (/^data required time/.test(name)) continue;
      if (incr === null && total === null) { if (/\(net\b/.test(name) && p.steps.length) { const q = p.steps[p.steps.length - 1]; if (q.kind === 'cell') q.net = name.replace(/\s*\(net.*$/, ''); } continue; }
      const clock = /^clock\b|^\(?propagated|uncertainty|pessimism|library |external delay|(input|output) (external )?delay/.test(name);
      const q = /^(?:[\^v]\s+)?(.*?)\s*\((.*)\)$/.exec(name);
      if (p.steps.length < MAX_STEPS) p.steps.push({ part, kind: clock || !q ? 'other' : incr !== null && /\/(A\w*|B\w*|D\w*|CI|S\w*|RN|SN|CK|CLK|EN?)$/.test(q[1]) ? 'net' : 'cell', what: q && !clock ? q[2] : '', name: q && !clock ? q[1] : name.replace(/^[\^v]\s+/, ''), incr, total });
    }
    p.check = p.check || 'setup';
    if (p.to || p.steps.length) addPath(r, p);
    return k;
  }
}

// ---- Yosys -------------------------------------------------------------------

const SUMS = [
  ['LUTs', /^(SB_LUT4|LUT[1-6]|\$lut|LUT4|CYCLONE\w*_LUT\w*|TRELLIS_COMB|L6MUX21|PFUMX)$/, /^(L6MUX21|PFUMX)$/],
  ['Flip-flops', /^(SB_DFF\w*|FD[RCPS]E(_1)?|TRELLIS_FF|DFF[A-Z]*|\$_(S|A)?(DLATCH|DFF|SDFF|ALDFF|DFFSR)\w*_|\$(a|s|ad|sd)?dff\w*|sky130_\w+__(e?df\w+)|DFF\w*_X\d+)$/],
  ['Block RAMs', /^(SB_RAM\w*|RAMB\w+|DP16KD|PDPW16KD|SPRAM\w*|SB_SPRAM\w*|\$mem(_v2)?)$/],
  ['DSPs', /^(DSP48\w*|SB_MAC16|MULT18X18D|ALU54B|\$__MUL\w*)$/],
];
function yosys(L, r) {
  const heads = [];
  for (let i = 0; i < L.length; i++) if (/^=== .+ ===\s*$/.test(L[i])) heads.push(i);
  const mods = [];
  for (const h of heads) {
    const m = { name: L[h].replace(/^=== | ===\s*$/g, ''), count: null, area: null, list: [], line: h, facts: {} };
    let cells = false, inner = false;
    for (let i = h + 1; i < L.length; i++) {
      const s = L[i];
      let x;
      if (/^=== |^\d+(\.\d+)*\. |^End of script/.test(s)) break;
      // After synthesis for a chip the library's cells stand here too (synth_ice40).
      if (/^\s+\d+\s+(?:-?[\d.E+-]+\s+)?submodules\s*$/.test(s)) { cells = inner = true; if (m.count === null) m.count = 0; continue; }
      if ((x = /^\s+Number of (wires|wire bits|cells|memories|memory bits|processes|ports|port bits):\s+(\d+)/.exec(s))) { m.facts[x[1]] = num(x[2]); if (x[1] === 'cells') { m.count = num(x[2]); cells = true; m.list = []; } } else if ((x = /^\s+(\d+)\s+(?:[\d.E+-]+\s+)?(wires|wire bits|memories|memory bits|processes|cells|ports|port bits)\s*$/.exec(s))) { m.facts[x[2]] = num(x[1]); if (x[2] === 'cells') { m.count = num(x[1]); cells = true; inner = false; m.list = []; } } else if (cells && (x = /^\s+(\S+)\s+(\d+)\s*$/.exec(s)) && !/^\d/.test(x[1])) m.list.push({ name: x[1], n: num(x[2]) }); else if (cells && (x = /^\s+(\d+)\s+(?:-?[\d.]+(?:E[+-]?\d+)?\s+|-\s+)?([A-Za-z$\\]\S*)\s*$/.exec(s))) m.list.push({ name: x[2], n: num(x[1]), inner }); else if ((x = /Chip area for (?:top )?module '(.*)':\s+([\d.]+)/.exec(s))) m.area = num(x[2]); else if ((x = /Estimated number of LCs:\s+(\d+)/.exec(s))) m.lcs = num(x[1]);
    }
    if (m.count !== null) mods.push(m);
  }
  if (!mods.length) return;
  tool(r, 'Yosys');
  // What stands under "submodules" and isn't one of the design's modules is a cell.
  const own = (c) => mods.some((m) => m.name === c.name || m.name === `$${c.name}`);
  for (const m of mods) for (const c of m.list) if (c.inner && !own(c)) m.count += c.n;
  // The whole design if the report has it, else the last module printed.
  const all = [...mods].reverse().find((m) => m.name === 'design hierarchy'), top = all || mods[mods.length - 1];
  const list = top.list.filter((c) => !own(c)).map(({ name, n }) => ({ name, n })).sort((a, b) => b.n - a.n);
  const sums = [];
  for (const [label, yes, no] of SUMS) { const n = list.reduce((s, c) => (yes.test(c.name) && !(no && no.test(c.name)) ? s + c.n : s), 0); if (n) sums.push({ label, n }); }
  r.cells = { module: all ? '' : top.name, count: top.count, area: top.area, list, sums, lcs: top.lcs === undefined ? null : top.lcs, from: 'yosys', line: top.line };
  if (all) fact(r, 'Counted', 'the whole design'); else if (mods.length > 1) fact(r, 'Counted', `module ${top.name}, the last of ${mods.length}`); else fact(r, 'Design', top.name);
}
