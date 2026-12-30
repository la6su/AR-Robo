import test from 'node:test';
import assert from 'node:assert/strict';
import { createCapture, createLightHint } from '../../src/studio/capture.js';
import { createVideoSync, createSmoothSync, createDisplayPose } from '../../src/studio/video-sync.js';

test('lighting suggestion requires sustained low throughput and spare processing time', () => {
  const hint = createLightHint();
  for (const t of [0, 4000]) {
    assert.equal(hint(t, 15, 15, 10), false);
    assert.equal(hint(t, 30, 16, 43), false);
    assert.equal(hint(t, 30, 30, 15), false);
  }
  assert.equal(hint(4500, 30, 16, 20), false);
  assert.equal(hint(6000, 30, 29, 19), false);
  assert.equal(hint(7000, 30, 16, 20), false);
  assert.equal(hint(10000, 30, 16, 20), true);
  assert.equal(hint(14000, 30, 16, 20), false);
});

test('Smooth sync limits reversal, idle and stale updates without feeding prediction back', () => {
  const sync = createSmoothSync();
  const K = { fx: 100, fy: 110 };
  let time = 0;
  const move = (x, state = 'tracking', delay = 5) => {
    time += 33;
    sync.tick(time);
    const pose = { t: [x, 0, 100] };
    const out = sync.apply({ state, pose }, { pose, side: 100 }, K, time, 33, time + delay);
    assert.deepEqual(pose.t, [x, 0, 100]);
    assert.deepEqual(out.pose.t.slice(1), [0, 100]);
    assert.ok(out.leadMs <= 33);
    return out;
  };
  for (let i = 0; i < 8; i++) assert.equal(move(0).leadMs, 0);
  for (let i = 1; i <= 5; i++) move(i * 4);
  const led = move(24);
  assert.ok(led.subframe[0] > 0 && led.subframe[0] <= 1.32);
  assert.ok(led.pose.t[0] > 24 && led.pose.t[0] <= 28.35);
  assert.ok(Math.abs(move(24).pose.t[0] - 24) <= 0.351);
  assert.equal(move(-32).leadMs, 0);
  assert.equal(move(-35, 'partial').leadMs, 0);
  assert.equal(move(-38).leadMs, 0);
  assert.equal(move(-41, 'tracking', 70).leadMs, 0);
});

test('Display stabilization attenuates depth and tilt without shifting the projected center', () => {
  const display = createDisplayPose();
  const make = (angle, z) => ({
    pose: {
      t: [0.2 * z, -0.1 * z, z],
      R: [Math.cos(angle), 0, Math.sin(angle), 0, 1, 0, -Math.sin(angle), 0, Math.cos(angle)],
    },
  });
  const locked = { state: 'tracking' };
  display(make(0, 1), locked, 0);
  const next = make(0.03, 1.01);
  const { pose } = display(next, locked, 33);
  assert.ok(pose.t[2] > 1 && pose.t[2] < 1.01);
  assert.ok(pose.R[2] > 0 && pose.R[2] < Math.sin(0.03));
  assert.ok(Math.abs(pose.t[0] / pose.t[2] - 0.2) < 1e-8);
  assert.ok(Math.abs(pose.t[1] / pose.t[2] + 0.1) < 1e-8);
  assert.equal(display(next, { ...locked, rapid: true }, 66), next);
  assert.equal(display(null, { state: 'lost' }, 99), null);
  const fresh = display(make(0, 2), locked, 132);
  assert.equal(fresh.pose.t[2], 2);
});

