// Reads the logs that chip and FPGA tools write while they run: what went wrong
// first, the messages by kind, how long the steps took and whether the run came
// to its end. Adds to parseReport()'s result (report-parse.js):
//   log: { errors, critical, warnings,      messages counted in the file
//          first: { text, at, line } | null  the first error
//          ended: true | false | null,       false: no end where this tool writes one
//          failed: 'synth_design',           the command that failed, and did not work later
//          at: text,                         the last step it names
//          result: { head, state } | null }  tests, or a netlist comparison
//   checks: [{ rule, severity, bad, text, count, items: [{ title, text, line, at }] }]
//   and tiles, tables, notes, facts, and Vivado's own estimate of the timing.
// `at` is "file:line" as the tool gave it. Only what stands in the file is said.
// Pure code, no DOM: also runs in the server, to tell a tool's log from others.

const MAX_ITEMS = 200; // kept of one kind; its count goes on
const MAX_KINDS = 1000;
const LOOK = 6000; // lines from the start, and from the end, that say whose log it is

// Terminal colours, and the title sequences some tools send along.
const plain = (s) => (s.indexOf('\x1b') < 0 ? s : s.replace(/\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, ''));

// The bytes as text. PowerShell's ">" writes UTF-16; a progress line that was
// written over itself is what it was at last.
export function logText(bytes) {
  const b = new Uint8Array(bytes);
  const s = plain(new TextDecoder(b[0] === 0xff && b[1] === 0xfe ? 'utf-16le' : b[0] === 0xfe && b[1] === 0xff ? 'utf-16be' : 'utf-8').decode(b));
  if (!/\r[^\r\n]/.test(s)) return s;
  return s.split('\n').map((x) => { while (x.endsWith('\r')) x = x.slice(0, -1); return x.slice(x.lastIndexOf('\r') + 1); }).join('\n');
}

