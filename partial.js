// Experimental continuation for a previously decoded 36h11/0. It has no ID decoder.
// All offsets refer to the 8x8 black square. Each normal points from black to white.
import { bits } from './fixtures.js';
import { matrix } from './continuity.js';

const edges = [];
const black = (u, v) => bits[v]?.[u] === '1';
for (let v = 0; v < 8; v++)
  for (let u = 0; u < 8; u++) {
    if (!black(u, v)) continue;
    for (const [a, b] of [
      [-1, 0],
      [1, 0],
      [0, -1],
      [0, 1],
    ]) {
      if (black(u + a, v + b)) continue;
      const i = u - 3.5 + a / 2,
        j = v - 3.5 + b / 2;
      edges.push({ i, j, a, b, inner: Math.abs(i) < 4 && Math.abs(j) < 4 });
    }
  }

function template({ t, R }, K, size) {
  const scale = size / 8;
  const samples = [];
  for (const { i, j, a, b, inner } of edges) {
    const x = (R[0] * i + R[1] * j) * scale,
      y = (R[3] * i + R[4] * j) * scale,
      z = (R[6] * i + R[7] * j) * scale;
    const iz = 1 / (t[2] + z),
      u = (t[0] + x) * iz,
      v = (t[1] + y) * iz;
    const du = K.fx * iz * scale,
      dv = K.fy * iz * scale;
    const m = du * (R[0] - u * R[6]),
      n = du * (R[1] - u * R[7]);
    const r = dv * (R[3] - v * R[6]),
      s = dv * (R[4] - v * R[7]);
    // Projected gradients are perpendicular to the corresponding line, even in perspective.
    let nx = a * s - b * r,
      ny = b * m - a * n;
    const d = Math.hypot(nx, ny),
      pitch = (m * s - n * r) / d;
    if (!(pitch >= 3.5)) continue;
    nx /= d;
    ny /= d;
    const ax = nx * K.fx * iz,
      ay = ny * K.fy * iz,
      az = -(ax * u + ay * v);
    // d(normal displacement) / d(translation, camera-axis rotations around the tag centre)
    samples.push({
      u: K.fx * u + K.cx,
      v: K.fy * v + K.cy,
      nx,
      ny,
      pitch,
      inner,
      i,
      j,
      a,
      jac: [ax, ay, az, y * az - z * ay, z * ax - x * az, x * ay - y * ax],
    });
  }
  return samples;
}

function rotate(R, [dx, dy, dz]) {
  const angle = Math.hypot(dx, dy, dz),
    f = Math.sin(angle / 2) / (angle || 1);
  const a = matrix([dx * f, dy * f, dz * f, Math.cos(angle / 2)]);
  return R.map((_, k) => {
    const i = k - (k % 3),
      j = k % 3;
    return a[i] * R[j] + a[i + 1] * R[j + 3] + a[i + 2] * R[j + 6];
  });
}

// Regularized normal equations with a weaker prior for image-plane motion.
function correction(observations, z, K, size) {
  const A = Array.from({ length: 6 }, () => new Float64Array(7));
  const f = (K.fx + K.fy) / 2,
    step = z / f;
  const prior = [step * 18, step * 18, ((step * z) / size) * 3, 0.085, 0.085, 0.12];
  for (let i = 0; i < 6; i++) A[i][i] = 1 / (prior[i] * prior[i]);
  for (const { jac, offset, weight } of observations) {
    for (let i = 0; i < 6; i++) {
      const v = jac[i] * weight;
      for (let j = 0; j < 6; j++) A[i][j] += v * jac[j];
      A[i][6] += v * offset;
    }
  }
  for (let k = 0; k < 6; k++) {
    const inv = 1 / A[k][k];
    for (let j = k; j <= 6; j++) A[k][j] *= inv;
    for (let i = 0; i < 6; i++)
      if (i !== k) {
        const f = A[i][k];
        for (let j = k; j <= 6; j++) A[i][j] -= f * A[k][j];
      }
  }
  return A.map((row) => row[6]);
}

// The visible support is approximated by a convex polygon in marker coordinates.
// Uniform dark or white occluders beyond that boundary are not tag cells.
function envelope(points) {
  const turn = (a, b, c) => (b.i - a.i) * (c.j - a.j) - (b.j - a.j) * (c.i - a.i);
  const chain = (sorted) => {
    const line = [];
    for (const p of sorted) {
      while (line.length > 1 && turn(line.at(-2), line.at(-1), p) <= 0) line.pop();
      line.push(p);
    }
    line.pop();
    return line;
  };
  points.sort((a, b) => a.i - b.i || a.j - b.j);
  const polygon = chain(points).concat(chain(points.reverse()));
  return (i, j) =>
    polygon.length >= 3 &&
    polygon.every((a, k) => turn(a, polygon[(k + 1) % polygon.length], { i, j }) >= 0);
}

