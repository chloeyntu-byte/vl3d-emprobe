// Three-dimensional skin depth (runs, shares, core geometry), the point cloud
// (density, prefix property, threshold), technology merging, drive amplitudes
// and the engine-service adapter. Pure node, no browser.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fieldAt, MU0, skinDepthUm } from '../web/core/em-core.js';
import { skinOfSection, straightRuns, skinGroups, seriesRatio, runSolids } from '../web/core/skin3d.js';
import { ascendingOrder, composeCloud, computeCloud, fieldAtPoints, firstAtLeast, scalePosition } from '../web/core/cloud.js';
import { heightMap, mergeTechnology, thickRows } from '../web/core/tech.js';
import { coilShape } from '../web/core/coil-shape.js';
import { contentKey } from '../web/core/content-key.js';
import { shapeFootprints } from '../web/core/footprints.js';
import { driveFromSimulation, driveFromTerminals, simulatedAmplitude } from '../web/excitation.js';
import { EnginePassives } from '../web/passives.js';
import { formatField, formatFrequency, formatCurrent } from '../web/format.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const near = (value, reference, tolerance, message) => assert.ok(Math.abs(value - reference) <= tolerance, `${message}: ${value}, expected ${reference}`);
const load = (name) => JSON.parse(readFileSync(join(root, 'examples', name), 'utf8'));
const shapesOf = (data) => data.shapes.map((s, index) => ({ index, layer: s.layer, bbox: s.bbox, footprints: shapeFootprints(s), holes: s.holes }));

// ---- one rectangular section ------------------------------------------------------------------------
{
  const s = skinOfSection(10, 3, 0.5); // core 9 x 2 of 10 x 3
  near(s.widthShare, 0.1, 1e-12, '2 delta / w'); near(s.heightShare, 1 / 3, 1e-12, '2 delta / t');
  near(s.areaShare, 1 - 18 / 30, 1e-12, 'conducting share'); near(s.racOverRdc, 2.5, 1e-12, 'Rac/Rdc');
  assert.deepEqual([s.coreWidthUm, s.coreHeightUm], [9, 2]);
  // No core as soon as one direction is filled.
  for (const [w, t, d] of [[1, 3, 0.5], [10, 1, 0.5], [2, 2, 5]]) {
    const full = skinOfSection(w, t, d);
    assert.equal(full.areaShare, 1); assert.equal(full.racOverRdc, 1); assert.equal(full.coreWidthUm, 0); assert.equal(full.coreHeightUm, 0);
  }
  assert.equal(skinOfSection(10, 3, Infinity).racOverRdc, 1, 'DC');
  assert.equal(skinOfSection(0, 3, 1), null);
  // A thin shell tends to perimeter x delta.
  near(skinOfSection(10, 4, 0.001).areaShare, (2 * 14 * 0.001) / 40, 1e-6, 'thin shell');
}

