import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { rangeSchedule, velocitySchedule } from './zet-sweep.js';
import {
  inspectSweep,
  crossing,
  measureTrial,
  stats,
  median,
  saveSweep,
  signals,
  fitSignals,
} from './sweep-stats.mjs';

const diff = (a, b) => (a == null || b == null ? null : a - b);
const peak = (values) => Math.max(0, ...values);
function through(trial, rows, mid, table) {
  const { dir, turn, speed, index } = trial;
  const midTime = crossing(rows, 'source', -dir, mid);
  if (
    midTime == null ||
    !rows.some((p) => Math.abs(p.t - midTime) < 45 && Math.abs(p.start - turn) < 230)
  )
    throw Error('Missing centre crossing');
  const trace = rows
    .map((p) => ({ ...p, t: p.t - midTime }))
    .filter((p) => p.t >= -1000 / speed - 30 && p.t <= 1000 / speed + 180);
  const a = table.find((p) => p.x === -0.5)?.tag ?? (table[0].tag + mid) / 2,
    b = table.find((p) => p.x === 0.5)?.tag ?? (table.at(-1).tag + mid) / 2;
  const start = crossing(trace, 'source', -dir, dir > 0 ? a : b);
  const end = crossing(trace, 'source', -dir, dir > 0 ? b : a);
  const pxPerSecond =
    start != null && end != null && end > start ? ((b - a) * 1000) / (end - start) : null;
  if (!pxPerSecond || pxPerSecond < 0.6 * speed * (b - a) || pxPerSecond > 1.5 * speed * (b - a))
    throw Error('Unexpected through speed ' + index);
  const sourceToRay = crossing(trace, 'ray', -dir, mid);
  const sourceToVideo = crossing(trace, 'video', -dir, mid);
  return { trace, limit: mid, pxPerSecond, sourceToRay, sourceToVideo, rayTurnMs: null };
}

// Compare after recovery, on exactly the same camera callbacks. The optical
// centroid measures only the version that was actually drawn on each trial.
export function comparePath(trial, measurement) {
  const { dir, mask, baseline, straight, turn, closed, opened } = trial;
  const { trace, limit, pxPerSecond, sourceToRay, sourceToVideo, rayTurnMs } = measurement;
  const covered = trace.filter((p) => p.flag >= 0.015);
  if (
    !!mask !== !!covered.length ||
    (mask && (!(closed < turn && turn < opened) || !covered.some((p) => Math.abs(p.t) <= 55)))
  )
    throw Error('Missing shutter witness');
  const near = trace.filter((p) => p.t >= -125 && p.t <= 200);
  if (
    near.length < 7 ||
    near.some(
      (p, i) =>
        p.baseline !== baseline ||
        ![p.source, p.anchor, p.other, p.cut].every(Number.isFinite) ||
        (i && p.t - near[i - 1].t > 80)
    )
  )
    throw Error('Missing paired samples');
  const lost = near.filter((p) => p.tag == null && p.t <= 125);
  // An ID can return and disappear again in the same window. Measure the
  // first return from the gap containing the turn / straight crossing.
  const centreGap = lost.length && lost.reduce((a, b) => (Math.abs(a.t) <= Math.abs(b.t) ? a : b));
  const first = centreGap && near.find((p) => p.t > centreGap.t && p.tag != null);
  const before = first && near[near.indexOf(first) - 1];
  const window = near.filter((p) => straight || p.t >= 0);
  const hidden = lost.filter((p) => straight || p.t >= 0);
  const turnWindow = near.filter((p) => p.t >= -55);
  const apex = (k) => turnWindow.reduce((a, b) => (dir * (b[k] - a[k]) > 0 ? b : a));
  const late = near.filter((p) => p.t >= 125);
  const error = (p, k) => (straight ? -dir : dir) * (p[k] - p.source);
  const metrics = (k) => ({
    lag: peak(window.map((p) => error(p, k))),
    hidden: hidden.length ? peak(hidden.map((p) => error(p, k))) : null,
    overshoot: straight ? null : Math.max(0, dir * (apex(k)[k] - limit)),
    // Keep the distance to the boundary even when both overshoots are zero.
    clearance: straight ? null : dir * (limit - apex(k)[k]),
    turnMs: straight ? null : apex(k).t,
    first: first ? Math.abs(first[k] - first.source) : null,
    step: first ? Math.abs(first[k] - before[k]) : null,
    // Fixed interval 125–200 ms after the event, independent of ID timing.
    after: late.length ? peak(late.map((p) => error(p, k))) : null,
    centerMs: straight ? crossing(trace, k, -dir, limit) : null,
  });
  const a = metrics(baseline ? 'anchor' : 'other'),
    b = metrics(baseline ? 'other' : 'anchor');
  const delta = Object.fromEntries(Object.keys(a).map((k) => [k, diff(b[k], a[k])]));
  return {
    index: trial.index,
    speed: trial.speed,
    dir,
    straight,
    baseline,
    mask,
    scheduledMs: mask ? opened - closed : 0,
    coverFrames: covered.length,
    missingId: lost.length,
    flowFrames: near.filter((p) => p.flow).length,
    heldFrames: near.filter((p) => p.retainedMs > 0).length,
    cut: peak(near.map((p) => p.cut)),
    limit,
    pxPerSecond,
    sourceToRay,
    sourceToVideo,
    rayTurnMs,
    a,
    b,
    delta,
    trace: trace
      .filter((p) => p.t >= -240 && p.t <= 340)
      .map((p) => ({
        t: p.t,
        frame: p.frame,
        source: p.source,
        video: p.video,
        ray: p.ray,
        a: baseline ? p.anchor : p.other,
        b: baseline ? p.other : p.anchor,
        cut: p.cut,
        flow: p.flow,
        retainedMs: p.retainedMs,
        flag: p.flag,
        state: p.state,
        tag: p.tag,
      })),
  };
}
export function summarize(items) {
  const column = (k) => stats(items.map((t) => t[k]));
  const series = (k) => ({
    ...Object.fromEntries(
      ['lag', 'hidden', 'overshoot', 'clearance', 'first', 'centerMs', 'turnMs', 'step', 'after'].map(
        (key) => [key, stats(items.map((t) => t[k][key]))]
      )
    ),
    above2: items.filter((t) => t[k].overshoot > 2).length,
  });
  const optical = (baseline) => {
    const rendered = items.filter((t) => t.baseline === baseline);
    return Object.fromEntries(
      ['rayTurnMs', 'sourceToRay', 'sourceToVideo'].map((k) => [k, stats(rendered.map((t) => t[k]))])
    );
  };
  return {
    n: items.length,
    withFlow: items.filter((t) => t.flowFrames).length,
    held: items.filter((t) => t.heldFrames).length,
    changed: items.filter((t) => t.cut > 0.05).length,
    losses: items.filter((t) => t.missingId).length,
    extra2: items.filter((t) => t.delta.lag > 2).length,
    extraHidden2: items.filter((t) => t.delta.hidden > 2).length,
    cut: column('cut'),
    scheduledMs: column('scheduledMs'),
    speedPx: column('pxPerSecond'),
    a: series('a'),
    b: series('b'),
    delta: series('delta'),
    screenA: optical(true),
    screenB: optical(false),
  };
}

