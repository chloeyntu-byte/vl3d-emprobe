// Middle, size and turns of a winding from its drawn metal. The middle is the
// middle of the opening the winding goes around, not of its bounding box: leads
// and supply taps can be longer than the coil itself.
import { rasterizeShape } from './em-core.js';

const DIRECTIONS = 48;

// shapes: [{ layer, footprints, holes }]; layerNames: the layers to look at (thickest first; the
// first one with an opening counts). -> { center:[x, y], innerUm, outerUm, turns } or null.
export function coilShape(shapes, layerNames) {
  for (const name of layerNames) {
    const found = shapeOnLayer(shapes.filter((s) => String(s.layer).toUpperCase() === String(name).toUpperCase()));
    if (found) return found;
  }
  return shapeOnLayer(shapes);
}

function shapeOnLayer(shapes) {
  const min = [Infinity, Infinity]; const max = [-Infinity, -Infinity];
  for (const s of shapes) for (const ring of s.footprints || []) for (const p of ring) for (let a = 0; a < 2; a += 1) { if (p[a] < min[a]) min[a] = p[a]; if (p[a] > max[a]) max[a] = p[a]; }
  const w = max[0] - min[0]; const l = max[1] - min[1];
  if (!(Math.max(w, l) > 0)) return null;
  const h = Math.max(Math.max(w, l) / 320, 1e-3);
  const grid = { x0: min[0] - h, y0: min[1] - h, h, nx: Math.ceil(w / h) + 3, ny: Math.ceil(l / h) + 3 };
  const metal = new Uint8Array(grid.nx * grid.ny);
  for (const shape of shapes) rasterizeShape(shape, grid, (c) => { metal[c] = 1; });

  const at = (x, y) => { const i = Math.floor((x - grid.x0) / h); const j = Math.floor((y - grid.y0) / h); return i < 0 || j < 0 || i >= grid.nx || j >= grid.ny ? -1 : metal[j * grid.nx + i]; };
  // Distance to the first metal and number of metal crossings along every direction.
  const look = (x, y) => {
    let hits = 0; let nearest = Infinity; let sum = 0; const first = []; const last = []; const crossings = [];
    for (let k = 0; k < DIRECTIONS; k += 1) {
      const dx = Math.cos((2 * Math.PI * (k + 0.5)) / DIRECTIONS); const dy = Math.sin((2 * Math.PI * (k + 0.5)) / DIRECTIONS);
      let inside = false; let from = -1; let to = -1; let count = 0;
      for (let d = 0.5 * h; ; d += h) {
        const m = at(x + dx * d, y + dy * d);
        if (m < 0) break;
        if (m && !inside) { count += 1; if (from < 0) from = d; }
        if (m) to = d;
        inside = m === 1;
      }
      if (from >= 0) { hits += 1; sum += from; if (from < nearest) nearest = from; first.push(from); last.push(to); crossings.push(count); }
    }
    return { hits, nearest, first, last, crossings, mean: hits ? sum / hits : 0 };
  };
  // Middle of the opening: surrounded by metal in most directions, as far from it as possible.
  const score = (view) => (view.hits >= 0.75 * DIRECTIONS ? view.nearest : 0);
  let best = null; let step = Math.max(w, l) / 24;
  for (let y = min[1] + step / 2; y < max[1]; y += step) for (let x = min[0] + step / 2; x < max[0]; x += step) {
    if (at(x, y) !== 0) continue;
    const s = score(look(x, y));
    if (s > 0 && (!best || s > best.s)) best = { x, y, s };
  }
  if (!best) return null;
  while (step > h) {
    step /= 2;
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]]) {
      const x = best.x + dx * step; const y = best.y + dy * step;
      const s = at(x, y) === 0 ? score(look(x, y)) : 0;
      if (s > best.s) best = { x, y, s };
    }
  }
  const view = look(best.x, best.y);
  const median = (list) => { const v = [...list].sort((a, b) => a - b); return v[v.length >> 1] || 0; };
  return { center: [best.x, best.y], innerUm: 2 * view.nearest, outerUm: 2 * median(view.last), turns: median(view.crossings) };
}
