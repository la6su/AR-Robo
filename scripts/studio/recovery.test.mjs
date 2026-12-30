import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  createRecovery,
  createVisibility,
  displayPeriod,
  revealMs,
  reliableReturn,
  usableResume,
} from '../../src/studio/recovery.js';
import { compareResume, relativeReturn } from './resume-replay.mjs';
import { compareCatchup } from './catchup-replay.mjs';
import { compareClocks } from './clock-replay.mjs';
import { compareSoftBrake } from './soft-brake-replay.mjs';
import { compareJerk, compareTargetMotion } from './jerk-replay.mjs';
import { createMotionBrake } from '../../src/studio/motion-brake.js';
import { replayReturns } from './return-replay.mjs';
import { analyzeRecovery, timeline } from './recovery-replay.mjs';
import { liveRecovery } from './recovery-live.mjs';
import { compareCoast } from './coast-replay.mjs';
import { summarizeRuns } from './hidden-turns.mjs';

const K = { fx: 600, fy: 620 };
const x = (p) => (K.fx * p.t[0]) / p.t[2];
const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-6, a + ' vs ' + b);
function pose(px, angle = 0, depth = 0.4) {
  const c = Math.cos(angle),
    s = Math.sin(angle);
  return { t: [(px * depth) / K.fx, 0, depth], R: [c, -s, 0, s, c, 0, 0, 0, 1] };
}
function fixture(initial = pose(0)) {
  const rec = createRecovery();
  const push = (time, p, state = 'tracking', id = 0) =>
    rec.update(
      { state, pose: p, id: state === 'tracking' ? id : undefined, side: 100, alpha: p ? 1 : 0 },
      K,
      time
    );
  assert.equal(push(0, initial), initial);
  return { rec, push };
}

function motionFixture() {
  const rec = createRecovery();
  function push(ms, x, state = 'tracking', extra = {}, frameMs) {
    return rec.update(
      {
        pose: pose(x),
        state,
        alpha: 1,
        id: state === 'tracking' ? 0 : undefined,
        side: 100,
        mediaTime: ms,
        resumeReliable: state === 'tracking',
        ...extra,
      },
      K,
      ms,
      frameMs
    );
  }
  push(0, 0);
  return { rec, push };
}

test('only an idle refresh can borrow motion and the same ID still finishes on time', () => {
  for (const sign of [-1, 1]) {
    const { rec, push } = motionFixture();
    push(33, sign * 12);
    push(66, sign * 24, 'partial');
    close(x(rec.sample(74, undefined, true)), sign * 24);
    close(x(rec.sample(83)), sign * 24);
    const advance = (0.75 * 12 * 6) / 33;
    const prior = sign * x(rec.sample(91, undefined, true));
    close(prior, 24 + advance);
    const first = sign * x(push(99, sign * 36));
    close(first - prior, 9 - advance / 2);
    close(36 - first, 3 - advance / 2);
    close(x(rec.sample(116, undefined, true)), sign * 36);
    assert.equal(rec.positionMs, 0);
  }
});

test('an idle advance is bounded, cannot accumulate and is cleared by an ID change', () => {
  const { rec, push } = motionFixture();
  push(33, 24);
  push(66, 48, 'partial');
  close(x(rec.sample(74, undefined, true)), 48);
  close(x(rec.sample(91, undefined, true)), 50.25);
  close(x(rec.sample(107, undefined, true)), 51);
  assert.equal(rec.active, false);
  close(x(rec.sample(123, undefined, true)), 51);
  close(x(push(132, -20, 'tracking', { id: 1 })), -20);
});

test('no advance on reversals, weak evidence, stale input, slow displays or disabled flow', () => {
  for (const [px, state, extra, dt] of [
    [0, 'partial'],
    [20, 'partial'],
    [24, 'predicted'],
    [24, 'partial', { mediaTime: 33 }],
    [24, 'partial', { alpha: 0.6 }],
    [24, 'partial', { allowIdleStep: false }],
    [24, 'partial', {}, 33],
    [24, 'tracking'],
  ]) {
    const { rec, push } = motionFixture();
    push(33, 12);
    push(66, px, state, extra, dt);
    assert.equal(rec.active, false);
    for (const time of [74, 91, 107]) close(x(rec.sample(time, undefined, true)), px);
  }
});

test('a short same-ID dropout shares one measured step without restarting translation', () => {
  for (const [missing, first] of [
    ['partial', 17.5],
    ['predicted', 16],
  ]) {
    const { rec, push } = motionFixture();
    push(33, 10, missing);
    // Display samples do not participate in the exposure velocity estimate.
    rec.sample(48, pose(11), true);
    const next = push(66, 20, 'tracking', { pose: pose(20, 0.12, 0.42) });
    close(x(next), first);
    assert.equal(rec.startedAt, undefined);
    assert.equal(rec.positionMs, 0);
    assert.ok(next.t[2] > 0.4 && next.t[2] < 0.42);
    close(x(rec.sample(84, undefined, true)), 20);
    close(x(push(99, 10)), 10); // reversal cancels the follow-up
    rec.sample(200);
    assert.ok(rec.allowProvisional);
  }
});

test('a partial reading does not extend an existing correction on a coherent return', () => {
  const { rec, push } = motionFixture();
  push(33, 0, 'predicted');
  push(66, 0, 'predicted');
  push(99, 60);
  assert.equal(rec.duration, 120);
  push(132, 70, 'partial');
  push(165, 80);
  assert.equal(rec.startedAt, 99);
  assert.equal(rec.duration, 120);
  close(x(rec.sample(219)), 80);
});

test('stale or weak evidence, reversals, rotation, and long gaps keep real recovery', () => {
  const hit = { hamming: 1, margin: 90, side: 80, pose: { rms: 1.2 } };
  assert.ok(usableResume(hit));
  for (const change of [{ hamming: 2 }, { margin: 20 }, { side: 22 }, { pose: { rms: 2.5 } }])
    assert.equal(usableResume({ ...hit, ...change }), false);
  for (const overrides of [
    { mediaTime: undefined },
    { mediaTime: 32 },
    { mediaTime: 34 },
    { mediaTime: 220 },
    { resumeReliable: false },
    { pose: pose(-5) },
    { pose: pose(20, 0.4) },
    { pose: pose(20, 0, 0.6) },
  ]) {
    const { rec, push } = motionFixture();
    push(33, 10, 'partial');
    push(66, 20, 'tracking', overrides);
    assert.equal(rec.startedAt, 66);
  }
  for (const [state, count, dt] of [
    ['partial', 4, 25],
    ['predicted', 2, 33],
    ['partial', 3, 45],
    ['fading', 1, 33],
  ]) {
    const { rec, push } = motionFixture();
    for (let i = 1; i <= count; i++) push(i * dt, 10 * i, state);
    push((count + 1) * dt, 10 * (count + 1));
    assert.equal(rec.startedAt, (count + 1) * dt);
  }
  for (const change of [{ id: 1 }, { reappeared: true }]) {
    const { rec, push } = motionFixture();
    push(33, 10, 'partial');
    close(x(push(66, 20, 'tracking', change)), 20);
    assert.equal(rec.active, false);
  }
});

test('unforced ZET 31 keeps the real recovery and avoids both late restarts', async () => {
  const file = new URL(
    '../../results/studio/rigged/response-yandex-1798632917743.json',
    import.meta.url
  );
  const data = JSON.parse(await readFile(file, 'utf8'));
  const { trials, draws, maxError } = compareResume(data);
  assert.equal(trials.length, 32);
  assert.equal(draws, 1833);
  assert.ok(maxError < 0.0001);
  const events = trials.flatMap((t) => t.skipped);
  assert.equal(events.length, 8);
  for (const e of events) {
    assert.ok(e.after.error < e.before.error);
    assert.ok(e.after.jerk <= e.before.jerk);
  }
  for (const t of trials) {
    assert.ok(t.full.after.step <= t.full.before.step + 0.001);
    assert.ok(t.full.after.jerk <= t.full.before.jerk + 0.001);
    if (t.mask) {
      assert.equal(t.newStarts, 1);
      assert.ok(t.stableMs.after != null && t.stableMs.after <= t.stableMs.before);
    }
  }
  const t = trials.find((t) => t.index === 31);
  assert.deepEqual(
    t.skipped.map((e) => e.duration),
    [77, 69]
  );
  close(t.stableMs.before, 226.2);
  close(t.stableMs.after, 131.3);
  assert.ok(t.late.after.error < 2 && t.late.after.lag < 5 && t.late.after.overshoot < 0.5);
  assert.ok(t.late.after.step < t.late.before.step && t.late.after.jerk < t.late.before.jerk);
  for (const p of t.frames.filter((p) => p.ms <= 120)) close(p.a, p.b);
  for (const [ms, a, b, ja, jb] of t.ticks)
    if (ms <= 120) {
      close(a, b);
      close(ja, jb);
    }
});

