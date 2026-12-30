import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createCadence,
  createContinuity,
  matrix,
  opacity,
  quaternion,
  spread,
} from '../lab/continuity.js';
import { createSession, poseNoise } from '../lab/metrics.js';

const K = { fx: 688, fy: 688, cx: 400, cy: 225 };
const hit = (x = 0, angle = 0) => ({
  id: 0,
  pose: { t: [x, 0, 0.4], R: matrix([0, 0, Math.sin(angle / 2), Math.cos(angle / 2)]) },
});
const near = (a, b, tol = 1e-8) => assert.ok(Math.abs(a - b) < tol, a + ' vs ' + b);
const flow = (x) => ({ flow: true, pose: hit(x).pose });
// Replay the measured horizontal approach in ZET run 26 at a fixed depth.
// The old recording contains X only, so this is not a full pose replay.
const verified = (px) => ({ ...hit((px * 0.4) / K.fx), side: 59.3, margin: 65, hamming: 0 });
function approach(xs, overrides = {}, enabled = true) {
  const c = createContinuity({ retainFlowVelocity: enabled });
  for (let i = 0; i < 3; i++) c.update(verified(xs[i]), 33 * i, K);
  const optical = { ...flow((xs[3] * 0.4) / K.fx), support: 4, confidence: 0.92, ...overrides };
  c.update(null, 100, K, optical);
  return c;
}
test('a confirmed first acceleration survives loss of optical flow without extending visibility', () => {
  const xs = [0, 5.16, 16.45, 27.51];
  const previous = approach(xs, {}, false),
    current = approach(xs);
  const x = (r) => (r.pose.t[0] * K.fx) / r.pose.t[2];
  const first = current.update(null, 133, K);
  near(x(previous.update(null, 133, K)), xs[3]);
  assert.ok(first.retainedMs > 0 && first.retainedMs <= 67.5);
  assert.ok(x(first) > xs[3] + 8);
  const end = current.update(null, 200, K);
  assert.ok(x(end) <= xs[3] + 0.18 * 59.3 + 1e-8);
  near(x(current.update(null, 280, K)), x(end));
  assert.equal(current.update(null, 451, K).pose, null);
});
test('no extra velocity on a brake, a turn, weak support or a second unverified flow', () => {
  for (const [xs, overrides] of [
    [[0, 10, 20, 11], {}],
    [[0, 10, 20, 25], {}],
    [[0, 10, 20, 31], { support: 2 }],
    [[0, 10, 20, 31], { confidence: 0.5 }],
    [[0, 1, 13, 25], {}],
    [[0, -10, 2, 14], {}],
  ]) {
    const old = approach(xs, overrides, false),
      fresh = approach(xs, overrides);
    assert.deepEqual(fresh.update(null, 133, K), old.update(null, 133, K));
  }
  const c = approach([0, 10, 20, 31]);
  c.update(null, 133, K, { ...flow((42 * 0.4) / K.fx), support: 4, confidence: 0.9 });
  assert.equal(c.update(null, 166, K).retainedMs, undefined);
});
test('a confirmed approach coasts through a flow gap with bounded, decreasing planar speed', () => {
  for (const period of [16, 33, 66, 100]) {
    const filter = createContinuity();
    const x = 0.012;
    for (let i = 0; i < 3; i++) filter.update(hit(i * x), period * i, K);
    const partial = filter.update(null, period * 3, K, flow(3 * x));
    const predict = (age) => filter.update(null, period * 3 + age, K);
    const first = predict(period / 2),
      second = predict(period);
    assert.ok(first.pose.t[0] > partial.pose.t[0]);
    assert.ok(second.pose.t[0] - first.pose.t[0] < first.pose.t[0] - partial.pose.t[0]);
    const stopped = predict(145),
      faded = predict(210);
    assert.ok(stopped.pose.t[0] <= 3 * x + 0.08 / 8 + 1e-9);
    near(stopped.pose.t[0], faded.pose.t[0]);
    assert.equal(faded.state, 'fading');
    assert.deepEqual(faded.pose.R, partial.pose.R);
    near(faded.pose.t[2], partial.pose.t[2]);
    assert.equal(predict(351).state, 'lost');
    assert.equal(predict(370).pose, null);
  }
});
test('turns, unsupported history, invalid cadence and small flow cannot launch a prediction', () => {
  const stop = (prefix, next) => {
    const c = createContinuity();
    for (const [i, row] of prefix.entries()) c.update(row, 33 * i, K);
    const stamp = prefix.length * 33;
    const observed = c.update(null, stamp, K, flow(next));
    assert.equal(observed.state, 'partial');
    assert.deepEqual(c.update(null, stamp + 33, K).pose.t, observed.pose.t);
  };
  stop([hit(0), hit(0.012), hit(0.024)], 0.012);
  stop([hit(0), hit(0.012), hit(0.024)], 0.028);
  stop([hit(0), hit(0.012), hit(0.024)], 0.051);
  stop([hit(0), hit(0.003), hit(0.006)], 0.009);
  stop([hit(0), null, hit(0.012), hit(0.024)], 0.036);
  stop([hit(0), hit(0.012), { ...hit(0.024), id: 1 }], 0.036);
  for (const media of [66, 40, 170]) {
    const c = createContinuity();
    for (let i = 0; i < 3; i++) c.update(hit(i * 0.012), 33 * i, K);
    c.update(null, 99, K, flow(0.036), 150, media);
    near(c.update(null, 132, K).pose.t[0], 0.036);
  }
});
test('weaker flow shortens travel, with no transfer of synthetic velocity into later reads', () => {
  function run(enabled, step) {
    const c = createContinuity({ coastAfterFlow: enabled });
    for (let i = 0; i < 3; i++) c.update(hit(i * 0.016), 33 * i, K);
    const partial = c.update(null, 99, K, flow(0.032 + step));
    const travel = c.update(null, 132, K).pose.t[0] - partial.pose.t[0];
    const back = c.update(hit(0.064), 165, K);
    const loss = c.update(null, 198, K);
    return { travel, back, loss };
  }
  const old = run(false, 0.016),
    full = run(true, 0.016),
    weak = run(true, 0.011);
  assert.ok(weak.travel > 0 && weak.travel < full.travel);
  near(old.travel, 0);
  assert.deepEqual(full.back, old.back);
  assert.deepEqual(full.loss, old.loss);
});
test('Delivered timestamps adapt from 30 to 10 Hz and back, rejecting stalls and duplicate times', () => {
  const sample = createCadence();
  let t = 0;
  assert.equal(sample(t).period, null);
  for (let i = 0; i < 9; i++) assert.equal(sample((t += 33)).windowMs, 150);
  for (let i = 0; i < 6; i++) sample((t += 100));
  near(sample(t).windowMs, 215);
  near(sample((t += 1100)).period, 100);
  near(sample((t += 250)).windowMs, 215);
  for (let i = 0; i < 6; i++) sample((t += 33));
  near(sample(t).windowMs, 150);
  for (let i = 0; i < 7; i++) sample((t += 200));
  near(sample(t).windowMs, 260);
});
test('A missed 10 Hz frame coasts, cannot extend its deadline and never revives a stale partial', () => {
  const filter = createContinuity();
  filter.update(hit(), 0, K, null, 215);
  filter.update(hit(0.01), 100, K, null, 215);
  const coast = filter.update(null, 200, K, null, 260);
  assert.equal(coast.state, 'predicted');
  assert.ok(coast.pose.t[0] > 0.01);
  const end = filter.update(null, 300, K);
  near(end.alpha, 1);
  const fading = filter.update(null, 415, K, null, 260);
  near(fading.alpha, 0.5);
  near(fading.pose.t[0], end.pose.t[0]);
  assert.equal(filter.update(null, 516, K, hit(1)).state, 'lost');
  near(filter.update(hit(-0.02), 600, K).pose.t[0], -0.02);
  filter.update(hit(0.14), 700, K, null, 260);
  assert.equal(filter.update(null, 800, K).state, 'lost');
});
test('Hold uses the last observation budget, breaks across a real stall even with a prediction', () => {
  for (const [budget, losses, held] of [
    [150, 2, 100],
    [215, 1, 300],
  ]) {
    const s = createSession();
    for (const [i, t] of [0, 100, 200, 300, 400, 600].entries()) {
      const detected = t !== 200 && t !== 400;
      s.record({
        start: t,
        frameId: i + 1,
        detected,
        state: detected ? 'tracking' : 'predicted',
        windowMs: budget,
      });
    }
    assert.equal(s.read().losses, losses);
    assert.equal(s.read().longestHoldMs, held + 100);
    assert.equal(s.read().holdMs, 0);
  }
});
test('180 degree wrap uses shortest arc and preserves an orthonormal rotation', () => {
  const c = createContinuity();
  const a = c.update(hit(0, Math.PI - 0.01), 0, K);
  const b = c.update(hit(0, -Math.PI + 0.01), 33, K);
  assert.ok(b.pose.R[0] < -0.999);
  const q = quaternion(b.pose.R);
  near(Math.hypot(...q), 1);
  for (const axis of [
    [1, 0, 0, 0],
    [0, 1, 0, 0],
    [0, 0, 1, 0],
    [0.5, 0.5, 0.5, 0.5],
  ]) {
    const r = matrix(axis);
    matrix(quaternion(r)).forEach((v, i) => near(v, r[i]));
  }
  assert.ok(spread([a.pose, b.pose], K).angleDeg < 1);
});
test('No ghost before acquisition, bounded prediction, fade ends, recovery has no stale pose', () => {
  const c = createContinuity();
  assert.equal(c.update(null, 0, K).state, 'searching');
  c.update(hit(), 20, K);
  c.update(hit(0.005), 53, K);
  const a = c.update(null, 86, K);
  assert.equal(a.state, 'predicted');
  assert.equal(a.alpha, 1);
  assert.ok(a.pose.t[0] > 0.005);
  near(c.update(null, 303, K).alpha, 0.5);
  assert.equal(c.update(null, 403, K).pose, null);
  const back = c.update(hit(-0.2), 436, K);
  assert.equal(back.state, 'tracking');
  near(back.pose.t[0], -0.2);
  c.reset();
  assert.equal(c.update(null, 500, K).pose, null);
  assert.ok(opacity(70, true) < opacity(70, false));
});
test('Gradual subpixel motion is filtered, fast motion passes through, no raw mutation', () => {
  const c = createContinuity();
  c.update(hit(), 0, K);
  const input = hit(0.0001, 0.001),
    copy = structuredClone(input);
  const soft = c.update(input, 33, K);
  assert.ok(soft.angleGain < 0.3 && soft.positionGain < 0.3);
  assert.deepEqual(input, copy);
  const fast = c.update(hit(0.025, 0.25), 66, K);
  near(fast.positionGain, 1);
  near(fast.angleGain, 1);
  near(fast.pose.t[0], 0.025);
});
test('Run timers span >120 samples, exclude startup and fading, distinguish bridged misses', () => {
  const session = createSession();
  function add(i, state) {
    session.record({ frameId: i + 1, start: 40 * i, state, detected: state === 'tracking' });
  }
  for (let i = 0; i < 22; i++) add(i, 'searching');
  for (let i = 22; i <= 174; i++) add(i, i === 144 ? 'predicted' : 'tracking');
  let s = session.read();
  assert.equal(s.startupFrames, 22);
  assert.equal(s.firstDetectionMs, 880);
  assert.equal(s.longestRawMs, 4840);
  assert.equal(s.holdMs, 6080);
  assert.equal(s.interruptions, 1);
  assert.equal(s.losses, 0);
  add(175, 'predicted');
  add(176, 'predicted');
  add(177, 'predicted');
  add(178, 'fading');
  add(179, 'lost');
  add(180, 'tracking');
  s = session.read();
  assert.equal(s.losses, 1);
  assert.equal(s.longestHoldMs, 6200);
  assert.equal(s.recovered, 2);
  assert.equal(s.holdMs, 0);
});
test('Static capture holds without dropouts and the tuned filter reduces step jitter', async () => {
  const fs = await import('node:fs');
  const { frames } = JSON.parse(
    fs.readFileSync(new URL('../results/static-camera.json', import.meta.url))
  );
  const c = createContinuity();
  const track = frames.map((f) => c.update({ id: 0, pose: f.pose }, f.start, f.K).pose);
  const scatter = spread(track, K);
  assert.ok(frames.every((f) => f.detected));
  const raw = spread(
    frames.map((f) => f.pose),
    K
  );
  assert.ok(scatter.positionMm < raw.positionMm && scatter.angleDeg < raw.angleDeg);
});

test('Step RMS ignores predictions and gaps before reacquisition', () => {
  const frames = [0, 0.001, null, 0.05, 0.051].map((x, i) => ({
    start: 33 * i,
    K,
    detected: x != null,
    pose: x == null ? null : hit(x).pose,
  }));
  const noise = poseNoise(frames, 'pose');
  assert.equal(noise.samples, 4);
  near(noise.stepRmsMm, 1);
  near(noise.stepRmsDeg, 0);
  assert.equal(poseNoise(frames.slice(1, 4), 'pose').stepRmsMm, null);
});
