import * as T from 'three';
import { bake, easyClips } from './models.js';
import { rigSpec } from './rig-spec.js';

const { smoothstep, clamp } = T.MathUtils;
const length = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);

// Keep vision estimates in image space until the mesh is built. Project a
// slightly misplaced landmark onto the visible interior. Never invent a limb
// for a hallucination well off the paper or for a collapsed bone chain.
function fitToInk(mask, raw) {
  const { outside, width, height, x0, x1, y0, y1 } = mask;
  const span = Math.max(x1 - x0, y1 - y0);
  function snap(point) {
    const x = (point[0] * width) / 1000,
      y = (point[1] * height) / 1000;
    let dist = span * 0.08,
      nearest;
    const r = Math.ceil(dist);
    for (let j = Math.max(1, Math.floor(y) - r); j <= Math.min(height - 2, Math.ceil(y) + r); j++)
      for (let i = Math.max(1, Math.floor(x) - r); i <= Math.min(width - 2, Math.ceil(x) + r); i++) {
        const k = j * width + i;
        if (outside[k] || outside[k + 1] || outside[k - 1] || outside[k - width] || outside[k + width])
          continue;
        const d = Math.hypot(i - x, j - y);
        if (d < dist) {
          dist = d;
          nearest = [(1000 * i) / width, (1000 * j) / height];
        }
      }
    if (!nearest)
      throw Error('Суставы не совпали с рисунком. Уточните, что нарисовано, и повторите разметку.');
    return nearest;
  }
  const spec = rigSpec(raw);
  spec.center = snap(spec.center);
  for (const p of spec.parts) {
    p.joint = snap(p.joint);
    p.tip = snap(p.tip);
    p.bend = snap(p.bend);
    if (length(p.joint, p.bend) < 5 || length(p.bend, p.tip) < 5 || length(p.joint, p.tip) < 10)
      throw Error('Две точки сустава совпали. Попробуйте разметить рисунок ещё раз.');
  }
  return spec;
}

// Soft masks along each bent limb. A short overlap at its base binds the
// appendage to the body. Z and skinning use the same partition on both sheets.
// The XY outline, triangle connectivity and UVs are deliberately immutable.
export function fitRig(mask, surface, raw) {
  const spec = fitToInk(mask, raw);
  const { pos, uv } = surface;
  const stride = 3.55 / Math.max(mask.x1 - mask.x0 + 1, mask.y1 - mask.y0 + 1);
  const toWorld = ([x, y]) =>
    new T.Vector3(
      pos[0] + (x / 1000 - uv[0]) * mask.width * stride,
      pos[1] + (1 - y / 1000 - uv[1]) * mask.height * stride,
      0
    );
  const root = new T.Bone(),
    bones = [root];
  root.name = 'ArtCore';
  root.position.copy(toWorld(spec.center));
  const parts = spec.parts.map((p, i) => {
    const a = toWorld(p.joint),
      b = toWorld(p.bend),
      c = toWorld(p.tip);
    const first = new T.Bone(),
      end = new T.Bone();
    first.name = 'ArtJoint' + i;
    end.name = 'ArtFlex' + i;
    first.position.subVectors(a, root.position);
    end.position.subVectors(b, a);
    root.add(first);
    first.add(end);
    bones.push(first, end);
    const normal = (a, b) => new T.Vector3(b.y - a.y, a.x - b.x, 0).normalize();
    const [x, y] = p.joint;
    const dx = p.tip[0] - x,
      dy = p.tip[1] - y,
      len = Math.hypot(dx, dy);
    const mid = clamp(((p.bend[0] - x) * dx + (p.bend[1] - y) * dy) / (len * len), 0.25, 0.75);
    const [l, t, r, bottom] = p.box,
      margin = clamp(len * 0.26, 14, 65);
    const side = Math.sign(p.tip[0] - spec.center[0]) || 1;
    return {
      first,
      end,
      side,
      axes: [normal(a, b), normal(b, c)],
      // A central fin driven along the spine sweeps laterally. Paired
      // lateral fins beat together towards and away from the viewer.
      motion:
        p.motion === 'fin' && Math.abs(dx) < 0.44 * len && Math.abs(x - spec.center[0]) < len * 0.55
          ? 'wag'
          : p.motion,
      weight(u, v) {
        const edge = Math.min(u - l, r - u, v - t, bottom - v);
        if (edge < -margin) return 0;
        const s = ((u - x) * dx + (v - y) * dy) / (len * len);
        const attach = smoothstep(s, -0.17, 0.36);
        const region = smoothstep(edge, -margin, margin * 0.3);
        const w = region * attach;
        if (w <= 0.00001) return 0;
        const distal = smoothstep(s, mid - 0.29, mid + 0.32);
        return [w, distal];
      },
    };
  });
  const ids = new Uint16Array(uv.length * 2),
    weights = new Float32Array(ids.length);
  const used = new Float32Array(parts.length);
  for (let i = 0; i < uv.length / 2; i++) {
    const u = uv[2 * i] * 1000,
      v = (1 - uv[2 * i + 1]) * 1000;
    const influences = [];
    let sum = 0,
      body = 1;
    for (let j = 0; j < parts.length; j++) {
      const pair = parts[j].weight(u, v);
      if (!pair) continue;
      const [w, distal] = pair;
      sum += w;
      body *= 1 - w;
      influences.push([2 * j + 1, w * (1 - distal)], [2 * j + 2, w * distal]);
    }
    const offset = i * 4;
    if (!sum) {
      weights[offset] = 1;
      pos[3 * i + 2] *= spec.depth;
      continue;
    }
    influences.push([0, (body * sum) / Math.max(1 - body, 1e-8)]);
    influences.sort((a, b) => b[1] - a[1]);
    const n = Math.min(4, influences.length);
    let total = 0,
      z = 0;
    for (let k = 0; k < n; k++) total += influences[k][1];
    for (let k = 0; k < n; k++) {
      const [id, value] = influences[k],
        w = value / total;
      ids[offset + k] = id;
      weights[offset + k] = w;
      const branch = Math.floor((id - 1) / 2);
      if (id) used[branch] += w;
      z += w * (id ? spec.parts[branch].depth : spec.depth);
    }
    pos[3 * i + 2] *= z;
  }
  if (used.some((v) => v < 1))
    throw Error('Не удалось привязать все суставы к контуру. Попробуйте ещё раз.');
  return { bones, ids, weights, parts, spec };
}

