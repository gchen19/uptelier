// Office number formats ("#,##0.00", "0.0%", "yyyy-mm-dd", "[Red]-0.0;…"). Pure.
const cache = new Map();
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

// The formats a workbook may use by number without defining them.
export const BUILTIN = {
  0: 'General', 1: '0', 2: '0.00', 3: '#,##0', 4: '#,##0.00', 5: '$#,##0;-$#,##0', 6: '$#,##0;-$#,##0', 7: '$#,##0.00;-$#,##0.00', 8: '$#,##0.00;-$#,##0.00',
  9: '0%', 10: '0.00%', 11: '0.00E+00', 12: '# ?/?', 13: '# ??/??', 14: 'yyyy-mm-dd', 15: 'd-mmm-yy', 16: 'd-mmm', 17: 'mmm-yy', 18: 'h:mm AM/PM', 19: 'h:mm:ss AM/PM', 20: 'h:mm', 21: 'h:mm:ss', 22: 'yyyy-mm-dd h:mm',
  37: '#,##0;(#,##0)', 38: '#,##0;(#,##0)', 39: '#,##0.00;(#,##0.00)', 40: '#,##0.00;(#,##0.00)', 45: 'mm:ss', 46: '[h]:mm:ss', 47: 'mm:ss.0', 48: '##0.0E+0', 49: '@',
};

function tokenize(f) {
  const out = [];
  let i = 0;
  while (i < f.length) {
    const c = f[i];
    if (c === '"') { const e = f.indexOf('"', i + 1); out.push(['s', f.slice(i + 1, e < 0 ? f.length : e)]); i = e < 0 ? f.length : e + 1; }
    else if (c === '\\') { out.push(['s', f[i + 1] || '']); i += 2; }
    else if (c === '_') { out.push(['s', ' ']); i += 2; }
    else if (c === '*') i += 2;
    else if (c === '[') {
      const e = f.indexOf(']', i);
      const b = f.slice(i + 1, e < 0 ? f.length : e);
      if (/^(h+|m+|s+)$/i.test(b)) out.push(['e', b.toLowerCase()]);
      else if (b[0] === '$') { const cur = b.slice(1).split('-')[0]; if (cur) out.push(['s', cur]); }
      else if (/^[<>=]/.test(b)) out.push(['c', b]);
      i = e < 0 ? f.length : e + 1;
    } else {
      const am = /^(AM\/PM|A\/P)/i.exec(f.slice(i));
      if (am) { out.push(['a', am[1]]); i += am[1].length; continue; }
      const d = /^(y+|m+|d+|h+|s+)/i.exec(f.slice(i));
      if (d) { out.push(['d', d[1].toLowerCase()]); i += d[1].length; continue; }
      const ex = /^E[+-]/i.exec(f.slice(i));
      if (ex) { out.push(['x', ex[0]]); i += 2; continue; }
      if ('0#?.,%/@'.includes(c)) out.push(['n', c]); else out.push(['s', c]);
      i++;
    }
  }
  return out;
}
function sections(f) {
  if (cache.has(f)) return cache.get(f);
  const parts = [];
  let cur = '', q = false;
  for (let i = 0; i < f.length; i++) {
    const c = f[i];
    if (c === '\\') { cur += c + (f[++i] || ''); continue; }
    if (c === '"') q = !q;
    if (c === ';' && !q) { parts.push(cur); cur = ''; } else cur += c;
  }
  parts.push(cur);
  const out = parts.map((p) => {
    const tk = tokenize(p);
    return { tk, general: /^general$/i.test(p.replace(/\[[^\]]*\]/g, '').trim()), date: tk.some((t) => t[0] === 'd' || t[0] === 'e') };
  });
  if (cache.size > 2000) cache.clear();
  cache.set(f, out);
  return out;
}
export const isDateFormat = (f) => !!f && !/^general$/i.test(f) && sections(f)[0].date;

export function general(v) {
  if (!Number.isFinite(v)) return String(v);
  if (Number.isInteger(v) && Math.abs(v) < 1e15) return String(v);
  const a = Math.abs(v);
  if (a >= 1e-9 && a < 1e11) {
    const s = a >= 1e-4 ? String(+v.toPrecision(10)) : fixed(a, 12).replace(/\.?0+$/, '');
    if (a >= 1e-4) return s;
    if (s.length <= 11 && Math.abs(Number(s) - a) < a * 1e-9) return v < 0 ? `-${s}` : s;
  }
  return v.toExponential(5).replace(/\.?0+e/, 'e').replace(/e([+-])(\d)$/, 'e$10$2').replace('e', 'E');
}
// a >= 0 with n decimals, the way spreadsheets round: the number is taken as the
// 15 digits it stands for, halves go up. toFixed() works on the binary value and
// turns 1.005 into 1.00.
export function fixed(a, n) {
  if (!(a < 1e15)) return a < 1e21 ? a.toFixed(n) : String(a);
  const [m, e] = a.toExponential(14).split('e');
  const digits = m.replace('.', ''), point = Number(e) + 1; // 0.digits * 10^point
  const keep = point + n;
  let q = keep <= 0 ? '' : digits.slice(0, keep).padEnd(keep, '0');
  if (keep >= 0 && keep < digits.length && digits[keep] >= '5') q = String(BigInt(q || '0') + 1n).padStart(q.length, '0');
  q = q.padStart(n + 1, '0');
  return n ? `${q.slice(0, -n)}.${q.slice(-n)}` : q;
}

