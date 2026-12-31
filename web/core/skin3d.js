// Three-dimensional skin-depth picture of the thick-metal windings.
//
// A winding is broken into straight runs (pairs of facing outline edges). In a
// run of width w and thickness t carrying current at frequency f, current flows
// in a shell of depth delta under all four faces; what is left in the middle is
// the non-conducting core (w - 2 delta) x (t - 2 delta). With w <= 2 delta or
// t <= 2 delta there is no core. This is the delta-shell approximation: no
// proximity effect between turns, no crowding towards the inner edge.
//
// Pure computation (no DOM, no three.js). Lengths in um.

const COS_PARALLEL = Math.cos((3 * Math.PI) / 180);
const MAX_EDGES = 6000; // per outline; larger ones are skipped (pair search is quadratic)

// Shares of one rectangular conductor.
//   widthShare  2 delta / w (at most 1): part of the width that carries current
//   heightShare 2 delta / t (at most 1)
//   areaShare   1 - (w - 2 delta)(t - 2 delta) / (w t): conducting part of the section
//   racOverRdc  1 / areaShare
export function skinOfSection(widthUm, thicknessUm, deltaUm) {
  const w = Number(widthUm); const t = Number(thicknessUm); const d = Number(deltaUm);
  if (!(w > 0) || !(t > 0)) return null;
  if (!Number.isFinite(d)) return { widthShare: 1, heightShare: 1, areaShare: 1, racOverRdc: 1, coreWidthUm: 0, coreHeightUm: 0 };
  const coreW = Math.max(0, w - 2 * d); const coreT = Math.max(0, t - 2 * d);
  const hasCore = coreW > 0 && coreT > 0;
  const areaShare = 1 - (coreW * coreT) / (w * t);
  return {
    widthShare: Math.min(1, (2 * d) / w), heightShare: Math.min(1, (2 * d) / t), areaShare, racOverRdc: 1 / areaShare,
    coreWidthUm: hasCore ? coreW : 0, coreHeightUm: hasCore ? coreT : 0,
  };
}

function signedArea(ring) {
  let a = 0;
  for (let i = 0; i < ring.length; i += 1) { const p = ring[i]; const q = ring[(i + 1) % ring.length]; a += p[0] * q[1] - q[0] * p[1]; }
  return a / 2;
}

const lerp = (p, q, f) => [p[0] + (q[0] - p[0]) * f, p[1] + (q[1] - p[1]) * f];

function crosses(p, q, a, b) {
  const side = (u, v, x) => (v[0] - u[0]) * (x[1] - u[1]) - (v[1] - u[1]) * (x[0] - u[0]);
  return side(a, b, p) * side(a, b, q) < 0 && side(p, q, a) * side(p, q, b) < 0;
}

// Outline edges with the metal on their left (outer rings counter-clockwise, holes clockwise).
function outlineEdges(shape) {
  const edges = [];
  const add = (ring, hole) => {
    const points = ring.filter((p, i) => { const q = ring[(i + 1) % ring.length]; return Math.hypot(p[0] - q[0], p[1] - q[1]) > 1e-6; });
    if (points.length < 3) return;
    if ((signedArea(points) < 0) !== hole) points.reverse();
    const base = edges.length; const n = points.length;
    for (let i = 0; i < n; i += 1) {
      const p = points[i]; const q = points[(i + 1) % n];
      const length = Math.hypot(q[0] - p[0], q[1] - p[1]);
      edges.push({ p, q, length, ux: (q[0] - p[0]) / length, uy: (q[1] - p[1]) / length, prev: base + ((i - 1 + n) % n), next: base + ((i + 1) % n) });
    }
  };
  for (const ring of shape.footprints || []) add([...ring], false);
  for (const ring of shape.holes || []) add([...ring], true);
  return edges;
}

