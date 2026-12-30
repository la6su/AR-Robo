import test from 'node:test';
import assert from 'node:assert/strict';
import { analyze } from './optical-stats.mjs';
import { layerStats } from './layer-stats.mjs';
import { observeScreen } from '../../lab/optical.js';
import { pixels, sampleGrid, locate, darkCenter } from './preview-meter.js';
import { previewStats } from './preview-stats.mjs';
import { validExposure } from './zet-exposure.mjs';
import { readFile } from 'node:fs/promises';
import {
  schedule,
  stimulus,
  rangeSchedule,
  velocitySchedule,
  catchupSchedule,
  brakingGate,
  brakingSchedule,
  softBrakeSchedule,
  jerkSchedule,
  targetSchedule,
  responseSchedule,
  resumeSchedule,
  trialGate,
} from './zet-sweep.js';
import { analyzeLive as analyzeCatchup } from './catchup-live.mjs';
import { analyzeResponse } from './response.mjs';
import { verifyLiveBrake } from './soft-brake-replay.mjs';
import { comparePath, analyzeRange } from './range-stats.mjs';
import { createPoseFilter } from '../../src/studio/ar.js';
import {
  createTravelLimit,
  limitedTravel,
  travelBudget,
  guardedTravel,
  brakingRoom,
} from '../../src/studio/travel-limit.js';
import { analyzeSweep, crossing } from './sweep-stats.mjs';

test('natural ZET response compares the same crossing on the video and the animated ray', async () => {
  const file = new URL(
    '../../results/studio/rigged/response-yandex-1798632917743.json',
    import.meta.url
  );
  const raw = JSON.parse(await readFile(file, 'utf8'));
  const result = analyzeResponse(raw);
  assert.equal(raw.optical.naturalMotion, true);
  assert.equal(raw.optical.stressMotion, false);
  assert.deepEqual(result.issues, []);
  assert.deepEqual([result.frames, result.trials, result.withheld, result.delayed], [1397, 32, 0, 0]);
  const [plain, masked, early] = result.groups;
  assert.deepEqual(
    result.groups.map((g) => g.n),
    [16, 8, 8]
  );
  assert.equal(plain.rayMinusVideo.median.toFixed(1), '27.6');
  assert.equal(plain.missed, 7);
  assert.equal(plain.revealLag, null);
  assert.equal(masked.rayMinusVideo.median.toFixed(1), '104.3');
  assert.equal(masked.revealLag.median.toFixed(1), '64.9');
  assert.equal(early.revealLag.median.toFixed(1), '60.3');
  assert.equal(masked.stableAfterReveal.median.toFixed(1), '129.2');
  assert.equal(early.stableAfterReveal.median.toFixed(1), '206.6');
  assert.equal(result.readyToDraw.n, 16);
  for (const p of result.items.filter((p) => p.mask)) {
    assert.equal(p.acceptedFrame, p.detectedFrame);
    assert.equal(p.revealLag, p.revealRay - p.revealVideo);
    assert.ok(p.stableAfterReveal > p.revealLag);
  }
  raw.segments[0].rows[0].control = { withheld: true };
  assert.throws(() => analyzeResponse(raw), /Unexpected control/);
});

test('resume pairs repeat #31 geometry without withholding or delaying ID', () => {
  const seed = responseSchedule()[30];
  const plan = resumeSchedule();
  assert.equal(plan.length, 80);
  for (const [i, t] of plan.entries()) {
    assert.deepEqual(t, { ...seed, source: 31, block: Math.floor(i / 16), index: i + 1 });
    assert.deepEqual(
      [t.mask, t.maskLead, t.speed, t.dir, t.straight, t.baseline],
      [133, 83, 5.6, -1, true, false]
    );
    assert.equal(
      trialGate({ resumePair: true, naturalMotion: true, motionPair: true, brakePair: true }, t.source),
      null
    );
  }
});

test('motion response passes through every detection unless stress mode is requested', () => {
  const plan = responseSchedule();
  const flags = { motionPair: true, brakePair: true };
  assert.equal(plan.length, 32);
  assert.equal(plan.filter((t) => !t.mask).length, 16);
  assert.equal(plan.filter((t) => t.mask === 133 && !t.maskLead).length, 8);
  assert.equal(plan.filter((t) => t.mask === 133 && t.maskLead === 83).length, 8);
  for (const t of plan) {
    assert.equal(t.baseline, false);
    assert.equal(trialGate(flags, t.source), null);
    assert.equal(trialGate({ ...flags, naturalMotion: true }, t.source), null);
  }
  const gate = trialGate({ ...flags, stressMotion: true }, 26);
  gate(0, 0);
  gate(null, 33);
  assert.equal(gate(0, 200).withheld, true);
  assert.equal(gate(0, 300).delayMs, 23);
  assert.equal(trialGate({ brakePair: true }, 11), null);
  assert.equal(trialGate({ controlled: true }, 57)(0, 0).disableHold, true);
});

test('time the first recognized frame separately from the accepted one on ZET', async () => {
  const recording = async (name) =>
    JSON.parse(
      await readFile(new URL('../../results/studio/rigged/' + name + '.json', import.meta.url), 'utf8')
    );
  const raw = await recording('motion-live-yandex-1798631952235');
  const stress = analyzeResponse(raw);
  assert.deepEqual(stress.issues, []);
  assert.deepEqual([stress.withheld, stress.delayed, stress.readyToDraw.n], [212, 80, 79]);
  assert.equal(stress.readyToDraw.median.toFixed(1), '119.9');
  const e = stress.items.find((e) => e.index === 31);
  assert.deepEqual([e.detectedFrame, e.acceptedFrame, e.suppressedMs, e.timerMs], [1530, 1533, 100, 23]);
  assert.equal(e.readyToDraw.toFixed(1), '122.8');
  assert.equal(stress.groups[0].openToDraw.median.toFixed(1), '227.1');
  raw.optical.naturalMotion = true;
  assert.throws(() => analyzeResponse(raw), /Unexpected control/);
  const ref = analyzeResponse(await recording('braking-yandex-1798624124069'));
  assert.deepEqual(ref.issues, []);
  assert.equal(ref.withheld + ref.delayed, 0);
  const sameMask = ref.groups.find((g) => g.key === '133/0');
  assert.equal(sameMask.n, 40);
  assert.equal(sameMask.readyToDraw.median.toFixed(1), '0.2');
  assert.equal(sameMask.openToDraw.median.toFixed(1), '92.6');
});

