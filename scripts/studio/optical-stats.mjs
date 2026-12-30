import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { percentile } from '../../lab/metrics.js';

const median = (values) => percentile(values);
const pair = (values) => [median(values), percentile(values, 0.95)];
const mean = (a) => a.reduce((s, n) => s + n, 0) / a.length;
const tag = (r) => r.obs[0].x;
const ray = (r) => r.obs[1].x;
const tint = (r) => r.obs[1].colorX;

// Compare the two observed phases, never the command time. Centering the
// three columns removes the intercept, including partial cycles and gaps.
function fit(rows, signal, omega) {
  const valid = rows.filter((r) => Number.isFinite(signal(r)));
  if (valid.length < 10) return null;
  const centered = (a) => {
    const m = mean(a);
    return a.map((v) => v - m);
  };
  const x = centered(valid.map(signal));
  const sin = centered(valid.map((r) => Math.sin(omega * r.media)));
  const cos = centered(valid.map((r) => Math.cos(omega * r.media)));
  const dot = (a, b) => a.reduce((s, v, i) => s + v * b[i], 0);
  const ss = dot(sin, sin),
    cc = dot(cos, cos),
    sc = dot(sin, cos),
    det = ss * cc - sc * sc;
  const sx = dot(sin, x),
    cx = dot(cos, x);
  if (det <= 0 || !dot(x, x)) return null;
  const b = (sx * cc - cx * sc) / det,
    c = (cx * ss - sx * sc) / det;
  return {
    phase: Math.atan2(c, b),
    amplitude: Math.hypot(b, c),
    r2: (b * sx + c * cx) / dot(x, x),
    n: x.length,
  };
}

function wave(rows, period) {
  const omega = (2 * Math.PI) / period;
  const input = fit(rows, tag, omega),
    output = fit(rows, ray, omega),
    color = fit(rows, tint, omega),
    decoded = fit(rows, (r) => r.tag, omega);
  function lag(a, b) {
    if (!a || !b) return null;
    const d = a.phase - b.phase;
    return Math.atan2(Math.sin(d), Math.cos(d)) / omega;
  }
  return {
    ms: lag(input, output),
    colorMs: lag(input, color),
    tagOffsetMs: lag(input, decoded),
    input,
    output,
    color,
    decoded,
  };
}

// A step index only groups the samples. Both edges come from the image,
// including blurred frames where the decoder returned no corners.
function crossing(before, after, signal, minimum) {
  function level(group) {
    return median(group.filter((r) => r.media >= group.at(-1).media - 195).map(signal));
  }
  const a = level(before),
    b = level(after);
  if (a == null || b == null || Math.abs(b - a) < minimum) return null;
  const rows = [before.at(-1), ...after];
  const progress = rows.map((r) => (Number.isFinite(signal(r)) ? (signal(r) - a) / (b - a) : NaN));
  for (let i = 1; i < rows.length - 1; i++) {
    const u = progress[i - 1],
      v = progress[i];
    if (u < 0.5 && v >= 0.5 && progress[i + 1] >= 0.5) {
      const t0 = rows[i - 1].media,
        t1 = rows[i].media;
      return { i, t0, t1, t: t0 + ((t1 - t0) * (0.5 - u)) / (v - u), delta: b - a };
    }
  }
  return null;
}
export function analyze(report) {
  const all = report.segments[0]?.rows;
  if (
    report.error ||
    !all?.length ||
    all.some(
      (r, i) => !Number.isFinite(r.media) || (i && r.media <= all[i - 1].media) || r.obs?.length !== 2
    )
  )
    throw Error('Expected synchronized observations with ascending video timestamps');
  const { period, a } = report.optical;
  const groups = Array.from({ length: 25 }, (_, i) =>
    all.filter((r) => r.phase === 'step' && r.step === i)
  );
  const edges = [];
  for (let i = 1; i < groups.length; i++) {
    const prev = groups[i - 1],
      next = groups[i];
    if (!prev.length || !next.length) continue;
    const source = crossing(prev, next, tag, a.side * 0.16),
      target = crossing(prev, next, ray, a.side * 0.16);
    if (!source || !target || target.delta * source.delta <= 0) continue;
    edges.push({
      step: i,
      frames: target.i - source.i,
      ms: target.t - source.t,
      rawMs: target.t1 - source.t1,
      range: [target.t0 - source.t1, target.t1 - source.t0],
      dx: [source.delta, target.delta],
      missed: next.filter((r) => r.id !== 0).length,
    });
  }
  const sine = all.filter((r) => r.phase === 'sine');
  const steady = (rows) =>
    rows.filter((r) => r.media - rows[0].media >= 400 && rows.at(-1).media - r.media >= 400);
  const s = wave(steady(sine), period);
  // Four disjoint three-cycle windows expose drift that a single phase
  // estimate hides. They are descriptive, not independent trials.
  s.blocksMs = Array.from({ length: 4 }, (_, i) => {
    const block = sine.filter((r) => Math.floor((r.media - sine[0].media) / (3 * period)) === i);
    return wave(steady(block), period).ms;
  });
  const times = Object.fromEntries(
    [
      'rt',
      'capture',
      'worker',
      'nativeMs',
      'scaleMs',
      'grayMs',
      'prepareMs',
      'outMs',
      'blitMs',
      'drawMs',
      'readMs',
      'detectMs',
      'poseMs',
      'probeMs',
      'render',
    ].map((k) => [k, pair(all.map((r) => r[k]))])
  );
  return {
    browser: report.browser,
    inputs: [...new Set(all.map((r) => (r.input || 'canvas') + '/' + (r.format || 'unknown')))],
    bright: !!report.optical.bright,
    steps: edges.length,
    stepMs: pair(edges.map((e) => e.ms)),
    rawMs: pair(edges.map((e) => e.rawMs)),
    frames: pair(edges.map((e) => e.frames)),
    sine: s,
    times,
    edges,
  };
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  for (const path of process.argv.slice(2)) {
    const report = JSON.parse(await readFile(path, 'utf8'));
    for (const segment of report.segments) {
      const data = analyze({ ...report, segments: [segment] });
      console.log(
        JSON.stringify({ path, section: segment.name, ...data }, (k, v) =>
          typeof v === 'number' ? +v.toFixed(3) : v
        )
      );
    }
  }
