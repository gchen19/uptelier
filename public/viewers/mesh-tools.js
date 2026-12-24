// Geometry the 3D viewers need and the files do not carry: which triangle edges
// are real edges of the part, how they chain into lines and circles (so a tap on
// a hole can say "Ø 8"), and whether a mesh is closed (only then can a section
// be capped). Pure maths on typed arrays: runs in a worker and in node tests.

// Merge vertices closer than `tol`. Exporters repeat a vertex per face (STEP) or
// per triangle (STL). Points are hashed into cells much larger than the
// tolerance, and the neighbouring cell is only searched when a point sits next
// to its border, so this stays about one lookup per vertex.
export function weld(positions, tol) {
  const n = positions.length / 3;
  const ids = new Uint32Array(n);
  let min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < n; i++) for (let k = 0; k < 3; k++) {
    const v = positions[i * 3 + k];
    if (v < min[k]) min[k] = v;
    if (v > max[k]) max[k] = v;
  }
  const diag = Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]) || 1;
  const eps = tol || diag * 1e-6;
  const cell = eps * 32, t2 = eps * eps;
  let size = 1024;
  while (size < n * 2) size *= 2;
  const mask = size - 1;
  const table = new Int32Array(size).fill(-1);
  const next = new Int32Array(n).fill(-1);
  const rep = new Uint32Array(n); // welded id -> an original vertex
  let count = 0;
  const hash = (x, y, z) => ((Math.imul(x, 73856093) ^ Math.imul(y, 19349663) ^ Math.imul(z, 83492791)) >>> 0) & mask;
  const find = (h, x, y, z) => {
    for (let j = table[h]; j >= 0; j = next[j]) {
      const o = rep[j] * 3;
      const dx = positions[o] - x, dy = positions[o + 1] - y, dz = positions[o + 2] - z;
      if (dx * dx + dy * dy + dz * dz <= t2) return j;
    }
    return -1;
  };
  const side = (f) => { const r = f - Math.floor(f); return r < 1 / 32 ? -1 : r > 31 / 32 ? 1 : 0; };
  for (let i = 0; i < n; i++) {
    const x = positions[i * 3], y = positions[i * 3 + 1], z = positions[i * 3 + 2];
    const fx = (x - min[0]) / cell, fy = (y - min[1]) / cell, fz = (z - min[2]) / cell;
    const cx = Math.floor(fx), cy = Math.floor(fy), cz = Math.floor(fz);
    const home = hash(cx, cy, cz);
    let id = find(home, x, y, z);
    if (id < 0) {
      const sx = side(fx), sy = side(fy), sz = side(fz);
      if (sx || sy || sz) {
        for (let m = 1; m < 8 && id < 0; m++) {
          if ((m & 1 && !sx) || (m & 2 && !sy) || (m & 4 && !sz)) continue;
          id = find(hash(cx + (m & 1 ? sx : 0), cy + (m & 2 ? sy : 0), cz + (m & 4 ? sz : 0)), x, y, z);
        }
      }
    }
    if (id < 0) {
      id = count++;
      rep[id] = i;
      next[id] = table[home];
      table[home] = id;
    }
    ids[i] = id;
  }
  return { ids, count, rep: rep.slice(0, count), diag };
}

const DEG = Math.PI / 180;

