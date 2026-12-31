// The field on a regular volume: translucent iso-surfaces (shells), one plane
// with contour lines (slice), and the red boundary of the keep-out check.
// Only what the current view shows is built.
//
// Volume mapping: the field is sampled on nodes xs/ys/zs where zs are chosen
// uniformly in *world* height, so the 3-D texture is an affine image of the
// world-space box: world = origin + t * span, t in [0,1]^3 with
//   t.x <- layout x index, t.y (world up) <- z index, t.z <- layout y index.
import { RAMPS, rampTexture, sampleRamp } from './colors.js';

const RANGE_DB = 60; // stored range of the normalised field

const COMMON_GLSL = /* glsl */`
precision highp sampler3D;
uniform sampler3D uVolume;
uniform sampler2D uColormap;
uniform vec3 uOrigin;
uniform vec3 uSpan;
uniform vec3 uDims;
float fieldAt(vec3 world) {
  vec3 t = (world - uOrigin) / uSpan;
  vec3 g = vec3(t.x, t.z, t.y);
  vec3 uvw = (g * (uDims - 1.0) + 0.5) / uDims;
  return texture(uVolume, uvw).r;
}
bool insideBox(vec3 world) {
  vec3 t = (world - uOrigin) / uSpan;
  return all(greaterThanEqual(t, vec3(-1e-4))) && all(lessThanEqual(t, vec3(1.0 + 1e-4)));
}
`;

const PLANE_VERTEX = /* glsl */`
varying vec3 vWorld;
void main() {
  vec4 world = modelMatrix * vec4(position, 1.0);
  vWorld = world.xyz;
  gl_Position = projectionMatrix * viewMatrix * world;
}
`;

const PLANE_FRAGMENT = /* glsl */`
${COMMON_GLSL}
uniform float uThreshold;
uniform float uOpacity;
uniform float uRangeDb;
uniform float uContourDb;
varying vec3 vWorld;
void main() {
  if (!insideBox(vWorld)) discard;
  float v = fieldAt(vWorld);
  vec3 color = texture2D(uColormap, vec2(v, 0.5)).rgb;
  float alpha = v <= uThreshold ? 0.18 * uOpacity : uOpacity;
  // Contours every uContourDb decibels, anti-aliased with screen derivatives.
  float db = v * uRangeDb / uContourDb;
  float f = abs(fract(db - 0.5) - 0.5) / max(fwidth(db), 1e-4);
  // No contours in the clamped floor (v = 0) or below the display range.
  float line = (1.0 - clamp(f - 0.5, 0.0, 1.0)) * step(max(uThreshold, 0.004), v);
  color = mix(color, vec3(1.0), 0.55 * line);
  gl_FragColor = vec4(color, max(alpha, 0.7 * line));
}
`;

const SHELL_VERTEX = /* glsl */`
varying vec3 vNormal;
varying vec3 vView;
void main() {
  vec4 world = modelMatrix * vec4(position, 1.0);
  vNormal = normalize(mat3(modelMatrix) * normal);
  vView = cameraPosition - world.xyz;
  gl_Position = projectionMatrix * viewMatrix * world;
}
`;

const SHELL_FRAGMENT = /* glsl */`
uniform vec3 uColor;
uniform float uOpacity;
varying vec3 vNormal;
varying vec3 vView;
void main() {
  float facing = abs(dot(normalize(vNormal), normalize(vView)));
  float rim = pow(1.0 - facing, 2.0);
  float alpha = uOpacity * (0.25 + 0.75 * rim);
  vec3 color = mix(uColor, vec3(1.0), 0.35 * rim);
  gl_FragColor = vec4(color, alpha);
}
`;

export class VolumeView {
  // surfaces(request) -> promise of the iso-surfaces of core/surfaces.js, computed in a worker
  constructor(api, group, surfaces) {
    this.surfaces = surfaces;
    this.shells = []; this.pending = null;
    this.api = api;
    this.group = group;
    this.root = new api.THREE.Group();
    this.root.name = 'emprobe-volume';
    group.add(this.root);
    this.volume = null;
    this.slice = { axis: 'z', position: 0.5 };
  }

  // magnitude: Float32 |B| per node; mapping: { origin:[x,y,z], span:[x,y,z] } world box.
  setVolume({ magnitude, dims, mapping, peakT }) {
    const { THREE } = this.api;
    this.clear();
    const scaled = new Float32Array(magnitude.length);
    const logPeak = Math.log10(Math.max(peakT, 1e-30));
    for (let i = 0; i < scaled.length; i += 1) {
      const db = 20 * (Math.log10(Math.max(magnitude[i], 1e-30)) - logPeak);
      scaled[i] = Math.min(1, Math.max(0, 1 + db / RANGE_DB));
    }
    const origin = new THREE.Vector3(...mapping.origin); const span = new THREE.Vector3(...mapping.span);
    this.volume = {
      dims, origin, span, scaled, magnitude, peakT,
      boxMin: origin.clone().min(origin.clone().add(span)), boxMax: origin.clone().max(origin.clone().add(span)),
    };
  }