test('repeat #26 and vary only the mask timing, balancing A/B within each block', async () => {
  const file = new URL(
    '../../results/studio/rigged/jerk-live-yandex-1798630558113.json',
    import.meta.url
  );
  const raw = JSON.parse(await readFile(file, 'utf8'));
  const source = raw.optical.trials[25];
  const original = analyzeCatchup(raw).events.find((e) => e.index === 26);
  assert.deepEqual([original.miss, original.gap, original.mediaMs, original.displayMs], [8, 300, 33, 9]);
  assert.equal(original.phaseMs.toFixed(1), '6.6');
  assert.equal(original.travel.toFixed(2), '14.35');
  const plan = targetSchedule();
  assert.equal(plan.length, 80);
  for (const [i, t] of plan.entries()) {
    assert.equal(t.index, i + 1);
    assert.equal(t.source, 26);
    for (const ms of [-175, -120, -65, 0, 50, 80, 170]) {
      const { x, cover } = stimulus(t, ms);
      assert.equal(x, stimulus(source, ms).x);
      assert.equal(cover, stimulus(source, ms + t.maskLead).cover);
    }
  }
  for (let block = 0; block < 5; block++)
    for (const lead of [0, 50, 67, 83]) {
      const group = plan.filter((t) => t.block === block && t.maskLead === lead);
      assert.equal(group.length, 4);
      assert.equal(group.filter((t) => t.baseline).length, 2);
    }
});

test('live motion on ZET separates late braking from reappearance and verifies both curves', async () => {
  const file = new URL(
    '../../results/studio/rigged/motion-live-yandex-1798631952235.json',
    import.meta.url
  );
  const raw = JSON.parse(await readFile(file, 'utf8'));
  const s = verifyLiveBrake(raw);
  assert.equal(s.motionPair, true);
  assert.deepEqual(s.issues, []);
  assert.equal(s.rechecked, raw.error);
  assert.deepEqual([s.trials, s.frames, s.draws, s.ticks], [80, 3188, 3914, 6375]);
  assert.deepEqual([s.all.n, s.sameLoss.n, s.sameTiming.n, s.samePhase.n], [44, 3, 3, 1]);
  assert.deepEqual([s.movingCount, s.continued.n, s.affected.n, s.movingChanged.n], [53, 26, 26, 22]);
  assert.ok(s.verification.after.max < 0.00004 && s.verification.before.max < 0.00004);
  const { metrics: m } = s.movingChanged;
  for (const key of ['earlyJerk', 'earlyJerk60', 'jerk', 'mean', 'meanEarly', 'meanTail'])
    assert.equal(m[key].lower, 22, key);
  for (const key of ['duration', 'settled', 'past', 'rafJump', 'step'])
    assert.equal(m[key].lower + m[key].higher, 0, key);
  assert.deepEqual([m.tailJerk.higher, m.tailJerk60.higher, m.braking.higher], [17, 17, 19]);
  assert.ok(
    s.events
      .filter((e) => e.delta.tailJerk > 0.001)
      .every((e) => e.tailPeakMs > 72 && e.tailPeakMs < 75 && e.tailAlpha > 0.83)
  );
  const closest = s.events.find((e) => e.samePhase);
  assert.equal(closest.index, 31);
  assert.ok(closest.continued && closest.changed && !closest.baseline);
  assert.equal(closest.b.tailJerk.toFixed(2), '25.41');
  assert.equal(closest.b.mean.toFixed(2), '30.37');
  assert.equal(s.reappeared.n, 30);
  assert.equal(s.resetPx.n, 79);
  assert.equal(s.resetPx.median.toFixed(2), '152.34');
  assert.equal(s.lateRegressionMs.median, 74);
  assert.ok(
    s.events.filter((e) => e.reappeared).every((e) => !e.changed && e.alpha < 0.15 && e.a.step > 97)
  );
  assert.deepEqual([s.groups[0].screen.a.n, s.groups[0].screen.b.n], [40, 40]);
  raw.optical.trials[0].maskLead = 67;
  assert.throws(() => verifyLiveBrake(raw), /Unexpected condition order/);
  raw.optical.trials[0].maskLead = 0;
  raw.error = 'Camera interrupted';
  assert.throws(() => verifyLiveBrake(raw), /Incomplete sweep/);
});

test('repeat the recorded #80 stimulus, gate, camera interval and visible A/B balance', async () => {
  const file = new URL(
    '../../results/studio/rigged/soft-brake-live-yandex-1798626680318.json',
    import.meta.url
  );
  const raw = JSON.parse(await readFile(file, 'utf8'));
  const original = raw.optical.trials[79];
  const e = analyzeCatchup(raw).events.find((e) => e.index === 80);
  const i = raw.optical.tickDraws.findIndex((n) => n >= e.points[1].n);
  assert.equal(original.source, 23);
  assert.deepEqual([e.miss, e.gap, e.mediaMs, e.displayMs], [8, 300, 33, 8.5]);
  assert.equal((raw.optical.ticks[i] - e.points[1].at).toFixed(1), '6.2');
  assert.equal(e.scheduled.toFixed(1), '134.2');
  const plan = jerkSchedule();
  assert.equal(plan.length, 64);
  for (const [i, t] of plan.entries()) {
    assert.equal(t.source, 80);
    assert.equal(t.index, i + 1);
    for (const k of ['dir', 'speed', 'mask', 'extraMs', 'straight']) assert.equal(t[k], original[k]);
  }
  for (let block = 0; block < 4; block++)
    assert.equal(plan.filter((t) => t.block === block && t.baseline).length, 8);
});

