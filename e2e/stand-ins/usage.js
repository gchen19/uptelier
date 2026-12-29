// Stand-ins for the agents, as far as asking them what is left goes: they
// answer as Claude Code 2.1.358, Codex 0.180.0, Copilot CLI 1.0.129 and
// Antigravity CLI did.
// STANDIN_USAGE (JSON): { claude: {...}, codex: {...}, copilot: {...}, agy: {...} } says how much
// was used, 'signedout', 'key', 'old' or 'hang'. STANDIN_LOG gets a line per start.
//
//   install(dir, { names })   puts claude, codex, copilot and agy into dir
// Started any other way they say how, and stay.
const fs = require('fs');
const path = require('path');
const HOUR = 3600e3;

function claude(args, say) {
  const how = say.claude || { session: 37, week: 64 };
  if (args[0] === '--version') return console.log(`${how === 'old' ? '2.0.77' : '2.1.358'} (Claude Code)`);
  if (args[0] === 'auth') return console.log(JSON.stringify({ loggedIn: how !== 'signedout', authMethod: how === 'signedout' ? 'none' : 'api_key' }));
  if (args[args.length - 1] !== '/usage') return null;
  if (typeof how === 'string') return console.log('Estimated cost:        $0.0000\nUsage:                 0 input, 0 output');
  console.log(`You are currently using your subscription to power your Claude Code usage\n\nCurrent session: ${how.session}% used · resets Dec 29, 2:54am (UTC)\nCurrent week (all models): ${how.week}% used · resets Jan 1, 2027, 12:54am (UTC)\nCurrent week (Sonnet only): 99% used · resets Jan 1, 2027, 12:54am (UTC)`);
  if (how.saved === false) return undefined;
  const iso = (h) => new Date(Date.now() + h * HOUR).toISOString();
  const file = path.join(process.env.CLAUDE_CONFIG_DIR || process.env.HOME, '.claude.json');
  let d = {};
  try { d = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { /* new */ }
  d.cachedUsageUtilization = { fetchedAtMs: Date.now(), utilization: { five_hour: { utilization: how.session, resets_at: iso(2) }, seven_day: { utilization: how.week, resets_at: iso(72) }, seven_day_opus: null, seven_day_sonnet: { utilization: 99, resets_at: iso(72) } } };
  fs.writeFileSync(file, JSON.stringify(d));
  return undefined;
}

function codex(args, say) {
  const how = say.codex || { primary: 42, secondary: 81 };
  if (args[0] !== 'app-server') return null;
  const at = (h) => Math.floor((Date.now() + h * HOUR) / 1000);
  let b = '';
  const send = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
  process.stdin.on('data', (d) => {
    b += d;
    for (let i = b.indexOf('\n'); i !== -1; i = b.indexOf('\n')) {
      const m = JSON.parse(b.slice(0, i)); b = b.slice(i + 1);
      if (m.method === 'initialize') { send({ id: m.id, result: { userAgent: 'x' } }); send({ method: 'configWarning', params: { summary: 'no bubblewrap' } }); }
      if (m.method !== 'account/rateLimits/read') continue;
      if (how === 'signedout') send({ error: { code: -32600, message: 'codex account authentication required to read rate limits' }, id: m.id });
      else if (how === 'key') send({ error: { code: -32600, message: 'chatgpt authentication required to read rate limits' }, id: m.id });
      else send({ id: m.id, result: { rateLimits: { limitId: 'codex', primary: { usedPercent: how.primary, windowDurationMins: 300, resetsAt: at(2) }, secondary: { usedPercent: how.secondary, windowDurationMins: 10080, resetsAt: at(72) }, credits: { hasCredits: false, unlimited: false, balance: null }, individualLimit: null } } });
    }
  });
  process.stdin.on('end', () => process.exit(0));
  return undefined;
}

function copilot(args, say) {
  const how = say.copilot || { left: 26 };
  if (args[0] !== '--headless') return null;
  process.stdin.on('data', (d) => {
    const m = JSON.parse(String(d).split('\r\n\r\n')[1]);
    const free = { isUnlimitedEntitlement: true, entitlementRequests: 0, remainingPercentage: 100 };
    const r = how === 'signedout' ? { error: { code: -32603, message: 'Request account.getQuota failed with message: Not authenticated. Please authenticate first.' } }
      : { result: { quotaSnapshots: { chat: free, completions: free, premium_interactions: how === 'nolimit' ? free : { isUnlimitedEntitlement: false, entitlementRequests: 1500, usedRequests: 1110, remainingPercentage: how.left, resetDate: '2099-01-01T00:00:00.000Z' } } } };
    const s = JSON.stringify({ jsonrpc: '2.0', id: m.id, ...r });
    // In two pieces, as a pipe may deliver it.
    process.stdout.write(`Content-Length: ${Buffer.byteLength(s)}\r\n`);
    setTimeout(() => process.stdout.write(`\r\n${s}`), 20);
  });
  process.stdin.on('end', () => process.exit(0));
  return undefined;
}

function agy(args, say) {
  const how = say.agy || { gemini: 1 };
  if (args[0] === '--version') return console.log(how === 'old' ? '1.5.21' : '1.6.4');
  if (args.join(' ') !== 'usage --json') return null;
  if (how === 'signedout') return console.log(JSON.stringify({ status: 'ERROR', response: 'You are currently not signed in.' }));
  const group = (name, id, left) => ({ name, description: '', buckets: [{ id, name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: left, reset_time: '2099-01-04T04:21:23Z' }] });
  const groups = [group('Gemini Models', 'gemini-weekly', how.gemini), ...(how.other === undefined ? [] : [group('Other Models', 'other-weekly', how.other)])];
  return console.log(JSON.stringify({ conversation_id: '', status: 'SUCCESS', response: 'Gemini Models\tWeekly Limit Remaining\n', num_turns: 0, command: { name: 'usage', data: { description: '', groups } } }));
}

function install(dir, { names = ['claude', 'codex', 'copilot', 'agy'] } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  for (const n of names) {
    fs.writeFileSync(path.join(dir, n), `#!/bin/sh
case "$*" in --version|"auth "*|*/usage|app-server|"--headless "*|"usage --json") exec '${process.execPath}' '${__filename}' ${n} "$@";; esac
echo "${n.toUpperCase()}-ARGS:$*" in "$PWD"
sleep 600
`, { mode: 0o755 });
    if (process.platform === 'win32') fs.writeFileSync(path.join(dir, `${n}.cmd`), `@"${process.execPath}" "${__filename}" ${n} %*\r\n`);
  }
}
module.exports = { install };

if (require.main === module) {
  const [name, ...args] = process.argv.slice(2);
  if (process.env.STANDIN_LOG) fs.appendFileSync(process.env.STANDIN_LOG, `${name} ${args.join(' ')}\n`);
  const say = JSON.parse(process.env.STANDIN_USAGE || '{}');
  if (say[name] === 'hang') setInterval(() => {}, 1000);
  // (Windows; elsewhere the script does it.)
  else if ({ claude, codex, copilot, agy }[name](args, say) === null) { console.log(`${name.toUpperCase()}-ARGS:${args.join(' ')} in "${process.cwd()}"`); setInterval(() => {}, 1000); }
}