test('real ZET #31 repeats include slower local recovery steps and report adverse jerk as well', async () => {
  const file = new URL(
    '../../results/studio/rigged/resume-live-yandex-1798636869451.json',
    import.meta.url
  );
  const report = JSON.parse(await readFile(file, 'utf8'));
  const result = compareResume(report);
  assert.ok(result.live && result.maxError < 0.0001);
  assert.deepEqual(
    [result.frames, result.draws, result.ticks, result.trials.length],
    [3189, 4213, 6375, 80]
  );
  const short = result.trials.flatMap((t) => t.gaps).filter((g) => g.short);
  const changed = short.filter((g) => g.avoided);
  assert.deepEqual([short.length, changed.length], [19, 11]);
  assert.ok(changed.every((e) => e.after.error < e.before.error));
  assert.equal(changed.filter((e) => e.after.jerk > e.before.jerk).length, 7);
  assert.equal(result.trials.filter((t) => t.exact).length, 0);
  const forty = result.trials[39];
  assert.equal(forty.skipped.length, 2);
  close(forty.stableMs.before, 211.2);
  close(forty.stableMs.after, 135.3);
  assert.ok(forty.skipped[1].after.jerk > forty.skipped[1].before.jerk + 7);
  report.optical.referenceTicks.pop();
  assert.throws(() => compareResume(report), /Missing reference ticks/);
});

test('ZET first steps improve at #4, #40 and #50 without delaying other recoveries', async () => {
  const file = new URL(
    '../../results/studio/rigged/resume-live-yandex-1798636869451.json',
    import.meta.url
  );
  const report = JSON.parse(await readFile(file, 'utf8'));
  const replay = compareResume(report, { firstStep: true });
  assert.ok(replay.firstStep && !replay.live && replay.maxError < 0.0001);
  assert.deepEqual(
    [replay.frames, replay.draws, replay.ticks, replay.trials.length],
    [3189, 4213, 6375, 80]
  );
  const changed = replay.trials.filter((p) => p.changed);
  assert.equal(replay.trials.filter((p) => Math.abs(p.initial.targetError) <= 5).length, 79);
  assert.equal(replay.trials.filter((p) => p.initial.positionMs === 120).length, 79);
  assert.deepEqual(
    changed.map((p) => p.index),
    [4, 13, 15, 40, 50]
  );
  const gaps = replay.trials.flatMap((p) => p.gaps.filter((g) => g.short));
  assert.equal(gaps.length, 19);
  assert.equal(gaps.filter((g) => g.after.jerk < g.before.jerk - 0.001).length, 7);
  for (const g of gaps) {
    for (const key of ['lag', 'error', 'overshoot', 'step', 'jerk'])
      assert.ok(g.after[key] <= g.before[key] + 0.001, g.frame + ' ' + key);
  }
  for (const p of replay.trials) {
    assert.ok(Number.isFinite(p.stableMs.after) && p.stableMs.after <= p.stableMs.before);
    close(p.full.after.jerk, p.full.before.jerk);
    for (const q of p.presentation) {
      if (q.ms <= 120) close(q.a, q.b);
      if (Math.abs(q.a - q.b) > 0.001) assert.ok(q.b > -5);
    }
  }
  for (const [index, frame] of [
    [4, 606],
    [40, 1947],
    [50, 2327],
  ]) {
    const p = replay.trials.find((t) => t.index === index);
    const g = p.gaps.find((t) => t.frame === frame);
    assert.ok(g.restart.priorStep < 0.25 && g.restart.after < g.restart.before - 0.8);
    assert.ok(g.after.jerk < 0.91 * g.before.jerk && g.after.lag < g.before.lag);
    close(p.stableMs.before, p.stableMs.after);
  }
});

function confidentPair({ extra = {}, frameMs, px = 80 } = {}) {
  return [false, true].map((fastReturn) => {
    const { rec, push } = motionFixture();
    push(33, 0, 'predicted');
    push(66, 0, 'predicted');
    push(99, px, 'tracking', { confirmed: true, fastReturn, ...extra }, frameMs);
    return { rec, push, show: (ms) => rec.sample(99 + ms, undefined, true) };
  });
}

test('confident return uses idle refreshes after the first step, preserving depth, rotation and deadline', () => {
  for (const sign of [-1, 1]) {
    for (const phase of [1, 5, 9, 13, 16]) {
      const px = sign * 80;
      const [old, fast] = confidentPair({ extra: { pose: pose(px, 0.12, 0.42) } });
      assert.deepEqual(old.rec.shown, fast.rec.shown);
      assert.equal(old.rec.duration, fast.rec.duration);
      let prev = x(fast.rec.shown) * sign;
      for (let ms = phase; ms < 120; ms += 1000 / 60) {
        const a = old.show(ms),
          b = fast.show(ms);
        assert.deepEqual(a.R, b.R);
        close(a.t[2], b.t[2]);
        const before = sign * x(a),
          after = sign * x(b);
        assert.ok(after >= prev - 1e-6 && after >= before - 1e-6 && after <= 80 + 1e-6);
        if (ms === phase) close(before, after);
        else if (ms < phase + 17) {
          assert.ok(after > before && after - before <= 100 / 6 + 1e-6);
          assert.ok(after - prev <= 100 / 3 + 1e-6);
        }
        prev = after;
      }
      close(x(fast.show(120)), px);
      assert.equal(fast.rec.active, false);
    }
  }
});

test('no acceleration with weak ID, uncertain pose, missed refresh or new loss', () => {
  for (const options of [
    { extra: { confirmed: false } },
    { extra: { resumeReliable: false } },
    { extra: { mediaTime: undefined } },
    { extra: { pose: pose(80, 0.5) } },
    { extra: { pose: pose(80, 0, 0.55) } },
    { frameMs: 33 },
    { frameMs: 8 },
    { px: 35 },
    { extra: { reappeared: true } },
    { extra: { id: 5 } },
  ]) {
    const [old, fast] = confidentPair(options);
    for (const ms of [9, 26, 43, 60, 77, 94, 111, 128]) assert.deepEqual(fast.show(ms), old.show(ms));
  }
  for (const mode of ['late', 'missed', 'reverse', 'fresh', 'lost']) {
    const [old, fast] = confidentPair();
    for (const arm of [old, fast]) {
      arm.show(mode === 'late' ? 24 : 9);
      if (mode === 'reverse' || mode === 'fresh')
        arm.push(119, mode === 'reverse' ? 65 : 95, 'tracking', { confirmed: true, fastReturn: true });
      if (mode === 'lost') arm.push(119, 80, 'predicted');
    }
    if (mode !== 'late' && mode !== 'missed') assert.deepEqual(fast.show(26), old.show(26));
    for (const ms of [43, 60, 77, 94, 111, 128]) assert.deepEqual(fast.show(ms), old.show(ms));
  }
});

