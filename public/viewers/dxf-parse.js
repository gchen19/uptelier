// DXF -> a flat list of things to stroke, fill and write, in world units.
//
// A drawing is tag/value pairs: tables (layers, linetypes), blocks, and the
// entities of model space and of each paper-space layout. Everything is resolved
// here (nested blocks, colours by layer and by block, mirrored coordinate
// systems), so the page only has to paint. Reads ASCII DXF from R12 on and the
// binary form. No DOM: runs in dxf-worker.js and in node tests.

// AutoCAD's 256 indexed colours (as listed by ezdxf, MIT).
const ACI = (''
  + '000000ff0000ffff0000ff0000ffff0000ffff00ffffffff808080c0c0c0ff0000ff7f7fa50000a552527f00007f3f3f'
  + '4c00004c2626260000261313ff3f00ff9f7fa52900a567527f1f007f4f3f4c13004c2f26260900261713ff7f00ffbf7f'
  + 'a55200a57c527f3f007f5f3f4c26004c3926261300261c13ffbf00ffdf7fa57c00a591527f5f007f6f3f4c39004c4226'
  + '261c00262113ffff00ffff7fa5a500a5a5527f7f007f7f3f4c4c004c4c26262600262613bfff00dfff7f7ca50091a552'
  + '5f7f006f7f3f394c00424c261c26002126137fff00bfff7f52a5007ca5523f7f005f7f3f264c00394c261326001c2613'
  + '3fff009fff7f29a50067a5521f7f004f7f3f134c002f4c2609260017261300ff007fff7f00a50052a552007f003f7f3f'
  + '004c00264c2600260013261300ff3f7fff9f00a52952a567007f1f3f7f4f004c13264c2f00260913581700ff7f7fffbf'
  + '00a55252a57c007f3f3f7f5f004c26264c3900261313581c00ffbf7fffdf00a57c52a591007f5f3f7f6f004c39264c42'
  + '00261c13585800ffff7fffff00a5a552a5a5007f7f3f7f7f004c4c264c4c00262613585800bfff7fdfff007ca55291a5'
  + '005f7f3f6f7f00394c26427e001c26135858007fff7fbfff0052a5527ca5003f7f3f5f7f00264c26397e001326131c58'
  + '003fff7f9fff0029a55267a5001f7f3f4f7f00134c262f7e0009261317580000ff7f7fff0000a55252a500007f3f3f7f'
  + '00004c26267e0000261313583f00ff9f7fff2900a56752a51f007f4f3f7f13004c2f267e0900261713587f00ffbf7fff'
  + '5200a57c52a53f007f5f3f7f26004c39267e1300261c1358bf00ffdf7fff7c00a59152a55f007f6f3f7f39004c42264c'
  + '1c0026581358ff00ffff7fffa500a5a552a57f007f7f3f7f4c004c4c264c260026581358ff00bfff7fdfa5007ca55291'
  + '7f005f7f3f6f4c00394c264226001c581358ff007fff7fbfa50052a5527c7f003f7f3f5f4c00264c263926001358131c'
  + 'ff003fff7f9fa50029a552677f001f7f3f4f4c00134c262f260009581317000000656565666666999999ccccccffffff'
);
export const aci = (i) => parseInt(ACI.substr((i & 255) * 6, 6), 16);
export const INK = -1; // colour 7: black on light, white on dark

export const UNITS = { 1: 'in', 2: 'ft', 3: 'mi', 4: 'mm', 5: 'cm', 6: 'm', 7: 'km', 8: 'µin', 9: 'mil', 10: 'yd', 12: 'nm', 13: 'µm', 14: 'dm', 21: 'ft' };

// ---- tags ------------------------------------------------------------------
const CODEPAGES = { ANSI_1250: 'windows-1250', ANSI_1251: 'windows-1251', ANSI_1252: 'windows-1252', ANSI_1253: 'windows-1253', ANSI_1254: 'windows-1254', ANSI_1255: 'windows-1255', ANSI_1256: 'windows-1256', ANSI_1257: 'windows-1257', ANSI_1258: 'windows-1258', ANSI_874: 'windows-874', ANSI_932: 'shift_jis', ANSI_936: 'gb18030', ANSI_949: 'euc-kr', ANSI_950: 'big5', DOS932: 'shift_jis' };
function decoder(head) {
  const v = /\$ACADVER\s+1\s+(AC\d+)/.exec(head), cp = /\$DWGCODEPAGE\s+3\s+(\S+)/i.exec(head);
  if (v && v[1] >= 'AC1021') return new TextDecoder('utf-8');
  try { return new TextDecoder((cp && CODEPAGES[cp[1].toUpperCase()]) || 'windows-1252'); } catch (_) { return new TextDecoder(); }
}
const latin = (b, n) => { let s = ''; for (let i = 0; i < Math.min(n, b.length); i++) s += String.fromCharCode(b[i]); return s; };
const isString = (c) => (c >= 0 && c <= 9) || (c >= 100 && c <= 105) || (c >= 300 && c <= 369) || (c >= 390 && c <= 399) || (c >= 410 && c <= 419) || (c >= 430 && c <= 439) || (c >= 470 && c <= 481) || c === 999 || (c >= 1000 && c <= 1009);

// -> { codes: Int32Array, values: [] } ; numbers stay strings in ASCII files.
export function readTags(bytes) {
  if (latin(bytes, 18) === 'AutoCAD Binary DXF') return binaryTags(bytes);
  const head = latin(bytes, 20000);
  let text = decoder(head).decode(bytes);
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  if (!/^\s*(0|999)\s*[\r\n]/.test(text.slice(0, 200))) throw new Error(text.startsWith('AC10') ? 'This is a DWG file, not DXF. Save it as DXF to view it.' : 'This is not a DXF drawing (it does not start with a section).');
  let cap = 4096, codes = new Int32Array(cap), n = 0;
  const values = [];
  let i = 0;
  const len = text.length;
  const line = () => {
    let j = text.indexOf('\n', i);
    if (j < 0) j = len;
    const s = text.slice(i, text.charCodeAt(j - 1) === 13 && j > i ? j - 1 : j);
    i = j + 1;
    return s;
  };
  while (i < len) {
    const c = Number(line());
    if (i > len) break;
    if (!Number.isInteger(c)) throw new Error(`This DXF is damaged: line ${n * 2 + 1} should be a group code.`);
    if (n === cap) { cap *= 2; const b = new Int32Array(cap); b.set(codes); codes = b; }
    codes[n++] = c;
    const v = line();
    values.push(v);
    if (c === 0 && v.trim() === 'EOF') break;
  }
  return { codes: codes.subarray(0, n), values };
}
function binaryTags(b) {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength), codes = [], values = [];
  let i = 22;
  // Before R13 a group code is one byte, 255 announcing a longer one.
  const wide = v.getUint16(i, true) === 0 && b[i + 2] === 83; // 0, "SECTION"
  const dec = decoder((() => { let s = ''; for (let k = 22; k < Math.min(b.length, 6000); k++) s += b[k] ? String.fromCharCode(b[k]) : '\n'; return s.replace(/\$ACADVER\n+[^A]*/, '$ACADVER\n1\n').replace(/\$DWGCODEPAGE\n+[^A-Za-z]*/, '$DWGCODEPAGE\n3\n'); })());
  while (i + 1 < b.length) {
    let c;
    if (wide) { c = v.getInt16(i, true); i += 2; } else { c = b[i++]; if (c === 255) { c = v.getInt16(i, true); i += 2; } }
    let x;
    if (isString(c)) { let j = i; while (j < b.length && b[j]) j++; x = dec.decode(b.subarray(i, j)); i = j + 1; } else if ((c >= 10 && c <= 59) || (c >= 110 && c <= 149) || (c >= 210 && c <= 239) || (c >= 460 && c <= 469) || (c >= 1010 && c <= 1059)) { x = v.getFloat64(i, true); i += 8; } else if ((c >= 90 && c <= 99) || (c >= 420 && c <= 429) || (c >= 440 && c <= 459) || c === 1071) { x = v.getInt32(i, true); i += 4; } else if (c >= 160 && c <= 169) { x = Number(v.getBigInt64(i, true)); i += 8; } else if (c >= 290 && c <= 299) { x = b[i++]; } else if ((c >= 310 && c <= 319) || c === 1004) { const n = b[i++]; x = ''; i += n; } else { x = v.getInt16(i, true); i += 2; }
    codes.push(c); values.push(x);
    if (c === 0 && x === 'EOF') break;
  }
  return { codes: Int32Array.from(codes), values };
}

