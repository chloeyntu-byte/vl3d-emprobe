// Point cloud of a magnetic field: where to put the points, and |B| on them.
//
// Points are a fixed low-discrepancy sequence pushed through a density that
// falls with the distance to the nearest conductor, so they crowd around the
// winding and thin out towards the edge of the field region. The sequence has
// the prefix property: the first n points of a cloud of N are a valid (coarser)
// cloud themselves: more points are added to the ones already there, and a fixed prefix
// gives a reference that does not depend on the number of points.
// Positions do not depend on the drive; a new current or phase only recombines
// the stored field vectors.
//
// Pure computation (no DOM, no three.js).

import { binElements, combineMagnitude, percentile } from './em-core.js';

export const MAX_POINTS = 60000;
export const PREVIEW_POINTS = 6000; // what other views need: the sample that defines the reference peak
const GOLDEN = 0.6180339887498949;

function halton(index, base) {
  let f = 1; let r = 0; let i = index;
  while (i > 0) { f /= base; r += f * (i % base); i = Math.floor(i / base); }
  return r;
}

// Piecewise-linear map given as a table of `n` equidistant samples over [0, 1].
function tableAt(table, t) {
  const x = Math.min(1, Math.max(0, t)) * (table.length - 1);
  const i = Math.min(table.length - 2, Math.floor(x));
  return table[i] + (table[i + 1] - table[i]) * (x - i);
}

function tableInverse(table, value) {
  let lo = 0; let hi = table.length - 1;
  while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (table[mid] <= value) lo = mid; else hi = mid; }
  const step = table[hi] - table[lo];
  return (lo + (step > 0 ? Math.min(1, Math.max(0, (value - table[lo]) / step)) : 0)) / (table.length - 1);
}

// Cumulative density over a coarse grid of the region.
//   region: { x0, x1, y0, y1, zTable, heightUm }  zTable: physical z at equidistant display heights,
//     heightUm: display height of the region (display lengths are what the eye sees, so the
//     density follows display distance)
//   sources: packed elements [x, y, z, px, py, pz, size] of every conductor in the region
//   falloffUm: distance at which the density has dropped to one half
export function cloudDensity(region, sources, { falloffUm, floor = 0.012, cells = 40, onProgress = () => {} } = {}) {
  const w = region.x1 - region.x0; const h = region.y1 - region.y0;
  const size = Math.max(w, h, region.heightUm);
  const count = (length) => Math.max(8, Math.round((cells * length) / size));
  const nx = count(w); const ny = count(h); const nz = count(region.heightUm);
  const bins = binElements(sources, size / 48, { maxCount: 500 });
  const m = bins.length / 7;
  const bx = new Float64Array(m); const by = new Float64Array(m); const bz = new Float64Array(m); const br = new Float64Array(m);
  for (let k = 0; k < m; k += 1) {
    bx[k] = bins[7 * k]; by[k] = bins[7 * k + 1]; bz[k] = tableInverse(region.zTable, bins[7 * k + 2]) * region.heightUm; br[k] = 0.5 * bins[7 * k + 6];
  }
  const cdf = new Float64Array(nx * ny * nz);
  let sum = 0;
  for (let k = 0; k < nz; k += 1) for (let j = 0; j < ny; j += 1) for (let i = 0; i < nx; i += 1) {
    if (i + j === 0) onProgress(k / nz);
    const x = region.x0 + (w * (i + 0.5)) / nx; const y = region.y0 + (h * (j + 0.5)) / ny; const z = (region.heightUm * (k + 0.5)) / nz;
    let best = Infinity;
    for (let q = 0; q < m; q += 1) {
      const dx = x - bx[q]; const dy = y - by[q]; const dz = z - bz[q];
      const d2 = dx * dx + dy * dy + dz * dz;
      if (d2 < best) best = d2;
    }
    const d = Math.sqrt(best) / falloffUm;
    sum += floor + 1 / (1 + d * d);
    cdf[(k * ny + j) * nx + i] = sum;
  }
  return { nx, ny, nz, cdf, sum };
}

// Points [from, to) of the cloud: { layout: Float32 x,y,zUm, unit: Float32 tx,th,ty } where unit
// holds the position in the region box (0..1 along x, display height, y).
export function cloudPoints(region, density, from, to) {
  const { nx, ny, nz, cdf, sum } = density;
  const n = Math.max(0, to - from);
  const layout = new Float32Array(3 * n); const unit = new Float32Array(3 * n);
  for (let q = 0; q < n; q += 1) {
    const index = from + q;
    const target = ((index * GOLDEN + 0.5) % 1) * sum;
    let lo = 0; let hi = cdf.length - 1;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (cdf[mid] < target) lo = mid + 1; else hi = mid; }
    const i = lo % nx; const j = Math.floor(lo / nx) % ny; const k = Math.floor(lo / (nx * ny));
    const tx = (i + halton(index + 1, 2)) / nx; const ty = (j + halton(index + 1, 3)) / ny; const th = (k + halton(index + 1, 5)) / nz;
    unit[3 * q] = tx; unit[3 * q + 1] = th; unit[3 * q + 2] = ty;
    layout[3 * q] = region.x0 + tx * (region.x1 - region.x0);
    layout[3 * q + 1] = region.y0 + ty * (region.y1 - region.y0);
    layout[3 * q + 2] = tableAt(region.zTable, th);
  }
  return { layout, unit };
}

