import { advanceRotation, matrix, opacity, quaternion, rotationDelta } from '../../lab/continuity.js';

// Use one wall clock for both envelopes, including ticks without a new pose.
// The first-ever detection is immediate. Later returns start on the current
// marker, even if the previous fade completed between two camera callbacks.
export const revealMs = 80;
export function createVisibility() {
  let last,
    rise,
    seen = false;
  function sample(now) {
    if (!last) return 0;
    const decay = opacity(now - last.at, last.rapid, last.windowMs);
    if (!rise) return decay;
    const u = Math.min(1, Math.max(0, (now - rise.start) / revealMs));
    if (u >= 1) {
      rise = null;
      return decay;
    }
    return Math.min(decay, rise.from + (1 - rise.from) * u * u * (3 - 2 * u));
  }
  function update(filtered, now) {
    const before = sample(now);
    if (!filtered.pose || filtered.alpha <= 0) {
      last = rise = null;
      return { alpha: 0, reappeared: false };
    }
    const observed = filtered.state === 'tracking' || filtered.state === 'partial';
    const reappeared = observed && seen && before <= 0.05;
    if (observed) {
      if (seen && before < 1 && (!rise || reappeared))
        rise = { start: now, from: before + 0.1 * (1 - before) };
      seen = true;
    }
    last = {
      at: now - (filtered.ageMs || 0),
      rapid: !observed && filtered.rapid,
      windowMs: filtered.windowMs,
    };
    return { alpha: sample(now), reappeared };
  }
  return { sample, update };
}

// Keep the residual in the image plane so a change of depth cannot drag the
// anchor sideways. Apply it only to presentation, never to prediction or ROI.
function correction(from, to, K, side, start, unbraked) {
  const [x, y, z] = from.t;
  const [u, v, w] = to.t;
  const dx = x / z - u / w;
  const dy = y / z - v / w;
  const logScale = Math.log(z / w);
  const turn = rotationDelta(quaternion(to.R), quaternion(from.R));
  const gap = Math.hypot(K.fx * dx, K.fy * dy);
  let pixels = gap;
  if (unbraked && gap > 0) {
    // If the marker continued ahead, do not pay twice for slowing down.
    // Bound the residual by the previous forecast error, keeping the first
    // correction below half a step. Never restore the old heading.
    const [a, b, c] = unbraked.t;
    const error = Math.hypot(K.fx * (a / c - u / w), K.fy * (b / c - v / w));
    pixels = Math.min(gap, Math.max((gap * 2) / 3, error));
  }
  // Compare centre, scale and orientation changes at roughly half a tag width.
  const size = Math.max(32, side || (0.08 * K.fx) / w);
  const severity = Math.max(pixels / size, Math.abs(logScale) / 2, Math.hypot(...turn) / 2);
  if (severity < 0.02) return null;
  const duration = Math.max(50, Math.min(120, Math.round(40 + 160 * severity)));
  const scale = gap ? pixels / gap : 1;
  return { start, duration, dx: dx * scale, dy: dy * scale, logScale, turn, size, pixels };
}

// Do not accelerate on provisional flow, a corrected ID or a fast rotation.
export function reliableReturn(hit, filtered) {
  return (
    !!hit &&
    !filtered.rapid &&
    hit.hamming === 0 &&
    hit.margin >= 32 &&
    hit.side >= 32 &&
    hit.pose?.rms <= 2
  );
}

function smoothstep(x) {
  const u = Math.max(0, Math.min(1, x));
  return u * u * (3 - 2 * u);
}

// Estimate the available presentation intervals, including missed ticks.
// The camera can run at 30 Hz even when the display runs at 60 or 120 Hz.
export function displayPeriod(ticks) {
  const n = Math.min(6, ticks.length - 1);
  return n > 0 ? (ticks.at(-1) - ticks.at(-1 - n)) / n : 1000 / 60;
}

