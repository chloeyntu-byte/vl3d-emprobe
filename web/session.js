// The mode's state and work flow: which windings, how they are driven, what is
// computed (in the worker) and what each view shows. The panel only reads this
// object and calls its setters.
import {
  combineMagnitude, fieldAt, fieldRegions, isViaLayer, layerConductivity, pointInRings, ringArea, skinDepthUm,
} from './core/em-core.js';
import { keepOutCsv, keepOutJson, openAtFirst, openRows, packLayout, resolveThresholdT, rowShapes } from './core/keepout.js';
import { composeCloud, MAX_POINTS, PREVIEW_POINTS } from './core/cloud.js';
import { skinGroups, seriesRatio, skinOfSection } from './core/skin3d.js';
import { heightMap, mergeTechnology, thickRows } from './core/tech.js';
import { WorkerClient, cancelled } from './compute.js';
import { EnginePassives, nextTask, plainLayers, upper } from './passives.js';
import { contentKey } from './core/content-key.js';
import { driveFromSimulation, driveFromTerminals, simulatedAmplitude } from './excitation.js';
import { PointsView } from './view-points.js';
import { VolumeView } from './view-volume.js';
import { SkinView } from './view-skin.js';
import { OutlineView } from './view-outline.js';
import { frameBox } from './framing.js';
import { Pointer } from './pointer.js';
import { RAMPS, SHARE_RAMP } from './colors.js';
import { formatField, formatCurrent, formatLength, formatPercent, displayScale } from './format.js';
import { buildPanel } from './panel.js';
import { Costs, Progress } from './tasks.js';

export const VIEWS = ['points', 'shells', 'slice', 'skin'];

const DEFAULTS = Object.freeze({
  view: 'points', frequencyHz: 5e9,
  scale: 'log', showDb: 36, fullDb: 0, opacity: 0.75, pointCount: 30000, pointSize: 1,
  rangeDb: 40, sliceAxis: 'z', slicePosition: 0.5, colormap: 'turbo', unit: 'T',
  regionK: 1, resolution: 64, edgeWeighting: false, skinLabels: true, outline: true,
});
const KEEP_OUT_DEFAULTS = Object.freeze({
  kind: 'dB', value: 36, groupBy: 'module', activeOnly: false, ignoreGuardRings: false, ignoreCoilLeads: true, ignoreShields: true, layers: '', shell: true, seeThrough: true,
});
const NO_PANEL = Object.freeze({ refresh() {}, refreshSkin() {}, refreshReadout() {}, refreshKeepOut() {}, setStatus() {}, refreshProgress() {}, refreshSelection() {} });
const MAX_LABELS = 6;
const db = (ratio) => 20 * Math.log10(ratio);
const down = (decibels) => 10 ** (-decibels / 20);

export class Session {
  constructor(api) {
    this.api = api;
    this.store = {
      get: (key) => { try { return api.storage?.get(key, null) ?? null; } catch { return null; } },
      set: (key, value) => { try { api.storage?.set(key, value); } catch { /* storage is optional */ } },
    };
    const saved = this.store.get('settings') || {};
    this.settings = { ...DEFAULTS, ...saved, keepOut: { ...KEEP_OUT_DEFAULTS, ...saved.keepOut } };
    if (!VIEWS.includes(this.settings.view)) this.settings.view = DEFAULTS.view;
    if (!RAMPS[this.settings.colormap]) this.settings.colormap = DEFAULTS.colormap;
    this.worker = new WorkerClient();
    this.checker = new WorkerClient();   // the keep-out check has its own: neither stops the other
    this.surfacer = new WorkerClient();  // shells and boundary
    this.kit = api.ui.kit;
    this.passives = new EnginePassives({ api, layers: () => this.layers() });
    this.costs = new Costs(this.store);
    this.progress = null;        // of the current update; null when nothing is running
    this.checkProgress = null;   // of the keep-out check
    this.panel = NO_PANEL;
    this.ownHz = null;           // the frequency to go back to while the one of a simulation is used
    this.active = false;
    this.generation = 0;
    this.offs = [];
    this.analyses = new Map();   // winding + ports + sigma -> { elements, cells, summary }
    this.described = new Map();  // winding -> middle, size, turns
    this.clouds = new Map();     // region -> { layout, unit, fields, count }
    this.fields = new Map();     // region + winding -> Float32Array vectors
    this.runs = new Map();       // winding + thick layers -> straight runs
    this.resetLayout();
  }

  // ---- mode ------------------------------------------------------------------------------------------

  activate(ctx) {
    const { api } = this;
    this.ctx = ctx;
    const key = api.layout.info()?.key || '';
    if (key !== this.layoutKey || api.layout.data() !== this.layoutData) this.resetLayout(key, api.layout.data());
    this.active = true;
    this.layerCache = null;
    this.applyParams(ctx.params || {});
    const on = (type, handler) => { try { this.offs.push(api.on(type, handler)); } catch { /* an event this viewer does not have */ } };
    on('view:changed', () => this.onViewChanged());
    on('selection:changed', () => this.panel.refreshSelection());
    on('excitation:changed', () => this.onExcitationChanged());
    on('tech:changed', () => this.onTechChanged());
    on('passives:changed', () => { this.redetect(); });
    on('layout:reloaded', () => { if (this.coils && this.stackRoles() !== this.foundWith) this.redetect(); }); // roles reach the viewer's stack after tech:changed
    on('pick', (event) => this.pointer?.pick(event));
    on('camera:motion', (event) => { if (!event?.moving) this.placeSkinLabels(); });
    ctx.signal?.addEventListener('abort', () => { this.generation += 1; this.worker.cancel(); }, { once: true });
    this.panel = buildPanel(this, ctx.panel);
    this.pointer = new Pointer(this);
    this.update(); // returns at once; the rest follows in the background
  }

  deactivate() {
    this.active = false;
    this.generation += 1;
    this.finding?.abort();
    this.finding = null;
    this.worker.stop();
    this.checker.stop();
    this.surfacer.stop();
    this.progress?.cancelled(); this.progress = null;
    this.checkProgress?.cancelled(); this.checkProgress = null;
    this.shellProgress?.cancelled(); this.shellProgress = null;
    this.offs.forEach((off) => { try { off(); } catch { /* already removed by the host */ } });
    this.offs = [];
    this.pointer?.dispose();
    this.pointer = null;
    this.keepOutOpen = false;
    this.clearView();
    this.panel = NO_PANEL;
    this.ctx = null;
  }

  // Parameters of the mode as they are now. The viewer hands them back after the layout file changed;
  // windings are named by their place in the hierarchy, because shape numbers are new after a reload.
  capture() {
    const { view, scale, showDb, fullDb } = this.settings;
    return {
      view, frequencyHz: this.ownHz ?? this.settings.frequencyHz, frequencyTyped: this.frequencyTyped, scale, showDb, fullDb, keepOutOpen: this.keepOutOpen, keepOutSeeThrough: this.settings.keepOut.seeThrough,
      windings: this.coils ? this.coils.map((coil) => {
        const d = this.drive.get(coil.key);
        return { name: `${coil.path || coil.module || ''}|${coil.label}`, enabled: d.enabled, ...(d.edited ? { ports: [d.portA?.name, d.portB?.name], currentA: d.currentA, phaseDeg: d.phaseDeg } : {}) };
      }) : this.wanted || null,
    };
  }

  // From capture(), or strings from the address (?mode=emprobe&emprobe.view=skin&emprobe.frequencyHz=28e9).
  applyParams(params) {
    const s = this.settings;
    if (VIEWS.includes(params.view)) s.view = params.view;
    if (['linear', 'log'].includes(params.scale)) s.scale = params.scale;
    if (Number(params.frequencyHz) > 0) { s.frequencyHz = Number(params.frequencyHz); this.ownHz = null; this.frequencyTyped = params.frequencyTyped !== false; }
    for (const name of ['showDb', 'fullDb']) if (params[name] != null && Number.isFinite(Number(params[name]))) s[name] = Number(params[name]);
    this.keepOutOpen = params.keepOutOpen === true;
    this.keepOutOutdated = this.keepOutOpen; // after a reload the list waits for "Update"
    if (params.keepOutSeeThrough != null) s.keepOut.seeThrough = String(params.keepOutSeeThrough) !== 'false';
    if (Array.isArray(params.windings)) this.wanted = params.windings;
  }

  resetLayout(key = '', data = null) {
    this.layoutKey = key; this.layoutData = data;
    this.coils = null;           // null: not looked for yet
    this.unplaced = [];          // layers inside the devices that have no role
    this.others = []; this.modules = []; this.recognition = null; 
    this.drive = new Map();      // coil key -> { enabled, portA, portB, currentA, phaseDeg }
    this.driveInfo = { source: 'default', label: '', notes: [] };
    this.blocks = []; this.composed = null; this.peakT = 0; this.keepOut = null; this.keepOutTree = null; this.packed = null; this.probe = null;
    this.wanted = null;
    if (this.ownHz) this.settings.frequencyHz = this.ownHz;
    this.ownHz = null; this.frequencyTyped = false; // chosen by the user for this layout: a simulation does not change it
    // analyses, clouds, fields and runs stay: they are keyed by the geometry itself, so a winding that
    // did not change with the layout file is not computed again.
  }

