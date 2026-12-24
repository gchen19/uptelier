// Lines with a width, for three.js. WebGL draws every line one device pixel
// wide, which on a phone is half invisible; here each segment is an instanced
// quad turned to face the screen. Used for the edges of a part and for
// toolpaths, so it can also draw a sub-range of the segments (a layer slider
// only changes two uniforms) and hide or colour segments by kind.
import * as THREE from 'three';

const VERT = `
uniform vec2 resolution;
uniform float width;
uniform float bias;
uniform int from;
uniform int to;
uniform int focus;
uniform float fade;
uniform int hide;
uniform float shade;
uniform float bead;
uniform vec3 palette[KINDS];
uniform float widths[KINDS];
attribute vec3 a;
attribute vec3 b;
attribute float kind;
varying vec4 vColor;
varying float vAcross;
varying float vRound;
#include <clipping_planes_pars_vertex>
void main() {
  int k = int(kind + 0.5);
  if (gl_InstanceID < from || gl_InstanceID >= to || ((hide >> k) & 1) == 1) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    return;
  }
  // A line has no normal, but shading it by its direction is enough to tell the
  // sides of a printed part apart.
  vec3 run = b - a;
  float lit = 1.0 - shade * (1.0 - abs(dot(run / max(length(run), 1e-9), vec3(0.81, 0.52, 0.27))));
  vColor = vec4(palette[k] * lit, gl_InstanceID < focus ? fade : 1.0);
  vec4 va = modelViewMatrix * vec4(a, 1.0);
  vec4 vb = modelViewMatrix * vec4(b, 1.0);
  if (projectionMatrix[2][3] == -1.0) { // perspective: cut what is behind the eye
    float n = -1e-4 * abs(projectionMatrix[3][2]);
    if (va.z > n && vb.z < n) va = mix(va, vb, (n - va.z) / (vb.z - va.z));
    else if (vb.z > n && va.z < n) vb = mix(vb, va, (n - vb.z) / (va.z - vb.z));
  }
  vec4 ca = projectionMatrix * va;
  vec4 cb = projectionMatrix * vb;
  vec2 d = cb.xy / cb.w * resolution - ca.xy / ca.w * resolution;
  float l = length(d);
  d = l > 1e-4 ? d / l : vec2(1.0, 0.0);
  float w = width * widths[k];
  vec4 c = position.y < 0.5 ? ca : cb;
  // Printed plastic has a real width: from close by it is wider than the line,
  // and without it the layers below would show through the gaps.
  if (bead > 0.0 && k > 0) w = max(w, min(bead * projectionMatrix[1][1] * resolution.y / (2.0 * max(c.w, 1e-6)), 400.0));
  vAcross = position.x;
  vRound = bead > 0.0 && k > 0 ? smoothstep(3.0, 9.0, w) : 0.0;
  // Half a width past each end, so consecutive segments join without a notch.
  vec2 off = vec2(-d.y, d.x) * position.x * w + d * (position.y * 2.0 - 1.0) * w * 0.5;
  c.xy += off / resolution * c.w;
  c.z -= bias * c.w;
  gl_Position = c;
  vec4 mvPosition = position.y < 0.5 ? va : vb;
  #include <clipping_planes_vertex>
}`;
const FRAG = `
uniform float opacity;
varying vec4 vColor;
varying float vAcross;
varying float vRound;
#include <clipping_planes_pars_fragment>
void main() {
  #include <clipping_planes_fragment>
  gl_FragColor = vec4(vColor.rgb * (1.0 - 0.5 * vRound * vAcross * vAcross), vColor.a * opacity);
  #include <colorspace_fragment>
}`;

export class FatLines extends THREE.Mesh {
  // segments: Float32Array [ax ay az bx by bz]*; kinds: Uint8Array per segment.
  // colors: one per kind. width is in CSS pixels; bead, if given, is a width in
  // the model's own unit that wins from close by (not for kind 0, a rapid).
  constructor(segments, { kinds = null, colors = [0x222222], widths = null, width = 1.25, opacity = 1, transparent = false, bias = 1e-4, depthTest = true, shade = 0, bead = 0 } = {}) {
    const g = new THREE.InstancedBufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute([-1, 0, 0, 1, 0, 0, 1, 1, 0, -1, 1, 0], 3));
    g.setIndex([0, 1, 2, 0, 2, 3]);
    const buf = new THREE.InstancedInterleavedBuffer(segments, 6, 1);
    g.setAttribute('a', new THREE.InterleavedBufferAttribute(buf, 3, 0));
    g.setAttribute('b', new THREE.InterleavedBufferAttribute(buf, 3, 3));
    const n = segments.length / 6;
    g.setAttribute('kind', new THREE.InstancedBufferAttribute(kinds || new Uint8Array(n), 1));
    g.instanceCount = n;
    const m = new THREE.ShaderMaterial({
      vertexShader: VERT, fragmentShader: FRAG, clipping: true, side: THREE.DoubleSide,
      transparent: transparent || opacity < 1, depthTest,
      defines: { KINDS: colors.length },
      uniforms: {
        resolution: { value: new THREE.Vector2(1, 1) }, width: { value: width }, opacity: { value: opacity }, bias: { value: bias },
        from: { value: 0 }, to: { value: n }, focus: { value: 0 }, fade: { value: 1 }, hide: { value: 0 }, shade: { value: shade }, bead: { value: bead },
        palette: { value: colors.map((c) => new THREE.Color(c)) },
        widths: { value: widths || colors.map(() => 1) },
      },
    });
    super(g, m);
    this.cssWidth = width;
    this.frustumCulled = false; // the instances are not in `position`
    this.isFatLines = true;
    this.count = n;
  }
  raycast() { /* picked by geometry, not by three */ }
  onBeforeRender(renderer) {
    const u = this.material.uniforms;
    renderer.getDrawingBufferSize(u.resolution.value);
    u.width.value = this.cssWidth * renderer.getPixelRatio();
    this.material.uniformsNeedUpdate = true;
  }
  range(from, to) { const u = this.material.uniforms; u.from.value = from; u.to.value = to; }
  dispose() { this.geometry.dispose(); this.material.dispose(); }
}
