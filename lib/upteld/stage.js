// Staged upteld install (#133).
//
// A running upteld keeps node-pty's conpty.node, conpty.dll and
// OpenConsole.exe loaded, and Windows refuses to unlink loaded images — so a
// daemon running out of the deploy checkout makes the next `npm ci` fail with
// EPERM (deploy-win run 30139924586). upteld therefore always runs from a
// copy under <stateDir>/upteld/<id>/, where <id> is the daemon version plus
// a content hash of everything staged. A deploy only ever adds a new staged
// directory; the running daemon keeps its own until someone runs
// `uptel upgrade` (restarting upteld kills every session, so nothing does
// that automatically).
//
// Layout mirrors the repo so the daemon's relative requires work unchanged:
//   <id>/package.json
//   <id>/lib/{old-names,bell-sniffer,terminal-backend}.js
//   <id>/lib/upteld/*.js
//   <id>/public/term-limits.js
//   <id>/node_modules/{node-pty,@xterm/headless,@xterm/addon-serialize,…}

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const P = require('./protocol');

const REPO = path.resolve(__dirname, '..', '..');
const SOURCES = [
  'lib/upteld/upteld.js',
  'lib/upteld/daemon.js',
  'lib/upteld/protocol.js',
  'lib/upteld/modes.js',
  'lib/upteld/reports.js',
  'lib/upteld/cwd.js',
  'lib/upteld/powershell.js',
  'lib/upteld/foreground.js',
  'lib/upteld/snapshot.js',
  'lib/upteld/guard.js',
  'lib/upteld/stage.js',
  'lib/old-names.js',
  'lib/bell-sniffer.js',
  'lib/terminal-backend.js',
  'public/term-limits.js',
];
const RUNTIME_DEPS = ['node-pty', '@xterm/headless', '@xterm/addon-serialize'];
const COMPLETE = '.upteld-stage-complete';
const COMPLETE_BEFORE = '.hearthd-stage-complete'; // a daemon from before the name upteld may still run

// Directories of a package that the daemon never loads at runtime.
const SKIP_DIRS = {
  'node-pty': new Set(['deps', 'src', 'third_party', 'scripts', 'typings']),
};
// Of node-pty's build/ only the compiled module is loaded. Linux has no
// prebuild: npm compiles it into build/Release, and without it the staged
// daemon cannot open a terminal.
const BUILD_KEEP = /^(?:[^/\\]+\.node|spawn-helper)$/;

function pkgDir(name, fromDir = REPO) {
  // Walk up node_modules like require() does, without needing the package's
  // `exports` to expose package.json.
  let dir = fromDir;
  for (;;) {
    const cand = path.join(dir, 'node_modules', ...name.split('/'));
    if (fs.existsSync(path.join(cand, 'package.json'))) return cand;
    const up = path.dirname(dir);
    if (up === dir) throw new Error(`upteld stage: cannot find package ${name} from ${fromDir}`);
    dir = up;
  }
}

// name -> source dir, for the runtime deps and their dependency closure.
function depClosure(root = REPO) {
  const out = new Map();
  const visit = (name, from) => {
    if (out.has(name)) return;
    const dir = pkgDir(name, from);
    out.set(name, dir);
    const pj = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    for (const dep of Object.keys(pj.dependencies || {})) visit(dep, dir);
  };
  for (const d of RUNTIME_DEPS) visit(d, root);
  return out;
}

function copyFilter(name, pkgRoot) {
  const platformDir = `${process.platform}-${process.arch}`;
  const skip = SKIP_DIRS[name] || new Set();
  return (src) => {
    const rel = path.relative(pkgRoot, src);
    if (!rel) return true;
    const parts = rel.split(path.sep);
    if (parts[0] === 'node_modules') return false; // nested deps come via the closure
    if (parts.length >= 1 && skip.has(parts[0])) return false;
    if (parts[0] === 'build') {
      if (parts.length === 1) return true;
      if (parts[1] !== 'Release') return false;
      if (parts.length === 2) return true;
      return parts.length === 3 && BUILD_KEEP.test(parts[2]);
    }
    if (parts[0] === 'prebuilds' && parts.length >= 2 && parts[1] !== platformDir) return false;
    if (/\.pdb$/i.test(src)) return false; // debug symbols: ~28 MB of node-pty
    return true;
  };
}

// The files of node-pty that are loaded or run rather than read by Node: the
// compiled module and, on macOS, its spawn helper. -> relative paths
function nativeFiles(ptyDir) {
  const out = [];
  const walk = (rel) => {
    let names = [];
    try { names = fs.readdirSync(path.join(ptyDir, rel)); } catch (_) { return; }
    for (const n of names.sort()) {
      const r = path.join(rel, n);
      const st = fs.statSync(path.join(ptyDir, r));
      if (st.isDirectory()) { if (rel !== path.join('build', 'Release')) walk(r); } else if (!/\.pdb$/i.test(n) && (rel.startsWith('prebuilds') || BUILD_KEEP.test(n))) out.push(r);
    }
  };
  walk(path.join('build', 'Release'));
  walk(path.join('prebuilds', `${process.platform}-${process.arch}`));
  return out;
}
const hasPtyModule = (files) => files.some((f) => /^(?:pty|conpty)\.node$/.test(path.basename(f)));