// ---- straight runs ---------------------------------------------------------------------------------------
const rect = (index, layer, x0, y0, x1, y1) => ({ index, layer, footprints: [[[x0, y0], [x1, y0], [x1, y1], [x0, y1]]] });
{
  const [run] = straightRuns([rect(0, 'MT', 0, 0, 100, 8)], ['mt']);
  near(run.widthUm, 8, 1e-9, 'width'); near(run.lengthUm, 100, 1e-9, 'length'); assert.deepEqual(run.centre, [50, 4]);
  assert.equal(straightRuns([rect(0, 'MT', 0, 0, 100, 8)], ['OTHER']).length, 0, 'only the given layers');
  // Clockwise outline, vertical trace.
  const [vertical] = straightRuns([{ index: 0, layer: 'MT', footprints: [[[0, 0], [0, 60], [5, 60], [5, 0]]] }], ['MT']);
  near(vertical.widthUm, 5, 1e-9, 'vertical width'); near(vertical.lengthUm, 60, 1e-9, 'vertical length');
  // Two touching pieces are one run; the same trace drawn twice counts once.
  const joined = straightRuns([rect(0, 'MT', 0, 0, 40, 8), rect(1, 'MT', 40, 0, 100, 8), rect(2, 'MT', 0, 0, 100, 8)], ['MT']);
  assert.equal(joined.length, 1); near(joined[0].lengthUm, 100, 1e-9, 'joined length');
  // An L-bend in one outline: two runs that meet on the mitre line.
  const bend = straightRuns([{ index: 0, layer: 'MT', footprints: [[[0, 0], [50, 0], [50, 70], [40, 70], [40, 10], [0, 10]]] }], ['MT']);
  assert.equal(bend.length, 2); bend.forEach((r) => near(r.widthUm, 10, 1e-9, 'bend width'));
  const ends = bend.flatMap((r) => [[r.a[0], r.b[0]], [r.a[1], r.b[1]]]).map((e) => e.map((p) => p.map((v) => +v.toFixed(6)).join()).sort().join('|'));
  assert.ok(new Set(ends).size === 3, `the two runs share one mitre line: ${ends}`);
  // A ring drawn as an outline with a hole.
  const ring = straightRuns([{ index: 0, layer: 'MT', footprints: [[[0, 0], [100, 0], [100, 100], [0, 100]]], holes: [[[10, 10], [90, 10], [90, 90], [10, 90]]] }], ['MT']);
  assert.equal(ring.length, 4); ring.forEach((r) => near(r.widthUm, 10, 1e-9, 'ring width'));
  // A round trace (48 sides) is followed although its sides are shorter than its width.
  const circle = (r) => Array.from({ length: 48 }, (_, k) => [r * Math.cos((2 * Math.PI * k) / 48), r * Math.sin((2 * Math.PI * k) / 48)]);
  const round = straightRuns([{ index: 0, layer: 'MT', footprints: [circle(50)], holes: [circle(38)] }], ['MT']);
  assert.equal(round.length, 48); near(round[0].widthUm, 12 * Math.cos(Math.PI / 48), 1e-6, 'round width');
  near(round.reduce((sum, r) => sum + r.lengthUm, 0), 2 * Math.PI * 44, 1, 'round length');
}
{
  const data = load('octagon-inductor.json');
  const runs = straightRuns(shapesOf(data), ['M6']);
  assert.equal(runs.length, 20, '2.5 turns of an octagon');
  runs.forEach((r) => near(r.widthUm, 6, 0.01, 'octagon width'));
  // The runs tile the drawn metal of the spiral.
  const area = runs.reduce((sum, r) => sum + r.widthUm * r.lengthUm, 0);
  const spiral = shapesOf(data).filter((s) => s.layer === 'M6').reduce((sum, s) => {
    let a = 0; const p = s.footprints[0];
    for (let i = 0; i < p.length; i += 1) { const q = p[(i + 1) % p.length]; a += p[i][0] * q[1] - q[0] * p[i][1]; }
    return sum + Math.abs(a) / 2;
  }, 0);
  near(area / spiral, 1, 0.03, 'run area over drawn area');

  const layer = { name: 'M6', zBottomUm: 5, zTopUm: 6.2, thicknessUm: 1.2, sigma: 5.8e7, deltaUm: skinDepthUm(28e9, 5.8e7) };
  const groups = skinGroups(runs, () => layer);
  assert.equal(groups.length, 1); assert.equal(groups[0].count, 20);
  const expected = 1 - ((6 - 2 * layer.deltaUm) * (1.2 - 2 * layer.deltaUm)) / 7.2;
  near(groups[0].areaShare, expected, 1e-9, 'share at 28 GHz');
  const series = seriesRatio(runs, () => layer);
  near(series.ratio, 1 / expected, 1e-3, 'series Rac/Rdc');
  near(series.rdcOhm, runs.reduce((sum, r) => sum + r.lengthUm, 0) / (58 * 6 * 1.2), 1e-3, 'Rdc of the runs');
  // The core is inset by delta on all four sides.
  const { outer, core } = runSolids(runs[0], layer);
  near(core.z0 - outer.z0, layer.deltaUm, 1e-12, 'bottom inset'); near(outer.z1 - core.z1, layer.deltaUm, 1e-12, 'top inset');
  const across = (ring) => { const [p, q, r] = ring; const l = Math.hypot(q[0] - p[0], q[1] - p[1]); return Math.abs((q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0])) / l; };
  near(across(core.ring), 6 - 2 * layer.deltaUm, 0.01, 'core width');
  assert.equal(runSolids(runs[0], { ...layer, deltaUm: 0.7 }).core, null, 't <= 2 delta: no core');
  // Drawn thinner than it is: the picture keeps the proportions of the real section.
  const drawn = runSolids(runs[0], { ...layer, drawnBottomUm: 2, drawnTopUm: 2.4 });
  assert.deepEqual([drawn.outer.z0, drawn.outer.z1], [2, 2.4]); near(drawn.core.z1 - drawn.core.z0, 0.4 * (1 - (2 * layer.deltaUm) / 1.2), 1e-9, 'drawn core height');
}

