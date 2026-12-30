import * as T from 'three';
import { geometryFor } from './primitives.js';
import { assemble, animateAssembly } from './assembly.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { GLTFExporter } from 'three/addons/exporters/GLTFExporter.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import { bake, blink, easyClips } from './models.js';
import { astronaut } from './astronaut.js';
import { recoverAstronaut } from './character.js';
import { parseDesign } from './protocol.js';

export function bounds(object) {
  const box = new T.Box3().setFromObject(object, true);
  const size = box.getSize(new T.Vector3()),
    center = box.getCenter(new T.Vector3());
  const extent = Math.max(...size.toArray());
  if (!Number.isFinite(extent) || extent < 1e-8 || extent > 1e8)
    throw Error('Не удалось определить размеры модели.');
  return { size, center, extent };
}
function pack(model, name, clips = [], source = {}) {
  const { extent, center, size } = bounds(model);
  let object = model;
  if (!clips.length) {
    // Put authored transforms below a separate, uniformly sized animation pivot.
    object = new T.Group();
    const pivot = new T.Group(),
      offset = new T.Group();
    pivot.name = 'LumoMotion_' + pivot.uuid.replaceAll('-', '');
    object.add(pivot);
    pivot.add(offset);
    offset.add(model);
    offset.scale.setScalar(3.6 / extent);
    offset.position.copy(center).multiplyScalar(-offset.scale.x);
    offset.position.y += size.y * 0.5 * offset.scale.x;
    clips = easyClips(pivot);
  }
  return {
    id: crypto.randomUUID(),
    object,
    clips,
    name: name.slice(0, 40),
    color: '#e4efff',
    ...source,
  };
}
// Each exported clip is standalone, including the motion of the small parts.
// Use whole cycles at close to the same rate even on clips of different lengths.
function animateDetails(model, item) {
  const moving = item.design.parts.flatMap((p, i) => (p.motion ? [{ p, mesh: model.children[i] }] : []));
  if (!moving.length) return;
  const pivot = item.object.children[0];
  item.clips.unshift(
    bake('Оживление', 3, [pivot], (_, a) => {
      pivot.position.y += 0.09 * (1 - Math.cos(a));
      pivot.rotation.y += 0.12 * Math.sin(a);
    })
  );
  for (const clip of item.clips) {
    const cycles = (hz) => Math.max(1, Math.round(clip.duration * hz));
    const details = bake(
      clip.name,
      clip.duration,
      moving.map(({ mesh }) => mesh),
      (t, a) => {
        for (const { p, mesh } of moving) {
          if (p.motion === 'blink') mesh.scale.y = blink(t, clip.duration);
          if (p.motion === 'flap')
            mesh.rotation.y += Math.sign(p.position[0] || 1) * 0.36 * Math.sin(cycles(1) * a);
          if (p.motion === 'spin') mesh.rotation.z += cycles(1 / 3) * a;
          if (p.motion === 'pulse') {
            const pulse = Math.sin(cycles(7 / 3) * a);
            mesh.scale.y = 1 + 0.14 * pulse + 0.08 * Math.sin(cycles(11 / 3) * a);
            mesh.scale.x = mesh.scale.z = 1 + 0.08 * pulse;
            mesh.position.y -= (mesh.scale.y - 1) * p.size[1] * 0.5;
          }
        }
      }
    );
    clip.tracks.push(...details.tracks);
  }
}
// A capsule described by a bounding box touches an axial cap at just one point.
// Join matching end caps with a broad shoulder and seat nearby side plates in it.
// Only adjust local geometry. Preserve the validated source coordinates on export.
function joinSurfaces(object, parts) {
  for (const [i, p] of parts.entries()) {
    if (p.shape !== 'capsule' || p.rotation.some(Boolean)) continue;
    const [x, y, z] = p.position,
      [w, h, d] = p.size;
    const end = parts.some(
      (q) =>
        ['cone', 'cylinder'].includes(q.shape) &&
        !q.rotation.some(Boolean) &&
        Math.hypot(q.position[0] - x, q.position[2] - z) < w * 0.04 &&
        Math.abs(q.position[1] - q.size[1] / 2 - y - h / 2) < h * 0.06 &&
        Math.abs(q.size[0] - w) < w * 0.12 &&
        Math.abs(q.size[2] - d) < d * 0.12
    );
    if (!end) continue;
    const core = object.children[i];
    core.geometry.dispose();
    const profile = [
      [0, -0.5],
      [0.45, -0.5],
      [0.48, -0.493],
      [0.495, -0.48],
      [0.5, -0.455],
      [0.5, 0.48],
      [0.496, 0.494],
      [0.48, 0.503],
      [0, 0.503],
    ];
    core.geometry = new T.LatheGeometry(
      profile.map((v) => new T.Vector2(...v)),
      48
    ).scale(w, h, d);
    for (const [j, q] of parts.entries()) {
      const plate = object.children[j],
        dx = plate.position.x - x,
        dy = plate.position.y - y;
      if (Math.abs(dy) > h * 0.5) continue;
      if (
        q.shape === 'triangle' &&
        Math.abs(plate.position.z - z) < d * 0.1 &&
        Math.abs(dx) > w * 0.45 &&
        Math.abs(dx) < w * 0.98
      ) {
        const shift = Math.abs(dx) - q.size[0] * 0.27 - w * 0.43;
        if (shift > 0 && shift < w * 0.2) plate.position.x -= Math.sign(dx) * shift;
      }
      if ((q.shape === 'star' || q.shape === 'box') && Math.abs(dx) < w * 0.1 && q.size[2] < d * 0.15) {
        const front = z + d / 2,
          tip = plate.position.z + q.size[2] / 2;
        if (Math.abs(tip - front) < d * 0.02) plate.position.z += front - tip + q.size[2] * 0.42;
      }
    }
  }
}
// Roles opt ordinary primitive designs into surface attachment. Export still
// carries the editable specification, so applying this twice never adds drift.
function attachParts(object, parts) {
  const heads = parts.filter((p) => p.role === 'head');
  const head = heads.length === 1 && heads[0];
  const arms = parts.filter((p) => p.role === 'arm' && ['capsule', 'cylinder', 'box'].includes(p.shape));
  const vertical = { eye: 0.065, nose: -0.117, mouth: -0.24, cheek: -0.109 };
  for (const [i, p] of parts.entries()) {
    const mesh = object.children[i];
    if (
      head &&
      head.shape === 'sphere' &&
      !head.rotation.some(Boolean) &&
      Object.hasOwn(vertical, p.role)
    ) {
      const [x, y, z] = head.position,
        [w, h, d] = head.size;
      const dx = T.MathUtils.clamp((mesh.position.x - x) / w, -0.4, 0.4);
      const dy = (mesh.position.y - y) / h;
      const v = Math.abs(dy - vertical[p.role]) > 0.17 ? vertical[p.role] : dy;
      const surface = z + 0.5 * d * Math.sqrt(Math.max(0, 1 - 4 * (dx * dx + v * v)));
      mesh.position.set(x + dx * w, y + v * h, surface + 0.06 * p.size[2]);
    }
    if (p.role === 'hand' && arms.length) {
      // Snap to the closest endpoint on the arm's rotated longitudinal axis.
      let nearest,
        distance = Infinity;
      for (const arm of arms) {
        const sleeve = object.children[parts.indexOf(arm)];
        for (const side of [-1, 1]) {
          const tip = new T.Vector3(0, side * (arm.size[1] * 0.5 - 0.16 * Math.min(...p.size)), 0)
            .applyQuaternion(sleeve.quaternion)
            .add(sleeve.position);
          const delta = tip.distanceTo(mesh.position);
          if (delta < distance && delta < arm.size[1] * 0.8) {
            nearest = tip;
            distance = delta;
          }
        }
      }
      if (nearest) mesh.position.copy(nearest);
    }
  }
}

