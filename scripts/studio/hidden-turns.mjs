import { readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createContinuity } from '../../lab/continuity.js';
import { createMotionBrake } from '../../src/studio/motion-brake.js';
import { liveRecovery } from './recovery-live.mjs';
import { markerCenter, project } from './drift-stats.mjs';

const unpack = (a) => a && { t: a.slice(0, 3), R: a.slice(3) };
const diff = (a, b) => a.map((v, i) => v - b[i]);
const norm = (v) => Math.hypot(...v);
const median = (values) => {
  const a = values.filter(Number.isFinite).sort((a, b) => a - b);
  return a.length ? (a[Math.floor(a.length / 2)] + a[Math.floor((a.length - 1) / 2)]) / 2 : null;
};
const hand = (name) => name === 'swipe' || name === 'cover';

// Compare the two predictors on actual hits and raw edge observations.
// Do not use the already smoothed partial pose as detector input.
function compare(rows, K) {
  const variants = [true, false].map((coastAfterFlow) => ({
    filter: createContinuity({ coastAfterFlow }),
    brake: createMotionBrake(),
  }));
  let baselineMax = 0,
    deltaMax = 0;
  const changed = [];
  for (const [i, r] of rows.entries()) {
    if (typeof r.flowBridge !== 'boolean' || (r.state === 'partial' && !r.partialPose))
      throw Error('Missing partial telemetry');
    const hit = r.raw ? { id: r.id, pose: unpack(r.raw) } : null;
    const partial = r.partialPose ? { pose: unpack(r.partialPose), flow: r.flowBridge } : null;
    const [current, control] = variants.map(({ filter, brake }) => {
      const o = filter.update(hit, r.expected, K, partial, r.window, r.media);
      const result = brake(o, K, r.expected, r.media, hit);
      if (result.state !== r.state || !!result.pose !== !!r.filtered)
        throw Error('Unmatched state at ' + r.frame);
      return result.pose && project(result.pose.t, K);
    });
    if (!current) continue;
    // The dynamic filter has no pre-countdown history in a replay.
    if (i >= 30) baselineMax = Math.max(baselineMax, norm(diff(current, project(r.filtered, K))));
    const delta = norm(diff(current, control));
    deltaMax = Math.max(deltaMax, delta);
    if (delta > 0.001) changed.push(r.frame);
  }
  if (baselineMax > 0.05) throw Error('Filter replay diverged: ' + baselineMax);
  return { baselineMax, deltaMax, changed };
}

