import { readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createContinuity } from '../../lab/continuity.js';
import { createMotionBrake } from '../../src/studio/motion-brake.js';
import { percentile } from '../../lab/metrics.js';
import { markerCenter, project } from './drift-stats.mjs';

const distance = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
function stats(values) {
  const v = values.filter(Number.isFinite).sort((a, b) => a - b);
  const mid = Math.floor(v.length / 2);
  return v.length
    ? {
        n: v.length,
        min: v[0],
        median: (v[mid] + v[v.length - 1 - mid]) / 2,
        p95: percentile(v, 0.95),
        max: v.at(-1),
      }
    : null;
}

// Leave out exactly one known measurement. The held-out marker is read only
// to score the prediction. Use 12 preceding detections as the warm-up.
export function maskedForecast(segments, K) {
  const samples = [];
  for (const s of segments) {
    const a = s.rows;
    for (let i = 12; i < a.length; i++) {
      const window = a.slice(i - 12, i + 1);
      if (window.some((r) => !r.raw || r.id !== 0 || !r.corners)) continue;
      const c = createContinuity(),
        brake = createMotionBrake();
      let base, adjusted;
      for (const row of window) {
        const hit =
          row === a[i] ? null : { id: row.id, pose: { t: row.raw.slice(0, 3), R: row.raw.slice(3) } };
        base = c.update(hit, row.expected, K, null, row.window);
        adjusted = brake(base, K, row.expected, row.media, hit);
      }
      if (!base.pose) continue;
      const reference = markerCenter(a[i].corners);
      const [x0, , x2, x3] = a.slice(i - 4, i).map((r) => project(r.raw, K)[0]);
      const reversed = (x3 - x2) * (x2 - x0) < 0 && Math.abs(x2 - x0) > 1;
      samples.push({
        frame: a[i].frame,
        reversed,
        before: distance(project(base.pose.t, K), reference),
        after: distance(project(adjusted.pose.t, K), reference),
      });
    }
  }
  const score = (rows) => ({
    before: stats(rows.map((r) => r.before)),
    after: stats(rows.map((r) => r.after)),
    better: rows.filter((r) => r.after < r.before).length,
    worse: rows.filter((r) => r.after > r.before).length,
  });
  const turns = samples.filter((r) => r.reversed);
  return { all: score(samples), turns: score(turns), events: turns };
}

