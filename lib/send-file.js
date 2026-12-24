'use strict';

// Streaming one file as a response body.
//
//   openFile(abs)                    -> { fh, st }: open, and what it is by the
//                                       open file itself, not an earlier stat.
//                                       abs is a real path that was checked;
//                                       if a link has taken its place since,
//                                       this fails
//   streamFile(res, fh, start, end)  sends exactly those bytes; closes fh
//
// Files here are being written while they are read (logs, renders), and phones
// drop off mid-download. So: never more bytes than the declared length (they
// would land in front of the next response on the connection), a cut
// connection rather than a silent wait when there are fewer, and the file
// closed however it ends.

const fs = require('fs');
const { pipeline } = require('stream');
const { realpath } = require('./filebrowser');

// O_NONBLOCK: opening a named pipe nobody writes to would otherwise hold one
// of the few threads all file access shares. No effect on regular files.
const FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0);

// Is the open file the one at this very path, not one behind a link that was
// put there between the check and the opening? Linux says what was opened.
// Elsewhere the path is looked at again.
async function isAt(fh, st, abs) {
  if (process.platform === 'linux') {
    const at = await fs.promises.readlink(`/proc/self/fd/${fh.fd}`).catch(() => null);
    if (at) return at === abs || at === `${abs} (deleted)`; // written anew meanwhile
  }
  try {
    const now = await fs.promises.lstat(abs);
    // A file that was replaced as a whole is not the same one, and no harm.
    if (now.isSymbolicLink() || realpath(abs) !== abs) return false;
    return (now.ino === st.ino && now.dev === st.dev) || !now.ino || st.nlink === 0;
  } catch (_) { return st.nlink === 0; }
}

async function openFile(abs) {
  const fh = await fs.promises.open(abs, FLAGS);
  try {
    const st = await fh.stat();
    if (!st.isFile()) throw Object.assign(new Error('Not a file'), { status: 400 });
    if (!(await isAt(fh, st, abs))) throw Object.assign(new Error('This path leads to another file now'), { status: 409 });
    return { fh, st };
  } catch (err) {
    await fh.close().catch(() => {});
    throw err;
  }
}

function streamFile(res, fh, start, end) {
  const want = end - start + 1;
  if (want <= 0 || res.destroyed) {
    fh.close().catch(() => {});
    res.end();
    return;
  }
  pipeline(fh.createReadStream({ start, end }), async function* exactly(src) {
    let got = 0;
    for await (const chunk of src) { got += chunk.length; yield chunk; }
    if (got < want) throw new Error('the file shrank'); // pipeline then cuts the connection
  }, res, () => {});
}

module.exports = { openFile, streamFile };
