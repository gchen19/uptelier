// Per-agent file browser helpers. Pure logic (no Express) so the security
// gate can be unit-tested in isolation — see file-browser.md.
//
// The browser is rooted at a window's live `pane_current_path` and is strictly
// read-only and confined to that subtree. The two defences that matter:
//   1. resolveJailed() — every client-supplied path is resolved + realpath'd
//      and must stay inside the jail root (defeats `..` and symlink escapes).
//   2. isDenied()      — secret-bearing names (.env, ssh keys, ~/.hearthbay…)
//      are blocked regardless of how they were reached.

const fs = require('fs');
const path = require('path');
const os = require('os');

// Errors carry `.status` so the route handler can map straight to an HTTP code,
// mirroring the multer fileFilter convention in the upload route.
function fbError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

// ---- Path jailing -------------------------------------------------------
// Resolve a RELATIVE `relPath` against `root` and guarantee the result stays
// inside `root`, even across `..` and symlinks. Returns the real absolute path
// or throws a tagged error. This is the single security-critical gate.
function resolveJailed(root, relPath) {
  const rel = relPath == null ? '' : String(relPath);
  if (rel.includes('\0')) throw fbError(400, 'Invalid path');
  if (path.isAbsolute(rel)) throw fbError(400, 'Path must be relative');

  let realRoot;
  try {
    realRoot = fs.realpathSync(root);
  } catch (_) {
    throw fbError(404, 'Working directory not found');
  }

  // path.resolve collapses `..`; realpathSync on the resolved candidate then
  // resolves any symlinks so a link pointing outside the jail is caught here.
  const candidate = path.resolve(realRoot, rel);
  let real;
  try {
    real = fs.realpathSync(candidate);
  } catch (_) {
    throw fbError(404, 'Not found');
  }

  // The `+ path.sep` guard stops the `/proj` vs `/proj-evil` prefix trap.
  if (real !== realRoot && !real.startsWith(realRoot + path.sep)) {
    throw fbError(403, 'Outside working directory');
  }
  return real;
}

// ---- Deny list ----------------------------------------------------------
// Secret-bearing names blocked regardless of location. Matched per path
// segment, case-insensitively, in listings AND re-checked on every raw read.
// Globs support `*` only.
const DEFAULT_DENY = [
  '.git', '.env', '.env.*',
  '.ssh', '.aws', '.gnupg',
  '.npmrc', '.netrc', '.pgpass', '.git-credentials',
  'id_rsa*', 'id_dsa*', 'id_ecdsa*', 'id_ed25519*',
  '*.pem', '*.key',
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
  const globs = DEFAULT_DENY.concat(
    (extraGlobs || []).map((g) => String(g).trim()).filter(Boolean)
  );
  return {
    regexes: globs.map(globToRegExp),
    // The hearthbay state dir holds VAPID keys + push subscriptions; the home
    // ssh/gpg dirs hold credentials. None are ever browsable, even if an agent
    // happens to be cwd'd inside one.
    secretPrefixes: [
      path.join(os.homedir(), '.hearthbay'),
      path.join(os.homedir(), '.ssh'),
      path.join(os.homedir(), '.gnupg'),
      path.join(os.homedir(), '.aws'),
    ],
  };
}

const DEFAULT_DENY_CONFIG = buildDenyConfig();

// True if `absPath` (or any of its segments) is blocked.
function isDenied(absPath, denyConfig) {
  const cfg = denyConfig || DEFAULT_DENY_CONFIG;
  for (const prefix of cfg.secretPrefixes) {
    if (absPath === prefix || absPath.startsWith(prefix + path.sep)) return true;
  }
  const segments = String(absPath).split(path.sep).filter(Boolean);
  for (const seg of segments) {
    for (const re of cfg.regexes) {
      if (re.test(seg)) return true;
    }
  }
  return false;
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
  // Wavefront material library — the text counterpart to the .obj in MODEL_MIME
  // below. The 3D viewer deliberately does not chase it (it renders the geometry
  // in a plain grey and says so), so the <pre> viewer is the only way to see what
  // the .obj meant by `usemtl`. See file-browser.md.
  'mtl',
  // KiCad (ECAD). Every KiCad format is text — s-expressions, except the v6+
  // project files which are JSON — so all of these are at minimum readable in
  // the <pre> viewer instead of falling through to a pointless download. The
  // three the interactive viewer can render are pulled back out into ECAD_EXT
  // below; what stays here is the rest of a KiCad project:
  //   kicad_mod/kicad_sym  footprint + symbol libraries (viewer can't render
  //                        these standalone — it only takes board/sch/project)
  //   kicad_prl            per-user local project settings (JSON)
  //   kicad_dru            custom design rules
  //   net                  netlist
  //   sch / pro / brd      LEGACY KiCad <=5 — text, but NOT parseable by the
  //                        viewer (it is KiCad 6+ only), so text is all we can
  //                        offer for them. See file-browser.md.
  'kicad_mod', 'kicad_sym', 'kicad_prl', 'kicad_dru', 'kicad_wks', 'net',
  'sch', 'pro', 'brd',
]);

