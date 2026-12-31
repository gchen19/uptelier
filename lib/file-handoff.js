'use strict';

// Handing files from one agent session to another, on another machine, through
// the git remote both can reach (bin/handoff, docs/handoff.md).
//
// A handoff is one commit without a parent, on a branch of its own:
//   handoff.json     { v, code, files: [{ name, size, sha256 }], note, from, keep, at }
//   files/<name>     the bytes, as they were
// The receiver checks the sums and deletes the branch.
//
// The branch is under "claude/" because Claude's cloud machines may refuse a
// push to anything else. They may refuse to delete a branch too, so the sender
// never has to.
//
// Nothing here touches the working tree, the index or the history of the
// repository it runs in: objects go through a temporary folder. It needs git
// and Node only, so that it runs in a checkout without node_modules.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');

const PREFIX = 'claude/handoff-';
const MAX_FILE = 100 * 1024 * 1024; // GitHub refuses more
const MAX_MANIFEST = 256 * 1024;
const CODE = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?-[0-9a-f]{4}$/;

class HandoffError extends Error {}
const fail = (msg) => { throw new HandoffError(msg); };

// A name both sides can write as one file in one folder, Windows included.
function validName(n) {
  return typeof n === 'string' && n.length > 0 && Buffer.byteLength(n) <= 200 && !/[\\/:*?"<>|\u0000-\u001f\u007f]/.test(n)
    && !/[. ]$/.test(n) && !/^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(n);
}
// Text from the other side, safe to print in a terminal.
const plain = (s, max = 4000) => (typeof s === 'string' ? s.replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, ' ').trim().slice(0, max) : '');

function slug(s) {
  return String(s).toLowerCase().replace(/\.[a-z0-9.]{1,8}$/, '').replace(/[^a-z0-9]+/g, '-').slice(0, 30).replace(/^-+|-+$/g, '') || 'files';
}
// What someone may paste: the code, or the branch it stands for.
function readCode(s) {
  const c = String(s || '').trim().replace(/^(?:refs\/heads\/)?claude\/handoff-/, '');
  if (!CODE.test(c)) fail(`"${plain(String(s), 80)}" is not a handoff code (they look like bundle-7f3a)`);
  return c;
}
const size = (n) => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);

// ---- git ---------------------------------------------------------------------

function git(repo, args, { input, env, ok = false } = {}) {
  const r = spawnSync('git', args, { cwd: repo.dir, input, env: { ...process.env, ...repo.env, ...env }, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, windowsHide: true });
  if (r.error) fail(r.error.code === 'ENOENT' ? 'git is not installed' : r.error.message);
  if (r.status && !ok) fail(`git ${args.find((a) => !a.startsWith('-') && !a.includes('=')) || ''} failed: ${clean(r.stderr || '').trim() || `exit ${r.status}`}`);
  return ok ? r : r.stdout.trim();
}
// No password or token of a remote's address in what is printed.
const clean = (s) => s.replace(/(https?:\/\/)[^/@\s]+@/g, '$1');

// Work in the repository at `cwd`, with new objects in a folder that goes away.
async function withRepo({ cwd, remote }, run) {
  const top = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd, encoding: 'utf8', windowsHide: true });
  if (top.error) fail(top.error.code === 'ENOENT' ? 'git is not installed' : top.error.message);
  if (top.status) fail('run this inside a clone of the repository that carries the handoff');
  const repo = { dir: top.stdout.trim(), env: { GIT_TERMINAL_PROMPT: '0' }, remote };
  const url = git(repo, ['remote', 'get-url', remote], { ok: true });
  if (url.status) fail(`this repository has no remote "${plain(remote, 80)}" (--remote names another)`);
  repo.url = clean(url.stdout.trim());
  const objects = path.resolve(repo.dir, git(repo, ['rev-parse', '--git-path', 'objects']));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-'));
  const alt = process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES;
  repo.tmp = tmp;
  repo.env.GIT_OBJECT_DIRECTORY = path.join(tmp, 'objects');
  repo.env.GIT_ALTERNATE_OBJECT_DIRECTORIES = [objects, alt].filter(Boolean).join(path.delimiter);
  fs.mkdirSync(repo.env.GIT_OBJECT_DIRECTORY);
  try { return await run(repo); } finally { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }); }
}