// A change of camera position invalidates the first calibration. Only accept
// a distinct second stationary setup with independent decoded endpoints and
// a final centre check. Never fit a reference to a prediction or to motion.
function registerShift(report, table) {
  const { rows } = report.segments[0];
  const origin = (x) => table.find((p) => p.x === x).tag;
  const verify = rows.filter((p) => p.phase === 'verify');
  const still = verify.filter((p) => p.id === 0 && p.media > verify[0].media + 450);
  if (still.length < 5) return null;
  const shift = median(still.map((p) => p.tag)) - origin(0);
  if (Math.abs(shift) < 5) return null;
  const atRest = report.optical.trials.map((t) => {
    const seq = rows.filter((p) => p.phase === 'run' && p.step === t.index && p.id === 0);
    const start = seq.filter((p) => p.start > t.begin - 100 && p.start < t.begin + 45);
    const end = seq.filter((p) => p.start >= t.end + 130);
    const before = median(start.map((p) => p.tag)) - origin(-t.dir);
    const after = median(end.map((p) => p.tag)) - origin(t.straight ? t.dir : -t.dir);
    if (start.length < 2 || !end.length) throw Error('Missing stationary ID for ' + t.index);
    return { index: t.index, x: -t.dir, start, before, after };
  });
  const change = atRest.find((t) => Math.abs(t.before) > 5 || Math.abs(t.after) > 5);
  if (!change) throw Error('Unconfirmed camera shift');
  const stable = atRest.filter((t) => t.index > change.index);
  if (stable.some((t) => Math.max(Math.abs(t.before - shift), Math.abs(t.after - shift)) > 3))
    throw Error('Camera moved again during sweep');
  const points = [-1, 0, 1].map((x) => {
    const samples = x ? stable.filter((p) => p.x === x).flatMap((p) => p.start) : still;
    const tag = median(samples.map((p) => p.tag));
    const values = samples.map(signals);
    const out = { x, tag, n: samples.length };
    for (const k of ['source', 'video', 'ray']) {
      const valid = values.map((p) => p[k]).filter(Number.isFinite);
      if (valid.length < 5) throw Error('Insufficient signal at rest');
      out[k] = median(valid);
    }
    return out;
  });
  const fit = fitSignals(points);
  const scale = (points[2].tag - points[0].tag) / (origin(1) - origin(-1));
  if (Math.abs(scale - 1) > 0.05 || Math.abs((points[0].tag + points[2].tag) / 2 - points[1].tag) > 2)
    throw Error('Inconsistent marker geometry after shift');
  return { ...fit, mid: points[1].tag, shift, scale, transition: change.index };
}

