// Minimal touch-friendly STL viewer for the file browser.
//
// Lazy-loaded (dynamic import) the first time a user taps a .stl, so the ~670 KB
// three.js core never weighs down the dashboard's initial load. Bare `three` /
// `three/addons/` specifiers below resolve via the importmap in index.html.
//
// Exposes a single entry point, mount(container, arrayBuffer) -> { dispose },
// mirroring how the lightbox/codeview overlays are opened and torn down. STL is
// pure binary geometry (vertices + facet normals), parsed entirely client-side
// in the WebGL sandbox — there is no scripting surface here.
import * as THREE from 'three';
import { STLLoader } from 'three/addons/loaders/STLLoader.js';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';

// Parse + render `arrayBuffer` into `container`. Returns a handle whose
// dispose() stops rendering and frees the GPU context — the caller MUST call it
// when closing the overlay, or repeated opens leak WebGL contexts (browsers cap
// these at ~16, after which new viewers silently fail).
//
// Throws if WebGL is unavailable or the bytes don't parse; the caller catches
// and falls back to a plain download.
export function mount(container, arrayBuffer) {
  // STLLoader.parse() takes an ArrayBuffer for binary STL and auto-detects /
  // decodes ASCII STL from the same buffer, so one path handles both.
  const geometry = new STLLoader().parse(arrayBuffer);

  // Recentre on the origin: agent-generated meshes are routinely far from it,
  // which would otherwise put the model off-screen and make orbiting feel like
  // the camera is swinging around empty space.
  geometry.computeBoundingBox();
  const center = new THREE.Vector3();
  geometry.boundingBox.getCenter(center);
  geometry.translate(-center.x, -center.y, -center.z);
  geometry.computeBoundingSphere();
  const radius = (geometry.boundingSphere && geometry.boundingSphere.radius) || 1;

  const width = container.clientWidth || 1;
  const height = container.clientHeight || 1;

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x0b0b12);

  // flatShading gives the correct faceted CAD look regardless of whether the
  // file carried usable facet normals (some ASCII STLs ship zeroed normals).
  const material = new THREE.MeshStandardMaterial({
    color: 0x9aa4b2, metalness: 0.1, roughness: 0.65, flatShading: true,
  });
  const mesh = new THREE.Mesh(geometry, material);
  scene.add(mesh);

  // Frame the bounding sphere with a little margin, viewed from an isometric-ish
  // angle so depth reads immediately on first paint.
  const camera = new THREE.PerspectiveCamera(50, width / height, radius / 100, radius * 100);
  const fitDist = (radius / Math.sin((camera.fov * Math.PI) / 180 / 2)) * 1.2;
  const dir = new THREE.Vector3(1, 0.7, 1).normalize();
  camera.position.copy(dir.multiplyScalar(fitDist));
  camera.lookAt(0, 0, 0);

  // Hemisphere fill keeps shadowed faces legible; a key light parented to the
  // camera means the model stays lit from "your" side as you orbit.
  scene.add(new THREE.HemisphereLight(0xffffff, 0x444455, 1.1));
  const key = new THREE.DirectionalLight(0xffffff, 1.4);
  key.position.set(0.5, 1, 0.8);
  camera.add(key);
  scene.add(camera);

  const renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.setSize(width, height);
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
    dispose() {
      if (raf) cancelAnimationFrame(raf);
      ro.disconnect();
      controls.removeEventListener('change', scheduleRender);
      controls.dispose();
      geometry.dispose();
      material.dispose();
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