// ---- point cloud ----------------------------------------------------------------------------------------------
{
  // A 200 um wire along x at z = 0, 1 A, in a 400 um box with a plain height map.
  const n = 400; const cells = new Float64Array(7 * n);
  for (let k = 0; k < n; k += 1) cells.set([-100 + (200 * (k + 0.5)) / n, 0, 0, 200 / n, 0, 0, 0.5], 7 * k);
  const zTable = Float64Array.from({ length: 65 }, (_, k) => -200 + (400 * k) / 64);
  const region = { x0: -200, x1: 200, y0: -200, y1: 200, zTable, heightUm: 400 };
  const request = (from, to, key = 'wire') => computeCloud({ region, cells: [cells], from, to, falloffUm: 24, key });
  const cloud = request(0, 20000);
  const distance = (q) => Math.hypot(Math.max(0, Math.abs(cloud.layout[3 * q]) - 100), cloud.layout[3 * q + 1], cloud.layout[3 * q + 2]);
  const density = (lo, hi, upTo) => { // points per volume in a band around the wire (|x| < 100)
    let count = 0;
    for (let q = 0; q < upTo; q += 1) if (Math.abs(cloud.layout[3 * q]) < 100 && distance(q) >= lo && distance(q) < hi) count += 1;
    return count / (hi * hi - lo * lo) / upTo;
  };
  assert.ok(density(0, 20, 20000) > 8 * density(80, 120, 20000), 'dense near the conductor');
  assert.ok(density(20, 50, 20000) > 2 * density(80, 120, 20000), 'falls with distance');
  near(density(0, 30, 4000) / density(0, 30, 20000), 1, 0.1, 'a prefix has the same density');
  for (let q = 0; q < 20000; q += 1) for (let k = 0; k < 3; k += 1) assert.ok(Math.abs(cloud.layout[3 * q + k]) <= 200 && cloud.unit[3 * q + k] >= 0 && cloud.unit[3 * q + k] <= 1);
  // A later request continues the same sequence.
  const tail = request(15000, 15100);
  assert.deepEqual([...tail.layout], [...cloud.layout.subarray(45000, 45300)]);
  // |B| against mu0 I / 2 pi r near the middle of the wire, and against the unbinned sum.
  let checked = 0;
  for (let q = 0; q < 20000; q += 1) {
    const [x, y, z] = cloud.layout.subarray(3 * q, 3 * q + 3); const r = Math.hypot(y, z);
    if (Math.abs(x) > 20 || r < 8 || r > 20) continue;
    const b = Math.hypot(...cloud.fields[0].subarray(3 * q, 3 * q + 3));
    near(b / ((MU0 * 1) / (2 * Math.PI * r * 1e-6)), 1, 0.04, `|B| at ${r.toFixed(1)} um`);
    checked += 1;
  }
  assert.ok(checked > 50, `${checked} points checked`);
  const probe = Float32Array.from([10, 7, 3]);
  near(Math.hypot(...fieldAtPoints(cells, probe)) / Math.hypot(...fieldAt(cells, 10, 7, 3)), 1, 1e-6, 'point field');

  // Threshold: a suffix of the ascending order, exactly the points at or above it.
  const values = Float32Array.from({ length: 20000 }, (_, q) => Math.hypot(...cloud.fields[0].subarray(3 * q, 3 * q + 3)));
  const order = ascendingOrder(values);
  assert.equal(new Set(order).size, values.length);
  const sorted = Float32Array.from(order, (q) => values[q]);
  for (let q = 1; q < sorted.length; q += 1) assert.ok(sorted[q] >= sorted[q - 1] * (1 - 1e-6), 'ascending');
  for (const db of [10, 20, 40]) {
    const threshold = sorted.at(-1) * 10 ** (-db / 20);
    assert.equal(sorted.length - firstAtLeast(sorted, threshold), values.filter((v) => v >= threshold).length, `${db} dB`);
  }
  assert.equal(firstAtLeast(sorted, 1e9), sorted.length); assert.equal(firstAtLeast(sorted, 0), 0);
  assert.deepEqual([...ascendingOrder(Float32Array.from([2, 0, 1]))], [1, 2, 0]);
  // The composed picture: two windings as phasors, sorted, placed in the world box.
  const unit = cloud.unit; const [f] = cloud.fields;
  const compose = (phase, amps = [1, 1]) => composeCloud({ blocks: [{ unit, fields: [f, f], amps, phases: [0, phase], origin: [10, 20, 30], span: [400, 100, -400] }] });
  const single = composeCloud({ blocks: [{ unit, fields: [f], amps: [1], phases: [0], origin: [10, 20, 30], span: [400, 100, -400] }] });
  near(compose(0).peakT / single.peakT, 2, 1e-5, 'in phase'); assert.ok(compose(Math.PI).values.at(-1) < 1e-6 * single.peakT, 'opposite cancels');
  near(compose(Math.PI / 2).peakT / single.peakT, Math.SQRT2, 1e-5, 'quadrature');
  const last = order.at(-1);
  assert.deepEqual([...single.world.subarray(-3)].map((v) => +v.toFixed(3)), [10 + 400 * unit[3 * last], 20 + 100 * unit[3 * last + 1], 30 - 400 * unit[3 * last + 2]].map((v) => +v.toFixed(3)));
  assert.equal(composeCloud({ blocks: [0, 1].map(() => ({ unit, fields: [f], amps: [1], phases: [0], origin: [0, 0, 0], span: [1, 1, 1] })) }).values.length, 40000);
  // Colour scale.
  near(scalePosition(5, 0, 10, false), 0.5, 1e-12, 'linear'); near(scalePosition(1e-2, 1e-3, 1e-1, true), 0.5, 1e-9, 'log');
  assert.equal(scalePosition(50, 0, 10, false), 1); assert.equal(scalePosition(1e-9, 1e-3, 1, true), 0);
}

