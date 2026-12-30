import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { basename } from 'node:path';
import {
  brakingGate,
  brakingSchedule,
  catchupSchedule,
  softBrakeSchedule,
  jerkSchedule,
  targetSchedule,
  responseSchedule,
  resumeSchedule,
} from './zet-sweep.js';
import { inspectSweep, crossing, stats } from './sweep-stats.mjs';

const versions = ['a', 'b'];
const pair = (f) => Object.fromEntries(versions.map((k) => [k, f(k)]));
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const difference = (p) => p.slice(1).map(([x, y], i) => [x - p[i][0], y - p[i][1]]);
const peak = (values) => Math.max(0, ...values.map((v) => Math.hypot(...v)));
const errors = (arr, k) => arr.map((p) => Math.abs(p[k] - p.source));
function motion(draws, k, changes) {
  const d = difference(draws.map((p) => p[k]));
  const second = difference(d);
  if (changes)
    second.forEach((v, i) => {
      changes[i][k] = Math.hypot(...v);
      if (changes[i].braking)
        changes[i].braking[k] = Math.max(0, Math.hypot(...d[i]) - Math.hypot(...d[i + 1]));
    });
  return { jump: peak(d), change: peak(second) };
}
export function averageError(points, k, from = 0, to = 120) {
  const err = errors(points, k);
  let sum = 0;
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1].ms,
      b = points[i].ms;
    if (a >= to) break;
    if (b <= from) continue;
    const dt = Math.min(to, b) - a,
      skip = Math.max(0, from - a);
    sum += (dt - skip) * (err[i - 1] + (0.5 * (dt + skip) * (err[i] - err[i - 1])) / (b - a));
  }
  return sum / (to - from);
}
function drawPoint(row, baseline, t0) {
  const [at, n, x, y, u, v, tx, ty, start, duration, pos, otherStart, otherDuration, otherPos, alpha] =
    row;
  if (![x, y, u, v, tx, ty].every(Number.isFinite) || start !== otherStart || duration !== otherDuration)
    throw Error('Missing draw pair ' + n);
  const current = [x, y],
    other = [u, v];
  const a = baseline ? current : other,
    b = baseline ? other : current;
  return {
    at,
    ms: at - t0,
    sampledAt: row[15],
    ...(row.length > 16 ? { frameMs: row[16] } : {}),
    n,
    a,
    b,
    target: [tx, ty],
    start,
    duration,
    alpha,
    pos: baseline ? otherPos : pos,
    old: baseline ? pos : otherPos,
  };
}

