// The passive devices, from the engine's api.passives, as EMprobe uses them: one
// record per winding:
//   find({ signal, onProgress }) -> { coils, others, modules, stats }
// A coil: { key, label, source, kind, module, layers, mainLayer, center, bbox,
//   outerUm, innerUm?, turns?, shapeIndices, ports:[a, b], extraPins, portsGuessed }.
import { isMetalLayer, isViaLayer, layerThicknessUm } from './core/em-core.js';
import { cancelled } from './compute.js';

export const upper = (value) => String(value || '').trim().toUpperCase();
const coilKey = (coil) => `${coil.shapeIndices.slice(0, 8).join(',')}:${coil.shapeIndices.length}`;

// Yield through a message task: no 4 ms timer clamping between slices.
const queue = [];
let channel = null;
export const nextTask = () => new Promise((resolve) => {
  if (!channel) { channel = new MessageChannel(); channel.port1.onmessage = () => queue.shift()?.(); }
  queue.push(resolve);
  channel.port2.postMessage(0);
});

export const plainLayers = (layers) => layers.map((l) => ({
  name: l.name, semantic: l.semantic, kind: l.kind, zBottomUm: l.zBottomUm, zTopUm: l.zTopUm, thicknessUm: l.thicknessUm,
  lowerLayer: l.lowerLayer, upperLayer: l.upperLayer, electrical: { ...(l.electrical || {}) },
}));

export class EnginePassives {
  constructor({ api, layers }) { this.api = api; this.layers = layers; }

  async find({ signal, onProgress = () => {} } = {}) {
    const started = performance.now();
    const records = await this.api.passives.list({ signal, onProgress: (p) => onProgress(p?.fraction ?? 0) });
    if (signal?.aborted) throw cancelled();
    const layers = new Map(this.layers().map((l) => [upper(l.name), l]));
    const coils = []; const others = []; const modules = [];
    let slice = performance.now(); const stats = { maxSliceMs: 0 };
    const pause = async () => {
      stats.maxSliceMs = Math.max(stats.maxSliceMs, performance.now() - slice);
      await nextTask();
      if (signal?.aborted) throw cancelled();
      slice = performance.now();
    };
    for (const record of records || []) {
      modules.push({ hierPath: record.hierPath, kind: record.kind, source: record.source, matched: record.matched || '', id: record.id });
      // windings only: record.shapeIndices includes the shields
      for (let k = 0; k < record.windings.length; k += 1) {
        const coil = this.coil(record, record.windings[k], record.windings.length > 1 ? ` #${k + 1}` : '', layers);
        if (coil) coils.push(coil);
        if (performance.now() - slice > 12) await pause();
      }
      for (const shield of record.shields || []) others.push({ module: record.hierPath, role: shield.role || 'shield', shapeIndices: shield.shapeIndices });
    }
    stats.maxSliceMs = Math.max(stats.maxSliceMs, performance.now() - slice);
    stats.totalMs = performance.now() - started;
    return { coils, others, modules, stats };
  }

  coil(record, winding, suffix, layers) {
    const metal = this.api.layout.shapes({ indices: winding.shapeIndices }).filter((s) => isMetalLayer(layers.get(upper(s.layer))));
    if (!metal.length) return null;
    const bbox = { min: [Infinity, Infinity], max: [-Infinity, -Infinity] };
    for (const s of metal) for (let a = 0; a < 2; a += 1) { bbox.min[a] = Math.min(bbox.min[a], s.bbox.min[a]); bbox.max[a] = Math.max(bbox.max[a], s.bbox.max[a]); }
    const names = [...new Set(metal.map((s) => s.layer))].sort((p, q) => layerThicknessUm(layers.get(upper(q))) - layerThicknessUm(layers.get(upper(p))));
    const port = (p) => {
      if (!p?.at && !p?.bbox) return null;
      const box = p.bbox || { min: [p.at.x - 0.1, p.at.y - 0.1], max: [p.at.x + 0.1, p.at.y + 0.1] };
      return { name: p.name || 'port', layer: p.layer || '', bbox: box, hierPath: p.pin?.hierPath || '', source: p.pin ? 'pin' : 'auto' };
    };
    const coil = {
      id: record.id, label: `${record.label || record.hierPath}${suffix}`, path: record.hierPath, source: record.source, kind: record.kind, module: record.hierPath,
      shapeIndices: [...winding.shapeIndices], layers: names, mainLayer: names[0], bbox,
      center: [0.5 * (bbox.min[0] + bbox.max[0]), 0.5 * (bbox.min[1] + bbox.max[1])], outerUm: Math.max(bbox.max[0] - bbox.min[0], bbox.max[1] - bbox.min[1]),
      ports: (winding.ports || []).map(port).filter(Boolean).slice(0, 2), extraPins: (winding.taps || []).map(port).filter(Boolean), portsGuessed: !!winding.portsGuessed,
    };
    coil.key = coilKey(coil);
    return coil;
  }

  addSelection() {
    const selection = this.api.selection.get();
    if (selection.instancePaths?.length) { for (const path of selection.instancePaths) this.api.passives.add(path, 'inductor'); return true; }
    const shapes = selectedConductors(this.api, this.layers());
    if (!shapes.length) return false;
    this.api.passives.add(shapes.map((s) => s.index), 'inductor', { label: 'Selected conductor' });
    return true;
  }

  remove(coil) { this.api.passives.remove(coil.id); }
}

function selectedConductors(api, layers) {
  const selection = api.selection.get();
  const conductor = new Set(layers.filter((l) => isMetalLayer(l) || isViaLayer(l)).map((l) => upper(l.name)));
  let shapes = [];
  if (selection.tracedShapeIndices?.length) shapes = api.layout.shapes({ indices: selection.tracedShapeIndices });
  else for (const netKey of selection.netKeys || []) shapes.push(...(api.layout.shapes({ netKey }) || []));
  return shapes.filter((s) => conductor.has(upper(s.layer)));
}
