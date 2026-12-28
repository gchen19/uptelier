// The decisions behind "Ask the agent" (ask.js), without the DOM: which window
// a message may go to, what it says, and whether the agent is ready to read it.
//
// The rule everything here serves: text pasted into a shell runs as a command.
// A window counts as an agent only while the server says so AND its screen
// shows an input box; anything unclear means "don't send".

const LABELS = { claude: 'Claude', gemini: 'Gemini', copilot: 'Copilot', codex: 'Codex', agy: 'Antigravity', opencode: 'OpenCode', qwen: 'Qwen', crush: 'Crush', generic: 'The agent' };
// Agents whose input box readBox() below knows how to find.
export const BOXED = new Set(['claude', 'gemini', 'copilot', 'codex']);

export const windowKey = (w) => (w ? `${w.session}:${w.index}` : '');
// Numbers are used again: after one closes, the next to open may get its place.
export const sameWindow = (a, b) => windowKey(a) === windowKey(b) && !(a && b && a.uid && b.uid && a.uid !== b.uid);

export function agentLabel(id) {
  if (!id) return 'Agent';
  return LABELS[id] || id.charAt(0).toUpperCase() + id.slice(1);
}

// What the list calls the window: the user's name for it, what its agent is on,
// the engine's name.
export const windowName = (w) => String((w && (w.title || w.topic || w.name)) || '').trim() || windowKey(w);

export const isAgent = (w) => !!(w && w.kind === 'agent' && w.agent);
// Blocked on a question or a menu: typed text would answer it.
export const isAsking = (w) => !!(w && (w.status === 'asking' || w.status === 'ask' || w.ask));

export function agentWindows(windows) {
  return (Array.isArray(windows) ? windows : []).filter(isAgent);
}

// One spelling per folder, so paths from different sources compare equal.
export function normPath(p) {
  let s = String(p || '').replace(/\\/g, '/').replace(/\/{2,}/g, '/').replace(/\/$/, '');
  if (/^[A-Za-z]:/.test(s)) s = s.toLowerCase(); // Windows paths ignore case
  return s;
}
const inside = (dir, p) => dir !== '' && (p === dir || p.startsWith(dir + '/'));

// Where the message goes unless the user picks: the window whose files are
// open if an agent runs there, else the latest agent working in the same
// folder (or in a folder that holds the file). Never a guess beyond that.
export function pickTarget(windows, here, filePath) {
  const agents = agentWindows(windows);
  const key = here ? `${here.session}:${here.index}` : '';
  const mine = agents.find((w) => windowKey(w) === key);
  if (mine) return mine;
  const cur = (Array.isArray(windows) ? windows : []).find((w) => windowKey(w) === key);
  const dir = normPath(cur && cur.path);
  const file = normPath(filePath);
  const near = agents
    .map((w) => {
      const p = normPath(w.path);
      const depth = inside(p, file) ? p.length : 0;
      return { w, rank: p && p === dir ? Infinity : depth };
    })
    .filter((x) => x.rank > 0)
    .sort((a, b) => (a.rank === b.rank ? (b.w.lastActivity || 0) - (a.w.lastActivity || 0) : b.rank > a.rank ? 1 : -1));
  return near.length ? near[0].w : null;
}

// Who is in the picker after a new list. chosen: who was there. lost: who was
// there last, when that agent went away. held: the user picked, or has written
// something for the one shown. A held choice is only ever replaced by the user:
// a message must not end up with an agent they never saw it go to.
// -> { chosen, lost, gone: why nobody is chosen any more, once }
export function nextTarget(windows, { chosen = null, lost = null, held = false, here, path } = {}) {
  const was = chosen || lost;
  const same = was && agentWindows(windows).find((w) => sameWindow(w, was) && w.agent === was.agent);
  if (same) return { chosen: same, lost: null, gone: '' };
  if (!held && !lost) return { chosen: pickTarget(windows, here, path), lost: null, gone: '' };
  if (!was) return { chosen: held === 'picked' ? null : pickTarget(windows, here, path), lost: null, gone: '' };
  const v = chosen ? judge(windows, chosen) : null;
  const gone = !v ? '' : v.window ? `“${windowName(v.window)}” is now running ${agentLabel(v.window.agent)}. Choose who should get this.` : v.why;
  return { chosen: null, lost: was, gone };
}

// May `text` go to `want` (the window the user sees in the picker)? Judged
// against a list fetched just now. -> { ok: true, window } or { ok: false, why }
export function judge(windows, want) {
  const label = agentLabel(want && want.agent);
  const name = windowName(want);
  const w = (Array.isArray(windows) ? windows : []).find((x) => windowKey(x) === windowKey(want));
  if (!w || !sameWindow(w, want)) return { ok: false, why: `“${name}” has closed. Pick another agent.` };
  if (!isAgent(w)) return { ok: false, why: `${label} is no longer running in “${name}”. It is a shell now, and a shell would run your message as a command.` };
  if (w.agent !== want.agent) return { ok: false, why: `“${windowName(w)}” is now running ${agentLabel(w.agent)}. Check that this is the one you mean, then send again.`, window: w };
  if (isAsking(w)) {
    const q = w.ask && w.ask.question ? `: “${w.ask.question}”` : '';
    return { ok: false, why: `${agentLabel(w.agent)} is waiting for an answer${q}. Answer it in the terminal first; your message is kept here.`, asking: true, window: w };
  }
  return { ok: true, window: w };
}