test('fast ZET replay compares all 80 trials with the actual prior idle-step controller', async () => {
  const file = new URL(
    '../../results/studio/rigged/resume-live-yandex-1798636869451.json',
    import.meta.url
  );
  const report = JSON.parse(await readFile(file, 'utf8'));
  const prior = compareResume(report, { firstStep: true });
  const result = compareResume(report, { fastReturn: true });
  assert.ok(result.fastReturn && !result.live && result.maxError < 0.0001);
  assert.deepEqual(
    [result.frames, result.draws, result.ticks, result.trials.length],
    [3189, 4213, 6375, 80]
  );
  for (const [i, p] of result.trials.entries()) {
    const last = prior.trials[i];
    assert.equal(p.index, last.index);
    assert.deepEqual(
      p.frames.map((q) => q.a),
      last.frames.map((q) => q.b)
    );
    assert.deepEqual(
      p.ticks.map((q) => [q[0], q[1], q[3]]),
      last.ticks.map((q) => [q[0], q[2], q[4]])
    );
    close(p.frames[0].a, p.frames[0].b);
    close(p.ticks[0][1], p.ticks[0][2]);
    assert.ok(p.reachMs.after <= p.reachMs.before && p.stableMs.after <= p.stableMs.before);
    for (const w of [p.early, p.full]) {
      for (const key of ['meanLag', 'error', 'lag', 'step', 'jerk'])
        assert.ok(w.after[key] <= w.before[key] + 0.001, p.index + ' ' + key);
    }
  }
  const s = result.summary;
  assert.equal(s.reachMs.lower, 59);
  assert.equal(s.stableMs.lower, 42);
  assert.ok(s['early.meanLag'].after.median < 0.71 * s['early.meanLag'].before.median);
  assert.ok(s['early.overshoot'].after.max < 2);
  assert.deepEqual(s['braking.jerk'].higher, [41, 49, 80]);
  assert.deepEqual(s['late.jerk'].higher, [13, 40, 50, 80]);
  assert.ok(s['braking.jerk'].delta.max < 0.8 && s['late.jerk'].delta.max < 0.3);
  report.optical.fastReturn = true;
  assert.throws(() => compareResume(report, { fastReturn: true }), /Expected a paired ZET/);
});

test('real fast-return pair retains optical losses and never differences across hidden ticks', async () => {
  const file = new URL(
    '../../results/studio/rigged/fast-return-live-yandex-1798644846416.json',
    import.meta.url
  );
  const report = JSON.parse(await readFile(file, 'utf8'));
  const result = compareResume(report);
  assert.ok(result.live && result.fastReturn && result.maxError < 0.0002);
  assert.deepEqual(
    [result.frames, result.draws, result.ticks, result.hiddenTicks, result.trials.length],
    [3192, 4174, 6379, 4, 80]
  );
  const missing = result.trials.filter((p) => p.optical.ray == null);
  assert.deepEqual(
    missing.map((p) => p.index),
    [17, 52]
  );
  for (const p of missing) {
    assert.ok(p.reappeared && p.optical.revealLag == null);
    for (const k of ['before', 'after']) {
      assert.equal(p.full[k].jerk, null);
      assert.equal(p.early[k].step, null);
      assert.ok(Number.isFinite(p.late[k].jerk));
    }
  }
  const s = result.summary;
  assert.equal(s['full.jerk'].after.n, 78);
  assert.equal(s['full.jerk'].lower, 64);
  assert.deepEqual(s['full.jerk'].higher, []);
  assert.deepEqual(s['braking.jerk'].higher, [39, 61, 65, 68]);
  assert.equal(s.reachMs.lower, 61);
  assert.equal(s.stableMs.lower, 55);
  assert.equal(s['early.meanLag'].after.n, 80);
  assert.equal(s['early.meanLag'].lower, 66);
  const rel = relativeReturn(report, result);
  assert.equal(rel.after.n, 78);
  assert.ok(rel.after.median < 0.4 && rel.before.median > 0.5);
  assert.equal(rel.settled.n, 80);
  const i = report.optical.tickDraws.findIndex((n) => n != null);
  report.optical.referenceTicks[i] = [null, null];
  assert.throws(() => compareResume(report), /Missing reference at tick/);
});

test('fade-in starts only on return, continues across hits and never outlives a loss', () => {
  const vis = createVisibility();
  const tracked = { pose: pose(10), state: 'tracking', alpha: 1 };
  const lost = { pose: null, state: 'lost', alpha: 0 };
  assert.equal(vis.update(lost, 0).alpha, 0);
  assert.deepEqual(vis.update(tracked, 33), { alpha: 1, reappeared: false });
  vis.update(lost, 450);
  assert.deepEqual(vis.update(tracked, 500), { alpha: 0.1, reappeared: true });
  close(vis.update(tracked, 500 + revealMs / 2).alpha, 0.55);
  close(vis.sample(500 + revealMs), 1);
  assert.equal(vis.sample(950), 0);
  // There was no intervening worker update when the previous fade completed.
  const reveal = vis.update(tracked, 960);
  assert.ok(reveal.reappeared);
  close(reveal.alpha, 0.1);
  vis.update(lost, 980);
  assert.equal(vis.sample(1070), 0);
});

test('a late return starts at the new pose, with no interpolation across an invisible gap', () => {
  const { rec, push } = fixture();
  push(250, pose(30), 'fading');
  const target = pose(-200);
  const shown = rec.update(
    { pose: target, state: 'tracking', alpha: 0.1, id: 0, reappeared: true },
    K,
    370
  );
  assert.equal(shown, target);
  assert.equal(rec.active, false);
});

test('brake only acts on missing observations, preserves depth and stops a reversed forecast', () => {
  const brake = createMotionBrake();
  function observe(px, at) {
    const r = { state: 'tracking', pose: pose(px) };
    const out = brake(r, K, at, at, { id: 0, pose: r.pose });
    assert.equal(out.pose, r.pose);
  }
  const coast = (px) => ({ state: 'predicted', pose: pose(px, 0.1, 0.5) });
  observe(0, 0);
  observe(7, 33);
  observe(14, 66);
  const forward = coast(21);
  assert.equal(brake(forward, K, 99, 99), forward);
  observe(21, 132);
  observe(27, 165);
  observe(23, 198);
  const wrong = coast(30);
  const stopped = brake(wrong, K, 231, 231);
  close(x(stopped.pose), 23);
  close(stopped.pose.t[2], 0.5);
  assert.equal(stopped.pose.R, wrong.pose.R);
  close(x(wrong.pose), 30);
  close(x(brake(coast(38), K, 264, 264).pose), 23);
  brake({ pose: null, state: 'lost' }, K, 555, 555);
  observe(180, 580);
  const fresh = coast(180);
  assert.equal(brake(fresh, K, 610, 610), fresh);
});

test('a compressed callback cannot inflate the extrapolation or lengthen a follow-through', () => {
  const brake = createMotionBrake(),
    rec = createRecovery();
  function push(px, stamp, media, state = 'tracking') {
    const p = pose(px);
    const out = brake(
      { state, pose: p, alpha: 1, id: 0, side: 100 },
      K,
      stamp,
      media,
      state === 'tracking' ? { pose: p, id: 0 } : null
    );
    return rec.update(out, K, stamp);
  }
  push(0, 0, 0);
  push(10, 60, 60);
  push(20, 88, 120);
  close(x(push(40, 158, 180, 'predicted')), 30);
  const next = push(60, 218, 240);
  close(x(next), 45);
  assert.equal(rec.duration, 72);
  close(x(rec.sample(290)), 60);
});

test('saved ZET run reproduces old draws, separates opacity and position and tests hidden turns', async () => {
  const file = new URL(
    '../../results/studio/rigged/recovery-yandex-1798614529941.json',
    import.meta.url
  );
  const s = replayReturns(JSON.parse(await readFile(file, 'utf8')));
  assert.equal(s.draws, 2252);
  assert.ok(s.baselineErrorPx.max < 0.1);
  assert.equal(s.smoothChangePx.max, 0);
  assert.equal(s.reappearances, 12);
  assert.ok(s.events.filter((e) => e.reset).every((e) => e.opacity[1] === 0.1 && e.change === 0));
  assert.equal(s.events.find((e) => e.frame === 733).reset, true);
  assert.ok(s.predictedStep.after.max < 16 && s.predictedStep.before.max > 22);
  assert.deepEqual(s.correctedSettledMs.after, s.correctedSettledMs.before);
  assert.deepEqual(s.correctedWithin1Ms.after, s.correctedWithin1Ms.before);
  assert.ok(s.refresh.find((r) => r.hz === 60).maxOpacityStep.max < 0.28);
  assert.equal(s.masked.all.before.n, 461);
  assert.ok(s.masked.turns.after.median < s.masked.turns.before.median);
});