export function inspectLive(report) {
  const { optical } = report;
  if (optical.motionPair && !optical.jerkPair) throw Error('Expected jerk limit in both motion arms');
  if (optical.jerkPair && (!optical.brakePair || report.device !== 'ZET USB WEBCAM'))
    throw Error('Expected ZET jerk pair');
  if (optical.rangeVersion !== 'catchup' || !optical.draws?.length || !optical.ticks?.length)
    throw Error('Not a catch-up run');
  if ((optical.clockPair || optical.brakePair) && optical.returnClock !== 'media')
    throw Error('Missing clock pair timestamps');
  if (
    optical.brakePair &&
    (!optical.softBrake ||
      optical.clockPair ||
      optical.controlled ||
      optical.tickDraws?.length !== optical.ticks.length)
  )
    throw Error('Missing simultaneous brake pair');
  // The first motion recording was closed by a process that still had
  // the #80 schedule loaded. Retry only that post-capture order check
  // against the complete motion plan, keeping the raw file intact.
  const retryOrder =
    optical.motionPair && report.error === 'Неполный замер разворотов · Unexpected condition order';
  const { samples, mid, table } = inspectSweep(
    retryOrder ? { ...report, error: undefined } : report,
    optical.resumePair
      ? resumeSchedule()
      : optical.naturalMotion
        ? responseSchedule()
        : optical.motionPair
          ? targetSchedule()
          : optical.jerkPair
            ? jerkSchedule()
            : optical.brakePair
              ? softBrakeSchedule()
              : optical.clockPair
                ? brakingSchedule(optical.controlled)
                : catchupSchedule()
  );
  const rows = report.segments[0].rows;
  const points = rows.map((d, i) => ({
    ...samples[i],
    ...d,
    source: samples[i].source,
    a: d.baseline ? d.anchorX : d.otherX,
    b: d.baseline ? d.otherX : d.anchorX,
  }));
  const drawById = new Map(optical.draws.map((d, i) => [d[1], i]));
  const findDraw = (p) => optical.draws[drawById.get(p.draws)];
  if (
    optical.draws.some(
      (d, i, all) =>
        (optical.returnClock === 'media'
          ? d.length !== (optical.softBrake ? 17 : 16) ||
            !Number.isFinite(d[15]) ||
            d[15] > d[0] ||
            (optical.softBrake && !(Number.isFinite(d[16]) && d[16] > 0))
          : d.length !== 15) ||
        !Number.isFinite(d[0]) ||
        (i && (d[1] !== all[i - 1][1] + 1 || d[0] <= all[i - 1][0]))
    ) ||
    optical.ticks.some((v, i, a) => !Number.isFinite(v) || (i && v <= a[i - 1]))
  )
    throw Error('Incomplete render timeline');
  if (optical.brakePair) {
    // The observer records the actual last submission. A timestamp tie
    // alone does not determine the order of callbacks in a browser frame.
    let previous = -1;
    for (const [i, n] of optical.tickDraws.entries()) {
      const j = n == null ? -1 : drawById.get(n);
      if (
        j == null ||
        j < previous ||
        optical.draws[j]?.[0] > optical.ticks[i] ||
        optical.draws[j + 1]?.[0] < optical.ticks[i]
      )
        throw Error('Invalid render counter at tick ' + i);
      previous = j;
    }
  }
  for (const p of points) {
    if (p.phase !== 'run' || p.alpha <= 0) continue;
    const draw = findDraw(p);
    if (
      !draw ||
      ![p.a, p.b, draw[2], draw[4]].every(Number.isFinite) ||
      Math.abs(draw[2] - p.anchorX) > 0.001 ||
      Math.abs(draw[4] - p.otherX) > 0.001
    )
      throw Error('Draw mismatch at ' + p.frame);
  }
  const trials = optical.trials.map((t) => {
    if (optical.clockPair || optical.brakePair) {
      const gate = brakingGate(optical.brakePair ? 52 : t.source);
      const controlled = optical.brakePair
        ? !optical.naturalMotion && t.source !== 11
        : optical.controlled;
      for (const p of points.filter((p) => p.phase === 'run' && p.step === t.index)) {
        if (!controlled) {
          if (p.control != null) throw Error('Unexpected control in natural measurement');
          continue;
        }
        const c = p.control;
        if (!c) throw Error('Missing control observation at ' + p.frame);
        const expected = gate(c.detected, p.media);
        if (
          c.disableHold !== expected.disableHold ||
          c.withheld !== expected.withheld ||
          c.delayMs !== expected.delayMs ||
          (p.id ?? null) !== (expected.withheld ? null : c.detected) ||
          (c.disableHold && p.retainedMs > 0) ||
          (c.delayMs && p.rt < c.delayMs)
        )
          throw Error('Control mismatch at ' + p.frame);
      }
    }
    const all = points.filter((p) => p.phase === 'run' && p.step === t.index && p.start >= t.begin - 80);
    const zero = crossing(all, 'source', 1, mid);
    const seq = all.map((p) => ({ ...p, t: p.media - zero }));
    const shutter = seq.filter((p) => p.flag >= 0.015);
    const center = seq.filter((p) => p.t >= -130 && p.t <= 140);
    const misses = center.filter((p) => p.id == null);
    const lost = misses.length ? misses.reduce((a, b) => (Math.abs(a.t) < Math.abs(b.t) ? a : b)) : null;
    const ret = lost && seq.find((p) => p.media > lost.media && p.id === 0);
    let j = seq.indexOf(ret);
    while (j > 0 && seq[j - 1].id == null) j--;
    const miss = ret ? seq.slice(j, seq.indexOf(ret)) : [];
    const event =
      ret && seq[j - 1]
        ? {
            gap: ret.media - seq[j - 1].media,
            miss: miss.length,
            flow: miss.some((p) => p.flowBridge),
            retained: miss.some((p) => p.retainedMs > 0),
            frame: ret.frame,
            alpha: ret.alpha,
            delay: ret.t,
            sameGap:
              miss.length === 8 &&
              Math.abs(ret.media - seq[j - 1].media - 300) <= 2 &&
              miss[0].flowBridge &&
              miss.slice(1).every((p) => p.retainedMs > 0 && ['predicted', 'fading'].includes(p.state)),
          }
        : null;
    return { t, seq, zero, shutter, event, ret, miss };
  });
  return { trials, mid, table, points, drawById, findDraw };
}