function remoteSha(repo, code) {
  const out = git(repo, ['ls-remote', '--refs', repo.remote, `refs/heads/${PREFIX}${code}`]);
  const m = /^([0-9a-f]{40,64})\t/.exec(out);
  return m ? m[1] : null;
}
// Why a push was refused, in one line. Claude's cloud machines answer a
// deletion with a 403, under four lines of git's own.
function refusal(stderr, status) {
  if (/\b403\b/.test(stderr)) return 'this machine is not allowed to';
  const lines = clean(stderr || '').split('\n').map((l) => plain(l, 300)).filter(Boolean);
  return lines.find((l) => /rejected|denied|refus|prohibited/i.test(l)) || lines.pop() || `exit ${status}`;
}
// Only the commit that was looked at: never someone's newer one.
function deleteBranch(repo, code, sha) {
  const ref = `refs/heads/${PREFIX}${code}`;
  const r = git(repo, ['push', '--quiet', `--force-with-lease=${ref}:${sha}`, repo.remote, `:${ref}`], { ok: true });
  return r.status ? refusal(r.stderr, r.status) : '';
}

function sha256(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(file).on('error', reject).on('data', (d) => h.update(d)).on('end', () => resolve(h.digest('hex')));
  });
}

// ---- send ----------------------------------------------------------------------

// -> { code, branch, url, files }
async function send(paths, { cwd = process.cwd(), remote = 'origin', name = '', note = '', keep = false, from = null } = {}) {
  if (!paths.length) fail('name at least one file to send');
  const files = [];
  for (const p of paths) {
    const full = path.resolve(cwd, p);
    let st;
    try { st = fs.statSync(full); } catch (_) { fail(`no such file: ${p}`); }
    if (st.isDirectory()) fail(`${p} is a folder: zip it first, then send the zip`);
    if (!st.isFile()) fail(`${p} is not a file`);
    if (st.size > MAX_FILE) fail(`${p} is ${size(st.size)}. GitHub takes no file over 100 MB: split it, or use cloud storage`);
    const base = path.basename(full);
    if (!validName(base)) fail(`"${plain(base, 200)}" can't be a file name on every system: rename it first`);
    if (files.some((f) => f.name.toLowerCase() === base.toLowerCase())) fail(`two of the files are called ${base}`);
    files.push({ full, name: base, size: st.size });
  }
  return withRepo({ cwd, remote }, async (repo) => {
    const code = `${slug(name || files[0].name)}-${crypto.randomBytes(2).toString('hex')}`;
    const branch = PREFIX + code;
    const env = { GIT_INDEX_FILE: path.join(repo.tmp, 'index') };
    const add = (blob, to) => git(repo, ['update-index', '--add', '--cacheinfo', `100644,${blob},${to}`], { env });
    for (const f of files) {
      f.sha256 = await sha256(f.full);
      // The bytes as they are: no line end conversion, no LFS.
      add(git(repo, ['hash-object', '-w', '--no-filters', '--', f.full]), `files/${f.name}`);
    }
    const manifest = {
      v: 1, code, files: files.map((f) => ({ name: f.name, size: f.size, sha256: f.sha256 })),
      note: plain(note), from, keep: !!keep, at: new Date().toISOString(),
    };
    add(git(repo, ['hash-object', '-w', '--stdin'], { input: `${JSON.stringify(manifest, null, 2)}\n` }), 'handoff.json');
    const tree = git(repo, ['write-tree'], { env });
    // Not the user's name and address: this commit is a parcel, not work.
    const who = { GIT_AUTHOR_NAME: 'handoff', GIT_AUTHOR_EMAIL: 'handoff@localhost', GIT_COMMITTER_NAME: 'handoff', GIT_COMMITTER_EMAIL: 'handoff@localhost' };
    const commit = git(repo, ['commit-tree', tree, '-m', `Handoff ${code}`], { env: who });
    const ref = `refs/heads/${branch}`;
    // By address, not by name: pushed to a remote's name, git would keep a
    // refs/remotes/... here for a commit whose objects are about to go. A newer
    // git (2.56) knows the remote by its address too: then that is taken away.
    const to = git(repo, ['remote', 'get-url', '--push', remote]);
    git(repo, ['push', '--quiet', `--force-with-lease=${ref}:`, to, `${commit}:${ref}`]);
    const kept = git(repo, ['for-each-ref', `--points-at=${commit}`, '--format=%(refname)', 'refs/remotes'], { ok: true });
    for (const r of String(kept.stdout || '').split('\n').filter(Boolean)) git(repo, ['update-ref', '-d', r], { ok: true });
    return { code, branch, url: repo.url, files: manifest.files };
  });
}

