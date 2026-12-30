import * as T from 'three';
import { fitRig, rigClips } from './rig.js';
import { inflate, silhouette } from './inflate.js';
import { bake, easyClips } from './models.js';

export function sculpt(mask, texture, depth, style, name, guide = null) {
  const shape = inflate(mask, depth);
  const rig = guide && fitRig(mask, shape, guide);
  const { pos, uv, tris, split } = shape;
  const geom = new T.BufferGeometry();
  geom.setAttribute('position', new T.Float32BufferAttribute(pos, 3));
  geom.setAttribute('uv', new T.Float32BufferAttribute(uv, 2));
  geom.setIndex(tris);
  geom.addGroup(0, split, 0);
  geom.addGroup(split, tris.length - split, 1);
  geom.computeVertexNormals();
  // Blend normals over neighbouring triangles near the rolled edge. Positions
  // stay fixed so the ink, tiny spikes and silhouette keep their registration.
  const normals = geom.attributes.normal.array,
    filter = new Float32Array(normals.length);
  for (let n = 0; n < 4; n++) {
    filter.fill(0);
    for (let i = 0; i < tris.length; i++) {
      const a = 3 * tris[i],
        b = 3 * tris[i % 3 === 2 ? i - 2 : i + 1];
      for (let j = 0; j < 3; j++) filter[a + j] += normals[b + j];
    }
    for (let k = 0; k < normals.length; k++) normals[k] += filter[k] * 0.33;
    geom.normalizeNormals();
  }
  geom.computeBoundingBox();
  const box = geom.boundingBox;
  const size = box.getSize(new T.Vector3());
  if (rig) rig.bones[0].position.y -= box.min.y;
  geom.translate(0, -box.min.y, 0);
  const color = '#' + mask.tone.map((n) => n.toString(16).padStart(2, '0')).join('');
  const surface = new T.MeshStandardMaterial({ map: texture, roughness: 0.52 });
  const back = new T.MeshStandardMaterial({ color, roughness: 0.58 });
  const object = new T.Group(),
    pivot = new T.Group();
  object.add(pivot);
  pivot.name = 'DrawingRoot';
  const { bones, weights, ids } = rig || basicRig(style, size, pos, geom);
  geom.setAttribute('skinIndex', new T.Uint16BufferAttribute(ids, 4));
  geom.setAttribute('skinWeight', new T.Float32BufferAttribute(weights, 4));
  const mesh = new T.SkinnedMesh(geom, [surface, back]);
  mesh.name = 'Drawing';
  mesh.add(bones[0]);
  pivot.add(mesh);
  mesh.bind(new T.Skeleton(bones));
  mesh.frustumCulled = false;
  const clips = rig ? rigClips(pivot, rig) : basicClips(pivot, style, size, bones);
  return {
    id: crypto.randomUUID(),
    object,
    clips,
    name: rig?.spec.name || name,
    color,
    sculpted: true,
    guide: rig?.spec,
  };
}

function basicRig(style, size, pos, geom) {
  const base = new T.Bone(),
    left = new T.Bone(),
    right = new T.Bone(),
    crown = new T.Bone();
  const bones = [base, left, right, crown];
  bones.forEach((b, i) => (b.name = 'DrawingBone' + i));
  base.add(left, right, crown);
  const joint = style === 'wings' ? 0.276 : 0.15;
  left.position.set(-joint * size.x, size.y * 0.5, 0);
  right.position.set(joint * size.x, size.y * 0.5, 0);
  crown.position.set(0, 0.29 * size.y, 0);
  const ids = [],
    weights = [];
  for (let i = 0; i < pos.length; i += 3) {
    const x = pos[i] / size.x,
      y = geom.attributes.position.getY(i / 3) / size.y;
    const edge = T.MathUtils.smoothstep(Math.abs(x), joint - 0.068, joint + 0.121);
    const top = T.MathUtils.smoothstep(y, 0.16, 0.84);
    ids.push(0, x < 0 ? 1 : 2, 3, 0);
    weights.push((1 - edge) * (1 - top), edge, top * (1 - edge), 0);
  }
  return { bones, ids, weights };
}
function basicClips(pivot, style, size, [, left, right, crown]) {
  const clips = easyClips(pivot);
  const movements = {
    soft: [
      'Дыхание',
      3.2,
      (a) => {
        crown.position.y += size.y * 0.044 * (1 - Math.cos(a));
        left.rotation.z = -0.068 * Math.sin(a);
        right.rotation.z = 0.068 * Math.sin(a);
        pivot.rotation.y += 0.091 * Math.sin(a);
      },
    ],
    wings: [
      'Полёт',
      3,
      (a) => {
        pivot.position.y += 0.163 * (1 - Math.cos(2 * a));
        left.rotation.y = 0.62 * Math.sin(4 * a);
        right.rotation.y = -left.rotation.y;
        pivot.rotation.z = 0.095 * Math.sin(a);
      },
    ],
    swim: [
      'Плавание',
      3.5,
      (a) => {
        pivot.position.y += 0.118 * (1 - Math.cos(a));
        left.rotation.y = 0.5 * Math.sin(3 * a);
        right.rotation.y = 0.5 * Math.sin(3 * a + 1.4);
        crown.rotation.y = -0.12 * Math.sin(3 * a + 0.7);
      },
    ],
    spring: [
      'Пружинка',
      2.4,
      (a) => {
        const s = 0.11 * Math.sin(2 * a);
        pivot.scale.set(1 - s * 0.5, 1 + s, 1 - s * 0.5);
        crown.rotation.z = 0.105 * Math.sin(a);
        pivot.position.y = 0.35 * Math.max(0, Math.sin(2 * a));
      },
    ],
    solid: [
      'Поворот',
      4,
      (a) => {
        pivot.rotation.y = 0.64 * Math.sin(a);
      },
    ],
  };
  const [title, duration, move] = movements[style] || movements.soft;
  clips.unshift(bake(title, duration, [pivot, left, right, crown], (_, a) => move(a)));
  return clips;
}

export function fromCanvas(canvas, depth, style, name = 'Мой рисунок', guide = null) {
  const { width, height } = canvas;
  const frame = canvas.getContext('2d').getImageData(0, 0, width, height);
  const mask = silhouette(frame.data, width, height);
  const bitmap = document.createElement('canvas');
  bitmap.width = width;
  bitmap.height = height;
  bitmap.getContext('2d').putImageData(new ImageData(mask.rgb, width, height), 0, 0);
  const texture = new T.CanvasTexture(bitmap);
  texture.colorSpace = T.SRGBColorSpace;
  texture.anisotropy = 4;
  try {
    return sculpt(mask, texture, depth, style, name, guide);
  } catch (e) {
    texture.dispose();
    throw e;
  }
}

export async function savedRay(base = './') {
  const image = new Image();
  image.src = base + 'sketch.png';
  const [sample] = await Promise.all([
    fetch(base + 'sketch-rig.json').then((r) => r.json()),
    image.decode(),
  ]);
  const canvas = document.createElement('canvas');
  canvas.width = image.naturalWidth;
  canvas.height = image.naturalHeight;
  canvas.getContext('2d').drawImage(image, 0, 0);
  return fromCanvas(canvas, 0.85, 'guided', undefined, sample.guide);
}
