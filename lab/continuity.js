// Display state is independent of the decoder. Never feed an extrapolated pose back as a hit.
export const predictionMs = 150;
export const fadeMs = 200;
// Learn from the timestamps of delivered frames, including misses. A single
// delayed frame must not be able to increase its own prediction budget.
export function createCadence() {
  const intervals = [];
  let last,
    period = null;
  return function sample(timestamp) {
    const dt = timestamp - last;
    last = timestamp;
    if (dt >= 4 && dt <= 350) {
      intervals.push(dt);
      if (intervals.length > 9) intervals.shift();
      if (intervals.length >= 3) {
        const sorted = intervals.slice().sort((a, b) => a - b);
        period = sorted[Math.floor(sorted.length / 2)];
      }
    }
    return {
      period,
      windowMs: Math.min(260, Math.max(predictionMs, 2.15 * period)),
    };
  };
}
const norm = (a) => Math.hypot(...a);
const scale = (a, k) => a.map((x) => x * k);
const diff = (a, b) => a.map((x, i) => x - b[i]);
const add = (a, b) => a.map((x, i) => x + b[i]);
const mix = (a, b, k) => add(a, scale(diff(b, a), k));
const bound = (v, max) => scale(v, Math.min(1, max / (norm(v) || 1)));
const smooth = (x) => {
  x = Math.max(0, Math.min(1, x));
  return x * x * (3 - 2 * x);
};
const unit = (q) => scale(q, 1 / norm(q));

// Unit quaternions [x,y,z,w] and shortest rotation vectors, also across the ±π seam.
export function quaternion(r) {
  const d = [
    1 + r[0] - r[4] - r[8],
    1 - r[0] + r[4] - r[8],
    1 - r[0] - r[4] + r[8],
    1 + r[0] + r[4] + r[8],
  ];
  const i = d.indexOf(Math.max(...d));
  return unit(
    [
      [d[0], r[1] + r[3], r[2] + r[6], r[7] - r[5]],
      [r[1] + r[3], d[1], r[5] + r[7], r[2] - r[6]],
      [r[2] + r[6], r[5] + r[7], d[2], r[3] - r[1]],
      [r[7] - r[5], r[2] - r[6], r[3] - r[1], d[3]],
    ][i]
  );
}
export function matrix([x, y, z, w]) {
  return [
    1 - 2 * (y * y + z * z),
    2 * (x * y - z * w),
    2 * (x * z + y * w),
    2 * (x * y + z * w),
    1 - 2 * (x * x + z * z),
    2 * (y * z - x * w),
    2 * (x * z - y * w),
    2 * (y * z + x * w),
    1 - 2 * (x * x + y * y),
  ];
}
function product([x, y, z, w], [a, b, c, d]) {
  return [
    w * a + x * d + y * c - z * b,
    w * b + y * d + z * a - x * c,
    w * c + z * d + x * b - y * a,
    w * d - x * a - y * b - z * c,
  ];
}
function delta(a, b) {
  const [x, y, z, w] = a;
  const q = product(b, [-x, -y, -z, w]);
  const v = q.slice(0, 3),
    length = norm(v);
  return length < 1e-10
    ? [0, 0, 0]
    : scale(v, (2 * Math.atan2(length, Math.abs(q[3])) * (q[3] < 0 ? -1 : 1)) / length);
}
function advance(q, v) {
  const theta = norm(v);
  if (theta < 1e-10) return q;
  return unit(product([...scale(v, Math.sin(theta / 2) / theta), Math.cos(theta / 2)], q));
}
export { delta as rotationDelta, advance as advanceRotation };

export function opacity(age, rapid = false, windowMs = predictionMs) {
  return 1 - smooth((age - (rapid ? 34 : windowMs)) / (rapid ? 55 : fadeMs));
}

