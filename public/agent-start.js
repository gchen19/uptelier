// How an agent was started, and the list of conversations it may open with.
//
// startOf(agent, args): what the arguments make of it. The same program is a
// conversation (claude), a list to pick one from (claude --resume), an earlier
// conversation (claude --continue), or a command that prints and ends
// (claude -p "..."), and each agent spells these its own way: -p is "print" to
// Claude and "profile" to Codex, -c is "continue" to Claude, "config" to Codex
// and a folder to Crush. The server asks it about processes (lib/agents), the
// page about commands typed (tui-detect.js).
//
// parseSessions(lines): that list, read off the screen, for the chat view to
// draw as rows to tap.
//
// Checked against the help and the screens of Claude Code 2.1.358, Codex
// 0.180, Gemini CLI 0.74, Antigravity CLI 1.6, Copilot CLI 1.0.129, OpenCode
// 1.19 and 2.6, Qwen Code 0.32 and Crush 1.2. Pure functions: tested in lib/agent-start.test.js.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.HearthStart = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const set = (s) => new Set(s.split(/\s+/).filter(Boolean));
  const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

  // once    options that make it print and end
  // cont    options that open an earlier conversation; with a value, that one
  // pick    options that open the list when they have no value
  // named   a value of `pick` that names one conversation (else: any does)
  // prompt  options whose value is the first message
  // value   other options followed by a value; many: by any number of them;
  // maybe   by one or none
  // run     subcommands that print and end, whatever follows
  // sub     subcommands that end by themselves or serve something
  // text    what a word that is no option means: 'prompt' (default), 'once'
  //         (a message, answered and done), 'folder'
  const SPEC = {
    claude: {
      once: set('-p --print -v --version -h --help --bg --background --desktop'),
      cont: set('-c --continue'),
      pick: set('-r --resume --from-pr --teleport'),
      named: (v) => UUID.test(v) || /\.jsonl$/.test(v) || /^\d+$|^https?:/.test(v),
      value: set(`--agent --agents --append-system-prompt --autocompact --debug-file --effort --environment --fallback-model
        --input-format --json-schema --max-budget-usd --model -n --name --output-format --permission-mode --permission-prompts
        --plugin-dir --plugin-url --remote-control-session-name-prefix --session-id --setting-sources --settings --system-prompt
        --system-prompt-snapshot`),
      many: set('--add-dir --allowedTools --allowed-tools --disallowedTools --disallowed-tools --betas --file --mcp-config --tools'),
      maybe: set('-d --debug --cloud --prompt-suggestions --remote-control -w --worktree'),
      sub: set('accept-program auth auto-mode config doctor gateway import install logs mcp plugin plugins purge respawn rm setup-token stop kill ultrareview update upgrade'),
    },
    codex: {
      once: set('-V --version -h --help'),
      value: set('-c --config --enable --disable --remote --remote-auth-token-env --env -m --model --local-provider -p --profile -s --sandbox -C --cd --add-dir -a --ask-for-approval'),
      many: set('-i --image'),
      run: set('exec e'),
      sub: set('review login logout mcp plugin app-server remote-control completion update doctor sandbox debug queue archive delete migrate-rollouts migrate-nfs-db unarchive exec-server features help'),
      pickSub: set('resume fork'), // a list, unless told which
      last: '--last',
    },
    gemini: {
      once: set('-p --prompt -l --list-extensions --list-models --list-sessions --delete-session --acp --experimental-acp -v --version -h --help'),
      cont: set('-r --resume --session-file'), // the latest one without a value: no list
      prompt: set('-i --prompt-interactive'),
      value: set('-m --model --approval-mode --policy --admin-policy --allowed-mcp-server-names --allowed-tools -e --extensions --session-id --include-directories -o --output-format'),
      maybe: set('-w --worktree'),
      sub: set('mcp extensions extension skills skill hooks hook gemma models'),
    },
    qwen: {
      once: set('-p --prompt --acp --experimental-acp -l --list-extensions -v --version -h --help'),
      cont: set('-c --continue'),
      pick: set('-r --resume'),
      prompt: set('-i --prompt-interactive'),
      value: set(`--telemetry-target --telemetry-otlp-endpoint --telemetry-otlp-protocol --telemetry-outfile --proxy -m --model --advisor
        --workflow-mode --fallback-model --system-prompt --append-system-prompt --output-style --sandbox-image --approval-mode --channel
        --allowed-mcp-server-names --disable-mcp-server --mcp-config --allowed-tools -e --extensions --include-directories
        --openai-logging-dir --openai-api-key --openai-base-url --input-format -o --output-format --json-fd --json-file --json-schema
        --input-file --session-id --max-session-turns --max-wall-time --max-tool-calls --max-subagent-depth --core-tools --exclude-tools
        --disabled-slash-commands --auth-type`),
      maybe: set('-s --sandbox --worktree'),
      sub: set('agents autofix-pr auth batch board channel extensions hooks mcp memory review sandbox serve daemon sessions update worker'),
      text: 'once',
    },
    copilot: {
      once: set('-p --prompt -v --version -h --help --acp'),
      cont: set('--continue --connect'),
      pick: set('-r --resume'),
      prompt: set('-i --interactive'),
      value: set(`--add-dir --add-github-mcp-tool --add-github-mcp-toolset --additional-mcp-config --agent --attachment --auto-tier --choice
        --context --decision --disable-mcp-server --dynamic-retrieval --enable-mcp-server --extension-preload --extension-sdk-path
        --log-dir --log-level --max-ai-credits --max-autopilot-continues --mcp-github-auth --mode --model -n --name --output-format
        --plugin-dir --reasoning-effort --session-id --stream --usage-output-file`),
      many: set('--allow-tool --allow-url --available-tools --deny-tool --deny-url --excluded-tools --secret-env-vars'),
      maybe: set('--bash-env --mouse --share'),
      sub: set('app login help init config update version workflow sessions memories plugin mcp skill instruction lsp sandbox completion'),
    },
    agy: {
      once: set('-p --print --prompt --hub -v --version -h --help'),
      cont: set('-c --continue --conversation -r --resume'), // (no list: it wants an id)
      prompt: set('-i --prompt-interactive'),
      value: set(`--add-dir --agent --effort --hub-port --input-format --json-schema --log-file --mode --model --output-format
        --print-timeout --project --settings`),
      sub: set(`acp agent agents changelog conversations help install login logout mcp mic-serve models plugin plugins remote-control
        server update usage`),
      text: 'folder', // (a word is ignored)
    },
    opencode: { // 1 and 2
      once: set('-v --version -h --help --completions --wizard'),
      cont: set('-c --continue -s --session'),
      prompt: set('-p --prompt'),
      value: set('--log-level --server --port --hostname --mdns-domain -m --model --agent --replay-limit'),
      many: set('--cors'),
      run: set('run'),
      sub: set('completion acp mcp debug providers auth agent upgrade uninstall serve web models stats export import github session plugin plug db api update service reload machine pair'),
      text: 'folder',
    },
    crush: {
      once: set('-v --version -h --help'),
      cont: set('-C --continue -s --session'),
      value: set('-c --cwd -D --data-dir -H --host --prompt'),
      run: set('run'),
      sub: set('acp completion dirs help login logout logs models plugin projects server session stats update-providers usage'),
    },
  };
  const has = (s, x) => !!s && s.has(x);

  // args: the words after the program's name. lossy: they come from a line that
  // lost its quotes (ps), so a prompt is any number of words, and what looks
  // like an option or a subcommand inside one is none.
  // -> 'once'      prints and ends, or serves: nothing to talk to
  //    'pick'      opens the list of conversations
  //    'continue'  opens an earlier conversation
  //    'prompt'    a new one, with its first message already sent
  //    ''          a new one, or an agent we know no arguments of
  function startOf(agent, args, { lossy = false } = {}) {
    const S = Object.prototype.hasOwnProperty.call(SPEC, agent) ? SPEC[agent] : null;
    if (!S) return '';
    const t = (args || []).slice();
    let how = '';
    let listed = false; // `codex resume`: a list until something names one
    const isOpt = (a) => a !== undefined && /^-./.test(a);
    const seen = (h) => { if (h === 'once' || how !== 'once') how = h === 'prompt' && how ? how : h; };
    const option = (name, inline) => {
      if (has(S.once, name)) { seen('once'); return; }
      const value = () => (inline !== null ? inline : isOpt(t[0]) || t[0] === undefined ? null : t.shift());
      if (has(S.pick, name)) {
        const v = value();
        seen(v && (S.named ? S.named(v) : true) ? 'continue' : 'pick');
      } else if (has(S.cont, name)) {
        seen('continue');
        if (!/^(?:-c|-C|--continue)$/.test(name)) value();
      } else if (has(S.prompt, name)) { value(); seen('prompt'); }
      else if (S.last === name) { if (listed) { listed = false; seen('continue'); } }
      else if (has(S.value, name)) { if (inline === null) t.shift(); }
      else if (has(S.many, name)) { while (inline === null && t.length && !isOpt(t[0])) t.shift(); }
      else if (has(S.maybe, name)) value();
    };
    let words = 0;
    while (t.length && how !== 'once') {
      const a = t.shift();
      if (a === '--') { if (t.length) { words++; seen(S.text === 'once' ? 'once' : 'prompt'); } break; }
      if (/^--/.test(a)) {
        const eq = a.indexOf('=');
        option(eq < 0 ? a : a.slice(0, eq), eq < 0 ? null : a.slice(eq + 1));
        continue;
      }
      if (isOpt(a)) {
        // -cp: two options; -mopus: one with its value.
        const known = (o) => [S.value, S.many, S.maybe, S.pick, S.prompt].some((s) => has(s, o)) || (has(S.cont, o) && !/^-[cC]$/.test(o));
        for (let i = 1; i < a.length && how !== 'once'; i++) {
          const o = `-${a[i]}`;
          if (known(o) && i + 1 < a.length) { option(o, a.slice(i + 1).replace(/^=/, '')); break; }
          option(o, null);
        }
        continue;
      }
      if (listed) { listed = false; seen('continue'); continue; }
      if (!words++) {
        if (has(S.run, a)) return 'once';
        if (has(S.sub, a) && !(lossy && t.filter((x) => !isOpt(x)).length > 1)) return 'once';
        if (has(S.pickSub, a) && !(lossy && t.filter((x) => !isOpt(x)).length > 2)) { listed = true; seen('pick'); continue; }
      }
      if (S.text === 'folder') continue;
      seen(S.text === 'once' && how !== 'prompt' && how !== 'pick' && how !== 'continue' ? 'once' : 'prompt');
      if (lossy) break;
    }
    return how;
  }

  // A command line as a shell would split it, up to a pipe, a redirection or
  // the next command. Backslashes stay: they are Windows' folders too.
  function split(line) {
    const out = [];
    let cur = null;
    let quote = '';
    for (const c of String(line || '')) {
      if (quote) { if (c === quote) quote = ''; else cur += c; continue; }
      if (c === '"' || c === "'") { quote = c; cur = cur || ''; continue; }
      if (/\s/.test(c)) { if (cur !== null) out.push(cur); cur = null; continue; }
      if (/[|;<>]/.test(c) || (c === '&' && (cur !== null || out.length))) break;
      cur = (cur || '') + c;
    }
    if (cur !== null) out.push(cur);
    return out;
  }

  // ---- the list ------------------------------------------------------------

  // Claude Code, Codex, Qwen Code and Copilot CLI draw the same thing: a
  // title, a line to search on, a row per conversation with a marker in front
  // of the highlighted one, the keys at the bottom. Rows are one line (Codex,
  // Copilot) or two with a blank line between.
  const TITLE = /^(Resume|Fork) (?:a previous )?session\b/i;
  const TABS = /\[Sessions\]/; // Copilot
  const MARK = /^(\s*)[❯›]\s+(?=\S)/;
  const AGE = /^((?:\d+\s?\w+ ago)|just now|now|yesterday)\s{2,}(\S.*)$/i;
  const SEARCH = /^(?:⌕\s*|Search:\s*|Filter:\s*(?=\S+$))(.*)$/;
  const HINT = /^(?:type to search|press \/ to search)$/i;

  // lines: the screen, top to bottom.
  // -> null, or {
  //   title   'Resume' | 'Fork'
  //   rows    [{ label, sub, selected }], the ones on the screen
  //   sel     the highlighted one, or -1; line: where it is on the screen
  //   first   how many are above them, or null: it doesn't say
  //   up, down  how many more there are each way; true: some
  //   search  typing filters the list; query: by this
  //   ready   keys that put the highlight in the list first ('' = it is)
  // }
  function parseSessions(lines) {
    const box = (lines || []).map((l) => String(l).replace(/^(\s*)[│┃](.*?)[│┃]?\s*$/, '$1 $2').replace(/\s+$/, ''));
    let top = -1;
    for (let y = box.length - 1; y >= 0 && top < 0; y--) if (TITLE.test(box[y].trim()) || TABS.test(box[y])) top = y;
    if (top < 0) return null;
    const tabs = TABS.test(box[top]);
    const text = (y) => (box[y] || '').trim();
    const foot = box.slice(top + 1).map((l) => l.trim()).filter(Boolean).slice(-6).join(' ');
    if (!/\besc\b|space to preview|\bto navig|enter to commit/i.test(foot)) return null;

    let query = '';
    let search = false;
    let at = top; // the search line, if any: the list is below it
    for (let y = top + 1; y <= Math.min(top + 4, box.length - 1); y++) {
      const m = SEARCH.exec(text(y));
      if (HINT.test(text(y))) { at = y; search = /^type/i.test(text(y)); break; }
      if (!m) continue;
      at = y;
      query = m[1].replace(/▌$/, '').trim();
      search = !/^Filter/.test(text(y)) && !/enter to commit/i.test(foot);
      if (HINT.test(query)) query = '';
      break;
    }
    if (at === top && !tabs) return null;

    const out = { title: /^fork/i.test(text(top)) ? 'Fork' : 'Resume', rows: [], sel: -1, line: -1, first: null, up: 0, down: 0, search, query, ready: '' };
    let mark = -1;
    for (let y = at + 1; y < box.length && mark < 0; y++) if (MARK.test(box[y])) mark = y;
    const RULE = /^[─━]{8,}/;
    if (mark < 0) {
      // Searching in Qwen Code: no highlight until Enter.
      if (!/enter to commit/i.test(foot)) return search && query ? out : null;
      for (let y = at + 1; y < box.length; y++) if (text(y) && !RULE.test(text(y))) { mark = y; break; }
      if (mark < 0) return null;
      out.ready = '\r';
    } else if (/↓ to navigate/.test(foot) && !/space to/i.test(foot)) out.ready = '\x1b[B'; // Claude: on the search line

    const m0 = MARK.exec(box[mark]);
    const col = m0 ? m0[0].length : box[mark].search(/\S/);
    const row = (y) => {
      const l = box[y] || '';
      if (!/^[\s❯›↑↓]*$/.test(l.slice(0, col)) || !/\S/.test(l[col] || '')) return null;
      return { y, text: l.slice(col).trim(), head: l.slice(0, col) };
    };
    const more = (y) => /^([↑↓])\s*(\d+)?\s*more$/.exec(text(y));
    const two = !!row(mark + 1) && !more(mark + 1) && !tabs && (!text(mark + 2) || !!more(mark + 2)) && !AGE.test(row(mark).text);
    const step = two ? 3 : 1;
    const found = [];
    const add = (y, front) => {
      const r = row(y);
      if (!r || more(y) || /^[↑↓] to /.test(text(y))) return false;
      let label = r.text;
      let sub = two ? (row(y + 1) || { text: '' }).text : '';
      const age = AGE.exec(label);
      if (age) { label = age[2]; sub = age[1]; }
      if (tabs) { const c = label.replace(/^[○●◉◐✓✗]\s+/, '').split(/\s{2,}/); label = c[0]; sub = c.slice(1).filter((x) => /\w/.test(x)).join(' · '); }
      if (/↑/.test(r.head)) out.up = true;
      if (/↓/.test(r.head)) out.down = true;
      found[front ? 'unshift' : 'push']({ label, sub, selected: y === mark && !!m0 });
      return true;
    };
    for (let y = mark; y < box.length && !RULE.test(text(y)) && add(y, false); y += step);
    for (let y = mark - step; y > at && !RULE.test(text(y)) && add(y, true); y -= step);
    out.rows = found;
    out.sel = found.findIndex((r) => r.selected);
    if (out.sel >= 0) out.line = mark;

    for (let y = at + 1; y < box.length; y++) {
      const k = more(y);
      if (k) out[k[1] === '↑' ? 'up' : 'down'] = k[2] ? +k[2] : true;
    }
    const n = /(\d+) \/ (\d+) · \d+%/.exec(box.slice(mark).join('\n')); // Codex: the highlighted one, of all
    if (n && out.sel >= 0) { out.up = +n[1] - 1 - out.sel; out.down = +n[2] - out.up - found.length; }
    // The ones that count what they leave out: Claude and Codex. Copilot only
    // draws a scroll bar.
    if (tabs) { if ((lines || []).some((l) => /^\s*┃/.test(l))) out.up = out.down = true; }
    else if (out.up !== true && out.down !== true) out.first = out.up;
    return found.length ? out : null;
  }

  return { startOf, split, parseSessions, SPEC };
});
