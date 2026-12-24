// The 3D stage: one camera, one set of tools (fit, standard views, section cut,
// measuring, sizes, part list, edges, x-ray, wireframe) for everything with a
// third dimension. The mesh viewer (vendor/modelviewer.js), the CAD viewer
// (cad.js) and the toolpath viewer (gcode.js) hand it their geometry.
//
//   const stage = new Stage3D(body, { button?, up, unit, tools? });
//   stage.setContent(root, parts);   // THREE.Object3D, [{ name, path, meshes, … }]
//   stage.state() / restore(s) / snapshot() / context() / dispose()
//
// It renders on demand only: a phone's GPU sleeps while nothing moves.
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { FatLines } from './lines3d.js';
import { formatLength, nearestOnSegment, trim, TO_MM } from './mesh-tools.js';

const FOV = 40;
const SELECT = 0x3b8cff;
const AXIS_COLORS = { x: '#e5484d', y: '#2f9e44', z: '#3b82f6' };
const TAN = Math.tan((FOV * Math.PI) / 360);
const V = (x, y, z) => new THREE.Vector3(x, y, z);

// Named views as directions from the model to the eye, for z-up files (front
// looks along +Y, as CAD programs do) and y-up ones (glTF: front looks along -Z).
// Straight down needs a hair of tilt, or the orbit has no idea which way is up.
const VIEWS = {
  z: { iso: [1, -1, 0.8], front: [0, -1, 0], back: [0, 1, 0], right: [1, 0, 0], left: [-1, 0, 0], top: [0, -1e-5, 1], bottom: [0, -1e-5, -1] },
  y: { iso: [1, 0.8, 1], front: [0, 0, 1], back: [0, 0, -1], right: [1, 0, 0], left: [-1, 0, 0], top: [0, 1, 1e-5], bottom: [0, -1, 1e-5] },
};
// Cube faces: outward normal and which way the text reads, for a z-up world.
const FACES = [
  ['front', [0, -1, 0], [1, 0, 0]], ['back', [0, 1, 0], [-1, 0, 0]], ['right', [1, 0, 0], [0, 1, 0]],
  ['left', [-1, 0, 0], [0, -1, 0]], ['top', [0, 0, 1], [1, 0, 0]], ['bottom', [0, 0, -1], [1, 0, 0]],
];
const zToY = ([x, y, z]) => [x, z, -y];

const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  if (tag === 'button') e.type = 'button';
  return e;
};

let cssReady = null;
function ownCss() {
  return cssReady || (cssReady = new Promise((resolve) => {
    const l = document.createElement('link');
    l.rel = 'stylesheet';
    l.href = new URL('stage3d.css', import.meta.url).href;
    l.onload = l.onerror = resolve;
    document.head.appendChild(l);
  }));
}
export function loadStageCss(ctx) { return ctx && ctx.css ? ctx.css('stage3d.css') : ownCss(); }

export class Stage3D {
  // button: the host's toolbar factory; without one the stage has its own bar.
  // unit: 'mm', 'm', … or '' when the file does not say.
  // rounded: the triangles stand for smooth surfaces, so what is added up from
  // them (volume, area) is close, not exact.
  constructor(body, { button = null, up = 'z', unit = 'mm', tools = ['fit', 'view', 'section', 'measure', 'size', 'parts', 'edges', 'xray', 'wire'], toast = () => {}, rounded = false } = {}) {
    this.body = body;
    this.up = up;
    this.unit = unit;
    this.inch = false;
    this.toast = toast;
    this.rounded = rounded;
    this.tools = new Set(tools);
    this.parts = [];
    this.origin = V(0, 0, 0);
    this.look = { edges: true, xray: false, wire: false };
    this.section = { on: false, axis: 'x', at: 0, flip: false };
    this.sized = false;
    this.measure = { on: false, picks: [] };
    this.selected = null;
    this.panelName = null;
    this.fitted = true;
    this.viewName = 'iso';
    this.ortho = false;
    this.ac = new AbortController();

    this.root = el('div', 's3');
    if (!button) {
      const bar = el('div', 'fb-tools');
      bar.setAttribute('role', 'toolbar');
      bar.setAttribute('aria-label', 'View options');
      this.root.append(bar);
      button = ({ label, title, pressed, onClick }) => {
        const b = el('button', 'fb-tool', label);
        if (title) { b.title = title; b.setAttribute('aria-label', title); }
        if (pressed !== undefined) b.setAttribute('aria-pressed', String(!!pressed));
        b.addEventListener('click', () => onClick(b));
        bar.append(b);
        return b;
      };
    }
    this.main = el('div', 's3-main');
    this.view = el('div', 's3-view');
    this.panel = el('div', 's3-panel');
    this.panel.hidden = true;
    this.main.append(this.view, this.panel);
    this.root.append(this.main);
    body.append(this.root);

    this._gl();
    this._cube();
    this.chip = el('div', 's3-chip');
    this.chip.hidden = true;
    this.view.append(this.chip);
    this._toolbar(button);
    this._events();
  }

