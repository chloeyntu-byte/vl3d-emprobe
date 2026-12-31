// The panel: frequency and windings on top, the views with their two or three
// controls in the middle, everything else folded below. Built from the viewer's
// UI kit, so it looks like the other plugins.
import { isMetalLayer } from './core/em-core.js';
import { MAX_POINTS } from './core/cloud.js';
import { RAMPS, SHARE_RAMP, sampleRamp } from './colors.js';
import { formatField, formatFrequency, formatCurrent, formatLength, formatPercent } from './format.js';

const PRESETS_GHZ = [0.9, 2.4, 5, 10, 28, 60];

function ensureStyle() {
  if (document.getElementById('emprobe-style')) return;
  document.head.append(Object.assign(document.createElement('link'), { id: 'emprobe-style', rel: 'stylesheet', href: new URL('./panel.css', import.meta.url).href }));
}

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (key === 'text') node.textContent = value;
    else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else if (value === true) node.setAttribute(key, '');
    else if (value != null && value !== false) node.setAttribute(key, value);
  }
  node.append(...children.flat().filter((child) => child != null));
  return node;
}

const note = (text, attrs = {}) => el('div', { class: 'empr-note', text, ...attrs });

function download(name, text, type) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const link = el('a', { href: url, download: name });
  document.body.append(link); link.click(); link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// Runs `apply` once the value has rested: for controls that start a new computation.
function settled(apply, ms = 250) {
  let timer = 0;
  return (value) => { clearTimeout(timer); timer = setTimeout(() => apply(value), ms); };
}