// ---- thick metals: the engine's technology table -------------------------------------------------------
{
  const stack = [
    { name: 'A', semantic: 'metal', zBottomUm: 0, zTopUm: 0.4, thicknessUm: 0.4, electrical: {} },
    { name: 'V', semantic: 'via', zBottomUm: 0.4, zTopUm: 3, thicknessUm: 2.6, electrical: {} },
    { name: 'B', semantic: 'metal', zBottomUm: 3, zTopUm: 4.2, thicknessUm: 1.2, electrical: {} },
    { name: 'C', semantic: 'metal', zBottomUm: 5, zTopUm: 8, thicknessUm: 3, electrical: { material: 'Al' } },
  ];
  const tech = { layers: [{ name: 'a', thickClass: 'thick', conductivitySPerM: 4e7, sources: { conductivitySPerM: 'user' } }, { name: 'C', thickClass: 'thin', conductivitySPerM: 3.5e7 }, { name: 'B', thickClass: 'thick', conductivitySPerM: 5.8e7, sources: { conductivitySPerM: 'assumed' } }] };
  const rows = thickRows(mergeTechnology(stack, tech), 1e9);
  assert.deepEqual(rows.map((r) => [r.name, r.sigma, r.assumed]), [['B', 5.8e7, true], ['A', 4e7, false]], 'the table decides');
  // a role from the Technology window makes a layer of an unknown kind a metal or a cut
  const [x, y] = mergeTechnology([{ name: '31:0', semantic: 'unknown', zBottomUm: 0, zTopUm: 1 }, { name: '51:0', semantic: 'unknown', zBottomUm: 1, zTopUm: 2 }], { layers: [{ name: '31:0', role: 'metal' }, { name: '51:0', role: 'via', lowerLayer: '31:0', upperLayer: '32:0' }] });
  assert.deepEqual([x.semantic, y.semantic, y.lowerLayer, y.upperLayer], ['metal', 'via', '31:0', '32:0']);
}