// The edges worth drawing.
//   faceOf: Uint32Array, B-rep face of each triangle: an edge is where two faces
//           meet. Without it (STL, OBJ…): where the surface turns by more than
//           `crease` degrees.
// -> { segments: Float32Array [ax ay az bx by bz]*, curves: [...], closed }
// curves cover the segments in order: { start, count, kind, length, … }, see classify().
export function findEdges({ positions, index, faceOf = null, crease = 28, maxSegments = 1.5e6 }) {
  const w = weld(positions);
  const triCount = (index ? index.length : positions.length / 3) / 3 | 0;
  const vid = index ? (i) => w.ids[index[i]] : (i) => w.ids[i];
  const P = (id, k) => positions[w.rep[id] * 3 + k];

  let normals = null;
  if (!faceOf) {
    normals = new Float32Array(triCount * 3);
    for (let t = 0; t < triCount; t++) {
      const a = vid(t * 3), b = vid(t * 3 + 1), c = vid(t * 3 + 2);
      const ux = P(b, 0) - P(a, 0), uy = P(b, 1) - P(a, 1), uz = P(b, 2) - P(a, 2);
      const vx = P(c, 0) - P(a, 0), vy = P(c, 1) - P(a, 1), vz = P(c, 2) - P(a, 2);
      const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
      const l = Math.hypot(nx, ny, nz) || 1;
      normals[t * 3] = nx / l; normals[t * 3 + 1] = ny / l; normals[t * 3 + 2] = nz / l;
    }
  }

  // Unique edges in an open-addressed table: the two vertices, the first two
  // triangles, and how many triangles share it.
  let size = 1024;
  while (size < triCount * 3) size *= 2;
  const mask = size - 1;
  const slot = new Int32Array(size).fill(-1);
  const cap = triCount * 3;
  const ea = new Uint32Array(cap), eb = new Uint32Array(cap);
  const t1 = new Uint32Array(cap), t2 = new Int32Array(cap).fill(-1);
  const uses = new Uint8Array(cap);
  let ne = 0;
  for (let t = 0; t < triCount; t++) {
    const v = [vid(t * 3), vid(t * 3 + 1), vid(t * 3 + 2)];
    if (v[0] === v[1] || v[1] === v[2] || v[0] === v[2]) continue; // welded flat
    for (let k = 0; k < 3; k++) {
      let a = v[k], b = v[(k + 1) % 3];
      if (a > b) { const s = a; a = b; b = s; }
      let h = ((Math.imul(a, 0x9e3779b1) ^ Math.imul(b, 0x85ebca6b)) >>> 0) & mask;
      while (slot[h] >= 0 && (ea[slot[h]] !== a || eb[slot[h]] !== b)) h = (h + 1) & mask;
      const e = slot[h];
      if (e < 0) { slot[h] = ne; ea[ne] = a; eb[ne] = b; t1[ne] = t; uses[ne] = 1; ne++; } else {
        if (uses[e] === 1) t2[e] = t;
        if (uses[e] < 255) uses[e]++;
      }
    }
  }

  const cosCrease = Math.cos(crease * DEG);
  let closed = ne > 0;
  const keep = [];
  for (let e = 0; e < ne; e++) {
    if (uses[e] & 1) closed = false;
    if (uses[e] !== 2) keep.push(e);
    else if (faceOf) { if (faceOf[t1[e]] !== faceOf[t2[e]]) keep.push(e); } else {
      const i = t1[e] * 3, j = t2[e] * 3;
      if (normals[i] * normals[j] + normals[i + 1] * normals[j + 1] + normals[i + 2] * normals[j + 2] < cosCrease) keep.push(e);
    }
    if (keep.length > maxSegments) break;
  }

  // Which pair of faces an edge separates: a curve ends where the pair changes.
  const pair = (e) => {
    if (!faceOf) return 0;
    const f = faceOf[t1[e]], g = t2[e] < 0 ? -1 : faceOf[t2[e]];
    return f < g ? `${f},${g}` : `${g},${f}`;
  };
  const chains = chain(keep.map((e) => [ea[e], eb[e], pair(e)]), P);
  const segments = new Float32Array(keep.length * 6);
  const curves = [];
  let s = 0;
  for (const c of chains) {
    const pts = c.map((id) => [P(id, 0), P(id, 1), P(id, 2)]);
    const cl = classify(pts);
    curves.push({ start: s, count: pts.length - 1, ...cl });
    for (let i = 0; i + 1 < pts.length; i++, s++) {
      segments.set(pts[i], s * 6);
      segments.set(pts[i + 1], s * 6 + 3);
    }
  }
  return { segments, curves, closed, triangles: triCount };
}

// Join edges [a, b, group] into runs of vertices. A run ends at a junction, at a
// change of group, and at a sharp corner (a square hole is four lines).
function chain(edges, P) {
  const at = new Map();
  edges.forEach(([a, b], i) => {
    for (const v of [a, b]) { const l = at.get(v); if (l) l.push(i); else at.set(v, [i]); }
  });
  const used = new Uint8Array(edges.length);
  const turnOk = (a, b, c) => {
    const u = [0, 1, 2].map((k) => P(b, k) - P(a, k)), v = [0, 1, 2].map((k) => P(c, k) - P(b, k));
    const d = (u[0] * v[0] + u[1] * v[1] + u[2] * v[2]) / ((Math.hypot(...u) * Math.hypot(...v)) || 1);
    return d > 0.74; // about 42 degrees
  };
  const step = (i, prev, v) => {
    const l = at.get(v);
    if (l.length !== 2) return -1;
    const j = l[0] === i ? l[1] : l[0];
    if (used[j] || edges[j][2] !== edges[i][2]) return -1;
    const o = edges[j][0] === v ? edges[j][1] : edges[j][0];
    return turnOk(prev, v, o) ? j : -1;
  };
  const out = [];
  for (let i = 0; i < edges.length; i++) {
    if (used[i]) continue;
    used[i] = 1;
    const run = [edges[i][0], edges[i][1]];
    for (const back of [false, true]) {
      if (back) run.reverse();
      let e = i;
      for (;;) {
        const v = run[run.length - 1], prev = run[run.length - 2];
        const j = step(e, prev, v);
        if (j < 0) break;
        used[j] = 1;
        run.push(edges[j][0] === v ? edges[j][1] : edges[j][0]);
        e = j;
      }
    }
    out.push(run);
  }
  return out;
}

const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const len = (a) => Math.hypot(a[0], a[1], a[2]);

