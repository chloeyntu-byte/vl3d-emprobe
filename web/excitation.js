// The drive of each winding, from the shared excitation document (v1 or v2) or
// the default of 1 A in at one end and out at the other.
//
// A simulation says how much current flows, never where the winding begins and
// ends: that is always the pair of ports the engine found for it. So L and Rdc
// do not depend on where the current came from.

const finite = (value) => value != null && Number.isFinite(Number(value));

// Amplitude a transient simulation leaves at a terminal: the peak, else rms x sqrt 2 of a sine, else
// the phasor, else |average|. -> { amps, how } or null
export function simulatedAmplitude(terminal) {
  const size = (v) => Math.abs(Number(v));
  if (finite(terminal.currentPeakA)) return { amps: size(terminal.currentPeakA), how: 'peak' };
  if (finite(terminal.currentRmsA)) return { amps: Math.SQRT2 * size(terminal.currentRmsA), how: 'rms × √2' };
  if (finite(terminal.currentA)) return { amps: size(terminal.currentA), how: 'amplitude' };
  if (finite(terminal.currentAvgA)) return { amps: size(terminal.currentAvgA), how: 'average' };
  return null;
}

// located: [{ terminal, away:[um to port A, um to port B] }], the terminals on one winding's metal.
//   1. the two ends of a device the current flows through (role 'through'): the winding itself, taken
//      wherever they sit on it, because the same current flows in all of it;
//   2. else terminals at a port (within reachUm); other devices on the same net say nothing about the winding.
// -> { currentA, rmsA, phaseDeg, how, awayUm } (awayUm: how far 1. is from the ports, 0 when at them) or null.
export function driveFromSimulation(located, { reachUm }) {
  const usable = located.map((t) => ({ ...t, current: simulatedAmplitude(t.terminal), near: Math.min(...t.away) })).filter((t) => t.current);
  const through = new Map();
  for (const t of usable) if (t.terminal.role === 'through') { const key = t.terminal.instance || ''; through.set(key, [...(through.get(key) || []), t]); }
  const ends = [...through.values()].filter((list) => list.length >= 2).sort((a, b) => b[0].current.amps - a[0].current.amps)[0];
  if (ends?.length > 2) ends.sort((a, b) => b.current.amps - a.current.amps).splice(2); // a centre tap is not an end
  const used = ends || usable.filter((t) => t.near <= reachUm && t.terminal.role !== 'through');
  if (!used.length) return null;
  const main = used.reduce((best, t) => (t.current.amps > best.current.amps ? t : best));
  // Phase of the current going in at port A (it matters between the windings of a transformer).
  const atA = used.reduce((best, t) => (t.away[0] < best.away[0] ? t : best));
  let phase = Number(atA.terminal.phaseDeg) || 0;
  if (Number(atA.terminal.currentA) < 0) phase += 180;
  if (used.length === 1 && atA.away[1] < atA.away[0]) phase += 180;
  phase = ((phase + 180) % 360 + 360) % 360 - 180;
  return {
    currentA: main.current.amps, rmsA: finite(main.terminal.currentRmsA) ? Math.abs(Number(main.terminal.currentRmsA)) : undefined,
    phaseDeg: Math.abs(phase + 180) < 1e-9 ? 180 : phase, how: main.current.how, awayUm: ends ? Math.max(0, ...ends.map((t) => (t.near > reachUm ? t.near : 0))) : 0,
  };
}

// A drive somebody wrote down (source 'user' or 'file'): current, phase and ports.
// located: [{ terminal, port }] of one winding, `drive` its present drive, `choices` its ports.
// Returns the new drive fields, or null when nothing usable was given.
export function driveFromTerminals(located, drive, choices) {
  const used = located.filter((t) => finite(t.terminal.currentA) && Number(t.terminal.currentA) !== 0 && t.port).map((t) => ({ ...t, amps: Number(t.terminal.currentA) }));
  if (!used.length) return null;
  const strongest = (list) => list.reduce((best, t) => (!best || Math.abs(t.amps) > Math.abs(best.amps) ? t : best), null);
  const into = strongest(used.filter((t) => t.amps > 0));
  const out = strongest(used.filter((t) => t.amps < 0 && t.port !== into?.port));
  if (!into && !out) return null;
  const main = into || out;
  const portA = into?.port || [drive.portA, ...choices].find((p) => p && p !== out?.port) || null;
  const portB = out?.port || [drive.portB, ...choices].find((p) => p && p !== portA) || null;
  return { portA, portB, currentA: Math.abs(main.amps), phaseDeg: Number(main.terminal.phaseDeg) || 0 };
}
