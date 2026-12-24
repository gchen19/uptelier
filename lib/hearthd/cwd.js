'use strict';

// Which folder a terminal is in now. A window remembers the folder it was
// opened in; the person or the agent in it then does `cd`, and the file
// browser, a relative path in a reply and the next terminal all mean the new
// one. tmux knows (pane_current_path); this is the same for hearthd:
//
//   Linux    /proc/<pid>/cwd: the program in the foreground, else the shell
//   macOS    one `lsof` for all windows
//   Windows  another process's folder can't be read cheaply, so the shell
//            says it in its prompt, with the escape sequence Windows Terminal
//            uses for the same purpose (OSC 9;9). promptHook() adds that to
//            PowerShell, cmd and Git Bash without touching a profile.
//
// What a prompt says is text in the output, which any program can print (and
// an ssh session prints the folder of another machine). Therefore it is only
// used where the system can't be asked, only for a local folder that exists,
// and it widens nothing: the deny list and the checks of the file browser
// apply to the folder as to any other.

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { NARROW_HOOK } = require('./powershell');

const MAX_PATH = 4096;
const LSOF_TIMEOUT_MS = 3000;

const readlink = (p) => fs.promises.readlink(p).catch(() => null);

// Process group in the foreground of the terminal of `pid`, from
// /proc/<pid>/stat (the name in parentheses may contain anything).
function foregroundGroup(stat) {
  const s = String(stat || '');
  const f = s.slice(s.lastIndexOf(')') + 2).split(' ');
  const g = Number(f[5]);
  return g > 0 ? g : 0;
}

async function linuxCwd(pid) {
  const fg = foregroundGroup(await fs.promises.readFile(`/proc/${pid}/stat`, 'utf8').catch(() => ''));
  for (const p of fg && fg !== pid ? [fg, pid] : [pid]) {
    // Not readable: a program of another user (sudo). Gone: the first program
    // of a pipe. In both cases the shell's own folder is the better answer.
    const dir = await readlink(`/proc/${p}/cwd`);
    if (dir && path.isAbsolute(dir) && !dir.endsWith(' (deleted)')) return dir;
  }
  return null;
}

const run = (bin, args) => new Promise((resolve) => {
  // lsof exits with 1 when one of the processes is gone, and still answers.
  execFile(bin, args, { encoding: 'utf8', timeout: LSOF_TIMEOUT_MS, killSignal: 'SIGKILL', maxBuffer: 1 << 20 }, (_e, out) => resolve(out || ''));
});

// lsof -Fpn: "p<pid>", then "n<folder>" lines. -> Map(pid -> folder)
function parseLsof(out) {
  const res = new Map();
  let pid = 0;
  for (const line of String(out).split('\n')) {
    if (line[0] === 'p') pid = Number(line.slice(1));
    else if (line[0] === 'n' && pid && line[1] === '/' && !res.has(pid)) res.set(pid, line.slice(1));
  }
  return res;
}

async function macCwds(pids, exec = run) {
  const groups = new Map();
  for (const line of (await exec('ps', ['-o', 'pid=,tpgid=', '-p', pids.join(',')])).split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
    if (m && +m[2] > 0) groups.set(+m[1], +m[2]);
  }
  const all = [...new Set([...pids, ...groups.values()])];
  const dirs = parseLsof(await exec('lsof', ['-a', '-d', 'cwd', '-p', all.join(','), '-Fpn']));
  return new Map(pids.map((p) => [p, dirs.get(groups.get(p)) || dirs.get(p) || null]));
}

// The folders of the windows whose first processes are `pids`.
// -> Map(pid -> folder or null); empty where the system can't be asked.
async function liveCwds(pids, { platform = process.platform, exec } = {}) {
  const list = [...new Set(pids.map(Number).filter((p) => p > 0))];
  if (!list.length) return new Map();
  if (platform === 'linux') return new Map(await Promise.all(list.map(async (p) => [p, await linuxCwd(p)])));
  if (platform === 'darwin') return macCwds(list, exec);
  return new Map();
}

// ---- what a prompt reports ------------------------------------------------

// OSC 7 ; file://host/path   and   OSC 9 ; 9 ; path
// -> an absolute local path, or null. Never one on the network: to look at
// \\host\share is to log in there, and a file someone shows with `type` could
// name any host.
function reportedCwd(code, data, { platform = process.platform, hostname = require('os').hostname() } = {}) {
  let p = String(data || '');
  if (p.length > MAX_PATH) return null;
  if (code === 9) {
    if (!p.startsWith('9;')) return null;
    p = p.slice(2).replace(/^"(.*)"$/, '$1');
  } else if (code === 7) {
    const m = /^file:\/\/([^/]*)(\/.*)$/i.exec(p);
    if (!m) return null;
    const host = m[1].toLowerCase();
    if (host && host !== 'localhost' && host !== String(hostname).toLowerCase()) return null;
    try { p = decodeURIComponent(m[2]); } catch (_) { return null; }
    if (platform === 'win32') p = p.replace(/^\/(?=[A-Za-z]:)/, '');
  } else return null;
  if (/[\x00-\x1f\x7f]/.test(p)) return null;
  if (platform === 'win32') {
    if (!/^[A-Za-z]:[\\/]/.test(p)) return null;
    return path.win32.normalize(p);
  }
  return p.startsWith('/') && !p.startsWith('//') ? path.posix.normalize(p) : null;
}

