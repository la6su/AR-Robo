import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { createRecovery, displayPeriod } from '../../src/studio/recovery.js';
import { analyzeLive, measureReturn, returnMetrics, saveCatchup } from './catchup-live.mjs';
import { stats } from './sweep-stats.mjs';

const distance = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);

// The archived log has projection, not full 6DoF, for intermediate draws.
// In image space depth and rotation cancel out of the translation residual.
const K = { fx: 1, fy: 1 };
const pose = ([x, y]) => ({ t: [x, y, 1], R: [1, 0, 0, 0, 1, 0, 0, 0, 1] });

// Clock replay compares delivery time with media time. Braking replay
// keeps media time on both sides and changes only the translation envelope.
export function replayPair(
  e,
  rows,
  { softBrake = false, recordedSoftBrake = false, ticks, displayDraws, compensateMotion = false } = {}
) {
  const { index, frame } = e;
  const [prev, first] = e.points;
  // Later captures record the direct sample time and run the new curve.
  const recorded = first.sampledAt == null || softBrake ? 0 : 1;
  const hit = rows.get(frame),
    next = rows.get(e.camera[1].frame);
  const second = e.points.find((p) => p.n === next.draws);
  const mediaMs = next.media - hit.media;
  if (
    !second ||
    first.n !== hit.draws ||
    second.pos >= second.duration ||
    ![hit, next].every(
      (d) => d.state === 'tracking' && Number.isFinite(d.media) && Number.isFinite(d.side)
    ) ||
    !(mediaMs >= 8 && mediaMs <= 100)
  )
    throw Error('Invalid confirmation at ' + index);

  // The old logs only have the observer's callback times. Use the six
  // intervals immediately preceding confirmation, never future ticks.
  const frameMs =
    second.frameMs ?? (softBrake ? displayPeriod(ticks.filter((t) => t < second.sampledAt)) : undefined);

  // The initial weight is 0.75. This also accounts for any reduction in
  // the gap due to braking. Use the actual preceding draw for step metrics.
  const prior = pose(first.target.map((x, i) => x + (first.b[i] - x) / 0.75));
  const pair = [
    createRecovery({
      softBrake: recordedSoftBrake,
      limitJerk: compensateMotion,
      compensateMotion: false,
    }),
    createRecovery({
      softBrake: softBrake || recordedSoftBrake,
      limitJerk: !!displayDraws,
      compensateMotion,
    }),
  ];
  for (const rec of pair) {
    const seed = { pose: prior, id: 0, alpha: 1 };
    rec.update({ ...seed, state: 'tracking' }, K, prev.at);
    rec.update({ ...seed, state: 'predicted' }, K, prev.at);
  }
  let displayMs,
    maxPx = 0,
    maxMs = 0;
  const radius = distance(first.a, first.target);
  const points = e.points.map((p, i) => {
    const point = { ...p, a: p.b, old: p.pos };
    if (!i || p.start !== first.start) return point;
    // onAfterRender trails the sample by up to 0.5 ms. Invert the independent
    // fixed curve A to recover the sample time on this log's 0.1 ms grid.
    // The old adaptive curve B remains an independent check of the replay.
    const u = 1 - (distance(p.a, p.target) / radius) ** (2 / 3);
    const now = p.sampledAt ?? first.start + Math.round(u * first.duration * 10) / 10;
    const elapsed = now - first.start;
    if (
      !Number.isFinite(now) ||
      now > p.at + 0.001 ||
      (p.sampledAt == null && p.at - now > 1) ||
      (i === 1 && elapsed !== 0)
    )
      throw Error('Invalid render time at draw ' + p.n);
    const d = p === first ? hit : p === second ? next : null;
    if (p === second) displayMs = elapsed;
    const target = pose(p.target);
    const [before, after] = pair.map((rec, j) => {
      if (!d) return rec.sample(now, target, displayDraws?.has(p.n)).t;
      return rec.update(
        {
          state: 'tracking',
          id: d.id,
          alpha: 1,
          side: d.side,
          pose: target,
          confirmed: true,
          mediaTime: softBrake || j ? d.media : undefined,
        },
        K,
        now,
        d === hit ? first.frameMs : frameMs
      ).t;
    });
    maxPx = Math.max(maxPx, distance(recorded ? after : before, p.b));
    maxMs = Math.max(maxMs, Math.abs(pair[recorded].positionMs - p.pos));
    // Apply just the paired change to the original, preserving log rounding.
    if (recorded) {
      point.a = p.b.map((x, j) => x + (before[j] - after[j]));
      point.old = pair[0].positionMs;
    } else {
      point.b = p.b.map((x, j) => x + (after[j] - before[j]));
      if (!softBrake) point.pos = pair[1].positionMs;
      else if (pair[1].positionMs !== pair[0].positionMs)
        throw Error('Return deadline changed at ' + index);
    }
    point.elapsed = elapsed;
    return point;
  });
  if (!(maxPx < 0.001 && maxMs < 0.001 && displayMs > 0))
    throw Error('Adaptive replay mismatch at ' + index + ' (' + maxPx + ' px, ' + maxMs + ' ms)');
  const camera = e.camera.map((p) => {
    const d = points.find((q) => q.n === rows.get(p.frame).draws);
    if (!d || Math.abs((recorded ? d.b : d.a)[0] - p.b) > 0.001)
      throw Error('Camera mismatch at ' + p.frame);
    const delta = d.b[0] - d.a[0];
    return { ...p, a: recorded ? p.b - delta : p.b, b: recorded ? p.b : p.b + delta };
  });
  const travel = distance(first.target, second.target);
  return { points, camera, displayMs, mediaMs, travel, maxPx, maxMs, frameMs };
}

