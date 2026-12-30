import { readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRecovery } from '../../src/studio/recovery.js';
import { markerCenter, project } from './drift-stats.mjs';
import { percentile } from '../../lab/metrics.js';

const distance = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const peak = (rows, key) => Math.max(...rows.map((r) => r[key]));
const range = (xs) => [Math.min(...xs), percentile(xs), Math.max(...xs)];

// Associate every onAfterRender sample with its camera result. Some sections
// begin with a subframe of the previous result. The draw counter is global.
export function timeline(report) {
  const { K, segments } = report;
  const rows = segments.flatMap((s) => s.rows);
  const rendered = segments.flatMap((s) => s.rendered);
  const first = rows[0];
  const submit = (r) => r.start + r.rt + r.render;
  const base = first.draws - rendered.findIndex(([t]) => Math.abs(t - submit(first)) < 1);
  const byDraw = new Map(rows.map((r) => [r.draws - base, r]));
  if (
    !report.ended ||
    report.error ||
    byDraw.size !== rows.length ||
    rows.some(
      (r) =>
        !r.shown ||
        r.earlyMs != null ||
        r.recoveryMs ||
        !(Math.abs(rendered[r.draws - base]?.[0] - submit(r)) < 1)
    )
  ) {
    throw Error('Expected a complete, uncorrected ZET trace with matched draw counters');
  }
  const draws = [],
    events = [];
  let row,
    lastHit,
    missed = 0;
  for (const [i, [t, x, y, mm]] of rendered.entries()) {
    const update = byDraw.get(i);
    if (update) {
      row = update;
      if (row.id != null) {
        if (missed && lastHit && row.id === lastHit.id) {
          events.push({ t, frame: row.frame, missed, gapMs: row.media - lastHit.media });
        }
        lastHit = row;
        missed = 0;
      } else missed++;
    }
    if (!row) continue;
    // Keep the actual first and second subframe translations. Their rotation
    // is identical and is available in the pre-subframe pose.
    const z = mm / 1000;
    const pose = {
      t: [((x - K.cx) * z) / K.fx, ((y - K.cy) * z) / K.fy, z],
      R: row.shown.slice(3),
    };
    draws.push({ t, pose, update });
  }
  if (!events.length) throw Error('No visible reacquisitions in trace');
  return { draws, events, K, rows: rows.length };
}

// hz=0 uses only the old, irregular render times. For a simulated display
// compare BOTH versions on the same tick, taking the latest available draw.
export function replay({ draws, K }, hz = 0, phase = 0) {
  const rec = createRecovery();
  const points = [];
  let previous,
    current,
    tick = draws[0].t + phase;
  function record(t) {
    const before = project(current.pose.t, K);
    const after = project(rec.shown.t, K);
    const p = {
      t,
      before,
      after,
      offset: distance(before, after),
      stepBefore: previous ? distance(previous.before, before) : 0,
      stepAfter: previous ? distance(previous.after, after) : 0,
      duration: rec.duration,
    };
    if (!hz && current.update?.corners) {
      const marker = markerCenter(current.update.corners);
      p.markerBefore = distance(before, marker);
      p.markerAfter = distance(after, marker);
    }
    points.push(p);
    previous = p;
  }
  for (const draw of draws) {
    if (hz) {
      while (tick < draw.t) {
        if (rec.active) rec.sample(tick);
        record(tick);
        tick += 1000 / hz;
      }
    }
    current = draw;
    if (draw.update) rec.update({ ...draw.update, pose: draw.pose }, K, draw.t);
    else rec.sample(draw.t, draw.pose);
    if (!hz) record(draw.t);
  }
  return points;
}

function transitions(points, events) {
  return events.map((e, i) => {
    const next = events[i + 1]?.t ?? Infinity;
    const block = points.filter((p) => p.t >= e.t && p.t < next && p.t < e.t + 170);
    const start = block[0];
    const end = block.findIndex((p) => !p.duration);
    const window = end < 0 ? block : block.slice(0, end + 1);
    const settled = window.find((p) => p.offset <= 1);
    return {
      ...e,
      duration: start.duration,
      firstBefore: start.stepBefore,
      firstAfter: start.stepAfter,
      maxBefore: peak(window, 'stepBefore'),
      maxAfter: peak(window, 'stepAfter'),
      initialOffset: start.offset,
      withinOnePxMs: settled ? settled.t - e.t : null,
      exactMs: end < 0 ? null : block[end].t - e.t,
    };
  });
}

