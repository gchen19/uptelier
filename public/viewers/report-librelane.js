// The reports LibreLane (OpenLane) writes besides those of its tools: the timing
// of all corners, whether the chip can be made, and Magic's rule check. For
// parseReport() in report-parse.js.

const num = (s) => (/^-?[\d.]+$/.test(s || '') ? Number(s) : null);

export function librelane(L, r, { tool }) {
  corners(L, r, tool);
  manufacturability(L, r, tool);
  magicDrc(L, r, tool);
}

// summary.rpt: a table drawn with lines, its headings broken over several rows
// and cut. Which column is which is told by its place.
function corners(L, r, tool) {
  const at = L.findIndex((s, i) => i < 20 && /^\u2503 Corner\/Group\s/.test(s));
  if (at < 0) return;
  const rows = [];
  for (let i = at + 1; i < L.length; i++) if (L[i][0] === '\u2502') rows.push({ c: L[i].split('\u2502').slice(1, -1).map((x) => x.trim()), line: i });
  if (!rows.length || rows.some((x) => x.c.length !== 13)) return;
  tool(r, 'LibreLane');
  r.timing = true;
  const all = rows.find((x) => x.c[0] === 'Overall'), list = rows.filter((x) => x !== all);
  if (all) {
    const c = all.c, worst = (k) => { const w = list.find((x) => x.c[k] === c[k]); return w ? w.c[0] : ''; };
    if (num(c[1]) !== null) r.hold = { wns: num(c[1]), tns: num(c[3]), failing: null, total: null, unit: '', of: worst(1) };
    if (num(c[6]) !== null) r.setup = { wns: num(c[6]), tns: num(c[8]), failing: null, total: null, unit: '', of: worst(6) };
    // The table cuts what is too wide for it: "-102.54\u2026".
    for (const [k, label] of [[8, 'Setup slack, total (TNS)'], [3, 'Hold slack, total (THS)']]) if (/^-?\d[\d.]*\u2026$/.test(c[k])) r.tiles.push({ label, value: c[k], unit: '', note: 'cut in the file', bad: c[k][0] === '-' });
    for (const [k, label] of [[9, 'Setup violations'], [4, 'Hold violations'], [11, 'Max cap violations'], [12, 'Max slew violations']]) if (num(c[k]) !== null) r.tiles.push({ label, value: c[k], unit: '', note: '', bad: num(c[k]) > 0 });
  }
  const show = [[0, 'Corner'], [6, 'Setup slack'], [8, 'Setup, total'], [9, 'Violations'], [1, 'Hold slack'], [3, 'Hold, total'], [4, 'Violations'], [11, 'Max cap'], [12, 'Max slew']];
  r.tables.push({ title: 'Corners', note: 'cap and slew: violations', head: show.map((x) => x[1]), line: at, rows: list.map((x) => ({ depth: 0, cells: show.map(([k]) => (x.c[k] === 'N/A' ? '' : x.c[k])) })) });
}

// manufacturability.rpt: "* LVS", and under it "Passed" or "Failed" and why.
function manufacturability(L, r, tool) {
  const heads = L.map((s, i) => [/^\* (Antenna|LVS|DRC)\s*$/.exec(s), i]).filter((x) => x[0]);
  if (heads.length < 2 || !/^(Passed|Failed|N\/A)/.test(L[heads[0][1] + 1] || '')) return;
  tool(r, 'LibreLane');
  const rows = heads.map(([m, i]) => {
    const why = [];
    for (let k = i + 2; k < L.length && L[k].trim() && L[k][0] !== '*'; k++) why.push(L[k].trim());
    return { name: m[1], says: L[i + 1].split(' ')[0], why: why.join(', '), line: i };
  });
  const bad = rows.filter((x) => x.says === 'Failed'), open = rows.filter((x) => x.says === 'N/A');
  r.about = bad.length ? { head: `${bad.map((x) => x.name).join(', ')} failed`, state: 'bad' } : open.length ? { head: `${open.map((x) => x.name).join(', ')} not checked`, state: '' } : { head: `${rows.map((x) => x.name).join(', ')} passed`, state: 'met' };
  r.tables.push({ title: 'Checks', note: '', head: ['Check', 'Result', 'Details'], line: rows[0].line, rows: rows.map((x) => ({ depth: 0, cells: [x.name, x.says, x.why] })) });
}

// drc.magic.rpt: the cell, then each broken rule with the places under it.
function magicDrc(L, r, tool) {
  const end = L.findIndex((s) => /^\[INFO\] COUNT: \d+/.test(s)), line = /^-{20,}\s*$/;
  if (end < 2 || !line.test(L[1])) return;
  tool(r, 'Magic');
  r.facts.push(['Design', L[0].trim()]);
  let places = 0;
  for (let i = 2; i < end; i++) {
    if (!L[i].trim() || line.test(L[i]) || !line.test(L[i + 1] || '')) continue;
    const k = { rule: L[i].trim(), severity: 'Rule', bad: true, text: '', count: 0, items: [] };
    for (i += 2; i < end && !line.test(L[i]); i++) if (L[i].trim()) { k.count++; if (k.items.length < 200) k.items.push({ title: L[i].trim(), text: '', line: i }); }
    places += k.count;
    r.checks.push(k);
  }
  r.about = r.checks.length ? { head: `${r.checks.length.toLocaleString('en-US')} rule${r.checks.length === 1 ? '' : 's'} broken`, state: 'bad' } : { head: 'No rule errors', state: 'met' };
  if (places) r.notes.push('Magic marks one error with several boxes, so there are fewer errors than places.');
}
