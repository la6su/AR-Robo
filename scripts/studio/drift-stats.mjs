import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { quaternion } from '../../lab/continuity.js';
import { percentile, poseNoise } from '../../lab/metrics.js';

const diff = (a, b) => a.map((x, i) => x - b[i]);
const norm = (a) => Math.hypot(...a);
const unit = (a) => a.map((x) => x / norm(a));
const dot = (a, b) => a.reduce((s, x, i) => s + x * b[i], 0);
const vecMean = (a) => a[0].map((_, i) => a.reduce((s, p) => s + p[i], 0) / a.length);
const angle = (a, b) => (Math.acos(Math.min(1, Math.abs(dot(a, b)))) * 360) / Math.PI;
const interpolate = (a, b, t) => a.map((x, i) => x + (b[i] - x) * t);
const rotation = (p) => quaternion(p.slice(3));
const align = (q, base) => (dot(q, base) < 0 ? q.map((x) => -x) : q);
const distribution = (v) => (v.length ? [percentile(v), percentile(v, 0.95), Math.max(...v)] : null);
export function project(p, k) {
  return [k.cx + (k.fx * p[0]) / p[2], k.cy + (k.fy * p[1]) / p[2]];
}
// The intersection of diagonals is the perspective image of the square's centre.
// This is an internal reference from the same observation, not ground truth.
export function markerCenter([a, b, c, d]) {
  const u = diff(c, a),
    v = diff(d, b),
    w = diff(b, a);
  const cross = (p, q) => p[0] * q[1] - p[1] * q[0];
  return interpolate(a, c, cross(w, v) / cross(u, v));
}
function meanPose(rows, key, k) {
  if (!rows.length) return null;
  const ps = rows.map((r) => r[key]);
  return {
    xy: vecMean(ps.map((p) => project(p, k))),
    t: vecMean(ps.map((p) => p.slice(0, 3))),
    q: unit(vecMean(ps.map((p) => align(rotation(p), rotation(ps[0]))))),
  };
}
function stationary(rows, key, k) {
  const frames = rows.map((r) => ({
    detected: !!r.raw && !!r[key],
    start: r.media,
    K: k,
    pose: r[key] && { t: r[key].slice(0, 3), R: r[key].slice(3) },
  }));
  const measured = rows.filter((r) => r.raw && r[key]);
  const first = meanPose(
    measured.filter((r) => r.media < rows[0].media + 1000),
    key,
    k
  );
  const last = meanPose(
    measured.filter((r) => r.media > rows.at(-1).media - 1000),
    key,
    k
  );
  return {
    ...poseNoise(frames, 'pose'),
    drift:
      first && last
        ? {
            px: norm(diff(last.xy, first.xy)),
            mm: norm(diff(last.t, first.t)) * 1000,
            deg: angle(first.q, last.q),
          }
        : null,
  };
}
// Nonuniform sampling. Skip missing poses and slow/stalled intervals. This
// high-frequency component also includes real accelerations of the hand.
export function residual(rows, i, key, k) {
  const a = rows[i - 1],
    b = rows[i],
    c = rows[i + 1];
  if (![a, b, c].every((r) => r?.raw && r[key])) return null;
  const t = b.media - a.media,
    u = c.media - b.media;
  if (Math.min(t, u) < 15 || Math.max(t, u) > 80 || c.frame - a.frame !== 2) return null;
  const fraction = t / (t + u),
    q = rotation(a[key]);
  const xy = interpolate(project(a[key], k), project(c[key], k), fraction);
  const r = unit(interpolate(q, align(rotation(c[key]), q), fraction));
  return { px: norm(diff(project(b[key], k), xy)), deg: angle(rotation(b[key]), r) };
}
export function analyzeDrift(report) {
  if (
    !report.ended ||
    report.error ||
    !report.K ||
    report.segments.map((s) => s.name).join('/') !== 'still/move/turn'
  )
    throw Error('Incomplete tracking run');
  const k = report.K,
    [still, move, turn] = report.segments;
  const all = report.segments.flatMap((s) => s.rows);
  const keys = ['raw', 'filtered', 'shown'];
  const select = (fn) => Object.fromEntries(keys.map((key) => [key, fn(key)]));
  const verify = (s) =>
    s.rows.every(
      (r, i) =>
        r.flow &&
        r.display &&
        r.background === 'native' &&
        (!i || r.media > s.rows[i - 1].media) &&
        (r.id !== 0 || (r.raw && r.shown && r.corners))
    );
  if (!report.segments.every(verify)) throw Error('Missing poses or mixed clocks');
  function block(rows) {
    const hits = rows.filter((r) => r.raw);
    if (!hits.length) return null;
    const offsets = hits.map((r) => norm(diff(project(r.shown, k), markerCenter(r.corners))));
    const xy = hits.map((r) => project(r.raw, k));
    const yaw = hits.map((r) => (Math.atan2(r.raw[6], r.raw[3]) * 180) / Math.PI);
    const range = (a) => [Math.min(...a), Math.max(...a)];
    return {
      duration: (rows.at(-1).media - rows[0].media) / 1000,
      hits: hits.length,
      n: rows.length,
      side: percentile(hits.map((r) => r.side)),
      x: range(xy.map((p) => p[0])),
      y: range(xy.map((p) => p[1])),
      yaw: range(yaw),
      offset: distribution(offsets),
      angle: distribution(hits.map((r) => angle(rotation(r.shown), rotation(r.raw)))),
      irregularity: select((key) => {
        const values = rows.map((r, i) => residual(rows, i, key, k)).filter(Boolean);
        return {
          n: values.length,
          px: distribution(values.map((x) => x.px)),
          deg: distribution(values.map((x) => x.deg)),
        };
      }),
    };
  }
  const missed = [];
  for (let i = 0; i < all.length; i++) {
    if (all[i].raw) continue;
    const start = i,
      prior = all[i - 1];
    while (i + 1 < all.length && !all[i + 1].raw) i++;
    const rows = all.slice(start, i + 1),
      next = all[i + 1];
    const correction =
      next?.shown && rows.at(-1).shown
        ? norm(diff(project(next.shown, k), project(rows.at(-1).shown, k)))
        : null;
    missed.push({
      frame: all[start].frame,
      seconds: (all[start].start - all[0].start) / 1000,
      count: rows.length,
      predicted: rows.filter((r) => r.state === 'predicted').length,
      alpha: Math.min(...rows.map((r) => r.alpha)),
      gapMs: prior && next ? next.media - prior.media : null,
      correction,
    });
  }
  // Start the active window when the centre moves beyond 5% of the tag side.
  // Also report the entire timed segment, including the time spent waiting.
  const baseline = meanPose(
    still.rows.slice(-20).filter((r) => r.raw),
    'raw',
    k
  );
  const moved = move.rows.findIndex(
    (r) => r.raw && baseline && norm(diff(project(r.raw, k), baseline.xy)) >= r.side * 0.05
  );
  const active = moved < 0 ? [] : move.rows.slice(moved);
  const resume = active.findLastIndex((r) => !r.raw) + 1;
  let start = 0,
    longest = 0;
  for (let i = 0; i < all.length; i++) {
    if (!all[i].hold) start = i + 1;
    else if (i && all[i].hold < all[i - 1].hold) start = i;
    if (start <= i) longest = Math.max(longest, all[i].start - all[start].start);
  }
  const staticWindow = (rows) => select((key) => stationary(rows, key, k));
  return {
    frames: all.length,
    hits: all.filter((r) => r.id === 0).length,
    longest,
    losses: report.sessionEnd.losses - report.sessionStart.losses,
    missed,
    stationary: staticWindow(still.rows),
    settled: staticWindow(still.rows.filter((r) => r.media - still.rows[0].media >= 2000)),
    moveStart: moved < 0 ? null : (active[0].start - move.begin) / 1000,
    active: block(active),
    continuous: block(active.slice(resume)),
    phases: report.segments.map((s) => {
      const steps = s.rendered.slice(1).map((p, i) => ({
        dt: p[0] - s.rendered[i][0],
        px: norm(diff(p.slice(1, 3), s.rendered[i].slice(1, 3))),
      }));
      return {
        phase: s.name,
        hz: s.stats.completedHz,
        draws: s.rendered.length,
        drawGaps: distribution(steps.map((a) => a.dt)),
        drawSteps: distribution(steps.map((a) => a.px)),
        ...block(s.rows),
      };
    }),
  };
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const file = process.argv[2],
    report = JSON.parse(await readFile(file, 'utf8'));
  const summary = analyzeDrift(report);
  const json = JSON.stringify(summary, (_, v) => (typeof v === 'number' ? +v.toFixed(6) : v), 2);
  if (process.argv.includes('--save')) {
    await writeFile(join(dirname(file), 'zet-drift.json'), json + '\n');
    const data = report.segments.map((s) => {
      const pack = (p) =>
        p
          ? [...project(p, report.K), (Math.atan2(p[6], p[3]) * 180) / Math.PI, p[2] * 1000].map(
              (x) => +x.toFixed(5)
            )
          : null;
      return s.rows.map((r) => [
        +(0.001 * (r.media - report.segments[0].rows[0].media)).toFixed(3),
        r.frame,
        r.state,
        pack(r.raw),
        pack(r.shown),
        r.alpha,
      ]);
    });
    const template = await readFile(new URL('./drift-plot.html', import.meta.url), 'utf8');
    await writeFile(
      join(dirname(file), 'zet-drift.html'),
      template.replace('/* data */ []', JSON.stringify(data))
    );
  } else console.log(json);
}