test('ordinary movement, tiny corrections and fresh acquisition are pass-through', () => {
  const { rec, push } = fixture();
  const moved = pose(100);
  assert.equal(push(33, moved), moved);
  push(66, pose(101), 'predicted');
  assert.equal(push(99, moved), moved);
  push(132, pose(50), 'fading');
  assert.equal(push(165, moved, 'tracking', 1), moved);
  push(198, pose(50), 'predicted');
  assert.equal(push(231, null, 'lost'), null);
  assert.equal(push(300, moved, 'tracking', 1), moved);
  assert.equal(rec.active, false);
});

test('adaptive bounds, monotone correction and exact convergence without camera frames', () => {
  for (const [px, duration] of [
    [4, 50],
    [25, 80],
    [100, 120],
  ]) {
    const { rec, push } = fixture();
    push(33, pose(0), 'fading');
    const measured = pose(px);
    let last = x(push(66, measured));
    close(last, px / 4);
    assert.equal(rec.duration, duration);
    for (let t = 1; t < duration; t++) {
      const next = x(rec.sample(66 + t));
      assert.ok(next > last && next < px);
      last = next;
    }
    assert.equal(rec.sample(66 + duration), measured);
    assert.equal(rec.active, false);
    assert.deepEqual(measured, pose(px));
  }
});

test('the target keeps moving, including subframes, without restarting the clock', () => {
  const { rec, push } = fixture();
  push(33, pose(0), 'partial');
  push(66, pose(25));
  const before = x(rec.sample(88));
  close(x(push(88, pose(31))) - before, 6);
  close(x(rec.sample(88, pose(33))) - before, 8);
  const latest = pose(35);
  push(121, latest);
  assert.equal(rec.sample(146), latest);
});

function reacquire({
  confirmed = true,
  next = true,
  step = 0,
  dt = 33,
  gap = 120,
  side = 100,
  state = 'tracking',
  pts = [],
  softBrake,
  frameMs,
} = {}) {
  const rec = createRecovery({ softBrake });
  const hit = (time, state, p, quality = true, width = 100, mediaTime) =>
    rec.update(
      {
        pose: p,
        id: 0,
        state,
        alpha: 1,
        side: width,
        mediaTime,
        confirmed: quality,
      },
      K,
      time,
      frameMs
    );
  hit(-66, 'tracking', pose(0));
  hit(-33, 'predicted', pose(0));
  const first = hit(0, 'tracking', pose(gap, 0.2, 0.45), confirmed, 100, pts[0]);
  const second = hit(dt, state, pose(gap + step, 0.21, 0.46), next, side, pts[1]);
  return { rec, first, second };
}

function leadPair({ gap = 120, frameMs = 1000 / 60, confirmed = true, state = 'tracking' } = {}) {
  const pair = [createRecovery({ limitJerk: false }), createRecovery()];
  const hit = (now, state, p, mediaTime) =>
    pair.map((rec) =>
      rec.update({ pose: p, state, id: 0, alpha: 1, side: 100, confirmed, mediaTime }, K, now, frameMs)
    );
  hit(-66, 'tracking', pose(0));
  hit(-33, 'predicted', pose(0));
  hit(0, state, pose(gap, 0.2, 0.45), 0);
  return {
    pair,
    confirm: (ms, state = 'tracking', step = 0) => hit(ms, state, pose(gap + step, 0.21, 0.46), 33),
    tick: (ms) => pair.map((rec) => rec.sample(ms, undefined, true)),
  };
}

test('motion compensation only spends a confirmed forward residual and never changes the target', () => {
  function run({
    step = 19,
    sideways = 0,
    sign = 1,
    media = 33,
    confirmed = true,
    frameMs = 1000 / 60,
    firstTick = 6.5,
    nextTick = 23,
    interrupted = false,
    disableMotionCompensation = false,
  } = {}) {
    const pair = [createRecovery({ compensateMotion: false }), createRecovery()];
    const hit = (ms, state, target, mediaTime, valid = true) =>
      pair.map((rec) =>
        rec.update(
          {
            pose: target,
            id: 0,
            alpha: 1,
            side: 100,
            confirmed: valid,
            state,
            mediaTime,
            disableMotionCompensation,
          },
          K,
          ms,
          frameMs
        )
      );
    const tick = (ms) => pair.map((rec) => rec.sample(ms, undefined, true));
    hit(-66, 'tracking', pose(0));
    hit(-33, 'predicted', pose(0));
    hit(0, 'tracking', pose(sign * 105, 0.2, 0.5), 0);
    if (firstTick != null) tick(firstTick);
    const second = pose(sign * (105 + step), 0.23, 0.51);
    second.t[1] = (sideways * second.t[2]) / K.fy;
    const [before, after] = hit(9, 'tracking', second, media, confirmed);
    assert.deepEqual(before, after);
    const [a, b] = tick(nextTick);
    assert.deepEqual(a, b);
    if (interrupted) hit(35, 'tracking', second, media + 33);
    const [old, now] = tick(41);
    assert.deepEqual(old.R, now.R);
    close(old.t[2], now.t[2]);
    close(pair[0].positionMs, pair[1].positionMs);
    assert.equal(pair[1].target, second);
    const gain = sign * (x(now) - x(old));
    const [endA, endB] = tick(pair[1].positionMs + 0.001);
    assert.deepEqual(endA, endB);
    close(x(endB), x(second));
    for (const r of pair) {
      r.reset();
      assert.equal(r.sample(150), null);
    }
    return gain;
  }
  assert.ok(run() > 2);
  close(run({ sign: -1 }), run());
  for (const opts of [
    { step: -19 },
    { step: 2 },
    { step: 0, sideways: 19 },
    { step: 16, sideways: 20 },
    { step: 35 },
    { media: 0 },
    { media: 200 },
    { confirmed: false },
    { firstTick: null },
    { nextTick: 30 },
    { frameMs: 1000 / 30 },
    { frameMs: 1000 / 120 },
    { interrupted: true },
    { disableMotionCompensation: true },
  ])
    close(run(opts), 0);
});

test('moving target at 30 Hz across 60 Hz display phases, stops, continued travel and reversals', () => {
  function sweep(dt, phase, gap, step, continuation, compensateMotion) {
    const r = createRecovery({ compensateMotion });
    const hit = (ms, state, px, mediaTime) =>
      r.update(
        {
          pose: pose(px),
          state,
          id: 0,
          alpha: 1,
          side: 100,
          confirmed: true,
          mediaTime,
        },
        K,
        ms
      );
    hit(-66, 'tracking', 0);
    hit(-33, 'predicted', 0);
    hit(0, 'tracking', gap, 0);
    let update = 0,
      early = 0,
      late = 0,
      braking = 0;
    const path = [0];
    for (let ms = phase; ms <= 155 + 1000 / 60; ms += 1000 / 60) {
      while (ms >= dt + update * 33) {
        hit(dt + update * 33, 'tracking', gap + step * (1 + update * continuation), 33 * (update + 1));
        update++;
      }
      const current = x(r.sample(ms, undefined, true));
      path.push(current);
      if (path.length < 4) continue;
      const jerk = Math.abs(current - 3 * path.at(-2) + 3 * path.at(-3) - path.at(-4));
      if (ms >= 30 && ms < 60) early = Math.max(early, jerk);
      if (ms >= 60) {
        late = Math.max(late, jerk);
        braking = Math.max(
          braking,
          Math.abs(path.at(-2) - path.at(-3)) - Math.abs(current - path.at(-2))
        );
      }
    }
    return { path, early, late, braking };
  }
  let affected = 0;
  for (const continuation of [0, 0.2, 1, -1])
    for (const dt of [3, 6, 9, 12, 16, 19, 22, 25, 29, 33])
      for (let i = 0; i < 20; i++)
        for (const gap of [85, 100, 120, 160])
          for (const step of [14, 16, 19, 22, 26, 30]) {
            const a = sweep(dt, (i * 5) / 6, gap, step, continuation, false);
            const b = sweep(dt, (i * 5) / 6, gap, step, continuation, true);
            if (b.path.some((x, j) => Math.abs(x - a.path[j]) > 0.001)) affected++;
            assert.ok(b.early <= a.early + 0.001 && b.late <= a.late + 0.001);
            // A reversing target can increase a single drop in step length
            // even as the peak vector third difference falls.
            assert.ok(b.braking - a.braking <= 2.1);
          }
  assert.ok(affected > 6000);
});