// 3D models rendered inline via the vendored three.js viewer
// (public/vendor/modelviewer.js) -> ext to Content-Type. Served inline so the
// in-browser viewer can fetch the bytes; tapping Download in the viewer still
// re-fetches with ?download=1 for a phone MCAD app.
//
// Exactly the extensions the viewer has a loader for — same discipline as
// ECAD_EXT below, because a format routed here without a loader opens a black
// canvas, which reads as a bug rather than as "unsupported". Anything else 3D
// (STEP, IGES, FBX, DAE, AMF…) stays `other` and downloads. `.gltf` is the one
// entry that can still legitimately fail: it is JSON that may reference separate
// .bin/texture files a one-file endpoint cannot serve, so the viewer renders the
// self-contained (data:-URI) subset and refuses the rest with an explicit
// message. See the FORMATS table in modelviewer.js.
//
// `model/*` types are the IANA-registered ones except `model/ply`, which has no
// registered type — an unregistered subtype is harmless here because nosniff is
// always sent and the bytes are only ever consumed by our own fetch(). None of
// these are executable in a browsing context, which is the same argument that
// made serving .stl inline safe.
const MODEL_MIME = {
  stl: 'model/stl',
  obj: 'model/obj',
  ply: 'model/ply',
  '3mf': 'model/3mf',
  glb: 'model/gltf-binary',
  gltf: 'model/gltf+json',
};

// KiCad documents the vendored KiCanvas viewer can actually *render*
// (public/vendor/ecadviewer.js). Deliberately exactly the three its virtual
// filesystem admits — board, schematic, project — because anything else it is
// handed loads to a blank canvas, which reads as a bug. Everything else KiCad
// emits is in TEXT_EXT above and opens in the <pre> viewer instead.
//
// Served as text/plain (these ARE text: s-expressions, or JSON for kicad_pro)
// under the standard nosniff header, so the bytes are inert to the browser —
// the parse happens in JS inside the viewer, never via eval. That is the same
// argument that made serving .stl inline safe.
const ECAD_EXT = new Set(['kicad_pcb', 'kicad_sch', 'kicad_pro']);

// Full basenames (lower-cased) that are text but have no useful extension.
const TEXT_NAMES = new Set([
  'dockerfile', 'makefile', 'license', 'readme', 'changelog',
  '.gitignore', '.dockerignore', '.editorconfig', '.gitattributes',
  '.bashrc', '.zshrc', '.bash_profile', '.profile',
]);

function ext(name) {
  const base = path.basename(String(name));
  const dot = base.lastIndexOf('.');
  if (dot <= 0) return ''; // no extension, or a dotfile like ".env"
  return base.slice(dot + 1).toLowerCase();
}

// Returns { kind, mime, inline } where kind ∈ 'image' | 'text' | 'model' | 'ecad' | 'pdf' | 'other'.
// `inline` is whether /raw may serve it without forcing a download.
function classify(name) {
  const base = path.basename(String(name));
  const lower = base.toLowerCase();
  const e = ext(base);
  if (IMAGE_EXT[e]) return { kind: 'image', mime: IMAGE_EXT[e], inline: true };
  // .obj / .ply / .gltf are technically text and are kept OUT of TEXT_EXT rather
  // than being shadowed by an ordering rule: a spinnable mesh beats a wall of
  // float triples, and the code viewer stays one tap away via the Source button
  // in the model overlay.
  if (MODEL_MIME[e]) return { kind: 'model', mime: MODEL_MIME[e], inline: true };
  // Checked before TEXT_EXT: these are text, but the interactive viewer beats
  // a wall of s-expressions, and the client can still fall back to the code
  // view from inside the ECAD overlay.
  if (ECAD_EXT.has(e)) return { kind: 'ecad', mime: 'text/plain; charset=utf-8', inline: true };
  // PDFs render inline in a sandboxed <iframe> overlay (see openPdfView in
  // public/index.html) so iOS PWA users aren't stranded in Quick Look. Served
  // inline so the iframe can fetch the bytes; Download in the overlay re-fetches
  // with ?download=1 for the native save sheet.
  if (e === 'pdf') return { kind: 'pdf', mime: 'application/pdf', inline: true };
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
    realRoot = fs.realpathSync(root);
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
        target = fs.realpathSync(abs);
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
      entries.push({ name, type: 'file', size, mtime, kind: classify(name).kind });
    }
  }

  entries.sort((a, b) => {
    if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
    return a.name.toLowerCase().localeCompare(b.name.toLowerCase());
  });

  return { entries, truncated };
}

module.exports = {
  resolveJailed,
  isDenied,
  classify,
  listDir,
  buildDenyConfig,
  DEFAULT_DENY,
};
