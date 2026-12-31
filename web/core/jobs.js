// Every heavy computation of the plugin as one plain function per job type, so the
// worker and the in-page fallback run the same code. Jobs are stateless (each
// request carries its inputs) except for the packed layout of the keep-out check.
import { analyzeCoil, fieldVolume, volumeElements } from './em-core.js';
import { composeCloud, computeCloud } from './cloud.js';
import { keepOutCheck } from './keepout.js';
import { coilShape } from './coil-shape.js';
import { surfacesOf } from './surfaces.js';
import { straightRuns } from './skin3d.js';

let keptLayout = null;

const JOBS = {
  // Current distribution, R_dc and L of one winding driven with 1 A.
  analyze({ shapes, layers, ports, options }, progress) {
    const r = analyzeCoil(shapes, layers, ports, { ...options, onProgress: progress });
    const summary = {
      resistanceOhm: r.resistanceOhm, viaOhm: r.viaOhm, inductanceH: r.inductanceH, unknowns: r.unknowns, cellUm: r.cellUm,
      iterations: r.iterations, residual: r.residual, elementCount: r.elements.length / 7, timingsMs: r.timingsMs,
    };
    return [{ elements: r.elements, cells: r.cells, summary }, [r.elements.buffer, r.cells.buffer]];
  },
  // |B| point cloud of one field region.
  cloud(message, progress) {
    const r = computeCloud(message, progress);
    return [r, [r.layout.buffer, r.unit.buffer, ...r.fields.map((f) => f.buffer)]];
  },
  // B vectors on a regular volume (shells, slice, keep-out check).
  volume({ cells, spec }, progress) {
    const field = fieldVolume(volumeElements(cells, spec), spec, { onProgress: progress });
    return [{ field }, [field.buffer]];
  },
  // How many current elements each volume will be summed over: its cost, known before the work starts.
  sources({ volumes }) { return [{ counts: volumes.map(({ cells, spec }) => volumeElements(cells, spec).length / 7) }, []]; },
  // Shells and the keep-out boundary.
  surfaces(message, progress) {
    const list = surfacesOf(message, progress);
    return [list, list.flatMap((s) => (s ? [s.positions.buffer, s.normals.buffer] : []))];
  },
  // Straight runs of the thick metals of each winding.
  runs({ windings, layerNames }) {
    return [{ runs: windings.map((shapes) => straightRuns(shapes, layerNames)) }, []];
  },
  // Middle, size and turns of each winding.
  describe({ windings, layerNames }) {
    return [{ shapes: windings.map((shapes) => coilShape(shapes, layerNames)) }, []];
  },
  // What sees more than a threshold. The layout is large and does not change: it is sent once and kept.
  keepout(message, progress) {
    if (message.layout) keptLayout = message.layout;
    const r = keepOutCheck({ ...message, layout: keptLayout }, progress);
    return [r, [r.hits.index.buffer, r.hits.value.buffer]];
  },
  // The cloud of all regions at the present drive, sorted and in world coordinates.
  compose(message) {
    const r = composeCloud(message);
    return [r, [r.world.buffer, r.values.buffer]];
  },
};

// -> [result, transferables]
export function runJob(type, message, progress = () => {}) {
  if (!JOBS[type]) throw new Error(`unknown job ${type}`);
  return JOBS[type](message, progress);
}
