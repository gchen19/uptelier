'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { AgentUsage, readClaude, readCodex, readCopilot, readAgy, atLeast, shellEnv, run, ASK } = require('./agent-usage');
const standIn = require('../e2e/stand-ins/usage');

const WIN = process.platform === 'win32';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hb-usage-'));
// (Windows holds on to a folder until the last program in it has ended.)
test.after(async () => {
  for (let i = 0; ; i++) {
    try { return fs.rmSync(root, { recursive: true, force: true }); } catch (e) { if (i > 50) throw e; }
    await new Promise((r) => setTimeout(r, 200));
  }
});
let n = 0;
// Its own home, programs and log. All four agents are stand-ins, or there are
// none at all: nothing on the PATH may lead to a real one.
function place(say = {}, names) {
  const home = path.join(root, `h ${++n}`), bin = path.join(home, 'bin'), log = path.join(home, 'log');
  standIn.install(bin, { names });
  const system = WIN ? path.join(process.env.SystemRoot, 'System32') : '/usr/bin:/bin';
  const env = { PATH: names ? bin : `${bin}${path.delimiter}${system}`, HOME: home, CLAUDE_CONFIG_DIR: home, STANDIN_LOG: log, STANDIN_USAGE: JSON.stringify(say) };
  if (WIN) for (const k of ['SystemRoot', 'ComSpec', 'PATHEXT', 'TEMP']) env[k] = process.env[k];
  return { home, env, log: () => { try { return fs.readFileSync(log, 'utf8').trim().split('\n'); } catch (_) { return []; } }, usage: (more) => new AgentUsage({ dir: path.join(home, 'usage'), env, getEnv: async (e) => ({ env: e, sure: true }), ...more }) };
}
async function settled(u, tools) {
  for (let i = 0; i < 400; i++) { const r = u.get(tools); if (!r.pending) return r.usage; await new Promise((r2) => setTimeout(r2, 25)); }
  throw new Error('still asking');
}
const TOOLS = ['claude', 'codex', 'copilot'].map((id) => ({ id, cmd: id }));

test('each agent is asked its own way, and the limit reached first is the one that counts', async () => {
  const p = place();
  const u = p.usage();
  assert.deepStrictEqual(u.get(TOOLS), { usage: {}, pending: true });
  const a = await settled(u, TOOLS);
  assert.deepStrictEqual(['claude', 'codex', 'copilot'].map((k) => [a[k].state, a[k].left]), [['ok', 36], ['ok', 19], ['ok', 26]]);
  assert.deepStrictEqual(a.claude.windows.map((w) => [w.name, w.left]), [['5 hours', 63], ['week', 36], ['week, Sonnet', 1]]);
  assert.deepStrictEqual(a.codex.windows.map((w) => [w.name, w.left]), [['5 hours', 58], ['week', 19]]);
  for (const k of ['claude', 'codex']) assert.ok(Math.abs(a[k].resets - Date.now() - 72 * 3600e3) < 60000, `${k}: the week's`);
  assert.strictEqual(new Date(a.copilot.resets).getUTCFullYear(), 2099);
  // No hooks, no conversation left behind.
  const asked = p.log().find((l) => l.endsWith('/usage'));
  assert.match(asked, /^claude --no-session-persistence --strict-mcp-config --settings .*claude-usage-settings\.json -p \/usage$/);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(p.home, 'usage', 'claude-usage-settings.json'), 'utf8')), { disableAllHooks: true });
});

test('Antigravity: its groups of models, and not before it was used', async () => {
  const AGY = [{ id: 'agy', cmd: 'agy' }];
  const at = (say, used = true) => { const p = place({ agy: say }); p.env.HEARTHBAY_AGY_DIR = path.join(p.home, 'agy'); if (used) { fs.mkdirSync(path.join(p.home, 'agy', 'conversations'), { recursive: true }); fs.writeFileSync(path.join(p.home, 'agy', 'conversations', 'x.db'), ''); } return p; };
  const full = (await settled(at({ gemini: 1 }).usage(), AGY)).agy;
  assert.deepStrictEqual([full.state, full.left, full.windows], ['ok', 100, [{ name: 'week', left: 100, resets: Date.parse('2099-01-04T04:21:23Z') }]]);
  // One group used up: the other still works.
  const two = (await settled(at({ gemini: 0, other: 0.404 }).usage(), AGY)).agy;
  assert.deepStrictEqual([two.left, two.windows.map((w) => [w.name, w.left])], [40, [['Gemini, week', 0], ['Other, week', 40]]]);
  assert.strictEqual((await settled(at('signedout').usage(), AGY)).agy.state, 'signin');
  const old = at('old');
  assert.strictEqual((await settled(old.usage(), AGY)).agy.state, 'unknown');
  assert.deepStrictEqual(old.log(), ['agy --version']);
  const never = at({ gemini: 1 }, false);
  assert.strictEqual((await settled(never.usage(), AGY)).agy.state, 'unknown');
  assert.deepStrictEqual(never.log(), [], 'not started at all');
});

