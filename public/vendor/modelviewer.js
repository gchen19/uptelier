// Minimal touch-friendly 3D model viewer for the file browser.
//
// Handles .stl, .obj, .ply, .3mf, .glb and the self-contained subset of .gltf.
// Which formats and why is documented in FORMATS below; file-browser.md has the
// user-facing version.
//
// Lazy-loaded (dynamic import) the first time a user taps a model, so the
// ~670 KB three.js core never weighs down the dashboard's initial load. Bare
// `three` / `three/addons/` specifiers below resolve via the importmap in
// index.html. The camera, the tools (section, measure, sizes, parts, …) and the
// rendering are the 3D stage shared with the CAD viewer: ../viewers/stage3d.js.
// The per-format loaders are themselves import()ed on demand inside FORMATS — tapping a .stl must not pay for GLTFLoader (106 KB) or the fflate
// ZIP reader (81 KB) that .3mf needs.
//
// Nothing here is a scripting surface: every format is parsed to vertex data by
// JS in the WebGL sandbox — no eval, no markup, and no network fetches of its
// own (see the .gltf note in FORMATS: external references are refused, not
// followed).
import * as THREE from 'three';
import { Stage3D, loadStageCss } from '/viewers/stage3d.js';

// The plain grey CAD material, used for formats that carry no usable material
// information of their own. STL and PLY have none at all, and an .obj's
// materials live in a separate .mtl we deliberately don't chase (see below), so
// three's default white would be a lie either way.
//
// flatShading gives the correct faceted look regardless of whether the file
// carried usable vertex normals (some ASCII STLs ship zeroed ones).
function cadMaterial() {
  return new THREE.MeshStandardMaterial({
    color: 0x9aa4b2, metalness: 0.1, roughness: 0.65, flatShading: true,
  });
}

// Decode bytes as UTF-8 for the text-based formats. Not fatal: a stray invalid
// byte in a comment shouldn't sink an otherwise good mesh.
function asText(arrayBuffer) {
  return new TextDecoder('utf-8', { fatal: false }).decode(arrayBuffer);
}

// Memoised decode, handed to every FORMATS hook that needs a string. The `.obj`
// entry reads the text twice — once to parse, once to decide whether its .mtl
// caveat applies — and decoding 50 MiB (FILEBROWSER_MODEL_MAX) twice on a phone
// is a real cost for no reason.
function textSource(arrayBuffer) {
  let cached = null;
  return () => (cached === null ? (cached = asText(arrayBuffer)) : cached);
}

// A PLY BufferGeometry with no index came out of a file that declared no faces —
// i.e. a point cloud (a scan). Drawn as a Mesh, its vertices would be rendered
// as consecutive triangles: garbage. Render those as Points instead. Scoped to
// PLY on purpose — STL geometry is always non-indexed *and* always has faces, so
// the same rule there would break every STL.
function meshOrPoints(geometry, radius) {
  if (geometry.index !== null) return new THREE.Mesh(geometry, cadMaterial());
  const size = Math.max(radius / 200, 1e-6);
  return new THREE.Points(geometry, new THREE.PointsMaterial({
    color: 0x9aa4b2, size, sizeAttenuation: true,
  }));
}

// glTF compression extensions each need their own decoder (Draco is a WASM
// module, meshopt another, KTX2 a transcoder plus basis files). Vendoring three
// more binary decoders for the tail of the tail isn't worth the weight, so a
// file that *requires* one is refused up front with a message naming the reason.
// Without this pre-flight GLTFLoader dereferences the decoder it was never given
// and the user gets "Cannot read properties of null".
const GLTF_NEEDS_DECODER = {
  KHR_draco_mesh_compression: 'Draco-compressed',
  EXT_meshopt_compression: 'meshopt-compressed',
  KHR_texture_basisu: 'KTX2/Basis-textured',
};

