// A program in a terminal that waits for a sign-in in a browser: `aws login`,
// `gh auth login`, an agent's own (#197, #198). Finds the page it wants opened,
// the code to type there, and checks the address that a phone ended on.
//
// Three ways these work:
//   loopback  after the approval the browser is sent to http://127.0.0.1:<port>
//             on the computer. A phone can't reach that; its address can be
//             pasted, and lib/signin-relay.js passes it on.
//   code      the page shows a code, to be pasted into the terminal
//   device    the terminal shows a code, to be typed on the page
//
// Used by the page and by the server, so: no DOM, no I/O. Everything here comes
// from a terminal, that is from anybody. It is matched against, never trusted:
// a command to suggest comes from TOOLS and from nowhere else.
(function (root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.HearthSignin = api;
})(typeof self !== 'undefined' ? self : this, function (root) {
  'use strict';
  const links = () => (typeof module === 'object' && module.exports ? require('./chat-view.js') : root.HearthChat);

  const MAX_URL = 8192;     // a sign-in URL, or an address pasted for one
  const MAX_STATE = 2048;
  const MAX_ROWS = 400;     // how far back a sign-in is looked for
  const MAX_LINE = 20000;   // of one line; chat-view.js reads no more either
  const MAX_FOUND = 40;     // links looked at, from the end
  const JOIN_ROWS = 72;     // rows one URL may be broken over (chat-view.js)
  const NEAR_END = 15;      // lines of text a waiting program may have under it

  // What can't be read off a URL. Data only.
  //   host, path, client  recognise its sign-in page (client: the client_id,
  //                       where the page is shared with other programs)
  //   command             ... or the command line above it
  //   remote              the command that works from another device, or null
  //   devicePage          where its device code is typed
  //   back                the path on 127.0.0.1 that it comes back to, if it does
  //   hosts               'customer': its page can be on any host, a customer's
  //                       own; only then does the command line above say whose it is
  const TOOLS = [
    { id: 'claude', label: 'Claude', host: /^(?:claude\.ai|claude\.com|console\.anthropic\.com|platform\.claude\.com)$/, path: /^\/(?:cai\/)?oauth\/authorize$/, kind: 'code', command: null, remote: null, devicePage: null },
    { id: 'aws', label: 'AWS', host: /^(?:[a-z0-9-]+\.)?signin\.(?:aws\.amazon\.com|amazonaws\.cn|amazonaws-us-gov\.com)$/, path: /^\/v1\/authorize$/, command: /^aws login\b/, remote: 'aws login --remote', devicePage: null, back: '/oauth/callback' },
    { id: 'aws-sso', label: 'AWS SSO', host: /^(?:oidc\.[a-z0-9-]+\.amazonaws\.com(?:\.cn)?|device\.sso\.[a-z0-9-]+\.amazonaws\.com(?:\.cn)?|[a-z0-9-]+\.awsapps\.com)$/, path: null, command: /^aws sso login\b/, remote: 'aws sso login --use-device-code', devicePage: null, hosts: 'customer', back: '/oauth/callback' },
    { id: 'gh', label: 'GitHub', host: /^github\.com$/, path: /^\/login\/device$/, kind: 'device', command: /^gh auth (?:login|refresh)\b/, prompt: /\bPress Enter to open github\.com in your browser/, remote: null, devicePage: 'https://github.com/login/device' },
    { id: 'gcloud-adc', label: 'Google Cloud', host: /^accounts\.google\.com$/, path: null, client: /^764086051850-/, command: /^gcloud auth application-default login\b/, remote: 'gcloud auth application-default login --no-launch-browser', devicePage: null, back: '/' },
    { id: 'gcloud', label: 'Google Cloud', host: /^accounts\.google\.com$/, path: null, client: /^32555940559\./, command: /^gcloud auth login\b/, remote: 'gcloud auth login --no-launch-browser', devicePage: null, back: '/' },
    { id: 'az', label: 'Azure', host: /^login\.microsoftonline\.com$/, path: null, client: /^04b07795-8ddb-461a-bbee-02f9e1bf7b46$/, command: /^az login\b/, remote: 'az login --use-device-code', devicePage: null, back: '/' },
    { id: 'microsoft-device', label: 'Microsoft', host: /^(?:www\.)?microsoft\.com$|^login\.microsoft\.com$/, path: /^\/device(?:login)?$/, kind: 'device', command: null, remote: null, devicePage: 'https://microsoft.com/devicelogin' },
    { id: 'wrangler', label: 'Cloudflare', host: /^dash\.cloudflare\.com$/, path: /^\/oauth2\/(?:auth|device)$/, command: /^(?:npx )?wrangler login\b/, remote: 'wrangler login --device', devicePage: null, back: '/oauth/callback' },
    { id: 'codex', label: 'Codex', host: /^auth\.openai\.com$/, path: /^\/(?:oauth\/authorize|codex\/device)$/, command: /^codex login\b/, remote: 'codex login --device-auth', devicePage: 'https://auth.openai.com/codex/device', back: '/auth/callback' },
  ];
  const toolById = (id) => TOOLS.find((t) => t.id === id) || null;

  // --- one URL ---------------------------------------------------------------
  // Characters no address has as it is written: they hide what it says, or end
  // a line of a request.
  // eslint-disable-next-line no-control-regex
  const HIDDEN = /[\x00-\x20\x7f-\xa0\u00ad\u061c\u115f\u1160\u1680\u180e\u2000-\u200f\u2028-\u202f\u205f-\u206f\u3000\u3164\ufe00-\ufe0f\ufeff\ufff0-\uffff\\]/;
  const LOOP4 = /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/;
  // As the URL parser writes a host -> '::1', '127.x.x.x', 'localhost' or null.
  // The parser has turned "0x7f.1" and "2130706433" into numbers by now; a name
  // that only leads to this machine is not one of these.
  const loopback = (hostname) => (hostname === '[::1]' ? '::1' : hostname === 'localhost' || LOOP4.test(hostname) ? hostname : null);
  const one = (params, name) => { const v = params.getAll(name); return v.length === 1 ? v[0] : null; };
  const plain = (s) => typeof s === 'string' && !!s && s.length <= MAX_STATE && /^[\x20-\x7e]+$/.test(s);

  function callbackOf(raw) {
    if (HIDDEN.test(raw)) return null;
    let u;
    try { u = new URL(raw); } catch (_) { return null; }
    const host = loopback(u.hostname);
    if (u.protocol !== 'http:' || !host || !u.port || u.username || u.password || u.hash) return null;
    return { host, port: Number(u.port), path: u.pathname };
  }

  // -> null, or { url, host, shownHost, kind, state, callback, tool }.
  // host has no port, shownHost has one that isn't 443. Both are what the
  // browser will really connect to, in ASCII ("xn--..."): that is what to show.
  // state: null where the URL has none that can be compared.
  function parseSignin(url) {
    if (typeof url !== 'string' || !url || url.length > MAX_URL || HIDDEN.test(url)) return null;
    let u;
    try { u = new URL(url); } catch (_) { return null; }
    if (u.protocol !== 'https:' || u.username || u.password || !u.hostname || u.href.length > MAX_URL || /^https:\/\/[^/?#]*@/i.test(url)) return null;
    const q = u.searchParams;
    // Twice the same: who reads it decides which one counts, so nobody can say.
    if (['state', 'redirect_uri', 'response_type', 'client_id', 'user_code'].some((k) => q.getAll(k).length > 1)) return null;
    const client = one(q, 'client_id') || '';
    const tool = TOOLS.find((t) => t.host.test(u.hostname) && (!t.path || t.path.test(u.pathname)) && (!t.client || t.client.test(client))) || null;
    const out = { url: u.href, host: u.hostname, shownHost: u.host, kind: null, state: null, callback: null, tool: tool && tool.id };
    const redirect = one(q, 'redirect_uri');
    const state = one(q, 'state');
    if (plain(state)) out.state = state;
    // First of all: is there a code in it, or to be typed there, which signs in
    // somebody else? Whatever else it says, it gets the warning of one.
    // (Not a word anywhere in the path: Azure has the customer's name in it.)
    const page = DEVICE_PAGE.test(u.pathname);
    const device = hasUserCode(u) || (tool && (tool.kind === 'device' || page));
    if (redirect && !device) {
      if (page || /^device\./.test(u.hostname)) return null; // a code is typed there, whatever it says about coming back
      out.callback = callbackOf(redirect);
      if (out.callback) { out.kind = 'loopback'; return out; }
      // To this machine all the same, in a way that can't be passed on.
      let host = '';
      try { host = new URL(redirect).hostname; } catch (_) { return null; } // "urn:ietf:wg:oauth:2.0:oob" (shows a code) has none
      if (loopback(host)) return null;
    }
    // "https://x.awsapps.com/start/#/device?user_code=ABCD-EFGH"
    if (device) out.kind = 'device';
    else if (tool && tool.kind) out.kind = tool.kind;
    else if ((one(q, 'response_type') || '').split(' ').includes('code') && (client || redirect)) out.kind = 'code';
    return out.kind ? out : null;
  }
  const CODE = /^[A-Z0-9]{3,8}(?:-[A-Z0-9]{3,8}){0,2}$/i;
  const DEVICE_PAGE = /\/(?:device|device_?login|device_?auth(?:orization)?)\/?$/i;
  const hashQuery = (u) => new URLSearchParams(u.hash.includes('?') ? u.hash.slice(u.hash.indexOf('?')) : '');
  function userCode(u) {
    const c = one(u.searchParams, 'user_code') || one(hashQuery(u), 'user_code') || '';
    return CODE.test(c) ? c : null;
  }
  // Also one that can't be read.
  const hasUserCode = (u) => [...u.searchParams.keys(), ...hashQuery(u).keys(), ...new URLSearchParams(u.hash.slice(1)).keys()].some((k) => /^user[-_]?code$/i.test(k));

  // --- the address that was pasted -------------------------------------------
  // Is this where the browser was sent after `signin`? It must be the same host,
  // port and path, and carry the same state. -> { ok: true, target: { host,
  // port, pathAndQuery } }, everything but the query from the sign-in itself, or
  // { ok: false, why }.
  function matchCallback(signin, pasted) {
    const no = (why) => ({ ok: false, why });
    if (typeof pasted !== 'string') return no('not-a-url');
    if (pasted.length > MAX_URL) return no('too-long');
    let text = pasted.trim();
    if (!text) return no('not-a-url');
    // Some browsers copy the address without its "http://".
    if (/^(?:localhost|127\.[\d.]{1,12}|\[::1\]):\d/i.test(text)) text = `http://${text}`;
    if (!/^https?:/i.test(text)) return no('not-a-url');
    // eslint-disable-next-line no-control-regex
    if (/[^\x21-\x7e]|[\\#]/.test(text) || /^https?:\/*[^/?]*@/i.test(text)) return no('bad-chars');
    if (!/^https?:\/\/[^/]/i.test(text)) return no('not-a-url');
    let u;
    try { u = new URL(text); } catch (_) { return no('not-a-url'); }
    const host = loopback(u.hostname);
    const want = signin && signin.callback;
    if (!host || !want) return no('not-loopback');
    if (u.protocol !== 'http:') return no('not-a-url');
    if (host !== want.host || Number(u.port || 80) !== want.port) return no('other-port');
    if (u.pathname !== want.path) return no('other-path');
    // Some servers take ";" for "&".
    const q = u.searchParams, loose = new URLSearchParams(u.search.replace(/;/g, '&'));
    if (['state', 'code', 'error'].some((k) => loose.getAll(k).length > 1)) return no('duplicate');
    const state = q.get('state');
    if (!plain(signin.state) || !state) return no('no-state');
    if (state !== signin.state) return no('other-state');
    if (!q.get('code') && !q.get('error')) return no('no-code');
    const pathAndQuery = u.pathname + u.search;
    if (pathAndQuery.length > MAX_URL) return no('too-long');
    return { ok: true, target: { host: want.host, port: want.port, pathAndQuery } };
  }

  // --- a screen --------------------------------------------------------------
  // The URLs in these lines, whole where a program or a narrow screen has
  // broken them, first to last. -> [{ url, line, last, after }]: its rows, and
  // the text behind it on the last one.
  const CUT_HOST = /^(|.*\s)(https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]*)*)$/i;
  function wholeUrls(lines, cols) {
    const L = links();
    const wide = cols > 0 ? cols : Infinity;
    const out = [];
    // A long line of ")" is no URL, and takes the finder a second.
    const readable = (t) => (/\){64}/.test(t) ? '' : t.trimEnd());
    // Rows in one go, those without a URL in reach left out. A line longer than
    // the screen was wrapped by the terminal: it ends where its text ends, and
    // the next line has nothing to do with it.
    const rows = [], at = [];
    const block = (t, i) => { rows.push(t); at.push(i); };
    let reach = -1;
    for (let i = Math.max(0, lines.length - MAX_ROWS); i < lines.length; i++) {
      const t = String(lines[i]).slice(0, MAX_LINE);
      const has = /https?:\/\//i.test(t);
      if (t.length > wide || wide === Infinity) {
        if (has) for (const x of L.findUrls(readable(t))) out.push({ url: x.url, line: i, last: i, after: t.slice(x.to) });
        block('', -1);
        reach = -1;
      } else if (has || i <= reach) {
        block(readable(t), i);
        if (has) reach = i + JOIN_ROWS;
      } else if (rows.length && at[at.length - 1] !== -1) block('', -1);
    }
    // A narrow screen, or an agent that indents what a command prints: the first
    // row ends inside the host, and such a host is never put together there (a
    // link would lead anywhere). Here the host is shown before it is opened, and
    // only a whole sign-in address counts. So such a row is read with a short
    // host and a path in its place, just as long, and gets its own back: by
    // where it stands, for the same text may be printed somewhere, too.
    const STAND_IN = 'https://h/';
    const cut = new Map(); // row -> { from, host }
    for (let r = 0; r < rows.length - 1; r++) {
      const m = CUT_HOST.exec(rows[r]);
      if (!m || !/^\s*[a-z0-9.-]{1,253}[/?:]/i.test(rows[r + 1])) continue;
      if (STAND_IN.length >= m[2].length) continue;
      cut.set(r, { from: m[1].length, host: m[2] });
      rows[r] = m[1] + STAND_IN.padEnd(m[2].length, 'a0');
    }
    let open = []; // the URLs that may go on in the next row: [{ is: one of out, raw, got }]
    const spans = rows.length && wide !== Infinity ? L.linkSpans(rows, wide) : [];
    spans.forEach((row, r) => {
      if (at[r] < 0) { open = []; return; }
      // The row has the next piece of it. (Two can go on in one row: the second
      // began as a value of the first.)
      const from = open.length ? rows[r].search(/\S|$/) : 0;
      open = open.filter((o) => {
        const n = Math.min(o.raw.length - o.got, rows[r].length - from);
        if (n <= 0 || o.is.last !== at[r] - 1 || !o.raw.startsWith(rows[r].slice(from, from + n), o.got)) return false;
        o.got += n;
        o.is.last = at[r];
        o.is.after = rows[r].slice(from + n);
        return true;
      });
      for (const x of row) {
        if (!x.url || !/^https?:\/\//i.test(rows[r].slice(x.from, x.to))) continue;
        const c = cut.get(r), own = c && c.from === x.from ? c.host : '';
        // A stand-in further on: a host of two rows as somebody's value. What
        // was printed is not known any more, so there is nothing to show.
        if (cut.size && x.url.indexOf(STAND_IN, 1) > 0) continue;
        const is = { url: own + x.url.slice(own.length), line: at[r], last: at[r], after: rows[r].slice(x.to) };
        out.push(is);
        open.push({ is, raw: x.url, got: x.to - x.from });
      }
    });
    return out.sort((a, b) => a.line - b.line).slice(-MAX_FOUND);
  }

  // Every sign-in URL in these lines, first to last, whether or not it is still
  // waited for: -> [{ signin, line, last, after }].
  function findSignins(lines, cols) {
    return wholeUrls(lines, cols).map((x) => ({ ...x, signin: parseSignin(x.url) })).filter((x) => x.signin);
  }

  // A code to type on a page: "one-time code: 44CB-B4AD", "enter the code
  // ABCD12345 to", or alone on a line under one that speaks of a code.
  const CODE_WORD = /\bcode\b/i;
  const CODE_HERE = /\b[Cc]ode\b[^A-Z0-9]{1,4}(?:[a-z ]{1,30}[^A-Z0-9a-z]{1,4})?([A-Z0-9]{3,5}(?:-[A-Z0-9]{3,5}){1,2}|(?=[A-Z]*\d)[A-Z0-9]{8,9})(?![\w-])/;
  // Letters only ("enter the code REALCODEX", az): the same as a word in capitals,
  // so only right behind these, and only on the row of the page itself. Not
  // "error code: INTERNAL", and not what stands for a code in instructions.
  const CODE_LETTERS = /(?:\benter (?:the|this) (?:[a-z-]{1,12} )?code:?|(?<!\b(?:error|exit|status|return(?:ed)?|response|http) )\bcode:)\s{1,4}["'`]?(?!(?:PROVIDED|DISPLAYED|DISPLAYS|GENERATED|PRESENTED|FOLLOWING|RECEIVED|YOURCODE|X{8,9})\b)([A-Z]{8,9})(?![\w-])/i;
  // What stands behind the word, where that is a code that can't be read: digits
  // or capitals. On the page's row also a short one, and any word right behind
  // "enter the code" but what a sentence goes on with ("the code expires in").
  const CODE_NEXT = /\b[Cc]ode\b(?:\s{0,4}[:=])?\s{0,4}["'`<[]{0,2}([A-Za-z0-9][\w-]*)/;
  const GOES_ON = /^(?:above|and|as|at|after|again|below|before|by|can|displayed|for|from|has|here|if|in|into|is|it|must|on|once|or|page|printed|provided|sent|should|shown|that|the|then|there|this|to|was|we|when|which|will|with|you|your)$/i;
  function unreadCode(t, own) {
    const m = CODE_NEXT.exec(t);
    if (!m) return false;
    return (m[1].length > 3 && (/\d/.test(m[1]) || /^[A-Z-]+$/.test(m[1]))) || (own && !GOES_ON.test(m[1]) && (/\d|^[A-Z-]+$/.test(m[1]) || /\benter (?:the|this) $/i.test(t.slice(0, m.index))));
  }
  const noUrls = (t) => t.replace(/https?:\/\/\S*/g, '');
  const CODE_ALONE = /^\W{0,4}([A-Z0-9]{3,5}(?:-[A-Z0-9]{3,5}){1,2}|[A-Z0-9]{8,9})\W{0,4}$/;
  // The one nearest to the page: in rows page..to, then upwards as far as `from`.
  // What stands further up may be anybody's: "Error code: ABCD-1234" in a file,
  // or the code of an attempt that was given up. So a row that has one which
  // can't be read ends the way up: none is better than another one's.
  // last: the page's last row.
  function codeNear(text, from, page, to, last = page) {
    const rows = [];
    for (let i = page; i <= Math.min(text.length - 1, to); i++) rows.push(i);
    for (let i = page - 1; i >= Math.max(0, from); i--) rows.push(i);
    let unread = false;
    for (const i of rows) {
      if (i < page && unread) return null;
      const own = i >= page && i <= last;
      if (!CODE_WORD.test(text[i]) && !own) continue;
      const t = noUrls(text[i]);
      const m = CODE_HERE.exec(t);
      if (m) return { code: m[1], line: i };
      if (own) {
        // Its sentence may go on in the next row. (Not another one that is there.)
        const both = i + 1 < text.length ? `${t} ${noUrls(text[i + 1]).trim()}` : t;
        const l = CODE_LETTERS.exec(both);
        if (l && /^[A-Z]+$/.test(l[1]) && (l.index < t.length || /^enter/i.test(l[0]))) return { code: l[1], line: i };
        unread = unread || unreadCode(both, false);
      }
      if (!CODE_WORD.test(t)) continue;
      for (let k = i + 1; k <= i + 3 && k < text.length; k++) {
        const a = CODE_ALONE.exec(text[k].trim());
        if (a) return { code: a[1], line: k };
        if (text[k].trim()) break;
      }
      unread = unread || unreadCode(t, own);
    }
    return null;
  }
  const WANTS_CODE = /\b(?:paste|enter|type|input)\b.{0,60}\b(?:code|token)\b.{0,60}(?:[:>?]\s*$|\bprompted\b|\bhere\b)/i;

  // An agent's message box has a line across above its "❯" and one below. A code
  // pasted there would be a message. The agent's own sign-in page has no line
  // across under its question (lib/fixtures/signin/claude.txt), so a single one
  // is enough to say no: that also finds a box with a draft in it, or one that is
  // cut short, and it doesn't matter what is under the box.
  const ACROSS = /^[\s│┃|]*[╭┌╰└├]?[─━═▀▄┄┅┈┉╌╍]{3}/;
  const BARE = /^[\s│┃|]*[>❯›][\s│┃|]*$/;
  // text: rows without the blank ones; at: the one with the question. It says
  // nothing about other programs: they may draw a frame around their field.
  function atMessageBox(text, at) {
    if (text.slice(at + 1).some((t) => ACROSS.test(t))) return true;
    // The question as the box's footer.
    for (let j = Math.max(2, at - 3); j < at; j++) if (ACROSS.test(text[j]) && BARE.test(text[j - 1]) && ACROSS.test(text[j - 2])) return true;
    return false;
  }

  // The program has ended, or the sign-in has: a prompt after it, or what
  // programs say then.
  const PROMPT_END = /[$#❯➜]$|(?:^|[^\d])%$|^(?:PS )?[A-Z]:\\[^<>|]*>$/;
  const PAGER = /^:$|\(END\)\s*$|^--More--|^lines \d+-\d+|^~$/;
  const DONE = /^\W{0,6}(?:(?:aws|gh|az|npm|error|fatal)\b.{0,12}\berror\b|error:|interrupted\b|success|logged in\b|signed in\b|login (?:successful|succeeded|complete|failed)|authenti(?:cation|on) (?:successful|succeeded|complete|failed)|(?:sign-?in|login|request|code) (?:has )?(?:expired|timed out|cancell?ed|failed|was denied)|you(?: are|'re) (?:now )?(?:logged|signed) in\b|credentials (?:saved|written|stored))|\b(?:now|successfully) (?:logged|signed|authenticated|authorized)\b/i;
  const LOG = /^\W{0,3}(?:\d{4}[-/]\d\d[-/]\d\d|\d\d:\d\d:\d\d|(?:TRACE|DEBUG|INFO|NOTICE|WARN(?:ING)?|ERROR)\b)/;
  // How az (without colors) and PowerShell say what to do: "WARNING: To sign in, ..."
  const WARNING = /^WARN(?:ING)?\b/;
  const EXAMPLE = /your[-_ ]|client_?id|example|placeholder|^x{3,}|^\.{3}|^\$|[{}<>]/i;

  // The command lines above, as far as they are some: "me@pc:~$ aws login",
  // but also "# A title". Not a program's own question, "Paste code here if
  // prompted > ...". The nearest first. -> [{ prompt, command, line }]
  const COMMAND_ROWS = 25;
  function commandsAbove(text, line, rows = COMMAND_ROWS) {
    const out = [];
    for (let i = line - 1; i >= Math.max(0, line - rows); i--) {
      const m = /^(.{0,120}?[$%#❯➜>])\s+(?:!\s*)?(\S.*)$/.exec(text[i]);
      if (m && !WANTS_CODE.test(m[1])) out.push({ prompt: m[1].trim(), command: m[2].slice(0, 300), line: i });
    }
    return out;
  }

  // The row of the nearest one, or -1. A program's own text is all below it.
  function lastCommand(text, line) { const [x] = commandsAbove(text, line); return x ? x.line : -1; }

  // Is this line, whatever stood above it, a shell's prompt with a command:
  // "me@pc:~/x$ ls", "[10:01:15] ~/x (main) % ls", "bash-5.2$ ls", "$ ls"? All in
  // front of the sign has to be what prompts are made of. Not taken for one,
  // because programs that still wait print the same: an indented line ("  $ aws
  // login --remote"), a bare "❯", "➜" or ">" (an agent's input box, a menu), a
  // bare "#" (a title), "50% done".
  const PLACE = /^[[(]?(?:[\w.-]+@[\w.-]+(?::\S*)?|(?:[\w.-]+:)?(?:~|\/(?!\/))\S*)$/; // "me@pc:~", "~/x", "[me@pc"
  const ASIDE = /^(?:\d(?:[\d:.,/-]*\d)?|\[\d[\d:.,/-]*\]|[AP]M|[[(][\w./+*!?-]+[^\w\s()[\]]{0,6}[\])]{1,2}|git:\(\S*|[\w.-]+\])$/; // a time, the last status, a branch, "proj]"
  // git's own prompt has its marks as a word: "(main *=)". One word, here.
  const MARKS = /([[(][\w./+-]{1,100}) ([^\w\s()[\]]{1,6}[\])])/g;
  // Behind a branch without brackets: "main* !1 +2"
  const COUNT = /^[^\w\s]{1,2}\d{1,4}$/;
  function startsCommand(t) {
    if (/^(?:PS )?[A-Z]:\\[^<>|]{0,200}>\s?\S/.test(t) || /^➜ {2}[~\w.-]+ +\S/.test(t)) return true;
    const m = /^(.{0,120}?)([$#%❯>])\s+[^\d\s]/.exec(t);
    if (!m) return false;
    const [, before, sign] = m;
    if (!before) return sign === '$' || sign === '%';
    if (/^\s/.test(before) || (sign === '%' && /\d\s*$/.test(before))) return false;
    const words = before.trim().replace(MARKS, '$1$2').split(/\s+/);
    // "pc$", "bash-5.2$"; with a "#" only those of root ("C# code" is none)
    const shell = !/\s$/.test(before) && (sign === '#' ? /^(?:\w*sh-[\d.]+|root)$/ : /^[\w.-]*\w$/).test(words[words.length - 1]) && '$%#'.includes(sign);
    // "me@mac proj (main) %": a word goes behind a place, and only marks behind that
    const word = (w, i) => PLACE.test(words[i - 1]) && /^[\w./-]+[*+!?=]{0,3}$/.test(w) && words.slice(i + 1).every((x) => /^\W/.test(x));
    const ok = words.every((w, i) => PLACE.test(w) || ASIDE.test(w) || (i > 0 && (/^\W{1,3}$/.test(w) || COUNT.test(w) || word(w, i))) || (shell && i === words.length - 1));
    if (!ok) return false;
    if (sign === '>') return words.some((w) => PLACE.test(w) && /[~/]/.test(w)); // fish: "me@pc ~/x> ls"
    return sign === '$' || sign === '❯' || shell || words.some((w) => PLACE.test(w));
  }
  // Was something else started since? after: the lines under the sign-in at
  // `line`. Either the same prompt again, however far up it was first (the file
  // that was shown may be long), or one that is known by itself, as a prompt
  // with a clock never comes again. Not the bare glyph of an agent's input box,
  // which is there all the time. "==>", "->" and "#" are what tools put in front
  // of their steps: a prompt only within COMMAND_ROWS.
  const STEP = /^(?:[=-]+>|#+)$/;
  function startedSince(text, line, after) {
    if (after.some(startsCommand)) return true;
    const above = commandsAbove(text, line, text.length).filter((x) => !STEP.test(x.prompt) || x.line >= line - COMMAND_ROWS);
    const prompts = [...new Set(above.map((x) => x.prompt))].filter((p) => !/^[❯➜>]$/.test(p));
    return after.some((t) => prompts.some((p) => t === p || t.startsWith(`${p} `)));
  }

  // The sign-in a program on this screen waits for, or null: the last one, and
  // only where nothing says it is over. lines: rows of text, the last one at
  // the bottom; cols: how wide the screen is (0: unknown, then a URL broken over
  // rows is not put together).
  // opts.atPrompt: true where the shell is known to be at its prompt.
  // -> { signin, deviceCode, wantsCode, boxed, wantsEnter, tool, hint, line }
  //   signin      as parseSignin(); null where the page isn't known
  //   deviceCode  to be typed there; wantsCode: a code from there goes here;
  //               wantsEnter: the program goes on after Enter
  //   boxed       only with an agent in front: what is pasted goes into its
  //               message box, not to the question
  //   tool, hint  its TOOLS id, and the command that works from another device
  //   line        the row it starts on
  function findSignin(lines, cols, opts = {}) {
    if (opts.atPrompt === true || !Array.isArray(lines)) return null;
    let end = lines.length;
    while (end > 0 && !String(lines[end - 1]).trim()) end--;
    const first = Math.max(0, end - MAX_ROWS);
    const text = lines.slice(first, end).map((t) => String(t).slice(0, 2000).trimEnd());
    if (!text.length) return null;
    const last = text[text.length - 1];
    if (last.length < 300 && !/:\/\//.test(last) && (PROMPT_END.test(last) || PAGER.test(last.trim()))) return null;

    const found = findSignins(lines.slice(first, end), cols).map((x) => ({ ...x, code: null }));
    // gh names no page, only a code and "github.com".
    for (let i = Math.max(0, text.length - NEAR_END - 5); i < text.length; i++) {
      const t = TOOLS.find((x) => x.prompt && x.prompt.test(text[i]));
      const code = t && codeNear(text, Math.max(i - 4, lastCommand(text, i) + 1), i, i);
      if (code) found.push({ signin: parseSignin(t.devicePage), line: code.line, last: i, after: '', code: code.code });
    }
    found.sort((a, b) => a.last - b.last);

    for (const x of found.reverse()) {
      const { signin } = x;
      const above = commandsAbove(text, x.line);
      const after = text.slice(x.last + 1).filter((t) => t.trim());
      if (after.length > NEAR_END || after.some((t) => DONE.test(t))) return null;
      if (startedSince(text, x.line, after)) return null;
      const log = LOG.test(text[x.line]); // a log that mentions one
      if (log && !(signin.kind === 'device' && WARNING.test(text[x.line]))) continue;
      let q;
      try { q = new URL(signin.url).searchParams; } catch (_) { continue; }
      if (EXAMPLE.test(q.get('client_id') || '') || /(?:^|\.)example\.(?:com|org|net)$/.test(signin.host) || /^(?:xyz|abc|state|random\w*)$/i.test(signin.state || '')) continue; // documentation
      let deviceCode = null, wantsCode = false, boxed = false;
      if (signin.kind === 'device') {
        const near = x.code ? null : codeNear(text, Math.max(x.line - 5, lastCommand(text, x.line) + 1), x.line, x.last + 6, x.last);
        const own = userCode(new URL(signin.url));
        deviceCode = own || x.code || (near && near.code) || null;
        if (!deviceCode) continue;
        // A warning that says what to do has the code with it.
        if (log && !own && !(near && near.line >= x.line && near.line <= x.last)) continue;
      } else {
        // A program prints it on its own, or after "open this:". A sentence that
        // goes on behind it is somebody's text, and one in quotes is code.
        if (/^["'`]|[\p{L}\p{N}]/u.test(x.after)) continue;
        const asks = after.map((t) => WANTS_CODE.test(t)).lastIndexOf(true);
        wantsCode = asks >= 0;
        boxed = wantsCode && atMessageBox(after, asks);
        if (signin.kind === 'code' && !wantsCode) continue;
      }
      // On a host nobody knows, a title "# aws login" above it proves nothing.
      const t = toolById(signin.tool) || (above.length && TOOLS.find((y) => y.hosts === 'customer' && y.command.test(above[0].command))) || null;
      return { signin, deviceCode, wantsCode, boxed, wantsEnter: /\bpress (?:enter|return)\b/i.test(last), tool: t && t.id, hint: signin.kind === 'loopback' && t ? t.remote : null, line: first + x.line };
    }
    return null;
  }

  // For a card that is up while its sign-in can't be found on the screen (an
  // open keyboard leaves few rows, a program redraws): do these lines say that
  // it is over? Only what is under it counts (url: its own), or where it can't
  // be seen, what is under the last command: more is another one's end.
  function isOver(lines, cols, { atPrompt, url } = {}) {
    if (atPrompt === true) return true;
    let end = lines.length;
    while (end > 0 && !String(lines[end - 1]).trim()) end--;
    const text = lines.slice(Math.max(0, end - MAX_ROWS), end).map((t) => String(t).slice(0, 2000).trimEnd());
    if (!text.length) return false;
    const last = text[text.length - 1];
    if (last.length < 300 && !/:\/\//.test(last) && PROMPT_END.test(last)) return true;
    const x = url && findSignins(lines.slice(Math.max(0, end - MAX_ROWS), end), cols).filter((y) => y.signin.url === url).pop();
    const above = x ? null : commandsAbove(text, text.length)[0];
    const from = x ? x.last + 1 : Math.max(text.length - NEAR_END, above ? above.line + 1 : 0, 0);
    // A code goes to whatever runs now: that must not be the next program.
    // (An address goes to its port, and only while its program listens there.)
    if (x && x.signin.kind === 'code' && startedSince(text, x.line, text.slice(from))) return true;
    return text.slice(from).some((t) => DONE.test(t));
  }
  // Does the program at the end of these lines ask for the code of a page?
  function asksCode(lines) {
    return lines.map((t) => String(t).slice(0, 2000).trimEnd()).filter((t) => t).slice(-NEAR_END).some((t) => WANTS_CODE.test(t));
  }

  return { parseSignin, userCode, findSignin, findSignins, isOver, asksCode, atMessageBox, matchCallback, TOOLS, MAX_URL };
});