// Straight runs of one shape: [{ layer, index, widthUm, lengthUm, a:[p0,p1], b:[q0,q1] }].
// a and b are the two long sides in the same direction; their ends meet on the
// mitre line at a bend, so neighbouring runs join without a gap.
function runsOfShape(shape) {
  const edges = outlineEdges(shape);
  if (edges.length < 3 || edges.length > MAX_EDGES) return [];
  const candidates = [];
  for (let i = 0; i < edges.length; i += 1) {
    const e = edges[i];
    for (let j = i + 1; j < edges.length; j += 1) {
      const f = edges[j];
      if (e.ux * f.ux + e.uy * f.uy > -COS_PARALLEL) continue;
      const along = (p) => (p[0] - e.p[0]) * e.ux + (p[1] - e.p[1]) * e.uy;
      const across = (p) => (p[1] - e.p[1]) * e.ux - (p[0] - e.p[0]) * e.uy;
      const f0 = along(f.q); const f1 = along(f.p);
      const lo = Math.max(0, f0); const hi = Math.min(e.length, f1);
      if (hi - lo <= 0.3 * Math.min(e.length, f.length)) continue;
      const width = 0.5 * (across(f.p) + across(f.q));
      if (width <= 1e-6) continue;
      const length = hi - lo;
      // Short pieces count only where the outline continues in nearly the same direction (a bend
      // or an arc); a stub that is wider than long is not a run.
      const bend = (k) => edges[k].ux * e.ux + edges[k].uy * e.uy > 0.6;
      const smooth = bend(e.prev) && bend(e.next);
      if (length < width && !(smooth && length > 0.02 * width)) continue;
      // Ends: on the mitre line when both sides end at the same bend, else a square cut.
      const at = (s) => [e.p[0] + e.ux * s, e.p[1] + e.uy * s];
      const opposite = (s) => { const u = (s - f0) / (f1 - f0); return lerp(f.q, f.p, u); };
      const near = 1.05 * width;
      const [a0, b0] = Math.abs(f0) <= near && f0 !== 0 ? [0, f0] : [lo, lo];
      const [a1, b1] = Math.abs(f1 - e.length) <= near ? [e.length, f1] : [hi, hi];
      const mid = 0.5 * (lo + hi);
      candidates.push({ i, j, width, length: 0.5 * (a1 - a0 + b1 - b0), a: [at(a0), at(a1)], b: [opposite(b0), opposite(b1)], probe: [at(mid), opposite(mid)] });
    }
  }
  // Long thin pairs first; a pair must see across the metal (no other edge between).
  candidates.sort((p, q) => q.length / q.width - p.length / p.width);
  const accepted = [];
  for (const c of candidates) {
    const p = lerp(c.probe[0], c.probe[1], 1e-3); const q = lerp(c.probe[0], c.probe[1], 1 - 1e-3);
    if (edges.some((e, k) => k !== c.i && k !== c.j && crosses(p, q, e.p, e.q))) continue;
    const centre = lerp(p, q, 0.5);
    if (accepted.some((r) => insideQuad(r, centre))) continue;
    accepted.push(c);
  }
  return accepted.map((c) => ({ layer: shape.layer, index: shape.index, widthUm: c.width, lengthUm: c.length, a: c.a, b: c.b }));
}

