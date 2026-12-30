import fs from 'node:fs';
import { strict as assert } from 'node:assert';
// Only for the two non-interleaved Lumo fixtures from the same 720² canvas.
function unpack(path) {
  const buf = fs.readFileSync(path),
    j = buf.readUInt32LE(12),
    doc = JSON.parse(buf.subarray(20, 20 + j));
  const block = (i) => {
    const a = doc.bufferViews[i],
      o = 28 + j + (a.byteOffset || 0);
    return buf.subarray(o, o + a.byteLength);
  };
  const attr = (k) => {
    const a = doc.accessors[doc.meshes[0].primitives[0].attributes[k]],
      b = block(a.bufferView);
    return new { 5123: Uint16Array, 5126: Float32Array }[a.componentType](
      b.buffer,
      b.byteOffset,
      b.byteLength / (a.componentType === 5123 ? 2 : 4)
    );
  };
  const image = block(doc.images[0].bufferView);
  return {
    doc,
    p: attr('POSITION'),
    u: attr('TEXCOORD_0'),
    idx: attr('JOINTS_0'),
    w: attr('WEIGHTS_0'),
    image,
  };
}
const a = unpack('results/studio/generation/sprite.glb'),
  b = unpack('results/studio/rigged/ray.glb');
assert.equal(a.p.length, b.p.length);
assert.deepEqual(a.u, b.u);
assert.ok(a.image.equals(b.image));
assert.equal(b.doc.skins[0].joints.length, 7);
assert.equal(b.doc.animations.length, 5);
for (const c of b.doc.animations) {
  const moving = new Set(c.channels.map((ch) => ch.target.node));
  for (const joint of b.doc.skins[0].joints.slice(1)) assert.ok(moving.has(joint));
}
let face = 0,
  invalid = 0,
  delta = 0,
  deltaCount = 0,
  maxDelta = 0,
  maxWeightError = 0;
const used = new Array(7).fill(0);
for (let i = 0; i < b.p.length / 3; i++) {
  const x = b.u[i * 2] * 720,
    y = (1 - b.u[2 * i + 1]) * 720;
  const inside = x >= 240 && y >= 301 && x <= 477 && y <= 370;
  if (inside) face++;
  if (a.p[i * 3] !== b.p[i * 3] || a.p[3 * i + 1] !== b.p[3 * i + 1]) delta++;
  const d = Math.abs(a.p[3 * i + 2] - b.p[3 * i + 2]);
  if (d > 1e-6) deltaCount++;
  maxDelta = Math.max(maxDelta, d);
  let w = 0;
  for (let j = 0; j < 4; j++) {
    const k = b.idx[4 * i + j],
      v = b.w[4 * i + j];
    assert.ok(k < 7 && v >= 0);
    if (inside && v > 0 && k !== 0) invalid++;
    if (v > 0.5) used[k]++;
    w += v;
  }
  maxWeightError = Math.max(maxWeightError, Math.abs(w - 1));
}
assert.equal(delta, 0);
assert.equal(invalid, 0);
assert.ok(face > 0 && deltaCount > 0 && used.every((n) => n > 0) && maxWeightError < 1e-6);
console.log({
  vertices: b.p.length / 3,
  sameTexture: true,
  sameUV: true,
  changedXY: delta,
  changedZ: deltaCount,
  maxDelta,
  face,
  faceInfluencedByFins: invalid,
  dominantWeights: used,
  maxWeightError,
});