export function analyzeRange(report) {
  const velocity = report.optical?.rangeVersion === 'velocity';
  const plan = velocity ? velocitySchedule() : rangeSchedule();
  const { samples, points, table, mid } = inspectSweep(report, plan);
  const registration = registerShift(report, table);
  if (registration)
    samples.forEach((p, i) => {
      if (p.phase !== 'run' || p.step <= registration.transition) return;
      const raw = signals(report.segments[0].rows[i]);
      for (const k of ['source', 'video', 'ray']) p[k] = registration.map(raw[k], k);
    });
  const trials = [],
    rejected = [];
  for (const plan of report.optical.trials) {
    const rows = samples.filter((p) => p.phase === 'run' && p.step === plan.index);
    if (plan.index === registration?.transition) {
      rejected.push({ index: plan.index, reason: 'Camera shifted between start and end' });
      continue;
    }
    const setup = registration && plan.index > registration.transition ? registration : { mid, table };
    try {
      const data = plan.straight
        ? through(plan, rows, setup.mid, setup.table)
        : measureTrial(plan, rows, setup.mid, setup.table);
      trials.push(comparePath(plan, data));
    } catch (e) {
      rejected.push({ index: plan.index, reason: e.message });
    }
  }
  const groups = [];
  for (const straight of [false, true])
    for (const speed of [...new Set(plan.map((t) => t.speed))].sort((a, b) => a - b))
      for (const mask of [0, 67, 133]) {
        const items = trials.filter(
          (t) => t.straight === straight && t.mask === mask && t.speed === speed
        );
        groups.push({ straight, speed, mask, ...summarize(items) });
      }
  const { stats: session, settings } = report.segments[0];
  const visible = trials.flatMap((t) => t.trace).filter((p) => p.tag != null && p.source != null);
  const reference = stats(visible.map((p) => Math.abs(p.tag - p.source)));
  return {
    device: report.device,
    rangeVersion: report.optical.rangeVersion ?? 'initial',
    browser: report.browser,
    settings,
    analysisSize: report.analysisSize,
    hz: session.completedHz,
    frames: session.frames,
    calibration: {
      points,
      table,
      refError: reference,
      registration: registration && {
        points: registration.points,
        shift: registration.shift,
        scale: registration.scale,
        transition: registration.transition,
      },
    },
    groups,
    rejected,
    trialCount: trials.length,
    open: summarize(trials.filter((t) => !t.mask)),
    turns: summarize(trials.filter((t) => !t.straight && t.mask)),
    through: summarize(trials.filter((t) => t.straight && t.mask)),
    ...(velocity
      ? {
          activeTurns: summarize(trials.filter((t) => t.mask && !t.straight && t.heldFrames)),
          activeThrough: summarize(trials.filter((t) => t.mask && t.straight && t.heldFrames)),
        }
      : {}),
    trials,
  };
}
export function saveRange(file, result) {
  if (!result.turns.n || !result.through.n) throw Error('Missing turn or through trials');
  return saveSweep(file, result);
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const file = process.argv[2];
  const report = JSON.parse(await readFile(file, 'utf8'));
  const result = analyzeRange(report);
  const pair = (g, k, f = 'median') => [g.a, g.b].map((r) => r[k]?.[f]?.toFixed(2) ?? '–').join(' → ');
  console.table(
    result.groups.map((g) => ({
      path: g.straight ? 'straight' : 'turn',
      speed: g.speed,
      mask: g.mask,
      n: g.n,
      changed: result.rangeVersion === 'velocity' ? g.held : g.changed,
      maxOvershoot: pair(g, 'overshoot', 'max'),
      lag: pair(g, 'lag'),
      maxLag: pair(g, 'lag', 'max'),
      first: pair(g, 'first'),
      hidden: pair(g, 'hidden'),
      step: pair(g, 'step'),
      after: pair(g, 'after'),
    }))
  );
  if (result.rangeVersion === 'velocity') {
    console.table(
      [result.through, result.activeThrough, result.turns, result.activeTurns].map((g, i) => ({
        group: ['straight', 'straight held', 'turn', 'turn held'][i],
        n: g.n,
        held: g.held,
        lag: pair(g, 'lag'),
        hidden: pair(g, 'hidden'),
        centerMs: pair(g, 'centerMs'),
        maxOvershoot: pair(g, 'overshoot', 'max'),
        minClearance: pair(g, 'clearance', 'min'),
        pairedLag: g.delta.lag?.median.toFixed(2),
        pairedHidden: g.delta.hidden?.median.toFixed(2),
      }))
    );
  }
  if (result.rejected.length) console.warn(result.rejected);
  if (process.argv.includes('--save')) console.log(await saveRange(file, result));
}
