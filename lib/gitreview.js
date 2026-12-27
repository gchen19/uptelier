// Git changed-files + per-file unified diff, for reviewing a worktree from a
// phone (#45). Pure parsing is separated from the `git` calls so the parsers can
// be unit-tested (see gitreview.test.js), mirroring parseWorktreePorcelain in
// worktrees.js.
//
// Three invariants shape this module:
//
//   1. READ-ONLY. Every invocation is a read-only subcommand, spawned through
//      execFile-style argv (never a shell), and carries `--no-optional-locks` so
//      even the index stat-cache refresh `git status` would normally perform is
//      suppressed. Nothing here can mutate the repo. Nor does it run what the
//      repository's own config names (fsmonitor, filters...): lib/git-safe.js.
//   2. `.git` IS DENIED. `.git` is in filebrowser.js's DEFAULT_DENY and isDenied
//      matches per path segment, so the file-browser primitives cannot read the
//      repository database at all — which is exactly why this goes through the
//      `git` binary instead. The deny-list still applies to the *paths* we
//      report: a changed `.env` is dropped from the listing and refused by the
//      diff route, so "it changed" never becomes "here are its contents".
//   3. THE JAIL IS THE ROOT, NOT THE REPO. `git status` reports paths relative
//      to the repository top-level, which may sit ABOVE the jail root when a
//      pane is cwd'd in a subdirectory. Every path is therefore scoped with a
//      `.` pathspec, re-based onto the root, and dropped if it lands outside —
//      the browser never widens to the whole repo just because git would.
//
// Diff content itself is untrusted (agent-authored code, and a filename can
// contain anything a filesystem allows). It is only ever parsed into a
// structure of plain strings here; the client renders those through DOM text
// nodes, so no diff byte is ever interpolated into markup.

const path = require('path');
const { execFile } = require('child_process');
const gitSafe = require('./git-safe');

// git's canonical empty tree. Diffing against it gives "everything is an
// addition", which is what a repo with no commits yet needs — plain `HEAD`
// there is a fatal "ambiguous argument".
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

// Hardening applied to every diff invocation:
//   color.ui / --no-color  a user's `color.diff = always` would otherwise wrap
//                          the output in ANSI escapes and break the parser
//   --no-ext-diff          never run a configured external diff driver
//   --no-textconv          never run a .gitattributes textconv filter
//   diff.noprefix/mnemonicPrefix  keep the a/ b/ prefixes canonical
//   diff.suppressBlankEmpty=false  keep the leading space on blank context
//                          lines, so a blank line is never mistaken for the end
//                          of a hunk
//   core.quotepath=false   names with accents, CJK... as they are, not in octal
//   diff.submodule=short   a submodule is one line, never the files inside it
// NO_SUBMODULES: for changed files inside a submodule git would run itself
// there, under that repository's own config. Another commit of it still shows.
const DIFF_CONFIG = [
  '-c', 'color.ui=never',
  '-c', 'diff.noprefix=false',
  '-c', 'diff.mnemonicPrefix=false',
  '-c', 'diff.suppressBlankEmpty=false',
  '-c', 'core.quotepath=false',
  '-c', 'diff.submodule=short',
];
const NO_SUBMODULES = '--ignore-submodules=dirty';

// ---- git invocation ------------------------------------------------------
// Run a read-only git command in `cwd`, off the event loop: this process also
// carries every terminal. -> { ok, stdout, status, truncated }. `truncated`
// means the output exceeded maxBuffer — the partial stdout is still returned,
// because a clipped diff is far more useful than an error. Rejects only when
// git takes longer than GIT_TIMEOUT_MS (a huge repo on a cold or network
// disk), with a message for the user.
//
// The same command asked for again while it runs (two devices, an impatient
// tap) shares the one run.
const GIT_TIMEOUT_MS = 15000;
const running = new Map();
function runGit(cwd, args, opts) {
  const options = opts || {};
  const key = JSON.stringify([cwd, args, options]);
  let p = running.get(key);
  if (!p) {
    p = execGit(cwd, args, options).finally(() => running.delete(key));
    running.set(key, p);
  }
  return p;
}

