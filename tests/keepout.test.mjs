// The keep-out check: hits against a brute-force sampling, flags and filters on the
// examples, the module tree, and its time on a layout with very many device paths.
import assert from 'node:assert/strict';
import * as em from '../web/core/em-core.js';
import { keepOutCheck, keepOutCsv, keepOutJson, openAtFirst, openRows, packLayout, resolveThresholdT, rowShapes } from '../web/core/keepout.js';
import { loadExample } from './fixture.mjs';

function fieldOf(example, coils, n = 24) {
  const region = em.fieldRegions(coils)[0];
  const spec = em.volumeSpec(region.bbox, { nx: n, ny: n, nz: 12, zCenterUm: 5.6, zHalfUm: 60, expand: 0 });
  const fields = coils.map((coil) => em.fieldVolume(em.volumeElements(em.analyzeCoil(coil.members, example.layers, coil.ports, { targetUnknowns: 6000, computeInductance: false }).cells, spec), spec));
  const magnitude = em.combineMagnitude(fields, coils.map(() => 1), coils.map(() => 0));
  return { spec, magnitude, peakT: em.percentile(magnitude, 0.995) };
}
const scopes = (rows) => rows.map((r) => r.scope);

for (const name of ['octagon-inductor.json', 'twin-coils.json', 'stacked-transformer.json']) {
  const example = loadExample(name); const { coils } = example;
  const field = fieldOf(example, coils);
  const thresholdT = resolveThresholdT({ kind: 'dB', value: 40 }, field.peakT);
  assert.ok(Math.abs(thresholdT / field.peakT - 0.01) < 1e-9); assert.ok(Math.abs(resolveThresholdT({ kind: 'A/m', value: 1000 }, 1) - 1000 * em.MU0) < 1e-15);
  const layout = await packLayout(example.data);
  const base = { layout, regions: [field], layers: example.layers, coils, thresholdT };
  const check = (filters = {}, more = {}) => keepOutCheck({ ...base, ...more, filters });
  const all = check();
  // Every shape outside the windings, sampled densely: same hits, same strength within the grid.
  const own = new Set(coils.flatMap((c) => c.shapeIndices)); const expected = new Map();
  for (const s of example.shapes) {
    const l = example.layers.find((x) => x.name === s.layer); if (own.has(s.index) || !l) continue;
    let peak = 0;
    for (const ring of s.footprints) ring.forEach((p, k) => { const q = ring[(k + 1) % ring.length]; for (let m = 0; m < 200; m += 1) for (const z of [l.zBottomUm, l.zTopUm]) { const x = p[0] + ((q[0] - p[0]) * m) / 200; const y = p[1] + ((q[1] - p[1]) * m) / 200; if (em.insideVolume(field.spec, x, y, z)) peak = Math.max(peak, em.sampleVolume(field.spec, field.magnitude, x, y, z)); } });
    if (peak >= thresholdT) expected.set(s.index, peak);
  }
  const found = new Map([...all.hits.index].map((i, k) => [i, all.hits.value[k]]));
  for (const [i, v] of expected) if (v > 1.15 * thresholdT) assert.ok(found.has(i) && found.get(i) > 0.8 * v, `${name} shape ${i}: ${found.get(i)} against ${v}`);
  for (const i of found.keys()) assert.ok(!own.has(i));
  const rows = openRows(all, openAtFirst(all, coils));
  assert.ok(rows.every((r, k) => k === 0 || rows[k - 1].maxB >= r.maxB), 'strongest first');
  assert.equal(rows.reduce((n, r) => n + r.shapeCount, 0), all.hits.index.length, 'every hit is in exactly one row');

  if (name.startsWith('octagon')) {
    const guard = openRows(all, openAtFirst(all, coils)).find((r) => r.scope === 'OCT_IND/GUARD');
    assert.ok(guard?.guardRing, JSON.stringify(rows.map((r) => [r.scope, r.guardRing])));
    assert.ok(!scopes(openRows(check({ ignoreGuardRings: true }), new Set(['OCT_IND']))).includes('OCT_IND/GUARD'));
  } else if (name.startsWith('twin')) {
    assert.ok(scopes(rows).includes('TWIN_COILS/NEIGHBOURS'));
    const byNet = check({}, { groupBy: 'net' }); const nets = openRows(byNet, new Set());
    assert.ok(nets.some((r) => r.name === 'VBIAS'));
    const csv = keepOutCsv(byNet, nets, { unit: 'uT', context: { layout: 'twin' } });
    assert.ok(csv.startsWith('# layout: twin\n# threshold_uT:')); assert.equal(csv.trim().split('\n').length, nets.length + 3);
    const json = JSON.parse(keepOutJson(byNet, nets)); assert.equal(json.schema, 'vl3d.em-keepout.v2'); assert.ok(json.entries.every((e) => e.shapeIndices.length === e.shapeCount));
    assert.equal(openRows(all, new Set(), { search: 'zzz' }).length, 0);
    assert.ok(scopes(openRows(check({ layers: ['m1'] }), new Set())).length <= rows.length);
  } else {
    // The transistor block counts as active, the bias line does not.
    const every = openRows(check({}, { thresholdT: 0 }), new Set(['RF_DEMO'])); const active = openRows(check({ activeOnly: true }, { thresholdT: 0 }), new Set(['RF_DEMO']));
    assert.ok(scopes(every).includes('RF_DEMO/BIAS') && scopes(every).includes('RF_DEMO/AMP')); assert.deepEqual(scopes(active), ['RF_DEMO/AMP']);
    assert.ok(openRows(check({}, { thresholdT: 0, groupBy: 'device' }), new Set()).some((r) => r.scope === 'RF_DEMO/AMP' && r.kind === 'mos'));
  }
}

