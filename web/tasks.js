// One wait: the row in the viewer's task area and the bar in the panel show the same object.
// Every stage has an amount of work ("units": unknowns, point-source pairs, shapes) and a share that is
// done, reported by whoever does the work. What a unit cost the last time (kept between visits) gives the
// weight of the stages and the time left. Work nobody has timed on this computer yet gives no time left.
const FIRST_COST = { find: 0.004, solve: 0.008, field: 4e-6, draw: 0.004, shells: 5e-4, read: 0.003, check: 0.004 }; // ms per unit
const FIXED = { find: 200, solve: 40, field: 20, draw: 20, shells: 120, read: 20, check: 40 }; // ms however small the layout

export class Costs {
  constructor(store) { this.store = store; this.known = store?.get('costs') || {}; }

  ms(stage, units) { return (FIXED[stage] ?? 0) + units * (this.known[stage] ?? FIRST_COST[stage] ?? 1); }

  has(stage) { return this.known[stage] > 0; }

  learn(stage, units, ms) {
    const rest = ms - (FIXED[stage] ?? 0);
    if (!(units * (FIRST_COST[stage] ?? 1) > (FIXED[stage] ?? 0)) || !(rest > 0)) return; // too little work to tell a speed
    const cost = rest / units; const before = this.known[stage];
    if (before && cost < 0.2 * before) return; // it was there already
    this.known[stage] = before ? 0.5 * (before + cost) : cost;
    this.store?.set('costs', this.known);
  }
}

export class Progress {
  // stages: [{ id, label, units, uneven? }] in order, uneven: its share does not grow with time (what
  // is known already is reused), so it tells no time left; `cancel` is what the Cancel buttons call.
  constructor({ tasks, costs, id, title, stages, cancel, onChange = () => {}, now = () => performance.now() }) {
    this.costs = costs; this.onChange = onChange; this.now = now; this.cancel = cancel;
    this.active = true; this.fraction = 0; this.share = 0; this.pace = 1;
    this.started = this.since = now();
    this.plan(stages);
    this.stage = this.stages[0];
    this.row = tasks.start({ id, title, stages: this.weights(), cancel });
  }

  plan(stages) { this.stages = stages.map((s) => ({ ...s, ms: this.costs.ms(s.id, s.units) })); }

  weights() { return this.stages.map(({ id, label, ms }) => ({ id, label, weight: ms })); }

  // The amounts of the later stages are known only now. The bar goes on from where it is.
  replan(stages) {
    if (!this.active) return;
    const done = this.stages.slice(0, this.stages.indexOf(this.stage) + 1);
    this.plan(stages);
    const share = Math.min(0.8, this.fraction);
    const scale = ((share / (1 - share)) * this.stages.reduce((sum, s) => sum + s.ms, 0)) / done.reduce((sum, s) => sum + s.ms, 0);
    for (const stage of done) stage.ms *= scale;
    this.stages = [...done, ...this.stages];
    this.row.update({ stages: this.weights(), stage: this.stage.id, fraction: this.share });
  }

  // The amount of a stage that has not begun is known better now.
  resize(id, units) {
    const stage = this.stages.find((s) => s.id === id);
    if (!this.active || !stage) return;
    Object.assign(stage, { units, ms: this.costs.ms(id, units) });
    this.row.update({ stages: this.weights() });
  }

  // Enters a stage or moves it on; `share` 0..1 of that stage.
  at(id, share = 0) {
    if (!this.active) return;
    if (this.stage.id !== id) {
      const next = this.stages.find((s) => s.id === id);
      if (!next) return;
      this.close();
      this.stage = next; this.since = this.now(); this.share = 0; this.mark = null;
    }
    this.share = Math.min(1, Math.max(this.share, share));
    if (this.share > 0) this.mark ||= { at: this.now(), share: this.share };
    const at = this.stages.indexOf(this.stage);
    const all = this.stages.reduce((sum, s) => sum + s.ms, 0);
    const before = this.stages.slice(0, at).reduce((sum, s) => sum + s.ms, 0);
    this.fraction = Math.min(1, (before + this.share * this.stage.ms) / all);
    this.etaS = this.left(at);
    this.known = this.share > 0 || !this.stage.uneven; // else only the stage and the time so far
    this.row.update({ stage: id, ...(this.known ? { fraction: this.share } : {}), etaS: this.etaS });
    this.onChange();
  }

  // Seconds left: this stage from its own speed once a fifth of it is done, the later ones from what they cost
  // before, corrected by how this one compares with its own cost (another job on the computer slows both).
  // Null while that would be a guess, and for the last moment.
  left(at) {
    const { stage, share, mark } = this;
    const ran = mark ? this.now() - mark.at : 0; const did = mark ? share - mark.share : 0; // since the first report: before it the work was only handed over
    const later = this.stages.slice(at + 1); let rest = later.reduce((sum, s) => sum + s.ms, 0);
    const measured = did >= 0.2 && ran > 150;
    if (stage.uneven || later.some((s) => !this.costs.has(s.id))) return null;
    if (!measured && !(this.costs.has(stage.id) && stage.ms < 0.3 * rest)) return null;
    if (measured && this.costs.has(stage.id)) this.pace = Math.min(3, Math.max(1 / 3, ran / (did * stage.ms)));
    rest *= this.pace;
    const left = ((measured ? (ran * (1 - share)) / did : this.pace * stage.ms * (1 - share)) + rest) / 1000;
    return left < 1.5 ? null : left;
  }

  close() { this.costs.learn(this.stage.id, this.stage.units, this.now() - this.since); }

  // Before work that blocks the page: the row is on screen first, unless the whole wait is a short one.
  async paint() { if (this.now() - this.started > 400 || this.stage.ms > 200) await this.row.paint(); }

  end(how, text) {
    if (!this.active) return;
    this.active = false;
    const { row } = this;
    if (how === 'done') { this.close(); row.done(text); } else if (how === 'fail') row.fail(text); else row.cancelled(text);
    this.onChange();
  }

  done(text) { this.end('done', text); }

  fail(message) { this.end('fail', message); }

  cancelled() { this.end('cancelled'); }
}