// Lines only this tool writes. All anchored: a chat about Vivado is no log of it.
const SIGNS = [
  ['Vivado', /^(?:# |\*{6} )Vivado v\d{4}\.\d|^(?:INFO|WARNING|CRITICAL WARNING|ERROR): \[(?!HLS |SIM |XFORM |SCHED |BIND |RTGEN )[A-Z][\w ]{1,24} \d+-\d+\] /],
  ['Vitis HLS', /^\*{6} (?:Vitis|Vivado) HLS\b.* v\d{4}|^(?:INFO|WARNING|CRITICAL WARNING|ERROR): \[HLS \d+-\d+\] /],
  ['Yosys', /^ ?\|? {0,2}yosys -- Yosys Open SYnthesis Suite|^ Yosys \d+\.\d+/],
  ['nextpnr', /^Info: (?:Packing constants|Device utilisation:|Program finished|Max frequency for clock |Annotating ports with timing budgets)|^ERROR: (?:Max frequency for clock '|Loading (?:PCF|LPF) failed)/],
  ['OpenROAD', /^OpenROAD v?\d|^\[(?:INFO|WARNING|ERROR|CRITICAL) (?:ORD|ODB|GPL|DPL|DRT|GRT|CTS|STA|RSZ|IFP|PDN|TAP|MPL|PPL|RCX|PSM|ANT|FIN|PAR|EST|FLW|CHK|GUI|UTL)-\d{4}\] /],
  ['Quartus', /^\s*(?:Info|Warning|Critical Warning|Error)(?: \(\d+\))?: (?:Running Quartus|Quartus (?:Prime|II) )|^\s*(?:Info|Warning|Critical Warning|Error) \(\d{4,}\): /],
  ['Verilator', /^%(?:Error|Warning)(?:-[A-Z0-9]+)?: /],
  ['ModelSim / Questa', /^# (?:vsim |Questa|ModelSim)|^(?:# )?\*\* (?:Fatal|Error|Warning)(?: \(suppressible\))?: (?:.*\((?:vlog|vcom|vsim|vopt)-\d+\)|\S+\(\d+\): )/],
  ['UVM', /^(?:# )?UVM_(?:INFO|WARNING|ERROR|FATAL) \S.* @ .*\[[^\]]+\]/],
  ['cocotb', /^\s*\S+ INFO\s+cocotb\.?\S*\s|\*\* TESTS=\d+ PASS=\d+ FAIL=\d+/],
  ['GHDL', /^\S+\.vhdl?:\d+:\d+:(?:@\S+:\(|error: |warning: )/],
  ['Icarus Verilog', /^\S+\.s?vh?:\d+: (?:error|warning|sorry|syntax error)\b/],
  ['Netgen', /^Netgen \d+\.\d+|^(?:Final result: )?(?:Circuits match uniquely|Netlists do not match)/],
  ['ngspice', /^\*{2} ngspice-\d|^Note: No compatibility mode selected!/],
  ['Xilinx ISE', /^(?:ERROR|WARNING|INFO):[A-Z][A-Za-z]+:\d+ - /],
];
// Only a log that has its beginning can be said to lack its end. These tools
// begin like this, and say when they are done.
const BEGIN = /^(?:# |\*{6} )Vivado v\d|^ ?\|? {0,2}yosys -- Yosys Open|^Info: Packing constants|^\s*Info: Running Quartus|INFO\s+cocotb\.initialize\s|INFO\s+cocotb\s.*Running on|^Netgen \d|^\*{2} ngspice-\d|^Note: No compatibility mode/;
const END = /^INFO: \[Common 17-206\] Exiting |^End of script\.|^Info: Program finished normally|^\d+ warnings?, \d+ errors?$|^Total elapsed time|^LVS Done\.|^\s*(?:Info|Error): Quartus .* was (?:un)?successful\.|\*\* TESTS=\d+/;
// The steps the tools name as they begin them.
const STEP = /^Command: (\w+)|^(Phase [\d.]+ [^|]+?)(?: \| Checksum.*)?$|^((?:\d+\.)+ [A-Z].*?)\.*$|^Info: ((?:Packing|Placing|Routing|Promoting|Constraining|Running|Creating|Generating) [^.]+)\.\.|\brunning (\S+ \(\d+\/\d+\))/;

function toolsOf(L) {
  const out = [], n = L.length;
  for (let i = 0; i < n; i++) {
    if (i === LOOK && n > 2 * LOOK) i = n - LOOK;
    if (L[i].length < 6) continue;
    for (const [name, re] of SIGNS) if (!out.includes(name) && re.test(L[i])) out.push(name);
  }
  return out;
}
// text: as logText() gives it. The beginning of a long file will do.
export function looksLikeToolLog(text) {
  const s = text.length > 600000 ? `${text.slice(0, 300000)}\n${text.slice(-300000)}` : text;
  return toolsOf(s.split(/\r?\n/).map((x) => x.slice(0, 1000))).length > 0;
}

// ---- messages ----
const with_ = (s, f) => new RegExp(s.replace('FILE', '((?:[A-Za-z]:)?[^\\s:()\\[\\]"\']+\\.\\w+)'), f);
// One entry per way of writing one. -> { sev, id, text, at }
const FORMS = [
  // WARNING: [Synth 8-7080] text [C:/x/top.v:12]
  [/^(?:# )?(CRITICAL WARNING|WARNING|ERROR|FATAL): \[([^\]]+)\] (.*)$/, (m) => ({ sev: m[1], id: m[2], text: m[3] })],
  // %Warning-WIDTH: top.v:3:12: text
  [with_('^%(Error|Warning|Fatal)(?:-(\\w+))?: (?:FILE:(\\d+)(?::\\d+)?: )?(.*)$'), (m) => ({ sev: m[1], id: m[2] || '', at: m[3] && `${m[3]}:${m[4]}`, text: m[5] })],
  // [WARNING STA-0366] text
  [/^\[(ERROR|CRITICAL|WARNING) ([A-Z]{2,4}-\d{4})\] (.*)$/, (m) => ({ sev: m[1] === 'CRITICAL' ? 'ERROR' : m[1], id: m[2], text: m[3] })],
  // Warning (10230): text File: C:/x/top.v Line: 12
  [/^\s*(Critical Warning|Warning|Error) \((\d+)\): (.*)$/, (m) => ({ sev: m[1], id: m[2], text: m[3] })],
  // ERROR:Xst:2927 - "top.v" line 5: text
  [/^(ERROR|WARNING):([A-Z]\w+:\d+) - (.*)$/, (m) => ({ sev: m[1], id: m[2], text: m[3] })],
  // UVM_ERROR tb/scb.sv(40) @ 120: uvm_test_top.env.scb [SCB] text
  [/^(?:# )?UVM_(FATAL|ERROR|WARNING) (?:(\S+?)\((\d+)\) )?@ [^:]+: \S+ \[([^\]]*)\] (.*)$/, (m) => ({ sev: m[1], id: m[4], at: m[2] && `${m[2]}:${m[3]}`, text: m[5] })],
  // ** Error: (vlog-2110) top.sv(12): text
  [/^(?:# )?\*\* (Fatal|Error|Warning)(?: \(suppressible\))?: (.*)$/, (m) => { const q = /\((v\w+-\d+)\) ?/.exec(m[2]); return { sev: m[1], id: q ? q[1] : '', text: q ? m[2].replace(q[0], '') : m[2] }; }],
  // a.vhd:3:15:@5ns:(assertion failure): text
  [/^(\S+?\.vhdl?):(\d+):\d+:(?:@[^:]+:\((?:assertion|report) (error|warning|failure)\)|(error|warning)): (.*)$/, (m) => ({ sev: m[3] || m[4], id: '', at: `${m[1]}:${m[2]}`, text: m[5] })],
  // top.v:7: error: text (Icarus, Yosys, compilers)
  [with_('^FILE:(\\d+)(?:\\.[\\d.-]+)?(?::\\d+)?: (?:(fatal error|error|sorry|warning): ?(.*)|(syntax error.*))$', 'i'), (m) => ({ sev: /^warning/i.test(m[3] || '') ? 'warning' : 'error', id: '', at: `${m[1]}:${m[2]}`, text: m[5] || m[4] })],
  // 5.00ns WARNING  cocotb.tb   text
  [/^\s*[\d.-]+(?:[a-z]s|--) (WARNING|ERROR|CRITICAL)\s+(\S+)\s+(.*)$/, (m) => ({ sev: m[1] === 'CRITICAL' ? 'ERROR' : m[1], id: '', text: m[3] })],
  [/^(?:ABC: )?(WARNING|ERROR|FATAL|Warning|Error|Fatal|\[ERROR\]|\[WARNING\]):? (.*)$/, (m) => ({ sev: m[1].replace(/[[\]]/g, ''), id: '', text: m[2] })],
];
const MAYBE = /error|warn|fatal|failure|sorry/i;
// Only a closing remark about messages that stand above.
const REMARK = /^(?:Command failed: |Exiting due to \d+|\d+ (?:error|warning)\(s\)|Loading (?:PCF|LPF) failed)/;
// Where the text says which file it is about. The match goes, unless it is
// part of a sentence.
const PLACES = [
  [with_('^FILE(?::(\\d+)(?::\\d+)?:|\\((\\d+)\\):) *'), true],
  [/ ?\[((?:[A-Za-z]:)?[^:[\]]+\.\w+):(\d+)\]$/, true],
  [/ File: (.+?) Line: (\d+)$/, true],
  [with_(' at FILE\\((\\d+)\\)'), false],
  [with_('"FILE" [Ll]ine (\\d+)'), false],
];

// -> { kind, id, text, at }, 'remark', or null
function message(s) {
  if (!MAYBE.test(s)) return null;
  for (const [re, make] of FORMS) {
    const m = re.exec(s);
    if (!m) continue;
    const x = make(m);
    x.text = x.text.trim();
    if (REMARK.test(x.text)) return 'remark';
    for (const [p, cut] of x.at ? [] : PLACES) {
      const q = p.exec(x.text);
      if (!q) continue;
      x.at = `${q[1]}:${q[2] || q[3]}`;
      if (cut) x.text = x.text.replace(q[0], '');
      break;
    }
    x.kind = /^critical/i.test(x.sev) ? 'Critical warning' : /^warn/i.test(x.sev) ? 'Warning' : 'Error';
    return x;
  }
  return null;
}
// The same complaint about other names and numbers is one kind.
const shape = (s) => s.slice(0, 300).replace(/`[^']*'|'[^']*'|"[^"]*"/g, '#').replace(/\\?[\w$./\\[\]-]*\d[\w$./\\[\]-]*/g, '#');

const secs = (t) => { const m = /^(\d+):(\d\d):(\d\d)/.exec(t); return m ? m[1] * 3600 + m[2] * 60 + +m[3] : null; };
const duration = (s) => (s < 60 ? `${s} s` : s < 3600 ? `${Math.floor(s / 60)} min ${s % 60} s` : `${Math.floor(s / 3600)} h ${Math.floor(s % 3600 / 60)} min`);

export function readLog(L, r, { tool, fact }) {
  const names = toolsOf(L), drop = [];
  if (!names.length) return;
  // Some share a way of writing messages.
  if (['Yosys', 'Verilator', 'ModelSim / Questa'].some((n) => names.includes(n))) drop.push('Icarus Verilog');
  if (names.includes('Vitis HLS')) drop.push('Vivado');
  names.filter((n) => !drop.includes(n)).forEach((n) => tool(r, n));

  const log = { errors: 0, critical: 0, warnings: 0, first: null, ended: null, failed: '', at: '', result: null };
  const kinds = new Map(), found = [], tests = [], steps = [];
  const timed = r.setup || r.hold; // a report within the log knows better than the estimates
  let slow = false, test = null, nets = '', m;

  // What single lines say, besides messages: the first that fits.
  const SAYS = [
    [/^(\w+): Time \(s\): cpu = [\d:.]+ ; elapsed = ([\d:]+)\S* \. Memory \(MB\): peak = ([\d.]+)/, (i) => { if (steps.length < 500) steps.push({ name: m[1], time: secs(m[2]), memory: Number(m[3]), line: i }); }],
    [/Timing Summary \| WNS=\s*(-?[\d.]+)\s*\| TNS=\s*(-?[\d.]+)\s*\|(?: WHS=\s*(-?[\d.]+|N\/A)\s*\| THS=\s*(-?[\d.]+|N\/A))?|Timing Summary WNS=(-?\d+\.\d+)/, (i, s) => estimate(s)],
    [/^(?:# |\*{6} )(Vivado|Vitis HLS|Vivado HLS)\b.*?v?(\d{4}\.\d(?:\.\d)?)/, () => fact(r, 'Tool', `${m[1]} ${m[2]}`)],
    [/^ Yosys (\d+\.\d+\S*)/, () => fact(r, 'Tool', `Yosys ${m[1]}`)],
    [/^Command: +(?:synth_design|link_design)\b(.*)/, () => { fact(r, 'Design', (/-top (\S+)/.exec(m[1]) || [])[1]); fact(r, 'Device', (/-part (\S+)/.exec(m[1]) || [])[1]); }],
    [/^# Start of session at: (.*)/, () => fact(r, 'Started', m[1])],
    [/^INFO: \[Common 17-206\] Exiting \w+ at (.*?)\.*$/, () => fact(r, 'Ended', m[1])],
    [/^INFO: \[Common 17-14\] (Message '[^']+' appears \d+ times)/, () => r.notes.push(`${m[1]}. After that the tool stopped writing it.`)],
    [/^(\w+) failed$/, () => { log.failed = m[1]; }],
    [/^(\w+) completed successfully$/, () => { if (log.failed === m[1]) log.failed = ''; }], // tried again
    [/^End of script\. .*CPU: user ([\d.]+)s.*MEM: ([\d.]+ MB) peak/, () => { fact(r, 'Processor time', `${m[1]} s`); fact(r, 'Memory, peak', m[2]); }],
    [/^\s*(?:Info|Error): Quartus (?:Prime|II) (.*?) was unsuccessful\./, () => { log.failed = m[1]; }],
    [/^\s*(?:Info|Error): Elapsed time: (\d+:\d\d:\d\d)/, () => fact(r, 'Run time', duration(secs(m[1])))],
    [/\*\* TESTS=(\d+) PASS=(\d+) FAIL=(\d+)/, () => { log.result = +m[3] ? { head: `${m[3]} of ${m[1]} tests failed`, state: 'bad' } : { head: m[1] === '1' ? 'The test passed' : `All ${m[1]} tests passed`, state: 'met' }; }],
    [/^Report Cell Usage/, (i) => cells(i)],
    [/^\s*Number of Failed Nets\s+= (\d+)/, () => { nets = m[1]; }],
    [/^(?:Final result: )?Circuits match uniquely/, () => { log.result = { head: 'The netlists match', state: 'met' }; }],
    [/^(?:Final result: |Result: )?Netlists do not match/, () => { log.result = { head: 'The netlists do not match', state: 'bad' }; }],
  ];

  for (let i = 0; i < L.length; i++) {
    const s = L[i];
    // Below a failed test stands, indented, where it was (first) and why (last).
    if (test) { if (/^\s{20,}(?!\*\*)\S/.test(s)) { const f = !test.at && /^\s*File "([^"]+)", line (\d+)/.exec(s); if (f) test.at = `${f[1]}:${f[2]}`; test.why = s.trim(); continue; } test = null; }
    if (s.length < 4) continue;
    if ((m = /\bcocotb\.regression\s+(?:.*\s)?(\S+) failed\b/.exec(s))) { test = { name: m[1], at: '', why: '', line: i }; tests.push(test); continue; }
    const x = message(s);
    if (x) {
      // A clock that is too slow is told by the timing.
      if (x !== 'remark') { if (/^Max frequency for clock .*\(FAIL at/.test(x.text)) slow = true; else found.push([x, i]); }
    }
    if (BEGIN.test(s)) log.ended = false; else if (END.test(s)) log.ended = true;
    if ((m = STEP.exec(s))) log.at = (m[1] || m[2] || m[3] || m[4] || m[5]).slice(0, 200);
    if (!x) for (const [re, say] of SAYS) if ((m = re.exec(s))) { say(i, s); break; }
  }

  // A failed test comes before what it printed.
  for (const t of tests) count({ kind: 'Error', id: '', at: t.at, text: `${t.name} failed${t.why ? `: ${t.why}` : ''}` }, t.line);
  for (const [x, i] of found) count(x, i);
  if (slow) r.met = false;
  r.log = log;
  r.checks.push(...kinds.values());
  if (nets) r.tiles.push({ label: 'Nets not routed', value: nets, unit: '', note: '', bad: nets !== '0' });
  if (steps.length) {
    const long = steps.filter((q) => q.time >= 1), rows = long.length ? long : steps;
    r.tables.push({ title: 'Steps', note: rows.length < steps.length ? 'those of a second or more' : '', head: ['Step', 'Time', 'Memory, peak'], line: steps[0].line,
      rows: rows.map((q) => ({ cells: [q.name, q.time === null ? '' : duration(q.time), `${Math.round(q.memory).toLocaleString('en-US')} MB`], depth: 0 })) });
  }

  function count(x, i) {
    if (x.kind === 'Error') log.errors++; else if (x.kind === 'Warning') log.warnings++; else log.critical++;
    if (x.kind === 'Error' && !log.first) log.first = { text: x.text.slice(0, 1000), at: x.at || '', line: i };
    const key = `${x.kind} ${x.id || shape(x.text)}`;
    let k = kinds.get(key);
    if (!k) {
      if (kinds.size >= MAX_KINDS) return;
      k = { rule: x.id || x.text.slice(0, 300), severity: x.kind, bad: x.kind !== 'Warning', text: x.id ? x.text.slice(0, 300) : '', count: 0, items: [] };
      kinds.set(key, k);
    }
    k.count++;
    if (k.items.length < MAX_ITEMS) k.items.push({ title: x.at || `Line ${(i + 1).toLocaleString('en-US')}`, text: x.text.slice(0, 1000), line: i, at: x.at || '' });
  }
  // Vivado gives its idea of the slack as it goes; the last one counts.
  function estimate(s) {
    if (timed) return;
    const of = /^INFO: \[Route 35-57\]/.test(s) ? 'the router\u2019s estimate' : /Post Placement/.test(s) ? 'estimate after placement' : 'estimate on the way';
    const one = (a, b) => (a === undefined || a === 'N/A' ? null : { wns: Number(a), tns: b === undefined ? null : Number(b), failing: null, total: null, unit: 'ns', of });
    r.timing = true;
    r.setup = one(m[1] || m[5], m[2]);
    r.hold = one(m[3], m[4]);
  }
  function cells(i) {
    if (r.cells) return;
    const list = [];
    for (let k = i + 4; k < L.length && L[k][0] === '|'; k++) { const c = L[k].split('|'); if (Number(c[3]) > 0) list.push({ name: c[2].trim(), n: Number(c[3]) }); }
    if (list.length) r.cells = { module: '', count: null, area: null, list, sums: [], from: 'primitives' };
  }
}
