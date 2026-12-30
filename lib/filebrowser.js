// Per-agent file browser helpers. Pure logic (no Express) so the security
// gate can be unit-tested in isolation — see file-browser.md.
//
// The browser is rooted at a window's live `pane_current_path` and is strictly
// read-only and confined to that subtree. The two defences that matter:
//   1. resolveJailed() — every client-supplied path is resolved + realpath'd
//      and must stay inside the jail root (defeats `..` and symlink escapes).
//   2. isDenied()      — secret-bearing names (.env, ssh keys, ~/.uptelier…)
//      are blocked regardless of how they were reached.

const fs = require('fs');
const path = require('path');
const os = require('os');
const { viewerFor } = require('./viewer-types');

// Errors carry `.status` so the route handler can map straight to an HTTP code,
// mirroring the multer fileFilter convention in the upload route.
function fbError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

// The one realpath every path check here and in the routes uses. The native
// one also settles letter case (macOS, Windows) and short names ("GIT~1") to
// what is on disk; the deny-list and the jail compare names, so they must see
// those. Some Windows drives (RAM disks, a few network ones) can't answer it.
function realpath(p) {
  let real;
  try { real = fs.realpathSync.native(p); } catch (err) {
    if (process.platform !== 'win32' || err.code === 'ENOENT') throw err;
    return fs.realpathSync(p);
  }
  if (!lostDrive(p, real)) return real;
  try { return keepDrive(p, real, fs.realpathSync.native(path.parse(path.resolve(p)).root)); } catch (_) { return real; }
}

// Windows answers for a mapped drive with what is behind it: Z:\proj becomes
// \\server\share\proj. cmd.exe can't start in such a folder, and it would look
// like a share this window has nothing to do with; so put the drive back.
// driveReal: the real path of p's drive ("Z:\").
function lostDrive(p, real, platform = process.platform) {
  return !!networkShare(real, platform) && !networkShare(p, platform);
}
function keepDrive(p, real, driveReal) {
  const base = String(driveReal).replace(/[\\/]+$/, '');
  const at = real.toLowerCase();
  if (at !== base.toLowerCase() && !at.startsWith(base.toLowerCase() + '\\')) return real; // a link out of the drive
  return path.win32.join(path.win32.parse(path.win32.resolve(p)).root, real.slice(base.length));
}

// The share a Windows path lives on ("host\\share"), null for a local path.
// Merely looking at \\host\share\x makes Windows connect to that host, wait
// for it, and offer it the user's credentials; so a path someone else may have
// written is checked with needsNetwork() before anything touches it.
function networkShare(p, platform = process.platform) {
  if (platform !== 'win32') return null;
  const m = /^[\\/]{2}([^\\/]*)[\\/]*([^\\/]*)/.exec(String(p));
  if (!m) return null;
  const host = m[1].toLowerCase();
  if (!host || host === '?' || host === '.') return 'device'; // \\?\... and \\.\pipe
  return `${host === 'wsl$' ? 'wsl.localhost' : host}\\${m[2].toLowerCase()}`;
}
// Would using `p` reach a share none of `roots` (folders already in use) is on?
function needsNetwork(p, roots, platform = process.platform) {
  const share = networkShare(p, platform);
  if (!share) return false;
  return share === 'device' || !(roots || []).some((x) => networkShare(x, platform) === share);
}

// ---- Path jailing -------------------------------------------------------
// Where a path that is not there would be, seen through every link on the way.
function landing(p, hops = 0) {
  try { return realpath(p); } catch (_) { /* not there, or not readable */ }
  const up = path.dirname(p);
  if (up === p || hops > 40) return p;
  const at = path.join(landing(up, hops), path.basename(p));
  let link;
  try { link = fs.readlinkSync(at); } catch (_) { return at; }
  return landing(path.resolve(path.dirname(at), link), hops + 1);
}

// Resolve a RELATIVE `relPath` against `root` and guarantee the result stays
// inside `root`, even across `..` and symlinks. Returns the real absolute path
// or throws a tagged error. This is the single security-critical gate.
function resolveJailed(root, relPath) {
  const rel = relPath == null ? '' : String(relPath);
  if (rel.includes('\0')) throw fbError(400, 'Invalid path');
  if (path.isAbsolute(rel)) throw fbError(400, 'Path must be relative');
  // On NTFS "name:stream" is the same file under a name no rule matches.
  if (process.platform === 'win32' && rel.includes(':')) throw fbError(400, 'Invalid path');

  let realRoot;
  try {
    realRoot = realpath(root);
  } catch (_) {
    throw fbError(404, 'Working directory not found');
  }

  // path.resolve collapses `..`; realpathSync on the resolved candidate then
  // resolves any symlinks so a link pointing outside the jail is caught here.
  const candidate = path.resolve(realRoot, rel);
  let real, there = true;
  try {
    real = realpath(candidate);
  } catch (_) {
    there = false;
    real = landing(candidate);
  }

  // The `+ path.sep` guard stops the `/proj` vs `/proj-evil` prefix trap. This
  // comes before "Not found": outside, the answer must be the same whether or
  // not there is a file of that name.
  if (real !== realRoot && !real.startsWith(realRoot + path.sep)) {
    throw fbError(403, 'Outside working directory');
  }
  if (!there) throw fbError(404, 'Not found');
  return real;
}

