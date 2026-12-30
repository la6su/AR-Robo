import { strict as assert } from 'node:assert';
import test from 'node:test';
import { bits } from '../lab/fixtures.js';
import { createPartial, partialLimitMs } from '../lab/partial.js';
import { createTracker, intrinsics } from '../lab/tracker.js';
import { createContinuity } from '../lab/continuity.js';
import { createSession } from '../lab/metrics.js';
import { createMarkerFlow } from '../lab/flow.js';

const w = 320,
  h = 240,
  K = intrinsics(w, h, 480),
  id1 = ['11111111', '10010011', '11010001', '10000111', '11001111', '10100101', '11101101', '11111111'];
const hit = { id: 0, hamming: 0, side: 96, pose: { t: [0, 0, 0.4], R: [1, 0, 0, 0, 1, 0, 0, 0, 1] } };
function image(code = bits, half = false, offset = 0) {
  const gray = new Uint8Array(w * h).fill(230);
  for (let y = 0; y < 8; y++)
    for (let x = 0; x < 8; x++) {
      if (code[y][x] !== '1') continue;
      for (let j = 0; j < 12; j++) {
        const start = w * (72 + y * 12 + j) + 112 + x * 12 + offset;
        gray.fill(25, start, start + 12);
      }
    }
  if (half) for (let y = 0; y < h; y++) gray.fill(154, y * w + 160 + offset, (y + 1) * w);
  return gray;
}

const plane = (src) => ({ src, pitch: w, sw: w, sh: h, base: 0, width: w, height: h });
const verified = { ...hit, margin: 65 };

test('Short optical flow recovers jumps and mixed exposures, never chains its own positions', () => {
  const flow = createMarkerFlow(0.08);
  for (const dx of [-55, -29, 34, 55])
    for (const amount of [1, 0.74, 0.6]) {
      const bytes = image();
      const frame = plane(bytes);
      flow.observe(frame, verified, K, 0);
      // The camera overwrites the same plane on the next exposure.
      const target = image(bits, false, dx);
      for (let i = 0; i < bytes.length; i++)
        bytes[i] = Math.round(amount * target[i] + (1 - amount) * bytes[i]);
      const result = flow.follow(frame, K, 33);
      assert.ok(result && result.support >= 3, 'jump ' + dx + ' at fraction ' + amount);
      assert.ok(Math.abs(result.dx - dx) < 2 && Math.abs(result.dy) < 2);
      assert.equal(result.pose.t[2], hit.pose.t[2]);
      assert.deepEqual(result.pose.R, hit.pose.R);
      assert.ok(Math.abs((result.pose.t[0] * K.fx) / result.pose.t[2] - dx) < 2);
      assert.equal(flow.follow(frame, K, 66), null);
    }
});

test('Flow rejects a stationary tag, wrong payload, stale or uncertain ID and fully covered marker', () => {
  const flow = createMarkerFlow(0.08);
  const ref = plane(image()),
    jump = plane(image(bits, false, 55));
  for (const other of [ref, plane(image(id1, false, 55)), plane(new Uint8Array(w * h).fill(150))]) {
    flow.observe(ref, verified, K, 0);
    assert.equal(flow.follow(other, K, 33), null);
  }
  for (const change of [{ hamming: 1 }, { id: 1 }, { margin: 10 }, { side: 38 }]) {
    flow.observe(ref, { ...verified, ...change }, K, 0);
    assert.equal(flow.follow(jump, K, 33), null);
  }
  for (const time of [0, -5, 115]) {
    flow.observe(ref, verified, K, 0);
    assert.equal(flow.follow(jump, K, time), null);
  }
  flow.observe(ref, verified, K, 0);
  assert.equal(flow.follow({ ...jump, width: w / 2 }, K, 33), null);
});

test('Flow cannot initialize continuity or cause additional coasting after a jump', () => {
  const c = createContinuity();
  const moved = { flow: true, pose: { ...hit.pose, t: [0.032, 0, 0.4] } };
  assert.equal(c.update(null, 0, K, moved).state, 'searching');
  c.update(verified, 33, K);
  const step = c.update(null, 66, K, moved);
  assert.equal(step.state, 'partial');
  assert.deepEqual(c.update(null, 99, K).pose.t, step.pose.t);
  assert.equal(c.update(null, 500, K).state, 'lost');
});