// ---- receive -------------------------------------------------------------------

// Written on another machine: nothing in it is taken on trust.
function readManifest(text) {
  let m;
  try { m = JSON.parse(text); } catch (_) { fail('this handoff has no readable list of its files'); }
  if (!m || m.v !== 1 || !Array.isArray(m.files) || !m.files.length) fail('this handoff was made by another version: update both sides');
  const seen = new Set();
  for (const f of m.files) {
    if (!f || !validName(f.name) || !/^[0-9a-f]{64}$/.test(f.sha256) || seen.has(f.name.toLowerCase())) fail('this handoff lists a file that can\'t be written here');
    seen.add(f.name.toLowerCase());
  }
  return m;
}

function writeBlob(repo, spec, to) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    const p = spawn('git', ['cat-file', 'blob', spec], { cwd: repo.dir, env: { ...process.env, ...repo.env }, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    const out = fs.createWriteStream(to, { flags: 'wx' });
    let code = null, written = false;
    const done = () => { if (code !== null && written) (code ? reject(new HandoffError(`${path.basename(to)} is missing from the handoff`)) : resolve(h.digest('hex'))); };
    p.on('error', reject);
    out.on('error', reject);
    p.stdout.on('data', (d) => h.update(d));
    p.stdout.pipe(out);
    p.on('close', (c) => { code = c === null ? 1 : c; done(); });
    out.on('close', () => { written = true; done(); });
  });
}

// Programs that unpack `file` into the folder `to`, best first. They all keep
// names with ".." in them inside the folder, or refuse them.
function unpackers(file, to, platform = process.platform) {
  // By its path: a Git Bash has a tar of its own first, which can't read zips.
  const winTar = path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
  const tar = [platform === 'win32' ? winTar : 'tar', ['-xf', file, '-C', to]];
  if (!/\.zip$/i.test(file)) return [tar];
  if (platform === 'win32') return [tar];
  return [['unzip', ['-q', file, '-d', to]], ['bsdtar', ['-xf', file, '-C', to]], ['python3', ['-I', '-m', 'zipfile', '-e', file, to]], ...(platform === 'darwin' ? [tar] : [])];
}
const ARCHIVE = /(?!^)\.(?:zip|tar|tgz|tar\.gz)$/i;
// -> why not, or ''
function unpack(file, to) {
  fs.mkdirSync(to);
  let why = 'no program to unpack it with';
  for (const [cmd, args] of unpackers(file, to)) {
    const r = spawnSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    if (r.error && r.error.code === 'ENOENT') continue;
    // unzip says 1 for a warning, with everything unpacked.
    if (!r.error && (r.status === 0 || (cmd === 'unzip' && r.status === 1))) return '';
    why = r.error ? r.error.message : plain(r.stderr, 300) || `exit ${r.status}`;
    break;
  }
  fs.rmSync(to, { recursive: true, force: true });
  return why;
}

// -> { code, dir, files: [{ name, size, sha256, unpacked?, problem? }], note, from, kept, problem }
//    kept: the branch is still there on purpose; problem: it is, but shouldn't be
async function receive(given, { cwd = process.cwd(), remote = 'origin', to = '', keep = false, extract = true } = {}) {
  const code = readCode(given);
  return withRepo({ cwd, remote }, async (repo) => {
    const dir = to ? path.resolve(cwd, to) : path.join(repo.dir, 'handoff', code);
    if (fs.existsSync(dir)) fail(`${dir} is there already: remove it, or choose another folder with --to`);
    const sha = remoteSha(repo, code);
    if (!sha) fail(`no handoff ${code} on ${repo.url}. It may have been picked up already, or sent through another repository`);
    // --refmap= and no FETCH_HEAD: nothing may point at objects that go away.
    git(repo, ['-c', 'gc.auto=0', '-c', 'maintenance.auto=false', 'fetch', '--quiet', '--no-tags', '--no-write-fetch-head', '--refmap=', remote, `refs/heads/${PREFIX}${code}`]);
    const len = Number(git(repo, ['cat-file', '-s', `${sha}:handoff.json`]));
    if (!(len <= MAX_MANIFEST)) fail('this handoff has no readable list of its files');
    const m = readManifest(git(repo, ['cat-file', 'blob', `${sha}:handoff.json`]));
    // Beside its place and renamed at the end: a folder that is there is whole.
    const part = `${dir}.part`;
    fs.rmSync(part, { recursive: true, force: true });
    fs.mkdirSync(part, { recursive: true });
    const files = [];
    try {
      // In the repository's own folder, git is not to see any of it.
      if (!to) fs.writeFileSync(path.join(part, '.gitignore'), '*\n');
      for (const f of m.files) {
        const at = path.join(part, f.name);
        if (!to && f.name === '.gitignore') fs.rmSync(at);
        if (await writeBlob(repo, `${sha}:files/${f.name}`, at) !== f.sha256) fail(`${f.name} did not arrive as it was sent. The handoff is still there: try again`);
        const out = { name: f.name, size: fs.statSync(at).size, sha256: f.sha256 };
        if (extract && ARCHIVE.test(f.name)) {
          const folder = f.name.replace(ARCHIVE, '');
          if (m.files.some((x) => x.name.toLowerCase() === folder.toLowerCase())) out.problem = `there is a file called ${folder} too`;
          else out.problem = unpack(at, path.join(part, folder));
          if (!out.problem) out.unpacked = folder;
        }
        files.push(out);
      }
      fs.renameSync(part, dir);
    } catch (e) { fs.rmSync(part, { recursive: true, force: true }); throw e; }
    const kept = keep || m.keep === true;
    const problem = kept ? '' : deleteBranch(repo, code, sha);
    const f = m.from && typeof m.from === 'object' ? m.from : {};
    return { code, dir, files, note: plain(m.note), from: { agent: plain(f.agent, 40), id: plain(f.id, 80), message: plain(f.message, 80) }, kept, problem };
  });
}