function execGit(cwd, args, options) {
  return new Promise((resolve, reject) => {
    let child;
    let late = false;
    // Not execFile's own timeout: that waits for git to be gone, which a
    // process stuck on a dead network disk may never be.
    const timer = setTimeout(() => {
      late = true;
      reject(Object.assign(new Error('git is taking too long in this folder'), { status: 504, code: 'EGITTIMEOUT' }));
      if (child) child.kill('SIGKILL');
    }, options.timeout || GIT_TIMEOUT_MS);
    const failed = () => {
      clearTimeout(timer);
      resolve({ ok: false, stdout: '', status: null, truncated: false });
    };
    gitSafe.command(cwd, args, { timeout: options.timeout || GIT_TIMEOUT_MS }).then((safe) => {
      if (late) return;
      if (!safe) return failed();
      child = execFile('git', safe.argv, {
        encoding: 'utf8',
        env: safe.env,
        maxBuffer: options.maxBuffer || 1024 * 1024,
        windowsHide: true,
      }, (err, stdout) => {
        clearTimeout(timer);
        const overflow = !!err && err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
        const status = !err ? 0 : typeof err.code === 'number' ? err.code : null;
        // `git diff` exits 0 with no output and 1 when there are differences (the
        // --no-index / --exit-code convention), so 1 is success for our purposes;
        // 128 (not a repo, bad revision) is not.
        resolve({ ok: overflow || status === 0 || status === 1, stdout: String(stdout || ''), status, truncated: overflow });
      });
      // stdin closed so a git that wants a prompt (it shouldn't here) can never
      // hang the request.
      if (child.stdin) { child.stdin.on('error', () => {}); child.stdin.end(); }
    }).catch(failed);
  });
}

// ---- porcelain v1 -z parsing --------------------------------------------
// `git status --porcelain=v1 -z` emits NUL-terminated `XY <path>` records, with
// renames and copies spending a SECOND field on the original path. -z is chosen
// specifically because it is the only format with no quoting: a path containing
// a space, a quote, a newline, or non-ASCII bytes arrives verbatim, so nothing
// here has to un-escape anything.
//
// Returns [{ x, y, path, oldPath, status, staged, unstaged, untracked,
// unmerged, isDir }]. `path` is repo-root-relative, exactly as git reports it.
function parseStatusPorcelainZ(text) {
  const fields = String(text).split('\0');
  const out = [];
  for (let i = 0; i < fields.length; i++) {
    const rec = fields[i];
    // The final field after a trailing NUL is empty; a record is at minimum
    // "XY p" (3 chars).
    if (rec.length < 4) continue;
    const x = rec[0];
    const y = rec[1];
    let p = rec.slice(3);
    let oldPath = null;
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      // The original path is the next field. Guard against a truncated stream.
      if (i + 1 < fields.length) {
        oldPath = fields[i + 1];
        i += 1;
      }
    }
    // An untracked *directory* is reported collapsed, with a trailing slash
    // (`?? newdir/`). Keep it as a single row: expanding it would mean walking
    // a tree that could be node_modules.
    const isDir = p.endsWith('/');
    if (isDir) p = p.slice(0, -1);
    if (!p) continue;
    const untracked = x === '?' && y === '?';
    const unmerged = x === 'U' || y === 'U' || (x === 'A' && y === 'A') || (x === 'D' && y === 'D');
    out.push({
      x, y, path: p, oldPath,
      status: statusOf(x, y),
      staged: !untracked && !unmerged && x !== ' ',
      unstaged: !untracked && !unmerged && y !== ' ',
      untracked, unmerged, isDir,
    });
  }
  return out;
}

