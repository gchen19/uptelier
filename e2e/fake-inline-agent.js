#!/usr/bin/env node
// A scripted agent that draws on the normal screen, as Claude Code does by
// default: rules around "❯ ", a footer below. Ctrl-Z or a kill leaves its box
// on the screen with the shell's prompt under it. /exit leaves cleanly.
// Every message it gets is answered with MSG<text>.
// FAKE_REDRAW_MS: how long it takes to draw its box again in a new size.
// FAKE_REPRINT_MS: in a new size it prints a long conversation again first.
const o = process.stdout;
let inp = '';
let printing = false; // the box comes after it
function draw(first) {
  if (printing) return;
  const r = '─'.repeat(o.columns || 80);
  if (!first) o.write('\x1b[1A\r\x1b[J');
  o.write(`${r}\r\n❯ ${inp}\r\n${r}\r\n  ? for shortcuts\x1b[2A\r\x1b[${2 + inp.length}C`);
}
const leave = () => { o.write('\x1b[2B\r\n'); process.stdin.setRawMode(false); };
o.write('Inline Agent\r\n');
process.stdin.setRawMode(true);
process.stdin.setEncoding('utf8');
draw(true);
process.stdin.on('data', (d) => {
  for (const ch of d) {
    if (ch === '\x1a') { leave(); process.kill(process.pid, 'SIGSTOP'); return; }
    if (ch === '\x7f') inp = inp.slice(0, -1);
    else if (ch === '\r') {
      o.write('\x1b[1A\r\x1b[J');
      if (inp === '/exit') { inp = ''; draw(true); leave(); process.exit(0); }
      o.write(`> ${inp}\r\n● MSG<${inp}>\r\n`);
      inp = '';
      draw(true);
      continue;
    } else if (ch >= ' ') inp += ch;
    draw();
  }
});
let redraw = 0;
const reprint = (until, n) => {
  if (Date.now() > until) { printing = false; draw(true); return; }
  o.write(`  line ${n} of what was said before\r\n`);
  redraw = setTimeout(reprint, 60, until, n + 1);
};
o.on('resize', () => {
  clearTimeout(redraw);
  const ms = +process.env.FAKE_REPRINT_MS;
  if (ms) { printing = true; o.write('\x1b[2J\x1b[H'); reprint(Date.now() + ms, 1); } else redraw = setTimeout(draw, +process.env.FAKE_REDRAW_MS || 0);
});
process.on('SIGCONT', () => { process.stdin.setRawMode(true); draw(true); });
process.on('SIGTERM', () => { leave(); process.exit(1); });