// A window's prompt has named this folder: the window (its `cwd`) follows once
// the folder is known to exist. Only the newest report counts, however long
// the looks take, and a look that failed for a passing reason is repeated.
//
// Windows has been seen to leave such a look unanswered for more than 15 s,
// for a folder that was there (1 of 20 runs on a busy PC; why is not known).
// After a moment the prompt is believed, until an answer says otherwise.
// (Not a look that waits, statSync: a network drive that is gone would hold up
// every terminal.)
function followCwd(w, dir, { stat = fs.promises.stat, retryMs = 500, tries = 4, lateMs = 1000, log = () => {}, all = false } = {}) {
  if (w.asking && w.asking.dir === dir && w.said === dir) return w.asking.done; // the same prompt again
  w.said = dir;
  if (dir === w.cwd && !w.believed) return Promise.resolve();
  if (!w.believed) w.sure = w.cwd;
  const settle = (there) => {
    if (w.said !== dir || w.dead) return;
    if (there) w.cwd = dir; else if (w.believed) w.cwd = w.sure;
    w.believed = false;
  };
  const look = async (left) => {
    const from = Date.now();
    const late = setTimeout(() => {
      log('cwd', w.key, 'no answer yet; going by the prompt');
      if (w.said === dir && !w.dead) { w.cwd = dir; w.believed = true; }
    }, lateMs);
    if (late.unref) late.unref();
    let s = null, err = null;
    try { s = await stat(dir); } catch (e) { err = e.code || e.message; }
    clearTimeout(late);
    const ms = Date.now() - from;
    if (ms >= lateMs) log('cwd', w.key, 'answered after', ms, 'ms');
    if (s) return settle(s.isDirectory());
    // Not here: the prompt of another machine, over ssh.
    const gone = err === 'ENOENT' || err === 'ENOTDIR';
    if (!gone || all) log('cwd', w.key, err);
    if (gone || left <= 1) return settle(false);
    await new Promise((r) => { setTimeout(r, retryMs); });
    return w.said === dir && !w.dead ? look(left - 1) : undefined;
  };
  const asking = { dir, done: null };
  w.asking = asking;
  asking.done = look(tries).finally(() => { if (w.asking === asking) w.asking = null; });
  return asking.done;
}

// ---- making the shell report it -------------------------------------------

// PowerShell. Runs after the profile, so it wraps whatever prompt that set up
// (oh-my-posh, starship, the user's own). The user's prompt is called first,
// while $? and $LASTEXITCODE still belong to the last command, because many
// prompts show them. Without double quotes, so that no quoting on the way to
// the shell can go wrong; not encoded, which virus scanners take for malware.
const POWERSHELL_HOOK = [
  '$global:__HearthbayPrompt = $function:prompt;',
  'function global:prompt {',
  '$p = @(& $global:__HearthbayPrompt);',
  '$l = $executionContext.SessionState.Path.CurrentLocation;',
  '$t = [string]$p[0];',
  // An empty prompt makes PowerShell print this one itself.
  "if (-not $t) { $t = 'PS>' }",
  "if ($l.Provider.Name -eq 'FileSystem') { $t = [string][char]27 + ']9;9;' + $l.ProviderPath + [string][char]27 + '\\' + $t }",
  // Where PSReadLine is not there to do it (powershell.js).
  'if (-not $global:__HearthbayReadLine) { __HearthbayFit }',
  '$t };',
  NARROW_HOOK,
].join(' ');

// Options that leave PowerShell a normal interactive shell. With anything
// else (-Command, -File, one we don't know) it is left alone.
const PLAIN_PS_ARG = /^[-/](?:nol(?:ogo)?|nop(?:rofile)?|sta|mta|login|l)$/i;

const CMD_REPORT = '$E]9;9;$P$E\\';
// Git Bash: `pwd -W` is the folder as Windows writes it, without a program.
const BASH_REPORT = 'printf \'\\033]9;9;%s\\033\\\\\' "$(pwd -W 2>/dev/null)"';

// -> { args, env }: how to start `cmd` so that its prompt says where it is.
// env: only what is added. base: the environment the shell would get.
function promptHook({ cmd, args = [], base = {} }) {
  const name = path.win32.basename(String(cmd || '')).toLowerCase().replace(/\.exe$/, '');
  if (/^(?:powershell|pwsh)(?:-preview)?$/.test(name)) {
    if (!args.every((a) => PLAIN_PS_ARG.test(a))) return { args, env: {} };
    return { args: [...args, '-NoExit', '-Command', POWERSHELL_HOOK], env: {} };
  }
  if (name === 'cmd') {
    const old = base.PROMPT || '$P$G';
    return { args, env: old.includes(']9;9;') ? {} : { PROMPT: CMD_REPORT + old } };
  }
  if (name === 'bash' && !args.includes('-c')) {
    const old = base.PROMPT_COMMAND || '';
    return { args, env: old.includes(']9;9;') ? {} : { PROMPT_COMMAND: old ? `${BASH_REPORT}; ${old}` : BASH_REPORT } };
  }
  return { args, env: {} };
}

module.exports = { liveCwds, reportedCwd, followCwd, promptHook, parseLsof, macCwds, POWERSHELL_HOOK };
