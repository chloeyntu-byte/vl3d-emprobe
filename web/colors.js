// Colour ramps, given to the host's legend as stop lists so both always agree.
export const RAMPS = Object.freeze({
  turbo: ['#4662d7', '#36aaf9', '#1ae4b6', '#72fe5e', '#c8ef34', '#faba39', '#f66b19', '#ca2a04'],
  inferno: ['#3b0f6f', '#781c6d', '#a52c60', '#cf4446', '#ed6925', '#fb9b06', '#f7d13d', '#fcffa4'],
  viridis: ['#46327e', '#365c8d', '#277f8e', '#1fa187', '#4ac16d', '#a0da39', '#fde725'],
});
// Share of the conductor width that carries current: little (crowded) -> all of it.
export const SHARE_RAMP = ['#ff5a36', '#ff9a3c', '#ffd166', '#8fd694', '#3fc1c9'];

const channel = (hex, k) => parseInt(hex.slice(1 + 2 * k, 3 + 2 * k), 16) / 255;

// [r, g, b] (display values 0..1) of a ramp at t in 0..1.
export function sampleRamp(stops, t) {
  const x = Math.min(1, Math.max(0, t)) * (stops.length - 1);
  const i = Math.min(stops.length - 2, Math.floor(x));
  return [0, 1, 2].map((k) => channel(stops[i], k) + (channel(stops[i + 1], k) - channel(stops[i], k)) * (x - i));
}

export function rampTexture(THREE, name) {
  const data = new Uint8Array(256 * 4);
  for (let i = 0; i < 256; i += 1) {
    const c = sampleRamp(RAMPS[name] || RAMPS.turbo, i / 255);
    for (let k = 0; k < 3; k += 1) data[4 * i + k] = Math.round(255 * c[k]);
    data[4 * i + 3] = 255;
  }
  const texture = new THREE.DataTexture(data, 256, 1, THREE.RGBAFormat, THREE.UnsignedByteType);
  texture.minFilter = THREE.LinearFilter; texture.magFilter = THREE.LinearFilter;
  texture.needsUpdate = true;
  return texture;
}