function match(gray, w, h, prev, K, size) {
  let { t, R } = prev;
  const side = (size * (K.fx + K.fy) * 0.5) / t[2];
  if (side < 52 || side > Math.min(w, h) * 1.24) return null;
  let points = template(prev, K, size);
  if (points.length < 40) return null;
  // Seed the translation by signed contrast across known transitions.
  // Samples outside the image contribute nothing, never a synthetic dark border.
  const grid = side / 24;
  let best = 0,
    ox = 0,
    oy = 0;
  for (let j = -9; j <= 9; j++)
    for (let i = -9; i <= 9; i++) {
      const du = i * grid,
        dv = j * grid;
      let score = 0;
      for (let k = 0; k < points.length; k++) {
        const p = points[k],
          l = p.pitch * 0.29;
        const x = p.u + du,
          y = p.v + dv;
        const ax = x - l * p.nx,
          ay = y - l * p.ny,
          bx = x + l * p.nx,
          by = y + l * p.ny;
        if (ax < 0 || ax >= w || ay < 0 || ay >= h || bx < 0 || bx >= w || by < 0 || by >= h) continue;
        const diff = gray[(by | 0) * w + (bx | 0)] - gray[(ay | 0) * w + (ax | 0)];
        score += Math.min(150, Math.max(-90, diff)) * (p.inner ? 1 : 0.7);
      }
      score -= 3 * (i * i + j * j);
      if (score > best) {
        best = score;
        ox = du;
        oy = dv;
      }
    }
  if (best < 950) return null;
  t = [t[0] + (ox * t[2]) / K.fx, t[1] + (oy * t[2]) / K.fy, t[2]];
  const pixel = (x, y) => {
    x -= 0.5;
    y -= 0.5;
    if (x < 0 || x >= w - 1 || y < 0 || y >= h - 1) return NaN;
    const k = (y | 0) * w + (x | 0),
      a = x - (x | 0),
      b = y - (y | 0);
    return (
      ((1 - a) * gray[k] + a * gray[k + 1]) * (1 - b) + ((1 - a) * gray[k + w] + a * gray[k + w + 1]) * b
    );
  };
  const dark = [],
    light = [],
    outline = [];
  let rms, support, inner, span;
  for (let step = 0; step < 5; step++) {
    points = template({ t, R }, K, size);
    const obs = [];
    let xx = 0,
      yy = 0,
      loX = 5,
      hiX = -5,
      loY = 5,
      hiY = -5,
      error = 0,
      opposite = 0;
    inner = 0;
    for (const p of points) {
      const { u, v, nx, ny, pitch } = p;
      const at = (d) => pixel(u + nx * d, v + ny * d);
      const reach = Math.min(0.39 * pitch, step === 0 ? 16 : step === 1 ? 8 : step === 2 ? 5 : 3);
      let peak = 0,
        pos = 0;
      const grad = (d) => at(d + 0.85) - at(d - 0.85);
      for (let k = -Math.ceil(reach); k <= Math.ceil(reach); k++) {
        const s = grad(k) * (1 - (0.24 * Math.abs(k)) / reach);
        if (s > peak) {
          peak = s;
          pos = k;
        }
      }
      const border = pitch * 0.31;
      const contrast = at(border) - at(-border);
      if (contrast < -50) opposite++;
      if (peak < 25 || !(contrast > 40)) continue;
      const a = grad(pos - 1),
        b = grad(pos),
        c = grad(pos + 1);
      const sub = (0.5 * (a - c)) / (a + c - 2 * b);
      const d = pos + (Number.isFinite(sub) ? Math.max(-0.5, Math.min(0.5, sub)) : 0);
      if (Math.abs(d) > reach + 0.5) continue;
      if (step === 4 && Math.abs(d) > Math.max(1.25, Math.min(2.2, pitch * 0.105))) continue;
      if (step === 4) {
        outline.push(p);
        dark.push(at(-border));
        light.push(at(border));
      }
      const weight = Math.min(1, peak / 115) / (1 + (d / (step < 2 ? 3 : 1.35)) ** 2);
      obs.push({ jac: p.jac, offset: d, weight });
      error += d * d;
      if (p.a) xx++;
      else yy++;
      if (p.inner) inner++;
      loX = Math.min(loX, p.i);
      hiX = Math.max(hiX, p.i);
      loY = Math.min(loY, p.j);
      hiY = Math.max(hiY, p.j);
    }
    support = obs.length;
    rms = Math.sqrt(error / support);
    span = [hiX - loX, hiY - loY];
    if (support < 14 || xx < 5 || yy < 5 || inner < 6) return null;
    if (step === 4) {
      if (
        support < 24 ||
        support - inner < 10 ||
        inner < 9 ||
        xx < 7 ||
        yy < 7 ||
        Math.min(...span) < 2.5 ||
        Math.max(...span) < 5 ||
        opposite > support * 0.16 ||
        !(rms < 1.1)
      )
        return null;
      break;
    }
    const d = correction(obs, t[2], K, size);
    if (!(Math.hypot(...d.slice(3)) < 0.23)) return null;
    R = rotate(R, d.slice(3));
    t = t.map((v, i) => v + d[i]);
    if (!(Math.abs(t[2] / prev.t[2] - 1) < 0.15)) return null;
  }
  const dot = R.reduce((s, v, i) => s + prev.R[i] * v, 0);
  if (dot < 1 + 2 * Math.cos(0.26) || Math.hypot(...t.map((v, i) => v - prev.t[i])) > size * 0.65)
    return null;
  // Shared outer borders are not evidence of a matching payload. Use both
  // ends of supported transitions as local black/white references and reject
  // cells that clearly contradict ID 0. Mid-tones are uninformative.
  const median = (a) => a.sort((x, y) => x - y)[a.length >> 1];
  const low = median(dark),
    high = median(light),
    gap = high - low;
  if (!(gap >= 55)) return null;
  const visible = envelope(outline);
  const read = (x, y) => {
    const i = ((x - 3.5) * size) / 8,
      j = ((y - 3.5) * size) / 8;
    const z = t[2] + R[6] * i + R[7] * j;
    const u = K.cx + (K.fx * (t[0] + R[0] * i + R[1] * j)) / z;
    const v = K.cy + (K.fy * (t[1] + R[3] * i + R[4] * j)) / z;
    return (pixel(u, v) - low) / gap;
  };
  // An opaque object may be as dark or as light as the ink. If its intensity
  // extends uninterrupted across both the black frame and the white quiet zone,
  // the cell is occluded. Never count that cell as evidence for the ID.
  function occluded(x, y, level) {
    for (const [a, b] of [
      [-1, 0],
      [1, 0],
      [0, -1],
      [0, 1],
    ]) {
      let u = x,
        v = y;
      while (u > -1 && u < 8 && v > -1 && v < 8) {
        u += a * 0.5;
        v += b * 0.5;
        if (!(Math.abs(read(u, v) - level) < 0.14)) break;
        if (u <= -1 || u >= 8 || v <= -1 || v >= 8) return true;
      }
    }
    return false;
  }
  let consistent = 0,
    conflicts = 0;
  for (let y = 1; y < 7; y++)
    for (let x = 1; x < 7; x++) {
      if (!visible(x - 3.5, y - 3.5)) continue;
      const value = read(x, y);
      if (!(value < 0.24 || value > 0.76) || occluded(x, y, value)) continue;
      const measuredBlack = value < 0.24;
      if (black(x, y) === measuredBlack) consistent++;
      else conflicts++;
    }
  if (consistent < 12 || conflicts !== 0) return null;
  return { pose: { t, R }, support, inner, rms, span, consistent, conflicts };
}

export const partialLimitMs = 1200;
export function createPartial(size) {
  let lock;
  function reset() {
    lock = null;
  }
  function observe(hit, now) {
    lock =
      hit?.id === 0 && hit.hamming === 0 && hit.side >= 52 && Number.isFinite(now)
        ? { pose: hit.pose, at: now, verified: now }
        : null;
  }
  function ready(now) {
    return !!lock && now > lock.at && now - lock.at <= 125 && now - lock.verified <= partialLimitMs;
  }
  function follow(gray, width, height, now, K) {
    if (!ready(now)) {
      reset();
      return null;
    }
    const prev = lock;
    reset();
    const result = match(gray, width, height, prev.pose, K, size);
    if (!result) return null;
    lock = { pose: result.pose, at: now, verified: prev.verified };
    return { ...result, ageSinceIdMs: now - prev.verified };
  }
  return { observe, follow, reset, ready };
}