// Opacity can change on a display refresh without a new camera frame or
// renderer submission. Match each CSS trace to the first returning draw.
function turnMetrics(report, rows, draws, byId) {
  const changes = report.opacityChanges;
  if (
    !changes?.length ||
    changes.some(
      ([t, a], i) => !Number.isFinite(t) || !(a >= 0 && a <= 1) || (i && t < changes[i - 1][0])
    )
  )
    throw Error('Invalid opacity changes');
  const reveals = [];
  for (const r of rows.filter((r) => r.reappeared)) {
    const d = byId.get(r.draws);
    const index = changes.findIndex(
      ([t, a]) => t >= d.t - 0.5 && t < d.t + 10 && Math.abs(a - d.alpha) < 0.001
    );
    if (index < 1) throw Error('Missing opacity transition at ' + r.frame);
    const samples = [];
    let peak = 0,
      monotone = true;
    for (let i = index; i < changes.length && changes[i][0] - d.t < 250; i++) {
      const [t, value] = changes[i];
      const delta = value - changes[i - 1][1];
      monotone &&= delta >= 0;
      peak = Math.max(peak, delta);
      samples.push([t - d.t, value]);
      if (value === 1) break;
    }
    reveals.push({
      frame: r.frame,
      previous: changes[index - 1][1],
      initial: d.alpha,
      halfMs: samples.find((p) => p[1] >= 0.5)?.[0] ?? null,
      fullMs: samples.find((p) => p[1] === 1)?.[0] ?? null,
      peak,
      monotone,
      markerErrorPx: d.markerError,
      samples,
    });
  }
  // Compare forecasts from the same observation. Each trajectory uses its
  // own previous point, including when a gap lasts several frames.
  const groups = [],
    steps = [];
  let group, prior, startTime;
  for (const [i, r] of rows.entries()) {
    const active = r.brakeGain != null;
    if (active && (!r.forecast || !['predicted', 'fading'].includes(r.state)))
      throw Error('Missing pre-brake pose');
    if (!active) {
      // Score only a direct, still-visible return. Once lost, the old
      // forecast has expired and cannot be compared to the new anchor.
      if (group && r.id === 0 && !r.reappeared) {
        const d = byId.get(r.draws);
        group.returnGapPx = { frame: r.frame, before: distance(prior, d.target), after: d.direct };
      }
      group = null;
    }
    if (r.state !== 'predicted' && !active) continue;
    const d = byId.get(r.draws),
      before = draws[d.index - 1];
    const original = active ? project(r.forecast, report.K) : d.target;
    const previous = group ? prior : before.target;
    const step = {
      frame: r.frame,
      before: distance(previous, original),
      after: d.direct,
      actual: d.step,
      active,
    };
    if (r.state === 'predicted') steps.push(step);
    if (!active) continue;
    if (!group) {
      startTime = d.t;
      group = {
        frame: r.frame,
        previousState: rows[i - 1].state,
        origin: before.target,
        gain: r.brakeGain,
        points: [],
      };
      groups.push(group);
    }
    if (distance(d.target, project(r.filtered, report.K)) > 0.001)
      throw Error('Unexpected prediction offset');
    group.points.push({
      frame: r.frame,
      state: r.state,
      fromStartMs: d.t - startTime,
      original: distance(group.origin, original),
      actual: distance(group.origin, d.target),
    });
    prior = original;
  }
  function stepStats(items) {
    return {
      before: stats(items.map((s) => s.before)),
      after: stats(items.map((s) => s.after)),
      rendered: stats(items.map((s) => s.actual)),
    };
  }
  const byPhase = report.segments.map((s) => {
    const a = s.rows;
    const frameSet = new Set(a.map((r) => r.frame));
    return {
      phase: s.name,
      braked: a.filter((r) => r.brakeGain != null).length,
      reveals: a.filter((r) => r.reappeared).length,
      predictions: stepStats(steps.filter((s) => frameSet.has(s.frame))),
    };
  });
  return {
    reveals,
    groups,
    byPhase,
    maskedReverse: maskedForecast(
      report.segments.filter((s) => s.name === 'reverse'),
      report.K
    ),
    activeSteps: stepStats(steps.filter((s) => s.active)),
    allSteps: stepStats(steps),
    halfMs: stats(reveals.map((e) => e.halfMs)),
    fullMs: stats(reveals.map((e) => e.fullMs)),
    opacityStep: stats(reveals.map((e) => e.peak)),
    markerErrorPx: stats(reveals.map((e) => e.markerErrorPx)),
  };
}

