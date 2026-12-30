import { cpus } from 'node:os';
import { strict as assert } from 'node:assert';
import { frame, bits } from '../lab/fixtures.js';
import { createTracker, intrinsics, project } from '../lab/tracker.js';
import { createContinuity } from '../lab/continuity.js';
import { createSession, percentile } from '../lab/metrics.js';
import { center, edge, hand, fast } from './stress-scenes.js';

const w = 640,
  h = 480,
  K = intrinsics(w, h, 550);
const tracker = await createTracker();
const clock = [],
  errors = [],
  corners = [];
const round = (v) => (v == null ? null : +v.toFixed(3));
const stats = (a) => ({
  n: a.length,
  p50: round(percentile(a)),
  p95: round(percentile(a, 0.95)),
  max: a.length ? round(Math.max(...a)) : null,
});
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const point = ({ t }) => [K.cx + (K.fx * t[0]) / t[2], K.cy + (K.fy * t[1]) / t[2]];

// Same input pixels and same decoded poses on both branches. Only the visual continuation differs.
function trial(n, input) {
  tracker.reset();
  const base = createContinuity(),
    next = createContinuity(),
    raw = createSession(),
    ext = createSession();
  const runs = [[], []],
    whenBoth = [[], []],
    fitted = [],
    closed = [],
    visible = [0, 0];
  let misses = 0;
  for (let i = 0; i < n; i++) {
    const { gray, truth, gt } = input(i),
      start = (i * 1000) / 30,
      timings = {};
    const { hit, partial } = tracker.track(
      { width: w, height: h, gray, start, partial: true },
      'adaptive',
      K,
      timings
    );
    if (timings.partialMs != null) clock.push(timings.partialMs);
    const states = [base.update(hit, start, K), next.update(hit, start, K, partial)];
    [raw, ext].forEach((q, k) =>
      q.record({ start, frameId: i + 1, detected: !!hit, state: states[k].state })
    );
    if (hit) continue;
    misses++;
    if (partial) {
      const err = dist(point(partial.pose), truth);
      errors.push(err);
      fitted.push(err);
      if (gt) {
        const projected = project(partial.pose, K, 0.08);
        const rms = Math.sqrt(projected.reduce((sum, p, j) => sum + dist(p, gt[3 - j]) ** 2, 0) / 4);
        corners.push(rms);
        closed.push(rms);
      }
    }
    for (let j = 0; j < 2; j++) {
      const s = states[j];
      if (!s.pose) continue;
      const err = dist(point(s.pose), truth);
      runs[j].push(err);
      if (s.alpha === 1) visible[j]++;
      if (states[1 - j].pose) whenBoth[j].push(err);
    }
  }
  const describe = (s, k) => ({
    bestMs: round(s.longestHoldMs),
    losses: s.losses,
    fullAlphaOnMiss: visible[k],
    allVisibleMissErrorPx: stats(runs[k]),
    sameFramesErrorPx: stats(whenBoth[k]),
  });
  return {
    n,
    misses,
    decodedBestMs: round(ext.read().longestRawMs),
    partialCenterPx: stats(fitted),
    partialCornersRmsPx: stats(closed),
    baseline: describe(raw.read(), 0),
    experiment: describe(ext.read(), 1),
  };
}
function boundary(i, side) {
  const { gray } = frame(120 + (i % 20));
  const u = Math.min(1, Math.max(0, (i - 5) / 4), Math.max(0, (30 - i) / 4));
  const x = side === 'left' ? 96 * (1 - u) : side === 'right' ? 544 + u * 96 : 320;
  const y = side === 'top' ? 96 * (1 - u) : side === 'bottom' ? 384 + u * 96 : 240;
  for (let v = -60; v < 60; v++)
    for (let q = -60; q < 60; q++) {
      const a = x + q,
        b = y + v;
      if (a < 0 || b < 0 || a >= w || b >= h) continue;
      gray[b * w + a] = bits[Math.floor(v / 12) + 4]?.[Math.floor(q / 12) + 4] === '1' ? 26 : 232;
    }
  return {
    gray,
    truth: [x, y],
    gt: [
      [-48, -48],
      [48, -48],
      [48, 48],
      [-48, 48],
    ].map(([u, v]) => [x + u, y + v]),
  };
}
function moving(i, variant, color = 145) {
  const f = frame((2 + variant * 7 + i * 0.43) % 120, variant % 2 ? 112 : 160);
  const truth = center(f.corners);
  if (i >= 6 && i < 24) {
    const side = variant % 4 < 2 ? 1 : -1;
    for (let j = 0; j < h; j++) {
      const split = Math.round(truth[0] + side * (9 + 5 * Math.sin(0.08 * j + 0.2 * i)));
      f.gray.fill(
        color + Math.round(9 * Math.cos(0.03 * j)),
        j * w + (side === 1 ? split : 0),
        j * w + (side === 1 ? w : split)
      );
    }
  }
  return { gray: f.gray, truth, gt: f.corners };
}
const oldEdge = trial(40, edge);
const boundaries = Object.fromEntries(
  ['right', 'left', 'top', 'bottom'].map((side) => [side, trial(40, (i) => boundary(i, side))])
);
const masked = Array.from({ length: 16 }, (_, k) => trial(30, (i) => moving(i, k)));
const levels = [35, 80, 145, 185, 225].map((level) => {
  const rows = [0, 5, 10, 15].map((k) => trial(30, (i) => moving(i, k, level)));
  return {
    level,
    misses: rows.reduce((n, r) => n + r.misses, 0),
    matched: rows.reduce((n, r) => n + r.partialCenterPx.n, 0),
    losses: rows.reduce((n, r) => n + r.experiment.losses, 0),
    maxPx: rows.some((r) => r.partialCenterPx.n)
      ? Math.max(...rows.map((r) => r.partialCenterPx.max ?? 0))
      : null,
  };
});
const full = trial(72, (i) => hand(i, i >= 18 && i < 54));
const rapid = [3, 5, 7].map((step) => trial(40, (i) => fast(i, step)));
const total = (fn) => masked.reduce((sum, x) => sum + fn(x), 0);
const partial = { clockMs: stats(clock), centerPx: stats(errors), cornersRmsPx: stats(corners) };
const summary = {
  runs: masked.length,
  rawMisses: total((r) => r.misses),
  matched: total((r) => r.partialCenterPx.n),
  baselineLosses: total((r) => r.baseline.losses),
  newLosses: total((r) => r.experiment.losses),
  baselineOpaque: total((r) => r.baseline.fullAlphaOnMiss),
  newOpaque: total((r) => r.experiment.fullAlphaOnMiss),
};
const report = {
  method:
    'Synthetic grayscale 640x480, f=550, 30 Hz, same AprilTag WASM results for both branches. Clock is extra matching time on attempts only, including first JIT and failures. Half-frame cases are ideal aligned squares. 16 inclined moving views with 18 masked frames each, asymmetric wavy midtone mask, tag sizes 112/160, blur and noise. Levels repeat four of those trajectories with mask intensities 35, 80, 145, 185, 225 plus a 9-level modulation. Partial error is for accepted edge matches before smoothing, corner error includes hidden corners. Visible includes fade. No physical camera.',
  node: process.version,
  cpu: cpus()[0].model,
  partial,
  summary,
  levels,
  oldEdge,
  boundaries,
  full,
  rapid,
  masked,
};
console.log(JSON.stringify(report, null, 2));
for (const row of Object.values(boundaries)) {
  assert(row.misses > 15 && row.partialCenterPx.n === row.misses && row.experiment.losses === 0);
  assert(row.partialCenterPx.max < 1);
}
assert(summary.newLosses < summary.baselineLosses);
assert(full.partialCenterPx.n === 0 && full.experiment.losses === 1);
