import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { measureEarly, measureBraking, measureReturn, saveCatchup } from './catchup-live.mjs';
import { replayPair } from './clock-replay.mjs';
import { verifyLiveBrake } from './soft-brake-replay.mjs';
import { stats } from './sweep-stats.mjs';

function replay(e, rows, { ticks, tickDraws, jerkPair }, displayDraws) {
  const { index, source, mask, frame, scheduled, gap, sameTiming, sameLoss } = e;
  // Recorded B is the reference. On a jerk pair it already limits jerk,
  // so both paths must include that controller before comparing motion.
  const pair = replayPair(e, rows, {
    softBrake: true,
    recordedSoftBrake: true,
    displayDraws,
    compensateMotion: !!jerkPair,
  });
  const { points, camera } = pair;
  const [prev, first] = points;
  const i = tickDraws.findIndex((n) => n >= first.n);
  if (
    i < 1 ||
    tickDraws[i - 1] !== prev.n ||
    !Number.isFinite(first.frameMs) ||
    tickDraws[i] === first.n ||
    tickDraws[i] === rows.get(camera[1].frame).draws
  )
    throw Error('Ambiguous first presentation at ' + index);
  const prior = { ...prev, ms: ticks[i - 1] - first.at };
  const m = measureBraking(measureReturn(points, camera, false, ticks, true, tickDraws, prior));
  measureEarly(m, camera);
  for (const [k, v] of Object.entries(e.b))
    if (v !== m.a[k]) throw Error('Reference mismatch at ' + index + ' / ' + k);
  const changed = points.some((p) => Math.hypot(p.a[0] - p.b[0], p.a[1] - p.b[1]) > 0.001);
  return {
    index,
    source,
    mask,
    frame,
    scheduled,
    gap,
    sameTiming,
    sameLoss,
    ...(jerkPair ? { samePhase: e.samePhase, phaseMs: e.phaseMs } : {}),
    active: true,
    bothAdaptive: true,
    changed,
    ...pair,
    ...m,
  };
}

function summary(events) {
  const metrics = {};
  if (events.length)
    for (const key of Object.keys(events[0].a)) {
      const values = (k) => stats(events.map((e) => e[k][key]));
      metrics[key] = {
        a: values('a'),
        b: values('b'),
        delta: values('delta'),
        lower: events.filter((e) => e.delta[key] < -0.001).length,
        higher: events.filter((e) => e.delta[key] > 0.001).length,
      };
    }
  return { n: events.length, metrics };
}

export function compareJerk(report) {
  if (report.optical?.jerkPair) throw Error('Use verifyLiveBrake for measured jerk pairs');
  return compare(report);
}

export function compareTargetMotion(report) {
  if (report.optical?.motionPair) throw Error('Use verifyLiveBrake for measured motion pairs');
  if (!report.optical?.jerkPair) throw Error('Expected recorded jerk pairs');
  return compare(report);
}

function compare(report) {
  const live = verifyLiveBrake(report);
  const { trials, frames, draws, ticks, hz, issues } = live;
  const rows = new Map(report.segments[0].rows.map((d) => [d.frame, d]));
  const displayDraws = new Set(report.optical.tickDraws);
  const events = live.events
    .filter((e) => e.active)
    .map((e) => replay(e, rows, report.optical, displayDraws));
  return {
    ...(live.jerkPair
      ? {
          targetMotion: true,
          samePhase: summary(events.filter((e) => e.samePhase)),
          affected: summary(events.filter((e) => e.changed)),
        }
      : { jerkLimit: true }),
    trials,
    frames,
    draws,
    ticks,
    hz,
    issues,
    verification: { px: stats(events.map((e) => e.maxPx)), ms: stats(events.map((e) => e.maxMs)) },
    excluded: live.events
      .filter((e) => !e.active)
      .map((e) => ({ index: e.index, duration: e.points?.[1]?.duration })),
    all: summary(events),
    sameTiming: summary(events.filter((e) => e.sameTiming)),
    sameLoss: summary(events.filter((e) => e.sameLoss)),
    groups: [...new Set(events.map((e) => e.source))].map((source) => ({
      source,
      ...summary(events.filter((e) => e.source === source)),
    })),
    events,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const file = process.argv[2];
  const report = JSON.parse(await readFile(file, 'utf8'));
  const s = report.optical?.jerkPair ? compareTargetMotion(report) : compareJerk(report);
  const index = s.targetMotion ? 26 : 80;
  const focus = s.events.find((e) => e.index === index);
  const round = (x) => (Number.isFinite(x) ? +x.toFixed(3) : null);
  console.log({
    trials: s.trials,
    adaptive: s.all.n,
    sameTiming: s.sameTiming.n,
    affected: s.events.filter((e) => e.changed).map((e) => e.index),
    issues: s.issues,
    maxReplayPx: s.verification.px.max,
    maxReplayMs: s.verification.ms.max,
  });
  console.table(
    Object.entries(s.all.metrics).map(([key, v]) => ({
      key,
      ['old' + index]: round(focus?.a[key]),
      ['new' + index]: round(focus?.b[key]),
      oldMedian: round(v.a?.median),
      newMedian: round(v.b?.median),
      lower: v.lower,
      higher: v.higher,
      maxDelta: round(v.delta?.max),
    }))
  );
  if (process.argv.includes('--save')) console.log(await saveCatchup(file, s));
}