// Each target and submitted matrix were sampled inside the SAME Three.js
// onAfterRender. Never infer a draw from the previous camera timestamp.
export function liveRecovery(report) {
  if (
    !report.ended ||
    report.error ||
    !['move/swipe/cover/finish', 'move/reverse/swipe/cover/finish'].includes(
      report.segments.map((s) => s.name).join('/')
    ) ||
    report.drawFields?.join() !== 't,x,y,depthMm,draw,targetX,targetY,recoveryStart,duration,opacity'
  )
    throw Error('Expected a complete --recovery run');
  const rows = report.segments.flatMap((s) => s.rows);
  const turns = report.segments.some((s) => s.name === 'reverse');
  const draws = [];
  const byId = new Map();
  for (const s of report.segments) {
    for (const [t, x, y, , id, u, v, start, duration, alpha] of s.rendered) {
      const prev = draws.at(-1);
      const actual = [x, y],
        target = [u, v];
      if (
        ![t, x, y, id, u, v, duration, alpha].every(Number.isFinite) ||
        (prev && (prev.id + 1 !== id || prev.t > t)) ||
        (duration && (!Number.isFinite(start) || duration < 50 || duration > 120))
      )
        throw Error('Invalid render trace');
      const d = {
        t,
        id,
        actual,
        target,
        start,
        duration,
        alpha,
        offset: distance(actual, target),
        step: prev ? distance(actual, prev.actual) : 0,
        direct: prev ? distance(target, prev.target) : 0,
        index: draws.length,
      };
      draws.push(d);
      byId.set(id, d);
    }
  }
  for (const [i, row] of rows.entries()) {
    if (
      (i && row.frame !== rows[i - 1].frame + 1) ||
      !row.flow ||
      !row.display ||
      row.clip !== 'Плавание' ||
      row.background !== 'native' ||
      (row.id === 0 && (!row.corners || !row.renderedPose))
    )
      throw Error('Incomplete tracking trace');
    if (!row.renderedPose) continue;
    const d = byId.get(row.draws);
    if (
      !d ||
      Math.abs(d.t - row.start - row.rt - row.render) > 1 ||
      d.duration !== row.recoveryMs ||
      distance(d.actual, project(row.renderedPose, report.K)) > 0.001
    )
      throw Error('Unmatched anchor draw ' + row.frame);
    if (row.corners) {
      const center = markerCenter(row.corners);
      d.markerError = distance(d.actual, center);
      d.targetError = distance(d.target, center);
    }
  }
  const returns = [];
  for (let i = 1; i < rows.length; i++) {
    const hit = rows[i];
    if (hit.id !== 0 || rows[i - 1].id === 0) continue;
    let j = i - 1;
    while (j >= 0 && rows[j].id !== 0) j--;
    if (j < 0) continue;
    const d = byId.get(hit.draws),
      before = draws[d.index - 1];
    const lost = rows.slice(j + 1, i).some((r) => r.state === 'lost');
    const kind = d.duration
      ? 'correction'
      : lost
        ? 'lost'
        : (hit.reappeared ?? before.alpha < 0.05)
          ? 'nearFade'
          : 'direct';
    returns.push({
      frame: hit.frame,
      kind,
      missed: i - j - 1,
      gapMs: hit.media - rows[j].media,
      previousOpacity: before.alpha,
      lastDrawGapMs: d.t - before.t,
      reacquisitionDrawMs: d.t - hit.start,
      stepPx: d.step,
      directPx: d.direct,
      markerErrorPx: d.markerError,
      nextHit: rows[i + 1]?.id === 0,
      duration: d.duration,
    });
  }
  // Corrections can start on a partial edge match, and can be superseded.
  // Never count a later reset or a new correction as a completed convergence.
  const corrections = [];
  for (let i = 0; i < draws.length; i++) {
    const first = draws[i];
    if (!first.duration || first.start === draws[i - 1]?.start) continue;
    const rowIndex = rows.findIndex((r) => r.draws === first.id && r.renderedPose);
    if (rowIndex < 0) throw Error('Missing correction frame');
    const row = rows[rowIndex];
    let j = i + 1;
    while (j < draws.length && draws[j].start === first.start) j++;
    const next = draws[j];
    const completed =
      next &&
      !next.duration &&
      next.t >= first.start + first.duration &&
      !rows.slice(rowIndex + 1).some((r) => r.start < next.t && !r.renderedPose);
    const block = draws.slice(i, j + (completed ? 1 : 0));
    const at = (limit) => {
      const sample = block.find((d) => d.offset <= limit);
      return sample ? sample.t - first.t : null;
    };
    corrections.push({
      frame: row.frame,
      state: row.state,
      duration: first.duration,
      samples: block.length,
      directPx: first.direct,
      firstPx: first.step,
      peakPx: Math.max(...block.map((d) => d.step)),
      peakDirectPx: Math.max(...block.map((d) => d.direct)),
      offsetPx: first.offset,
      markerErrorPx: first.markerError,
      targetErrorPx: first.targetError,
      halfMs: at(first.direct / 2),
      within1Ms: at(1),
      settledMs: completed ? next.t - first.t : null,
      // Camera samples only. Keep the gaps in the measured track explicit.
      trajectory: turns
        ? rows.slice(Math.max(0, rowIndex - 8), rowIndex + 7).map((r) => ({
            frame: r.frame,
            markerX: r.id === 0 ? markerCenter(r.corners)[0] : null,
            anchorX: r.renderedPose ? byId.get(r.draws).actual[0] : null,
          }))
        : undefined,
      trace: block.map((d) => [d.t - first.t, d.direct, d.step, d.offset, d.markerError ?? null]),
    });
  }
  const phases = report.segments.map((s) => {
    const measured = s.rows.filter((row) => row.id === 0).map((row) => byId.get(row.draws));
    return {
      name: s.name,
      frames: s.rows.length,
      hits: measured.length,
      draws: s.rendered.length,
      hz: s.stats.completedHz,
      rtMs: s.stats.roundtripMs.slice(0, 2),
      losses: s.stats.lossCount,
      errorPx: stats(measured.map((d) => d.markerError)),
      maxOffset: Math.max(...s.rendered.map((d) => byId.get(d[4]).offset)),
      movingJoints: s.stats.clips[0].movingJoints,
    };
  });
  const clean = report.segments
    .filter((s) => ['move', 'finish'].includes(s.name))
    .flatMap((s) => s.rows);
  const summary = Object.fromEntries(
    [
      'directPx',
      'firstPx',
      'peakPx',
      'peakDirectPx',
      'offsetPx',
      'halfMs',
      'within1Ms',
      'settledMs',
      'markerErrorPx',
      'targetErrorPx',
    ].map((key) => [key, stats(corrections.map((c) => c[key]))])
  );
  const smooth = clean.filter((r) => r.id === 0).map((r) => byId.get(r.draws));
  let held,
    longest = 0;
  for (const r of rows) {
    if (!r.hold) held = undefined;
    if (r.id === 0) held ??= r.start;
    if (held != null) longest = Math.max(longest, r.start - held);
  }
  return {
    frames: rows.length,
    hits: rows.filter((r) => r.id === 0).length,
    draws: draws.length,
    durationMs: rows.at(-1).start - rows[0].start,
    longestHoldMs: longest,
    losses: report.sessionEnd.losses - report.sessionStart.losses,
    turns: turns ? turnMetrics(report, rows, draws, byId) : undefined,
    uncorrected: stats(draws.filter((d) => !d.duration).map((d) => d.offset)),
    smooth: {
      frames: clean.length,
      hits: smooth.length,
      markerErrorPx: stats(smooth.map((d) => d.markerError)),
    },
    phases,
    returns,
    corrections,
    summary,
    traceFields: ['msFromFirstDraw', 'targetStepPx', 'actualStepPx', 'offsetPx', 'markerErrorPx'],
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const file = process.argv[2];
  const result = liveRecovery(JSON.parse(await readFile(file, 'utf8')));
  const json = JSON.stringify(
    { source: basename(file), ...result },
    (_, v) => (typeof v === 'number' ? +v.toFixed(5) : v),
    2
  );
  if (process.argv.includes('--save')) {
    const template = await readFile(new URL('./recovery-live.html', import.meta.url), 'utf8');
    const stem = result.turns ? 'zet-turns-live' : 'zet-recovery-live';
    await writeFile(
      join(dirname(file), stem + '.html'),
      template
        .replaceAll('zet-recovery-live', stem)
        .replace('/* data */ null', () => JSON.stringify(result).replaceAll('<', '\\u003c'))
    );
    await writeFile(join(dirname(file), stem + '.json'), json + '\n');
  } else console.log(json);
}
