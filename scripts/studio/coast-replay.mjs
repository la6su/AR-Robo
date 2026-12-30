import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { basename, dirname, join } from 'node:path';
import { createContinuity } from '../../lab/continuity.js';
import { percentile } from '../../lab/metrics.js';
import { createMotionBrake } from '../../src/studio/motion-brake.js';
import { createRecovery } from '../../src/studio/recovery.js';
import { markerCenter, project } from './drift-stats.mjs';
import { liveRecovery } from './recovery-live.mjs';

const unpack = (a) => ({ t: a.slice(0, 3), R: a.slice(3) });
const distance = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const atPoint = ({ R, t: [, , z] }, [x, y], K) => ({
  R,
  t: [((x - K.cx) * z) / K.fx, ((y - K.cy) * z) / K.fy, z],
});
const peak = (a) => Math.max(0, ...a);
const median = (a) => {
  const v = a.slice().sort((x, y) => x - y);
  return v.length ? (v[Math.floor(v.length / 2)] + v[Math.floor((v.length - 1) / 2)]) / 2 : null;
};

// Older logs lack the explicit flowBridge flag. Flow copies the last
// decoded depth and orientation exactly. Require the early draw to match
// the partial translation too, rather than equating earlyMs with flow.
function optical(row, last, early, K) {
  if (row.state !== 'partial') return false;
  if (row.flowBridge != null) return row.flowBridge;
  return (
    row.earlyMs != null &&
    !!last?.raw &&
    !!early &&
    row.filtered.slice(2).every((v, i) => v === last.raw[i + 2]) &&
    distance(project(row.filtered, K), early.slice(1, 3)) < 0.001
  );
}
function tracker(K, coastAfterFlow) {
  const filter = createContinuity({ coastAfterFlow }),
    brake = createMotionBrake();
  return (r, raw, flow) => {
    const hit = raw ? { id: r.id, pose: unpack(raw) } : null;
    const partial = flow ? { flow: true, pose: flow } : null;
    const o = filter.update(hit, r.expected, K, partial, r.window, r.media);
    return brake(o, K, r.expected, r.media, hit);
  };
}

// Keep the real display schedule. Measured targets already include video
// synchronization and intermediate draws. During misses the synchronizer
// passes the filter through, so recompute those targets from past inputs.
function replay(segment, K, coastAfterFlow) {
  const { rows, rendered } = segment;
  const update = tracker(K, coastAfterFlow),
    rec = createRecovery();
  const draws = [],
    observations = [];
  let i = 0,
    filterError = 0;
  for (const [j, r] of rows.entries()) {
    while (!j && rendered[i]?.[4] < r.draws) i++;
    if (rendered[i]?.[4] !== r.draws) throw Error('Missing draw for ' + r.frame);
    const bridge = optical(r, rows[j - 1], rendered[i - 1], K);
    if (r.state === 'partial' && !bridge)
      throw Error('Cannot reconstruct an edge observation from filtered pose');
    const o = update(r, r.raw, bridge ? unpack(r.filtered) : null);
    if (o.state !== r.state || !r.shown || !o.pose)
      throw Error('Incompatible tracking trace ' + r.frame);
    filterError = Math.max(filterError, distance(project(o.pose.t, K), project(r.filtered, K)));
    const ref = r.corners && markerCenter(r.corners);
    const end = rows[j + 1]?.draws ?? Infinity;
    while (i < rendered.length && rendered[i][4] < end) {
      const [t, x, y, , id, u, v, start, , alpha] = rendered[i];
      const main = id === r.draws;
      const pose =
        o.state === 'predicted' || o.state === 'fading' ? o.pose : atPoint(unpack(r.shown), [u, v], K);
      const time = main && start != null && start !== rendered[i - 1]?.[7] ? start : t;
      const shown = main
        ? rec.update({ ...o, pose, side: r.side, id: r.id, alpha, reappeared: r.reappeared }, K, time)
        : rec.sample(time, pose);
      const actual = project(shown.t, K),
        target = project(pose.t, K);
      const prev = draws.at(-1);
      const d = {
        frame: r.frame,
        t,
        main,
        bridge,
        state: r.state,
        actual,
        target,
        marker: main ? ref : null,
        step: prev ? distance(actual, prev.actual) : 0,
        offset: distance(actual, target),
        duration: rec.duration,
        start: rec.startedAt,
        error: main && ref ? distance(actual, ref) : null,
        baselineError: distance(actual, [x, y]),
        index: draws.length,
      };
      draws.push(d);
      if (main) observations.push(d);
      i++;
    }
  }
  if (i !== rendered.length) throw Error('Unmatched draws');
  return { draws, observations, filterError, renderError: peak(draws.map((d) => d.baselineError)) };
}