// Only change the tail after a second clean observation. When the target
// itself is moving fast, leave more of the frame's travel to the target.
function planReturn(offset, next, K, now, side, mediaTime, softBrake, frameMs) {
  const { size, pixels, start, duration, dx, dy, first } = offset;
  const elapsed = now - start;
  if (elapsed < 0 || elapsed > duration * 0.55 || Math.abs(side / size - 1) > 0.15) return;
  // Delivery can bunch up two exposures. Only subtract timestamps from
  // the same clock. A missing, stalled or discontinuous PTS uses legacy timing.
  const interval =
    Number.isFinite(mediaTime) && Number.isFinite(offset.mediaTime) ? mediaTime - offset.mediaTime : NaN;
  const dt = interval >= 8 && interval <= 100 ? interval : elapsed;
  if (dt < 8) return;
  const moveX = K.fx * (next.t[0] / next.t[2] - first.t[0] / first.t[2]);
  const moveY = K.fy * (next.t[1] / next.t[2] - first.t[1] / first.t[2]);
  const travel = Math.hypot(moveX, moveY);
  const reversal = (moveX * K.fx * dx + moveY * K.fy * dy) / pixels;
  if (reversal > 0.025 * size || travel > 0.32 * size) return;
  // Express speed as widths per 33 ms, independent of the camera period.
  const moving = Math.max(0, Math.min(1, ((travel * 33) / (dt * size) - 0.04) / 0.16));
  const severity = Math.min(1, (pixels / size - 0.45) / 0.55);
  // Never move the join behind an already rendered position.
  const at = Math.max(elapsed / duration, 0.32 + 0.23 * moving);
  const end = 1 - (0.18 + 0.12 * severity) * (1 - 0.65 * moving);
  // When the accelerated tail is nearly linear, its last visible step
  // carries almost all the braking. Move a fraction of that travel earlier.
  // Fade out for gentler curves (less than 24% compression) or too little
  // time for a lead-in and two braking intervals. Full strength requires
  // half a tick of notice and a third of a tick of headroom for jitter.
  const frames = (duration * (1 - at) * end) / frameMs;
  const notice = ((at - elapsed / duration) * duration) / frameMs;
  const room = Math.min(3 * (frames - 3), 2 * notice);
  const brake = softBrake ? 0.42 * smoothstep((0.76 - end) / 0.04) * smoothstep(room) : 0;
  // Lead the join by at most half a display interval. Earlier delivery
  // cannot advance the curve, and a late confirmation never jumps.
  const onset = Math.max(elapsed / duration, at - (0.5 * frameMs) / duration);
  // Only the component that carries the target farther along the return
  // can spend some of the remaining correction. Use the exposure clock
  // for speed, never the (possibly bunched) callback interval.
  const forward = -reversal;
  const speed = (forward * 33) / (dt * size);
  // A separate display step must have shown the first pose. Do not
  // reinterpret a correction that already started on one observation.
  const follow =
    offset.compensate &&
    offset.begin != null &&
    !offset.leadLocked &&
    interval >= 8 &&
    interval <= 100 &&
    speed > 0.12 &&
    forward > 0.8 * travel
      ? {
          gain:
            offset.compensate *
            Math.min(2 / 3, (4 * forward) / pixels) *
            smoothstep((speed - 0.12) / 0.06) *
            smoothstep((forward / travel - 0.8) / 0.2),
          finish: duration * (at + (1 - at) * end),
          next: elapsed + interval,
          frameMs,
        }
      : null;
  return { at, end, brake, onset, follow };
}

// In the remaining time coordinate v, the old residual is (1-v)^1.5.
// Multiply the exponent by the same fraction as the remaining duration.
// The slope at the join stays -1.5 and 1.5*end > 1 gives zero exit speed.
function translationWeight(u, curve, original) {
  if (!curve) return original;
  const { at, end, brake, onset } = curve;
  let residual = original;
  if (u > at) {
    const v = (u - at) / (1 - at);
    if (v >= end) return 0;
    residual = 0.75 * (1 - at) ** 1.5 * (1 - v / end) ** (1.5 * end);
  }
  if (!brake || u <= onset) return residual;
  // Positive, non-increasing multiplier with zero slope at both ends.
  // The velocity stays continuous and the original deadline stays fixed.
  const finish = at + (1 - at) * end;
  return residual * (1 - brake * smoothstep((u - onset) / (finish - onset)));
}