function checkGltfJson(json) {
  for (const name of json.extensionsRequired || []) {
    if (Object.hasOwn(GLTF_NEEDS_DECODER, name)) {
      throw viewerError(`This is a ${GLTF_NEEDS_DECODER[name]} glTF — the viewer has no decoder for it. Use Download to open it elsewhere.`);
    }
  }
  // An accessor may have no data behind it (all zeros), so its count is a free
  // claim on memory.
  let claimed = 0;
  for (const a of json.accessors || []) if (a && a.bufferView === undefined) claimed += Number(a.count) || 0;
  if (claimed > 5e6) throw viewerError('This glTF asks for more memory than it has data for. It is probably damaged.');
  // The loader waits for a node's children before the node: one that contains
  // itself would never finish, and a chain of thousands overflows the stack.
  const nodes = json.nodes || [], state = new Uint8Array(nodes.length); // 1: open, 2: done
  for (let root = 0; root < nodes.length; root++) {
    const stack = state[root] ? [] : [[root, 0]];
    if (stack.length) state[root] = 1;
    while (stack.length) {
      const top = stack[stack.length - 1], kids = (nodes[top[0]] && nodes[top[0]].children) || [];
      if (top[1] >= kids.length) { state[top[0]] = 2; stack.pop(); continue; }
      const k = kids[top[1]++];
      if (state[k] === 1) throw viewerError('This glTF is damaged: one of its nodes contains itself.');
      if (stack.length > 1000) throw viewerError('The parts of this glTF are nested too deeply to show.');
      if (state[k] === 0) { state[k] = 1; stack.push([k, 0]); }
    }
  }
}
const external = (json, lists) => lists.flatMap((l) => json[l] || []).filter((i) => i && typeof i.uri === 'string' && !/^data:/i.test(i.uri)).map((i) => i.uri);

// What a file may load: itself. A texture address inside a model would otherwise
// be requested with the dashboard's cookies, or tell some server it was opened.
const BLANK = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGP4DwABAQEAsTj2FAAAAABJRU5ErkJggg=='; // one white pixel
function sealed() {
  const m = new THREE.LoadingManager();
  m.setURLModifier((url) => (/^(data|blob):/i.test(url) ? url : BLANK));
  return m;
}

// Errors flagged this way are written for the user and are passed through to the
// overlay verbatim; anything else a loader throws gets wrapped, because "Unexpected
// token < in JSON at position 0" is not a thing to show someone who tapped a file.
function viewerError(message) {
  const err = new Error(message);
  err.userFacing = true;
  return err;
}

// Pull the JSON chunk out of a GLB so the check above can run before parsing.
// GLB layout: a 12-byte header ('glTF', version, total length), then chunks of
// (uint32 length, uint32 type, payload). The first chunk is required by spec to
// be the JSON one (type 0x4E4F534A, 'JSON').
function glbJson(arrayBuffer) {
  if (arrayBuffer.byteLength < 20) throw viewerError('This .glb is truncated.');
  const view = new DataView(arrayBuffer);
  if (view.getUint32(0, true) !== 0x46546c67) {
    throw viewerError('This is not a glTF binary file (bad magic) — the extension may be wrong.');
  }
  const length = view.getUint32(12, true);
  if (view.getUint32(16, true) !== 0x4e4f534a) return null; // not JSON-first: let the loader complain
  try {
    return JSON.parse(asText(arrayBuffer.slice(20, 20 + length)));
  } catch (_) {
    return null;
  }
}

// A binary STL that promises more triangles than it holds (half written, or a
// broken transfer): how many it does hold, else 0.
function cutStl(arrayBuffer) {
  if (arrayBuffer.byteLength < 134) return 0;
  const n = new DataView(arrayBuffer).getUint32(80, true), have = Math.floor((arrayBuffer.byteLength - 84) / 50);
  if (n <= have || /^\s*solid[\s\S]*facet/.test(asText(arrayBuffer.slice(0, 1024)))) return 0;
  return have;
}

// A PLY header is a promise too: an element takes at least a byte.
function checkPly(arrayBuffer) {
  const head = asText(arrayBuffer.slice(0, 65536)).split(/end_header/)[0];
  for (const [, name, n] of head.matchAll(/^\s*element\s+(\S+)\s+(\d+)/gm)) {
    if (Number(n) > arrayBuffer.byteLength) throw viewerError(`This .ply is cut off or damaged: it promises ${Number(n).toLocaleString('en')} ${name.slice(0, 40)} elements in a ${arrayBuffer.byteLength.toLocaleString('en')} byte file.`);
  }
}