test('ZET #26 motion replay retains the measured response, deadline and all unrelated paths', async () => {
  const file = new URL(
    '../../results/studio/rigged/jerk-live-yandex-1798630558113.json',
    import.meta.url
  );
  const raw = JSON.parse(await readFile(file, 'utf8'));
  const s = compareTargetMotion(raw);
  assert.deepEqual(s.issues, []);
  assert.deepEqual([s.trials, s.excluded.length, s.all.n, s.samePhase.n], [64, 17, 47, 29]);
  assert.ok(s.verification.px.max < 0.00002 && s.verification.ms.max < 0.0001);
  assert.deepEqual(
    s.events.filter((e) => e.changed).map((e) => e.index),
    [26]
  );
  for (const e of s.events) {
    for (const k of ['duration', 'settled', 'past', 'step', 'jump', 'rafJump']) close(e.delta[k], 0);
    for (const p of e.points) {
      const gap = (k) => Math.hypot(p[k][0] - p.target[0], p[k][1] - p.target[1]);
      assert.ok(gap('b') <= gap('a') + 1e-6);
      if (e.index !== 26 || p.ms <= 23.2 || p.ms >= e.a.duration) assert.deepEqual(p.a, p.b);
    }
    for (const p of e.camera) assert.ok(Math.abs(p.b - p.source) <= Math.abs(p.a - p.source) + 1e-6);
  }
  const e = s.events.find((e) => e.index === 26);
  close(e.a.earlyJerk, 15.32957453);
  assert.equal(e.b.earlyJerk.toFixed(2), '12.39');
  close(e.b.within, 106.8);
  close(e.b.settled, 123.7);
  assert.equal(e.b.meanEarly.toFixed(2), '24.34');
  assert.equal(e.b.mean.toFixed(2), '20.24');
  for (const k of ['earlyJerk60', 'tailJerk', 'tailJerk60', 'braking', 'meanTail'])
    assert.ok(e.delta[k] < 0, k);
  raw.optical.jerkPair = false;
  assert.throws(() => compareTargetMotion(raw), /Expected recorded jerk pairs/);
});

test('bound translation only after the first presentation, with a smooth release before the deadline', () => {
  for (const dt of [3, 9, 28, 30, 31, 32, 46, 61, 90]) {
    const { pair, confirm, tick } = leadPair();
    let prev = 0;
    for (let i = 0; i <= 480; i++) {
      const t = i / 4;
      if (t === dt) confirm(t);
      const [a, b] = t < 6 ? pair.map((rec) => rec.sample(t)) : tick(t);
      close(a.t[2], b.t[2]);
      assert.deepEqual(a.R, b.R);
      close(pair[0].positionMs, pair[1].positionMs);
      assert.ok(x(b) >= prev - 1e-8 && x(b) <= 120 + 1e-8);
      assert.ok(x(b) >= x(a) - 1e-8 && x(b) - x(a) <= 0.035 * 120 + 1e-8);
      if (t <= 8 || t >= 74 || (dt >= 32 && t >= 56)) assert.deepEqual(a, b);
      if (t === 32) close(x(b) - x(a), dt <= 8 ? 4.2 : 1.4);
      prev = x(b);
    }
    assert.ok(pair.every((r) => !r.active));
  }
  for (const opts of [
    { gap: 80 },
    { confirmed: false },
    { state: 'partial' },
    { frameMs: 1000 / 120 },
    { frameMs: 1000 / 30 },
  ]) {
    const { tick } = leadPair(opts);
    for (const t of [5, 22, 32, 51, 70, 100]) {
      const [a, b] = tick(t);
      assert.deepEqual(a, b);
    }
  }
  for (const phase of [6, 12, 24, 31, 32, 35]) {
    const { tick } = leadPair();
    const [a, b] = tick(phase);
    assert.deepEqual(a, b);
    const [u, v] = tick(Math.max(32, phase));
    close(x(v) - x(u), 1.4 * (Math.max(0, 32 - Math.max(phase, 8)) / 24) ** 3);
  }
});

test('reject an unused lead on partial or reversing confirmation, preserve one already shown', () => {
  for (const [phase, ms, state, step] of [
    [0.8, 14.2, 'partial', 0],
    [5.8, 8.2, 'tracking', -6],
  ]) {
    const { tick, confirm } = leadPair();
    tick(phase);
    const [a, b] = confirm(ms, state, step);
    assert.deepEqual(a, b);
    const [c, d] = tick(32);
    assert.deepEqual(c, d);
  }
  const { tick, confirm } = leadPair();
  tick(6);
  const [, b] = tick(23);
  const [a, c] = confirm(23, 'partial');
  close(x(b), x(c));
  assert.ok(x(c) > x(a));
  const [u, v] = tick(56);
  assert.deepEqual(u, v);
});

test('sweep 100 presentation phases at 60 Hz with early, late and missed confirmations', () => {
  for (const dt of [3, 11, 26, 29, 30, 31, 32, 33, 40, 52, 61, 65, 90]) {
    for (let phase = 0; phase < 100; phase++) {
      const { confirm, tick } = leadPair();
      const pos = [[0], [0]],
        peak = [0, 0],
        late = [0, 0],
        early = [0, 0];
      let second = false;
      for (let ms = phase / 6; ms < 160; ms += 1000 / 60) {
        if (!second && ms >= dt) {
          confirm(dt);
          second = true;
        }
        tick(ms).forEach((p, i) => {
          const a = pos[i];
          a.push(x(p));
          if (a.length < 4) return;
          const j = Math.abs(a.at(-1) - 3 * a.at(-2) + 3 * a.at(-3) - a.at(-4));
          peak[i] = Math.max(peak[i], j);
          if (ms >= 30 && ms < 60) early[i] = Math.max(early[i], j);
          if (ms >= 60) late[i] = Math.max(late[i], j);
        });
      }
      for (const [before, after] of [peak, early, late])
        assert.ok(after <= before + 0.001, dt + '/' + phase);
    }
  }
});

test('replay ZET soft-brake positions at recorded ticks, including #80 and a late confirmation in #54', async () => {
  const file = new URL(
    '../../results/studio/rigged/soft-brake-live-yandex-1798626680318.json',
    import.meta.url
  );
  const s = compareJerk(JSON.parse(await readFile(file, 'utf8')));
  assert.deepEqual(s.issues, []);
  assert.equal(s.excluded.length, 13);
  assert.equal(s.all.n, 67);
  assert.equal(s.sameTiming.n, 21);
  assert.ok(s.verification.px.max < 0.00003 && s.verification.ms.max < 0.00005);
  const m = s.all.metrics;
  for (const key of ['earlyJerk', 'earlyJerk60', 'jerk', 'jerk60', 'meanFirst', 'meanEarly', 'mean'])
    assert.equal(m[key].lower, 67, key);
  for (const key of ['tailJerk', 'tailJerk60', 'braking', 'meanTail', 'rafJump', 'past'])
    assert.equal(m[key].higher, 0, key);
  for (const key of ['step', 'within', 'settled', 'duration'])
    assert.equal(m[key].lower + m[key].higher, 0, key);
  const e = s.events.find((e) => e.index === 80);
  close(e.a.jerkAt, 39);
  close(e.b.jerkAt, 39);
  close(e.a.earlyJerk, 12.69240967);
  assert.ok(e.b.earlyJerk < 8.78 && e.b.earlyJerk > 8.77);
  close(e.b.duration, 95.52);
  close(e.b.settled, 105.8);
  assert.ok(e.b.meanEarly < 33 && e.b.mean < 26.76);
  const late = s.events.find((e) => e.index === 54);
  close(late.displayMs, 45.8);
  close(late.delta.tailJerk, 0);
});