  // Removes only what is there: with nothing drawn the viewer gets no extra frame.
  clearView() {
    const { api } = this;
    const drawn = this.points || this.volumes?.length || this.skin || this.outline || this.labels?.length || this.probeLabel || this.legendShown || this.highlighted;
    if (!drawn) return;
    this.clearHighlight(); // first: it brings the cloud back
    this.points?.dispose(); this.points = null;
    this.outline?.dispose(); this.outline = null;
    (this.volumes || []).forEach((v) => v.dispose()); this.volumes = [];
    this.clearSkin();
    this.probeLabel?.remove?.(); this.probeLabel = null;
    if (this.legendShown) api.overlay.legend('field', null);
    this.legendShown = false;
    api.overlay.remove('field');
    api.requestRender();
  }

  layers() {
    if (!this.layerCache) {
      const stack = this.api.stack.layers() || [];
      this.layerCache = mergeTechnology(stack, this.api.tech.get());
      this.zMap = heightMap(this.layerCache);
      this.layerKey = contentKey(this.layerCache.map((l) => [l.name, l.zBottomUm, l.zTopUm, l.thicknessUm, l.electrical]));
    }
    return this.layerCache;
  }

  // Conductivity or thick/thin changed in the Technology window: skin depth follows at once; the field
  // is solved again only when a conductivity the current distribution depends on changed.
  onTechChanged() {
    const before = this.layerKey;
    const roles = () => this.layers().map((l) => `${l.name} ${l.semantic} ${l.lowerLayer || ''} ${l.upperLayer || ''}`).join();
    const rolesBefore = this.layerCache && roles();
    this.layerCache = null;
    if (this.active && rolesBefore && roles() !== rolesBefore) { this.redetect(); return; } // other metals, other windings
    this.layers();
    if (!this.active || !this.coils) return;
    this.updateRuns(this.activeCoils()).then(() => this.updateSkin(), () => {});
    if (this.layerKey !== before) this.update();
    else this.panel.refresh();
  }

  save() { this.store.set('settings', { ...this.settings, frequencyHz: this.ownHz ?? this.settings.frequencyHz }); }

  // Until the user chooses a frequency it is the fundamental of the drive, when that is known.
  followDrive() {
    const s = this.settings; const hz = !this.frequencyTyped && this.driven && this.simulatedHz ? +this.simulatedHz.hz.toPrecision(4) : null;
    if (hz) { this.ownHz ??= s.frequencyHz; s.frequencyHz = hz; } else if (this.ownHz) { s.frequencyHz = this.ownHz; this.ownHz = null; }
  }

  get followsDrive() { return this.ownHz != null; }

  useDriveFrequency() { const before = this.settings.frequencyHz; this.frequencyTyped = false; this.driven = true; this.followDrive(); this.frequencyChanged(before); }

  frequencyChanged(before) {
    if (this.settings.frequencyHz === before) return;
    this.updateSkin();
    if (this.settings.edgeWeighting && this.active) this.update();
  }

  setStatus(text) { this.status = text; this.panel.setStatus(text); }

  // ---- work flow ------------------------------------------------------------------------------------------

  // Brings the current view up to date. Everything expensive is cached by its inputs, so this is
  // also the answer to "only the view changed".
  update() {
    this.updating = this.run().catch((error) => {
      if (error?.cancelled || error?.name === 'AbortError') return; // whoever cancelled it ends or replaces the task
      console.warn('EMprobe:', error);
      this.progress?.fail(error.message); this.progress = null;
      this.stopped = true;
      this.setStatus(`Failed: ${error.message}`);
    });
    return this.updating;
  }

  // The user's Cancel: the last complete picture stays, the panel offers to compute again.
  cancelUpdate() {
    if (!this.progress) return;
    this.generation += 1;
    this.finding?.abort(); this.worker.cancel();
    this.progress.cancelled(); this.progress = null;
    this.stopped = true;
    this.setStatus('Stopped before it was complete.');
  }

  // ---- progress --------------------------------------------------------------------------------------------

  startProgress(id, title, stages, cancel) {
    queueMicrotask(() => this.panel.refreshProgress());
    return new Progress({ tasks: this.api.ui.tasks, costs: this.costs, id, title, stages, cancel: cancel || undefined, onChange: () => this.panel.refreshProgress() });
  }

  // The regions of the field at the present windings, with what is known of them.
  regions(coils) {
    return fieldRegions(coils, { k: this.settings.regionK }).map((region) => {
      const members = region.members.map((i) => coils[i]);
      const geometry = this.regionGeometry(members, region);
      return { coils: members, analyses: [], geometry, key: `${members.map((c) => this.analysisKey(c)).join('+')}|${geometry.signature}`, cloud: null, volume: null };
    });
  }

  // What an update still has to compute, stage by stage and in units of work.
  stagesOf(coils, blocks, count, volumes) {
    const missing = new Set(coils.map((c) => this.analysisKey(c)).filter((key) => !this.analyses.has(key))).size;
    let pairs = 0;
    for (const block of blocks) {
      block.cloudPairs = this.cloudPairs(block, count); block.volumePairs = volumes ? this.volumePairs(block) : 0;
      pairs += block.cloudPairs + block.volumePairs;
    }
    const levels = this.settings.view === 'shells' ? 3 : 0;
    return [
      ...(missing ? [{ id: 'solve', label: missing > 1 ? `Solving ${missing} windings` : 'Solving the winding', units: missing * this.targetCells() }] : []),
      ...(pairs ? [{ id: 'field', label: 'Computing the field', units: pairs }] : []),
      { id: 'draw', label: 'Drawing', units: count * blocks.length + (volumes ? 20000 : 0) },
      ...(levels ? [{ id: 'shells', label: 'Shells', units: blocks.reduce((sum, b) => sum + (levels + 0.5) * this.volumeDims(b.geometry).reduce((p, n) => p * n, 1), 0) }] : []),
    ];
  }

  cloudPairs(block, count) {
    const missing = Math.max(0, count - (this.clouds.get(block.key)?.count || 0));
    return missing ? missing * Math.max(1600, 400 * block.coils.length) + 1e7 : 0; // + the density grid
  }

  volumePairs(block) {
    const dims = this.volumeDims(block.geometry); const nodes = dims.reduce((p, n) => p * n, 1);
    return block.coils.filter((coil) => !this.fields.has(this.volumeKey(coil, block, dims))).length * nodes * Math.min(1200, 3e8 / nodes);
  }

  async run() {
    if (!this.active) return;
    this.generation += 1;
    const generation = this.generation;
    const timings = { maxTaskMs: 0 };
    // `await rest(promise)` ends a stretch of main-thread work, and measures it.
    let begun = performance.now(); let label = 'start';
    const check = () => { if (generation !== this.generation || !this.active) throw cancelled(); };
    const rest = async (promise, next = '') => {
      const ms = performance.now() - begun;
      if (ms > timings.maxTaskMs) { timings.maxTaskMs = ms; timings.maxTask = label; }
      const value = await promise;
      check();
      begun = performance.now(); label = next;
      return value;
    };
    this.worker.cancel();
    if (this.coils && this.stackRoles() !== this.foundWith) { this.wanted ||= this.capture().windings; this.coils = null; this.layerCache = null; }
    this.stopped = false; this.setStatus('');
    const cancel = () => this.cancelUpdate();
    const { view } = this.settings;
    const total = Math.min(MAX_POINTS, Math.max(1000, this.settings.pointCount));
    // The first points of the cloud set the reference peak of every view; only the point view needs the rest.
    const countFor = (blocks) => { const share = Math.max(500, Math.floor(total / blocks.length)); return view === 'points' ? share : Math.min(share, PREVIEW_POINTS); };
    const volumes = view === 'shells' || view === 'slice' || this.keepOutLive;
    const started = performance.now();
    let progress = null;
    if (!this.coils) {
      const shapes = this.api.layout.info()?.shapeCount || 1;
      // The later stages in the amounts of one winding, until the windings are known.
      progress = this.progress = this.startProgress('update', 'Magnetic field', [
        { id: 'find', label: 'Finding inductors and transformers', units: shapes, uneven: true }, { id: 'solve', label: 'Solving the winding', units: 40000 },
        { id: 'field', label: 'Computing the field', units: 6e7 }, { id: 'draw', label: 'Drawing', units: total },
      ], cancel);
      await rest(this.findCoils((share) => progress.at('find', share)), 'windings');
      progress.at('find', 1);
      timings.recogniseMs = performance.now() - started;
    }
    this.applyExcitation();
    const coils = this.activeCoils();
    if (!coils.length) {
      (progress || this.progress)?.done(); this.progress = null;
      this.panel.refresh();
      this.clearView(); this.blocks = []; this.composed = null; this.keepOut = null;
      this.setStatus(this.coils.length ? 'No winding is switched on.' : '');
      return;
    }
    const blocks = this.regions(coils); const count = countFor(blocks);
    const stages = this.stagesOf(coils, blocks, count, volumes);
    if (progress) progress.replan(stages);
    else if (stages.some((stage) => stage.id === 'solve' || stage.id === 'field')) progress = this.progress = this.startProgress('update', 'Magnetic field', stages, cancel);
    else { this.progress?.cancelled(); this.progress = null; } // everything is there already
    await rest(nextTask(), 'panel');
    this.panel.refresh();
    await rest(nextTask(), 'runs');
    const runs = this.updateRuns(coils);
    if (view === 'skin') { await rest(runs, 'skin'); this.updateSkin(); timings.skinMs = performance.now() - started; } else {
      this.clearSkin();
      runs.then(() => { if (generation === this.generation) { this.updateSkin(); this.show(); } }, () => {});
    }

    const analyses = new Map(); const missing = coils.filter((coil) => !this.analyses.has(this.analysisKey(coil))).length;
    let solved = 0;
    for (const coil of coils) {
      const fresh = !this.analyses.has(this.analysisKey(coil));
      analyses.set(coil, await rest(this.analyze(coil, (share) => progress?.at('solve', (solved + share) / missing)), 'solve'));
      if (fresh) { solved += 1; progress?.at('solve', Math.min(1, solved / missing)); }
    }
    timings.solveMs = performance.now() - started;
    for (const block of blocks) block.analyses = block.coils.map((coil) => analyses.get(coil));
    this.blocks = blocks;

    // The view is drawn once, when it is complete: with software rendering an extra frame for a preview
    // takes longer than the remaining computation.
    if (progress && volumes) await rest(this.countVolumePairs(blocks), 'field');
    const pairs = blocks.reduce((sum, b) => sum + b.cloudPairs + b.volumePairs, 0);
    progress?.resize('field', pairs);
    let behind = 0;
    for (const block of blocks) {
      const step = (units) => (share) => { if (units) progress?.at('field', (behind + share * units) / pairs); };
      block.cloud = await rest(this.cloud(block, count, step(block.cloudPairs)), 'cloud');
      behind += block.cloudPairs;
      if (volumes) block.volume = await rest(this.volume(block, step(block.volumePairs)), 'volume');
      behind += block.volumePairs;
    }
    // Mixing and sorting the points is the worker's job as well; the page only draws the result.
    progress?.at('draw');
    const composed = await rest(this.worker.request('compose', this.composition()), 'compose');
    if (progress) await rest(progress.paint(), 'draw'); else await rest(nextTask(), 'draw');
    this.present(composed);
    timings.fieldMs = performance.now() - started;
    await rest(runs, 'end');
    if (view === 'shells') await rest(Promise.all(this.volumes.map((v) => v.pending)), 'shells');
    const trim = (map, size) => { while (map.size > size) map.delete(map.keys().next().value); };
    trim(this.fields, 12); trim(this.analyses, 32); trim(this.clouds, 12); trim(this.runs, 64); trim(this.described, 256);
    this.timings = timings;
    progress?.done(); this.progress = null;
    this.panel.refresh();
    timings.panelMs = performance.now() - begun;
  }

