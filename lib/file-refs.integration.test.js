'use strict';
// Files an agent mentions, through the real server on both engines: the folder
// a terminal is in after `cd`, the agent's own folder from its transcript, and
// files outside the project.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const { spawn, spawnSync, execFileSync } = require('child_process');
const { endTmux } = require('../scripts/lib/end-tmux');

const noTmux = spawnSync('tmux', ['-V']).status !== 0;
const REPO = path.join(__dirname, '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 10000) {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(80)) { const v = await fn(); if (v) return v; }
  return null;
}
const freePort = () => new Promise((resolve) => {
  const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

for (const engine of ['tmux', 'native']) {
  const skip = process.platform === 'win32' ? 'uses /bin/sh' : engine === 'tmux' && noTmux ? 'needs tmux' : false;
  test(`files an agent mentions (${engine})`, { skip }, async (t) => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hb-refsrv-')));
    const home = path.join(dir, 'home');
    const proj = path.join(home, 'proj');
    const put = (rel, data = 'x') => { const f = path.join(dir, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, data); return f; };
    for (const d of ['t', 'u', 'a']) fs.mkdirSync(path.join(dir, d));
    put('home/proj/hw/cad/exports/bracket.stl'); put('home/proj/hw/cad/plate.step'); put('home/proj/hw/fw/main.c');
    put('home/proj/x/part.step'); put('home/proj/y/part.step');
    const outside = put('scratch/out/b.stl', 'solid b\nendsolid b\n');
    put('scratch/out/neighbour.txt'); put('scratch/out/id_rsa'); put('scratch/page.html', '<p>hi</p>'); put('scratch/secret.html', '<p>no</p>');
    execFileSync('git', ['-C', proj, 'init', '-q']);
    // A repository inside it, one with a worktree beside it, and a folder and a
    // file of the same name.
    put('home/proj/lib/nested/gear.step'); execFileSync('git', ['-C', path.join(proj, 'lib/nested'), 'init', '-q']);
    put('home/proj/a/same/in.txt'); put('home/proj/b/same');
    const git = (...a) => execFileSync('git', ['-C', proj, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { stdio: 'ignore' });
    git('add', 'hw'); git('commit', '-qm', 'x');
    git('worktree', 'add', '-q', '-b', 'side', path.join(home, 'side'));
    put('home/side/only/side.step');
    // A stand-in for the agent: only its name and its folder count.
    put('bin/claude', '#!/bin/sh\nsleep 600\n'); fs.chmodSync(path.join(dir, 'bin/claude'), 0o755);

    const port = await freePort();
    const env = {
      ...process.env, HOME: home, PATH: `${path.join(dir, 'bin')}:${process.env.PATH}`, TMUX_TMPDIR: path.join(dir, 't'), UPLOAD_DIR: path.join(dir, 'u'),
      HEARTHBAY_AGENT_SESSIONS_DIR: path.join(dir, 'a'), HEARTHD_STATE_DIR: path.join(dir, 'h'), HEARTHD_NS: 'refs', HEARTHBAY_TMUX_MIRROR: '0',
      HEARTHBAY_ENGINE: engine, HEARTHBAY_HOST: '127.0.0.1', HEARTHBAY_PORT: String(port), HEARTHBAY_SESSION_CWD: proj,
      PUSH_ENABLED: '0', SHELL: '/bin/sh', TMUX_SESSIONS: 'claude-hub', HEARTHBAY_ALLOWED_HOSTS: '', HEARTHBAY_PUBLIC_URL: '', HEARTHBAY_REQUIRE_TS_USER: '',
      FILEBROWSER_ENABLED: '1', FILEBROWSER_WORKTREES: '1',
    };
    delete env.TMUX; delete env.TMUX_PANE; delete env.HEARTHD_NO_AUTOSTART;
    const child = spawn(process.execPath, [path.join(REPO, 'server.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let log = '';
    for (const s of [child.stdout, child.stderr]) s.on('data', (d) => { log += d; });
    t.after(async () => {
      if (engine === 'tmux') endTmux(env);
      else spawnSync(process.execPath, [path.join(REPO, 'bin', 'hearth'), '--ns=refs', `--state-dir=${env.HEARTHD_STATE_DIR}`, 'shutdown'], { env });
      child.kill('SIGTERM');
      await until(() => child.exitCode !== null || child.signalCode, 4000);
      await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    });
    const base = `http://127.0.0.1:${port}`;
    assert.ok(await until(() => fetch(`${base}/api/hostname`).then((r) => r.ok, () => false), 20000), log);
    const get = async (p, h = {}) => { const r = await fetch(base + p, { headers: h }); return { status: r.status, j: await r.json().catch(() => null) }; };
    const post = async (p, body, h = {}) => { const r = await fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json', ...h }, body: JSON.stringify(body) }); return { status: r.status, j: await r.json().catch(() => null) }; };
    const i = (await post('/api/session/claude-hub', { tool: 'shell', cwd: proj })).j.index;
    const W = `claude-hub/${i}`;
    const type = (text) => post(`/api/paste/${W}`, { text, submit: true });
    const at = async (d) => assert.ok(await until(async () => ((await get('/api/windows')).j || []).some((w) => w.index === i && w.path === d)), `not in ${d}\n${JSON.stringify((await get('/api/windows')).j)}`);
    const one = async (p, q = '') => {
      const { status, j } = await get(`/api/resolve/${W}?path=${encodeURIComponent(p)}${q}`);
      if (status !== 200) return status;
      const s = (x) => path.relative(dir, x.path).split(path.sep).join('/') + (x.type === 'dir' ? '/' : '');
      return j.choices ? j.choices.map(s).sort() : (j.outside ? '! ' : '') + s(j);
    };
    const CAD = 'home/proj/hw/cad/';

    await at(proj);
    assert.strictEqual(await one('hw/cad/exports/'), `${CAD}exports/`);
    assert.strictEqual(await one('exports/'), `${CAD}exports/`);
    assert.deepStrictEqual(await one('part.step'), ['home/proj/x/part.step', 'home/proj/y/part.step']);
    assert.strictEqual(await one('part.step', '&from=&near=y'), 'home/proj/y/part.step');
    assert.strictEqual(await one('../fw/main.c', `&from=${encodeURIComponent(path.join(proj, 'hw/cad'))}`), 'home/proj/hw/fw/main.c');

    // Every way to write a name, on this engine.
    const table = {
      './hw/cad/': CAD, 'hw/cad': CAD, './hw/../hw/cad/plate.step': `${CAD}plate.step`, 'hw/cad/plate.step/': 404, 'cad/plate.step': `${CAD}plate.step`,
      'plate.step:12': `${CAD}plate.step`, 'hw\\cad\\plate.step': `${CAD}plate.step`, 'cad\\exports\\': `${CAD}exports/`, 'proj/hw/fw/main.c': 'home/proj/hw/fw/main.c',
      'nested/gear.step': 'home/proj/lib/nested/gear.step', 'gear.step': 'home/proj/lib/nested/gear.step',
      'only/side.step': 'home/side/only/side.step', [path.join(home, 'side/only')]: 'home/side/only/', [`file://${proj}/hw/cad/plate.step`]: `${CAD}plate.step`,
      'same/': 'home/proj/a/same/', './same:3': 'home/proj/b/same', './same': ['home/proj/a/same/', 'home/proj/b/same'],
      [path.relative(proj, '/etc/hosts')]: `! ${path.relative(dir, fs.realpathSync('/etc/hosts'))}`, 'nothing/at/all.step': 404,
    };
    for (const [name, want] of Object.entries(table)) assert.deepStrictEqual(await one(name), want, name);

    // The terminal goes elsewhere, and with it what relative names mean.
    await type('cd hw/fw');
    await at(path.join(proj, 'hw/fw'));
    assert.strictEqual(await one('../cad/plate.step'), `${CAD}plate.step`);
    assert.strictEqual(await one('../cad'), CAD);
    assert.strictEqual(await one('hw/cad/plate.step'), `${CAD}plate.step`);
    // The file browser opens there, and a new terminal starts there.
    assert.strictEqual((await get(`/api/files/${W}`)).j.root, path.join(proj, 'hw/fw'));

    // Which of them exist, by message.
    const many = await until(async () => {
      const { j } = await post(`/api/resolve/${W}`, { groups: [
        { from: path.join(proj, 'hw/cad'), near: [], paths: ['exports/', 'plate.step', 'nope.step', outside, path.join(dir, 'scratch/out'), '__proto__'], about: true },
        { from: proj, near: [], paths: ['plate.step', 'part.step', path.join(dir, 'scratch/out/id_rsa')] },
      ] });
      return !Object.values(j.groups[1]).some((x) => x.pending) && j.groups;
    });
    assert.deepStrictEqual([many[0]['exports/'].type, many[0]['plate.step'].viewer, many[0]['nope.step'].ok], ['dir', 'cad', false]);
    assert.strictEqual(many[0]['plate.step'].path, path.join(proj, 'hw/cad/plate.step'));
    assert.deepStrictEqual(many[0][outside], { ok: true, outside: true }, 'no more than that');
    assert.deepStrictEqual(many[0][path.join(dir, 'scratch/out')], { ok: false });
    assert.deepStrictEqual(many[1][path.join(dir, 'scratch/out/id_rsa')], { ok: false });
    assert.strictEqual(many[1]['part.step'].choices, 2);
    assert.strictEqual((await post(`/api/resolve/${W}`, { paths: ['../cad/plate.step'] })).j.results['../cad/plate.step'].ok, true, 'the form old pages send');
    for (const bad of [{}, { paths: 'x' }, { groups: [null] }, { groups: [{ paths: Array(201).fill('a') }] }, { groups: 5 }]) assert.strictEqual((await post(`/api/resolve/${W}`, bad)).status, 400, JSON.stringify(bad).slice(0, 60));

    // An agent works in hw/cad; the terminal's screen says "exports/".
    const pane = engine === 'tmux' ? execFileSync('tmux', ['display-message', '-p', '-t', `claude-hub:${i}`, '#{pane_id}'], { env, encoding: 'utf8' }).trim() : null;
    const id = '11111111-2222-4333-8444-555555555555';
    const line = (o) => JSON.stringify({ uuid: String(Math.random()), timestamp: new Date().toISOString(), ...o }) + '\n';
    const transcript = put('home/.claude/projects/p/' + id + '.jsonl',
      line({ type: 'user', cwd: proj, message: { content: 'go' } })
      + line({ type: 'assistant', cwd: proj, message: { id: 'm1', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'cd x && make part.step' } }] } })
      + line({ type: 'assistant', cwd: path.join(proj, 'hw/cad'), message: { id: 'm2', content: [{ type: 'text', text: 'See exports/' }] } }));
    await type('claude');
    const rec = JSON.stringify({ agent: 'claude', session_id: id, transcript_path: transcript, ts: Date.now() });
    fs.writeFileSync(path.join(dir, 'a', engine === 'tmux' ? `tmux_${pane.slice(1)}.json` : `hearthd~refs~claude-hub~${i}.json`), rec);
    const chat = await until(async () => { const { j } = await get(`/api/chat/${W}`); return j.available && j; });
    assert.ok(chat, log);
    assert.deepStrictEqual(chat.events.filter((e) => e.k !== 'user').map((e) => [e.k, e.cwd, e.near]), [['tool', proj, ['x']], ['text', path.join(proj, 'hw/cad'), undefined]]);
    await sleep(2100); // what was read of the transcript before is kept that long
    assert.strictEqual(await one('./exports'), `${CAD}exports/`, 'the folder of its last message');
    assert.strictEqual(await one('part.step'), 'home/proj/x/part.step', 'the folder of its last command');

    // Outside: only after the person said yes, only that file.
    const seen = (await get(`/api/resolve/${W}?path=${encodeURIComponent(outside)}`)).j;
    assert.deepStrictEqual([seen.outside, seen.path, seen.root], [true, outside, undefined]);
    const { j: g } = await post(`/api/outside/${W}`, { path: outside });
    assert.match(g.root, /^grant:/);
    const q = (rel, root = g.root) => `path=${encodeURIComponent(rel)}&root=${encodeURIComponent(root)}`;
    assert.strictEqual(await (await fetch(`${base}/api/files/${W}/raw?${q('b.stl')}`)).text(), 'solid b\nendsolid b\n');
    assert.strictEqual((await get(`/api/files/${W}/stat?${q('b.stl')}`)).j.path, outside);
    for (const rel of ['neighbour.txt', 'id_rsa', '', '.', '../page.html', outside]) assert.notStrictEqual((await get(`/api/files/${W}/raw?${q(rel)}`)).status, 200, rel);
    // The folder does not open, by any of the other routes either.
    for (const p of [`/api/files/${W}?${q('')}`, `/api/git/${W}?${q('')}`, `/api/git/${W}/diff?${q('b.stl')}`]) {
      const r = await fetch(base + p);
      assert.ok(r.status >= 400, `${p}: ${r.status}`);
    }
    // Not from another window, and not asked for by another site.
    const k = (await post('/api/session/claude-hub', { tool: 'shell', cwd: proj })).j.index;
    assert.strictEqual((await get(`/api/files/claude-hub/${k}/raw?${q('b.stl')}`)).status, 403);
    for (const Origin of ['null', 'https://evil.example']) {
      assert.strictEqual((await post(`/api/outside/${W}`, { path: outside }, { Origin })).status, 403);
      assert.strictEqual((await post(`/api/resolve/${W}`, { paths: [outside] }, { Origin })).status, 403);
      assert.strictEqual((await get(`/api/files/${W}/raw?${q('b.stl')}`, { Origin })).status, 403);
    }
    assert.strictEqual((await post(`/api/outside/${W}`, { path: path.join(dir, 'scratch/out/id_rsa') })).status, 403);
    assert.strictEqual((await post(`/api/outside/${W}`, { path: path.join(dir, 'scratch/out') })).status, 400);
    // A page out there is previewed alone.
    const html = path.join(dir, 'scratch/page.html');
    const { j: pg } = await post(`/api/outside/${W}`, { path: html });
    const { j: pv } = await post(`/api/preview/${W}`, { path: 'page.html', root: pg.root });
    assert.strictEqual(await (await fetch(base + pv.url)).text(), '<p>hi</p>');
    assert.strictEqual((await fetch(base + pv.url.replace('page.html', 'secret.html'))).status, 404);
    assert.strictEqual((await post(`/api/preview/${W}`, { path: 'secret.html', root: pg.root })).status, 404);
    assert.strictEqual((await post(`/api/preview/${W}`, { path: html })).status, 404, 'not without the question');

    // The number of a closed terminal is used again. What was allowed there is not.
    const { j: g2 } = await post(`/api/outside/claude-hub/${k}`, { path: outside });
    const raw2 = async (n) => (await get(`/api/files/claude-hub/${n}/raw?${q('b.stl', g2.root)}`)).status;
    assert.strictEqual(await raw2(k), 200);
    await fetch(`${base}/api/session/claude-hub/${k}`, { method: 'DELETE' });
    assert.ok(await until(async () => !(await get('/api/windows')).j.some((w) => w.index === k)), 'still open');
    assert.strictEqual((await post('/api/session/claude-hub', { tool: 'shell', cwd: proj })).j.index, k, 'the same number');
    assert.strictEqual(await raw2(k), 403);

    // A folder that appears only now.
    assert.strictEqual(await one('late/new.step'), 404);
    put('home/proj/hw/late/new.step');
    assert.ok(await until(async () => (await one('late/new.step')) === 'home/proj/hw/late/new.step', 15000));
    assert.strictEqual(child.exitCode, null, log);
  });
}