// Separate the draws submitted to WebGL from the last submission seen at
// each animation callback. Neither is guaranteed to reach panel scan-out.
function recovery(run, ctx, report) {
  const { t, seq, ret, event } = run;
  const { drawById, findDraw } = ctx;
  const { draws, ticks } = report.optical;
  const idx = drawById.get(ret.draws);
  if (!idx) throw Error('Missing draw for ' + ret.frame);
  const start = draws[idx][0];
  let end = idx;
  while (end < draws.length && draws[end][0] - start < 145) end++;
  const pairClocks = report.optical.clockPair || report.optical.brakePair;
  let i = seq.indexOf(ret);
  let j = i;
  while (j < seq.length && findDraw(seq[j])?.[0] - start < 120) j++;
  if (report.optical.brakePair) {
    // Include both interpolation endpoints even if a camera callback
    // arrives later than the final animation tick of the braking window.
    const lastTick = ticks.findIndex((t) => t > start + 140);
    if (lastTick < 0 || !seq[j]) throw Error('Incomplete return timeline');
    end = Math.max(end, drawById.get(seq[j].draws), drawById.get(report.optical.tickDraws[lastTick]));
  }
  const points = draws.slice(idx - 1, end + 1).map((d) => drawPoint(d, t.baseline, start));
  const initial = points[1].start;
  if (!pairClocks && points.some((p) => p.old !== p.duration)) throw Error('Adaptive baseline');
  const camera = seq.slice(i, j + 1).map((p) => ({
    ms: findDraw(p)[0] - start,
    frame: p.frame,
    id: p.id ?? null,
    a: p.a,
    b: p.b,
    source: p.source,
  }));
  if (camera.at(-1).ms < 120 || camera.some((p) => ![p.a, p.b, p.source].every(Number.isFinite)))
    throw Error('Missing targets');
  const interrupted = camera.slice(1).some((p) => p.ms < 120 && p.id == null);
  const active = points.some((p) => p.start === initial && (p.pos < p.duration || p.old < p.duration));
  if (active && interrupted) throw Error('Interrupted correction');
  let priorTick;
  if (report.optical.brakePair) {
    const ids = report.optical.tickDraws;
    const prior = ids.findIndex((n) => n >= ret.draws) - 1;
    if (prior < 0 || !drawById.has(ids[prior])) throw Error('Missing pre-return tick');
    priorTick = drawPoint(draws[drawById.get(ids[prior])], t.baseline, start);
    priorTick.ms = ticks[prior] - start;
  }
  const { a, b, delta, changes } = measureReturn(
    points,
    camera,
    interrupted,
    ticks,
    pairClocks,
    report.optical.tickDraws,
    priorTick
  );
  if (report.optical.brakePair && active) {
    if (points.some((p) => p.old !== p.pos) || Math.abs(a.step - b.step) > 0.001)
      throw Error('Unmatched initial poses or deadlines');
    event.changed = points.some((p) => dist(p.a, p.b) > 0.001);
    if (report.optical.jerkPair) {
      measureEarly({ a, b, delta, changes }, camera);
      const i = report.optical.tickDraws.findIndex((n) => n >= ret.draws);
      event.phaseMs = ticks[i] - start;
    }
  }
  if (report.optical.motionPair) {
    event.reappeared = ret.returned;
    if (!active) {
      if (points.some((p) => dist(p.a, p.b) > 0.001)) throw Error('Unexpected non-adaptive difference');
      measureBraking({ a, b, delta, changes });
      measureEarly({ a, b, delta, changes }, camera);
      event.changes = changes;
      event.changed = false;
    }
    const tail = changes.find((p) => p.ms >= 60 && p.jerk?.b === b.tailJerk);
    event.tailPeakMs = tail.ms;
    const tick = ticks.findIndex((ms) => ms - start === tail.ms);
    event.tailAlpha = draws[drawById.get(report.optical.tickDraws[tick])][14];
  }
  return {
    ...event,
    active,
    interrupted,
    a,
    b,
    delta,
    camera,
    points,
    ...(pairClocks && active
      ? brakingMetrics({ a, b, delta, changes, points, seq, ret, miss: run.miss, t })
      : {}),
    ...measureScreen(seq, event),
  };
}