  // mode: 'shells' | 'slice' | null (only the keep-out boundary)
  setOptions({ mode, rangeDb, opacity, colormap, slice, keepOutDb }) {
    if (!this.volume) return;
    const levels = mode === 'shells' ? [-rangeDb / 3, (-2 * rangeDb) / 3, -rangeDb].map(Math.round) : [];
    this.opacity = opacity;
    this.ask({ levels, colormap, keepOutDb: Number.isFinite(keepOutDb) ? keepOutDb : null });
    for (const mesh of this.shells) mesh.material.uniforms.uOpacity.value = opacity * (0.55 + 0.45 * mesh.userData.level);
    if (mode === 'slice') {
      this.slice = { ...this.slice, ...slice };
      if (!this.plane) this.buildPlane();
      if (this.colormap !== colormap) {
        this.ramp?.dispose();
        this.ramp = rampTexture(this.api.THREE, colormap);
        this.plane.material.uniforms.uColormap.value = this.ramp;
        this.colormap = colormap;
      }
      const u = this.plane.material.uniforms;
      u.uThreshold.value = Math.max(0, 1 - rangeDb / RANGE_DB); u.uOpacity.value = 0.35 + 0.6 * opacity;
      this.placePlane();
    }
    if (this.plane) this.plane.visible = mode === 'slice';
  }

  // Surfaces take tens of milliseconds each: the worker makes them, and while it does only the latest
  // wish is kept (a slider asks for a new set at every step). The old surfaces stay until the new ones are in.
  ask(wish) {
    const key = JSON.stringify(wish);
    if (key === this.asked) return;
    this.asked = key; this.wish = wish;
    if (!this.pending) this.pending = this.serve().catch((error) => { if (!error?.cancelled) console.warn('EMprobe:', error); }).finally(() => { this.pending = null; });
  }

  async serve() {
    while (this.wish) {
      const { volume, wish } = this; this.wish = null;
      const list = [...wish.levels].sort((a, b) => b - a).map((level) => ({ level: 1 + level / RANGE_DB }));
      if (wish.keepOutDb != null) list.push({ level: 1 + wish.keepOutDb / RANGE_DB, keepOut: true });
      const found = list.length ? await this.surfaces({ values: volume.scaled, dims: volume.dims, origin: volume.origin.toArray(), span: volume.span.toArray(), levels: list.map((l) => l.level) }) : [];
      if (this.volume !== volume) continue; // cleared or replaced meanwhile
      for (const mesh of this.shells) this.drop(mesh);
      if (this.keepOutMesh) this.drop(this.keepOutMesh);
      this.shells = []; this.keepOutMesh = null;
      list.forEach(({ level, keepOut }, k) => {
        if (!found[k]) return;
        if (keepOut) this.keepOutMesh = this.shellMesh(found[k], level, [1.0, 0.32, 0.28], 0.32, 'emprobe-keepout', 30);
        else this.shells.push(this.shellMesh(found[k], level, sampleRamp(RAMPS[wish.colormap] || RAMPS.turbo, level), this.opacity * (0.55 + 0.45 * level), 'emprobe-shell', 13 + k));
      });
      this.api.requestRender();
    }
  }

  shellMesh({ positions, normals }, level, color, opacity, name, order) {
    const { THREE } = this.api;
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geometry.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
    const mesh = new THREE.Mesh(geometry, new THREE.ShaderMaterial({
      uniforms: { uColor: { value: new THREE.Vector3(...color) }, uOpacity: { value: opacity } },
      vertexShader: SHELL_VERTEX, fragmentShader: SHELL_FRAGMENT, transparent: true, depthWrite: false, side: THREE.DoubleSide,
    }));
    mesh.name = name; mesh.renderOrder = order; mesh.frustumCulled = false; mesh.userData = { level };
    this.root.add(mesh);
    return mesh;
  }

