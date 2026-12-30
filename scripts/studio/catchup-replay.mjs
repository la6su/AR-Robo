import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { basename } from 'node:path';
import { createPoseFilter } from '../../src/studio/ar.js';
import { createRecovery, reliableReturn } from '../../src/studio/recovery.js';
import { createCadence } from '../../lab/continuity.js';
import { createSmoothSync, createDisplayPose } from '../../src/studio/video-sync.js';
import { inspectSweep, stats } from './sweep-stats.mjs';
import { velocitySchedule } from './zet-sweep.js';
import { analyzeRange } from './range-stats.mjs';

const step = (p, q) => Math.hypot(p[0] - q[0], p[1] - q[1]);
const point = (p, K) => [K.cx + (K.fx * p.t[0]) / p.t[2], K.cy + (K.fy * p.t[1]) / p.t[2]];
const versions = ['before', 'after'];
const pair = (f) => Object.fromEntries(versions.map((k) => [k, f(k)]));
// This benchmark isolates the original adaptive return before soft braking.
const controls = () => pair(() => createRecovery({ softBrake: false }));
const apply = (rec, d, K, now) =>
  pair((k) => point(rec[k].update(k === 'before' ? { ...d, confirmed: false } : d, K, now), K));

// Rebuild the input to the display correction. Both paths use the retained
// velocity filter (B in the original run), regardless of the visible version.
function timeline(report, K) {
  const { samples } = inspectSweep(report, velocitySchedule());
  const filter = createPoseFilter(true),
    smooth = createSmoothSync(),
    present = createDisplayPose(),
    cadence = createCadence();
  const rec = controls();
  return report.segments[0].rows.map((d, i) => {
    const at = d.start + d.rt;
    if (
      !Number.isFinite(at) ||
      !Number.isFinite(d.expected) ||
      d.pose?.some((v) => !Number.isFinite(v)) ||
      ((d.state === 'tracking' || d.state === 'partial') && d.pose?.length !== 12)
    )
      throw Error('Missing input at ' + d.frame);
    const pose = d.pose && { t: d.pose.slice(0, 3), R: d.pose.slice(3), rms: d.rms };
    const hit = d.id != null ? { pose, id: d.id, hamming: d.ham, margin: d.margin, side: d.side } : null;
    const partial =
      pose && !hit
        ? { pose, flow: d.flowBridge, confidence: d.quality?.[0], support: d.quality?.[1] }
        : null;
    const p = filter({ hit, partial }, d.expected, K, d.window, d.media).limited;
    if (p.state !== d.state || !p.pose) throw Error('Unexpected prediction at ' + d.frame);
    const { period } = cadence(d.media);
    const synced = present(smooth.apply(p, hit, K, d.expected, period, at), p, d.expected);
    const target = synced.pose,
      sub = synced.subframe;
    const shift = (sign) =>
      !sub
        ? target
        : { ...target, t: [target.t[0] + sub[0] * sign, target.t[1] + sub[1] * sign, target.t[2]] };
    const entry = {
      ...p,
      i,
      at,
      frame: d.frame,
      step: d.step,
      phase: d.phase,
      media: d.media,
      id: d.id,
      side: d.side,
      alpha: d.alpha,
      reappeared: d.returned,
      confirmed: reliableReturn(hit, p),
      pose: shift(-1),
      second: sub ? shift(1) : null,
      due: period * 0.2,
      source: samples[i].source,
      logged: d.baseline ? d.otherX : d.anchorX,
    };
    if (!Number.isFinite(entry.logged)) throw Error('Missing B anchor at ' + d.frame);
    const { before, after } = apply(rec, entry, K, at);
    // The old display times between camera updates were not recorded. Keep
    // the logged B anchor as reference and apply only the paired difference.
    const delta = after[0] - before[0];
    Object.assign(entry, {
      before,
      after,
      delta,
      baselineError: Math.abs(before[0] - entry.logged),
      accelerated: rec.after.positionMs < rec.after.duration,
      start: rec.after.startedAt,
      duration: rec.after.duration,
      positionMs: rec.after.positionMs,
    });
    return entry;
  });
}