// A .3mf is a zip, and its objects are built from other objects: both can grow
// without end out of a few kilobytes. Check the size it unpacks to, and how many
// meshes its components come to, before handing it to the loader.
const MF_BYTES = 300e6, MF_MESHES = 20000;
async function check3mf(arrayBuffer) {
  const { listZip, readEntry } = await import('/viewers/zip-read.js');
  const zip = new Uint8Array(arrayBuffer), files = [];
  const big = () => viewerError('This .3mf unpacks to more than 300 MB. Use Download to open it elsewhere.');
  try {
    const { entries } = listZip(zip);
    if (entries.reduce((n, e) => n + e.size, 0) > MF_BYTES) throw big();
    for (const e of entries) if (/\.model$/i.test(e.name)) files.push([e.name, await readEntry(zip, e, e.size)]);
  } catch (e) { throw e.userFacing ? e : e.tooBig ? big() : viewerError('This .3mf is cut off or damaged (the zip inside can’t be read).'); }
  for (const [path, bytes] of files) {
    const kids = new Map(), roots = [];
    let id = null;
    for (const [, tag, a] of asText(bytes).matchAll(/<(?:\w+:)?(object|component|item)\s([^>]*)/g)) {
      const at = (k) => { const m = new RegExp(`(?:^|\\s)${k}\\s*=\\s*["']([^"']*)`).exec(a); return m ? m[1] : ''; };
      if (tag === 'object') kids.set((id = at('id')), []); else if (tag === 'component') { if (kids.has(id)) kids.get(id).push(at('objectid')); } else roots.push(at('objectid'));
    }
    const size = new Map(), open = new Set();
    const count = (o) => {
      if (size.has(o)) return size.get(o);
      if (open.has(o) || open.size > 200) throw viewerError(`This .3mf is damaged: an object in ${path.slice(0, 60)} contains itself.`);
      open.add(o);
      let n = 1;
      for (const k of kids.get(o) || []) n += count(k);
      open.delete(o);
      size.set(o, n);
      return n;
    };
    if (roots.reduce((n, o) => n + count(o), 0) > MF_MESHES) throw viewerError(`This .3mf repeats its objects more than ${MF_MESHES.toLocaleString('en')} times, more than this viewer can show.`);
  }
}