test('soft braking reduces the last steps without extending the return or changing rotation or depth', () => {
  const current = reacquire({ dt: 12, pts: [0, 33] }),
    old = reacquire({ dt: 12, pts: [0, 33], softBrake: false });
  const { rec } = current;
  assert.deepEqual(current.first, old.first);
  assert.deepEqual(current.second, old.second);
  close(rec.positionMs, 95.52);
  close(rec.positionMs, old.rec.positionMs);
  const onset = 0.32 * rec.duration - 500 / 60;
  const first = x(rec.sample(onset - 0.01));
  const at = x(rec.sample(onset));
  close(at, x(old.rec.sample(onset)));
  assert.ok(Math.abs(2 * at - first - x(rec.sample(onset + 0.01))) < 1e-5);
  let prev = at;
  for (let ms = 36; ms < 96; ms++) {
    const before = old.rec.sample(ms),
      after = rec.sample(ms);
    assert.ok(x(after) > x(before) && x(after) > prev && x(after) < 120);
    close(after.t[2], before.t[2]);
    assert.deepEqual(after.R, before.R);
    prev = x(after);
  }
  close(x(rec.sample(rec.positionMs)), 120);
  assert.equal(rec.sample(120), rec.target);
  assert.deepEqual(rec.target, pose(120, 0.21, 0.46));

  const steps = (r) => {
    const pixels = [46, 63, 80, 97, 114].map((t) => x(r.sample(t)));
    return pixels.slice(1).map((p, i) => p - pixels[i]);
  };
  const [a, b, c, d] = steps(reacquire().rec);
  const [w, x1, y, z] = steps(reacquire({ softBrake: false }).rec);
  assert.ok(a > b && b > c && c > 0 && c < y);
  // The biggest drop may move to another tick. Include the first stopped frame.
  assert.ok(Math.max(a - b, b - c, c - d) < Math.max(w - x1, x1 - y, y - z));
});

test('budget the tail against the browser clock, including dropped frames, independently of camera PTS', () => {
  const slow = displayPeriod([0, 5, 39, 72, 105, 139, 172, 205]);
  close(slow, 1000 / 30);
  const fast = displayPeriod([0, 16, 33, 50, 67, 83, 100]);
  close(fast, 1000 / 60);
  const sample = (frameMs, softBrake) =>
    x(reacquire({ frameMs, softBrake, pts: [0, 33] }).rec.sample(76));
  const old = sample(fast, false);
  close(sample(slow), old);
  close(sample(20), old);
  assert.ok(sample(18) > old && sample(18) < sample(fast));
  assert.ok(sample(1000 / 120) > old);
});

test('vary the display phase through a full interval and include the first stopped tick', () => {
  for (const hz of [30, 45, 50, 60, 90, 120]) {
    const frameMs = 1000 / hz;
    for (const dt of [3, 11, 27, 33, 40, 52, 61, 65]) {
      for (let phase = 0; phase < 100; phase++) {
        function peak(softBrake) {
          const r = reacquire({ softBrake, frameMs, dt, pts: [0, 33] }).rec;
          let previous,
            step,
            braking = 0;
          // The two projected targets coincide. Prior to confirmation
          // the envelope is the same as the unaccelerated return.
          for (let t = (phase * frameMs) / 100; t < 140 + frameMs; t += frameMs) {
            const pos = t < dt ? 120 - 90 * (1 - t / 120) ** 1.5 : x(r.sample(t));
            const travel = Math.abs(pos - previous);
            if (t >= 60 && Number.isFinite(step)) braking = Math.max(braking, step - travel);
            previous = pos;
            step = travel;
          }
          return braking;
        }
        assert.ok(peak(true) <= peak(false) + 0.001, [hz, dt, phase].join('/'));
      }
    }
  }
});

test('soft braking skips unconfirmed returns, fast targets, reversals and gentle curves', () => {
  for (const opts of [
    { confirmed: false },
    { next: false },
    { step: 20 },
    { step: -6 },
    { gap: 54 },
    { dt: 70 },
  ]) {
    const r = reacquire(opts).rec;
    const baseline = reacquire({ ...opts, softBrake: false }).rec;
    for (let t = opts.dt ?? 33; t <= 120; t += 4) assert.deepEqual(r.sample(t), baseline.sample(t));
  }
});

test('return speed follows exposure intervals, while the join and deadline use render time', () => {
  for (const dt of [3, 9.7, 28, 33]) {
    const ref = reacquire({ step: 6, dt: 33 });
    const { rec, first, second } = reacquire({ step: 6, dt, pts: [80345, 80378] });
    const legacy = reacquire({ step: 6, dt });
    assert.deepEqual(first, ref.first);
    assert.deepEqual(second, legacy.second);
    close(rec.positionMs, ref.rec.positionMs);
    for (const ms of [33, 42, 75, 97, 119, 120]) {
      assert.deepEqual(rec.sample(ms), ref.rec.sample(ms));
      assert.equal(rec.sampledAt, ms);
    }
    assert.equal(rec.active, false);
    assert.equal(rec.sample(121), rec.target);
    rec.reset();
    assert.equal(rec.sampledAt, null);
  }
  const late = reacquire({ dt: 58, step: 1, pts: [0, 33] });
  const fixed = reacquire({ dt: 58, step: 1, confirmed: false });
  assert.deepEqual(late.second, fixed.second);
  close(late.rec.positionMs, 58 + (120 - 58) * 0.7);
  assert.equal(reacquire({ dt: 70, pts: [0, 33] }).rec.positionMs, 120);
});

test('missing, repeated, reversed and discontinuous media times use the original return plan', () => {
  const legacy = reacquire({ dt: 13, step: 5 }).rec;
  for (const pts of [
    [null, 33],
    [33, undefined],
    [0, NaN],
    [0, Infinity],
    [45, 45],
    [100, 30],
    [1, 3],
    [0, 9999],
  ]) {
    const { rec } = reacquire({ dt: 13, step: 5, pts });
    close(rec.positionMs, legacy.positionMs);
    assert.deepEqual(rec.sample(88), legacy.sample(88));
  }
  assert.ok(reacquire({ dt: 13, step: 5, pts: [0, 33] }).rec.positionMs < legacy.positionMs);
});

test('ZET 52 replays the logged adaptive curve and checks both submits and animation ticks', async () => {
  const file = new URL('../../results/studio/rigged/catchup-yandex-1798622650124.json', import.meta.url);
  const report = JSON.parse(await readFile(file, 'utf8'));
  const s = compareClocks(report);
  assert.deepEqual([s.trials, s.returns, s.all.n, s.matched.n], [84, 74, 56, 13]);
  assert.ok(s.verification.px.max < 0.0001 && s.verification.ms.max < 0.001);
  const e = s.events.find((e) => e.index === 52);
  close(e.displayMs, 9.7);
  close(e.mediaMs, 33);
  close(e.best.ms, 90.2);
  close(e.best.a, 6.211348);
  close(e.best.b, 2.735786);
  close(e.a.within, 108);
  close(e.delta.within, 0);
  close(e.delta.mean, -0.586038);
  assert.ok(e.delta.duration < -12 && e.delta.tailChange < 0);
  for (const metric of ['step', 'jump', 'change', 'rafJump', 'rafChange', 'past'])
    close(e.delta[metric], 0);
  const m = s.all.metrics;
  assert.deepEqual([m.within.lower, m.within.higher, m.mean.lower, m.mean.higher], [3, 0, 29, 1]);
  assert.ok(m.jump.delta.max < 0.01 && m.rafChange.delta.max < 0.46 && m.tailChange.delta.max < 1);
  // An intermediate draw has no camera row. A corrupt shadow pose there
  // must still fail validation against the independently replayed controller.
  const draw = report.optical.draws.find((d) => d[1] === 3009);
  draw[4] += 1;
  assert.throws(() => compareClocks(report), /Adaptive replay mismatch at 52/);
});

