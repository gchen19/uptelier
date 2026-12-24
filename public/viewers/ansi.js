// Terminal output with ANSI escapes -> runs of styled text. Pure.
//   parseAnsi(text) -> [{ text, fg, bg, bold, dim, italic, underline }]
// fg/bg are null, a palette index 0-15, or '#rrggbb'. Carriage returns are applied
// the way a terminal does (progress bars leave their last state only).
const cube = (n) => {
  if (n >= 232) { const v = 8 + (n - 232) * 10; return hex(v, v, v); }
  n -= 16;
  const f = (x) => (x ? 55 + x * 40 : 0);
  return hex(f(Math.floor(n / 36)), f(Math.floor(n / 6) % 6), f(n % 6));
};
const hex = (r, g, b) => `#${[r, g, b].map((v) => Math.max(0, Math.min(255, v | 0)).toString(16).padStart(2, '0')).join('')}`;

export function applyReturns(s) {
  if (!/[\r\b]/.test(s)) return s;
  return s.replace(/\r+\n/g, '\n').split('\n').map((l) => {
    if (l.includes('\b')) { // backspaces rub out plain characters
      const out = [];
      for (const ch of l) if (ch === '\b') out.pop(); else out.push(ch);
      l = out.join('');
    }
    const i = l.lastIndexOf('\r');
    if (i < 0) return l;
    const parts = l.split('\r').filter(Boolean);
    return parts.length ? parts[parts.length - 1] : '';
  }).join('\n');
}

export function parseAnsi(input) {
  const s = applyReturns(input);
  const out = [];
  let st = {};
  const push = (t) => {
    // eslint-disable-next-line no-control-regex
    t = t.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '');
    if (!t) return;
    const last = out[out.length - 1];
    const r = { text: t, fg: null, bg: null, ...st };
    if (r.inv) { [r.fg, r.bg] = [r.bg ?? 'bg', r.fg ?? 'fg']; }
    delete r.inv;
    if (last && ['fg', 'bg', 'bold', 'dim', 'italic', 'underline'].every((k) => (last[k] || null) === (r[k] || null) && (last[k] ?? null) === (r[k] ?? null))) last.text += t; else out.push(r);
  };
  // CSI, OSC (titles, hyperlinks) and two-character escapes
  // eslint-disable-next-line no-control-regex
  const re = /\u001b\[([0-9;:?]*)([ -/]*[@-~])|\u001b\][^\u0007\u001b]{0,4000}(?:\u0007|\u001b\\)|\u001b[()#][0-9A-Za-z]|\u001b[@-Z\\^_=>a-z]/g;
  let i = 0, m;
  while ((m = re.exec(s))) {
    push(s.slice(i, m.index));
    i = m.index + m[0].length;
    if (m[2] === 'm') st = sgr(st, m[1]);
  }
  push(s.slice(i));
  return out;
}

function sgr(prev, codes) {
  const st = { ...prev };
  const c = codes.split(/[;:]/).map((x) => (x === '' ? 0 : Number(x)));
  for (let i = 0; i < c.length; i++) {
    const n = c[i];
    if (n === 0) { for (const k of Object.keys(st)) delete st[k]; } else if (n === 1) st.bold = true; else if (n === 2) st.dim = true; else if (n === 3) st.italic = true;
    else if (n === 4) st.underline = true; else if (n === 7) st.inv = true; else if (n === 22) { delete st.bold; delete st.dim; } else if (n === 23) delete st.italic; else if (n === 24) delete st.underline; else if (n === 27) delete st.inv;
    else if (n >= 30 && n <= 37) st.fg = n - 30; else if (n >= 90 && n <= 97) st.fg = n - 82; else if (n === 39) delete st.fg;
    else if (n >= 40 && n <= 47) st.bg = n - 40; else if (n >= 100 && n <= 107) st.bg = n - 92; else if (n === 49) delete st.bg;
    else if (n === 38 || n === 48) {
      const k = n === 38 ? 'fg' : 'bg';
      if (c[i + 1] === 5) { const v = c[i + 2]; if (v >= 0 && v < 256) st[k] = v < 16 ? v : cube(v); i += 2; } else if (c[i + 1] === 2) { st[k] = hex(c[i + 2], c[i + 3], c[i + 4]); i += 4; }
    }
  }
  return st;
}