// Collapse the XY status pair into one word for the UI. Precedence matters
// because the two sides disagree constantly: `RM` is "renamed in the index AND
// modified in the worktree", and a reviewer needs to be told about the rename,
// not the modification. A worktree deletion outranks even that — the file is
// gone, which is the headline; the rename origin survives in `oldPath`.
function statusOf(x, y) {
  if (x === '?' && y === '?') return 'untracked';
  if (x === '!' && y === '!') return 'ignored';
  if (x === 'U' || y === 'U' || (x === 'A' && y === 'A') || (x === 'D' && y === 'D')) return 'unmerged';
  if (y === 'D') return 'deleted';
  if (x === 'R' || y === 'R') return 'renamed';
  if (x === 'C' || y === 'C') return 'copied';
  const c = y !== ' ' && y !== '.' ? y : x;
  if (c === 'A') return 'added';
  if (c === 'D') return 'deleted';
  if (c === 'M') return 'modified';
  if (c === 'R') return 'renamed';
  if (c === 'C') return 'copied';
  if (c === 'T') return 'typechange';
  return 'modified';
}

// `git diff --numstat -z`: `<ins>\t<del>\t<path>\0`, with a binary file
// reporting `-\t-`, and a rename spending three fields
// (`<ins>\t<del>\t\0<old>\0<new>\0`). Returns [{path, oldPath, insertions,
// deletions, binary}] with paths repo-root-relative.
function parseNumstatZ(text) {
  const fields = String(text).split('\0');
  const out = [];
  for (let i = 0; i < fields.length; i++) {
    const rec = fields[i];
    if (!rec) continue;
    const parts = rec.split('\t');
    if (parts.length < 3) continue;
    const ins = parts[0];
    const del = parts[1];
    let p = parts.slice(2).join('\t'); // a path may itself contain a tab
    let oldPath = null;
    if (p === '') {
      // Rename/copy form: this record's path field is empty and the two
      // following fields are <old> then <new>.
      if (i + 2 < fields.length) {
        oldPath = fields[i + 1];
        p = fields[i + 2];
        i += 2;
      } else {
        continue;
      }
    }
    const binary = ins === '-' || del === '-';
    out.push({
      path: p, oldPath,
      insertions: binary ? null : parseInt(ins, 10) || 0,
      deletions: binary ? null : parseInt(del, 10) || 0,
      binary,
    });
  }
  return out;
}

