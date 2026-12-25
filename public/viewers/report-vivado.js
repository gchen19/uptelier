// The Vivado reports that are neither timing nor plain utilisation: resources by
// module, power, design rules, methodology, clock crossings, clock resources,
// design analysis, pins, route status. Adds to parseReport()'s result
//   about:  { head, state: 'met' | 'bad' | '' }   what the report says, in short
//   tiles:  [{ label, value, unit, note, bad }]
//   checks: [{ rule, severity, bad, text, count, items: [{ title, text, line }] }]
//   notes:  [text]   the tool's own remarks
//   tables: [{ title, note, head: [text], rows: [{ cells: [text], depth }], line }]
// As there: only what stands in the file. Pure code, no DOM.

const MAX_ITEMS = 200; // kept of one rule; its count is the tool's
const MAX_ROWS = 2000;
const NOTHING = /^(|NA|N\/A|n\/a|---|None|Unspecified\*?)$/;

const num = (s) => { const t = String(s === undefined ? '' : s).replace(/,/g, '').trim(), v = Number(t); return t !== '' && Number.isFinite(v) ? v : null; };
const cols = (s) => s.split('|').slice(1, -1);
const count = (n, one, many = `${one}s`) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;
export const severe = (s) => /^(Critical|Error|Fatal)/i.test(s);

// The box of | and + that starts at line i or shortly after it.
// Without a line under its first row it has no heading: head is null.
function grid(L, i, end) {
  while (i < end && !/^\+-[-+]*\+$/.test(L[i])) i++;
  if (i >= end || (L[i + 1] || '')[0] !== '|') return null;
  const line = i + 1, headed = /^\+-/.test(L[i + 2] || '');
  const head = headed ? cols(L[i + 1]).map((x) => x.trim()) : null, rows = [];
  for (i += headed ? 3 : 1; i < end && L[i][0] === '|'; i++) {
    const raw = cols(L[i]);
    if (!raw.length || (head && raw.length < head.length)) continue; // cut off
    rows.push({ cells: raw.map((x) => x.trim()), depth: Math.max(0, Math.floor((raw[0].length - raw[0].trimStart().length - 1) / 2)) });
  }
  return { head, rows, line, end: i };
}

// Some of a grid's columns, by name; those that say nothing are left out.
function pick(t, names, { depth = false, all = false } = {}) {
  let at = (names || t.head).map((n) => t.head.indexOf(n)).filter((k) => k >= 0);
  if (!all) at = at.filter((k, j) => !j || t.rows.some((r) => !NOTHING.test(r.cells[k] || '')));
  return { head: at.map((k) => t.head[k]), rows: t.rows.slice(0, MAX_ROWS).map((r) => ({ cells: at.map((k) => r.cells[k] || ''), depth: depth ? r.depth : 0 })), line: t.line, cut: Math.max(0, t.rows.length - MAX_ROWS) };
}