export function fromDesign(raw) {
  const design = parseDesign(raw);
  if (design.action) {
    const { object, joints } = assemble(design.parts);
    const item = pack(object, design.name, [], { design, color: design.parts[0].color });
    animateAssembly(item, joints);
    return item;
  }
  const rig = design.astronaut || recoverAstronaut(design.parts);
  if (rig) {
    const { object, clips } = astronaut(rig);
    return pack(object, design.name, clips, {
      design: { name: design.name, astronaut: rig },
      color: rig.light,
    });
  }
  const object = new T.Group();
  for (const [i, p] of design.parts.entries()) {
    const mesh = new T.Mesh(
      geometryFor(p),
      new T.MeshStandardMaterial({ color: p.color, roughness: 0.36 })
    );
    mesh.name = 'Part' + (i + 1);
    mesh.position.fromArray(p.position);
    mesh.rotation.set(...p.rotation.map(T.MathUtils.degToRad));
    object.add(mesh);
  }
  joinSurfaces(object, design.parts);
  attachParts(object, design.parts);
  const item = pack(object, design.name, [], { design });
  animateDetails(object, item);
  return item;
}
function fromMeshes(data, name) {
  const object = new T.Group();
  const reject = () => {
    throw Error('Проверьте вершины и индексы экспорта img2threejs.');
  };
  if (data.meshes.length > 2000) reject();
  for (const [i, m] of data.meshes.entries()) {
    const pos = m.positions ?? m.vertices?.flat(),
      indices = m.indices;
    if (
      !Array.isArray(pos) ||
      !pos.length ||
      pos.length % 3 ||
      !pos.every((n) => Number.isFinite(n) && Math.abs(n) < 1e8)
    )
      reject();
    if (
      indices != null &&
      (!Array.isArray(indices) ||
        !indices.length ||
        indices.length % 3 ||
        !indices.every((n) => Number.isInteger(n) && n >= 0 && n < pos.length / 3))
    )
      reject();
    if (!indices && pos.length % 9) reject();
    const g = new T.BufferGeometry();
    g.setAttribute('position', new T.Float32BufferAttribute(pos, 3));
    if (indices) g.setIndex(indices);
    for (const [key, attr] of [
      ['colors', 'color'],
      ['normals', 'normal'],
    ]) {
      if (!Array.isArray(m[key])) continue;
      const a = m[key].flat();
      if (a.length !== pos.length || !a.every(Number.isFinite)) reject();
      g.setAttribute(attr, new T.Float32BufferAttribute(a, 3));
    }
    if (!g.attributes.normal) g.computeVertexNormals();
    const mesh = new T.Mesh(
      g,
      new T.MeshStandardMaterial({
        vertexColors: !!g.attributes.color,
        color: g.attributes.color ? 0xffffff : 0x9588ed,
        side: T.DoubleSide,
      })
    );
    mesh.name = 'Mesh' + i;
    object.add(mesh);
  }
  return pack(object, name);
}