function event(run, index) {
  const { observations, draws } = run;
  const hit = observations[index];
  const before = draws[hit.index - 1];
  let prev = index - 1;
  while (prev >= 0 && !observations[prev].marker) prev--;
  if (prev < 1) throw Error('Missing approach');
  const start = observations[prev],
    prior = observations[prev - 1];
  const dir = prior.marker ? Math.sign(start.marker[0] - prior.marker[0]) : null;
  const block = [];
  for (let i = hit.index; i < draws.length; i++) {
    const d = draws[i];
    if (d.start != null && d.start !== hit.start) break;
    block.push(d);
    if (!d.duration) break;
  }
  const elapsed = (d) => (d ? d.t - hit.t : null);
  return {
    frame: hit.frame,
    missed: index - prev - 1,
    lastForecast: before.actual,
    first: hit.actual,
    marker: hit.marker,
    gap: distance(before.actual, hit.target),
    firstError: hit.error,
    firstStep: hit.step,
    // At reacquisition only. The physical marker is unknown inside the gap.
    pastX: dir ? Math.max(0, dir * (hit.actual[0] - hit.marker[0])) : null,
    peak: peak(block.map((d) => d.step)),
    duration: hit.duration,
    within1: elapsed(block.find((d) => d.offset <= 1)),
    settled: elapsed(block.find((d) => !d.duration)),
  };
}

// Withhold two consecutive readings after a simulated optical translation.
// The partial uses only the current measured centre and the last verified
// depth and orientation. Neither hidden reading enters the estimator.
function masked(rows, K) {
  const cases = [];
  for (let i = 3; i < rows.length - 2; i++) {
    const sequence = rows.slice(i - 3, i + 3);
    if (sequence.some((r) => r.id !== 0 || !r.raw || !r.corners)) continue;
    const previous = rows[i - 1],
      flowRow = rows[i];
    const start = project(previous.raw, K),
      origin = project(flowRow.raw, K);
    const flow = atPoint(unpack(previous.raw), origin, K);
    const travel = distance(start, origin);
    if (!travel) continue;
    const dir = origin.map((v, k) => (v - start[k]) / travel);
    const along = (p) => dir.reduce((s, v, k) => s + v * (p[k] - origin[k]), 0);
    function run(enabled) {
      const feed = tracker(K, enabled);
      for (const r of sequence.slice(0, 3)) feed(r, r.raw);
      const sample = feed(flowRow, null, flow);
      if (sample.state !== 'partial') return;
      const predicted = sequence.slice(4).map((r) => feed(r, null).pose);
      if (!predicted.every(Boolean)) return;
      return predicted.map((p) => project(p.t, K));
    }
    const before = run(false),
      after = run(true);
    if (!before || !after) continue;
    const truth = sequence.slice(4).map((r) => markerCenter(r.corners));
    // Measure excess along the incoming heading beyond the furthest
    // observed position up to that frame, including the partial origin.
    const limit = truth.map((_, j) => peak(truth.slice(0, j + 1).map(along)));
    const metrics = (points) => ({
      first: distance(points[0], truth[0]),
      second: distance(points[1], truth[1]),
      excess: peak(points.map((p, j) => along(p) - limit[j])),
      travel: peak(points.map(along)),
    });
    cases.push({
      frame: flowRow.frame,
      fast: travel >= 0.14 * previous.side,
      turning: along(truth[0]) < 0 || along(truth[1]) < along(truth[0]),
      before: metrics(before),
      after: metrics(after),
    });
  }
  function summarize(items) {
    const score = (k) =>
      items.length
        ? {
            first: median(items.map((d) => d[k].first)),
            second: median(items.map((d) => d[k].second)),
            maxExcess: peak(items.map((d) => d[k].excess)),
            excessOver1: items.filter((d) => d[k].excess > 1).length,
            maxTravel: peak(items.map((d) => d[k].travel)),
          }
        : null;
    return {
      n: items.length,
      better: items.filter((d) => d.after.second < d.before.second - 0.001).length,
      worse: items.filter((d) => d.after.second > d.before.second + 0.001).length,
      before: score('before'),
      after: score('after'),
    };
  }
  return {
    all: summarize(cases),
    fast: summarize(cases.filter((d) => d.fast)),
    turns: summarize(cases.filter((d) => d.turning)),
    fastTurns: summarize(cases.filter((d) => d.fast && d.turning)),
    fastCases: cases.filter((d) => d.fast),
  };
}

