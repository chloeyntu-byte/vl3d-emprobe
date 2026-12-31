// EMprobe in a real viewer (headless Chromium, software rendering).
//
//   VL3D_VIEWER=/path/to/layout-3d-viewer node tests/browser.test.mjs
//
// The viewer (1.3 or later) is started with this plugin mounted. playwright-core is taken from the
// viewer's node_modules or from PLAYWRIGHT_CORE. Optional: EMPROBE_OUTPUT (directory for screenshots
// and evidence.json), CHROMIUM_BIN, EMPROBE_STRESS=<shapes> (adds the large-layout check, needs
// VL3D_PYTHON). Without VL3D_VIEWER the test is skipped.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const viewer = process.env.VL3D_VIEWER && resolve(process.env.VL3D_VIEWER);
if (!viewer) { console.log('EMprobe browser test skipped: set VL3D_VIEWER'); process.exit(0); }
const plugin = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const playwright = process.env.PLAYWRIGHT_CORE || dirname(createRequire(join(viewer, 'package.json')).resolve('playwright-core/package.json'));
const { chromium } = await import(pathToFileURL(join(playwright, 'index.mjs')));
const work = mkdtempSync(join(tmpdir(), 'emprobe-browser-'));
const output = process.env.EMPROBE_OUTPUT || join(work, 'out');
mkdirSync(output, { recursive: true });
const data = join(work, 'data');
mkdirSync(data);

const example = (name) => JSON.parse(readFileSync(join(plugin, 'examples', name), 'utf8'));
const octagon = example('octagon-inductor.json');
const cells = [];
const addCell = (name, layout) => {
  writeFileSync(join(data, `${name}.json`), JSON.stringify({ ...layout, library: 'EX', cell: name, view: 'layout' }));
  cells.push({ library: 'EX', cell: name, view: 'layout', path: `data/${name}.json` });
};
addCell('OCT_IND', octagon);
addCell('TWIN_COILS', example('twin-coils.json'));
addCell('RF_DEMO', example('stacked-transformer.json'));
addCell('RX_DEMO', example('coil-in-circuit.json'));
addCell('HIER_DEMO', example('hierarchy-demo.json'));
// The same coil as a stream file without a layer map gives it: numbers instead of names, no roles.
const NUMBERS = { M1: '131:0', M5: '135:0', V5: '155:0', M6: '136:0' }; const renamed = (item) => ({ ...item, layer: NUMBERS[item.layer] });
addCell('BARE_IND', { ...octagon, shapes: octagon.shapes.map(renamed), pins: octagon.pins.map(renamed), layers: octagon.layers.map(({ name, zBottomUm, zTopUm }, index) => ({ index, name: NUMBERS[name], zBottomUm, zTopUm, semantic: 'unknown', kind: 'unknown' })) });
// Only the underpass and its vias are on layers nobody knows; 300:0 is a marker over the whole coil.
const half = (item) => ({ ...(item.layer === 'M5' || item.layer === 'V5' ? renamed(item) : item), hierPath: item.hierPath.replace('OCT_IND', 'HALF_IND') });
addCell('HALF_IND', { ...octagon, instances: (octagon.instances || []).map((i) => ({ ...i, hierPath: i.hierPath.replace('OCT_IND', 'HALF_IND') })), shapes: [...octagon.shapes, { ...octagon.shapes[0], id: 98, type: 'polygon', layer: '300:0', net: '', hierPath: 'OCT_IND/SPIRAL', points: [[-40, -60], [40, -60], [60, -40], [60, 40], [40, 60], [-40, 60], [-60, 40], [-60, -40]], bbox: { min: [-60, -60], max: [60, 60] } }].map(half), pins: octagon.pins.map(half), layers: [...octagon.layers, { name: '300:0' }].map((l) => (l.name === '300:0' ? { index: 9, name: l.name, semantic: 'unknown', kind: 'unknown' } : l.name === 'M5' || l.name === 'V5' ? { index: l.index, name: NUMBERS[l.name], semantic: 'unknown', kind: 'unknown' } : l)) });
addCell('NOPIN_IND', { ...octagon, pins: [] });
addCell('THIN_IND', { ...octagon, layers: octagon.layers.map((l) => (l.name === 'M6' ? { ...l, zTopUm: 5.4, thicknessUm: 0.4 } : l)) });
if (process.env.EMPROBE_STRESS) {
  const file = join(work, 'stress.json');
  execFileSync(process.env.VL3D_PYTHON || 'python3', [join(viewer, 'tools/make_stress_layout.py'), '--shapes', process.env.EMPROBE_STRESS, '--output', file], { stdio: 'inherit' });
  const stress = JSON.parse(readFileSync(file, 'utf8'));
  // The octagon inductor as one module of the large layout, on its own layers.
  const own = (layer) => `IND_${layer}`;
  const layers = [...stress.layers, ...octagon.layers.map((l) => ({ ...l, name: own(l.name), ...(l.lowerLayer ? { lowerLayer: own(l.lowerLayer), upperLayer: own(l.upperLayer) } : {}) }))];
  const path = `${stress.shapes[0].hierPath.split('/')[0]}/L_IND0`;
  addCell('STRESS', {
    ...stress, layers,
    shapes: [...stress.shapes, ...octagon.shapes.map((s, k) => ({ ...s, id: 9e6 + k, layer: own(s.layer), hierPath: path }))],
    instances: [...(stress.instances || []), { hierPath: path, name: 'L_IND0', master: { library: 'EX', cell: 'OCT_IND', view: 'layout' }, bbox: octagon.bbox }],
    pins: [...(stress.pins || []), ...octagon.pins.map((p, k) => ({ ...p, id: 9e6 + k, layer: own(p.layer), hierPath: path }))],
  });
}
writeFileSync(join(data, 'manifest.json'), JSON.stringify({ schemaVersion: 2, cells }));

const server = spawn(process.execPath, [join(viewer, 'tools/server.mjs'), '--root', viewer, '--host', '127.0.0.1', '--port', '0',
  '--data-dir', data, '--state-dir', join(work, 'state'), '--extension', plugin], { stdio: ['ignore', 'pipe', 'pipe'],
  // a configuration of its own: the technology edits below are kept there, not with the user's
  env: { ...process.env, VL3D_PLUGINS: '', VL3D_EXTENSIONS: '', VL3D_CONFIG_DIR: join(work, 'config'), VL3D_CONFIG: join(work, 'config/none.json') } });
let log = '';
server.stdout.on('data', (chunk) => { log += chunk; });
server.stderr.on('data', (chunk) => { log += chunk; });
const evidence = { screenshots: [] };
let browser; let page; let base;