// Every format the viewer accepts, keyed by lower-cased extension.
//   label   — what to call it in an error message
//   load    — (arrayBuffer, text) -> Promise<Object3D>, where `text` is the
//             memoised UTF-8 decode (see textSource) for the text formats
//   up, unit — which axis points up, and what a length of 1 means ('' when the
//             format never says; three's 3MF loader keeps the file's own unit)
//   note    — optional caveat surfaced to the user as a toast after a successful
//             render, for the cases where we knowingly render some but not all
//             of what the file describes
//   hasNote — (arrayBuffer, text) -> whether `note` applies to these bytes
//
// Deliberately absent, and why:
//   .amf, .dae, .fbx, .3ds — not asked for by #47; each is another loader's
//        worth of bytes for a format an agent is unlikely to emit.
//   .step, .stp, .iges — B-rep formats. No three.js loader handles them; they
//        need a geometry kernel, not a parser: viewers/cad.js has one.
//   a .gltf that references separate files — see the gltf entry.
const FORMATS = {
  stl: {
    label: 'STL',
    up: 'z', unit: '',
    note: 'This file is cut off: only the triangles that arrived are shown.',
    hasNote: (arrayBuffer) => cutStl(arrayBuffer) > 0,
    async load(arrayBuffer) {
      const { STLLoader } = await import('three/addons/loaders/STLLoader.js');
      const n = cutStl(arrayBuffer);
      if (n) { arrayBuffer = arrayBuffer.slice(0, 84 + n * 50); new DataView(arrayBuffer).setUint32(80, n, true); }
      // parse() takes an ArrayBuffer for binary STL and auto-detects / decodes
      // ASCII STL from the same buffer, so one path handles both.
      return new THREE.Mesh(new STLLoader().parse(arrayBuffer), cadMaterial());
    },
  },

  obj: {
    label: 'OBJ',
    up: 'y', unit: '',
    // An .obj names its materials in a sibling .mtl (`mtllib foo.mtl`). We do
    // not fetch it: /raw serves one file, resolving a relative path from inside
    // the viewer would mean a second jailed lookup, and the payoff is a colour.
    // The geometry — the thing you tap a model to check — is entirely inside the
    // .obj. So render it in the standard grey and *say so*, rather than silently
    // dropping half of what the file means. The .mtl classifies as text, so it
    // can still be read in the code viewer.
    note: 'Materials (.mtl) are not loaded — showing plain geometry.',
    hasNote: (arrayBuffer, text) => /^[ \t]*(mtllib|usemtl)[ \t]/m.test(text()),
    async load(arrayBuffer, text) {
      const { OBJLoader } = await import('three/addons/loaders/OBJLoader.js');
      // OBJLoader wants a string and returns a Group — a Mesh per `o`/`g`, plus
      // Points / LineSegments for point- and line-only groups.
      const group = new OBJLoader().parse(text());
      // Without the .mtl every Mesh gets three's default white MeshPhongMaterial.
      // Swap in the CAD grey so an .obj and an .stl of the same part look alike.
      group.traverse((child) => {
        if (!child.isMesh) return;
        if (child.material && child.material.dispose) child.material.dispose();
        child.material = cadMaterial();
      });
      return group;
    },
  },

  ply: {
    label: 'PLY',
    up: 'z', unit: '',
    async load(arrayBuffer) {
      checkPly(arrayBuffer);
      const { PLYLoader } = await import('three/addons/loaders/PLYLoader.js');
      // parse() reads the header off the ArrayBuffer and dispatches to its own
      // ASCII / binary paths, so — like STL — one call covers both encodings.
      const geometry = new PLYLoader().parse(arrayBuffer);
      geometry.computeBoundingSphere();
      const radius = (geometry.boundingSphere && geometry.boundingSphere.radius) || 1;
      return meshOrPoints(geometry, radius);
    },
  },

  '3mf': {
    label: '3MF',
    up: 'z', unit: 'mm',
    async load(arrayBuffer) {
      // 3MFLoader pulls in the vendored fflate — a .3mf is a zip (OPC) container.
      // That dependency is why .3mf is the most expensive format here, and why
      // the loaders are import()ed per-format instead of statically up top.
      await check3mf(arrayBuffer);
      const { ThreeMFLoader } = await import('three/addons/loaders/3MFLoader.js');
      // 3MF carries base materials and colour groups, so unlike OBJ its own
      // materials are kept: they are inside the file we were handed.
      return new ThreeMFLoader(sealed()).parse(arrayBuffer);
    },
  },

  glb: {
    label: 'glTF binary',
    up: 'y', unit: 'm',
    note: 'Textures kept in separate files are not loaded.',
    hasNote: (arrayBuffer) => { const json = glbJson(arrayBuffer); return !!json && external(json, ['images']).length > 0; },
    async load(arrayBuffer) {
      const json = glbJson(arrayBuffer);
      if (json) {
        checkGltfJson(json);
        const away = external(json, ['buffers']);
        if (away.length) throw viewerError(`This .glb keeps its geometry in a separate file (${away[0].slice(0, 80)}) that the viewer can't fetch.`);
      }
      const { GLTFLoader } = await import('three/addons/loaders/GLTFLoader.js');
      // parse() is callback-based — the reason this whole pipeline is async.
      // Base path '' is safe: a .glb is self-contained (buffers and textures are
      // chunks inside it), which is exactly why .glb is supported and .gltf
      // mostly isn't. Materials are kept — PBR materials are the point of glTF.
      const gltf = await new Promise((resolve, reject) => {
        new GLTFLoader(sealed()).parse(arrayBuffer, '', resolve, reject);
      });
      return gltf.scene;
    },
  },

  gltf: {
    label: 'glTF',
    up: 'y', unit: 'm',
    // A .gltf is JSON that *references* its geometry and textures — typically a
    // sibling .bin plus image files. /raw serves exactly one file, so those
    // references cannot be resolved, and letting GLTFLoader try would fire
    // relative fetches at the dashboard origin and fail with a 404 nobody can
    // interpret.
    //
    // The self-contained subset is real, though: exporters can inline every
    // buffer and image as a `data:` URI, and a geometry-only .gltf may have no
    // external reference at all. Those render. Anything else is refused up
    // front, naming the file it wanted, and pointing at .glb — the container
    // that exists precisely to solve this.
    async load(arrayBuffer, text) {
      let json;
      try {
        json = JSON.parse(text());
      } catch (_) {
        throw viewerError('This .gltf is not valid JSON.');
      }
      checkGltfJson(json);
      const away = external(json, ['buffers', 'images']);
      if (away.length) {
        const shown = away.slice(0, 2).map((u) => u.slice(0, 80)).join(', ') + (away.length > 2 ? ', …' : '');
        throw viewerError(`This .gltf references separate files (${shown}) that the viewer can't fetch. Re-export it as a .glb, or use Download.`);
      }
      const { GLTFLoader } = await import('three/addons/loaders/GLTFLoader.js');
      const gltf = await new Promise((resolve, reject) => {
        // A string (not an ArrayBuffer) puts GLTFLoader on its JSON path.
        new GLTFLoader(sealed()).parse(text(), '', resolve, reject);
      });
      return gltf.scene;
    },
  },
};

