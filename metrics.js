import { spread, predictionMs, quaternion } from './continuity.js';

// Deliberately independent of the UI's rolling sample window. A run spans the first
// through the last qualifying timestamp, without guessing the duration of a frame.
export function createSession() {
  let first,
    previous,
    deadline,
    rawStart,
    heldStart,
    missStart,
    wasDetected = false;
  const s = {
    processed: 0,
    detected: 0,
    startupFrames: 0,
    firstDetectionMs: null,
    firstFrameId: null,
    rawMs: 0,
    longestRawMs: 0,
    holdMs: 0,
    longestHoldMs: 0,
    interruptions: 0,
    losses: 0,
    recovered: 0,
    lastRecoveryMs: null,
    predictedFrames: 0,
    fadingFrames: 0,
  };
  function record({ start, frameId, detected, state, windowMs = predictionMs }) {
    first ??= start;
    // Predicted frames do not renew the last measured pose's deadline.
    const stalled = previous != null && start > (deadline ?? previous + predictionMs);
    previous = start;
    if (detected || state === 'partial') deadline = start + windowMs;
    else if (stalled || state !== 'predicted') deadline = undefined;
    s.processed++;
    if (s.firstFrameId == null) {
      if (!detected) {
        s.startupFrames++;
        return;
      }
      s.firstFrameId = frameId;
      s.firstDetectionMs = start - first;
    }
    if (stalled || !detected) {
      if (wasDetected) {
        s.interruptions++;
        missStart = start;
      }
      s.rawMs = 0;
      rawStart = undefined;
    }
    if (state === 'partial') s.partialFrames = (s.partialFrames || 0) + 1;
    if (stalled || !(detected || state === 'predicted' || state === 'partial')) {
      if (heldStart != null) s.losses++;
      heldStart = undefined;
      s.holdMs = 0;
    }
    if (detected) {
      if (missStart != null && !stalled) {
        s.recovered++;
        s.lastRecoveryMs = start - missStart;
      }
      missStart = undefined;
      s.detected++;
      rawStart ??= start;
      s.rawMs = start - rawStart;
      s.longestRawMs = Math.max(s.longestRawMs, s.rawMs);
      heldStart ??= start;
    }
    if (state === 'predicted') s.predictedFrames++;
    if (state === 'fading') s.fadingFrames++;
    if (heldStart != null) {
      s.holdMs = start - heldStart;
      s.longestHoldMs = Math.max(s.longestHoldMs, s.holdMs);
    }
    wasDetected = detected;
  }
  return { record, read: () => ({ ...s }) };
}

export function percentile(values, p = 0.5) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  return sorted.length ? sorted[Math.ceil(sorted.length * p) - 1] : null;
}

export function profile(frames) {
  const summary = {};
  for (const field of [
    'roundtrip',
    'ms',
    'captureMs',
    'workerMs',
    'drawMs',
    'readbackMs',
    'grayMs',
    'copyMs',
    'prepareMs',
    'detectMs',
    'poseMs',
    'outputMs',
    'otherMs',
    'filterMs',
    'partialMs',
    'roiFraction',
  ]) {
    const values = frames.map((f) => f.timings?.[field] ?? f[field]);
    summary[field] = { p50: percentile(values), p95: percentile(values, 0.95) };
  }
  return summary;
}

// Compare adjacent observed samples only. A gap must not turn a reacquisition
// jump into stationary noise, and a prediction must never count as a measurement.
export function poseNoise(frames, key) {
  const measured = frames.filter((f) => f.detected);
  if (measured.length < 2) return null;
  const rms = (values) =>
    values.length ? Math.sqrt(values.reduce((s, n) => s + n * n, 0) / values.length) : null;
  const displacements = [],
    angles = [];
  for (let i = 1; i < frames.length; i++) {
    const prev = frames[i - 1],
      curr = frames[i];
    if (!prev.detected || !curr.detected || curr.start - prev.start > predictionMs) continue;
    const a = prev[key],
      b = curr[key];
    displacements.push(1000 * Math.hypot(...a.t.map((x, j) => x - b.t[j])));
    const u = quaternion(a.R),
      v = quaternion(b.R);
    const dot = Math.abs(u.reduce((s, x, j) => s + x * v[j], 0));
    angles.push((Math.acos(Math.min(1, dot)) * 360) / Math.PI);
  }
  return {
    ...spread(
      measured.map((f) => f[key]),
      measured[0].K
    ),
    stepRmsMm: rms(displacements),
    stepRmsDeg: rms(angles),
  };
}

export function jitter(frames) {
  return {
    durationMs: frames.at(-1).start - frames[0].start,
    frames: frames.length,
    hits: frames.filter((f) => f.detected).length,
    raw: poseNoise(frames, 'pose'),
    filtered: poseNoise(frames, 'displayPose'),
  };
}