// What a run of points is: { kind: 'line'|'circle'|'arc'|'curve', length } and
// for circles and arcs { center, radius, axis, sweep (radians) }.
export function classify(pts) {
  let length = 0;
  for (let i = 1; i < pts.length; i++) length += len(sub(pts[i], pts[i - 1]));
  const first = pts[0], last = pts[pts.length - 1];
  const closed = pts.length > 3 && len(sub(first, last)) < length * 1e-6;
  const chord = sub(last, first), cl = len(chord);
  if (!closed && cl > 0 && pts.every((p) => len(cross(sub(p, first), chord)) / cl <= length * 1e-4)) return { kind: 'line', length };
  const n = closed ? pts.length - 1 : pts.length;
  if (n >= (closed ? 8 : 4)) {
    const a = pts[0], b = pts[closed ? Math.floor(n / 3) : n >> 1], c = pts[closed ? Math.floor((2 * n) / 3) : n - 1];
    const u = sub(b, a), v = sub(c, a), w = cross(u, v), w2 = dot(w, w);
    if (w2 > 1e-18 * length ** 4) {
      const uu = dot(u, u), vv = dot(v, v);
      const t = cross(w, u), s = cross(v, w);
      const o = [0, 1, 2].map((k) => (t[k] * vv + s[k] * uu) / (2 * w2));
      const center = [a[0] + o[0], a[1] + o[1], a[2] + o[2]];
      const radius = len(o);
      const axis = w.map((x) => x / Math.sqrt(w2));
      const tol = Math.max(radius * 2e-3, length * 1e-6);
      if (pts.every((p) => { const d = sub(p, center); return Math.abs(len(d) - radius) <= tol && Math.abs(dot(d, axis)) <= tol; })) {
        // Chords are a little shorter than the arc they stand for.
        let sweep = 0;
        for (let i = 1; i < pts.length; i++) sweep += 2 * Math.asin(Math.min(1, len(sub(pts[i], pts[i - 1])) / (2 * radius)));
        return { kind: closed ? 'circle' : 'arc', length: sweep * radius, center, radius, axis, sweep };
      }
    }
  }
  return { kind: 'curve', length };
}

// Where the round edges of a part really end. Triangles cut the corner: an 80 mm
// flange measures 79.94 between their vertices. -> [x y z]*, the outermost points
// of each circle and arc along the three axes, exact to the kernel's own numbers.
export function roundExtremes(curves, segments) {
  const out = [];
  for (const c of curves) {
    if (c.kind !== 'circle' && c.kind !== 'arc') continue;
    for (let k = 0; k < 3; k++) {
      const flat = Math.sqrt(Math.max(0, 1 - c.axis[k] ** 2));
      if (flat < 1e-6) continue; // the circle lies across this axis
      const dir = [0, 1, 2].map((i) => ((i === k ? 1 : 0) - c.axis[i] * c.axis[k]) / flat);
      for (const s of [1, -1]) {
        const p = dir.map((d, i) => c.center[i] + s * d * c.radius);
        // On an arc, only where there is some: between two of its points.
        let on = c.kind === 'circle';
        for (let i = c.start; i < c.start + c.count && !on; i++) {
          const a = [0, 1, 2].map((j) => segments[i * 6 + j]), b = [0, 1, 2].map((j) => segments[i * 6 + 3 + j]), l = len(sub(b, a));
          on = len(sub(p, a)) <= l * 1.0001 && len(sub(p, b)) <= l * 1.0001;
        }
        if (on) out.push(...p);
      }
    }
  }
  return out;
}

// The point of segment a-b nearest to p.
export function nearestOnSegment(p, a, b) {
  const ab = sub(b, a), l2 = dot(ab, ab);
  const t = l2 > 0 ? Math.max(0, Math.min(1, dot(sub(p, a), ab) / l2)) : 0;
  return [a[0] + ab[0] * t, a[1] + ab[1] * t, a[2] + ab[2] * t];
}

// A length for people: enough digits to be useful, none that are noise.
// unit 'm' (glTF) reads better in mm for a part you could hold; '' is a file that
// never says (STL). keep: leave metres alone (site plans).
// to: show it in that unit instead (needs a unit to start from).
export function formatLength(v, unit = 'mm', { inch = false, keep = false, to = inch ? 'in' : '' } = {}) {
  if (!Number.isFinite(v)) return '–';
  let x = v, u = unit;
  if (to && TO_MM[unit]) { x = (v * TO_MM[unit]) / TO_MM[to]; u = to; } else if (unit === 'm' && !keep) { x = v * 1000; u = 'mm'; }
  return trim(x, u === 'in' ? 4 : 3) + (u ? ' ' + u : '');
}
export const TO_MM = { mm: 1, cm: 10, dm: 100, m: 1000, km: 1e6, in: 25.4, ft: 304.8, yd: 914.4, mi: 1609344, mil: 0.0254, µin: 2.54e-5, µm: 0.001, nm: 1e-6 };
export function trim(x, digits = 3) {
  if (x === 0) return '0';
  const a = Math.abs(x);
  const d = a >= 1000 ? 1 : a >= 100 ? 2 : a >= 1 ? digits : digits + 1;
  let s = x.toFixed(d);
  if (Number(s) === 0) s = x.toPrecision(2);
  return s.includes('.') && !s.includes('e') ? s.replace(/\.?0+$/, '') : s;
}