// The third difference at ~40 ms includes the preceding display step.
// Redistribute a little of the existing translation across those steps.
// Keep the first presentation, the brake's final approach and both
// deadlines intact. No future pose or extrapolation is needed.
const maxLead = 0.035,
  crestMs = 32,
  riseMs = 24;
function planLead(offset, frameMs) {
  // Only for large, clean returns near 60 Hz. At lower refresh rates
  // there aren't enough steps, at higher rates the peak occurs earlier.
  const cadence = smoothstep((frameMs - 15) / 1.5) * smoothstep(18 - frameMs);
  return maxLead * cadence * smoothstep((offset.pixels / offset.size - 0.8) / 0.2);
}

function earlyLead(offset, ms, displayTick) {
  if (!offset.lead || ms >= offset.releaseMs) return 0;
  if (offset.begin == null) {
    if (!displayTick || ms < 0) return 0;
    // If the first tick almost coincides with the detection, waiting a
    // full 8 ms leaves too little progress by the second display tick.
    offset.begin = Math.max(ms, Math.min(crestMs - riseMs, 2 * ms));
    // max |S'''| = 60. Scale by span^3 so a late first presentation
    // cannot compress the same displacement into a much sharper impulse.
    offset.lead *= Math.min(1, Math.max(0, (crestMs - offset.begin) / riseMs)) ** 3;
  }
  if (!offset.lead || ms <= offset.begin) return 0;
  // Lock the amplitude on the first affected draw. A lead based on one
  // observation has a shorter release, so give it a smaller jerk budget.
  if (!offset.leadLocked) {
    if (!offset.curve) offset.lead /= 3;
    offset.leadLocked = true;
  }
  const x =
    ms < crestMs
      ? (ms - offset.begin) / (crestMs - offset.begin)
      : (offset.releaseMs - ms) / (offset.releaseMs - crestMs);
  // Quintic smoothstep joins with zero velocity and acceleration.
  return offset.lead * x ** 3 * (10 + x * (6 * x - 15));
}

// The measured target moves immediately. Let that step reach the display
// once, then bring the anchor closer by a fraction of its *current* residual.
// The multiplier stays positive, with no extrapolation past the target.
function followTarget(offset, ms, displayTick) {
  const follow = offset.curve?.follow;
  if (!follow) return 1;
  const { from, finish, frameMs } = follow;
  if (from == null) {
    if (displayTick) {
      // Allow one tick before the expected next exposure and at least
      // four before settling. Fade out when the display is running late.
      if (finish - ms < 4 * frameMs || follow.next - ms < frameMs + 1) offset.curve.follow = null;
      else {
        follow.from = ms;
        follow.gain *= smoothstep((1.65 - ms / frameMs) / 0.25);
      }
    }
    return 1;
  }
  if (ms <= from) return 1;
  // A new camera update arrived earlier than expected. Cancel a pending
  // adjustment, but never undo an advance that has already been shown.
  if (!follow.started && !displayTick) {
    offset.curve.follow = null;
    return 1;
  }
  follow.started = true;
  const ramp = smoothstep((ms - from) / frameMs);
  const progress = Math.min(1, (ms - from) / (finish - from));
  // A slightly convex ramp shares the extra travel with the next
  // two ticks instead of shifting the jerk to the start of braking.
  return 1 - follow.gain * ramp * progress ** 1.15;
}

