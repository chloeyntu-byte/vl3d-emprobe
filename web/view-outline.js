// The edges of the windings' thick lines, drawn over the field: where points or shells overlap, the inner
// edge of a coil would otherwise be lost. One draw call.
import { runSolids } from './core/skin3d.js';
import { SkinView } from './view-skin.js';

export class OutlineView {
  constructor(api, group) { this.api = api; this.group = group; this.helper = new SkinView(api, group); this.object = null; }

  // items: [{ run, layer }], layer as in thickRows
  setRuns(items) {
    this.clear();
    if (!items.length) return;
    const { THREE } = this.api; const line = { position: [], color: [] };
    for (const { run, layer } of items) this.helper.edges(line, runSolids(run, layer).outer, [1, 1, 1], [false, false]);
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(line.position, 3));
    this.object = new THREE.LineSegments(geometry, new THREE.LineBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.85, depthTest: false, depthWrite: false }));
    this.object.name = 'emprobe-outline'; this.object.renderOrder = 60; this.object.frustumCulled = false;
    this.group.add(this.object);
  }

  clear() { if (!this.object) return; this.group.remove(this.object); this.object.geometry.dispose(); this.object.material.dispose(); this.object = null; }

  dispose() { this.clear(); }
}