// One record (entity, table entry…): a window on the tags.
class Rec {
  constructor(t, a, b) { this.t = t; this.a = a; this.b = b; this.type = String(t.values[a]).trim(); this.kids = null; }
  raw(code, d) { const { codes, values } = this.t; for (let i = this.a + 1; i < this.b; i++) if (codes[i] === code) return values[i]; return d; }
  num(code, d = 0) { const v = this.raw(code); if (v === undefined) return d; const n = Number(v); return Number.isFinite(n) ? n : d; }
  str(code, d = '') { const v = this.raw(code); return v === undefined ? d : String(v); }
  last(code) { const { codes, values } = this.t; for (let i = this.b - 1; i > this.a; i--) if (codes[i] === code) return String(values[i]); return ''; }
  pt(code = 10) { return [this.num(code), this.num(code + 10), this.num(code + 20)]; }
  each(f) { const { codes, values } = this.t; for (let i = this.a + 1; i < this.b; i++) f(codes[i], values[i]); }
}

function records(t) {
  const out = [];
  let a = -1;
  for (let i = 0; i < t.codes.length; i++) if (t.codes[i] === 0) { if (a >= 0) out.push(new Rec(t, a, i)); a = i; }
  if (a >= 0) out.push(new Rec(t, a, t.codes.length));
  return out;
}

// POLYLINE owns the VERTEX records after it, INSERT its ATTRIBs, up to SEQEND.
function nest(list) {
  const out = [];
  for (let i = 0; i < list.length; i++) {
    const r = list[i];
    out.push(r);
    if (r.type !== 'POLYLINE' && r.type !== 'INSERT') continue;
    const want = r.type === 'POLYLINE' ? 'VERTEX' : 'ATTRIB';
    r.kids = [];
    while (i + 1 < list.length && list[i + 1].type === want) r.kids.push(list[++i]);
    if (i + 1 < list.length && list[i + 1].type === 'SEQEND') i++;
  }
  return out;
}

// ---- 2D affine maps [a b c d e f]: x' = a x + c y + e, y' = b x + d y + f -----
const ID = [1, 0, 0, 1, 0, 0];
const mul = (m, n) => [m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1], m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3], m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5]];
const ap = (m, x, y) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
const RAD = Math.PI / 180;
const TURN = 2 * Math.PI;
// The two ends of a counter-clockwise arc, the second after the first. Whole
// turns are taken off first: stepping an angle of 1e17 back by turns never ends.
function ccwEnds(a0, a1) {
  a0 = (a0 || 0) % TURN; a1 = (a1 || 0) % TURN;
  while (a1 <= a0 + 1e-9) a1 += TURN;
  return [a0, a1];
}
const FAR = 1e15;       // coordinates past this are damage, not a drawing
const MAX_TEXT = 20000; // characters of one text; a page of notes has a few thousand
const spread = (list, f) => { let lo = Infinity, hi = -Infinity; for (const x of list) { const v = f(x); if (v < lo) lo = v; if (v > hi) hi = v; } return [lo, hi]; };

// Object coordinates to world, seen from above (the "arbitrary axis" rule). A
// mirrored part usually has its axis pointing down: x is then negated.
function ocs(rec, z = 0) {
  const n = [rec.num(210, 0), rec.num(220, 0), rec.num(230, 1)];
  if (n[0] === 0 && n[1] === 0 && n[2] >= 0) return null;
  const l = Math.hypot(...n) || 1;
  const [x, y, w] = n.map((v) => v / l);
  let ax = Math.abs(x) < 1 / 64 && Math.abs(y) < 1 / 64 ? [w, 0, -x] : [-y, x, 0]; // Y × N or Z × N
  const al = Math.hypot(...ax) || 1;
  ax = ax.map((v) => v / al);
  const ay = [y * ax[2] - w * ax[1], w * ax[0] - x * ax[2]];
  return [ax[0], ax[1], ay[0], ay[1], x * z, y * z];
}

// ---- the parser --------------------------------------------------------------
// ops stream: 0 x y = move, 1 x y = line, 2 cx cy rx ry rot a0 a1 ccw = arc, 3 = close
const CHUNK = 1500, CHUNK_OPS = 20000;

