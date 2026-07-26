// Minimal touch-friendly 3D model viewer for the file browser.
//
// Handles .stl, .obj, .ply, .3mf, .glb and the self-contained subset of .gltf.
// Which formats and why is documented in FORMATS below; file-browser.md has the
// user-facing version.
//
// Lazy-loaded (dynamic import) the first time a user taps a model, so the
// ~670 KB three.js core never weighs down the dashboard's initial load. Bare
// `three` / `three/addons/` specifiers below resolve via the importmap in
// index.html. The per-format loaders are themselves import()ed on demand inside
// FORMATS — tapping a .stl must not pay for GLTFLoader (106 KB) or the fflate
// ZIP reader (81 KB) that .3mf needs.
//
// Nothing here is a scripting surface: every format is parsed to vertex data by
// JS in the WebGL sandbox — no eval, no markup, and no network fetches of its
// own (see the .gltf note in FORMATS: external references are refused, not
// followed).
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';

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
    if (GLTF_NEEDS_DECODER[name]) {
      throw viewerError(`This is a ${GLTF_NEEDS_DECODER[name]} glTF — the viewer has no decoder for it. Use Download to open it elsewhere.`);
    }
  }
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

// Every format the viewer accepts, keyed by lower-cased extension.
//   label   — what to call it in an error message
//   load    — (arrayBuffer, text) -> Promise<Object3D>, where `text` is the
//             memoised UTF-8 decode (see textSource) for the text formats
//   note    — optional caveat surfaced to the user as a toast after a successful
//             render, for the cases where we knowingly render some but not all
//             of what the file describes
//   hasNote — (arrayBuffer, text) -> whether `note` applies to these bytes
//
// Deliberately absent, and why:
//   .amf, .dae, .fbx, .3ds — not asked for by #47; each is another loader's
//        worth of bytes for a format an agent is unlikely to emit.
//   .step, .stp, .iges — B-rep formats. No three.js loader handles them; they
//        need a geometry kernel, not a parser. They stay `kind:'other'`, i.e.
//        download, which is honest.
//   a .gltf that references separate files — see the gltf entry.
const FORMATS = {
  stl: {
    label: 'STL',
    async load(arrayBuffer) {
      const { STLLoader } = await import('three/addons/loaders/STLLoader.js');
      // parse() takes an ArrayBuffer for binary STL and auto-detects / decodes
      // ASCII STL from the same buffer, so one path handles both.
      return new THREE.Mesh(new STLLoader().parse(arrayBuffer), cadMaterial());
    },
  },

  obj: {
    label: 'OBJ',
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
    async load(arrayBuffer) {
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
    async load(arrayBuffer) {
      // 3MFLoader pulls in the vendored fflate — a .3mf is a zip (OPC) container.
      // That dependency is why .3mf is the most expensive format here, and why
      // the loaders are import()ed per-format instead of statically up top.
      const { ThreeMFLoader } = await import('three/addons/loaders/3MFLoader.js');
      // 3MF carries base materials and colour groups, so unlike OBJ its own
      // materials are kept: they are inside the file we were handed.
      return new ThreeMFLoader().parse(arrayBuffer);
    },
  },

  glb: {
    label: 'glTF binary',
    async load(arrayBuffer) {
      const json = glbJson(arrayBuffer);
      if (json) checkGltfJson(json);
      const { GLTFLoader } = await import('three/addons/loaders/GLTFLoader.js');
      // parse() is callback-based — the reason this whole pipeline is async.
      // Base path '' is safe: a .glb is self-contained (buffers and textures are
      // chunks inside it), which is exactly why .glb is supported and .gltf
      // mostly isn't. Materials are kept — PBR materials are the point of glTF.
      const gltf = await new Promise((resolve, reject) => {
        new GLTFLoader().parse(arrayBuffer, '', resolve, reject);
      });
      return gltf.scene;
    },
  },

  gltf: {
    label: 'glTF',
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
      const external = [];
      for (const list of [json.buffers, json.images]) {
        for (const item of list || []) {
          if (item && typeof item.uri === 'string' && !/^data:/i.test(item.uri)) external.push(item.uri);
        }
      }
      if (external.length) {
        const shown = external.slice(0, 2).join(', ') + (external.length > 2 ? ', …' : '');
        throw viewerError(`This .gltf references separate files (${shown}) that the viewer can't fetch. Re-export it as a .glb, or use Download.`);
      }
      const { GLTFLoader } = await import('three/addons/loaders/GLTFLoader.js');
      const gltf = await new Promise((resolve, reject) => {
        // A string (not an ArrayBuffer) puts GLTFLoader on its JSON path.
        new GLTFLoader().parse(text(), '', resolve, reject);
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
// with MODEL_MIME in lib/filebrowser.js, which decides what gets routed here.
export function supportedFormats() {
  return Object.keys(FORMATS);
}

// Parse `arrayBuffer` — a file called `name`, whose extension selects the
// loader — into a centred, ready-to-render Object3D.
//
// Returns { object, info }, where `info` is the viewer's own account of what it
// got: { format, meshCount, vertexCount, size: {x,y,z}, radius, note? }. That is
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

  const text = textSource(arrayBuffer);
  let object;
  try {
    object = await format.load(arrayBuffer, text);
  } catch (err) {
    if (err && err.userFacing) throw err;
    const detail = (err && err.message) ? ` (${err.message})` : '';
    throw viewerError(`This ${format.label} file could not be parsed${detail}.`);
  }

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
  return { object, info };
}

// Parse + render `arrayBuffer` (a file called `name`) into `container`.
//
// Async — it was synchronous when STL was the only format — because the loaders
// are import()ed on demand and GLTFLoader.parse() is callback-based.
//
// Returns a handle carrying `info` from parseModel() plus a dispose() that stops
// rendering and frees the GPU context. The caller MUST call dispose() when
// closing the overlay, or repeated opens leak WebGL contexts (browsers cap these
// at ~16, after which new viewers silently fail).
//
// Throws if the format is unsupported, the bytes don't parse, or WebGL is
// unavailable; err.message is written to be shown to the user as-is.
export async function mount(container, arrayBuffer, name) {
  const { object, info } = await parseModel(arrayBuffer, name);
  const radius = info.radius;

  const width = container.clientWidth || 1;
  const height = container.clientHeight || 1;

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x0b0b12);
  scene.add(object);

  // Frame the bounding sphere with a little margin, viewed from an isometric-ish
  // angle so depth reads immediately on first paint. No per-format
  // reorientation: STL/OBJ/PLY carry no up-axis convention at all, 3MF is Z-up
  // and glTF is Y-up, so guessing would make some files look deliberately wrong
  // instead of consistently as-authored. One drag fixes it.
  const camera = new THREE.PerspectiveCamera(50, width / height, radius / 100, radius * 100);
  const fitDist = (radius / Math.sin((camera.fov * Math.PI) / 180 / 2)) * 1.2;
  const dir = new THREE.Vector3(1, 0.7, 1).normalize();
  camera.position.copy(dir.multiplyScalar(fitDist));
  camera.lookAt(0, 0, 0);

  // Hemisphere fill keeps shadowed faces legible; a key light parented to the
  // camera means the model stays lit from "your" side as you orbit. A glTF scene
  // may bring its own punctual lights — these are additive, and every other
  // format has none, so without them those would render black.
  scene.add(new THREE.HemisphereLight(0xffffff, 0x444455, 1.1));
  const key = new THREE.DirectionalLight(0xffffff, 1.4);
  key.position.set(0.5, 1, 0.8);
  camera.add(key);
  scene.add(camera);

  const renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.setSize(width, height);
  // glTF authors PBR materials against sRGB output; three's default
  // LinearSRGBColorSpace would wash every .glb out. Harmless for the untextured
  // grey formats, whose one flat colour shifts imperceptibly.
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  container.appendChild(renderer.domElement);

  const controls = new OrbitControls(camera, renderer.domElement);
  controls.target.set(0, 0, 0);
  // No damping → no idle requestAnimationFrame loop. Each touch/drag fires a
  // 'change' event, so we render on demand and the phone's GPU sleeps when the
  // model is still. OrbitControls' touch defaults give us 1-finger rotate and
  // 2-finger pinch-zoom + pan for free.
  controls.enableDamping = false;
  controls.update();

  let raf = 0;
  const render = () => {
    raf = 0;
    renderer.render(scene, camera);
  };
  // Coalesce bursts of 'change' events (a touchmove can fire several) into one
  // paint per frame.
  const scheduleRender = () => { if (!raf) raf = requestAnimationFrame(render); };
  controls.addEventListener('change', scheduleRender);

  const resize = () => {
    const w = container.clientWidth || 1;
    const h = container.clientHeight || 1;
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    renderer.setSize(w, h);
    scheduleRender();
  };
  const ro = new ResizeObserver(resize);
  ro.observe(container);

  render(); // first paint

  return {
    info,
    dispose() {
      if (raf) cancelAnimationFrame(raf);
      ro.disconnect();
      controls.removeEventListener('change', scheduleRender);
      controls.dispose();
      // One mesh for STL, but a whole tree with per-node materials — and, for
      // glTF/3MF, GPU textures — for the rest, so walk it instead of disposing a
      // single geometry/material pair as the STL-only version did. The textures
      // are the ones that actually hurt: a few 2K maps is tens of MB of VRAM.
      object.traverse((child) => {
        if (child.geometry) child.geometry.dispose();
        const materials = Array.isArray(child.material)
          ? child.material
          : (child.material ? [child.material] : []);
        for (const material of materials) {
          for (const value of Object.values(material)) {
            if (value && value.isTexture) value.dispose();
          }
          material.dispose();
        }
      });
      renderer.dispose();
      // Explicitly drop the GL context — dispose() alone doesn't, and mobile
      // browsers reclaim contexts lazily.
      const ext = renderer.getContext().getExtension('WEBGL_lose_context');
      if (ext) ext.loseContext();
      if (renderer.domElement.parentNode === container) {
        container.removeChild(renderer.domElement);
      }
    },
  };
}