export async function fromFiles(files) {
  const roots = files.filter((f) => /\.(glb|gltf|json)$/i.test(f.name));
  if (roots.length !== 1) throw Error('Выберите одну модель GLB, glTF или JSON вместе с её ресурсами.');
  if (files.reduce((a, f) => a + f.size, 0) > 80 * 1024 * 1024)
    throw Error('Размер файлов превышает 80 МБ.');
  const file = roots[0],
    name = file.name.replace(/\.[^.]*$/, '') || 'Моя модель';
  if (/\.json$/i.test(file.name)) {
    const raw = JSON.parse(await file.text());
    return Array.isArray(raw?.meshes) ? { ...fromMeshes(raw, name), files: [file] } : fromDesign(raw);
  }
  const manager = new T.LoadingManager(),
    urls = new Map();
  let missing = false;
  manager.setURLModifier((url) => {
    if (/^(data:|blob:)/i.test(url)) return url;
    const base = decodeURIComponent(url.split('/').pop());
    const asset = files.find((f) => f !== file && f.name === base);
    if (!asset || /^([a-z]+:|\/\/)/i.test(url)) {
      missing = true;
      throw Error('Нет локального ресурса.');
    }
    if (!urls.has(asset)) urls.set(asset, URL.createObjectURL(asset));
    return urls.get(asset);
  });
  try {
    const loader = new GLTFLoader(manager).setMeshoptDecoder(MeshoptDecoder);
    const asset = await loader.parseAsync(await file.arrayBuffer(), '');
    if (missing) throw Error();
    const clips = asset.animations.filter((a) => a.duration > 0 && Number.isFinite(a.duration));
    return pack(asset.scene, name, clips, {
      files: [file, ...urls.keys()],
      original: clips.length && urls.size === 0 && /\.glb$/i.test(file.name) ? file : null,
    });
  } catch (e) {
    if (missing)
      throw Error('Добавьте локальные текстуры и BIN вместе с glTF. Внешние ссылки отключены.');
    if (/DRACO/i.test(e.message)) throw Error('Сохраните GLB без сжатия Draco.');
    throw Error('Не удалось открыть модель. Проверьте GLB или glTF и комплект ресурсов.');
  } finally {
    for (const url of urls.values()) URL.revokeObjectURL(url);
  }
}
export async function toGLB(item) {
  if (item.original) return item.original;
  const data = await new GLTFExporter().parseAsync(item.object, {
    binary: true,
    animations: item.clips,
    trs: true,
    onlyVisible: false,
  });
  return new Blob([data], { type: 'model/gltf-binary' });
}
export function dispose(object) {
  const resources = new Set();
  object.traverse((o) => {
    if (o.geometry) resources.add(o.geometry);
    if (o.skeleton) resources.add(o.skeleton);
    for (const mat of [].concat(o.material || [])) {
      resources.add(mat);
      for (const tex of Object.values(mat)) if (tex?.isTexture) resources.add(tex);
    }
  });
  for (const res of resources) {
    if (res.isTexture) res.image?.close?.();
    res.dispose();
  }
}