// ---- thickness and height: physics from the table, places from what is drawn ---------------------------------------------------
{
  const stack = [{ name: 'A', kind: 'metal', zBottomUm: 1, zTopUm: 1.5, thicknessUm: 0.5, approximate: true }, { name: 'V', kind: 'via', zBottomUm: 1.5, zTopUm: 2, thicknessUm: 0.5 }, { name: 'B', kind: 'metal', zBottomUm: 2, zTopUm: 3, thicknessUm: 1, approximate: true }];
  const tech = { layers: [{ name: 'A', zBottomUm: 1, zTopUm: 1.5, thicknessUm: 0.5, thickClass: 'thin', sources: { thicknessUm: 'assumed' } }, { name: 'V', zBottomUm: 1.5, zTopUm: 2 }, { name: 'B', zBottomUm: 2, zTopUm: 5, thicknessUm: 3, thickClass: 'thick', sources: { thicknessUm: 'user' } }] };
  const [a, , b] = mergeTechnology(stack, tech);
  assert.deepEqual([b.thicknessUm, b.zTopUm, b.drawnTopUm, b.thick, b.approximate], [3, 5, 3, true, false]); assert.ok(a.approximate && !a.thick);
  const map = heightMap(mergeTechnology(stack, tech));
  near(map.toDrawn(3.5), 2.5, 1e-9, 'middle of B'); near(map.toPhysical(2.5), 3.5, 1e-9, 'and back'); near(map.toDrawn(1.7), 1.7, 1e-9, 'below it nothing moves');
  near(map.toDrawn(9), 7, 1e-9, 'above the stack'); near(map.toDrawn(-3), -3, 1e-9, 'below it'); near(map.toPhysical(map.toDrawn(4.2)), 4.2, 1e-9, 'round trip');
  assert.equal(heightMap([]).toDrawn(7), 7);
}

// ---- drive: a simulation gives the amplitude only, a written-down drive also the ports ---------------------------------------
{
  assert.deepEqual(simulatedAmplitude({ currentPeakA: 6e-3, currentRmsA: 2e-3, currentA: 5e-3 }), { amps: 6e-3, how: 'peak' });
  near(simulatedAmplitude({ currentRmsA: 1 }).amps, Math.SQRT2, 1e-12, 'sine amplitude of an rms value');
  assert.equal(simulatedAmplitude({ currentA: -3 }).amps, 3); assert.equal(simulatedAmplitude({ voltageV: 1 }), null);
  const end = (instance, currentA, away, more = {}) => ({ terminal: { role: 'through', instance, currentA, currentRmsA: 0.7 * Math.abs(currentA), currentPeakA: 1.1 * Math.abs(currentA), phaseDeg: 0, ...more }, away });
  // The two ends of the coil at its ports, next to a device with more current on the same net.
  const other = { terminal: { role: 'device', currentPeakA: 9 }, away: [40, 60] };
  const atPorts = driveFromSimulation([end('L0', 0.01, [0, 80]), end('L0', -0.01, [80, 0]), other], { reachUm: 5 });
  near(atPorts.currentA, 0.011, 1e-12, 'peak'); near(atPorts.rmsA, 0.007, 1e-12, 'rms'); assert.equal(atPorts.awayUm, 0); assert.equal(atPorts.phaseDeg, 0);
  assert.ok(!('portA' in atPorts) && !('portB' in atPorts), 'a simulation never moves the ports');
  // Ends inside the winding (its model without the legs): same current, and it is said.
  assert.equal(driveFromSimulation([end('L0', 0.01, [60, 90]), end('L0', -0.01, [90, 62])], { reachUm: 5 }).awayUm, 62);
  // Sense: current that enters at port B is the same as one half a cycle later at port A.
  assert.equal(driveFromSimulation([end('L0', -0.01, [0, 80]), end('L0', 0.01, [80, 0])], { reachUm: 5 }).phaseDeg, 180);
  // Without a through device only terminals at a port count.
  assert.equal(driveFromSimulation([other], { reachUm: 5 }), null);
  near(driveFromSimulation([other, { terminal: { currentPeakA: 2 }, away: [1, 60] }], { reachUm: 5 }).currentA, 2, 0, 'at a port');

  const [p, q, tap] = [{ name: 'P' }, { name: 'Q' }, { name: 'T' }];
  const base = { portA: p, portB: q, currentA: 1, phaseDeg: 0 };
  const written = driveFromTerminals([{ terminal: { currentA: 2, phaseDeg: 30 }, port: q }, { terminal: { currentA: -2 }, port: p }], base, [p, q, tap]);
  assert.deepEqual([written.portA.name, written.portB.name, written.currentA, written.phaseDeg], ['Q', 'P', 2, 30], 'the terminal with positive current is the input');
  assert.equal(driveFromTerminals([{ terminal: { voltageV: 1 }, port: p }], base, [p, q]), null);
  const sink = driveFromTerminals([{ terminal: { currentA: -1 }, port: p }], base, [p, q]);
  assert.deepEqual([sink.portA.name, sink.portB.name, sink.currentA], ['Q', 'P', 1], 'one terminal that takes the current out');
}