// Lower-cased extension of `name`, or '' if it has none.
function extOf(name) {
  const base = String(name || '').split(/[\\/]/).pop();
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
}

// Which extensions parseModel() / mount() accept. Exported so the caller — and
// scripts/e2e.js — can ask instead of duplicating the list. Must stay in step
// with `mesh` in lib/viewer-types.js, which decides what gets routed here.
export function supportedFormats() {
  return Object.keys(FORMATS);
}

// Parse `arrayBuffer` — a file called `name`, whose extension selects the
// loader — into a centred, ready-to-render Object3D.
//
// Returns { object, info, center }: `center` is where the middle of the model was in
// the file, and `info` is the viewer's own account of what it got: { format, meshCount, vertexCount, size: {x,y,z}, radius, note? }. That is
// what makes "did the geometry actually load?" answerable without reading pixels
// — a silently empty canvas is this viewer's characteristic failure, and an empty
// bounding box is how you catch it. mount() hands the same object back on its
// handle, and scripts/e2e.js asserts on it per format. Parsing needs no WebGL
// context, so those assertions stay stable in headless CI where rendering may
// not be available at all.
//
// Throws an Error whose .message is meant for the user verbatim — the caller
// renders it in the overlay instead of swallowing it.
export async function parseModel(arrayBuffer, name) {
  const ext = extOf(name);
  const format = FORMATS[ext];
  if (!format) {
    throw viewerError(ext
      ? `.${ext} isn't a 3D format this viewer can open.`
      : 'Cannot tell the 3D format from the file name.');
  }

  if (!arrayBuffer.byteLength) throw viewerError('This file is empty.');
  const text = textSource(arrayBuffer);
  let object;
  try {
    object = await format.load(arrayBuffer, text);
  } catch (err) {
    if (err && err.userFacing) throw err;
    // A TypeError or RangeError is the loader tripping over what it read: it
    // says something about our code, nothing about the file.
    if (err instanceof TypeError || err instanceof RangeError) throw viewerError(`This ${format.label} file is damaged or incomplete.`);
    const detail = (err && err.message) ? ` (${err.message})` : '';
    throw viewerError(`This ${format.label} file could not be parsed${detail}.`);
  }

  const lost = dropDamaged(object);

  // Recentre on the origin: agent-generated meshes are routinely far from it,
  // which would otherwise put the model off-screen and make orbiting feel like
  // the camera is swinging around empty space. Applied to the object rather than
  // to the geometry (as the STL-only version did) so it works for the multi-mesh
  // formats too.
  const box = new THREE.Box3().setFromObject(object);
  if (box.isEmpty()) {
    throw viewerError(`This ${format.label} file has no renderable geometry.`);
  }
  const center = box.getCenter(new THREE.Vector3());
  object.position.sub(center);
  const size = box.getSize(new THREE.Vector3());
  const sphere = box.getBoundingSphere(new THREE.Sphere());
  const radius = sphere.radius > 0 ? sphere.radius : 1;

  let meshCount = 0;
  let vertexCount = 0;
  object.traverse((child) => {
    if (!(child.isMesh || child.isPoints || child.isLine)) return;
    meshCount++;
    const position = child.geometry && child.geometry.getAttribute && child.geometry.getAttribute('position');
    if (position) vertexCount += position.count;
  });

  const info = {
    format: ext,
    meshCount,
    vertexCount,
    size: { x: size.x, y: size.y, z: size.z },
    radius,
  };
  if (format.note && (!format.hasNote || format.hasNote(arrayBuffer, text))) info.note = format.note;
  if (lost) info.note = [info.note, `${lost.toLocaleString('en')} damaged triangle${lost > 1 ? 's' : ''} left out.`].filter(Boolean).join(' ');
  return { object, info, center };
}

