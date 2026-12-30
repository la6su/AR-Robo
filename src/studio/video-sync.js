import { quaternion, matrix } from '../../lab/continuity.js';
// The detector samples the currently presented HTML video frame. Its display
// time and the next possible WebGL presentation share performance.now's clock.
// Extrapolate only stable image-plane motion, never the loss/hold state.
export function createVideoSync() {
  let prev,
    rate,
    refresh = 1000 / 60,
    lastTick;
  function tick(now) {
    const dt = now - lastTick;
    lastTick = now;
    if (dt >= 5 && dt <= 21) refresh = 0.8 * refresh + 0.2 * dt;
  }
  function apply(filtered, hit, K, stamp, period, now) {
    const pose = filtered.pose;
    if (!pose || !hit || filtered.state !== 'tracking' || filtered.rapid || !Number.isFinite(stamp)) {
      prev = rate = null;
      return { pose, leadMs: 0 };
    }
    const [x, y, z] = pose.t;
    const point = [(K.fx * x) / z, (K.fy * y) / z];
    const dt = stamp - prev?.stamp;
    const before = prev;
    prev = { point, stamp };
    if (!period || !(dt >= 4 && dt < 1.6 * period && dt < 85)) {
      rate = null;
      return { pose, leadMs: 0 };
    }
    const dx = (point[0] - before.point[0]) / dt,
      dy = (point[1] - before.point[1]) / dt;
    const speed = Math.hypot(dx, dy);
    const delta = speed * period;
    const old = rate;
    rate = [dx, dy];
    if (delta < 0.55 || delta > hit.side * 0.19 || now - stamp > period * 1.5) {
      rate = null;
      return { pose, leadMs: 0 };
    }
    if (!old) return { pose, leadMs: 0 };
    const agreement = (old[0] * dx + old[1] * dy) / (speed * Math.hypot(...old));
    if (agreement < 0.75) return { pose, leadMs: 0 };
    // Submit immediately. Budget one composition interval after the next
    // refresh. Never compensate the camera's full sensor-to-display delay.
    const next =
      lastTick && now - lastTick < refresh && now >= lastTick ? lastTick + refresh : now + refresh * 0.5;
    const budget = Math.max(0, Math.min(next + refresh - stamp, period, 33, (hit.side * 0.095) / speed));
    const leadMs =
      budget * Math.min(1, (delta - 0.55) / 1.5) * Math.min(1, (1.4 * Math.hypot(...old)) / speed);
    const t = [x + (leadMs * dx * z) / K.fx, y + (leadMs * dy * z) / K.fy, z];
    return { pose: { ...pose, t }, leadMs };
  }
  return { tick, apply };
}

