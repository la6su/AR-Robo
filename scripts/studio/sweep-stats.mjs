import { readFile, writeFile } from 'node:fs/promises';
import { dirname, basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { schedule } from './zet-sweep.js';

const median = (values) => {
  const arr = values.filter(Number.isFinite).sort((a, b) => a - b);
  return arr.length ? (arr[arr.length >> 1] + arr[(arr.length - 1) >> 1]) / 2 : null;
};
const stats = (values) => {
  const arr = values.filter(Number.isFinite).sort((a, b) => a - b);
  return arr.length
    ? {
        n: arr.length,
        min: arr[0],
        median: median(arr),
        p95: arr[Math.ceil(arr.length * 0.95) - 1],
        max: arr.at(-1),
      }
    : null;
};
// Position of the red witness and the animated model are measured in
// different parts of the same exposure. Calibrate each signal separately.
export function signals(r) {
  const [a, b] = r.obs;
  return {
    source: a.red > 0.06 ? a.redX : null,
    video: b.red > 0.045 ? b.redX : null,
    ray: b.teal > 0.035 ? b.tealX : null,
  };
}
export function calibrate(rows, stops) {
  const points = stops.map((x, step) => {
    const seq = rows.filter((r) => r.phase === 'calibrate' && r.step === step);
    const still = seq.filter((r) => r.media >= seq[0].media + 450 && r.id === 0);
    if (still.length < 5) throw Error('Missing calibration at ' + x);
    const signal = still.map(signals);
    const sample = { x, tag: median(still.map((r) => r.tag)) };
    for (const k of ['source', 'video', 'ray']) sample[k] = median(signal.map((s) => s[k]));
    if (!Object.values(sample).every(Number.isFinite)) throw Error('No optical signal at ' + x);
    return sample;
  });
  return fitSignals(points);
}
export function fitSignals(points) {
  const table = [...new Set(points.map((p) => p.x))]
    .sort((a, b) => a - b)
    .map((x) => {
      const same = points.filter((p) => p.x === x);
      return Object.fromEntries(Object.keys(same[0]).map((k) => [k, median(same.map((p) => p[k]))]));
    });
  for (const k of ['tag', 'source', 'video', 'ray'])
    if (table.some((p, i) => i && p[k] - table[i - 1][k] < 5))
      throw Error('Non-monotone ' + k + ' calibration');
  function map(v, k) {
    if (!Number.isFinite(v)) return null;
    const i = table.findIndex((p) => p[k] >= v);
    const end = i < 0 ? table.length - 1 : Math.max(1, i),
      a = table[end - 1],
      b = table[end];
    return a.tag + ((v - a[k]) * (b.tag - a.tag)) / (b[k] - a[k]);
  }
  return { table, points, map };
}
// A single crossing in the return direction. Never interpolate a lost span.
export function crossing(trace, key, dir, mid) {
  const times = [];
  for (let i = 1; i < trace.length; i++) {
    const a = trace[i - 1],
      b = trace[i];
    if (!Number.isFinite(a[key]) || !Number.isFinite(b[key]) || b.t - a.t > 80 || b.t <= a.t) continue;
    const x = dir * (a[key] - mid),
      y = dir * (b[key] - mid);
    if (x > 0 && y <= 0) times.push(a.t + ((b.t - a.t) * x) / (x - y));
  }
  return times.length === 1 ? times[0] : null;
}
export function inspectSweep(report, plan = schedule()) {
  const { segments, optical } = report;
  const [segment] = segments;
  if (
    report.error ||
    !report.ended ||
    segments.length !== 1 ||
    report.asset !== 'ray.glb' ||
    segment.stats?.clips?.[0]?.movingJoints !== 6 ||
    segment.stats.clips[0].clip !== 'Плавание' ||
    report.analysisSize?.join() !== '800,450' ||
    !segment.rows.every(
      (r, i, rows) =>
        r.background === 'native' &&
        r.flow &&
        r.display &&
        r.obs?.length === 2 &&
        Number.isFinite(r.obs[0]?.green) &&
        Number.isFinite(r.media) &&
        (!i || r.media > rows[i - 1].media) &&
        (r.id == null ? r.tag == null : r.id === 0 && Number.isFinite(r.tag))
    )
  )
    throw Error('Incomplete sweep');
  if (
    optical?.trials?.length !== plan.length ||
    optical.trials.some((t, i) => Object.keys(plan[i]).some((k) => t[k] !== plan[i][k]))
  )
    throw Error('Unexpected condition order');
  const { rows } = segment;
  const { points, table, map } = calibrate(rows, optical.stops);
  const mid = table.find((p) => p.x === 0).tag;
  const samples = rows.map((r) => {
    const v = signals(r);
    return {
      t: r.media,
      start: r.start,
      step: r.step,
      phase: r.phase,
      frame: r.frame,
      source: map(v.source, 'source'),
      video: map(v.video, 'video'),
      ray: map(v.ray, 'ray'),
      anchor: r.alpha > 0 ? r.anchorX : null,
      ...(r.baseline != null
        ? { baseline: r.baseline, other: r.alpha > 0 ? r.otherX : null, cut: r.cut }
        : {}),
      flag: r.obs[0].green,
      tag: r.tag,
      flow: r.flowBridge,
      retainedMs: r.retainedMs,
      brake: r.brake,
      early: r.early,
      alpha: r.alpha,
      state: r.state,
    };
  });
  return { mid, points, table, samples };
}

// Restrict each trial to its actual traverse. The first frame in a block
// may still show the previous resting position (the opposite endpoint).
export function measureTrial(trial, samples, mid, table) {
  const { index, dir, speed, mask, turn, begin, end } = trial;
  const rows = samples.filter((p) => p.phase === 'run' && p.step === index);
  const neutral = table.find((p) => p.x === -dir).tag;
  const rest = rows.filter(
    (p) => (p.start >= begin - 100 && p.start < begin + 45) || p.start >= end + 130
  );
  const validRest = rest.map((p) => p.source).filter(Number.isFinite);
  const bias = median(validRest) - neutral;
  if (validRest.length < 2 || Math.abs(bias) > 5) throw Error('Resting position changed at ' + index);
  const limit = table.find((p) => p.x === dir).tag + bias;
  const span = Math.abs(limit - neutral - bias);
  const near = rows.filter((p) => p.start >= turn - 65 && p.start <= turn + 220 && p.source != null);
  if (near.length < 3) throw Error('Missing turn at ' + index);
  const top = near.reduce((p, d) => (dir * (d.source - p.source) > 0 ? d : p));
  if (Math.abs(top.source - limit) > span * 0.1) throw Error('Missing turn at ' + index);
  const leg = 2000 / speed;
  const trace = rows
    .filter((p) => p.t >= top.t - leg * 0.85 && p.t <= top.t + leg * 0.85 + 180)
    .map((p) => ({ ...p, t: p.t - top.t }));
  const post = trace.filter((p) => p.t >= 0);
  const inbound = trace.filter((p) => p.t <= 0);
  const at = (k) => crossing(post, k, dir, mid);
  const from = at('source'),
    video = at('video'),
    ray = at('ray');
  const first = crossing(inbound, 'source', -dir, mid - dir * span * 0.25);
  const second = crossing(inbound, 'source', -dir, mid + dir * span * 0.25);
  const pxPerSecond =
    first != null && second != null && second > first ? (500 * span) / (second - first) : null;
  const diff = (a, b) => (a == null || b == null ? null : a - b);
  const kinetic = trace.filter((p) => p.t >= -55 && p.t <= 200);
  const returning = kinetic.filter((p) => p.t >= 0);
  if (
    returning.length < 4 ||
    kinetic.some((p) => !Number.isFinite(p.source) || !Number.isFinite(p.anchor))
  )
    throw Error('Incomplete tracking at turn ' + index);
  const lag = returning.reduce((a, b) =>
    dir * (b.anchor - b.source) > dir * (a.anchor - a.source) ? b : a
  );
  const peak = (seq, k) => seq.reduce((a, b) => (dir * (b[k] - a[k]) > 0 ? b : a));
  const apex = peak(kinetic, 'anchor');
  // Peak timing is quantized by the camera. Keep it separate from the
  // interpolated return crossing, which occurs well after the reversal.
  const observed = post.filter((p) => p.t <= 300);
  function peakTime(k) {
    if (observed.length < 6 || observed.some((p) => !Number.isFinite(p[k]))) return null;
    const point = peak(observed, k);
    return point === observed[0] || point === observed.at(-1) ? null : point.t;
  }
  const masked = trace.filter((d) => d.flag >= 0.015);
  if (
    !!mask !== !!masked.length ||
    (mask &&
      (!(trial.opened > trial.turn && trial.turn > trial.closed) ||
        !masked.some((p) => Math.abs(p.t) <= 50)))
  )
    throw Error('Shutter did not match in ' + index);
  const lost = trace.filter((d) => Math.abs(d.t) <= 125 && d.tag == null);
  const returned = lost.length ? post.find((d) => d.t > lost.at(-1).t && d.tag != null) : null;
  const excess = dir * (apex.anchor - limit);
  const lagPx = Math.max(0, dir * (lag.anchor - lag.source));
  return {
    index,
    dir,
    speed,
    mask,
    scheduledMs: mask ? trial.opened - trial.closed : 0,
    coverFrames: masked.length,
    missingId: lost.length,
    flowBridge: trace.filter((p) => p.flow).length,
    visible: trace.every((d) => d.anchor != null),
    minAlpha: Math.min(...trace.map((d) => d.alpha)),
    limit,
    bias,
    pxPerSecond,
    lagPx,
    lagFrame: lag.frame,
    peakPx: excess,
    overshootPx: Math.max(0, excess),
    peakFrame: apex.frame,
    firstReturnPx: returned && returned.anchor != null ? Math.abs(returned.anchor - returned.tag) : null,
    anchorTurnMs: apex.t,
    videoTurnMs: peakTime('video'),
    rayTurnMs: peakTime('ray'),
    sourceToVideo: diff(video, from),
    sourceToRay: diff(ray, from),
    videoToRay: diff(ray, video),
    trace,
  };
}

const keys = [
  'scheduledMs',
  'coverFrames',
  'missingId',
  'pxPerSecond',
  'lagPx',
  'peakPx',
  'overshootPx',
  'firstReturnPx',
  'anchorTurnMs',
  'videoTurnMs',
  'rayTurnMs',
  'sourceToVideo',
  'sourceToRay',
  'videoToRay',
];
function metrics(items) {
  return {
    n: items.length,
    above2: items.filter((t) => t.overshootPx > 2).length,
    ...Object.fromEntries(keys.map((k) => [k, stats(items.map((e) => e[k]))])),
  };
}
export function analyzeSweep(report) {
  const { mid, points, table, samples } = inspectSweep(report);
  const trials = report.optical.trials.map((t) => measureTrial(t, samples, mid, table));
  const speeds = [...new Set(trials.map((t) => t.speed))];
  const groups = speeds.flatMap((speed) =>
    [0, 67, 133].map((mask) => ({
      speed,
      mask,
      ...metrics(trials.filter((t) => t.mask === mask && t.speed === speed)),
    }))
  );
  const visible = trials.flatMap((t) => t.trace).filter((d) => d.tag != null && d.source != null);
  const refError = stats(visible.map((d) => Math.abs(d.tag - d.source)));
  const { settings, stats: summary } = report.segments[0];
  return {
    device: report.device,
    browser: report.browser,
    settings,
    analysisSize: report.analysisSize,
    hz: summary.completedHz,
    calibration: { points, table, mid, refError },
    groups,
    all: metrics(trials),
    speeds: speeds.map((speed) => ({ speed, ...metrics(trials.filter((t) => t.speed === speed)) })),
    early: samples.filter((p) => p.early).length,
    flowBridge: samples.filter((p) => p.flow).length,
    frames: samples.length,
    trialCount: trials.length,
    trials,
  };
}
export { stats, median };
export async function saveSweep(file, analysis) {
  const result = { source: basename(file), ...analysis };
  const root = join(dirname(file), basename(file, '.json') + '-analysis');
  const template = await readFile(new URL('./sweep-plot.html', import.meta.url), 'utf8');
  const json = JSON.stringify(result, (_, v) => (typeof v === 'number' ? +v.toFixed(4) : v));
  if (!template.includes('/* data */ null')) throw Error('Missing data slot');
  await writeFile(
    root + '.html',
    template.replace('/* data */ null', () => json.replaceAll('<', '\\u003c'))
  );
  await writeFile(root + '.json', json + '\n');
  return root + '.html';
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const file = process.argv[2];
  const result = analyzeSweep(JSON.parse(await readFile(file, 'utf8')));
  if (process.argv.includes('--save')) console.log(await saveSweep(file, result));
  console.table(
    result.groups.map((g) => ({
      speed: g.speed,
      mask: g.mask,
      n: g.n,
      above2: g.above2,
      ...Object.fromEntries(
        ['scheduledMs', 'pxPerSecond', 'lagPx', 'firstReturnPx', 'rayTurnMs', 'sourceToRay'].map((k) => [
          k,
          g[k]?.median?.toFixed(2) ?? '—',
        ])
      ),
      maxOvershootPx: g.overshootPx.max.toFixed(2),
    }))
  );
}
