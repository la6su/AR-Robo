import fs from 'node:fs';
import { project } from '../lab/tracker.js';
import { createSession, profile } from '../lab/metrics.js';
import { createContinuity } from '../lab/continuity.js';
import assert from 'node:assert/strict';
const name = process.argv[2] || 'results/zet-1798529429524.json';
const { frames, width, height, K, sizeMeters, baseline, experiment, marks } = JSON.parse(
  fs.readFileSync(name, 'utf8')
);
const round = (v) => Math.round(v * 1000) / 1000;
const elapsed = (f) => f.at(-1).start - f[0].start;
const accept = (state) => ['partial', 'tracking', 'predicted'].includes(state);
const modes = ['baseline', 'state'];
const branches = modes.map(() => createContinuity());
for (const f of frames) {
  modes.forEach((key, i) => {
    const v = branches[i].update(
      f.detected ? { id: 0, pose: f.pose } : null,
      f.start,
      K,
      i ? f.partial : null
    );
    assert.equal(v.state, f[key]);
    assert.equal(v.alpha, i ? f.alpha : f.baselineAlpha);
  });
}
function session(list, key) {
  const s = createSession();
  for (const f of list) s.record({ ...f, state: f[key] });
  return s.read();
}
assert.deepEqual(session(frames, 'baseline'), baseline);
assert.deepEqual(session(frames, 'state'), experiment);
function describe(list) {
  return {
    startMs: list[0].start,
    endMs: list.at(-1).start,
    frames: list.length,
    inputHz: round(((list.length - 1) * 1000) / elapsed(list)),
    attempts: list.filter((f) => Number.isFinite(f.timings.partialMs)).length,
    partialMs: profile(list).partialMs,
    trackerMs: profile(list).ms,
    rawHits: list.filter((f) => f.detected).length,
    extraObservations: list.filter((f) => f.partial).length,
    intervalsOver150ms: list.filter((f, i) => i && f.start - list[i - 1].start > 150).length,
    baseline: session(list, 'baseline'),
    experiment: session(list, 'state'),
  };
}
// Polygon clipping on projected outer corners. This estimates off-screen area only.
function area(poly) {
  return (
    Math.abs(
      poly.reduce((sum, [x, y], i) => {
        const [u, v] = poly[(i + 1) % poly.length];
        return sum + x * v - y * u;
      }, 0)
    ) / 2
  );
}
function clip(poly, d) {
  const out = [];
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i],
      b = poly[(i + 1) % poly.length],
      m = d(a),
      n = d(b);
    if (m >= 0) out.push(a);
    if (m >= 0 !== n >= 0) out.push(a.map((x, j) => x + ((b[j] - x) * m) / (m - n)));
  }
  return out;
}
function outside(f) {
  const quad = project(f.partial.pose, K, sizeMeters);
  const bounds = {
    left: (p) => p[0],
    right: (p) => width - p[0],
    top: (p) => p[1],
    bottom: (p) => height - p[1],
  };
  let poly = quad;
  const edges = [];
  for (const [label, d] of Object.entries(bounds)) {
    if (quad.some((p) => d(p) < 0)) edges.push(label);
    poly = clip(poly, d);
  }
  return {
    pts: f.start,
    edges,
    pct: round(100 * (1 - area(poly) / area(quad))),
    support: f.partial.support,
    residualPx: round(f.partial.rms),
  };
}
const events = [];
for (let i = 1; i < frames.length; i++) {
  if (!frames[i - 1].detected || frames[i].detected) continue;
  let j = i;
  while (j < frames.length && !frames[j].detected) j++;
  const gap = frames.slice(i, j);
  const partial = gap.filter((f) => f.partial).map(outside);
  events.push({
    phase: gap[0].phase,
    startMs: gap[0].start,
    returnMs: frames[j]?.start ?? null,
    fromFirstMissMs: frames[j] ? round(frames[j].start - frames[i].start) : null,
    misses: j - i,
    partial,
    peakOffscreenPercent: partial.length ? Math.max(...partial.map((p) => p.pct)) : null,
    fullyBridged: modes.map(
      (k) =>
        j < frames.length &&
        gap.every((f, r) => accept(f[k]) && f.start - frames[i + r - 1].start <= 150) &&
        frames[j].start - frames[j - 1].start <= 150
    ),
  });
}
const phases = {};
for (const phase of ['ready', 'hand', 'edge'])
  phases[phase] = describe(frames.filter((f) => f.phase === phase));
const output = {
  source: name,
  marks,
  method:
    'One ZET capture. Replayed both continuity branches, checked every state and alpha against live. Operator stage changes precede chat prompts. Cropping from projected partial pose, no ground truth. Fully bridged = baseline then experiment. Skipped input intervals over 150 ms break runs. No audio or recorded images.',
  total: describe(frames),
  afterPreparation: describe(frames.filter((f) => f.phase !== 'ready')),
  phases,
  events,
};
console.log(JSON.stringify(output, (_, n) => (typeof n === 'number' ? round(n) : n), 2));