const actions = {
  swim: ['Плавание', 4, 3],
  fly: ['Полёт', 3.2, 4],
  walk: ['Прогулка', 3, 3],
  sway: ['Оживление', 4, 2],
  pulse: ['Дыхание', 3.6, 2],
};

export function rigClips(pivot, { bones, parts, spec }) {
  const [title, seconds, beats] = actions[spec.action];
  const clips = easyClips(pivot);
  clips.unshift(
    bake(title, seconds, [pivot], (_, a) => {
      if (spec.action === 'swim') {
        pivot.position.y += 0.092 * (1 - Math.cos(2 * a));
        pivot.position.x += 0.105 * Math.sin(a);
        pivot.rotation.y += 0.19 * Math.sin(a);
        pivot.rotation.z += 0.045 * Math.sin(2 * a);
        pivot.rotation.x += 0.065 * Math.sin(beats * a);
      } else if (spec.action === 'fly') {
        pivot.position.y += 0.118 * (1 - Math.cos(beats * a));
        pivot.rotation.z += 0.065 * Math.sin(a);
        pivot.rotation.y += 0.15 * Math.sin(a);
      } else if (spec.action === 'walk') {
        pivot.position.y += 0.056 * (1 - Math.cos(2 * beats * a));
        pivot.rotation.z += 0.035 * Math.sin(beats * a);
      } else {
        pivot.scale.y += 0.018 * (1 - Math.cos(beats * a));
        pivot.rotation.y += 0.12 * Math.sin(a);
      }
    })
  );
  for (const [index, clip] of clips.entries()) {
    const cycles = index === 0 ? beats : Math.max(1, Math.round((clip.duration * beats) / seconds));
    const strength = [1, 0.47, 0.54, 0.69, 0.65][index];
    const details = bake(clip.name, clip.duration, bones.slice(1), (_, a) => {
      for (const { first, end, axes, motion, side } of parts) {
        // Ease the phase lag in and out near the loop seam. All joints
        // pass through the original pose at t=0 without a velocity jump.
        const lag = smoothstep(Math.sin(a * 0.5), 0, 0.38);
        const phase = cycles * a - (motion === 'wag' ? 0.88 : 0) * lag;
        const wave = Math.sin(phase) * strength;
        const follow = Math.sin(phase - 0.86 * lag) * strength;
        if (motion === 'flap' || motion === 'fin') {
          const scale = motion === 'fin' ? 0.62 : 0.85;
          first.quaternion.setFromAxisAngle(axes[0], scale * wave);
          end.quaternion.setFromAxisAngle(axes[1], 0.46 * follow);
          first.rotateZ(side * 0.17 * wave);
          end.rotateZ(side * 0.11 * follow);
        } else if (motion === 'wag') {
          first.rotation.z = 0.38 * wave;
          end.rotation.z = 0.42 * follow;
          first.rotateOnAxis(axes[0], 0.17 * follow);
        } else if (motion === 'step') {
          first.quaternion.setFromAxisAngle(axes[0], side * 0.45 * wave);
          end.quaternion.setFromAxisAngle(axes[1], -0.36 * Math.max(0, side * wave));
        } else if (motion === 'pulse') {
          end.scale.setScalar(1 + 0.15 * wave);
          first.scale.y = 1 + 0.1 * follow;
        } else {
          const tilt = motion === 'nod' ? 0.11 : motion === 'wave' ? 0.35 : 0.2;
          first.rotation.z = side * tilt * wave;
          end.rotation.z = side * tilt * 0.73 * follow;
          first.rotateOnAxis(axes[0], tilt * 0.65 * follow);
        }
      }
    });
    clip.tracks.push(...details.tracks);
  }
  return clips;
}