  async findCoils(onProgress = () => {}) {
    this.finding?.abort();
    const controller = new AbortController();
    this.finding = controller;
    const roles = this.stackRoles();
    const found = await this.passives.find({ signal: controller.signal, onProgress: (share) => onProgress(0.95 * share) });
    if (controller.signal.aborted) throw cancelled();
    const { stats } = found; let since = performance.now();
    const lap = (name) => { const now = performance.now(); stats[name] = now - since; since = now; };
    const coils = [...found.coils];
    // Middle and size from the metal around the opening (leads can be longer than the coil).
    const layers = this.layers();
    const thickness = (name) => Number(layers.find((l) => upper(l.name) === upper(name))?.thicknessUm) || 0;
    const windings = [];
    for (const coil of coils) {
      windings.push(this.api.layout.shapes({ indices: coil.shapeIndices }).map((s) => ({ layer: s.layer, footprints: s.footprints, holes: s.holes })));
      if (windings.length % 8 === 0) { await nextTask(); if (controller.signal.aborted) throw cancelled(); }
    }
    const names = [...new Set(coils.flatMap((c) => c.layers))].sort((p, q) => thickness(q) - thickness(p));
    lap('readMs');
    // Known by its geometry: after a reload only a winding that changed is measured again.
    const contents = windings.map((shapes) => contentKey(shapes.map((w) => contentKey([w.layer, w.footprints, w.holes || 0])).sort()));
    const key = (k) => `${contents[k]}|${names.join()}`;
    const fresh = windings.map((_, k) => k).filter((k) => !this.described.has(key(k)));
    if (fresh.length) {
      const { shapes } = await this.worker.request('describe', { windings: fresh.map((k) => windings[k]), layerNames: names });
      fresh.forEach((k, i) => this.described.set(key(k), shapes[i]));
    }
    if (controller.signal.aborted) throw cancelled();
    lap('describeMs');
    coils.forEach((coil, k) => { Object.assign(coil, this.described.get(key(k)) || {}); coil.content = contents[k]; });
    this.coils = coils.sort((a, b) => b.outerUm - a.outerUm); // the largest ones are on by default
    this.foundWith = roles;
    this.unplaced = this.layersWithoutRole(found.modules.slice(0, 16));
    this.others = found.others; this.modules = found.modules; this.recognition = found.stats;
    this.blocks = []; this.composed = null; this.peakT = 0; // the old regions refer to the old windings
    this.drive.clear();
    this.coils.forEach((coil, k) => {
      const [a, b] = [...coil.ports, ...(coil.extraPins || [])];
      this.drive.set(coil.key, { enabled: k < 8, portA: a || null, portB: b || null, currentA: 1, phaseDeg: 0 });
      const kept = this.wanted?.find((w) => w.name === `${coil.path || coil.module || ''}|${coil.label}`);
      if (!kept) return;
      const drive = this.drive.get(coil.key);
      drive.enabled = !!kept.enabled;
      if (!kept.ports) return;
      const find = (name) => [...coil.ports, ...(coil.extraPins || [])].find((p) => p.name === name);
      Object.assign(drive, { portA: find(kept.ports[0]) || drive.portA, portB: find(kept.ports[1]) || drive.portB, currentA: kept.currentA, phaseDeg: kept.phaseDeg, edited: true });
    });
    this.wanted = null;
  }

  // What the devices were looked for with.
  stackRoles() { return (this.api.stack.layers() || []).map((l) => `${l.name} ${l.semantic} ${l.lowerLayer || ''} ${l.upperLayer || ''}`).join(); }

  // Layers that draw something inside the devices and whose role nobody knows: a coil on them is missing or
  // falls to pieces. A filled outline over a good part of the device is a marker. The first devices stand for all.
  layersWithoutRole(modules) {
    const unknown = this.layers().filter((l) => ['', 'unknown', 'other'].includes(String(l.semantic || '').toLowerCase())).map((l) => l.name);
    const found = new Set();
    for (const { hierPath } of modules) {
      if (!hierPath || found.size === unknown.length) continue;
      const all = this.api.layout.info()?.bounds; // the top cell has no instance
      const box = this.api.layout.instances({ hierPath, hierPathExact: true })[0]?.bbox || { min: [all.minX, all.minY], max: [all.maxX, all.maxY] };
      const size = (box.max[0] - box.min[0]) * (box.max[1] - box.min[1]);
      for (const layer of unknown) {
        if (!found.has(layer) && this.api.layout.shapes({ hierPath, layer }).some((shape) => shape.footprints?.length && !this.isMarker(shape, size))) found.add(layer);
      }
    }
    return [...found];
  }

  isMarker({ bbox: b, footprints }, deviceArea) {
    const box = (b.max[0] - b.min[0]) * (b.max[1] - b.min[1]);
    return box > 0.3 * deviceArea && footprints.reduce((sum, ring) => sum + Math.abs(ringArea(ring)), 0) > 0.7 * box;
  }

  redetect() {
    this.finding?.abort();
    if (this.coils) this.wanted = this.capture().windings; // keep what was switched on or off
    this.coils = null;
    if (this.active) this.update();
  }

  activeCoils() {
    return (this.coils || []).filter((coil) => { const d = this.drive.get(coil.key); return d?.enabled && d.portA && d.portB; });
  }

  // ---- drive ---------------------------------------------------------------------------------------------------

  // The via layers of a winding with the resistance of one cut.
  cutsOf(coil) {
    const used = new Set(this.api.layout.shapes({ indices: coil.shapeIndices }).map((s) => upper(s.layer)));
    return this.layers().filter((l) => used.has(upper(l.name)) && isViaLayer(l) && l.electrical.resistancePerCutOhm > 0)
      .map((l) => ({ name: l.name, ohm: l.electrical.resistancePerCutOhm, assumed: l.cutFrom === 'default' || l.cutFrom === 'assumed' }));
  }

  // Ports and taps of a winding, as the engine found them.
  portChoices(coil) { return [...(coil.simulatedPorts || []), ...coil.ports, ...(coil.extraPins || [])]; }

  // The ends of this very device in a simulated document. They are known by the device, so they are found also
  // when the simulation names the layers in another way than the layout.
  deviceEnds(coil, doc) {
    if (this.coils.filter((c) => c.path === coil.path).length > 1) return [];
    const { min, max } = coil.bbox; const pad = 1;
    return doc.terminals.filter((t) => t.role === 'through' && t.instance === coil.path && Number.isFinite(t.at?.x) && t.at.x >= min[0] - pad && t.at.x <= max[0] + pad && t.at.y >= min[1] - pad && t.at.y <= max[1] + pad);
  }