export function vivadoMore(L, r) {
  const tiles = [], tables = [], checks = [], notes = [];
  let about = null;
  const say = (head, state = '') => { if (!about) about = { head, state }; };
  const tile = (label, value, unit = '', bad = false, note = '') => { if (value !== undefined && !NOTHING.test(value)) tiles.push({ label, value, unit, note, bad }); };
  const add = (title, t, note = '') => { if (t.rows.length) tables.push({ title, note: t.cut ? `the first ${MAX_ROWS}` : note, head: t.head, rows: t.rows, line: t.line }); };

  // Numbered headings, underlined. (The list of contents has the same names.)
  const parts = [];
  for (let i = 0; i + 1 < L.length; i++) {
    const m = /^(?:\d+\.)+(?:\d+)?\s+(\S.*)$/.exec(L[i]);
    if (m && /^-{3,}$/.test(L[i + 1])) { if (parts.length) parts[parts.length - 1].b = i; parts.push({ name: m[1].trim(), a: i + 2, b: L.length }); }
  }
  const part = (re) => parts.find((p) => re.test(p.name));
  const box = (re) => { const p = part(re); return p ? grid(L, p.a, p.b) : null; };

  modules();
  power();
  rules();
  crossings();
  clocks();
  analysis();
  pins();
  if (about) Object.assign(r, { about, tiles, checks, tables, notes });
  return !!about;

  function modules() {
    const t = box(/^Utilization by Hierarchy$/);
    if (!t || !t.head || !t.rows.length) return;
    say('Resources by module');
    // A column of zeros is a kind of block the design doesn't use.
    const used = t.head.filter((h, k) => k < 2 || t.rows.some((x) => num(x.cells[k]) !== 0));
    const zero = t.head.filter((h) => !used.includes(h));
    if (zero.length) notes.push(`${zero.join(', ')}: 0 in every module.`);
    add('Modules', pick(t, used, { depth: true }), t.rows.length > 1 ? 'a module\u2019s numbers include those inside it' : '');
  }

  function power() {
    const on = box(/^On-Chip Components$/), sum = on && box(/^Summary$/);
    if (!sum || !on.head) return;
    const v = new Map(sum.rows.map((x) => [x.cells[0], x.cells[1]]));
    say('Power');
    tile('Total on the chip', v.get('Total On-Chip Power (W)'), 'W');
    tile('Dynamic', v.get('Dynamic (W)'), 'W');
    tile('Static', v.get('Device Static (W)'), 'W');
    tile('Junction temperature', v.get('Junction Temperature (C)'), '\u00b0C');
    tile('Highest ambient', v.get('Max Ambient (C)'), '\u00b0C');
    const margin = v.get('Power Budget Margin (W)');
    tile('Left of the budget', margin, 'W', num(margin) < 0);
    tile('Confidence', v.get('Confidence Level'), '', /^Low/.test(v.get('Confidence Level') || ''), 'how sure the tool is of these numbers');
    add('Where it goes', pick(on, null, { depth: true }));
    const why = box(/^Confidence Level$/);
    if (why && why.head) {
      const k = why.head.indexOf('Confidence');
      add('What holds the confidence down', pick({ ...why, rows: why.rows.filter((x) => /^(Low|Medium)/.test(x.cells[k]) && !/^Overall/.test(x.cells[0])) }, ['User Input Data', 'Confidence', 'Details', 'Action']));
    }
    const s = box(/^Power Supply Summary$/);
    if (s && s.head) add('Supplies', pick(s));
    const h = box(/^By Hierarchy$/);
    if (h && h.head) add('By module', pick(h, null, { depth: true }));
  }

  // report_drc and report_methodology.
  function rules() {
    const p = part(/^REPORT SUMMARY$/);
    if (!p) return;
    let found = null;
    for (let i = p.a; i < p.b; i++) { const m = /^\s*(?:Checks|Violations) found:\s+(\d+)/.exec(L[i]); if (m) found = num(m[1]); }
    const t = grid(L, p.a, p.b);
    if (t && t.head) {
      const [a, b, c, d] = ['Rule', 'Severity', 'Description', 'Checks'].map((n) => t.head.indexOf(n));
      if (a < 0 || b < 0) return;
      for (const x of t.rows) checks.push({ rule: x.cells[a], severity: x.cells[b], bad: severe(x.cells[b]), text: x.cells[c] || '', count: num(x.cells[d] || (t.head[3] && x.cells[3])), items: [] });
    }
    if (found === null && !checks.length) return;
    const by = new Map(checks.map((x) => [x.rule, x])), q = part(/^REPORT DETAILS$/);
    let cur = null;
    if (q) for (let i = q.a; i < q.b; i++) {
      const s = L[i], m = /^(\S+)#(\d+) \S/.exec(s), c = m && by.get(m[1]);
      if (c) {
        cur = c.items.length < MAX_ITEMS ? { title: `${m[1]}#${m[2]}`, text: '', line: i } : null;
        if (cur) { c.items.push(cur); if ((L[i + 1] || '').trim() === c.text) i++; }
      } else if (/^Related violations:/.test(s)) { if (cur && !/<none>/.test(s)) cur.text += `\n${s}`; cur = null; } else if (cur && cur.text.length < 4000) cur.text += `${cur.text ? '\n' : ''}${s.trimEnd()}`;
    }
    for (const c of checks) for (const x of c.items) x.text = x.text.trim();
    const listed = checks.reduce((n, c) => n + (c.count || 0), 0);
    verdict(found === null ? listed : found, 'finding', 'findings', found === 0 ? 'Nothing found' : '', found === listed);
    r.checked = L.some((s) => s === 'Report Methodology') ? 'Methodology' : 'Design rules';
  }

  function crossings() {
    const at = L.indexOf('CDC Report');
    if (at < 0) return;
    let clk = ['', ''], any = false, whole = false;
    for (let i = at + 1; i < L.length; i++) {
      const m = /^(Source|Destination) Clock: (.*)$/.exec(L[i]);
      if (m) { clk[m[1] === 'Source' ? 0 : 1] = m[2].trim(); if (m[1] === 'Source') clk[1] = ''; continue; }
      if (!/^-{2,}(  +-{2,})+$/.test(L[i])) continue;
      // Columns by where the dashes are; the last one goes on to the end.
      const c = [...L[i].matchAll(/-+/g)].map((x) => [x.index, x.index + x[0].length]), get = (s) => c.map(([a, b], k) => s.slice(a, k === c.length - 1 ? undefined : b).trim());
      const h = get(L[i - 1]), v = (row, n) => row[h.indexOf(n)] || '';
      if (!h.includes('ID') || !h.includes('Severity')) continue;
      any = true;
      const sum = h.includes('Count');
      for (i++; i < L.length && L[i].trim(); i++) {
        const row = get(L[i]), id = v(row, 'ID');
        if (sum) { checks.push({ rule: id, severity: v(row, 'Severity'), bad: severe(v(row, 'Severity')), text: v(row, 'Description'), count: num(v(row, 'Count')), items: [] }); continue; }
        const k = checks.find((x) => x.rule === id);
        if (!k || k.items.length >= MAX_ITEMS) continue;
        k.items.push({ title: `${v(row, 'Source (From)')} \u2192 ${v(row, 'Destination (To)')}`, text: [clk[0] && `${clk[0]} \u2192 ${clk[1]}`, v(row, 'Depth') && `synchroniser depth ${v(row, 'Depth')}`, v(row, 'Exception')].filter(Boolean).join(' \u00b7 '), line: i });
      }
      if (sum) whole = i < L.length - 1;
    }
    if (!any) return;
    verdict(checks.reduce((n, c) => n + (c.count || 0), 0), 'clock crossing', 'clock crossings', '', whole);
    r.checked = 'Clock crossings';
  }

  // whole: the list is all there. What is cut off could have been critical.
  function verdict(n, one, many, none, whole) {
    const bad = checks.filter((c) => c.bad).reduce((a, c) => a + (c.count || 0), 0);
    if (!n) say(none || `${many[0].toUpperCase()}${many.slice(1)}`, none ? 'met' : ''); else if (bad) say(bad === n ? `${count(n, `critical ${one}`, `critical ${many}`)}` : `${count(n, one, many)}, ${bad.toLocaleString('en-US')} critical`, 'bad'); else say(`${count(n, one, many)}${whole ? ', none critical' : ''}`);
  }

  function clocks() {
    const u = box(/^Clock Primitive Utilization$/);
    if (!u || !u.head) return;
    say('Clock resources');
    const [a, b, c] = ['Type', 'Used', 'Available'].map((n) => u.head.indexOf(n));
    for (const x of u.rows) if (num(x.cells[b]) !== null) r.usage.push({ label: x.cells[a], used: num(x.cells[b]), total: num(x.cells[c]), pct: null, group: 'Clocking', main: num(x.cells[b]) > 0 });
    r.resources = true;
    const g = box(/^Global Clock Resources$/);
    if (!g || !g.head) return;
    const p = pick(g, ['Clock', 'Clock Period', 'Clock Loads', 'Non-Clock Loads', 'Site', 'Load Clock Region', 'Net']);
    // A number of regions, not the name of one.
    p.head = p.head.map((h) => (h === 'Load Clock Region' ? 'Regions with loads' : h));
    add('Global clocks', p, 'period in ns');
  }

  function analysis() {
    const t = box(/^(Setup|Hold) Path Characteristics/), l = box(/^Logic Level Distribution$/);
    if (!(t && t.head) && !(l && l.head)) return;
    say('Design analysis');
    if (t && t.head) {
      const v = (n) => (t.rows.find((x) => x.cells[0] === n) || { cells: [] }).cells[1], one = t.head.length > 2 ? ', first path' : '';
      tile(`Slack${one}`, v('Slack'), 'ns', num(v('Slack')) < 0);
      tile(`Path delay${one}`, v('Path Delay'), 'ns', false, v('Requirement') ? `${v('Requirement')} ns allowed` : '');
      tile(`Logic levels${one}`, v('Logic Levels'));
    }
    if (l && l.head) add('Paths by logic levels', pick(l, null, { all: true }), levels());
    if (t && t.head) add('Path characteristics', pick(t));
    // The other sections are one sentence each when there is nothing to report.
    for (const p of parts) if (/Congestion|SLR/.test(p.name) && !grid(L, p.a, p.b)) for (let i = p.a; i < p.b; i++) if (/^\* \S/.test(L[i])) notes.push(L[i].slice(2).trim());
    function levels() {
      const p = part(/^Logic Level Distribution$/);
      for (let i = p.a; i < p.b; i++) { const m = /^\*+ Distribution is for top worst (\d+) paths/.exec(L[i]); if (m) return `how many of the ${m[1]} worst paths have so many levels`; }
      return 'how many paths have so many levels';
    }
  }

  function pins() {
    const t = box(/^IO Assignments by Package Pin$/), s = box(/^Summary$/);
    if (!t || !t.head) return;
    const k = t.head.indexOf('Signal Name');
    if (k < 0) return;
    say('Pins');
    if (s && s.head && s.head[0] === 'Total User IO' && s.rows[0]) tile('User pins', s.rows[0].cells[0]);
    const rows = t.rows.filter((x) => x.cells[k]).sort((a, b) => a.cells[k].localeCompare(b.cells[k], 'en', { numeric: true }));
    // The file lists a port only once it has a pin.
    const user = s && s.rows[0] ? num(s.rows[0].cells[0]) : null;
    if (user !== null && user > rows.length && L.some((x) => /^\* Default value/.test(x))) notes.push(`${user - rows.length} of the ${user} user pins ${user - rows.length === 1 ? 'has' : 'have'} no place yet. The report doesn\u2019t name them.`);
    add('Pins in use', pick({ ...t, rows }, ['Signal Name', 'Pin Number', 'Use', 'IO Standard', 'IO Bank', 'Drive (mA)', 'Slew', 'Pull Type', 'Constraint', 'Pin Name']));
  }
}

