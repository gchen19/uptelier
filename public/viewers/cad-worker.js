/* global importScripts, occtimportjs */
// STEP / IGES / BREP / FreeCAD -> triangles, off the page. A classic worker,
// because occt-import-js is a classic script; the pure helpers are ES modules
// and come in with import(). The page terminates this worker to cancel, which
// also gives the wasm heap back.
//
// in:  { bytes: ArrayBuffer, ext }
// out: { progress } | { part: {...} } | { done, tree, notes } | { error }
importScripts('../vendor/occt-import-js/occt-import-js.js');

self.onmessage = async (e) => {
  try { await run(e.data); } catch (err) { self.postMessage({ error: explain(err) }); }
};

function explain(err) {
  const m = String((err && err.message) || err);
  if (err && err.userFacing) return m;
  if (/memory|allocation|RangeError|OOM|unreachable|table index|abort/i.test(m) || err instanceof RangeError) {
    return 'This model needs more memory than the browser allows. Ask for an STL or GLB export, or a simpler model, or use Download.';
  }
  return `This CAD file could not be read (${m}).`;
}
const fail = (m) => Object.assign(new Error(m), { userFacing: true });
const linear = (c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);

async function run({ bytes, ext }) {
  // A cut-off BREP makes the kernel jump into nowhere instead of failing.
  const cutOff = () => fail(`This is not a readable ${ext.toUpperCase()} file. It may be cut off or in another format.`);
  const [{ findEdges, roundExtremes }, occt] = await Promise.all([
    import('./mesh-tools.js'),
    occtimportjs({ locateFile: (p) => new URL('../vendor/occt-import-js/' + p, self.location.href).href }),
  ]);
  self.postMessage({ progress: 'Reading the geometry' });
  // Finer than the library's default, so holes look round on a retina screen;
  // coarser for big files, where the triangle count is what hurts.
  const big = bytes.byteLength > 4e6;
  const params = { linearUnit: 'millimeter', linearDeflectionType: 'bounding_box_ratio', linearDeflection: big ? 0.002 : 0.001, angularDeflection: big ? 0.5 : 0.3 };
  let id = 0;

  // One mesh of the result, as typed arrays, with its real edges.
  const send = (mesh, name, extra = {}) => {
    const positions = new Float32Array(mesh.attributes.position.array);
    const normals = mesh.attributes.normal ? new Float32Array(mesh.attributes.normal.array) : null;
    const index = new Uint32Array(mesh.index.array);
    mesh.attributes = mesh.index = null;
    if (!index.length) return -1;
    const faceOf = new Uint32Array(index.length / 3);
    const faces = mesh.brep_faces || [];
    faces.forEach((f, i) => faceOf.fill(i, f.first, f.last + 1));
    let colors = null;
    const faceColors = extra.faceColors && extra.faceColors.length === faces.length ? extra.faceColors : faces.map((f) => f.color);
    if (faceColors.some(Boolean)) {
      // OCCT gives every face its own vertices, so a colour per vertex is a
      // colour per face.
      const base = mesh.color || extra.color || [0.32, 0.36, 0.42];
      colors = new Float32Array(positions.length);
      for (let t = 0; t < faceOf.length; t++) {
        const c = faceColors[faceOf[t]] || base;
        for (let k = 0; k < 3; k++) colors.set(c, index[t * 3 + k] * 3);
      }
    }
    const edges = findEdges({ positions, index, faceOf });
    const part = {
      id: id++, name, positions, normals, index, colors, faces: faces.length,
      color: mesh.color || extra.color || null, opacity: extra.opacity === undefined ? 1 : extra.opacity, matrix: extra.matrix || null,
      edges: edges.segments, curves: edges.curves, closed: edges.closed,
      extremes: roundExtremes(edges.curves, edges.segments),
    };
    self.postMessage({ part }, [positions.buffer, index.buffer, edges.segments.buffer, ...(normals ? [normals.buffer] : []), ...(colors ? [colors.buffer] : [])]);
    return part.id;
  };

  if (ext === 'fcstd') return freecad(new Uint8Array(bytes), occt, params, send, () => id, () => id++);

  const read = { step: 'ReadStepFile', stp: 'ReadStepFile', iges: 'ReadIgesFile', igs: 'ReadIgesFile', brep: 'ReadBrepFile', brp: 'ReadBrepFile' }[ext];
  let res;
  try { res = occt[read](new Uint8Array(bytes), params); } catch (e) { if (/null function|signature mismatch/i.test(String(e))) throw cutOff(); throw e; }
  if (!res || !res.success) throw cutOff();
  if (!res.meshes.length) throw fail('This file has no surfaces to show (only points, curves or sketches).');
  self.postMessage({ progress: 'Finding the edges' });
  const ids = res.meshes.map((m, i) => send(m, m.name || (res.meshes.length > 1 ? `Solid ${i + 1}` : '')));
  const node = (n) => ({ name: n.name || '', parts: (n.meshes || []).map((i) => ids[i]).filter((i) => i >= 0), children: (n.children || []).map(node) });
  self.postMessage({ done: true, tree: node(res.root), notes: [] });
}

