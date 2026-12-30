import test from 'node:test';
import assert from 'node:assert/strict';
import { frame } from '../lab/fixtures.js';
import { intrinsics, createTracker, project } from '../lab/tracker.js';

const tracker = await createTracker(),
  K = intrinsics(640, 480, 550);
const run = (i, size) => tracker.track(frame(i, size), 'adaptive', K);
test('Pose, corner order, scale and principal point after cropping', () => {
  tracker.reset();
  for (let i = 0; i < 120; i += 3) {
    const data = frame(i);
    const { hit, rect } = tracker.track(data, 'adaptive', K);
    assert.equal(hit?.id, 0);
    if (i) assert.ok(rect.w < data.width);
    assert.ok(
      Math.abs(hit.pose.t[2] - (0.08 * 550) / (96 * (1 + 0.09 * Math.sin((i * Math.PI) / 20)))) < 0.005
    );
    for (const [k, [x, y]] of project(hit.pose, K, 0.08).entries()) {
      const [u, v] = data.corners[3 - k];
      assert.ok(Math.hypot(u - x, v - y) < 1);
    }
  }
});
test('Recovery in the same frame and no phantom on loss', () => {
  tracker.reset();
  assert.ok(run(30, 48).hit);
  const jump = run(90, 48);
  assert.equal(jump.retries, 1);
  assert.equal(jump.hit.id, 0);
  assert.equal(run(120).hit, null);
  assert.equal(run(0).rect.w, 640);
});
test('Small moving tag and 20 negatives', () => {
  tracker.reset();
  for (let i = 0; i < 140; i++) assert.equal(!!run(i, 32).hit, i < 120);
});
test('RGBA readback matches gray input, non-target ID is rejected', async () => {
  const { gray, width, height } = frame(4);
  const rgba = new Uint8ClampedArray(width * height * 4);
  gray.forEach((value, i) => {
    rgba.fill(value, i * 4, i * 4 + 3);
    rgba[4 * i + 3] = 255;
  });
  tracker.reset();
  const ctx = { getImageData: () => ({ data: rgba }) };
  const fromColor = tracker.track({ context: ctx, width, height }, 'fast', K);
  const fromGray = tracker.track({ gray, width, height }, 'fast', K);
  assert.deepEqual(fromColor.hit.corners, fromGray.hit.corners);
  const other = await createTracker({ id: 1 });
  assert.equal(other.track({ gray, width, height }).hit, null);
});

test('A tag readable only at native resolution stays locked and returns immediately after a gap', async () => {
  const { bits } = await import('../lab/fixtures.js');
  const t = await createTracker(),
    prev = await createTracker({ adaptiveResolution: false });
  const width = 420,
    height = 330,
    gray = new Uint8Array(width * height).fill(236);
  // Thin halftone texture in the top border aliases away at decimation 2.
  for (let y = 0; y < 192; y++)
    for (let x = 0; x < 192; x++) {
      if (bits[Math.floor(y / 24)][Math.floor(x / 24)] !== '1') continue;
      gray[(y + 72) * width + 212 + x] = y < 24 && !(x % 2) && !(y % 2) ? 132 : 16;
    }
  const source = { width, height, gray };
  const cold = t.track(source);
  assert.equal(cold.q, 1);
  assert.equal(cold.hit?.id, 0);
  assert.equal(cold.retries, 1);
  let before = 0;
  for (let i = 0; i < 36; i++) {
    if (prev.track(source).hit) before++;
    assert.equal(t.track(source).hit?.id, 0);
  }
  assert.equal(before, 9);
  const blank = { ...source, gray: new Uint8Array(width * height).fill(236) };
  for (let i = 0; i < 11; i++) assert.equal(t.track(blank).hit, null);
  assert.equal(t.track(source).hit?.id, 0);
  t.reset();
  let reads = 0;
  const color = {
    width,
    height,
    context: {
      getImageData() {
        reads++;
        const data = new Uint8ClampedArray(width * height * 4);
        gray.forEach((v, i) => data.fill(v, 4 * i, 4 * i + 3));
        return { data };
      },
    },
  };
  assert.equal(t.track(color).hit?.id, 0);
  assert.equal(reads, 1);
});
