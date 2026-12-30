import { readFile, writeFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { pathToFileURL } from 'node:url';
import { inspectLive, averageError } from './catchup-live.mjs';
import { analyzeResponse } from './response.mjs';
import { stats } from './sweep-stats.mjs';
import { createRecovery, reliableReturn, usableResume } from '../../src/studio/recovery.js';
import { createPoseFilter } from '../../src/studio/ar.js';
import { createDisplayPose } from '../../src/studio/video-sync.js';

const xy = (p, K) => [K.cx + (K.fx * p.t[0]) / p.t[2], K.cy + (K.fy * p.t[1]) / p.t[2]];
const distance = (p, q) => Math.hypot(p[0] - q[0], p[1] - q[1]);
function inputs(report) {
  const filter = createPoseFilter(true),
    present = createDisplayPose(),
    K = report.optical.K,
    frames = new Map();
  for (const r of report.segments[0].rows) {
    const pose = r.pose && { t: r.pose.slice(0, 3), R: r.pose.slice(3), rms: r.rms };
    const hit = r.id == null ? null : { id: r.id, pose, hamming: r.ham, margin: r.margin, side: r.side };
    const partial =
      !hit && pose
        ? { pose, flow: !!r.quality, confidence: r.quality?.[0], support: r.quality?.[1] }
        : null;
    const { limited } = filter({ hit, partial }, r.expected, K, r.window, r.media);
    if (limited.state !== r.state) throw Error('state ' + r.frame + ' ' + limited.state + ' ' + r.state);
    const target = present({ pose: limited.pose }, limited, r.expected).pose;
    // Hidden updates still feed the camera filters but do not submit
    // WebGL. Their draw counter belongs to the last visible pose.
    if (r.state === 'lost' && !r.alpha && !target) continue;
    frames.set(r.draws, {
      ...limited,
      pose: target,
      resumeReliable: usableResume(hit),
      allowIdleStep: r.display && r.flow,
      confirmed: reliableReturn(hit, limited),
      reappeared: r.returned,
      mediaTime: r.media,
      alpha: r.alpha,
      id: r.id,
      side: r.side,
      frame: r.frame,
    });
  }
  return frames;
}

// Replay the inputs to presentation, never feed the old displayed anchor
// into the controller. The recorded target includes sync and flow updates.
// Rebuild the other pose components using the same filter as the studio.
function replay(report, firstStep, fastReturn) {
  const frames = inputs(report);
  const { K, draws, tickDraws, ticks, resumePair } = report.optical;
  const display = new Set(tickDraws);
  const previous = fastReturn || !!report.optical.fastReturnPair;
  const before = createRecovery({ resumeMotion: firstStep || previous, limitFirstStep: previous }),
    after = createRecovery({
      limitFirstStep: firstStep || fastReturn || !!report.optical.limitFirstStep,
    });
  // The recording predates the idle-step limit. Validate against that
  // original controller while comparing the two current variants.
  const original = fastReturn ? createRecovery({ limitFirstStep: false }) : before;
  const points = new Map(),
    samples = [];
  let last,
    j = tickDraws.findIndex((n) => n != null),
    extraTicks = 0,
    maxError = 0;
  for (const d of draws) {
    const [stamp, n, x, y, , , u, v, , , , , , , , now, period] = d;
    const shadow = resumePair && !firstStep && !fastReturn;
    const [start, duration, pos] = shadow ? d.slice(11, 14) : d.slice(8, 11);
    const input = frames.get(n);
    if (input) last = input.pose;
    if (!last || ![u, v, x, y].every(Number.isFinite)) throw Error('Missing pose at draw ' + n);
    const z = last.t[2];
    const pose = { R: last.R, t: [((u - K.cx) * z) / K.fx, ((v - K.cy) * z) / K.fy, z] };
    const run = (rec, fast = false) =>
      xy(
        input
          ? rec.update({ ...input, pose, fastReturn: fast }, K, now, period)
          : rec.sample(now, pose, display.has(n)),
        K
      );
    const a = run(before),
      b = run(after, fastReturn || !!report.optical.fastReturn);
    maxError = Math.max(
      maxError,
      distance(fastReturn ? run(original) : a, shadow ? d.slice(4, 6) : [x, y])
    );
    if (shadow) {
      maxError = Math.max(maxError, distance(b, [x, y]));
      if (
        (after.startedAt ?? null) !== d[8] ||
        after.duration !== d[9] ||
        Math.abs(d[10] - after.positionMs) > 0.01
      )
        throw Error('New trajectory diverged at draw ' + n);
    }
    if (
      !(maxError < 0.001) ||
      (original.startedAt ?? null) !== start ||
      duration !== original.duration ||
      Math.abs(pos - original.positionMs) > 0.01
    )
      throw Error('Original trajectory diverged at draw ' + n);
    const oldStart = !!input && before.startedAt === now;
    const newStart = !!input && after.startedAt === now;
    points.set(n, { stamp, a, b, oldStart, newStart, duration, targetX: u, positionMs: pos });
    // tickDraws names the LAST submission, including repeated frames. If the
    // new controller still has a split to finish on an otherwise idle tick,
    // sample it at that recorded tick, without injecting a camera observation.
    let sampled = !input;
    while (j < ticks.length && tickDraws[j] === n) {
      if (fastReturn && !sampled && before.active) before.sample(ticks[j], undefined, true);
      if (!sampled && after.active) {
        after.sample(ticks[j], undefined, true);
        extraTicks++;
      }
      samples.push({ stamp: ticks[j], a: fastReturn ? xy(before.shown, K) : a, b: xy(after.shown, K) });
      sampled = false;
      j++;
    }
  }
  if (j !== ticks.length) throw Error('Missing display ticks');
  return { points, samples, extraTicks, maxError };
}

// For the live pair the two trajectories have already been measured.
// b is the actual WebGL matrix, a the simultaneous off-screen reference.
function measured(report) {
  const { draws, ticks, tickDraws, referenceTicks } = report.optical;
  const rows = report.segments[0].rows;
  const hidden = new Set(
    rows
      .filter(
        (r, i) =>
          r.state === 'lost' && r.alpha === 0 && rows[i + 1]?.returned && rows[i - 1]?.draws === r.draws
      )
      .map((r) => r.draws)
  );
  if (referenceTicks?.length !== ticks.length) throw Error('Missing reference ticks');
  const points = new Map(),
    samples = [];
  for (const [stamp, n, x, y, ax, ay, targetX, , start, , , old, duration, positionMs, , now] of draws) {
    if (![x, y, ax, ay].every(Number.isFinite)) throw Error('Missing pair at draw ' + n);
    points.set(n, {
      stamp,
      a: [ax, ay],
      b: [x, y],
      oldStart: old === now,
      newStart: start === now,
      duration,
      targetX,
      positionMs,
    });
  }
  for (const [i, n] of tickDraws.entries()) {
    if (n == null) continue;
    const a = referenceTicks[i],
      b = points.get(n).b;
    // Both layers disappeared. Never turn the next fade-in into a jump
    // from a stale matrix, or substitute zero for a missing measurement.
    if (hidden.has(n) && a?.length === 2 && a.every((x) => x === null)) {
      samples.push({ stamp: ticks[i], a: null, b: null });
      continue;
    }
    if (a?.length !== 2 || !a.every(Number.isFinite)) throw Error('Missing reference at tick ' + i);
    samples.push({ stamp: ticks[i], a, b });
  }
  return { points, samples };
}

// Difference before slicing into windows so even the first tick in each
// window includes the preceding three observations.
function motionSeries(samples, key) {
  let series = samples.map((p) => p[key]);
  const result = samples.map(() => ({}));
  for (const metric of ['step', 'change', 'jerk']) {
    series = series
      .slice(1)
      .map((v, i) => (v && series[i] ? [v[0] - series[i][0], v[1] - series[i][1]] : null));
    const start = samples.length - series.length;
    series.forEach((v, i) => {
      result[start + i][metric] = v ? Math.hypot(...v) : null;
    });
  }
  return result;
}
function peaks(samples, key, from, to) {
  const inside = samples.filter((p) => p.stamp >= from && p.stamp <= to);
  if (inside[0]?.[key]?.jerk === undefined || samples.at(-1).stamp < to)
    throw Error('Incomplete display window');
  return Object.fromEntries(
    ['step', 'change', 'jerk'].map((k) => [
      k,
      inside.some((p) => p[key][k] === null) ? null : Math.max(...inside.map((p) => p[key][k])),
    ])
  );
}
function stable(frames, key) {
  const i = frames.findIndex(
    (p, i) =>
      p.ms >= 0 &&
      i + 2 < frames.length &&
      frames[i + 2].media - p.media < 85 &&
      frames.slice(i, i + 3).every((q) => Math.abs(q[key] - q.source) <= 5)
  );
  return i < 0 ? null : frames[i].ms;
}

// Include unchanged returns. Step and jerk need continuous display samples
// in both arms, so exclude windows spanning a fully hidden pose.
function summarizeFastReturn(trials) {
  const pair = (read, motion = false) => {
    const paired = motion
      ? trials.filter((p) => read(p, 'before') !== null || read(p, 'after') !== null)
      : trials;
    const a = paired.map((p) => read(p, 'before'));
    const b = paired.map((p) => read(p, 'after'));
    if (![...a, ...b].every(Number.isFinite)) throw Error('Incomplete return sample');
    const delta = b.map((v, i) => v - a[i]);
    return {
      before: stats(a),
      after: stats(b),
      delta: stats(delta),
      lower: delta.filter((d) => d < -0.001).length,
      higher: paired.filter((_, i) => delta[i] > 0.001).map((p) => p.index),
    };
  };
  const summary = {
    reachMs: pair((p, k) => p.reachMs[k]),
    stableMs: pair((p, k) => p.stableMs[k]),
  };
  for (const window of ['early', 'middle', 'braking', 'late', 'full'])
    for (const key of ['meanLag', 'error', 'lag', 'overshoot', 'step', 'jerk'])
      summary[window + '.' + key] = pair((p, k) => p[window][k][key], key === 'step' || key === 'jerk');
  return summary;
}

export function compareResume(report, { firstStep = false, fastReturn = false } = {}) {
  if (!report.optical?.naturalMotion) throw Error('Expected unforced movement');
  const ctx = inspectLive(report),
    response = analyzeResponse(report);
  if (response.items.length !== ctx.trials.length) throw Error('Missing trials');
  const live = !!report.optical.resumePair;
  const fastPair = !!report.optical.fastReturnPair;
  if (fastPair && (!live || !report.optical.fastReturn || !report.optical.limitFirstStep))
    throw Error('Incomplete fast-return pair');
  if (
    (firstStep || fastReturn) &&
    (!live || report.optical.limitFirstStep || report.optical.fastReturn || (firstStep && fastReturn))
  )
    throw Error('Expected a paired ZET recording before the first-step limit');
  const check = replay(report, firstStep, fastReturn);
  const { points, samples } = live && !firstStep && !fastReturn ? measured(report) : check;
  // Both anchors are recorded on the same display ticks. For a live pair
  // use the actual measurements, keeping the replay as an independent check.
  const compareFast = fastPair || fastReturn;
  const before = motionSeries(samples, 'a'),
    after = motionSeries(samples, 'b');
  const ticks = samples.map(({ stamp }, i) => ({ stamp, a: before[i], b: after[i] }));
  const trials = ctx.trials.map(({ seq, t }, i) => {
    const item = response.items[i];
    const start = t.mask
      ? seq.find((p) => p.frame === item.acceptedFrame)
      : seq.find((p) => p.t >= -150);
    if (!start || t.index !== item.index || t.dir !== -1) throw Error('Unexpected motion ' + t.index);
    const initial = points.get(start.draws);
    const zero = initial.stamp;
    const frames = seq
      .filter((r) => r.state !== 'lost')
      .map((r) => {
        const d = points.get(r.draws);
        if (![r.source, d.a[0], d.b[0]].every(Number.isFinite))
          throw Error('Missing reference ' + r.frame);
        return {
          ms: d.stamp - zero,
          frame: r.frame,
          media: r.media,
          state: r.state,
          source: r.source,
          a: d.a[0],
          b: d.b[0],
          oldStart: d.oldStart,
          newStart: d.newStart,
          duration: d.duration,
        };
      });
    const behind = compareFast
      ? frames.map((p) => ({
          ms: p.ms,
          source: p.source,
          a: Math.max(p.a, p.source),
          b: Math.max(p.b, p.source),
        }))
      : null;
    const window = (from, to) => {
      if (frames[0].ms > from || frames.at(-1).ms < to)
        throw Error('Incomplete camera window ' + t.index);
      const rows = frames.filter((p) => p.ms >= from && p.ms <= to);
      const measure = (key) => ({
        ...(behind ? { meanLag: averageError(behind, key, from, to) } : {}),
        error: averageError(frames, key, from, to),
        lag: Math.max(0, ...rows.map((p) => p[key] - p.source)),
        overshoot: Math.max(0, ...rows.map((p) => p.source - p[key])),
        ...peaks(ticks, key, zero + from, zero + to),
      });
      return { from, to, before: measure('a'), after: measure('b') };
    };
    // Include the hold before the return. A camera-only metric would hide
    // any prediction past the most recent witness in between observations.
    const presentation = samples.flatMap(({ stamp, a, b }, i) => {
      const ms = stamp - zero;
      if ((!firstStep && !compareFast) || ms < 0 || ms > 450 || !a || !b) return [];
      const last = frames.findLast((f) => f.ms <= ms);
      return [
        {
          ms,
          a: a[0] - last.source,
          b: b[0] - last.source,
          ...(compareFast ? { toStartA: a[0] - start.source, toStartB: b[0] - start.source } : {}),
          stepA: ticks[i].a.step,
          stepB: ticks[i].b.step,
        },
      ];
    });
    const restart = (p) => {
      const i = presentation.findIndex((d) => d.ms >= p.ms);
      if (i < 1) throw Error('Missing restart tick ' + p.frame);
      const prior = presentation[i - 1],
        hit = presentation[i];
      return {
        at: hit.ms,
        prior: prior.ms,
        priorStep: prior.stepA,
        before: hit.stepA,
        after: hit.stepB,
        lagBefore: p.a - p.source,
        lagAfter: p.b - p.source,
      };
    };
    const event = (p) => ({
      frame: p.frame,
      ms: p.ms,
      duration: p.duration,
      ...window(p.ms, p.ms + 120),
    });
    const skipped = frames.filter((p) => p.oldStart && !p.newStart && (!live || p.ms > 0)).map(event);
    const post = frames.filter((p) => p.ms > 0);
    // Count *all* short gaps independently of the quality and direction
    // gates so an unchanged or adverse outcome stays in the denominator.
    const gaps = [];
    let last = frames.findIndex((p) => p.ms === 0);
    if (live)
      for (let i = last + 1; i < frames.length && frames[i].ms <= 300; i++) {
        const p = frames[i];
        if (p.state !== 'tracking') continue;
        const missing = frames.slice(last + 1, i).map((q) => q.state);
        const interval = p.media - frames[last].media;
        last = i;
        if (!missing.length) continue;
        const short =
          interval <= 150 &&
          ((missing.length <= 3 && missing.every((v) => v === 'partial')) ||
            (missing.length === 1 && missing[0] === 'predicted'));
        gaps.push({
          frame: p.frame,
          missing,
          interval,
          short,
          ...(firstStep && short ? { restart: restart(p) } : { avoided: p.oldStart && !p.newStart }),
          ...(short ? event(p) : {}),
        });
      }
    const states = post
      .slice(0, 6)
      .map((p) => p.state)
      .join('/');
    return {
      index: t.index,
      ...(fastPair
        ? {
            optical: { video: item.video, ray: item.ray, revealLag: item.revealLag },
            reappeared: !!start.returned,
            side: start.side,
          }
        : {}),
      ...(firstStep || compareFast
        ? {
            presentation,
            changed: presentation.some((v) => Math.abs(v.b - v.a) > 0.001),
            initial: {
              targetError: initial.targetX - start.source,
              displayedError: initial.a[0] - start.source,
              positionMs: initial.positionMs,
            },
          }
        : {}),
      ...(compareFast
        ? {
            early: window(0, 120),
            middle: window(30, 60),
            braking: window(60, 120),
            // First actual display tick through the fixed reference at acquisition.
            // The moving-target test, stableMs, requires three camera observations.
            reachMs: {
              before: presentation.find((v) => v.toStartA <= 0)?.ms,
              after: presentation.find((v) => v.toStartB <= 0)?.ms,
            },
          }
        : {}),
      ...(live
        ? {
            states,
            gaps,
            exact: states === 'partial/partial/partial/tracking/partial/tracking',
            missed: post.filter((p) => p.ms <= 200 && p.state !== 'tracking').length,
            revealLag: item.revealLag,
            stableAfterReveal: item.stableAfterReveal,
            initialGap: start.media - seq.findLast((p) => p.id === 0 && p.media < start.media)?.media,
          }
        : {}),
      mask: item.mask,
      lead: item.lead,
      oldStarts: frames.filter((p) => p.oldStart).length,
      newStarts: frames.filter((p) => p.newStart).length,
      skipped,
      full: window(0, t.mask ? 300 : 450),
      ...(t.mask
        ? {
            stableMs: { before: stable(frames, 'a'), after: stable(frames, 'b') },
            late: window(120, 300),
          }
        : {}),
      ...(skipped.length || live
        ? {
            frames: frames.filter((p) => p.ms >= 0 && p.ms <= 450),
            ticks: ticks
              .filter(
                (p) => p.stamp >= zero && p.stamp <= zero + 450 && p.a.jerk != null && p.b.jerk != null
              )
              .map(({ stamp, a, b }) => [stamp - zero, a.step, b.step, a.jerk, b.jerk]),
          }
        : {}),
    };
  });
  return {
    live: live && !firstStep && !fastReturn,
    ...(compareFast ? { fastReturn: true, summary: summarizeFastReturn(trials) } : {}),
    firstStep,
    frames: ctx.points.length,
    draws: points.size,
    ticks: samples.length,
    ...(fastPair ? { hiddenTicks: samples.filter((p) => !p.a).length } : {}),
    extraTicks: check.extraTicks,
    maxError: check.maxError,
    trials,
  };
}

// A fixed 5 px tolerance is more permissive for a smaller tag. Express
// motion in tag widths and check optical settling at the same relative
// tolerance across sessions. A full fade has no visible cross-gap step.
export function relativeReturn(report, result = compareResume(report)) {
  const { trials } = inspectLive(report);
  const { items } = analyzeResponse(report);
  const values = trials.map(({ seq, t }, i) => {
    const item = items[i],
      p = result.trials[i];
    const hit = seq.find((q) => q.frame === item.acceptedFrame);
    if (!hit || !(hit.side > 0) || t.index !== p.index || item.index !== p.index)
      throw Error('Missing size at return ' + t.index);
    const seen = seq.filter((q) => q.t >= item.revealVideo);
    const near = (q) =>
      Number.isFinite(q.video) &&
      Number.isFinite(q.ray) &&
      Math.abs(q.video - q.ray) <= 0.065 * hit.side;
    const at =
      item.revealVideo == null
        ? null
        : seen.find(
            (q, j) =>
              j + 2 < seen.length && seen[j + 2].media - q.media < 85 && seen.slice(j, j + 3).every(near)
          );
    const relative = (arm) => (hit.returned || arm.jerk == null ? null : arm.jerk / hit.side);
    return {
      side: hit.side,
      before: relative(p.full.before),
      after: relative(p.full.after),
      settled: at ? at.t - item.revealVideo : null,
    };
  });
  return Object.fromEntries(
    ['side', 'before', 'after', 'settled'].map((k) => [k, stats(values.map((q) => q[k]))])
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const file = process.argv[2];
  const firstStep = process.argv.includes('--first-step');
  const report = JSON.parse(await readFile(file, 'utf8'));
  const result = compareResume(report, {
    firstStep,
    fastReturn: process.argv.includes('--fast-return'),
  });
  const fastReturn = !!result.fastReturn;
  if (result.live && fastReturn) result.relative = relativeReturn(report, result);
  const output = file.replace(
    /\.json$/,
    fastReturn ? '-fast-return.json' : firstStep ? '-first-step.json' : '-resume.json'
  );
  if (output === file) throw Error('Expected .json input');
  await writeFile(
    output,
    JSON.stringify(result, (_, x) => (typeof x === 'number' ? +x.toFixed(7) : x), 2) + '\n'
  );
  const template = await readFile(new URL('./resume-plot.html', import.meta.url), 'utf8');
  const data = JSON.stringify(
    {
      live: result.live,
      responseFile: basename(file, '.json') + '-response.html',
      firstStep,
      fastReturn,
      summary: result.summary,
      count: result.trials.length,
      trials: result.trials.filter((t) => fastReturn || firstStep || result.live || t.skipped.length),
    },
    (_, x) => (typeof x === 'number' ? +x.toFixed(4) : x)
  );
  await writeFile(
    output.replace(/\.json$/, '.html'),
    template.replace('__TRIALS__', () => data.replaceAll('<', '\\u003c'))
  );
  console.log(
    output,
    result.draws,
    'draws',
    result.live ? 'paired live' : 'replay',
    'max error',
    result.maxError
  );
  const pair = (w, k) => [w.before[k], w.after[k]].map((x) => x.toFixed(2)).join(' → ');
  if (fastReturn) {
    console.table(
      Object.entries(result.summary)
        .filter(([id]) => !id.startsWith('middle.'))
        .map(([id, m]) => ({
          id,
          median: pair({ before: m.before, after: m.after }, 'median'),
          p95: pair({ before: m.before, after: m.after }, 'p95'),
          pairedDelta: m.delta.median.toFixed(2),
          lower: m.lower,
          higher: m.higher.length,
          unchanged: m.before.n - m.lower - m.higher.length,
        }))
    );
  } else if (firstStep) {
    console.table(
      result.trials.flatMap((t) =>
        t.gaps
          .filter((g) => g.restart && Math.abs(g.restart.before - g.restart.after) > 0.001)
          .map((g) => ({
            trial: t.index,
            frame: g.frame,
            firstStep: g.restart.before.toFixed(2) + ' → ' + g.restart.after.toFixed(2),
            jerk120: pair(g, 'jerk'),
            lag120: pair(g, 'lag'),
            meanError120: pair(g, 'error'),
            stableMs: [t.stableMs.before, t.stableMs.after].map((x) => x?.toFixed(1)).join(' → '),
          }))
      )
    );
  } else {
    console.table(
      result.trials
        .filter((t) => t.skipped.length)
        .map((t) => ({
          trial: t.index,
          skipped: t.skipped.length,
          stableMs: t.stableMs
            ? Object.values(t.stableMs)
                .map((x) => x?.toFixed(1))
                .join(' → ')
            : '-',
          meanError: pair(t.full, 'error'),
          step: pair(t.late ?? t.full, 'step'),
          jerk: pair(t.late ?? t.full, 'jerk'),
        }))
    );
  }
}