function replay(e, rows, ticks, recordedSoftBrake) {
  const { index, frame, sameGap, mask, gap, miss, scheduled, retained, speed } = e;
  const { points, camera, displayMs, mediaMs, travel, maxPx, maxMs } = replayPair(e, rows, {
    recordedSoftBrake,
  });
  const result = measureReturn(points, camera, false, ticks);
  for (const k of ['a', 'b'])
    result[k].tailChange = Math.max(...result.changes.filter((p) => p.ms >= 60).map((p) => p[k]));
  result.delta.tailChange = result.b.tailChange - result.a.tailChange;
  const samples = points.slice(1).map((p) => ({
    ms: p.ms,
    a: distance(p.a, p.target),
    b: distance(p.b, p.target),
  }));
  const best = samples.reduce((a, b) => (a.a - a.b >= b.a - b.b ? a : b));
  return {
    index,
    active: true,
    frame,
    sameGap,
    mask,
    gap,
    miss,
    scheduled,
    retained,
    speed,
    mediaMs,
    displayMs,
    travel,
    maxPx,
    maxMs,
    best,
    ...result,
    points,
    camera,
  };
}

function summary(events) {
  const count = (key, sign) => events.filter((e) => sign * e.delta[key] > 0.001).length;
  const metrics = returnMetrics(events);
  metrics.tailChange = Object.fromEntries(
    ['a', 'b', 'delta'].map((k) => [k, stats(events.map((e) => e[k].tailChange))])
  );
  for (const key of Object.keys(metrics)) {
    metrics[key].lower = count(key, -1);
    metrics[key].higher = count(key, 1);
  }
  return { n: events.length, metrics };
}

export function compareClocks(report) {
  if (report.optical?.clockPair || report.optical?.brakePair)
    throw Error('Use catchup-live.mjs for directly measured pairs');
  const live = analyzeLive(report);
  const { issues, trials, frames, draws, ticks, hz, refError } = live;
  const rows = new Map(report.segments[0].rows.map((d) => [d.frame, d]));
  const events = live.events
    .filter((e) => e.active)
    .map((e) => replay(e, rows, report.optical.ticks, report.optical.softBrake));
  if (!events.length) throw Error('No adaptive returns');
  return {
    splitClock: true,
    trials,
    frames,
    draws,
    ticks,
    hz,
    issues,
    refError,
    returns: live.events.filter((e) => e.frame != null).length,
    verification: { px: stats(events.map((e) => e.maxPx)), ms: stats(events.map((e) => e.maxMs)) },
    all: summary(events),
    matched: summary(events.filter((e) => e.sameGap)),
    groups: [0, 133, 233].map((mask) => ({ mask, ...summary(events.filter((e) => e.mask === mask)) })),
    events,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const file = process.argv[2];
  const s = compareClocks(JSON.parse(await readFile(file, 'utf8')));
  console.log({
    trials: s.trials,
    returns: s.returns,
    adaptive: s.all.n,
    maxReplayPx: s.verification.px.max,
    issues: s.issues,
  });
  const focus = s.events.find((e) => e.index === 52);
  if (focus) {
    console.log({
      index: focus.index,
      mediaMs: focus.mediaMs,
      displayMs: focus.displayMs,
      best: focus.best,
    });
    console.table(
      [focus.a, focus.b, focus.delta].map((o) =>
        Object.fromEntries(Object.entries(o).map(([k, v]) => [k, v == null ? null : +v.toFixed(3)]))
      )
    );
  }
  console.table(
    Object.entries(s.all.metrics).map(([key, m]) => ({
      key,
      old: m.a?.median,
      current: m.b?.median,
      lower: m.lower,
      higher: m.higher,
      minDelta: m.delta?.min,
      maxDelta: m.delta?.max,
    }))
  );
  if (process.argv.includes('--save')) console.log(await saveCatchup(file, s));
}
