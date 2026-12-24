#!/usr/bin/env node
// A scripted agent that draws on the normal screen, as Claude Code does by
// default: rules around "❯ ", a footer below. Ctrl-Z or a kill leaves its box
// on the screen with the shell's prompt under it. /exit leaves cleanly.
// Every message it gets is answered with MSG<text>.
const o = process.stdout;
let inp = '';
function draw(first) {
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
process.on('SIGCONT', () => { process.stdin.setRawMode(true); draw(true); });
process.on('SIGTERM', () => { leave(); process.exit(1); });