test('live jerk pairs match both submitted curves, #80 timing and optical controls on ZET', async () => {
  const file = new URL(
    '../../results/studio/rigged/jerk-live-yandex-1798630558113.json',
    import.meta.url
  );
  const raw = JSON.parse(await readFile(file, 'utf8'));
  const s = verifyLiveBrake(raw);
  assert.equal(s.jerkPair, true);
  assert.deepEqual(s.issues, []);
  assert.deepEqual([s.trials, s.frames, s.draws, s.ticks], [64, 2593, 3272, 5184]);
  assert.deepEqual([s.all.n, s.sameLoss.n, s.sameTiming.n, s.samePhase.n], [47, 38, 30, 29]);
  assert.ok(s.verification.after.max < 0.00002 && s.verification.before.max < 0.00002);
  const { metrics: m } = s.all;
  assert.deepEqual([m.earlyJerk.lower, m.earlyJerk.higher], [46, 1]);
  const outlier = s.events.find((e) => e.active && e.delta.earlyJerk > 0.001);
  assert.equal(outlier.index, 26);
  assert.equal(outlier.sameLoss, false);
  assert.ok(outlier.delta.earlyJerk60 < 0);
  for (const key of ['meanEarly', 'mean', 'meanTail', 'earlyJerk60'])
    assert.equal(m[key].lower, 47, key);
  for (const key of ['duration', 'settled', 'within', 'past', 'rafJump'])
    assert.equal(m[key].higher + m[key].lower, 0, key);
  assert.equal(m.tailJerk.higher, 0);
  const phase = s.samePhase.metrics;
  assert.equal(phase.earlyJerk.lower, 29);
  assert.equal(phase.earlyJerk.a.median.toFixed(2), '14.86');
  assert.equal(phase.earlyJerk.b.median.toFixed(2), '9.96');
  assert.equal(phase.meanEarly.b.median.toFixed(2), '32.35');
  assert.ok(
    s.events
      .filter((e) => !e.active)
      .every((e) => e.points.every((p) => Math.hypot(p.a[0] - p.b[0], p.a[1] - p.b[1]) < 0.001))
  );
  for (const key of ['a', 'b']) {
    const screen = s.groups[0].screen[key];
    assert.deepEqual([screen.n, screen.within5.n, screen.within5.median], [32, 32, 233]);
  }
  raw.optical.jerkPair = false;
  assert.throws(() => verifyLiveBrake(raw), /Unexpected condition order/);
});

test('soft-brake trials keep the original masks, direction and speed and balance the visible curve', () => {
  const plan = softBrakeSchedule();
  assert.equal(plan.length, 80);
  for (const [source, n] of [
    [11, 40],
    [19, 20],
    [23, 20],
  ]) {
    const seed = brakingSchedule(source !== 11)[source - 1];
    const trials = plan.filter((p) => p.source === source);
    assert.equal(trials.length, n);
    for (const t of trials) {
      for (const k of ['dir', 'speed', 'mask', 'extraMs', 'straight']) assert.equal(t[k], seed[k]);
      assert.equal(t.index, plan.indexOf(t) + 1);
    }
    for (let i = 0; i < 5; i++) {
      const block = trials.filter((t) => t.block === i);
      assert.equal(block.length, n / 5);
      assert.equal(block.filter((t) => t.baseline).length, n / 10);
    }
  }
});

test('live soft braking separates end-of-return gains, early jerk and optical evidence on ZET', async () => {
  const file = new URL(
    '../../results/studio/rigged/soft-brake-live-yandex-1798626680318.json',
    import.meta.url
  );
  const raw = JSON.parse(await readFile(file, 'utf8'));
  const s = verifyLiveBrake(raw);
  assert.deepEqual(s.issues, []);
  assert.deepEqual([s.trials, s.frames, s.draws, s.ticks, s.all.n], [80, 3188, 4035, 6376, 67]);
  assert.deepEqual(
    s.repeats.map((g) => [g.source, g.n, g.active.n, g.changed, g.sameTiming.n]),
    [
      [11, 40, 35, 34, 3],
      [19, 20, 17, 17, 8],
      [23, 20, 15, 15, 10],
    ]
  );
  assert.ok(s.verification.after.max < 0.0001 && s.verification.before.max < 0.0001);
  const m = s.all.metrics;
  for (const k of ['braking', 'meanTail', 'tailChange'])
    assert.deepEqual([m[k].lower, m[k].higher], [66, 0]);
  for (const k of ['past', 'settled', 'within', 'duration', 'rafJump', 'rafChange'])
    assert.equal(m[k].higher, 0);
  assert.equal(m.within.lower, 17);
  assert.equal(s.sameTiming.metrics.jerk.higher, 21);
  assert.equal(m.jerk.higher, 65);
  assert.equal(m.tailJerk.higher, 2);
  assert.equal(m.tailJerk60.higher, 0);
  assert.deepEqual(
    s.groups.map((g) => [g.mask, g.screen.a.within5.n, g.screen.b.within5.n]),
    [
      [133, 11, 16],
      [233, 13, 15],
    ]
  );
  const position = raw.optical.tickDraws.findIndex((n) => n > 1516);
  const actual = raw.optical.tickDraws[position];
  raw.optical.tickDraws[position] = actual - 5;
  assert.throws(() => verifyLiveBrake(raw), /Invalid render counter/);
  raw.optical.tickDraws[position] = actual;
  const delayed = raw.segments[0].rows.find((r) => r.control?.delayMs);
  delayed.control.delayMs = 0;
  assert.throws(() => verifyLiveBrake(raw), /Control mismatch/);
});

test('repeat 92 holds speed, opening direction and pre-mask timing constant across displays', () => {
  const plan = catchupSchedule(),
    original = velocitySchedule()[91];
  assert.equal(plan.length, 84);
  for (const [mask, n] of [
    [0, 12],
    [133, 36],
    [233, 36],
  ]) {
    const same = plan.filter((p) => p.mask + p.extraMs === mask);
    assert.equal(same.length, n);
    assert.equal(same.filter((p) => p.baseline).length, n / 2);
    for (const p of same) {
      for (let ms = -200; ms < 220; ms += 4) {
        const sample = stimulus(p, ms),
          prior = stimulus(original, ms);
        assert.equal(sample.x, prior.x);
        assert.equal(
          sample.cover,
          mask === 0 ? 0 : mask === 233 && ms >= 67 && ms < 166.5 ? 2 : prior.cover
        );
      }
    }
  }
});