export function parseDxf(bytes, { maxPrims = 1.2e6, maxWork = 1.2e7, maxTexts = 2.5e5 } = {}) {
  const tags = readTags(bytes);
  const recs = records(tags);
  // No prototype: the names come from the file, and one may be __proto__.
  const header = Object.create(null), sections = Object.create(null);
  for (let i = 0; i < recs.length; i++) {
    if (recs[i].type !== 'SECTION') continue;
    const name = recs[i].str(2);
    if (name === 'HEADER') { let key = null; recs[i].each((c, v) => { if (c === 9) key = String(v).trim(); else if (key) (header[key] || (header[key] = Object.create(null)))[c] = v; }); }
    const from = i + 1;
    while (i + 1 < recs.length && recs[i + 1].type !== 'ENDSEC') i++;
    sections[name] = recs.slice(from, i + 1);
  }
  if (!sections.ENTITIES && !sections.BLOCKS) throw new Error('This DXF has no drawing in it (no entities).');
  const hv = (k, c, d) => (header[k] && header[k][c] !== undefined ? Number(header[k][c]) : d);

  const layers = new Map(), ltypes = new Map(), byBlockHandle = new Map();
  for (const r of sections.TABLES || []) {
    const name = r.str(2);
    if (r.type === 'LAYER' && name) {
      const c = r.num(62, 7);
      layers.set(name.toUpperCase(), { name, color: r.raw(420) !== undefined ? r.num(420) & 0xffffff : color7(Math.abs(c)), on: c >= 0 && !(r.num(70) & 1), ltype: r.str(6, 'CONTINUOUS').toUpperCase(), lw: r.num(370, -3), count: 0 });
    } else if (r.type === 'LTYPE' && name) {
      const d = [];
      r.each((c, v) => { if (c === 49) d.push(Number(v)); });
      ltypes.set(name.toUpperCase(), d);
    } else if (r.type === 'BLOCK_RECORD') byBlockHandle.set(r.str(5).toUpperCase(), name.toUpperCase());
  }
  function color7(i) { return i === 7 || i === 0 || i > 255 ? INK : aci(i); }
  const layerOf = (name) => {
    const k = name.toUpperCase();
    let l = layers.get(k);
    if (!l) layers.set(k, (l = { name, color: INK, on: true, ltype: 'CONTINUOUS', lw: -3, count: 0 }));
    return l;
  };

  const blocks = new Map();
  { let cur = null;
    for (const r of sections.BLOCKS || []) {
      if (r.type === 'BLOCK') { cur = { name: r.str(2), base: r.pt(10), list: [] }; blocks.set(cur.name.toUpperCase(), cur); } else if (r.type === 'ENDBLK') cur = null; else if (cur) cur.list.push(r);
    }
    for (const b of blocks.values()) b.list = nest(b.list); }

  const ltscale = hv('$LTSCALE', 40, 1) || 1;
  const missing = Object.create(null);
  // Blocks multiply: a few kilobytes can ask for billions of lines. What is
  // counted is what costs memory (numbers kept, texts) and time (tags read).
  let prims = 0, visited = 0, work = 0, written = 0, truncated = false;
  const spend = (n) => { work += n; if (work > maxWork) truncated = true; return !truncated; };

  // One drawable space: model, or a paper layout.
  function space(entities, name, paper) {
    const batches = new Map(), done = [], texts = [], hatches = [], snaps = [], views = [];
    const bounds = new Map();
    let sheetSeen = false;
    const grow = (layer, x, y) => {
      if (!Number.isFinite(x) || !Number.isFinite(y)) return;
      let b = bounds.get(layer);
      if (!b) bounds.set(layer, (b = [Infinity, Infinity, -Infinity, -Infinity]));
      if (x < b[0]) b[0] = x; if (y < b[1]) b[1] = y; if (x > b[2]) b[2] = x; if (y > b[3]) b[3] = y;
    };

    // Collects one path; end() files it with the others drawn the same way.
    function pen(st, { fill = false, width = 0 } = {}) {
      const ops = [];
      let box = [Infinity, Infinity, -Infinity, -Infinity];
      const at = (x, y) => { if (x < box[0]) box[0] = x; if (y < box[1]) box[1] = y; if (x > box[2]) box[2] = x; if (y > box[3]) box[3] = y; };
      const p = {
        ops,
        move(q) { ops.push(0, q[0], q[1]); at(q[0], q[1]); },
        line(q) { ops.push(1, q[0], q[1]); at(q[0], q[1]); },
        close() { ops.push(3); },
        // Circle or arc of radius r, or any ellipse given by its half axes u and
        // v, mapped by m; from angle a0 to a1 (radians, a1 < a0 = clockwise).
        arc(m, c, u, v, a0, a1, join) {
          const C = ap(m, c[0], c[1]);
          const U = [m[0] * u[0] + m[2] * u[1], m[1] * u[0] + m[3] * u[1]], W = [m[0] * v[0] + m[2] * v[1], m[1] * v[0] + m[3] * v[1]];
          const t0 = 0.5 * Math.atan2(2 * (U[0] * W[0] + U[1] * W[1]), U[0] ** 2 + U[1] ** 2 - W[0] ** 2 - W[1] ** 2);
          const k = Math.cos(t0), s = Math.sin(t0);
          const A = [U[0] * k + W[0] * s, U[1] * k + W[1] * s], B = [W[0] * k - U[0] * s, W[1] * k - U[1] * s];
          const flip = A[0] * B[1] - A[1] * B[0] < 0 ? -1 : 1;
          const rx = Math.hypot(...A), ry = Math.hypot(...B), rot = Math.atan2(A[1], A[0]);
          const e0 = flip * (a0 - t0), e1 = flip * (a1 - t0);
          const pt = (t) => [C[0] + U[0] * Math.cos(t) + W[0] * Math.sin(t), C[1] + U[1] * Math.cos(t) + W[1] * Math.sin(t)];
          if (!join) { const q = pt(a0); ops.push(0, q[0], q[1]); }
          ops.push(2, C[0], C[1], rx, ry, rot, e0, e1, e1 < e0 ? 1 : 0);
          for (let i = 0; i <= 24; i++) { const q = pt(a0 + ((a1 - a0) * i) / 24); at(q[0], q[1]); }
          return { C, rx, ry, start: pt(a0), end: pt(a1), full: Math.abs(a1 - a0) > TURN - 1e-6, from: rot + Math.min(e0, e1), sweep: Math.abs(e1 - e0) };
        },
        end() {
          if (!ops.length || !box.every(Number.isFinite)) return;
          if (box.some((v) => Math.abs(v) > FAR)) { missing['line far outside the drawing'] = (missing['line far outside the drawing'] || 0) + 1; return; }
          prims++;
          if (prims > maxPrims) truncated = true;
          if (!spend(ops.length)) return;
          st.layer.count++;
          grow(st.layer.name, box[0], box[1]); grow(st.layer.name, box[2], box[3]);
          const key = `${st.layer.name}|${st.color}|${fill ? 'f' : `${width}|${st.lw}|${st.dash}`}`;
          let b = batches.get(key);
          if (!b || b.n >= CHUNK || b.ops.length > CHUNK_OPS) {
            b = { layer: st.layer.name, color: st.color, fill, width, lw: st.lw, dash: fill ? null : st.dash ? JSON.parse(st.dash) : null, ops: [], box: [...box], n: 0 };
            batches.set(key, b); done.push(b);
          }
          for (const o of ops) b.ops.push(o);
          b.n++;
          b.box = [Math.min(b.box[0], box[0]), Math.min(b.box[1], box[1]), Math.max(b.box[2], box[2]), Math.max(b.box[3], box[3])];
        },
      };
      return p;
    }
    // r: radius of a circle or arc; a0 and sweep: the part of it that is there.
    const snap = (st, kind, q, r = 0, a0 = 0, sweep = TURN) => { if (snaps.length < 4e5) snaps.push({ l: st.layer.name, k: kind, x: q[0], y: q[1], r, a0, sweep }); };

    // The layer, colour and linetype an entity ends up with. `by` is the insert
    // it sits in: layer 0 and BYBLOCK take theirs from it.
    function style(r, by) {
      const name = r.str(8, '0');
      const layer = by && name === '0' ? by.layer : layerOf(name);
      let color;
      const c = r.num(62, 256);
      if (r.raw(420) !== undefined) color = r.num(420) & 0xffffff; else if (c === 0) color = by ? by.color : INK; else if (c === 256 || c < 0) color = layer.color; else color = color7(c);
      let lt = r.str(6, 'BYLAYER').toUpperCase();
      let dash;
      if (lt === 'BYBLOCK') dash = by ? by.dash : ''; else {
        if (lt === 'BYLAYER') lt = layer.ltype;
        const d = ltypes.get(lt), k = ltscale * (r.num(48, 1) || 1);
        dash = d && d.length > 1 ? JSON.stringify(dashes(d, k)) : '';
      }
      let lw = r.num(370, -1);
      if (lw === -2) lw = by ? by.lw : -3; else if (lw === -1) lw = layer.lw;
      return { layer, color, dash, lw: lw >= 50 ? 2 : lw >= 35 ? 1.5 : 1 };
    }

    function draw(list, m, by, depth, trail) {
      for (const r of list) {
        visited += 1 + ((r.b - r.a) >> 6);
        if (truncated || visited > 8e6) { truncated = true; return; }
        if (r.num(60) === 1) continue;
        try { entity(r, m, by, depth, trail); } catch (_) { missing[r.type] = (missing[r.type] || 0) + 1; }
      }
    }

    function entity(r, m0, by, depth, trail) {
      const st = style(r, by);
      const flat = () => { const o = ocs(r, r.num(30)); return o ? mul(m0, o) : m0; };
      switch (r.type) {
        case 'LINE': {
          const p = pen(st), a = ap(m0, r.num(10), r.num(20)), b = ap(m0, r.num(11), r.num(21));
          p.move(a); p.line(b); p.end();
          snap(st, 'end', a); snap(st, 'end', b); snap(st, 'mid', [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]);
          break;
        }
        case 'CIRCLE': case 'ARC': {
          const m = flat(), p = pen(st), R = r.num(40);
          let a0 = 0, a1 = TURN;
          if (r.type === 'ARC') [a0, a1] = ccwEnds(r.num(50) * RAD, r.num(51) * RAD);
          const e = p.arc(m, r.pt(10), [R, 0], [0, R], a0, a1);
          p.end();
          round(st, e);
          break;
        }
        case 'ELLIPSE': {
          const c = r.pt(10), u = r.pt(11), k = r.num(40, 1), s = r.num(230, 1) < 0 ? -1 : 1;
          const [a0, a1] = ccwEnds(r.num(41, 0), r.num(42, TURN));
          const p = pen(st);
          round(st, p.arc(m0, c, [u[0], u[1]], [-u[1] * k * s, u[0] * k * s], a0, a1));
          p.end();
          break;
        }
        case 'LWPOLYLINE': {
          const v = [];
          let q = null;
          r.each((c, x) => { x = Number(x); if (c === 10) v.push((q = { x, y: 0, s: 0, e: 0, b: 0 })); else if (q) { if (c === 20) q.y = x; else if (c === 40) q.s = x; else if (c === 41) q.e = x; else if (c === 42) q.b = x; } });
          const w = r.num(43);
          if (w) for (const q2 of v) q2.s = q2.e = w;
          const o = ocs(r, r.num(38));
          poly(st, v, r.num(70) & 1, o ? mul(m0, o) : m0);
          break;
        }
        case 'POLYLINE': {
          const f = r.num(70), kids = r.kids || [];
          if (f & 64) { // polyface: faces index the vertices
            const vs = kids.filter((k) => k.num(70) & 64), p = pen(st);
            for (const k of kids) {
              if (k.num(70) & 64) continue;
              const ix = [71, 72, 73, 74].map((c) => k.num(c)).filter(Boolean);
              ix.forEach((i, j) => {
                if (i < 0) return; // an edge marked invisible
                const a = vs[i - 1], b = vs[Math.abs(ix[(j + 1) % ix.length]) - 1];
                if (a && b) { p.move(ap(m0, a.num(10), a.num(20))); p.line(ap(m0, b.num(10), b.num(20))); }
              });
            }
            p.end();
            break;
          }
          if (f & 16) {
            const g = kids.map((k) => ap(m0, k.num(10), k.num(20))), p = pen(st);
            const N = Math.min(g.length, Math.max(1, r.num(72))), M = Math.min(Math.ceil(g.length / N), r.num(71)); // no more than there are vertices
            for (let i = 0; i < M; i++) for (let j = 0; j < N; j++) {
              const a = g[i * N + j], b = g[i * N + ((j + 1) % N)], c = g[((i + 1) % M) * N + j];
              if (a && b && (j + 1 < N || f & 32)) { p.move(a); p.line(b); }
              if (a && c && (i + 1 < M || f & 1)) { p.move(a); p.line(c); }
            }
            p.end();
            break;
          }
          const w0 = r.num(40), w1 = r.num(41);
          const v = kids.filter((k) => !(k.num(70) & 16)).map((k) => ({ x: k.num(10), y: k.num(20), s: k.num(40, w0), e: k.num(41, w1), b: k.num(42) }));
          poly(st, v, f & 1, f & 8 ? m0 : flat());
          break;
        }
        case 'SPLINE': spline(st, r, m0); break;
        case 'POINT': {
          if (/^defpoints$/i.test(r.str(8))) break;
          const q = ap(m0, r.num(10), r.num(20)), p = pen(st, { width: -1 });
          p.move(q); p.line(q); p.end();
          snap(st, 'end', q);
          break;
        }
        case 'SOLID': case 'TRACE': {
          const m = flat(), p = pen(st, { fill: true });
          const q = [10, 11, 13, 12].map((c) => (r.raw(c) === undefined ? null : ap(m, r.num(c), r.num(c + 10)))).filter(Boolean);
          p.move(q[0]); q.slice(1).forEach((x) => p.line(x)); p.close(); p.end();
          break;
        }
        case '3DFACE': {
          const p = pen(st), hid = r.num(70);
          const q = [10, 11, 12, 13].map((c) => (r.raw(c) === undefined ? null : ap(m0, r.num(c), r.num(c + 10)))).filter(Boolean);
          q.forEach((a, i) => { const b = q[(i + 1) % q.length]; if (!(hid & (1 << i))) { p.move(a); p.line(b); } });
          p.end();
          break;
        }
        case 'INSERT': insert(st, r, m0, by, depth, trail); break;
        case 'DIMENSION': case 'ACAD_TABLE': case 'ARC_DIMENSION': case 'LARGE_RADIAL_DIMENSION': {
          const b = blocks.get(r.str(2).toUpperCase());
          if (b && b.list.length) { if (depth < 16 && !trail.includes(b)) draw(b.list, m0, st, depth + 1, [...trail, b]); } else bareDimension(st, r, m0);
          break;
        }
        case 'TEXT': case 'ATTRIB': {
          if (r.type === 'ATTRIB' && r.num(70) & 1) break;
          text(st, r, flat());
          break;
        }
        case 'ATTDEF': break; // a prompt, not part of the drawing
        case 'MTEXT': mtext(st, r, m0); break;
        case 'HATCH': case 'MPOLYGON': hatch(st, r, m0); break;
        case 'LEADER': case 'MLINE': case 'XLINE': case 'RAY': {
          if (r.type === 'XLINE' || r.type === 'RAY') break; // endless helper lines
          const code = r.type === 'LEADER' ? 10 : 11, v = [];
          let q = null;
          r.each((c, x) => { if (c === code) v.push((q = [Number(x), 0])); else if (c === code + 10 && q) q[1] = Number(x); });
          if (v.length < 2) break;
          const p = pen(st);
          v.forEach((a, i) => { const w = ap(m0, a[0], a[1]); if (i) p.line(w); else p.move(w); });
          p.end();
          if (r.type === 'LEADER' && r.num(71, 1)) arrow(st, ap(m0, ...v[0]), ap(m0, ...v[1]), r.num(40, 0) || hv('$DIMASZ', 40, 0.18) * (hv('$DIMSCALE', 40, 1) || 1));
          break;
        }
        case 'MULTILEADER': case 'MLEADER': multileader(st, r, m0); break;
        case 'VIEWPORT': {
          // The first viewport is the sheet itself. Sheets that were not open when
          // the file was saved have no numbers and a status of 0, so ask the flag.
          if (!paper || depth) break;
          if (!sheetSeen) { sheetSeen = true; if (r.num(69) <= 1) break; }
          if (r.num(69) === 1 || (r.raw(90) !== undefined ? r.num(90) & 0x20000 : r.num(68, 1) === 0)) break;
          const w = r.num(40), h = r.num(41), vh = r.num(45);
          if (w > 0 && h > 0 && vh > 0) {
            // The centre is given on the screen, turned by the twist, and from the
            // target point; vx, vy is where that is in the model.
            const twist = r.num(51) * RAD, c = Math.cos(twist), s = Math.sin(twist), x = r.num(12), y = r.num(22);
            views.push({ cx: r.num(10), cy: r.num(20), w, h, vx: r.num(17) + x * c + y * s, vy: r.num(27) + y * c - x * s, vh, twist, top: Math.abs(r.num(16)) < 1e-9 && Math.abs(r.num(26)) < 1e-9 });
            grow(st.layer.name, r.num(10) - w / 2, r.num(20) - h / 2); grow(st.layer.name, r.num(10) + w / 2, r.num(20) + h / 2); st.layer.count++;
          }
          break;
        }
        case 'WIPEOUT': case 'ACAD_PROXY_ENTITY': case 'OLE2FRAME': case 'SEQEND': case 'VERTEX': case 'BLOCK': break;
        default: missing[r.type] = (missing[r.type] || 0) + 1;
      }
    }

    function round(st, e) {
      const r = Math.abs(e.rx - e.ry) < 1e-6 * e.rx ? e.rx : 0;
      snap(st, 'centre', e.C, r, e.from, e.sweep);
      if (!e.full) { snap(st, 'end', e.start); snap(st, 'end', e.end); }
    }

    // Vertices {x, y, bulge, start and end width}.
    function poly(st, v, closed, m) {
      if (v.length < 2) return;
      const n = closed ? v.length : v.length - 1;
      const wide = v.some((q) => q.s || q.e);
      const even = wide && v.every((q) => Math.abs(q.s - v[0].s) < 1e-9 && Math.abs(q.e - v[0].s) < 1e-9);
      const k = Math.sqrt(Math.abs(m[0] * m[3] - m[1] * m[2]));
      if (wide && !even) { // tapered: arrow heads and the like
        const p = pen(st, { fill: true });
        for (let i = 0; i < n; i++) {
          const a = v[i], b = v[(i + 1) % v.length], l = Math.hypot(b.x - a.x, b.y - a.y);
          if (!l) continue;
          const nx = -(b.y - a.y) / l / 2, ny = (b.x - a.x) / l / 2;
          p.move(ap(m, a.x + nx * a.s, a.y + ny * a.s)); p.line(ap(m, b.x + nx * a.e, b.y + ny * a.e)); p.line(ap(m, b.x - nx * a.e, b.y - ny * a.e)); p.line(ap(m, a.x - nx * a.s, a.y - ny * a.s)); p.close();
        }
        p.end();
        if (!v.some((q) => !q.s && !q.e)) return;
      }
      const p = pen(st, { width: even ? v[0].s * k : 0 });
      p.move(ap(m, v[0].x, v[0].y));
      for (let i = 0; i < n; i++) side(p, m, v[i], v[(i + 1) % v.length], st);
      if (closed) p.close();
      p.end();
    }
    // One side of a polyline; a bulge is the tangent of a quarter of its angle.
    function side(p, m, a, b, st = null) {
      const A = ap(m, a.x, a.y), B = ap(m, b.x, b.y);
      if (st) { snap(st, 'end', A); snap(st, 'end', B); }
      const dx = b.x - a.x, dy = b.y - a.y, q = Math.hypot(dx, dy);
      if (!a.b || Math.abs(a.b) < 1e-9 || !q) { p.line(B); if (st) snap(st, 'mid', [(A[0] + B[0]) / 2, (A[1] + B[1]) / 2]); return; }
      const th = 4 * Math.atan(a.b), h = (1 - a.b * a.b) / (4 * a.b);
      const c = [(a.x + b.x) / 2 - dy * h, (a.y + b.y) / 2 + dx * h], R = Math.hypot(a.x - c[0], a.y - c[1]);
      const a0 = Math.atan2(a.y - c[1], a.x - c[0]);
      const e = p.arc(m, c, [R, 0], [0, R], a0, a0 + th, true);
      if (st) snap(st, 'centre', e.C, Math.abs(e.rx - e.ry) < 1e-6 * e.rx ? e.rx : 0, e.from, e.sweep);
    }

    function spline(st, r, m) {
      const knots = [], ctrl = [], w = [], fit = [];
      let q = null, f = null;
      r.each((c, x) => { x = Number(x); if (c === 40) knots.push(x); else if (c === 10) ctrl.push((q = [x, 0])); else if (c === 20 && q) q[1] = x; else if (c === 41) w.push(x); else if (c === 11) fit.push((f = [x, 0])); else if (c === 21 && f) f[1] = x; });
      const pts = splinePoints(r.num(71, 3), knots, ctrl, w, fit, r.num(70) & 1);
      if (pts.length < 2) return;
      const p = pen(st);
      pts.forEach((a, i) => { const z = ap(m, a[0], a[1]); if (i) p.line(z); else p.move(z); });
      p.end();
      snap(st, 'end', ap(m, ...pts[0])); snap(st, 'end', ap(m, ...pts[pts.length - 1]));
    }

    function insert(st, r, m0, by, depth, trail) {
      const b = blocks.get(r.str(2).toUpperCase());
      for (const a of r.kids || []) if (a.num(60) !== 1 && !(a.num(70) & 1)) { const s = style(a, st); const o = ocs(a, a.num(30)); text(s, a, o ? mul(m0, o) : m0); }
      if (!b || !b.list.length) { if (!b) missing['block ' + r.str(2)] = 1; return; }
      if (depth >= 16 || trail.includes(b)) return; // blocks that contain themselves
      const o = ocs(r, r.num(30));
      const m = o ? mul(m0, o) : m0;
      const an = r.num(50) * RAD, k = Math.cos(an), s = Math.sin(an), sx = r.num(41, 1) || 1, sy = r.num(42, 1) || 1;
      const cols = Math.min(500, Math.max(1, r.num(70, 1))), rows = Math.min(500, Math.max(1, r.num(71, 1))), dx = r.num(44), dy = r.num(45);
      for (let i = 0; i < rows; i++) for (let j = 0; j < cols; j++) {
        const ox = j * dx, oy = i * dy;
        const t = [k * sx, s * sx, -s * sy, k * sy, r.num(10) + k * ox - s * oy, r.num(20) + s * ox + k * oy];
        draw(b.list, mul(m, mul(t, [1, 0, 0, 1, -b.base[0], -b.base[1]])), st, depth + 1, [...trail, b]);
      }
    }

    // ---- text: position, the baseline vector (its length is the width factor)
    // and the up vector (its length is the capital height), both mapped.
    function put(st, m, at, h, an, lines, o) {
      if (!h || !lines.length) return;
      if (Math.hypot(at[0], at[1]) > FAR) return;
      if (++written > maxTexts) { truncated = true; return; }
      const k = Math.cos(an), s = Math.sin(an), w = o.w || 1;
      const q = ap(m, at[0], at[1]);
      const u = [m[0] * k * w + m[2] * s * w, m[1] * k * w + m[3] * s * w], v = [-m[0] * s + m[2] * k, -m[1] * s + m[3] * k];
      texts.push({ layer: st.layer.name, color: st.color, x: q[0], y: q[1], u: [u[0] * h, u[1] * h], v: [v[0] * h, v[1] * h], lines, ha: o.ha || 0, va: o.va || 0, fit: o.fit ? o.fit / h : 0, wrap: o.wrap ? o.wrap / h : 0, gap: o.gap || 1.667 });
      st.layer.count++; prims++;
      // A guess at the extents, good enough to frame the drawing.
      const longest = spread(lines, (l) => l.length)[1];
      const wide = o.wrap ? Math.min(o.wrap / h, 0.8 * longest) : 0.8 * longest;
      const x0 = [0, -wide / 2, -wide][o.ha || 0], y0 = [0, 0, -0.5, -1][o.va || 0];
      const drop = (lines.length - 1) * 1.667;
      for (const [x, y] of [[x0, y0 + 1], [x0 + wide, y0 + 1], [x0, y0 - drop], [x0 + wide, y0 - drop]]) grow(st.layer.name, q[0] + (u[0] * x + v[0] * y) * h, q[1] + (u[1] * x + v[1] * y) * h);
    }
    function text(st, r, m) {
      const t = plain(r.str(1).slice(0, MAX_TEXT));
      if (!t.trim()) return;
      const H = r.num(72), V = r.type === 'ATTRIB' ? r.num(74) : r.num(73);
      let at = r.pt(10), an = r.num(50) * RAD, fit = 0, ha = H === 1 || H === 4 ? 1 : H === 2 ? 2 : 0, va = H === 4 ? 2 : V;
      if ((H === 3 || H === 5) && r.raw(11) !== undefined) { const b = r.pt(11); fit = Math.hypot(b[0] - at[0], b[1] - at[1]); an = Math.atan2(b[1] - at[1], b[0] - at[0]); ha = 0; } else if ((H || V) && r.raw(11) !== undefined) at = r.pt(11);
      if (H === 3 || H === 5) va = 0;
      put(st, m, at, r.num(40), an, [t], { w: r.num(41, 1) * (r.num(71) & 2 ? -1 : 1), ha, va, fit });
    }
    function mtext(st, r, m) {
      let s = '';
      r.each((c, v) => { if (c === 3 && s.length < MAX_TEXT) s += v; });
      s += r.str(1).slice(0, MAX_TEXT);
      const lines = mtextLines(s.slice(0, MAX_TEXT));
      let an = r.num(50) * RAD;
      if (r.raw(11) !== undefined) an = Math.atan2(r.num(21), r.num(11));
      const a = Math.min(9, Math.max(1, r.num(71, 1))) - 1;
      put(st, m, r.pt(10), r.num(40, 1), an, lines, { ha: a % 3, va: [3, 2, 1][Math.floor(a / 3)], wrap: r.num(41), gap: 1.667 * (r.num(44, 1) || 1) });
    }
    function multileader(st, r, m) {
      // The context data repeats the text and the leader lines with coordinates.
      let depth = '', q = null, txt = null, at = null, h = 0, knee = null;
      const flush = (l) => { if (!l || l.length < 1) return; if (knee) l.push(knee); if (l.length < 2) return; const p = pen(st); l.forEach((a, i) => { const w = ap(m, a[0], a[1]); if (i) p.line(w); else p.move(w); }); p.end(); arrow(st, ap(m, ...l[0]), ap(m, ...l[1]), size); };
      let size = r.num(42, 0) || 0.18, line = null;
      const kept = [];
      r.each((c, v) => {
        if (c === 300 && /CONTEXT_DATA\{/.test(v)) depth = 'ctx';
        else if (c === 302 && /LEADER\{/.test(v)) { depth = 'leader'; knee = null; } else if (c === 304 && /LEADER_LINE\{/.test(v)) { depth = 'line'; line = []; } else if (c === 305) { kept.push([line, knee]); line = null; depth = 'leader'; } else if (c === 303) depth = 'ctx'; else if (c === 301) depth = '';
        else if (depth === 'line') { if (c === 10) line.push((q = [Number(v), 0])); else if (c === 20 && q) q[1] = Number(v); } else if (depth === 'leader') { if (c === 10) knee = q = [Number(v), 0]; else if (c === 20 && q) q[1] = Number(v); } else if (depth === 'ctx') { if (c === 304) txt = String(v); else if (c === 12) at = [Number(v), 0]; else if (c === 22 && at) at[1] = Number(v); else if (c === 41 && !h) h = Number(v); else if (c === 140) size = Number(v) || size; }
      });
      for (const [l, k] of kept) { knee = k; flush(l); }
      if (txt && at) put(st, m, at, h || 1, 0, mtextLines(txt.slice(0, MAX_TEXT)), { ha: 0, va: 3 });
    }
    function arrow(st, tip, from, size) {
      const l = Math.hypot(from[0] - tip[0], from[1] - tip[1]);
      if (!l || !(size > 0)) return;
      const k = Math.min(size, l) / l, dx = (from[0] - tip[0]) * k, dy = (from[1] - tip[1]) * k, p = pen(st, { fill: true });
      p.move(tip); p.line([tip[0] + dx - dy / 6, tip[1] + dy + dx / 6]); p.line([tip[0] + dx + dy / 6, tip[1] + dy - dx / 6]); p.close(); p.end();
    }
    // Some writers leave the picture of a dimension out: draw the bare fact.
    function bareDimension(st, r, m) {
      const a = r.pt(13), b = r.pt(14);
      const given = r.raw(42) !== undefined ? r.num(42) : r.raw(14) !== undefined ? Math.hypot(b[0] - a[0], b[1] - a[1]) : null;
      if (r.raw(13) !== undefined && r.raw(14) !== undefined && !(r.num(70) & 6)) { const p = pen(st); p.move(ap(m, a[0], a[1])); p.line(ap(m, b[0], b[1])); p.end(); }
      const t = r.str(1).replace('<>', given === null ? '' : String(+given.toFixed(3))) || (given === null ? '' : String(+given.toFixed(3)));
      if (t) put(st, m, r.raw(11) !== undefined ? r.pt(11) : b, hv('$DIMTXT', 40, 2.5) * (hv('$DIMSCALE', 40, 1) || 1), 0, mtextLines(t), { ha: 1, va: 2 });
    }

    function hatch(st, r, m0) {
      const o = ocs(r, r.num(30));
      const m = o ? mul(m0, o) : m0;
      const { loops, lines } = hatchData(r);
      if (!spend(lines.length * 10)) return;
      const solid = r.num(70) === 1 || r.type === 'MPOLYGON' || r.num(450) === 1;
      if (!loops.length) return;
      const p = pen(solid ? st : { ...st, dash: '' }, { fill: true });
      for (const l of loops) {
        if (l.poly) {
          p.move(ap(m, l.poly[0].x, l.poly[0].y));
          for (let i = 0; i < l.poly.length; i++) side(p, m, l.poly[i], l.poly[(i + 1) % l.poly.length]);
        } else {
          let first = true;
          for (const e of l.edges) {
            if (e.line) { if (first) p.move(ap(m, ...e.line[0])); else p.line(ap(m, ...e.line[0])); p.line(ap(m, ...e.line[1])); } else if (e.pts) e.pts.forEach((q, i) => { if (first && !i) p.move(ap(m, q[0], q[1])); else p.line(ap(m, q[0], q[1])); }); else p.arc(m, e.c, e.u, e.v, e.a0, e.a1, !first);
            first = false;
          }
        }
        p.close();
      }
      if (solid) { p.end(); return; }
      // A pattern: families of parallel lines, clipped to the outline.
      let box = [Infinity, Infinity, -Infinity, -Infinity];
      walk(p.ops, (x, y) => { box = [Math.min(box[0], x), Math.min(box[1], y), Math.max(box[2], x), Math.max(box[3], y)]; });
      if (!box.every((v) => Math.abs(v) < FAR) || !spend(p.ops.length)) return;
      grow(st.layer.name, box[0], box[1]); grow(st.layer.name, box[2], box[3]);
      st.layer.count++; prims++;
      hatches.push({ layer: st.layer.name, color: st.color, ops: Float64Array.from(p.ops), box, lines, m });
    }

    draw(entities, ID, null, 0, []);
    return {
      name, paper,
      batches: done.map(({ n, ...b }) => ({ ...b, ops: Float64Array.from(b.ops) })),
      texts, hatches, views, bounds: Object.fromEntries(bounds),
      snaps: packSnaps(snaps),
    };
  }

  // ---- spaces ----------------------------------------------------------------
  const ents = nest(sections.ENTITIES || []);
  const spaces = [space(ents.filter((r) => r.num(67) !== 1), 'Model', false)];
  const paperNow = ents.filter((r) => r.num(67) === 1);
  const layouts = (sections.OBJECTS || []).filter((r) => r.type === 'LAYOUT').map((r) => {
    let sub = false, name = '';
    r.each((c, v) => { if (c === 100 && String(v).trim() === 'AcDbLayout') sub = true; else if (sub && c === 1 && !name) name = String(v); });
    return { name, order: r.num(71), block: byBlockHandle.get(r.last(330).toUpperCase()) || '' };
  }).filter((l) => l.name && l.block && l.block !== '*MODEL_SPACE').sort((a, b) => a.order - b.order);
  if (!layouts.length && paperNow.length) layouts.push({ name: 'Paper', block: '*PAPER_SPACE' });
  for (const l of layouts.slice(0, 50)) {
    const own = l.block === '*PAPER_SPACE' ? paperNow : [];
    const b = blocks.get(l.block);
    const list = own.length ? own : b ? b.list : [];
    if (!list.some((r) => r.type !== 'VIEWPORT' || r.num(69) !== 1)) continue;
    const s = space(list, l.name, true);
    if (s.batches.length || s.texts.length || s.views.length) spaces.push(s);
  }

  // A whole file ends with EOF. One that is still being written, or was cut off
  // in a transfer, does not.
  const lastTag = tags.codes.length - 1;
  const cut = !(tags.codes[lastTag] === 0 && String(tags.values[lastTag]).trim() === 'EOF');
  for (const k of Object.keys(missing)) if (/^(SUN|LIGHT|SECTION)/.test(k)) delete missing[k];
  return {
    spaces, layers: [...layers.values()].filter((l) => l.count).sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true })).map(({ name, color, on, count }) => ({ name, color, on, count })),
    unit: UNITS[hv('$INSUNITS', 70, 0)] || '', missing: { ...missing }, truncated, cut, prims,
    version: header.$ACADVER ? String(header.$ACADVER[1]) : '',
  };
}

