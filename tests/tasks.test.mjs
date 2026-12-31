// Progress is what was reported, weighted by what the work cost before.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Costs, Progress } from '../web/tasks.js';
import { runJob } from '../web/core/jobs.js';
import { loadExample } from './fixture.mjs';
import { frameBox } from '../web/framing.js';
import { driveFromSimulation } from '../web/excitation.js';

function setup(costs) {
  let time = 0; const calls = [];
  const row = { update: (patch) => calls.push(patch), done: () => calls.push('done'), fail: (m) => calls.push(`fail ${m}`), cancelled: () => calls.push('cancelled') };
  const store = { data: { costs }, get: (k) => store.data[k], set: (k, v) => { store.data[k] = v; } };
  const progress = new Progress({ tasks: { start: (spec) => { calls.push(spec); return row; } }, costs: new Costs(store), id: 'x', title: 'X', now: () => time, stages: [{ id: 'a', label: 'A', units: 100 }, { id: 'b', label: 'B', units: 300 }] });
  return { progress, calls, store, tick: (ms) => { time += ms; } };
}

test('stages, share and time left follow the measured speed', () => {
  const { progress, calls, store, tick } = setup({ a: 10, b: 10 });
  assert.deepEqual(calls[0].stages.map((s) => s.weight), [1000, 3000]);
  tick(200); progress.at('a', 0.1); tick(800); progress.at('a', 0.5); // half as fast as the last time
  assert.equal(progress.fraction, 0.125); assert.equal(progress.etaS, 1 + 6, 'the next stage is expected to be as slow');
  tick(1000); progress.at('b', 0);
  assert.equal(store.data.costs.a, 15, 'halfway between the last time and now');
  assert.equal(progress.fraction, 0.25);
  progress.at('b', 0.01); tick(1470); progress.at('b', 0.5); assert.ok(Math.abs(progress.etaS - 1.5) < 1e-9, `${progress.etaS}`);
  progress.at('b', 0.4); assert.equal(progress.share, 0.5, 'never backwards');
  new Costs(store).learn('find', 14, 900); assert.equal(store.data.costs.find, undefined, 'a tiny layout tells no speed');
  progress.done(); progress.fail('late'); assert.equal(calls.at(-1), 'done');
});

test('no time left for work that was never timed, and the bar goes on when the plan gets known', () => {
  const { progress, calls, tick } = setup(null);
  tick(800); progress.at('a', 0.9); assert.equal(progress.etaS, null); assert.equal(calls.at(-1).etaS, null);
  const before = progress.fraction;
  progress.replan([{ id: 'c', label: 'C', units: 10 }]); progress.at('a', 0.9);
  assert.deepEqual(progress.stages.map((s) => s.id), ['a', 'c']);
  assert.ok(progress.fraction <= before + 1e-9 && progress.fraction > 0.8 * before, `${before} -> ${progress.fraction}`);
  progress.fail('no memory'); assert.equal(calls.at(-1), 'fail no memory'); assert.equal(progress.active, false);
});

test('solver, cloud and surfaces report growing shares', () => {
  const { layers, coils: [coil] } = loadExample('octagon-inductor.json');
  const seen = (type, message) => { const list = []; const [result] = runJob(type, message, (f) => list.push(f)); assert.ok(list.length >= 3, `${type}: ${list.length}`); list.forEach((f, k) => assert.ok(f >= 0 && f <= 1 && (!k || f >= list[k - 1] - 1e-9), `${type}: ${list[k - 1]} -> ${f}`)); return result; };
  const { cells } = seen('analyze', { shapes: coil.members, layers, ports: coil.ports, options: { targetUnknowns: 6000 } });
  const zTable = Float64Array.from({ length: 513 }, (_, i) => -50 + i / 4);
  seen('cloud', { key: 'k', from: 0, to: 3000, falloffUm: 12, cells: [cells, cells], region: { x0: -90, x1: 90, y0: -90, y1: 90, zTable, heightUm: 128 } });
  const n = 12; const values = Float32Array.from({ length: n ** 3 }, (_, i) => 1 - Math.hypot((i % n) - 5.5, (Math.floor(i / n) % n) - 5.5, Math.floor(i / n / n) - 5.5) / 8);
  seen('surfaces', { values, dims: [n, n, n], origin: [0, 0, 0], span: [1, 1, 1], levels: [0.7, 0.5, 0.4] });
});

test('the camera sees the whole box from the direction it had', () => {
  const box = { min: [-100, -40, -30], max: [60, 90, 30] }; const fovDeg = 50; const aspect = 1.5;
  for (const position of [[300, 200, 100], [0, 500, 0], [-10, 5, 80]]) {
    const { position: eye, target } = frameBox(box, { position, target: [0, 0, 0], fovDeg, aspect });
    assert.deepEqual(target, [-20, 25, 0]);
    const dir = (v) => { const n = Math.hypot(...v); return v.map((c) => c / n); };
    const back = dir(eye.map((v, a) => v - target[a])); dir(position).forEach((v, a) => assert.ok(Math.abs(v - back[a]) < 1e-9));
    const side = dir(Math.abs(back[1]) > 0.999 ? [1, 0, 0] : [back[2], 0, -back[0]]); const up = [back[1] * side[2] - back[2] * side[1], back[2] * side[0] - back[0] * side[2], back[0] * side[1] - back[1] * side[0]];
    let fill = 0;
    for (let c = 0; c < 8; c += 1) {
      const p = [0, 1, 2].map((a) => ((c >> a) & 1 ? box.max[a] : box.min[a]) - eye[a]); const dot = (q) => p[0] * q[0] + p[1] * q[1] + p[2] * q[2];
      const t = Math.tan((fovDeg * Math.PI) / 360); const x = Math.abs(dot(side) / (-dot(back) * t * aspect)); const y = Math.abs(dot(up) / (-dot(back) * t));
      assert.ok(-dot(back) > 0 && x < 1 && y < 1, `${x} ${y}`); fill = Math.max(fill, x, y);
    }
    assert.ok(fill > 0.8, `not farther away than needed: ${fill}`);
  }
});

test('the centre tap of a differential coil is not one of its ends', () => {
  const end = (amps, away) => ({ terminal: { role: 'through', instance: 'TOP/L1', currentPeakA: amps, currentA: amps }, away });
  const drive = driveFromSimulation([end(3e-3, [60, 60]), end(12.5e-3, [0, 80]), end(12.1e-3, [80, 0])], { reachUm: 5 });
  assert.deepEqual([drive.currentA, drive.awayUm], [12.5e-3, 0]);
});