  // No pins on the winding: its two strongest simulated ends, on its own metal, are better than a guess.
  portsFromEnds(coil, ends) {
    if (!coil.portsGuessed || ends.length < 2) return null;
    const shapes = this.api.layout.shapes({ indices: coil.shapeIndices });
    const ports = [...ends].sort((a, b) => (simulatedAmplitude(b)?.amps || 0) - (simulatedAmplitude(a)?.amps || 0)).slice(0, 2).map(({ id, at }) => {
      const layer = coil.layers.find((name) => shapes.some((s) => s.layer === name && pointInRings(s.footprints, at.x, at.y)));
      return layer && { name: id, layer, bbox: { min: [at.x - 0.5, at.y - 0.5], max: [at.x + 0.5, at.y + 0.5] }, hierPath: '', source: 'simulation' };
    });
    return ports.every(Boolean) ? ports : null;
  }

  // Where a terminal sits, from its most specific locator (null when only a net is known).
  terminalPoint(terminal) {
    const { layout } = this.api;
    const middle = (b) => ({ x: 0.5 * (b.min[0] + b.max[0]), y: 0.5 * (b.min[1] + b.max[1]) });
    if (terminal.pin?.name) {
      const pin = (layout.pins({ name: terminal.pin.name, ...(terminal.pin.hierPath ? { hierPath: terminal.pin.hierPath } : {}) }) || [])[0];
      if (pin?.bbox) return middle(pin.bbox);
    }
    if (Number.isFinite(terminal.at?.x)) return { x: terminal.at.x, y: terminal.at.y };
    const shape = Number.isInteger(terminal.shapeIndex) ? layout.shapes({ indices: [terminal.shapeIndex] })[0] : null;
    return shape ? middle(shape.bbox) : null;
  }

  // Current (and, for a drive somebody wrote down, ports) of every winding from the shared document.
  // What was changed in the panel afterwards stays until the next document.
  applyExcitation() {
    const ex = this.api.excitation;
    const doc = ex?.get?.() || null;
    const simulation = doc?.source === 'simulation';
    const info = { source: doc?.source || 'default', label: doc?.label || '', notes: [], used: 0, simulated: [], idle: [], taken: new Set() };
    this.simulatedHz = doc && doc.source !== 'user' && Number(doc.frequencyHz) > 0 ? { hz: Number(doc.frequencyHz), source: doc.source } : null;
    let kept = false; // currents typed in the panel, over the ones of the document
    for (const coil of this.coils) {
      const drive = this.drive.get(coil.key);
      if (drive.edited) { kept = true; continue; }
      const terminals = doc ? [...(ex.forNet(coil.shapeIndices) || [])] : [];
      const ends = simulation ? this.deviceEnds(coil, doc) : [];
      for (const end of ends) if (!terminals.some((t) => t.id === end.id)) terminals.push(end);
      coil.simulatedPorts = this.portsFromEnds(coil, ends);
      const choices = this.portChoices(coil);
      const defaults = { portA: choices[0] || null, portB: choices[1] || null, currentA: 1, phaseDeg: 0 };
      const distance = (p, at) => (p ? Math.hypot(Math.max(p.bbox.min[0] - at.x, 0, at.x - p.bbox.max[0]), Math.max(p.bbox.min[1] - at.y, 0, at.y - p.bbox.max[1])) : Infinity);
      const located = [];
      for (const terminal of terminals) {
        const at = this.terminalPoint(terminal);
        if (at) located.push({ terminal, away: [distance(defaults.portA, at), distance(defaults.portB, at)], port: choices.reduce((best, p) => (!best || distance(p, at) < distance(best, at) ? p : best), null) });
        else if (!simulation) info.notes.push(`${terminal.id}: known by net only, ports of ${coil.label} kept`);
      }
      const next = simulation ? driveFromSimulation(located, { reachUm: Math.max(2, 0.1 * coil.outerUm) }) : driveFromTerminals(located, defaults, choices);
      Object.assign(drive, defaults, { how: '' }, next || {});
      if (next) {
        info.used += 1; info.taken.add(coil.key);
        if (simulation) info.simulated.push({ rmsA: next.rmsA, amps: next.currentA, how: next.how });
        if (next.awayUm > 0) info.notes.push(`${coil.label}: the simulated terminals sit up to ${next.awayUm.toFixed(0)} µm inside the winding, not at its ports. Their current is applied from port to port.`);
      } else if (located.length) info[simulation ? 'idle' : 'notes'].push(simulation ? coil.label : `${coil.label}: the document gives no current here, 1 A kept.`);
    }
    if (simulation) for (const coil of this.coils) if (!info.idle.includes(coil.label) && !this.drive.get(coil.key).edited && !info.taken.has(coil.key)) info.idle.push(coil.label);
    if (info.idle.length) {
      const names = `${info.idle.slice(0, 2).join(', ')}${info.idle.length > 2 ? ` and ${info.idle.length - 2} more` : ''}`;
      info.notes.push(`${names}: no simulated current found, 1 A is used. ${this.unplaced.length ? 'The metal of these devices is not known completely, so the ends of the winding are missing.' : 'Check in Iprobe that the device is matched and carries current.'}`);
    }
    delete info.taken;
    this.driveInfo = info;
    this.driven = info.used > 0 || (kept && this.followsDrive);
    this.followDrive();
  }

  driveSignature() {
    return JSON.stringify((this.coils || []).map((coil) => { const d = this.drive.get(coil.key); return [coil.key, d.enabled, d.portA?.name, d.portB?.name, d.currentA, d.phaseDeg]; }));
  }

  onExcitationChanged() {
    if (!this.active || !this.coils || this.writing) return;
    for (const drive of this.drive.values()) drive.edited = false; // a new document replaces what was typed
    const before = this.driveSignature(); const hz = this.settings.frequencyHz;
    this.applyExcitation();
    if (this.driveSignature() !== before) { this.updateSkin(); this.update(); } else { this.frequencyChanged(hz); this.panel.refresh(); }
  }

  setDrive(coil, patch) {
    Object.assign(this.drive.get(coil.key), patch, 'enabled' in patch ? {} : { edited: true, ...('currentA' in patch ? { how: '' } : {}) });
    if (!('enabled' in patch)) this.writeExcitation();
    if ('enabled' in patch || 'portA' in patch || 'portB' in patch) this.update();
    else { this.combine(); this.panel.refresh(); }
  }

  // The panel's currents, phases and ports go back to the shared document (source 'user'); terminals
  // of other conductors in the document are kept. Simulated currents are never overwritten: with them a
  // change stays in this panel.
  writeExcitation() {
    const ex = this.api.excitation;
    const doc = ex?.get?.() || null;
    if (!ex?.set || doc?.source === 'simulation') return;
    const mine = new Set();
    if (doc) for (const coil of this.coils) for (const t of ex.forNet(coil.shapeIndices) || []) mine.add(t.id);
    const terminals = (doc?.terminals || []).filter((t) => !mine.has(t.id));
    const used = new Set(terminals.map((t) => t.id));
    const locator = (port) => (port.source === 'pin'
      ? { pin: { name: port.name, ...(port.hierPath ? { hierPath: port.hierPath } : {}) } }
      : { at: { x: 0.5 * (port.bbox.min[0] + port.bbox.max[0]), y: 0.5 * (port.bbox.min[1] + port.bbox.max[1]), ...(port.layer ? { layer: port.layer } : {}) } });
    for (const coil of this.activeCoils()) {
      const d = this.drive.get(coil.key);
      for (const [port, sign] of [[d.portA, 1], [d.portB, -1]]) {
        let id = `${coil.label.split(' (')[0]} ${port.name}`.slice(0, 120);
        while (used.has(id)) id += "'";
        used.add(id);
        terminals.push({ id, ...locator(port), currentA: sign * d.currentA, phaseDeg: d.phaseDeg });
      }
    }
    const next = { schema: 'vl3d.excitation.v1', frequencyHz: this.settings.frequencyHz, ...(doc || {}), source: 'user', terminals };
    this.writing = true;
    try { ex.set(next, { source: 'user' }); } catch (error) { console.warn('EMprobe: excitation not written', error); }
    this.writing = false;
  }

  driveText() {
    const coils = this.blocks.flatMap((b) => b.coils);
    if (coils.length > 3) return `${coils.length} windings`;
    return coils.map((coil) => { const d = this.drive.get(coil.key); return `${formatCurrent(d.currentA)}${d.how ? ` ${d.how}` : ''}${coils.length > 1 && d.phaseDeg ? `∠${d.phaseDeg}°` : ''}`; }).join(' + ');
  }

  // ---- current distribution and field ---------------------------------------------------------------------------

  analysisKey(coil) {
    const d = this.drive.get(coil.key);
    const port = (p) => `${p.name}@${p.layer}:${p.bbox.min.map((v) => v.toFixed(2))}`;
    this.layers();
    return `${coil.content}|${port(d.portA)}|${port(d.portB)}|${this.settings.edgeWeighting ? this.settings.frequencyHz : 'dc'}|${this.layerKey}|${this.targetCells()}`;
  }

  // Unknowns per winding: fewer when many are solved.
  targetCells() { return Math.max(8000, Math.round(60000 / Math.max(1.5, this.activeCoils().length))); }

  async analyze(coil, onProgress = null) {
    const key = this.analysisKey(coil);
    if (this.analyses.has(key)) return this.analyses.get(key);
    const d = this.drive.get(coil.key);
    const shapes = this.api.layout.shapes({ indices: coil.shapeIndices }).map((s) => ({ index: s.index, layer: s.layer, bbox: s.bbox, footprints: s.footprints, holes: s.holes }));
    const layers = this.layers();
    const main = layers.find((l) => upper(l.name) === upper(coil.mainLayer));
    const result = await this.worker.request('analyze', {
      shapes, layers: plainLayers(layers), ports: [d.portA, d.portB],
      options: {
        targetUnknowns: this.targetCells(), currentA: 1, 
        edgeWeighting: this.settings.edgeWeighting && main ? { deltaUm: skinDepthUm(this.settings.frequencyHz, layerConductivity(main).sigma) } : null,
      },
    }, { onProgress });
    this.analyses.set(key, result);
    return result;
  }