const RULE = /^\s*[─━]{12,}/;             // also Claude's rule with a session name in it
const TOP = /^\s*(?:╭─{4,}|┌─{4,}|▀{12,}|[─━]{12,})/;
const BOTTOM = /^\s*(?:╰─{4,}|└─{4,}|▄{12,}|[─━]{12,})/;
const PROMPT = /^\s*[│┃]?\s*([❯›>!*])(?:[\s\u00a0]|$)/;
const SHELLISH = /(?:^|[\s\w\])~/:-])[$#%]\s*$|^\s*PS\s.*>\s*$|^\s*[A-Za-z]:\\[^<>|]*>\s*$/;

export function looksLikeShell(lines) {
  for (let y = lines.length - 1; y >= 0; y--) if (lines[y].trim()) return SHELLISH.test(lines[y]);
  return false;
}

// The agent's input box in the visible rows (plain text): its prompt glyph, or
// '' when no box is there. An agent that quit or was suspended can leave its
// last box on screen with a shell prompt under it, so only a box at the very
// bottom counts.
export function readBox(agent, lines) {
  let end = lines.length - 1;
  while (end >= 0 && !lines[end].trim()) end--;
  if (end < 0 || looksLikeShell(lines)) return '';
  const lo = Math.max(0, end - 40);
  if (agent === 'codex') {
    for (let y = end; y >= Math.max(lo, end - 12); y--) { const m = PROMPT.exec(lines[y]); if (m) return m[1]; }
    return '';
  }
  for (let b = end; b >= Math.max(lo, end - 10); b--) {
    if (!BOTTOM.test(lines[b])) { if (/^\s*[❯$%#]\s/.test(lines[b])) return ''; continue; }
    for (let t = b - 2; t >= Math.max(lo, b - 24); t--) {
      const m = TOP.test(lines[t]) && PROMPT.exec(lines[t + 1]);
      if (m) return m[1];
      if (RULE.test(lines[t])) break;
    }
  }
  return '';
}

// Is the agent's message box what a paste would land in? `screen` is the
// window's visible text. -> { ok: true } or { ok: false, why }
export function screenReady(agent, screen) {
  const lines = String(screen || '').replace(/\r/g, '').split('\n');
  const label = agentLabel(agent);
  if (looksLikeShell(lines)) return { ok: false, why: `That window shows a shell prompt, not ${label}. A shell would run your message as a command.` };
  if (!BOXED.has(agent)) return { ok: true };
  const glyph = readBox(agent, lines);
  if (!glyph) return { ok: false, why: `${label} isn’t at its message box (a dialog or another screen may be open). Look at the terminal, then send again; your message is kept here.` };
  if (glyph === '!') return { ok: false, why: `${label} is in shell mode (“!”), which would run your message as a command. Press Esc in the terminal, then send again.` };
  return { ok: true };
}

// Control characters end a bracketed paste early and turn the rest into key
// presses, so none may come from a file name, a layer name or a clipboard.
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;
export const cleanText = (s) => String(s == null ? '' : s).replace(/\r\n?/g, '\n').replace(CONTROL, '');
const oneLine = (s, max) => {
  const t = cleanText(s).replace(/\s+/g, ' ').trim();
  return t.length > max ? t.slice(0, max - 1) + '…' : t;
};

// A name may hold a line break or a control character. Those can't be typed, and
// without them the path names no file: write it the way code would.
const pathText = (p) => (cleanText(p) === p && !/[\n\t]/.test(p) ? p
  : JSON.stringify(p).replace(CONTROL, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`));

// The message itself. It opens with a word, never with the user's own first
// character: a leading "/" or "!" means a command to these agents.
// flat: on one line, for agents that may read a newline as Enter (a line-based
// one has no bracketed paste, so each line would be sent on its own).
export function composeMessage({ path, context, picture, marked, text, flat }) {
  const about = oneLine(context, 400);
  const out = [`About the file ${pathText(path)}${about ? ` (on my screen: ${about})` : ''}`];
  if (picture) out.push(`${marked ? 'A picture of that view with my marks drawn on it' : 'A picture of that view'}: ${picture}`);
  const said = cleanText(text).trim();
  if (said) out.push('', said);
  return flat ? out.filter(Boolean).map((l) => l.replace(/\s*\n\s*/g, ' ')).join('. ') : out.join('\n');
}

// The size to send a picture at: big enough to read small text, small enough
// for a phone's upload and an agent's image limit.
export function fitSize(w, h, max = 2000) {
  const k = Math.min(1, max / Math.max(w, h, 1));
  return [Math.max(1, Math.round(w * k)), Math.max(1, Math.round(h * k))];
}