function brakingMetrics({ a, b, delta, changes, points, seq, ret, miss, t }) {
  const first = points[1],
    next = seq[seq.indexOf(ret) + 1];
  const second = points.find((p) => p.n === next.draws);
  if (
    !second ||
    second.start !== first.start ||
    next.id !== 0 ||
    Math.min(second.pos, second.old) >= second.duration
  )
    throw Error('Missing second confirmation');
  const displayMs = second.sampledAt - first.sampledAt,
    mediaMs = next.media - ret.media;
  if (!(displayMs > 0 && mediaMs >= 8 && mediaMs <= 100)) throw Error('Invalid clock intervals');
  const travel = dist(first.target, second.target);
  measureBraking({ a, b, delta, changes });
  const delayed = [52, 19, 23, 26, 80].includes(t.source);
  const renderGap = { 11: 27.7, 19: 10.8, 23: 10.1, 26: 9, 52: 9.7, 57: 27.7, 80: 8.5 }[t.source];
  const sameLoss =
    miss.length === (delayed ? 8 : 7) &&
    Math.abs(ret.media - seq[seq.indexOf(ret) - miss.length - 1].media - (delayed ? 300 : 266.67)) <=
      2 &&
    (t.source === 26 ? miss[0].state === 'partial' && !miss[0].flowBridge : miss[0].flowBridge) &&
    miss
      .slice(1)
      .every(
        (p) =>
          p.retainedMs > 0 === ![26, 57].includes(t.source) && ['predicted', 'fading'].includes(p.state)
      );
  const sameTiming =
    sameLoss &&
    Math.abs(displayMs - renderGap) <= 3 &&
    Math.abs(mediaMs - ([26, 80].includes(t.source) ? 33 : 33.33)) <= 2;
  return {
    mediaMs,
    displayMs,
    travel,
    sameLoss,
    sameTiming,
    changes,
    bothAdaptive: second.old < second.duration && second.pos < second.duration,
  };
}

export function measureEarly(m, camera) {
  const early = m.changes.filter((p) => p.jerk && p.ms >= 30 && p.ms < 60);
  if (!early.length) throw Error('Missing early ticks');
  for (const k of versions) {
    const v = m[k];
    v.earlyJerk = Math.max(...early.map((p) => p.jerk[k]));
    v.earlyJerk60 = Math.max(...early.map((p) => p.jerk60[k]));
    v.meanFirst = averageError(camera, k, 0, 30);
    v.meanEarly = averageError(camera, k, 30, 60);
  }
  for (const key of ['earlyJerk', 'earlyJerk60', 'meanFirst', 'meanEarly'])
    m.delta[key] = m.b[key] - m.a[key];
}

