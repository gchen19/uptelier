'use strict';

// Moving work between the phone and the computer.
//
//   desktopCommands()  what to type in a terminal on the computer to be in the
//                      same terminal the phone is showing
//   recentSessions()   agent conversations on this computer, started anywhere
//                      (a desktop terminal, VS Code, the phone), so one can be
//                      picked up in a new Hearthbay terminal

const fs = require('fs');
const path = require('path');
const ct = require('./claude-transcript');

const SAFE = /^[A-Za-z0-9_@%+=:,./-]+$/;
const posixQuote = (s) => (SAFE.test(s) ? s : `'${String(s).replace(/'/g, `'\\''`)}'`);
// PowerShell: a quoted program needs the call operator.
const psQuote = (s) => (/^[A-Za-z0-9_@%+=:,./\\-]+$/.test(s) ? s : `'${String(s).replace(/'/g, "''")}'`);

// -> [{ id, label, command, note? }], best first. Commands contain only the
// session name and index (validated by the routes) and this server's own paths.
function desktopCommands({
  engine, session, index, ns, stateDir = null, distro, admin = false, mirror = null,
  platform = process.platform, repo = path.join(__dirname, '..'), node = process.execPath, hearthOnPath = false,
}) {
  const target = `${session}:${index}`;
  const out = [];
  if (engine === 'tmux') {
    out.push({ id: 'tmux', label: 'In any terminal here', command: `tmux attach -t ${posixQuote(target)}`, note: 'Leave with Ctrl-B d. It keeps running.' });
    return out;
  }
  if (engine === 'wsl') {
    out.push({ id: 'wsl', label: 'In PowerShell or Windows Terminal', command: `wsl ${distro ? `-d ${psQuote(distro)} ` : ''}-e tmux attach -t ${psQuote(target)}`, note: 'Leave with Ctrl-B d. It keeps running.' });
    return out;
  }
  const P = platform === 'win32' ? path.win32 : path.posix;
  const q = platform === 'win32' ? psQuote : posixQuote;
  const nsArg = ns && ns !== 'default' && !admin ? ` --ns=${q(ns)}` : '';
  // Only when the server was given a folder of its own: a new terminal looks in
  // the usual one.
  const dirArg = stateDir && !admin ? ` ${q(`--state-dir=${stateDir}`)}` : '';
  const args = `${admin ? ' --admin' : ''}${nsArg}${dirArg} attach ${q(target)}`;
  const script = P.join(repo, 'bin', 'hearth');
  const run = hearthOnPath ? 'hearth' : `${platform === 'win32' && q(node) !== node ? '& ' : ''}${q(node)} ${q(script)}`;
  out.push({
    id: 'hearth', label: platform === 'win32' ? 'In PowerShell or Windows Terminal' : 'In any terminal here',
    command: run + args, note: admin ? 'Asks for the administrator passphrase. Leave with Ctrl-B d.' : 'Leave with Ctrl-B d. It keeps running.',
  });
  if (mirror) out.push({ id: 'mirror', label: 'With tmux, all of them at once', command: `tmux attach -t ${posixQuote(`${mirror}:${index}`)}` });
  return out;
}

// ---- conversations -----------------------------------------------------------

const ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HEAD = 256 * 1024;
const cache = new Map(); // path -> { size, m, cwd, title }

function readHead(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(HEAD);
    return buf.toString('utf8', 0, fs.readSync(fd, buf, 0, HEAD, 0));
  } catch (_) { return ''; } finally { if (fd !== undefined) fs.closeSync(fd); }
}

// Where it runs and what it is about: its folder and its first prompt.
// Sub-agent transcripts and sessions nobody wrote in have no use here.
function describe(file) {
  let cwd = '';
  let title = '';
  let summary = '';
  for (const line of readHead(file).split('\n')) {
    let e;
    try { e = JSON.parse(line); } catch (_) { continue; }
    if (!e || typeof e !== 'object') continue;
    if (e.isSidechain) return null;
    if (!cwd && typeof e.cwd === 'string') cwd = e.cwd;
    if (e.type === 'summary' && typeof e.summary === 'string') summary = e.summary;
    if (!title && e.type === 'user') {
      for (const ev of ct.normalizeEntry(e)) if (ev.k === 'user' && ev.text.trim()) { title = ev.text.replace(/\s+/g, ' ').trim().slice(0, 140); break; }
    }
    if (cwd && title) break;
  }
  return title || summary ? { cwd, title: title || summary } : null;
}

// Claude Code sessions, newest first.
// -> [{ agent, id, cwd, title, mtime, live }]
//   live: written to within the last two minutes, so probably open somewhere.
function recentSessions({ limit = 30, days = 30, env = process.env, now = Date.now() } = {}) {
  const files = [];
  const seen = new Set();
  for (const root of ct.projectsDirs(env)) {
    let dirs = [];
    try { dirs = fs.readdirSync(root, { withFileTypes: true }); } catch (_) { continue; }
    for (const d of dirs) {
      if (!d.isDirectory()) continue;
      let names = [];
      try { names = fs.readdirSync(path.join(root, d.name)); } catch (_) { continue; }
      for (const n of names) {
        if (!n.endsWith('.jsonl') || !ID_RE.test(n.slice(0, -6)) || seen.has(n)) continue;
        const p = path.join(root, d.name, n);
        let st;
        try { st = fs.statSync(p); } catch (_) { continue; }
        if (!st.isFile() || !st.size || now - st.mtimeMs > days * 86400000) continue;
        seen.add(n);
        files.push({ p, id: n.slice(0, -6), m: st.mtimeMs, size: st.size });
      }
    }
  }
  files.sort((a, b) => b.m - a.m);
  const out = [];
  for (const f of files) {
    if (out.length >= limit) break;
    let c = cache.get(f.p);
    // The head never changes once there is a title; before that, look again.
    if (!c || (!c.title && c.size !== f.size)) {
      const d = describe(f.p);
      c = { size: f.size, cwd: d ? d.cwd : '', title: d ? d.title : '' };
      if (cache.size > 2000) cache.clear();
      cache.set(f.p, c);
    }
    if (!c.title) continue;
    out.push({ agent: 'claude', id: f.id, cwd: c.cwd, title: c.title, mtime: Math.round(f.m), live: now - f.m < 120000 });
  }
  return out;
}

// The command that continues `id`, from the configured one ("claude --model
// opus" keeps its flags). The id is checked, so nothing else gets in.
function resumeCommand(cmd, id) {
  if (!ID_RE.test(String(id)) || !/^claude(\s|$)/.test(cmd || '')) return null;
  return cmd.replace(/^claude/, `claude --resume ${id}`);
}

module.exports = { desktopCommands, recentSessions, resumeCommand, posixQuote, psQuote };