// ---- unified diff parsing ----------------------------------------------
// Parse `git diff` output into { files: [{ oldPath, newPath, binary, hunks }] }.
// Hunk lines become { t: 'add'|'del'|'ctx'|'nonl', oldNo, newNo, text } with the
// leading marker stripped, so the client can style by class and put `text` in a
// text node — never in markup.
//
// Deliberately tolerant: input may be TRUNCATED mid-file (see truncateToLines),
// so a header without hunks, or a hunk that stops early, is normal.
function parseUnifiedDiff(text) {
  const lines = String(text).split('\n');
  // A diff always ends with a newline, so split() leaves one empty tail element.
  // Dropping it keeps it from being counted as a blank context line at the end
  // of the last hunk (which would shift the line numbers of nothing, but would
  // render as a phantom row).
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  const files = [];
  let cur = null;
  let hunk = null;
  let oldNo = 0;
  let newNo = 0;

  const startFile = (header) => {
    cur = {
      header, oldPath: null, newPath: null, oldMode: null, newMode: null,
      binary: false, insertions: 0, deletions: 0, hunks: [],
    };
    // Seed the paths from the `diff --git a/X b/Y` header. A pure rename (or a
    // mode-only change) has no ---/+++ lines at all, so without this its paths
    // would be null and the UI could not name either side. The split is a
    // heuristic — a filename containing " b/" is ambiguous here — so the
    // unambiguous sources below (rename from/to, ---/+++) overwrite it.
    const m = /^diff --git a\/(.*) b\/(.*)$/.exec(header);
    const q = m ? null : /^diff --git ("(?:[^"\\]|\\.)*"|a\/.*) ("(?:[^"\\]|\\.)*"|b\/.*)$/.exec(header);
    if (m) { cur.oldPath = m[1]; cur.newPath = m[2]; }
    else if (q) { cur.oldPath = stripDiffPath(q[1]); cur.newPath = stripDiffPath(q[2]); }
    hunk = null;
    files.push(cur);
  };

  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      startFile(line);
      continue;
    }
    if (!cur) {
      // Output that isn't preceded by a `diff --git` header — `git diff
      // --no-index` against /dev/null still emits one, so this only happens on
      // a truncated head. Synthesize a container so nothing is silently lost.
      if (line === '') continue;
      startFile('');
    }
    if (line.startsWith('@@')) {
      const m = /^@@+ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@+(.*)$/.exec(line);
      if (!m) continue;
      oldNo = parseInt(m[1], 10);
      newNo = parseInt(m[3], 10);
      hunk = {
        header: line.slice(0, line.indexOf('@@', 2) + 2),
        section: m[5].replace(/^ /, ''),
        oldStart: oldNo,
        oldLines: m[2] === undefined ? 1 : parseInt(m[2], 10),
        newStart: newNo,
        newLines: m[4] === undefined ? 1 : parseInt(m[4], 10),
        lines: [],
      };
      cur.hunks.push(hunk);
      continue;
    }
    if (!hunk) {
      // Still in the extended header block (index/mode/rename/binary lines).
      if (line.startsWith('--- ')) {
        cur.oldPath = stripDiffPath(line.slice(4));
      } else if (line.startsWith('+++ ')) {
        cur.newPath = stripDiffPath(line.slice(4));
      } else if (line.startsWith('Binary files ') || line.startsWith('GIT binary patch')) {
        cur.binary = true;
      } else if (line.startsWith('rename from ')) {
        cur.oldPath = unquotePath(line.slice(12));
      } else if (line.startsWith('rename to ')) {
        cur.newPath = unquotePath(line.slice(10));
      } else if (line.startsWith('copy from ')) {
        cur.oldPath = unquotePath(line.slice(10));
      } else if (line.startsWith('copy to ')) {
        cur.newPath = unquotePath(line.slice(8));
      } else if (line.startsWith('old mode ')) {
        cur.oldMode = line.slice(9).trim();
      } else if (line.startsWith('new mode ') || line.startsWith('new file mode ')) {
        cur.newMode = line.replace(/^new (file )?mode /, '').trim();
      } else if (line.startsWith('deleted file mode ')) {
        cur.oldMode = line.slice(18).trim();
      }
      continue;
    }
    if (line.startsWith('+')) {
      hunk.lines.push({ t: 'add', oldNo: null, newNo, text: line.slice(1) });
      newNo += 1;
      cur.insertions += 1;
    } else if (line.startsWith('-')) {
      hunk.lines.push({ t: 'del', oldNo, newNo: null, text: line.slice(1) });
      oldNo += 1;
      cur.deletions += 1;
    } else if (line.startsWith('\\')) {
      // "\ No newline at end of file" — belongs to the previous line, not the
      // line counters.
      hunk.lines.push({ t: 'nonl', oldNo: null, newNo: null, text: line.slice(2) });
    } else if (line.startsWith(' ') || line === '') {
      // A truly empty context line arrives as "" from the trailing split, and
      // as " " within a hunk. Both are context.
      if (line === '' && hunk.lines.length === 0) continue;
      hunk.lines.push({ t: 'ctx', oldNo, newNo, text: line.slice(1) });
      oldNo += 1;
      newNo += 1;
    } else {
      // Anything else ends the hunk (e.g. the next file's header block).
      hunk = null;
    }
  }
  return { files };
}

// git puts a name holding a quote, a backslash or a control character in
// quotes, C-style ("a/tab\\there"); octal escapes are bytes of UTF-8.
const ESCAPES = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, '\\': 92 };
function unquotePath(s) {
  if (!/^".*"$/s.test(s)) return s;
  const parts = [];
  const re = /\\([0-7]{3})|\\(.)|[^\\]+/gs;
  for (let m; (m = re.exec(s.slice(1, -1)));) {
    if (m[1]) parts.push(Buffer.from([parseInt(m[1], 8) & 255]));
    else if (m[2]) parts.push(ESCAPES[m[2]] ? Buffer.from([ESCAPES[m[2]]]) : Buffer.from(m[2]));
    else parts.push(Buffer.from(m[0]));
  }
  return Buffer.concat(parts).toString('utf8');
}

