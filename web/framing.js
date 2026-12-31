// Where the camera has to stand to see a box completely, looking the way it looks now.
// box: { min, max } in world units; view: { position, target, fovDeg, aspect } -> { position, target }
export function frameBox({ min, max }, { position, target, fovDeg, aspect }, margin = 1.08) {
  const centre = min.map((v, a) => 0.5 * (v + max[a]));
  const dot = (p, q) => p[0] * q[0] + p[1] * q[1] + p[2] * q[2];
  const unit = (v) => { const n = Math.hypot(...v) || 1; return v.map((c) => c / n); };
  const cross = (p, q) => [p[1] * q[2] - p[2] * q[1], p[2] * q[0] - p[0] * q[2], p[0] * q[1] - p[1] * q[0]];
  const back = unit(position.map((v, a) => v - target[a])); // towards the camera
  const right = unit(cross(Math.abs(back[1]) > 0.999 ? [0, 0, -1] : [0, 1, 0], back)); const up = cross(back, right);
  const ty = Math.tan((fovDeg * Math.PI) / 360); const tx = ty * aspect;
  let distance = 0;
  for (let c = 0; c < 8; c += 1) {
    const p = [0, 1, 2].map((a) => ((c >> a) & 1 ? max[a] : min[a]) - centre[a]);
    distance = Math.max(distance, dot(p, back) + (margin * Math.abs(dot(p, right))) / tx, dot(p, back) + (margin * Math.abs(dot(p, up))) / ty);
  }
  return { target: centre, position: centre.map((v, a) => v + distance * back[a]) };
}
