// Offline diagnostic only. Run with node scripts/estimate-focal.js path/to/camera.json
// Only the ordered corners are measurements. Neither logged poses nor tag size enter the fit.
import { readFileSync } from 'node:fs';

const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const add = (a, b, k = 1) => a.map((v, i) => v + k * b[i]);
const norm = (a) => Math.sqrt(dot(a, a));
const unit = (a) => a.map((v) => v / norm(a));
const cross = ([x, y, z], [a, b, c]) => [y * c - z * b, z * a - x * c, x * b - y * a];
const square = [
  [-0.5, 0.5],
  [0.5, 0.5],
  [0.5, -0.5],
  [-0.5, -0.5],
];

// Unit square to centered pixels. Solve the two perspective coefficients at the fourth corner.
function homography(points) {
  const [bl, br, tr, tl] = points;
  const [x, y] = add(tr, br, -1),
    [u, v] = add(bl, br, -1);
  const [dx, dy] = add(add(tl, tr, -1), add(br, bl, -1));
  const det = x * v - y * u;
  if (Math.abs(det) < 1e-8) throw new Error('Degenerate tag');
  const column = ([px, py], z) => [(1 + z) * px - tl[0], (1 + z) * py - tl[1], z];
  const a = column(tr, (dx * v - dy * u) / det);
  const b = column(bl, (x * dy - y * dx) / det);
  const t = add([...tl, 1], add(a, b), 0.5);
  return { points, a, b, t };
}

// One-view diagnostic, independent of the nonlinear optimization. For a square,
// K^-1 h1 and K^-1 h2 must be perpendicular and equally long. Solve for f² by
// least squares. Near a frontal view both coefficients vanish. Keep failures visible.
function algebraicFocal({ a, b }) {
  const p = 2 * a[2] * b[2],
    q = a[2] ** 2 - b[2] ** 2;
  const c = 2 * (a[0] * b[0] + a[1] * b[1]);
  const d = a[0] ** 2 + a[1] ** 2 - b[0] ** 2 - b[1] ** 2;
  return Math.sqrt(-(c * p + d * q) / (p * p + q * q));
}

// Damped normal equations for the six pose increments. Each row is [Jacobian, residual].
function step(rows, damping) {
  const m = Array.from({ length: 6 }, (_, i) =>
    Array.from({ length: 7 }, (_, j) => rows.reduce((s, row) => s + row[i] * row[j], 0))
  );
  for (let i = 0; i < 6; i++) m[i][i] += damping * Math.max(1, m[i][i]);
  for (let i = 0; i < 6; i++) {
    const pivot = m[i][i];
    for (let j = i; j < 7; j++) m[i][j] /= pivot;
    for (let k = 0; k < 6; k++) {
      if (k === i) continue;
      const scale = m[k][i];
      for (let j = i; j < 7; j++) m[k][j] -= scale * m[i][j];
    }
  }
  return m.map((row) => row[6]);
}

function evaluate(points, f, a, b, t) {
  const rows = [];
  let sse = 0;
  for (const [i, [u, v]] of square.entries()) {
    const r = a.map((x, j) => x * u + b[j] * v);
    const p = add(t, r);
    if (p[2] <= 0) return { sse: Infinity };
    for (const j of [0, 1]) {
      const gain = f / p[2];
      const residual = points[i][j] - p[j] * gain;
      const g = [0, 0, (-gain * p[j]) / p[2]];
      g[j] = gain;
      rows.push([...g, ...cross(r, g), residual]);
      sse += residual * residual;
    }
  }
  return { rows, sse };
}

// Camera-frame rotation about the square center, using Rodrigues' formula.
function rotate(axis, w) {
  const angle = norm(w);
  if (angle < 1e-14) return axis;
  const n = unit(w);
  return add(add(axis, cross(n, axis), Math.sin(angle)), cross(n, cross(n, axis)), 1 - Math.cos(angle));
}

function refine(points, f, a, b, t) {
  let fit = evaluate(points, f, a, b, t),
    damping = 1e-4;
  for (let i = 0; i < 25 && fit.rows && fit.sse > 1e-16; i++) {
    const delta = step(fit.rows, damping),
      w = delta.slice(3);
    const na = rotate(a, w),
      nb = rotate(b, w),
      nt = add(t, delta);
    const next = evaluate(points, f, na, nb, nt);
    if (next.sse < fit.sse) {
      if (fit.sse - next.sse < 1e-9) return next.sse;
      a = na;
      b = nb;
      t = nt;
      fit = next;
      damping = Math.max(1e-10, damping / 3);
    } else damping *= 10;
  }
  return fit.sse;
}

function error(view, f) {
  const unproject = ([x, y, z]) => [x, y, f * z];
  const u = unproject(view.a),
    v = unproject(view.b);
  const scale = (norm(u) + norm(v)) / 2;
  const t = unproject(view.t).map((x) => x / scale);
  const a = unit(u),
    b = unit(add(v, a, -dot(v, a)));
  // Also try the weak-perspective reflection about the viewing ray's normal plane.
  const ray = unit(t),
    reflect = (x) => add(x, ray, -2 * dot(x, ray));
  return Math.min(refine(view.points, f, a, b, t), refine(view.points, f, reflect(a), reflect(b), t));
}

function spread(values) {
  const sorted = values.slice().sort((x, y) => x - y);
  const rank = (p) => sorted[Math.ceil(sorted.length * p) - 1] ?? null;
  return { p10: rank(0.1), p50: rank(0.5), p90: rank(0.9) };
}