test('braking compares both clocks equally on the original #52 and #57 trajectories', () => {
  const plan = brakingSchedule();
  assert.equal(plan.length, 80);
  for (const source of [52, 57]) {
    const ref = catchupSchedule()[source - 1];
    const same = plan.filter((p) => p.source === source);
    assert.equal(same.length, 40);
    for (let block = 0; block < 5; block++) {
      const group = same.filter((p) => p.block === block);
      assert.equal(group.length, 8);
      assert.equal(group.filter((p) => p.baseline).length, 4);
    }
    for (const trial of same) {
      for (let ms = -200; ms < 220; ms += 3) assert.deepEqual(stimulus(trial, ms), stimulus(ref, ms));
    }
  }
});

test('controlled braking never creates a hit, delays just one real confirmation and resets per trial', () => {
  assert.equal(brakingSchedule(true).length, 32);
  const gate = brakingGate(52);
  const ids = [null, 0, 0, null, null, null, null, null, 0, 0, 0, 0, 0];
  const samples = ids.map((id, i) => gate(id, 1000 + (i * 1000) / 30));
  assert.deepEqual(
    samples.map((p) => p.detected),
    ids
  );
  assert.deepEqual(
    samples.flatMap((p, i) => (p.withheld ? [i] : [])),
    [8, 9, 10]
  );
  assert.deepEqual(
    samples.flatMap((p, i) => (p.delayMs ? [[i, p.delayMs]] : [])),
    [[11, 23]]
  );
  const other = brakingGate(57);
  for (const [i, id] of ids.entries())
    assert.deepEqual(other(id, i * 33), { detected: id, disableHold: true });
});

test('natural ZET braking pairs isolate final slowdown, delay and physical observations', async () => {
  const file = new URL('../../results/studio/rigged/braking-yandex-1798624124069.json', import.meta.url);
  const report = JSON.parse(await readFile(file, 'utf8'));
  const s = analyzeCatchup(report);
  assert.ok(s.clockPair && !s.controlled);
  assert.deepEqual(s.issues, []);
  assert.deepEqual(
    s.groups.map((g) => [g.mask, g.n, g.active.n, g.screen.a.within5.n, g.screen.b.within5.n]),
    [
      [133, 40, 27, 20, 20],
      [233, 40, 37, 20, 20],
    ]
  );
  assert.equal(s.sameTiming.n, 0);
  const active = s.events.filter((e) => e.active);
  assert.ok(active.every((e) => e.bothAdaptive && e.delta.within <= 0));
  assert.equal(active.filter((e) => e.delta.within < 0).length, 5);
  const worst = active.toSorted((a, b) => b.delta.braking - a.delta.braking)[0];
  assert.equal(worst.index, 11);
  assert.equal(worst.source, 57);
  assert.equal(worst.delta.braking.toFixed(3), '0.727');
  assert.equal(worst.delta.meanTail.toFixed(3), '-0.318');
  assert.equal(worst.delta.rafChange, 0);
  assert.equal(worst.delta.within, 0);
  report.segments[0].rows.find((r) => r.phase === 'run').control = {};
  assert.throws(() => analyzeCatchup(report), /Unexpected control/);
});

test('controlled ZET runs distinguish a timing match from two active curves and audit withheld IDs', async () => {
  const file = new URL(
    '../../results/studio/rigged/braking-control-yandex-1798624359009.json',
    import.meta.url
  );
  const report = JSON.parse(await readFile(file, 'utf8'));
  const s = analyzeCatchup(report);
  assert.ok(s.controlled && s.clockPair);
  assert.deepEqual(s.issues, []);
  assert.deepEqual(
    s.groups.map((g) => [g.n, g.active.n, g.sameTiming.n, g.bothAdaptiveMatched.n]),
    [
      [16, 14, 9, 8],
      [16, 16, 2, 2],
    ]
  );
  const [stress, late] = s.groups;
  assert.equal(stress.bothAdaptiveMatched.metrics.within.delta.min, 0);
  assert.equal(stress.bothAdaptiveMatched.metrics.braking.delta.max.toFixed(2), '2.26');
  assert.equal(late.active.metrics.braking.delta.max, 0);
  const held = report.segments[0].rows.filter((r) => r.control?.withheld);
  assert.equal(held.length, 47);
  assert.ok(held.every((r) => r.id == null && r.control.detected === 0));
  delete held[0].control.withheld;
  assert.throws(() => analyzeCatchup(report), /Control mismatch/);
});

test('paired ZET catch-up links actual submits to camera rows, validates #52 and separates optical evidence', async () => {
  const file = new URL('../../results/studio/rigged/catchup-yandex-1798622650124.json', import.meta.url);
  const report = JSON.parse(await readFile(file, 'utf8'));
  const result = analyzeCatchup(report);
  assert.deepEqual(
    result.issues.map((p) => p.index),
    [13, 48]
  );
  assert.deepEqual(
    result.groups.map((p) => [p.mask, p.n, p.matched, p.active.n]),
    [
      [0, 12, 0, 1],
      [133, 35, 1, 23],
      [233, 35, 12, 32],
    ]
  );
  assert.deepEqual([result.frames, result.draws, result.ticks, result.trials], [3343, 4286, 6697, 84]);
  const exact = result.events.filter((e) => e.sameGap && e.mask === 133);
  assert.deepEqual(
    exact.map((e) => e.index),
    [52]
  );
  const [e] = exact;
  assert.ok(e.baseline && e.active && e.flow && e.retained);
  assert.equal(e.gap, 300);
  assert.equal(e.a.within.toFixed(1), '124.6');
  assert.equal(e.b.within.toFixed(1), '108.0');
  assert.equal(e.a.jump.toFixed(2), '19.63');
  assert.equal(e.delta.jump, 0);
  assert.equal(e.delta.rafChange, 0);
  assert.ok(e.b.mean < e.a.mean);
  const { metrics, screen, n } = result.matched;
  assert.equal(n, 13);
  assert.equal(metrics.jump.delta.max, 0);
  assert.equal(metrics.rafChange.delta.max.toFixed(2), '1.29');
  assert.equal(metrics.within.delta.median.toFixed(1), '-31.3');
  assert.deepEqual([screen.a.n, screen.b.n], [6, 7]);
  assert.deepEqual([screen.a.within5.median, screen.b.within5.median], [233, 200]);
  report.optical.draws.find((d) => d[1] === 3000)[2] += 1;
  assert.throws(() => analyzeCatchup(report), /Draw mismatch/);
});