// B vectors (tesla per ampere of the elements' drive) at points x,y,z (um).
export function fieldAtPoints(elements, layout, onProgress = () => {}) {
  const n = layout.length / 3; const m = elements.length / 7;
  const out = new Float32Array(3 * n);
  const ex = new Float64Array(m); const ey = new Float64Array(m); const ez = new Float64Array(m);
  const px = new Float64Array(m); const py = new Float64Array(m); const pz = new Float64Array(m); const a2 = new Float64Array(m);
  for (let e = 0; e < m; e += 1) {
    const o = 7 * e;
    ex[e] = elements[o]; ey[e] = elements[o + 1]; ez[e] = elements[o + 2];
    px[e] = elements[o + 3]; py[e] = elements[o + 4]; pz[e] = elements[o + 5]; a2[e] = 0.25 * elements[o + 6] * elements[o + 6];
  }
  for (let q = 0; q < n; q += 1) {
    if ((q & 511) === 0) onProgress(q / n);
    const x = layout[3 * q]; const y = layout[3 * q + 1]; const z = layout[3 * q + 2];
    let bx = 0; let by = 0; let bz = 0;
    for (let e = 0; e < m; e += 1) {
      const rx = x - ex[e]; const ry = y - ey[e]; const rz = z - ez[e];
      const r2 = rx * rx + ry * ry + rz * rz + a2[e];
      const inv = 1 / (r2 * Math.sqrt(r2));
      bx += (py[e] * rz - pz[e] * ry) * inv; by += (pz[e] * rx - px[e] * rz) * inv; bz += (px[e] * ry - py[e] * rx) * inv;
    }
    out[3 * q] = 0.1 * bx; out[3 * q + 1] = 0.1 * by; out[3 * q + 2] = 0.1 * bz;
  }
  return out;
}

// One request of the page: points [from, to) of a region with the unit-current field of every coil.
// The density grid is kept for the next request of the same region (preview, then the rest).
let cached = null;
export function computeCloud({ region, cells, from, to, falloffUm, key }, onProgress = () => {}) {
  const grid = !cached || cached.key !== key ? 0.2 : 0; // share of the density grid, about that of 5000 points
  if (!cached || cached.key !== key) {
    let rows = 0;
    for (const c of cells) rows += c.length;
    const all = new Float64Array(rows);
    let o = 0;
    for (const c of cells) { all.set(c, o); o += c.length; }
    const size = Math.max(region.x1 - region.x0, region.y1 - region.y0);
    const share = Math.max(400, Math.floor(1600 / cells.length)); // points x sources sets the time
    cached = { key, density: cloudDensity(region, all, { falloffUm, onProgress: (f) => onProgress(grid * f) }), sources: cells.map((c) => binElements(c, size / 160, { maxCount: share })) };
  }
  const { layout, unit } = cloudPoints(region, cached.density, from, to);
  return { layout, unit, fields: cached.sources.map((elements, k) => fieldAtPoints(elements, layout, (f) => onProgress(grid + ((1 - grid) * (k + f)) / cells.length))), sources: cached.sources.map((e) => e.length / 7) };
}

// Order of the points by ascending value: strong points are drawn last (on top of the haze), and a
// threshold is a suffix of the arrays.
export function ascendingOrder(values) {
  const n = values.length;
  let max = 0;
  for (let i = 0; i < n; i += 1) if (values[i] > max) max = values[i];
  const logMax = Math.log(max || 1);
  const keys = new Float64Array(n);
  for (let i = 0; i < n; i += 1) {
    const v = values[i];
    const rank = v > 0 ? Math.max(0, Math.round((1 + (Math.log(v) - logMax) / 40) * 0x3fffffff)) : 0; // 40 nepers of range
    keys[i] = rank * 0x100000 + i;
  }
  keys.sort();
  const order = new Uint32Array(n);
  for (let i = 0; i < n; i += 1) order[i] = keys[i] % 0x100000;
  return order;
}

// First index of ascending `sorted` with a value >= threshold.
export function firstAtLeast(sorted, threshold) {
  let lo = 0; let hi = sorted.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (sorted[mid] < threshold) lo = mid + 1; else hi = mid; }
  return lo;
}

// Colour position 0..1 of a value on a linear or logarithmic scale.
export function scalePosition(value, min, max, log) {
  if (!(max > min)) return value >= max ? 1 : 0;
  const t = log ? Math.log(Math.max(value, 1e-30) / min) / Math.log(max / min) : (value - min) / (max - min);
  return Math.min(1, Math.max(0, t));
}

// The picture of all regions at one drive: |B| from the unit-current vectors, one ascending buffer,
// positions in world units.
//   blocks: [{ unit, fields:[Float32 vectors per winding], amps, phases, origin, span }]
// -> { world, values, peakT }; the peak is the 99th percentile over the first points of each region.
export function composeCloud({ blocks }) {
  const all = blocks.map((b) => combineMagnitude(b.fields, b.amps, b.phases));
  const peakT = Math.max(...all.map((v) => percentile(v.subarray(0, PREVIEW_POINTS), 0.99)), 1e-12);
  const n = all.reduce((sum, v) => sum + v.length, 0);
  const values = new Float32Array(n);
  const starts = [];
  let o = 0;
  for (const v of all) { starts.push(o); values.set(v, o); o += v.length; }
  const order = ascendingOrder(values);
  const sorted = new Float32Array(n); const world = new Float32Array(3 * n);
  for (let q = 0; q < n; q += 1) {
    const p = order[q];
    let b = 0;
    while (b + 1 < starts.length && starts[b + 1] <= p) b += 1;
    const { unit, origin, span } = blocks[b]; const i = 3 * (p - starts[b]);
    sorted[q] = values[p];
    world[3 * q] = origin[0] + span[0] * unit[i]; world[3 * q + 1] = origin[1] + span[1] * unit[i + 1]; world[3 * q + 2] = origin[2] + span[2] * unit[i + 2];
  }
  return { world, values: sorted, peakT };
}
