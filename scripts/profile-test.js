import test from 'node:test';
import assert from 'node:assert/strict';
import { frame } from '../lab/fixtures.js';
import { cameraIntrinsics, createTracker, intrinsics, writeGray } from '../lab/tracker.js';

test('Camera profiles scale with the frame, never across crops or rotations', () => {
  const profile = { width: 1280, height: 720, fx: 976, fy: 952, cx: 636, cy: 368 };
  assert.deepEqual(cameraIntrinsics(640, 360, profile), {
    fx: 488,
    fy: 476,
    cx: 318,
    cy: 184,
    source: 'profile',
  });
  assert.equal(cameraIntrinsics(360, 640, profile).source, 'estimated');
  assert.equal(cameraIntrinsics(640, 480, profile).source, 'estimated');
  for (const bad of [{ fx: 0 }, { fy: NaN }, { cx: Infinity }, { cy: -1 }, { width: null }])
    assert.deepEqual(cameraIntrinsics(640, 360, { ...profile, ...bad }), {
      ...intrinsics(640, 360),
      source: 'estimated',
    });
});

test('Packed and unaligned color conversion match bridge.c, including the last pixel', () => {
  const n = 4099;
  for (const offset of [0, 1]) {
    const rgba = new Uint8ClampedArray(4 * n + offset).subarray(offset);
    for (let i = 0; i < rgba.length; i++) rgba[i] = (Math.imul(i, 1664525) >>> (i % 23)) & 255;
    const out = new Uint8Array(n + 2).fill(17);
    writeGray(rgba, out, 1);
    assert.equal(out[0], 17);
    assert.equal(out[n + 1], 17);
    for (let i = 0; i < n; i++) {
      const j = 4 * i;
      assert.equal(out[1 + i], (77 * rgba[j] + 150 * rgba[j + 1] + 29 * rgba[j + 2] + 128) >> 8);
    }
  }
});

function colorFrame({ width, height, gray }) {
  const context = {
    getImageData(x, y, w, h) {
      const data = new Uint8ClampedArray(w * h * 4);
      for (let j = 0, i = 0; j < h; j++)
        for (let k = 0; k < w; k++, i += 4) data.fill(gray[(y + j) * width + x + k], i, i + 3);
      return { data };
    },
  };
  return { width, height, context };
}

test('One clock tick per measured stage, including the second scan on a jump or loss', async (t) => {
  const tracker = await createTracker();
  const K = intrinsics(640, 480, 550);
  let tick = 0;
  t.mock.method(performance, 'now', () => ++tick);
  for (const color of [true, false]) {
    tracker.reset();
    const timings = {};
    for (const [index, scans, poses] of [
      [30, 1, 1],
      [90, 2, 1],
      [120, 2, 0],
      [121, 1, 0],
    ]) {
      const input = frame(index, 48);
      const { retries, hit } = tracker.track(color ? colorFrame(input) : input, 'adaptive', K, timings);
      assert.equal(retries, scans - 1);
      assert.equal(!!hit, poses > 0);
      assert.deepEqual(timings, {
        readbackMs: color ? scans : 0,
        grayMs: color ? scans : 0,
        copyMs: color ? 0 : scans,
        detectMs: scans,
        poseMs: poses,
      });
    }
  }
});