export function buildPanel(session, body) {
  ensureStyle();
  const { api, kit } = session;
  const s = session.settings;
  const root = el('div', { class: 'empr' });
  body.append(root);
  const button = (label, options = {}) => { const node = kit.button(label, options); if (options.id) node.id = options.id; return node; };

  // ---- frequency --------------------------------------------------------------------------------------
  const setFrequency = (hz) => { if (hz > 0) { session.set('frequencyHz', +Number(hz).toPrecision(4)); syncFrequency(); } };
  const top = el('div', { id: 'emprFrequency' });
  const frequency = kit.form(top, {
    fields: [
      { id: 'ghz', type: 'number', label: 'Frequency', unit: 'GHz', min: 0.001, value: s.frequencyHz / 1e9 },
      { id: 'log', type: 'range', label: 'Sweep', min: 7, max: 11.3, value: Math.log10(s.frequencyHz), format: (v) => formatFrequency(+(10 ** v).toPrecision(3)) },
    ],
    onChange: (values, id) => setFrequency(id === 'ghz' ? values.ghz * 1e9 : +(10 ** values.log).toPrecision(3)),
  });
  const presets = PRESETS_GHZ.map((ghz) => button(String(ghz), { title: `${ghz} GHz`, onClick: () => setFrequency(ghz * 1e9) }));
  const skinLine = note('', { id: 'emprSkinLine' });
  const f0 = button('f0', { id: 'emprF0', onClick: () => { session.useDriveFrequency(); syncFrequency(); } });
  top.append(el('div', { class: 'empr-presets' }, presets), f0, skinLine);
  root.append(top);
  function syncFrequency() {
    const known = session.simulatedHz; const hz = known && +known.hz.toPrecision(4);
    f0.hidden = !known;
    if (known) { f0.textContent = `${session.followsDrive ? 'Using' : 'Use'} f0 ${formatFrequency(hz)} from ${known.source === 'simulation' ? 'simulation' : 'the drive file'}`; f0.title = session.followsDrive ? 'Type a frequency to use another one' : 'Your own frequency is used until you press this'; f0.classList.toggle('is-primary', Math.abs(hz - s.frequencyHz) < 1); }
    frequency.set({ ghz: +(s.frequencyHz / 1e9).toPrecision(4), log: Math.log10(s.frequencyHz) });
    presets.forEach((b, k) => b.classList.toggle('is-primary', Math.abs(PRESETS_GHZ[k] * 1e9 - s.frequencyHz) < 1));
  }

  // ---- windings and drive -------------------------------------------------------------------------------------
  const devices = el('div', { class: 'empr-list', id: 'emprDevices' });
  const driveLine = el('div', { class: 'empr-row empr-wrap', id: 'emprDrive' });
  const addButton = button('Add selection', { id: 'emprAdd', title: 'Use the selected module, net or trace result as an inductor', onClick: () => { if (!session.passives.addSelection()) api.ui.toast('Select a module, a net or a trace result first', { kind: 'warn' }); } });
  root.append(el('div', {}, devices, driveLine));

  // ---- views ------------------------------------------------------------------------------------------------------
  const level = (decibels) => (session.peakT ? formatField(session.peakT * 10 ** (-decibels / 20), s.unit) : `−${decibels} dB`);
  const percent = (v) => `${Math.round(100 * v)}%`;
  const opacity = { id: 'opacity', type: 'range', label: 'Opacity', min: 0.05, max: 1, step: 0.01, value: s.opacity, format: percent };
  const range = { id: 'rangeDb', type: 'range', label: 'Range', min: 10, max: 60, step: 1, value: s.rangeDb, format: (v) => `${v} dB` };
  const forms = {};
  const formOf = (id, fields, panel) => { forms[id] = kit.form(panel, { fields, onChange: (values, field) => (field in NEGATIVE ? session.set(NEGATIVE[field], -values[field]) : session.set(field, field === 'pointCount' ? Number(values[field]) : values[field])) }); };
  const NEGATIVE = { above: 'showDb', full: 'fullDb' }; // sliders run from weak to strong
  const skinTable = {};
  const DENSITY = [['8000', '8 k', 'Sparse: the coil stays easy to see'], ['30000', '30 k', 'Normal'], ['60000', '60 k', 'Dense']];
  const views = el('div', { id: 'emprView' });
  const tabs = kit.tabs(views, {
    label: 'View', active: s.view, onChange: (id) => { session.set('view', id); sync(); },
    tabs: [
      { id: 'points', title: 'Points', render: (panel) => formOf('points', [
        { id: 'scale', type: 'segmented', label: 'Scale', options: [['linear', 'Linear'], ['log', 'Log']], value: s.scale },
        { id: 'pointCount', type: 'segmented', label: 'Points', options: DENSITY, value: String(s.pointCount) },
        { id: 'above', type: 'range', label: 'Show above', min: -60, max: -3, step: 0.5, value: -s.showDb, format: (v) => level(-v) },
        { id: 'full', type: 'range', label: 'Full scale', min: -40, max: 0, step: 0.5, value: -s.fullDb, format: (v) => level(-v) },
        opacity], panel) },
      { id: 'shells', title: 'Shells', render: (panel) => formOf('shells', [range, opacity], panel) },
      { id: 'slice', title: 'Slice', render: (panel) => formOf('slice', [
        { id: 'sliceAxis', type: 'segmented', label: 'Plane', options: [['z', 'Level', 'Horizontal plane'], ['x', 'At x', 'Vertical plane at one x'], ['y', 'At y', 'Vertical plane at one y']], value: s.sliceAxis },
        { id: 'slicePosition', type: 'range', label: 'Position', min: 0, max: 1, step: 0.005, value: s.slicePosition, format: percent }, range, opacity], panel) },
      { id: 'skin', title: 'Skin', render: buildSkin },
    ],
  });
  const status = el('div', { class: 'empr-status', role: 'status', id: 'emprStatus' });
  const busy = el('div', { id: 'emprBusy' });
  // The same numbers as the row in the viewer's task area.
  const bar = (box, progress) => {
    if (progress?.active) {
      if (box.of !== progress) { box.of = progress; box.replaceChildren(); box.bar = kit.progress(box, { label: '', ...(progress.cancel ? { onCancel: progress.cancel } : {}) }); }
      box.bar.update({ label: progress.stage.label, value: progress.known ? progress.fraction : undefined });
    } else if (box.of) { box.of = null; box.replaceChildren(); }
  };
  const facts = el('div', { class: 'empr-facts', id: 'emprFacts' });
  const cutNote = note('', { id: 'emprCut' });
  const fit = el('div', { class: 'empr-row', id: 'emprFit' }, button('Fit field', { id: 'emprFitField', title: 'Show all of the field that is drawn', onClick: () => session.fitField() }), button('Fit coil', { id: 'emprZoom', title: 'The coil of the selected module, else the largest one', onClick: () => session.zoomToCoil() }));
  root.append(el('div', {}, views, busy, status, facts, cutNote, fit));

  function buildSkin(panel) {
    skinTable.box = el('div', { id: 'emprSkinTable' });
    skinTable.table = kit.table(skinTable.box, {
      label: 'Skin depth of the thick-metal lines', noun: 'line width', rowKey: 'key', search: false, exports: false, columnMenu: false, sort: null, rows: [],
      columns: [
        { key: 'layer', title: 'Layer', width: 42, grow: true, note: (r) => `${r.layer}: t ${formatLength(r.thicknessUm)} µm, δ ${formatLength(r.deltaUm)} µm; ${r.count} runs, ${r.lengthUm.toFixed(0)} µm in total` },
        { key: 'widthUm', title: 'w µm', width: 42, align: 'right', format: formatLength },
        { key: 'deltaUm', title: 'δ µm', width: 42, align: 'right', format: formatLength },
        { key: 'widthShare', title: '2δ/w', width: 52, align: 'right', help: 'share of the line width that carries current', render: (r) => el('span', { class: 'empr-share', style: `--share: rgb(${sampleRamp(SHARE_RAMP, r.widthShare).map((c) => Math.round(255 * c)).join(' ')})`, text: formatPercent(r.widthShare) }) },
        { key: 'heightShare', title: '2δ/t', width: 48, align: 'right', help: 'the same for the thickness', format: formatPercent },
        { key: 'racOverRdc', title: 'Rac/Rdc', width: 58, align: 'right', help: '1 / share of the section that carries current', note: (r) => `${formatPercent(r.areaShare)} of the section carries current`, format: (v) => v.toFixed(2) },
      ],
      onSelect: (row) => session.showGroup(row.key),
    });
    skinTable.note = note('', { id: 'emprSkinNote' });
    const labels = el('div', {});
    forms.skin = kit.form(labels, { fields: [{ id: 'skinLabels', type: 'checkbox', label: 'Labels on the lines', value: s.skinLabels }], onChange: (values) => session.set('skinLabels', values.skinLabels) });
    const actions = el('div', { class: 'empr-row empr-wrap' }, button('Edit technology…', { id: 'emprTechnology', title: 'Material, conductivity and thick or thin of every metal', onClick: () => api.tech.openPanel({ role: 'metal', layer: session.thick()[0]?.name }) }));
    panel.append(skinTable.box, skinTable.note, labels, actions);
  }

  function sync() {
    if (tabs.active !== s.view) tabs.select(s.view, { notify: false });
    forms.points?.set({ scale: s.scale, pointCount: String(s.pointCount), above: -s.showDb, full: -s.fullDb, opacity: s.opacity });
    forms.shells?.set({ rangeDb: s.rangeDb, opacity: s.opacity });
    forms.slice?.set({ sliceAxis: s.sliceAxis, slicePosition: s.slicePosition, rangeDb: s.rangeDb, opacity: s.opacity });
    forms.skin?.set({ skinLabels: s.skinLabels });
    facts.hidden = s.view === 'skin';
  }

  // ---- folded sections ------------------------------------------------------------------------------------------------
  const more = (title, id, open = false) => { const box = el('div', {}); const node = el('details', { class: 'empr-more', id, open }, el('summary', { text: title }), box); root.append(node); return { node, box }; };

  // Keep-out check: built when it is opened first.
  const ko = more('Keep-out check', 'emprKeepOut', session.keepOutOpen);
  let koForm = null; let koTable = null; let koNote = null; let koBusy = null; let koList = null;
  function buildKeepOut() {
    const k = s.keepOut;
    ko.box.append(note('Everything in the field region whose |B| reaches the threshold.'));
    koForm = kit.form(ko.box, {
      fields: [
        { id: 'value', type: 'number', label: '|B| at least', min: 0, value: k.value },
        { id: 'kind', type: 'select', label: 'Unit', options: [['dB', 'dB below peak'], ['uT', 'µT'], ['A/m', 'A/m']], value: k.kind },
        { id: 'groupBy', type: 'select', label: 'Group by', options: [['module', 'module'], ['device', 'device'], ['net', 'net']], value: k.groupBy },
        { id: 'layers', type: 'text', label: 'Layers', placeholder: 'all', value: k.layers },
        ...[['activeOnly', 'Active devices only'], ['ignoreCoilLeads', 'Ignore coil leads'], ['ignoreGuardRings', 'Ignore guard rings'], ['ignoreShields', 'Ignore shields'], ['shell', 'Show the boundary'], ['seeThrough', 'See through other metal']].map(([id, label]) => ({ id, type: 'checkbox', label, value: k[id] })),
      ],
      onChange: (values, id) => {
        if (id !== 'kind') { session.setKeepOut({ [id]: values[id] }); return; }
        const t = session.keepOut?.thresholdT || session.peakT / 63 || 1e-4;
        session.setKeepOut({ kind: values.kind, value: values.kind === 'dB' ? 36 : +(values.kind === 'uT' ? t * 1e6 : t / (4e-7 * Math.PI)).toPrecision(3) });
      },
    });
    koNote = note('', { id: 'emprKeepOutNote' });
    koBusy = el('div', { id: 'emprKeepOutBusy' });
    koList = el('div', { id: 'emprKeepOutList', class: 'empr-keepout' });
    ko.box.append(koNote, koBusy, koList);
    ko.box.append(el('div', { class: 'empr-row empr-wrap' }, button('Highlight all', { onClick: () => session.highlight() }), button('Clear', { onClick: () => session.clearHighlight() }), button('Fold', { id: 'emprKeepOutFold', title: 'Back to the first view of the list', onClick: () => session.openKeepOut() })),
      el('div', { class: 'empr-row' }, button('CSV', { onClick: () => download('em-keepout.csv', session.exportKeepOut('csv'), 'text/csv') }), button('JSON', { onClick: () => download('em-keepout.json', session.exportKeepOut('json'), 'application/json') })));
  }
  // Exists only while there is a result: an empty table would read as "nothing there".
  function buildKeepOutTable() {
    koTable = kit.table(koList, {
      label: 'Objects inside the field', noun: 'object', rowKey: 'key', search: { placeholder: 'Find' }, columnMenu: false, rows: [], exports: false,
      columns: [
        { key: 'label', title: 'Object', width: 120, grow: true, value: rowName, render: (r) => (r.closed ? el('span', {}, openButton(r), rowName(r)) : el('span', { class: 'empr-leaf', text: rowName(r) })),
          note: (r) => [r.scope, [r.kind, r.active ? 'active' : '', r.guardRing ? 'guard ring' : '', `${r.shapeCount} shapes`].filter(Boolean).join(', '), `layers ${r.layers.join(', ')}`, r.nets.length ? `nets ${r.nets.join(', ')}` : ''].filter(Boolean).join('\n') },
        { key: 'maxB', title: '|B|', width: 64, align: 'right', format: (v) => formatField(v, s.unit) },
        { key: 'minDistanceUm', title: 'µm away', width: 60, align: 'right', format: (v) => (v != null && Number.isFinite(v) ? v.toFixed(1) : '') },
      ],
      onSelect: (row) => session.highlight(row),
    });
  }
  function openButton(row) {
    return el('button', { type: 'button', class: 'empr-open', text: '▸', title: 'Show its parts', 'aria-label': `Show the parts of ${row.scope}`, onclick: (event) => { event.stopPropagation(); session.openKeepOut(row.path); } });
  }
  // Path below the top cell; the end is what tells rows apart, so a long one loses its beginning.
  function rowName(row) {
    const path = session.keepOut?.groupBy === 'net' ? row.name : row.scope.includes('/') ? row.scope.slice(row.scope.indexOf('/') + 1) : row.scope;
    const mark = row.ownOnly ? ' (itself)' : ''; const room = 23 - mark.length;
    return `${path.length > room ? `…${path.slice(1 - room)}` : path}${mark}`;
  }
  ko.node.addEventListener('toggle', () => { if (ko.node.open && !koForm) buildKeepOut(); session.setKeepOutOpen(ko.node.open); renderKeepOut(); });
  if (session.keepOutOpen) buildKeepOut();
  let koShown = null;
  function renderKeepOut(force = false) {
    if (!koForm) return;
    const checking = session.checkProgress?.active; const result = session.keepOut;
    bar(koBusy, session.checkProgress);
    koList.hidden = !result;
    if (!result) { koTable?.destroy(); koTable = null; }
    if (checking) { koNote.textContent = ''; return; }
    if (!result) { koShown = null; koNote.replaceChildren(session.keepOutCancelled ? button('Check again', { onClick: () => session.checkKeepOut() }) : session.keepOutOutdated ? el('span', {}, kit.badge('outdated', { kind: 'warn', title: 'The layout changed after this list was made' }), ' ', button('Update', { id: 'emprKeepOutUpdate', onClick: () => session.updateKeepOut() })) : 'Checking…'); return; }
    if (result === koShown && !force) return;
    koShown = result;
    const { value, kind, groupBy, layers, activeOnly, ignoreCoilLeads, ignoreGuardRings, ignoreShields, shell, seeThrough } = s.keepOut;
    koForm.set({ value, kind, groupBy, layers, activeOnly, ignoreCoilLeads, ignoreGuardRings, ignoreShields, shell, seeThrough });
    koNote.textContent = !result.checked ? 'Besides the windings there is nothing in the field region to check.' : `${result.hits.index.length ? `${result.hits.index.length.toLocaleString('en-US')} of` : 'None of'} ${result.checked.toLocaleString('en-US')} shapes in the field region see ${formatField(result.thresholdT, s.unit)} or more.`;
    if (!koTable) buildKeepOutTable();
    koTable.setRows(session.keepOutRows());
  }

  // Display and model
  const details = more('Display and model', 'emprDetails').box;
  const heavy = { pointCount: settled((v) => session.set('pointCount', v)), regionK: settled((v) => session.set('regionK', v)) };
  const display = kit.form(details, {
    fields: [
      { id: 'pointCount', type: 'range', label: 'Points', min: 5000, max: MAX_POINTS, step: 1000, value: s.pointCount, format: (v) => `${Math.round(v / 1000)} k` },
      { id: 'pointSize', type: 'range', label: 'Point size', min: 0.5, max: 2.5, step: 0.1, value: s.pointSize, format: (v) => `${v.toFixed(1)}×` },
      { id: 'regionK', type: 'range', label: 'Region', min: 0.5, max: 2, step: 0.1, value: s.regionK, format: (v) => `${v.toFixed(1)}× size` },
      { id: 'colormap', type: 'select', label: 'Colours', options: Object.keys(RAMPS).map((name) => [name, name]), value: s.colormap },
      { id: 'unit', type: 'segmented', label: 'Field in', options: [['T', '|B|, T'], ['A/m', '|H|, A/m']], value: s.unit },
      { id: 'resolution', type: 'select', label: 'Shells, slice', options: [[32, '32 nodes'], [48, '48 nodes'], [64, '64 nodes'], [96, '96 nodes']], value: s.resolution },
      { id: 'outline', type: 'checkbox', label: 'Outline of the windings over the field', value: s.outline },
      { id: 'edgeWeighting', type: 'checkbox', label: 'Crowd the current towards line edges by δ', value: s.edgeWeighting },
    ],
    onChange: (values, id) => { if (heavy[id]) heavy[id](values[id]); else session.set(id, id === 'resolution' ? Number(values[id]) : values[id]); if (id === 'unit') sync(); },
  });
  const detailBox = note('');
  details.append(detailBox, note('Estimate for quick iteration. Field: magnetostatic, from the DC current distribution of the windings; no eddy currents in substrate, shields or neighbouring metal. Skin: a shell of depth δ under each face; no proximity effect between turns, so tightly wound coils have a higher Rac. Use an EM solver for sign-off.'));
  function renderDetails() {
    display.set({ pointCount: s.pointCount, pointSize: s.pointSize, regionK: s.regionK, colormap: s.colormap, unit: s.unit, resolution: s.resolution, outline: s.outline, edgeWeighting: s.edgeWeighting });
    const lines = (session.coils || []).map((coil) => { const r = session.summary(coil); return r && `${coil.label}: ${r.unknowns} cells of ${r.cellUm.toFixed(2)} µm`; }).filter(Boolean).slice(0, 6);
    if (session.timings?.fieldMs) lines.push(`Field after ${session.timings.fieldMs.toFixed(0)} ms`);
    detailBox.replaceChildren(...lines.map((text) => el('div', { text })));
  }

  // ---- windings ---------------------------------------------------------------------------------------------------------------
  const subLines = new Map(); // coil key -> its line of numbers
  function coilFacts(coil) {
    const drive = session.drive.get(coil.key); const summary = session.summary(coil); const ratio = session.skinRatios?.get(coil.key);
    return [summary ? `${(summary.inductanceH * 1e9).toFixed(3)} nH` : '', summary ? `Rdc ${summary.resistanceOhm.toFixed(2)} Ω${summary.viaOhm > 0.05 * summary.resistanceOhm ? ` (vias ${summary.viaOhm.toFixed(2)})` : ''}` : '', summary && ratio?.rdcOhm > 0 ? `Rac/Rdc ${ratio.ratio.toFixed(2)} at ${formatFrequency(s.frequencyHz)}` : '', drive.enabled ? formatCurrent(drive.currentA) : 'off'].filter(Boolean).join(' · ');
  }
  // Where the vias' part of Rdc comes from.
  function viaHint(coil) {
    const summary = session.summary(coil); const cuts = summary ? session.cutsOf(coil) : [];
    if (!cuts.length) return '';
    return `Rdc includes the vias: ${summary.viaOhm.toFixed(2)} Ω. ${cuts.map((c) => `${c.name} ${+c.ohm.toPrecision(3)} Ω per cut${c.assumed ? ' (assumed)' : ''}`).join(', ')}. Technology window, vias.`;
  }
  function renderDevices() {
    const opened = new Set([...devices.querySelectorAll('details[open]')].map((node) => node.dataset.coil));
    devices.replaceChildren(); subLines.clear();
    const { coils } = session;
    if (!coils) { devices.append(note('Looking for inductors and transformers…', { style: 'padding: 8px' })); return; }
    if (!coils.length) {
      const noMetal = !session.layers().some(isMetalLayer);
      const holder = el('div', { id: 'emprEmpty' });
      kit.empty(holder, noMetal ? { title: 'No metal layers known', text: 'Say which layers are metals and vias, or import a layer profile.', actions: [{ label: 'Open Technology…', onClick: () => api.tech.openPanel() }] }
        : { title: 'No inductor or transformer found', text: 'Mark its module or net under Inspector, Passives, or select it and press Add selection.' });
      devices.append(holder);
      return;
    }
    if (session.unplaced.length) devices.append(el('div', { class: 'empr-unplaced', id: 'emprUnplaced' }, note(`These devices also use ${session.unplaced.slice(0, 6).join(', ')}${session.unplaced.length > 6 ? ` and ${session.unplaced.length - 6} more` : ''}, layers without a role. If the coil is on them, the windings here are only pieces of it.`, { class: 'empr-note empr-warn' }), button('Set layer roles…', { onClick: () => api.tech.openPanel({ layer: session.unplaced[0] }) })));
    for (const coil of coils) devices.append(renderCoil(coil, opened.has(coil.key)));
  }
  function renderCoil(coil, open) {
    const drive = session.drive.get(coil.key);
    const enable = el('input', { type: 'checkbox', 'aria-label': `Use ${coil.label}`, onclick: (event) => event.stopPropagation(), onchange: () => session.setDrive(coil, { enabled: enable.checked }) });
    enable.checked = !!drive.enabled;
    const sub = el('span', { class: 'sub', text: coilFacts(coil), title: viaHint(coil) });
    subLines.set(coil.key, sub);
    const node = el('details', { class: 'empr-coil', 'data-coil': coil.key, open },
      el('summary', { title: `${coil.path || coil.label}\n${coil.source}${coil.portsGuessed ? ', ports guessed' : ''}` }, enable, el('span', { class: 'name', text: coil.label.split('/').slice(-2).join('/') }), kit.badge(coil.kind === 'transformer' ? 'winding' : 'inductor', { kind: 'info' }), sub));
    const fill = () => {
      if (node.dataset.filled) return;
      node.dataset.filled = '1';
      const ports = session.portChoices(coil);
      const index = (port) => String(Math.max(0, ports.findIndex((p) => p === port || (p.name === port?.name && p.layer === port?.layer))));
      const options = ports.map((p, k) => [String(k), p.source === 'auto' ? `${p.name} (guessed)` : p.name]);
      const box = el('div', { class: 'empr-coil-body' });
      kit.form(box, {
        fields: [
          { id: 'portA', type: 'select', label: 'In', options, value: index(drive.portA) }, { id: 'portB', type: 'select', label: 'Out', options, value: index(drive.portB) },
          { id: 'currentA', type: 'number', label: 'Current', unit: 'mA', min: 0, value: +(drive.currentA * 1e3).toPrecision(4) }, { id: 'phaseDeg', type: 'number', label: 'Phase', unit: '°', value: +Number(drive.phaseDeg).toFixed(1) },
        ],
        onChange: (values, id) => session.setDrive(coil, { [id]: id === 'currentA' ? values.currentA / 1e3 : id === 'phaseDeg' ? values.phaseDeg : ports[Number(values[id])] }),
      });
      box.append(el('div', { class: 'empr-row' }, button('Zoom to coil', { onClick: () => session.zoomToCoil(coil) }), button('Remove', { title: 'Not a passive device (remembered for this layout)', onClick: () => session.passives.remove(coil) })),
        note(`${coil.outerUm.toFixed(0)} µm, ${coil.layers.join(' + ')}${coil.portsGuessed ? '; no pins, ports guessed at the two ends' : ''}`));
      node.append(box);
    };
    if (open) fill();
    node.addEventListener('toggle', () => { if (node.open) fill(); });
    return node;
  }

  function renderDrive() {
    const info = session.driveInfo;
    const simulated = info.source === 'simulation' && info.simulated?.length ? info.simulated : null;
    const one = simulated?.length === 1 ? simulated[0] : null;
    const text = simulated ? `Driven by simulated current: ${one ? [one.rmsA != null ? `${formatCurrent(one.rmsA)} rms` : '', `${formatCurrent(one.amps)} ${one.how}`].filter(Boolean).join(', ') : `${simulated.length} windings`}`
      : info.used ? `${info.source}${info.label ? ` · ${info.label}` : ''}` : 'default 1 A';
    const badge = simulated ? el('span', { class: 'empr-simulated', text, title: 'The field is shown for the amplitude: the peak when it is known, else rms × √2' }) : kit.badge(text, { kind: info.used ? 'info' : 'neutral' });
    badge.dataset.source = info.used ? info.source : 'default';
    driveLine.replaceChildren(...(simulated ? [] : [el('span', { class: 'empr-k', text: 'Drive' })]), badge, el('span', { class: 'empr-spring' }), addButton, ...info.notes.slice(0, 3).map((line) => note(line, { class: 'empr-note empr-warn', style: 'flex-basis: 100%' })));
  }

  // ---- read-outs ---------------------------------------------------------------------------------------------------------------
  function renderFacts() {
    facts.replaceChildren();
    fit.hidden = !session.blocks.length;
    cutNote.textContent = session.blocks.length && session.shellsCut ? 'The outer shell reaches the edge of the computed region and is cut there. Raise Region under Display and model, or lower Range.' : '';
    if (!session.peakT || !session.blocks.length) return;
    const add = (name, value, title) => facts.append(el('div', { title }, el('b', { text: value }), el('span', { text: name })));
    add(`Peak at ${session.driveText()}`, formatField(session.peakT, s.unit), '99th percentile near the conductor, or the middle of the coil when that is stronger');
    const coils = session.blocks.flatMap((b) => b.coils);
    for (const coil of coils.slice(0, 3)) {
      const value = session.centreField(coil);
      if (value != null) add(`Centre${coils.length > 1 ? ` of ${coil.label.split('/').pop()}` : ''}, ${formatPercent(value / session.peakT)} of peak`, formatField(value, s.unit), 'Middle of the opening, at the height of the main metal');
    }
  }

  function renderSkin() {
    const groups = session.skinTable || [];
    const lead = groups[0];
    skinLine.textContent = lead && s.view !== 'skin' ? `${lead.layer}: δ ${formatLength(lead.deltaUm)} µm, 2δ/w ${formatPercent(lead.widthShare)} at w ${formatLength(lead.widthUm)} µm` : '';
    if (s.view !== 'skin' || !skinTable.table) return;
    skinTable.box.hidden = !groups.length;
    skinTable.box.style.height = `${Math.min(260, 70 + 24 * groups.length)}px`;
    skinTable.table.setRows(groups);
    if (!groups.length) {
      const placeholders = session.layers().some((l) => isMetalLayer(l) && l.approximate);
      skinTable.note.textContent = !session.coils?.length || !session.coilRuns ? '' : session.thick().length ? 'No straight run on a thick metal in these windings.'
        : `No metal counts as thick here. ${placeholders ? 'The layer heights of this layout are placeholders: load it with its layer profile, or say which metals are thick' : 'Change that'} under Edit technology.`;
      return;
    }
    const lines = ['Dark core: no current. 2δ/w: share of the width that carries it.'];
    const more = ['A core exists only where both w and t exceed 2δ. In a wide line with t ≤ 2δ the skins of top and bottom meet: the whole section conducts and Rac/Rdc is 1, however small 2δ/w is.',
      'Rac/Rdc is 1 / the conducting share of the section. Shell approximation without proximity effect: a tightly wound coil has more.', 'Click a row to look at one of its lines.'];
    const placeholder = [...new Set(groups.filter((g) => g.approximate).map((g) => g.layer))];
    if (placeholder.length) { lines.push(`Placeholder thickness (${placeholder.join(', ')}).`); more.push('With a placeholder thickness only 2δ/w means something: load the layout with its layer profile.'); }
    const assumed = [...new Set(groups.filter((g) => g.assumed).map((g) => g.layer))];
    if (assumed.length) more.push(`Textbook conductivity for ${assumed.join(', ')}.`);
    const wasOpen = !!skinTable.note.querySelector('details')?.open;
    skinTable.note.replaceChildren(lines.join(' '), el('details', { class: 'empr-help', open: wasOpen }, el('summary', { text: '?', 'aria-label': 'More about this table' }), ...more.map((text) => el('p', { text }))));
  }

  const panel = {
    refresh() {
      syncFrequency(); sync(); renderDevices(); renderDrive(); renderFacts(); renderSkin(); renderKeepOut(); renderDetails();
      panel.refreshSelection();
    },
    refreshSkin() {
      syncFrequency(); renderSkin();
      for (const coil of session.coils || []) { const line = subLines.get(coil.key); if (line) { line.textContent = coilFacts(coil); line.title = viaHint(coil); } }
    },
    refreshReadout() { sync(); renderFacts(); },
    refreshKeepOut(force = false) { renderKeepOut(force); },
    refreshSelection() {
      const selection = api.selection.get?.() || {};
      addButton.disabled = !(selection.instancePaths?.length || selection.netKeys?.length || selection.tracedShapeIndices?.length);
    },
    refreshProgress() { bar(busy, session.progress); if (koForm) bar(koBusy, session.checkProgress); },
    setStatus(text) { status.replaceChildren(text, ...(session.stopped ? [' ', button('Compute again', { id: 'emprAgain', onClick: () => session.update() })] : [])); },
  };
  panel.refresh();
  return panel;
}