// Excel day number -> parts. 1900 is (wrongly) a leap year to Excel, so day 60
// is 29 February 1900 and everything before it is off by one.
export function serialToDate(serial, date1904 = false) {
  let days = Math.floor(serial);
  let secs = Math.round((serial - days) * 86400 * 1000) / 1000;
  if (secs >= 86400) { days++; secs -= 86400; }
  if (date1904) days += 1462;
  const base = days < 60 ? Date.UTC(1899, 11, 31) : Date.UTC(1899, 11, 30);
  const d = new Date(base + days * 864e5);
  return { y: d.getUTCFullYear(), mo: d.getUTCMonth(), d: d.getUTCDate(), wd: d.getUTCDay(), secs };
}

function formatDate(v, tk, d1904) {
  if (v < 0 || v >= 2958466) return general(v); // Excel's calendar ends with the year 9999
  const frac = tk.some((t, i) => t[0] === 'n' && t[1] === '.' && tk[i + 1] && tk[i + 1][1] === '0');
  const p = serialToDate(frac ? v : Math.round(v * 86400) / 86400, d1904);
  const s = p.secs, H = Math.floor(s / 3600), M = Math.floor(s / 60) % 60, S = s % 60;
  const ap = tk.some((t) => t[0] === 'a');
  const pad = (n, l) => String(n).padStart(l, '0');
  let out = '';
  const codes = tk.map((t) => (t[0] === 'd' || t[0] === 'e' ? t[1][0] : ''));
  for (let i = 0; i < tk.length; i++) {
    const [k, x] = tk[i];
    if (k === 's') out += x;
    else if (k === 'a') out += x.length > 3 ? (H < 12 ? 'AM' : 'PM') : (H < 12 ? 'A' : 'P');
    else if (k === 'e') { const t = frac ? v * 86400 : Math.round(v * 86400); out += pad(Math.floor(t / { h: 3600, m: 60, s: 1 }[x[0]] + 1e-7), x.length); }
    else if (k === 'd') {
      const c = x[0], l = x.length;
      if (c === 'y') out += l <= 2 ? pad(p.y % 100, 2) : p.y;
      else if (c === 'd') out += l === 1 ? p.d : l === 2 ? pad(p.d, 2) : l === 3 ? DAYS[p.wd].slice(0, 3) : DAYS[p.wd];
      else if (c === 'h') { const h = ap ? H % 12 || 12 : H; out += pad(h, l > 1 ? 2 : 1); }
      else if (c === 's') out += pad(Math.floor(S), l > 1 ? 2 : 1);
      else { // m is minutes next to hours or seconds, else a month
        const prev = codes.slice(0, i).reverse().find(Boolean), next = codes.slice(i + 1).find(Boolean);
        if (l <= 2 && (prev === 'h' || next === 's')) out += pad(M, l > 1 ? 2 : 1);
        else out += l === 1 ? p.mo + 1 : l === 2 ? pad(p.mo + 1, 2) : l === 3 ? MONTHS[p.mo].slice(0, 3) : l === 5 ? MONTHS[p.mo][0] : MONTHS[p.mo];
      }
    } else if (k === 'n') {
      if (x === '.' && tk[i + 1] && tk[i + 1][1] === '0') { let n = 0; while (tk[i + 1] && tk[i + 1][0] === 'n' && tk[i + 1][1] === '0') { n++; i++; } out += (S % 1).toFixed(n).slice(1); } else out += x === '@' ? '' : x;
    }
  }
  return out;
}

function formatFraction(v, tk) {
  const i = tk.findIndex((t) => t[0] === 'n' && t[1] === '/');
  let digits = 0;
  while (tk[i + 1 + digits] && tk[i + 1 + digits][0] === 'n') digits++;
  const max = 10 ** Math.max(1, Math.min(3, digits)) - 1;
  const whole = Math.floor(v);
  const f = v - whole;
  let best = [0, 1, f];
  for (let q = 1; q <= max; q++) { const n = Math.round(f * q); const e = Math.abs(f - n / q); if (e < best[2] - 1e-9) best = [n, q, e]; }
  if (!best[0]) return String(whole);
  if (best[0] === best[1]) return String(whole + 1);
  return `${whole ? `${whole} ` : ''}${best[0]}/${best[1]}`;
}

