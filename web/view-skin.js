// Skin depth in 3-D: every straight run of the thick-metal windings as a
// translucent conductor (coloured by the share of its width that carries
// current) around its opaque non-conducting core. Three draw calls in total.
import { runSolids } from './core/skin3d.js';
import { SHARE_RAMP, sampleRamp } from './colors.js';

const VERTEX = /* glsl */`
attribute vec3 aColor; varying vec3 vColor;
void main() { vColor = aColor; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`;
const FRAGMENT = /* glsl */`
uniform float uOpacity; varying vec3 vColor;
void main() { gl_FragColor = vec4(vColor, uOpacity); }`;

const CORE = [0.10, 0.14, 0.26];
const TOP = 1; const SIDE = 0.72; const BOTTOM = 0.55;

export class SkinView {
  constructor(api, group) {
    this.api = api; this.group = group;
    this.objects = [];
  }

  // items: [{ run, layer }] (layer as in thickRows). The host draws the windings themselves translucent.
  setRuns(items, { opacity = 0.34 } = {}) {
    this.clear();
    const { THREE, stack } = this.api;
    const shell = { position: [], color: [] }; const core = { position: [], color: [] }; const line = { position: [], color: [] };
    let cores = 0;
    // Ends shared with the next run (a bend) stay open, free ends are closed.
    const endKey = (run, k) => `${run.layer}|${Math.round(5 * (run.a[k][0] + run.b[k][0]))}|${Math.round(5 * (run.a[k][1] + run.b[k][1]))}`;
    const ends = new Map();
    for (const { run } of items) for (const k of [0, 1]) ends.set(endKey(run, k), (ends.get(endKey(run, k)) || 0) + 1);
    for (const { run, layer } of items) {
      const free = [0, 1].map((k) => ends.get(endKey(run, k)) < 2);
      const { outer, core: inner, skin } = runSolids(run, layer);
      const color = sampleRamp(SHARE_RAMP, skin.widthShare);
      this.box(shell, outer, color, free);
      this.edges(line, outer, color.map((c) => 0.35 + 0.65 * c), free);
      if (inner) { cores += 1; this.box(core, inner, CORE, [true, true]); this.edges(line, inner, [0.78, 0.84, 0.95], [true, true]); }
    }
    const make = (data, Type, name, order, extra = {}) => {
      if (!data.position.length) return null;
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute('position', new THREE.Float32BufferAttribute(data.position, 3));
      geometry.setAttribute('aColor', new THREE.Float32BufferAttribute(data.color, 3));
      const material = new THREE.ShaderMaterial({ uniforms: { uOpacity: { value: 1 } }, vertexShader: VERTEX, fragmentShader: FRAGMENT, transparent: true, side: THREE.DoubleSide, ...extra });
      const object = new Type(geometry, material);
      object.name = name; object.renderOrder = order; object.frustumCulled = false;
      this.group.add(object); this.objects.push(object);
      return object;
    };
    make(core, THREE.Mesh, 'emprobe-skin-core', 40, { polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1 });
    const conductor = make(shell, THREE.Mesh, 'emprobe-skin-shell', 41, { depthWrite: false, side: THREE.FrontSide });
    if (conductor) conductor.material.uniforms.uOpacity.value = opacity;
    make(line, THREE.LineSegments, 'emprobe-skin-edges', 42, { depthWrite: false });
    return { runs: items.length, cores };
  }

  corners(solid) {
    const { toWorld } = this.api.stack;
    return [solid.z0, solid.z1].map((z) => solid.ring.map(([x, y]) => { const p = toWorld(x, y, z); return [p.x, p.y, p.z]; }));
  }

  box(out, solid, color, caps) {
    const [lo, hi] = this.corners(solid);
    // Ring order in layout; world z is -y, so the outside needs the reversed winding when the ring is clockwise.
    let area = 0;
    for (let i = 0; i < 4; i += 1) { const p = solid.ring[i]; const q = solid.ring[(i + 1) % 4]; area += p[0] * q[1] - q[0] * p[1]; }
    const ccw = area > 0;
    const face = (a, b, c, d, shade) => {
      const quad = ccw ? [a, b, c, a, c, d] : [a, c, b, a, d, c];
      for (const p of quad) { out.position.push(p[0], p[1], p[2]); out.color.push(color[0] * shade, color[1] * shade, color[2] * shade); }
    };
    face(hi[0], hi[1], hi[2], hi[3], TOP);
    face(lo[3], lo[2], lo[1], lo[0], BOTTOM);
    face(lo[0], lo[1], hi[1], hi[0], SIDE);
    face(lo[2], lo[3], hi[3], hi[2], SIDE);
    if (caps[1]) face(lo[1], lo[2], hi[2], hi[1], SIDE);
    if (caps[0]) face(lo[3], lo[0], hi[0], hi[3], SIDE);
  }

  edges(out, solid, color, ends) {
    const [lo, hi] = this.corners(solid);
    const add = (a, b) => { out.position.push(...a, ...b); out.color.push(...color, ...color); };
    for (const level of [lo, hi]) { add(level[0], level[1]); add(level[2], level[3]); if (ends[1]) add(level[1], level[2]); if (ends[0]) add(level[3], level[0]); }
  }

  clear() {
    for (const object of this.objects) { this.group.remove(object); object.geometry.dispose(); object.material.dispose(); }
    this.objects = [];
  }

  dispose() { this.clear(); }
}