// Points to snap to, SNAP numbers each: x, y, radius, start angle, sweep.
export const SNAP = 5;
function packSnaps(list) {
  const kinds = { end: 0, mid: 1, centre: 2 }, names = [], ids = new Map();
  const at = new Float64Array(list.length * SNAP), meta = new Uint16Array(list.length * 2);
  list.forEach((s, i) => {
    if (!ids.has(s.l)) { ids.set(s.l, names.length); names.push(s.l); }
    at.set([s.x, s.y, s.r, s.a0, s.sweep], i * SNAP);
    meta[i * 2] = kinds[s.k]; meta[i * 2 + 1] = Math.min(65535, ids.get(s.l));
  });
  return { at, meta, layers: names };
}

// Visit the points an op stream passes through (arcs by their box corners).
export function walk(ops, f) {
  for (let i = 0; i < ops.length;) {
    const o = ops[i];
    if (o === 0 || o === 1) { f(ops[i + 1], ops[i + 2]); i += 3; } else if (o === 2) {
      const [cx, cy, rx, ry, rot, a0, a1] = [1, 2, 3, 4, 5, 6, 7].map((k) => ops[i + k]);
      for (let k = 0; k <= 24; k++) { const t = a0 + ((a1 - a0) * k) / 24, x = rx * Math.cos(t), y = ry * Math.sin(t); f(cx + x * Math.cos(rot) - y * Math.sin(rot), cy + x * Math.sin(rot) + y * Math.cos(rot)); }
      i += 9;
    } else i += 1;
  }
}