test('nobody is asked twice for the same: pages that ask together, and soon after', async () => {
  const p = place();
  let now = Date.now();
  const u = p.usage({ now: () => now });
  const tools = [...TOOLS, { id: 'opus', cmd: 'claude --model opus' }];
  u.get(tools); u.get(tools);
  const a = await settled(u, tools);
  assert.strictEqual(a.opus.left, 36);
  await settled(u, tools);
  assert.strictEqual(p.log().filter((l) => l.endsWith('/usage')).length, 1);
  now += 6 * 60000;
  const again = u.get(tools);
  assert.ok(again.pending);
  assert.strictEqual(again.usage.claude.left, 36, 'what was known is there meanwhile');
  await settled(u, tools);
  assert.strictEqual(p.log().filter((l) => l.endsWith('/usage')).length, 2);
});

test('a limit that has started again is not shown as it was', async () => {
  let now = Date.now(), left = 3;
  const u = new AgentUsage({ dir: path.join(root, 'x'), now: () => now, getEnv: async (e) => ({ env: { ...e, PATH: place().env.PATH }, sure: true }), ask: { claude: async () => ({ state: 'ok', left, resets: now + 60000, windows: [{ name: 'week', left, resets: now + 60000 }] }) } });
  assert.strictEqual((await settled(u, [TOOLS[0]])).claude.left, 3);
  now += 61000; left = 100;
  assert.deepStrictEqual(u.get([TOOLS[0]]), { usage: {}, pending: true });
  assert.strictEqual((await settled(u, [TOOLS[0]])).claude.left, 100);
});

test('signed out, a key without a plan, no limit, not installed', async () => {
  const out = await settled(place({ claude: 'signedout', codex: 'signedout', copilot: 'signedout' }).usage(), TOOLS);
  assert.deepStrictEqual(TOOLS.map((t) => out[t.id].state), ['signin', 'signin', 'signin']);
  const key = await settled(place({ claude: 'key', codex: 'key', copilot: 'nolimit' }).usage(), TOOLS);
  assert.deepStrictEqual(TOOLS.map((t) => key[t.id].state), ['unknown', 'unknown', 'nolimit']);
  const p = place({}, []);
  assert.strictEqual((await settled(p.usage(), [{ id: 'opencode', cmd: 'opencode' }])).opencode.state, 'missing');
  // Where the user's own PATH could not be learned, nothing is claimed.
  const unsure = p.usage({ getEnv: async (e) => ({ env: e, sure: false }) });
  assert.strictEqual((await settled(unsure, [TOOLS[0]])).claude.state, 'unknown');
});

test('a Claude Code that would send /usage to the model is not asked', async () => {
  const p = place({ claude: 'old' });
  assert.strictEqual((await settled(p.usage(), [TOOLS[0]])).claude.state, 'unknown');
  assert.deepStrictEqual(p.log(), ['claude --version']);
  assert.deepStrictEqual(['2.1.199', '2.1.200', '2.1.358 (Claude Code)', '3.0.0', '1.9.999', '', null].map((v) => atLeast(v, [2, 1, 200])), [false, true, true, true, false, false, false]);
});

test('one that never answers is ended, with what it started', async () => {
  const p = place({ copilot: 'hang' });
  const file = path.join(p.home, 'bin', WIN ? 'copilot.cmd' : 'copilot');
  const t0 = Date.now();
  let pid;
  const mark = `--mark-${process.pid}`;
  const r = await run(file, ['--headless', mark], { env: p.env, cwd: p.home, ms: 700, framed: true, hello: () => {}, talk: () => null });
  assert.ok(r.timeout && Date.now() - t0 < 5000);
  if (!WIN) {
    const { execFileSync } = require('child_process');
    await new Promise((x) => setTimeout(x, 100));
    try { pid = execFileSync('pgrep', ['-f', `copilot --headless ${mark}`], { encoding: 'utf8' }); } catch (_) { pid = ''; }
    assert.strictEqual(pid.trim(), '');
  }
});

