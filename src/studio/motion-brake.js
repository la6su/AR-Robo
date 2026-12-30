// Only shorten an extrapolation. Observations, their timestamps, and the
// velocity used by the detector and video synchronizer stay untouched.
const center = ({ t: [x, y, z] }, K) => [(K.fx * x) / z, (K.fy * y) / z];
const length = (v) => Math.hypot(...v);
const difference = (a, b) => [a[0] - b[0], a[1] - b[1]];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1];
const clamp = (x) => Math.max(0, Math.min(1, x));

export function createMotionBrake() {
  let last,
    coasting = false;
  return function brake(filtered, K, stamp, media, hit) {
    const { pose, state } = filtered;
    if (!pose) {
      last = null;
      coasting = false;
      return filtered;
    }
    if (state === 'tracking' || state === 'partial') {
      const observed = center(hit?.pose ?? pose, K);
      const id = hit?.id ?? last?.id;
      const prior = last;
      last = { origin: center(pose, K), observed, id, stamp, media, gain: 1 };
      const dt = stamp - prior?.stamp;
      const pts = media - prior?.media;
      const valid = prior && !coasting && prior.id === id && dt > 0 && dt <= 180;
      coasting = false;
      if (!valid) {
        return prior?.unbraked && id === prior.id ? { ...filtered, unbraked: prior.unbraked } : filtered;
      }
      const step = difference(observed, prior.observed);
      const useMedia = pts >= 4 && pts <= 180;
      const speed = length(step) / (useMedia ? pts : dt);
      Object.assign(last, { step, speed, compressed: useMedia && dt < 0.75 * pts });
      if (prior.speed >= 0.02) {
        const agreement = dot(step, prior.step) / (length(step) * length(prior.step) || 1);
        // Keep small turns intact. Brake from 45° to 90°, or when speed
        // has more than halved. A reversal invalidates the old heading.
        last.gain = clamp(agreement / Math.SQRT1_2) * clamp((2 * speed) / prior.speed);
      }
      return filtered;
    }
    if (!last || !last.step) {
      coasting = true;
      return filtered;
    }
    const [dx, dy] = difference(center(pose, K), last.origin);
    if (!coasting) {
      coasting = true;
      const elapsed = media - last.media;
      const travel = Math.hypot(dx, dy);
      if (dot(last.step, [dx, dy]) < 0) last.gain = 0;
      // Short and long browser callbacks can alternate even for uniform
      // camera PTS. Bound the first coast using only already delivered frames.
      if (last.compressed && elapsed >= 4 && elapsed <= 180 && travel > 1) {
        last.gain = Math.min(last.gain, (last.speed * elapsed) / travel);
      }
    }
    if (last.gain >= 1 || (!dx && !dy)) return filtered;
    last.unbraked = pose;
    const z = pose.t[2];
    const t = [
      ((last.origin[0] + last.gain * dx) * z) / K.fx,
      ((last.origin[1] + last.gain * dy) * z) / K.fy,
      z,
    ];
    return { ...filtered, pose: { ...pose, t }, brakeGain: last.gain };
  };
}
