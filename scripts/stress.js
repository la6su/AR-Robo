import assert from 'node:assert/strict';
import { center, fast, hand, edge } from './stress-scenes.js';
import { frame } from '../lab/fixtures.js';
import { createTracker, intrinsics } from '../lab/tracker.js';
import { createContinuity, spread } from '../lab/continuity.js';

const fps = 30,
  width = 640,
  height = 480;
const K = intrinsics(width, height, 550),
  tracker = await createTracker();
const round = (n) => +n.toFixed(5);
const dist = (a, b) => Math.hypot(...a.map((x, i) => x - b[i]));
const p95 = (xs) =>
  xs.length ? round([...xs].sort((a, b) => a - b)[Math.ceil(0.95 * xs.length) - 1]) : null;
const pixel = ([x, y, z]) => [K.cx + (K.fx * x) / z, K.cy + (K.fy * y) / z];

const still = frame(5);
function noisy(i) {
  let seed = i + 37;
  const light = 8 * Math.sin(i / 9);
  const gray = new Uint8ClampedArray(still.gray.length);
  for (let j = 0; j < gray.length; j++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) | 0;
    gray[j] = still.gray[j] + light + (seed >> 27);
  }
  return { gray, truth: center(still.corners) };
}

function run(n, generator) {
  tracker.reset();
  const filter = createContinuity();
  return Array.from({ length: n }, (_, i) => {
    const { gray, truth, masked = false, half = false } = generator(i);
    const { hit, retries } = tracker.track({ width, height, gray }, 'adaptive', K);
    const raw = hit && { t: [...hit.pose.t], R: [...hit.pose.R] };
    const { pose, alpha, state } = filter.update(hit, (1000 * i) / fps, K);
    assert.ok(alpha >= 0 && alpha <= 1);
    if (state === 'lost' || state === 'searching') assert.equal(alpha, 0);
    const out = pose && alpha > 0 ? { t: [...pose.t], R: [...pose.R] } : null;
    const err = (p) => p && dist(pixel(p.t), truth);
    assert.ok(!out || (Number.isFinite(err(out)) && out.R.every(Number.isFinite)));
    return { i, truth, masked, half, raw, out, alpha, state, retries, rawPx: err(raw), outPx: err(out) };
  });
}

function trajectory(rows) {
  const hits = rows.filter((r) => r.raw),
    output = rows.filter((r) => r.out);
  const hidden = rows.filter((r) => r.masked),
    predicted = rows.filter((r) => !r.raw && r.out);
  const speed = rows.slice(1).map((r, i) => fps * dist(r.truth, rows[i].truth));
  const states = {};
  for (const r of rows) states[r.state] = (states[r.state] ?? 0) + 1;
  const outputOnHits = output.filter((r) => r.raw);
  const report = {
    frames: rows.length,
    peak_px_s: round(Math.max(...speed)),
    raw_hits: hits.length,
    visible_outputs: output.length,
    states,
    roi_retries: rows.reduce((a, r) => a + r.retries, 0),
    raw_center_p95_px: p95(hits.map((r) => r.rawPx)),
    output_on_hits_p95_px: p95(outputOnHits.map((r) => r.outPx)),
    output_all_visible_p95_px: p95(output.map((r) => r.outPx)),
    without_hit_shown: predicted.length,
    without_hit_p95_px: p95(predicted.map((r) => r.outPx)),
    without_hit_max_px: predicted.length ? round(Math.max(...predicted.map((r) => r.outPx))) : null,
  };
  if (hidden.length) {
    const start = hidden[0].i,
      end = hidden.at(-1).i + 1;
    const first = rows.slice(end).find((r) => r.raw);
    const gone = hidden.find((r) => !r.out);
    assert.ok(first?.out && first.state === 'tracking');
    Object.assign(report, {
      mask_frames: hidden.length,
      exactly_half_frames: hidden.filter((r) => r.half).length,
      masked_raw_hits: hidden.filter((r) => r.raw).length,
      masked_outputs: hidden.filter((r) => r.out).length,
      masked_min_alpha: round(Math.min(...hidden.map((r) => r.alpha))),
      first_hidden_frame_offset: gone ? gone.i - start : null,
      extra_frames_to_decode: first.i - end,
      return_raw_error_px: round(first.rawPx),
      return_center_error_px: round(first.outPx),
    });
  }
  return report;
}

function jitter(poses) {
  const { centerPx, positionMm, angleDeg } = spread(poses, K);
  // The tag's +Z axis points into the paper. A point above it is on -Z.
  const tip = poses.map(({ t, R }) => ({ R, t: t.map((v, i) => v - 0.08 * R[3 * i + 2]) }));
  return {
    center_px: round(centerPx),
    position_mm: round(positionMm),
    tip_px: round(spread(tip, K).centerPx),
    angle_deg: round(angleDeg),
  };
}

const motion = [3, 5, 7].map((step) => run(40, (i) => fast(i, step)));
const short = run(40, (i) => hand(i, i >= 18 && i < 22));
const long = run(72, (i) => hand(i, i >= 18 && i < 54));
const clipped = run(40, edge);
const stationary = run(10 * fps, noisy);
assert.ok(stationary.every((r) => r.raw && r.out));
assert.ok(motion[0].every((r) => r.raw && r.out));
for (const rows of [short, long, clipped]) {
  assert.ok(rows.filter((r) => r.masked).every((r) => !r.raw));
  assert.ok(rows.at(-1).raw && rows.at(-1).out);
}
assert.ok(short.filter((r) => r.masked).every((r) => r.out && r.state === 'predicted'));
const covered = long.filter((r) => r.masked);
assert.ok(covered.some((r) => r.state === 'fading'));
assert.ok(covered.every((r, i) => !i || r.alpha <= covered[i - 1].alpha));
assert.ok(!covered.at(-1).out && covered.at(-1).state === 'lost');
assert.equal(clipped.filter((r) => r.half).length, 4);
const raw = jitter(stationary.map((r) => r.raw)),
  output = jitter(stationary.map((r) => r.out));
assert.ok(output.angle_deg < raw.angle_deg && output.position_mm < raw.position_mm);
console.log(
  JSON.stringify(
    {
      source:
        'Synthetic grayscale pixels, adaptive AprilTag WASM, simulated timestamps, no camera or render.',
      width,
      height,
      fps,
      marker_m: 0.08,
      motion: { exposure_s: '1/120', samples: 5, runs: motion.map(trajectory) },
      short_hand: trajectory(short),
      long_hand: trajectory(long),
      right_edge: trajectory(clipped),
      stationary: {
        frames: stationary.length,
        seconds: 10,
        noise: 'uniform integer -16..15 plus sinusoidal exposure ±8',
        metric:
          'RMS spread about sample mean, SO(3) angle about mean quaternion. Tip is 80 mm above the tag.',
        raw,
        output,
        raw_center_error_p95_px: p95(stationary.map((r) => r.rawPx)),
        output_center_error_p95_px: p95(stationary.map((r) => r.outPx)),
      },
    },
    null,
    2
  )
);