test('paired control crosses the centre at constant speed and balances both displays', () => {
  const plan = rangeSchedule();
  assert.equal(plan.length, 108);
  for (const [i, t] of plan.entries()) {
    assert.equal(t.index, i + 1);
    if (i) assert.equal(stimulus(plan[i - 1], 3000).x, stimulus(t, -3000).x);
    if (t.straight) {
      assert.equal(stimulus(t, -50).x, -stimulus(t, 50).x);
      assert.equal(stimulus(t, 25).x, (t.dir * t.speed * 25) / 1000);
      assert.equal(stimulus(t, 0).cover, stimulus(plan[i - 1], 0).cover);
    }
    const same = plan.filter(
      (p) => p.straight === t.straight && p.speed === t.speed && p.mask === t.mask
    );
    assert.equal(same.filter((p) => p.baseline).length, 3);
    assert.equal(same.filter((p) => p.dir === 1).length, 3);
  }
});

test('through lag has the opposite sign to turn lag, pairing is independent of the displayed version', () => {
  for (const straight of [true, false])
    for (const dir of [-1, 1])
      for (const baseline of [true, false]) {
        const trace = Array.from({ length: 11 }, (_, i) => {
          const t = (i - 4) * 30,
            source = (dir * (straight ? t : -Math.abs(t))) / 3;
          const a = source + dir * 6,
            b = source + dir * 2;
          return {
            t,
            source,
            tag: source,
            baseline,
            anchor: baseline ? a : b,
            other: baseline ? b : a,
            cut: 4,
            flag: 0,
          };
        });
        const r = comparePath({ dir, straight, baseline, mask: 0 }, { trace, limit: 0 });
        assert.equal(r.delta.lag, straight ? 0 : -4);
        assert.equal(r.a.overshoot, straight ? null : 6);
        if (straight) assert.equal(r.delta.centerMs, 12);
        trace[4].other = null;
        assert.throws(
          () => comparePath({ dir, straight, baseline, mask: 0 }, { trace, limit: 0 }),
          /paired/
        );
      }
});

test('bounded travel is smooth, monotone and scale invariant without moving depth or measured poses', () => {
  const budget = travelBudget(60, 0.32, true),
    double = travelBudget(120, 0.64, true);
  let prev = 0;
  for (let d = 0; d < 150; d += 0.25) {
    const v = limitedTravel(d, budget);
    assert.ok(v >= prev && v <= d && v <= budget.cap);
    assert.equal(v, limitedTravel(d * 2, double) / 2);
    if (d <= budget.knee) assert.equal(v, d);
    prev = v;
  }
  const filter = createTravelLimit(),
    K = { fx: 100, fy: 200 };
  const f = (state, x, z = 1) => ({
    state,
    pose: { t: [(x * z) / 100, (x * z) / 200, z], R: [] },
    windowMs: 150,
  });
  for (const i of [0, 1, 2]) {
    const r = f(i === 2 ? 'partial' : 'tracking', i * 6);
    assert.equal(filter(r, K, i * 33, i === 2 ? null : { id: 0, side: 60 }), r);
  }
  const far = f('predicted', 47, 2),
    near = filter(far, K, 165);
  assert.ok(near.rangePx > 5);
  assert.equal(near.pose.R, far.pose.R);
  assert.equal(near.pose.t[2], 2);
  assert.equal(near.pose.t[0], near.pose.t[1] * 2);
  const next = f('tracking', 55);
  const restored = filter(next, K, 198, { id: 0, side: 60 });
  assert.equal(restored.unbraked, far.pose);
  assert.equal(restored.pose, next.pose);
  assert.equal(filter(far, K, 231), far);
  filter({ state: 'lost' }, K, 260);
  assert.equal(filter(far, K, 300), far);
});

test('preserve uniform travel while braking an unexpectedly fast forecast', () => {
  const budget = travelBudget(60, 0.33, true);
  const normal = brakingRoom(budget, 10.89, 33),
    fast = brakingRoom(budget, 15, 33);
  assert.ok(normal <= 1.69 && fast > normal);
  assert.ok(guardedTravel(30, budget, normal) > 28.3);
  assert.ok(guardedTravel(30, budget, fast) < 26);
  for (const room of [normal, fast]) {
    let prev = 0;
    for (let d = 0; d < 120; d += 0.1) {
      const v = guardedTravel(d, budget, room);
      assert.ok(v >= prev && v <= d && v <= 0.64 * budget.side);
      prev = v;
    }
  }
});

test('travel budget ignores flow-only continuation, abrupt rotation and detached tracks', () => {
  const K = { fx: 500, fy: 500 };
  const p = (x, state = 'tracking', rapid = false) => ({
    pose: { t: [x / 500, 0, 1] },
    state,
    rapid,
    windowMs: 150,
  });
  const id = { id: 0, side: 60 };
  for (const kind of ['flow', 'rapid', 'id', 'clock', 'gap']) {
    const filter = createTravelLimit();
    filter(p(0), K, 0, id);
    filter(p(6), K, 33, id);
    filter(
      p(12, kind === 'flow' ? 'partial' : 'tracking', kind === 'rapid'),
      K,
      kind === 'clock' ? 25 : kind === 'gap' ? 400 : 66,
      kind === 'id' ? { ...id, id: 1 } : kind === 'flow' ? null : id,
      kind === 'flow'
    );
    const forecast = p(45, 'predicted');
    assert.equal(filter(forecast, K, 500), forecast);
  }
});

test('paired ZET run separates lag during misses from the error and jump on ID return', async () => {
  const file = new URL('../../results/studio/rigged/range-yandex-1798619836697.json', import.meta.url);
  const report = JSON.parse(await readFile(file, 'utf8'));
  const { groups, trials, rejected, turns, through, open } = analyzeRange(report);
  assert.deepEqual(rejected, []);
  assert.equal(trials.length, 108);
  assert.ok(groups.every((g) => g.n === 6));
  assert.deepEqual(open.a, open.b);
  assert.equal(turns.a.above2, 9);
  assert.equal(turns.b.above2, 6);
  assert.equal(turns.delta.turnMs.max, 0);
  assert.equal(turns.delta.turnMs.min, 0);
  assert.equal(turns.a.overshoot.max.toFixed(2), '13.51');
  assert.equal(turns.b.overshoot.max.toFixed(2), '9.47');
  assert.equal(through.extraHidden2, 6);
  assert.equal(through.extra2, 1);
  assert.ok(through.delta.first.max < 0.03);
  assert.ok(through.delta.step.max > 8);
  assert.ok(trials.filter((t) => t.straight && t.delta.hidden > 2).every((t) => t.mask === 133));
  assert.equal(trials[25].delta.centerMs.toFixed(2), '44.88');
  assert.ok(
    trials.every((t) => t.trace.every((p) => !p.cut || p.state === 'predicted' || p.state === 'fading'))
  );
});