// This only accepts a decoded ID for checking continuity. In particular,
// it never enables the accelerated return reserved for reliableReturn().
export function usableResume(hit) {
  return (
    !!hit &&
    (hit.hamming === 0 || hit.hamming === 1) &&
    hit.margin >= 64 &&
    hit.side >= 32 &&
    Number.isFinite(hit.pose?.rms) &&
    hit.pose.rms <= 2
  );
}

// Remember camera targets, not the displayed anchor (which may still be
// catching up). Partial observations can bridge three frames. A prediction
// alone can bridge just one. All intervals here are in exposure time.
function motionSample(last, state, pose, at, K) {
  if (!Number.isFinite(at)) return null;
  const dt = at - last?.at;
  if (!(dt >= 8 && dt <= 65)) last = null;
  const full = state === 'tracking';
  if (!full && (!last || (state !== 'partial' && state !== 'predicted'))) return null;
  const [x, y, z] = pose.t;
  const u = (K.fx * x) / z,
    v = (K.fy * y) / z;
  return {
    at,
    u,
    v,
    dt: last ? dt : 0,
    dx: last ? u - last.u : 0,
    dy: last ? v - last.v : 0,
    since: full ? at : last.since,
    missed: full ? 0 : last.missed + 1,
    predicted: !full && (state === 'predicted' || last.predicted),
  };
}

// Zero means the two image-plane velocities disagree or are too noisy.
function consistentSpeedRatio(last, next, size) {
  if (!last?.dt || !next?.dt) return 0;
  const a = Math.hypot(last.dx, last.dy),
    b = Math.hypot(next.dx, next.dy);
  if (a < Math.max(2, 0.04 * size) || Math.max(a, b) > 0.32 * size) return 0;
  const ratio = (b * last.dt) / (a * next.dt);
  return ratio >= 0.55 && ratio <= 1.6 && last.dx * next.dx + last.dy * next.dy >= 0.85 * a * b
    ? ratio
    : 0;
}

function resumeSpeedRatio(last, next, delta) {
  return delta &&
    last &&
    next &&
    last.missed > 0 &&
    last.missed <= (last.predicted ? 1 : 3) &&
    next.at - last.since <= 150 &&
    Math.abs(delta.logScale) <= 0.1 &&
    Math.hypot(...delta.turn) <= 0.22
    ? consistentSpeedRatio(last, next, delta.size)
    : 0;
}

// On fast displays show most of the new measurement immediately and the
// rest one refresh later. Taper through a short partial streak and the
// first clean frame. A new measurement always supersedes the last split.
function splitStep(motion, share, K, now, frameMs) {
  if (motion.dt < 1.65 * frameMs) return null;
  return { until: now + frameMs, dx: (-share * motion.dx) / K.fx, dy: (-share * motion.dy) / K.fy };
}

// A 30 Hz partial observation can finish a return on a 60 Hz display.
// When the next refresh would hold the same pose, spend a small part of
// the measured motion then, instead of delaying the next decoded pose.
function planIdleStep(last, next, K, now, frameMs) {
  const size = last?.side;
  if (
    !(size >= 32) ||
    !(frameMs > 0) ||
    !next ||
    next.predicted ||
    next.missed > 2 ||
    next.at - next.since > 100 ||
    next.dt > 55 ||
    next.dt < 1.65 * frameMs
  )
    return null;
  const ratio = consistentSpeedRatio(last, next, size);
  if (ratio < 0.85 || ratio > 1.15) return null;
  const travel = Math.hypot(next.dx, next.dy);
  const cosine = (next.dx * last.dx + next.dy * last.dy) / (travel * Math.hypot(last.dx, last.dy));
  if (cosine < 0.97 || travel < 0.06 * size) return null;
  // At most six milliseconds of travel or 3% of the marker width.
  const px = Math.min((6 * travel) / next.dt, 0.03 * size);
  return { K, now, frameMs, travel, px, x: next.dx / travel, y: next.dy / travel, advance: 0, ticks: 0 };
}