// `--- a/some file\t` — git appends a TAB to the ---/+++ paths when the name
// contains a space, and uses /dev/null for an absent side.
function stripDiffPath(s) {
  const t = unquotePath(s.replace(/\t.*$/, ''));
  if (t === '/dev/null') return null;
  // The `./` comes from --no-index, which takes real paths rather than
  // pathspecs and echoes back what it was handed.
  return t.replace(/^[ab]\//, '').replace(/^\.\//, '');
}

// Cut `text` to at most maxBytes, on a line boundary, so a clipped diff never
// ends mid-line (which would render as a bogus half line). Returns
// { text, truncated }.
function truncateToLines(text, maxBytes) {
  const s = String(text);
  if (Buffer.byteLength(s, 'utf8') <= maxBytes) return { text: s, truncated: false };
  // Slice by bytes, then walk back to the last newline. Buffer slicing can land
  // mid-codepoint; the trailing partial line is dropped anyway.
  const buf = Buffer.from(s, 'utf8').subarray(0, maxBytes);
  const cut = buf.toString('utf8');
  const nl = cut.lastIndexOf('\n');
  return { text: nl === -1 ? '' : cut.slice(0, nl + 1), truncated: true };
}

// ---- path validation ---------------------------------------------------
// Lexical jail for a git pathspec. resolveJailed() cannot be used here: a
// deleted or renamed-away file has no inode to realpath, and refusing to diff
// exactly the files a review most needs would defeat the feature. So the check
// is purely lexical — and because the value is only ever handed to `git` as a
// `:(literal)` pathspec (never to fs), lexical is sufficient: git resolves it
// relative to the root we chose, and cannot follow a symlink out of the repo
// for tracked content.
//
// Returns null when acceptable, else { status, error }.
function checkRepoRelPath(rel) {
  if (typeof rel !== 'string' || rel === '') return { status: 400, error: 'Missing path' };
  if (rel.includes('\0')) return { status: 400, error: 'Invalid path' };
  if (path.isAbsolute(rel) || /^[A-Za-z]:/.test(rel)) return { status: 400, error: 'Path must be relative' };
  // Split on both separators: a backslash is a legal byte in a POSIX filename,
  // but treating it as a separator here only ever makes the check stricter.
  for (const seg of rel.split(/[/\\]/)) {
    if (seg === '..') return { status: 403, error: 'Outside working directory' };
    // One spelling per file: "." and "conf/" would name a whole folder, and
    // "./x" slip past checks that compare names.
    if (seg === '.' || seg === '') return { status: 400, error: 'Not a file' };
  }
  return null;
}

// A pathspec that git must treat as an exact, cwd-relative filename. Without
// `:(literal)` a path could carry pathspec magic — `:(top)…` escapes to the
// repository root (outside the jail root, when the root is a subdirectory) and
// `*` globs into unrelated files.
function literalPathspec(rel) {
  return ':(literal)' + rel;
}

// Re-base a repo-root-relative git path onto the jail root. `prefix` is the
// root's path relative to the repository top-level ('' when the root IS the
// top-level). Returns null when the path lies outside the root — which is how a
// pane cwd'd in a subdirectory stays confined to it.
function toRootRelative(repoRelPath, prefix) {
  if (!prefix) return repoRelPath;
  const p = prefix.replace(/\/+$/, '') + '/';
  if (!repoRelPath.startsWith(p)) return null;
  const rest = repoRelPath.slice(p.length);
  return rest || null;
}

// ---- repo info ---------------------------------------------------------
// { repo, top, prefix, branch, head, detached, hasHead } for the repository
// containing `root`. repo:false for "not a git repo / git missing" — callers
// treat that as an empty review surface, never an error.
//
// `prefix` is where `root` sits inside the repo, and it is derived from git's
// own view of the top-level rather than from string surgery on the client's
// input.
async function gitRepoInfo(root) {
  const none = { repo: false, top: null, prefix: '', branch: null, head: null, detached: false, hasHead: false };
  const ask = (...args) => runGit(root, args, { maxBuffer: 65536 });
  const top = await ask('rev-parse', '--show-toplevel');
  if (!top.ok) return none;
  const topPath = top.stdout.trim();
  if (!topPath) return none;
  // `git rev-parse --show-prefix` answers "where is cwd inside the repo"
  // directly, and does it in git's own path vocabulary (trailing slash, forward
  // slashes even on Windows).
  const [pfx, sym, sha] = await Promise.all([
    ask('rev-parse', '--show-prefix'), ask('symbolic-ref', '--quiet', '--short', 'HEAD'), ask('rev-parse', '--short', 'HEAD'),
  ]);
  const prefix = pfx.ok ? pfx.stdout.replace(/\r?\n$/, '').replace(/\/+$/, '') : '';
  const branch = sym.ok && sym.status === 0 ? sym.stdout.trim() : null;
  const head = sha.ok && sha.status === 0 ? sha.stdout.trim() : null;
  return {
    repo: true,
    top: topPath,
    prefix,
    branch,
    head,
    detached: !!head && !branch,
    hasHead: !!head,
  };
}

// ---- status ------------------------------------------------------------
// Changed files for the worktree at `root`, scoped to the root subtree.
//
// opts: { max, isAllowed(rootRelPath) → bool }. `isAllowed` is the deny-list
// hook — the caller passes filebrowser.isDenied so a changed `.env` never
// appears (and so cannot be asked for by the diff route either).
// countsTimeout: ms the per-file line counts may take (default: any command's).
//
// Returns { repo, branch, head, detached, files, truncated }.
async function gitStatus(root, opts) {
  const options = opts || {};
  const max = options.max || 2000;
  const allow = options.isAllowed || (() => true);
  const info = await gitRepoInfo(root);
  const base = { repo: info.repo, branch: info.branch, head: info.head, detached: info.detached, files: [], truncated: false };
  if (!info.repo) return base;

  // `-- .` scopes to the root's subtree; paths still come back
  // repo-root-relative, so they are re-based below. Untracked directories stay
  // collapsed (no -uall) — expanding one could mean walking node_modules.
  const status = runGit(root, ['status', '--porcelain=v1', '-z', NO_SUBMODULES, '--', '.'], { maxBuffer: 8 * 1024 * 1024 });

  // Stats are one extra call for the whole subtree rather than one per file.
  // Untracked files aren't in a diff against HEAD, so they carry null counts —
  // counting them would mean reading every new file off disk.
  // On a huge tree they can take too long; the list is worth having without.
  const counts = runGit(root, [...DIFF_CONFIG, 'diff', '--no-color', '--no-ext-diff', '--no-textconv',
    NO_SUBMODULES, '--numstat', '-z', '-M', info.hasHead ? 'HEAD' : EMPTY_TREE, '--', '.'], { maxBuffer: 8 * 1024 * 1024, timeout: options.countsTimeout })
    .catch(() => ({ ok: false }));
  const [st, numstat] = await Promise.all([status, counts]);
  if (!st.ok) return base;
  const stats = new Map();
  if (numstat.ok) {
    for (const s of parseNumstatZ(numstat.stdout)) stats.set(s.path, s);
  }

  const files = [];
  let truncated = st.truncated;
  for (const e of parseStatusPorcelainZ(st.stdout)) {
    if (e.status === 'ignored') continue;
    const rel = toRootRelative(e.path, info.prefix);
    if (rel === null) continue; // outside the jail root
    if (!allow(rel)) continue;  // deny-list (.env, .ssh, …)
    const oldRel = e.oldPath ? toRootRelative(e.oldPath, info.prefix) : null;
    if (e.oldPath && (oldRel === null || !allow(oldRel))) continue;
    if (files.length >= max) { truncated = true; break; }
    const s = stats.get(e.path) || null;
    files.push({
      path: rel,
      oldPath: oldRel,
      x: e.x, y: e.y,
      status: e.status,
      staged: e.staged,
      unstaged: e.unstaged,
      untracked: e.untracked,
      unmerged: e.unmerged,
      isDir: e.isDir,
      insertions: s ? s.insertions : null,
      deletions: s ? s.deletions : null,
      binary: s ? s.binary : false,
    });
  }
  files.sort((a, b) => a.path.localeCompare(b.path));
  return { ...base, files, truncated };
}

// ---- diff --------------------------------------------------------------
// Unified diff for ONE file in the worktree at `root`. `rel` is root-relative
// and must already have passed checkRepoRelPath + the deny-list.
//
// opts: { maxBytes, context, oldPath, untracked }.
//   oldPath   the rename origin, so a renamed file diffs as a rename instead of
//             as a whole-file addition (git needs both pathspecs to pair them).
//   untracked switches to `--no-index` against /dev/null, the only way to see a
//             new file's contents without staging it — staging would mutate the
//             repo, which this feature must never do.
//
// Returns { ok, error, binary, truncated, insertions, deletions, hunks, files }.
async function gitFileDiff(root, rel, opts) {
  const options = opts || {};
  const maxBytes = options.maxBytes || 1024 * 1024;
  const context = Math.max(0, Math.min(20, options.context == null ? 3 : options.context));
  const info = await gitRepoInfo(root);
  if (!info.repo) return { ok: false, error: 'Not a git repository', status: 404 };

  // maxBuffer sits above the byte cap so the cap (not the buffer) decides where
  // the diff is cut — execFile's maxBuffer is only approximate, and overshoot
  // is handled by truncateToLines below.
  const maxBuffer = maxBytes + 4 * 1024 * 1024;
  let r;
  if (options.untracked) {
    // --no-index reads the file straight off disk. The caller has already
    // realpath-jailed it (an untracked file does exist, so it can be), which is
    // what stops a symlink pointing outside the root from being read here.
    r = await runGit(root, [...DIFF_CONFIG, 'diff', '--no-color', '--no-ext-diff', '--no-textconv',
      '--no-index', `--unified=${context}`, '--', '/dev/null', './' + rel], { maxBuffer });
  } else {
    const specs = [literalPathspec(rel)];
    if (options.oldPath && options.oldPath !== rel) specs.push(literalPathspec(options.oldPath));
    r = await runGit(root, [...DIFF_CONFIG, 'diff', '--no-color', '--no-ext-diff', '--no-textconv',
      NO_SUBMODULES, `--unified=${context}`, '-M', info.hasHead ? 'HEAD' : EMPTY_TREE, '--', ...specs], { maxBuffer });
  }
  if (!r.ok) return { ok: false, error: 'Could not diff this file', status: 500 };

  const cut = truncateToLines(r.stdout, maxBytes);
  const truncated = cut.truncated || r.truncated;
  const parsed = parseUnifiedDiff(cut.text);
  // A pathspec that is a folder matches everything below it, and only the path
  // asked for went through the deny-list. (A deleted folder has nothing on
  // disk to test, so this looks at what git answered.) A file that became a
  // folder of the same name is still a file to show.
  if (!options.untracked) {
    const asked = [rel, options.oldPath].filter(Boolean).map((p) => (info.prefix ? `${info.prefix}/${p}` : p));
    const below = (p) => !!p && !asked.includes(p) && asked.some((a) => p.startsWith(`${a}/`));
    const kept = parsed.files.filter((f) => !below(f.oldPath) && !below(f.newPath));
    if (!kept.length && parsed.files.length) return { ok: false, error: 'Not a file', status: 400 };
    parsed.files = kept;
  }
  let insertions = 0;
  let deletions = 0;
  let binary = false;
  const hunks = [];
  for (const f of parsed.files) {
    insertions += f.insertions;
    deletions += f.deletions;
    if (f.binary) binary = true;
    for (const h of f.hunks) hunks.push({ ...h, file: f.newPath || f.oldPath || rel });
  }
  return {
    ok: true,
    binary,
    truncated,
    insertions,
    deletions,
    hunks,
    // The extended header of each file diff, for the "new file mode" /
    // "rename from" context the UI shows above the hunks.
    files: parsed.files.map((f) => ({
      oldPath: f.oldPath, newPath: f.newPath,
      oldMode: f.oldMode, newMode: f.newMode, binary: f.binary,
      insertions: f.insertions, deletions: f.deletions,
      hunkCount: f.hunks.length,
    })),
  };
}

module.exports = {
  EMPTY_TREE,
  runGit,
  parseStatusPorcelainZ,
  parseNumstatZ,
  parseUnifiedDiff,
  truncateToLines,
  checkRepoRelPath,
  literalPathspec,
  toRootRelative,
  statusOf,
  gitRepoInfo,
  gitStatus,
  gitFileDiff,
};