// Runs `fn(handle, arg)` in the page, handle being what the plugin's activate() returned.
const em = (fn, arg) => page.evaluate(`(${fn})(window.VL3D.extensions.get('emprobe'), ${arg === undefined ? 'undefined' : JSON.stringify(arg)})`);
const idle = async () => {
  await page.waitForFunction(() => window.VL3D.modes.active() === 'emprobe' && window.VL3D.extensions.get('emprobe')?.session.updating, null, { timeout: 180000 });
  return em((h) => h.idle());
};
const frame = async () => {
  await page.evaluate(() => window.VL3D.requestRender());
  await page.waitForTimeout(60);
  await page.waitForFunction(() => window.__VL3D_STATE.idleRender, null, { timeout: 180000 });
};
const shot = async (name) => {
  await frame();
  const path = join(output, `${name}.png`);
  await page.screenshot({ path });
  evidence.screenshots.push(`${name}.png`);
  return readFileSync(path);
};
const open = async (cell, query = '') => {
  await page.goto(`${base}?library=EX&cell=${cell}&view=layout&style=studio&theme=dark${query}`);
  await page.waitForFunction((name) => window.__VL3D_STATE?.cell === name && window.__VL3D_STATE.idleRender, cell, { timeout: 300000 });
  await page.evaluate(() => window.VL3D.ready);
};
const view = async (name) => { await em((h, v) => h.setSetting('view', v), name); return idle(); };
const pick = (role, name) => page.locator('#emprView').getByRole(role, { name, exact: true }).click();
const framePath = async () => { await frame(); return page.evaluate(() => window.__VL3D_PERF?.frame?.path || null); };
const objects = () => page.evaluate(() => {
  let scene = window.VL3D.camera.object();
  while (scene.parent) scene = scene.parent;
  const found = {};
  scene.traverse((node) => { if (/^emprobe-/.test(node.name || '')) found[node.name] = (found[node.name] || 0) + 1; });
  return found;
});
const leftovers = async () => ({
  objects: await objects(),
  ...(await page.evaluate(() => {
    const session = window.VL3D.extensions.get('emprobe')?.session;
    return {
      panels: document.querySelectorAll('details[data-mode="emprobe"], .vl3d-dock[data-mode="emprobe"], .empr-tip').length,
      labels: document.querySelectorAll('.vl3d-ext-label').length, legends: document.querySelectorAll('.vl3d-ext-legend').length,
      shapeLayer: window.VL3D.overlay.shapeLayer(), listeners: session ? session.offs.length : 0, worker: session ? [session.worker, session.checker, session.surfacer].some((w) => !!w.worker) : false,
    };
  })),
});
// Every state of this plugin's tasks as the viewer announces it, and how good the shown time left was.
const watchTasks = () => page.evaluate(() => {
  window.__tasks = [];
  window.VL3D.on('tasks:changed', ({ tasks }) => { for (const t of tasks) if (t.source === 'emprobe') window.__tasks.push({ at: performance.now(), id: t.id, state: t.state, stage: t.stage, fraction: t.fraction, etaS: t.etaS, elapsedS: t.elapsedS, message: t.message }); });
});
const taskHistory = async (id) => (await page.evaluate(() => window.__tasks)).filter((t) => t.id === id);
const accuracy = (list) => {
  const end = list.find((t) => t.state === 'done'); if (!end) return null;
  const running = list.filter((t) => t.state === 'running' && t.at < end.at);
  return { tookS: end.elapsedS, samples: running.map((t) => ({ s: +t.elapsedS.toFixed(2), stage: t.stage, shown: +(t.fraction ?? 0).toFixed(3), etaS: t.etaS == null ? null : +t.etaS.toFixed(2), leftS: +((end.at - t.at) / 1000).toFixed(2) })) };
};
const NOTHING = { objects: {}, panels: 0, labels: 0, legends: 0, shapeLayer: null, listeners: 0, worker: false };

