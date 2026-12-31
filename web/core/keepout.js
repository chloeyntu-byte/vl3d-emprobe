// Magnetic keep-out check: what sees more than a |B| threshold inside the field
// regions of the coils, as a tree of modules (or a flat list of devices or nets).
//
//   packLayout()   page: the layout as typed arrays, once per layout, in slices
//   keepOutCheck() worker: samples the field on every shape and groups the hits
//   openRows()     page: the rows of the table for the modules that are open
//
// Pure computation (no DOM, no three.js).
import { MU0, sampleVolume, insideVolume, pointInRings, shapesTouch, bboxOverlap } from './em-core.js';
import { excludedShape, footprintBBox, isAxisAlignedRectangle, shapeFootprints } from './footprints.js';

const ACTIVE_DEVICE = /^(mos|nmos|pmos|fet|finfet|bipolar|bjt|npn|pnp|diode|varactor|transistor)/i;
const ACTIVE_SEMANTIC = new Set(['poly', 'active', 'diffusion', 'diff', 'contact', 'gate']);
const CUT_SEMANTIC = /^(via|contact|cut)/;
const NOT_A_DEVICE = new Set(['', 'geometry', 'module', 'unknown']);
const upper = (value) => String(value || '').trim().toUpperCase();
const semanticOf = (layer) => String(layer?.kind || layer?.semantic || '').toLowerCase();

// Threshold in tesla from { kind: 'dB' (relative to peakT) | 'T' | 'A/m', value }.
export function resolveThresholdT(threshold, peakT) {
  const kind = threshold?.kind || 'dB';
  const value = Number(threshold?.value);
  if (!Number.isFinite(value)) return NaN;
  if (kind === 'T') return value;
  if (kind === 'A/m') return value * MU0;
  return peakT * 10 ** (-Math.abs(value) / 20);
}

class Names {
  constructor() { this.list = []; this.ids = new Map(); }

  id(name) {
    let id = this.ids.get(name);
    if (id === undefined) { id = this.list.length; this.list.push(name); this.ids.set(name, id); }
    return id;
  }
}

// The layout as plain arrays. `pause()` is awaited between slices of work (it may throw to stop).
// Shapes of via cells and other drawing aids (deviceScopes kind 'geometry') count for the module
// that contains them. Strings travel joined: copying one long string to the worker takes no time.
export async function packLayout({ shapes, deviceScopes = {} }, pause = async () => {}) {
  const n = shapes.length;
  const box = new Float32Array(4 * n); const layer = new Uint16Array(n); const module = new Int32Array(n).fill(-1);
  const device = new Int32Array(n).fill(-1); const net = new Int32Array(n).fill(-1); const ringOf = new Int32Array(n).fill(-1);
  const layers = new Names(); const modules = new Names(); const devices = new Names(); const nets = new Names();
  const kinds = []; const rings = []; const paths = new Map();
  const place = (path) => { // hierarchy path -> [module, device]
    let known = paths.get(path);
    if (known) return known;
    let end = path.length; let dev = -1;
    for (let cut = path.indexOf('/'); ; cut = path.indexOf('/', cut + 1)) {
      const prefix = cut < 0 ? path : path.slice(0, cut);
      const kind = String(deviceScopes[prefix]?.kind || '');
      if (kind === 'geometry') { end = Math.max(0, prefix.lastIndexOf('/')); break; }
      if (dev < 0 && !NOT_A_DEVICE.has(kind)) { dev = devices.id(prefix); kinds[dev] = kind; }
      if (cut < 0) break;
    }
    known = [modules.id(path.slice(0, end)), dev];
    paths.set(path, known);
    return known;
  };
  for (let i = 0; i < n; i += 1) {
    if ((i & 511) === 511) await pause(i / n);
    const s = shapes[i];
    if (excludedShape(s)) continue;
    let b = s.bbox;
    if (s.type !== 'rect') {
      let outline = [];
      try { outline = shapeFootprints(s); } catch { outline = []; }
      if (!outline.length) continue;
      if (outline.length > 1 || s.holes?.length || !isAxisAlignedRectangle(outline[0])) { ringOf[i] = rings.length; rings.push([outline, s.holes || []]); }
      if (!b || outline.length === 1) b = footprintBBox(outline[0]);
    }
    if (!b) continue;
    box[4 * i] = b.min[0]; box[4 * i + 1] = b.min[1]; box[4 * i + 2] = b.max[0]; box[4 * i + 3] = b.max[1];
    layer[i] = layers.id(upper(s.layer));
    [module[i], device[i]] = place(String(s.hierPath || ''));
    if (s.net || s.netKey) net[i] = nets.id(`${s.netKey || `${s.hierPath || ''}::${s.net}`}\t${s.net || s.netKey}`);
  }
  return {
    count: n, box, layer, module, device, net, ringOf, rings,
    layers: layers.list.join('\n'), modules: modules.list.join('\n'), devices: devices.list.map((d, k) => `${d}\t${kinds[k]}`).join('\n'), nets: nets.list.join('\n'),
  };
}