test('guarded run registers stationary references after a single shift without adjusting either pose', async () => {
  const file = new URL('../../results/studio/rigged/range-yandex-1798620292200.json', import.meta.url);
  const report = JSON.parse(await readFile(file, 'utf8'));
  const result = analyzeRange(report);
  assert.equal(result.rangeVersion, 'guarded');
  assert.deepEqual(
    result.rejected.map((t) => t.index),
    [2]
  );
  assert.equal(result.turns.n, 36);
  assert.equal(result.through.n, 36);
  assert.deepEqual(result.open.a, result.open.b);
  assert.equal(result.calibration.registration.shift.toFixed(1), '-7.9');
  assert.ok(result.calibration.refError.p95 < 1.5);
  assert.equal(result.turns.a.overshoot.max.toFixed(2), '13.92');
  assert.equal(result.turns.b.overshoot.max.toFixed(2), '10.62');
  assert.equal(result.through.extraHidden2, 1);
  assert.equal(result.through.delta.centerMs.max.toFixed(2), '7.33');
  // The marker returned, disappeared and returned again in this window.
  assert.equal(result.trials.find((t) => t.index === 26).b.first.toFixed(2), '39.22');
  const rows = report.segments[0].rows;
  const byFrame = new Map(rows.map((r) => [r.frame, r]));
  for (const t of result.trials)
    for (const p of t.trace) {
      const r = byFrame.get(p.frame);
      assert.equal(p.a, r.baseline ? r.anchorX : r.otherX);
      assert.equal(p.b, r.baseline ? r.otherX : r.anchorX);
    }
  for (const r of rows) if (r.step === 54 && r.phase === 'run' && r.tag != null) r.tag += 20;
  assert.throws(() => analyzeRange(report), /Camera moved again/);
});

test('ZET velocity run reproduces live forecasts and separates eligible gaps from controls', async () => {
  const file = new URL(
    '../../results/studio/rigged/velocity-yandex-1798621122758.json',
    import.meta.url
  );
  const report = JSON.parse(await readFile(file, 'utf8'));
  const { trials, rejected, turns, through, open, activeTurns, activeThrough } = analyzeRange(report);
  assert.deepEqual(rejected, []);
  assert.deepEqual([open.n, through.n, turns.n, activeThrough.n, activeTurns.n], [36, 36, 36, 14, 16]);
  assert.deepEqual(open.a, open.b);
  assert.deepEqual(turns.a.overshoot, turns.b.overshoot);
  assert.equal(through.b.hidden.median.toFixed(2), '10.82');
  assert.equal(activeThrough.delta.hidden.median.toFixed(2), '-2.83');
  assert.ok(activeThrough.delta.lag.max < 0 && activeThrough.delta.centerMs.max < 0);
  // The apex stays bounded even when the returning marker gets ahead of the anchor.
  assert.equal(activeTurns.delta.overshoot.max, 0);
  assert.equal(activeTurns.b.clearance.min.toFixed(2), '2.95');
  assert.equal(activeTurns.delta.lag.max.toFixed(2), '2.33');
  for (const t of trials) {
    if (!t.heldFrames) assert.deepEqual(t.a, t.b);
    if (t.heldFrames) assert.ok(t.flowFrames && t.mask);
  }
  // Re-run the Studio filter, brake and limiter from numeric camera poses.
  // filteredX is before the display's recovery curve and is rounded to 4 decimals.
  const { K } = report.optical;
  const filters = [createPoseFilter(false), createPoseFilter(true)];
  let retained = 0;
  for (const d of report.segments[0].rows) {
    const pose = d.pose && { t: d.pose.slice(0, 3), R: d.pose.slice(3) };
    const hit = d.id != null ? { pose, id: d.id, hamming: d.ham, margin: d.margin, side: d.side } : null;
    const partial =
      pose && !hit
        ? { pose, flow: d.flowBridge, confidence: d.quality?.[0], support: d.quality?.[1] }
        : null;
    const [a, b] = filters.map((f) => f({ hit, partial }, d.expected, K, d.window, d.media).limited);
    if (d.phase !== 'run') continue;
    const x = ({ pose: { t } }) => K.cx + (K.fx * t[0]) / t[2];
    assert.ok(Math.abs(x(d.baseline ? a : b) - d.filteredX) < 0.001, 'frame ' + d.frame);
    assert.equal(!!b.retainedMs, !!d.retainedMs);
    if (d.retainedMs) {
      retained++;
      assert.equal(pose, null);
      assert.ok(b.retainedMs <= 67.5);
      assert.equal(a.alpha, b.alpha);
      assert.equal(a.pose.t[2], b.pose.t[2]);
      assert.deepEqual(a.pose.R, b.pose.R);
    } else assert.equal(x(a), x(b));
  }
  assert.equal(retained, 93);
});

test('screen rig balances speed, direction and mask, with a corner before closure', () => {
  const plan = schedule();
  assert.equal(plan.length, 54);
  for (const speed of [1.6, 3.2, 5.6])
    for (const dir of [-1, 1])
      for (const mask of [0, 67, 133]) {
        const group = plan.filter((t) => t.speed === speed && t.dir === dir && t.mask === mask);
        assert.equal(group.length, 3);
        const [t] = group;
        assert.deepEqual(stimulus(t, 0), { x: dir, cover: mask ? 2 : 0 });
        assert.equal(stimulus(t, -100).x, stimulus(t, 100).x);
        assert.equal(stimulus(t, -mask / 2 - 18).cover, mask ? 1 : 0);
        assert.equal(stimulus(t, mask / 2 + 1).cover, 0);
        assert.equal(stimulus(t, 2000 / speed + 1).x, -dir);
      }
});

