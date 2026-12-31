// Reading |B| with the mouse: a tooltip while hovering over a point, the slice or
// a conductor (no re-render of the scene), and a pinned label on click.
import { formatField, formatLength, formatPercent } from './format.js';

export class Pointer {
  constructor(session) {
    this.session = session;
    this.api = session.api;
    this.canvas = document.querySelector('#scene');
    this.geometry = null; // last thing the host saw under the pointer
    this.offs = [];
    if (!this.canvas) return;
    this.tip = document.createElement('div');
    this.tip.className = 'empr-tip';
    this.tip.hidden = true;
    (this.canvas.parentElement || document.body).append(this.tip);
    const listen = (type, handler) => { this.canvas.addEventListener(type, handler, { passive: true }); this.offs.push(() => this.canvas.removeEventListener(type, handler)); };
    listen('pointermove', (event) => this.move(event));
    listen('pointerleave', () => { this.last = null; this.hide(); });
    listen('pointerdown', () => this.hide());
    try { this.offs.push(this.api.on('hover', (event) => { this.geometry = event; if (this.last) this.schedule(); })); } catch { /* no hover event */ }
  }

  move(event) {
    if (event.buttons) { this.last = null; this.hide(); return; }
    this.last = { x: event.clientX, y: event.clientY };
    this.schedule();
  }

  schedule() {
    if (this.frame) return;
    this.frame = requestAnimationFrame(() => { this.frame = 0; if (this.last) this.show(this.last); });
  }

  hide() { if (this.tip) this.tip.hidden = true; }

  // What the pointer reads: { at: layout point, valueT } | { skin } | null.
  read(x, y, hit) {
    const { session, api } = this;
    const { view } = session.settings;
    if (view === 'skin') return hit?.point ? { skin: session.skinAt(hit.point, hit.layer) } : null;
    if (!session.peakT || !session.blocks.length) return null;
    const camera = api.camera.object();
    let limit = Infinity;
    if (hit?.point) {
      const eye = camera.getWorldPosition(new api.THREE.Vector3());
      limit = api.stack.toWorld(hit.point.x, hit.point.y, hit.point.zUm).distanceTo(eye) * 1.001;
    }
    if (view === 'points' && session.points) {
      const found = session.points.nearest(x, y, this.canvas.getBoundingClientRect(), camera, { limit });
      if (found) {
        const { world, values } = session.points; const q = found.index;
        const at = session.layoutPoint([world[3 * q], world[3 * q + 1], world[3 * q + 2]]);
        if (at) return { at, valueT: values[q], world: [world[3 * q], world[3 * q + 1], world[3 * q + 2]] };
      }
    } else if (view === 'slice') {
      const ray = api.camera.ray(x, y);
      const hits = (session.volumes || []).map((v) => v.raySlice(ray)).filter((h) => h && h.distance < limit).sort((a, b) => a.distance - b.distance);
      if (hits.length) {
        const at = session.layoutPoint(hits[0].point.toArray());
        if (at) return { at, valueT: session.fieldAtPoint(at.x, at.y, at.zUm), world: hits[0].point.toArray() };
      }
    }
    if (!hit?.point) return null;
    // the host reports heights as drawn; the field lives at physical ones
    const at = { x: hit.point.x, y: hit.point.y, zUm: session.zMap.toPhysical(hit.point.zUm) };
    const valueT = session.fieldAtPoint(at.x, at.y, at.zUm);
    return valueT == null ? null : { at, valueT, labelAt: hit.point };
  }

  show({ x, y }) {
    const { session } = this;
    const fresh = this.geometry && Math.hypot(this.geometry.clientX - x, this.geometry.clientY - y) < 12 ? this.geometry : null;
    const read = this.read(x, y, fresh);
    if (!read || (!read.skin && read.valueT == null)) { this.hide(); return; }
    const { unit } = session.settings;
    const lines = read.skin
      ? [`2δ/w ${formatPercent(read.skin.widthShare)}`, `${read.skin.layer.name} · w ${formatLength(read.skin.run.widthUm)} µm · δ ${formatLength(read.skin.layer.deltaUm)} µm`, `section carrying current ${formatPercent(read.skin.areaShare)} · Rac/Rdc ${read.skin.racOverRdc.toFixed(2)}`]
      : [formatField(read.valueT, unit), `${formatPercent(read.valueT / session.peakT)} of peak · z ${read.at.zUm.toFixed(1)} µm`];
    this.tip.replaceChildren(...lines.map((text, k) => Object.assign(document.createElement(k ? 'span' : 'b'), { textContent: text })));
    const box = this.canvas.getBoundingClientRect(); const host = this.tip.offsetParent?.getBoundingClientRect() || box;
    this.tip.hidden = false;
    this.tip.style.left = `${Math.max(4, x - host.left - this.tip.offsetWidth - 12)}px`;
    this.tip.style.top = `${Math.max(4, y - host.top - this.tip.offsetHeight - 10)}px`;
  }

  // Click: pin the value as a label.
  pick(event) {
    if (!event || !Number.isFinite(event.clientX) || this.session.settings.view === 'skin') return;
    const read = this.read(event.clientX, event.clientY, event.point ? event : null);
    if (!read || read.valueT == null) return;
    this.hide();
    // Labels go through the host's height map, which stretches heights outside the stack.
    const labelAt = read.world ? this.api.stack.fromWorld(read.world) : read.labelAt;
    this.session.setProbe(read.at, read.valueT, labelAt);
  }

  dispose() {
    this.offs.forEach((off) => off());
    this.offs = [];
    if (this.frame) cancelAnimationFrame(this.frame);
    this.tip?.remove();
  }
}