// ---- a deep hierarchy: via cells belong to the module around them, the list starts next to the coil ------------------------
const flat = { xs: Float64Array.from([-500, 0, 500]), ys: Float64Array.from([-500, 0, 500]), zs: Float64Array.from([-50, 0, 50]) };
const region = { spec: flat, magnitude: Float32Array.from({ length: 27 }, (_, k) => 1 + (k % 3)) }; // stronger to the right
const stack = [{ name: 'M1', kind: 'metal', zBottomUm: 0, zTopUm: 0.3 }, { name: 'V1', kind: 'via', zBottomUm: 0.3, zTopUm: 0.5 }, { name: 'PO', kind: 'poly', zBottomUm: -0.2, zTopUm: 0 }];
const coil = { module: 'TOP/L0', center: [0, 0], bbox: { min: [-50, -50], max: [50, 50] }, shapeIndices: [0] };
const square = (hierPath, layer, x, y, size = 0.1) => ({ type: 'rect', layer, hierPath, bbox: { min: [x, y], max: [x + size, y + size] }, points: [[x, y], [x + size, y], [x + size, y + size], [x, y + size]] });
function deep(blocks, vias, withKinds) {
  const shapes = [square('TOP/L0', 'M1', -50, -50, 100), square('TOP', 'M1', 60, 60, 5)]; const deviceScopes = {};
  for (let b = 0; b < blocks; b += 1) {
    const block = `TOP/A/B${b}`;
    shapes.push(square(block, 'M1', 80 + (b % 300), 0, 1)); shapes.push(square(`${block}/M0`, 'PO', 80 + (b % 300), 2, 1)); deviceScopes[`${block}/M0`] = { kind: 'nmos' };
    for (let v = 0; v < vias; v += 1) { const cell = `${block}/VIA_${v}`; if (withKinds) deviceScopes[cell] = { kind: 'geometry' }; for (const layer of ['M1', 'V1']) shapes.push(square(cell, layer, 80 + (b % 300), 4 + 0.2 * v)); }
  }
  return { shapes, deviceScopes };
}
for (const withKinds of [true, false]) {
  const layout = await packLayout(deep(3, 40, withKinds));
  const result = keepOutCheck({ layout, regions: [region], layers: stack, coils: [coil], thresholdT: 0.5 });
  const open = openAtFirst(result, [coil]);
  const rows = openRows(result, open);
  assert.deepEqual(scopes(rows).sort(), ['TOP', 'TOP/A/B0', 'TOP/A/B1', 'TOP/A/B2'], 'neighbours of the coil and one level below, no via cells');
  const b1 = rows.find((r) => r.scope === 'TOP/A/B1'); assert.equal(b1.shapeCount, 82); assert.ok(b1.closed && b1.active); assert.ok(Math.abs(b1.minDistanceUm - 31) < 0.01);
  assert.ok(rows.find((r) => r.scope === 'TOP').ownOnly);
  open.add('TOP/A/B1');
  const opened = openRows(result, open); assert.deepEqual(scopes(opened).filter((x) => x.startsWith('TOP/A/B1')).sort(), ['TOP/A/B1', 'TOP/A/B1/M0']);
  const itself = opened.find((r) => r.scope === 'TOP/A/B1'); assert.equal(itself.shapeCount, 81); assert.equal(rowShapes(result, itself).indices.length, 81);
}

// ---- 150 000 shapes under 60 000 paths: seconds, in short slices -----------------------------------------------------------------
{
  const data = deep(500, 120, true); assert.ok(data.shapes.length > 120000 && Object.keys(data.deviceScopes).length > 60000);
  let slice = performance.now(); let longest = 0; let offers = 0;
  const started = performance.now();
  const layout = await packLayout(data, async () => { offers += 1; if (performance.now() - slice > 10) { longest = Math.max(longest, performance.now() - slice); await new Promise((r) => { setImmediate(r); }); slice = performance.now(); } });
  const packed = performance.now();
  let progress = 0;
  const result = keepOutCheck({ layout, regions: [region], layers: stack, coils: [coil], thresholdT: 0.5 }, (f) => { assert.ok(f >= progress); progress = f; });
  const done = performance.now();
  assert.equal(progress, 1); assert.equal(result.hits.index.length, data.shapes.length - 1); assert.ok(result.nodes.length < 2000);
  assert.ok(done - started < 30000, `${done - started} ms`);
  assert.ok(offers >= Math.floor(data.shapes.length / 512), 'packing can pause every 512 shapes'); // not the clock: a loaded machine stretches any slice
  console.log(`keep-out tests passed; ${data.shapes.length} shapes: packed in ${(packed - started).toFixed(0)} ms (longest slice ${longest.toFixed(0)} ms), checked in ${(done - packed).toFixed(0)} ms`);
}