// ---- middle and size of a winding: leads and taps do not move them ---------------------------------------------------------
{
  const at = (file, path, names) => { const data = load(file); const list = shapesOf(data).filter((_, k) => data.shapes[k].hierPath === path); return coilShape(list, names); };
  const leads = at('inductor-long-leads.json', 'LEADS_DEMO/L1', ['M6', 'M5']);
  near(Math.hypot(...leads.center), 0, 8, 'middle of the coil with 150 um leads'); near(leads.outerUm, 100, 8, 'its size');
  const tank = at('coil-in-circuit.json', 'RX_DEMO/TANK0', ['M6']);
  near(Math.hypot(...tank.center), 0, 2, 'middle of the one-turn coil'); assert.equal(tank.turns, 1); near(tank.innerUm, 102, 4, 'its opening');
  assert.equal(coilShape([rect(0, 'MT', 0, 0, 100, 8)], ['MT']), null, 'a line has no opening');
}

// ---- content keys ------------------------------------------------------------------------------------------------------------
{
  const shape = { layer: 'M6', points: [[0, 0.005], [10.25, 3]] };
  assert.equal(contentKey(shape), contentKey({ points: [[0, 0.005], [10.25, 3]], layer: 'M6' }), 'order of the fields does not matter');
  assert.notEqual(contentKey(shape), contentKey({ ...shape, points: [[0, 0.005], [10.255, 3]] }), '5 nm matter');
  assert.notEqual(contentKey([[1], [2, 3]]), contentKey([[1, 2], [3]])); assert.notEqual(contentKey(5.8e7), contentKey(5.7e7));
  assert.equal(new Set(Array.from({ length: 20000 }, (_, k) => contentKey([k, k % 7]))).size, 20000);
}

// ---- the engine's passives service: one record per device, windings inside ---------------------------------------------------
{
  const data = load('octagon-inductor.json');
  const shapes = shapesOf(data);
  const winding = shapes.filter((s) => ['M5', 'M6', 'V5'].includes(s.layer)).map((s) => s.index);
  const ring = shapes.filter((s) => s.layer === 'M1').map((s) => s.index);
  const pin = data.pins.find((p) => p.name === 'P1');
  const calls = [];
  const tech = { layers: data.layers.map((l) => ({ name: l.name, thickClass: l.name === 'M6' ? 'thick' : 'thin' })) };
  const record = {
    id: 'TOP/L0', label: 'L0', kind: 'inductor', source: 'name', matched: 'ind', hierPath: 'TOP/L0', shapeIndices: [...winding, ...ring],
    windings: [{ shapeIndices: winding, layers: ['M6', 'M5'], portsGuessed: false, taps: [{ name: 'CT', layer: 'M6', at: { x: 0, y: 40 } }],
      ports: [{ name: 'P1', layer: 'M6', at: { x: 0, y: 0 }, bbox: pin.worldBBox, pin: { name: 'P1', hierPath: 'TOP/L0' } }, { name: 'end', layer: 'M5', at: { x: 1, y: 2 } }] }],
    shields: [{ shapeIndices: ring, role: 'shield' }],
  };
  const api = {
    layout: { shapes: ({ indices }) => indices.map((k) => shapes[k]) },
    passives: { async list() { return [record, { ...record, id: 'empty', windings: [], shields: [] }]; }, remove: (id) => calls.push(id) },
  };
  const host = new EnginePassives({ api, layers: () => mergeTechnology(data.layers, tech) });
  const found = await host.find();
  assert.equal(found.coils.length, 1, 'one coil per winding; a device without metal has none');
  const [coil] = found.coils;
  assert.deepEqual(coil.shapeIndices, winding, 'without the shield'); assert.equal(coil.mainLayer, 'M6', 'the thickest metal');
  assert.deepEqual([...coil.ports, ...coil.extraPins].map((p) => [p.name, p.source]), [['P1', 'pin'], ['end', 'auto'], ['CT', 'auto']]);
  assert.equal(coil.ports[1].bbox.min[0], 0.9); assert.deepEqual(found.others.map((o) => o.shapeIndices), [ring]);
  host.remove(coil); assert.deepEqual(calls, ['TOP/L0']);
}

assert.equal(formatField(2.5e-5), '25 µT'); assert.equal(formatField(1e3 * MU0, 'A/m'), '1 kA/m');
assert.equal(formatFrequency(2.4e9), '2.4 GHz'); assert.equal(formatCurrent(0.0123), '12.3 mA');
console.log('EMprobe skin and cloud tests passed');