const split = (text) => (text === '' ? [''] : text.split('\n'));

// layout: packLayout(); regions: [{ spec, magnitude }] (|B| in tesla per node); layers: the stack;
// coils: [{ center, bbox, module, shapeIndices }]; shields: shape indices of conductors that belong to a
// passive module without being a winding.
// filters: { activeOnly, ignoreGuardRings, ignoreCoilLeads, ignoreShields, layers:[names] }
// -> { nodes, root, hits:{ index, value }, thresholdT, checked }. nodes in depth-first order; the hits
// of a node and everything below it are hits[first .. last). parent -1 for the top rows.
export function keepOutCheck({ layout, regions, layers, coils = [], shields = [], thresholdT, groupBy = 'module', filters = {} }, onProgress = () => {}) {
  const byName = new Map(layers.map((l) => [upper(l.name), l]));
  const layerNames = split(layout.layers);
  const stack = layerNames.map((name) => {
    const l = byName.get(name); const semantic = semanticOf(l);
    const z = l ? [Number(l.zBottomUm), Number(l.zTopUm)] : null;
    return { z: z && z.every(Number.isFinite) ? z : null, active: ACTIVE_SEMANTIC.has(semantic), cut: CUT_SEMANTIC.test(semantic) };
  });
  const wanted = filters.layers?.length ? new Set(filters.layers.map(upper)) : null;
  const moduleNames = split(layout.modules);
  const deviceNames = split(layout.devices).map((line) => line.split('\t'));
  const activeDevice = deviceNames.map(([, kind]) => ACTIVE_DEVICE.test(kind || ''));
  const { box } = layout;
  const boxOf = (i) => ({ min: [box[4 * i], box[4 * i + 1]], max: [box[4 * i + 2], box[4 * i + 3]] });
  const outline = (i) => (layout.ringOf[i] >= 0 ? { bbox: boxOf(i), footprints: layout.rings[layout.ringOf[i]][0], holes: layout.rings[layout.ringOf[i]][1] }
    : { bbox: boxOf(i), footprints: [[[box[4 * i], box[4 * i + 1]], [box[4 * i + 2], box[4 * i + 1]], [box[4 * i + 2], box[4 * i + 3]], [box[4 * i], box[4 * i + 3]]]] });
  const own = new Uint8Array(layout.count);
  const coilShapes = [];
  for (const coil of coils) for (const i of coil.shapeIndices) { own[i] = 1; const { z } = stack[layout.layer[i]]; if (z && layout.module[i] >= 0) coilShapes.push({ i, z, box: boxOf(i) }); }
  if (filters.ignoreShields) for (const i of shields) own[i] = 1;
  const areas = regions.map(({ spec, magnitude }) => ({ spec, magnitude, step: Math.min(spec.xs[1] - spec.xs[0], spec.ys[1] - spec.ys[0]), x0: spec.xs[0], x1: spec.xs.at(-1), y0: spec.ys[0], y1: spec.ys.at(-1) }));

  // 1. |B| on every shape. Small ones (most of a layout) need one sample: the field cannot change within them.
  const hit = { index: [], value: [], at: [] };
  let checked = 0;
  for (let i = 0; i < layout.count; i += 1) {
    if ((i & 4095) === 0) onProgress(i / layout.count);
    if (own[i] || layout.module[i] < 0) continue;
    const { z, active } = stack[layout.layer[i]];
    if (!z || (wanted && !wanted.has(layerNames[layout.layer[i]]))) continue;
    if (filters.activeOnly && !active && !(layout.device[i] >= 0 && activeDevice[layout.device[i]])) continue;
    const x0 = box[4 * i]; const y0 = box[4 * i + 1]; const x1 = box[4 * i + 2]; const y1 = box[4 * i + 3];
    let peak = 0; let at = null; let seen = false;
    for (const area of areas) {
      if (x1 < area.x0 || x0 > area.x1 || y1 < area.y0 || y0 > area.y1) continue;
      const heights = z[1] - z[0] > 0.5 ? [z[0], z[1]] : [0.5 * (z[0] + z[1])];
      const look = (x, y) => {
        for (const h of heights) {
          if (!insideVolume(area.spec, x, y, h)) continue;
          seen = true;
          const v = sampleVolume(area.spec, area.magnitude, x, y, h);
          if (v > peak) { peak = v; at = [x, y, h]; }
        }
      };
      if (layout.ringOf[i] >= 0) {
        for (const ring of layout.rings[layout.ringOf[i]].flat()) for (let k = 0; k < ring.length; k += 1) {
          const p = ring[k]; const q = ring[(k + 1) % ring.length];
          const parts = Math.min(64, Math.max(1, Math.ceil(Math.hypot(q[0] - p[0], q[1] - p[1]) / area.step)));
          for (let m = 0; m < parts; m += 1) look(p[0] + ((q[0] - p[0]) * m) / parts, p[1] + ((q[1] - p[1]) * m) / parts);
        }
      } else {
        // only the part inside the region
        const a0 = Math.max(x0, area.x0); const a1 = Math.min(x1, area.x1); const b0 = Math.max(y0, area.y0); const b1 = Math.min(y1, area.y1);
        const nx = a1 - a0 < 0.5 * area.step ? 0 : Math.min(48, Math.ceil((a1 - a0) / area.step)); const ny = b1 - b0 < 0.5 * area.step ? 0 : Math.min(48, Math.ceil((b1 - b0) / area.step));
        for (let u = 0; u <= nx; u += 1) for (let v = 0; v <= ny; v += 1) look(nx ? a0 + ((a1 - a0) * u) / nx : 0.5 * (a0 + a1), ny ? b0 + ((b1 - b0) * v) / ny : 0.5 * (b0 + b1));
      }
    }
    if (!seen) continue;
    checked += 1;
    if (peak < thresholdT) continue;
    if (filters.ignoreCoilLeads) { // conductors that touch a winding directly
      const mine = boxOf(i);
      if (coilShapes.some((c) => Math.max(c.z[0], z[0]) <= Math.min(c.z[1], z[1]) + 1e-6 && bboxOverlap(c.box, mine, 1e-6) && shapesTouch(outline(c.i), outline(i)))) continue;
    }
    hit.index.push(i); hit.value.push(peak); hit.at.push(at);
  }

  // 2. Guard rings: the shapes of one module that surround a coil without covering its middle.
  const total = hit.index.length;
  const ringModules = new Set();
  {
    const around = new Map();
    for (let h = 0; h < total; h += 1) {
      const i = hit.index[h]; const key = layout.module[i];
      let g = around.get(key);
      if (!g) { g = { b: [Infinity, Infinity, -Infinity, -Infinity], covers: false }; around.set(key, g); }
      g.b[0] = Math.min(g.b[0], box[4 * i]); g.b[1] = Math.min(g.b[1], box[4 * i + 1]); g.b[2] = Math.max(g.b[2], box[4 * i + 2]); g.b[3] = Math.max(g.b[3], box[4 * i + 3]);
      if (!g.covers) g.covers = coils.some(({ center: [x, y] }) => box[4 * i] <= x && x <= box[4 * i + 2] && box[4 * i + 1] <= y && y <= box[4 * i + 3] && (layout.ringOf[i] < 0 || pointInRings(layout.rings[layout.ringOf[i]].flat(), x, y)));
    }
    for (const [key, { b, covers }] of around) if (!covers && coils.some((c) => b[0] < c.bbox.min[0] && b[1] < c.bbox.min[1] && b[2] > c.bbox.max[0] && b[3] > c.bbox.max[1])) ringModules.add(key);
  }

  // 3. The tree.
  const nodes = new Map();
  const nodeOf = (path, parent, extra = {}) => {
    let node = nodes.get(path);
    if (!node) {
      node = { path, name: path.slice(path.lastIndexOf('/') + 1) || '(top)', parent, children: [], hits: [], maxB: 0, at: null, count: 0, away: Infinity, layers: new Set(), nets: new Set(), active: false, ring: 0, box: [Infinity, Infinity, -Infinity, -Infinity], ...extra };
      nodes.set(path, node);
      if (parent) parent.children.push(node);
    }
    return node;
  };
  const moduleNode = (path) => {
    if (nodes.has(path)) return nodes.get(path);
    const cut = path.lastIndexOf('/');
    return nodeOf(path, cut >= 0 ? moduleNode(path.slice(0, cut)) : null);
  };
  const netNames = split(layout.nets);
  for (let h = 0; h < total; h += 1) {
    const i = hit.index[h];
    if (filters.ignoreGuardRings && ringModules.has(layout.module[i])) continue;
    let node;
    if (groupBy === 'net') { if (layout.net[i] < 0) continue; const [key, name] = netNames[layout.net[i]].split('\t'); node = nodeOf(key, null, { name }); }
    else if (groupBy === 'device') { if (layout.device[i] < 0) continue; const [path, kind] = deviceNames[layout.device[i]]; node = nodeOf(path, null, { kind }); }
    else node = moduleNode(moduleNames[layout.module[i]]);
    node.hits.push(h);
    const { z } = stack[layout.layer[i]];
    let away = Infinity;
    for (const c of coilShapes) {
      const dx = Math.max(0, box[4 * i] - c.box.max[0], c.box.min[0] - box[4 * i + 2]); if (dx >= away) continue;
      const dy = Math.max(0, box[4 * i + 1] - c.box.max[1], c.box.min[1] - box[4 * i + 3]); if (dy >= away) continue;
      away = Math.min(away, Math.hypot(dx, dy, Math.max(0, z[0] - c.z[1], c.z[0] - z[1])));
    }
    node.count += 1; node.away = Math.min(node.away, away); node.layers.add(layout.layer[i]);
    if (layout.net[i] >= 0 && node.nets.size < 8) node.nets.add(netNames[layout.net[i]].split('\t')[1]);
    if (hit.value[h] > node.maxB) { node.maxB = hit.value[h]; node.at = hit.at[h]; }
    if (stack[layout.layer[i]].active || (layout.device[i] >= 0 && activeDevice[layout.device[i]])) node.active = true;
    if (ringModules.has(layout.module[i])) node.ring += 1;
    const b = node.box; b[0] = Math.min(b[0], box[4 * i]); b[1] = Math.min(b[1], box[4 * i + 1]); b[2] = Math.max(b[2], box[4 * i + 2]); b[3] = Math.max(b[3], box[4 * i + 3]);
  }
  const merge = (into, node) => {
    into.count += node.count; into.away = Math.min(into.away, node.away); into.active ||= node.active; into.ring += node.ring;
    if (node.maxB > into.maxB) { into.maxB = node.maxB; into.at = node.at; }
    for (const l of node.layers) into.layers.add(l); for (const x of node.nets) if (into.nets.size < 8) into.nets.add(x);
    for (let k = 0; k < 2; k += 1) { into.box[k] = Math.min(into.box[k], node.box[k]); into.box[2 + k] = Math.max(into.box[2 + k], node.box[2 + k]); }
  };
  // Depth first: a small leaf of cuts and their pads (a via cell of a stream import, which has no device
  // data) goes into its parent; then every node takes in what is below it.
  const viaCell = (node) => !node.children.length && node.count <= 64 && node.layers.size <= 3 && !node.active && [...node.layers].some((l) => stack[l].cut) && Math.max(node.box[2] - node.box[0], node.box[3] - node.box[1]) < 10;
  const out = []; const order = [];
  const finish = (node) => {
    const kept = [];
    for (const child of node.children) { if (viaCell(child)) { for (const h of child.hits) node.hits.push(h); merge(node, child); } else kept.push(child); }
    const inside = node.count; const ownAway = node.away; // its own shapes, without the modules below
    const first = order.length;
    const id = out.length;
    out.push(null);
    for (const h of node.hits) order.push(h);
    for (const child of kept) { child.parentId = id; merge(node, finish(child)); }
    out[id] = {
      path: node.path, name: node.name, parent: node.parentId ?? -1, kind: node.kind || '', maxB: node.maxB, at: node.at, count: node.count, own: inside, minDistanceUm: node.away, ownAwayUm: ownAway,
      layers: [...node.layers].map((l) => layerNames[l]).sort(), nets: [...node.nets].sort(), active: node.active, guardRing: node.ring > 0 && node.ring === node.count, bbox: node.box, first, ownEnd: first + node.hits.length, last: order.length,
    };
    return node;
  };
  for (const node of [...nodes.values()]) if (!node.parent && (node.count || node.children.length)) finish(node);
  onProgress(1);
  return { nodes: out, groupBy, hits: { index: Int32Array.from(order, (h) => hit.index[h]), value: Float32Array.from(order, (h) => hit.value[h]) }, thresholdT, checked };
}