// DXF dashes (+ pen down, - pen up, 0 dot) as canvas dashes, starting pen down.
export function dashes(d, k = 1) {
  const out = [];
  let down = true;
  for (const v of d) {
    const on = v >= 0, l = Math.abs(v) * k;
    if (on === down) { if (out.length && on === (out.length % 2 === 1)) out[out.length - 1] += l; else out.push(l); } else { out.push(l); down = on; }
  }
  if (d.length && d[0] < 0) out.unshift(0);
  if (out.length % 2) out.push(0);
  const total = out.reduce((a, b) => a + b, 0);
  return total > 0 ? out.map((v, i) => (i % 2 === 0 && v === 0 ? total * 0.01 : v)) : [];
}

// The dashes of one hatch line for a canvas, which only knows on, off, on, off…:
// { dash, lead } with lead = how far into the pattern the first dash starts (many
// patterns begin with a gap). dot = the length a zero-length dash is drawn at.
export function hatchDash(d, dot = 0) {
  const total = d.reduce((a, v) => a + Math.abs(v), 0);
  let i = 0, lead = 0;
  while (i < d.length && d[i] < 0) lead += -d[i++];
  if (!(total > 0) || i === d.length || i === 0 && d.every((v) => v >= 0)) return { dash: [], lead: 0 };
  const dash = [];
  for (const v of [...d.slice(i), ...d.slice(0, i)]) {
    const on = v >= 0;
    if (on === (dash.length % 2 === 1)) dash[dash.length - 1] += Math.abs(v); else dash.push(Math.abs(v));
  }
  if (dash.length % 2) dash.push(0);
  // A dot takes its length from the gap after it, or the pattern would drift.
  for (let k = 0; k < dash.length; k += 2) if (dash[k] < dot) { const more = Math.min(dot - dash[k], dash[k + 1]); dash[k] += more; dash[k + 1] -= more; }
  return { dash, lead };
}