test('only a plain command is asked about: another may use another account', () => {
  const u = new AgentUsage({ dir: root });
  assert.deepStrictEqual(['claude', 'claude --model opus', 'CLAUDE_CONFIG_DIR=~/work claude', 'env X=1 codex', 'aider', '', undefined, 'constructor'].map((c) => u.agentOf(c)), ['claude', 'claude', null, null, null, null, null, null]);
  assert.ok(ASK.opencode);
});

test('what they say, read: older Claude Code without the saved answer, odd and empty ones', () => {
  const text = 'You are currently using your subscription to power your Claude Code usage\n\nCurrent session: 37% used · resets 2:54am (UTC)\nCurrent week (all models): 64% used\nCurrent week (Opus only): 90% used';
  assert.deepStrictEqual(readClaude(text, null, 0), { state: 'ok', left: 36, resets: null, windows: [{ name: '5 hours', left: 63, resets: null }, { name: 'week', left: 36, resets: null }, { name: 'week, Opus', left: 10, resets: null }] });
  // Saved long ago: the text counts.
  assert.strictEqual(readClaude(text, { fetchedAtMs: 5, utilization: { five_hour: { utilization: 1 } } }, 10).left, 36);
  assert.strictEqual(readClaude('You are currently using your subscription to power your Claude Code usage', null, 0).state, 'unknown');
  assert.strictEqual(readClaude('', null, 0).state, 'unknown');
  // As a real one answered (Antigravity CLI, December 2026).
  assert.deepStrictEqual(readAgy('{"conversation_id":"","status":"SUCCESS","response":"Gemini Models\\tWeekly Limit Remaining\\t100%\\t2027-01-04T04:21:23Z\\n","command":{"name":"usage","data":{"description":"Within each group, models share a weekly limit.","groups":[{"name":"Gemini Models","description":"Models within this group: Gemini Helium, Gemini Hydrogen","buckets":[{"id":"gemini-weekly","name":"Weekly Limit Remaining","window":"weekly","remaining_fraction":1,"reset_time":"2027-01-04T04:21:23Z"}]}]}}}'),
    { state: 'ok', left: 100, resets: 1799036483000, windows: [{ name: 'week', left: 100, resets: 1799036483000 }] });
  for (const s of ['', 'null', '[]', '{"status":"SUCCESS"}', '{"status":"SUCCESS","command":{"data":{"groups":[{"name":"x","buckets":[{"remaining_amount":5},{"remaining_fraction":0.5,"disabled":true},null]}]}}}']) assert.strictEqual(readAgy(s).state, 'unknown', s);
  for (const m of [{}, { result: null }, { result: { rateLimits: { primary: null, secondary: null } } }, { error: {} }]) { assert.strictEqual(readCodex(m).state, 'unknown'); assert.strictEqual(readCopilot(m).state, 'unknown'); }
  const spend = readCodex({ result: { rateLimits: { primary: { usedPercent: 130, windowDurationMins: 43200 }, individualLimit: { limit: 'unlimited', remainingPercent: 100 } } } });
  assert.deepStrictEqual([spend.left, spend.windows[0].name, spend.windows.length], [0, 'month', 1]);
});

test('the environment is the one a terminal has, whatever the start-up files print', { skip: WIN && 'a Unix shell' }, async () => {
  const home = path.join(root, 'shell'); fs.mkdirSync(home);
  fs.writeFileSync(path.join(home, '.bash_profile'), 'echo hello; export FROM_PROFILE=1; . ~/.bashrc\n');
  fs.writeFileSync(path.join(home, '.bashrc'), 'case $- in *i*) ;; *) return;; esac\necho "{noise}"\nexport PATH="$HOME/nvm/bin:$PATH"\nif [ -z "$TMUX" ]; then sleep 60; fi\n');
  const { env, sure } = await shellEnv({ HOME: home, SHELL: '/bin/bash', PATH: '/usr/bin:/bin' });
  assert.ok(sure);
  assert.strictEqual(env.FROM_PROFILE, '1');
  assert.ok(env.PATH.split(':').includes(`${home}/nvm/bin`), env.PATH);
  assert.ok(!('TMUX' in env) && !('HEARTHBAY_RUN' in env));
  const none = await shellEnv({ HOME: home, SHELL: '/usr/sbin/nologin', PATH: '/bin' });
  assert.ok(!none.sure && none.env.PATH.includes(`${home}/.local/bin`));
});
