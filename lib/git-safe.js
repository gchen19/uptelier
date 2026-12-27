'use strict';

// Running git in a folder somebody else filled.
//
// A repository's own .git/config can name programs, and git starts them for
// commands that only read: `core.fsmonitor` on every look at the index, a
// filter's `clean` or `process` when a file is compared, a remote's
// `uploadpack` when an object is missing. A clone doesn't bring a config along,
// but an unpacked archive does, and so does a bare repository lying among the
// files of a clone. Looking at such a folder on the phone must not run any of it.
//
// What the owner set up for themselves (~/.gitconfig, the system's) stays in
// force: without Git LFS every large file would look changed.
//
// The configuration is read first and git run after it: somebody who can rewrite
// it in between gets past this. They can already write as the owner.
//
//   command(cwd, args) -> Promise<{ argv, env } | null>
//
// null: the configuration can't be read, so nothing may be run there.

const os = require('os');
const { execFile } = require('child_process');

const BASE = [
  '--no-optional-locks',
  '-c', 'core.fsmonitor=false',
  '-c', `core.hooksPath=${os.devNull}`,
  // A folder that merely looks like a repository isn't one.
  '-c', 'safe.bareRepository=explicit',
];

// Nothing is fetched to answer a question about files on this disk. (The list
// of allowed protocols has one entry, which is none.)
const env = () => ({ ...process.env, GIT_ALLOW_PROTOCOL: 'none', GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0' });

// These never read a file through a filter, so they need no look at the config.
const NO_FILTERS = new Set(['rev-parse', 'symbolic-ref', 'worktree', 'ls-files']);

// `git config --show-scope -z --get-regexp`: scope NUL key [LF value] NUL ...
function parseScoped(text) {
  const f = String(text).split('\0');
  const out = [];
  for (let i = 0; i + 1 < f.length; i += 2) {
    const at = f[i + 1].indexOf('\n');
    out.push({ own: f[i] === 'local' || f[i] === 'worktree', key: at < 0 ? f[i + 1] : f[i + 1].slice(0, at), value: at < 0 ? '' : f[i + 1].slice(at + 1) });
  }
  return out;
}

// What `git lfs install --local` writes: the owner's git-lfs, not a program of
// the repository.
const LFS_ITSELF = /^git-lfs (?:(?:clean|smudge(?: --skip)?) -- %f|filter-process(?: --skip)?)$/;

// The -c options that take back what the repository says about filters: the
// owner's value where there is one, else none. null: it can't be taken back.
function filterOverrides(entries) {
  const theirs = new Map(entries.filter((e) => !e.own).map((e) => [e.key, e.value]));
  // Git LFS runs further programs, named by settings of its own.
  const lfs = entries.some((e) => e.own && e.key.startsWith('lfs.'));
  const own = new Map(entries.filter((e) => e.own).map((e) => [e.key, e.value])); // the last one counts
  const keys = new Set(entries.filter((e) => e.key.startsWith('filter.') && (e.own || lfs)).map((e) => e.key));
  const out = [];
  for (const key of keys) {
    // git splits `-c key=value` at the first "=".
    if (key.includes('=')) return null;
    const none = key.endsWith('.required') ? 'false' : '';
    const keep = !lfs && key.startsWith('filter.lfs.') && LFS_ITSELF.test(own.get(key) || '') ? own.get(key) : !lfs && theirs.has(key) ? theirs.get(key) : none;
    out.push('-c', `${key}=${keep}`);
  }
  return out;
}

const PROGRAMS = '^(filter\\.|lfs\\.(extension|customtransfer|standalonetransferagent|.*\\.standalonetransferagent))';

// scoped: git before 2.26 can't say where a setting is from. Then none is kept.
function overrides(cwd, timeout, scoped = true) {
  return new Promise((resolve) => {
    const child = execFile('git', [...BASE, '-C', cwd, 'config', ...(scoped ? ['--show-scope'] : []), '-z', '--get-regexp', PROGRAMS],
      { encoding: 'utf8', env: env(), windowsHide: true, timeout, killSignal: 'SIGKILL', maxBuffer: 1 << 20 }, (err, out) => {
        if (err && err.code === 129 && scoped) return resolve(overrides(cwd, timeout, false));
        if (err && err.code !== 1) return resolve(null); // 1: no such keys
        resolve(filterOverrides(parseScoped(scoped ? out : String(out).replace(/[^\0]+\0/g, 'local\0$&'))));
      });
    if (child.stdin) { child.stdin.on('error', () => {}); child.stdin.end(); }
  });
}

// args: options of git itself (-c ...), the command, its own options.
function subcommand(args) {
  let i = 0;
  while (args[i] === '-c') i += 2;
  return args[i];
}

async function command(cwd, args, { timeout = 5000 } = {}) {
  let extra = [];
  if (!NO_FILTERS.has(subcommand(args))) {
    extra = await overrides(cwd, timeout);
    if (!extra) return null;
  }
  return { argv: [...BASE, ...extra, '-C', cwd, ...args], env: env() };
}

module.exports = { command, parseScoped, filterOverrides, subcommand };
