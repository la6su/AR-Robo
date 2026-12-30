import { readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { percentile } from '../../lab/metrics.js';
import { createRecovery, createVisibility, revealMs } from '../../src/studio/recovery.js';
import { createMotionBrake } from '../../src/studio/motion-brake.js';
import { markerCenter, project } from './drift-stats.mjs';
import { liveRecovery, maskedForecast } from './recovery-live.mjs';

const unpack = (a) => a && { t: a.slice(0, 3), R: a.slice(3) };
const distance = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const stats = (v) => {
  const a = v.filter(Number.isFinite).sort((a, b) => a - b);
  if (!a.length) return null;
  const mid = Math.floor(a.length / 2);
  return {
    n: a.length,
    median: (a[mid] + a[a.length - 1 - mid]) / 2,
    p95: percentile(a, 0.95),
    max: a.at(-1),
  };
};
const compare = (rows, fn) =>
  Object.fromEntries(['before', 'after'].map((key) => [key, stats(rows.map((r) => fn(r, key)))]));
const controls = (report) => report.segments.filter((s) => ['move', 'finish'].includes(s.name));

// CSS opacity can change on refreshes without a WebGL submission. These
// refreshes are modelled separately and are not present in the camera log.
function fadeStudy(hz) {
  const samples = [];
  const cases = Array.from({ length: 36 }, (_, phase) => {
    const fade = createVisibility();
    const seen = { pose: true, state: 'tracking', alpha: 1 };
    fade.update(seen, -500);
    fade.update({ pose: null, state: 'lost', alpha: 0 }, -100);
    fade.update(seen, 0);
    let half,
      full,
      peak = 0,
      previous = 0;
    for (let t = (1000 * phase) / (36 * hz); t < revealMs + 100; t += 1000 / hz) {
      const alpha = fade.sample(t);
      if (!phase && t <= 120) samples.push([t, alpha]);
      peak = Math.max(peak, alpha - previous);
      if (alpha >= 0.5) half ??= t;
      if (alpha === 1) full ??= t;
      previous = alpha;
    }
    return { peak, half, full };
  });
  return {
    hz,
    samples,
    maxOpacityStep: stats(cases.map((c) => c.peak)),
    halfMs: stats(cases.map((c) => c.half)),
    fullMs: stats(cases.map((c) => c.full)),
  };
}

export function replayReturns(report) {
  const live = liveRecovery(report),
    K = report.K;
  const rows = report.segments.flatMap((s) => s.rows);
  const draws = report.segments.flatMap((s) => s.rendered);
  if (rows.some((r) => r.reappeared != null || r.earlyMs != null))
    throw Error('Use the original unbraked log');
  const brake = createMotionBrake(),
    visibility = createVisibility();
  const old = createRecovery(),
    next = createRecovery();
  const points = [],
    byFrame = new Map();
  let i = 0,
    observation;
  // Replay the logged camera and intermediate poses. No synthetic rAF updates
  // are inserted into the position comparison. Lost rows have no draw.
  for (const [j, row] of rows.entries()) {
    if (row.state === 'tracking' || row.state === 'partial') observation = row;
    const state = {
      ...row,
      pose: unpack(row.filtered),
      ageMs: row.expected - observation.expected,
      windowMs: row.window,
    };
    const adjusted = brake(
      state,
      K,
      row.expected,
      row.media,
      row.raw ? { id: row.id, pose: unpack(row.raw) } : null
    );
    if (!row.shown) {
      visibility.update(state, row.start + row.rt);
      old.update(state, K, row.start + row.rt);
      next.update(state, K, row.start + row.rt);
      continue;
    }
    const following = rows[j + 1];
    const end = following ? following.draws + (following.shown ? 0 : 1) : Infinity;
    if (draws[i]?.[4] !== row.draws) throw Error('Unmatched start of frame ' + row.frame);
    while (i < draws.length && draws[i][4] < end) {
      const [t, x, y, , id, u, v, , , opacity] = draws[i++];
      const main = id === row.draws;
      const target = unpack(row.shown),
        z = target.t[2];
      target.t = [((u - K.cx) * z) / K.fx, ((v - K.cy) * z) / K.fy, z];
      const modified = adjusted.brakeGain != null ? adjusted.pose : target;
      const visible = main ? visibility.update(state, t) : { alpha: visibility.sample(t) };
      const reset = main && visible.reappeared;
      const orig = main
        ? old.update({ ...state, pose: target, reappeared: reset }, K, t)
        : old.sample(t, target);
      const changed = main
        ? next.update({ ...adjusted, ...visible, pose: modified }, K, t)
        : next.sample(t, modified);
      const before = project(orig.t, K),
        after = project(changed.t, K);
      const prev = points.at(-1);
      const point = {
        t,
        frame: row.frame,
        state: row.state,
        main,
        opacity,
        alpha: visible.alpha,
        reset,
        brake: adjusted.brakeGain,
        before,
        after,
        oldDuration: old.duration,
        newDuration: next.duration,
        change: distance(before, after),
        baselineError: distance(before, [x, y]),
        step: {
          before: prev ? distance(before, prev.before) : 0,
          after: prev ? distance(after, prev.after) : 0,
        },
        offset: { before: distance(before, [u, v]), after: distance(after, project(modified.t, K)) },
      };
      if (main) {
        if (row.corners) {
          const ref = markerCenter(row.corners);
          point.error = { before: distance(before, ref), after: distance(after, ref) };
        }
        byFrame.set(row.frame, point);
      }
      points.push(point);
    }
  }
  if (i !== draws.length || points.some((d) => d.baselineError > 0.5))
    throw Error('Replay diverged from recorded positions');
  const predicted = points.filter((p) => p.main && p.state === 'predicted');
  const smooth = controls(report)
    .flatMap((s) => s.rows)
    .map((row) => byFrame.get(row.frame));
  const events = live.returns.map((r) => {
    const d = byFrame.get(r.frame);
    const block = points.filter((p) => p.t >= d.t && p.t < d.t + 120);
    const times = (key) => {
      const ok = block.find((p) => p.offset[key] <= 1);
      const end = block.find((p) => !(key === 'before' ? p.oldDuration : p.newDuration));
      return {
        within1: ok ? ok.t - d.t : null,
        settled: end ? end.t - d.t : null,
        peak: Math.max(...block.map((p) => p.step[key])),
      };
    };
    return {
      frame: r.frame,
      kind: r.kind,
      reset: d.reset,
      opacity: [d.opacity, d.alpha],
      step: d.step,
      markerError: d.error,
      change: d.change,
      before: times('before'),
      after: times('after'),
    };
  });
  const corrected = events.filter((r) => r.kind === 'correction');
  const focus = points.filter((p) => p.frame >= 1130 && p.frame <= 1134);
  return {
    frames: rows.length,
    draws: i,
    baselineErrorPx: stats(points.map((p) => p.baselineError)),
    smoothChangePx: stats(smooth.map((p) => p.change)),
    predictedStep: compare(predicted, (p, k) => p.step[k]),
    braked: predicted.filter((p) => p.brake != null).length,
    reappearances: events.filter((e) => e.reset).length,
    revealMs,
    refresh: [30, 60, 144].map(fadeStudy),
    firstErrorPx: compare(events, (r, k) => r.markerError[k]),
    correctedErrorPx: compare(corrected, (r, k) => r.markerError[k]),
    correctedWithin1Ms: compare(corrected, (r, k) => r[k].within1),
    correctedSettledMs: compare(corrected, (r, k) => r[k].settled),
    peak120Px: compare(corrected, (r, k) => r[k].peak),
    focus: focus.map((p) => ({
      frame: p.frame,
      dt: p.t - focus[0].t,
      step: p.step,
      offset: p.offset,
      error: p.error,
    })),
    events,
    masked: maskedForecast(controls(report), report.K),
  };
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const file = process.argv[2];
  const result = replayReturns(JSON.parse(await readFile(file, 'utf8')));
  const json = JSON.stringify(
    { source: basename(file), ...result },
    (_, v) => (typeof v === 'number' ? +v.toFixed(5) : v),
    2
  );
  if (process.argv.includes('--save')) {
    const template = await readFile(new URL('./return-plot.html', import.meta.url), 'utf8');
    await writeFile(
      join(dirname(file), 'zet-return-replay.html'),
      template.replace('/* data */ null', () => JSON.stringify(result).replaceAll('<', '\\u003c'))
    );
    await writeFile(join(dirname(file), 'zet-return-replay.json'), json + '\n');
  } else console.log(json);
}