try {
  for (let k = 0; k < 600 && !base; k += 1) {
    const line = log.split('\n').find((text) => text.startsWith('VL3D_READY '));
    if (line) base = `http://127.0.0.1:${JSON.parse(line.slice(11)).port}/public/`;
    else if (server.exitCode !== null) throw new Error(log);
    else await new Promise((done) => { setTimeout(done, 50); });
  }
  assert.ok(base, log);
  const executablePath = [process.env.CHROMIUM_BIN, '/usr/bin/chromium-browser', '/usr/bin/chromium', '/usr/bin/google-chrome-stable', '/usr/bin/google-chrome'].filter(Boolean).find((path) => existsSync(path));
  browser = await chromium.launch({ executablePath, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  page = await browser.newPage({ viewport: { width: 1600, height: 960 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  // Chrome asks every server for /favicon.ico; that 404 says nothing about the plugin.
  page.on('console', (message) => { if (message.type() === 'error' && !/\/favicon\.ico$/.test(message.location()?.url || '')) errors.push(message.text()); });

  // ---- off after loading, nothing imported; on from the Analysis menu --------------------------------
  await open('OCT_IND');
  assert.equal(await page.evaluate(() => window.VL3D.modes.active()), null);
  assert.equal(await page.evaluate(() => window.VL3D.extensions.get('emprobe')), undefined, 'lazy: not imported');
  assert.deepEqual(await leftovers(), NOTHING);
  await watchTasks();
  await page.locator('#vl3dModeButton').click();
  await page.locator('.vl3d-modes-item[data-mode="emprobe"]').click();
  let state = await idle();
  {
    const list = await taskHistory('update'); const order = ['find', 'solve', 'field', 'draw'];
    assert.equal(list.at(-1).state, 'done'); assert.equal(list[0].stage, 'find');
    assert.ok(new Set(list.map((t) => t.stage)).size >= 3, JSON.stringify(list));
    list.forEach((t, k) => { if (k) assert.ok(order.indexOf(t.stage) >= order.indexOf(list[k - 1].stage) && t.fraction >= list[k - 1].fraction - 0.02, JSON.stringify([list[k - 1], t])); });
    evidence.firstUpdate = accuracy(list);
  }
  assert.equal(state.coils.length, 1);
  assert.deepEqual([...state.coils[0].ports].sort(), ['P1', 'P2']);
  const { inductanceH, resistanceOhm, viaOhm } = state.coils[0].summary;
  assert.ok(inductanceH > 0.4e-9 && inductanceH < 0.52e-9, `L ${inductanceH}`);
  // 1.51 ohm of metal and two of the four cuts (the others miss the spiral), 2 ohm each in the viewer's table
  assert.ok(Math.abs(viaOhm - 1) < 0.02 && resistanceOhm > 2.4 && resistanceOhm < 2.65, `R ${resistanceOhm}, vias ${viaOhm}`);
  {
    const line = page.locator('#emprDevices .sub').first(); assert.ok((await line.innerText()).includes('(vias 1.00)'), await line.innerText());
    assert.ok((await line.getAttribute('title')).includes('V5 2 Ω per cut (assumed)'), await line.getAttribute('title'));
    await page.evaluate(() => window.VL3D.tech.set({ layers: { V5: { resistancePerCutOhm: 0.5 } } }));
    await page.waitForFunction(() => Math.abs((window.VL3D.extensions.get('emprobe').state().coils?.[0]?.summary?.viaOhm ?? 0) - 0.25) < 0.01, null, { timeout: 60000 }); await idle();
    assert.ok((await line.getAttribute('title')).includes('V5 0.5 Ω per cut.'), await line.getAttribute('title'));
    await page.evaluate(() => window.VL3D.tech.reset()); await page.waitForFunction((r) => Math.abs((window.VL3D.extensions.get('emprobe').state().coils?.[0]?.summary?.resistanceOhm ?? 0) - r) < 1e-6, resistanceOhm, { timeout: 60000 }); state = await idle();
  }
  assert.equal(await page.locator('#emprDrive [data-source]').getAttribute('data-source'), 'default');
  evidence.octagon = { L_nH: inductanceH * 1e9, R_ohm: resistanceOhm, peakT: state.peakT, timings: state.timings };

  // Nobody chose a frequency: the fundamental of a simulated drive is used, and the result says so.
  {
    const at = (name) => { const box = octagon.pins.find((p) => p.name === name).worldBBox; return { x: 0.5 * (box.min[0] + box.max[0]), y: 0.5 * (box.min[1] + box.max[1]) }; };
    const simulated = (frequencyHz) => page.evaluate(([list, hz]) => window.VL3D.excitation.set({ schema: 'vl3d.excitation.v1', source: 'simulation', frequencyHz: hz, terminals: list }, { source: 'simulation' }), [['P1', 'P2'].map((name, k) => ({ id: name, role: 'through', instance: 'L0', at: { ...at(name), layer: k ? 'M5' : 'M6' }, currentA: k ? -4e-3 : 4e-3, currentRmsA: 3e-3, currentPeakA: 6e-3 })), frequencyHz]);
    await simulated(10.1e9); state = await idle();
    assert.deepEqual([state.settings.frequencyHz, state.frequencyFrom], [10.1e9, 'simulation']);
    assert.ok(Math.abs(state.skin[0].deltaUm - 2.09 / Math.sqrt(10.1) ) < 0.1, `skin depth at f0: ${state.skin[0].deltaUm}`);
    assert.ok((await page.locator('#emprDevices').innerText()).includes('at 10.1 GHz')); assert.equal((await page.locator('#emprF0').innerText()).trim(), 'Using f0 10.1 GHz from simulation');
    assert.equal(await page.evaluate(() => JSON.stringify({ ...localStorage }).includes('10100000000')), false, 'not kept as the frequency of the user');
    await page.evaluate(() => window.VL3D.excitation.clear()); state = await idle(); assert.deepEqual([state.settings.frequencyHz, state.frequencyFrom], [5e9, 'default']);
    await simulated(10.1e9); await idle(); await em((h) => h.setSetting('frequencyHz', 28e9)); await simulated(12e9); state = await idle();
    assert.deepEqual([state.settings.frequencyHz, state.frequencyFrom], [28e9, 'user'], 'a typed frequency stays');
    await page.evaluate(() => window.VL3D.excitation.clear()); await em((h) => h.setSetting('frequencyHz', 5e9)); state = await idle();
  }

  // ---- points: default view, one draw call, linear / log, threshold ---------------------------------------
  assert.equal(state.settings.view, 'points');
  assert.equal(state.settings.scale, 'log');
  assert.equal(state.points.total, 30000);
  assert.ok(state.points.shown > 5000 && state.points.shown < 30000, `${state.points.shown} shown`);
  assert.equal(state.blocks[0].volume, null, 'no volume is computed for the point view');
  {
    // The host draws the same positions the plugin computed.
    const off = await em((h) => {
      const { points } = h.session; let object = null; let root = window.VL3D.camera.object(); while (root.parent) root = root.parent;
      root.traverse((node) => { if (node.isPoints && node.geometry.getAttribute('position')?.count === points.values.length) object = node; });
      const drawn = object.geometry.getAttribute('position').array; return drawn.reduce((m, v, k) => Math.max(m, Math.abs(v - points.world[k])), 0);
    });
    assert.ok(off < 0.5, `host cloud off by ${off}`);
  }
  const images = { log: await shot('points-log') };
  await pick('radio', 'Linear');
  state = await em((h) => h.state());
  assert.equal(state.points.log, false);
  assert.equal(state.points.min, 0);
  images.linear = await shot('points-linear');
  assert.notDeepEqual(images.linear, images.log);
  await pick('radio', 'Log');
  // Tighter threshold: only points at or above it are drawn (counted from the values themselves).
  const wide = (await em((h) => h.state())).points;
  await em((h) => h.setSetting('showDb', 18));
  const tight = await em((h) => {
    const { points } = h.session; const s = h.state().points;
    return { ...s, weakest: points.values[points.first], reference: points.values.filter((v) => v >= s.threshold).length };
  });
  assert.ok(tight.shown < 0.6 * wide.shown, `${wide.shown} -> ${tight.shown}`);
  assert.equal(tight.shown, tight.reference);
  assert.ok(tight.weakest >= tight.threshold);
  images.tight = await shot('points-threshold-tight');
  {
    // A slider step redraws the overlay only; the layout comes from the stored picture.
    await em((h) => h.setSetting('showDb', 20)); evidence.thresholdFrame = await framePath();
    await em((h) => h.setSetting('opacity', 0.7)); assert.equal(await framePath(), 'cached');
    await em((h) => h.setSetting('scale', 'linear')); assert.equal(await framePath(), 'cached');
    await em((h) => { h.setSetting('scale', 'log'); h.setSetting('opacity', 0.75); });
    assert.equal(evidence.thresholdFrame, 'cached');
  }
  await em((h) => h.setSetting('showDb', 36));
  evidence.points = { wide, tight };
  // Density presets; the outline of the coil lies over the points and can be switched off.
  await pick('radio', '8 k'); state = await idle(); assert.equal(state.points.total, 8000); assert.equal((await objects())['emprobe-outline'], 1); await shot('points-sparse');
  await em((h) => h.setSetting('outline', false)); assert.equal((await objects())['emprobe-outline'], undefined); await em((h) => h.setSetting('outline', true));
  await pick('radio', '30 k'); state = await idle(); assert.equal(state.points.total, 30000);

  // Hover a point: the read-out appears; click pins it.
  const target = await em((h) => {
    const { points, pointer } = h.session; const camera = window.VL3D.camera.object(); const rect = pointer.canvas.getBoundingClientRect();
    const v = new window.VL3D.THREE.Vector3();
    for (let q = points.first; q < points.values.length; q += 7) {
      v.fromArray(points.world, 3 * q).project(camera);
      if (Math.abs(v.x) < 0.6 && v.y > 0.35 && v.y < 0.8) return { x: rect.left + ((v.x + 1) * rect.width) / 2, y: rect.top + ((1 - v.y) * rect.height) / 2 };
    }
    return null;
  });
  assert.ok(target, 'a point above the winding on screen');
  await page.mouse.move(target.x - 30, target.y);
  await page.mouse.move(target.x, target.y, { steps: 3 });
  await page.waitForFunction(() => { const tip = document.querySelector('.empr-tip'); return tip && !tip.hidden && /[mµ]T/.test(tip.textContent); }, null, { timeout: 30000 });
  evidence.hover = await page.locator('.empr-tip').innerText();
  evidence.hoverMs = await em((h, p) => { const t = []; for (let k = 0; k < 21; k += 1) { const t0 = performance.now(); h.session.pointer.read(p.x + k, p.y, null); t.push(performance.now() - t0); } return t.sort((a, b) => a - b)[10]; }, target);
  await page.mouse.click(target.x, target.y);
  await page.waitForFunction(() => window.VL3D.extensions.get('emprobe').state().probe, null, { timeout: 30000 });
  state = await em((h) => h.state());
  const exact = await em((h) => { const { at } = h.state().probe; return h.session.fieldAtPoint(at.x, at.y, at.zUm); });
  assert.ok(Math.abs(state.probe.valueT / exact - 1) < 0.1, `point value ${state.probe.valueT} against ${exact}`);
  evidence.probe = { ...state.probe, exact };
  // The panel names the field in the middle of the coil.
  const centre = await em((h) => h.session.centreField(h.session.coils[0]));
  assert.ok(centre > 0.05 && centre < 0.12, `centre ${centre} T`);
  assert.ok((await page.locator('#emprFacts').innerText()).includes('Centre'));

  // ---- waits: one row in the task area, the same number in the panel; Cancel, failure ----------------------------
  {
    const row = (state_) => page.locator(`.vl3d-task[data-source="emprobe"][data-task="update"]${state_ ? `[data-state="${state_}"]` : ''}`);
    const heavy = async (resolution) => { await page.evaluate(() => { window.__tasks = []; }); await em((h, n) => { h.setSetting('resolution', n); h.setSetting('view', 'shells'); }, resolution); };
    await heavy(96); await row('running').waitFor({ timeout: 30000 });
    const same = await em((h) => { const t = window.VL3D.extensions.get('emprobe').session.progress; return { bar: document.querySelector('#emprBusy [role=progressbar]').getAttribute('aria-valuenow'), label: document.querySelector('#emprBusy').innerText, own: Math.round(100 * t.fraction), stage: t.stage.label }; });
    assert.equal(Number(same.bar), same.own); assert.ok(same.label.includes(same.stage), JSON.stringify(same)); await shot('task-row');
    await idle(); const list = await taskHistory('update'); assert.equal(list.at(-1).state, 'done'); evidence.shells96 = accuracy(list);
    assert.ok(list.filter((t) => t.stage === 'field').length >= 4, 'the field reports what is computed'); assert.ok(list.some((t) => t.stage === 'shells'));
    assert.equal(await page.locator('#emprBusy > *').count(), 0); await row().waitFor({ state: 'detached', timeout: 10000 });
    // Cancel in the task area.
    await em((h) => h.setSetting('view', 'points')); await idle(); await em((h) => h.session.fields.clear());
    await heavy(96); await row('running').waitFor({ timeout: 30000 }); await row().locator('.vl3d-task-close').click(); await page.locator('#emprAgain').waitFor();
    state = await em((h) => h.state()); assert.ok(state.stopped && !state.progress); assert.equal((await taskHistory('update')).some((t) => t.state === 'done'), false);
    await page.locator('#emprAgain').click(); state = await idle(); assert.deepEqual([state.stopped, state.blocks[0].volume.dims[0]], [false, 96]); assert.equal(await page.locator('#emprAgain').count(), 0);
    // A failure stays until it is dismissed.
    await em((h) => { const { worker } = h.session; const { request } = worker; h.session.fields.clear(); worker.request = (type, ...rest) => { if (type !== 'volume') return request.call(worker, type, ...rest); worker.request = request; return Promise.reject(new Error('out of memory')); }; });
    await heavy(64); await em((h) => h.idle()); await row('failed').waitFor({ timeout: 10000 }); await page.waitForTimeout(3500);
    assert.ok((await row('failed').innerText()).includes('out of memory')); assert.ok((await page.locator('#emprStatus').innerText()).includes('out of memory')); await shot('task-failed');
    await row().locator('.vl3d-task-close').click(); await row().waitFor({ state: 'detached' });
    await page.locator('#emprAgain').click(); await idle(); await view('points');
  }

  // ---- shells and slice ----------------------------------------------------------------------------------------
  await pick('tab', 'Shells');
  state = await idle();
  assert.equal(state.settings.view, 'shells');
  assert.equal(Math.max(...state.blocks[0].volume.dims), 64);
  assert.deepEqual(await objects(), { 'emprobe-volume': 1, 'emprobe-shell': 3, 'emprobe-outline': 1 });
  images.shells = await shot('shells');
  // Fit field: every drawn shell is inside the picture; the note says when the outer one is cut.
  await page.locator('#emprFitField').click(); await frame();
  const outside = await em((h) => { const camera = window.VL3D.camera.object(); camera.updateMatrixWorld(); const v = new window.VL3D.THREE.Vector3(); let worst = 0; for (const view of h.session.volumes) for (const { geometry } of view.shells) { const p = geometry.getAttribute('position'); for (let q = 0; q < p.count; q += 5) { v.fromBufferAttribute(p, q).project(camera); worst = Math.max(worst, Math.abs(v.x), Math.abs(v.y)); } } return worst; });
  assert.ok(outside < 1 && outside > 0.5, `shells fill ${outside} of the picture`); await shot('fit-field');
  const cut = await em((h) => ({ edge: h.session.edge, note: document.querySelector('#emprCut').textContent, min: h.state().settings.rangeDb })); assert.equal(cut.edge > -cut.min, cut.note.includes('cut there'), JSON.stringify(cut)); evidence.cut = cut;
  await page.evaluate(() => window.VL3D.camera.fit());
  state = await view('slice');
  assert.deepEqual(await objects(), { 'emprobe-volume': 1, 'emprobe-slice': 1, 'emprobe-outline': 1 });
  await em((h) => { h.setSetting('sliceAxis', 'y'); h.setSetting('slicePosition', 0.5); });
  images.slice = await shot('slice');
  assert.notDeepEqual(images.shells, images.slice);

  // ---- skin: runs of the thick metal; table and labels follow the frequency at once ----------------------------------
  state = await view('skin');
  assert.deepEqual(state.skin.map((r) => [r.layer, +r.widthUm.toFixed(2), r.count]), [['M6', 6, 20]], 'M5 (0.6 um) and M1 are thin: not listed');
  await em((h) => h.setSetting('frequencyHz', 28e9));
  state = await em((h) => h.state());
  const delta = 0.3949; // copper at 28 GHz, um
  assert.ok(Math.abs(state.skin[0].widthShare - (2 * delta) / 6) < 0.001, `2d/w ${state.skin[0].widthShare}`);
  assert.equal(state.skinShown.cores, 20);
  assert.deepEqual(await objects(), { 'emprobe-skin-core': 1, 'emprobe-skin-shell': 1, 'emprobe-skin-edges': 1 });
  assert.ok(state.labels >= 1);
  assert.ok((await page.locator('#emprSkinTable').innerText()).includes('13%'));
  assert.ok((await page.locator('#emprSkinNote').evaluate((node) => node.textContent)).includes('both w and t exceed 2δ'));
  evidence.skin28 = state.skin[0];
  await shot('skin-overview');
  // A table row leads to one of its lines, near enough to see the core.
  const away = await page.evaluate(() => window.VL3D.camera.get()); await page.locator('#emprSkinTable').getByText('M6').first().click(); await page.waitForTimeout(900); await frame();
  const close = await page.evaluate(() => window.VL3D.camera.get()); const far = (c) => Math.hypot(...c.position.map((v, k) => v - c.target[k]));
  assert.ok(far(close) < 0.4 * far(away), `${far(away)} -> ${far(close)}`); await shot('skin-zoom-to-line');
  await page.locator('#emprZoom').click(); await page.waitForTimeout(900); await frame(); assert.ok(far(await page.evaluate(() => window.VL3D.camera.get())) > 1.5 * far(close));
  await em(() => window.VL3D.camera.flyTo({ bbox: { min: [-14, 38], max: [24, 62] }, zUm: 5.6 }, { animate: false }));
  await shot('skin-closeup');
  await em((h) => h.setSetting('frequencyHz', 1e9));
  state = await em((h) => h.state());
  assert.equal(state.skinShown.cores, 0, '1 GHz: 1.2 um metal is thinner than 2 delta, no core');
  assert.equal(state.skin[0].racOverRdc, 1);
  evidence.frequencyDrag = await em((h) => {
    const t = [];
    for (let k = 0; k < 40; k += 1) { const t0 = performance.now(); h.setSetting('frequencyHz', 10 ** (9 + k / 25)); t.push(performance.now() - t0); }
    t.sort((a, b) => a - b);
    return { medianMs: t[20], maxMs: t[39] };
  });
  assert.ok(evidence.frequencyDrag.medianMs < 50, `skin update ${evidence.frequencyDrag.medianMs} ms`);
  await view('points');
  evidence.recolour = await em((h) => {
    const middle = (work) => { const t = []; for (let k = 0; k < 21; k += 1) { const t0 = performance.now(); work(k); t.push(performance.now() - t0); } return t.sort((a, b) => a - b)[10]; };
    const drive = h.session.drive.get(h.session.coils[0].key);
    const driveMs = middle((k) => { drive.currentA = 1 + k / 20; h.session.combine(); });
    drive.currentA = 1; h.session.combine();
    const thresholdMs = middle((k) => h.setSetting('showDb', 20 + k));
    h.setSetting('showDb', 36);
    return { driveMs, thresholdMs };
  });
  assert.ok(evidence.recolour.driveMs < 50, `recolour ${evidence.recolour.driveMs} ms`);
  await em((h) => h.setSetting('frequencyHz', 5e9));
  await em(() => window.VL3D.camera.fit());

  // ---- drive from the excitation document: phasor, then transient statistics -----------------------------------------------
  const drive = async (terminals) => {
    await page.evaluate((list) => window.VL3D.excitation.set({ schema: 'vl3d.excitation.v1', source: 'simulation', label: 'tran', terminals: list }, { source: 'simulation' }), terminals);
    return idle();
  };
  const reference = await idle(); const winding = reference.coils[0].summary; const solved0 = reference.requests.analyze;
  const through = (at, currentA) => ({ id: `L0 ${currentA}`, role: 'through', instance: 'L0', at: { ...at, layer: 'M6' }, currentA, currentRmsA: 3e-3, currentPeakA: 6e-3 });
  const portAt = (name) => { const box = octagon.pins.find((p) => p.name === name).worldBBox; return { x: 0.5 * (box.min[0] + box.max[0]), y: 0.5 * (box.min[1] + box.max[1]) }; };
  // Simulated current at the ports: other amplitude, same winding.
  state = await drive([{ ...through(portAt('P1'), 4e-3) }, { ...through(portAt('P2'), -4e-3), at: { ...portAt('P2'), layer: 'M5' } }]);
  assert.deepEqual([state.coils[0].currentA, ...state.coils[0].ports], [6e-3, ...reference.coils[0].ports]);
  assert.ok(Math.abs(state.peakT / reference.peakT - 6e-3) < 1e-4, `${state.peakT} / ${reference.peakT}`);
  assert.deepEqual([state.coils[0].summary, state.requests.analyze], [winding, solved0], 'L and Rdc do not depend on where the current comes from, nothing is solved again');
  assert.ok((await page.locator('#emprDrive').innerText()).includes('Driven by simulated current: 3 mA rms, 6 mA peak'), await page.locator('#emprDrive').innerText());
  assert.equal(await page.locator('#emprDrive .empr-warn').count(), 0);
  await shot('simulated-drive');
  // Its fundamental is offered, never applied; a typed frequency survives new documents and switches.
  await em((h) => h.setSetting('frequencyHz', 28e9));
  await page.evaluate((list) => window.VL3D.excitation.set({ schema: 'vl3d.excitation.v1', source: 'simulation', frequencyHz: 10.06e9, terminals: list }, { source: 'simulation' }), [through(portAt('P1'), 5e-3), { ...through({ x: 0, y: 49 }, -5e-3) }]);
  await idle();
  await em((h) => h.session.setDrive(h.session.coils[0], { enabled: false })); await idle();
  await em((h) => h.session.setDrive(h.session.coils[0], { enabled: true })); state = await idle();
  assert.equal(state.settings.frequencyHz, 28e9); assert.equal((await page.locator('#emprF0').innerText()).trim(), 'Use f0 10.06 GHz from simulation');
  assert.equal((await page.evaluate(() => window.VL3D.excitation.get())).source, 'simulation', 'switching a winding does not touch the simulated drive');
  // One of these ends sits on the winding, not at a port: said, and still driven from port to port.
  assert.deepEqual(state.coils[0].summary, winding); assert.ok((await page.locator('#emprDrive .empr-warn').innerText()).includes('not at its ports'));
  await page.locator('#emprF0').click(); assert.equal((await em((h) => h.state())).settings.frequencyHz, 10.06e9);
  assert.equal((await page.locator('#emprF0').innerText()).trim(), 'Using f0 10.06 GHz from simulation');
  await em((h) => h.setSetting('frequencyHz', 5e9));
  // Typed values stay in the panel then; without a simulation they go to the shared document.
  await em((h) => h.session.setDrive(h.session.coils[0], { currentA: 0.5 })); assert.equal((await em((h) => h.state())).coils[0].currentA, 0.5);
  assert.equal((await page.evaluate(() => window.VL3D.excitation.get())).source, 'simulation');
  await page.evaluate(() => window.VL3D.excitation.clear());
  assert.equal((await idle()).coils[0].currentA, 1); assert.equal(await page.locator('#emprF0').isVisible(), false);
  await em((h) => h.session.setDrive(h.session.coils[0], { currentA: 0.5 }));
  assert.deepEqual((await page.evaluate(() => window.VL3D.excitation.get())).terminals.map((t) => t.currentA).sort(), [-0.5, 0.5]);
  await page.evaluate(() => window.VL3D.excitation.clear());
  assert.equal((await idle()).coils[0].currentA, 1);

  // ---- the engine's list and technology table ------------------------------------------------------------------------------------
  {
    const requests = async () => (await em((h) => h.state())).requests;
    await page.evaluate(() => window.VL3D.selection.selectInstance('OCT_IND/SPIRAL'));
    await page.locator('#emprAdd').click();
    await page.waitForFunction(() => window.VL3D.extensions.get('emprobe').state().modules.some((m) => m.source === 'user'));
    state = await idle();
    assert.deepEqual(state.modules.map((m) => [m.hierPath, m.source]), [['OCT_IND/SPIRAL', 'user']]);
    assert.ok(state.coils[0].portsGuessed && state.coils[0].summary.resistanceOhm > 0);
    await em((h) => h.session.passives.remove(h.session.coils[0]));
    await page.evaluate(() => { for (const u of window.VL3D.passives.user()) window.VL3D.passives.remove(u.id); });
    state = await idle();
    assert.equal(state.coils.length, 1); assert.equal(state.modules[0].source, 'name');
    // Thick or thin and the conductivity come from the Technology window, and the table follows at once.
    await view('skin');
    const before = await requests();
    await page.evaluate(() => window.VL3D.tech.set({ layers: { M5: { thickClass: 'thick' } } }));
    await page.waitForFunction(() => window.VL3D.extensions.get('emprobe').state().skin.some((r) => r.layer === 'M5'), null, { timeout: 30000 });
    assert.equal((await requests()).analyze, before.analyze, 'thick or thin needs no new solution');
    const delta5 = (await em((h) => h.state())).skin.find((r) => r.layer === 'M6').deltaUm;
    await page.evaluate(() => window.VL3D.tech.set({ layers: { M6: { conductivitySPerM: 1.45e7 } } }));
    await page.waitForFunction((d) => Math.abs(window.VL3D.extensions.get('emprobe').state().skin.find((r) => r.layer === 'M6').deltaUm / d - 2) < 0.01, delta5, { timeout: 30000 });
    state = await idle(); assert.ok(state.coils[0].summary.resistanceOhm > 4, `Rdc follows the conductivity: ${state.coils[0].summary.resistanceOhm}`);
    // A thickness from the Technology window: class, skin table, Rdc and L follow, and so does the picture.
    await page.evaluate(() => window.VL3D.tech.reset()); const thin = await idle();
    await page.evaluate(() => window.VL3D.tech.set({ layers: { M6: { thicknessUm: 3.6 } } }));
    await page.waitForFunction((r) => { const c = window.VL3D.extensions.get('emprobe').state().coils?.[0]?.summary; return c && Math.abs(c.resistanceOhm - r) > 0.1; }, thin.coils[0].summary.resistanceOhm, { timeout: 60000 });
    const metal = ({ coils: [{ summary }] }) => summary.resistanceOhm - summary.viaOhm; const thickState = await idle(); const m6 = (s) => s.skin.find((r) => r.layer === 'M6'); evidence.thickness = { before: thin.coils[0].summary, after: thickState.coils[0].summary, skin: m6(thickState) };
    assert.equal(+m6(thickState).thicknessUm.toFixed(3), 3.6); assert.ok(m6(thickState).heightShare < m6(thin).heightShare && m6(thickState).racOverRdc > m6(thin).racOverRdc);
    assert.ok(metal(thickState) < 0.6 * metal(thin) && Math.abs(thickState.coils[0].summary.inductanceH / thin.coils[0].summary.inductanceH - 1) > 1e-4);
    // The viewer draws the new heights: core, outline, cloud and field region sit on them, none on the old ones (the height table of the field rounds the edge of the stack by a few tenths of a µm).
    await page.waitForFunction(() => Math.abs(window.VL3D.stack.layers().find((l) => l.name === 'M6').zTopUm - 8.6) < 1e-6, null, { timeout: 30000 }); await page.waitForTimeout(1000);
    const top = (name) => em((h, wanted) => {
      let object = null; let scene = window.VL3D.camera.object(); while (scene.parent) scene = scene.parent; scene.traverse((node) => { if (node.name === wanted) object = node; });
      const p = object.geometry.getAttribute('position'); let y = -Infinity; for (let q = 0; q < p.count; q += 1) y = Math.max(y, p.getY(q));
      const { session } = h; const span = window.VL3D.stack.worldSpan('M6'); const g = session.blocks[0]?.geometry;
      return { y, metal: span.y1, inField: g ? session.layoutPoint([g.origin[0] + g.span[0] / 2, span.y1, g.origin[2] + g.span[2] / 2]).zUm : null, drawn: session.zMap.toDrawn(8.6), points: session.points ? window.VL3D.stack.toWorld(0, 0, 8.6).y : null };
    }, name);
    await idle(); evidence.heights = { skin: await top('emprobe-skin-shell') }; await view('points'); evidence.heights.outline = await top('emprobe-outline'); await shot('new-heights');
    for (const at of Object.values(evidence.heights)) assert.ok(Math.abs(at.y - at.metal) < 0.02 * Math.abs(at.metal) && Math.abs(at.inField - 8.6) < 0.4 && Math.abs(at.drawn - 8.6) < 1e-6, JSON.stringify(evidence.heights));
    await view('skin');
    await page.evaluate(() => window.VL3D.tech.set({ layers: { M6: { thicknessUm: 0.3 } } }));
    await page.waitForFunction(() => !window.VL3D.extensions.get('emprobe').state().skin.some((r) => r.layer === 'M6'), null, { timeout: 60000 }); // as thin as the routing: not listed any more
    await page.evaluate(() => window.VL3D.tech.reset()); await idle();
    // The viewer may draw the heights anew after an edit, which puts the mode up again: not in the middle of what follows.
    await page.waitForFunction(() => Math.abs(window.VL3D.stack.layers().find((l) => l.name === 'M6').zTopUm - 6.2) < 1e-6, null, { timeout: 30000 }); await page.waitForTimeout(1000); await idle(); await frame();
    // No number of the table is cut off (100% is the longest).
    await em((h) => h.setSetting('frequencyHz', 1e9)); await frame();
    const cut = await page.evaluate(() => [...document.querySelectorAll('#emprSkinTable .vl3d-kit-td, #emprSkinTable .vl3d-kit-th')].filter((cell) => {
      const text = document.createRange(); text.selectNodeContents(cell); const box = cell.getBoundingClientRect();
      let need = 0; const walk = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT); while (walk.nextNode()) { text.selectNodeContents(walk.currentNode); need = Math.max(need, text.getBoundingClientRect().width); }
      return need > box.width - 7.5; // 4 px of padding on each side
    }).map((cell) => cell.textContent));
    assert.deepEqual(cut, []); assert.ok((await page.locator('#emprSkinTable').innerText()).includes('100%')); await shot('skin-100-percent');
    await em((h) => h.setSetting('frequencyHz', 5e9));
    await page.locator('#emprTechnology').click();
    await page.waitForSelector('#techPanel', { state: 'visible', timeout: 30000 });
    await shot('technology'); await page.locator('#techPanel').getByRole('button', { name: /close/i }).first().click();
    await page.evaluate(() => window.VL3D.tech.reset()); await idle();
    // The layout file changes next to the coil: view, threshold and switches stay, nothing is solved again.
    await view('points'); await em((h) => { h.setSetting('showDb', 25); h.setSetting('frequencyHz', 7e9); });
    const solved = await requests();
    await page.evaluate(() => { window.__reloaded = 0; window.VL3D.on('layout:reloaded', () => { window.__reloaded += 1; }); });
    const extra = { ...octagon.shapes.find((s) => s.layer === 'M1'), id: 99, hierPath: 'OCT_IND/GUARD', net: 'GND', points: [[90, 90], [120, 90], [120, 95], [90, 95]], bbox: { min: [90, 90], max: [120, 95] } };
    writeFileSync(join(data, 'OCT_IND.json'), JSON.stringify({ ...octagon, library: 'EX', cell: 'OCT_IND', view: 'layout', shapes: [extra, ...octagon.shapes], bbox: { min: octagon.bbox.min, max: [120, 95] } }));
    await page.waitForFunction(() => window.__reloaded > 0, null, { timeout: 60000 });
    state = await idle();
    assert.deepEqual([state.settings.view, state.settings.showDb, state.settings.frequencyHz, state.coils.length], ['points', 25, 7e9, 1]);
    const after = await requests();
    assert.deepEqual([after.analyze, after.cloud], [solved.analyze, solved.cloud], 'an unchanged winding is not solved again');
    assert.ok(state.points.shown > 1000); evidence.reload = { before: solved, after, timings: state.timings }; await shot('after-reload');
    await em((h) => { h.setSetting('showDb', 36); h.setSetting('frequencyHz', 5e9); });
    // Mode off: a reload computes nothing.
    await page.evaluate(() => window.VL3D.modes.deactivate()); const asleep = await requests();
    writeFileSync(join(data, 'OCT_IND.json'), JSON.stringify({ ...octagon, library: 'EX', cell: 'OCT_IND', view: 'layout' }));
    await page.waitForFunction(() => window.__reloaded > 1, null, { timeout: 60000 }); await page.waitForTimeout(500);
    assert.deepEqual(await requests(), asleep); assert.equal(await em((h) => [h.session.worker, h.session.checker, h.session.surfacer].some((w) => !!w.worker)), false);
    await page.evaluate(() => window.VL3D.modes.activate('emprobe')); await idle();
  }

  // ---- off: nothing is left --------------------------------------------------------------------------------------------------------
  await view('skin');
  await page.locator('#vl3dModeButton').click();
  await page.locator('.vl3d-modes-item[data-mode=""]').click();
  await page.waitForFunction(() => window.VL3D.modes.active() === null);
  await frame();
  assert.deepEqual(await leftovers(), NOTHING);

  // ---- twin coils: opposite drive cancels far away; keep-out list -------------------------------------------------------------------------
  await open('TWIN_COILS', '&mode=emprobe');
  await idle();
  state = await view('points');
  assert.equal(state.coils.length, 2);
  assert.equal(state.blocks.length, 1, 'neighbours share one region');
  await shot('twin-in-phase');
  // Mean |B| on a 400 um circle above the pair, from the solved currents (outside the displayed region).
  const farField = () => em(async (h) => {
    const { fieldAt } = await import('/ext/emprobe/web/core/em-core.js');
    const block = h.session.blocks[0]; const g = block.geometry; const [amps, phases] = h.session.phasors(block);
    let sum = 0;
    for (let k = 0; k < 24; k += 1) {
      const angle = (2 * Math.PI * k) / 24; const total = [0, 0, 0];
      block.analyses.forEach((a, c) => fieldAt(a.elements, (g.x0 + g.x1) / 2 + 400 * Math.cos(angle), (g.y0 + g.y1) / 2 + 400 * Math.sin(angle), 100)
        .forEach((b, axis) => { total[axis] += amps[c] * Math.cos(phases[c]) * b; }));
      sum += Math.hypot(...total);
    }
    return sum;
  });
  const inPhase = await farField();
  await em((h) => h.session.setDrive([...h.session.coils].sort((a, b) => a.center[0] - b.center[0])[1], { phaseDeg: 180 }));
  await idle();
  const opposite = await farField();
  evidence.twinFarRatio = opposite / inPhase;
  assert.ok(opposite < 0.5 * inPhase, `far ratio ${opposite / inPhase}`);
  await shot('twin-opposite');
  // While it runs the panel says so and shows no list; the result comes from its own worker.
  await em((h) => { window.__seen = []; const { panel } = h.session; const update = panel.refreshKeepOut; panel.refreshKeepOut = (force) => { update(force); const list = document.querySelector('#emprKeepOutList'); window.__seen.push({ text: document.querySelector('#emprKeepOut')?.textContent || '', busy: document.querySelector('#emprKeepOutBusy')?.innerText || '', list: !!list && !list.hidden }); }; });
  await watchTasks(); await page.locator('#emprKeepOut > summary').click();
  await page.waitForFunction(() => window.VL3D.extensions.get('emprobe').session.keepOutOpen);
  state = await idle();
  assert.ok(state.keepOut?.rows >= 1, JSON.stringify(state.keepOut));
  assert.equal((await taskHistory('keepout')).at(-1)?.state, 'done'); const seen = await page.evaluate(() => window.__seen);
  assert.ok(seen.some((x) => /Reading the layout|Checking/.test(x.busy)) && seen.every((x) => !(x.busy && x.list) && !/No objects|0 objects/.test(x.text)) && seen.at(-1).list, JSON.stringify(seen));
  evidence.keepOut = await em((h) => h.keepOutRows().map((e) => ({ scope: e.scope, maxT: e.maxB, shapes: e.shapeCount })));
  assert.ok(evidence.keepOut.some((e) => e.scope === 'TWIN_COILS/NEIGHBOURS'));
  assert.equal((await objects())['emprobe-keepout'], 1);
  await page.locator('#emprKeepOutList').getByText('NEIGHBOURS').first().click();
  await page.waitForFunction(() => window.VL3D.overlay.shapeLayer()?.owner === 'emprobe');
  const [file] = await Promise.all([page.waitForEvent('download'), page.locator('#emprKeepOut').getByRole('button', { name: 'CSV' }).click()]);
  assert.equal(file.suggestedFilename(), 'em-keepout.csv');
  await shot('twin-keepout');
  // A row that shows through the metal takes the cloud away; without see-through it is back.
  assert.equal((await em((h) => h.state())).points, null); await em((h) => h.setKeepOut({ seeThrough: false })); assert.ok((await em((h) => h.state())).points.shown > 0);
  await em((h) => h.setKeepOut({ seeThrough: true })); await page.locator('#emprKeepOut').getByRole('button', { name: 'Clear' }).click(); assert.ok((await em((h) => h.state())).points.shown > 0);
  // One of the two windings changes in the file: only that one is solved, and the list waits for Update.
  {
    const twin = example('twin-coils.json'); const before = await em((h) => h.state()); await page.evaluate(() => { window.__twin = 0; window.VL3D.on('layout:reloaded', () => { window.__twin += 1; }); });
    const wide = (s) => { const x1 = s.bbox.max[0] + 1; return { ...s, bbox: { ...s.bbox, max: [x1, s.bbox.max[1]] }, points: s.points.map(([x, y]) => [x === s.bbox.max[0] ? x1 : x, y]) }; };
    writeFileSync(join(data, 'TWIN_COILS.json'), JSON.stringify({ ...twin, library: 'EX', cell: 'TWIN_COILS', view: 'layout', shapes: twin.shapes.map((s) => (s.hierPath.endsWith('/COIL_B') && s.layer === 'M5' ? wide(s) : s)) }));
    await page.waitForFunction(() => window.__twin > 0, null, { timeout: 60000 }); const after = await idle();
    assert.equal(after.requests.analyze, before.requests.analyze + 1, 'one winding of two'); assert.equal(after.keepOut, null);
    assert.equal(await page.locator('#emprKeepOutNote').getByText('outdated').count(), 1); await page.locator('#emprKeepOutUpdate').click(); assert.ok((await idle()).keepOut.rows >= 1);
  }
  // Cancel leaves no list that could be read as "nothing there".
  await em((h) => { h.setKeepOut({ value: 30 }); h.session.cancelKeepOut(); });
  assert.equal((await em((h) => h.state())).keepOut, null); assert.equal(await page.locator('#emprKeepOutList').isVisible(), false);
  await page.locator('#emprKeepOutNote').getByRole('button').click(); await em((h) => h.session.checking); await em((h) => h.setKeepOut({ value: 36 })); await em((h) => h.session.checking);
  assert.ok((await em((h) => h.state())).keepOut.rows >= 1);
  await page.locator('#emprKeepOut > summary').click();
  await page.waitForFunction(() => !window.VL3D.extensions.get('emprobe').session.keepOutOpen);
  state = await idle();
  assert.equal(state.keepOut, null);
  assert.equal(await page.evaluate(() => window.VL3D.overlay.shapeLayer()), null, 'closing the section removes its colouring');
  await page.evaluate(() => window.VL3D.excitation.clear());

  // ---- stacked transformer, arbitrary layer names: two thick metals, thin ones left out ----------------------------------------------------------
  await open('RF_DEMO', '&mode=emprobe');
  state = await idle();
  assert.equal(state.coils.length, 2);
  assert.equal(state.blocks.length, 1);
  await shot('transformer-points');
  await view('skin');
  await em((h) => h.setSetting('frequencyHz', 10e9));
  state = await em((h) => h.state());
  // what counts as thick is the viewer's rule, relative to the thinnest routing metal
  const thick = await em((h) => h.session.layers().filter((l) => l.thick).map((l) => l.name));
  const skinLayers = [...new Set(state.skin.map((r) => r.layer))];
  assert.deepEqual(skinLayers.slice(0, 2), ['TM2', 'TM1']); assert.ok(skinLayers.every((name) => thick.includes(name)), `${skinLayers} of ${thick}`);
  assert.ok(state.skinShown.cores > 0);
  evidence.transformerSkin = state.skin;
  await em(() => window.VL3D.camera.flyTo({ bbox: { min: [-30, 25], max: [30, 65] }, zUm: 6 }, { animate: false }));
  await shot('transformer-skin');

  // ---- a coil among other circuits; no thick metal; no passive at all ----------------------------------------------------------------------------------
  await open('RX_DEMO', '&mode=emprobe');
  await idle();
  state = await view('points');
  assert.equal(state.modules.length, 1);
  assert.ok(state.points.shown > 0);
  await shot('circuit-points');
  state = await view('skin');
  assert.ok(state.skin.length >= 2, 'several line widths');
  await shot('circuit-skin');
  await open('THIN_IND', '&mode=emprobe');
  state = await idle();
  assert.equal(state.skin.length, 0);
  assert.ok((await page.locator('#emprSkinNote').innerText()).includes('No metal counts as thick'));
  assert.equal(state.skinShown.runs, 0);
  // No pins: the simulated ends of this very device take the place of the guess, whatever the simulation calls the layers.
  await open('NOPIN_IND', '&mode=emprobe'); state = await idle(); assert.equal(state.coils[0].portsGuessed, true); const guess = state.coils[0].ports;
  await page.evaluate(([path, ends]) => window.VL3D.excitation.set({ schema: 'vl3d.excitation.v1', source: 'simulation', terminals: ends.map((at, k) => ({ id: `end ${k}`, role: 'through', instance: path, at: { ...at, layer: `X${k}` }, currentA: k ? -6e-3 : 6e-3, currentRmsA: 4e-3, currentPeakA: 6e-3 })) }, { source: 'simulation' }), [state.modules[0].hierPath, [portAt('P1'), portAt('P2')]]);
  state = await idle(); evidence.nopin = { guess, ports: state.coils[0].ports, summary: state.coils[0].summary };
  assert.deepEqual([...state.coils[0].ports, state.coils[0].currentA], ['end 0', 'end 1', 6e-3]); assert.ok(Math.abs(state.coils[0].summary.resistanceOhm / resistanceOhm - 1) < 0.05, JSON.stringify(evidence.nopin)); assert.equal(await page.locator('#emprDrive .empr-warn').count(), 0);
  await page.evaluate(() => window.VL3D.excitation.clear()); assert.deepEqual((await idle()).coils[0].ports, guess);
  // Part of the coil on layers without a role: said, with the way to change it.
  await open('HALF_IND', '&mode=emprobe'); state = await idle(); assert.equal(state.coils.length, 1);
  assert.ok((await page.locator('#emprUnplaced').innerText()).includes('135:0, 155:0, layers without a role'), await page.locator('#emprDevices').innerText()); await shot('half');
  await page.evaluate(() => window.VL3D.excitation.set({ schema: 'vl3d.excitation.v1', source: 'simulation', terminals: [{ id: 'elsewhere', role: 'device', at: { x: 500, y: 500 }, currentA: 1e-3 }] }, { source: 'simulation' })); await idle();
  assert.ok(/no simulated current found, 1 A is used\. The metal of these devices/.test(await page.locator('#emprDrive').innerText()), await page.locator('#emprDrive').innerText()); await page.evaluate(() => window.VL3D.excitation.clear());
  // Layers of an unknown kind: the panel leads to the Technology window, and roles given there are enough.
  await open('BARE_IND', '&mode=emprobe'); state = await idle();
  evidence.bare = { coils: state.coils.length, text: await page.locator('#emprDevices').innerText(), layers: await page.evaluate(() => window.VL3D.stack.layers().map((l) => [l.name, l.semantic])) }; await shot('bare');
  await page.locator('#emprEmpty').getByRole('button', { name: 'Open Technology…' }).click(); await page.waitForSelector('#techPanel', { state: 'visible' }); await page.locator('#techPanel').getByRole('button', { name: /close/i }).first().click();
  await page.evaluate((layers) => window.VL3D.tech.set({ layers: Object.fromEntries(layers.map((l) => [l.name, { role: l.semantic, ...(l.lowerLayer ? { lowerLayer: l.lowerLayer, upperLayer: l.upperLayer } : {}) }])) }), octagon.layers.map((l) => ({ ...l, name: NUMBERS[l.name], lowerLayer: NUMBERS[l.lowerLayer], upperLayer: NUMBERS[l.upperLayer] })));
  await page.waitForFunction(() => window.VL3D.extensions.get('emprobe').state().coils?.length, null, { timeout: 8000 }).catch(() => {}); state = await idle(); evidence.bareAfter = { coils: state.coils.length, L: state.coils[0]?.summary?.inductanceH, layers: await page.evaluate(() => window.VL3D.stack.layers().map((l) => [l.name, l.semantic])) }; await shot('bare-roles');
  if (evidence.bareAfter.layers.some(([, role]) => role === 'metal')) assert.ok(evidence.bareAfter.coils === 1 && evidence.bareAfter.L > 0.4e-9, JSON.stringify(evidence.bareAfter)); // once the viewer's own stack follows the roles
  await page.evaluate(() => window.VL3D.tech.reset());
  await open('HIER_DEMO', '&mode=emprobe');
  state = await idle();
  assert.equal(state.coils.length, 0);
  assert.ok(await page.locator('#emprEmpty').count());
  assert.deepEqual(await objects(), {});
  assert.equal(await page.locator('.vl3d-ext-legend').count(), 0);
  await em((h) => h.setSetting('view', 'points'));

  // ---- large layout: recognition and the first frame --------------------------------------------------------------------------------------------------------
  if (process.env.EMPROBE_STRESS) {
    await open('STRESS');
    await page.evaluate(() => {
      window.__long = [];
      new PerformanceObserver((list) => window.__long.push(...list.getEntries().map((e) => Math.round(e.duration)))).observe({ type: 'longtask' });
    });
    await watchTasks(); const t0 = Date.now();
    await page.evaluate(() => window.VL3D.modes.activate('emprobe'));
    state = await idle();
    evidence.stressUpdate = accuracy(await taskHistory('update'));
    evidence.stress = {
      shapes: await page.evaluate(() => window.VL3D.layout.info().shapeCount), modeToDoneMs: Date.now() - t0,
      recognition: state.recognition, timings: state.timings, longTasks: await page.evaluate(() => window.__long),
    };
    assert.ok(state.coils.some((c) => c.module.endsWith('/L_IND0') && c.enabled && c.summary), 'the largest winding is on');
    assert.ok(state.points.shown > 0);
    evidence.stress.coils = state.coils.length;
    if (state.recognition) assert.ok(state.recognition.maxSliceMs < 50, JSON.stringify(state.recognition));
    await frame();
    evidence.stress.firstFrameMs = Date.now() - t0;
    await em((h) => h.setSetting('showDb', 30)); evidence.stress.thresholdFrame = await page.evaluate(async () => { const t = performance.now(); await new Promise((done) => { requestAnimationFrame(() => requestAnimationFrame(done)); }); return { ms: performance.now() - t, frame: window.__VL3D_PERF?.frame || null }; });
    await em((h) => h.setSetting('showDb', 36));
    await shot('stress');
    await em((h) => { h.session.setKeepOutOpen(true); }); state = await idle();
    evidence.stressKeepOut = accuracy(await taskHistory('keepout')); assert.ok(evidence.stressKeepOut.samples.some((s) => s.stage === 'read'));
    // Longer waits, the time left against what it took: by the second one every stage has been timed.
    for (const n of [64, 96]) { await page.evaluate(() => { window.__tasks = []; }); await em((h, r) => { h.setSetting('resolution', r); h.setSetting('view', 'shells'); }, n); await idle(); evidence[`stressShells${n}`] = accuracy(await taskHistory('update')); }
    evidence.stress.keepOut = state.keepOut; assert.ok(state.keepOut.rows > 0 && state.keepOut.rows < 400, JSON.stringify(state.keepOut)); assert.ok(state.keepOut.ms.total < 15000);
  }
  assert.deepEqual(errors, []);
  console.log('EMprobe browser test passed');
} catch (error) {
  if (page) await page.screenshot({ path: join(output, 'failure.png') }).catch(() => {});
  throw error;
} finally {
  writeFileSync(join(output, 'evidence.json'), JSON.stringify(evidence, null, 1));
  await browser?.close();
  server.kill();
  rmSync(work, { recursive: true, force: true });
}
