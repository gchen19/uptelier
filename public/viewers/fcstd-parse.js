// What a FreeCAD project (.FCStd) shows: a zip with Document.xml (the objects),
// GuiDocument.xml (visibility and colours, absent when FreeCAD ran headless) and
// one .brp shape per object. This decides which shapes to draw, where, and in
// what colour; OpenCascade turns the .brp files into triangles.
//
// No DOMParser: it runs in a worker (and in node tests), and only a handful of
// properties matter.

const ENT = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };
const decode = (s) => s.replace(/&(#x?[0-9a-f]+|\w+);/gi, (m, e) => {
  if (e[0] !== '#') return ENT[e] || m;
  const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
  return n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m;
});

// Calls on(name, attrs, open) for every tag; open is false for a closing one.
function scan(xml, on) {
  const tag = /<!--|<\?|<(\/?)([\w:.-]+)((?:\s+[\w:.-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>/g;
  const attr = /([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m;
  while ((m = tag.exec(xml))) {
    if (!m[2]) { // to its end; with none, nothing after it counts (and is not searched again)
      const to = m[0] === '<?' ? '?>' : '-->', at = xml.indexOf(to, tag.lastIndex);
      if (at < 0) return;
      tag.lastIndex = at + to.length;
      continue;
    }
    const at = {};
    if (m[3]) { let a; attr.lastIndex = 0; while ((a = attr.exec(m[3]))) at[a[1]] = decode(a[2] !== undefined ? a[2] : a[3]); }
    if (m[1]) on(m[2], at, false);
    else { on(m[2], at, true); if (m[4]) on(m[2], at, false); }
  }
}

// Walk the properties of each <Object>/<ViewProvider>.
function properties(xml, owner, onProp) {
  let cur = null, prop = null;
  scan(xml, (name, at, open) => {
    if (name === owner && open && at.name) cur = at.name;
    else if (name === owner && !open) cur = null;
    else if (name === 'Property') prop = open ? at.name : null;
    else if (open && cur && prop) onProp(cur, prop, name, at);
  });
}

const num = (v, d = 0) => { const n = Number(v); return Number.isFinite(n) ? n : d; };

export function parseDocument(xml) {
  const objects = new Map();
  let inObjects = false;
  scan(xml, (name, at, open) => {
    if (name === 'Objects') inObjects = open;
    else if (inObjects && open && name === 'Object' && at.name && at.type && !objects.has(at.name)) {
      objects.set(at.name, { name: at.name, type: at.type, label: at.name, placement: null, shape: null, group: null, tip: null, link: null, linkFile: '', linkTransform: false, scale: 1, count: 0, placements: null, visible: null, deps: [] });
    }
  });
  let owner = null;
  scan(xml, (name, at, open) => { // what each object is built from
    if (name === 'ObjectDeps') owner = open ? at.Name : null;
    else if (name === 'Dep' && open && owner && objects.has(owner)) objects.get(owner).deps.push(at.Name);
  });
  properties(xml, 'Object', (obj, prop, tag, at) => {
    const o = objects.get(obj);
    if (!o) return;
    if (prop === 'Label' && tag === 'String') o.label = at.value || o.label;
    else if ((prop === 'Placement' || (prop === 'LinkPlacement' && !o.placement)) && tag === 'PropertyPlacement') {
      o.placement = matrix([num(at.Px), num(at.Py), num(at.Pz)], [num(at.Q0), num(at.Q1), num(at.Q2), num(at.Q3, 1)]);
    } else if (prop === 'Shape' && tag === 'Part') o.shape = at.file || null;
    else if (prop === 'Group' && tag === 'Link' && at.value) (o.group || (o.group = [])).push(at.value);
    else if (prop === 'Group' && tag === 'LinkList') o.group = o.group || [];
    else if (prop === 'Tip' && tag === 'Link') o.tip = at.value || null;
    else if (prop === 'LinkedObject' && (tag === 'XLink' || tag === 'Link')) { o.link = at.name || at.value || null; o.linkFile = at.file || ''; }
    else if (prop === 'LinkTransform' && tag === 'Bool') o.linkTransform = at.value === 'true';
    else if (prop === 'Scale' && tag === 'Float' && o.type.startsWith('App::Link')) o.scale = num(at.value, 1) || 1;
    else if (prop === 'ElementCount' && tag === 'Integer') o.count = num(at.value);
    else if (prop === 'PlacementList' && tag === 'PlacementList') o.placements = at.file || null;
    else if (prop === 'Visibility' && tag === 'Bool') o.visible = at.value === 'true';
  });
  return objects;
}

// -> Map name -> { visible, color: [r,g,b] 0..1 sRGB | null, opacity, appearance: file | null }
export function parseGui(xml) {
  const views = new Map();
  properties(xml || '', 'ViewProvider', (obj, prop, tag, at) => {
    let v = views.get(obj);
    if (!v) views.set(obj, (v = { visible: null, color: null, opacity: 1, appearance: null }));
    if (prop === 'Visibility' && tag === 'Bool') v.visible = at.value === 'true';
    else if (prop === 'ShapeColor' && tag === 'PropertyColor') v.color = unpack(num(at.value));
    else if (prop === 'Transparency' && tag === 'Integer') v.opacity = 1 - Math.min(100, Math.max(0, num(at.value))) / 100;
    else if (prop === 'ShapeAppearance' && tag === 'MaterialList') v.appearance = at.file || null;
    else if (prop === 'DiffuseColor' && tag === 'ColorList' && !v.appearance) v.diffuse = at.file || null;
  });
  return views;
}

// FreeCAD packs a colour as 0xRRGGBBAA.
export function unpack(u) { return [((u >>> 24) & 255) / 255, ((u >>> 16) & 255) / 255, ((u >>> 8) & 255) / 255]; }

// ShapeAppearance (FreeCAD 1.0+): a count, then per material four colours
// (ambient, diffuse, specular, emissive), shininess and transparency; version 3
// adds three strings after each. One material, or one per face.
export function parseAppearance(bytes) {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out = [];
  if (v.byteLength < 28) return out;
  const n = v.getUint32(0, true);
  const plain = v.byteLength === 4 + n * 24;
  let p = 4;
  for (let i = 0; i < n && p + 24 <= v.byteLength; i++) {
    out.push({ color: unpack(v.getUint32(p + 4, true)), opacity: 1 - Math.min(1, Math.max(0, v.getFloat32(p + 20, true) || 0)) });
    p += 24;
    if (!plain) for (let s = 0; s < 3 && p + 4 <= v.byteLength; s++) p += 4 + v.getUint32(p, true);
  }
  return out;
}
// DiffuseColor (before 1.0): a count, then packed colours.
export function parseColorList(bytes) {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out = [];
  const n = v.byteLength >= 4 ? v.getUint32(0, true) : 0;
  for (let i = 0; i < n && 8 + i * 4 <= v.byteLength; i++) out.push({ color: unpack(v.getUint32(4 + i * 4, true)), opacity: 1 });
  return out;
}
export function parsePlacementList(bytes) {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out = [];
  const n = v.byteLength >= 4 ? v.getUint32(0, true) : 0;
  const wide = v.byteLength >= 4 + n * 56;
  const w = wide ? 8 : 4;
  for (let i = 0; i < n && 4 + (i + 1) * 7 * w <= v.byteLength; i++) {
    const f = (k) => { const at = 4 + (i * 7 + k) * w; return wide ? v.getFloat64(at, true) : v.getFloat32(at, true); };
    out.push(matrix([f(0), f(1), f(2)], [f(3), f(4), f(5), f(6)]));
  }
  return out;
}

// Column-major 4x4, as three.js stores them.
export function matrix([x, y, z], [a, b, c, d], s = 1) {
  const l = Math.hypot(a, b, c, d) || 1;
  const i = a / l, j = b / l, k = c / l, w = d / l;
  return [
    (1 - 2 * (j * j + k * k)) * s, 2 * (i * j + k * w) * s, 2 * (i * k - j * w) * s, 0,
    2 * (i * j - k * w) * s, (1 - 2 * (i * i + k * k)) * s, 2 * (j * k + i * w) * s, 0,
    2 * (i * k + j * w) * s, 2 * (j * k - i * w) * s, (1 - 2 * (i * i + j * j)) * s, 0,
    x, y, z, 1,
  ];
}
export function multiply(a, b) {
  const o = new Array(16);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) o[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3];
  return o;
}
// Inverse of a rigid placement (rotation and translation).
export function invert(m) {
  const t = [m[12], m[13], m[14]];
  const r = [m[0], m[4], m[8], 0, m[1], m[5], m[9], 0, m[2], m[6], m[10], 0, 0, 0, 0, 1];
  for (let k = 0; k < 3; k++) r[12 + k] = -(r[k] * t[0] + r[4 + k] * t[1] + r[8 + k] * t[2]);
  return r;
}
const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const scaled = (m, s) => (s === 1 ? m : m.map((v, i) => (i < 12 ? v * s : v)));

const SKIP = /^(App::(Origin|Line|Plane|Point|Annotation|MaterialObject|TextDocument|VarSet)|Assembly::JointGroup|Spreadsheet::|Fem::|TechDraw::|Path::|Image::|Sketcher::)/;

// The drawable instances: [{ name, path: [labels], file, matrix (16) | null, view }].
// A .brp already contains its object's own placement; containers add theirs.
// read(file) -> Uint8Array | null, for the few properties kept in side files.
export function resolve(objects, views, read = () => null) {
  const out = [];
  const notes = { hidden: 0, external: 0, unsupported: 0 };
  const child = new Set();
  for (const o of objects.values()) for (const g of o.group || []) child.add(g);
  const viewOf = (o) => views.get(o.name) || null;
  const visible = (o) => {
    const v = viewOf(o);
    if (v && v.visible !== null) return v.visible;
    return o.visible === null ? true : o.visible;
  };
  // Without GuiDocument.xml nothing says what was hidden; what other objects are
  // built from is construction history.
  const used = new Set();
  const headless = views.size === 0;
  if (headless) for (const o of objects.values()) if (!o.group) for (const d of o.deps) used.add(d);

  const MAX = 5000;
  let steps = 0; // groups that list each other twice double at every level
  const visit = (o, m, path, seen, { asLink = false, view = null } = {}) => {
    if (!o || seen.length > 64 || seen.includes(o.name) || out.length >= MAX || ++steps > 2e5 || SKIP.test(o.type)) return;
    if (!asLink && (!visible(o) || (headless && used.has(o.name)))) { if (o.shape || o.group || o.link) notes.hidden++; return; }
    const trail = [...seen, o.name];
    const look = view || viewOf(o);
    if (o.type.startsWith('App::Link') && (o.link || o.linkFile)) {
      if (o.linkFile) { notes.external++; return; }
      const target = objects.get(o.link);
      if (!target) return;
      const own = scaled(o.placement || IDENTITY, o.scale);
      let spots = [IDENTITY];
      if (o.count > 0 && o.placements) { const b = read(o.placements); const l = b ? parsePlacementList(b) : []; if (l.length) spots = l; }
      for (const spot of spots) {
        let mm = multiply(m || IDENTITY, multiply(own, spot));
        // LinkTransform off: the link's placement replaces the original's.
        if (!o.linkTransform && target.placement) mm = multiply(mm, invert(target.placement));
        const lv = viewOf(o);
        visit(target, mm, [...path, o.label], trail, { asLink: true, view: lv && lv.color ? lv : null });
      }
      return;
    }
    const container = o.group && !(o.type === 'PartDesign::Body' && o.shape);
    if (container) {
      const mm = o.placement && !/DocumentObjectGroup/.test(o.type) ? multiply(m || IDENTITY, o.placement) : m;
      const p = asLink ? path : [...path, o.label];
      for (const g of o.group) visit(objects.get(g), mm, p, trail);
      return;
    }
    let src = o;
    if (!src.shape && o.tip) src = objects.get(o.tip) || o;
    if (!src.shape) { if (/^Mesh::|^Points::/.test(o.type)) notes.unsupported++; return; }
    if (!/\.brp$/i.test(src.shape)) { notes.unsupported++; return; }
    out.push({ name: o.name, path: asLink ? path : [...path, o.label], file: src.shape, matrix: m && m !== IDENTITY ? m : null, view: look });
  };
  for (const o of objects.values()) if (!child.has(o.name)) visit(o, null, [], []);
  notes.capped = out.length >= MAX || steps > 2e5;
  return { instances: out, notes };
}
