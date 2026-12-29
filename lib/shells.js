'use strict';

// Which shells a new terminal can open with, on this machine (Windows
// PowerShell, PowerShell 7, cmd, Git Bash, each WSL distro; bash, zsh, fish...
// elsewhere). Like the tool registry (lib/tools.js), the client only ever
// names an id from the list the server handed it; the command stays here.
//
//   { id, label, cmd, args, syntax, note? }
//   syntax: 'posix' | 'powershell' | 'cmd' | 'other' - how a command line typed into it
//           must be written (lib/agents launch()).
//   wsl:    distro name. The window is a Linux shell, so Windows paths and
//           hook files mean nothing to agents started in it.
//
// Detection only looks (PATH, the filesystem, `wsl -l`): it never starts a
// distro. A stopped WSL VM is listed with a note and boots when the user
// picks it, so a machine whose WSL is off still has every other shell.

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const WSL_LIST_TIMEOUT_MS = 4000;
const REFRESH_MS = 60 * 1000;

function syntaxOf(cmd) {
  const base = path.win32.basename(String(cmd || '')).toLowerCase().replace(/\.exe$/, '');
  if (base === 'powershell' || base === 'pwsh' || base === 'powershell-preview' || base === 'pwsh-preview') return 'powershell';
  if (base === 'cmd') return 'cmd';
  if (['nu', 'xonsh', 'elvish'].includes(base)) return 'other';
  return 'posix';
}

// Look a program up on PATH without running anything.
function which(name, { env = process.env, platform = process.platform, exists = isFile } = {}) {
  const P = platform === 'win32' ? path.win32 : path.posix;
  const raw = env.PATH || env.Path || env.path || '';
  const exts = platform === 'win32' && !/\.[a-z]+$/i.test(name) ? ['.exe', '.cmd', '.bat'] : [''];
  for (const dir of raw.split(P.delimiter)) {
    if (!dir) continue;
    for (const e of exts) {
      const f = P.join(dir.replace(/^"|"$/g, ''), name + e);
      if (exists(f)) return f;
    }
  }
  return null;
}
function isFile(f) {
  try { return fs.statSync(f).isFile(); } catch (_) { return false; }
}

// `wsl.exe -l -v` prints UTF-16LE (UTF-8 with WSL_UTF8=1, which old versions
// ignore). Column titles are localized, the layout isn't: an optional "*",
// the name, the state, the version. docker-desktop's own distros have no
// usable shell.
function parseWslList(buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf));
  let text = b.toString('utf8');
  if (text.includes('\0')) text = b.toString('utf16le');
  const out = [];
  text.replace(/^\ufeff/, '').split(/\r?\n/).slice(1).forEach((line) => {
    const m = /^\s*(\*?)\s*(\S.*?)\s{2,}(\S.*?)\s+([12])\s*$/.exec(line.replace(/\0/g, ''));
    if (!m || /^docker-desktop(-data)?$/i.test(m[2])) return;
    out.push({ name: m[2], isDefault: !!m[1], running: /^running$/i.test(m[3]), state: m[3], version: +m[4] });
  });
  return out.sort((x, y) => (y.isDefault ? 1 : 0) - (x.isDefault ? 1 : 0));
}

function wslExe(env = process.env) {
  return env.HEARTHBAY_WSL || path.win32.join(env.SystemRoot || 'C:\\Windows', 'System32', 'wsl.exe');
}

function listWsl({ env = process.env, exists = isFile, run = execFile } = {}) {
  const exe = wslExe(env);
  if (!exists(exe)) return Promise.resolve([]);
  return new Promise((resolve) => {
    run(exe, ['-l', '-v'], { encoding: 'buffer', timeout: WSL_LIST_TIMEOUT_MS, windowsHide: true, env: { ...env, WSL_UTF8: '1' } },
      (err, stdout) => resolve(err ? [] : parseWslList(stdout)));
  });
}

const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'x';

async function detectWindows({ env, exists, run }) {
  const W = path.win32;
  const root = env.SystemRoot || 'C:\\Windows';
  const list = [];
  const ps5 = W.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  list.push({ id: 'powershell', label: 'Windows PowerShell', cmd: exists(ps5) ? ps5 : 'powershell.exe', args: ['-NoLogo'], syntax: 'powershell' });
  const pwsh = which('pwsh', { env, platform: 'win32', exists })
    || [env.ProgramFiles, env.ProgramW6432].filter(Boolean).map((d) => W.join(d, 'PowerShell', '7', 'pwsh.exe')).find(exists);
  if (pwsh) list.push({ id: 'pwsh', label: 'PowerShell 7', cmd: pwsh, args: ['-NoLogo'], syntax: 'powershell' });
  list.push({ id: 'cmd', label: 'Command Prompt', cmd: env.ComSpec || W.join(root, 'System32', 'cmd.exe'), args: [], syntax: 'cmd' });
  // Git for Windows' bash. Not "whatever bash is on PATH": that is usually
  // System32\bash.exe, which is WSL.
  const git = which('git', { env, platform: 'win32', exists });
  const gitRoots = [
    git && W.resolve(W.dirname(git), '..'),
    env.ProgramFiles && W.join(env.ProgramFiles, 'Git'),
    env['ProgramFiles(x86)'] && W.join(env['ProgramFiles(x86)'], 'Git'),
    env.LOCALAPPDATA && W.join(env.LOCALAPPDATA, 'Programs', 'Git'),
  ].filter(Boolean);
  const gitBash = gitRoots.map((d) => W.join(d, 'bin', 'bash.exe')).find(exists);
  if (gitBash) list.push({ id: 'git-bash', label: 'Git Bash', cmd: gitBash, args: ['--login', '-i'], syntax: 'posix' });
  for (const d of await listWsl({ env, exists, run })) {
    list.push({
      id: `wsl-${slug(d.name)}`, label: `WSL: ${d.name}`, cmd: wslExe(env), args: ['-d', d.name],
      syntax: 'posix', wsl: d.name, note: d.running ? '' : 'not running, starts when opened',
    });
  }
  return list;
}