function estimate({ frames, width, height }) {
  const hits = frames.filter((frame) => frame.detected);
  const cx = width / 2,
    cy = height / 2,
    scale = Math.max(width, height);
  if (!hits.length || !Number.isFinite(scale) || scale <= 0) throw new Error('Expected camera export');
  const baseline = hits[0].K.fx;
  if (!hits.every(({ K }) => K.fx === baseline && K.fy === baseline && K.cx === cx && K.cy === cy))
    throw new Error('Expected a single nominal focal length and centered principal point');
  const inset = 4;
  const clean = hits.filter(
    ({ corners }) =>
      corners.length === 4 &&
      corners.every(([x, y]) => x >= inset && x <= width - inset && y >= inset && y <= height - inset)
  );
  if (clean.length < 9) throw new Error('Need at least nine unclipped detections');
  const views = clean.map(({ corners }) => homography(corners.map(([x, y]) => [x - cx, y - cy])));
  const grid = Array.from({ length: 181 }, (_, i) => (scale * (20 + i)) / 100);
  const profile = (samples) =>
    grid.map((f) => ({
      f,
      sse: samples.map((view) => error(view, f)),
    }));
  function best(rows, start = 0, end = rows[0].sse.length) {
    return rows
      .map(({ f, sse }) => ({
        f,
        rms: Math.sqrt(sse.slice(start, end).reduce((a, b) => a + b, 0) / (4 * (end - start))),
      }))
      .reduce((a, b) => (a.rms < b.rms ? a : b));
  }
  const rms = (samples, f) =>
    Math.sqrt(samples.reduce((s, view) => s + error(view, f), 0) / (4 * samples.length));
  const rows = profile(views),
    n = views.length,
    cut = Math.floor((2 * n) / 3);
  const train = views.slice(0, cut),
    test = views.slice(cut);
  const trained = best(rows, 0, cut),
    overall = best(rows);
  // Are the held-out frames actually different views? Compute the RMS separation
  // between the four observed corners and their closest training configuration.
  const distance = (v, w) =>
    Math.sqrt(
      v.points.reduce(
        (sum, [x, y], i) => sum + (x - w.points[i][0]) ** 2 + (y - w.points[i][1]) ** 2,
        0
      ) / 4
    );
  const nearest = test.map((v) => Math.min(...train.map((w) => distance(v, w))));
  const firstThird = Math.floor(n / 3),
    early = views.slice(0, firstThird);
  const late = best(rows, firstThird, n);
  const analytical = views.map(algebraicFocal).filter((f) => Number.isFinite(f) && f > 0);
  const individual = views.map((_, i) => best(rows, i, i + 1).f);
  // Probe a common geometric bias: shift both corners on each opposite side by 0.5 px.
  const perturbed = (shift) =>
    best(
      profile(
        views.map(({ points }) => homography(points.map(([x, y], i) => [x, y + shift * square[i][1]])))
      )
    ).f;
  return {
    experimentalOnly: true,
    assumptions:
      'One fixed fx = fy in processing pixels, centered principal point, no distortion, rigid square.',
    objective:
      'Per-corner 2D RMS in pixels. Refit rotation and translation for every view and focal candidate, including the nominal baseline.',
    width,
    height,
    baselineFx: baseline,
    frames: frames.length,
    detected: hits.length,
    insetPx: inset,
    used: n,
    gridPx: { min: grid[0], max: grid.at(-1), step: scale / 100 },
    oneView: {
      algebraicPositiveFx: spread(analytical),
      nonpositiveOrUndefined: n - analytical.length,
      profileFx: spread(individual),
      atGridLimit: individual.filter((f) => f === grid[0] || f === grid.at(-1)).length,
    },
    temporalSplit: {
      policy:
        'First two thirds for fitting, final third for evaluation. Observations within one clip are correlated.',
      training: { count: cut, baselineRms: rms(train, baseline), ...trained },
      heldOut: {
        count: test.length,
        baselineRms: rms(test, baseline),
        trainingFxRms: rms(test, trained.f),
        nearestTrainingViewCornerRmsPx: { ...spread(nearest), max: Math.max(...nearest) },
      },
    },
    diagnosticOnly: {
      all: { baselineRms: rms(views, baseline), ...overall },
      separateFitsSequentialThirds: [0, 1, 2].map((i) =>
        best(rows, Math.floor((i * n) / 3), Math.floor(((i + 1) * n) / 3))
      ),
      reverseSplit: {
        lastTwoThirdsFx: late.f,
        firstThirdBaselineRms: rms(early, baseline),
        firstThirdLateFxRms: rms(early, late.f),
      },
      heightBiasPx: { minusOneFx: perturbed(-1), plusOneFx: perturbed(1) },
    },
    limitations:
      'The same four corners determine the per-view pose and its residual. Lower error cannot verify focal length, distance, square dimensions, distortion or stability across new viewpoints. The height bias test changes measured vertical extent by ±1 px. Percentiles are descriptive, not confidence intervals.',
  };
}

if (!process.argv[2]) throw new Error('Usage: node scripts/estimate-focal.js path/to/camera.json');
const report = estimate(JSON.parse(readFileSync(process.argv[2], 'utf8')));
console.log(JSON.stringify(report, (_, v) => (typeof v === 'number' ? Number(v.toFixed(4)) : v), 2));