// ---- Deny list ----------------------------------------------------------
// Secret-bearing names blocked regardless of location. Matched per path
// segment, case-insensitively, in listings AND re-checked on every raw read.
// Globs support `*` only; one with a "/" names consecutive segments.
const DEFAULT_DENY = [
  '.git', '.env', '.env.*',
  '.ssh', '.aws', '.gnupg', '.uptelier', '.hearthbay',
  'upteld-*.token', 'hearthd-*.token', // also where the state folder is elsewhere (UPTELD_STATE_DIR, administrator terminals)
  '.npmrc', '.netrc', '_netrc', '.pgpass', '.git-credentials', '.pypirc', '.vault-token', '.password-store',
  'id_rsa*', 'id_dsa*', 'id_ecdsa*', 'id_ed25519*',
  '*.pem', '*.key', '*.p12', '*.pfx', '*.kdbx',
  // Cloud and developer tools that keep a login in the home folder.
  '.kube', '.azure', '.config/gcloud', '.config/gh', '.config/hub', '.config/github-copilot',
  '.docker/config.json', '.cargo/credentials*', '.gem/credentials', '.m2/settings.xml',
  '.terraform.d/credentials*', '.local/share/keyrings',
  // The agents' own logins.
  '.credentials.json', '.claude.json', '.codex/auth.json', '.gemini/oauth_creds.json', '.copilot/config.json',
  // What was typed at a prompt.
  '.*_history',
];

function globToRegExp(glob) {
  const escaped = String(glob)
    .trim()
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*');
  return new RegExp('^' + escaped + '$', 'i');
}

// Build once at startup. `extraGlobs` comes from FILEBROWSER_DENY (CSV).
function buildDenyConfig(extraGlobs) {
  // Paths are checked after realpath, so a linked home counts by both names.
  const homes = [os.homedir()];
  try { homes.push(realpath(os.homedir())); } catch (_) { /* no home */ }
  const globs = DEFAULT_DENY.concat(
    (extraGlobs || []).map((g) => String(g).trim()).filter(Boolean)
  );
  return {
    regexes: globs.map((g) => g.split('/').map(globToRegExp)),
    // The uptelier state dir holds VAPID keys + push subscriptions; the home
    // ssh/gpg dirs hold credentials. None are ever browsable, even if an agent
    // happens to be cwd'd inside one.
    secretPrefixes: homes.flatMap((h) => ['.uptelier', '.hearthbay', '.ssh', '.gnupg', '.aws'].map((d) => path.join(h, d))),
  };
}

const DEFAULT_DENY_CONFIG = buildDenyConfig();

// True if `absPath` (or any of its segments) is blocked.
function isDenied(absPath, denyConfig, platform = process.platform) {
  const cfg = denyConfig || DEFAULT_DENY_CONFIG;
  // Disks where "A" and "a" are the same folder.
  const fold = platform === 'win32' || platform === 'darwin' ? (x) => x.toLowerCase() : (x) => x;
  // Windows takes both slashes for one; elsewhere "\" is a letter like any other.
  const split = (x) => String(x).split(platform === 'win32' ? /[\\/]/ : '/').filter(Boolean);
  const segments = split(absPath), folded = segments.map(fold);
  if (cfg.secretPrefixes.some((prefix) => split(prefix).every((s, i) => fold(s) === folded[i]))) return true;
  return segments.some((_, i) => cfg.regexes.some((parts) => parts.every((re, k) => i + k < segments.length && re.test(segments[i + k]))));
}

// ---- Type classification ------------------------------------------------
const IMAGE_EXT = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg',
  webp: 'image/webp', gif: 'image/gif', bmp: 'image/bmp',
  avif: 'image/avif', heic: 'image/heic', heif: 'image/heif',
};

// Text/code shown inline in the <pre> viewer. Always served as text/plain so
// the browser never executes html/svg in the dashboard origin.
const TEXT_EXT = new Set([
  'txt', 'md', 'markdown', 'rst', 'log', 'json', 'jsonc', 'ndjson',
  'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'css', 'scss', 'less',
  'html', 'htm', 'xml', 'svg', 'vue', 'svelte',
  'py', 'rb', 'go', 'rs', 'c', 'h', 'cc', 'cpp', 'hpp', 'cxx', 'java', 'kt', 'swift',
  'sh', 'bash', 'zsh', 'fish', 'ps1', 'bat',
  'yaml', 'yml', 'toml', 'ini', 'cfg', 'conf', 'properties',
  'csv', 'tsv', 'sql', 'graphql', 'proto', 'diff', 'patch',
  'scad', 'gcode', 'gco', 'nc', // OpenSCAD source + G-code are plain text (handy for MCAD)
  // Wavefront material library: the 3D viewer draws an .obj in plain grey, so
  // this is the only way to see what its `usemtl` meant.
  'mtl',
  // KiCad files the ECAD viewer can't draw (it takes sheets, boards and
  // projects of KiCad 6 and later): libraries, local settings, design rules,
  // netlists, and sch / pro / brd from KiCad 5 and older.
  'kicad_mod', 'kicad_sym', 'kicad_prl', 'kicad_dru', 'net',
  'sch', 'pro', 'brd',
]);