// Best integer-refresh shift between the two displayed trajectories. Positive
// means the smoothed path trails the old path. This is local to the burst.
function fitDelay(points, start, end, hz) {
  const a = points.findIndex((p) => p.t >= start);
  const b = points.findIndex((p) => p.t >= end);
  let best = Infinity,
    lag;
  const limit = Math.ceil(0.12 * hz);
  for (let k = -limit; k <= limit; k++) {
    let sum = 0;
    for (let i = a; i < b; i++) sum += distance(points[i].after, points[i - k].before) ** 2;
    if (sum < best) {
      best = sum;
      lag = (k * 1000) / hz;
    }
  }
  return lag;
}

export function analyzeRecovery(report) {
  const data = timeline(report);
  const { events, rows, draws } = data;
  const original = replay(data);
  const first = events[0].t;
  const last = events.at(-1).t;
  const start = first - 125,
    end = last + 250;
  const window = (points) => points.filter((p) => p.t >= start && p.t <= end);
  const stable = original.filter((p) => !events.some((e) => p.t >= e.t && p.t < e.t + 120));
  const measured = original.filter((p) => p.markerBefore != null && p.duration);
  const records = transitions(original, events);
  const summarize = (points) => {
    const burst = window(points);
    return {
      maxBefore: peak(burst, 'stepBefore'),
      maxAfter: peak(burst, 'stepAfter'),
      maxOffset: peak(burst, 'offset'),
    };
  };
  const traces = {};
  const phases = 36;
  const displays = [30, 60, 120].map((hz) => {
    const cases = Array.from({ length: phases }, (_, i) => {
      const points = replay(data, hz, (1000 * i) / (hz * phases));
      const stats = summarize(points);
      const returns = transitions(points, events);
      const delay = fitDelay(points, first, last + 120, hz);
      if (!i) traces[hz] = window(points);
      return {
        ...stats,
        delay,
        lastWithinOnePx: returns.at(-1).withinOnePxMs,
        lastExact: returns.at(-1).exactMs,
      };
    });
    const ranges = Object.fromEntries(
      Object.keys(cases[0]).map((key) => [key, range(cases.map((c) => c[key]))])
    );
    return { hz, ...ranges };
  });
  const summary = {
    rows,
    draws: draws.length,
    analysisSize: report.analysisSize,
    outside120ms: { draws: stable.length, maxOffset: peak(stable, 'offset') },
    originalSchedule: {
      ...summarize(original),
      maxFirstBefore: peak(records, 'firstBefore'),
      maxFirstAfter: peak(records, 'firstAfter'),
      markerOnCorrectedHits: {
        n: measured.length,
        before: range(measured.map((p) => p.markerBefore)),
        after: range(measured.map((p) => p.markerAfter)),
      },
      events: records,
    },
    phases,
    rangeOrder: ['min', 'median', 'max'],
    displays,
  };
  return { summary, traces: { ...traces, original: window(original) } };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const file = process.argv[2];
  const { summary, traces } = analyzeRecovery(JSON.parse(await readFile(file, 'utf8')));
  const round = (_, v) => (typeof v === 'number' ? +v.toFixed(4) : v);
  const json = JSON.stringify({ source: basename(file), ...summary }, round, 2);
  if (process.argv.includes('--save')) {
    const template = await readFile(new URL('./recovery-plot.html', import.meta.url), 'utf8');
    const data = JSON.stringify({ summary, traces }, round);
    await writeFile(join(dirname(file), 'zet-recovery.html'), template.replace('/* data */ null', data));
    await writeFile(join(dirname(file), 'zet-recovery.json'), json + '\n');
  } else console.log(json);
}