  // Display box of one field region: laterally the windings grown by k x their size, vertically the
  // same distance. Heights are uniform on screen: inside the metal stack the viewer's vertical
  // exaggeration applies, above and below it one world unit per um, so the field keeps its true
  // proportions outside the chip.
  regionGeometry(coils, region) {
    const { stack } = this.api;
    const layers = new Map(this.layers().map((l) => [upper(l.name), l]));
    const mids = coils.map((c) => layers.get(upper(c.mainLayer))).filter(Boolean).map((l) => 0.5 * (Number(l.zBottomUm) + Number(l.zTopUm)));
    const zMid = mids.length ? mids.reduce((a, b) => a + b, 0) / mids.length : 0;
    const [x0, y0] = region.bbox.min; const [x1, y1] = region.bbox.max;
    const { lo: zMin, hi: zMax, toDrawn } = this.zMap;
    const cx = 0.5 * (x0 + x1); const cy = 0.5 * (y0 + y1);
    const at = (z) => stack.toWorld(cx, cy, toDrawn(z)).y;
    const lo = at(zMin); const hi = at(zMax);
    const height = (z) => (z < zMin ? lo - (zMin - z) : z > zMax ? hi + (z - zMax) : at(z));
    const zLo = zMid - region.padUm; const zHi = zMid + region.padUm;
    const wLo = height(zLo); const wHi = height(zHi);
    // Physical z at equidistant display heights (inverse of the monotone height map).
    const samples = 1025;
    const tw = Float64Array.from({ length: samples }, (_, i) => height(zLo + ((zHi - zLo) * i) / (samples - 1)));
    const zTable = new Float64Array(513);
    for (let k = 0, i = 0; k < zTable.length; k += 1) {
      const w = wLo + ((wHi - wLo) * k) / (zTable.length - 1);
      while (i < samples - 2 && tw[i + 1] <= w) i += 1;
      const f = tw[i + 1] > tw[i] ? Math.min(1, Math.max(0, (w - tw[i]) / (tw[i + 1] - tw[i]))) : 0;
      zTable[k] = zLo + ((zHi - zLo) * (i + f)) / (samples - 1);
    }
    const base = stack.toWorld(x0, y0, zMid); const far = stack.toWorld(x1, y1, zMid);
    const origin = [base.x, wLo, base.z]; const span = [far.x - base.x, wHi - wLo, far.z - base.z];
    this.heightSignature = this.heights();
    return {
      x0, x1, y0, y1, zLo, zHi, zTable, origin, span, sizeUm: region.padUm / region.factor,
      zAt: (t) => { const x = Math.min(1, Math.max(0, t)) * (zTable.length - 1); const i = Math.min(zTable.length - 2, Math.floor(x)); return zTable[i] + (zTable[i + 1] - zTable[i]) * (x - i); },
      // independent of where the layout's centre is: an edit elsewhere can move that
      signature: [x0, x1, y0, y1, zLo, zHi, span[1], zTable[128], zTable[256], zTable[384]].map((v) => v.toFixed(3)).join(),
    };
  }

  heights() { const { toWorld } = this.api.stack; return `${toWorld(0, 0, 0).y}|${toWorld(0, 0, 1).y}|${this.api.stack.zRange()?.maxUm}`; }

  // First `count` points of a region's cloud; what an earlier request already delivered is kept.
  async cloud(block, count, onProgress = null) {
    let entry = this.clouds.get(block.key);
    if (!entry) { entry = { count: 0, layout: new Float32Array(0), unit: new Float32Array(0), fields: block.coils.map(() => new Float32Array(0)) }; this.clouds.set(block.key, entry); }
    if (entry.count >= count) return { entry, count };
    const g = block.geometry;
    const from = entry.count;
    const result = await this.worker.request('cloud', {
      key: block.key, from, to: count, falloffUm: 0.12 * g.sizeUm, cells: block.analyses.map((a) => a.cells),
      region: { x0: g.x0, x1: g.x1, y0: g.y0, y1: g.y1, zTable: g.zTable, heightUm: g.span[1] },
    }, { onProgress });
    const join = (a, b) => { const out = new Float32Array(a.length + b.length); out.set(a); out.set(b, a.length); return out; };
    entry.layout = join(entry.layout, result.layout); entry.unit = join(entry.unit, result.unit);
    entry.fields = entry.fields.map((f, k) => join(f, result.fields[k]));
    entry.count = count;
    return { entry, count };
  }

  volumeDims(g) {
    const n = this.settings.resolution; const w = g.x1 - g.x0; const h = g.y1 - g.y0;
    return [Math.max(12, Math.round(n * Math.min(1, w / h))), Math.max(12, Math.round(n * Math.min(1, h / w))), Math.max(16, n >> 1)];
  }

  volumeKey(coil, block, dims) { return `${this.analysisKey(coil)}|${dims.join('x')}|${block.geometry.signature}`; }

  volumeSpec(g, dims) {
    const line = (a, b, count) => Float64Array.from({ length: count }, (_, i) => a + ((b - a) * i) / (count - 1));
    return { xs: line(g.x0, g.x1, dims[0]), ys: line(g.y0, g.y1, dims[1]), zs: line(0, 1, dims[2]).map((t) => g.zAt(t)) };
  }

  // Once the currents are known the cost of every volume is known as well.
  async countVolumePairs(blocks) {
    const volumes = []; const owners = [];
    for (const block of blocks) {
      const dims = this.volumeDims(block.geometry); const spec = this.volumeSpec(block.geometry, dims);
      block.coils.forEach((coil, k) => { if (!this.fields.has(this.volumeKey(coil, block, dims))) { volumes.push({ cells: block.analyses[k].cells, spec }); owners.push([block, dims.reduce((p, n) => p * n, 1)]); } });
    }
    if (volumes.length < 2) return;
    const { counts } = await this.worker.request('sources', { volumes });
    for (const block of blocks) block.volumePairs = 0;
    owners.forEach(([block, nodes], k) => { block.volumePairs += nodes * counts[k]; });
  }

  async volume(block, onProgress = () => {}) {
    const g = block.geometry; const dims = this.volumeDims(g);
    const spec = this.volumeSpec(g, dims);
    const fields = []; const missing = block.coils.filter((coil) => !this.fields.has(this.volumeKey(coil, block, dims))).length;
    let made = 0;
    for (let k = 0; k < block.coils.length; k += 1) {
      const key = this.volumeKey(block.coils[k], block, dims);
      if (!this.fields.has(key)) {
        this.fields.set(key, (await this.worker.request('volume', { cells: block.analyses[k].cells, spec }, { onProgress: (share) => onProgress((made + share) / missing) })).field);
        made += 1;
      }
      fields.push(this.fields.get(key));
    }
    return { dims, spec, fields, magnitude: null };
  }

  phasors(block) {
    const drives = block.coils.map((coil) => this.drive.get(coil.key));
    return [drives.map((d) => d.currentA), drives.map((d) => (d.phaseDeg * Math.PI) / 180)];
  }

  composition() {
    return { blocks: this.blocks.map((block) => {
      const { entry, count } = block.cloud; const [amps, phases] = this.phasors(block);
      return { unit: entry.unit.subarray(0, 3 * count), fields: entry.fields.map((f) => f.subarray(0, 3 * count)), amps, phases, origin: block.geometry.origin, span: block.geometry.span };
    }) };
  }

  // Currents or phases changed: |B| from the stored unit-current vectors.
  combine() {
    if (!this.blocks.length || !this.blocks.every((b) => b.cloud)) return;
    this.present(composeCloud(this.composition()));
  }

  present(composed) {
    const started = performance.now();
    this.composed = composed;
    // The middle of a tight coil can be stronger than most points next to its lines.
    this.peakT = Math.max(composed.peakT, ...this.blocks.flatMap((b) => b.coils).map((coil) => this.centreField(coil) || 0));
    for (const block of this.blocks) if (block.volume) block.volume.magnitude = combineMagnitude(block.volume.fields, ...this.phasors(block));
    this.edge = this.edgeDb();
    this.show(true);
    this.checkKeepOut();
    this.refreshProbe();
    this.presentMs = performance.now() - started;
  }

  // ---- views ------------------------------------------------------------------------------------------------------

  // Colour scale and threshold of the point cloud, in tesla.
  pointScale() {
    const s = this.settings;
    const threshold = this.peakT * down(s.showDb);
    const max = Math.max(this.peakT * down(s.fullDb), threshold * 1.05);
    return { log: s.scale === 'log', threshold, min: s.scale === 'log' ? threshold : 0, max };
  }