test('timing requires one directed crossing without a missing sample or a long gap', () => {
  const trace = [
    { t: 0, x: 8 },
    { t: 30, x: 2 },
  ];
  assert.equal(crossing(trace, 'x', 1, 6), 10);
  assert.equal(crossing(trace, 'x', -1, 6), null);
  assert.equal(crossing([trace[0], { t: 100, x: 2 }], 'x', 1, 6), null);
  assert.equal(crossing([trace[0], { t: 15, x: null }, trace[1]], 'x', 1, 6), null);
  assert.equal(crossing([...trace, { t: 60, x: 9 }, { t: 90, x: 2 }], 'x', 1, 6), null);
});

test('ZET sweep separates positional lag, overshoot, and observed screen delay', async () => {
  const file = new URL('../../results/studio/rigged/sweep-yandex-1798618566329.json', import.meta.url);
  const report = JSON.parse(await readFile(file, 'utf8'));
  const { groups, all, trials, calibration } = analyzeSweep(report);
  assert.equal(groups.length, 9);
  assert.ok(groups.every((g) => g.n === 6));
  assert.equal(all.above2, 8);
  assert.ok(groups.filter((g) => !g.mask).every((g) => !g.above2));
  assert.equal(all.rayTurnMs.n, 54);
  assert.equal(all.sourceToRay.n, 54);
  assert.equal(all.firstReturnPx.n, 36);
  assert.ok(calibration.refError.p95 < 1.1);
  assert.equal(all.sourceToRay.median.toFixed(1), '122.4');
  const worst = trials[12];
  assert.equal(worst.lagPx.toFixed(1), '31.1');
  assert.equal(worst.overshootPx.toFixed(1), '11.7');
  assert.equal(worst.lagFrame, 1138);
  assert.equal(worst.peakFrame, 1137);
  for (const p of report.segments[0].rows) if (p.phase === 'run' && p.step === 13) p.obs[0].green = 0;
  assert.throws(() => analyzeSweep(report), /Shutter/);
  report.optical.trials.pop();
  assert.throws(() => analyzeSweep(report), /condition order/);
});

function exposures(order) {
  const auto = { mode: 8, ms: 8.3 };
  return {
    order,
    restored: auto,
    checks: [...order].map((mode) => {
      const v = mode === 'A' ? auto : { mode: 1, ms: 8.3 };
      return { mode, before: auto, set: v, start: v, end: v };
    }),
  };
}

test('exposure bench distinguishes AE with a stale manual register and rejects reversed order', () => {
  assert.ok(validExposure('safari', exposures('ABBA')));
  assert.ok(validExposure('yandex', exposures('BAAB')));
  assert.equal(validExposure('safari', exposures('BAAB')), false);
  assert.equal(validExposure('safari', undefined), false);
});

test('exposure bench requires a constant manual target, both reads and return to AE', () => {
  for (const change of [
    (x) => {
      x.checks[1].end = { mode: 1, ms: 9 };
    },
    (x) => {
      x.checks[2].start = { mode: 8, ms: 8.3 };
    },
    (x) => {
      delete x.checks[0].end;
    },
    (x) => {
      x.restored = { mode: 1, ms: 8.3 };
    },
    (x) => {
      x.checks.pop();
    },
  ]) {
    const data = exposures('ABBA');
    change(data);
    assert.equal(validExposure('safari', data), false);
  }
});

function fixture() {
  const rows = [],
    period = 1240,
    delay = 160;
  const add = (phase, step, x, y) =>
    rows.push({
      phase,
      step,
      media: rows.length * 40,
      command: 0,
      tag: null,
      obs: [{ x: 120 + x }, { x: 440 + 1.2 * y, colorX: 450 + y }],
    });
  for (let n = 0; n < 25; n++) {
    const level = n % 2 ? 28 : -28;
    for (let i = 0; i < 20; i++)
      add('step', n, i < 2 ? -level : level, i < 2 + delay / 40 ? -level : level);
  }
  const signal = (time) => 28 * Math.sin((2 * Math.PI * time) / period);
  for (let t = 0; t < 12 * period; t += 40) add('sine', 24, signal(t), signal(t - delay));
  return { optical: { period, a: { side: 100 } }, segments: [{ rows }] };
}

test('optical latency uses observed movement even with no decoded corners and a fixed command', () => {
  const result = analyze(fixture());
  assert.equal(result.steps, 24);
  assert.deepEqual(result.stepMs, [160, 160]);
  assert.deepEqual(result.frames, [4, 4]);
  assert.ok(Math.abs(result.sine.ms - 160) < 1e-6);
  assert.ok(Math.abs(result.sine.colorMs - 160) < 1e-6);
  assert.equal(result.sine.tagOffsetMs, null);
});

test('missing ray is not a successful zero-latency measurement', () => {
  const report = fixture();
  for (const r of report.segments[0].rows) r.obs[1] = { x: null, colorX: null };
  const result = analyze(report);
  assert.equal(result.steps, 0);
  assert.equal(result.sine.ms, null);
  report.segments[0].rows[2].media = 1;
  assert.throws(() => analyze(report), /timestamps/);
});

test('layer timing separates the source, preview and overlay and rejects a duplicate tag', () => {
  const report = fixture();
  report.optical.a.x = 120;
  report.optical.b = { x: 440 };
  const segment = report.segments[0];
  segment.name = 'raw';
  segment.rows.forEach(({ obs }, i, rows) => {
    rows[i].background = 'native';
    obs[0].redX = obs[0].x;
    obs[1].redX = 320 + rows[Math.max(i - 2, 0)].obs[0].x;
    obs[1].tealX = obs[1].x;
  });
  const { stats } = layerStats(report, segment);
  assert.ok(stats.valid);
  for (const [part, ms] of [
    [stats.video, 80],
    [stats.ray, 160],
    [stats.relative, 80],
  ]) {
    assert.deepEqual(part.stepMs, [ms, ms]);
    assert.ok(Math.abs(part.sineMs - ms) < 1e-5);
  }
  segment.rows[3].tag = 440;
  assert.equal(layerStats(report, segment).stats.valid, false);
  segment.rows[3].tag = 120;
  segment.name = 'sync';
  assert.equal(layerStats(report, segment).stats.valid, false);
  segment.rows.at(-1).leadMs = 14;
  assert.equal(layerStats(report, segment).stats.valid, true);
  segment.rows[3].background = 'frame';
  assert.equal(layerStats(report, segment).stats.valid, false);
});

