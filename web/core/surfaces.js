// Surfaces of equal value through a field volume, in world coordinates with
// smooth normals. Pure computation; runs in the worker.
//   values: normalised field 0..1 on nx x ny x nz nodes (x fastest); the volume is an affine image of the
//   world box origin + t * span with world x <- node x, world y (up) <- node z, world z <- node y.
import { extractIsosurface } from './isosurface.js';

// -> one { positions, normals } (Float32 xyz per vertex) or null per level
export function surfacesOf({ values, dims: [nx, ny, nz], origin, span, levels }, onProgress = () => {}) {
  // One [1 2 1]/4 pass per axis: removes single-node spikes next to the conductors.
  const smoothed = smooth3(values, nx, ny, nz);
  const sx = span[0] / (nx - 1); const sy = span[1] / (nz - 1); const sz = span[2] / (ny - 1);
  return levels.map((level, k) => {
    onProgress((k + 0.3) / (levels.length + 0.3)); // smoothing takes about a third of one level
    if (!(level > 0 && level < 1)) return null;
    const surface = extractIsosurface(smoothed, nx, ny, nz, level);
    if (!surface.triangles) return null;
    const positions = new Float32Array(surface.positions.length); const normals = new Float32Array(positions.length);
    for (let q = 0; q < positions.length; q += 3) {
      positions[q] = origin[0] + surface.positions[q] * sx; positions[q + 1] = origin[1] + surface.positions[q + 2] * sy; positions[q + 2] = origin[2] + surface.positions[q + 1] * sz;
      // gradient per node -> per world unit; the field falls outwards
      const gx = surface.gradients[q] / sx; const gy = surface.gradients[q + 2] / sy; const gz = surface.gradients[q + 1] / sz;
      const length = Math.hypot(gx, gy, gz) || 1;
      normals[q] = -gx / length; normals[q + 1] = -gy / length; normals[q + 2] = -gz / length;
    }
    return { positions, normals };
  });
}

function smooth3(values, nx, ny, nz) {
  let src = Float32Array.from(values);
  let dst = new Float32Array(values.length);
  const strides = [1, nx, nx * ny];
  const counts = [nx, ny, nz];
  for (let axis = 0; axis < 3; axis += 1) {
    const stride = strides[axis]; const n = counts[axis];
    for (let index = 0; index < src.length; index += 1) {
      const c = Math.floor(index / stride) % n;
      const a = c > 0 ? src[index - stride] : src[index];
      const b = c < n - 1 ? src[index + stride] : src[index];
      dst[index] = 0.25 * a + 0.5 * src[index] + 0.25 * b;
    }
    [src, dst] = [dst, src];
  }
  return src;
}