  show(dataChanged = false) {
    if (!this.active || !this.peakT || !this.blocks.length || !this.composed) return;
    const { api } = this;
    const s = this.settings;
    const group = api.overlay.group('field');
    // While a row of the keep-out list shows through the metal, so would every point behind it: the row's
    // own colours tell its field, the cloud comes back with Clear.
    if (s.view === 'points' && !(this.focusRow && s.keepOut.seeThrough)) {
      if (!this.points) { this.points = new PointsView(api); dataChanged = true; }
      if (dataChanged) this.points.setPoints(this.composed.world, this.composed.values);
      const scale = this.pointScale();
      const k = 0.7 + 0.3 * Math.sqrt(30000 / Math.max(1, this.points.values.length));
      this.points.setStyle({ ...scale, sizePx: [1.6 * k * s.pointSize, 6 * k * s.pointSize], opacity: s.opacity, colormap: s.colormap });
    } else if (this.points) { this.points.dispose(); this.points = null; }

    const wantVolume = this.blocks.every((b) => b.volume) && (s.view === 'shells' || s.view === 'slice' || (this.keepOutLive && s.view !== 'skin'));
    this.volumes ||= [];
    while (this.volumes.length > (wantVolume ? this.blocks.length : 0)) this.volumes.pop().dispose();
    if (wantVolume) this.blocks.forEach((block, b) => {
      let view = this.volumes[b];
      if (!view) { view = new VolumeView(api, group, (request) => this.surfaces(request)); this.volumes[b] = view; }
      if (dataChanged || !view.volume) view.setVolume({ magnitude: block.volume.magnitude, dims: block.volume.dims, mapping: block.geometry, peakT: this.peakT });
      view.setOptions({
        mode: s.view === 'shells' || s.view === 'slice' ? s.view : null, rangeDb: s.rangeDb, opacity: s.opacity, colormap: s.colormap,
        slice: { axis: s.sliceAxis, position: s.slicePosition },
        keepOutDb: this.keepOutLive && s.keepOut.shell ? db(this.keepOutThreshold() / this.peakT) : null,
      });
    });
    this.showOutline(group);
    this.showLegend();
    this.panel.refreshReadout();
    api.requestRender();
  }

  showOutline(group) {
    const s = this.settings; const coils = this.activeCoils();
    if (!s.outline || s.view === 'skin' || !this.coilRuns) { this.outline?.dispose(); this.outline = null; return; }
    const key = `${coils.map((c) => c.content).join()}|${this.layerKey}|${this.heights()}`;
    if (this.outline?.key === key && this.outline.runs === this.coilRuns) return;
    const rows = new Map(this.thick().map((row) => [upper(row.name), row]));
    this.outline ||= new OutlineView(this.api, group);
    this.outline.key = key; this.outline.runs = this.coilRuns;
    this.outline.setRuns(coils.flatMap((c) => this.coilRuns.get(c.key) || []).map((run) => ({ run, layer: rows.get(upper(run.layer)) })).filter((i) => i.layer));
  }

  // How strong the field still is at the edge of the computed region, in dB of the peak (null: no volume).
  edgeDb() {
    let max = 0;
    for (const { volume } of this.blocks) {
      if (!volume?.magnitude) return null;
      const [nx, ny, nz] = volume.dims;
      for (let k = 0; k < nz; k += 1) for (let j = 0; j < ny; j += 1) {
        const step = k === 0 || k === nz - 1 || j === 0 || j === ny - 1 ? 1 : nx - 1;
        for (let i = 0; i < nx; i += step) max = Math.max(max, volume.magnitude[(k * ny + j) * nx + i]);
      }
    }
    return max > 0 ? db(max / this.peakT) : null;
  }

  get shellsCut() { return this.settings.view === 'shells' && this.edge != null && this.edge > -this.settings.rangeDb; }

  // Everything of the field that is drawn, from the present direction.
  fitField() {
    const min = [Infinity, Infinity, Infinity]; const max = [-Infinity, -Infinity, -Infinity];
    const add = (p) => { for (let a = 0; a < 3; a += 1) { if (p[a] < min[a]) min[a] = p[a]; if (p[a] > max[a]) max[a] = p[a]; } };
    if (this.points) for (let q = this.points.first; q < this.points.values.length; q += 1) add([this.points.world[3 * q], this.points.world[3 * q + 1], this.points.world[3 * q + 2]]);
    for (const view of this.settings.view === 'shells' ? this.volumes || [] : []) for (const { geometry } of view.shells) { geometry.computeBoundingBox(); add(geometry.boundingBox.min.toArray()); add(geometry.boundingBox.max.toArray()); }
    if (!(max[0] > min[0])) for (const { geometry: { origin, span } } of this.blocks) { add(origin); add(origin.map((v, a) => v + span[a])); }
    if (!(max[0] > min[0])) return;
    const { camera } = this.api; const object = camera.object();
    camera.set(frameBox({ min, max }, { ...camera.get(), fovDeg: object.fov, aspect: object.aspect }));
  }

  // The winding of the selected module, else the largest one that is on.
  chosenCoil() {
    const paths = this.api.selection.get?.()?.instancePaths || []; const coils = this.activeCoils();
    return coils.find((c) => paths.some((p) => c.module === p || c.module?.startsWith(`${p}/`))) || coils[0];
  }


  // Iso-surfaces for a view: the last stage of an update, or a wait of its own when only a range moved.
  async surfaces(request) {
    const own = this.progress?.stages.some((stage) => stage.id === 'shells') ? this.progress : (this.shellProgress ||= this.startProgress('shells', 'Field surfaces', [
      { id: 'shells', label: 'Shells and boundary', units: (request.levels.length + 0.5) * request.values.length * this.blocks.length }], null));
    if (!this.shellRequests) { this.shellRequests = 0; this.shellDone = 0; }
    this.shellRequests += 1;
    try { return await this.surfacer.request('surfaces', request, { onProgress: (share) => own.at('shells', (this.shellDone + share) / Math.max(1, this.blocks.length)) }); } finally {
      this.shellRequests -= 1; this.shellDone += 1;
      if (!this.shellRequests && own === this.shellProgress) { own.done(); this.shellProgress = null; }
    }
  }

  showLegend() {
    const s = this.settings;
    const { overlay } = this.api;
    this.legendShown = true;
    if (s.view === 'skin') {
      overlay.legend('field', this.skinRunsShown ? { title: '2δ/w of the line width', unit: '%', min: 0, max: 100, colormap: SHARE_RAMP } : null);
      return;
    }
    const range = s.view === 'points' ? this.pointScale() : { min: this.peakT * down(60), max: this.peakT, log: true };
    const scale = displayScale(range.max, s.unit);
    overlay.legend('field', {
      title: `${s.unit === 'T' ? '|B|' : '|H|'} at ${this.driveText()}`, unit: scale.unit, min: range.min * scale.factor, max: range.max * scale.factor, log: range.log, colormap: RAMPS[s.colormap],
      ...(this.keepOutLive ? { marks: [{ value: this.keepOutThreshold() * scale.factor, label: 'keep-out' }] } : {}),
    });
  }

  set(name, value) {
    const s = this.settings;
    s[name] = value;
    if (name === 'frequencyHz') { this.ownHz = null; this.frequencyTyped = true; }
    this.save();
    if (name === 'frequencyHz') { this.updateSkin(); if (s.edgeWeighting) this.update(); return; }
    if (name === 'skinLabels') { this.placeSkinLabels(); this.api.requestRender(); return; }
    if (['view', 'pointCount', 'regionK', 'resolution', 'edgeWeighting'].includes(name)) {
      if (!this.active) return;
      this.pointer?.hide();
      if (name === 'view') this.refreshProbe();
      this.show(); this.panel.refresh(); this.update();
      return;
    }
    this.show();
    if (name === 'unit') this.panel.refresh();
  }

  onViewChanged() {
    if (this.active && this.heightSignature && this.heights() !== this.heightSignature) { this.heightSignature = this.heights(); this.update(); }
  }

  // ---- skin depth ------------------------------------------------------------------------------------------------------

  thick() { return thickRows(this.layers(), this.settings.frequencyHz); }

  // Straight runs of the thick metals, once per winding (geometry only; frequency does not matter).
  async updateRuns(coils) {
    const names = this.layers().filter((l) => l.thick).map((l) => l.name);
    const key = (coil) => `${coil.content}|${names.join()}`;
    const missing = coils.filter((coil) => !this.runs.has(key(coil)));
    if (missing.length) {
      const wanted = new Set(names.map(upper));
      const windings = missing.map((coil) => this.api.layout.shapes({ indices: coil.shapeIndices }).filter((s) => wanted.has(upper(s.layer)))
        .map((s) => ({ index: s.index, layer: s.layer, footprints: s.footprints, holes: s.holes })));
      const result = await this.worker.request('runs', { windings, layerNames: names });
      missing.forEach((coil, k) => this.runs.set(key(coil), result.runs[k]));
    }
    this.coilRuns = new Map(coils.map((coil) => [coil.key, this.runs.get(key(coil))]));
  }

  // Everything that depends on the frequency: table, ratios and, in the skin view, the picture.
  updateSkin() {
    const started = performance.now();
    const rows = new Map(this.thick().map((row) => [upper(row.name), row]));
    const layerOf = (name) => rows.get(upper(name));
    const all = [...(this.coilRuns?.values() || [])].flat();
    this.skinTable = skinGroups(all, layerOf);
    this.skinRatios = new Map([...(this.coilRuns || [])].map(([key, runs]) => [key, seriesRatio(runs, layerOf)]));
    this.skinRunsShown = 0;
    if (this.active && this.settings.view === 'skin') {
      const items = all.map((run) => ({ run, layer: layerOf(run.layer) })).filter((item) => item.layer);
      if (this.translucentKey !== this.driveSignature()) {
        const thick = new Set([...rows.keys()]);
        const indices = this.api.layout.shapes({ indices: this.activeCoils().flatMap((c) => c.shapeIndices) }).filter((s) => thick.has(upper(s.layer))).map((s) => s.index);
        this.api.overlay.shapeOpacity('skin-conductors', { indices, opacity: 0.15 });
        this.translucentKey = this.driveSignature();
      }
      this.skin ||= new SkinView(this.api, this.api.overlay.group('field'));
      this.skinShown = this.skin.setRuns(items);
      this.skinRunsShown = items.length;
      this.placeSkinLabels();
      this.showLegend();
      this.api.requestRender();
    }
    this.skinMs = performance.now() - started;
    this.panel.refreshSkin();
  }