// Stress case using the actual approach and timestamps. Reverse the last
// displacement either on the flow frame or directly after it. In the
// latter case both hypotheses have identical inputs during the outage.
function stress(segment, K, index) {
  const { rows } = segment;
  const previous = project(rows[index - 1].raw, K),
    bridge = rows[index];
  const origin = project(bridge.filtered, K);
  const incoming = origin.map((v, k) => v - previous[k]);
  function run(visibleTurn, enabled) {
    const update = tracker(K, enabled);
    for (const r of rows.slice(index - 3, index)) update(r, r.raw);
    const start = visibleTurn ? previous.map((v, k) => v - incoming[k]) : origin;
    const flow = atPoint(unpack(bridge.filtered), start, K);
    update(bridge, null, flow);
    return rows.slice(index + 1, index + 3).map((r, i) => {
      const point = project(update(r, null).pose.t, K);
      const reference = start.map((v, k) => v - (i + 1) * incoming[k]);
      return { travel: distance(point, start), error: distance(point, reference) };
    });
  }
  return {
    frame: bridge.frame,
    step: Math.hypot(...incoming),
    visible: { before: run(true, false), after: run(true, true) },
    hidden: { before: run(false, false), after: run(false, true) },
  };
}

export function compareCoast(report) {
  const live = liveRecovery(report);
  const segment = report.segments.find((s) => s.name === 'reverse');
  if (!segment || !live.turns) throw Error('Expected --turns run');
  const K = report.K;
  const before = replay(segment, K, false),
    after = replay(segment, K, true);
  if (before.filterError > 0.001 || before.renderError > 0.5)
    throw Error('Baseline diverged ' + before.filterError + ' ' + before.renderError);
  const changes = [],
    events = [];
  const samples = before.observations.map((d, i) => {
    const next = after.observations[i];
    if (i > 0 && d.marker && !before.observations[i - 1].marker) {
      events.push({ frame: d.frame, before: event(before, i), after: event(after, i) });
    }
    if (distance(d.target, next.target) > 0.001) changes.push(d.frame);
    return {
      frame: d.frame,
      state: d.state,
      marker: d.marker,
      before: d.actual,
      after: next.actual,
      bridge: d.bridge,
    };
  });
  const cases = before.observations.filter(
    (d, i) =>
      d.bridge &&
      i >= 3 &&
      before.observations.slice(i - 3, i).every((p) => p.state === 'tracking') &&
      before.observations[i + 1]?.state === 'predicted' &&
      before.observations[i + 2]?.state === 'predicted'
  );
  const summary = (key) => {
    const errors = samples.filter((d) => d.marker).map((d) => distance(d[key], d.marker));
    return {
      hits: errors.length,
      median: median(errors),
      p95: percentile(errors, 0.95),
      max: peak(errors),
      medianReturnError: median(events.map((e) => e[key].firstError)),
    };
  };
  const result = {
    frames: segment.rows.length,
    draws: before.draws.length,
    baseline: { filterPx: before.filterError, renderPx: before.renderError },
    partialCount: report.segments.flatMap((s) => s.rows).filter((r) => r.state === 'partial').length,
    flowFrames: samples.filter((d) => d.bridge).map((d) => d.frame),
    changes,
    markerErrorPx: { before: summary('before'), after: summary('after') },
    events,
    samples,
    masked: masked(segment.rows, K),
    stress: cases.map((d) => stress(segment, K, before.observations.indexOf(d))),
  };
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const file = process.argv[2];
  const data = { source: basename(file), ...compareCoast(JSON.parse(await readFile(file, 'utf8'))) };
  const json = JSON.stringify(data, (_, v) => (typeof v === 'number' ? +v.toFixed(6) : v), 2);
  if (process.argv.includes('--save')) {
    const root = join(dirname(file), 'zet-coast-replay');
    const template = await readFile(new URL('./coast-plot.html', import.meta.url), 'utf8');
    await writeFile(
      root + '.html',
      template.replace('/* data */ null', () =>
        JSON.stringify(JSON.parse(json)).replaceAll('<', '\\u003c')
      )
    );
    await writeFile(root + '.json', json + '\n');
  } else console.log(json);
}