export function measureBraking(result) {
  const { a, b, delta, changes } = result;
  const tail = changes.filter((p) => p.ms >= 60);
  if (tail.length < 3 || tail.at(-1).ms < 140) throw Error('Incomplete braking ticks');
  for (const [k, v] of [
    ['a', a],
    ['b', b],
  ]) {
    v.tailChange = Math.max(...tail.map((p) => p[k]));
    v.tailAt = tail.find((p) => p[k] === v.tailChange).ms;
    v.braking = Math.max(...tail.map((p) => p.braking[k]));
  }
  delta.braking = b.braking - a.braking;
  delta.tailChange = b.tailChange - a.tailChange;
  delta.tailAt = b.tailAt - a.tailAt;
  return result;
}

// A smaller drop in step length need not imply smoother acceleration.
// Compare the vector third difference at the same recorded ticks. Also
// compensate for uneven intervals with divided differences scaled to 60 Hz.
function jerkMetrics(displayed, changes, k) {
  let values = displayed.map((p) => p[k]),
    timed = values;
  for (let order = 1; order <= 3; order++) {
    values = difference(values);
    timed = difference(timed).map((v, i) => {
      const dt = displayed[i + order].ms - displayed[i].ms;
      if (!(dt > 0)) throw Error('Non-monotone tick times');
      return v.map((d) => (d * order * (1000 / 60)) / dt);
    });
  }
  const series = changes.slice(1);
  if (!series.length || series.at(-1).ms < 140) throw Error('Incomplete jerk window');
  series.forEach((p, i) => {
    p.jerk ??= {};
    p.jerk[k] = Math.hypot(...values[i]);
    p.jerk60 ??= {};
    p.jerk60[k] = Math.hypot(...timed[i]);
  });
  const tail = series.findIndex((p) => p.ms >= 60);
  const jerk = peak(values);
  return {
    jerk,
    jerkAt: series.find((p) => p.jerk[k] === jerk).ms,
    tailJerk: peak(values.slice(tail)),
    jerk60: peak(timed),
    tailJerk60: peak(timed.slice(tail)),
  };
}

export function measureReturn(
  points,
  camera,
  interrupted,
  ticks,
  pairClocks = false,
  tickDraws,
  priorTick
) {
  const { start: initial, at: start } = points[1];
  const submitted = points.filter((p, i) => i === 0 || p.ms < 120 || points[i - 1].ms < 120);
  const displayed = [priorTick ?? points[0]];
  for (const [i, at] of ticks.entries()) {
    if (at < start || (tickDraws && tickDraws[i] < points[1].n)) continue;
    const last = points.findLast((p) => (tickDraws ? p.n <= tickDraws[i] : p.at <= at));
    if (last) displayed.push({ ...last, ms: at - start });
    if (at > start + 140) break;
  }
  const changes = displayed.slice(2).map((p) => ({ ms: p.ms, ...(pairClocks ? { braking: {} } : {}) }));
  const data = pair((k) => {
    const target = (p) => dist(p[k], p.target);
    const continuous = !interrupted && initial != null;
    const within = continuous ? points.slice(1).find((p) => target(p) <= 1) : null;
    const exact = continuous ? points.slice(1).find((p) => target(p) < 0.001) : null;
    const near = camera.filter((p) => p.ms >= 60 && p.ms < 120).at(-1);
    const position = k === 'a' ? 'old' : 'pos';
    const early = points.find((p) => p.start === initial && p[position] < p.duration);
    const raf = motion(displayed, k, changes);
    return {
      within: within ? within.ms : null,
      settled: exact ? exact.ms : null,
      duration: early ? early[position] : points[1].duration,
      mean: averageError(camera, k),
      ...(pairClocks ? { meanTail: averageError(camera, k, 60) } : {}),
      first: Math.abs(camera[0][k] - camera[0].source),
      late: near ? Math.abs(near[k] - near.source) : null,
      step: dist(submitted[0][k], submitted[1][k]),
      ...motion(submitted, k),
      rafJump: raf.jump,
      rafChange: raf.change,
      ...(priorTick ? jerkMetrics(displayed, changes, k) : {}),
      past: Math.max(0, ...camera.map((p) => p.source - p[k])),
    };
  });
  const delta = Object.fromEntries(
    Object.keys(data.a).map((k) => [
      k,
      data.a[k] == null || data.b[k] == null ? null : data.b[k] - data.a[k],
    ])
  );
  return { ...data, delta, changes };
}

