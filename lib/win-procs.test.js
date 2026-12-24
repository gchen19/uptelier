'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('child_process');
const { WinProcs, winProcs, splitCommandLine, likePs, query } = require('./win-procs');
const { paneState } = require('./pane-state');

test('a Windows command line, as ps would show it', () => {
  assert.deepStrictEqual(splitCommandLine('"C:\\Program Files\\a b.exe"  x "y \\"z\\"" c:\\d\\ "e\\\\" ""'), ['C:\\Program Files\\a b.exe', 'x', 'y "z"', 'c:\\d\\', 'e\\', '']);
  assert.strictEqual(likePs('"C:\\Program Files\\nodejs\\node.exe" "C:\\x y\\cli.js" --resume'), 'C:/Program_Files/nodejs/node C:/x_y/cli.js --resume');
  assert.strictEqual(likePs('C:\\WINDOWS\\system32\\cmd.exe /d /s /c ""C:\\Users\\a b\\npm\\claude.cmd" --resume"'), 'C:/Users/a_b/npm/claude --resume');
  assert.strictEqual(likePs('cmd.exe /c "C:\\x y\\claude.cmd"'), 'C:/x_y/claude');
  assert.strictEqual(likePs(''), '');
});

const row = (pid, ppid, args) => ({ pid, ppid, name: args.split(' ')[0], args });
const seen = async (rows) => {
  const p = new WinProcs({ ask: async (pids) => rows.filter((r) => pids.includes(r.pid)) });
  const facts = { alt: false, uid: 'u', pid: 5, fg: 'program', pids: rows.map((r) => r.pid), run: 1 };
  const first = await paneState(facts, { platform: 'win32', procs: p });
  assert.deepStrictEqual([first.fg, first.cmd, first.agent], ['program', null, null], 'said at once, named later');
  await p.settled();
  const st = await paneState(facts, { platform: 'win32', procs: p });
  assert.strictEqual(st.fg, 'program');
  return [st.cmd, st.agent];
};

test('which program is in front, by its processes', async () => {
  const npm = 'C:\\Users\\a b\\AppData\\Roaming\\npm';
  const node = '"C:\\Program Files\\nodejs\\node.exe"';
  assert.deepStrictEqual(await seen([row(7, 5, `"${npm}\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe"`)]), ['claude', 'claude']);
  assert.deepStrictEqual(await seen([row(8, 7, `${node} "${npm}\\node_modules\\@google\\gemini-cli\\dist\\index.js"`), row(7, 5, `C:\\WINDOWS\\system32\\cmd.exe /c ""${npm}\\gemini.cmd" "`)]), ['gemini', 'gemini']);
  // The agent before the shells and servers it starts.
  assert.deepStrictEqual(await seen([row(9, 8, 'C:\\Git\\bin\\bash.exe -c ls'), row(8, 5, 'C:\\Users\\a\\.local\\bin\\claude.exe --resume x')]), ['claude', 'claude']);
  assert.deepStrictEqual(await seen([row(7, 5, `${node} C:\\claude\\server.js`)]), ['node', null], 'a folder of that name is no agent');
  assert.deepStrictEqual(await seen([row(7, 5, 'C:\\Windows\\System32\\OpenSSH\\ssh.exe lab')]), ['ssh', null]);
  assert.deepStrictEqual(await seen([row(7, 5, 'powershell.exe')]), [null, null], 'a shell in the shell is not named');
});

test('each process is asked about once, together, and not after it failed', async () => {
  const asked = [];
  let t = 1000, fail = false;
  const p = new WinProcs({ now: () => t, ask: async (pids) => { asked.push(pids); return fail ? null : pids.map((x) => row(x, 1, `p${x}`)); } });
  assert.strictEqual(p.rows('a', 1, [10]), null);
  assert.strictEqual(p.rows('b', 1, [20, 21]), null);
  await p.settled();
  assert.deepStrictEqual(asked, [[10, 20, 21]]);
  assert.deepStrictEqual(p.rows('b', 1, [20, 21]).map((r) => r.args), ['p20', 'p21']);
  assert.strictEqual(p.rows('a', 2, [10]), null, 'the next command may have got the same number');
  fail = true;
  await p.settled();
  p.rows('a', 2, [10]); await p.settled();
  assert.strictEqual(asked.length, 2);
  fail = false; t += 6000;
  p.rows('a', 2, [10]); await p.settled();
  assert.strictEqual(p.rows('a', 2, [10]).length, 1);
  assert.deepStrictEqual(p.rows('c', 1, ['1; calc', NaN, -1]), [], 'numbers only');
});

test('asked for real', { skip: process.platform !== 'win32' }, async () => {
  assert.strictEqual(winProcs.rows('me', 1, [process.pid]), null);
  await winProcs.settled();
  const [me] = winProcs.rows('me', 1, [process.pid]);
  assert.strictEqual(me.ppid, process.ppid);
  assert.match(me.args, /^\S*node\b/);
});

const pwsh = process.env.HEARTHBAY_TEST_PWSH || (spawnSync('pwsh', ['-v']).status === 0 ? 'pwsh' : null);
test('the query is valid PowerShell', { skip: pwsh ? false : 'no pwsh' }, () => {
  // A stand-in for the class, which only Windows has.
  const r = spawnSync(pwsh, ['-NoProfile', '-NonInteractive', '-Command', `function Get-CimInstance($c, $Filter) { [pscustomobject]@{ ProcessId = 7; ParentProcessId = 5; Name = 'n'; CommandLine = "$Filter p\u00e4d" } }\n${query([7, 8])}`], { encoding: 'utf8', env: { ...process.env, DOTNET_SYSTEM_GLOBALIZATION_INVARIANT: '1' } });
  assert.deepStrictEqual(JSON.parse(r.stdout), [{ pid: 7, ppid: 5, name: 'n', args: 'ProcessId=7 OR ProcessId=8 p\u00e4d' }], r.stderr);
});