async function setup(t) {
  const frames = [],
    sent = [],
    errors = [];
  let tick;
  const video = {
    readyState: 4,
    currentTime: 0,
    play: async () => {},
    requestVideoFrameCallback(cb) {
      tick = cb;
      return 42;
    },
    cancelVideoFrameCallback(id) {
      assert.equal(id, 42);
      tick = null;
    },
  };
  class FakeFrame {
    constructor(_, { timestamp }) {
      this.timestamp = timestamp;
      frames.push(this);
    }
    close() {
      assert.ok(!this.closed);
      this.closed = true;
    }
  }
  for (const [name, value] of Object.entries({
    VideoFrame: FakeFrame,
    cancelAnimationFrame: () => {},
  })) {
    const old = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true });
    t.after(() => {
      if (old) Object.defineProperty(globalThis, name, old);
      else delete globalThis[name];
    });
  }
  const cap = createCapture(
    { getVideoTracks: () => [{}] },
    video,
    (image, start, time, path, count, expected) =>
      sent.push({ image, start, time, path, count, expected }),
    (error) => errors.push(error),
    'video'
  );
  await cap.start();
  return {
    cap,
    frames,
    sent,
    errors,
    next: (n, time = n * 33) =>
      tick(time + 4, {
        mediaTime: 0,
        presentationTime: time,
        presentedFrames: n,
        expectedDisplayTime: time + 12,
      }),
  };
}
test('Safari live mediaTime=0 uses presentedFrames, does not drop new frames or repeat one', async (t) => {
  const { cap, frames, sent, errors, next } = await setup(t);
  await next(1);
  cap.ready();
  await next(1, 40);
  await next(2);
  cap.ready();
  await next(3);
  cap.ready();
  assert.deepEqual(
    sent.map((r) => [r.count, r.time, r.image.timestamp]),
    [
      [1, 33, 33000],
      [2, 66, 66000],
      [3, 99, 99000],
    ]
  );
  assert.equal(frames.length, 3);
  assert.deepEqual(errors, []);
  cap.stop();
});
test('A busy worker keeps only the newest waiting VideoFrame and releases it on stop', async (t) => {
  const { cap, frames, sent, errors, next } = await setup(t);
  await next(1);
  await next(2);
  await next(3);
  assert.equal(sent.length, 1);
  assert.equal(frames[1].closed, true);
  cap.ready();
  assert.deepEqual(
    sent.map((r) => r.count),
    [1, 3]
  );
  assert.equal(sent[1].time, 99);
  assert.equal(sent[1].expected, 111);
  await next(4);
  cap.stop();
  cap.ready();
  assert.equal(frames[3].closed, true);
  assert.equal(sent.length, 2);
  assert.deepEqual(errors, []);
});

test('native overlay only leads consistent motion within one frame, without changing the filter', () => {
  const sync = createVideoSync();
  const K = { fx: 100, fy: 100 };
  let time = 0;
  function move(x, extra = {}, age = 6) {
    time += 33;
    sync.tick(time);
    const pose = { t: [x, 0, 100] };
    const out = sync.apply(
      { state: 'tracking', pose, ...extra },
      { side: 100 },
      K,
      time,
      33,
      time + age
    );
    assert.deepEqual(pose.t, [x, 0, 100]);
    return out;
  }
  assert.equal(move(0).leadMs, 0);
  assert.equal(move(10).leadMs, 0);
  const led = move(20);
  assert.ok(led.leadMs > 0 && led.leadMs <= 33);
  assert.ok(led.pose.t[0] > 20 && led.pose.t[0] <= 29.5);
  assert.equal(move(10).leadMs, 0);
  assert.equal(move(10).leadMs, 0);
  assert.equal(move(18, { rapid: true }).leadMs, 0);
  assert.equal(move(26).leadMs, 0);
  assert.equal(move(34, { state: 'predicted' }).leadMs, 0);
  assert.equal(move(42).leadMs, 0);
  assert.equal(move(50, { state: 'partial' }).leadMs, 0);
  assert.equal(move(58).leadMs, 0);
  move(66);
  assert.equal(move(74, {}, 80).leadMs, 0);
});

test('track capture waits for one read and replaces the waiting frame on overload', async (t) => {
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'MediaStreamTrackProcessor');
  const cancel = Object.getOwnPropertyDescriptor(globalThis, 'cancelAnimationFrame');
  const reads = [],
    sent = [],
    closed = [];
  let cancelled = 0;
  globalThis.cancelAnimationFrame = () => {};
  globalThis.MediaStreamTrackProcessor = class {
    constructor({ maxBufferSize }) {
      assert.equal(maxBufferSize, 1);
      this.readable = {
        getReader: () => ({
          read: () => new Promise((resolve) => reads.push(resolve)),
          cancel: async () => {
            cancelled++;
          },
        }),
      };
    }
  };
  t.after(() => {
    for (const [key, value] of [
      ['MediaStreamTrackProcessor', saved],
      ['cancelAnimationFrame', cancel],
    ]) {
      if (value) Object.defineProperty(globalThis, key, value);
      else delete globalThis[key];
    }
  });
  const cap = createCapture(
    { getVideoTracks: () => [{}] },
    {},
    (f, _, time) => sent.push(time),
    assert.fail
  );
  async function deliver(id) {
    assert.equal(reads.length, 1);
    reads.shift()({
      value: {
        timestamp: id * 33000,
        close() {
          closed.push(id);
        },
      },
    });
    await Promise.resolve();
  }
  cap.start();
  await deliver(1);
  await deliver(2);
  await deliver(3);
  assert.deepEqual(sent, [33]);
  cap.ready();
  cap.ready();
  assert.deepEqual(sent, [33, 99]);
  await deliver(4);
  await deliver(5);
  cap.stop();
  await deliver(6);
  assert.deepEqual(closed, [2, 5, 6]);
  assert.equal(cancelled, 1);
  assert.equal(reads.length, 0);
});