function measureScreen(seq, event) {
  // An optical check on the actually visible version only. The extra trip
  // through the camera is common to the red video echo and the silhouette.
  const optical = seq
    .filter((p) => p.t >= event.delay - 4 && p.t <= event.delay + 385)
    .map((p) => ({ ms: p.t - event.delay, ray: p.ray, video: p.video }));
  const stable = (threshold) => {
    const inside = (p) =>
      Number.isFinite(p.video) && Number.isFinite(p.ray) && Math.abs(p.video - p.ray) <= threshold;
    const match = optical.find(
      (p, i) =>
        i > 0 &&
        i + 2 < optical.length &&
        optical.slice(i, i + 3).every(inside) &&
        optical[i + 2].ms - p.ms < 85
    );
    return match?.ms ?? null;
  };
  const window = optical.filter((p) => p.ms >= 55 && p.ms <= 320);
  const screenStep =
    window.length >= 6 &&
    window.every((p, i) => Number.isFinite(p.ray) && (!i || p.ms - window[i - 1].ms <= 45))
      ? Math.max(...window.slice(1).map((p, i) => Math.abs(p.ray - window[i].ray)))
      : null;
  return {
    screen: { within5: stable(5), within3: stable(3), step: screenStep },
    optical,
  };
}
export function returnMetrics(items) {
  return Object.fromEntries(
    [
      'within',
      'duration',
      'first',
      'late',
      'mean',
      'step',
      'jump',
      'change',
      'rafJump',
      'rafChange',
      'past',
    ].map((k) => [
      k,
      Object.fromEntries(['a', 'b', 'delta'].map((v) => [v, stats(items.map((e) => e[v][k]))])),
    ])
  );
}

export function brakingStats(items) {
  const metrics = returnMetrics(items);
  if (items.some((e) => e.a.braking != null)) {
    const jerk = items.some((e) => e.a.jerk != null)
      ? ['jerk', 'jerkAt', 'tailJerk', 'jerk60', 'tailJerk60']
      : [];
    const early = items.some((e) => e.a.earlyJerk != null)
      ? ['earlyJerk', 'earlyJerk60', 'meanFirst', 'meanEarly']
      : [];
    for (const key of ['tailChange', 'tailAt', 'braking', 'meanTail', 'settled', ...jerk, ...early])
      metrics[key] = Object.fromEntries(
        ['a', 'b', 'delta'].map((k) => [k, stats(items.map((e) => e[k][key]))])
      );
  }
  return metrics;
}

function summarize(items) {
  const metrics = brakingStats(items);
  if (metrics.jerk)
    for (const [k, v] of Object.entries(metrics)) {
      v.lower = items.filter((e) => e.delta[k] < -0.001).length;
      v.higher = items.filter((e) => e.delta[k] > 0.001).length;
    }
  const screen = pair((k) => {
    const shown = items.filter((e) => e.baseline === (k === 'a'));
    return {
      n: shown.length,
      ...Object.fromEntries(
        ['within5', 'within3', 'step'].map((m) => [m, stats(shown.map((e) => e.screen[m]))])
      ),
    };
  });
  return { n: items.length, metrics, screen };
}
// The rig returns the tag to the right before every subsequent sweep.
// Measure that visible reset separately from the leftward ID recovery.
function resetStep(points, trial) {
  const idle = points.filter(
    (p) => p.phase === 'run' && p.step === trial.index && p.start < trial.begin
  );
  const steps = [];
  for (let i = 1; i < idle.length; i++) {
    const prev = idle[i - 1],
      curr = idle[i];
    if (Math.min(prev.alpha, curr.alpha) <= 0.9 || ![prev.anchorX, curr.anchorX].every(Number.isFinite))
      continue;
    steps.push(curr.anchorX - prev.anchorX);
  }
  return steps.length ? Math.max(...steps) : null;
}