// Points along a B-spline (weighted when w is), or through fit points.
export function splinePoints(p, knots, ctrl, w, fit, closed) {
  if (!(p >= 1 && p <= 25)) p = ctrl.length; // no such curve: straight through its points
  if (ctrl.length <= p || knots.length < ctrl.length + p + 1) {
    if (fit.length < 2) return ctrl.length > 1 ? ctrl : [];
    // Only the points it passes through: a Catmull-Rom curve is close enough.
    const out = [], n = fit.length, g = (i) => fit[closed ? (i + n) % n : Math.max(0, Math.min(n - 1, i))];
    for (let i = 0; i < (closed ? n : n - 1); i++) {
      const [a, b, c, d] = [g(i - 1), g(i), g(i + 1), g(i + 2)];
      for (let k = 0; k < 12; k++) { const t = k / 12, t2 = t * t, t3 = t2 * t; out.push([0, 1].map((j) => 0.5 * (2 * b[j] + (c[j] - a[j]) * t + (2 * a[j] - 5 * b[j] + 4 * c[j] - d[j]) * t2 + (3 * b[j] - a[j] - 3 * c[j] + d[j]) * t3))); }
    }
    out.push(closed ? fit[0] : fit[n - 1]);
    return out;
  }
  const n = ctrl.length, spans = [];
  for (let i = p; i < n; i++) if (knots[i + 1] > knots[i]) spans.push(i);
  const per = Math.max(2, Math.min(p === 1 ? 1 : 12, Math.floor(20000 / Math.max(1, spans.length)))), out = [];
  const at = (k, t) => {
    const d = [];
    for (let j = 0; j <= p; j++) { const q = ctrl[j + k - p], v = w.length === n ? w[j + k - p] : 1; d.push([q[0] * v, q[1] * v, v]); }
    for (let r = 1; r <= p; r++) for (let j = p; j >= r; j--) {
      const lo = knots[j + k - p], hi = knots[j + 1 + k - r], a = hi > lo ? (t - lo) / (hi - lo) : 0;
      for (let c = 0; c < 3; c++) d[j][c] = (1 - a) * d[j - 1][c] + a * d[j][c];
    }
    return [d[p][0] / d[p][2], d[p][1] / d[p][2]];
  };
  for (const k of spans) for (let i = 0; i < per; i++) out.push(at(k, knots[k] + ((knots[k + 1] - knots[k]) * i) / per));
  if (spans.length) out.push(at(spans[spans.length - 1], knots[n]));
  return out;
}