// Stable id for what would be staged from this checkout.
function stageId(root = REPO) {
  const h = crypto.createHash('sha256');
  for (const rel of SOURCES) {
    h.update(rel).update('\0').update(fs.readFileSync(path.join(root, rel))).update('\0');
  }
  for (const [name, dir] of [...depClosure(root)].sort()) {
    const pj = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    h.update(`${name}@${pj.version}\0`);
    if (name !== 'node-pty') continue;
    // A rebuilt or repaired module is a different daemon under the same version.
    for (const f of nativeFiles(dir)) {
      const file = path.join(dir, f);
      h.update(`${f}\0${fs.statSync(file).mode & 0o111 ? 'x' : '-'}\0`).update(fs.readFileSync(file));
    }
  }
  h.update(`${process.platform}-${process.arch}-${process.versions.modules}`);
  return `${P.DAEMON_VERSION}-${h.digest('hex').slice(0, 12)}`;
}

function stageDirFor(stateDir, id) {
  return path.join(P.paths({ stateDir }).stageRoot, id);
}

// Make sure the staged copy for this checkout exists. -> { id, dir, script }
// Safe to call concurrently: each caller builds in a private temp dir and
// renames it into place; the loser of the rename discards its copy.
function ensureStaged({ stateDir = P.defaultStateDir(), root = REPO } = {}) {
  const id = stageId(root);
  const dir = stageDirFor(stateDir, id);
  const script = path.join(dir, 'lib', 'upteld', 'upteld.js');
  if (fs.existsSync(path.join(dir, COMPLETE))) return { id, dir, script };

  const ptyDir = depClosure(root).get('node-pty');
  if (!hasPtyModule(nativeFiles(ptyDir))) {
    throw new Error(`node-pty has no compiled module for ${process.platform}-${process.arch}; run \`npm rebuild node-pty\` in ${root}`);
  }

  const stageRoot = path.dirname(dir);
  fs.mkdirSync(stageRoot, { recursive: true });
  const tmp = path.join(stageRoot, `.tmp-${id}-${process.pid}-${crypto.randomBytes(3).toString('hex')}`);
  try {
    for (const rel of SOURCES) {
      const dst = path.join(tmp, rel);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(path.join(root, rel), dst);
    }
    for (const [name, src] of depClosure(root)) {
      fs.cpSync(src, path.join(tmp, 'node_modules', ...name.split('/')), {
        recursive: true, filter: copyFilter(name, src), dereference: true,
      });
    }
    if (process.platform !== 'win32') {
      // npm can drop the helper's execute bit; without it no terminal opens.
      const staged = path.join(tmp, 'node_modules', 'node-pty');
      for (const f of nativeFiles(staged)) if (path.basename(f) === 'spawn-helper') fs.chmodSync(path.join(staged, f), 0o755);
    }
    fs.writeFileSync(path.join(tmp, 'package.json'),
      JSON.stringify({ name: 'upteld-staged', private: true, type: 'commonjs', version: P.DAEMON_VERSION, stageId: id }, null, 2));
    fs.writeFileSync(path.join(tmp, COMPLETE), `${new Date().toISOString()} from ${root}\n`);
    try {
      fs.renameSync(tmp, dir);
    } catch (e) {
      if (!fs.existsSync(path.join(dir, COMPLETE))) throw e;
      // Someone else staged the same id first; theirs is identical.
    }
  } finally {
    if (fs.existsSync(tmp)) fs.rmSync(tmp, { recursive: true, force: true });
  }
  return { id, dir, script };
}

// A daemon running from a staged copy records itself in <dir>/run/<ns>.pid so
// pruneStaged never deletes a copy that is in use: Windows would refuse to
// unlink the loaded native modules, but only after rmSync had already deleted
// the JS files around them.
function stagedDirOf(file) {
  const dir = path.resolve(path.dirname(file), '..', '..');
  return [COMPLETE, COMPLETE_BEFORE].some((f) => fs.existsSync(path.join(dir, f))) ? dir : null;
}

function markInUse(dir, ns) {
  const runDir = path.join(dir, 'run');
  fs.mkdirSync(runDir, { recursive: true });
  const f = path.join(runDir, `${ns}.pid`);
  fs.writeFileSync(f, String(process.pid));
  return () => {
    try { if (fs.readFileSync(f, 'utf8') === String(process.pid)) fs.unlinkSync(f); } catch (_) { /* gone */ }
  };
}

function pidAlive(pid) {
  if (!(pid > 0)) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

function stageInUse(dir) {
  let names = [];
  try { names = fs.readdirSync(path.join(dir, 'run')); } catch (_) { return false; }
  return names.some((n) => {
    try { return pidAlive(Number(fs.readFileSync(path.join(dir, 'run', n), 'utf8'))); } catch (_) { return false; }
  });
}

// Remove staged copies other than `keep` that no live daemon runs from.
// -> { removed: [...], kept: [...] }
function pruneStaged({ stateDir = P.defaultStateDir(), keep = [] } = {}) {
  const removed = [];
  const kept = [];
  const { stageRoot, stageRootBefore } = P.paths({ stateDir });
  const entries = [stageRoot, stageRootBefore].flatMap((root) => {
    try { return fs.readdirSync(root).map((name) => ({ name, dir: path.join(root, name) })); } catch (_) { return []; }
  });
  for (const { name, dir } of entries) {
    if (keep.includes(name) || stageInUse(dir)) { kept.push(name); continue; }
    try {
      fs.rmSync(dir, { recursive: true, force: false, maxRetries: 0 });
      removed.push(name);
    } catch (_) {
      kept.push(name);
    }
  }
  return { removed, kept };
}

module.exports = {
  REPO, SOURCES, RUNTIME_DEPS, COMPLETE,
  stageId, stageDirFor, ensureStaged, pruneStaged, depClosure,
  nativeFiles, stagedDirOf, markInUse, stageInUse, pidAlive,
};