test('ZET 11, 19 and 23 reduce terminal braking on the same recorded clock pairs', async () => {
  for (const [file, count, affected, checks] of [
    ['braking-yandex-1798624124069', 64, 36, [[11, 6.21, 4.8, 94.1]]],
    [
      'braking-control-yandex-1798624359009',
      30,
      30,
      [
        [19, 8.02, 5.73, 92.1],
        [23, 7.47, 5.45, 107.7],
      ],
    ],
  ]) {
    const path = new URL('../../results/studio/rigged/' + file + '.json', import.meta.url);
    const report = JSON.parse(await readFile(path, 'utf8'));
    const s = compareSoftBrake(report);
    assert.deepEqual(s.issues, []);
    assert.deepEqual([s.all.n, s.affected.n], [count, affected]);
    assert.ok(s.verification.px.max < 0.0001 && s.verification.ms.max < 0.0001);
    for (const k of ['braking', 'tailChange', 'meanTail']) {
      const m = s.all.metrics[k];
      assert.deepEqual([m.lower, m.higher], [affected, 0]);
    }
    for (const k of ['within', 'settled', 'duration', 'step', 'jump', 'change', 'rafJump', 'rafChange'])
      assert.equal(s.all.metrics[k].higher, 0, k);
    assert.ok(s.all.metrics.past.delta.max < 0.03);
    for (const [index, before, after, within] of checks) {
      const e = s.events.find((p) => p.index === index);
      assert.equal(+e.a.braking.toFixed(2), before);
      assert.equal(+e.b.braking.toFixed(2), after);
      close(e.b.within, within);
      close(e.delta.past, 0);
      close(e.delta.settled, 0);
      assert.equal(e.a.braking, e.legacyTiming.a.braking);
      assert.equal(e.b.braking, e.legacyTiming.b.braking);
    }
    if (!s.controlled) {
      assert.equal(s.legacyTiming.metrics.braking.higher, 13);
      // Alter only a subframe's sampling time. The recorded baseline must catch this.
      report.optical.draws.find((d) => d[1] === 1059)[15] -= 1;
      assert.throws(() => compareSoftBrake(report), /Adaptive replay mismatch at 11/);
    }
  }
});

test('adaptive return changes only the tail, joins at matching speed and does not overshoot', () => {
  const ref = reacquire({ confirmed: false }),
    fast = reacquire(),
    moving = reacquire({ step: 20 });
  assert.deepEqual(fast.first, ref.first);
  assert.deepEqual(fast.second, ref.second);
  assert.ok(fast.rec.positionMs < moving.rec.positionMs && moving.rec.positionMs < ref.rec.positionMs);
  assert.equal(fast.rec.duration, 120);
  const join = 0.32 * fast.rec.duration;
  const a = x(fast.rec.sample(join - 0.01)),
    b = x(fast.rec.sample(join)),
    c = x(fast.rec.sample(join + 0.01));
  assert.ok(Math.abs(b - a - (c - b)) < 1e-5);
  let prev = c;
  for (let t = 39; t < 120; t++) {
    const old = ref.rec.sample(t),
      current = fast.rec.sample(t);
    close(current.t[2], old.t[2]);
    assert.deepEqual(current.R, old.R);
    assert.ok(x(current) >= prev - 1e-7 && x(current) <= 120 + 1e-7 && x(current) >= x(old) - 1e-7);
    prev = x(current);
  }
  close(prev, 120);
  assert.equal(fast.rec.sample(120), fast.rec.target);
});

test('avoid early completion on low confidence, partial poses, backtracking or unstable timing', () => {
  const hit = { hamming: 0, margin: 65, side: 60, pose: { rms: 0.6 } };
  assert.ok(reliableReturn(hit, {}));
  assert.ok(!reliableReturn(hit, { rapid: true }));
  for (const override of [{ hamming: 1 }, { margin: 20 }, { side: 22 }, { pose: { rms: 3 } }])
    assert.ok(!reliableReturn({ ...hit, ...override }, {}));
  for (const options of [
    { confirmed: false },
    { next: false },
    { step: -6 },
    { step: 45 },
    { side: 70 },
    { state: 'partial' },
    { gap: 30 },
    { dt: 80 },
    { dt: 5 },
  ]) {
    const { rec } = reacquire(options);
    assert.equal(rec.positionMs, rec.duration, JSON.stringify(options));
    rec.reset();
    assert.equal(rec.positionMs, 0);
  }
});

test('ZET 92 converges sooner without changing peak camera steps or overshoot', async () => {
  const file = new URL(
    '../../results/studio/rigged/velocity-yandex-1798621122758.json',
    import.meta.url
  );
  const report = JSON.parse(await readFile(file, 'utf8'));
  const result = compareCatchup(report);
  assert.deepEqual(
    [result.frames, result.trials, result.returns, result.events.length],
    [3833, 108, 100, 10]
  );
  assert.ok(result.activeBaseline.max < 0.07);
  assert.ok(
    result.events.every(
      (e) => e.straight && e.after.within < e.before.within && e.after.error120 < e.before.error120
    )
  );
  for (const metric of ['peak', 'step', 'first', 'past'])
    assert.equal(result.metrics[metric].delta.max, 0);
  const main = result.events.find((e) => e.index === 92);
  assert.equal(main.frame, 3482);
  assert.equal(main.before.within, 113);
  assert.equal(main.after.within, 94);
  assert.equal(main.after.late.toFixed(2), '0.68');
  assert.equal(main.after.peak.toFixed(2), '21.45');
  for (const hz of [30, 60, 120]) {
    assert.ok(main.display[hz].peak.delta.max < 0.001);
    assert.ok(main.display[hz].change.delta.max < 0.001);
  }
  assert.ok(
    result.events.every(
      (e) => e.display[60].peak.delta.max < 0.05 && e.display[60].change.delta.max <= 0.5
    )
  );
  report.segments[0].rows.find((r) => r.frame === 3482).otherX += 2;
  assert.throws(() => compareCatchup(report), /validate/);
});

test('a second loss restarts at the last presented pose and never leaks into a new session', () => {
  const { rec, push } = fixture();
  assert.ok(rec.allowProvisional);
  push(33, pose(0), 'predicted');
  assert.ok(!rec.allowProvisional);
  push(66, pose(60));
  assert.ok(!rec.allowProvisional);
  push(99, pose(60), 'predicted');
  const from = x(rec.sample(110));
  close(x(push(132, pose(-10))), from + 0.25 * (-10 - from));
  rec.reset();
  assert.equal(rec.shown, null);
  assert.equal(rec.active, false);
  assert.equal(rec.sample(150), null);
});

test('shortest rotation across the seam and log-depth easing preserve the projected centre', () => {
  const initial = pose(75, Math.PI - 0.1);
  const { rec, push } = fixture(initial);
  push(33, initial, 'predicted');
  const target = pose(75, -Math.PI + 0.1, 0.8);
  const first = push(66, target);
  close(Math.atan2(first.R[3], first.R[0]), Math.PI - 0.05);
  close(first.t[2], 0.4 * 2 ** 0.25);
  close(x(rec.sample(80)), 75);
  assert.equal(rec.sample(186), target);
});

test('ZET replay checks full transitions, phase sensitivity and undisturbed tracking', async () => {
  const file = new URL('../../results/studio/rigged/drift-yandex-1798611391093.json', import.meta.url);
  const report = JSON.parse(await readFile(file, 'utf8'));
  const { summary } = analyzeRecovery(report);
  const stats = summary.originalSchedule;
  assert.equal(summary.rows, 1048);
  assert.equal(summary.draws, 2137);
  assert.deepEqual(
    stats.events.map((e) => e.missed),
    [5, 2, 2, 1, 2, 3]
  );
  assert.ok(Math.abs(stats.maxBefore - 52.33) < 0.01);
  assert.ok(stats.maxFirstAfter < 14 && stats.maxAfter < 33);
  assert.ok(stats.events.every((e) => e.maxAfter < e.maxBefore));
  assert.equal(summary.outside120ms.maxOffset, 0);
  const display = summary.displays.find((s) => s.hz === 60);
  assert.ok(display.maxAfter[2] < 23 && display.lastExact[2] < 120);
  assert.ok(display.delay[2] <= 1000 / 60);
  report.segments[0].rows[2].draws++;
  assert.throws(() => timeline(report), /matched draw/);
});