// The boundary loops and pattern lines of a HATCH, whose tags only make sense in
// order.
export function hatchData(r) {
  const t = [];
  r.each((c, v) => t.push([c, v]));
  let i = t.findIndex(([c]) => c === 91);
  const loops = [], lines = [];
  if (i < 0) return { loops, lines };
  const n = (k = i) => (t[k] ? Number(t[k][1]) : 0);
  const take = (code) => { if (t[i] && t[i][0] === code) return n(i++); return undefined; };
  // Counts in the file are claims: lists end where their tags do.
  const has = (code) => i < t.length && t[i][0] === code;
  const seek = (code) => { let k = i; while (k < t.length && t[k][0] !== code) k++; if (k < t.length) { i = k; return true; } return false; };
  const count = Math.min(1e5, n(i++));
  for (let l = 0; l < count; l++) {
    if (!seek(92)) break;
    const flag = n(i++);
    if (flag & 2) {
      const poly = [];
      const bulge = take(72); take(73);
      const c = take(93) || 0;
      for (let k = 0; k < c && t[i] && t[i][0] === 10; k++) { const q = { x: take(10), y: take(20) || 0, b: 0 }; if (bulge || (t[i] && t[i][0] === 42)) q.b = take(42) || 0; poly.push(q); }
      if (poly.length > 1) loops.push({ poly });
    } else {
      const edges = [];
      const c = take(93) || 0;
      for (let k = 0; k < c && t[i] && t[i][0] === 72; k++) {
        const kind = take(72);
        const x = take(10), y = take(20);
        if (kind === 1) edges.push({ line: [[x, y], [take(11), take(21)]] });
        else if (kind === 2 || kind === 3) {
          let u, v;
          if (kind === 2) { const R = take(40); u = [R, 0]; v = [0, R]; } else { u = [take(11), take(21)]; const q = take(40); v = [-u[1] * q, u[0] * q]; }
          let a0 = take(50) * RAD, a1 = take(51) * RAD;
          const ccw = take(73);
          [a0, a1] = ccwEnds(a0, a1);
          // A clockwise edge stores its angles measured clockwise.
          if (!ccw) { a0 = -a0; a1 = -a1; }
          edges.push({ c: [x, y], u, v, a0, a1 });
        } else {
          const p = x === undefined ? take(94) : 3;
          take(73); take(74);
          const nk = take(95) || 0, nc = take(96) || 0, knots = [], ctrl = [], w = [], fit = [];
          for (let j = 0; j < nk && has(40); j++) knots.push(take(40));
          for (let j = 0; j < nc && has(10); j++) { ctrl.push([take(10), take(20)]); const q = take(42); if (q !== undefined) w.push(q); }
          const nf = t[i] && t[i][0] === 97 && t[i + 1] && t[i + 1][0] === 11 ? take(97) : 0;
          for (let j = 0; j < nf && has(11); j++) fit.push([take(11), take(21)]);
          while (t[i] && (t[i][0] === 12 || t[i][0] === 22 || t[i][0] === 13 || t[i][0] === 23)) i++;
          edges.push({ pts: splinePoints(p, knots, ctrl, w, fit, false) });
        }
      }
      if (edges.length) loops.push({ edges });
    }
  }
  if (seek(78)) {
    const c = Math.min(200, n(i++));
    for (let k = 0; k < c && t[i] && t[i][0] === 53; k++) {
      const l = { a: take(53) * RAD, x: take(43) || 0, y: take(44) || 0, dx: take(45) || 0, dy: take(46) || 0, dash: [] };
      const nd = take(79) || 0;
      for (let j = 0; j < nd && has(49); j++) l.dash.push(take(49));
      lines.push(l);
    }
  }
  return { loops, lines };
}