export function measureRun(report) {
  const live = liveRecovery(report);
  if (!['hidden-turns', 'edge-turns'].includes(report.protocol))
    throw Error('Expected hand-turn protocol');
  const rows = report.segments.flatMap((s) =>
    s.rows.map((r) => ({ ...r, phase: s.name, center: r.corners ? markerCenter(r.corners) : null }))
  );
  const byFrame = new Map(rows.map((r, i) => [r.frame, i]));
  const draws = new Map(report.segments.flatMap((s) => s.rendered.map((d) => [d[4], d])));
  const pos = (r) => (r.renderedPose ? draws.get(r.draws).slice(1, 3) : null);
  const events = [];
  for (const e of live.returns) {
    const j = byFrame.get(e.frame),
      i = j - e.missed - 1;
    const first = rows[j];
    if (!hand(first.phase)) continue;
    const pre = rows.slice(i - 3, i + 1),
      post = rows.slice(j, j + 4);
    // Compare directions over three intervals either side. Require real
    // corners throughout, reject subpixel wobble and near-orthogonal turns.
    const delta = (a) =>
      a.length === 4 && a.every((r) => r.id === 0 && r.center) && a[3].media - a[0].media <= 200
        ? diff(a[3].center, a[0].center)
        : null;
    const incoming = delta(pre),
      outgoing = delta(post);
    const angle =
      incoming && outgoing && norm(incoming) * norm(outgoing) > 0
        ? (Math.acos(
            Math.min(
              1,
              Math.max(
                -1,
                incoming.reduce((s, v, k) => s + v * outgoing[k], 0) / (norm(incoming) * norm(outgoing))
              )
            )
          ) *
            180) /
          Math.PI
        : null;
    const turn = !!(
      angle >= 120 &&
      Math.abs(incoming[0]) >= 2 &&
      Math.abs(outgoing[0]) >= 2 &&
      incoming[0] * outgoing[0] < 0
    );
    const err = diff(pos(first), first.center);
    const correction = live.corrections.find((c) => c.frame === first.frame);
    const brake = live.turns.groups.find((g) => g.returnGapPx?.frame === first.frame)?.returnGapPx;
    const reveal = live.turns.reveals.find((d) => d.frame === first.frame);
    const trace = rows.slice(Math.max(0, i - 5), j + 6).map((r) => ({
      frame: r.frame,
      t: r.media - first.media,
      marker: r.center,
      anchor: pos(r),
      state: r.state,
      opacity: r.alpha,
    }));
    const gap = rows.slice(i + 1, j);
    let onTarget;
    for (const r of post) {
      if (!r.center) break;
      if (norm(diff(pos(r), r.center)) <= 1) {
        onTarget = r;
        break;
      }
    }
    events.push({
      frame: e.frame,
      phase: first.phase,
      missed: e.missed,
      gapMs: e.gapMs,
      kind: e.kind,
      reappeared: !!first.reappeared,
      incoming,
      outgoing,
      angle,
      turn,
      errorPx: norm(err),
      dx: err[0],
      dy: err[1],
      // Positive = still on the incoming side when the ID returns.
      pastX: turn ? Math.sign(incoming[0]) * err[0] : null,
      previousAlpha: reveal?.previous ?? null,
      alpha: draws.get(first.draws)[9],
      fullMs: reveal?.fullMs ?? null,
      within1Ms: correction?.within1Ms ?? null,
      settledMs: correction?.settledMs ?? null,
      markerWithin1Ms: onTarget ? onTarget.media - first.media : null,
      firstStepPx: first.reappeared ? null : e.stepPx,
      peakPx: correction?.peakPx ?? null,
      partial: gap.filter((r) => r.state === 'partial').length,
      braked: gap.filter((r) => r.brakeGain != null).length,
      brake,
      trace,
    });
  }
  const motion = report.segments.filter((s) => hand(s.name)).flatMap((s) => s.rows);
  const steps = motion.slice(1).flatMap((b, i) => {
    const a = motion[i];
    if (!a.raw || !b.raw || !a.side) return [];
    return [norm(diff(project(b.raw, report.K), project(a.raw, report.K))) / a.side];
  });
  return {
    protocol: report.protocol,
    frames: live.frames,
    draws: live.draws,
    durationMs: live.durationMs,
    hits: live.hits,
    holdMs: live.longestHoldMs,
    phases: live.phases,
    allReturns: live.returns.length,
    partial: motion.filter((r) => r.state === 'partial').length,
    bridges: rows.filter((r) => r.flowBridge).length,
    early: rows.filter((r) => r.earlyMs != null).length,
    maxVisibleStep: Math.max(...steps),
    stepsAboveThreshold: steps.filter((v) => v >= 0.14).length,
    paired: compare(rows, report.K),
    events,
  };
}
export function summarizeRuns(reports) {
  const runs = reports.map(measureRun),
    events = runs.flatMap((r) => r.events);
  const visible = events.filter((e) => !e.reappeared),
    corrections = visible.filter((e) => e.kind === 'correction'),
    reveals = events.filter((e) => e.reappeared),
    turns = events.filter((e) => e.turn);
  return {
    runs,
    summary: {
      returns: events.length,
      visible: visible.length,
      corrections: corrections.length,
      turns: turns.map((e) => e.frame),
      visibleTurns: turns.filter((e) => !e.reappeared).map((e) => e.frame),
      visibleMedian: median(visible.map((e) => e.errorPx)),
      visibleMax: Math.max(...visible.map((e) => e.errorPx)),
      reveals: reveals.length,
      revealMedian: median(reveals.map((e) => e.errorPx)),
      revealMax: Math.max(...reveals.map((e) => e.errorPx)),
      fullMs: median(reveals.map((e) => e.fullMs)),
      within1Ms: median(corrections.map((e) => e.within1Ms)),
      settledMs: median(corrections.map((e) => e.settledMs)),
    },
  };
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const files = process.argv.slice(2).filter((f) => !f.startsWith('--'));
  const data = summarizeRuns(
    await Promise.all(files.map(async (f) => JSON.parse(await readFile(f, 'utf8'))))
  );
  data.runs.forEach((s, i) => (s.source = basename(files[i])));
  const json = JSON.stringify(data, (_, v) => (typeof v === 'number' ? +v.toFixed(6) : v), 2);
  if (process.argv.includes('--save')) {
    const root = join(dirname(files[0]), 'zet-hidden-turns');
    const template = await readFile(new URL('./hidden-turns.html', import.meta.url), 'utf8');
    await writeFile(
      root + '.html',
      template.replace('/* data */ null', () =>
        JSON.stringify(JSON.parse(json)).replaceAll('<', '\\u003c')
      )
    );
    await writeFile(root + '.json', json + '\n');
  }
  console.log(data.summary);
}