// One NaN (a script that divided by zero) makes the size of the whole model NaN
// and the view blank. Collapse the triangles that have one to a point and count
// them. Lengths past 1e18 overflow on the graphics chip the same way.
function dropDamaged(object) {
  let lost = 0, all = 0;
  const bad = (v) => !(v > -1e18 && v < 1e18);
  object.traverse((o) => {
    const pos = o.geometry && o.geometry.getAttribute && o.geometry.getAttribute('position');
    if (!pos || !pos.array) return;
    let dirty = false;
    for (let i = 0; i < pos.array.length && !dirty; i++) dirty = bad(pos.array[i]);
    if (!dirty) { all += Infinity; return; } // something whole to show
    const off = (i) => bad(pos.getX(i)) || bad(pos.getY(i)) || bad(pos.getZ(i));
    let good = 0;
    while (good < pos.count && off(good)) good++;
    const at = good < pos.count ? [pos.getX(good), pos.getY(good), pos.getZ(good)] : [0, 0, 0];
    const ix = o.geometry.index, per = o.isMesh ? 3 : 1, n = ix ? ix.count : pos.count;
    all += Math.floor(n / per);
    for (let i = 0; i + per <= n; i += per) {
      const v = Array.from({ length: per }, (_, k) => (ix ? ix.getX(i + k) : i + k));
      if (!v.some(off)) continue;
      lost++;
      if (ix) for (let k = 0; k < per; k++) ix.setX(i + k, Math.min(good, pos.count - 1)); else for (const k of v) pos.setXYZ(k, ...at);
    }
    for (let i = 0; i < pos.count; i++) if (off(i)) pos.setXYZ(i, ...at);
  });
  if (lost && lost >= all) throw viewerError('This file is damaged: none of its shapes have usable coordinates.');
  return lost;
}

// The meshes of a model as a list of parts to hide or isolate, named after the
// nodes they sit in.
function partsOf(object, name) {
  const parts = [];
  // three's glTF loader makes names unique and strips their spaces, and keeps
  // what the file said in userData.
  const nameOf = (n) => (typeof n.userData.name === 'string' && n.userData.name) || n.name;
  // One glTF mesh with several materials (or one per face, as OpenCascade writes
  // it) arrives as a group of meshes called name_1, name_2…: that is one part.
  const primitives = (node) => {
    const c = node.children;
    if (node === object || node.isMesh || c.length < 2 || !c.every((m) => m.isMesh && !m.children.length)) return false;
    const base = c[0].name.replace(/_\d+$/, '');
    return c.every((m) => m.matrix.equals(c[0].matrix) && m.name.replace(/_\d+$/, '') === base);
  };
  const walk = (node, path) => {
    if (primitives(node)) {
      parts.push({ name: nameOf(node) || node.children[0].name.replace(/_\d+$/, '') || `Part ${parts.length + 1}`, path: path.filter(Boolean), meshes: [...node.children] });
      return;
    }
    if (node.isMesh || node.isPoints || node.isLine) {
      const own = nameOf(node) || path[path.length - 1] || `Part ${parts.length + 1}`;
      const under = nameOf(node) || !path.length ? path : path.slice(0, -1);
      parts.push({ name: own, path: under.filter(Boolean), meshes: [node] });
    }
    // An exporter's wrapper nodes ("Scene", unnamed groups) are not worth a level.
    const p = node !== object && nameOf(node) && node.children.length ? [...path, nameOf(node)] : path;
    for (const c of node.children) walk(c, p);
  };
  walk(object, []);
  if (parts.length === 1) parts[0].name = String(name).replace(/\.[^.]*$/, '');
  const total = new Map(), nth = new Map();
  for (const p of parts) total.set(p.name, (total.get(p.name) || 0) + 1);
  for (const p of parts) if (total.get(p.name) > 1) { const n = (nth.get(p.name) || 0) + 1; nth.set(p.name, n); p.name += ` (${n})`; }
  return parts;
}