function formatPlain(v, tk) { // v >= 0
  const nIdx = tk.map((t, i) => (t[0] === 'n' && '0#?.,'.includes(t[1]) ? i : -1)).filter((i) => i >= 0);
  const pct = tk.filter((t) => t[0] === 'n' && t[1] === '%').length;
  if (!nIdx.length) return tk.map((t) => (t[0] === 's' ? t[1] : t[0] === 'n' && t[1] === '%' ? '%' : t[1] === '@' ? general(v) : '')).join('');
  if (tk.some((t) => t[0] === 'n' && t[1] === '/')) return formatFraction(v, tk);
  v *= 100 ** pct;
  const xi = tk.findIndex((t) => t[0] === 'x');
  const mant = nIdx.filter((i) => xi < 0 || i < xi);
  const dot = mant.find((i) => tk[i][1] === '.');
  const intT = mant.filter((i) => dot === undefined || i < dot), fracT = dot === undefined ? [] : mant.filter((i) => i > dot && tk[i][1] !== ',');
  // Commas after the last digit scale by thousands; between digits they group.
  const lastDigit = Math.max(...intT.filter((i) => tk[i][1] !== ','), -1);
  const scale = [...intT, ...mant.filter((i) => dot !== undefined && i > dot)].filter((i) => tk[i][1] === ',' && i > (fracT.length ? Math.max(...fracT) : lastDigit)).length;
  const group = intT.some((i) => tk[i][1] === ',' && i < lastDigit);
  if (scale) v /= 1000 ** scale;
  let exp = 0;
  if (xi >= 0) {
    const w = Math.max(1, intT.filter((i) => tk[i][1] !== ',').length);
    exp = v ? Math.floor(Math.log10(v)) : 0;
    exp = w > 1 ? Math.floor(exp / w) * w : exp;
    v /= 10 ** exp;
    if (+fixed(v, fracT.length) >= 10 ** w) { v /= 10 ** (w > 1 ? w : 1); exp += w > 1 ? w : 1; }
  }
  const minFrac = fracT.filter((i) => tk[i][1] === '0').length;
  let [ip, fp = ''] = fixed(v, Math.min(fracT.length, 30)).split('.');
  while (fp.length > minFrac && fp.endsWith('0')) fp = fp.slice(0, -1);
  const minInt = intT.filter((i) => tk[i][1] === '0').length;
  if (ip === '0' && !minInt) ip = '';
  ip = ip.padStart(minInt, '0');
  // Literals between digits (phone numbers, "00-00") are placed from the right.
  const inner = intT.length ? tk.slice(intT[0], lastDigit + 1).some((t) => t[0] === 's') : false;
  if (group) ip = ip.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  let out = '';
  const slots = inner ? intT.filter((i) => tk[i][1] !== ',') : null;
  let done = false, fracDone = false;
  for (let i = 0; i < tk.length; i++) {
    const [k, x] = tk[i];
    if (k === 's') out += x;
    else if (k === 'x') {
      let w = 0;
      while (tk[i + 1] && tk[i + 1][0] === 'n' && '0#?'.includes(tk[i + 1][1])) { w += tk[i + 1][1] === '0' ? 1 : 0; i++; }
      out += 'E' + (exp < 0 ? '-' : x[1] === '+' ? '+' : '') + String(Math.abs(exp)).padStart(w, '0');
    } else if (k === 'n') {
      if (x === '%') out += '%';
      else if (x === '.') { if (fp || minFrac) out += `.${fp}`; fracDone = true; if (!done && !intT.length) done = true; }
      else if (x === '@') out += general(v);
      else if (!fracDone && x !== ',') {
        if (slots) {
          const pos = slots.length - slots.indexOf(i);
          out += pos === slots.length ? ip.slice(0, Math.max(0, ip.length - pos + 1)) : ip.slice(-pos, ip.length - pos + 1) || '';
        } else if (!done) { out += ip; done = true; }
      }
    }
  }
  return out;
}

export function formatValue(v, fmt, date1904 = false) {
  if (typeof v !== 'number') return v === null || v === undefined ? '' : String(v);
  if (!Number.isFinite(v)) return String(v);
  if (!fmt || /^general$/i.test(fmt)) return general(v);
  const sec = sections(fmt);
  let s = sec[0];
  let abs = false;
  const cond = (q) => { const c = q.tk.find((t) => t[0] === 'c'); if (!c) return null; const m = /^(<=|>=|<>|<|>|=)(-?[\d.]+)/.exec(c[1]); if (!m) return null; const n = +m[2]; return { '<': v < n, '>': v > n, '<=': v <= n, '>=': v >= n, '=': v === n, '<>': v !== n }[m[1]]; };
  if (sec.some((q) => cond(q) !== null)) s = sec.find((q) => { const c = cond(q); return c === null || c; }) || sec[sec.length - 1];
  else if (v < 0 && sec.length > 1) { s = sec[1]; abs = true; } else if (v === 0 && sec.length > 2) s = sec[2];
  if (s.general) return general(abs ? -v : v);
  if (s.date) return formatDate(v, s.tk, date1904);
  const body = formatPlain(Math.abs(v), s.tk);
  // A value that rounds to zero shows no sign.
  return v < 0 && !abs && /[1-9]/.test(body) ? `-${body}` : body;
}