async function freecad(zip, occt, params, send, id, next) {
  const [{ listZip, readEntry }, fc] = await Promise.all([import('./zip-read.js'), import('./fcstd-parse.js')]);
  // Counted as it comes out: the sizes a zip states are only claims, and a few
  // hundred kilobytes can unpack to more than a phone can hold.
  let left = 400e6;
  const text = new TextDecoder();
  const unzip = async (entries, want) => {
    const out = Object.create(null);
    for (const e of entries) {
      if (e.dir || !want(e.name)) continue;
      try { out[e.name] = await readEntry(zip, e, left); } catch (err) {
        if (err.tooBig) throw fail('This FreeCAD project unpacks to more than 400 MB. Export the part as STEP or STL instead.');
        continue; // one damaged shape: the others can still be shown
      }
      left -= out[e.name].length;
    }
    return out;
  };
  let entries;
  try { ({ entries } = listZip(zip)); } catch (e) { throw fail('This .FCStd is not a readable FreeCAD project (the zip inside is cut off or damaged).'); }
  const files = await unzip(entries, (n) => /^(Document|GuiDocument)\.xml$|^(ShapeAppearance|DiffuseColor|PlacementList)\d*$/.test(n));
  if (!files['Document.xml']) throw fail('This .FCStd has no Document.xml, so it is not a FreeCAD project.');
  const objects = fc.parseDocument(text.decode(files['Document.xml']));
  const views = fc.parseGui(files['GuiDocument.xml'] ? text.decode(files['GuiDocument.xml']) : '');
  const { instances, notes } = fc.resolve(objects, views, (n) => files[n] || null);
  const wanted = new Set(instances.map((i) => i.file));
  const shapes = wanted.size ? await unzip(entries, (n) => wanted.has(n)) : {};
  const root = { name: '', parts: [], children: [] };
  let done = 0;
  const read = new Map();
  notes.missing = 0;
  for (const inst of instances) {
    self.postMessage({ progress: `Reading shape ${++done} of ${instances.length}` });
    const v = inst.view || {};
    const list = v.appearance && files[v.appearance] ? fc.parseAppearance(files[v.appearance])
      : v.diffuse && files[v.diffuse] ? fc.parseColorList(files[v.diffuse]) : [];
    const one = list[0] || null;
    const color = (one && one.color) || v.color;
    const extra = {
      matrix: inst.matrix, color: color ? color.map(linear) : null,
      opacity: one && one.opacity < 1 ? one.opacity : v.opacity,
    };
    const name = inst.path[inst.path.length - 1];
    // Links and arrays place one shape many times: read it once.
    const plain = !(list.length > 1);
    const again = plain && read.get(inst.file);
    let parts;
    if (again) {
      parts = again.ids.map((as) => { const part = { id: next(), as, name, color: again.own[as] || extra.color || null, opacity: extra.opacity === undefined ? 1 : extra.opacity, matrix: extra.matrix }; self.postMessage({ part }); return part.id; });
    } else {
      const data = shapes[inst.file];
      if (!data || !data.length) { notes.missing++; continue; }
      const res = occt.ReadBrepFile(data, params);
      if (!res || !res.success) { notes.unsupported++; continue; }
      if (list.length > 1 && res.meshes.length === 1) extra.faceColors = list.map((l) => l.color.map(linear));
      const own = {}; // a colour in the shape itself wins, there too
      parts = [];
      for (const m of res.meshes) { const c = m.color || null, i = send(m, name, extra); if (i >= 0) { parts.push(i); own[i] = c; } }
      if (plain) read.set(inst.file, { ids: parts, own });
    }
    let at = root;
    for (const p of inst.path.slice(0, -1)) { let c = at.children.find((x) => x.name === p && x.group); if (!c) at.children.push((c = { name: p, group: true, parts: [], children: [] })); at = c; }
    if (parts.length) at.children.push({ name, parts, children: [] });
  }
  const say = [];
  // Hidden objects are normal in a FreeCAD project (the steps a part was built
  // from), so they are only mentioned when nothing else is left to show.
  if (notes.hidden && !id()) say.push(`all ${notes.hidden} objects are hidden`);
  if (notes.external) say.push(`${notes.external} link${notes.external > 1 ? 's' : ''} to other files not followed`);
  if (notes.unsupported) say.push(`${notes.unsupported} object${notes.unsupported > 1 ? 's' : ''} in a format this viewer can't read`);
  if (notes.missing) say.push(`${notes.missing} shape${notes.missing > 1 ? 's' : ''} missing from the project file`);
  if (notes.capped && id()) say.push('only the first 5000 objects are shown');
  self.postMessage({ done: true, tree: root, notes: say });
}