// The modules that are open at first: down to the level next to the coils and one below, so the list
// shows the coils' neighbours and their parts. coils: [{ module }] (hierarchy paths).
export function openAtFirst(result, coils) {
  if (result.groupBy !== 'module') return new Set();
  const parents = coils.map((c) => String(c.module || '').split('/').slice(0, -1));
  let common = parents[0] || [];
  for (const p of parents) { let k = 0; while (k < common.length && common[k] === p[k]) k += 1; common = common.slice(0, k); }
  const base = common.join('/');
  const open = new Set();
  for (const node of result.nodes) {
    const isAbove = base === node.path || base.startsWith(`${node.path}/`) || node.path === '';
    const parent = node.path.slice(0, Math.max(0, node.path.lastIndexOf('/')));
    if (isAbove || (parent === base && node.path !== base)) open.add(node.path);
  }
  return open;
}

// Table rows, strongest first at every level. An open module is replaced by its children, plus one row
// for what is drawn in the module itself.
export function openRows(result, open, { search = '' } = {}) {
  const children = new Map();
  result.nodes.forEach((node, id) => { if (!children.has(node.parent)) children.set(node.parent, []); children.get(node.parent).push(id); });
  const rows = [];
  const visit = (id) => {
    const node = result.nodes[id]; const below = children.get(id) || [];
    if (!below.length || !open.has(node.path)) { rows.push({ ...node, key: node.path || '(top)', scope: node.path || '(top)', shapeCount: node.count, closed: below.length > 0, from: node.first, to: node.last }); return; }
    if (node.own) {
      let maxB = 0; for (let h = node.first; h < node.ownEnd; h += 1) maxB = Math.max(maxB, result.hits.value[h]);
      rows.push({ ...node, key: `${node.path}/.`, scope: node.path || '(top)', name: `${node.name}, own shapes`, ownOnly: true, maxB, at: maxB === node.maxB ? node.at : null, minDistanceUm: node.ownAwayUm, shapeCount: node.own, closed: false, from: node.first, to: node.ownEnd });
    }
    below.forEach(visit);
  };
  (children.get(-1) || []).forEach(visit);
  const needle = search.trim().toLowerCase();
  return rows.filter((r) => !needle || [r.scope, ...r.nets].some((t) => t.toLowerCase().includes(needle))).sort((a, b) => b.maxB - a.maxB || a.scope.localeCompare(b.scope));
}

