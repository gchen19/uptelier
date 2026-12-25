'use strict';
// Which version this copy of Hearthbay is: the commit its folder is on, read
// when the server starts, so it names what runs and not what an update has put
// in the folder since. Read from .git itself: a service may have no git on its
// PATH, or one that refuses a folder of another owner.
//
//   node lib/version.js     prints the commit of this folder, or an empty line
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

const text = (...p) => { try { return fs.readFileSync(path.join(...p), 'utf8').trim(); } catch (_) { return ''; } };
const sha = (s) => (/^[0-9a-f]{40,64}$/.test(s) ? s : null);

// -> { commit, branch }, each null when not known (a copy without git, say).
function readCommit(dir) {
  let git = path.join(dir, '.git');
  // In a worktree .git is a file that says where to look; branches are shared.
  const link = /^gitdir: (.+)$/m.exec(text(git));
  if (link) git = path.resolve(dir, link[1].trim());
  const head = text(git, 'HEAD');
  const ref = /^ref: (refs\/\S+)$/.exec(head);
  if (!ref) return { commit: sha(head), branch: null };
  const common = path.resolve(git, text(git, 'commondir') || '.');
  const packed = () => (text(common, 'packed-refs').split('\n').find((l) => l.trim().endsWith(` ${ref[1]}`)) || '').split(' ')[0];
  return {
    commit: sha(text(git, ref[1])) || sha(text(common, ref[1])) || sha(packed()),
    branch: ref[1].replace(/^refs\/heads\//, ''),
  };
}

// When that commit was made, or null. Only git can say (it is compressed).
function commitDate(dir, commit) {
  return new Promise((resolve) => {
    if (!commit) return resolve(null);
    execFile('git', ['log', '-1', '--format=%cI', commit], { cwd: dir, timeout: 5000, windowsHide: true, encoding: 'utf8' }, (err, out) => {
      const at = err ? NaN : Date.parse(String(out).trim());
      resolve(Number.isFinite(at) ? new Date(at).toISOString() : null);
    });
  });
}

// A folder as people write it: ~ for the home folder.
function tilde(dir, home = os.homedir()) {
  const rel = home && path.relative(home, dir);
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? `~${path.sep}${rel}` : dir;
}

module.exports = { readCommit, commitDate, tilde, HEADER: 'X-Hearthbay-Version' };
if (require.main === module) console.log(readCommit(path.join(__dirname, '..')).commit || '');