// Full basenames (lower-cased) that are text but have no useful extension.
const TEXT_NAMES = new Set([
  'dockerfile', 'makefile', 'license', 'readme', 'changelog',
  '.gitignore', '.dockerignore', '.editorconfig', '.gitattributes',
  '.bashrc', '.zshrc', '.bash_profile', '.profile',
]);

function ext(name) {
  const base = path.basename(String(name));
  // A packed chip layout is one all the same: its viewer unpacks it.
  const packed = /[^.]\.(gds|gdsii|gds2|oas|oasis|lef|def)\.gz$/i.exec(base);
  if (packed) return packed[1].toLowerCase();
  const dot = base.lastIndexOf('.');
  if (dot <= 0) return ''; // no extension, or a dotfile like ".env"
  return base.slice(dot + 1).toLowerCase();
}

// Returns { kind, mime, inline } where kind ∈ 'image' | 'text' | 'view' | 'other'.
// `inline` is whether /raw may serve it without forcing a download. 'view' also
// carries `viewer`: which module of public/viewers/ opens it (viewer-types.js).
function classify(name) {
  const base = path.basename(String(name));
  const lower = base.toLowerCase();
  const e = ext(base);
  if (IMAGE_EXT[e]) return { kind: 'image', mime: IMAGE_EXT[e], inline: true };
  // Before TEXT_EXT: some of these are text (.obj, .kicad_sch, .csv, .md), and the viewer's
  // Source button still opens the code view on them.
  const v = viewerFor(e);
  if (v) return { kind: 'view', viewer: v.viewer, mime: v.mime, inline: true };
  if (TEXT_EXT.has(e) || TEXT_NAMES.has(lower)) {
    return { kind: 'text', mime: 'text/plain; charset=utf-8', inline: true };
  }
  return { kind: 'other', mime: 'application/octet-stream', inline: false };
}

// ---- Directory listing --------------------------------------------------
// Lists `absDir` (already jailed). Drops denied entries and symlinks that
// escape `root`. Returns { entries, truncated }, dirs-first then by name.
function listDir(absDir, root, opts) {
  const options = opts || {};
  const denyConfig = options.denyConfig || DEFAULT_DENY_CONFIG;
  const listMax = options.listMax || 2000;

  let realRoot;
  try {
    realRoot = realpath(root);
  } catch (_) {
    throw fbError(404, 'Working directory not found');
  }

  let dirents;
  try {
    dirents = fs.readdirSync(absDir, { withFileTypes: true });
  } catch (err) {
    if (err.code === 'ENOTDIR') throw fbError(400, 'Not a directory');
    if (err.code === 'ENOENT') throw fbError(404, 'Not found');
    if (err.code === 'EACCES') throw fbError(403, 'Permission denied');
    throw fbError(500, 'Could not read directory');
  }

  const entries = [];
  let truncated = false;
  for (const d of dirents) {
    if (entries.length >= listMax) { truncated = true; break; }
    const name = d.name;
    const abs = path.join(absDir, name);
    if (isDenied(abs, denyConfig)) continue;

    let isDir = d.isDirectory();
    let isFile = d.isFile();

    // Resolve symlinks; drop any that escape the jail, are denied, or break.
    if (d.isSymbolicLink()) {
      let target;
      try {
        target = realpath(abs);
      } catch (_) {
        continue; // broken link — hide it
      }
      if (target !== realRoot && !target.startsWith(realRoot + path.sep)) continue;
      if (isDenied(target, denyConfig)) continue;
      let st;
      try { st = fs.statSync(target); } catch (_) { continue; }
      isDir = st.isDirectory();
      isFile = st.isFile();
    }

    if (!isDir && !isFile) continue; // skip sockets / fifos / devices

    let size = 0;
    let mtime = 0;
    try {
      const st = fs.statSync(abs);
      size = st.size;
      mtime = st.mtimeMs;
    } catch (_) { /* leave defaults */ }

    if (isDir) {
      entries.push({ name, type: 'dir', size: 0, mtime, kind: 'dir' });
    } else {
      const c = classify(name);
      entries.push({ name, type: 'file', size, mtime, kind: c.kind, ...(c.viewer ? { viewer: c.viewer } : {}) });
    }
  }

  entries.sort((a, b) => {
    if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
    return a.name.toLowerCase().localeCompare(b.name.toLowerCase());
  });

  return { entries, truncated };
}

module.exports = {
  realpath,
  lostDrive,
  keepDrive,
  networkShare,
  needsNetwork,
  resolveJailed,
  isDenied,
  classify,
  listDir,
  buildDenyConfig,
  DEFAULT_DENY,
};
