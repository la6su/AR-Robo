import { analyze } from './optical-stats.mjs';
import { percentile } from '../../lab/metrics.js';

export function layerSignals(r) {
  const [left, right] = r.obs;
  return [left.redX, right.redX, right.tealX];
}

export function validCapture(report, segment) {
  const { width, height, frameRate } = segment.settings ?? {};
  const { rows } = segment;
  if (
    width !== 1280 ||
    height !== 720 ||
    !(Math.abs(frameRate - 30) < 0.1) ||
    !rows.length ||
    segment.name !== 'steady' ||
    report.analysisSize?.join('x') !== '800x450' ||
    !rows.every((r) => r.display && r.steady && r.flow && r.input === 'Y' && r.format === 'NV12')
  )
    return false;
  const hz = ((rows.length - 1) * 1000) / (rows.at(-1).start - rows[0].start);
  if (!(hz >= 29.5 && hz <= 30.5)) return false;
  if (report.captureTest === 'reference')
    return rows.every((r) => r.path === 'video' && r.background === 'native');
  if (report.captureTest !== 'av') return false;
  const c = report.nativeCapture;
  return (
    c?.code === 0 &&
    !c.error &&
    c.active === '1280x720/420v' &&
    c.output === c.active &&
    rows.every(
      (r, i) =>
        r.path === 'av' &&
        r.background === 'nv12-webgl' &&
        Number.isFinite(r.av?.uploadMs) &&
        Number.isFinite(r.av?.bridgeMs) &&
        Number.isInteger(r.presented) &&
        r.presented >= 1 &&
        r.presented <= c.received &&
        (!i || r.presented > rows[i - 1].presented)
    )
  );
}

// Use the same exposure for all three positions. Compare individual transitions
// before taking percentiles. Subtracting separately aggregated medians is biased.
export function layerStats(report, segment) {
  function pair(i, j) {
    const rows = segment.rows.map((r) => {
      const v = layerSignals(r);
      return { ...r, obs: [{ x: v[i] }, { x: v[j], colorX: j === 2 ? r.obs[1].colorX : null }] };
    });
    return analyze({ ...report, segments: [{ rows }] });
  }
  const total = pair(0, 2),
    video = pair(0, 1),
    relative = pair(1, 2);
  const mid = (report.optical.a.x + report.optical.b.x) / 2;
  const rows = segment.rows;
  const duplicate = rows.filter((r) => r.tag != null && r.tag >= mid).length;
  const led = rows.filter((r) => r.leadMs > 0);
  // Both positions are observed in the right panel. Remove the fixed offset
  // between the artwork's colored centroid and the two marks, not the motion.
  const wave = rows.filter((r) => r.phase === 'sine');
  const offsets = wave
    .filter((r) => r.media - wave[0].media >= 400 && wave.at(-1).media - r.media >= 400)
    .map((r) => r.obs[1])
    .filter((o) => Number.isFinite(o.redX) && Number.isFinite(o.tealX))
    .map((o) => o.tealX - o.redX);
  const center = percentile(offsets);
  const deviation = offsets.map((x) => Math.abs(x - center));
  const modeOk =
    segment.name === 'paired'
      ? rows.every((r) => ['bitmaprenderer', 'frame', '2d'].includes(r.background))
      : ['raw', 'sync', 'flow', 'steady'].includes(segment.name) &&
        (report.captureTest
          ? validCapture(report, segment)
          : rows.every((r) => r.background === 'native'));
  const steps = rows.filter((r) => r.phase === 'step' && r.step > 0);
  const early = steps.filter((r) => r.motion && Number.isFinite(r.earlyMs));
  const flow = ['flow', 'steady'].includes(segment.name);
  const valid =
    modeOk &&
    (segment.name === 'sync' || flow ? led.some((r) => r.phase === 'sine') : led.length === 0) &&
    (!report.optical.flowOrder ||
      rows.every(
        (r) =>
          r.flow === flow &&
          !!r.steady === (segment.name === 'steady') &&
          (!flow || Number.isFinite(r.flowMs))
      )) &&
    duplicate === 0 &&
    [video, total, relative].every(
      (a) => a.steps === 24 && a.sine.input?.r2 > 0.85 && a.sine.output?.r2 > 0.85
    );
  const compact = (r) => ({
    stepMs: r.stepMs,
    rawMs: r.rawMs,
    frames: r.frames,
    sineMs: r.sine.ms,
    blocksMs: r.sine.blocksMs,
    steps: r.steps,
    r2: r.sine.output?.r2,
  });
  const visible = rows.filter((r) => layerSignals(r).every(Number.isFinite)).length;
  return {
    total,
    video,
    relative,
    stats: {
      name: segment.name,
      video: compact(video),
      ray: compact(total),
      relative: compact(relative),
      absOffsetMs: percentile(relative.edges.map((e) => Math.abs(e.ms))),
      motionOffsetPx: [percentile(deviation), percentile(deviation, 0.95)],
      missedSteps: total.edges.filter((e) => e.missed).length,
      ...(report.optical.flowOrder
        ? {
            incrementP95: percentile(changes(rows, 2), 0.95),
            earlySteps: new Set(early.map((r) => r.step)).size,
            earlyCount: early.length,
            flowBridges: steps.filter((r) => r.flowBridge).length,
            earlyMs: percentile(early.map((r) => r.earlyMs)),
            beforeFinalMs: percentile(early.map((r) => r.rt - r.earlyMs)),
            flowMs: percentile(rows.map((r) => r.flowMs)),
          }
        : {}),
      cleanStepMs: percentile(total.edges.filter((e) => !e.missed).map((e) => e.ms)),
      duplicate,
      visible,
      leadCount: led.length,
      leadMs: percentile(led.map((r) => r.leadMs)),
      background: [...new Set(rows.map((r) => r.background))],
      valid: valid && visible >= 0.98 * rows.length,
    },
  };
}

export function changes(rows, index) {
  const phase = rows.filter((r) => r.phase === 'sine');
  const changes = [];
  // A change in the horizontal increment over consecutive camera intervals.
  // Omit pauses, split timestamps, and start/stop transients.
  for (let i = 2; i < phase.length; i++) {
    const [a, b, c] = phase.slice(i - 2, i + 1);
    if (a.media - phase[0].media < 400 || phase.at(-1).media - c.media < 400) continue;
    const t = b.media - a.media,
      u = c.media - b.media;
    const [x, y, z] = [a, b, c].map((r) => layerSignals(r)[index]);
    if (t >= 25 && t <= 42 && u >= 25 && u <= 42 && [x, y, z].every(Number.isFinite))
      changes.push((Math.abs((z - y) / u - (y - x) / t) * 1000) / 30);
  }
  return changes;
}