async function list({ cwd = process.cwd(), remote = 'origin' } = {}) {
  return withRepo({ cwd, remote }, async (repo) => git(repo, ['ls-remote', '--refs', remote, `refs/heads/${PREFIX}*`]).split('\n')
    .map((l) => l.split(`\trefs/heads/${PREFIX}`)[1]).filter((c) => c && CODE.test(c)));
}
async function drop(given, { cwd = process.cwd(), remote = 'origin' } = {}) {
  const code = readCode(given);
  return withRepo({ cwd, remote }, async (repo) => {
    const sha = remoteSha(repo, code);
    if (!sha) fail(`no handoff ${code} on ${repo.url}`);
    const why = deleteBranch(repo, code, sha);
    if (why) fail(`${PREFIX}${code} could not be deleted: ${why}`);
    return code;
  });
}

// ---- which session is this? --------------------------------------------------------

// The session of the agent that runs this command, by what the agent tells its
// commands, or else by Uptelier's record of the terminal.
// -> [{ agent, id, message }]. message: the id other Claude sessions can send a
//    message to, '' if there is none. More than one: an agent started by
//    another one inherits what that one was told.
function sessions(env = process.env) {
  const agents = require('./agents');
  const { remoteIdOf, remoteId } = agents.AGENTS.claude;
  const out = [];
  const add = (agent, id, message = '') => { if (typeof id === 'string' && /^[\w.-]{4,100}$/.test(id)) out.push({ agent, id, message }); };
  const claude = env.CLAUDE_CODE_SESSION_ID;
  if (claude) add('claude', claude, remoteId(env.CLAUDE_CODE_REMOTE_SESSION_ID) || remoteIdOf(claude, env));
  add('codex', env.CODEX_SESSION_ID || env.CODEX_THREAD_ID);
  add('opencode', env.OPENCODE_SESSION_ID);
  if (!out.length) {
    const file = require('../scripts/hooks/session-notify').keyFile(env);
    const r = file && agents.readRecord([file], env);
    if (r && r.agent && r.rec) add(r.agent, r.rec.session_id, r.agent === 'claude' ? remoteIdOf(r.rec.session_id, env) : '');
  }
  return out;
}

// ---- the command -------------------------------------------------------------------

const USAGE = `Hand files to an agent session on another machine, through this repository's remote.

  handoff send <file>...     push them to a branch of their own, print the code
      --name <word>          what the code starts with (default: the first file's name)
      --note <text>          what to do with them, shown to the receiver
      --keep                 for more than one receiver: leave the branch there
  handoff receive <code>     fetch, check and unpack them, delete the branch
      --to <folder>          where to (default: handoff/<code>, ignored by git)
      --keep                 leave the branch there
      --no-unpack            leave archives packed
  handoff ls                 what is waiting
  handoff drop <code>        delete one unread
  handoff id                 the session ID of the agent that runs this

  --remote <name>            another remote than origin
  --json                     for programs`;

