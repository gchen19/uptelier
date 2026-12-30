#!/usr/bin/env node
// Browser checks of the file viewers, along the way they are used: a file is
// tapped in the list, something real is drawn, the file changes on disk, the
// view follows and stays where it was, and "Ask" reaches the agent -- and never
// a shell. One file of every kind; nothing in the page may fail, log an error or
// be stopped by the content policy meanwhile. Self-contained: its own server,
// engine, agent (e2e/fake-agent.js) and files in a temp folder.
//
//   node e2e/viewers-e2e.js [--engine=native|tmux] [--only=regexp] [--shots=DIR] [--port=N]

const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { spawn, spawnSync } = require('child_process');
const { chromium, devices } = require('playwright');
const { endTmux } = require('../scripts/lib/end-tmux');

const ROOT = path.resolve(__dirname, '..');
const args = Object.fromEntries(process.argv.slice(2).map((a) => { const [k, v] = a.replace(/^--/, '').split('='); return [k, v === undefined ? true : v]; }));
const ENGINE = args.engine || 'native';
const S = 'claude-hub';
const DIR = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hb-ve-')));
const PROJ = path.join(DIR, 'proj');
const NS = `ve-${process.pid}`;
const FIX = path.join(__dirname, 'fixtures', 'viewers');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 10000) { const end = Date.now() + ms; for (;;) { let v; try { v = await fn(); } catch (_) { v = null; } if (v || Date.now() > end) return v; await sleep(80); } }
const write = (rel, data) => { const f = path.join(PROJ, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, data); };
const read = (rel) => fs.readFileSync(path.join(PROJ, rel));

// ---- files that are not in e2e/fixtures/viewers ------------------------------