// Flow measures one translation but cannot verify the ID, depth or rotation.
// Only continue a velocity supported by two consecutive decoded steps. The
// flow step can veto or shorten that velocity, never create or increase it.
function flowCoast(a, b, c, t, media, size, K, support) {
  if (!a || !b || !c || a.rapid || b.rapid || c.rapid) return null;
  const intervals = [b.media - a.media, c.media - b.media, media - c.media];
  const period = Math.min(...intervals);
  if (!(period >= 5 && Math.max(...intervals) <= Math.min(100, 1.6 * period))) return null;
  // Compare directions in the image plane. Changing depth at a fixed
  // projection must not cause a sideways prediction.
  const center = ([x, y, z]) => [(K.fx * x) / z, (K.fy * y) / z];
  const points = [a.t, b.t, c.t, t].map(center);
  const rates = intervals.map((dt, i) => scale(diff(points[i + 1], points[i]), 1 / dt));
  const speeds = rates.map(norm);
  if (!(Math.min(...speeds) * period >= 2)) return null;
  const z = t[2];
  const side = (size * Math.min(K.fx, K.fy)) / z;
  // The flow observation confirms the last decoded translation. It must
  // never create a new heading or increase the decoded speed. An earlier
  // slow step during acceleration is safe only when the next two agree.
  if (
    support?.confidence >= 0.69 &&
    support.support >= 3 &&
    [a, b, c].every((p) => p.clean) &&
    c.side >= 52 &&
    Math.abs(b.side / c.side - 1) <= 0.15 &&
    Math.abs(a.side / c.side - 1) <= 0.15
  ) {
    const cosine = (i, j) =>
      (rates[i][0] * rates[j][0] + rates[i][1] * rates[j][1]) / (speeds[i] * speeds[j]);
    const ratio = speeds[2] / speeds[1];
    if (
      cosine(0, 1) >= 0.87 &&
      cosine(1, 2) >= 0.95 &&
      speeds[0] >= 0.32 * speeds[1] &&
      speeds[0] <= 1.4 * speeds[1] &&
      ratio >= 0.68 &&
      ratio <= 1.4 &&
      speeds[2] * intervals[2] >= 0.12 * c.side &&
      speeds[1] * period <= 0.32 * c.side
    ) {
      const speed = Math.min(speeds[1], speeds[2], 2.4 * speeds[0]);
      const [vx, vy] = scale(rates[1], speed / speeds[1]);
      // Half of the effective horizon at confirmed speed, then a linear
      // ramp to zero. Total displacement <= 18% of the observed side.
      const horizon = Math.min(period, 45, (0.18 * Math.min(side, c.side)) / speed);
      return { hold: horizon / 2, stop: horizon * 1.5, velocity: [(vx * z) / K.fx, (vy * z) / K.fy, 0] };
    }
  }
  // Flow normally requires 14% of a tag. Fade the support below that
  // threshold when foreshortening makes the measured side smaller.
  let trust = smooth((norm(diff(points[3], points[2])) / side - 0.07) / 0.07);
  for (let i = 1; i < rates.length; i++) {
    const [x, y] = rates[i - 1],
      [u, v] = rates[i];
    const cosine = (x * u + y * v) / (speeds[i - 1] * speeds[i]);
    const ratio = speeds[i] / speeds[i - 1];
    // Reject a bend past ~37°, braking to half speed or a sudden jump.
    trust = Math.min(
      trust,
      smooth((cosine - 0.8) / 0.16),
      smooth((ratio - 0.5) / 0.45),
      smooth((2 - ratio) / 0.5)
    );
  }
  if (!trust) return null;
  const [vx, vy] = rates[1];
  // Linear deceleration integrates to v*T/2. Limit travel to one cell
  // of an 8x8 marker even on a long gap or slow camera.
  const stop = trust * Math.min(2.5 * period, 100, side / (4 * speeds[1]));
  return { stop, velocity: [(vx * z) / K.fx, (vy * z) / K.fy, 0] };
}