test('live ZET compares matched draw targets, isolates fade-outs and checks the full transition', async () => {
  const file = new URL(
    '../../results/studio/rigged/recovery-yandex-1798614529941.json',
    import.meta.url
  );
  const report = JSON.parse(await readFile(file, 'utf8'));
  const s = liveRecovery(report);
  assert.equal(s.draws, 2252);
  assert.equal(s.returns.length, 21);
  assert.equal(s.returns.filter((r) => r.kind === 'lost').length, 11);
  assert.equal(s.returns.find((r) => r.frame === 733).kind, 'nearFade');
  assert.equal(s.corrections.length, 6);
  assert.equal(s.uncorrected.max, 0);
  assert.equal(s.smooth.hits, s.smooth.frames);
  close(s.summary.within1Ms.median, 41.2);
  close(s.summary.settledMs.median, 56);
  const e = s.corrections.find((c) => c.frame === 1132);
  assert.ok(e.firstPx < 4 && e.peakPx > 13);
  assert.ok(s.corrections.every((c) => c.peakPx < c.peakDirectPx && c.settledMs >= c.duration));
  report.segments[0].rendered[1][4]++;
  assert.throws(() => liveRecovery(report), /Invalid render/);
});

test('ZET turns measure CSS reveals and separate braking on actual gaps from masked observations', async () => {
  const file = new URL('../../results/studio/rigged/turns-yandex-1798615888205.json', import.meta.url);
  const report = JSON.parse(await readFile(file, 'utf8'));
  const result = liveRecovery(report);
  const { reveals, halfMs, fullMs, byPhase, groups, activeSteps, allSteps, maskedReverse } =
    result.turns;
  assert.equal(result.returns.length, 23);
  assert.equal(result.corrections.length, 14);
  assert.equal(result.summary.settledMs.n, 13);
  assert.equal(result.corrections.find((c) => c.frame === 775).settledMs, null);
  const worst = result.corrections.find((c) => c.frame === 1004);
  close(worst.within1Ms, 119.1);
  const missing = worst.trajectory.filter((p) => p.markerX === null);
  assert.deepEqual(
    missing.map((p) => p.frame),
    [1001, 1002, 1003]
  );
  assert.ok(missing.every((p) => p.anchorX === missing[0].anchorX));
  assert.equal(reveals.length, 7);
  assert.ok(reveals.every((e) => e.monotone && e.fullMs >= 80 && e.fullMs < 90 && e.peak < 0.17));
  assert.equal(reveals.filter((e) => e.previous === 0).length, 6);
  close(reveals.find((e) => e.frame === 1469).previous, 0.0316109);
  close(halfMs.median, 42.6);
  close(fullMs.median, 84.8);
  assert.deepEqual(
    byPhase.map((p) => p.braked),
    [0, 0, 13, 9, 0]
  );
  assert.equal(byPhase[1].predictions.before.n, 19);
  assert.equal(groups.length, 3);
  assert.deepEqual(
    groups.map((g) => g.returnGapPx?.frame),
    [1135, undefined, undefined]
  );
  assert.ok(groups[0].returnGapPx.after > groups[0].returnGapPx.before);
  assert.ok(
    groups.every(
      (g) => g.previousState === 'partial' && g.points.at(-1).actual < g.points.at(-1).original
    )
  );
  assert.equal(activeSteps.after.n, 12);
  assert.ok(activeSteps.after.median < activeSteps.before.median);
  assert.equal(allSteps.before.n, 77);
  close(allSteps.before.max, allSteps.after.max);
  assert.equal(maskedReverse.all.before.n, 256);
  assert.equal(maskedReverse.turns.before.n, 21);
  assert.equal(maskedReverse.turns.better, 14);
  assert.equal(maskedReverse.turns.worse, 1);
  report.segments[2].rows.find((r) => r.brakeGain != null).forecast = null;
  assert.throws(() => liveRecovery(report), /pre-brake/);
  report.opacityChanges = [];
  assert.throws(() => liveRecovery(report), /opacity/);
});

test('ZET coast replay checks lag, overshoot, visible turns and hidden direction changes', async () => {
  const file = new URL('../../results/studio/rigged/turns-yandex-1798615888205.json', import.meta.url);
  const report = JSON.parse(await readFile(file, 'utf8'));
  const s = compareCoast(report);
  assert.ok(s.baseline.filterPx < 0.001 && s.baseline.renderPx < 0.25);
  assert.deepEqual(s.flowFrames, [1001]);
  assert.deepEqual(s.changes, [1002, 1003]);
  assert.equal(s.events.length, 8);
  for (const e of s.events.filter((e) => e.frame !== 1004)) assert.deepEqual(e.before, e.after);
  const e = s.events.find((e) => e.frame === 1004);
  assert.ok(e.before.firstError > 72 && e.after.firstError < 57);
  assert.ok(e.after.firstStep < e.before.firstStep && e.after.peak <= e.before.peak);
  assert.ok(e.after.within1 <= e.before.within1 - 15 && e.after.settled < e.before.settled);
  assert.equal(e.after.pastX, 0);
  assert.equal(s.events.find((e) => e.frame === 775).after.settled, null);
  assert.equal(s.masked.all.n, 305);
  assert.equal(s.masked.all.worse, 0);
  assert.equal(s.masked.turns.after.maxExcess, 0);
  assert.equal(s.masked.fast.n, 9);
  assert.equal(s.masked.fast.better, 9);
  assert.equal(s.masked.fastTurns.n, 0);
  const { visible, hidden } = s.stress[0];
  assert.equal(visible.after[1].travel, 0);
  assert.ok(hidden.after[1].travel > 0 && hidden.after[1].travel < 24);
  assert.ok(hidden.after[1].error > hidden.before[1].error);
  const row = report.segments[1].rows.find((r) => r.frame === 1001);
  delete row.earlyMs;
  assert.throws(() => compareCoast(report), /edge observation/);
  row.flowBridge = true;
  assert.deepEqual(compareCoast(report).changes, s.changes);
});

test('real hand turns separate visible overshoot, new appearances and inactive optical prediction', async () => {
  const reports = await Promise.all(
    ['hidden-turns-yandex-1798617518930', 'edge-turns-yandex-1798617673174'].map(async (name) => {
      const file = new URL('../../results/studio/rigged/' + name + '.json', import.meta.url);
      return JSON.parse(await readFile(file, 'utf8'));
    })
  );
  const { runs, summary } = summarizeRuns(reports);
  assert.equal(summary.returns, 27);
  assert.equal(summary.visible, 6);
  assert.equal(summary.corrections, 3);
  assert.equal(summary.reveals, 21);
  assert.deepEqual(summary.turns, [1153, 1244, 1441, 1951, 2585]);
  assert.deepEqual(summary.visibleTurns, [1153, 2585]);
  const a = runs[0].events.find((e) => e.frame === 1153),
    b = runs[1].events.find((e) => e.frame === 2585);
  assert.ok(a.pastX > 10 && a.brake.before > a.brake.after);
  assert.ok(b.pastX < -3.7);
  close(a.markerWithin1Ms, 66.9);
  close(b.markerWithin1Ms, 33);
  close(a.within1Ms, 49.7);
  close(b.within1Ms, 32.1);
  assert.ok(
    runs.every((r) => r.paired.deltaMax === 0 && r.paired.baselineMax < 0.002 && r.bridges === 0)
  );
  assert.ok(
    runs
      .flatMap((r) => r.events)
      .filter((e) => e.reappeared)
      .every((e) => e.previousAlpha === 0 && e.firstStepPx == null)
  );
  reports[0].segments[2].rows.find((r) => r.state === 'partial').partialPose = null;
  assert.throws(() => summarizeRuns(reports), /partial telemetry/);
});
