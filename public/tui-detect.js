// What kind of program owns a window's screen (#144): the shell at its
// prompt, a chat-style AI TUI (Claude Code, Gemini CLI, Codex, Copilot,
// aider, ... or one nobody wrote an adapter for), or another full-screen app
// (an editor, a pager, a monitor). The chat view uses it to switch itself:
// messages for an agent, the shell page for a shell, the screen for an app.
//
// It scores evidence instead of matching one product's screen, so an agent
// it has never seen still reads as one when it looks like one: an input box
// with a prompt glyph near the bottom, chat-style footer hints ("? for
// shortcuts", "esc to interrupt"), a spinner line, the agent's command just
// typed at the prompt. Apps have their own tells (vim's tilde column, a
// pager's "(END)", htop's F-key bar) that count against.
//
// classify(screen) is pure: plain row strings plus a few terminal facts, so
// it runs in node tests. Switcher adds hysteresis: a new kind has to hold
// for a moment before it is committed, so one repaint (an agent clearing its
// box to redraw it, a prompt flashing past) doesn't flip the view.
(function (root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.HearthTui = api;
})(typeof self !== 'undefined' ? self : this, function (root) {
  'use strict';

  const startApi = () => (root && root.HearthStart) || (typeof module === 'object' && module.exports ? require('./agent-start.js') : null);

  // ---- agent commands ------------------------------------------------------
  // CLI names that start a chat-style agent -> adapter id ('generic' when
  // there is no dedicated adapter; the generic box reader handles those).
  const AGENT_COMMANDS = {
    claude: 'claude', 'claude-code': 'claude',
    gemini: 'gemini',
    agy: 'agy',
    codex: 'codex',
    copilot: 'copilot',
    opencode: 'opencode', qwen: 'qwen', crush: 'crush',
    aider: 'generic', goose: 'generic',
    amp: 'generic', 'cursor-agent': 'generic', grok: 'generic',
    kiro: 'generic', 'kiro-cli': 'generic', droid: 'generic', cline: 'generic',
    auggie: 'generic', q: 'generic', ollama: 'generic', llm: 'generic',
  };
  // Packages run through a launcher (npx @anthropic-ai/claude-code).
  const AGENT_PACKAGES = [
    [/^@anthropic-ai\/claude-code\b/, 'claude'],
    [/^@google\/gemini-cli\b/, 'gemini'],
    [/^@openai\/codex\b/, 'codex'],
    [/^@github\/copilot\b/, 'copilot'],
    [/^opencode-ai\b/, 'opencode'],
    [/^@opencode\/cli\b/, 'opencode'],
    [/^@qwen-code\/qwen-code\b/, 'qwen'],
    [/^@charmland\/crush\b/, 'crush'],
  ];
  // Words that mean the agent only prints and exits (ollama list), so no TUI
  // follows: for those agent-start.js doesn't know.
  const ONE_SHOT = /(^|\s)(-v|--version|-h|--help|-p|--print|update|doctor|config|mcp|install|list|ls|pull|rm|login|logout)(\s|$)/;
  const LAUNCHERS = new Set(['npx', 'pnpx', 'bunx', 'pnpm', 'yarn', 'wsl', 'wsl.exe', 'uvx', 'pipx', 'sudo', 'env', 'exec', 'dlx', 'run', '&', 'gh']);

  function baseName(tok) {
    return tok.replace(/^["']|["']$/g, '').split(/[\\/]/).pop().toLowerCase().replace(/\.(exe|cmd|bat|ps1|sh|js)$/, '');
  }

  // The agent a typed command starts, or null: also for one that only prints
  // (claude -p). extra: more names -> ids (custom agents from
  // ~/.hearthbay/agents.json).
  function agentFromCommand(cmd, extra) {
    const l = launchFromCommand(cmd, extra);
    return l && l.agent;
  }
  // -> { agent, start } | null; start as in agent-start.js.
  function launchFromCommand(cmd, extra) {
    if (typeof cmd !== 'string') return null;
    const S = startApi();
    const amp = /^\s*&\s*/.exec(cmd); // PowerShell's call operator
    const line = amp ? cmd.slice(amp[0].length) : cmd;
    const toks = S ? S.split(line) : line.trim().split(/\s+/).filter(Boolean);
    if (!toks.length || toks.length > 24) return null;
    const started = (id, rest) => {
      const start = S && S.SPEC[id] ? S.startOf(id, rest) : ONE_SHOT.test(rest.join(' ').replace(/^(chat|run)\b/, '')) ? 'once' : '';
      return start === 'once' ? null : { agent: id, start };
    };
    for (let i = 0; i < toks.length && i < 4; i++) {
      const t = toks[i];
      if (/^[A-Z_][A-Z0-9_]*=/.test(t) || /^\$env:/i.test(t)) continue; // FOO=1 cmd
      for (const [re, id] of AGENT_PACKAGES) if (re.test(t)) return started(id, toks.slice(i + 1));
      const b = baseName(t);
      const id = (extra && Object.prototype.hasOwnProperty.call(extra, b) && extra[b])
        || (Object.prototype.hasOwnProperty.call(AGENT_COMMANDS, b) && AGENT_COMMANDS[b]);
      if (id) {
        if (b === 'copilot' && toks[i - 1] && baseName(toks[i - 1]) === 'gh') return started(id, toks.slice(i + 1).filter((x) => x !== '--'));
        if (b === 'q' && toks[i + 1] !== 'chat') return null; // `q chat` (Amazon Q), not every q
        if (b === 'ollama' && toks[i + 1] !== 'run') return null;
        if (b === 'llm' && toks[i + 1] !== 'chat') return null;
        return started(id, toks.slice(i + 1));
      }
      if (!LAUNCHERS.has(b)) return null; // the first real word isn't an agent
    }
    return null;
  }

  // ---- screen evidence -----------------------------------------------------

  // A shell prompt at the end of what precedes the cursor: "PS C:\x> ",
  // "user@host:~$ ", "% ", "❯ ".
  const PROMPT_END = /(?:^PS [^>]*>|[%$#❯›>»])\s*$/;
  // A prompt line with a command after it (the last one on screen tells what
  // was started): "PS C:\x> claude", "~/src $ gemini".
  const PROMPT_CMD = /^(?:PS [A-Za-z]:[^>]*>|[^\s│┃|][^\n]{0,80}?[%$#❯»])\s+(\S.*)$/;

  const BOX_EDGE = /^\s*(?:[─━]{12,}|╭─{10,}╮|╰─{10,}╯|┌─{10,}┐|└─{10,}┘|▀{12,}|▄{12,})\s*$/;
  const BOX_LABELLED = /^(?=.{12})(?:\s*─+)? \S(?:.*\S)? ─+\s*$/; // an upper edge with a label in it ("──── ultracode ─", " a long name on a pho… ─")
  const BOX_SIDE = /^\s*[│┃]/;
  // Inside an input box: an optional side border, then a prompt glyph.
  const BOX_PROMPT = /^\s*[│┃]?\s*[>❯›»!*]\s/;
  const BOX_PROMPT_EMPTY = /^\s*[│┃]?\s*[>❯›»!*]\s*[│┃]?\s*$/;

  // Footer hints chat agents draw under their box.
  const CHAT_HINTS = [
    /\?\s+for shortcuts/i,
    /\b(?:esc|ctrl\+c)\b[^·]{0,12}\bto (?:interrupt|cancel|exit|quit)\b/i,
    /shift\+tab\b/i,
    /\b(?:type|ask) (?:your |a )?(?:message|question|anything)|ask \w+ to do anything|what can i help/i,
    /\bcontext (?:left|window)|\d+% context|tokens?\b.*\bused|\bcost: \$|\$\d+\.\d{2,}\b/i,
    /@ (?:to )?(?:mention|add files)|\/ for commands|\/help for help|tab to (?:switch|cycle|toggle)/i,
    /\b(?:auto-accept|accept edits|plan mode|yolo mode|approval mode|bypass permissions)\b/i,
  ];
  // A spinner/"working" line: a glyph, a word or two, an ellipsis, a timer.
  const SPINNER = /^\s*[^\w\s│┃]\s+\S[^…]{0,60}(?:…|\.\.\.)\s*(?:\(|$)/;

  // Full-screen apps that aren't chats.
  const APP_SIGS = [
    { re: /^\s*-- (?:INSERT|VISUAL|REPLACE|VISUAL LINE)(?: --|\s)/, w: 3, why: 'vim mode line' },
    { re: /^\(END\)\s*$|^lines \d+-\d+(?:\/\d+)?\b|^Manual page \S+/, w: 3, why: 'pager' },
    { re: /\^G\s+(?:Get )?Help\b.*\^X\s+Exit|\^X\s+Exit\b.*\^O\s+Write/, w: 3, why: 'nano' },
    { re: /\bF1\s*Help\b.*\bF10\s*Quit\b|\bF10Quit\b/, w: 3, why: 'htop/mc' },
    { re: /^\s*\d+\s+\[[|\s]+\d+(?:\.\d)?%\]/, w: 2, why: 'cpu meters' },
    { re: /^Tasks:\s+\d+ total/, w: 3, why: 'top' },
    { re: /^\s*GNU nano \d/, w: 3, why: 'nano' },
    { re: /^NORMAL\b|^\s*(?:NORMAL|INSERT|VISUAL)\s+[│|]/, w: 2, why: 'editor status' },
  ];

  // screen: {
  //   lines        visible rows, top to bottom (plain text, trimmed right)
  //   cursorRow    cursor row within lines; cursorCol its column
  //   alt          on the alternate screen
  //   mouse        the app asked for mouse reports
  //   adapter      id of an agent adapter whose screen signature matched
  //   boxed        an adapter (or the generic reader) found an input box
  //   launch       { agent, at } -- an agent command the composer just sent
  //   now          clock (ms) for launch's age
  //   extra        custom agent names -> ids, for commands on screen
  //   fg, running  what the server says is in the foreground ('shell' |
  //                'program' | null) and, if it knows it, which agent
  // }
  // -> { kind: 'shell'|'agent'|'app'|'unknown', agent, score: {agent, app,
  //      shell}, why: [] }
  const LAUNCH_MS = 20000;
  function classify(screen) {
    const s = screen || {};
    // The server knows: whatever an agent left on the screen.
    // sure: nothing to wait out (Switcher).
    if (s.fg === 'shell') return { kind: 'shell', agent: null, score: { agent: 0, app: 0, shell: 9 }, why: ['shell in the foreground'], sure: true };
    if (s.fg === 'program' && s.running) return { kind: 'agent', agent: s.running, score: { agent: 9, app: 0, shell: 0 }, why: [`${s.running} in the foreground`], sure: true };
    const lines = Array.isArray(s.lines) ? s.lines : [];
    const n = lines.length;
    const why = [];
    const score = { agent: 0, app: 0, shell: 0 };
    let agent = null;
    const add = (k, w, reason, id) => {
      score[k] += w; why.push(`${k}${w >= 0 ? '+' : ''}${w} ${reason}`);
      if (id && !agent) agent = id;
    };

    // The cursor row, up to the cursor: is it a shell prompt?
    const cy = Number.isInteger(s.cursorRow) ? s.cursorRow : n - 1;
    const curLine = lines[cy] || '';
    const beforeCursor = curLine.slice(0, Number.isInteger(s.cursorCol) ? s.cursorCol : curLine.length);
    // Inside a box (a side border or between two edges): an agent's prompt
    // glyph, not a shell's.
    let inBox = BOX_SIDE.test(curLine);
    if (!inBox) {
      let up = -1, down = -1;
      for (let y = cy - 1; y >= Math.max(0, cy - 8); y--) if (BOX_EDGE.test(lines[y]) || BOX_LABELLED.test(lines[y])) { up = y; break; }
      for (let y = cy + 1; y <= Math.min(n - 1, cy + 8); y++) if (BOX_EDGE.test(lines[y])) { down = y; break; }
      inBox = up >= 0 && down >= 0;
    }

    if (s.adapter) add('agent', 4, `adapter ${s.adapter}`, s.adapter);
    if (s.boxed) add('agent', 2, 'input box');
    else if (inBox && (BOX_PROMPT.test(curLine) || BOX_PROMPT_EMPTY.test(curLine))) add('agent', 2, 'cursor in a prompt box');

    // Bottom third: chat hints and a spinner.
    const from = Math.max(0, n - Math.max(12, Math.ceil(n / 3)));
    let hints = 0;
    for (const re of CHAT_HINTS) {
      for (let y = from; y < n; y++) if (re.test(lines[y])) { hints++; break; }
    }
    if (hints) add('agent', Math.min(hints, 3), `${hints} chat hint${hints > 1 ? 's' : ''}`);
    // "esc to interrupt" is what an agent shows while it works: on its own
    // nearly conclusive (nothing else says it), worth one more.
    for (let y = from; y < n; y++) if (/\b(?:esc|ctrl\+c)\b[^·]{0,12}\bto interrupt\b/i.test(lines[y])) { add('agent', 1, 'interruptible work'); break; }
    for (let y = from; y < n; y++) {
      if (SPINNER.test(lines[y]) && !PROMPT_CMD.test(lines[y])) { add('agent', 1, 'spinner line'); break; }
    }

    // What was started: the composer's own send, else the last prompt line
    // with a command on screen (typed in the terminal view).
    const now = Number.isFinite(s.now) ? s.now : Date.now();
    if (s.launch && s.launch.agent && now - (s.launch.at || 0) < LAUNCH_MS) {
      add('agent', 2, `launched ${s.launch.agent}`, s.launch.agent);
    }
    let lastCmd = null;
    for (let y = Math.min(n - 1, cy) ; y >= 0; y--) {
      if (y === cy && PROMPT_END.test(beforeCursor)) continue; // the live prompt
      const m = PROMPT_CMD.exec(lines[y]);
      if (m) { lastCmd = m[1]; break; }
    }
    const cmdAgent = lastCmd ? agentFromCommand(lastCmd, s.extra) : null;
    if (cmdAgent) add('agent', 1, `ran ${cmdAgent}`, cmdAgent);

    // The shell's prompt at the cursor, not in a box: it's back.
    const atPrompt = !s.alt && !inBox && (s.cursorCol === undefined || s.cursorCol > 0) && PROMPT_END.test(beforeCursor.replace(/\s+$/, '') + ' ');
    if (atPrompt) add('shell', 4, 'prompt at cursor');

    for (const sig of APP_SIGS) {
      if (lines.some((l) => sig.re.test(l))) { add('app', sig.w, sig.why); break; }
    }
    let tildes = 0;
    for (const l of lines) if (/^~\s*$/.test(l)) tildes++;
    if (tildes >= Math.min(5, Math.max(2, n >> 2))) add('app', 3, 'editor tilde column');
    if (s.alt && score.agent < 2) add('app', s.mouse ? 2 : 1, s.mouse ? 'alt screen + mouse' : 'alt screen');

    let kind = 'unknown';
    if (score.shell >= 4 && score.agent < 4) kind = 'shell';
    else if (score.agent >= 3 && score.agent > score.app) kind = 'agent';
    else if (score.app >= 3) kind = 'app';
    else if (!s.alt && score.agent === 0 && score.app === 0) kind = 'shell'; // plain output scrolling by
    return { kind, agent: kind === 'agent' ? (agent || 'generic') : null, score, why };
  }

  // ---- hysteresis ------------------------------------------------------------
  // How long a new kind must hold before it is committed (ms). Leaving an
  // agent for the shell waits longest: agents repaint through blank frames.
  const HOLD = { agent: 300, shell: 900, app: 400, unknown: 1500 };

  class Switcher {
    constructor(opts = {}) {
      this.hold = Object.assign({}, HOLD, opts.hold || {});
      this.reset();
    }
    reset() { this.kind = null; this.agent = null; this.cand = null; this.since = 0; this.last = null; }
    // Feed a classify() result; returns true when the committed kind changed.
    update(r, now = Date.now()) {
      this.last = r;
      if (!r) return false;
      if (this.kind === null) { this.kind = r.kind; this.agent = r.agent; return true; }
      if (r.kind === this.kind) {
        this.cand = null;
        if (r.agent && r.agent !== 'generic' && r.agent !== this.agent) { this.agent = r.agent; return true; }
        return false;
      }
      // 'unknown' never replaces a known kind quickly: it's usually a frame
      // caught mid-repaint.
      if (this.cand !== r.kind) { this.cand = r.kind; this.since = now; }
      if (!r.sure && now - this.since < (this.hold[r.kind] || 0)) return false;
      this.kind = r.kind; this.agent = r.agent; this.cand = null;
      return true;
    }
    // Ms until a pending candidate would commit (to schedule a re-check), or 0.
    pending(now = Date.now()) {
      if (!this.cand) return 0;
      return Math.max(1, (this.hold[this.cand] || 0) - (now - this.since));
    }
  }

  return { classify, Switcher, agentFromCommand, launchFromCommand, AGENT_COMMANDS, HOLD, LAUNCH_MS };
});
