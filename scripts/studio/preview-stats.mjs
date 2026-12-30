import { analyze } from './optical-stats.mjs';
import { percentile } from '../../lab/metrics.js';

export function previewStats(segment, period = 1240) {
  const { rows, side } = segment;
  const { steps, stepMs, rawMs, frames, sine, edges, times } = analyze({
    optical: { period, a: { side } },
    segments: [segment],
  });
  const first = rows[0],
    last = rows.at(-1),
    elapsed = last.media - first.media;
  const dist = (values) => [percentile(values), percentile(values, 0.95)];
  return {
    samples: rows.length,
    measuredHz: ((rows.length - 1) * 1000) / elapsed,
    presentedHz: ((last.presented - first.presented) * 1000) / elapsed,
    gapsMs: dist(rows.slice(1).map((r, i) => r.media - rows[i].media)),
    captureToExpected: dist(
      rows
        .filter((r) => Number.isFinite(r.captureTime) && Number.isFinite(r.expected))
        .map((r) => r.expected - r.captureTime)
    ),
    probeMs: times.probeMs,
    steps,
    stepMs,
    rawMs,
    frames,
    sineMs: sine.ms,
    blocksMs: sine.blocksMs,
    r2: [sine.input?.r2, sine.output?.r2],
    dx: edges.map((e) => e.dx),
    visible: rows.filter((r) => r.obs.every((p) => Number.isFinite(p.x))).length,
    valid:
      steps === 24 &&
      sine.input?.r2 > 0.9 &&
      sine.output?.r2 > 0.85 &&
      sine.ms > 0 &&
      rows.every((r) => r.obs.every((p) => Number.isFinite(p.x))),
  };
}