  clearSkin() {
    (this.labels || []).forEach((label) => label.remove?.());
    this.labels = [];
    this.skin?.dispose(); this.skin = null;
    if (this.translucentKey) { this.api.overlay.clearShapes('skin-conductors'); this.translucentKey = null; }
  }

  // One label per layer and width, each on a run whose label does not cover another one on screen.
  placeSkinLabels() {
    if (!this.active || this.settings.view !== 'skin' || !this.skin) return;
    (this.labels || []).forEach((label) => label.remove?.());
    this.labels = [];
    if (!this.settings.skinLabels) return;
    const { stack, camera, overlay } = this.api;
    const view = camera.object(); const canvas = this.pointer?.canvas?.getBoundingClientRect() || { width: 1200, height: 800 };
    view.updateMatrixWorld();
    const placed = [];
    for (const group of (this.skinTable || []).slice(0, MAX_LABELS)) {
      const candidates = [...group.runs].sort((p, q) => q.lengthUm - p.lengthUm).slice(0, 24);
      for (const run of candidates) {
        const at = { x: run.centre[0], y: run.centre[1], zUm: group.drawnTopUm };
        const p = stack.toWorld(at.x, at.y, at.zUm).project(view);
        const x = ((p.x + 1) / 2) * canvas.width; const y = ((1 - p.y) / 2) * canvas.height;
        if (p.z > 1 || x < 80 || y < 60 || x > canvas.width - 80 || y > canvas.height - 10) continue;
        if (placed.some(([u, v]) => Math.abs(u - x) < 190 && Math.abs(v - y) < 58)) continue;
        placed.push([x, y]);
        this.labels.push(overlay.label(`skin-${group.key}`, { at, kind: group.widthShare < 0.5 ? 'warn' : 'info', text: `${group.layer}  w ${formatLength(group.widthUm)} µm\n2δ/w ${formatPercent(group.widthShare)}  R×${group.racOverRdc.toFixed(2)}` }));
        break;
      }
    }
  }

  // Close enough to a run to see core and skin: a few line widths of it, in the middle of the run.
  zoomToRun(run, zUm) {
    const half = 1.8 * run.widthUm; const [x, y] = run.centre;
    this.api.camera.flyTo({ bbox: { min: [x - half, y - half], max: [x + half, y + half] }, zUm }, { padding: 0 });
  }

  // Table row -> the middle of its longest line.
  showGroup(key) {
    const group = this.skinTable?.find((g) => g.key === key);
    if (group) this.zoomToRun(group.runs.reduce((best, r) => (r.lengthUm > best.lengthUm ? r : best)), group.drawnTopUm);
  }

  // The whole winding, without its long leads.
  zoomToCoil(coil = this.chosenCoil()) {
    if (!coil) return;
    const [x, y] = coil.center; const half = 0.55 * coil.outerUm;
    const layer = this.layers().find((l) => upper(l.name) === upper(coil.mainLayer));
    this.api.camera.flyTo({ bbox: { min: [x - half, y - half], max: [x + half, y + half] }, zUm: layer?.drawnTopUm }, { padding: 0.15 });
  }

  // The run under a picked layout point, with its numbers.
  skinAt(point, layerName) {
    const row = this.thick().find((r) => upper(r.name) === upper(layerName));
    if (!row || !point) return null;
    for (const run of [...(this.coilRuns?.values() || [])].flat()) {
      if (upper(run.layer) !== upper(layerName)) continue;
      const ring = [run.a[0], run.a[1], run.b[1], run.b[0]];
      let inside = false;
      for (let i = 0, j = 3; i < 4; j = i, i += 1) if ((ring[i][1] > point.y) !== (ring[j][1] > point.y) && point.x < ((ring[j][0] - ring[i][0]) * (point.y - ring[i][1])) / (ring[j][1] - ring[i][1]) + ring[i][0]) inside = !inside;
      if (inside) return { run, layer: row, ...skinOfSection(run.widthUm, row.thicknessUm, row.deltaUm) };
    }
    return null;
  }

  // ---- read-out ----------------------------------------------------------------------------------------------------------

  // |B| at a layout point from the solved currents; null outside every region (nothing is shown there).
  fieldAtPoint(x, y, z) {
    const block = this.blocks.find(({ geometry: g }) => x >= g.x0 && x <= g.x1 && y >= g.y0 && y <= g.y1 && z >= g.zLo && z <= g.zHi);
    if (!block) return null;
    const [amps, phases] = this.phasors(block);
    const sum = [0, 0, 0, 0, 0, 0];
    block.analyses.forEach((analysis, k) => {
      const b = fieldAt(analysis.elements, x, y, z);
      for (let c = 0; c < 3; c += 1) { sum[c] += amps[k] * Math.cos(phases[k]) * b[c]; sum[3 + c] += amps[k] * Math.sin(phases[k]) * b[c]; }
    });
    return Math.hypot(...sum);
  }

  // |B| at the middle of a winding, at the height of its main metal.
  centreField(coil) {
    const layer = this.layers().find((l) => upper(l.name) === upper(coil.mainLayer));
    return layer ? this.fieldAtPoint(coil.center[0], coil.center[1], 0.5 * (Number(layer.zBottomUm) + Number(layer.zTopUm))) : null;
  }

  // World point -> layout point, inside a field region with that region's own height map.
  layoutPoint(world) {
    for (const { geometry: g } of this.blocks) {
      const t = [0, 1, 2].map((k) => (world[k] - g.origin[k]) / g.span[k]);
      if (t.every((c) => c >= -1e-6 && c <= 1 + 1e-6)) return { x: g.x0 + t[0] * (g.x1 - g.x0), y: g.y0 + t[2] * (g.y1 - g.y0), zUm: g.zAt(t[1]) };
    }
    return null;
  }

  // The pinned value follows the drive; the skin view has no field to pin.
  refreshProbe() {
    if (!this.probe) return;
    const { at, labelAt } = this.probe;
    const value = this.settings.view === 'skin' ? null : this.fieldAtPoint(at.x, at.y, at.zUm);
    if (value != null) { this.setProbe(at, value, labelAt); return; }
    this.probeLabel?.remove?.(); this.probeLabel = null;
    if (this.settings.view !== 'skin') this.probe = null;
  }

  // `labelAt`: where the host draws the label (its height map differs from ours outside the stack).
  setProbe(at, valueT, labelAt = at) {
    const text = `|${this.settings.unit === 'T' ? 'B' : 'H'}| = ${formatField(valueT, this.settings.unit)}\n${formatPercent(valueT / this.peakT)} of peak · ${this.driveText()}`;
    this.probe = { at, valueT, text, labelAt };
    if (this.probeLabel) this.probeLabel.update({ at: labelAt, text });
    else this.probeLabel = this.api.overlay.label('probe', { at: labelAt, text, kind: 'value' });
    this.api.requestRender();
  }

  // ---- keep-out check --------------------------------------------------------------------------------------------------------

  get keepOutLive() { return this.keepOutOpen && !this.keepOutOutdated; }

  updateKeepOut() { this.keepOutOutdated = false; this.panel.refreshKeepOut(); if (this.active) this.update(); }

  setKeepOutOpen(open) {
    if (this.keepOutOpen === open) return;
    this.keepOutOpen = open; this.keepOutOutdated = false;
    if (!open) { this.checker.cancel(); this.keepOut = null; this.endCheck('cancelled'); this.clearHighlight(); }
    if (this.active) this.update();
  }

  setKeepOut(patch) {
    Object.assign(this.settings.keepOut, patch);
    this.save();
    if (!this.keepOutOpen) { this.setKeepOutOpen(true); return; }
    if (this.keepOutOutdated) { this.updateKeepOut(); return; }
    if ('seeThrough' in patch) { this.focusRow?.update({ xray: patch.seeThrough }); this.show(); return; }
    this.show();
    if (Object.keys(patch).some((name) => name !== 'shell')) this.checkKeepOut();
  }

  keepOutThreshold() {
    const ko = this.settings.keepOut;
    return resolveThresholdT(ko.kind === 'uT' ? { kind: 'T', value: Number(ko.value) * 1e-6 } : { kind: ko.kind, value: ko.value }, this.peakT);
  }

  // The layout as typed arrays, packed once per layout in short slices.
  packedLayout() {
    const data = this.api.layout.viewData();
    if (this.packed?.data !== data) {
      let start = performance.now();
      const layout = packLayout(data, async (done) => {
        if (performance.now() - start < 10) return;
        this.keepOutWork = Math.max(this.keepOutWork || 0, performance.now() - start);
        this.checkProgress?.at('read', done);
        await nextTask();
        if (!this.active || this.packed?.data !== data) throw cancelled();
        start = performance.now();
      });
      this.packed = { data, layout };
      layout.catch(() => { if (this.packed?.layout === layout) this.packed = null; });
    }
    return this.packed.layout;
  }