  // ---- renderer, cameras -------------------------------------------------
  _gl() {
    let r;
    try { r = this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, stencil: true }); } catch (_) {
      this.root.remove();
      throw new Error('This browser could not start WebGL, which the 3D view needs. Close other tabs with 3D views and try again, or use Download.');
    }
    this.sharp = Math.min(window.devicePixelRatio || 1, 2);
    r.setPixelRatio(this.sharp);
    r.outputColorSpace = THREE.SRGBColorSpace;
    r.localClippingEnabled = true;
    r.setClearColor(0x000000, 0); // the page's own background shows through
    r.domElement.tabIndex = 0;
    r.domElement.setAttribute('role', 'img');
    r.domElement.setAttribute('aria-label', '3D view');
    this.over = el('canvas', 's3-over'); // sizes and measurements, drawn in 2D
    this.view.append(r.domElement, this.over);
    this.scene = new THREE.Scene();
    this.world = new THREE.Group();
    this.scene.add(this.world);
    this.scene.add(new THREE.HemisphereLight(0xffffff, 0x555566, 1.25));
    this.persp = new THREE.PerspectiveCamera(FOV, 1, 0.1, 100);
    this.orthoCam = new THREE.OrthographicCamera(-1, 1, 1, -1, -100, 100);
    // A light on each camera: the side you look at is always the lit one.
    for (const c of [this.persp, this.orthoCam]) {
      const key = new THREE.DirectionalLight(0xffffff, 1.5);
      key.position.set(0.5, 0.9, 1);
      c.add(key, key.target);
      key.target.position.set(0, 0, -1);
      this.scene.add(c);
    }
    this._lights();
    this.radius = 1;
    this.plane = new THREE.Plane(V(-1, 0, 0), 0);
    this.caps = null;
    this._controls();
    this.ro = new ResizeObserver(() => this._resize());
    this.ro.observe(this.view);
    // Turning the phone moves an open part list beside the picture, or under it.
    this.sideRo = new ResizeObserver(() => this._side());
    this.sideRo.observe(this.root);
    this._resize();
  }
  _lights() { for (const c of [this.persp, this.orthoCam]) c.children[0].visible = c === this.camera; }
  get camera() { return this.ortho ? this.orthoCam : this.persp; }
  _controls() {
    const target = this.controls ? this.controls.target.clone() : V(0, 0, 0);
    if (this.controls) this.controls.dispose();
    const upv = this.up === 'z' ? V(0, 0, 1) : V(0, 1, 0);
    this.persp.up.copy(upv);
    this.orthoCam.up.copy(upv);
    const c = this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    c.enableDamping = false;
    c.zoomToCursor = true; // pinch into what is under the fingers
    c.rotateSpeed = 0.9;
    c.target.copy(target);
    c.addEventListener('start', () => { this._stopMove(); this.held = true; clearTimeout(this.rest); });
    c.addEventListener('end', () => { this.held = false; if (this.coarse) this._rest(); });
    c.addEventListener('change', () => { if (!this._auto) { this.fitted = false; this.viewName = null; } this.moved = true; this.render(); });
  }
  _resize() {
    const w = Math.max(1, this.view.clientWidth), h = Math.max(1, this.view.clientHeight);
    if (w === this.w && h === this.h) return;
    this.w = w; this.h = h;
    this.renderer.setSize(w, h, false);
    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    this.over.width = Math.round(w * dpr);
    this.over.height = Math.round(h * dpr);
    this.odpr = dpr;
    this.persp.aspect = w / h;
    this._frustum();
    if (this.fitted && this.box) this.fit(false); else this.render();
    // Resizing clears the canvas; without this it blinks until the next frame.
    if (this.box) this.paint();
  }
  _frustum() {
    // The orthographic half-height is the radius; zoom does the rest.
    const a = this.w / this.h, r = this.radius;
    Object.assign(this.orthoCam, { left: -r * a, right: r * a, top: r, bottom: -r });
  }
  // Clip planes hug the model, for the best depth precision at any zoom.
  _near() {
    const d = this.camera.position.distanceTo(this.center || V(0, 0, 0));
    const r = this.radius * 1.3;
    if (this.ortho) { this.orthoCam.near = d - r * 2; this.orthoCam.far = d + r * 2; } else {
      this.persp.near = Math.max(d - r, this.radius * 2e-3);
      this.persp.far = Math.max(d + r, this.persp.near * 10);
    }
    this.camera.updateProjectionMatrix();
  }
  render() {
    if (this.raf || this.dead) return;
    this.raf = requestAnimationFrame(() => {
      this.raf = 0;
      const moved = this.moved;
      this.moved = false;
      this.paint();
      if (moved && this.sharp > 1) this._pace();
    });
  }
  // When the frame after a drawn one comes late, drawing is what took so long.
  // Then a big model is drawn coarser while it moves, and sharp once it rests.
  _pace() {
    if (this.late >= 2) {
      if (!this.coarse) { this.coarse = true; this.renderer.setPixelRatio(1); this.paint(); }
      if (!this.held) this._rest();
      return;
    }
    const t = performance.now();
    requestAnimationFrame(() => { this.late = performance.now() - t > 70 ? (this.late || 0) + 1 : 0; });
  }
  _rest() { clearTimeout(this.rest); this.rest = setTimeout(() => { this._sharpen(); this.render(); }, 250); }
  _sharpen() {
    clearTimeout(this.rest);
    if (!this.coarse || this.dead) return;
    this.coarse = false;
    this.renderer.setPixelRatio(this.sharp);
  }
  paint() {
    if (this.dead) return;
    this._near();
    this.renderer.render(this.scene, this.camera);
    this._drawCube();
    this._drawOver();
    if (this.onpaint) this.onpaint();
  }

  // ---- content -----------------------------------------------------------
  // parts: [{ name, path: [names above it], meshes: [Mesh], color?: css, edges?: { segments, curves }, closed? }]
  setContent(root, parts = []) {
    this.content = root;
    this.world.add(root);
    root.updateMatrixWorld(true);
    this.parts = parts;
    // The one product everything hangs from says nothing in a list of parts.
    const top = () => parts[0].path && parts[0].path[0];
    if (parts.length > 1) while (top() && parts.every((p) => p.path && p.path[0] === top())) { const t = parts.map((p) => p.path.slice(1)); parts.forEach((p, i) => { p.path = t[i]; }); }
    const seen = new Map();
    parts.forEach((p, i) => {
      p.index = i;
      p.visible = true;
      const k = [...(p.path || []), p.name].join('/');
      const n = seen.get(k) || 0;
      seen.set(k, n + 1);
      p.key = n ? `${k}#${n + 1}` : k; // stable across a rewrite of the file
      for (const m of p.meshes) m.userData.part = p;
    });
    // Exact boxes: the box of a turned part's box would be far too big.
    let verts = 0;
    root.traverse((o) => { const a = o.geometry && o.geometry.getAttribute('position'); if (a) verts += a.count; });
    this.exact = verts < 3e6;
    const box = new THREE.Box3().setFromObject(root, this.exact);
    for (const p of parts) this._extremes(p, box);
    this.origin = box.isEmpty() ? V(0, 0, 0) : box.getCenter(V());
    // Around the origin: a part a kilometre away would jitter in 32-bit floats.
    this.world.position.copy(this.origin).negate();
    this.world.updateMatrixWorld(true);
    this.fullBox = box.translate(this.origin.clone().negate());
    this._bounds();
    for (const p of parts) if (p.edges) this._addEdges(p);
    this._materials();
    this.section.at = 0;
    if (this.partsButton) this.partsButton.hidden = parts.length < 2;
    this.setView('iso', false);
  }
  _bounds() {
    const b = new THREE.Box3();
    const vis = this.parts.filter((p) => p.visible);
    if (!vis.length || vis.length === this.parts.length) b.copy(this.fullBox);
    else for (const p of vis) { for (const m of p.meshes) b.union(this._meshBox(m)); this._extremes(p, b); }
    this.box = b;
    this._sample(vis);
    this.center = this.fullBox.getCenter(V());
    this.radius = Math.max(this.fullBox.getSize(V()).length() / 2, 1e-9);
    this._frustum();
  }
  // The kernel knows where a round edge ends; its triangles stop a little short.
  _extremes(p, box) { const e = p.extremes; if (e) for (let i = 0; i < e.length; i += 3) box.expandByPoint(V1.set(e[i], e[i + 1], e[i + 2]).applyMatrix4(p.meshes[0].matrixWorld)); }
  _meshBox(m) { // without the edges and helpers that hang off the mesh
    const box = new THREE.Box3(), a = m.geometry.getAttribute('position');
    if (!this.exact) { m.geometry.computeBoundingBox(); return box.copy(m.geometry.boundingBox).applyMatrix4(m.matrixWorld); }
    for (let i = 0; i < a.count; i++) box.expandByPoint(V1.fromBufferAttribute(a, i).applyMatrix4(m.matrixWorld));
    return box;
  }
  // A few thousand points of what is visible, to frame the shape itself: the
  // corners of its box can be mostly air.
  _sample(vis) {
    let n = 0;
    for (const p of vis) for (const m of p.meshes) n += m.geometry.getAttribute('position').count;
    const step = Math.max(1, Math.ceil(n / 20000)), out = [];
    for (const p of vis) for (const m of p.meshes) {
      const a = m.geometry.getAttribute('position');
      for (let i = 0; i < a.count; i += step) { V1.fromBufferAttribute(a, i).applyMatrix4(m.matrixWorld); out.push(V1.x, V1.y, V1.z); }
    }
    const { min, max } = this.box;
    if (!out.length) for (let i = 0; i < 8; i++) out.push(i & 1 ? max.x : min.x, i & 2 ? max.y : min.y, i & 4 ? max.z : min.z);
    this.cloud = out;
  }
  // Content without meshes (toolpaths): its extents and a few of its points.
  setBox(min, max, points = []) {
    this.origin = V((min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2);
    this.world.position.copy(this.origin).negate();
    this.fullBox = new THREE.Box3(V(...min).sub(this.origin), V(...max).sub(this.origin));
    this._bounds();
    if (points.length) this.cloud = points.map((v, i) => v - this.origin.getComponent(i % 3));
    this.setView('iso', false);
  }
  // Edges that arrive after the first paint (computed in a worker).
  setEdges(part, edges) {
    part.edges = edges; part.closed = edges.closed;
    this._massOf = null; // whether it is closed decides if it has a volume
    this._addEdges(part); this._materials(); this.render();
    if (this.panelName === 'size') this.open('size');
  }
  _addEdges(p) {
    const seg = p.edges.segments;
    if (!seg.length) return;
    p.lines = new FatLines(seg, { colors: [0x14161a], width: 1.15, opacity: 0.85, transparent: true });
    p.lines.renderOrder = 500;
    p.meshes[0].add(p.lines);
  }

  // How the faces are drawn, from the look and the section.
  _materials() {
    if (!this.content) return;
    const { xray, wire, edges } = this.look;
    const planes = this.section.on ? [this.plane] : null;
    const light = this._isLight();
    const seen = new Set();
    this.content.traverse((o) => {
      if (o.isFatLines || o.userData.helper) return;
      const list = Array.isArray(o.material) ? o.material : o.material ? [o.material] : [];
      for (const m of list) {
        if (seen.has(m)) continue;
        seen.add(m);
        const was = m.userData.s3 || (m.userData.s3 = { transparent: m.transparent, opacity: m.opacity, depthWrite: m.depthWrite, side: m.side });
        // Bare metal is black without something to reflect.
        if (m.isMeshStandardMaterial && m.metalness > 0.4 && !m.envMap) m.envMap = this._sky();
        const see = xray && o.isMesh;
        m.transparent = see || was.transparent;
        m.opacity = see ? Math.min(was.opacity, 0.16) : was.opacity;
        m.depthWrite = see ? false : was.depthWrite;
        m.side = planes && !see ? THREE.DoubleSide : was.side;
        m.wireframe = !!(wire && o.isMesh);
        m.clippingPlanes = planes;
        // Push the faces back a little so the edges on them stay whole.
        m.polygonOffset = true; m.polygonOffsetFactor = 1; m.polygonOffsetUnits = 1;
        m.needsUpdate = true;
      }
    });
    for (const p of this.parts) {
      if (!p.lines) continue;
      p.lines.visible = edges;
      p.lines.material.clippingPlanes = planes;
      // On a see-through part the edges carry the drawing: ink, not shadow.
      p.lines.material.uniforms.palette.value[0].set(xray || wire ? (light ? 0x1c2a3a : 0xe8eef6) : 0x14161a);
    }
    if (this.glow) this.glow.traverse((o) => { if (o.material) o.material.clippingPlanes = planes; });
    this._caps();
  }
  _sky() {
    if (this.sky) return this.sky.texture;
    const room = new THREE.Scene();
    const wall = (color, y) => { const m = new THREE.Mesh(new THREE.SphereGeometry(10, 16, 8, 0, Math.PI * 2, y ? 0 : Math.PI / 2, Math.PI / 2), new THREE.MeshBasicMaterial({ color, side: THREE.BackSide })); room.add(m); return m; };
    const made = [wall(0xdfe6ee, true), wall(0x6b6f78, false)];
    const lamp = new THREE.Mesh(new THREE.SphereGeometry(3, 12, 8), new THREE.MeshBasicMaterial({ color: 0xffffff }));
    lamp.material.color.multiplyScalar(6);
    lamp.position.set(4, 7, 4);
    room.add(lamp); made.push(lamp);
    const gen = new THREE.PMREMGenerator(this.renderer);
    this.sky = gen.fromScene(room, 0.03);
    gen.dispose();
    made.forEach((m) => { m.geometry.dispose(); m.material.dispose(); });
    return this.sky.texture;
  }
  _isLight() {
    const m = getComputedStyle(this.root).backgroundColor.match(/[\d.]+/g);
    return m ? (Number(m[0]) * 0.3 + Number(m[1]) * 0.59 + Number(m[2]) * 0.11) > 128 : false;
  }

  // ---- section -----------------------------------------------------------
  // Where the cut meets a closed solid is found with the stencil buffer: back
  // faces count up, front faces down, and what is left over is inside.
  _caps() {
    if (this.caps) { this.caps.disposeAll(); this.caps = null; }
    if (!this.section.on || this.look.xray || this.look.wire) return;
    const solid = this.parts.filter((p) => p.visible && p.closed);
    if (!solid.length) return;
    // A cap per part keeps the parts' colours; past a few dozen, one for all.
    const groups = solid.length <= 40 ? solid.map((p) => [p]) : [solid];
    const made = [];
    const holder = new THREE.Group();
    const size = this.radius * 2.4;
    const plane = new THREE.PlaneGeometry(size, size);
    groups.forEach((g, i) => {
      for (const p of g) for (const m of p.meshes) for (const back of [true, false]) {
        const op = back ? THREE.IncrementWrapStencilOp : THREE.DecrementWrapStencilOp;
        const mat = new THREE.MeshBasicMaterial({
          depthWrite: false, depthTest: false, colorWrite: false, side: back ? THREE.BackSide : THREE.FrontSide, clippingPlanes: [this.plane],
          stencilWrite: true, stencilFunc: THREE.AlwaysStencilFunc, stencilFail: op, stencilZFail: op, stencilZPass: op,
        });
        const s = new THREE.Mesh(m.geometry, mat);
        s.raycast = () => {};
        s.userData.helper = true;
        s.renderOrder = 10 + i + (back ? 0.1 : 0.2);
        m.add(s);
        made.push({ dispose() { m.remove(s); mat.dispose(); } });
      }
      const c = new THREE.Color(g.length === 1 ? this._partColor(g[0]) : 0x9aa4b2);
      const mat = new THREE.ShaderMaterial({
        side: THREE.DoubleSide,
        uniforms: { color: { value: c }, step: { value: 7 * this.renderer.getPixelRatio() }, dir: { value: i % 2 ? -1 : 1 } },
        vertexShader: 'void main() { gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
        // Hatched like a drawing's section, so the cut face never reads as a
        // face of the part.
        fragmentShader: `uniform vec3 color; uniform float step; uniform float dir;
          void main() {
            float d = mod(gl_FragCoord.x * dir + gl_FragCoord.y, step);
            float w = step * 0.14;
            float line = 1.0 - smoothstep(w, w + 1.0, min(d, step - d));
            gl_FragColor = vec4(mix(color * 0.9 + 0.03, color * 0.25, line * 0.75), 1.0);
            #include <colorspace_fragment>
          }`,
        stencilWrite: true, stencilRef: 0, stencilFunc: THREE.NotEqualStencilFunc,
        stencilFail: THREE.ReplaceStencilOp, stencilZFail: THREE.ReplaceStencilOp, stencilZPass: THREE.ReplaceStencilOp,
      });
      const cap = new THREE.Mesh(plane, mat);
      cap.raycast = () => {};
      cap.userData.cap = true;
      cap.renderOrder = 10 + i + 0.3;
      cap.onAfterRender = (r) => r.clearStencil();
      holder.add(cap);
      made.push({ dispose() { mat.dispose(); } });
    });
    this.scene.add(holder);
    this.caps = { holder, disposeAll: () => { made.forEach((m) => m.dispose()); plane.dispose(); this.scene.remove(holder); } };
    this._placeCaps();
  }
  _partColor(p) {
    const m = [].concat(p.meshes[0].material)[0];
    return p.color || (m && m.color) || 0x9aa4b2;
  }
  _placeCaps() {
    const s = this.section;
    const n = V(0, 0, 0);
    n[s.axis] = s.flip ? 1 : -1;
    this.plane.set(n, s.flip ? -s.at : s.at);
    if (!this.caps) return;
    for (const c of this.caps.holder.children) {
      c.position.copy(this.center);
      c.position[s.axis] = s.at;
      c.lookAt(c.position.clone().add(n));
    }
  }
  setSection(change) {
    const was = this.section.on;
    Object.assign(this.section, change);
    const lo = this.fullBox.min[this.section.axis], hi = this.fullBox.max[this.section.axis];
    if (change.axis && change.at === undefined) this.section.at = (lo + hi) / 2;
    this.section.at = Math.min(hi, Math.max(lo, this.section.at));
    this._placeCaps();
    if (was !== this.section.on) this._materials();
    this._press();
    this.render();
  }

  // ---- camera moves ------------------------------------------------------
  _dir() { return this.camera.position.clone().sub(this.controls.target).normalize(); }
  // Where to stand so the model just fills the view, seen from dir.
  _frame(dir) {
    const c = this.box.getCenter(V());
    const f = dir.clone().negate();
    const right = f.clone().cross(this.camera.up).normalize();
    const top = right.clone().cross(f).normalize();
    const a = this.w / this.h, p = V();
    const { min, max } = this.box;
    const pts = this.sized ? [0, 1, 2, 3, 4, 5, 6, 7].flatMap((i) => [i & 1 ? max.x : min.x, i & 2 ? max.y : min.y, i & 4 ? max.z : min.z]) : this.cloud;
    const each = (g) => { for (let i = 0; i < pts.length; i += 3) { p.set(pts[i], pts[i + 1], pts[i + 2]).sub(c); g(p.dot(right), p.dot(top), p.dot(dir)); } };
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
    each((x, y) => { x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); });
    const mx = (x0 + x1) / 2, my = (y0 + y1) / 2;
    c.addScaledVector(right, mx).addScaledVector(top, my);
    // Room for the dimension lines while they are shown.
    const m = this.sized ? 0.68 : 0.86;
    const tx = TAN * a * m, ty = TAN * m;
    let dist = 0, half = 0;
    each((x, y, z) => {
      dist = Math.max(dist, Math.abs(x) / tx + z, Math.abs(y) / ty + z);
      half = Math.max(half, Math.abs(x) / a / m, Math.abs(y) / m);
    });
    dist = Math.max(dist, this.radius * 0.02);
    return { target: c, dist, zoom: this.radius / Math.max(half, this.radius * 1e-3) };
  }
  fit(animate = true) {
    if (!this.box) return;
    const dir = this._dir();
    this._go(dir.lengthSq() ? dir : V(...VIEWS[this.up].iso).normalize(), this._frame(dir), animate);
    this.fitted = true;
  }
  setView(name, animate = true) {
    const dir = V(...VIEWS[this.up][name]).normalize();
    this._go(dir, this._frame(dir), animate);
    this.fitted = true;
    this.viewName = name;
  }
  // Orbit there on the sphere (so the horizon never rolls), in a fifth of a second.
  _go(dir, { target, dist, zoom }, animate) {
    this._stopMove();
    const q = new THREE.Quaternion().setFromUnitVectors(this.camera.up, V(0, 1, 0));
    const qi = q.clone().invert();
    const s1 = new THREE.Spherical().setFromVector3(dir.clone().applyQuaternion(q));
    const d0 = this.camera.position.clone().sub(this.controls.target);
    // An orthographic camera stands well back: only its zoom changes the picture.
    const r1 = this.ortho ? this.radius * 4 : dist;
    const put = (t0, r, phi, theta, z) => {
      this.controls.target.copy(t0);
      this.camera.position.setFromSphericalCoords(r, Math.max(1e-5, Math.min(Math.PI - 1e-5, phi)), theta).applyQuaternion(qi).add(t0);
      if (this.ortho) this.orthoCam.zoom = z;
      this.camera.updateProjectionMatrix();
      this._auto = true;
      this.controls.update();
      this._auto = false;
      this.render();
    };
    const calm = window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (!animate || calm || !d0.lengthSq()) { put(target, r1, s1.phi, s1.theta, zoom); return; }
    const s0 = new THREE.Spherical().setFromVector3(d0.applyQuaternion(q));
    const t0 = this.controls.target.clone(), z0 = this.orthoCam.zoom;
    let dTheta = s1.theta - s0.theta;
    dTheta = Math.atan2(Math.sin(dTheta), Math.cos(dTheta));
    const start = performance.now();
    const step = (now) => {
      const k = Math.min(1, (now - start) / 220), e = 1 - (1 - k) ** 3;
      put(t0.clone().lerp(target, e), s0.radius + (r1 - s0.radius) * e, s0.phi + (s1.phi - s0.phi) * e, s0.theta + dTheta * e, z0 * (zoom / z0) ** e);
      this.move = k < 1 ? requestAnimationFrame(step) : 0;
    };
    this.move = requestAnimationFrame(step);
  }
  _stopMove() { if (this.move) cancelAnimationFrame(this.move); this.move = 0; }
  setOrtho(on) {
    if (on === this.ortho) return;
    this._stopMove();
    const dir = this._dir(), target = this.controls.target.clone();
    const dist = this.camera.position.distanceTo(target);
    const zoom = this.orthoCam.zoom;
    this.ortho = on;
    // Same size on screen at the point the camera turns around.
    const to = on ? { dist: 0, zoom: this.radius / (dist * TAN) } : { dist: this.radius / zoom / TAN, zoom: 1 };
    this._lights();
    const fitted = this.fitted, name = this.viewName;
    this._controls();
    this.controls.target.copy(target);
    this._go(dir, { target, ...to }, false);
    this.fitted = fitted; this.viewName = name;
  }
  setUp(up) {
    this.up = up;
    this._controls();
    this._drawFaces();
    this.setView('iso', false);
  }
  // Turn around, and close in on, a point of the model (double tap).
  focus(p) {
    const f = this._frame(this._dir());
    const d = this.camera.position.distanceTo(this.controls.target);
    this._go(this._dir(), { target: p.clone(), dist: Math.max(d * 0.45, f.dist * 0.02), zoom: this.orthoCam.zoom * 2.2 }, true);
    this.fitted = false;
  }

  // ---- view cube ---------------------------------------------------------
  _cube() {
    const c = this.cube = el('div', 's3-cube');
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '-42 -42 84 84');
    svg.setAttribute('aria-hidden', 'true');
    this.axes = ['x', 'y', 'z'].map((k) => {
      const l = document.createElementNS(ns, 'line'), t = document.createElementNS(ns, 'text');
      l.setAttribute('stroke', AXIS_COLORS[k]); l.setAttribute('stroke-width', '2.5'); l.setAttribute('stroke-linecap', 'round');
      t.setAttribute('fill', AXIS_COLORS[k]); t.textContent = k.toUpperCase();
      svg.append(l, t);
      return { k, l, t };
    });
    c.append(svg);
    this.faces = FACES.map(([name, n, r]) => {
      const b = el('button', 's3-face', name.toUpperCase());
      b.title = `View from the ${name}`;
      b.setAttribute('aria-label', b.title);
      // Pressing the face you already look at shows the other side.
      b.addEventListener('click', () => this.setView(this.viewName === name ? { front: 'back', back: 'front', left: 'right', right: 'left', top: 'bottom', bottom: 'top' }[name] : name));
      c.append(b);
      return { b, n, r };
    });
    this._drawFaces();
    this.view.append(c);
  }
  _drawFaces() {
    for (const f of this.faces) {
      const [n, r] = this.up === 'z' ? [f.n, f.r] : [zToY(f.n), zToY(f.r)];
      f.wn = V(...n); f.wr = V(...r); f.wu = V(...n).cross(f.wr);
    }
  }
  _drawCube() {
    // World to eye, then y down for CSS.
    const m = new THREE.Matrix3().setFromMatrix4(this.camera.matrixWorldInverse);
    const h = 23;
    const css = (v) => { const p = v.clone().applyMatrix3(m); return [p.x, -p.y, p.z]; };
    for (const f of this.faces) {
      const x = css(f.wr), y = css(f.wu.clone().negate()), z = css(f.wn);
      const on = z[2] > 0.02;
      f.b.style.visibility = on ? 'visible' : 'hidden';
      if (on) f.b.style.transform = `matrix3d(${[...x, 0, ...y, 0, ...z, 0, ...z.map((v) => v * h), 1].map((v) => +v.toFixed(5)).join(',')})`;
      if (on) f.b.style.fontSize = z[2] < 0.35 ? '0' : ''; // edge-on text is only noise
    }
    // From the front-left-bottom corner, along the cube's edges; a y-up file's
    // Z points out of the front, so it only sticks out a little.
    const o = V(-1, -1, this.up === 'z' ? -1 : 1).multiplyScalar(h + 2);
    for (const a of this.axes) {
      const out = this.up === 'y' && a.k === 'z' ? h + 16 : h + 12;
      const tip = o.clone(); tip[a.k] = out;
      const p = css(o), q = css(tip), lab = o.clone(); lab[a.k] = out + 8;
      const t = css(lab);
      a.l.setAttribute('x1', p[0]); a.l.setAttribute('y1', p[1]); a.l.setAttribute('x2', q[0]); a.l.setAttribute('y2', q[1]);
      a.t.setAttribute('x', t[0]); a.t.setAttribute('y', t[1]);
    }
  }

  // ---- toolbar and panels ------------------------------------------------
  _toolbar(button) {
    const has = (t) => this.tools.has(t);
    const b = this.buttons = {};
    if (has('fit')) button({ label: 'Fit', title: 'Fit the model to the screen', onClick: () => this.fit() });
    if (has('view')) b.view = button({ label: 'View', title: 'Standard views and projection', pressed: false, onClick: () => this.toggle('view') });
    if (has('section')) b.section = button({ label: 'Section', title: 'Cut the model with a plane', pressed: false, onClick: () => {
      if (this.panelName === 'section') { this.setSection({ on: false }); this.open(null); } else { this.setSection({ on: true }); this.open('section'); }
    } });
    if (has('measure')) b.measure = button({ label: 'Measure', title: 'Measure between two points', pressed: false, onClick: () => this.toggle('measure') });
    if (has('size')) b.size = button({ label: 'Size', title: 'Overall dimensions', pressed: false, onClick: () => this.toggle('size') });
    if (has('parts')) { b.parts = this.partsButton = button({ label: 'Parts', title: 'Parts: hide, show, isolate', pressed: false, onClick: () => this.toggle('parts') }); b.parts.hidden = true; }
    if (has('edges')) b.edges = button({ label: 'Edges', title: 'Draw the edges', pressed: true, onClick: () => this.setLook({ edges: !this.look.edges }) });
    if (has('xray')) b.xray = button({ label: 'X-ray', title: 'See through the faces', pressed: false, onClick: () => this.setLook({ xray: !this.look.xray, wire: false }) });
    if (has('wire')) b.wire = button({ label: 'Wireframe', title: 'Show the triangles', pressed: false, onClick: () => this.setLook({ wire: !this.look.wire, xray: false }) });
  }
  _press() {
    const on = { view: this.panelName === 'view', section: this.section.on, measure: this.measure.on, size: this.sized, parts: this.panelName === 'parts', ...this.look };
    for (const [k, b] of Object.entries(this.buttons)) b.setAttribute('aria-pressed', String(!!on[k]));
  }
  setLook(change) { Object.assign(this.look, change); this._materials(); this._press(); this.render(); }
  toggle(name) { this.open(this.panelName === name ? null : name); }
  _side() { this.main.classList.toggle('s3-side', this.panelName === 'parts' && this.root.clientWidth > 640); }
  open(name) {
    this.panelName = name;
    this.measure.on = name === 'measure';
    if (!this.measure.on) this.measure.picks = [];
    const was = this.sized;
    this.sized = name === 'size';
    this.view.classList.toggle('s3-picking', this.measure.on);
    this.panel.className = 's3-panel' + (name === 'parts' ? ' s3-parts' : '');
    this.panel.replaceChildren();
    this.panel.hidden = !name;
    this._side();
    if (name) this[`_panel_${name}`]();
    if (name === 'measure' || name === 'parts') this._select(null);
    this._press();
    if (this.fitted && this.box && was !== this.sized) { const v = this.viewName; this.fit(); this.viewName = v; }
    this.render();
  }
  _btn(label, title, onClick, pressed) {
    const b = el('button', 'fb-tool', label);
    b.title = title;
    b.setAttribute('aria-label', title);
    if (pressed !== undefined) b.setAttribute('aria-pressed', String(!!pressed));
    b.addEventListener('click', () => onClick(b));
    return b;
  }
  _seg(items, current, onPick) {
    const s = el('span', 's3-seg');
    s.setAttribute('role', 'group');
    for (const [id, label, title] of items) {
      s.append(this._btn(label, title || label, (b) => {
        for (const o of s.children) o.setAttribute('aria-pressed', String(o === b));
        onPick(id);
      }, id === current));
    }
    return s;
  }
  _panel_view() {
    const row = el('div', 's3-row');
    for (const n of ['iso', 'front', 'back', 'left', 'right', 'top', 'bottom']) row.append(this._btn(n[0].toUpperCase() + n.slice(1), n === 'iso' ? 'Isometric view' : `View from the ${n}`, () => this.setView(n)));
    const two = el('div', 's3-row');
    two.append(
      this._seg([['p', 'Perspective'], ['o', 'Orthographic']], this.ortho ? 'o' : 'p', (v) => this.setOrtho(v === 'o')),
      this._seg([['z', 'Z up', 'The Z axis points up'], ['y', 'Y up', 'The Y axis points up']], this.up, (v) => this.setUp(v)),
    );
    this.panel.append(row, two);
  }
  _panel_section() {
    const s = this.section;
    const row = el('div', 's3-row');
    const val = el('span', 's3-num s3-value');
    const slider = el('input');
    const line = el('span', 's3-line');
    line.append(slider, val);
    slider.type = 'range'; slider.min = 0; slider.max = 1000; slider.step = 1;
    slider.setAttribute('aria-label', 'Section position');
    const span = () => [this.fullBox.min[s.axis], this.fullBox.max[s.axis]];
    const show = () => {
      const [lo, hi] = span();
      slider.value = String(Math.round(((s.at - lo) / ((hi - lo) || 1)) * 1000));
      const at = s.at + this.origin[s.axis];
      val.textContent = `${s.axis.toUpperCase()} ${this.len(at)}`;
      slider.setAttribute('aria-valuetext', val.textContent);
    };
    slider.addEventListener('input', () => { const [lo, hi] = span(); this.setSection({ at: lo + (hi - lo) * (Number(slider.value) / 1000) }); show(); });
    row.append(
      this._seg([['x', 'X', 'Cut across X'], ['y', 'Y', 'Cut across Y'], ['z', 'Z', 'Cut across Z']], s.axis, (a) => { this.setSection({ axis: a }); show(); }),
      this._btn('Flip', 'Show the other side of the cut', () => this.setSection({ flip: !s.flip })),
      this._btn('Look at it', 'Turn to face the cut', () => this.setView({ x: s.flip ? 'left' : 'right', y: this.up === 'z' ? (s.flip ? 'front' : 'back') : (s.flip ? 'bottom' : 'top'), z: this.up === 'z' ? (s.flip ? 'bottom' : 'top') : (s.flip ? 'back' : 'front') }[s.axis])),
      line,
    );
    this.panel.append(row);
    show();
  }
  // Coordinates and differences: 1e-7 is float noise, not a measurement.
  round(v) { return Math.abs(v) < this.radius * 2e-6 ? 0 : v; }
  xyz(p) { return `(${['x', 'y', 'z'].map((k) => trim(this.round(p[k]))).join(', ')})`; }
  len(v) { return formatLength(this.round(v), this.unit, { inch: this.inch }); }
  _unitButton(redraw) {
    return this._btn(this.inch ? 'inch' : 'mm', 'Switch between millimetres and inches', () => { this.inch = !this.inch; redraw(); this.render(); });
  }
  _panel_size() {
    const draw = () => {
      this.panel.replaceChildren();
      const s = this.box.getSize(V());
      const row = el('div', 's3-row');
      const facts = el('div', 's3-facts s3-num s3-grow');
      const add = (k, v) => { const f = el('span'); f.append(el('span', 's3-dim', k + ' '), el('b', '', v)); facts.append(f); };
      add('X', this.len(s.x)); add('Y', this.len(s.y)); add('Z', this.len(s.z));
      const { volume, area, triangles, closed } = this._mass();
      const mm = TO_MM[this.unit] || 1, about = this.rounded ? '≈ ' : '';
      const u = this.unit ? (this.inch ? ['in³', 25.4 ** 3, 'in²', 25.4 ** 2] : volume * mm ** 3 > 1000 ? ['cm³', 1000, 'cm²', 100] : ['mm³', 1, 'mm²', 1]) : ['', 1, '', 1];
      if (closed && volume > 0) add('Volume', `${about}${trim((volume * mm ** 3) / u[1])} ${u[0]}`);
      if (area > 0) add('Surface', `${about}${trim((area * mm ** 2) / u[3])} ${u[2]}`);
      if (triangles) add('Triangles', triangles.toLocaleString('en'));
      if (!this.unit) facts.append(el('span', 's3-dim', 'The file does not say its unit'));
      row.append(facts);
      if (this.unit) row.append(this._unitButton(draw));
      this.panel.append(row);
    };
    draw();
  }
  // Volume and surface of the visible triangles. A volume needs closed solids.
  _mass() {
    if (this._massOf && this._massOf.key === this.parts.map((p) => +p.visible).join('')) return this._massOf;
    let volume = 0, area = 0, triangles = 0, closed = this.parts.length > 0;
    const a = V(), b = V(), c = V();
    for (const p of this.parts) {
      if (!p.visible) continue;
      if (!p.closed) closed = false;
      for (const m of p.meshes) {
        const pos = m.geometry.getAttribute('position'), ix = m.geometry.index;
        if (!m.isMesh || !pos) continue;
        const n = (ix ? ix.count : pos.count) / 3 | 0;
        triangles += n;
        if (triangles > 3e6) continue;
        for (let t = 0; t < n; t++) {
          const g = (v, i) => v.fromBufferAttribute(pos, ix ? ix.getX(i) : i).applyMatrix4(m.matrixWorld);
          g(a, t * 3); g(b, t * 3 + 1); g(c, t * 3 + 2);
          volume += a.dot(V1.crossVectors(b, c)) / 6;
          area += V1.crossVectors(b.sub(a), c.sub(a)).length() / 2;
        }
      }
    }
    this._massOf = { key: this.parts.map((p) => +p.visible).join(''), volume: Math.abs(volume), area, triangles, closed };
    return this._massOf;
  }

  // ---- parts -------------------------------------------------------------
  _panel_parts() {
    const head = el('div', 's3-parts-head');
    const title = el('b', 's3-spacer', `${this.parts.length} ${this.parts.length === 1 ? 'part' : 'parts'}`);
    head.append(title, this._btn('Show all', 'Show every part', () => { this.show(() => true); }));
    const list = el('div', 's3-list');
    this.panel.append(head, list);
    let shown = [];
    const MAX = 1500; // rows a phone can lay out without a pause
    for (const p of this.parts.slice(0, MAX)) {
      const path = p.path || [];
      path.forEach((name, d) => {
        if (shown[d] === name) return;
        shown = [...shown.slice(0, d), name];
        const kids = this.parts.filter((q) => path.slice(0, d + 1).every((n, i) => (q.path || [])[i] === n));
        list.append(this._row(name || 'Assembly', d, null, kids));
      });
      shown = shown.slice(0, path.length);
      list.append(this._row(p.name, path.length, p, [p]));
    }
    if (this.parts.length > MAX) list.append(el('div', 's3-row s3-dim', `and ${this.parts.length - MAX} more`));
    this.list = list;
    this._rows();
  }
  _row(name, depth, part, kids) {
    const r = el('div', 's3-part');
    r.kids = kids; r.part = part;
    const b = el('button', 's3-name');
    b.style.paddingLeft = `${12 + Math.min(depth, 6) * 16}px`;
    if (part) { const s = el('span', 's3-swatch'); s.style.background = '#' + new THREE.Color(this._partColor(part)).getHexString(); b.append(s); }
    b.append(el(part ? 'span' : 'b', '', name));
    b.addEventListener('click', () => this._select(this.selected && this.selected.kids === kids ? null : { kids, name }));
    const only = el('button', 's3-mini', 'Only');
    only.title = `Show only ${name}`; only.setAttribute('aria-label', only.title);
    only.addEventListener('click', () => { const s = new Set(kids); this.show((p) => s.has(p)); this.fit(); });
    const eye = el('button', 's3-mini');
    eye.addEventListener('click', () => { const s = new Set(kids), on = !kids.some((k) => k.visible); this.show((p) => (s.has(p) ? on : p.visible)); });
    r.eye = eye;
    r.append(b, only, eye);
    return r;
  }
  _rows() {
    if (this.panelName !== 'parts') return;
    for (const r of this.list.children) {
      if (!r.kids) continue;
      const on = r.kids.some((k) => k.visible);
      r.classList.toggle('off', !on);
      r.classList.toggle('on', !!(this.selected && r.kids.every((k) => this.selected.kids.includes(k))));
      r.eye.textContent = on ? 'Hide' : 'Show';
      r.eye.setAttribute('aria-label', `${on ? 'Hide' : 'Show'} ${r.querySelector('.s3-name').textContent}`);
    }
  }
  show(want) {
    for (const p of this.parts) {
      p.visible = !!want(p);
      for (const m of p.meshes) m.visible = p.visible;
    }
    const n = this.parts.filter((p) => !p.visible).length;
    if (this.partsButton) this.partsButton.lastChild.textContent = n ? `Parts (${n} hidden)` : 'Parts';
    this._bounds();
    this._caps();
    this._select(null);
    this._rows();
    if (this.sized) this.open('size');
    this.render();
  }
  _select(sel) {
    if (this.glow) { this.glow.children.slice().forEach((m) => m.material.dispose()); this.scene.remove(this.glow); this.glow = null; }
    this.selected = sel;
    this.chip.hidden = true;
    if (sel) {
      this.glow = new THREE.Group();
      for (const p of sel.kids) for (const m of p.meshes) {
        if (!m.isMesh || !p.visible) continue;
        const g = new THREE.Mesh(m.geometry, new THREE.MeshBasicMaterial({ color: SELECT, transparent: true, opacity: 0.78, depthWrite: false, side: THREE.DoubleSide, clippingPlanes: this.section.on ? [this.plane] : null }));
        g.matrixAutoUpdate = false;
        g.matrix.copy(m.matrixWorld);
        g.raycast = () => {};
        g.renderOrder = 400;
        this.glow.add(g);
      }
      this.scene.add(this.glow);
      if (this.panelName !== 'parts') {
        const hide = el('button', 's3-mini', 'Hide'), only = el('button', 's3-mini', 'Only'), x = el('button', 's3-mini', '×');
        x.setAttribute('aria-label', 'Deselect');
        hide.addEventListener('click', () => { const s = new Set(sel.kids); this.show((p) => p.visible && !s.has(p)); });
        only.addEventListener('click', () => { const s = new Set(sel.kids); this.show((p) => s.has(p)); this.fit(); });
        x.addEventListener('click', () => this._select(null));
        this.chip.replaceChildren(el('span', '', sel.name), hide, only, x);
        this.chip.hidden = false;
      }
    }
    this._rows();
    this.render();
  }

  // ---- picking and measuring ---------------------------------------------
  _events() {
    const c = this.renderer.domElement, o = { signal: this.ac.signal };
    let down = null, fingers = 0, last = 0;
    c.addEventListener('pointerdown', (e) => {
      fingers++;
      down = fingers === 1 && e.button === 0 ? { x: e.clientX, y: e.clientY, t: performance.now() } : null;
    }, o);
    const up = (e) => {
      fingers = Math.max(0, fingers - 1);
      const d = down;
      down = null;
      if (e.type !== 'pointerup' || !d || Math.hypot(e.clientX - d.x, e.clientY - d.y) > 8 || performance.now() - d.t > 500) return;
      const r = c.getBoundingClientRect();
      const x = e.clientX - r.left, y = e.clientY - r.top, now = performance.now();
      if (now - last < 320 && !this.measure.on) {
        last = 0;
        const hit = this.pick(x, y);
        if (hit) { this._select(null); this.focus(hit.hit); } else this.fit();
        return;
      }
      last = now;
      this._tap(x, y, e.pointerType);
    };
    c.addEventListener('pointerup', up, o);
    c.addEventListener('pointercancel', up, o);
    c.addEventListener('keydown', (e) => {
      const turn = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (turn) this._turn(turn[0] * (Math.PI / 12), turn[1] * (Math.PI / 12));
      else if (e.key === 'f' || e.key === '0') this.fit(); else if (e.key === '+' || e.key === '=' || e.key === '-') this._zoom(e.key === '-' ? 1.25 : 0.8);
      else return;
      e.preventDefault();
    }, o);
    // Phones take the graphics away from a page in the background. three rebuilds
    // its own things, but nobody moves here to make it draw them.
    c.addEventListener('webglcontextrestored', () => {
      if (this.sky) { const t = this.sky.texture; this.scene.traverse((k) => { for (const m of [].concat(k.material || [])) if (m.envMap === t) m.envMap = null; }); this.sky = null; }
      this._materials();
      this.render();
    }, o);
    this.themes = new MutationObserver(() => { this._materials(); this.render(); });
    this.themes.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  }
  // Orbit by two angles, as the arrow keys do.
  _turn(around, over) {
    const q = new THREE.Quaternion().setFromUnitVectors(this.camera.up, V(0, 1, 0)), t = this.controls.target;
    const s = new THREE.Spherical().setFromVector3(this._dir().applyQuaternion(q));
    s.theta += around; s.phi = Math.max(1e-3, Math.min(Math.PI - 1e-3, s.phi + over));
    this._go(V().setFromSpherical(s).applyQuaternion(q.invert()), { target: t.clone(), dist: this.camera.position.distanceTo(t), zoom: this.orthoCam.zoom }, false);
    this.fitted = false; this.viewName = null;
  }
  _zoom(k) {
    const t = this.controls.target;
    this._go(this._dir(), { target: t.clone(), dist: this.camera.position.distanceTo(t) * k, zoom: this.orthoCam.zoom / k }, false);
    this.fitted = false;
  }
  _tap(x, y, type) {
    if (this.measure.on) {
      const p = this.pick(x, y, type === 'mouse' ? 9 : 16);
      if (!p) return;
      const m = this.measure;
      if (m.picks.length >= 2) m.picks = [];
      m.picks.push(p);
      this._measureText();
      this.render();
      return;
    }
    if (this.parts.length < 2) return;
    const hit = this.pick(x, y);
    this._select(hit && hit.part && !(this.selected && this.selected.kids[0] === hit.part && this.selected.kids.length === 1) ? { kids: [hit.part], name: hit.part.name } : null);
  }
  _ray(x, y) {
    const rc = this.raycaster || (this.raycaster = new THREE.Raycaster());
    this.camera.updateMatrixWorld();
    rc.setFromCamera(new THREE.Vector2((x / this.w) * 2 - 1, 1 - (y / this.h) * 2), this.camera);
    const meshes = [];
    for (const p of this.parts) if (p.visible) for (const m of p.meshes) if (m.isMesh) meshes.push(m);
    rc.params.Points.threshold = this.radius * 0.01;
    for (const h of rc.intersectObjects(meshes, false)) {
      if (this.section.on && this.plane.distanceToPoint(h.point) < 0) continue;
      // The first face left is one seen from inside: the ray came in through the
      // cut, and the cut face is what was tapped.
      const p = h.object.userData.part;
      if (this.section.on && this.caps && p && p.closed && h.face && V1.copy(h.face.normal).transformDirection(h.object.matrixWorld).dot(rc.ray.direction) > 0) {
        const at = rc.ray.intersectPlane(this.plane, V());
        if (at) return { ...h, point: at, cut: this.plane.normal.clone() };
      }
      return h;
    }
    return null;
  }
  // World units per CSS pixel at a point.
  _px(p) {
    if (this.ortho) return (2 * this.radius) / this.orthoCam.zoom / this.h;
    const z = p.clone().sub(this.camera.position).dot(this.camera.getWorldDirection(V1));
    return (2 * Math.max(z, 0) * TAN) / this.h;
  }
  // What is under a tap: { point, hit, normal, part, snap, curve? }. Near an
  // edge the point snaps to it: a round edge gives its centre, a corner itself.
  pick(x, y, snapPx = 0) {
    let h = this._ray(x, y);
    for (let i = 0; !h && i < 8 && snapPx; i++) h = this._ray(x + Math.cos(i * Math.PI / 4) * snapPx * 0.8, y + Math.sin(i * Math.PI / 4) * snapPx * 0.8);
    if (!h) return null;
    const part = h.object.userData.part || null;
    const normal = h.cut || (h.face ? h.face.normal.clone().transformDirection(h.object.matrixWorld) : null);
    const out = { point: h.point.clone(), hit: h.point.clone(), normal, part, snap: 'face' };
    if (!snapPx) return out;
    let best = null;
    const tol = this._px(h.point) * snapPx;
    for (const p of this.parts) {
      if (!p.visible || !p.edges || !p.edges.segments.length) continue;
      const o = p.meshes[0];
      const inv = o.matrixWorld.clone().invert();
      const scale = o.matrixWorld.getMaxScaleOnAxis();
      const lp = h.point.clone().applyMatrix4(inv), q = [lp.x, lp.y, lp.z], t = tol / scale;
      const s = p.edges.segments;
      for (let ci = 0; ci < p.edges.curves.length; ci++) {
        const c = p.edges.curves[ci];
        for (let i = c.start; i < c.start + c.count; i++) {
          const k = i * 6;
          if (Math.min(s[k], s[k + 3]) > q[0] + t || Math.max(s[k], s[k + 3]) < q[0] - t || Math.min(s[k + 1], s[k + 4]) > q[1] + t
            || Math.max(s[k + 1], s[k + 4]) < q[1] - t || Math.min(s[k + 2], s[k + 5]) > q[2] + t || Math.max(s[k + 2], s[k + 5]) < q[2] - t) continue;
          const n = nearestOnSegment(q, [s[k], s[k + 1], s[k + 2]], [s[k + 3], s[k + 4], s[k + 5]]);
          const d = Math.hypot(n[0] - q[0], n[1] - q[1], n[2] - q[2]) * scale;
          if (d <= tol && (!best || d < best.d)) {
            const w = V(...n).applyMatrix4(o.matrixWorld);
            if (this.section.on && this.plane.distanceToPoint(w) < -tol * 0.01) continue;
            best = { d, at: w, part: p, curve: c, o, scale };
          }
        }
      }
    }
    if (!best) return out;
    const { o, curve: c, scale, part: p } = best;
    const s = p.edges.segments;
    const pt = (i, e) => V(s[i * 6 + e], s[i * 6 + e + 1], s[i * 6 + e + 2]).applyMatrix4(o.matrixWorld);
    const ends = [pt(c.start, 0), pt(c.start + c.count - 1, 3)];
    out.path = [pt(c.start, 0)];
    for (let i = c.start; i < c.start + c.count; i++) out.path.push(pt(i, 3));
    out.curve = { kind: c.kind, length: c.length * scale, radius: c.radius * scale, sweep: c.sweep };
    out.part = p;
    out.normal = null;
    const round = c.kind === 'circle' || c.kind === 'arc';
    const corner = c.kind === 'circle' ? null : ends.map((e) => ({ e, d: e.distanceTo(h.point) })).sort((a, b) => a.d - b.d)[0];
    if (corner && corner.d < tol * (round ? 0.5 : 1)) { out.point = corner.e; out.snap = 'corner'; out.curve = null; out.path = null; } else if (round) { out.point = V(...c.center).applyMatrix4(o.matrixWorld); out.snap = 'centre'; } else { out.point = best.at; out.snap = 'edge'; }
    return out;
  }
  _panel_measure() { this._measureText(); }
  _measureText() {
    const { picks } = this.measure;
    this.panel.replaceChildren();
    const row = el('div', 's3-row');
    const facts = el('div', 's3-facts s3-num s3-grow');
    const add = (k, v, big) => { const f = el('span'); f.append(el('span', 's3-dim', k ? k + ' ' : ''), el('b', big ? 's3-big' : '', v)); facts.append(f); };
    const r = this._result();
    if (!picks.length) facts.append(el('span', 's3-dim', 'Tap two points. Near an edge, the point snaps to it; a round edge gives its diameter and centre.'));
    else if (r.distance !== undefined) {
      add('', this.len(r.distance), true);
      if (r.gap !== undefined && Math.abs(r.gap - r.distance) > r.distance * 1e-3) add('Between faces', this.len(r.gap));
      add('ΔX', this.len(r.d.x)); add('ΔY', this.len(r.d.y)); add('ΔZ', this.len(r.d.z));
    }
    picks.forEach((p, i) => { const t = this._pickText(p); if (t && (picks.length === 1 || p.curve)) add(picks.length > 1 ? ['A', 'B'][i] : '', t); });
    if (picks.length === 1) facts.append(el('span', 's3-dim', 'Tap the second point'));
    row.append(facts);
    if (this.unit) row.append(this._unitButton(() => this._measureText()));
    if (picks.length) row.append(this._btn('Clear', 'Clear the measurement', () => { this.measure.picks = []; this._measureText(); this.render(); }));
    this.panel.append(row);
  }
  _pickText(p) {
    const at = p.point.clone().add(this.origin);
    const xyz = this.xyz(at);
    if (p.snap === 'centre') return p.curve.kind === 'circle' || p.curve.sweep > Math.PI * 0.95 ? `Ø ${this.len(p.curve.radius * 2)}, centre ${xyz}` : `R ${this.len(p.curve.radius)}, centre ${xyz}`;
    if (p.snap === 'edge') return `${p.curve.kind === 'line' ? 'Edge' : 'Curve'} ${this.len(p.curve.length)}`;
    return `${p.snap === 'corner' ? 'Corner' : 'Point'} ${xyz}`;
  }
  _result() {
    const [a, b] = this.measure.picks;
    if (!b) return {};
    const d = b.point.clone().sub(a.point);
    const r = { d, distance: d.length() };
    if (a.normal && b.normal && Math.abs(a.normal.dot(b.normal)) > 0.9998) r.gap = Math.abs(d.dot(a.normal));
    return r;
  }

  // ---- 2D overlay --------------------------------------------------------
  project(v) {
    const p = v.clone().project(this.camera);
    return { x: ((p.x + 1) / 2) * this.w, y: ((1 - p.y) / 2) * this.h, ok: p.z < 1 && p.z > -1.5 };
  }
  _drawOver() {
    const g = this.over.getContext('2d');
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.clearRect(0, 0, this.over.width, this.over.height);
    if (!this.sized && !this.measure.picks.length) return;
    const st = getComputedStyle(this.root);
    const ink = { text: st.getPropertyValue('--text').trim() || '#fff', surface: st.getPropertyValue('--surface').trim() || '#222', accent: st.getPropertyValue('--accent-hub').trim() || '#ff8a4c' };
    g.setTransform(this.odpr, 0, 0, this.odpr, 0, 0);
    g.font = '600 13px system-ui, -apple-system, sans-serif';
    g.textAlign = 'center'; g.textBaseline = 'middle'; g.lineJoin = g.lineCap = 'round';
    if (this.sized) this._drawSize(g, ink);
    if (this.measure.picks.length) this._drawMeasure(g, ink);
  }
  _label(g, ink, text, x, y) {
    const w = g.measureText(text).width + 14, h = 22;
    x = Math.min(this.w - w / 2 - 4, Math.max(w / 2 + 4, x));
    y = Math.min(this.h - h / 2 - 4, Math.max(h / 2 + 4, y));
    g.globalAlpha = 0.94; g.fillStyle = ink.surface;
    g.beginPath(); g.roundRect(x - w / 2, y - h / 2, w, h, 6); g.fill();
    g.globalAlpha = 1; g.strokeStyle = ink.accent; g.lineWidth = 1; g.stroke();
    g.fillStyle = ink.text;
    g.fillText(text, x, y + 0.5);
  }
  _drawSize(g, ink) {
    const { min, max } = this.box;
    const size = this.box.getSize(V());
    const mid = this.project(this.box.getCenter(V()));
    const at = (x, y, z) => this.project(V(x ? max.x : min.x, y ? max.y : min.y, z ? max.z : min.z));
    const line = (a, b) => { g.beginPath(); g.moveTo(a.x, a.y); g.lineTo(b.x, b.y); g.stroke(); };
    g.strokeStyle = ink.text; g.globalAlpha = 0.35; g.lineWidth = 1; g.setLineDash([4, 4]);
    for (let i = 0; i < 8; i++) for (const b of [1, 2, 4]) if (!(i & b)) line(at(i & 1, i & 2, i & 4), at((i | b) & 1, (i | b) & 2, (i | b) & 4));
    g.setLineDash([]); g.globalAlpha = 1;
    // Of the four box edges along an axis, dimension the one furthest from the
    // middle (lower ones first): that is where a drawing would put it.
    const labels = [];
    for (const [k, b] of [['x', 1], ['y', 2], ['z', 4]]) {
      let best = null;
      for (let i = 0; i < 8; i++) {
        if (i & b) continue;
        const p = at(i & 1, i & 2, i & 4), q = at((i | b) & 1, (i | b) & 2, (i | b) & 4);
        const l = Math.hypot(q.x - p.x, q.y - p.y);
        const nx = l ? -(q.y - p.y) / l : 0, ny = l ? (q.x - p.x) / l : 1;
        const off = (((p.x + q.x) / 2 - mid.x) * nx + ((p.y + q.y) / 2 - mid.y) * ny);
        const score = Math.abs(off) + ((p.y + q.y) / 2 - mid.y) * 0.25;
        if (!best || score > best.score) best = { p, q, l, nx: nx * Math.sign(off || 1), ny: ny * Math.sign(off || 1), score };
      }
      if (best.l < 14 || !best.p.ok) continue; // seen end-on
      const { p, q, nx, ny, l } = best, o = 16;
      const a = { x: p.x + nx * o, y: p.y + ny * o }, c = { x: q.x + nx * o, y: q.y + ny * o };
      const ux = (q.x - p.x) / l, uy = (q.y - p.y) / l;
      g.strokeStyle = g.fillStyle = ink.accent; g.lineWidth = 1.5;
      line(a, c);
      g.lineWidth = 1;
      line({ x: p.x + nx * 3, y: p.y + ny * 3 }, { x: p.x + nx * (o + 5), y: p.y + ny * (o + 5) });
      line({ x: q.x + nx * 3, y: q.y + ny * 3 }, { x: q.x + nx * (o + 5), y: q.y + ny * (o + 5) });
      for (const [e, s] of [[a, 1], [c, -1]]) {
        g.beginPath(); g.moveTo(e.x, e.y);
        g.lineTo(e.x + s * ux * 8 + nx * 3, e.y + s * uy * 8 + ny * 3);
        g.lineTo(e.x + s * ux * 8 - nx * 3, e.y + s * uy * 8 - ny * 3);
        g.fill();
      }
      labels.push([`${k.toUpperCase()} ${this.len(size[k])}`, (a.x + c.x) / 2 + nx * 6, (a.y + c.y) / 2 + ny * 6]);
    }
    for (const l of labels) this._label(g, ink, ...l);
  }
  _drawMeasure(g, ink) {
    const { picks } = this.measure;
    const s = picks.map((p) => this.project(p.point));
    for (const p of picks) {
      if (!p.path) continue;
      g.strokeStyle = ink.accent; g.lineWidth = 3;
      g.beginPath();
      let pen = false; // lifted where the section has cut the edge away
      for (const v of p.path) {
        if (this.section.on && this.plane.distanceToPoint(v) < -this.radius * 1e-6) { pen = false; continue; }
        const q = this.project(v);
        if (pen) g.lineTo(q.x, q.y); else g.moveTo(q.x, q.y);
        pen = true;
      }
      g.stroke();
    }
    if (s.length === 2) {
      g.lineWidth = 4; g.strokeStyle = ink.surface; g.beginPath(); g.moveTo(s[0].x, s[0].y); g.lineTo(s[1].x, s[1].y); g.stroke();
      g.lineWidth = 2; g.strokeStyle = ink.accent; g.stroke();
    }
    s.forEach((q) => {
      g.beginPath(); g.arc(q.x, q.y, 5, 0, 7); g.fillStyle = ink.accent; g.fill();
      g.lineWidth = 2; g.strokeStyle = ink.surface; g.stroke();
    });
    if (s.length === 2) this._label(g, ink, this.len(this._result().distance), (s[0].x + s[1].x) / 2, (s[0].y + s[1].y) / 2 - 18);
    else if (picks[0].snap === 'centre') this._label(g, ink, this._pickText(picks[0]).split(',')[0], s[0].x, s[0].y - 22);
  }

  // ---- what the host asks for ----------------------------------------------
  state() {
    const o = this.origin, p = this.camera.position, t = this.controls.target;
    const file = (v) => [v.x + o.x, v.y + o.y, v.z + o.z];
    return {
      up: this.up, ortho: this.ortho, inch: this.inch, look: { ...this.look }, panel: this.panelName,
      camera: { fitted: this.fitted, name: this.viewName, dir: this._dir().toArray(), pos: file(p), target: file(t), height: this.ortho ? (2 * this.radius) / this.orthoCam.zoom : null },
      section: { ...this.section, at: this.section.at + o[this.section.axis] },
      hidden: this.parts.filter((q) => !q.visible).map((q) => q.key),
    };
  }
  restore(s) {
    if (!s) return;
    const o = this.origin;
    if (s.up && s.up !== this.up) this.setUp(s.up);
    this.inch = !!s.inch;
    Object.assign(this.look, s.look);
    if (s.hidden && s.hidden.length) { const h = new Set(s.hidden); if (this.parts.some((p) => !h.has(p.key))) this.show((p) => !h.has(p.key)); }
    if (s.ortho) this.setOrtho(true);
    if (s.section && s.section.on) { this.section.axis = s.section.axis; this.setSection({ on: true, flip: s.section.flip, at: s.section.at - o[s.section.axis] }); }
    if (s.panel && this[`_panel_${s.panel}`]) this.open(s.panel);
    const c = s.camera;
    if (c) {
      const dir = V(...c.dir);
      if (c.fitted) { this._go(dir, this._frame(dir), false); this.fitted = true; this.viewName = c.name; } else {
        const t = V(...c.target).sub(o);
        this._go(dir, { target: t, dist: V(...c.pos).sub(o).distanceTo(t), zoom: c.height ? (2 * this.radius) / c.height : 1 }, false);
        this.fitted = false;
        // Nothing of the new version is in this view any more: show all of it.
        this._near();
        this.camera.updateMatrixWorld();
        const sees = new THREE.Frustum().setFromProjectionMatrix(new THREE.Matrix4().multiplyMatrices(this.camera.projectionMatrix, this.camera.matrixWorldInverse));
        if (!sees.intersectsBox(this.box)) this.fit(false);
      }
    }
    this._materials();
    this._press();
    this.render();
  }
  // The GL picture is read back in the task that drew it, so it is never blank
  // (the drawing buffer is not preserved between frames).
  snapshot() {
    this._sharpen();
    this.paint();
    const c = document.createElement('canvas');
    const k = this.renderer.domElement;
    c.width = k.width; c.height = k.height;
    const g = c.getContext('2d');
    g.fillStyle = getComputedStyle(this.root).backgroundColor || '#111';
    g.fillRect(0, 0, c.width, c.height);
    g.drawImage(k, 0, 0);
    g.drawImage(this.over, 0, 0, c.width, c.height);
    return new Promise((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error('No picture'))), 'image/png'));
  }
  context() {
    const s = this.box.getSize(V());
    const out = [`3D view, ${this._viewWords()}${this.ortho ? ', orthographic' : ''}`, `size ${trim(s.x)} × ${trim(s.y)} × ${trim(s.z)}${this.unit ? ' ' + this.unit : ''}`];
    if (this.section.on) out.push(`cut at ${this.section.axis.toUpperCase()}=${trim(this.section.at + this.origin[this.section.axis])}`);
    const names = (l) => { const n = [...new Set(l.map((p) => p.name))]; return n.slice(0, 6).join(', ') + (n.length > 6 ? ` and ${n.length - 6} more` : ''); };
    const vis = this.parts.filter((p) => p.visible), hid = this.parts.filter((p) => !p.visible);
    if (hid.length) out.push(vis.length <= hid.length ? `showing only ${names(vis)}` : `hidden: ${names(hid)}`);
    if (this.selected) out.push(`selected: ${this.selected.name}`);
    const r = this._result();
    this.measure.picks.forEach((p, i) => out.push(`${['A', 'B'][i]}: ${this._pickText(p)}${this.parts.length > 1 && p.part ? ` on ${p.part.name}` : ''}`));
    if (r.distance !== undefined) out.push(`A to B ${this.len(r.distance)}`);
    return out.join('; ');
  }
  _viewWords() {
    if (this.viewName) return this.viewName === 'iso' ? 'isometric' : `from the ${this.viewName}`;
    const d = this._dir();
    const words = Object.entries(VIEWS[this.up]).filter(([n]) => n !== 'iso').map(([n, v]) => [n, V(...v).normalize().dot(d)]).filter(([, k]) => k > 0.35).sort((a, b) => b[1] - a[1]).map(([n]) => n);
    return `from the ${words.join('-') || 'front'}`;
  }

  dispose() {
    this.dead = true;
    this._stopMove();
    if (this.raf) cancelAnimationFrame(this.raf);
    this.ac.abort();
    this.themes.disconnect();
    clearTimeout(this.rest);
    this.ro.disconnect(); this.sideRo.disconnect();
    this.controls.dispose();
    this._select(null);
    if (this.caps) this.caps.disposeAll();
    // Textures are what hurts: a few 2K maps are tens of MB of video memory.
    this.scene.traverse((o) => {
      if (o.geometry) o.geometry.dispose();
      for (const m of [].concat(o.material || [])) {
        for (const v of Object.values(m)) if (v && v.isTexture) v.dispose();
        m.dispose();
      }
    });
    if (this.sky) this.sky.dispose();
    this.renderer.dispose();
    // dispose() alone keeps the GL context, and browsers cap those at about 16.
    this.renderer.forceContextLoss();
    this.root.remove();
  }
}
const V1 = new THREE.Vector3();
