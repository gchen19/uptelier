// STEP, IGES, BREP and FreeCAD models: OpenCascade (wasm, in cad-worker.js)
// turns the exact surfaces into triangles, the shared 3D stage shows them.
import * as THREE from 'three';
import { Stage3D, loadStageCss } from './stage3d.js';

const MAX = 80 * 1024 * 1024;

export async function mount(body, ctx) {
  await loadStageCss(ctx);
  const bytes = await ctx.bytes();
  if (!bytes.byteLength) throw new Error('This file is empty.');
  if (bytes.byteLength > MAX) throw new Error('This model is over 80 MB, more than a browser can work through. Ask for a GLB or STL export, or use Download.');

  const { parts, tree, notes } = await convert(body, ctx, bytes);
  if (!parts.size) throw new Error(notes.length ? `Nothing to show: ${notes.join(', ')}.` : 'This file has no visible solids or surfaces.');

  const root = new THREE.Group();
  const list = [], shapes = new Map();
  const total = new Map(), nth = new Map();
  const walk = (node, path, f) => {
    f(node, path);
    const p = node.name ? [...path, node.name] : path;
    // Two sub-assemblies of the same product are still two groups.
    const same = new Map();
    for (const c of node.children) {
      if (c.name && c.parts.length + c.children.length > 1 && !c.said) { const n = (same.get(c.name) || 0) + 1; same.set(c.name, n); if (n > 1) c.name = `${c.name} (${n})`; c.said = true; }
      walk(c, p, f);
    }
  };
  const each = (f) => walk(tree, [], (node, path) => {
    // A product with one solid is that part; with several, a group of them.
    const own = node.parts.map((i) => parts.get(i)).filter(Boolean);
    const single = own.length === 1 && !node.children.length;
    const under = single || !node.name ? path : [...path, node.name];
    for (const p of own) f(p, (single && node.name) || p.name || node.name || ctx.name.replace(/\.[^.]*$/, ''), under);
  });
  each((p, name) => total.set(name, (total.get(name) || 0) + 1));
  each((p, name, path) => {
    if (total.get(name) > 1) { const n = (nth.get(name) || 0) + 1; nth.set(name, n); name = `${name} (${n})`; }
    const src = p.as === undefined ? p : parts.get(p.as); // another placement of a shape already sent
    let g = shapes.get(src);
    if (!g) {
      shapes.set(src, (g = new THREE.BufferGeometry()));
      g.setAttribute('position', new THREE.BufferAttribute(src.positions, 3));
      g.setIndex(new THREE.BufferAttribute(src.index, 1));
      if (src.normals) g.setAttribute('normal', new THREE.BufferAttribute(src.normals, 3)); else g.computeVertexNormals();
      if (src.colors) g.setAttribute('color', new THREE.BufferAttribute(src.colors, 3));
    }
    const m = new THREE.MeshStandardMaterial({ metalness: 0.1, roughness: 0.6, side: THREE.DoubleSide, vertexColors: !!src.colors, transparent: p.opacity < 1, opacity: p.opacity });
    // OCCT hands out linear colours, which is what three works in.
    if (!src.colors) { if (p.color) m.color.setRGB(...p.color); else m.color.set(0x9aa4b2); }
    const mesh = new THREE.Mesh(g, m);
    if (p.matrix) { mesh.matrixAutoUpdate = false; mesh.matrix.fromArray(p.matrix); }
    root.add(mesh);
    list.push({ name, path: [...path], meshes: [mesh], edges: { segments: src.edges, curves: src.curves }, closed: src.closed, extremes: src.extremes, color: p.color ? new THREE.Color().setRGB(...p.color) : null });
  });
  const stage = new Stage3D(body, { button: ctx.button, unit: 'mm', up: 'z', toast: ctx.toast, rounded: true });
  try {
    stage.setContent(root, list);
    stage.restore(ctx.state);
  } catch (e) { stage.dispose(); throw e; }
  ctx.status(notes.join(' · '));
  return {
    stage,
    dispose: () => stage.dispose(),
    state: () => stage.state(),
    snapshot: () => stage.snapshot(),
    context: () => stage.context(),
  };
}

function convert(body, ctx, bytes) {
  const busy = document.createElement('div');
  busy.className = 's3-busy';
  const spin = document.createElement('span');
  spin.className = 'loading-spinner';
  const text = document.createElement('span');
  busy.append(spin, text);
  body.append(busy);
  let what = 'Starting the CAD kernel';
  const t0 = performance.now();
  // A big assembly takes a minute on a phone: show that it is still going.
  const tell = () => { const s = Math.round((performance.now() - t0) / 1000); text.textContent = `${what}…${s > 2 ? ` ${s} s` : ''}`; };
  tell();
  const timer = setInterval(tell, 1000);
  const worker = new Worker(new URL('cad-worker.js', import.meta.url));
  const parts = new Map();
  return new Promise((resolve, reject) => {
    ctx.signal.addEventListener('abort', () => reject(new DOMException('closed', 'AbortError')), { once: true });
    if (ctx.signal.aborted) { reject(new DOMException('closed', 'AbortError')); return; }
    worker.onerror = (e) => { e.preventDefault(); reject(new Error(`The CAD kernel could not start${e.message ? ` (${e.message})` : ''}.`)); };
    worker.onmessage = (e) => {
      const d = e.data;
      if (d.progress) { what = d.progress; tell(); } else if (d.part) parts.set(d.part.id, d.part); else if (d.error) reject(new Error(d.error)); else if (d.done) resolve({ parts, tree: d.tree, notes: d.notes });
    };
    // A copy: the host keeps the file's bytes.
    const copy = bytes.slice(0);
    worker.postMessage({ bytes: copy, ext: ctx.ext }, [copy]);
  }).finally(() => { clearInterval(timer); worker.terminate(); busy.remove(); });
}
