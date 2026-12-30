// Dark stimulus on a light field. Only coordinates leave the browser.
// Decimate the measurement, never the displayed video.
export function pixels(frame, bytes, plane) {
  const { width: w, height: h } = frame.visibleRect;
  const { offset, stride } = plane;
  const yuv = ['NV12', 'I420', 'I420A', 'I422', 'I444'].includes(frame.format);
  if (!yuv && !['BGRA', 'BGRX', 'RGBA', 'RGBX'].includes(frame.format))
    throw Error('Формат ' + frame.format);
  const at = yuv
    ? (x, y) => bytes[offset + stride * y + x]
    : (x, y) => bytes[offset + stride * y + 4 * x + 1];
  return { w, h, at };
}

export function sampleGrid({ w, h, at }, step = 4) {
  const grid = new Uint8Array(Math.ceil(w / step) * Math.ceil(h / step));
  let i = 0;
  for (let y = 0; y < h; y += step) for (let x = 0; x < w; x += step) grid[i++] = at(x, y);
  return { w: Math.ceil(w / step), grid, step };
}
// Two passes suppress changes outside the test window during calibration.
export function locate(blank, target) {
  const { grid, w, step } = blank;
  function moment(center) {
    let x = 0,
      y = 0,
      m = 0,
      n = 0;
    for (let i = 0; i < grid.length; i++) {
      const d = grid[i] - target.grid[i];
      if (d < 70) continue;
      const a = (i % w) * step,
        b = Math.floor(i / w) * step;
      if (center && Math.hypot(a - center.x, b - center.y) > Math.max(40, center.radius * 1.6)) continue;
      m += d;
      x += a * d;
      y += b * d;
      n++;
    }
    if (n < 15) return null;
    return { x: x / m, y: y / m, radius: step * Math.sqrt(n / Math.PI) };
  }
  const first = moment();
  return first && moment(first);
}
export function darkCenter({ w, h, at }, rect) {
  const { x, y, rx, ry, limit } = rect;
  const l = Math.max(0, Math.floor(x - rx)),
    r = Math.min(w, Math.ceil(x + rx)),
    t = Math.max(0, Math.floor(y - ry)),
    b = Math.min(h, Math.ceil(y + ry));
  let mass = 0,
    sx = 0,
    sy = 0;
  for (let j = t; j < b; j += 2) {
    for (let i = l; i < r; i += 2) {
      const weight = Math.max(0, limit - at(i, j));
      mass += weight;
      sx += weight * i;
      sy += weight * j;
    }
  }
  const round = (v) => Math.round(v * 100) / 100;
  return {
    x: mass ? round(sx / mass) : null,
    y: mass ? round(sy / mass) : null,
    mass: round(mass / ((r - l) * (b - t))),
  };
}