function idleAdvance(plan, now, dx, dy) {
  const { K, frameMs } = plan;
  if (plan.done) return;
  const age = now - plan.now;
  if (++plan.ticks === 1) {
    plan.dx = dx;
    plan.dy = dy;
    plan.first = now;
    if (age < 0 || age > 1.25 * frameMs) plan.done = true;
    return;
  }
  if (plan.ticks === 2) {
    const change = Math.hypot((dx - plan.dx) * K.fx, (dy - plan.dy) * K.fy);
    if (
      now - plan.first < frameMs * 0.6 ||
      now - plan.first > frameMs * 1.5 ||
      age > frameMs * 2.35 ||
      change > plan.travel * 0.05 ||
      Math.hypot(dx * K.fx, dy * K.fy) > plan.travel * 0.05
    ) {
      plan.done = true;
      return;
    }
    plan.advance = 0.75 * plan.px;
  } else {
    if (now - plan.first >= 1.5 * frameMs && age < 3.25 * frameMs) plan.advance = plan.px;
    plan.done = true;
  }
}

// Use spare travel on display refreshes while the camera is between
// exposures. Never increase the first displayed step or move past the
// measured target. Keep the existing rotation and depth envelopes.
function quickReturn(offset, target, weight, ms, tick) {
  const plan = offset.fast;
  if (!plan) return weight;
  if (plan.done || weight <= 0) return weight * plan.scale;
  const { K, frameMs } = plan;
  const { size, pixels, dx, dy } = offset;
  const [x, y, z] = target.t;
  const u = (K.fx * x) / z,
    v = (K.fy * y) / z;
  const tx = u - (plan.x ?? u),
    ty = v - (plan.y ?? v);
  const dt = ms - (plan.at ?? ms);
  if (dt < 0 || dt > 1.5 * frameMs) plan.done = true;
  const travel = Math.hypot(tx, ty);
  const reverse = (tx * K.fx * dx + ty * K.fy * dy) / pixels;
  // While braking, let the target carry the step when it is already
  // moving forward. Hold only the remaining residual, never increase
  // it or exceed the original curve. This preserves the deadline.
  if (
    !plan.done &&
    plan.scale < 1 &&
    ms >= offset.duration / 2 &&
    ms > plan.at &&
    travel >= 0.08 * size &&
    travel <= 0.32 * size &&
    reverse < -0.8 * travel
  ) {
    plan.scale = Math.min(1, plan.remaining / weight);
  }
  const current = weight * plan.scale;
  if (!tick) {
    plan.remaining = current;
    return current;
  }
  if (plan.at == null) {
    // The first refresh includes the initial correction. Do not spend
    // extra on that refresh or on a second one carrying another exposure.
    if (ms < 0 || ms > 1.25 * frameMs) plan.done = true;
    plan.limit = Math.min(size / 3, (1 - weight) * pixels);
  } else {
    if (plan.done || dt < 0.6 * frameMs || ms > offset.duration - frameMs || reverse > 0.025 * size) {
      plan.done = true;
      return current;
    }
    // A held target leaves room for translation. Bound it by the previous
    // step budget, a sixth of the tag, and 60% of the remaining correction.
    if (travel <= 0.035 * size) {
      const step = Math.hypot(u + K.fx * dx * current - plan.u, v + K.fy * dy * current - plan.v);
      const room = Math.max(0, plan.limit * Math.min(1, dt / frameMs) - step);
      const advance = Math.min(size / 6, room, 0.6 * current * pixels);
      plan.scale -= advance / (weight * pixels);
    }
    if (plan.scale === 1) plan.done = true;
  }
  const amount = weight * plan.scale;
  plan.remaining = amount;
  plan.at = ms;
  plan.x = u;
  plan.y = v;
  plan.u = u + K.fx * dx * amount;
  plan.v = v + K.fy * dy * amount;
  return amount;
}