// The recording contains camera callbacks, not a wall-clock log of RAF.
// Resample both filters with identical phases and camera targets, including
// the next observation after the original correction finishes.
function simulate(rows, K, hz, phase = 0) {
  const [last, first, ...more] = rows;
  const rec = controls();
  const pre = point(last.pose, K);
  for (const k of versions) {
    rec[k].update({ ...last, state: 'tracking', id: first.id }, K, last.at - 1);
    rec[k].update(last, K, last.at);
  }
  let pending = null,
    idx = 0;
  const input = [first, ...more];
  const dt = 1000 / hz,
    result = [];
  // Two equal initial samples isolate the onset of correction.
  for (let n = -2; n <= Math.ceil(120 / dt) + 1; n++) {
    const ms = (n + phase) * dt,
      now = first.at + ms;
    if (n < 0) {
      result.push({ ms, before: pre, after: pre, target: pre });
      continue;
    }
    while (idx < input.length && input[idx].at <= now + 1e-7) {
      const d = input[idx++];
      apply(rec, d, K, d.at);
      pending = d.second ? d : null;
    }
    const due = pending && now > pending.at + pending.due;
    const pos = pair((k) => point(rec[k].sample(now, due ? pending.second : undefined), K));
    if (due) pending = null;
    result.push({ ms, ...pos, target: point(rec.before.target, K) });
  }
  return result;
}
function movement(points, k) {
  const pos = points.map((p) => p[k]);
  const diff = (arr) => arr.slice(1).map(([x, y], i) => [x - arr[i][0], y - arr[i][1]]);
  const displacement = diff(pos);
  const max = (v) => Math.max(...v.map((p) => Math.hypot(...p)));
  // First and second differences on a uniform display grid. The second
  // difference catches a sudden speed change even if the peak step is small.
  return { peak: max(displacement), change: max(diff(displacement)) };
}
function phases(rows, K, hz) {
  const sweep = Array.from({ length: 32 }, (_, i) => {
    const trace = simulate(rows, K, hz, i / 32);
    return pair((k) => movement(trace, k));
  });
  return Object.fromEntries(
    ['peak', 'change'].map((name) => [
      name,
      {
        ...pair((k) => stats(sweep.map((p) => p[k][name]))),
        delta: stats(sweep.map((p) => p.after[name] - p.before[name])),
      },
    ])
  );
}

function analyzeEvent(seq, d, K, trial) {
  const index = d.i,
    prev = seq[index - 1],
    next = seq[index + 1];
  let start = index;
  while (start > 0 && seq[start - 1].id == null) start--;
  let end = index;
  while (end < seq.length && seq[end].at - d.at < 120) end++;
  const rows = seq.slice(index - 1, end + 1);
  if (
    rows.some((p) => !Number.isFinite(p.source)) ||
    prev.duration ||
    rows.slice(1).some((p) => p.id !== d.id) ||
    !next.accelerated ||
    next.start !== d.at ||
    rows.at(-1).at < d.at + 120
  )
    throw Error('Interrupted recovery ' + d.frame);
  const trace = rows.map((p) => ({
    ms: p.at - d.at,
    frame: p.frame,
    source: p.source,
    alpha: p.alpha,
    target: point(p.pose, K)[0],
    before: p.logged,
    after: p.logged + p.delta,
  }));
  const peak = (t) => Math.max(...t.map((p, i) => (i ? Math.abs(p - t[i - 1]) : 0)));
  const detailed = simulate(rows, K, 1000);
  const metrics = pair((k) => {
    const residual = (p) => Math.abs(p[k] - p.source);
    const observed = trace.slice(1);
    const duration = k === 'before' ? next.duration : next.positionMs;
    const within = detailed.find((p) => p.ms >= 0 && step(p[k], p.target) <= 1);
    let area = 0;
    for (let i = 1; i < observed.length; i++) {
      const a = observed[i - 1],
        b = observed[i],
        length = Math.min(b.ms, 120) - a.ms;
      const slope = (residual(b) - residual(a)) / (b.ms - a.ms);
      area += length * (residual(a) + (slope * length) / 2);
    }
    return {
      duration,
      within: within?.ms ?? null,
      first: residual(observed[0]),
      step: Math.abs(observed[0][k] - trace[0][k]),
      peak: peak(trace.map((p) => p[k])),
      error120: area / 120,
      late: residual(observed.filter((p) => p.ms < 120).at(-1)),
      past: Math.max(0, ...observed.map((p) => trial.dir * (p[k] - p.source))),
    };
  });
  return {
    index: trial.index,
    mask: trial.mask,
    speed: trial.speed,
    dir: trial.dir,
    straight: trial.straight,
    frame: d.frame,
    missed: index - start,
    delay: d.media - seq[start - 1].media,
    baselineMax: Math.max(...rows.map((p) => p.baselineError)),
    ...metrics,
    trace,
    display: Object.fromEntries([30, 60, 120].map((hz) => [hz, phases(rows, K, hz)])),
    curve: detailed
      .filter((p) => p.ms >= 0 && p.ms <= 120)
      .map((p) => ({ ms: p.ms, ...pair((k) => step(p[k], p.target)) })),
  };
}