  endCheck(how, message) { const { checkProgress } = this; this.checkProgress = null; checkProgress?.[how](message); this.panel.refreshKeepOut(); }

  cancelKeepOut() { this.keepOutRun?.abort(); this.checker.cancel(); this.keepOutCancelled = true; this.endCheck('cancelled'); }

  // Runs in its own worker. `keepOut` is null until there is a result: an empty list means "nothing".
  checkKeepOut() {
    this.keepOutRun?.abort();
    this.checker.cancel();
    this.keepOut = null; this.keepOutCancelled = false;
    if (!this.keepOutLive || !this.blocks.length || !this.blocks.every((b) => b.volume?.magnitude)) { this.endCheck('cancelled'); return Promise.resolve(); }
    const run = new AbortController();
    this.keepOutRun = run;
    this.checking = this.runKeepOut(run).catch((error) => {
      if (this.keepOutRun !== run) return;
      if (error?.cancelled) { this.endCheck('cancelled'); return; }
      console.warn('EMprobe:', error);
      this.keepOutCancelled = true; // offers to check again
      this.endCheck('fail', error.message);
      this.setStatus(`Keep-out check failed: ${error.message}`);
    });
    return this.checking;
  }

  async runKeepOut(run) {
    const started = performance.now(); const ko = this.settings.keepOut;
    const shapes = this.api.layout.info()?.shapeCount || 1; const packedAlready = this.packed?.data === this.api.layout.viewData();
    this.checkProgress = this.startProgress('keepout', 'Keep-out check', [
      ...(packedAlready ? [] : [{ id: 'read', label: 'Reading the layout', units: shapes }]), { id: 'check', label: 'Checking shapes', units: shapes },
    ], () => this.cancelKeepOut());
    this.panel.refreshKeepOut();
    const layout = await this.packedLayout();
    if (run.signal.aborted) throw cancelled();
    const packed = performance.now() - started;
    this.checkProgress?.at('check');
    const coils = this.blocks.flatMap((b) => b.coils);
    const send = this.checkerHas !== layout || this.checker.worker !== this.checkerWorker || !this.checker.worker;
    const answer = this.checker.request('keepout', {
      ...(send ? { layout } : {}), groupBy: ko.groupBy, thresholdT: this.keepOutThreshold(), layers: plainLayers(this.layers()),
      regions: this.blocks.map((b) => ({ spec: b.volume.spec, magnitude: b.volume.magnitude })),
      coils: coils.map(({ center, bbox, shapeIndices }) => ({ center, bbox, shapeIndices })), shields: this.others.flatMap((o) => o.shapeIndices),
      filters: { activeOnly: ko.activeOnly, ignoreGuardRings: ko.ignoreGuardRings, ignoreCoilLeads: ko.ignoreCoilLeads, ignoreShields: ko.ignoreShields !== false, layers: String(ko.layers || '').split(/[,\s]+/).filter(Boolean) },
    }, { onProgress: (done) => this.checkProgress?.at('check', done) });
    this.checkerHas = layout; this.checkerWorker = this.checker.worker;
    const result = await answer;
    if (run.signal.aborted || this.keepOutRun !== run) throw cancelled();
    this.keepOut = result;
    this.keepOutFirst = openAtFirst(result, coils);
    // What the user opened stays open while the threshold moves.
    if (!this.keepOutTree || this.keepOutTree.groupBy !== ko.groupBy) this.keepOutTree = { groupBy: ko.groupBy, open: new Set(this.keepOutFirst) };
    this.keepOutMs = { packed, total: performance.now() - started };
    this.endCheck('done');
  }

  keepOutRows() { return this.keepOut ? openRows(this.keepOut, this.keepOutTree.open) : []; }

  // Opens a module of the list into its parts; without a path back to the first view.
  openKeepOut(path = null) {
    if (path == null) this.keepOutTree.open = new Set(this.keepOutFirst); else this.keepOutTree.open.add(path);
    this.panel.refreshKeepOut(true);
  }

  // One row (flown to and labelled) or everything above the threshold, coloured by |B|.
  highlight(row = null) {
    const { hits, thresholdT } = this.keepOut || {};
    if (!hits?.index.length) { this.clearHighlight(); return; }
    const { overlay, camera } = this.api; const { unit } = this.settings;
    const { indices, values } = row ? rowShapes(this.keepOut, row) : { indices: Array.from(hits.index), values: Array.from(hits.value) };
    const scale = displayScale(values.reduce((m, v) => Math.max(m, v), 0), unit);
    this.highlighted = true;
    // one module: in front of what covers it, the rest in neutral grey
    this.focusRow?.remove(); this.focusRow = row ? overlay.focus?.('keepout', { indices, xray: this.settings.keepOut.seeThrough }) : null;
    overlay.shapeScalars('keepout', { indices, values: values.map((v) => v * scale.factor) }, {
      colormap: RAMPS[this.settings.colormap], log: true, dimOthers: row ? { color: 0x808080, strength: 0.85 } : true,
      legend: { title: row ? `|B| on ${row.name}` : `|B| ≥ ${formatField(thresholdT, unit)}`, unit: scale.unit },
    });
    this.keepOutLabel?.remove?.(); this.keepOutLabel = null;
    if (row?.at) this.keepOutLabel = overlay.label('keepout', { at: { x: row.at[0], y: row.at[1], zUm: this.zMap.toDrawn(row.at[2]) }, kind: 'warn', text: `${row.scope}\nmax ${formatField(row.maxB, unit)}${Number.isFinite(row.minDistanceUm) && row.minDistanceUm != null ? ` · ${row.minDistanceUm.toFixed(1)} µm from the coil` : ''}` });
    this.show();
    if (row) camera.flyTo({ bbox: { min: row.bbox.slice(0, 2), max: row.bbox.slice(2) } }, { padding: 0.6 });
    this.api.requestRender();
  }

  clearHighlight() {
    if (!this.highlighted) return;
    this.focusRow?.remove(); this.focusRow = null;
    this.api.overlay.clearShapes('keepout'); this.api.overlay.legend('keepout', null);
    this.keepOutLabel?.remove?.(); this.keepOutLabel = null;
    this.highlighted = false;
    this.show();
    this.api.requestRender();
  }

  exportKeepOut(format = 'csv') {
    if (!this.keepOut) return '';
    const context = {
      layout: this.api.layout.info()?.key || '', drive: this.driveText(), frequencyHz: this.settings.frequencyHz,
      model: 'magnetostatic estimate (DC current distribution, Biot-Savart); no substrate eddy currents or proximity effect',
    };
    const rows = this.keepOutRows();
    return format === 'json' ? keepOutJson(this.keepOut, rows, context) : keepOutCsv(this.keepOut, rows, { unit: this.settings.unit === 'A/m' ? 'A/m' : 'uT', context });
  }

  // ---- for scripts and tests ------------------------------------------------------------------------------------------------------

  summary(coil) {
    const d = this.drive.get(coil.key);
    return d?.portA && d?.portB ? this.analyses.get(this.analysisKey(coil))?.summary || null : null;
  }

  state() {
    return {
      active: this.active, frequencyFrom: this.followsDrive ? this.simulatedHz?.source : this.frequencyTyped ? 'user' : 'default', status: this.status || '', settings: JSON.parse(JSON.stringify(this.settings)), requests: { ...this.worker.counts },
      coils: this.coils && this.coils.map((coil) => {
        const d = this.drive.get(coil.key);
        return {
          key: coil.key, label: coil.label, source: coil.source, kind: coil.kind, module: coil.module, layers: [...coil.layers], center: [...coil.center], outerUm: coil.outerUm,
          ports: [d.portA?.name, d.portB?.name], portsGuessed: !!coil.portsGuessed, enabled: d.enabled, currentA: d.currentA, phaseDeg: d.phaseDeg, summary: this.summary(coil),
        };
      }),
      modules: this.modules.map((m) => ({ hierPath: m.hierPath, kind: m.kind, source: m.source, matched: m.matched })),
      others: this.others.length, recognition: this.recognition, drive: { ...this.driveInfo },
      blocks: this.blocks.map((b) => ({ coils: b.coils.length, bbox: { min: [b.geometry.x0, b.geometry.y0], max: [b.geometry.x1, b.geometry.y1] }, points: b.cloud?.count || 0, volume: b.volume ? { dims: [...b.volume.dims] } : null })),
      peakT: this.peakT, points: this.points ? { total: this.points.values.length, shown: this.points.shown, ...this.pointScale() } : null,
      skin: (this.skinTable || []).map(({ runs, ...row }) => row), skinShown: this.skin ? this.skinShown : null, labels: (this.labels || []).length,
      keepOut: this.keepOut ? { thresholdT: this.keepOut.thresholdT, checked: this.keepOut.checked, rows: this.keepOutRows().length, hits: this.keepOut.hits.index.length, ms: this.keepOutMs, longestTaskMs: this.keepOutWork } : null, keepOutProgress: this.checkProgress?.fraction ?? null,
      progress: this.progress ? { stage: this.progress.stage.id, fraction: this.progress.fraction, etaS: this.progress.etaS ?? null } : null, stopped: !!this.stopped,
      probe: this.probe, timings: { ...this.timings, presentMs: this.presentMs, skinUpdateMs: this.skinMs },
    };
  }
}
