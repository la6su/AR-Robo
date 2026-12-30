import { percentile } from '../../lab/metrics.js';

const dist = (values) => [
  percentile(values),
  percentile(values, 0.95),
  values.length ? Math.max(...values) : null,
];
export function summary(rows) {
  if (rows.length < 2) return null;
  const first = rows[0],
    last = rows.at(-1),
    elapsed = last.start - first.start;
  const gaps = rows.slice(1).map((r, i) => r.start - rows[i].start);
  // The tracking event timestamps the start of work. Add the round trip
  // to measure when each pose became available to the renderer.
  const ready = rows.map((r) => r.start + r.rt);
  const completedGaps = ready.slice(1).map((t, i) => t - ready[i]);
  const rolling = ready.slice(90).map((t, i) => 90000 / (t - ready[i]));
  const hits = rows.filter((r) => r.id === 0);
  const probes = rows.filter((r) => Number.isFinite(r.pixels));
  const sourceMs = last.media - first.media;
  const clips = [...new Set(rows.map((r) => r.clip))].map((clip) => {
    const f = rows.filter((r) => r.clip === clip);
    return {
      clip,
      n: f.length,
      hits: f.filter((r) => r.id === 0).length,
      timeMs: f.at(-1).start - f[0].start,
      visibleProbes: f.filter((r) => r.pixels > 0).length,
      movingJoints: f[0].joint
        .map((v, i) => f.some((r) => Math.abs(r.joint[i] - v) > 0.00001))
        .filter(Boolean).length,
    };
  });
  return {
    frames: rows.length,
    hits: hits.length,
    durationMs: elapsed,
    completedHz: ((rows.length - 1) * 1000) / (ready.at(-1) - ready[0]),
    completedGapsMs: dist(completedGaps),
    completedOver50: completedGaps.filter((t) => t > 50).length,
    rolling90Hz: rolling.length ? [Math.min(...rolling), Math.max(...rolling)] : null,
    analysisHz: ((rows.length - 1) * 1000) / elapsed,
    mediaHz: sourceMs > 0 ? ((rows.length - 1) * 1000) / sourceMs : null,
    presentedHz:
      last.presented > first.presented ? ((last.presented - first.presented) * 1000) / elapsed : null,
    rendersHz: ((last.draws - first.draws) * 1000) / elapsed,
    gapsMs: dist(gaps),
    over50: gaps.filter((d) => d > 50).length,
    over100: gaps.filter((d) => d > 100).length,
    roundtripMs: dist(rows.map((r) => r.rt)),
    rmsPx: dist(hits.map((r) => r.rms)),
    hammingMax: hits.length ? Math.max(...hits.map((r) => r.ham)) : null,
    lossCount: last.losses - first.losses,
    probes: probes.length,
    nonempty: probes.filter((r) => r.pixels > 0).length,
    paths: [...new Set(rows.map((r) => r.path))],
    clips,
  };
}
