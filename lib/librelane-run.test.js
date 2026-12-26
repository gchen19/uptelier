const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const load = () => import('../public/viewers/librelane-run.js');
const fx = (n) => fs.readFileSync(path.join(__dirname, '../e2e/fixtures/viewers', n), 'utf8');
const flowOf = async (text) => (await import('../public/viewers/report-parse.js')).parseReport(text).log.flow;

test('flow.log names the steps, their folders and logs', async () => {
  const f = await flowOf(fx('librelane-stopped.log'));
  assert.deepStrictEqual([f.steps.length, f.step, f.done, f.saved, f.last], [6, 'OpenROAD.GlobalPlacement', false, false, '[GPL-0301] Utilization 869.607 % exceeds 100%.']);
  assert.deepStrictEqual(f.steps[5], { id: 'OpenROAD.GlobalPlacement', folder: '28-openroad-globalplacement', logs: ['28-openroad-globalplacement/openroad-globalplacement.log'] });
  // Gone on with later: the steps before are still those of the run.
  const g = await flowOf(`${fx('librelane-stopped.log')}Starting\u2026\nRunning 'OpenROAD.GlobalPlacement' at 'runs/tinydie/29-openroad-globalplacement'\u2026\n`);
  assert.deepStrictEqual([g.steps.length, g.steps[6].folder, g.last], [7, '29-openroad-globalplacement', '']);
});

test('a step inside a step is part of it', async () => {
  const f = await flowOf(fx('librelane-late.log')), x = f.steps.find((s) => s.folder.startsWith('42-'));
  assert.deepStrictEqual([f.steps.some((s) => /^[12]-/.test(s.folder)), x.id, x.logs[1]], [false, 'OpenROAD.RepairAntennas', '42-openroad-repairantennas/2-openroad-checkantennas/openroad-checkantennas.log']);
});

test('a log that is written to all the time is shown too, another file when it is at rest', async () => {
  const { watchFile } = await import('../public/viewers/host.js'), old = [globalThis.fetch, globalThis.document];
  try {
    for (const [grows, step, want] of [[true, 10, true], [false, 10, false], [true, -10, false]]) {
      let size = 1000;
      const seen = [];
      globalThis.document = { hidden: false };
      globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ size: (size += step), mtime: size }) });
      const stop = watchFile('x', (busy) => { seen.push(busy); }, { interval: 5, grows });
      await new Promise((r) => setTimeout(r, 200));
      stop();
      assert.deepStrictEqual([seen.length > 0, seen.every((b) => b === true)], [want, true], `${grows} ${step}`);
    }
  } finally { [globalThis.fetch, globalThis.document] = old; }
});

test('what a run measured, and what it did not', async () => {
  const { summary, stateOf } = await load(), flow = await flowOf(fx('librelane-late.log'));
  const m = stateOf(`{"timing__setup__ws": -1.6724800906474921, "timing__setup_vio__count": 585, "timing__hold__ws": Infinity, "timing__hold_vio__count": 0,
    "timing__setup__ws__corner:nom_tt": -0.76884, "timing__setup_vio__count__corner:nom_tt": 65, "timing__hold__ws__corner:nom_tt": Infinity,
    "design__lvs_error__count": 0, "design__die__bbox": "0.0 0.0 112.485 123.205", "design__instance__utilization": 0.4567, "design__instance__count": 1226, "power__total": 0.00123456}`);
  const s = summary(flow, m);
  assert.deepStrictEqual(s.checks.map((c) => [c.name, c.count, c.slack, c.step && c.step.folder]), [
    ['Setup timing', 585, '-1.6725', null], ['Hold timing', 0, '', null], ['Layout matches the netlist (LVS)', 0, '', null]]);
  assert.ok(s.missing.includes('KLayout design rules'), 'a check that did not run is not passed');
  assert.deepStrictEqual(s.tiles.map((t) => [t.label, t.value, t.unit, t.bad]), [['Setup slack, worst', '-1.6725', '', true], ['Die', '112.49 \u00d7 123.21', '\u00b5m', false], ['Core in use', '45.7', '%', false], ['Cells', '1,226', '', false], ['Power', '1.23', 'mW', false]]);
  assert.deepStrictEqual(s.corners.rows.map((r) => r.cells), [['nom_tt', '-0.7688', '', '65', '', '', '']]);
  assert.deepStrictEqual(summary(flow, {}).checks, []);
  // As many in two corners: the slower one is the worse.
  const k = 'design__max_slew_violation__count', w = 'timing__setup__ws__corner:';
  assert.deepStrictEqual(summary(flow, { [k]: 130, [`${k}__corner:ff`]: 3, [`${k}__corner:tt`]: 130, [`${k}__corner:ss`]: 130, [`${w}tt`]: 5, [`${w}ss`]: 4 }).checks[0].corner, 'ss');
});

test('paths a run wrote, seen from its folder', async () => {
  const { inRun } = await load();
  assert.deepStrictEqual(['runs/good/57-magic-streamout/a.gds', '/work/good/runs/good/42-openroad-x/1-openroad-y/a.def', 'C:\\w\\runs\\x\\06-yosys-synthesis\\a.v', '/w/2024-chips/runs/a/57-magic-streamout/a.gds', 'final/gds/a.gds', '57-a/../../x', undefined].map(inRun),
    ['57-magic-streamout/a.gds', '42-openroad-x/1-openroad-y/a.def', '06-yosys-synthesis/a.v', '57-magic-streamout/a.gds', '', '', '']);
});

test('which results are read: the final ones, or what the last step was given', async () => {
  const { readRun } = await load();
  const at = (files) => ({
    list: async (d) => { const p = d ? `${d}/` : '', out = new Map(); for (const f of Object.keys(files)) if (f.startsWith(p)) { const r = f.slice(p.length), n = r.split('/')[0]; out.set(n, { name: n, type: r.includes('/') ? 'dir' : 'file' }); } return [...out.values()]; },
    sibling: async (n) => (n in files ? Buffer.from(files[n]) : null),
  });
  const late = await flowOf(fx('librelane-late.log')), stopped = await flowOf(fx('librelane-stopped.log'));
  const files = { 'flow.log': '', '76-misc-reportmanufacturability/state_in.json': '{"metrics": {"a": 1}}', 'final/metrics.json': '{"a": 2}', 'final/gds/spm.gds': 'x', 'final/render/spm.png': 'p' };
  let r = await readRun(at(files), late);
  assert.deepStrictEqual([r.metrics, r.final, r.layout, String(r.picture)], [{ a: 2 }, true, 'final/gds/spm.gds', 'p']);
  // Run again in the same folder: what is in final is from before.
  r = await readRun(at({ ...files, '28-openroad-globalplacement/state_in.json': '{"def": "runs/t/21-openroad-generatepdn/spm.def", "gds": null, "metrics": {"a": 3}}' }), stopped);
  assert.deepStrictEqual([r.metrics, r.final, r.layout, r.picture], [{ a: 3 }, false, '21-openroad-generatepdn/spm.def', null]);
  assert.strictEqual(await readRun(at({ 'flow.log': '' }), late), null, 'a log without its run');
  assert.deepStrictEqual((await readRun(at({ '28-openroad-globalplacement/x': '' }), stopped)).metrics, {});
  // The step has begun and has half a file: the numbers of the one before.
  r = await readRun(at({ '27-odb-applydeftemplate/state_out.json': '{"metrics": {"a": 4}}', '28-openroad-globalplacement/state_in.json': '{"metr' }), stopped);
  assert.deepStrictEqual([r.metrics, r.at.folder], [{ a: 4 }, '27-odb-applydeftemplate']);
});
