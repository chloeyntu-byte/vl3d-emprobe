// The example layouts with their windings, for the node tests (in the viewer the windings come from the
// engine: api.passives). A winding is the connected conductor that carries the two named pins.
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { shapesTouch, isMetalLayer } from '../web/core/em-core.js';
import { coilShape } from '../web/core/coil-shape.js';
import { shapeFootprints } from '../web/core/footprints.js';

export const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const WINDINGS = {
  'octagon-inductor.json': [['P1', 'P2']], 'twin-coils.json': [['A1', 'A2'], ['B1', 'B2']], 'stacked-transformer.json': [['P1', 'P2'], ['S1', 'S2']],
};
const same = (a, b) => String(a).toUpperCase() === String(b).toUpperCase();
const inside = (box, [x, y]) => box.min[0] <= x && x <= box.max[0] && box.min[1] <= y && y <= box.max[1];

export function loadExample(name) {
  const data = JSON.parse(readFileSync(join(root, 'examples', name), 'utf8'));
  const layers = data.layers.map((l) => ({ ...l, thicknessUm: l.zTopUm - l.zBottomUm, electrical: l.electrical || {} }));
  const shapes = data.shapes.map((s, index) => ({ index, layer: s.layer, net: s.net, hierPath: s.hierPath, bbox: s.bbox, footprints: shapeFootprints(s), holes: s.holes }));
  const pins = data.pins.map((p) => ({ name: p.name, layer: p.layer, bbox: p.worldBBox, hierPath: p.hierPath, source: 'pin' }));
  const layerOf = (shape) => layers.find((l) => same(l.name, shape.layer));
  const joined = (a, b) => {
    if (same(a.layer, b.layer)) return shapesTouch(a, b);
    const [via, metal] = isMetalLayer(layerOf(a)) ? [b, a] : [a, b]; const l = layerOf(via);
    return (same(l.lowerLayer, metal.layer) || same(l.upperLayer, metal.layer)) && shapesTouch(a, b);
  };
  const coils = (WINDINGS[name] || []).map((names) => {
    const ports = names.map((n) => pins.find((p) => p.name === n));
    const at = [0, 1].map((a) => 0.5 * (ports[0].bbox.min[a] + ports[0].bbox.max[a]));
    const members = shapes.filter((s) => same(s.layer, ports[0].layer) && inside(s.bbox, at)).slice(0, 1);
    for (let k = 0; k < members.length; k += 1) for (const s of shapes) if (layerOf(s) && !members.includes(s) && joined(members[k], s)) members.push(s);
    const metal = members.filter((s) => isMetalLayer(layerOf(s)));
    const bbox = { min: [0, 1].map((a) => Math.min(...metal.map((s) => s.bbox.min[a]))), max: [0, 1].map((a) => Math.max(...metal.map((s) => s.bbox.max[a]))) };
    return { ports, members, shapeIndices: members.map((s) => s.index), module: members[0].hierPath, bbox, ...coilShape(metal, [ports[0].layer]) };
  });
  return { data, layers, shapes, pins, coils };
}