export function compareCatchup(report) {
  if (report.optical?.rangeVersion !== 'velocity' || !report.optical.K)
    throw Error('Expected the ZET velocity sweep');
  const K = report.optical.K;
  const original = analyzeRange(report);
  if (original.rejected.length || original.calibration.registration)
    throw Error('Need complete stationary sweep');
  const seq = timeline(report, K);
  const returns = seq.filter((d, i) => i && d.id != null && seq[i - 1].id == null);
  const events = returns
    .filter((d) => seq[d.i + 1]?.accelerated && seq[d.i + 1].start === d.at)
    .map((d) =>
      analyzeEvent(
        seq,
        d,
        K,
        original.trials.find((t) => t.index === d.step)
      )
    );
  const changed = seq.filter((d) => Math.abs(d.delta) > 1e-6);
  if (changed.some((d) => !events.some((e) => e.trace.some((p) => p.frame === d.frame))))
    throw Error('Unaccounted change');
  if (!events.length || events.some((e) => e.baselineMax > 0.15))
    throw Error('Cannot validate the active recovery windows');
  const metrics = Object.fromEntries(
    Object.keys(events[0].before).map((m) => [
      m,
      {
        ...pair((k) => stats(events.map((e) => e[k][m]))),
        delta: stats(events.map((e) => e.after[m] - e.before[m])),
      },
    ])
  );
  return {
    frames: seq.length,
    trials: original.trialCount,
    returns: returns.length,
    changed: changed.length,
    refError: original.calibration.refError,
    maskedTurns: original.turns.n,
    maskedThrough: original.through.n,
    overallBaseline: stats(seq.map((p) => p.baselineError)),
    activeBaseline: stats(events.map((e) => e.baselineMax)),
    metrics,
    events,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const file = process.argv[2];
  const s = compareCatchup(JSON.parse(await readFile(file, 'utf8')));
  console.log({
    frames: s.frames,
    trials: s.trials,
    returns: s.returns,
    accelerated: s.events.length,
    validationPx: s.activeBaseline.max,
  });
  console.table(
    s.events.map((e) => {
      const compare = (m) => versions.map((k) => e[k][m].toFixed(2)).join(' → ');
      return {
        trial: e.index,
        frame: e.frame,
        msTo1px: compare('within'),
        meanPx: compare('error120'),
        lastPx: compare('late'),
        peakStepPx: compare('peak'),
        extra60Hz: e.display[60].peak.delta.max.toFixed(3),
      };
    })
  );
  if (process.argv.includes('--save')) {
    const stem = file.slice(0, -5) + '-catchup';
    const template = await readFile(new URL('./catchup-plot.html', import.meta.url), 'utf8');
    const data = JSON.stringify({ ...s, file: basename(file) });
    await writeFile(stem + '.json', data + '\n');
    await writeFile(
      stem + '.html',
      template.replace('/* REPORT */ null', () => data.replaceAll('<', '\\u003c'))
    );
    console.log(stem + '.html');
  }
}
