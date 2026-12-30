#!/usr/bin/env node
// The agent in the README's demo recordings: a script, not a model. It draws
// the screen of a full-screen coding agent and, as Claude Code does, writes its
// conversation to a transcript and reports to Uptelier's hook. So everything
// around it (messages, status, questions, links, live files) is the app's own
// doing. No account, no network. See record.js.
//
// DEMO_SCRIPT: a JSON file { seed: [turn...], turns: [turn...], auto: turn }.
// `auto` starts by itself once the file DEMO_CUE exists.
//   turn: { user, steps: [step...] }     `user` only matters in `seed`; a prompt
//                                        typed by hand takes the next of `turns`
//   step: { say }                        text (markdown)
//         { tool, input, ms, out, copy } a tool call; copy: [[from, to]...] files it
//                                        writes; `from` is in the folder DEMO_NEXT
//         { ask, command, why }          a permission question; No ends the turn

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const script = JSON.parse(fs.readFileSync(process.env.DEMO_SCRIPT, 'utf8'));
const HOOK = path.join(__dirname, '..', 'hooks', 'session-notify.js');
const cwd = process.cwd();
const sid = crypto.randomUUID();
const dir = path.join(os.homedir(), '.claude', 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'));
const transcript = path.join(dir, `${sid}.jsonl`);
fs.mkdirSync(dir, { recursive: true });

const ESC = '\x1b';
const out = process.stdout;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = [];
let input = '', state = 'idle', question = null, sel = 0, started = 0, next = 0, answer = null;

// ---- what Claude Code leaves behind -------------------------------------------

function record(type, content) {
  fs.appendFileSync(transcript, JSON.stringify({
    type, uuid: crypto.randomUUID(), sessionId: sid, cwd, timestamp: new Date().toISOString(),
    message: { role: type, ...(type === 'assistant' ? { id: `msg_${crypto.randomUUID()}` } : {}), content },
  }) + '\n');
}
const hook = (hook_event_name, extra = {}) => spawnSync(process.execPath, [HOOK], {
  input: JSON.stringify({ session_id: sid, transcript_path: transcript, cwd, hook_event_name, ...extra }),
});

// ---- the screen ----------------------------------------------------------------

function wrap(text, w) {
  const lines = [];
  for (let l of text.split('\n')) {
    while (l.length > w) { let c = l.lastIndexOf(' ', w); if (c < 8) c = w; lines.push(l.slice(0, c)); l = '  ' + l.slice(c).trimStart(); }
    lines.push(l);
  }
  return lines;
}
function render() {
  const cols = out.columns || 80, rows = out.rows || 24;
  const bottom = [];
  if (state === 'ask') {
    bottom.push('', ' Bash command', '', ...wrap(`   ${question.command}`, cols), ...wrap(`   ${question.why || ''}`, cols), '', ` ${question.ask}`);
    ['Yes', 'No'].forEach((o, i) => bottom.push(`${i === sel ? ' ❯ ' : '   '}${i + 1}. ${o}`));
  } else {
    if (state === 'working') bottom.push('', `✻ Working… (${Math.floor((Date.now() - started) / 1000)}s · esc to interrupt)`);
    bottom.push('─'.repeat(cols), `❯ ${input}`.slice(-cols), '─'.repeat(cols), '  ⏵⏵ accept edits on');
  }
  const room = Math.max(0, rows - bottom.length);
  const body = log.flatMap((l) => wrap(l, cols)).slice(-room);
  while (body.length < room) body.push('');
  let s = `${ESC}[H`;
  [...body, ...bottom].slice(-rows).forEach((l, i) => { s += `${ESC}[${i + 1};1H${ESC}[2K${l.slice(0, cols)}`; });
  s += state === 'ask' ? `${ESC}[?25l` : `${ESC}[${rows - 2};${Math.min(cols, input.length + 3)}H${ESC}[?25h`;
  out.write(s);
}

// ---- a turn --------------------------------------------------------------------

async function play(turn, prompt, live) {
  log.push(`❯ ${prompt}`, '');
  record('user', prompt);
  if (live) { hook('UserPromptSubmit'); state = 'working'; started = Date.now(); render(); await sleep(700); }
  let last = '';
  for (const st of turn.steps) {
    if (st.say) {
      last = st.say;
      log.push(`● ${st.say.replace(/[`*]/g, '')}`, '');
      record('assistant', [{ type: 'text', text: st.say }]);
      if (live) { render(); await sleep(st.ms || 500); }
    } else if (st.tool) {
      const id = `toolu_${crypto.randomUUID()}`;
      const what = st.input.command || st.input.file_path || '';
      log.push(`● ${st.tool}(${what})`);
      record('assistant', [{ type: 'tool_use', id, name: st.tool, input: st.input }]);
      if (live) { render(); await sleep(st.ms || 800); }
      for (const [from, to] of st.copy || []) { fs.copyFileSync(path.join(process.env.DEMO_NEXT, from), `${to}.tmp`); fs.renameSync(`${to}.tmp`, to); }
      log.push(`  ⎿  ${st.out || 'Done'}`, '');
      record('user', [{ type: 'tool_result', tool_use_id: id, content: st.out || 'Done' }]);
      if (live) render();
    } else if (st.ask) {
      question = st; sel = 0; state = 'ask';
      hook('PermissionRequest', { tool_name: 'Bash', tool_input: { command: st.command } });
      render(); out.write('\x07');
      const yes = await new Promise((r) => { answer = r; });
      answer = null; state = 'working'; started = Date.now(); render();
      if (!yes) { log.push('  ⎿  Declined', ''); break; }
    }
  }
  if (!live) return;
  state = 'idle';
  hook('Stop', { last_assistant_message: last });
  render(); out.write('\x07');
}

function key(k) {
  if (k === '\x03' && state === 'idle') { input = ''; return render(); }
  if (state === 'ask') {
    if (k === '1' || k === '2') sel = +k - 1;
    else if (/\x1b[[O]A/.test(k)) { sel = 0; return render(); }
    else if (/\x1b[[O]B/.test(k)) { sel = 1; return render(); }
    else if (k === '\x1b') sel = 1;
    else if (k !== '\r') return undefined;
    return answer && answer(sel === 0);
  }
  if (state !== 'idle') return undefined;
  if (k === '\r') {
    const p = input.trim(); input = '';
    if (!p) return render();
    return play(script.turns[next++] || { steps: [{ say: 'That is the end of the script.' }] }, p, true);
  }
  if (k === '\x7f') input = input.slice(0, -1);
  else if (!k.startsWith('\x1b')) input += k;
  return render();
}

let held = '';
function feed(d) {
  held += d;
  for (;;) {
    const a = held.indexOf(`${ESC}[200~`), b = held.indexOf(`${ESC}[201~`);
    const typed = a === -1 ? held : held.slice(0, a);
    // eslint-disable-next-line no-control-regex
    for (const k of typed.match(/\x1b[[O][\d;<?]*[A-Za-z~]|[\s\S]/gu) || []) key(k);
    if (a === -1) { held = ''; return; }
    if (b === -1) { held = held.slice(a); return; }
    input += held.slice(a + 6, b).replace(/\s*[\r\n]+\s*/g, ' ');
    held = held.slice(b + 6);
    render();
  }
}

(async () => {
  out.write(`${ESC}[?1049h${ESC}[?1000h${ESC}[?1006h${ESC}[?2004h${ESC}[2J`);
  for (const t of script.seed || []) await play(t, t.user, false);
  fs.closeSync(fs.openSync(transcript, 'a'));
  hook('SessionStart', { source: 'startup' });
  render();
  process.stdin.setRawMode(true);
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', feed);
  out.on('resize', render);
  setInterval(() => { if (state === 'working') render(); }, 1000);
  const bye = () => { hook('SessionEnd'); process.exit(0); };
  process.on('SIGTERM', bye); process.on('SIGHUP', bye);
  // Work that goes on by itself: starts when the recording gives the cue.
  if (script.auto) { while (!fs.existsSync(process.env.DEMO_CUE)) await sleep(50); play(script.auto, script.auto.user, true); }
})();