// Shapes and |B| values of a row, for colouring.
export const rowShapes = (result, row) => ({ indices: Array.from(result.hits.index.subarray(row.from, row.to)), values: Array.from(result.hits.value.subarray(row.from, row.to)) });

const csvCell = (value) => {
  const text = String(value ?? '');
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
};

// CSV with |B| in the chosen unit ('T', 'mT', 'uT' or 'A/m').
export function keepOutCsv(result, rows, { unit = 'uT', context = {} } = {}) {
  const scale = unit === 'A/m' ? 1 / MU0 : unit === 'mT' ? 1e3 : unit === 'T' ? 1 : 1e6;
  const header = ['scope', 'part', 'deviceKind', `maxB_${unit.replace('/', 'per')}`, 'shapes', 'minDistanceUm', 'x', 'y', 'zUm', 'layers', 'nets', 'flags', 'active'];
  const lines = [];
  for (const [key, value] of Object.entries(context)) lines.push(`# ${key}: ${value}`);
  lines.push(`# threshold_${unit.replace('/', 'per')}: ${(result.thresholdT * scale).toPrecision(4)}`);
  lines.push(header.join(','));
  for (const e of rows) {
    lines.push([e.scope, e.ownOnly ? 'own shapes' : 'all', e.kind, (e.maxB * scale).toPrecision(4), e.shapeCount,
      Number.isFinite(e.minDistanceUm) ? e.minDistanceUm.toFixed(2) : '', ...[0, 1, 2].map((k) => e.at?.[k].toFixed(3) ?? ''),
      e.layers.join(' '), e.nets.join(' '), e.guardRing ? 'guard-ring' : '', e.active ? 'yes' : 'no'].map(csvCell).join(','));
  }
  return `${lines.join('\n')}\n`;
}

export function keepOutJson(result, rows, context = {}) {
  return JSON.stringify({
    schema: 'vl3d.em-keepout.v2', ...context, thresholdT: result.thresholdT, checkedShapes: result.checked, groupBy: result.groupBy,
    entries: rows.map((row) => ({
      scope: row.scope, ownShapesOnly: !!row.ownOnly, deviceKind: row.kind, maxB: row.maxB, at: row.at, shapeCount: row.shapeCount, minDistanceUm: row.minDistanceUm,
      layers: row.layers, nets: row.nets, active: row.active, guardRing: row.guardRing, shapeIndices: rowShapes(result, row).indices,
    })),
  }, null, 1);
}
