// Numbers and units for the panel, labels and legends.
import { MU0 } from './core/em-core.js';

const digits = (value, n = 3) => String(+Number(value).toPrecision(n));

export function formatField(tesla, unit = 'T') {
  if (!Number.isFinite(tesla)) return '–';
  if (unit === 'A/m') {
    const h = tesla / MU0;
    return h >= 1e6 ? `${digits(h / 1e6)} MA/m` : h >= 1e3 ? `${digits(h / 1e3)} kA/m` : `${digits(h)} A/m`;
  }
  const a = Math.abs(tesla);
  if (a >= 1) return `${digits(tesla)} T`;
  if (a >= 1e-3) return `${digits(tesla * 1e3)} mT`;
  if (a >= 1e-6) return `${digits(tesla * 1e6)} µT`;
  return `${digits(tesla * 1e9)} nT`;
}

// Factor and unit in which a legend up to `maxT` reads naturally.
export function displayScale(maxT, unit = 'T') {
  if (unit === 'A/m') return maxT / MU0 >= 1e5 ? { factor: 1 / MU0 / 1e3, unit: 'kA/m' } : { factor: 1 / MU0, unit: 'A/m' };
  if (maxT >= 1e-3) return { factor: 1e3, unit: 'mT' };
  if (maxT >= 1e-6) return { factor: 1e6, unit: 'µT' };
  return { factor: 1e9, unit: 'nT' };
}

export function formatFrequency(hz) {
  if (hz >= 1e9) return `${digits(hz / 1e9, 4)} GHz`;
  if (hz >= 1e6) return `${digits(hz / 1e6, 4)} MHz`;
  return hz >= 1e3 ? `${digits(hz / 1e3, 4)} kHz` : `${digits(hz, 4)} Hz`;
}

export function formatCurrent(amps) {
  if (!Number.isFinite(amps)) return '–';
  if (amps >= 1 || amps === 0) return `${digits(amps)} A`;
  return amps >= 1e-3 ? `${digits(amps * 1e3)} mA` : `${digits(amps * 1e6)} µA`;
}

export function formatLength(um) {
  if (!Number.isFinite(um)) return '∞';
  return um >= 10 ? um.toFixed(1) : um.toFixed(2);
}

export const formatPercent = (share) => `${(100 * share).toFixed(share < 0.1 ? 1 : 0)}%`;