export function analyzeLive(report) {
  const ctx = inspectLive(report);
  const paired = report.optical.clockPair || report.optical.brakePair;
  const { trials, mid, table } = ctx;
  const events = [],
    issues = [];
  const left = table.find((p) => p.x === -0.5).tag,
    right = table.find((p) => p.x === 0.5).tag;
  for (const run of trials) {
    const { t, seq, zero, shutter, event } = run;
    const enter = crossing(seq, 'source', 1, right),
      exit = crossing(seq, 'source', 1, left);
    const item = {
      index: t.index,
      ...(t.source ? { source: t.source } : {}),
      ...(report.optical.motionPair ? { maskLead: t.maskLead } : {}),
      baseline: t.baseline,
      mask: t.mask + t.extraMs,
      covered: shutter.length,
      scheduled: t.mask ? t.opened - t.closed : 0,
      speed: enter != null && exit != null ? (1000 * (right - left)) / (exit - enter) : null,
      ray: crossing(seq, 'ray', 1, mid),
      video: crossing(seq, 'video', 1, mid),
    };
    try {
      if (zero == null || !item.speed || !seq.every((p) => p.baseline === t.baseline))
        throw Error('Crossing or version');
      const lead = t.maskLead ?? 0;
      if (
        !!t.mask !== !!shutter.length ||
        (t.mask &&
          !(
            t.closed < t.turn - lead &&
            t.opened > t.turn - lead &&
            shutter.some((p) => Math.abs(p.t + lead) < 55)
          ))
      )
        throw Error('Shutter');
      if (t.mask && !event) throw Error('No return');
      if (event) Object.assign(item, recovery(run, ctx, report));
      if (report.optical.motionPair) {
        if (t.index > 1) item.resetPx = resetStep(ctx.points, t);
        // Check the independently observed motion, not the requested lead.
        const [first, second, third] = item.camera;
        if (!third) throw Error('No third exposure');
        item.firstTravel = first.source - second.source;
        item.nextTravel = second.source - third.source;
        item.continued = item.firstTravel > 8 && item.nextTravel > 3;
        item.samePhase =
          !!item.sameTiming &&
          Math.abs(item.phaseMs - 6.6) <= 3 &&
          Math.abs(item.scheduled - 133.5) <= 3 &&
          Math.abs(item.travel - 14.35) <= 3;
      } else if (report.optical.jerkPair)
        item.samePhase =
          !!item.sameTiming &&
          Math.abs(item.phaseMs - 6.2) <= 3 &&
          Math.abs(item.scheduled - 134.2) <= 3;
      events.push(item);
    } catch (e) {
      issues.push({ index: t.index, reason: e.message });
    }
  }
  const active = events.filter((e) => e.active);
  const matched = active.filter((e) => e.sameGap);
  return {
    events,
    issues,
    live: true,
    ...(report.optical.motionPair
      ? {
          motionPair: true,
          ...(report.error ? { rechecked: report.error } : {}),
          reappeared: summarize(events.filter((e) => e.reappeared)),
          resetPx: stats(events.map((e) => e.resetPx)),
          lateRegressionMs: stats(
            events.filter((e) => e.delta.tailJerk > 0.001).map((e) => e.tailPeakMs)
          ),
          movingCount: events.filter((e) => e.continued).length,
          affected: summarize(active.filter((e) => e.changed)),
          continued: summarize(active.filter((e) => e.continued)),
          movingChanged: summarize(active.filter((e) => e.continued && e.changed)),
        }
      : {}),
    ...(report.optical.jerkPair
      ? { jerkPair: true, samePhase: summarize(active.filter((e) => e.samePhase)) }
      : {}),
    ...(report.optical.brakePair
      ? {
          repeats: (report.optical.motionPair
            ? [26]
            : report.optical.jerkPair
              ? [80]
              : [11, 19, 23]
          ).map((source) => {
            const list = events.filter((e) => e.source === source);
            const adaptive = list.filter((e) => e.active);
            return {
              source,
              n: list.length,
              active: summarize(adaptive),
              changed: adaptive.filter((e) => e.changed).length,
              sameTiming: summarize(adaptive.filter((e) => e.sameTiming)),
              screen: summarize(list).screen,
            };
          }),
        }
      : {}),
    ...(report.optical.controlled ? { controlled: true } : {}),
    ...(paired
      ? {
          ...(report.optical.brakePair ? { brakePair: true } : { clockPair: true }),
          sameLoss: summarize(active.filter((e) => e.sameLoss)),
          sameTiming: summarize(active.filter((e) => e.sameTiming)),
        }
      : {}),
    trials: trials.length,
    frames: ctx.points.length,
    draws: report.optical.draws.length,
    ticks: report.optical.ticks.length,
    hz: report.segments[0].stats.completedHz,
    refError: stats(
      trials.flatMap((t) =>
        t.seq
          .filter((p) => p.tag != null && Number.isFinite(p.source))
          .map((p) => Math.abs(p.source - p.tag))
      )
    ),
    matched: summarize(matched),
    all: summarize(active),
    groups: (report.optical.jerkPair ? [133] : paired ? [133, 233] : [0, 133, 233]).map((mask) => {
      const list = events.filter((e) => e.mask === mask);
      const comparable = list.filter((e) => e.sameTiming);
      return {
        mask,
        ...(paired
          ? {
              sameTiming: summarize(comparable),
              bothAdaptiveMatched: summarize(comparable.filter((e) => e.bothAdaptive)),
              screen: summarize(list.filter((e) => e.screen)).screen,
            }
          : {}),
        n: list.length,
        matched: list.filter((e) => e.sameGap).length,
        gap: stats(list.map((e) => e.gap)),
        maskMs: stats(list.map((e) => e.scheduled)),
        speed: stats(list.map((e) => e.speed)),
        active: summarize(list.filter((e) => e.active)),
      };
    }),
  };
}