test('Continuation cannot initialize from half a tag, a corrected ID, or a stale pose', () => {
  const p = createPartial(0.08),
    gray = image(bits, true);
  assert.equal(p.follow(gray, w, h, 33, K), null);
  for (const change of [{ hamming: 1 }, { id: 1 }, { side: 47 }]) {
    p.observe({ ...hit, ...change }, 0);
    assert.equal(p.follow(gray, w, h, 33, K), null);
  }
  p.observe(hit, 0);
  assert.equal(p.follow(gray, w, h, 129, K), null);
  p.observe(hit, 0);
  for (let now = 100; now <= partialLimitMs; now += 100) assert.ok(p.follow(gray, w, h, now, K));
  assert.equal(p.follow(gray, w, h, partialLimitMs + 1, K), null);
  p.observe(hit, 0);
  assert.equal(p.follow(new Uint8Array(w * h).fill(155), w, h, 33, K), null);
  assert.equal(p.follow(gray, w, h, 66, K), null);
});

test('A mismatched visible cell on a cropped tag cancels support', () => {
  const p = createPartial(0.08);
  p.observe(hit, 0);
  const wrong = bits.slice();
  wrong[4] = '10001111';
  assert.equal(p.follow(image(wrong, true), w, h, 33, K), null);
});
test('Wrong payloads with matching outer borders, 256 full and 256 masked', () => {
  const p = createPartial(0.08);
  let seed = 127823,
    accepted = 0;
  for (let k = 0; k < 512; k++) {
    const code = bits.map((row, y) =>
      [...row]
        .map((v, x) => {
          seed = (Math.imul(seed, 1664525) + 1013904223) | 0;
          return x === 0 || y === 0 || x === 7 || y === 7 || seed < 0 ? '1' : '0';
        })
        .join('')
    );
    p.observe(hit, 0);
    if (p.follow(image(code, k >= 256, (k % 9) - 4), w, h, 33, K)) accepted++;
  }
  assert.equal(accepted, 0);
});
test('Wrong payloads with matching outer borders, 2048 full and 2048 masked', () => {
  const p = createPartial(0.08);
  let seed = 5623987,
    accepted = 0;
  for (let k = 0; k < 4096; k++) {
    const code = bits.map((row, y) =>
      [...row]
        .map((v, x) => {
          seed = (Math.imul(seed, 1664525) + 1013904223) | 0;
          return x === 0 || y === 0 || x === 7 || y === 7 || seed < 0 ? '1' : '0';
        })
        .join('')
    );
    p.observe(hit, 0);
    if (p.follow(image(code, k >= 2048, (k % 9) - 4), w, h, 33, K)) accepted++;
  }
  assert.equal(accepted, 0);
});
test('ID 1 after ID 0 cancels continuation, also in a following masked frame', async () => {
  const tr = await createTracker();
  const track = (gray, start) =>
    tr.track({ width: w, height: h, gray, start, partial: true }, 'adaptive', K);
  assert.ok(track(image(), 0).hit);
  const other = track(image(id1), 33);
  assert.ok(!other.hit && !other.partial);
  assert.ok(!track(image(bits, true), 66).partial);
  const id = await createTracker({ id: 1 });
  assert.equal(id.track({ gray: image(id1), width: w, height: h }, 'full', K).hit.id, 1);
});
test('Edge observations extend hold only. They never enter raw hit counts, and reset cancels lock', async () => {
  const tr = await createTracker(),
    state = createContinuity(),
    session = createSession();
  const frame = (gray, start, partial = true) =>
    tr.track({ width: w, height: h, gray, start, partial }, 'adaptive', K);
  for (let f = 0; f <= 16; f++) {
    const start = f * 33,
      masked = f > 0 && f < 16;
    const { hit, partial } = frame(image(bits, masked, f * 2), start);
    assert.equal(!!hit, !masked);
    assert.equal(!!partial, masked);
    const out = state.update(hit, start, K, partial);
    assert.equal(out.state, masked ? 'partial' : 'tracking');
    session.record({ start, frameId: f + 1, state: out.state, detected: !!hit });
  }
  const s = session.read();
  assert.equal(s.detected, 2);
  assert.equal(s.partialFrames, 15);
  assert.equal(s.longestRawMs, 0);
  assert.equal(s.longestHoldMs, 528);
  assert.equal(s.losses, 0);
  assert.equal(s.recovered, 1);
  tr.reset();
  assert.ok(!frame(image(bits, true, 32), 561).partial);
  assert.ok(frame(image(), 594).hit);
  assert.ok(!frame(image(bits, true), 627, false).partial);
  assert.ok(!frame(image(bits, true), 660).partial);
});