test('screen reader uses pixel coordinates relative to each crop and ignores black', () => {
  const ctx = {
    getImageData(x, y, w, h) {
      const data = new Uint8ClampedArray(4 * w * h);
      if (x === 50) data.set([40, 220, 220, 255], 4 * (2 * w + 4));
      return { data };
    },
  };
  const rect = { x: 50, y: 10, w: 8, h: 4 };
  const [mark, blank] = observeScreen(ctx, [rect, { ...rect, x: 0 }]);
  assert.deepEqual([mark.x, mark.y, mark.colorX], [54, 12, 54]);
  assert.equal(blank.x, null);
});

test('direct preview calibration and centroids ignore chroma and unrelated dark areas', () => {
  const bytes = new Uint8Array(144 * 96 + 4096).fill(210);
  const view = pixels({ visibleRect: { width: 128, height: 96 }, format: 'NV12' }, bytes, {
    offset: 7,
    stride: 144,
  });
  const blank = sampleGrid(view);
  for (let y = 0; y < 96; y++)
    for (let x = 0; x < 128; x++) {
      if (Math.hypot(x - 56, y - 48) <= 16) bytes[7 + 144 * y + x] = 20;
    }
  const found = locate(blank, sampleGrid(view));
  assert.equal(found.x, 56);
  assert.equal(found.y, 48);
  assert.ok(Math.abs(found.radius - 16) < 2);
  bytes[7] = 0;
  const point = darkCenter(view, { ...found, rx: 24, ry: 24, limit: 120 });
  assert.deepEqual([point.x, point.y], [56, 48]);
  assert.equal(locate(blank, blank), null);
});

test('video-only statistics measure a known echo and reject missing images', () => {
  const { rows } = fixture().segments[0];
  rows.forEach((r, i) => {
    r.presented = i + 2;
  });
  const stats = previewStats({ rows, side: 80 });
  assert.equal(stats.valid, true);
  assert.equal(stats.presentedHz, 25);
  assert.deepEqual(stats.stepMs, [160, 160]);
  assert.ok(Math.abs(stats.sineMs - 160) < 0.01);
  assert.deepEqual(stats.captureToExpected, [null, null]);
  rows[200].obs[1].x = null;
  assert.equal(previewStats({ rows, side: 80 }).valid, false);
});

test('raw AV pipe reassembles fragment boundaries and retains only the newest waiting packet', async () => {
  const { frameReader, latestFrame } = await import('./zet-bridge.mjs');
  const sent = [];
  const queue = latestFrame((buf) => sent.push(buf.readUInt32LE()));
  const consume = frameReader(queue.push, 8);
  const input = Buffer.alloc(32);
  for (let n = 0; n < 4; n++) input.writeUInt32LE(n + 1, n * 8);
  consume(input.subarray(0, 3));
  consume(input.subarray(3, 30));
  assert.deepEqual(sent, [1]);
  assert.equal(queue.ack(2), false);
  assert.equal(queue.ack(1), true);
  assert.deepEqual(sent, [1, 3]);
  consume(input.subarray(30));
  assert.equal(queue.ack(3), true);
  assert.equal(queue.ack(4), true);
  assert.deepEqual(sent, [1, 3, 4]);
  assert.deepEqual(queue.stats, { received: 4, skipped: 1, sent: 3, acked: 3 });
  assert.throws(() => queue.push(input), /order/);
});

test('native comparisons require the measured path, 720p30, timed uploads and monotone frame ids', async () => {
  const { validCapture } = await import('./layer-stats.mjs');
  const mode = '1280x720/420v';
  const report = {
    captureTest: 'av',
    analysisSize: [800, 450],
    nativeCapture: { active: mode, output: mode, received: 4, code: 0 },
  };
  const segment = {
    name: 'steady',
    settings: { width: 1280, height: 720, frameRate: 30 },
    rows: [1, 2, 3].map((presented) => ({
      presented,
      start: (presented * 1000) / 30,
      display: true,
      flow: true,
      steady: true,
      input: 'Y',
      format: 'NV12',
      av: { bridgeMs: 3, uploadMs: 0.2 },
      path: 'av',
      background: 'nv12-webgl',
    })),
  };
  assert.ok(validCapture(report, segment));
  assert.equal(validCapture({ ...report, captureTest: 'reference' }, segment), false);
  for (const key of ['presented', 'av', 'display', 'background']) {
    const bad = structuredClone(segment);
    delete bad.rows[1][key];
    assert.equal(validCapture(report, bad), false);
  }
  segment.rows.at(-1).start += 34;
  assert.equal(validCapture(report, segment), false);
});

test('diagonal intersection keeps the projective center of a tilted marker', async () => {
  const { markerCenter } = await import('./drift-stats.mjs');
  const corners = [
    [-1, -1],
    [1, -1],
    [1, 1],
    [-1, 1],
  ].map(([x, y]) => [310 + (100 * x) / (1 + 0.2 * y), 200 + (100 * y) / (1 + 0.2 * y)]);
  const [x, y] = markerCenter(corners);
  assert.ok(Math.hypot(x - 310, y - 200) < 1e-8);
});
test('drift residual removes uniform translation and rotation and skips prediction gaps', async () => {
  const { residual } = await import('./drift-stats.mjs');
  const K = { cx: 0, cy: 0, fx: 500, fy: 500 };
  const rows = [0, 33, 66].map((media, frame) => {
    const a = media * 0.002,
      c = Math.cos(a),
      s = Math.sin(a);
    const raw = [media / 500, 0, 1, c, -s, 0, s, c, 0, 0, 0, 1];
    return { frame, media, raw, shown: raw.slice() };
  });
  assert.ok(residual(rows, 1, 'shown', K).deg < 0.00001);
  assert.equal(residual(rows, 1, 'shown', K).px, 0);
  rows[1].shown[0] += 0.01;
  assert.equal(residual(rows, 1, 'shown', K).px, 5);
  rows[0].raw = null;
  assert.equal(residual(rows, 1, 'shown', K), null);
});