// Find each mesh's edges (and whether it is closed, for the section's cut face)
// in a worker, after the first paint. Past two million triangles the lines would
// only be soot, and the copies would cost more memory than a phone has.
const EDGE_MAX = 2e6;
function findEdges(stage, parts) {
  const jobs = [];
  let triangles = 0;
  parts.forEach((p, id) => {
    const ok = p.meshes.every((m) => m.isMesh && !m.isInstancedMesh && !m.isSkinnedMesh && m.geometry.getAttribute('position'));
    if (!ok) return;
    for (const m of p.meshes) triangles += (m.geometry.index || m.geometry.getAttribute('position')).count / 3;
    jobs.push(id);
  });
  if (!jobs.length || triangles > EDGE_MAX) return null;
  let worker = null, timer = 0, tries = 0, id = 0;
  const stop = () => { clearTimeout(timer); if (worker) worker.terminate(); };
  const next = () => {
    if (!jobs.length) { stop(); return; }
    id = jobs.shift();
    // All the meshes of a part as one, so an edge between two of them counts.
    const geos = parts[id].meshes.map((m) => m.geometry);
    const count = (g) => g.getAttribute('position').count;
    const positions = new Float32Array(geos.reduce((n, g) => n + count(g), 0) * 3);
    const index = geos.length > 1 || geos[0].index ? new Uint32Array(geos.reduce((n, g) => n + (g.index ? g.index.count : count(g)), 0)) : null;
    let v = 0, k = 0;
    for (const g of geos) {
      const pos = g.getAttribute('position');
      if (pos.array instanceof Float32Array && !pos.isInterleavedBufferAttribute) positions.set(pos.array.subarray(0, pos.count * 3), v * 3);
      else for (let i = 0; i < pos.count; i++) { positions[(v + i) * 3] = pos.getX(i); positions[(v + i) * 3 + 1] = pos.getY(i); positions[(v + i) * 3 + 2] = pos.getZ(i); }
      if (index) for (let i = 0, n = g.index ? g.index.count : pos.count; i < n; i++) index[k++] = v + (g.index ? g.index.getX(i) : i);
      v += pos.count;
    }
    worker.postMessage({ id, positions, index }, [positions.buffer, ...(index ? [index.buffer] : [])]);
  };
  const read = (e) => {
    const { edges, curves, closed, error } = e.data;
    if (!error) stage.setEdges(parts[id], { segments: edges, curves, closed });
    next();
  };
  const start = () => {
    worker = new Worker(new URL('/viewers/mesh-worker.js', import.meta.url), { type: 'module' });
    worker.onmessage = read;
    // The connection may have dropped just now; after that, the model does without.
    worker.onerror = (e) => { e.preventDefault(); worker.terminate(); if (!tries++) timer = setTimeout(() => { jobs.unshift(id); start(); }, 4000); };
    next();
  };
  start();
  return { terminate: stop };
}

// Parse + render `arrayBuffer` (a file called `name`) into `container`.
//
// Async — it was synchronous when STL was the only format — because the loaders
// are import()ed on demand and GLTFLoader.parse() is callback-based.
//
// `ctx` is the viewer host's (viewers/host.js) when there is one: the tools then
// go into its toolbar and the view survives a live reload. Without it the stage
// brings its own bar.
//
// Returns a handle carrying `info` from parseModel(), state()/snapshot()/
// context() as the viewer host defines them, and a dispose() that stops
// rendering and frees the GPU context. The caller MUST call dispose() when
// closing the overlay, or repeated opens leak WebGL contexts (browsers cap these
// at ~16, after which new viewers silently fail).
//
// Throws if the format is unsupported, the bytes don't parse, or WebGL is
// unavailable; err.message is written to be shown to the user as-is.
export async function mount(container, arrayBuffer, name, ctx = null) {
  const [{ object, info, center }] = await Promise.all([parseModel(arrayBuffer, name), loadStageCss(ctx)]);
  const { up } = FORMATS[info.format];
  let { unit } = FORMATS[info.format];
  // glTF is in metres by the book, but CAD scripts write millimetres into it
  // unscaled. A part tens of metres long is one of those: claim no unit.
  if (unit === 'm' && Math.max(info.size.x, info.size.y, info.size.z) > 10) unit = '';
  // Tools without a working button would only mislead on a cloud of points.
  const parts = partsOf(object, name);
  const solid = parts.some((p) => p.meshes[0].isMesh);
  const tools = solid ? undefined : ['fit', 'view', 'section', 'measure', 'size', 'parts'];
  const stage = new Stage3D(container, { button: ctx && ctx.button, up, unit, tools });
  let worker = null;
  try {
    stage.setContent(object, parts);
    stage.origin.copy(center); // parseModel() centred it; report the file's coordinates
    if (ctx && ctx.state) stage.restore(ctx.state);
    stage.paint();
    worker = findEdges(stage, parts);
  } catch (e) { stage.dispose(); throw e; }
  return {
    info,
    stage,
    state: () => stage.state(),
    snapshot: () => stage.snapshot(),
    context: () => stage.context(),
    dispose() { if (worker) worker.terminate(); stage.dispose(); },
  };
}