// A separate image-plane alpha-beta filter. The state lives at exposure time,
// not at the predicted position. Only presentation receives the small lead.
export function createSmoothSync() {
  let prev,
    lastTick,
    refresh = 1000 / 60,
    horizon;
  function tick(now) {
    const dt = now - lastTick;
    lastTick = now;
    if (dt >= 5 && dt <= 21) refresh = refresh * 0.8 + dt * 0.2;
  }
  function apply(filtered, hit, K, stamp, period, now) {
    const pose = filtered.pose;
    const pass = { pose, leadMs: 0 };
    if (
      !pose ||
      !hit?.pose ||
      filtered.state !== 'tracking' ||
      filtered.rapid ||
      !period ||
      !Number.isFinite(stamp) ||
      now - stamp > 1.5 * period
    ) {
      prev = null;
      return pass;
    }
    const [x, y, z] = hit.pose.t;
    const raw = [(K.fx * x) / z, (K.fy * y) / z];
    const dt = stamp - prev?.stamp;
    const before = prev;
    prev = { raw, stamp, center: raw, v: [0, 0], count: 0 };
    if (!(dt >= 4 && dt < 2.4 * period && dt < 100)) return pass;
    // Do not turn a single late or early callback into a speed spike.
    const ms = Math.min(1.35 * period, Math.max(0.8 * period, dt));
    const step = raw.map((p, i) => p - before.raw[i]);
    if (Math.hypot(...step) > 0.14 * hit.side) return pass;
    const innovation = step.map((d, i) => d - before.v[i] * ms);
    if (Math.hypot(...innovation) > hit.side * 0.085) return pass;
    const predicted = before.center.map((p, i) => p + ms * before.v[i]);
    const residual = raw.map((p, i) => p - predicted[i]);
    const center = predicted.map((p, i) => p + 0.66 * residual[i]);
    const v = before.v.map((d, i) => d + (0.35 * residual[i]) / ms);
    const speed = Math.hypot(...v);
    prev = { raw, stamp, center, v, count: before.count + 1 };
    const next =
      lastTick && now - lastTick < refresh && now >= lastTick ? lastTick + refresh : now + refresh * 0.5;
    const budget = Math.max(0, Math.min(next + refresh - stamp, period, 33));
    horizon = horizon == null ? budget : horizon + 0.15 * (budget - horizon);
    if (prev.count < 2) return pass;
    // Blend gently back into the stationary jitter filter near rest.
    const mix = Math.min(1, Math.max(0, (speed * period - 0.2) / 1.4));
    const blend = mix * mix * (3 - 2 * mix);
    const lead = Math.min(horizon, (hit.side * 0.08) / (speed || 1));
    const depth = pose.t[2];
    const t = pose.t.slice();
    for (let i = 0; i < 2; i++) {
      // Brake when the measured displacement has already slowed down.
      const shift = v[i] * lead;
      const limit = Math.abs(step[i]) + 0.35;
      const offset = Math.max(-limit, Math.min(limit, center[i] + shift - raw[i]));
      const target = ((raw[i] + offset) * depth) / (i === 0 ? K.fx : K.fy);
      t[i] += blend * (target - t[i]);
    }
    // At 30 Hz a 60 Hz display has room for a second distinct pose. Centre
    // these two presentations on the original estimate, not ahead of it.
    const half = Math.min(0.25 * period, refresh * 0.5);
    const subframe =
      period >= 1.65 * refresh && period <= 55 && blend > 0.05
        ? v.map(
            (d, i) =>
              (Math.sign(d) * Math.min(Math.abs(d) * half, Math.abs(step[i]) * 0.32) * blend * depth) /
              (i === 0 ? K.fx : K.fy)
          )
        : null;
    return { pose: { ...pose, t }, leadMs: lead * blend, subframe };
  }
  return { tick, apply };
}

// Keep scale and tilt quiet when the marker is sliding across the view.
// Changing depth alone would displace the projected anchor, so scale all of t.
export function createDisplayPose() {
  let prev;
  return function present(synced, filtered, stamp) {
    if (!synced?.pose || filtered.state !== 'tracking' || filtered.rapid) {
      prev = null;
      return synced;
    }
    const { R, t } = synced.pose;
    let q = quaternion(R),
      z = t[2];
    const dt = stamp - prev?.stamp;
    if (dt > 0 && dt < 100) {
      const dot = q.reduce((n, x, i) => n + x * prev.q[i], 0);
      const angle = 2 * Math.acos(Math.min(1, Math.abs(dot)));
      const gain = (change, limit) => 1 - Math.exp(-dt / 105) * (1 - Math.min(1, change / limit) ** 2);
      const g = gain(angle, 0.1);
      q = q.map((v, i) => prev.q[i] * (1 - g) + v * g * Math.sign(dot || 1));
      const length = Math.hypot(...q);
      q = q.map((v) => v / length);
      z = prev.z + (z - prev.z) * gain(Math.abs(z / prev.z - 1), 0.027);
    }
    prev = { stamp, q, z };
    const scale = z / t[2];
    return {
      ...synced,
      pose: { R: matrix(q), t: t.map((x) => x * scale) },
      subframe: synced.subframe?.map((x) => x * scale),
    };
  };
}