export function createContinuity({
  size = 0.08,
  positionTau = 210,
  angleTau = 170,
  coastAfterFlow = true,
  retainFlowVelocity = false,
} = {}) {
  let prev, ever, older, prior;
  function reset() {
    prev = older = prior = null;
    ever = false;
  }
  reset();
  function update(hit, now, K, partial = null, windowMs = predictionMs, media = now) {
    // Keep the budget of the last observation through a miss or a stall.
    const budget = prev?.windowMs ?? predictionMs;
    // An edge match can continue an existing lock only. Keep the raw hit untouched.
    const following = !hit && !!partial && prev && now > prev.time && now - prev.time <= budget;
    if (following) hit = { id: prev.id, pose: partial.pose };
    if (prev && (now < prev.time || (hit && prev.id !== hit.id))) reset();
    const dt = prev ? now - prev.time : Infinity;
    if (!hit) {
      older = prior = null;
      if (!prev || opacity(dt, prev.rapid, budget) <= 0) {
        prev = null;
        return { state: ever ? 'lost' : 'searching', pose: null, alpha: 0 };
      }
      prev.verified = false;
      // Coast briefly, then stop completely while opacity falls. Both rates are bounded.
      const limit = Math.min(budget, 180);
      const ms = Math.min(prev.rapid ? 34 : limit, dt);
      const horizon = ms * (1 - 0.25 * (ms / limit) ** 2);
      let offset;
      if (prev.coast) {
        const { stop, velocity, hold = 0 } = prev.coast;
        // Camera timestamps are immune to alternating late/early browser callbacks.
        const age = hold && media > prev.media ? media - prev.media : ms;
        const elapsed = Math.min(age, stop);
        const braking = Math.max(0, elapsed - hold);
        offset = scale(velocity, elapsed - (braking * braking) / (2 * (stop - hold)));
      } else {
        offset = bound(scale(prev.velocity, horizon), Math.min(size * 0.68, prev.t[2] * 0.2));
      }
      const q = advance(prev.q, bound(scale(prev.spin, horizon), 0.28));
      const alpha = opacity(dt, prev.rapid, budget);
      return {
        pose: { t: add(prev.t, offset), R: matrix(q) },
        alpha,
        rapid: prev.rapid,
        state: alpha === 1 ? 'predicted' : 'fading',
        ageMs: dt,
        ...(prev.coast?.hold ? { retainedMs: prev.coast.stop } : {}),
        windowMs: budget,
      };
    }
    const raw = hit.pose;
    let q = quaternion(raw.R),
      t = raw.t.slice(),
      velocity = [0, 0, 0],
      spin = [0, 0, 0];
    let positionGain = 1,
      angleGain = 1,
      rapid = false;
    // The first measured pose after a gap has priority over the extrapolation.
    if (prev && dt > 0 && dt <= budget) {
      const step = diff(t, prev.t),
        rot = delta(prev.q, q);
      const px = (norm(step) * Math.max(K.fx, K.fy)) / t[2];
      const motion = 33.33 / Math.max(16, dt);
      rapid = norm(step) * motion > size * 0.5 || norm(rot) * motion > 0.42;
      const gain = (tau, moving) => 1 - Math.exp(-dt / tau) * (1 - smooth(moving));
      positionGain = gain(positionTau, (px * motion - 0.55) / 4);
      angleGain = gain(angleTau, (norm(rot) * motion - 0.012) / 0.055);
      t = mix(prev.t, t, positionGain);
      q = advance(prev.q, scale(rot, angleGain));
      // Optical flow never contributes to the measured 3D velocity or spin.
      if (
        !partial?.flow &&
        dt <= Math.min(180, budget - 25) &&
        norm(step) < size * 0.8 &&
        norm(rot) < 0.65
      ) {
        const rate = 1 - Math.exp(-dt / 30);
        velocity = mix(prev.velocity, scale(diff(t, prev.t), 1 / dt), rate);
        spin = mix(prev.spin, scale(delta(prev.q, q), 1 / dt), rate);
      }
    }
    const coast =
      coastAfterFlow && following && partial.flow && !rapid
        ? flowCoast(older, prior, prev, t, media, size, K, retainFlowVelocity ? partial : null)
        : null;
    // Require uninterrupted full reads. A partial pose cannot seed a
    // second continuation, even if the decoder sees the same ID again.
    older = prior;
    prior = !following && prev?.verified && dt > 0 && dt <= budget ? prev : null;
    if (!prior) older = null;
    prev = {
      t,
      q,
      velocity,
      spin,
      rapid,
      time: now,
      id: hit.id,
      windowMs,
      media,
      verified: !following,
      clean: !following && hit.hamming === 0 && hit.margin >= 32,
      side: hit.side,
      coast,
    };
    ever = true;
    return {
      pose: { R: matrix(q), t },
      alpha: 1,
      state: following ? 'partial' : 'tracking',
      rapid,
      positionGain,
      angleGain,
      ageMs: 0,
      windowMs,
    };
  }
  return { reset, update };
}

// RMS distance to the sample centroid and RMS geodesic distance to the mean orientation.
// Only intended for a stationary sequence with tightly clustered orientations.
export function spread(poses, K) {
  if (poses.length < 2) return null;
  const mean = (vs) => scale(vs.reduce(add), 1 / vs.length);
  const rms = (values) => Math.sqrt(values.reduce((s, x) => s + x * x, 0) / values.length);
  const scatter = (vs) => {
    const m = mean(vs);
    return rms(vs.map((v) => norm(diff(v, m))));
  };
  const qs = poses.map((p) => quaternion(p.R));
  const q = unit(mean(qs.map((x) => (norm(diff(x, qs[0])) > Math.SQRT2 ? scale(x, -1) : x))));
  const points = poses.map((p) => p.t);
  return {
    samples: poses.length,
    positionMm: 1000 * scatter(points),
    angleDeg: (180 / Math.PI) * rms(qs.map((x) => norm(delta(q, x)))),
    centerPx: scatter(points.map(([x, y, z]) => [(x * K.fx) / z, (y * K.fy) / z])),
  };
}
