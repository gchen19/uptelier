// The C synthesis reports of Vitis HLS (csynth.rpt over all modules, and
// <module>_csynth.rpt), for parseReport() in report-parse.js. All they say is an
// estimate, made before the logic is built.

const num = (s) => { const m = /^~?(-?[\d.,]+)/.exec(s || ''); return m ? Number(m[1].replace(/,/g, '')) : null; };
const RULE = /^\s*\+[-+]+\+\s*$/;
const COLS = ['Module, loop', 'Issue', 'Slack', 'Cycles', 'Latency, ns', 'Per iteration', 'Interval', 'Trips', 'Pipelined', 'BRAM', 'DSP', 'FF', 'LUT', 'URAM'];

// The rows from the first table at or after line i, up to where it ends.
function rowsFrom(L, i, most = 6) {
  let k = i;
  while (k < L.length && k < i + most && !RULE.test(L[k])) k++;
  const rows = [];
  for (; k < L.length && (RULE.test(L[k]) || /^\s*\|/.test(L[k])); k++) {
    if (RULE.test(L[k])) rows.push(null); else rows.push({ c: L[k].trim().split('|').slice(1, -1), line: k });
  }
  return rows;
}

export function hls(L, r, { tool, fact, use }) {
  let top = '', all = false, m;
  for (let i = 0; i < Math.min(L.length, 40) && !top; i++) {
    if ((m = /^== (?:(Synthesis Summary Report of)|(?:Vitis|Vivado) HLS Report for) '(.+)'/.exec(L[i]))) { top = m[2]; all = !!m[1]; }
  }
  if (!top) return;
  tool(r, 'Vitis HLS');
  fact(r, 'Design', top);
  for (let i = 0; i < Math.min(L.length, 60); i++) {
    if ((m = /^\s*\* (Date|Version|Target device|Solution):\s+(.*)/.exec(L[i]))) fact(r, { Version: 'Tool', 'Target device': 'Device' }[m[1]] || m[1], m[1] === 'Version' ? `Vitis HLS ${m[2].replace(/ \(.*/, '')}` : m[2]);
  }
  let met = null;
  const tile = (label, value, unit, note, bad) => r.tiles.push({ label, value, unit, note, bad: !!bad });
  const at = (re) => L.findIndex((s) => re.test(s));
  if (all) {
    const rows = rowsFrom(L, at(/^\+ Performance & Resource Estimates/) + 1, 8).filter(Boolean), list = rows.filter((x) => x.c.length === COLS.length && /^[+o]/.test(x.c[0].trim()));
    if (list.length) {
      const c = list[0].c.map((x) => x.trim()), slack = num(c[2]);
      if (slack !== null) { met = slack >= 0; tile('Slack, estimated', String(slack), 'ns', 'after the clock\u2019s uncertainty', !met); }
      if (num(c[3]) !== null) tile('Latency', c[3], 'cycles', num(c[4]) !== null ? `${c[4]} ns` : '');
      if (num(c[6]) !== null) tile('Interval', c[6], 'cycles', 'from one start to the next');
      ['BRAM', 'DSP', 'FF', 'LUT', 'URAM'].forEach((k, j) => { const v = c[9 + j], p = /\((\d+)%\)/.exec(v); if (num(v) !== null) use(r, k, num(v), null, p ? Number(p[1]) : null, 'Estimate', true); });
      const keep = COLS.map((_, j) => j).filter((j) => !j || list.some((x) => x.c[j].trim() !== '-'));
      r.tables.push({ title: 'Modules and loops', note: 'estimates', head: keep.map((j) => COLS[j]), line: list[0].line,
        rows: list.map((x) => ({ depth: x.c[0].length - x.c[0].trimStart().length, cells: keep.map((j) => { const v = x.c[j].trim(); return j ? (v === '-' ? '' : v) : v.replace(/^[+o] ?/, ''); }) })) });
    }
  } else {
    const t = rowsFrom(L, at(/^\+ Timing:/) + 1).filter(Boolean).map((x) => x.c.map((v) => v.trim()));
    if (t.length > 1 && /Clock/.test(t[0][0])) for (const [clock, target, est, unc] of t.slice(1)) {
      if (num(target) === null || num(est) === null) continue;
      // What the tool holds the estimate against.
      const ok = num(est) <= num(target) - (num(unc) || 0) + 1e-6;
      met = met !== false && ok;
      tile(t.length > 2 ? `Clock period, ${clock}` : 'Clock period, estimated', String(num(est)), 'ns', `target ${target}${num(unc) ? `, uncertainty ${unc}` : ''}`, !ok);
    }
    const span = (a, b) => (a === b ? a : `${a} to ${b}`);
    const l = rowsFrom(L, at(/^\+ Latency:/) + 1).filter(Boolean).map((x) => x.c.map((v) => v.trim())), v = l[l.length - 1];
    if (l.length > 2 && v.length === 7) {
      if (num(v[0]) !== null) tile('Latency', span(v[0], v[1]), 'cycles', span(v[2], v[3]));
      if (num(v[4]) !== null) tile('Interval', span(v[4], v[5]), 'cycles', 'from one start to the next');
    }
    // The loops, a "+" more for each they lie in.
    const loops = rowsFrom(L, at(/^\s*\* Loop:/) + 1, 1).filter(Boolean).filter((x) => x.c.length === 8 && /^\s*[-+]+ /.test(x.c[0]));
    if (loops.length) r.tables.push({ title: 'Loops', note: 'cycles, estimates', head: ['Loop', 'Latency', 'Per iteration', 'Interval', 'Target', 'Trips', 'Pipelined'], line: loops[0].line,
      rows: loops.map(({ c }) => { const v = c.map((x) => x.trim()), n = /^([-+]+) (.*)/.exec(v[0]); return { depth: n[1].replace(/-/g, '').length, cells: [n[2], span(v[1], v[2]), v[3], v[4], v[5], v[6], v[7]].map((x) => (x === '-' ? '' : x)) }; }) });
    const u = rowsFrom(L, at(/^== Utilization Estimates/) + 1).filter(Boolean).map((x) => x.c.map((q) => q.trim())), row = (n) => u.find((x) => x[0] === n), tot = row('Total'), have = row('Available'), pct = row('Utilization (%)');
    if (tot) u[0].slice(1).forEach((k, j) => { const p = pct ? pct[j + 1] : ''; use(r, k, num(tot[j + 1]), have ? num(have[j + 1]) : null, /^\d+$/.test(p) ? Number(p) : null, 'Estimate', true); });
    const from = at(/^== Utilization Estimates/), k = from < 0 ? -1 : L.findIndex((s, i) => i > from && /^\s*\* Instance:/.test(s)), parts = k < 0 ? [] : rowsFrom(L, k + 1, 1).filter(Boolean).map((x) => ({ line: x.line, c: x.c.map((q) => q.trim()) }));
    if (parts.length > 1 && parts[0].c[1] === 'Module') r.tables.push({ title: 'Modules', note: 'estimates', head: parts[0].c, line: parts[0].line, rows: parts.slice(1).filter((x) => x.c[0] !== 'Total').map((x) => ({ depth: 0, cells: x.c })) });
  }
  r.about = met === false ? { head: 'Slower than the target clock, by estimate', state: 'bad' } : met ? { head: 'Fast enough for the target clock, by estimate', state: 'met' } : { head: 'Synthesis estimates', state: '' };
  r.notes.push('These are estimates from C synthesis. The logic is not built yet, and place and route can end up elsewhere.');
}
