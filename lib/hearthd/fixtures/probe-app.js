// Stand-in TUI for the hearthd integration tests. Enables alt screen + mouse
// (SGR) + bracketed paste, records every input chunk (hex) and every resize to
// the log file given as argv[2], and reacts to single-key commands:
//   !  ring a standalone bell          @  set the title (OSC ... BEL, not a bell)
//   #  print 40 lines                  %  print wide / emoji / combining chars
//   Q  leave the alt screen and exit
const fs = require('fs');

const LOG = process.argv[2];
const rec = (s) => fs.appendFileSync(LOG, `${s}\n`);
rec(`start ${process.stdout.columns}x${process.stdout.rows} isTTY=${process.stdin.isTTY}`);
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdout.write('\x1b[?1049h\x1b[?1000h\x1b[?1006h\x1b[?2004h\x1b[H\x1b[2JPROBE-READY\r\n');
process.stdin.on('data', (b) => {
  rec(`in ${b.toString('hex')}`);
  const s = b.toString();
  if (s === '!') process.stdout.write('\x07');
  if (s === '@') process.stdout.write('\x1b]0;title\x07');
  if (s === '#') for (let i = 0; i < 40; i++) process.stdout.write(`line ${i} ${'x'.repeat(30)}\r\n`);
  if (s === '%') process.stdout.write('wide: 漢字かな 😀🎉 é ñ |end\r\n');
  if (s === 'Q') { process.stdout.write('\x1b[?1049l'); process.exit(0); }
});
process.stdout.on('resize', () => rec(`resize ${process.stdout.columns}x${process.stdout.rows}`));
setInterval(() => {}, 1 << 30);