function insideQuad(run, [x, y]) {
  const ring = [run.a[0], run.a[1], run.b[1], run.b[0]];
  let inside = false;
  for (let i = 0, j = 3; i < 4; j = i, i += 1) {
    const [xi, yi] = ring[i]; const [xj, yj] = ring[j];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

const quadCentre = (run) => [0.25 * (run.a[0][0] + run.a[1][0] + run.b[0][0] + run.b[1][0]), 0.25 * (run.a[0][1] + run.a[1][1] + run.b[0][1] + run.b[1][1])];

// Straight runs of a winding's shapes on the given layers (names, any case).
// Collinear pieces that touch (a trace drawn in several shapes) become one run;
// a run covered by another one on the same layer (a trace drawn twice) is dropped.
export function straightRuns(shapes, layerNames) {
  const wanted = new Set(layerNames.map((name) => String(name).toUpperCase()));
  const lines = new Map();
  for (const shape of shapes) {
    if (!wanted.has(String(shape.layer).toUpperCase())) continue;
    for (const run of runsOfShape(shape)) {
      // Direction in the upper half plane, so both drawing senses give one key.
      let dx = run.a[1][0] - run.a[0][0]; let dy = run.a[1][1] - run.a[0][1];
      const norm = Math.hypot(dx, dy) || 1; dx /= norm; dy /= norm;
      if (dy < -1e-6 || (Math.abs(dy) <= 1e-6 && dx < 0)) {
        dx = -dx; dy = -dy;
        [run.a, run.b] = [[run.b[1], run.b[0]], [run.a[1], run.a[0]]];
      }
      const c = quadCentre(run);
      const offset = c[1] * dx - c[0] * dy;
      run.s = [Math.min(run.a[0][0] * dx + run.a[0][1] * dy, run.b[0][0] * dx + run.b[0][1] * dy), Math.max(run.a[1][0] * dx + run.a[1][1] * dy, run.b[1][0] * dx + run.b[1][1] * dy)];
      const key = `${String(run.layer).toUpperCase()}|${Math.round(Math.atan2(dy, dx) * 200)}|${Math.round(offset * 100)}|${Math.round(run.widthUm * 100)}`;
      if (!lines.has(key)) lines.set(key, []);
      lines.get(key).push(run);
    }
  }
  const runs = [];
  for (const list of lines.values()) {
    list.sort((p, q) => p.s[0] - q.s[0]);
    let current = null;
    for (const run of list) {
      if (current && run.s[0] <= current.s[1] + 1e-3) {
        if (run.s[1] > current.s[1]) {
          current.a = [current.a[0], run.a[1]]; current.b = [current.b[0], run.b[1]]; current.s[1] = run.s[1];
        }
        continue;
      }
      current = { ...run, s: [...run.s] };
      runs.push(current);
    }
  }
  const kept = [];
  const byLayer = new Map();
  for (const run of runs.sort((p, q) => q.widthUm * (q.s[1] - q.s[0]) - p.widthUm * (p.s[1] - p.s[0]))) {
    const layer = String(run.layer).toUpperCase();
    if (!byLayer.has(layer)) byLayer.set(layer, []);
    const same = byLayer.get(layer);
    if (same.some((other) => insideQuad(other, quadCentre(run)))) continue;
    same.push(run);
    kept.push({
      layer: run.layer, index: run.index, widthUm: run.widthUm, a: run.a, b: run.b, centre: quadCentre(run),
      lengthUm: 0.5 * (Math.hypot(run.a[1][0] - run.a[0][0], run.a[1][1] - run.a[0][1]) + Math.hypot(run.b[1][0] - run.b[0][0], run.b[1][1] - run.b[0][1])),
    });
  }
  return kept;
}

// Table rows: one per layer and line width (rounded to 1 %, at least 0.01 um), thickest metal and longest first.
// `layerOf(name)` -> { name, thicknessUm, zTopUm, sigma, deltaUm, assumed }.
export function skinGroups(runs, layerOf) {
  const groups = new Map();
  for (const run of runs) {
    const layer = layerOf(run.layer);
    if (!layer) continue;
    const step = Math.max(0.01, 10 ** Math.floor(Math.log10(run.widthUm)) * 0.01);
    const width = Math.round(run.widthUm / step) * step;
    const key = `${layer.name}|${width.toFixed(3)}`;
    let group = groups.get(key);
    if (!group) {
      group = { key, layer: layer.name, widthUm: width, thicknessUm: layer.thicknessUm, zTopUm: layer.zTopUm, drawnTopUm: layer.drawnTopUm ?? layer.zTopUm, deltaUm: layer.deltaUm, assumed: !!layer.assumed, approximate: !!layer.approximate, lengthUm: 0, count: 0, runs: [], ...skinOfSection(width, layer.thicknessUm, layer.deltaUm) };
      groups.set(key, group);
    }
    group.lengthUm += run.lengthUm; group.count += 1; group.runs.push(run);
  }
  return [...groups.values()].sort((p, q) => q.zTopUm - p.zTopUm || q.lengthUm - p.lengthUm);
}

// R_ac/R_dc of the runs in series, weighted by their own DC resistance. Only the thick-metal runs
// are known; `coverage` of the full R_dc is up to the caller.
export function seriesRatio(runs, layerOf) {
  let dc = 0; let ac = 0;
  for (const run of runs) {
    const layer = layerOf(run.layer);
    if (!layer || !(layer.sigma > 0)) continue;
    const skin = skinOfSection(run.widthUm, layer.thicknessUm, layer.deltaUm);
    const r = run.lengthUm / (layer.sigma * 1e-6 * run.widthUm * layer.thicknessUm); // S/m -> S/um
    dc += r; ac += r * skin.racOverRdc;
  }
  return { rdcOhm: dc, racOhm: ac, ratio: dc > 0 ? ac / dc : 1 };
}

// Corner points of a run's conductor and core in layout coordinates, at the heights the viewer draws.
//   outer: { ring: [4 points], z0, z1 };  core: the same inset by delta, or null.
export function runSolids(run, layer) {
  const z0 = layer.drawnBottomUm ?? layer.zBottomUm; const z1 = layer.drawnTopUm ?? layer.zTopUm;
  const outer = { ring: [run.a[0], run.a[1], run.b[1], run.b[0]], z0, z1 };
  const skin = skinOfSection(run.widthUm, layer.thicknessUm, layer.deltaUm);
  if (!(skin.coreWidthUm > 0)) return { outer, core: null, skin };
  const f = layer.deltaUm / run.widthUm;
  const rise = (layer.deltaUm / layer.thicknessUm) * (z1 - z0); // the same share of the thickness as drawn
  const inset = (p, q) => [lerp(p, q, f), lerp(p, q, 1 - f)];
  const [a0, b0] = inset(run.a[0], run.b[0]); const [a1, b1] = inset(run.a[1], run.b[1]);
  return { outer, core: { ring: [a0, a1, b1, b0], z0: z0 + rise, z1: z1 - rise }, skin };
}
