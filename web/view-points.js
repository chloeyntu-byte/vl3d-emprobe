// The magnetic field as a point cloud, drawn by the viewer (api.overlay.points).
//
// Points come sorted by ascending |B|, so strong points are painted over the
// haze. Threshold, scale, range, opacity and size are options of the host's
// cloud: changing them touches no buffer and no other part of the picture.
import { firstAtLeast } from './core/cloud.js';
import { RAMPS } from './colors.js';

export class PointsView {
  constructor(api) {
    this.api = api;
    this.world = new Float32Array(0); this.values = new Float32Array(0);
    this.first = 0;
    this.handle = null;
  }

  // world: Float32 xyz (scene units), values: |B| in tesla, both in ascending order of |B|.
  setPoints(world, values) { this.world = world; this.values = values; this.stale = true; }

  setStyle({ min, max, threshold, log, sizePx, opacity, colormap }) {
    this.first = firstAtLeast(this.values, threshold);
    if (!this.values.length) return;
    const options = { min, max, threshold, log, sizePx, opacity, colormap: RAMPS[colormap] || RAMPS.turbo };
    if (this.handle && !this.stale) { this.handle.update(options); return; }
    const data = { positions: this.layoutPositions(), values: this.values };
    this.stale = false;
    if (this.handle) this.handle.update({ ...data, ...options });
    else this.handle = this.api.overlay.points('field-points', data, options);
  }

  // The host takes layout coordinates. World -> layout is a shift in the plane and one height curve:
  // tabulate the curve instead of asking the host for every point.
  layoutPositions() {
    const n = this.values.length; const p = this.world; const { stack } = this.api;
    let lo = Infinity; let hi = -Infinity;
    for (let q = 1; q < 3 * n; q += 3) { if (p[q] < lo) lo = p[q]; if (p[q] > hi) hi = p[q]; }
    const steps = 2048; const scale = hi > lo ? steps / (hi - lo) : 0;
    const zUm = Float64Array.from({ length: steps + 1 }, (_, k) => stack.fromWorld([0, lo + (n ? (k * (hi - lo)) / steps : 0), 0]).zUm);
    const centre = stack.fromWorld([0, 0, 0]);
    const positions = new Float32Array(3 * n);
    for (let q = 0; q < 3 * n; q += 3) {
      const t = (p[q + 1] - lo) * scale; const k = Math.min(steps - 1, Math.floor(t));
      positions[q] = centre.x + p[q]; positions[q + 1] = centre.y - p[q + 2]; positions[q + 2] = zUm[k] + (zUm[k + 1] - zUm[k]) * (t - k);
    }
    return positions;
  }

  get shown() { return this.values.length - this.first; }

  // The drawn point nearest to a viewport position: { index, distance } or null. `limit` is the
  // world distance along the view at which geometry hides what is behind it.
  nearest(clientX, clientY, rect, camera, { radiusPx = 7, limit = Infinity } = {}) {
    const { THREE } = this.api;
    const m = new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse).elements;
    const eye = camera.getWorldPosition(new THREE.Vector3());
    const nx = ((clientX - rect.left) / rect.width) * 2 - 1; const ny = 1 - ((clientY - rect.top) / rect.height) * 2;
    const rx = (2 * radiusPx) / rect.width; const ry = (2 * radiusPx) / rect.height;
    const p = this.world;
    let best = -1; let bestScore = Infinity; let bestDistance = 0;
    for (let q = this.first; q < this.values.length; q += 1) {
      const x = p[3 * q]; const y = p[3 * q + 1]; const z = p[3 * q + 2];
      const w = m[3] * x + m[7] * y + m[11] * z + m[15];
      if (w <= 0) continue;
      const dx = ((m[0] * x + m[4] * y + m[8] * z + m[12]) / w - nx) / rx;
      if (dx > 1 || dx < -1) continue;
      const dy = ((m[1] * x + m[5] * y + m[9] * z + m[13]) / w - ny) / ry;
      const d2 = dx * dx + dy * dy;
      if (d2 > 1) continue;
      const distance = Math.hypot(x - eye.x, y - eye.y, z - eye.z);
      if (distance > limit) continue;
      // Closest on screen; among near ties the stronger (later) point, which is painted on top.
      const score = d2 - (0.2 * q) / this.values.length;
      if (score < bestScore) { bestScore = score; best = q; bestDistance = distance; }
    }
    return best < 0 ? null : { index: best, distance: bestDistance };
  }

  dispose() { this.handle?.remove(); this.handle = null; }
}
