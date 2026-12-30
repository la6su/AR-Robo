import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import {
  analyzeLive,
  brakingStats,
  measureBraking,
  measureReturn,
  saveCatchup,
} from './catchup-live.mjs';
import { replayPair } from './clock-replay.mjs';
import { stats } from './sweep-stats.mjs';

function summarize(events) {
  const metrics = brakingStats(events);
  for (const [k, v] of Object.entries(metrics)) {
    v.lower = events.filter((e) => e.delta[k] < -0.001).length;
    v.higher = events.filter((e) => e.delta[k] > 0.001).length;
  }
  return { n: events.length, metrics };
}

export function compareSoftBrake(report) {
  const original = analyzeLive(report);
  if (!original.clockPair || report.optical.softBrake)
    throw Error('Expected the original ZET braking series');
  const { frames, draws, ticks, trials, issues, hz, refError } = original;
  const rows = new Map(report.segments[0].rows.map((d) => [d.frame, d]));
  const raw = report.optical.ticks;
  // onAfterRender used toFixed(5) for draws, but the subsequent rAF
  // observer logged binary floats. Compare both on that same time grid.
  // Keep the historical ordering as a separate sensitivity check.
  const rounded = raw.map((t) => +t.toFixed(5));
  const events = original.events
    .filter((e) => e.active)
    .map((e) => {
      const { index, frame, mask, source, scheduled, gap, miss, sameLoss, sameTiming } = e;
      const pair = replayPair(e, rows, { softBrake: true, ticks: rounded });
      const { points, camera } = pair;
      const sample = (timeline) => measureBraking(measureReturn(points, camera, false, timeline, true));
      const { a, b, delta, changes } = sample(rounded);
      const strict = sample(raw);
      for (const k of Object.keys(e.b)) {
        if (strict.a[k] !== e.b[k]) throw Error('Recorded return mismatch for ' + k + ' at ' + index);
      }
      const changed = points.some((p) => Math.hypot(p.b[0] - p.a[0], p.b[1] - p.a[1]) > 0.001);
      return {
        index,
        frame,
        mask,
        source,
        scheduled,
        gap,
        miss,
        sameLoss,
        sameTiming,
        active: true,
        changed,
        ...pair,
        a,
        b,
        delta,
        changes,
        legacyTiming: { a: strict.a, b: strict.b, delta: strict.delta },
      };
    });
  if (!events.length) throw Error('No recorded adaptive returns');
  const controlled = !!original.controlled;
  const focus = controlled ? [19, 23] : [11];
  return {
    softBrake: true,
    controlled,
    focus,
    frames,
    draws,
    ticks,
    trials,
    issues,
    hz,
    refError,
    verification: { px: stats(events.map((e) => e.maxPx)), ms: stats(events.map((e) => e.maxMs)) },
    all: summarize(events),
    affected: summarize(events.filter((e) => e.changed)),
    sameLoss: summarize(events.filter((e) => e.sameLoss)),
    sameTiming: summarize(events.filter((e) => e.sameTiming)),
    legacyTiming: summarize(events.map((e) => e.legacyTiming)),
    events,
  };
}

// A live brake pair already contains both curves. Replay from the
// measured baseline to verify each submitted point, without replacing
// either series used for the metrics (including the visible WebGL path).
export function verifyLiveBrake(report) {
  const live = analyzeLive(report);
  if (!live.brakePair || report.device !== 'ZET USB WEBCAM')
    throw Error('Expected live ZET brake pairs');
  const rows = new Map(report.segments[0].rows.map((d) => [d.frame, d]));
  const baseline = (p) => ({ ...p, b: p.a });
  const displayDraws = live.jerkPair ? new Set(report.optical.tickDraws) : undefined;
  const errors = live.events
    .filter((e) => e.active)
    .map((e) => {
      const replay = replayPair(
        { ...e, points: e.points.map(baseline), camera: e.camera.map(baseline) },
        rows,
        {
          softBrake: true,
          recordedSoftBrake: !!live.jerkPair,
          displayDraws,
          compensateMotion: !!live.motionPair,
        }
      );
      const after = Math.max(
        ...replay.points.map((p, i) => Math.hypot(p.b[0] - e.points[i].b[0], p.b[1] - e.points[i].b[1]))
      );
      if (!(after < 0.001)) throw Error('Soft brake mismatch at ' + e.index);
      return { before: replay.maxPx, after, ms: replay.maxMs };
    });
  if (!errors.length) throw Error('No adaptive return to verify');
  live.verification = Object.fromEntries(
    ['before', 'after', 'ms'].map((k) => [k, stats(errors.map((e) => e[k]))])
  );
  return live;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  for (const file of process.argv.slice(2).filter((s) => s !== '--save')) {
    const report = JSON.parse(await readFile(file, 'utf8'));
    if (report.optical?.brakePair) {
      const live = verifyLiveBrake(report);
      console.log(file, {
        frames: live.frames,
        hz: live.hz,
        trials: live.trials,
        issues: live.issues,
        verified: live.verification,
      });
      const table = ({ n, metrics }) =>
        Object.fromEntries(
          (live.jerkPair
            ? ['earlyJerk', 'earlyJerk60', 'meanEarly', 'mean', 'within', 'tailJerk']
            : ['braking', 'meanTail', 'within', 'jerk', 'tailJerk']
          ).map((k) => [
            k,
            n ? [metrics[k].a.median, metrics[k].b.median].map((v) => v.toFixed(2)).join(' → ') : '–',
          ])
        );
      console.table([
        ...(live.motionPair
          ? ['movingChanged', 'continued', 'affected'].map((k) => ({
              source: k,
              n: live[k].n,
              ...table(live[k]),
            }))
          : []),
        ...(live.jerkPair
          ? [{ source: 'samePhase', n: live.samePhase.n, ...table(live.samePhase) }]
          : live.repeats.map((g) => ({ source: g.source, n: g.sameTiming.n, ...table(g.sameTiming) }))),
        ...['sameTiming', 'all'].map((k) => ({ source: k, n: live[k].n, ...table(live[k]) })),
      ]);
      if (process.argv.includes('--save')) console.log(await saveCatchup(file, live));
      continue;
    }
    const result = compareSoftBrake(report);
    console.log(file, {
      active: result.all.n,
      changed: result.affected.n,
      replayPx: result.verification.px.max,
      issues: result.issues,
    });
    const pair = (e, k) => [e.a[k], e.b[k]].map((x) => x.toFixed(3)).join(' → ');
    console.table(
      result.events
        .filter((e) => result.focus.includes(e.index))
        .map((e) => ({
          index: e.index,
          braking: pair(e, 'braking'),
          error60to120: pair(e, 'meanTail'),
          within1: pair(e, 'within'),
          peakStep: pair(e, 'jump'),
          overshoot: pair(e, 'past'),
        }))
    );
    console.table(
      ['braking', 'meanTail', 'within', 'settled', 'rafJump', 'past'].map((k) => {
        const m = result.all.metrics[k];
        return {
          k,
          lower: m.lower,
          higher: m.higher,
          medianDelta: m.delta.median,
          maxDelta: m.delta.max,
        };
      })
    );
    if (process.argv.includes('--save')) console.log(await saveCatchup(file, result));
  }
}