const UNIX_LABELS = { bash: 'bash', zsh: 'zsh', fish: 'fish', sh: 'sh', pwsh: 'PowerShell 7', nu: 'Nushell', ksh: 'ksh' };

async function detectUnix({ env, exists }) {
  const list = [];
  const have = new Set();
  const add = (cmd) => {
    const base = path.posix.basename(cmd);
    if (have.has(base)) return;
    have.add(base);
    const syntax = syntaxOf(cmd);
    // Login shells, as tmux and every terminal app on macOS start them:
    // otherwise PATH additions made in the profile (Homebrew, npm) are missing.
    const args = syntax === 'powershell' ? ['-NoLogo'] : ['bash', 'zsh', 'fish', 'ksh'].includes(base) ? ['-l'] : [];
    list.push({ id: slug(base), label: UNIX_LABELS[base] || base, cmd, args, syntax });
  };
  if (env.SHELL && exists(env.SHELL)) add(env.SHELL);
  for (const n of ['zsh', 'bash', 'fish', 'nu', 'pwsh']) {
    const f = which(n, { env, platform: 'linux', exists })
      || ['/bin/', '/usr/bin/', '/usr/local/bin/', '/opt/homebrew/bin/'].map((d) => d + n).find(exists);
    if (f) add(f);
  }
  if (!list.length) add('/bin/sh');
  return list;
}

// HEARTHBAY_SHELLS: JSON { id: { label, cmd, args } }, merged over what was
// found ("cmd": null hides one). Throws on malformed input.
const ID_RE = /^[a-z0-9][a-z0-9_-]*$/i;
function applyConfig(list, raw) {
  const src = raw == null ? '' : String(raw).trim();
  if (!src) return list;
  let parsed;
  try { parsed = JSON.parse(src); } catch (e) { throw new Error(`HEARTHBAY_SHELLS is not valid JSON: ${e.message}`); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('HEARTHBAY_SHELLS must be a JSON object of { id: { label, cmd, args } }');
  const byId = new Map(list.map((s) => [s.id, s]));
  for (const [id, spec] of Object.entries(parsed)) {
    if (!ID_RE.test(id)) throw new Error(`HEARTHBAY_SHELLS: invalid shell id "${id}"`);
    if (spec === null || (spec && spec.cmd === null)) { byId.delete(id); continue; }
    const old = byId.get(id) || {};
    const cmd = spec.cmd ? String(spec.cmd) : old.cmd;
    if (!cmd) throw new Error(`HEARTHBAY_SHELLS: "${id}" has no cmd`);
    const args = Array.isArray(spec.args) ? spec.args.map(String) : (spec.cmd ? [] : old.args || []);
    byId.set(id, { ...old, id, label: spec.label ? String(spec.label) : old.label || id, cmd, args, syntax: spec.cmd ? syntaxOf(cmd) : old.syntax || syntaxOf(cmd) });
  }
  return [...byId.values()];
}

async function detectShells({ platform = process.platform, env = process.env, exists = isFile, run = execFile } = {}) {
  const found = platform === 'win32' ? await detectWindows({ env, exists, run }) : await detectUnix({ env, exists });
  return applyConfig(found, env.HEARTHBAY_SHELLS);
}

// The list, re-detected at most once a minute (WSL distros come and go).
class ShellRegistry {
  constructor(opts = {}) {
    this.opts = opts;
    this.at = 0;
    this.shells = [];
    this.pending = null;
    this.warned = '';
  }

  async list({ fresh = false } = {}) {
    if (!fresh && this.at && Date.now() - this.at < REFRESH_MS) return this.shells;
    if (!this.pending) {
      this.pending = detectShells(this.opts).catch((e) => {
        if (this.warned !== e.message) { this.warned = e.message; console.warn(`Shells: ${e.message}; using what was found`); }
        const env = { ...(this.opts.env || process.env) };
        delete env.HEARTHBAY_SHELLS;
        return detectShells({ ...this.opts, env });
      }).then((s) => { this.shells = s; this.at = Date.now(); return s; })
        .finally(() => { this.pending = null; });
    }
    return this.pending;
  }

  async get(id) {
    if (typeof id !== 'string') return null;
    return (await this.list()).find((s) => s.id === id) || null;
  }
}

// What the client may see: never commands.
const publicShells = (list) => list.map((s) => ({ id: s.id, label: s.label, ...(s.note ? { note: s.note } : {}), ...(s.admin ? { admin: true } : {}), ...(s.wsl ? { wsl: true } : {}) }));

module.exports = { detectShells, ShellRegistry, publicShells, parseWslList, listWsl, applyConfig, syntaxOf, which };