export async function saveCatchup(file, result) {
  const stem =
    file.slice(0, -5) +
    (result.targetMotion
      ? '-target-motion'
      : result.jerkLimit
        ? '-jerk-limit'
        : result.softBrake
          ? '-soft-brake'
          : result.splitClock
            ? '-clocks'
            : '-analysis');
  const template = await readFile(new URL('./catchup-plot.html', import.meta.url), 'utf8');
  const json = JSON.stringify({ ...result, file: basename(file) });
  await writeFile(stem + '.json', json + '\n');
  await writeFile(
    stem + '.html',
    template.replace('/* REPORT */ null', () => json.replaceAll('<', '\\u003c'))
  );
  return stem + '.html';
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const file = process.argv[2];
  const s = analyzeLive(JSON.parse(await readFile(file, 'utf8')));
  console.log({ frames: s.frames, draws: s.draws, hz: s.hz, excluded: s.issues });
  console.table(
    [
      ...s.groups.map((g) => [g.mask + ' ms', g.active]),
      ...(s.clockPair || s.brakePair
        ? s.groups.map((g) => [g.mask + ' ms matched', g.sameTiming])
        : [['same gap as 92', s.matched]]),
      ['all active', s.all],
    ].map(([name, g]) => {
      const pair = (k) => versions.map((v) => g.metrics[k][v]?.median.toFixed(2) ?? '–').join(' → ');
      return {
        name,
        n: g.n,
        within1: pair('within'),
        mean: pair('mean'),
        ...((s.clockPair || s.brakePair) && g.n
          ? {
              mean60to120: pair('meanTail'),
              braking: pair('braking'),
              maxBrakeDelta: g.metrics.braking.delta.max.toFixed(3),
            }
          : {}),
        late: pair('late'),
        jump: pair('jump'),
        maxExtra: g.metrics.jump.delta?.max.toFixed(3),
        rafChange: g.metrics.rafChange.delta?.max.toFixed(3),
      };
    })
  );
  if (process.argv.includes('--save')) console.log(await saveCatchup(file, s));
}