export function createRecovery({
  softBrake = true,
  limitJerk = true,
  compensateMotion = true,
  resumeMotion = true,
  limitFirstStep = true,
} = {}) {
  let lastId, previous, shown, target, offset, sampledAt, motion, attitude, split, idle;
  function reset() {
    lastId = previous = shown = target = offset = sampledAt = motion = attitude = split = null;
    idle = null;
  }
  reset();

  // Called on camera updates, scheduled subframes and each display tick of a
  // correction. New camera poses move the target without extending the deadline.
  function sample(now, pose = target, displayTick = false) {
    sampledAt = now;
    target = pose;
    if (offset && now >= offset.start + offset.duration) offset = null;
    if (attitude && now >= attitude.start + attitude.duration) attitude = null;
    if (split && now >= split.until) split = null;
    if (!attitude && !offset && !split && !idle) return (shown = target);
    // Respond on the first draw. The remaining displacement eases to zero
    // with zero terminal velocity, even if no further camera samples arrive.
    const weight = attitude
      ? 0.75 * (1 - Math.max(0, (now - attitude.start) / attitude.duration)) ** 1.5
      : 0;
    let dx = 0,
      dy = 0;
    if (offset) {
      const ms = now - offset.start;
      const u = Math.max(0, ms / offset.duration);
      const position =
        (translationWeight(u, offset.curve, 0.75 * (1 - u) ** 1.5) -
          earlyLead(offset, ms, displayTick)) *
        followTarget(offset, ms, displayTick);
      const amount = quickReturn(offset, pose, position, ms, displayTick);
      dx = amount * offset.dx;
      dy = amount * offset.dy;
    } else if (split) {
      dx = split.dx;
      dy = split.dy;
    }
    const [x, y, z] = target.t;
    const depth = attitude ? z * Math.exp(weight * attitude.logScale) : z;
    shown = {
      t: [(x / z + dx) * depth, (y / z + dy) * depth, depth],
      R: attitude
        ? matrix(
            advanceRotation(
              quaternion(target.R),
              attitude.turn.map((x) => x * weight)
            )
          )
        : target.R,
    };
    if (idle) {
      // Only presentation sees the advance. Keep the unmodified pose for
      // the normal recovery calculation and its depth/rotation envelope.
      idle.base = shown;
      if (displayTick) idleAdvance(idle, now, dx, dy);
      if (idle.advance) {
        const [u, v] = shown.t;
        shown = {
          R: shown.R,
          t: [
            u + (depth * idle.x * idle.advance) / idle.K.fx,
            v + (depth * idle.y * idle.advance) / idle.K.fy,
            depth,
          ],
        };
      }
    }
    return shown;
  }

  function update(
    {
      pose,
      state,
      alpha,
      id,
      side,
      unbraked,
      reappeared,
      confirmed,
      resumeReliable,
      fastReturn,
      allowIdleStep = true,
      mediaTime,
      disableSoftBrake,
      disableJerkLimit,
      disableMotionCompensation,
    },
    K,
    now,
    frameMs = 1000 / 60
  ) {
    if (reappeared) reset();
    if (!pose || alpha <= 0) {
      reset();
      return null;
    }
    if (state === 'tracking' && id !== lastId) {
      reset();
      lastId = id;
    }
    const gap = previous === 'predicted' || previous === 'fading';
    const regained =
      (state === 'tracking' && (gap || previous === 'partial')) || (state === 'partial' && gap);
    const last = motion;
    const carry = idle;
    idle = null;
    if (state !== 'provisional' && resumeMotion) {
      motion = motionSample(last, state, pose, mediaTime, K);
      if (motion) motion.side = state === 'tracking' ? side : last?.side;
      split = null;
      if (
        !regained &&
        last?.resume &&
        (state === 'partial' || (state === 'tracking' && last.at === last.resume.at)) &&
        consistentSpeedRatio(last, motion, last.resume.size) &&
        motion.missed <= 3 &&
        motion.at - last.resume.at <= 150
      ) {
        split = splitStep(motion, 1 / 6, K, now, frameMs);
        motion.resume = last.resume;
      }
      if (limitFirstStep && allowIdleStep && !regained && !split && state === 'partial' && alpha >= 0.95)
        idle = planIdleStep(last, motion, K, now, frameMs);
    }
    if (regained && shown) {
      const delta = correction(carry?.base ?? shown, pose, K, side, now, unbraked);
      const speedRatio =
        state === 'tracking' && id != null && resumeReliable ? resumeSpeedRatio(last, motion, delta) : 0;
      if (speedRatio) {
        // Keep any running translation and its deadline. Pose solvers may
        // disagree on tilt and depth even when the centres agree perfectly.
        // Split just this step across refreshes if the display is fast enough.
        attitude = delta;
        const running = offset && now < offset.start + offset.duration;
        if (!running) {
          // Leave a little more of a braking step for the second refresh.
          let share = gap ? 0.4 : 0.25 + 0.15 * smoothstep((1 - speedRatio) / 0.2);
          // Share the distance already covered between both steps. This
          // reduces the first jump without delaying the confirmed target.
          if (carry?.advance) {
            const projection =
              (motion.dx * carry.x + motion.dy * carry.y) / (motion.dx ** 2 + motion.dy ** 2);
            share = Math.max(0, share - 0.5 * carry.advance * Math.max(0, projection));
          }
          split = splitStep(motion, share, K, now, frameMs);
          if (split) motion.resume = { at: motion.at, size: delta.size };
        }
        previous = state;
        return sample(now, pose);
      }
      attitude = offset = delta;
      if (gap && state === 'tracking' && confirmed && offset && offset.pixels > 0.45 * offset.size) {
        offset.first = pose;
        offset.mediaTime = mediaTime;
        if (
          fastReturn &&
          resumeReliable &&
          Number.isFinite(mediaTime) &&
          frameMs >= 14 &&
          frameMs <= 19 &&
          Math.abs(offset.logScale) <= 0.12 &&
          Math.hypot(...offset.turn) <= 0.35
        ) {
          offset.fast = { K, frameMs, scale: 1 };
        }
        if (softBrake && !disableSoftBrake && limitJerk && !disableJerkLimit) {
          offset.lead = planLead(offset, frameMs);
          offset.compensate = compensateMotion && !disableMotionCompensation ? offset.lead / maxLead : 0;
          offset.releaseMs = 54;
        }
      }
    } else if (offset?.first && state !== 'provisional') {
      if (state === 'tracking' && confirmed)
        offset.curve = planReturn(
          offset,
          pose,
          K,
          now,
          side,
          mediaTime,
          softBrake && !disableSoftBrake,
          frameMs
        );
      // Only a second valid observation before the crest can lengthen the
      // release. Otherwise finish early, clear of terminal braking.
      if (offset.lead) {
        if (offset.curve) offset.releaseMs += 20 * smoothstep((crestMs - (now - offset.start)) / 4);
        // A rejected second hit cancels a pending lead. Never drop one
        // already shown, which would move the anchor backwards.
        else if (!offset.leadLocked) offset.lead = 0;
      }
      offset.first = null;
    }
    if (
      offset?.fast &&
      (state === 'predicted' ||
        state === 'fading' ||
        (state === 'tracking' && (!confirmed || !resumeReliable)))
    )
      offset.fast.done = true;
    if (state !== 'provisional') previous = state;
    return sample(now, pose);
  }

  return {
    reset,
    update,
    sample,
    get active() {
      return !!(offset || attitude || split || (idle && !idle.done));
    },
    get duration() {
      return offset?.duration ?? 0;
    },
    get positionMs() {
      if (!offset) return 0;
      const { curve, duration } = offset;
      return curve ? duration * (curve.at + (1 - curve.at) * curve.end) : duration;
    },
    get shown() {
      return shown;
    },
    get target() {
      return target;
    },
    get startedAt() {
      return offset?.start;
    },
    get sampledAt() {
      return sampledAt;
    },
    get allowProvisional() {
      return previous === 'tracking' && !offset && !attitude && !split;
    },
  };
}
