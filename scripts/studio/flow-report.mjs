// Recompute the three optical comparisons directly from the raw rows. Pool
// transitions (not series medians). Keep independent phase estimates per run.
import { readFile } from 'node:fs/promises';
import { changes, layerStats } from './layer-stats.mjs';
import { percentile } from '../../lab/metrics.js';
import { validExposure } from './zet-exposure.mjs';

const summary = (values) => [percentile(values), percentile(values, 0.95)];
for (const path of process.argv.slice(2)) {
  const report = JSON.parse(await readFile(path, 'utf8'));
  if (!report.ended || report.error || !report.optical.flowOrder) throw Error('Incomplete test ' + path);
  if (
    report.exposure &&
    (!validExposure(report.browser, report.exposure) || report.segments.length !== 4)
  )
    throw Error('Invalid exposure test ' + path);
  const group = (s, i) => (report.exposure ? report.exposure.checks[i].mode : s.name);
  for (const name of new Set(report.segments.map(group))) {
    const segments = report.segments.filter((s, i) => group(s, i) === name);
    const rows = segments.flatMap((s) => s.rows);
    const jump = rows.filter((r) => r.phase === 'step' && r.step > 0);
    const early = jump.filter((r) => r.motion && Number.isFinite(r.earlyMs));
    const runs = segments.map((segment) => {
      const run = layerStats(report, segment);
      if (!run.stats.valid) throw Error('Invalid ' + path + ' ' + name);
      return run;
    });
    function lag(k) {
      const edges = runs.flatMap((r) => r[k].edges);
      return {
        p50p95: summary(edges.map((e) => e.ms)),
        frames: summary(edges.map((e) => e.frames)),
        phase: runs.map((r) => r[k].sine.ms),
      };
    }
    const gaps = segments.flatMap((s) => s.rows.slice(1).map((r, i) => r.start - s.rows[i].start));
    const motion = rows.filter((r) => r.phase === 'sine').slice(12, -12);
    const attitude = motion.every((r) => r.shape)
      ? [0, 1].map((k) => {
          const degrees = [],
            depth = [];
          for (let i = 1; i < motion.length; i++) {
            const [z, ...a] = motion[i - 1].shape[k],
              [w, ...b] = motion[i].shape[k];
            const trace = a.reduce((n, x, j) => n + x * b[j], 0);
            degrees.push((Math.acos(Math.max(-1, Math.min(1, (trace - 1) / 2))) * 180) / Math.PI);
            depth.push(Math.abs(w / z - 1) * 100);
          }
          return { angle95: percentile(degrees, 0.95), depthPercent95: percentile(depth, 0.95) };
        })
      : undefined;
    const result = {
      browser: report.browser,
      name,
      source: report.captureTest,
      transport:
        report.captureTest === 'av'
          ? {
              native: report.nativeCapture,
              preview: report.preview,
              matrix: [...new Set(rows.map((r) => r.av.matrix))],
              bridge: summary(rows.map((r) => r.av.bridgeMs)),
              upload: summary(rows.map((r) => r.av.uploadMs)),
              ptsToCallback: summary(rows.map((r) => r.av.hostMinusPts)),
              pipeToPose: summary(rows.map((r) => r.rt + r.av.bridgeMs)),
              missing: segments.reduce(
                (n, s) => n + s.rows.at(-1).presented - s.rows[0].presented + 1 - s.rows.length,
                0
              ),
            }
          : undefined,
      series: segments.length,
      frames: rows.length,
      hits: rows.filter((r) => r.id === 0).length,
      losses: segments.reduce((n, s) => n + s.stats.lossCount, 0),
      hz: segments.map((s) => s.stats.completedHz),
      motionRendersHz: segments.map((s) => {
        const a = s.rows.filter((r) => r.phase === 'sine').slice(12, -12);
        return ((a.at(-1).draws - a[0].draws) * 1000) / (a.at(-1).start - a[0].start);
      }),
      attitude,
      maxHold: Math.max(...rows.map((r) => r.hold)),
      maxGap: Math.max(...gaps),
      steps: runs.reduce((n, r) => n + r.total.steps, 0),
      missedSteps: runs.reduce((n, r) => n + r.stats.missedSteps, 0),
      total: lag('total'),
      video: lag('video'),
      relative: lag('relative'),
      early: early.length,
      earlySteps: runs.reduce((n, r) => n + r.stats.earlySteps, 0),
      bridges: jump.filter((r) => r.flowBridge).length,
      earlyMs: summary(early.map((r) => r.earlyMs)),
      beforeFinal: summary(early.map((r) => r.rt - r.earlyMs)),
      roundtrip: summary(rows.map((r) => r.rt)),
      smoothEarly: rows.filter((r) => r.phase === 'sine' && r.motion).length,
      smoothMisses: rows.filter((r) => r.phase === 'sine' && r.id !== 0).length,
      changeP95: [0, 1, 2].map((i) =>
        percentile(
          segments.flatMap((s) => changes(s.rows, i)),
          0.95
        )
      ),
    };
    console.log(JSON.stringify(result, (_, v) => (typeof v === 'number' ? +v.toFixed(2) : v)));
  }
}