  buildPlane() {
    const { THREE } = this.api;
    const v = this.volume; const [nx, ny, nz] = v.dims;
    const data = new Uint8Array(v.scaled.length);
    for (let i = 0; i < data.length; i += 1) data[i] = Math.round(255 * v.scaled[i]);
    const texture = new THREE.Data3DTexture(data, nx, ny, nz);
    texture.format = THREE.RedFormat; texture.type = THREE.UnsignedByteType;
    texture.minFilter = THREE.LinearFilter; texture.magFilter = THREE.LinearFilter;
    texture.unpackAlignment = 1; texture.needsUpdate = true;
    this.texture = texture;
    const material = new THREE.ShaderMaterial({
      uniforms: {
        uVolume: { value: texture }, uColormap: { value: null }, uOrigin: { value: v.origin }, uSpan: { value: v.span }, uDims: { value: new THREE.Vector3(nx, ny, nz) },
        uThreshold: { value: 0 }, uOpacity: { value: 0.9 }, uRangeDb: { value: RANGE_DB }, uContourDb: { value: 10 },
      },
      vertexShader: PLANE_VERTEX, fragmentShader: PLANE_FRAGMENT, transparent: true, depthWrite: false, side: THREE.DoubleSide,
    });
    this.plane = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), material);
    this.plane.name = 'emprobe-slice'; this.plane.renderOrder = 11;
    this.colormap = null;
    this.root.add(this.plane);
  }

  placePlane() {
    if (!this.plane || !this.volume) return;
    const { boxMin, boxMax } = this.volume;
    const size = boxMax.clone().sub(boxMin);
    const p = Math.min(1, Math.max(0, this.slice.position));
    const mesh = this.plane;
    mesh.rotation.set(0, 0, 0);
    mesh.scale.set(1, 1, 1);
    if (this.slice.axis === 'z') { // horizontal plane at a height
      mesh.rotation.x = -Math.PI / 2;
      mesh.scale.set(size.x, size.z, 1);
      mesh.position.set(boxMin.x + size.x / 2, boxMin.y + p * size.y, boxMin.z + size.z / 2);
    } else if (this.slice.axis === 'x') { // vertical plane at a layout x
      mesh.rotation.y = Math.PI / 2;
      mesh.scale.set(size.z, size.y, 1);
      mesh.position.set(boxMin.x + p * size.x, boxMin.y + size.y / 2, boxMin.z + size.z / 2);
    } else { // vertical plane at a layout y
      mesh.scale.set(size.x, size.y, 1);
      mesh.position.set(boxMin.x + size.x / 2, boxMin.y + size.y / 2, boxMax.z - p * size.z);
    }
    mesh.updateMatrixWorld(true);
  }

  // Normalised field value (0..1) and |B| at a world point, or null outside.
  sampleWorld(point) {
    const v = this.volume;
    if (!v) return null;
    const t = [(point.x - v.origin.x) / v.span.x, (point.z - v.origin.z) / v.span.z, (point.y - v.origin.y) / v.span.y];
    if (t.some((c) => c < -1e-6 || c > 1 + 1e-6)) return null;
    const [nx, ny, nz] = v.dims;
    const f = [t[0] * (nx - 1), t[1] * (ny - 1), t[2] * (nz - 1)];
    const i0 = f.map((c, a) => Math.min([nx, ny, nz][a] - 2, Math.max(0, Math.floor(c))));
    const w = f.map((c, a) => c - i0[a]);
    let value = 0;
    for (let c = 0; c < 8; c += 1) {
      const di = c & 1; const dj = (c >> 1) & 1; const dk = (c >> 2) & 1;
      const weight = (di ? w[0] : 1 - w[0]) * (dj ? w[1] : 1 - w[1]) * (dk ? w[2] : 1 - w[2]);
      value += weight * v.magnitude[((i0[2] + dk) * ny + (i0[1] + dj)) * nx + (i0[0] + di)];
    }
    return { magnitudeT: value, t };
  }

  // World ray { origin, direction } (from api.camera.ray) against the slice plane.
  raySlice(ray) {
    if (!this.plane?.visible || !ray) return null;
    const { THREE } = this.api;
    const raycaster = new THREE.Raycaster(new THREE.Vector3(...ray.origin), new THREE.Vector3(...ray.direction).normalize());
    const hit = raycaster.intersectObject(this.plane, false)[0];
    if (!hit) return null;
    const sample = this.sampleWorld(hit.point);
    return sample ? { point: hit.point, distance: hit.distance, ...sample } : null;
  }

  drop(mesh) { this.root.remove(mesh); mesh.geometry.dispose(); mesh.material.dispose(); }

  clear() {
    for (const child of [...this.root.children]) this.drop(child);
    this.texture?.dispose(); this.ramp?.dispose();
    this.volume = null; this.plane = null; this.texture = null; this.ramp = null; this.keepOutMesh = null;
    this.shells = []; this.asked = null; this.wish = null; this.colormap = null;
  }

  dispose() { this.clear(); this.group.remove(this.root); }
}