const V = [[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0], [0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 1, 1]].map((p) => p.map((c, i) => c * [40, 25, 10][i]));
const T = [[0, 2, 1], [0, 3, 2], [4, 5, 6], [4, 6, 7], [0, 1, 5], [0, 5, 4], [1, 2, 6], [1, 6, 5], [2, 3, 7], [2, 7, 6], [3, 0, 4], [3, 4, 7]];
const stl = (long = 1) => `solid box\n${T.map((t) => `facet normal 0 0 0\nouter loop\n${t.map((i) => `vertex ${V[i][0] * long} ${V[i][1]} ${V[i][2]}`).join('\n')}\nendloop\nendfacet`).join('\n')}\nendsolid box\n`;
const obj = `o box\n${V.map((v) => `v ${v.join(' ')}`).join('\n')}\n${T.map((t) => `f ${t.map((i) => i + 1).join(' ')}`).join('\n')}\n`;
const ply = `ply\nformat ascii 1.0\nelement vertex 8\nproperty float x\nproperty float y\nproperty float z\nelement face 12\nproperty list uchar int vertex_indices\nend_header\n${V.map((v) => v.join(' ')).join('\n')}\n${T.map((t) => `3 ${t.join(' ')}`).join('\n')}\n`;
function gltf(uri) {
  const buf = Buffer.concat([Buffer.from(new Float32Array(V.flat()).buffer), Buffer.from(new Uint16Array(T.flat()).buffer)]);
  const buffer = { byteLength: buf.length };
  if (uri) buffer.uri = `data:application/octet-stream;base64,${buf.toString('base64')}`;
  return { buf, json: JSON.stringify({
    asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0 }], meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
    accessors: [{ bufferView: 0, componentType: 5126, count: 8, type: 'VEC3', min: [0, 0, 0], max: [40, 25, 10] }, { bufferView: 1, componentType: 5123, count: 36, type: 'SCALAR' }],
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 96 }, { buffer: 0, byteOffset: 96, byteLength: 72 }], buffers: [buffer],
  }) };
}
function glb() {
  const { buf, json } = gltf(false);
  const j = Buffer.from(json.padEnd(Math.ceil(json.length / 4) * 4));
  const u32 = (...n) => Buffer.from(new Uint32Array(n).buffer);
  return Buffer.concat([u32(0x46546c67, 2, 28 + j.length + buf.length, j.length, 0x4e4f534a), j, u32(buf.length, 0x004e4942), buf]);
}
function zip(files) {
  const out = [], dir = [];
  let at = 0;
  for (const [name, text] of Object.entries(files)) {
    const n = Buffer.from(name), d = Buffer.from(text), h = Buffer.alloc(30), c = Buffer.alloc(46);
    h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(20, 4); h.writeUInt32LE(zlib.crc32(d), 14); h.writeUInt32LE(d.length, 18); h.writeUInt32LE(d.length, 22); h.writeUInt16LE(n.length, 26);
    c.writeUInt32LE(0x02014b50, 0); h.copy(c, 6, 4, 30); c.writeUInt32LE(at, 42);
    out.push(h, n, d); dir.push(c, n);
    at += 30 + n.length + d.length;
  }
  const d = Buffer.concat(dir), e = Buffer.alloc(22), k = Object.keys(files).length;
  e.writeUInt32LE(0x06054b50, 0); e.writeUInt16LE(k, 8); e.writeUInt16LE(k, 10); e.writeUInt32LE(d.length, 12); e.writeUInt32LE(at, 16);
  return Buffer.concat([...out, d, e]);
}
const mf3 = zip({
  '[Content_Types].xml': '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/></Types>',
  '_rels/.rels': '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="r" Target="/3D/3dmodel.model" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/></Relationships>',
  '3D/3dmodel.model': `<?xml version="1.0"?><model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"><resources><object id="1" type="model"><mesh><vertices>${V.map((v) => `<vertex x="${v[0]}" y="${v[1]}" z="${v[2]}"/>`).join('')}</vertices><triangles>${T.map((t) => `<triangle v1="${t[0]}" v2="${t[1]}" v3="${t[2]}"/>`).join('')}</triangles></mesh></object></resources><build><item objectid="1"/></build></model>`,
});
const wav = (() => {
  const n = 8000, b = Buffer.alloc(44 + n * 2);
  b.write('RIFF', 0); b.writeUInt32LE(36 + n * 2, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(8000, 24); b.writeUInt32LE(16000, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(9000 * Math.sin(i / 3)), 44 + i * 2);
  return b;
})();
function png(w, h, [r, g, b]) {
  const chunk = (t, d) => { const x = Buffer.concat([Buffer.from(t), d]), l = Buffer.alloc(4), c = Buffer.alloc(4); l.writeUInt32BE(d.length); c.writeUInt32BE(zlib.crc32(x)); return Buffer.concat([l, x, c]); };
  const head = Buffer.alloc(13); head.writeUInt32BE(w, 0); head.writeUInt32BE(h, 4); head[8] = 8; head[9] = 2;
  const row = (y) => Buffer.concat([Buffer.from([0]), ...Array.from({ length: w }, (_, x) => Buffer.from(((x >> 4) + (y >> 4)) & 1 ? [r, g, b] : [20, 20, 30]))]);
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', head), chunk('IDAT', zlib.deflateSync(Buffer.concat(Array.from({ length: h }, (_, y) => row(y))))), chunk('IEND', Buffer.alloc(0))]);
}
const sheet = (uuid, items, inst = '(sheet_instances (path "/" (page "1")))') => `(kicad_sch (version 20230121) (generator eeschema) (uuid ${uuid}) (paper "A4")\n (lib_symbols)\n${items}\n ${inst})\n`;
const ROOT_ID = '11111111-0000-4000-8000-000000000001', SUB = '11111111-0000-4000-8000-0000000000aa';
const wires = (y) => Array.from({ length: 12 }, (_, i) => ` (wire (pts (xy ${40 + i * 12} ${y}) (xy ${40 + i * 12} ${y + 40})) (stroke (width 0.5) (type default)) (uuid 22222222-0000-4000-8000-${String(y * 100 + i).padStart(12, '0')}))`).join('\n');
const sch = {
  'main.kicad_sch': (label) => sheet(ROOT_ID, `${wires(60)}\n (text "${label}" (at 60 50 0) (effects (font (size 6 6))) (uuid 33333333-0000-4000-8000-000000000001))
 (sheet (at 180 60) (size 40 30) (stroke (width 0.2) (type solid)) (fill (color 0 0 0 0)) (uuid ${SUB})
  (property "Sheetname" "Power" (at 180 58 0) (effects (font (size 2 2)))) (property "Sheetfile" "power.kicad_sch" (at 180 92 0) (effects (font (size 2 2))))
  (instances (project "main" (path "/${ROOT_ID}" (page "2")))))`),
  'power.kicad_sch': () => sheet('11111111-0000-4000-8000-000000000002', `${wires(100)}\n (text "POWER" (at 60 90 0) (effects (font (size 6 6))) (uuid 33333333-0000-4000-8000-000000000002))`, ''),
};
const wks = `(kicad_wks (version 20210606) (generator pl_editor)
  (setup (textsize 1.5 1.5) (linewidth 0.5) (textlinewidth 0.3) (left_margin 10) (right_margin 10) (top_margin 10) (bottom_margin 10))
  (rect (name "") (start 0 0 ltcorner) (end 0 0) (linewidth 1)) (rect (name "") (start 110 34) (end 2 2) (linewidth 1))
  (line (name "") (start 110 18) (end 2 18) (linewidth 1)) (tbtext "ACME ROBOTICS" (name "") (pos 100 26) (font (size 5 5) bold)))\n`;
const page = (h) => `<!doctype html><meta charset="utf-8"><title>p</title><style>h1{color:#c02020;font-size:60px}</style><h1 id="h">${h}</h1>`;

const COPY = ['bracket.step', 'bracket.FCStd', 'plate.dxf', 'print.gcode', 'blinky-fab.zip', 'chip.gds', 'chip.oas', 'cells.lef', 'chain.def', 'chip-drc.lyrdb', 'uart.vcd', 'uart-zlib.fst', 'blinker.yosys', 'blinker.v',
  'filter.s2p', 'rc-ngspice.raw', 'datasheet.pdf', 'review.pptx', 'report.docx', 'scope.csv', 'rails.xlsx', 'notes.md', 'cycling.ipynb', 'nextpnr.rpt', 'vivado-drc.rpt', 'vivado.log', 'vivado-failed.log', 'quartus-failed.log', 'quartus-slow.log', 'librelane-late.log', 'librelane-stopped.log', 'librelane-summary.rpt', 'magic-drc.rpt', 'csynth.rpt', 'routed.json', 'routed-report.json', 'vivado.floorplan', 'quartus.floorplan', 'phase.png'];
function makeFiles() {
  for (const f of COPY) write(f, fs.readFileSync(path.join(FIX, f)));
  write('f_cu.gtl', fs.readFileSync(path.join(FIX, 'fab', 'blinky-F_Cu.gbr')));
  write('holes.drl', fs.readFileSync(path.join(FIX, 'fab', 'blinky-PTH.drl')));
  write('synth.json', fs.readFileSync(path.join(FIX, 'blinker.yosys')));
  write('settings.json', '{\n  "speed": 12,\n  "name": "gripper"\n}\n');
  write('board.kicad_pcb', fs.readFileSync(path.join(__dirname, 'fixtures', 'board.kicad_pcb')));
  write('sch/main.kicad_sch', sch['main.kicad_sch']('MOTOR DRIVER')); write('sch/power.kicad_sch', sch['power.kicad_sch']());
  write('sch/main.kicad_pro', '{ "meta": { "filename": "main.kicad_pro", "version": 1 } }');
  write('frame.kicad_wks', wks);
  write('fit.summary', 'Fitter Status : Successful - Fri Dec 25 15:00:10 2026\nRevision Name : top\nDevice : 10M08SAU169C8G\nTotal logic elements : 194 / 8,064 ( 2 % )\n');
  write('packed.gds.gz', require('zlib').gzipSync(fs.readFileSync(path.join(FIX, 'chip.gds'))));
  write('alone/forms.lyrdb', fs.readFileSync(path.join(FIX, 'report-forms.lyrdb')));
  write('run/chip.gds', fs.readFileSync(path.join(FIX, 'chip.gds')));
  write('run/drc/result.lyrdb', fs.readFileSync(path.join(FIX, 'report-forms.lyrdb'), 'utf8').replace('other.gds', 'chip.gds'));
  write('stopped/flow.log', fs.readFileSync(path.join(FIX, 'librelane-stopped.log')));
  write('stopped/error.log', '[GPL-0301] Utilization 869.607 % exceeds 100%.\n');
  // LibreLane: a whole run, and one that stopped in its sixth step.
  const step = (f, x) => `Running '${f[0]}' at 'runs/good/${f[1]}'…\n${x ? `Logging subprocess to [repr.filename]'runs/good/${f[1]}/${x}'[/repr.filename]…\n` : ''}`;
  const lane = [[['Verilator.Lint', '01-verilator-lint'], 'verilator-lint.log'], [['OpenROAD.GeneratePDN', '21-openroad-generatepdn'], 'openroad-generatepdn.log'], [['OpenROAD.DetailedRouting', '44-openroad-detailedrouting'], 'openroad-detailedrouting.log'], [['OpenROAD.STAPostPNR', '55-openroad-stapostpnr'], 'nom_tt_025C_1v80/sta.log'], [['Magic.StreamOut', '57-magic-streamout'], 'magic-streamout.log'], [['KLayout.DRC', '65-klayout-drc'], 'klayout-drc.log'], [['Checker.KLayoutDRC', '67-checker-klayoutdrc'], ''], [['Netgen.LVS', '70-netgen-lvs'], 'netgen-lvs.log'], [['Misc.ReportManufacturability', '76-misc-reportmanufacturability'], '']];
  write('lane/good/flow.log', `Starting…\n${lane.map((x) => step(...x)).join('')}Saving views to '/work/good/runs/good/final'…\nFlow complete.\n`);
  for (const [[id, f], log] of lane) { write(`lane/good/${f}/config.json`, '{}'); if (log) write(`lane/good/${f}/${log}`, `the log of ${id}\n`); }
  write('lane/good/55-openroad-stapostpnr/max_ss_100C_1v60/checks.rpt', `${'a path\n'.repeat(120)}max slew\n\nthe worst pin\nmax slew violation count 7\n`);
  write('lane/good/55-openroad-stapostpnr/nom_tt_025C_1v80/sta.log', fs.readFileSync(path.join(FIX, 'vivado.log')));
  write('lane/good/resolved.json', '{}'); write('lane/good/error.log', '');
  write('lane/good/55-openroad-stapostpnr/summary.rpt', fs.readFileSync(path.join(FIX, 'librelane-summary.rpt')));
  write('lane/good/65-klayout-drc/state_in.json', JSON.stringify({ gds: '/work/good/runs/good/57-magic-streamout/chip.gds' }));
  write('lane/good/57-magic-streamout/chip.gds', fs.readFileSync(path.join(FIX, 'chip.gds')));
  write('lane/good/65-klayout-drc/reports/drc.klayout.lyrdb', fs.readFileSync(path.join(FIX, 'chip-drc.lyrdb'), 'utf8').replace(/<original-file>[^<]*/, '<original-file>'));
  write('lane/good/final/metrics.json', fs.readFileSync(path.join(FIX, 'librelane-metrics.json')));
  write('lane/good/final/gds/chip.gds', fs.readFileSync(path.join(FIX, 'chip.gds')));
  write('lane/good/final/render/chip.png', png(250, 278, [120, 150, 210]));
  write('lane/tinydie/flow.log', fs.readFileSync(path.join(FIX, 'librelane-stopped.log')));
  write('lane/tinydie/error.log', '[GPL-0301] Utilization 869.607 % exceeds 100%.\n');
  write('lane/tinydie/28-openroad-globalplacement/openroad-globalplacement.log', '[ERROR GPL-0301] Utilization 869.607 % exceeds 100%.\n');
  write('lane/tinydie/28-openroad-globalplacement/state_in.json', '{"def": "/work/t/runs/tinydie/26-odb-customioplacement/spm.def", "metrics": {"timing__setup__ws": 5.329698166988428, "timing__setup_vio__count": 0, "timing__setup_r2r__ws": Infinity, "design__max_slew_violation__count": 130, "design__die__bbox": "0.0 0.0 40.0 40.0", "design__instance__utilization": 7.09946}}');
  // LibreLane: the step's folder names the layout in another step's.
  write('ll/57-magic-streamout/chip.gds', fs.readFileSync(path.join(FIX, 'chip.gds')));
  write('ll/65-klayout-drc/state_in.json', JSON.stringify({ gds: 'runs/x/57-magic-streamout/chip.gds', metrics: { ws: 1 } }).replace(': 1}', ': Infinity}'));
  write('ll/65-klayout-drc/reports/drc.klayout.lyrdb', fs.readFileSync(path.join(FIX, 'chip-drc.lyrdb'), 'utf8').replace(/<original-file>[^<]*/, '<original-file>'));
  write('box.stl', stl()); write('box.obj', obj); write('box.ply', ply); write('box.glb', glb()); write('box.gltf', gltf(true).json); write('box.3mf', mf3);
  write('logo.svg', '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 100"><rect width="200" height="100" fill="#fff"/><circle cx="60" cy="50" r="35" fill="#c33"/><path d="M110 20h70v60h-70z" fill="#36c"/></svg>');
  write('tone.wav', wav); write('page.html', page('First'));
  write('tail.md', `# Long\n\n${Array.from({ length: 80 }, (_, i) => `Paragraph ${i}.`).join('\n\n')}\n`);
  write('long.py', Array.from({ length: 300 }, (_, i) => `width_${i} = ${i}  # step ${i}`).join('\n') + '\n');
}

// Every kind: the file, what its viewer must show besides a picture that is not
// blank, and whether to move the view and see that a new version keeps it
// (at: how far down the picture is, when a panel is open below it).
const KINDS = [
  ['box.stl', { keep: true }], ['box.obj', {}], ['box.ply', {}], ['box.glb', {}], ['box.gltf', {}], ['box.3mf', {}],
  ['bracket.step', { keep: true }], ['bracket.FCStd', {}], ['plate.dxf', { keep: true }], ['print.gcode', { keep: true }],
  ['f_cu.gtl', { keep: true }], ['holes.drl', {}], ['blinky-fab.zip', {}],
  ['chip.gds', { keep: true }], ['chip.oas', {}], ['packed.gds.gz', { module: 'layout' }], ['cells.lef', {}], ['chain.def', {}], ['chip-drc.lyrdb', { keep: true, at: 0.25 }],
  ['uart.vcd', { keep: true }], ['uart-zlib.fst', {}], ['blinker.yosys', { keep: true }], ['synth.json', { module: 'netlist' }], ['routed.json', { module: 'netlist', keep: true }], ['vivado.floorplan', { keep: true }], ['quartus.floorplan', { keep: true }],
  ['filter.s2p', { keep: true }], ['rc-ngspice.raw', {}], ['logo.svg', { keep: true }],
  ['board.kicad_pcb', { keep: true, canvas: true }], ['sch/main.kicad_sch', { keep: true, canvas: true }], ['sch/power.kicad_sch', { canvas: true }], ['sch/main.kicad_pro', { canvas: true }], ['frame.kicad_wks', { canvas: true }],
  ['datasheet.pdf', { keep: true }], ['review.pptx', { keep: true }], ['report.docx', { keep: true }], ['scope.csv', { keep: true, text: /\d/ }], ['rails.xlsx', { text: /3V3/ }],
  ['tail.md', { keep: true, text: /Paragraph 3\./ }], ['cycling.ipynb', { keep: true }], ['nextpnr.rpt', { keep: true, text: /MHz/ }], ['vivado-drc.rpt', { keep: true, text: /7 findings, 1 critical/ }], ['librelane-late.log', { module: 'report', text: /The flow did not complete: setup and hold violations/ }], ['librelane-stopped.log', { module: 'report', text: /no end yet[^]*OpenROAD\.GlobalPlacement/ }], ['stopped/flow.log', { module: 'report', text: /did not get past OpenROAD\.GlobalPlacement/ }], ['librelane-summary.rpt', { text: /Setup and hold are violated/ }], ['magic-drc.rpt', { text: /2 rules broken/ }], ['quartus-failed.log', { module: 'report', text: /Analysis & Synthesis failed/ }], ['quartus-slow.log', { module: 'report', text: /Setup is violated/ }], ['fit.summary', { text: /Fitter succeeded/ }], ['csynth.rpt', { text: /Slower than the target clock/ }], ['vivado.log', { module: 'report', keep: true, text: /Setup is violated, by the tool/ }], ['tone.wav', { media: true }],
];

// ---- headers on a phone --------------------------------------------------------

// Every bar with a surface's name and buttons. A new full-screen view, viewer
// or sheet has to be opened in the check below, or that fails.
const HEADS = '.header, .session-header, .files-header, .fb-overlay-bar, .settings-header, .new-session-header, .ask-head, .need-banner, #confirm-modal .new-session-actions';
const SURFACES = '.view, .fb-overlay, .sheet';
// What is wrong with the headers on screen: a control past an edge or under the
// notch, too small for a finger, covered, or only there after scrolling the bar
// sideways; and a name with no room left. Runs in the page.
function headerFaults([HEADS, inset]) {
  const out = [];
  const shown = (e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== 'hidden'; };
  const label = (e) => (e.id && `#${e.id}`) || e.getAttribute('aria-label') || e.textContent.trim().replace(/\s+/g, ' ').slice(0, 24) || e.className;
  const px = (r) => `${Math.round(r.left)}..${Math.round(r.right)}`;
  // Those that anything can be seen of; the others lie under another surface.
  const seen = (h) => { const m = h.querySelectorAll('button, select, h1, h2'); return [...m].some((e) => { const r = e.getBoundingClientRect(), at = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return !!at && h.contains(at); }); };
  const heads = [...document.querySelectorAll(HEADS)].filter((h) => (shown(h) || getComputedStyle(h).display === 'contents') && seen(h));
  if (!heads.length) return ['no header on screen'];
  for (const h of heads) {
    const where = h.className.split(' ')[0];
    const all = [...h.querySelectorAll('button, select, input, a[href], [role="button"]')].filter(shown);
    if (h.scrollWidth > h.clientWidth + 1 && getComputedStyle(h).display !== 'contents') out.push(`${where}: its content is ${h.scrollWidth} wide in ${h.clientWidth}`);
    for (const e of all) {
      const r = e.getBoundingClientRect(), name = `${where} ${label(e)}`;
      if (r.left < inset.left - 0.5 || r.right > innerWidth - inset.right + 0.5) { out.push(`${name}: at ${px(r)} of ${innerWidth}`); continue; }
      if (r.top < inset.top - 0.5 || r.bottom > innerHeight + 0.5) out.push(`${name}: at ${Math.round(r.top)}..${Math.round(r.bottom)} of ${innerHeight} down`);
      // A finger's width, or nearly for words that stand side by side.
      if (r.width < (e.matches('select') ? 80 : 39.5) || r.height < 43.5) out.push(`${name}: ${Math.round(r.width)}x${Math.round(r.height)}, too small`);
      for (let p = e.parentElement; p && h.contains(p); p = p.parentElement) {
        if (/auto|scroll/.test(getComputedStyle(p).overflowX) && p.scrollWidth > p.clientWidth + 1) { out.push(`${name}: in a strip that scrolls sideways`); break; }
      }
      const y = r.top + r.height / 2;
      for (const x of [r.left + 3, r.left + r.width / 2, r.right - 3]) {
        const at = document.elementFromPoint(x, y);
        if (!at || !e.contains(at)) { out.push(`${name}: at ${Math.round(x)},${Math.round(y)} there is ${at ? label(at) : 'nothing'}`); break; }
      }
    }
    for (const e of h.querySelectorAll('h1, h2, .fb-overlay-name, .session-title, .files-breadcrumb')) {
      if (shown(e) && e.scrollWidth > e.clientWidth && e.getBoundingClientRect().width < 40) out.push(`${where}: ${Math.round(e.getBoundingClientRect().width)} px for "${e.textContent.trim().slice(0, 24)}"`);
    }
  }
  return out;
}

// ---- running it --------------------------------------------------------------

const env = {
  ...process.env, UPTELIER_ENGINE: ENGINE, UPTELIER_HOST: '127.0.0.1', UPTELIER_UPTELD_NS: NS, UPTELIER_TMUX_MIRROR: '0', UPTELD_STATE_DIR: path.join(DIR, 'state'), TMUX_TMPDIR: DIR,
  UPLOAD_DIR: path.join(DIR, 'up'), PUSH_ENABLED: '0', UPTELIER_USAGE: '0', UPTELIER_AGENT_SESSIONS_DIR: path.join(DIR, 'rec'), UPTELIER_SESSION_CWD: PROJ, HOME: DIR, USERPROFILE: DIR, UPTELIER_STATUS_POLL_MS: '500',
  // On Windows the daemon is normally started outside this process's environment.
  UPTELD_SPAWN: 'detached',
  SHELL: '/bin/bash', TMUX_SESSIONS: S, UPTELIER_PUBLIC_URL: '', UPTELIER_REQUIRE_TS_USER: '',
};
for (const k of ['TMUX', 'TMUX_PANE', 'UPTEL_WINDOW', 'HEARTH_WINDOW', 'UPTELD_NS', 'HEARTHD_NS']) delete env[k];

const results = [];
let pg;
const problems = []; // page errors, console errors and blocked requests since the last check
const closeAll = () => pg.evaluate(() => { closeOverlays((n) => n === 'session'); document.querySelectorAll('.toast').forEach((t) => t.remove()); });
async function check(name, fn, { expect = null } = {}) {
  if (args.only && !new RegExp(args.only).test(name)) return;
  problems.length = 0;
  let err = null;
  try { await fn(); } catch (e) { err = e; }
  const bad = problems.filter((p) => !(expect && expect.test(p)));
  if (!err && bad.length) err = new Error(bad.slice(0, 4).join('\n'));
  results.push(!err);
  console.log(err ? `FAIL ${name}\n     ${String(err.stack || err).split('\n').slice(0, 6).join('\n     ')}` : `PASS ${name}`);
  if (!err) return;
  if (args.shots) await pg.screenshot({ path: path.join(args.shots, `fail-${results.length}.png`) }).catch(() => {});
  await closeAll().catch(() => {}); // or the next one starts under this one's viewer
}
const eq = (a, b, m) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${m || 'not equal'}: got ${JSON.stringify(a)}, want ${JSON.stringify(b)}`); };
const ok = (v, m) => { if (!v) throw new Error(m || 'expected something truthy'); };

async function main() {
  makeFiles();
  fs.mkdirSync(path.join(DIR, 'bin'));
  // The name the process list knows it by: a link called claude, or on Windows
  // (where links need a permission) the path npm installs it under.
  const win = process.platform === 'win32';
  const fake = path.join(__dirname, 'fake-agent.js');
  const claude = win ? path.join(DIR, 'node_modules', '@anthropic-ai', 'claude-code', 'cli.js') : path.join(DIR, 'bin', 'claude');
  if (win) {
    fs.mkdirSync(path.dirname(claude), { recursive: true });
    fs.writeFileSync(claude, `require(${JSON.stringify(fake)});\n`);
  } else fs.symlinkSync(fake, claude);
  const startAgent = win ? `$env:FAKE_WORK_MS='400'; & '${process.execPath}' '${claude}'` : `FAKE_WORK_MS=400 ${process.execPath} ${claude}`;
  const port = +args.port || await new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const n = s.address().port; s.close(() => r(n)); }); });
  // Or the checks would talk to whatever server is there.
  if (await fetch(`http://127.0.0.1:${port}/`).then(() => true, () => false)) throw new Error(`port ${port} is taken`);
  const srv = spawn(process.execPath, [path.join(ROOT, 'server.js')], { cwd: ROOT, env: { ...env, UPTELIER_PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  for (const s of [srv.stdout, srv.stderr]) s.on('data', (d) => { log += d; });
  let browser = null;
  try {
    const base = `http://127.0.0.1:${port}`;
    ok(await until(() => fetch(`${base}/api/hostname`).then((r) => r.ok), 20000), log);
    const post = (p, body) => fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const screen = (i) => fetch(`${base}/api/capture/${S}/${i}`).then((r) => r.text());
    const open = async (cmd) => { const { index } = await (await post(`/api/session/${S}`, { tool: 'shell', cwd: PROJ })).json(); await until(async () => (await screen(index)).trim()); if (cmd) await post(`/api/paste/${S}/${index}`, { text: cmd, submit: true }); return index; };
    const shell = await open();
    const agent = await open(startAgent);
    ok(await until(() => fetch(`${base}/api/windows`).then((r) => r.json()).then((l) => l.some((w) => w.index === agent && w.agent === 'claude'))), 'the stand-in agent was not recognised');

    browser = await chromium.launch({ args: ['--use-gl=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
    const phone = await browser.newContext({ ...devices['iPhone 13'], defaultBrowserType: undefined });
    // The app is used on private networks: a viewer must not need, or tell, anyone else.
    await phone.route((u) => u.hostname !== '127.0.0.1' && /^http/.test(u.protocol), (r) => { problems.push(`request to ${r.request().url().slice(0, 200)}`); return r.abort(); });
    pg = await phone.newPage();
    pg.setDefaultTimeout(8000);
    pg.on('pageerror', (e) => problems.push(`page error: ${e.message}`));
    pg.on('console', (m) => { if (m.type() === 'error' || /Content Security Policy/i.test(m.text())) problems.push(`console: ${m.text().slice(0, 300)}`); });
    await pg.goto(base);
    await until(() => pg.evaluate(() => lastWindows.length > 1));
    // Tells pictures apart: a PNG shrunk to a grid of colours.
    const lab = await (await browser.newContext()).newPage();
    const pixels = (buf) => lab.evaluate(async (b64) => {
      const im = await createImageBitmap(await (await fetch(`data:image/png;base64,${b64}`)).blob());
      const c = new OffscreenCanvas(im.width, im.height), g = c.getContext('2d', { willReadFrequently: true });
      g.drawImage(im, 0, 0);
      const d = g.getImageData(0, 0, im.width, im.height).data, seen = new Map(), out = [];
      for (let i = 0; i < d.length; i += 4) { const k = ((d[i] >> 3) << 10) | ((d[i + 1] >> 3) << 5) | (d[i + 2] >> 3); seen.set(k, (seen.get(k) || 0) + 1); }
      const s = new OffscreenCanvas(48, 64), q = s.getContext('2d', { willReadFrequently: true });
      q.imageSmoothingQuality = 'high'; q.drawImage(im, 0, 0, 48, 64);
      const e = q.getImageData(0, 0, 48, 64).data;
      for (let i = 0; i < e.length; i += 4) out.push(e[i], e[i + 1], e[i + 2]);
      return { ink: 1 - Math.max(...seen.values()) / (d.length / 4), colors: seen.size, grid: out };
    }, buf.toString('base64'));
    const diff = (a, b) => a.grid.reduce((n, x, i) => n + Math.abs(x - b.grid[i]), 0) / a.grid.length;
    // KiCanvas puts its own buttons around the drawing; they are not the drawing.
    const shotOf = async (sel) => {
      await pg.evaluate(() => document.querySelectorAll('.toast').forEach((t) => t.remove()));
      const b = await pg.locator(sel).boundingBox();
      const clip = await pg.$(`${sel} kicanvas-embed`) ? { x: b.x, y: b.y + 60, width: b.width - 50, height: b.height - 130 } : b;
      return pixels(await pg.screenshot({ clip, animations: 'disabled' }));
    };
    const keepShot = async (name) => { if (args.shots) await pg.screenshot({ path: path.join(args.shots, `${name.replace(/\W+/g, '-')}.png`) }); };

    const inWindow = async (i) => { await pg.evaluate(([s, n]) => pickWindow(s, n), [S, i]); await until(() => pg.evaluate((n) => currentIndex === n, i)); };
    // Through the list, as a finger would.
    const tapFile = async (rel) => {
      const parts = rel.split('/');
      await pg.evaluate(() => openFiles());
      for (const p of parts) await pg.locator('#files-list .file-row').filter({ has: pg.locator(`.file-name:text-is("${p}")`) }).tap();
    };
    const BODY = '#fb-viewer-body';
    // Drawn: neither loading nor an error, and the picture has come to rest.
    const drawn = async (sel = BODY) => {
      ok(await until(() => pg.evaluate((q) => { const b = document.querySelector(q); return b.childElementCount > 0 && !b.querySelector(':scope > .loading-state, :scope > .error-state'); }, sel), 20000),
        await pg.evaluate((q) => `not drawn: ${document.querySelector(q).innerText.slice(0, 200)}`, sel));
      let last = await shotOf(sel);
      for (let n = 0; n < 25; n++) { await sleep(150); const now = await shotOf(sel); if (now.ink > 0.002 && diff(last, now) < 0.05) return now; last = now; }
      return last;
    };
    const updated = async (what) => ok(await until(() => pg.evaluate(() => [...document.querySelectorAll('.toast')].some((t) => /^Updated/.test(t.textContent))), 12000), `${what}: the view did not follow the file`);
    const text = (sel) => pg.evaluate((q) => document.querySelector(q).innerText, sel);
    const tool = (t) => pg.locator('#fb-viewer-tools .fb-tool', { hasText: t }).first();

    await inWindow(agent);
    for (const [rel, o] of KINDS) {
      const name = rel.split('/').pop();
      await check(`${name}: opens${o.keep ? ', follows its file and keeps the view' : ''}`, async () => {
        try {
          await tapFile(rel);
          ok(await until(() => pg.isVisible('#fb-viewer')), 'the viewer did not open');
          const first = await drawn();
          await keepShot(name);
          eq(await text('#fb-viewer-name'), name);
          ok(first.colors >= 2 && (o.media || first.ink > 0.003), `blank: ${JSON.stringify({ ink: first.ink, colors: first.colors })}`);
          if (o.text) ok(o.text.test(await text(BODY)), (await text(BODY)).slice(0, 300));
          if (o.media) ok(await until(() => pg.evaluate(() => { const m = document.querySelector('#fb-viewer-body audio, #fb-viewer-body video'); return m && m.readyState > 0 && m.duration > 0.5; })), 'the sound did not load');
          if (!o.keep) return;
          const box = await pg.locator(BODY).boundingBox();
          const turn = async (by, times) => {
            await pg.mouse.move(box.x + box.width * 0.6, box.y + box.height * (o.at || 0.6));
            for (let n = 0; n < times; n++) await pg.mouse.wheel(0, by);
            await sleep(100);
            await pg.mouse.move(2, 2); // no pointer over a plot: that shows a reading
          };
          await turn(o.canvas ? -120 : -240, 4);
          let moved = await drawn();
          if (diff(first, moved) < 0.2) { await turn(200, 3); moved = await drawn(); }
          ok(diff(first, moved) >= 0.2, `the view could not be moved (${diff(first, moved).toFixed(2)})`);
          write(rel, read(rel)); // written again, as an agent's export does
          await updated(name);
          const after = await drawn();
          await keepShot(`${name}-after`);
          ok(diff(moved, after) < Math.max(0.35, diff(first, moved) * 0.25), `the view was lost: ${diff(moved, after).toFixed(2)} from where it was, ${diff(first, moved).toFixed(2)} from the start`);
        } finally { await closeAll(); }
      });
    }

    // ---- what a change on disk does ---------------------------------------------

    await check('a new version is drawn, not just loaded', async () => {
      await tapFile('box.stl');
      const before = await drawn();
      write('box.stl', stl(3));
      await updated('box.stl');
      ok(diff(before, await drawn()) > 0.5, 'the picture stayed the same');
      await closeAll();
      await tapFile('sch/main.kicad_sch');
      const was = await drawn();
      write('sch/main.kicad_sch', sch['main.kicad_sch']('STEPPER DRIVER').replace(wires(60), `${wires(60)}\n${wires(120)}`));
      await updated('main.kicad_sch');
      const now = await drawn(); // twice as many wires
      ok(now.ink > was.ink + 0.002, `the sheet stayed the same (${was.ink} ${now.ink})`);
      await closeAll();
    });

    await check('KiCad sheets in folders of their own belong to the drawing', async () => {
      const inner = (file, id) => `\n (sheet (at 180 60) (size 40 30) (uuid ${id})\n  (property "Sheetname" "Usb" (at 180 58 0) (effects (font (size 2 2)))) (property "Sheetfile" "${file}" (at 180 92 0) (effects (font (size 2 2)))))`;
      write('deep/main.kicad_sch', sch['main.kicad_sch']('TOP').replace('"power.kicad_sch"', '"sheets/power.kicad_sch"'));
      write('deep/sheets/power.kicad_sch', sch['power.kicad_sch']().replace('(lib_symbols)', `(lib_symbols)${inner('io/usb.kicad_sch', '44444444-0000-4000-8000-000000000001')}`));
      write('deep/sheets/io/usb.kicad_sch', sch['power.kicad_sch']().replace(/11111111/g, '55555555').replace('POWER', 'USB'));
      const got = [];
      const note = (r) => { const p = new URL(r.url()).searchParams.get('path') || ''; if (/kicad_sch$/.test(p) && r.ok()) got.push(p.replace(/^.*deep\//, '')); };
      pg.on('response', note);
      await tapFile('deep/main.kicad_sch');
      ok((await drawn()).ink > 0.003, 'the sheet is blank');
      const inPages = () => pg.evaluate(() => {
        const all = [];
        const walk = (n) => { for (const e of n.querySelectorAll('*')) { if (e.shadowRoot) walk(e.shadowRoot); if (/PROJECT-PANEL/.test(e.tagName) && e.shadowRoot) all.push(e.shadowRoot.textContent); } };
        walk(document);
        return all.join(' ');
      });
      pg.off('response', note);
      for (const f of ['sheets/power.kicad_sch', 'sheets/io/usb.kicad_sch']) ok(got.includes(f), `${f} was not read: ${got}`);
      ok(/Power/.test(await inPages()), `the pages: ${await inPages()}`);
      await closeAll();
    });

    await check('a half-written file says so and the next version comes back to the same view', async () => {
      await tapFile('board.kicad_pcb');
      const first = await drawn();
      const box = await pg.locator(BODY).boundingBox();
      await pg.mouse.move(box.x + 120, box.y + 200);
      for (let n = 0; n < 4; n++) await pg.mouse.wheel(0, -120);
      const at = await drawn();
      ok(diff(first, at) > 0.2, 'not moved');
      const whole = read('board.kicad_pcb');
      write('board.kicad_pcb', whole.subarray(0, whole.length * 0.7));
      ok(await until(async () => /cut off/.test(await text(BODY)), 12000), await text(BODY));
      ok(await pg.isVisible('#fb-viewer-source'));
      write('board.kicad_pcb', whole);
      await updated('board.kicad_pcb');
      const back = await drawn();
      ok(diff(at, back) < 0.35, `the view was lost (${diff(at, back).toFixed(2)})`);
      await closeAll();
    }, { expect: /viewer ecad/ });

    await check('damaged files: a message instead of an empty canvas; a broken sheet does not take the good one along', async () => {
      write('bad/cut.kicad_sch', sch['main.kicad_sch']('X').slice(0, 900));
      write('bad/odd.kicad_pcb', '(kicad_pcb (version 20221018) (generator pcbnew) (layers (0 "F.Cu" signal)) (net 0 "") (segment (start a b)))');
      write('bad/old.kicad_sch', 'EESchema Schematic File Version 4\nEELAYER 30 0\n');
      write('mix/main.kicad_sch', sch['main.kicad_sch']('GOOD')); write('mix/power.kicad_sch', sch['power.kicad_sch']().slice(0, 700));
      write('bad/broken.png', read('phase.png').subarray(0, 60));
      for (const [f, re] of [['bad/cut.kicad_sch', /cut off/], ['bad/odd.kicad_pcb', /could not be drawn/]]) {
        await tapFile(f);
        ok(await until(async () => re.test(await text(BODY)), 15000), `${f}: ${await text(BODY)}`);
        await closeAll();
      }
      await tapFile('mix/main.kicad_sch');
      ok((await drawn()).ink > 0.003, 'the good sheet is blank');
      await closeAll();
      await tapFile('bad/old.kicad_sch');
      ok(await until(() => pg.isVisible('#fb-codeview')), 'KiCad 5 did not fall back to the text');
      await closeAll();
      await tapFile('bad/broken.png');
      ok(await until(async () => /damaged/.test(await text('.fb-lightbox-body'))), 'nothing said about the broken image');
      write('bad/broken.png', read('phase.png'));
      await updated('broken.png');
      ok(await pg.evaluate(() => document.getElementById('fb-lightbox-img').naturalWidth > 0 && !document.querySelector('.fb-lightbox-body .error-state')), 'the repaired image is not shown');
      await closeAll();
    }, { expect: /viewer ecad|KiCanvas/ });

    // ---- code, pages, pictures -----------------------------------------------------

    await check('code: coloured, follows its file and stays at the line', async () => {
      await tapFile('long.py');
      ok(await until(() => pg.$('#fb-codeview-pre .hl-c')), 'no colours');
      eq(await pg.evaluate(() => document.getElementById('fb-codeview-pre').textContent), read('long.py').toString());
      await pg.evaluate(() => { document.getElementById('fb-codeview-pre').scrollTop = 2000; });
      write('long.py', read('long.py').toString().replace('width_120 = 120', 'width_120 = 999'));
      await updated('long.py');
      ok(await until(() => pg.$('#fb-codeview-pre .hl-c')), 'no colours after the update');
      ok(/width_120 = 999/.test(await pg.evaluate(() => document.getElementById('fb-codeview-pre').textContent)));
      eq(await pg.evaluate(() => Math.round(document.getElementById('fb-codeview-pre').scrollTop)), 2000);
      await closeAll();
      // A link to lines marks them, over the colours.
      await pg.evaluate(() => openCodeView('long.py', 'long.py', { line: 100, endLine: 102 }));
      ok(await until(() => pg.$('#fb-codeview-pre mark.fb-hl .hl-c')), 'no mark with colours in it');
      eq(await pg.evaluate(() => document.querySelector('mark.fb-hl').textContent.trim().split('\n').map((l) => l.split(' ')[0])), ['width_99', 'width_100', 'width_101']);
      await closeAll();
    });

    // ---- long lines ----------------------------------------------------------------

    const PRE = '#fb-codeview-pre', WRAP = '#fb-codeview-wrap';
    const pressed = (q) => pg.getAttribute(q, 'aria-pressed').then((v) => v === 'true');
    const setWrap = async (on, q = WRAP) => { if (await pressed(q) !== on) await pg.tap(q); eq(await pressed(q), on); };
    const wide = (q) => pg.evaluate((s) => { const e = document.querySelector(s); return e.scrollWidth - e.clientWidth; }, q);
    const words = (n, tag) => Array.from({ length: n }, (_, i) => `${tag}${'abcdefgh'.slice(0, 2 + (i * 5) % 7)}`).join(' ');
    // The line (1-based) at the top of the screen, and how far down it starts;
    // x: how far to the right the text starts.
    const atTop = () => pg.evaluate((q) => {
      const pre = document.querySelector(q), r = pre.getBoundingClientRect(), s = pre.textContent.split('\n'), walk = document.createTreeWalker(pre, NodeFilter.SHOW_TEXT), range = document.createRange();
      let node = walk.nextNode(), from = 0, at = 0;
      for (let i = 0; i < s.length; i++) {
        while (node && from + node.length <= at) { from += node.length; node = walk.nextNode(); }
        if (!node) return null;
        range.setStart(node, at - from);
        const last = document.createTreeWalker(pre, NodeFilter.SHOW_TEXT);
        let n = last.nextNode(), f = 0;
        while (f + n.length < at + s[i].length) { f += n.length; n = last.nextNode(); }
        range.setEnd(n, at + s[i].length - f);
        const b = range.getBoundingClientRect();
        if (b.height && b.bottom > r.top + 1) return { line: i + 1, y: Math.round(b.top - r.top), x: Math.round(b.left - r.left) };
        at += s[i].length + 1;
      }
      return null;
    }, PRE);

    await check('long lines wrap, all of them, and the text stays what it is', async () => {
      const src = ['    kept indentation, then more words than fit on the screen of a phone, and more', '', '', `sha ${'0123456789abcdef'.repeat(20)}`, `\ttab ${words(20, 'x')}`, `spaces after${' '.repeat(200)}`, 'end'].join('\n') + '\n';
      write('wide.txt', src);
      const asked = [], note = (r) => { if (/\/raw\?.*wide\.txt/.test(r.url())) asked.push(r.url()); };
      pg.on('request', note);
      try {
        await tapFile('wide.txt');
        ok(await until(async () => /end/.test(await text(PRE))), 'not open');
        ok(await pressed(WRAP), 'not on to begin with');
        ok(await wide(PRE) <= 0, 'still scrolls sideways');
        const seen = await pg.evaluate((q) => {
          const pre = document.querySelector(q), t = pre.firstChild, r = document.createRange(), left = pre.getBoundingClientRect().left + parseFloat(getComputedStyle(pre).paddingLeft);
          const box = (a, b) => { r.setStart(t, a); r.setEnd(t, b); return r.getBoundingClientRect(); };
          const k = t.data.indexOf('kept'), sha = t.data.indexOf('sha'), h = parseFloat(getComputedStyle(pre).lineHeight), one = box(k, k + 1);
          getSelection().selectAllChildren(pre);
          const copied = getSelection().toString();
          getSelection().removeAllRanges();
          return { indent: (one.left - left) / one.width, blank: (box(sha, sha + 1).top - box(t.data.indexOf('\n') - 1, t.data.indexOf('\n')).top) / h, rows: box(sha, sha + 324).height > 5 * h, copied, wrapped: box(0, t.data.indexOf('\n')).height > h };
        }, PRE);
        eq([Math.round(seen.indent), Math.round(seen.blank), seen.rows, seen.wrapped], [4, 3, true, true], 'indentation, blank lines, the long word, the words');
        eq(seen.copied.trimEnd(), src.trimEnd(), 'copied');
        // Off, on this device from now on; and without asking for the file again.
        const n = asked.length;
        await pg.tap(WRAP);
        ok(!(await pressed(WRAP)) && await wide(PRE) > 500, 'not switched off');
        eq(asked.length, n, 'fetched again');
        await pg.tap('#fb-codeview-hex');
        ok(!(await pg.isVisible(WRAP)), 'offered for Hex');
        ok(await wide(PRE) > 0, 'Hex rows are broken');
        await closeAll();
        await pg.reload();
        await until(() => pg.evaluate(() => lastWindows.length > 1));
        await inWindow(agent);
        await tapFile('wide.txt');
        ok(await until(async () => /end/.test(await text(PRE))), 'not open');
        ok(!(await pressed(WRAP)) && await wide(PRE) > 500, 'forgotten');
        await pg.tap('#fb-codeview-hex');
        await pg.evaluate(() => fbSetWrap(true));
        ok(await wide(PRE) > 0, 'Hex rows wrap');
      } finally { pg.off('request', note); await closeAll(); }
    });

    await check('wrapping keeps the line at the top, also sideways, in a very long line and when the phone is turned', async () => {
      const lines = Array.from({ length: 400 }, (_, i) => (i % 7 === 3 ? '' : words(i % 5 ? 3 + (i * 13) % 60 : 4, `l${i + 1}_`)));
      write('place.txt', lines.join('\n'));
      const size = pg.viewportSize();
      const to = (y, x = 0) => pg.evaluate(([q, a, b]) => { const p = document.querySelector(q); p.scrollTop = a; p.scrollLeft = b; return p.scrollTop; }, [PRE, y, x]);
      try {
        await tapFile('place.txt');
        await setWrap(false);
        for (const [y, x] of [[2000, 0], [2008, 0], [4100, 900]]) {
          await to(y, x);
          const was = await atTop();
          await pg.tap(WRAP);
          const now = await atTop();
          eq([now.line, now.x], [was.line, 12], `the line at the top, wrapped at ${y},${x}`);
          ok(Math.abs(now.y - was.y) <= 1, `moved from ${was.y} to ${now.y}`);
          ok(await wide(PRE) <= 0);
          await pg.tap(WRAP);
          eq((await atTop()).line, was.line, 'and back');
        }
        // From within a wrapped line: its start is shown.
        await setWrap(true);
        await to(6000);
        const mid = await atTop();
        await pg.tap('#fb-codeview-ask');
        await pg.waitForSelector('.ask-context');
        ok(new RegExp(`^lines ${mid.line}–\\d+ of 400`).test(await text('.ask-context')), `${mid.line}: ${await text('.ask-context')}`);
        await pg.keyboard.press('Escape');
        await until(async () => !(await pg.isVisible('.ask-card')));
        await pg.setViewportSize({ width: size.height, height: size.width });
        ok(await until(async () => (await atTop()).line === mid.line, 3000), `turned: line ${(await atTop()).line}, not ${mid.line}`);
        await pg.setViewportSize(size);
        ok(await until(async () => (await atTop()).line === mid.line, 3000), `turned back: line ${(await atTop()).line}, not ${mid.line}`);
        await pg.tap(WRAP);
        eq((await atTop()).line, mid.line, 'unwrapped');
        await closeAll();
        // Opened again, it is at its start, also after a turn.
        await tapFile('place.txt');
        await setWrap(true);
        await pg.setViewportSize({ width: size.height, height: size.width });
        await sleep(200);
        eq((await atTop()).line, 1, 'opened again and turned');
        await pg.setViewportSize(size);
        await closeAll();
        // A link to a line, further down than its number says.
        await pg.evaluate(() => { fbSetWrap(true); return openCodeView('place.txt', 'place.txt', { line: 301 }); });
        const mark = () => pg.evaluate(() => { const m = document.querySelector('mark.fb-hl'), r = m && m.getBoundingClientRect(), p = document.querySelector('#fb-codeview-pre').getBoundingClientRect(); return m && r.top > p.top && r.top < p.bottom && m.textContent.split('_')[0]; });
        ok(await until(async () => await mark() === 'l301'), 'the line of the link is not on the screen');
        await pg.tap(WRAP);
        eq(await pg.evaluate(() => document.querySelector('mark.fb-hl').textContent.split('_')[0]), 'l301');
        await closeAll();
        // One line of many screens: the place in it.
        write('one.txt', Array.from({ length: 20000 }, (_, i) => `w${i}`).join(' '));
        await tapFile('one.txt');
        await setWrap(true);
        const word = () => pg.evaluate((q) => { const p = document.querySelector(q), r = p.getBoundingClientRect(), c = document.caretRangeFromPoint(r.left + 14, r.top + 14), t = p.textContent, before = document.createRange(); before.setStart(p, 0); before.setEnd(c.startContainer, c.startOffset); return +/w(\d+)/.exec(t.slice(before.toString().length - 1))[1]; }, PRE);
        await to(20000);
        const w = await word();
        ok(w > 1000, `not far in: ${w}`);
        await pg.tap(WRAP);
        ok(Math.abs(await word() - w) < 12, `unwrapped: word ${await word()}, not ${w}`);
        await pg.tap(WRAP);
        ok(Math.abs(await word() - w) < 12, `wrapped again: word ${await word()}, not ${w}`);
      } finally { await pg.setViewportSize(size); await pg.evaluate(() => fbSetWrap(true)); await closeAll(); }
    });

    await check('the text of a report wraps with the same switch, and stays in place while it scrolls', async () => {
      // More long lines than the tool wrote, some with letters that are not all
      // one cell wide, so that the first guess at their rows is wrong.
      const log = String(read('vivado.log')).split(/\r?\n/), more = Array.from({ length: 900 }, (_, i) => `INFO: [Synth 8-${i}] ${i % 3 ? words(4 + (i * 7) % 40, `n${i}/`) : '\u6f22\u5b57'.repeat(5 + i % 40)}`);
      write('wide.log', [...log.slice(0, 40), ...more, ...log.slice(40)].join('\n'));
      const rows = () => pg.evaluate(() => {
        const r = document.querySelector('.rep').getBoundingClientRect(), pre = document.querySelector('.rep-lines'), range = document.createRange(), out = {};
        const walk = document.createTreeWalker(pre, NodeFilter.SHOW_TEXT);
        for (let n = walk.nextNode(); n; n = walk.nextNode()) for (const m of n.data.matchAll(/\[Synth 8-(\d+)\]/g)) { range.setStart(n, m.index); range.setEnd(n, m.index + 5); const b = range.getBoundingClientRect(); if (b.bottom > r.top && b.top < r.bottom) out[m[1]] = Math.round(b.top - r.top); }
        return out;
      });
      const by = (d) => pg.evaluate((n) => { document.querySelector('.rep').scrollTop += n; return new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(r)))); }, d);
      const sw = '#fb-viewer-tools .rep-wrap';
      try {
        await tapFile('wide.log');
        ok(await until(() => pg.$('.rep-lines')), 'no report');
        ok(!(await pg.isVisible(sw)), 'offered for the summary');
        await tool('Full text').tap();
        ok(await until(() => pg.isVisible(sw)), 'not offered for the text');
        ok(await pressed(sw), 'not the same setting');
        ok(await wide('.rep-scroll') <= 0, 'scrolls sideways');
        // From far down upwards: lines that were only guessed at come in above.
        await by(15000);
        let was = await rows(), steps = 0;
        ok(Object.keys(was).length > 2, 'no lines on the screen');
        for (let i = 0; i < 40; i++) {
          await by(-150);
          const now = await rows();
          for (const k of Object.keys(now)) if (was[k] !== undefined) { ok(Math.abs(now[k] - was[k] - 150) <= 1, `line ${k} went from ${was[k]} to ${now[k]}`); steps++; }
          was = now;
        }
        ok(steps > 100, `only ${steps} lines compared`);
        const first = async () => +Object.entries(await rows()).sort((a, b) => a[1] - b[1])[0][0];
        const top = await first();
        await pg.tap(sw);
        ok(!(await pressed(sw)) && await until(async () => await wide('.rep-scroll') > 100), 'not switched off');
        await sleep(100);
        ok(Math.abs(await first() - top) <= 1, `line ${await first()} at the top, not ${top}`);
        await pg.tap(sw);
        await sleep(100);
        ok(Math.abs(await first() - top) <= 1, `wrapped again: line ${await first()} at the top, not ${top}`);
        // A report's tables keep their columns until somebody has chosen.
        await closeAll();
        await pg.evaluate(() => { fbWrap = true; fbWrapChosen = false; });
        await tapFile('vivado-drc.rpt');
        ok(await until(() => pg.$('.rep-lines')), 'no report');
        await tool('Full text').tap();
        ok(await until(() => pg.isVisible(sw)) && !(await pressed(sw)), 'a table is wrapped unasked');
        await pg.tap(sw);
        ok(await pressed(sw) && await wide('.rep-scroll') <= 0, 'not wrapped when asked');
        await closeAll();
        await tapFile('wide.log');
        await until(() => pg.$('.rep-lines'));
        await tool('Full text').tap();
        await until(() => pg.isVisible(sw));
        await by(15000);
        // Back at the start nothing is missing and nothing is left over.
        for (let i = 0; i < 400 && !(await rows())[0]; i++) await by(-300);
        ok(await rows().then((r) => r[0] !== undefined), 'the first lines are gone');
        await by(-3000);
        await tool('Full text').tap();
        await sleep(100);
        eq(await pg.evaluate(() => Math.round(document.querySelector('.rep-lines').getBoundingClientRect().top - document.querySelector('.rep-scroll').getBoundingClientRect().top)), 10, 'the text does not start under its heading');
      } finally { await pg.evaluate(() => fbSetWrap(true)); await closeAll(); }
    });

    await check('the Wrap button fits on every phone, and the diff has the same one', async () => {
      const size = pg.viewportSize(), name = `${'a-long-name-of-a-test-bench-'.repeat(3)}v2.html`;
      write(name, page('x'));
      write('place.txt', words(400, 'l'));
      try {
        await tapFile(name);
        await until(() => pg.isVisible(WRAP));
        for (const [w, h] of [[320, 568], [360, 640], [375, 667], [390, 844], [430, 932], [568, 320], [844, 390]]) {
          await pg.setViewportSize({ width: w, height: h });
          const bad = await pg.evaluate((W) => {
            const all = [...document.querySelectorAll('#fb-codeview .fb-overlay-bar button')].filter((b) => b.offsetParent), out = [];
            const box = all.map((b) => b.getBoundingClientRect());
            box.forEach((r, i) => {
              if (r.left < 0 || r.right > W || (all[i].id === 'fb-codeview-wrap' && (r.width < 43.5 || r.height < 43.5))) out.push(`${all[i].textContent}: ${r.left}-${r.right}, ${r.width}x${r.height}`);
              box.forEach((q, j) => { if (j > i && r.left < q.right - 1 && q.left < r.right - 1 && r.top < q.bottom - 1 && q.top < r.bottom - 1) out.push(`${all[i].textContent} over ${all[j].textContent}`); });
            });
            return out;
          }, w);
          eq(bad, [], `at ${w}x${h}`);
        }
        await pg.setViewportSize(size);
        await closeAll();
        // Without the Preview of a page all of it takes two lines, also at 320 px.
        await tapFile('place.txt');
        await until(() => pg.isVisible(WRAP));
        await pg.setViewportSize({ width: 320, height: 568 });
        eq(await pg.evaluate(() => document.getElementById('fb-codeview-wrap').getBoundingClientRect().top - document.getElementById('fb-codeview-copy').getBoundingClientRect().top), 0, 'a line of its own');
        await pg.setViewportSize(size);
        await closeAll();
        await pg.evaluate((long) => {
          openDiffView({ path: 'none.txt', status: 'modified' });
          fbDiffGen++; // the answer is this one
          renderDiff({ hunks: [{ file: 'none.txt', header: '@@ -1 +1 @@', lines: Array.from({ length: 200 }, (_, i) => ({ t: i % 2 ? 'add' : 'ctx', newNo: i + 1, text: `${i + 1} ${i % 3 ? '' : long}` })) }] }, { path: 'none.txt', status: 'modified' });
        }, words(40, 'd'));
        const D = '#fb-diffview-wrap', B = '#fb-diffview-body';
        const row = () => pg.evaluate((q) => { const b = document.querySelector(q), t = b.getBoundingClientRect().top + b.querySelector('.fb-diff-hunk').offsetHeight; const e = [...b.querySelectorAll('.fb-diff-line')].find((x) => x.getBoundingClientRect().bottom > t + 1); return [e.querySelector('.fb-diff-no').textContent, Math.round(e.getBoundingClientRect().top - t)]; }, B);
        ok(await pressed(D) && await wide(B) <= 0, 'the diff does not wrap');
        await pg.evaluate((q) => { document.querySelector(q).scrollTop = 5003; }, B);
        const was = await row();
        await pg.tap(D);
        ok(!(await pressed(D)) && await wide(B) > 100, 'the diff still wraps');
        const now = await row();
        eq(now[0], was[0], 'the row at the top');
        await pg.tap(D);
        eq((await row())[0], was[0], 'the row at the top, wrapped again');
        await pg.tap(D);
        await closeAll();
        await tapFile(name);
        await until(() => pg.isVisible(WRAP));
        ok(!(await pressed(WRAP)), 'the two do not go together');
      } finally { await pg.setViewportSize(size); await pg.evaluate(() => fbSetWrap(true)).catch(() => {}); await closeAll(); }
    }, { expect: /404/ });

    await check('floorplan: the slowest path from the report beside it, a cell, the schematic and back', async () => {
      await tapFile('routed.json');
      await drawn();
      await tool('Slowest paths').tap();
      ok(await until(async () => /From routed-report\.json/.test(await text('.pcb-panel'))), await text('.pcb-panel'));
      await pg.locator('.pcb-panel .net-row').first().tap();
      ok(await until(async () => /88\.0 MHz/.test(await text('.pcb-card'))), 'the path has no speed');
      await pg.locator('.pcb-card .net-row').nth(2).tap();
      ok(await until(async () => /Place\s+X\d+ Y\d+/.test(await text('.pcb-card'))), 'a step does not lead to its cell');
      const cell = await text('.pcb-card strong');
      await tool('Schematic').tap();
      ok(await until(() => pg.isVisible('.net-over, .pcb-stage canvas')), 'no schematic');
      ok(await until(() => tool('Floorplan').isVisible()), 'no way back');
      eq(await pg.evaluate(() => document.querySelectorAll('.pz-canvas:not([hidden])').length <= 1 && [...document.querySelectorAll('#fb-viewer-tools .fb-tool')].filter((b) => b.textContent === 'Fit').length), 1);
      await tool('Floorplan').tap();
      ok(await until(async () => (await pg.isVisible('.pcb-card')) && (await text('.pcb-card strong')) === cell), 'the floorplan forgot what was picked');
      await closeAll();
    });

    await check('rule check: from a rule to an error on the layout, the next one, and back to all', async () => {
      const row = (t) => pg.locator('.chip-side .chip-row-main', { hasText: t }).first();
      await tapFile('chip-drc.lyrdb');
      await drawn();
      ok(await until(async () => /157 errors in 5 rules, 3 other rules passed/.test(await text('.chip-side'))), await text('.chip-side'));
      ok(/^chip\.gds · TOP/.test(await text('#fb-viewer-status')), 'not on its layout');
      await row('M1.W.1').tap();
      ok(await until(async () => /Metal 1 narrower than 0\.35 µm/.test(await text('.lay-rule-head'))), 'the rule did not open');
      eq(await pg.locator('.chip-side [data-err]').count(), 5);
      await pg.locator('.chip-side [data-err] button').last().tap();
      ok(await until(async () => /0\.3 µm wide · at 0\.25, 1\.21/.test(await text('.lay-card:not(.lay-notes)'))), await text('.lay-card'));
      ok(/in cell INV, so in every copy/.test(await text('.lay-card')), 'the cell is not named');
      await pg.locator('.lay-acts button', { hasText: 'Next' }).tap();
      ok(await until(async () => /1 of 5/.test(await text('.lay-card'))), 'no next one');
      eq(await pg.evaluate(() => [...document.querySelectorAll('.chip-side [data-err]')].findIndex((r) => r.classList.contains('on'))), 0, 'the list does not follow');
      // The marked error is found again by a tap on its place in the picture.
      const spot = await pg.evaluate(() => { const c = document.querySelector('#fb-viewer .pz-canvas').getBoundingClientRect(), k = document.querySelector('.lay-card').getBoundingClientRect(); return [c.left + c.width / 2, c.top + (c.height - k.height) / 2]; });
      await pg.locator('.lay-card .chip-x').first().tap();
      ok(await until(async () => !(await pg.isVisible('.lay-card:not(.lay-notes)'))), 'the card stays');
      await pg.touchscreen.tap(...spot);
      ok(await until(async () => /M1\.W\.1/.test(await text('.lay-card'))), 'a tap does not find the error');
      await pg.locator('.lay-back').tap();
      ok(await until(() => row('M1.S.1').isVisible()), 'no way back');
      await closeAll();
    });
    await check('rule check: offered on the layout, in a folder of its own, and without its layout', async () => {
      await tapFile('chip.gds');
      await drawn();
      await tool('Errors').tap();
      ok(await until(async () => /157 errors in 5 rules.*From chip-drc\.lyrdb/.test(await text('.chip-side'))), await text('.chip-side'));
      await closeAll();
      await tapFile('run/drc/result.lyrdb');
      await drawn();
      ok(/^chip\.gds · TOP/.test(await text('#fb-viewer-status')), await text('#fb-viewer-status'));
      await closeAll();
      await tapFile('ll/65-klayout-drc/reports/drc.klayout.lyrdb');
      await drawn();
      ok(/^chip\.gds · TOP/.test(await text('#fb-viewer-status')), await text('#fb-viewer-status'));
      await closeAll();
      await tapFile('alone/forms.lyrdb');
      await drawn();
      ok(/other\.gds is not next to this report/.test(await text('#fb-viewer-status')), await text('#fb-viewer-status'));
      ok(!(await tool('Layers').isVisible()), 'a list of layers without a layout');
      await pg.locator('.chip-side .chip-row-main', { hasText: 'width' }).first().tap();
      await pg.locator('.chip-side [data-err] button').first().tap();
      ok(await until(async () => /5 × 5 µm/.test(await text('.lay-card'))), await text('.lay-card'));
      await closeAll();
    }, { expect: /404/ });
    await check('LibreLane run: the summary from its folder, every check leads to its file, Back returns', async () => {
      const rule = (t) => pg.locator('#fb-viewer .rep-rule', { hasText: t }), tap = async (p, seen) => { await p.tap(); ok(await until(seen), 'nothing opened'); };
      const back = async () => { await pg.goBack(); ok(await until(() => rule('Setup timing').isVisible()), 'Back does not return'); };
      await tapFile('lane/good/flow.log');
      ok(await until(() => rule('Setup timing').isVisible()), await text('#fb-viewer'));
      const all = (await text('#fb-viewer')).replace(/\s+/g, ' ');
      for (const w of ['The flow completed LibreLane With findings: KLayout design rules', 'Setup slack, worst 4.1003', 'Die 96.6 × 107.32µm', 'Core in use 63%', 'Power 1.48mW', 'max_ss_100C_1v60', 'Open the layout', 'Show all 9 steps']) ok(all.includes(w), `${w} is missing: ${all.slice(0, 900)}`);
      ok(/KLayout design rules 3/.test((await text('#fb-viewer .rep-check')).replace(/\s+/g, ' ')), 'the check with findings is not first');
      eq(await pg.evaluate(() => { const i = document.querySelector('.rep-chip img'); return [i.naturalWidth, i.getBoundingClientRect().width > 100]; }), [250, true]);
      await keepShot('run-good');
      await tap(rule('Setup timing'), async () => /summary\.rpt/.test(await text('#fb-viewer-name')));
      await back();
      await tap(rule('KLayout').first(), async () => /drc\.klayout\.lyrdb/.test(await text('#fb-viewer-name')));
      await drawn();
      await back();
      await tap(pg.locator('.rep-chip'), async () => /chip\.gds/.test(await text('#fb-viewer-name')));
      await drawn();
      await back();
      // All its steps stay open when the log goes on.
      await pg.locator('.rep-more', { hasText: 'Show all 9 steps' }).tap();
      // Some steps down, and numbers come above it: it stays where it was.
      await rule('KLayout.DRC').scrollIntoViewIfNeeded();
      await pg.evaluate(() => { const r = document.querySelector('.rep'), q = [...document.querySelectorAll('.rep-check')].find((x) => /KLayout\.DRC/.test(x.textContent)); r.scrollTop += q.getBoundingClientRect().top - r.getBoundingClientRect().top - 6; });
      const placeOf = (t) => pg.evaluate((w) => Math.round([...document.querySelectorAll('.rep-check')].find((x) => x.textContent.includes(w)).getBoundingClientRect().top), t);
      const was = await placeOf('KLayout.DRC');
      // A step without a log: its files, in the page.
      await rule('Checker.KLayoutDRC').tap();
      ok(await until(async () => /config\.json/.test(await text('#fb-viewer .rep-files'))), 'its files are not listed');
      await rule('Checker.KLayoutDRC').tap();
      ok(await until(async () => !(await pg.locator('#fb-viewer .rep-files').count())), 'they stay');
      write('lane/good/77-odb-more/state_out.json', JSON.stringify({ metrics: { klayout__drc_error__count: 3 } }));
      const steps = () => pg.evaluate(() => [...document.querySelectorAll('#fb-viewer .rep-no')].map((x) => x.textContent).join());
      eq(await steps(), '1,21,44,55,57,65,67,70,76');
      write('lane/good/flow.log', String(read('lane/good/flow.log')).replace(/Saving views[^]*/, "Running 'Odb.More' at 'runs/good/77-odb-more'…\n"));
      await updated('flow.log');
      ok(await until(async () => (await steps()).endsWith('76,77')), await steps());
      ok(/At Odb\.More.*so far, at step 77/s.test(await text('#fb-viewer')), await text('#fb-viewer'));
      // Further down than the picture, and Back is there again.
      const top = () => pg.evaluate(() => Math.round(document.querySelector('.rep').scrollTop));
      write('lane/good/final/metrics.json', String(read('lane/good/final/metrics.json')).replace('"design__max_slew_violation__count": 0', '"design__max_slew_violation__count": 7, "design__max_slew_violation__count__corner:nom_tt_025C_1v80": 2, "design__max_slew_violation__count__corner:max_ss_100C_1v60": 7'));
      write('lane/good/flow.log', `${read('lane/good/flow.log')}Saving views to '/work/good/runs/good/final'\u2026\nFlow complete.\n`);
      ok(await until(() => pg.locator('.rep-chip').isVisible(), 12000), 'the end of the run is not shown');
      ok(await until(async () => Math.abs(await placeOf('KLayout.DRC') - was) < 3), `what was read moved: ${was} to ${await placeOf('KLayout.DRC')}`);
      // An open list of files stays open.
      await rule('Checker.KLayoutDRC').tap();
      ok(await until(async () => (await pg.locator('#fb-viewer .rep-files').count()) === 1), 'its files are not listed');
      await rule('OpenROAD.STAPostPNR').scrollIntoViewIfNeeded();
      const y = await top();
      ok(y > 600, `only ${y} down`);
      await tap(rule('OpenROAD.STAPostPNR'), async () => /sta\.log/.test(await text('#fb-viewer-name')));
      await back();
      ok(await until(async () => Math.abs(await top() - y) < 3), `at ${await top()}, was at ${y}`);
      eq(await pg.locator('#fb-viewer .rep-files').count(), 1, 'the list of files');
      await pg.evaluate(() => import('/viewers/highlight.js').then(() => 0)); // here already: its colours come before the first frame
      await tap(rule('Max slew'), async () => /checks\.rpt/.test(await text('#fb-codeview-name')));
      ok(await until(() => pg.evaluate(() => { const p = document.querySelector('#fb-codeview-pre'); return (p.scrollTop || p.parentElement.scrollTop) > 800; })), 'not at the list');
      await keepShot('slew');
      await closeAll();
    });
    await check('LibreLane run that stopped: the step, its log, what was known by then; the file list offers it', async () => {
      await tapFile('lane/tinydie');
      await pg.locator('.run-row button', { hasText: 'Run summary' }).tap();
      ok(await until(async () => /did not get past OpenROAD\.GlobalPlacement/.test(await text('#fb-viewer'))), await text('#fb-viewer'));
      const all = (await text('#fb-viewer')).replace(/\s+/g, ' ');
      for (const w of ['so far, at step 28', 'Max slew 130', 'Core in use 709.9%', 'Not checked: ']) ok(all.includes(w), `${w} is missing: ${all.slice(0, 900)}`);
      await keepShot('run-stopped');
      await pg.locator('#fb-viewer button', { hasText: 'Open its log' }).tap();
      ok(await until(async () => /openroad-globalplacement\.log/.test(await text('#fb-viewer-name'))), 'its log did not open');
      await closeAll();
    });
    await check('.floorplan: the paths Vivado gave, and a cell by its place', async () => {
      await tapFile('vivado.floorplan');
      await drawn();
      await tool('Slowest paths').tap();
      eq((await text('.pcb-panel')).replace(/\s+/g, ' ').trim(), 'Slowest paths \u00d7 \u22123.701 ns slack acc_reg/CLK \u2192 hit_reg/D 6.11 of 2.50 ns');
      await tool('Find').tap();
      await pg.fill('.net-find input', 'RAMB18_X0Y2');
      ok(await until(async () => /^mem_reg/.test(await text('.pcb-panel .net-row'))), 'not found by its place');
      await closeAll();
    });

    await check('.floorplan: the paths Quartus gave, with the delay of each step', async () => {
      await tapFile('quartus.floorplan');
      await drawn();
      await tool('Slowest paths').tap();
      ok(await until(async () => /1\.439 ns slack/.test(await text('.pcb-panel .net-row'))), 'the slowest path is not first');
      ok(/For Slow 1200mV 85C Model, the slowest/.test(await text('.pcb-panel')), 'not said for which conditions');
      await pg.locator('.pcb-panel .net-row').first().tap();
      ok(await until(async () => /5\.154 ns/.test(await text('.pcb-card')) && /mac_out2/.test(await text('.pcb-card .net-card-list'))), 'the steps are missing');
      await sleep(400);
      await tool('Find').tap();
      await pg.fill('.net-find input', 'CLKCTRL_G0');
      ok(await until(async () => /^clk~inputclkctrl/.test(await text('.pcb-panel .net-row'))), 'not found by its place');
      await closeAll();
    });

    await check('.json: a netlist is drawn also above the text limit, Source stays text; other .json is text', async () => {
      const big = JSON.parse(read('synth.json'));
      big.padding = 'x'.repeat(1.5e6);
      write('big.json', JSON.stringify(big));
      await tapFile('big.json');
      ok(await until(() => pg.isVisible('#fb-viewer')), 'the netlist viewer did not open');
      ok((await drawn()).ink > 0.003);
      await closeAll();
      await tapFile('synth.json');
      await drawn();
      await pg.tap('#fb-viewer-source');
      ok(await until(async () => /"modules"/.test(await text('#fb-codeview-pre'))), 'Source is not the text');
      await sleep(400);
      ok(!(await pg.isVisible('#fb-viewer')), 'Source went back to the viewer');
      await closeAll();
      await tapFile('settings.json');
      ok(await until(async () => /gripper/.test(await text('#fb-codeview-pre'))));
      await closeAll();
    }, { expect: /413/ });

    await check('a tool\u2019s log: the first error, its file at the line, the messages, the text; another log is text', async () => {
      write('hw/build/run.log', read('vivado-failed.log'));
      write('hw/src/sample_top.v', Array.from({ length: 90 }, (_, i) => `// line ${i + 1}`).join('\n'));
      write('hw/server.log', '12:00:01 ERROR: no database\n');
      const line = (n) => pg.evaluate(() => (document.querySelector('#fb-codeview-pre .fb-hl') || {}).textContent || '').then((t) => t.includes(`line ${n}`));
      await tapFile('hw/build/run.log');
      ok(await until(async () => /synth_design failed/.test(await text('.rep-verdict'))), 'no verdict');
      ok(/fifo_sync/.test(await text('.rep-first')), await text('.rep-first'));
      ok(/^Synth 8-439/.test(await text('.rep-check')), 'errors are not first');
      // The path is of another machine: found by its end.
      await pg.locator('.rep-first button', { hasText: 'Open sample_top.v:77' }).tap();
      ok(await until(() => line(77)), 'the source is not at line 77');
      await pg.goBack();
      ok(await until(async () => !(await pg.isVisible('#fb-codeview')) && await pg.isVisible('.rep-verdict')), 'Back did not return to the log');
      await pg.locator('.rep-first button', { hasText: 'Show in the text' }).tap();
      ok(await until(async () => /fifo_sync/.test(await text('.rep-lines .hit'))), 'not shown in the text');
      // The tool runs again: the log starts anew.
      write('hw/build/run.log', String(read('vivado.log')).split('\n').slice(0, 60).join('\n'));
      ok(await until(async () => /no end yet/.test(await text('.rep-verdict')), 15000), 'the new run is not shown');
      write('hw/build/run.log', read('vivado.log') + '\n'.repeat(1.2e6));
      ok(await until(async () => /Setup is violated/.test(await text('.rep-verdict')), 15000), 'not past the text limit');
      await pg.tap('#fb-viewer-close');
      // Named from where the tool was started, two folders above; another part
      // of the project has one of that name too.
      write('hls/bad/p/s/s.log', '****** Vitis HLS - High-Level Synthesis from C, C++ and OpenCL v2025.1 (64-bit)\nERROR: [HLS 207-3777] use of undeclared identifier \'q\' (f.cpp:6:13)\n');
      for (const w of ['bad', 'good']) write(`hls/${w}/f.cpp`, Array.from({ length: 9 }, (_, i) => `// ${w} line ${i + 1}`).join('\n'));
      await tapFile('hls/bad/p/s/s.log');
      await pg.locator('.rep-first button', { hasText: 'Open f.cpp:6' }).tap();
      ok(await until(() => pg.evaluate(() => /bad line 6/.test((document.querySelector('#fb-codeview-pre .fb-hl') || {}).textContent))), 'not the f.cpp above the log');
      await closeAll();
      await tapFile('hw/server.log');
      ok(await until(async () => /no database/.test(await text('#fb-codeview-pre'))), 'another log is not text');
      ok(!(await pg.isVisible('#fb-viewer')));
      await closeAll();
    }, { expect: /404/ });

    await check('a page and a picture follow their files', async () => {
      await tapFile('page.html');
      await pg.tap('#fb-codeview-preview');
      const h = () => { const f = pg.frames().find((x) => /\/preview\//.test(x.url())); return f ? f.evaluate(() => document.getElementById('h').textContent) : ''; };
      ok(await until(async () => (await h()) === 'First'), 'no preview');
      const steps = await pg.evaluate(() => history.length);
      write('page.html', page('Second'));
      ok(await until(async () => (await h()) === 'Second', 12000), 'the page did not follow');
      eq(await pg.evaluate(() => history.length), steps, 'reloading added steps to the history');
      await pg.goBack();
      ok(await until(async () => !(await pg.isVisible('#fb-htmlview')) && await pg.isVisible('#files-list')), 'Back does not lead to the files');
      await closeAll();
      // Again, right away: the frame's own steps must not end up between ours.
      await tapFile('page.html');
      await pg.tap('#fb-codeview-preview');
      ok(await until(async () => (await h()) === 'Second'), 'no second preview');
      await pg.goBack();
      ok(await until(async () => !(await pg.isVisible('#fb-htmlview')) && await pg.isVisible('#files-list')), 'Back does not lead to the files, the second time');
      await closeAll();
      write('render.png', png(320, 200, [200, 60, 60]));
      await tapFile('render.png');
      await sleep(400);
      await pg.evaluate(() => { fbZoomAt(180, 330, 3); fbZoomClamp(); fbZoomApply(); });
      const [red, tf] = [await shotOf('.fb-lightbox-body'), await pg.evaluate(() => document.getElementById('fb-lightbox-img').style.transform)];
      write('render.png', png(320, 200, [60, 90, 220]));
      await updated('render.png');
      ok(diff(red, await shotOf('.fb-lightbox-body')) > 10, 'still the old picture');
      eq(await pg.evaluate(() => document.getElementById('fb-lightbox-img').style.transform), tf, 'the zoom');
      await closeAll();
    });

    // ---- around the viewers --------------------------------------------------------

    await check('a link in a document opens its file, Back returns to the place in it; nothing outside opens', async () => {
      write('docs/guide.md', `# Guide\n\n${'Text.\n\n'.repeat(40)}[the part](../box.stl) and [code](../long.py), [away](../../../etc/passwd)\n\n${'More.\n\n'.repeat(40)}`);
      await tapFile('docs/guide.md');
      await drawn();
      const link = (t) => pg.locator(`${BODY} a`, { hasText: t });
      await link('the part').scrollIntoViewIfNeeded();
      const at = await drawn();
      await link('the part').tap();
      ok(await until(async () => (await text('#fb-viewer-name')) === 'box.stl'), 'the part did not open');
      await drawn();
      await pg.goBack();
      ok(await until(async () => (await text('#fb-viewer-name')) === 'guide.md'), 'Back did not return');
      ok(diff(at, await drawn()) < 0.35, 'not at the same place');
      await link('code').tap();
      ok(await until(() => pg.isVisible('#fb-codeview')), 'the code did not open');
      await pg.goBack();
      ok(await until(async () => !(await pg.isVisible('#fb-codeview')) && await pg.isVisible('#fb-viewer')), 'Back left the document');
      await link('away').tap();
      ok(await until(() => pg.evaluate(() => [...document.querySelectorAll('.toast')].some((t) => /Can't open passwd/.test(t.textContent)))), 'no word about the link outside');
      await closeAll();
    }, { expect: /status of 40[034]/ });

    await check('a table of many columns keeps its words whole and scrolls under its first column', async () => {
      write('wide.md', `# Wide\n\n| Board | ${Array.from({ length: 7 }, (_, i) => `Heading ${i}`).join(' | ')} |\n${'|---'.repeat(8)}|\n| \`router_1054\` | ${'`stopped` | '.repeat(6)}a note of several words that has to wrap onto more lines |\n`);
      await tapFile('wide.md');
      await drawn();
      const r = await pg.evaluate(async () => {
        const box = document.querySelector('.md-page .pr-table'), first = box.querySelector('td');
        const cut = [...box.querySelectorAll('code')].filter((c) => c.getClientRects().length > 1).length;
        box.scrollLeft = 120;
        await new Promise((f) => requestAnimationFrame(() => requestAnimationFrame(f)));
        const page = document.querySelector('.md-scroll');
        return { cut, more: box.scrollWidth - box.clientWidth, left: box.scrollLeft, held: Math.round(first.getBoundingClientRect().left - box.getBoundingClientRect().left), page: page.scrollWidth - page.clientWidth };
      });
      ok(r.cut === 0 && r.more > 100 && r.left === 120 && Math.abs(r.held) <= 1 && r.page <= 0, JSON.stringify(r));
      await closeAll();
    });

    await check('a wide table: Find, the picture for Ask and a new version of the file go with its scrolling', async () => {
      const wide = (end) => `# Wide\n\n| Name | ${Array.from({ length: 7 }, (_, i) => `Heading ${i}`).join(' | ')} |\n${'|---'.repeat(8)}|\n${Array.from({ length: 5 }, (_, i) => `| \`router_105${i}_final\` | ${Array.from({ length: 7 }, (_, k) => `cell${k}`).join(' | ')} |\n`).join('')}\n${end}\n`;
      write('wide.md', wide('First'));
      await tapFile('wide.md');
      await drawn();
      const r = await pg.evaluate(async () => {
        const { domFind, domSnapshot } = await import('/viewers/dom-tools.js');
        const scroll = document.querySelector('.md-scroll'), page = document.querySelector('.md-page'), box = page.querySelector('.pr-table');
        const frame = () => new Promise((f) => requestAnimationFrame(() => requestAnimationFrame(f)));
        // Every match, forwards and back, is in sight and not under the held column.
        const find = domFind(page, scroll), n = find.run('cell'), hidden = [];
        const words = [...box.querySelectorAll('td')].filter((c) => /^cell/.test(c.textContent));
        for (const i of [...Array(n).keys(), ...[...Array(n).keys()].reverse()]) {
          find.show(i);
          const q = document.createRange(); q.setStart(words[i].firstChild, 0); q.setEnd(words[i].firstChild, 4);
          const b = q.getBoundingClientRect();
          if (document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2) !== words[i]) hidden.push(i);
        }
        find.clear();
        // The picture has the lines of the table, and the held column where it is on screen.
        box.scrollLeft = 200;
        await frame();
        const cell = box.querySelectorAll('td')[8], a = cell.getBoundingClientRect(), s = scroll.getBoundingClientRect();
        const im = await createImageBitmap(await domSnapshot(scroll, { scale: 2 }));
        const g = new OffscreenCanvas(im.width, im.height).getContext('2d');
        g.drawImage(im, 0, 0);
        const at = (x, y) => [...g.getImageData(Math.floor((x - s.left) * 2), Math.floor((y - s.top) * 2), 1, 1).data].join();
        const inside = at(a.left + 3, a.top + 4);
        // One colour along the edge, not the cell's own. Text is a little higher
        // or lower in the picture with some fonts, so the line may be a pixel off.
        const line = (points) => [0, -0.5, 0.5, -1, 1, -1.5, 1.5].some((d) => { const c = new Set(points(d).map(([x, y]) => at(x, y))); return c.size === 1 && !c.has(inside); });
        const beside = line((d) => [5, a.height / 2, a.height - 5].map((y) => [a.right - 0.5 + d, a.top + y]));
        const under = line((d) => [3, a.width / 2, a.width - 5].map((x) => [a.left + x, a.bottom - 0.5 + d]));
        return { n, hidden, beside, under, left: box.scrollLeft };
      });
      ok(r.n === 35 && !r.hidden.length && r.beside && r.under && r.left === 200, JSON.stringify(r));
      write('wide.md', `| Another | table |\n|---|---|\n| above | it |\n\n${wide('Second')}`);
      ok(await until(async () => /Second/.test(await text('.md-page')), 12000), 'the file did not follow');
      eq(await pg.evaluate(() => [...document.querySelectorAll('.md-page .pr-table')].map((t) => t.scrollLeft)), [0, 200], 'sideways place');
      await closeAll();
    });

    await check('a table with keys, line breaks, pictures and uneven rows', async () => {
      const said = 'a sentence that is long enough to want several lines in here', img = `<img alt="" src="data:image/png;base64,${png(300, 200, [200, 60, 60]).toString('base64')}">`;
      write('mixed.md', `| Keys | Action | Where |\n|---|---|---|\n| <kbd>Backspace</kbd> | ${said} | ${said} |\n\n| Team | b | c |\n|---|---|---|\n| Engineering<br>Telecommunications | ${said} | ${said} |\n\n| Look | Name | Kind | Notes |\n|---|---|---|---|\n| ${img} | one | two | ${said} |\n\n<table><tr><th>a</th><th>b</th></tr><tr><td>1</td><td>${said}</td><td>/Users/me/project/build/output/logs/server.log</td></tr></table>\n\n| Look | Name | Kind | Notes |\n|---|---|---|---|\n| ${img.replace('<img', '<img width="50%"')} | one | two | ${said} |\n\n<table dir="rtl"><tr>${'<th>Heading</th>'.repeat(8)}</tr><tr>${'<td>value</td>'.repeat(8)}</tr></table>\n\n<table><tr>${'<td>something</td>'.repeat(6)}<td><table><tr>${'<th>Heading</th>'.repeat(7)}</tr><tr><td>router_x</td>${'<td>inner</td>'.repeat(6)}</tr></table></td></tr></table>\n`);
      await tapFile('mixed.md');
      await drawn();
      ok(await until(() => pg.evaluate(() => { const i = document.querySelector('.md-page img'); return i && i.naturalWidth > 0; })), 'no picture');
      const r = await pg.evaluate(async () => {
        const { domFind } = await import('/viewers/dom-tools.js');
        const t = [...document.querySelectorAll('.md-page table')], q = document.createRange();
        const lines = (n) => { q.selectNodeContents(n); return new Set([...q.getClientRects()].map((b) => Math.round(b.top))).size; };
        return { key: lines(t[0].querySelector('kbd')), word: lines(t[1].querySelector('td').lastChild), picture: t[2].querySelector('img').offsetWidth, extra: t[3].rows[1].cells[2].offsetWidth,
          percent: t[4].querySelector('img').offsetWidth, rtl: getComputedStyle(t[5].parentElement).direction, away: nested() };
        // A table in a table: Find scrolls both.
        function nested() {
          const find = domFind(document.querySelector('.md-page'), document.querySelector('.md-scroll')), n = find.run('inner');
          const all = [...t[7].querySelectorAll('td')].slice(1).filter((c, i) => { find.show(i); const b = c.getBoundingClientRect(); return !c.contains(document.elementFromPoint(b.left + 25, b.top + b.height / 2)); });
          find.clear();
          return `${all.length} of ${n}`;
        }
      });
      ok(r.key === 1 && r.word === 1 && r.picture > 80 && r.extra > 110 && r.percent > 40 && r.rtl === 'rtl' && r.away === '0 of 6', JSON.stringify(r));
      await closeAll();
    });

    await check('keys go to the viewer, not to the terminal; Escape closes it', async () => {
      await tapFile('tail.md');
      await drawn();
      ok(await pg.evaluate(() => document.getElementById('fb-viewer').contains(document.activeElement)), 'the focus is elsewhere');
      await pg.keyboard.type('typed-into-viewer');
      await pg.keyboard.press('Escape');
      ok(await until(async () => !(await pg.isVisible('#fb-viewer'))), 'Escape did not close it');
      ok(await pg.isVisible('#files-view'), 'Escape closed the files too');
      ok(!/typed-into-viewer/.test(await screen(agent)), 'the terminal got the keys');
      // The toolbar of the next file starts at its beginning.
      await closeAll();
      await tapFile('box.stl'); await drawn();
      await pg.evaluate(() => { document.getElementById('fb-viewer-tools').scrollLeft = 500; });
      await closeAll();
      await tapFile('plate.dxf'); await drawn();
      eq(await pg.evaluate(() => document.getElementById('fb-viewer-tools').scrollLeft), 0);
      await closeAll();
    });

    await check('recently changed: the file just written is on top, one tap opens it', async () => {
      write('cad/out/bracket_v2.stl', stl(2));
      write('node_modules/pkg/index.js', 'x');
      await pg.evaluate(() => openFiles());
      await pg.waitForSelector('#files-list .file-row');
      await pg.tap('#files-recent');
      ok(await until(async () => /Changed last/.test(await text('#files-list'))));
      await keepShot('recent');
      const rows = await pg.$$eval('#files-list .file-row', (r) => r.map((x) => x.innerText));
      ok(/bracket_v2\.stl/.test(rows[0]) && /cad\/out/.test(rows[0]) && /just now/.test(rows[0]), rows[0]);
      ok(!rows.some((r) => /node_modules/.test(r)));
      await pg.locator('#files-list .file-row').first().tap();
      ok((await drawn()).ink > 0.003);
      eq(await text('#fb-viewer-name'), 'bracket_v2.stl');
      await closeAll();
    });

    await check('a message over a viewer does not take the taps meant for its bar', async () => {
      await tapFile('logo.svg');
      await drawn();
      await pg.evaluate(() => showToast('Updated: the file changed', { ttl: 5000 }));
      const hit = await pg.evaluate(() => ['ask', 'source', 'close'].map((b) => { const e = document.getElementById(`fb-viewer-${b}`), r = e.getBoundingClientRect(); return e.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)); }));
      eq(hit, [true, true, true]);
      await closeAll();
    });

    await check('a slow write, seen half done, leaves the 3D view where it was', async () => {
      await tapFile('bracket.step');
      const first = await drawn();
      const box = await pg.locator(BODY).boundingBox();
      await pg.mouse.move(box.x + 150, box.y + 200);
      for (let n = 0; n < 4; n++) await pg.mouse.wheel(0, -120);
      const at = await drawn(), whole = read('bracket.step');
      ok(diff(first, at) > 0.2, 'not moved');
      write('bracket.step', whole.subarray(0, whole.length >> 1));
      ok(await until(() => pg.$(`${BODY} .error-state`), 15000), 'the half was not seen');
      write('bracket.step', whole);
      await updated('bracket.step');
      const back = await drawn();
      ok(diff(at, back) < 0.1, `the view was lost (${diff(at, back).toFixed(2)})`);
      await closeAll();
    }, { expect: /viewer cad/ });

    await check('a new version that lies elsewhere is shown, not the empty place it left', async () => {
      const far = stl().replace(/vertex (\S+)/g, (_, x) => `vertex ${+x + 5000}`);
      const dxf = (d) => `0\nSECTION\n2\nENTITIES\n${[[0, 0, 10, 0], [10, 0, 10, 10], [10, 10, 0, 0]].map((l) => `0\nLINE\n8\n0\n${l.map((n, i) => `${[10, 20, 11, 21][i]}\n${n + d}\n`).join('')}`).join('')}0\nENDSEC\n0\nEOF\n`;
      for (const [rel, before, after] of [['far.stl', stl(), far], ['far.dxf', dxf(0), dxf(9000)]]) {
        write(rel, before);
        await tapFile(rel);
        await drawn();
        const box = await pg.locator(BODY).boundingBox();
        await pg.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
        await pg.mouse.wheel(0, -240);
        const was = await drawn();
        write(rel, after);
        await updated(rel);
        const now = await drawn();
        ok(now.ink > was.ink / 4, `${rel}: an empty view (${was.ink} ${now.ink})`);
        await closeAll();
        await sleep(300); // a look at the file may be on its way
        fs.unlinkSync(path.join(PROJ, rel));
      }
    });

    await check('a file deleted while open: the view stays and says so', async () => {
      write('gone.svg', read('logo.svg'));
      await tapFile('gone.svg');
      await drawn();
      await sleep(2300); // seen there once
      fs.unlinkSync(path.join(PROJ, 'gone.svg'));
      ok(await until(() => pg.evaluate(() => [...document.querySelectorAll('.toast')].some((t) => /no longer there/.test(t.textContent))), 12000), 'nothing was said');
      ok((await drawn()).ink > 0.002);
      await closeAll();
    }, { expect: /404/ });

    await check('bars on a phone: Close stays on the first line, and only buttons that do something', async () => {
      await tapFile('page.html');
      await until(() => pg.isVisible('#fb-codeview-preview'));
      const top = (q) => pg.evaluate((x) => { const r = document.querySelector(x).getBoundingClientRect(); return Math.round(r.top + r.height / 2); }, q);
      ok(Math.abs(await top('#fb-codeview-name') - await top('#fb-codeview [aria-label="Close"]')) < 12, 'Close wrapped');
      await closeAll();
      await tapFile('tone.wav');
      await until(() => pg.$(`${BODY} audio`));
      ok(!(await pg.isVisible('#fb-viewer-source')), 'Source is offered for a sound');
      await closeAll();
    });

    await check('headers: on every phone, with long names and large text, each control is on the screen and can be tapped', async () => {
      const LONG = 'a-very-long-name-that-an-agent-gave-to-its-folder-for-the-second-revision';
      const home = path.join(DIR, 'heads');
      const deep = [LONG, 'b', `${LONG}-2`, 'exports'];
      const put = (rel, data) => { const f = path.join(home, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, data); };
      const files = { txt: 'words\n', html: page('x'), csv: 'a,b\n1,2\n3,4\n', png: png(40, 30, [90, 160, 90]) };
      for (const [e, data] of Object.entries(files)) for (const n of ['x', `${deep.join('/')}/${LONG}-${LONG}`]) put(`${n}.${e}`, data);
      const git = (...a) => { const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: home, env, encoding: 'utf8' }); if (r.status) throw new Error(r.stderr); };
      git('init', '-q'); git('add', 'x.txt'); git('commit', '-qm', 'x');
      git('worktree', 'add', '-qb', `feature/${LONG}`, path.join(DIR, `heads-${LONG}`));
      for (let n = 0; n < 120; n++) put(`new-${n}.txt`, `${n}\n`); // a count of three digits on the changes button
      const n = (await (await post(`/api/session/${S}`, { tool: 'shell', cwd: home })).json()).index;
      await fetch(`${base}/api/window/${S}/${n}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: 'The second revision of the gripper housing' }) });
      const ctx = await browser.newContext({ ...devices['iPhone 13'], defaultBrowserType: undefined, serviceWorkers: 'block' });
      try {
        const p = await ctx.newPage(), cdp = await ctx.newCDPSession(p);
        p.setDefaultTimeout(8000);
        // As a home-screen app: nothing emulates that media feature.
        await p.route('**/style.css*', async (r) => { const x = await r.fetch(); await r.fulfill({ response: x, body: (await x.text()).replaceAll('(display-mode: standalone)', 'all') }); });
        // One more terminal, which has a question.
        const asks = { session: S, index: 98, name: 'x', title: 'A long name for the terminal that asks', status: 'asking', kind: 'agent', agent: 'claude', since: 1, path: home, ask: { question: 'Go on?', options: [{ n: 1, label: 'Yes' }, { n: 2, label: 'No' }] } };
        await p.route('**/api/windows*', async (r) => { const x = await r.fetch(); await r.fulfill({ response: x, json: [...await x.json(), asks] }); });
        await p.goto(base);
        await until(() => p.evaluate((i) => lastWindows.some((w) => w.index === i) && lastWindows.some((w) => w.index === 98), n));
        const run = (f, ...a) => p.evaluate(f, ...a);
        const at = (o) => run(([r, x]) => { openFiles({ root: '', rel: x }); return r; }, ['', o]);
        const listed = (name) => until(() => run((t) => [...document.querySelectorAll('#files-list .file-name')].some((e) => e.textContent.startsWith(t)), name));
        const roots = () => until(() => run(() => !document.getElementById('files-rootswitch').hidden && !document.getElementById('files-git').hidden));
        const rel = (e, long) => (long ? `${deep.join('/')}/${LONG}-${LONG}.${e}` : `x.${e}`);
        const file = async (e, kind, viewer, long, link) => {
          if (link) await run(([x, a]) => { openFileRef(x, a); }, [rel(e, long), { source: e === 'html' && link === 'source' }]);
          else { await at(long ? deep.join('/') : ''); await run((f) => { openByKind(f); }, { rel: rel(e, long), name: rel(e, long).split('/').pop(), kind, viewer }); }
        };
        // [what, open it, seen when]
        const views = [
          ['the list', () => run(() => goBack()), '#list-view.active'],
          ['a terminal', async () => { await run(([s, i]) => pickWindow(s, i), [S, n]); await until(() => run(() => document.getElementById('list-view').getBoundingClientRect().right <= 0)); }, '#session-view.active'],
          ['another terminal asks', () => run((i) => showNeed(lastWindows.find((w) => w.index === i)), 98), '#need-banner:not([hidden])'],
          ['its question', () => run((i) => { hideNeed(); openAnswerSheet(lastWindows.find((w) => w.index === i)); }, 98), '#answer-sheet.open'],
          ['the text view', () => run(() => openGrab()), '#grab-overlay'],
          ['send to', () => run(() => openGrabSend('x')), '#grab-send-modal.open'],
          ['settings', () => run(() => { openAppearanceDrawer(); document.getElementById('settings-version').hidden = false; document.getElementById('settings-version').textContent = 'v1.20.33 (abcdef0)'; }), '#appearance-drawer.open'],
          ['keys', () => run(() => openSettingsDrawer()), '#settings-drawer.open'],
          ['a new terminal', () => run((s) => { createSession(s); }, S), '#new-session-modal.open'],
          ['name and details', () => run(([s, i]) => openWindowSheet(s, i), [S, n]), '#window-sheet.open'],
          ['a question', () => run(() => { inputDialog({ title: 'What the button types into the terminal' }); }), '#input-modal.open'],
          ['sure?', () => run(() => { confirmDialog('Close it?'); }), '#confirm-modal.open'],
          ...[false, true].flatMap((long) => [
            [`a folder${long ? ' far down' : ''}`, async () => { await at(long ? deep.join('/') : ''); await listed('x' && (long ? LONG : 'x.')); await roots(); }, '#files-view.active'],
            [`recently changed${long ? ', far down' : ''}`, async () => { await at(long ? deep.join('/') : ''); await listed(long ? LONG : 'x.'); await roots(); await run(() => { toggleRecent(); }); await listed('new-'); }, '#files-view.active'],
            [`text${long ? ', long name' : ''}`, () => file('txt', 'text', '', long), '#fb-codeview'],
            [`a page's source${long ? ', long name' : ''}`, () => file('html', 'text', '', long), '#fb-codeview'],
            [`a table${long ? ', long name' : ''}`, () => file('csv', 'view', 'table', long), '#fb-viewer'],
            [`a picture${long ? ', long name' : ''}`, () => file('png', 'image', '', long), '#fb-lightbox'],
            [`path options${long ? ', long name' : ''}`, () => run(([x, y]) => openPathActions(x, y), [rel('txt', long), rel('txt', long).split('/').pop()]), '#path-actions-modal.open'],
          ]),
          // From a link: the bar also says which folder it is in.
          ...['txt', 'csv', 'png', 'html'].map((e) => [`${e} from a link`, () => file(e, '', '', true, true), { txt: '#fb-codeview', csv: '#fb-viewer', png: '#fb-lightbox', html: '#fb-htmlview' }[e]]),
          ['source from a link', () => file('html', '', '', true, 'source'), '#fb-codeview'],
          ['changes', async () => { await at(''); await roots(); await run(() => openGitView()); }, '#fb-gitview'],
          ['a change', () => run(() => { openDiffView(fbGitFiles.find((f) => /x\.html$/.test(f.path)) || fbGitFiles[0]); }), '#fb-diffview'],
          ['a change, long name', () => run((l) => { openDiffView({ path: `${l}/${l}-${l}.txt`, status: 'modified' }); }, LONG), '#fb-diffview'],
          ['ask', async () => { await file('csv', 'view', 'table', true); await until(() => run(() => !document.querySelector('#fb-viewer-body .loading-state'))); await run(() => document.getElementById('fb-viewer-ask').click()); await until(() => run(() => document.activeElement.closest('#ask-sheet') && (document.activeElement.blur(), true))); }, '#ask-sheet.open'],
        ];
        const LAND = { top: 0, bottom: 21, left: 47, right: 47 }, UP = { top: 47, bottom: 34, left: 0, right: 0 };
        const SIZES = [[320, 568, UP], [360, 740, UP], [375, 667, UP], [390, 844, UP], [430, 932, UP], [844, 390, LAND], [667, 375, LAND], [568, 320, LAND]];
        const LOOKS = [['1', 'system'], ['1.2', 'system'], ['1.4', 'system'], ['1.4', 'atkinson'], ['1.4', 'lexend'], ['1.4', 'inter']];
        const faults = new Map(), seen = new Set();
        for (const [what, open, is] of views) {
          await p.setViewportSize({ width: 390, height: 844 });
          await run(([s, i, keep]) => { if (!keep) closeOverlays((x) => x === 'session'); if (currentIndex !== i && currentSession !== null) pickWindow(s, i); }, [S, n, what === 'send to']);
          await open().catch(() => {}); // said by the next line
          if (!(await until(() => run((q) => { const e = document.querySelector(q); return !!e && !e.hidden && e.getBoundingClientRect().height > 0; }, is)))) { faults.set(`${what}: did not open`, ['']); continue; }
          // The list and the sheets slide in: not measured on their way.
          await until(() => run(() => !document.getAnimations().some((m) => m.playState === 'running' && m.effect.getComputedTiming().endTime !== Infinity)));
          if (/link/.test(what)) await until(() => run(() => !!document.querySelector('.fb-overlay-name[data-dir]')));
          for (const id of await run((q) => [...document.querySelectorAll(q)].filter((e) => e.getClientRects().length).map((e) => e.id), SURFACES)) seen.add(id);
          for (const [scale, font] of LOOKS) {
            await run(async ([v, f]) => { setTextScale(v); localStorage.setItem('hb.fontSans', f); hbApplyFonts(); if (f !== 'system') await document.fonts.load(`16px ${HB_FONTS.sans[f].replace(/, $/, '')}`); }, [scale, font]);
            for (const [width, height, inset] of SIZES) {
              await p.setViewportSize({ width, height });
              await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { ...inset, topMax: inset.top, bottomMax: inset.bottom, leftMax: inset.left, rightMax: inset.right } });
              // On its side a phone shows the viewers; the rest is under "turn your
              // phone", where the file list has to be right all the same.
              const covered = await run(() => new Promise((r) => requestAnimationFrame(() => { const c = document.querySelector('.rotate-prompt'); r(getComputedStyle(c).display !== 'none'); })));
              if (covered && !/^(a folder|recently)/.test(what)) continue;
              if (covered) await run(() => { document.querySelector('.rotate-prompt').style.display = 'none'; });
              const got = await run(headerFaults, [HEADS, inset]);
              await run(() => { document.querySelector('.rotate-prompt').style.display = ''; });
              for (const f of got) { const k = `${what}: ${f.replace(/ at .*| -?\d+ px.*|: \d+x.*|: its content.*/, '')}`; faults.set(k, [...(faults.get(k) || []), `${width}x${height} text ${scale} ${font}: ${f}`]); }
            }
          }
          if (args.shots) { await p.setViewportSize({ width: 390, height: 844 }); await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: UP }); await run(() => setTextScale('1')); await p.screenshot({ path: path.join(args.shots, `head-${what.replace(/\W+/g, '-')}.png`) }); }
        }
        const missed = await run(([q, had]) => [...document.querySelectorAll(q)].map((e) => e.id).filter((id) => !had.includes(id)), [SURFACES, [...seen]]);
        const lines = [...faults].map(([k, v]) => `${k} (${v.length}x, first ${v[0]})`);
        if (args.verbose) console.log(lines.join('\n'));
        ok(!lines.length, `${lines.length} faults:\n${lines.slice(0, 4).join('\n')}`);
        eq(missed, [], 'opened by nothing here');
      } finally {
        for (const pp of ctx.pages()) await pp.unrouteAll({ behavior: 'ignoreErrors' }); // a poll may be on its way
        await ctx.close();
        await fetch(`${base}/api/session/${S}/${n}`, { method: 'DELETE' });
      }
    });

    // ---- files that can't be opened -------------------------------------------------

    // Every open ends in the contents, or in words and a way on. A proxy stands
    // between a page of its own and the server, and holds, stalls, cuts or slows
    // down the answers it is told to.
    const held = { on: null, how: '' }; // on: which requests; how: 'hold', 'half', 'cut', 'slow'
    const proxy = http.createServer((q, r) => {
      const hit = held.on && held.on.test(q.url) ? held.how : '';
      if (hit === 'hold') return; // read, and never answered
      const up = http.request({ host: '127.0.0.1', port, path: q.url, method: q.method, headers: { ...q.headers, host: `127.0.0.1:${port}`, ...(q.headers.origin ? { origin: base } : {}) } }, async (a) => {
        r.writeHead(a.statusCode, a.headers);
        if (!hit) { a.pipe(r); return; }
        const all = [];
        for await (const c of a) all.push(c);
        const b = Buffer.concat(all), step = Math.ceil(b.length / (hit === 'slow' ? 12 : 2));
        for (let n = 0; n < b.length; n += step) {
          if (n && hit === 'half') return;
          if (n && hit === 'cut') { r.destroy(); return; }
          r.write(b.subarray(n, n + step));
          await sleep(150);
        }
        r.end();
      });
      up.on('error', () => r.destroy());
      q.pipe(up);
    });
    // The terminal's own connection, or the page gives up on that terminal.
    proxy.on('upgrade', (q, sock, head) => {
      const up = net.connect(port, '127.0.0.1', () => {
        up.write(`GET ${q.url} HTTP/1.1\r\n${Object.entries({ ...q.headers, host: `127.0.0.1:${port}`, origin: base }).map(([k, v]) => `${k}: ${v}`).join('\r\n')}\r\n\r\n`);
        up.write(head);
        sock.pipe(up).pipe(sock);
      });
      for (const [a, b] of [[up, sock], [sock, up]]) { a.on('error', () => b.destroy()); a.on('close', () => b.destroy()); }
    });
    await new Promise((r) => proxy.listen(args.port ? port + 1 : 0, '127.0.0.1', r));
    const slowPhone = await browser.newContext({ ...devices['iPhone 13'], defaultBrowserType: undefined, serviceWorkers: 'block' });
    const sp = await slowPhone.newPage(), broke = [];
    sp.setDefaultTimeout(8000);
    sp.on('pageerror', (e) => broke.push(e.message));
    const run = (f, ...a) => sp.evaluate(f, ...a);
    let ready = false;
    const begin = async () => {
      ready = true;
      const out = path.join(DIR, 'elsewhere');
      fs.mkdirSync(out);
      for (const [e, data] of Object.entries({ txt: 'words\n', csv: 'a,b\n1,2\n', png: png(40, 30, [90, 160, 90]), html: page('x'), wav })) {
        write(`ends/ok.${e}`, data);
        fs.writeFileSync(path.join(out, `real.${e}`), data);
        if (process.platform === 'win32') continue;
        fs.symlinkSync(path.join(DIR, 'nowhere', `x.${e}`), path.join(PROJ, 'ends', `dangling.${e}`));
        spawnSync('mkfifo', [path.join(PROJ, 'ends', `pipe.${e}`)]);
        fs.mkdirSync(path.join(PROJ, 'ends', `folder.${e}`));
      }
      write('ends/.env', 'A=1\n');
      await sp.goto(`http://127.0.0.1:${proxy.address().port}`);
      await until(() => run(() => lastWindows.length > 1));
      await run(([s, i]) => pickWindow(s, i), [S, shell]);
      await until(() => run((i) => currentIndex === i, shell));
    };
    const limit = (ms) => run((n) => { if (window.UptelFetch) Object.assign(UptelFetch.LIMITS, { answer: n, stall: n }); }, ms);
    const reset = async () => { held.on = null; await limit(30000); await run(() => { closeOverlays((n) => n === 'session'); document.querySelectorAll('.toast').forEach((t) => t.remove()); }); };
    const KIND = { txt: ['text', ''], csv: ['view', 'table'], png: ['image', ''], wav: ['view', 'media'] };
    const openIt = async (rel, as) => {
      const [kind, viewer] = KIND[as || rel.split('.').pop()] || KIND.txt;
      await run((f) => { openFiles({ root: '', rel: 'ends' }); openByKind(f); }, { rel, name: rel.split('/').pop(), kind, viewer });
    };
    // What the top viewer shows: { error, ways } or { shown }, null while neither.
    const ended = () => run(() => {
      const box = ['fb-codeview', 'fb-lightbox', 'fb-viewer'].map((id) => document.getElementById(id)).find((e) => !e.hidden);
      if (!box) return null;
      const err = box.querySelector('.error-state');
      if (err) return { error: err.querySelector('span:last-child').firstChild.textContent, ways: [...err.querySelectorAll('button')].map((b) => b.textContent) };
      if (/Loading/.test(box.innerText)) return null;
      const img = box.querySelector('#fb-lightbox-img'), m = box.querySelector('audio, video');
      if (img) return img.complete && img.naturalWidth ? { shown: 'a picture' } : null;
      if (m) return m.readyState > 0 ? { shown: 'a sound' } : null;
      const body = box.querySelector('pre, .fb-viewer-body').innerText.trim();
      return body ? { shown: body } : null;
    });
    const way = (label) => sp.locator('.fb-overlay:not([hidden]) .error-state button, #files-list .error-state button').filter({ hasText: label, visible: true }).last().tap({ timeout: 3000 });
    const ends = async (name, fn) => { await check(`ends: ${name}`, async () => { if (!ready) await begin(); broke.length = 0; try { await fn(); eq(broke, [], 'page errors'); } finally { await reset(); } }); };

    await ends('missing, refused, outside, a folder, a pipe, a dead link: each says what is wrong and leaves a way on', async () => {
      const wrong = [];
      for (const [rel, want, ways] of [
        ['ends/none', /not there/, ['Try again', 'Show folder', 'Close']],
        ['../elsewhere/real', /outside the folders/, ['Close']],
        ...(process.platform === 'win32' ? [] : [
          ['ends/dangling', /outside the folders/, ['Close']],
          ['ends/pipe', /not a file with contents/, ['Show folder', 'Close']],
          ['ends/folder', /not a file with contents/, ['Show folder', 'Close']],
        ]),
      ]) {
        for (const e of Object.keys(KIND)) {
          if (e === 'wav' && /pipe|folder/.test(rel)) continue; // asked about, not read
          await openIt(`${rel}.${e}`);
          const got = await until(ended, 5000);
          if (!got || !want.test(got.error) || String(got.ways) !== String(ways)) wrong.push(`${rel}.${e}: ${JSON.stringify(got)}`);
          await reset();
        }
      }
      await openIt('ends/.env');
      const env = await until(ended, 5000);
      if (!env || !/keys or logins/.test(env.error) || String(env.ways) !== 'Close') wrong.push(`.env: ${JSON.stringify(env)}`);
      eq(wrong, []);
    });

    await ends('outside the folders, a file that exists and one that does not get the same words', async () => {
      for (const e of Object.keys(KIND)) {
        const said = [];
        for (const rel of [`../elsewhere/real.${e}`, `../elsewhere/none.${e}`, `../nowhere/none.${e}`]) { await openIt(rel); said.push(await until(ended, 5000)); await reset(); }
        ok(said[0] && said[0].error, `${e}: ${JSON.stringify(said[0])}`);
        eq(said.slice(1), [said[0], said[0]], e);
      }
    });

    await ends('the ways on: the folder, and closing', async () => {
      await openIt('ends/none.txt');
      await until(ended, 5000);
      await way('Show folder');
      ok(await until(() => run(() => document.getElementById('fb-codeview').hidden && [...document.querySelectorAll('#files-list .file-name')].some((e) => e.textContent === 'ok.txt'))), 'the folder is not shown');
      for (const [e, id] of [['csv', 'fb-viewer'], ['png', 'fb-lightbox']]) {
        await openIt(`ends/none.${e}`);
        await until(ended, 5000);
        await way('Close');
        ok(await until(() => run((x) => document.getElementById(x).hidden && document.getElementById('files-view').classList.contains('active'), id), 2000), `${e}: not closed`);
      }
      await run(() => loadFiles('ends/no-folder'));
      ok(await until(() => run(() => /not there/.test(document.querySelector('#files-list .error-state').textContent))), 'a missing folder');
      await way('Top folder');
      ok(await until(() => run(() => [...document.querySelectorAll('#files-list .file-name')].some((e) => e.textContent === 'ends'))), 'the top folder is not shown');
    });

    await ends('an empty file says that it is empty', async () => {
      write('ends/empty.txt', '');
      await openIt('ends/empty.txt');
      eq(await until(ended, 5000), { shown: 'This file is empty.' });
    });

    for (const [how, want] of [['hold', /No answer/], ['half', /No answer/], ['cut', /broke off/]]) {
      await ends(`${{ hold: 'a server that never answers', half: 'an answer that stops half way', cut: 'a connection that breaks off' }[how]}: said, and trying again opens it`, async () => {
        const wrong = [];
        for (const e of ['txt', 'csv', 'png', ...(how === 'hold' ? ['wav'] : [])]) {
          await limit(700);
          Object.assign(held, { on: /\/raw\?/, how });
          await openIt(`ends/ok.${e}`);
          const got = await until(ended, 5000);
          if (!got || !(e === 'wav' ? /Nothing of this file/ : want).test(got.error) || !got.ways.includes('Try again')) { wrong.push(`${e}: ${JSON.stringify(got)}`); await reset(); continue; }
          held.on = null;
          await way('Try again').catch(() => {}); // the watch on the file may be quicker
          const then = await until(async () => { const x = await ended(); return x && x.shown; }, 5000);
          if (!then) wrong.push(`${e}, again: ${JSON.stringify(await ended())}`);
          await reset();
        }
        eq(wrong, []);
      });
    }

    await ends('back in reach: the file appears by itself', async () => {
      await limit(700);
      Object.assign(held, { on: /\/(raw|stat)\?/, how: 'hold' });
      await openIt('ends/ok.csv');
      ok(/No answer/.test((await until(ended, 5000) || {}).error));
      held.on = null;
      ok(await until(async () => { const x = await ended(); return x && x.shown; }, 25000), 'still not shown');
    });

    await ends('a slow connection is not cut off while something comes, and says how much is here', async () => {
      write('ends/large.txt', 'a line of text\n'.repeat(60000));
      for (const rel of ['ends/large.txt', 'ends/ok.png']) {
        await limit(700); // and the whole takes 1.8 s
        Object.assign(held, { on: /\/raw\?/, how: 'slow' });
        await openIt(rel);
        if (rel.endsWith('txt')) ok(await until(() => run(() => /0\.\d of 0\.9 MB/.test(document.getElementById('fb-codeview-pre').innerText)), 4000), 'nothing said about the progress');
        const got = await until(ended, 8000);
        ok(got && got.shown, `${rel}: ${JSON.stringify(got)}`);
        await reset();
      }
    });

    await ends('a late answer does not replace the file that was opened after it', async () => {
      write('ends/second.txt', 'the second\n');
      Object.assign(held, { on: /ok\.txt/, how: 'slow' });
      await openIt('ends/ok.txt');
      await openIt('ends/second.txt');
      eq(await until(ended, 5000), { shown: 'the second' });
      await sleep(1500);
      eq(await ended(), { shown: 'the second' });
      await run(() => closeCodeView());
      ok(await run(() => document.getElementById('fb-codeview').hidden && !document.getElementById('fb-codeview-pre').textContent));
    });

    await ends('a file that is written after it was opened is shown then', async () => {
      for (const [e, data] of [['txt', 'words\n'], ['csv', 'a,b\n1,2\n'], ['png', png(40, 30, [90, 160, 90])]]) {
        await openIt(`ends/late.${e}`);
        ok(/not there/.test((await until(ended, 5000) || {}).error), `${e}: opened`);
        write(`ends/late.${e}`, data);
        ok(await until(async () => { const x = await ended(); return x && x.shown; }, 12000), `${e}: not shown`);
        await reset();
      }
    });

    await ends('a file a viewer can not read says so, with a way out', async () => {
      write('ends/bad.pdf', 'not a pdf');
      await run(() => { openFiles({ root: '', rel: 'ends' }); openByKind({ rel: 'ends/bad.pdf', name: 'bad.pdf', kind: 'view', viewer: 'pdf' }); });
      const got = await until(ended, 10000);
      ok(got && got.error && got.ways.includes('Close'), JSON.stringify(got));
    });

    await ends('folders, changes and links: an end to the waiting there too', async () => {
      const wrong = [];
      const listSays = (sel) => () => run((q) => { const e = document.querySelector(`${q} .error-state`); return e && e.textContent; }, sel);
      for (const [what, on, open, sel] of [
        ['a folder', /\/api\/files\/[^?]*\?path/, () => openFiles(), '#files-list'],
        ['recently changed', /\/recent\?/, () => { openFiles(); setTimeout(toggleRecent, 300); }, '#files-list'],
        ['changes', /\/api\/git\/status/, () => { openFiles(); openGitView(); }, '#fb-gitview-body'],
        ['a change', /\/api\/git\/diff/, () => { openFiles(); openDiffView({ path: 'ends/ok.txt', status: 'modified' }); }, '#fb-diffview-body'],
      ]) {
        await limit(700);
        Object.assign(held, { on, how: 'hold' });
        await run(open);
        const said = await until(listSays(sel), 5000);
        if (!/No answer.*Try again/.test(said || '')) wrong.push(`${what}: ${said}`);
        await reset();
      }
      for (const [what, on, p] of [['a link', /\/api\/resolve/, 'ends/ok.txt'], ['a page', /\/api\/preview/, 'ends/ok.html']]) {
        await limit(2000);
        Object.assign(held, { on, how: 'hold' });
        await run((x) => { openFileRef(x); }, p);
        const toasts = () => run(() => [...document.querySelectorAll('.toast')].map((t) => t.textContent).join('\n'));
        if (!(await until(async () => /Looking for|Opening/.test(await toasts()), 1900))) wrong.push(`${what}: nothing said meanwhile`);
        if (!(await until(async () => /Can't .*No answer/.test(await toasts()), 5000))) wrong.push(`${what}: ${await toasts()}`);
        await reset();
      }
      eq(wrong, []);
    });
    if (ENGINE === 'native' && process.platform === 'linux') {
      await ends('what runs the terminals is stuck: the server says so instead of waiting with it', async () => {
        const daemon = fs.readdirSync('/proc').filter((d) => /^\d+$/.test(d)).find((d) => { try { const c = fs.readFileSync(`/proc/${d}/cmdline`, 'utf8'); return c.includes('upteld.js') && c.includes(`--ns=${NS}\0`); } catch (_) { return false; } });
        ok(daemon, 'no daemon found');
        process.kill(+daemon, 'SIGSTOP');
        try {
          await sleep(1500); // what the server knew a moment ago still counts
          await openIt('ends/ok.txt');
          eq(await until(ended, 20000), { error: 'The terminals do not answer', ways: ['Try again', 'Close'] });
        } finally { process.kill(+daemon, 'SIGCONT'); }
        ok(await until(async () => { const x = await ended(); return x && x.shown; }, 25000), 'not shown afterwards');
      });
    }
    await slowPhone.close();
    proxy.closeAllConnections();
    proxy.close();

    // ---- Ask -------------------------------------------------------------------------

    await check('Ask reaches the agent, with the picture and the place', async () => {
      await tapFile('board.kicad_pcb');
      await drawn();
      await pg.tap('#fb-viewer-ask');
      ok(await until(() => pg.isVisible('.ask-pic canvas')), 'no picture of the view');
      await keepShot('ask');
      ok((await shotOf('.ask-pic')).ink > 0.003, 'the picture is blank');
      ok(/board board\.kicad_pcb/.test(await text('.ask-context')), await text('.ask-context'));
      await pg.fill('.ask-text', 'make the outline 5 mm longer');
      await until(() => pg.isEnabled('.ask-send'));
      await pg.tap('.ask-send');
      // Wrapped to the phone's width there, so compared without the spaces.
      const got = await until(async () => { const t = (await screen(agent)).replace(/\s+/g, ''); return /maketheoutline5mmlonger/.test(t) && t; }, 12000);
      ok(got, await screen(agent));
      for (const part of [/Aboutthefile(?:\/|[A-Z]:).*[\\/]proj[\\/]board\.kicad_pcb/, /onmyscreen:boardboard\.kicad_pcb/, /Apictureofthatview:/, /[\\/]up[\\/][\w-]+\.(png|jpg)/]) ok(part.test(got), `${part} is missing: ${got}`);
      ok(await until(async () => !(await pg.isVisible('.ask-card'))), 'the sheet stayed open');
      ok(await pg.isVisible('#fb-viewer'), 'the viewer closed with it');
      ok(fs.readdirSync(path.join(DIR, 'up')).some((f) => /\.(png|jpe?g)$/.test(f)), 'the picture was not uploaded');
      await closeAll();
      // From the code, with the lines that are on screen.
      await tapFile('long.py');
      await until(() => pg.$('#fb-codeview-pre .hl-c'));
      await pg.evaluate(() => { document.getElementById('fb-codeview-pre').scrollTop = 900; });
      await pg.tap('#fb-codeview-ask');
      await pg.waitForSelector('.ask-context');
      ok(/^lines \d+–\d+ of 301/.test(await text('.ask-context')), await text('.ask-context'));
      await closeAll();
      await tapFile('phase.png');
      await sleep(300);
      await pg.tap('#fb-lightbox-ask');
      ok(await until(() => pg.isVisible('.ask-pic canvas')), 'no picture of the picture');
      await closeAll();
    });

    await check('KiCad: Ask names the part or net that is highlighted, also after the file changed', async () => {
      const pad = (n, x, net) => `(pad "${n}" smd rect (at ${x} 0) (size 2 2) (layers "F.Cu") (net ${net}))`;
      write('part.kicad_pcb', read('board.kicad_pcb').toString().replace('(net 0 "")', `(net 0 "") (net 1 "VBUS") (net 2 "GND")
  (footprint "R" (layer "F.Cu") (uuid 44444444-0000-4000-8000-000000000001) (at 115 100) (property "Reference" "R7" (at 0 -3) (layer "F.SilkS")) (property "Value" "10k" (at 0 3) (layer "F.Fab")) ${pad(1, -3, '1 "VBUS"')} ${pad(2, 3, '2 "GND"')})`));
      await tapFile('part.kicad_pcb');
      await drawn();
      const [x, y] = await pg.evaluate(() => {
        const find = (r) => { for (const e of r.querySelectorAll('*')) { const f = e.tagName === 'KC-BOARD-VIEWER' ? e.viewer : e.shadowRoot && find(e.shadowRoot); if (f) return f; } return null; };
        const v = find(document), b = v.canvas.getBoundingClientRect(), s = v.viewport.camera.world_to_screen(v.board.footprints[0].bbox.center);
        return [s.x + b.x, s.y + b.y];
      });
      const said = async () => { await pg.tap('#fb-viewer-ask'); await pg.waitForSelector('.ask-context'); const t = await text('.ask-context'); await pg.keyboard.press('Escape'); await until(async () => !(await pg.isVisible('.ask-card'))); return t; };
      const pick = async (what) => { await pg.touchscreen.tap(x, y); const m = pg.locator('.menu-item:visible', { hasText: what }).first(); if (await until(() => m.isVisible(), 1500)) await m.tap(); };
      const rewrite = async () => { write('part.kicad_pcb', `${read('part.kicad_pcb')}\n`); await updated('part.kicad_pcb'); await drawn(); };
      await pick('Footprint: R7');
      ok((await said()).includes('selected: R7 10k'), await said());
      await rewrite();
      ok((await said()).includes('selected: R7 10k'), `after the change: ${await said()}`);
      await pg.locator('kc-ui-button[name="nets"]').tap();
      await pg.locator('kc-board-nets-panel kc-ui-menu-item', { hasText: 'VBUS' }).first().tap();
      ok((await said()).includes('highlighted: net VBUS'), await said());
      ok(!/selected/.test(await said()), 'the part is not highlighted any more');
      await closeAll();
      fs.unlinkSync(path.join(PROJ, 'part.kicad_pcb'));
    });

    await check('Ask: Send pressed before the view is pictured still sends the picture', async () => {
      await tapFile('logo.svg');
      await drawn();
      await pg.evaluate(() => { const f = HTMLCanvasElement.prototype.toBlob; window.fastBlob = f; HTMLCanvasElement.prototype.toBlob = function (cb, ...a) { f.call(this, (b) => setTimeout(cb, 1500, b), ...a); }; });
      await pg.tap('#fb-viewer-ask');
      await pg.fill('.ask-text', 'sent at once');
      await until(() => pg.isEnabled('.ask-send'));
      ok(!(await pg.isVisible('.ask-pic canvas')), 'the picture was already there');
      await pg.tap('.ask-send');
      const got = await until(async () => { const t = (await screen(agent)).replace(/\s+/g, ''); return /sentatonce/.test(t) && t; }, 15000);
      await pg.evaluate(() => { HTMLCanvasElement.prototype.toBlob = window.fastBlob; });
      ok(/logo\.svg.*Apictureofthatview:.*sentatonce/.test(got || ''), got || await screen(agent));
      await closeAll();
    });

    await check('Ask is refused when the agent closed and a new one got its number', async () => {
      const first = await open(startAgent);
      const listed = () => fetch(`${base}/api/windows`).then((r) => r.json()).then((l) => l.find((w) => w.index === first && w.agent === 'claude'));
      const was = await until(listed);
      await until(() => pg.evaluate((i) => (lastWindows.find((w) => w.index === i) || {}).agent === 'claude', first));
      await tapFile('box.stl');
      await drawn();
      await pg.tap('#fb-viewer-ask');
      await pg.selectOption('.ask-card select', `${S}:${first}`);
      await pg.fill('.ask-text', 'for the first one');
      ok(await until(() => pg.isEnabled('.ask-send')), 'the agent was not offered');
      await fetch(`${base}/api/session/${S}/${first}`, { method: 'DELETE' });
      eq(await open(startAgent), first, 'the number was not used again');
      ok((await until(listed)).uid !== was.uid);
      eq((await post(`/api/paste/${S}/${first}`, { text: 'for the first one', submit: true, requireAgent: 'claude', uid: was.uid })).status, 409);
      if (await pg.isEnabled('.ask-send')) await pg.tap('.ask-send');
      const note = () => pg.evaluate(() => (document.querySelector('.ask-note') || { innerText: 'the sheet is closed: it was sent' }).innerText);
      ok(await until(async () => /has closed/.test(await note())), await note());
      // However often the list comes: nobody else is chosen in its place.
      for (let n = 0; n < 3; n++) await pg.waitForResponse((r) => r.url().includes('/api/windows'));
      await sleep(300);
      eq([await pg.inputValue('.ask-card select'), await pg.isEnabled('.ask-send'), /has closed/.test(await note())], ['', false, true], 'after three more lists: chosen, can send, says why');
      ok(!/for the first/.test(await screen(agent)), 'another agent got it');
      ok(!/for the first/.test(await screen(first)), 'the new agent got it');
      eq(await pg.inputValue('.ask-text'), 'for the first one', 'the words');
      await closeAll();
      await fetch(`${base}/api/session/${S}/${first}`, { method: 'DELETE' });
    }, { expect: /409|404/ });

    await check('Ask is refused, in words, when a shell is in front; nothing runs there', async () => {
      const refused = await post(`/api/paste/${S}/${shell}`, { text: 'touch ran-here', submit: true, requireAgent: 'claude' });
      eq(refused.status, 409);
      ok(/shell/.test((await refused.json()).error));
      // The page still believes in an agent: it quit a moment ago.
      await tapFile('box.stl');
      await drawn();
      await pg.tap('#fb-viewer-ask');
      await pg.fill('.ask-text', '$(touch ran-here)');
      await until(() => pg.isEnabled('.ask-send'));
      const list = await (await fetch(`${base}/api/windows`)).text();
      const shown = await screen(agent);
      await pg.route('**/api/windows*', (r) => r.fulfill({ contentType: 'application/json', body: list }));
      await pg.route(`**/api/capture/${S}/${agent}*`, (r) => r.fulfill({ contentType: 'text/plain', body: shown }));
      await post(`/api/paste/${S}/${agent}`, { text: '/exit', submit: true });
      ok(await until(async () => (await post(`/api/paste/${S}/${agent}`, { text: 'x', requireAgent: 'claude' })).status === 409), 'the agent did not quit');
      await pg.tap('.ask-send');
      ok(await until(async () => /shell/.test(await text('.ask-note'))), await text('.ask-note'));
      await keepShot('refused');
      eq(await pg.inputValue('.ask-text'), '$(touch ran-here)', 'the words');
      await sleep(500);
      ok(!fs.existsSync(path.join(PROJ, 'ran-here')), 'it ran in the shell');
      await pg.unroute('**/api/windows*');
      await closeAll();
    }, { expect: /409/ });
  } finally {
    if (browser) await browser.close().catch(() => {});
    srv.kill('SIGTERM');
    if (ENGINE === 'tmux') endTmux(env);
    else spawnSync(process.execPath, [path.join(ROOT, 'bin', 'uptel'), `--ns=${NS}`, `--state-dir=${path.join(DIR, 'state')}`, 'shutdown'], { env });
    await sleep(300);
    await fs.promises.rm(DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
  const failed = results.filter((r) => !r).length;
  console.log(`\n${results.length - failed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