// report_route_status has no heading that names the tool.
export function routeStatus(L, r) {
  const at = L.slice(0, 200).findIndex((s) => /^Design Route Status\s*$/.test(s));
  if (at < 0) return false;
  const rows = [], v = new Map();
  for (let i = at + 1; i < Math.min(L.length, at + 60); i++) {
    const m = /^(\s*)# of (.+?)\.*\s+:\s+(\d+)\s+:/.exec(L[i]);
    if (!m) continue;
    v.set(m[2], num(m[3]));
    rows.push({ cells: [m[2][0].toUpperCase() + m[2].slice(1), m[3]], depth: Math.max(0, Math.round((m[1].length - 3) / 4)) });
  }
  if (!rows.length) return false;
  const all = v.get('routable nets'), done = v.get('fully routed nets'), wrong = v.get('nets with routing errors');
  const left = all !== undefined && done !== undefined ? all - done : 0;
  // Before place and route the tool calls every net it looks at an error.
  const early = all === 0 && v.get('nets with no placed pins') > 0;
  r.about = early ? { head: 'Not placed or routed yet', state: '' } : wrong ? { head: `${count(wrong, 'net has', 'nets have')} routing errors`, state: 'bad' } : left ? { head: `${count(left, 'net is', 'nets are')} not fully routed`, state: 'bad' }
    : all && done !== undefined && wrong === 0 ? { head: 'Fully routed', state: 'met' } : { head: 'Route status', state: '' };
  r.tiles = [];
  if (done !== undefined && all !== undefined) r.tiles.push({ label: 'Nets fully routed', value: done.toLocaleString('en-US'), unit: `of ${all.toLocaleString('en-US')}`, note: '', bad: left > 0 });
  if (early) r.tiles.push({ label: 'Nets with no placed pins', value: v.get('nets with no placed pins').toLocaleString('en-US'), unit: '', note: '', bad: false });
  else if (wrong !== undefined) r.tiles.push({ label: 'Nets with routing errors', value: String(wrong), unit: '', note: '', bad: wrong > 0 });
  r.checks = [];
  // The nets themselves: a name, and under it what is wrong with it.
  const list = L.findIndex((s, i) => i > at && /^Nets with Routing Errors:/.test(s)), items = [];
  if (list >= 0) for (let i = list + 1; i < L.length && items.length <= MAX_ITEMS; i++) {
    if (/^ {2}\S/.test(L[i])) items.push({ title: L[i].trim(), text: '', line: i }); else if (/^ {3,}\S/.test(L[i]) && items.length) { const x = items[items.length - 1]; if (x.text.length < 4000) x.text += `${x.text ? '\n' : ''}${L[i].trim()}`; } else if (/^\S/.test(L[i])) break;
  }
  if (items.length) r.checks.push({ rule: 'Nets with routing errors', severity: '', bad: !early, text: early ? 'They have no place yet' : '', count: wrong === undefined ? null : wrong, items: items.slice(0, MAX_ITEMS) });
  if (items.length) r.checked = 'Nets to look at';
  r.tables = [{ title: 'Nets', note: '', head: ['Kind', 'Nets'], rows, line: at }];
  return true;
}
