// Layer data EMprobe works with. Everything physical (thickness, height,
// conductivity, thick or thin) is the engine's technology table (api.tech, edited
// in the Technology window). The 3D view may still draw other heights (api.stack): each
// layer carries both, and heightMap() goes from one to the other.
import { layerThicknessUm, layerConductivity, skinDepthUm } from './em-core.js';

const upper = (value) => String(value || '').trim().toUpperCase();
const height = (value, fallback) => (value != null && Number.isFinite(Number(value)) ? Number(value) : Number(fallback));

// stack: api.stack.layers(); tech: api.tech.get().
export function mergeTechnology(stack, tech) {
  const table = new Map(tech.layers.map((row) => [upper(row.name), row]));
  return (stack || []).map((layer) => {
    const row = table.get(upper(layer.name));
    const sigma = Number(row?.conductivitySPerM);
    const zBottomUm = height(row?.zBottomUm, layer.zBottomUm); const zTopUm = height(row?.zTopUm, layer.zTopUm);
    const cutOhm = Number(row?.resistancePerCutOhm);
    // A role given in the Technology window counts, also for a layer the importer did not know.
    const role = row?.role && row.role !== 'other' ? { semantic: row.role, lowerLayer: row.lowerLayer || layer.lowerLayer, upperLayer: row.upperLayer || layer.upperLayer } : {};
    return {
      cutFrom: cutOhm > 0 ? row.sources?.resistancePerCutOhm : undefined,
      ...layer, ...role, zBottomUm, zTopUm, thicknessUm: zTopUm - zBottomUm > 0 ? zTopUm - zBottomUm : Number(row?.thicknessUm) || layer.thicknessUm,
      drawnBottomUm: Number(layer.zBottomUm), drawnTopUm: Number(layer.zTopUm),
      approximate: row?.sources?.thicknessUm ? row.sources.thicknessUm === 'assumed' : !!layer.approximate,
      thick: row?.thickClass === 'thick', sigmaFrom: sigma > 0 ? row.sources?.conductivitySPerM || row.materialSource : undefined,
      electrical: { ...(layer.electrical || {}), ...(sigma > 0 ? { conductivitySPerM: sigma } : {}), ...(cutOhm > 0 ? { resistancePerCutOhm: cutOhm } : {}) },
    };
  });
}

// Physical height <-> height as drawn: straight lines through the layer faces, shifted beyond them.
// -> { toDrawn(z), toPhysical(z), lo, hi } (lo, hi: physical extent of the stack)
export function heightMap(layers) {
  const faces = layers.flatMap((l) => [[l.zBottomUm, l.drawnBottomUm], [l.zTopUm, l.drawnTopUm]]).filter((p) => p.every(Number.isFinite)).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const knots = [];
  for (const [p, d] of faces) { const last = knots.at(-1); if (!last || (p > last[0] + 1e-9 && d > last[1] + 1e-9)) knots.push([p, d]); }
  const through = (from, to) => (z) => {
    if (!knots.length) return z;
    const first = knots[0]; const last = knots.at(-1);
    if (z <= first[from]) return first[to] + z - first[from];
    if (z >= last[from]) return last[to] + z - last[from];
    let k = 1; while (knots[k][from] < z) k += 1;
    const a = knots[k - 1]; const b = knots[k];
    return a[to] + ((b[to] - a[to]) * (z - a[from])) / (b[from] - a[from]);
  };
  return { toDrawn: through(0, 1), toPhysical: through(1, 0), lo: knots[0]?.[0] ?? 0, hi: knots.at(-1)?.[0] ?? 1 };
}

// Thick metals at one frequency, top first. `assumed`: a textbook conductivity, not process data.
export function thickRows(layers, frequencyHz) {
  return layers.filter((layer) => layer.thick).map((layer) => {
    const { sigma, source, assumed } = layerConductivity(layer);
    return {
      name: layer.name, zBottomUm: Number(layer.zBottomUm), zTopUm: Number(layer.zTopUm), thicknessUm: layerThicknessUm(layer),
      drawnBottomUm: layer.drawnBottomUm, drawnTopUm: layer.drawnTopUm,
      sigma, sigmaSource: layer.sigmaFrom || source, assumed: layer.sigmaFrom ? layer.sigmaFrom === 'assumed' : assumed, deltaUm: skinDepthUm(frequencyHz, sigma), approximate: !!layer.approximate,
    };
  }).sort((a, b) => b.zTopUm - a.zTopUm);
}