function parse(argv) {
  const [cmd, ...rest] = argv;
  const o = { args: [], keep: false, extract: true, json: false };
  const value = { '--name': 'name', '--note': 'note', '--to': 'to', '--remote': 'remote' };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    const eq = /^(--[a-z-]+)=([\s\S]*)$/.exec(a);
    const flag = eq ? eq[1] : a;
    if (a === '--') { o.args.push(...rest.slice(i + 1)); break; }
    if (Object.hasOwn(value, flag)) {
      const v = eq ? eq[2] : rest[++i];
      if (!v) throw new UsageError(`${flag} needs a value`);
      if (flag === '--remote' && v.startsWith('-')) throw new UsageError(`${v} is not a remote`);
      o[value[flag]] = v;
    } else if (a === '--keep') o.keep = true;
    else if (a === '--no-unpack') o.extract = false;
    else if (a === '--json') o.json = true;
    else if (a.startsWith('-')) throw new UsageError(`unknown option: ${a}`);
    else o.args.push(a);
  }
  return { cmd, o };
}
class UsageError extends Error {}

const idText = (s) => `${s.agent} ${s.message || s.id}`;

async function main(argv, { cwd = process.cwd(), env = process.env, say = (s) => process.stdout.write(`${s}\n`) } = {}) {
  const { cmd, o } = parse(argv);
  if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') { say(USAGE); return; }
  const opt = { cwd, remote: o.remote, name: o.name, note: o.note, to: o.to, keep: o.keep, extract: o.extract };
  const one = () => { if (o.args.length !== 1) throw new UsageError(`handoff ${cmd} takes one code`); return o.args[0]; };
  if (cmd === 'send') {
    if (!o.args.length) throw new UsageError('handoff send takes at least one file');
    const me = sessions(env);
    const r = await send(o.args, { ...opt, from: me.length === 1 ? me[0] : null });
    if (o.json) { say(JSON.stringify(r)); return; }
    say(`Sent ${r.files.map((f) => `${f.name} (${size(f.size)})`).join(', ')}`);
    say(`Code: ${r.code}`);
    say(`To pick it up, in a clone of ${r.url}:`);
    say(`  node bin/handoff receive ${r.code}`);
    say('Whoever can read that repository can read this until it is picked up.');
  } else if (cmd === 'receive') {
    const r = await receive(one(), opt);
    if (o.json) { say(JSON.stringify(r)); return; }
    say(`Received in ${r.dir}`);
    for (const f of r.files) say(`  ${f.name} (${size(f.size)}, checked)${f.unpacked ? `, unpacked in ${f.unpacked}${path.sep}` : f.problem ? `, not unpacked: ${f.problem}` : ''}`);
    if (r.from.id) say(`From: ${idText(r.from)}`);
    if (r.note) say(`Note from the sender: ${r.note}`);
    if (r.kept) say(`Still there for others. When all have it: node bin/handoff drop ${r.code}`);
    else if (r.problem) {
      say(`Its branch could not be deleted from here: ${r.problem}. On another machine, in a clone of the repository:`);
      say(`  git push ${o.remote || 'origin'} --delete ${PREFIX}${r.code}`);
    }
  } else if (cmd === 'ls') {
    const l = await list(opt);
    if (o.json) say(JSON.stringify(l)); else say(l.length ? l.join('\n') : 'Nothing is waiting.');
  } else if (cmd === 'drop') say(`Deleted ${await drop(one(), opt)}`);
  else if (cmd === 'id') {
    const l = sessions(env);
    if (o.json) { say(JSON.stringify(l)); return; }
    if (!l.length) fail('no agent says which session this is. Uptelier shows it under Name and details, for the agents it runs');
    for (const s of l) {
      say(`${s.agent} session: ${s.id}`);
      if (s.message) say(`  for a message from another Claude session: ${s.message}`);
      else if (s.agent === 'claude') say('  no message from another machine reaches it: turn on Remote Control with /remote-control');
    }
    if (l.length > 1) say('More than one: an agent started by another sees both. Yours is the one you are.');
  } else throw new UsageError(`unknown command: ${plain(cmd, 80)}`);
}

function run(argv = process.argv.slice(2)) {
  main(argv).catch((e) => {
    process.stderr.write(`handoff: ${e.message}\n`);
    if (e instanceof UsageError) process.stderr.write(`\n${USAGE}\n`);
    process.exitCode = e instanceof UsageError ? 2 : 1;
  });
}

module.exports = { send, receive, list, drop, sessions, main, run, readCode, readManifest, validName, unpackers, refusal, slug, PREFIX, MAX_FILE };
