#!/usr/bin/env node
// A scripted stand-in for the first start of a full-screen agent, for the
// chat-view end-to-end tests, shaped like Claude Code 2.1.357: a theme picker
// with a preview under it, a page that waits for Enter, the folder-trust
// question (on the normal screen, the rest of it empty), then the full-screen
// input box with its own drawn cursor on the placeholder. It never stops
// drawing, as falling snow or a clock would. "/help" and "/code" open a page
// without options and one that asks for a pasted code; "/classic" asks what was
// wrong, then goes on on the normal screen. Rows are printed through the edge,
// as Windows' console repaints them: every row counts as wrapped. A wheel turn
// moves what is above the box ("scrolled N").
const out = process.stdout;
let cols = out.columns || 80, rows = out.rows || 24;
const THEMES = ['Auto (match terminal)', 'Dark mode', 'Light mode'];
const TRUST = ['No, exit', 'Yes, I trust this folder'];
let state = 'theme', sel = 0, input = '', scroll = 0, code = '', theme = '', n = 0, wheel = 0;
const log = [];
const list = (o, tick) => o.map((l, i) => `${i === sel ? ' ❯ ' : '   '}${tick ? (i ? '  ' : '✔ ') : ''}${l}`);

function draw() {
  let L;
  if (state === 'theme') {
    const dash = ` ${'╌'.repeat(cols - 3)}`;
    L = [" Let's get started.", '', ' Choose the text style that looks best with', ' your terminal', ' To change this later, run /theme', '', ...list(THEMES, true), '', dash, '  1  function greet() {', '  2 -  console.log("Hello, World!");', '  2 +  console.log("Hello, Agent!");', '  3  }', dash, '', ' enter to continue · ctrl+t to disable', ' highlighting'];
  } else if (state === 'notes') L = [' Security notes:', '', ' 1. Agents can make mistakes', '    Review what they write.', '', ' 2. Only use it with code you trust', '', ' Press Enter to continue…'];
  else if (state === 'trust') L = [' Trust this folder?', '', ` ${process.cwd()}`.slice(0, cols - 1), '', ...list(TRUST), '', ' enter to confirm · esc to cancel'];
  if (L) { out.write(`\x1b[?25l\x1b[2J\x1b[H${L.join('\r\n')}`); return; }
  const rule = '─'.repeat(cols);
  let T = [` Agent v1  ${theme}${wheel ? `  scrolled ${wheel}` : ''}`, '', '   indented three', '', ...log], B = [];
  if (state === 'help') { T = Array.from({ length: 60 }, (_, i) => ` help line ${i + 1}`).slice(scroll); B = ['', ' ↑/↓ to scroll · Esc to close']; }
  else if (state === 'code') B = [' Browser didn\'t open? Use the link', '', ` Paste code here if prompted > ${'*'.repeat(code.length)}`];
  else if (state === 'why') B = ['▔'.repeat(cols), '  What made you switch back?', `  > ${input}`, '', '  enter to send · esc to skip'];
  else {
    const m = /^\/\w*$/.test(input) ? ['help', 'code', 'classic', 'exit'].filter((c) => `/${c}`.startsWith(input)) : [];
    B = [...m.map((c, i) => `${i ? '    ' : '  ❯ '}/${c.padEnd(12)}does ${c}`), rule, input ? `❯ ${input}\x1b[7m \x1b[27m` : '❯ \x1b[7mT\x1b[27m\x1b[2mry "fix the bracket"\x1b[22m', rule, '  ⏵⏵ auto mode on (shift+tab to cycle)'];
  }
  T = T.slice(0, rows - B.length);
  while (T.length < rows - B.length) T.push('');
  T[1] = ' '.repeat(n % 20) + '*'; // the snow
  // eslint-disable-next-line no-control-regex
  const full = (l) => l + ' '.repeat(Math.max(0, cols - l.replace(/\x1b\[\d*m/g, '').length));
  out.write(`\x1b[H${[...T, ...B].map(full).join('')}`);
}
function start() { state = 'idle'; out.write('\x1b[?1049h\x1b[?1000h\x1b[?1006h\x1b[2J'); setInterval(() => { n++; draw(); }, 120); }
function quit() { out.write('\x1b[?2004l\x1b[?1000l\x1b[?1006l\x1b[?1049l\x1b[?25h\x1b[2J\x1b[H'); process.exit(0); }
process.stdin.setRawMode(true);
out.write('\x1b[?2004h');
process.stdin.on('data', (d) => {
  const s = d.toString().replace(/\x1b\[20[01]~/g, '').replace(/\x1b\[<(\d+);\d+;\d+[Mm]/g, (_, b) => { if (b === '64') wheel++; else if (b === '65') wheel = Math.max(0, wheel - 1); return ''; });
  for (const k of s.match(/\x1b\[?[A-D]?|[\s\S]/g) || []) {
    const len = state === 'theme' ? THEMES.length : 2;
    if (k === '\x03') quit();
    else if (state === 'theme' || state === 'trust') {
      if (/A$/.test(k)) sel = (sel + len - 1) % len;
      else if (/B$/.test(k)) sel = (sel + 1) % len;
      else if (k === '\r') { if (state === 'theme') { theme = THEMES[sel]; state = 'notes'; } else if (sel) start(); else quit(); sel = 0; }
    } else if (state === 'notes') { if (k === '\r') state = 'trust'; }
    else if (state === 'help') { if (/A$/.test(k)) scroll = Math.max(0, scroll - 1); else if (/B$/.test(k)) scroll++; else if (k === '\x1b') state = 'idle'; }
    else if (state === 'code') { if (k === '\r') { log.push(` signed in with ${code}`); state = 'idle'; } else if (k === '\x1b') state = 'idle'; else code += k; }
    else if (state === 'why') { if (k === '\r' || k === '\x1b') { log.push(k === '\r' ? `● noted: ${input}` : '● skipped'); input = ''; state = 'idle'; out.write('\x1b[?1000l\x1b[?1006l\x1b[?1049l\x1b[2J'); } else if (k === '\x7f') input = input.slice(0, -1); else if (k >= ' ') input += k; }
    else if (k === '\r') { const t = input; input = ''; if (t === '/exit') quit(); if (t === '/help') state = 'help'; else if (t === '/code') { code = ''; state = 'code'; } else if (t === '/classic') state = 'why'; else if (t) log.push(`❯ ${t}`, '● ok'); }
    else if (k === '\x7f') input = input.slice(0, -1);
    else if (k === '\x15') input = '';
    else if (k >= ' ') input += k;
  }
  draw();
});
out.on('resize', () => { cols = out.columns; rows = out.rows; out.write('\x1b[2J'); draw(); });
draw();
