import test from 'node:test';
import assert from 'node:assert/strict';
import { createFrameReader } from '../../lab/frame-luma.js';
function frame(format = 'NV12') {
  return {
    format,
    displayWidth: 8,
    displayHeight: 4,
    visibleRect: { x: 2, y: 2, width: 8, height: 4 },
    colorSpace: { fullRange: true },
    allocationSize: () => 128,
    async copyTo(out) {
      out.fill(255);
      for (let y = 0; y < 4; y++) for (let x = 0; x < 8; x++) out[4 + y * 12 + x] = y * 10 + x * 2;
      return [
        { offset: 4, stride: 12 },
        { offset: 60, stride: 12 },
      ];
    },
  };
}
test('native Y ignores padding and chroma, samples the ROI at pixel centers and supports a retry', async () => {
  for (const fmt of ['NV12', 'I420', 'I422', 'I444']) {
    const read = createFrameReader();
    const l = await read(frame(fmt), 4, 2, {});
    assert.equal(l.method, 'Y');
    const out = new Uint8Array(8);
    l.write({ x: 1, y: 1, w: 2, h: 1 }, out, 3);
    assert.deepEqual([...out], [0, 0, 0, 30, 34, 0, 0, 0]);
    l.write({ x: 0, y: 0, w: 4, h: 2 }, out, 0);
    assert.deepEqual([...out], [6, 10, 14, 18, 26, 30, 34, 38]);
    assert.equal((await read(frame(fmt), 4, 2, {})).bytes, l.bytes);
  }
});
test('full and limited Y, packed BGR/RGB and unscaled last row / column', async () => {
  for (const [fmt, byte, want] of [
    ['NV12', 16, 0],
    ['I420', 235, 255],
    ['BGRA', 0, 29],
    ['RGBX', 0, 77],
  ]) {
    const src = frame(fmt);
    src.colorSpace.fullRange = false;
    src.copyTo = async (out) => {
      out.fill(byte);
      if (!byte) for (let i = 0; i < 128; i += 4) out[i] = 255;
      return [{ offset: 0, stride: byte ? 8 : 32 }];
    };
    const l = await createFrameReader()(src, 8, 4, {});
    const out = new Uint8Array(32);
    l.write({ x: 0, y: 0, w: 8, h: 4 }, out, 0);
    assert.ok(out.every((v) => v === want));
  }
});
test('unsupported orientation, inaccessible formats and failed copy use canvas without retry storms', async () => {
  const read = createFrameReader();
  for (const props of [
    { flip: true },
    { rotation: 90 },
    { displayWidth: 10 },
    { format: null },
    { format: 'I420P10' },
  ])
    assert.equal(await read({ ...frame(), ...props }, 4, 2, {}), null);
  let count = 0;
  const src = frame();
  src.copyTo = async () => {
    count++;
    throw Error('rejected');
  };
  assert.equal(await read(src, 4, 2, {}), null);
  assert.equal(await read(src, 4, 2, {}), null);
  assert.equal(count, 1);
});

test('packed 420v with a pipe header uses the incoming plane without copying or reading chroma', async () => {
  const read = createFrameReader();
  const bytes = new Uint8Array(new ArrayBuffer(32 + 48), 32);
  bytes.fill(16);
  bytes.fill(235, 16, 32);
  bytes.fill(128, 32);
  const buffer = {
    displayWidth: 8,
    displayHeight: 4,
    visibleRect: { width: 8, height: 4 },
    format: 'NV12',
    colorSpace: { fullRange: false },
    bytes,
  };
  const image = await read(buffer, 4, 2, {});
  assert.equal(image.bytes, bytes);
  assert.deepEqual(image.planes, [
    { offset: 0, stride: 8 },
    { offset: 32, stride: 8 },
  ]);
  const out = new Uint8Array(8);
  image.write({ x: 0, y: 0, w: 4, h: 2 }, out, 0);
  assert.deepEqual([...out], [0, 0, 0, 0, 255, 255, 255, 255]);
  assert.equal(await read({ ...buffer, bytes: bytes.slice(1) }, 4, 2, {}), null);
  assert.equal((await read(frame(), 4, 2, {})).method, 'Y');
});