// ---- text ------------------------------------------------------------------
export function plain(s) {
  return String(s).replace(/%%(\d{3}|.)/g, (m, c) => ({ d: '°', D: '°', p: '±', P: '±', c: 'Ø', C: 'Ø', '%': '%', u: '', U: '', o: '', O: '', k: '', K: '' }[c] ?? (c.length === 3 ? String.fromCharCode(Number(c)) : m)))
    .replace(/\\U\+([0-9A-Fa-f]{4})/g, (m, h) => String.fromCharCode(parseInt(h, 16)));
}
// MTEXT without its formatting codes, one string per paragraph line.
export function mtextLines(s) {
  const lines = [''];
  const add = (x) => { lines[lines.length - 1] += x; };
  s = plain(s);
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '{' || c === '}') continue;
    if (c === '^' && i + 1 < s.length) { const n = s[++i]; if (n === 'I') add(' '); else if (n === 'J') lines.push(''); else if (n === ' ') add('^'); continue; }
    if (c === '\n') { lines.push(''); continue; }
    if (c === '\r') continue;
    if (c !== '\\') { add(c); continue; }
    const n = s[++i];
    if (n === undefined) break;
    if (n === 'P' || n === 'N' || n === 'X') lines.push('');
    else if (n === '~') add('\u00a0');
    else if ('\\{}'.includes(n)) add(n);
    else if ('LlOoKk'.includes(n)) continue;
    else if (n === 'S') { // stacked: a^b, a/b, a#b
      let j = i + 1, t = '';
      while (j < s.length && s[j] !== ';') { if (s[j] === '\\') j++; t += s[j] || ''; j++; }
      i = j;
      const m = /^(.*?)([\^/#])\s*(.*)$/.exec(t);
      add(m ? (m[1].trim() ? ` ${m[1].trim()}/${m[3].trim()}` : m[3]) : t);
    } else if ('fFHWQTACcp'.includes(n)) { const j = s.indexOf(';', i); if (j < 0) break; i = j; } else add(n);
  }
  while (lines.length > 1 && !lines[lines.length - 1]) lines.pop();
  return lines;
}
