import * as T from 'three';
import { geometryFor } from './primitives.js';
import { bake, blink } from './models.js';

// Face coordinates are fractions of the two relevant half dimensions. Always
// intersect the actual local mesh, independent of all ancestor rotations.
const faces = {
  front: [2, 1, 0, 1],
  back: [2, -1, 0, 1],
  right: [0, 1, 2, 1],
  left: [0, -1, 2, 1],
  top: [1, 1, 0, 2],
  bottom: [1, -1, 0, 2],
};
const clamp = T.MathUtils.clamp;
function surface(parent, part) {
  const [axis, sign, u, v] = faces[part.mount];
  const normal = new T.Vector3().setComponent(axis, sign);
  const origin = normal.clone().multiplyScalar(12);
  const cast = new T.Raycaster(origin, normal.clone().negate());
  const size = parent.size;
  // A paired limb high on the front hemisphere can occlude both eyes. Keep
  // side-mounted moving appendages on the sides of a curved face.
  const forward =
    axis === 0 && parent.face && ['flap', 'wave'].includes(part.motion)
      ? Math.min(part.at[0], 0.22)
      : part.at[0];
  // Pull impossible corner coordinates inward until the ray hits the surface.
  for (const k of [1, 0.93, 0.8, 0.62, 0.4, 0.2, 0]) {
    cast.ray.origin.setComponent(u, forward * size[u] * 0.5 * k);
    cast.ray.origin.setComponent(v, part.at[1] * size[v] * 0.5 * k);
    const hit = cast.intersectObject(parent.probe, false)[0];
    if (hit)
      return {
        point: hit.point,
        normal,
        axis,
        tilt: hit.normal || normal,
        shifted: forward !== part.at[0],
      };
  }
  // An empty centre in a ring is a useful axle socket.
  return { point: new T.Vector3(), normal, axis, tilt: normal };
}

function adorn(parent, part) {
  const [w, h, d] = part.size;
  const add = (g, c, x, y, z) => {
    const mesh = new T.Mesh(g, new T.MeshStandardMaterial({ color: c, roughness: 0.36 }));
    mesh.position.set(x, y, z);
    parent.add(mesh);
    return mesh;
  };
  if (part.shape === 'eye') {
    const r = Math.min(w, h);
    add(new T.SphereGeometry(1, 16, 12), 0xffffff, -w * 0.132, h * 0.158, d * 0.425).scale.set(
      r * 0.111,
      r * 0.111,
      d * 0.092
    );
    add(new T.SphereGeometry(1, 12, 10), 0xd8efff, w * 0.126, -h * 0.126, d * 0.435).scale.set(
      r * 0.05,
      r * 0.05,
      d * 0.07
    );
  }
  if (part.shape === 'wheel') {
    for (const s of [-1, 1]) {
      add(
        new T.CylinderGeometry(0.32, 0.32, 0.08, 32).rotateX(Math.PI / 2),
        0xe9f0ff,
        0,
        0,
        s * d * 0.51
      ).scale.set(w, h, d);
      add(
        new T.CylinderGeometry(0.16, 0.16, 0.12, 24).rotateX(Math.PI / 2),
        0x63708e,
        0,
        0,
        s * d * 0.56
      ).scale.set(w, h, d);
      for (let i = 0; i < 5; i++) {
        const a = i * Math.PI * 0.4;
        add(
          new T.SphereGeometry(0.036, 10, 8),
          0x434257,
          w * 0.235 * Math.cos(a),
          h * 0.235 * Math.sin(a),
          s * d * 0.56
        ).scale.set(w, h, d);
      }
    }
  }
}

// Collapse coincident copies produced when both an explicit part and its
// mirrored pair were specified. Preserve the parent reference for descendants.
function twins(parts) {
  const aliases = new Set();
  for (const p of parts) {
    if (!p.parent || p.pair) continue;
    const match = parts.find(
      (q) =>
        q.pair &&
        q.parent === p.parent &&
        q.mount === p.mount &&
        q.color === p.color &&
        q.shape === p.shape &&
        q.size.every((v, i) => v === p.size[i]) &&
        q.at.every((v, i) => v === p.at[i]) &&
        String(q.rotation) === String(p.rotation) &&
        q.motion === p.motion
    );
    if (match && !parts.some((q) => q.parent === p.id)) aliases.add(p.id);
  }
  return parts.filter((p) => !aliases.has(p.id));
}

function support(parts, p) {
  if (
    p.shape === 'capsule' &&
    parts.some(
      (q) =>
        q.parent === p.id &&
        ['top', 'bottom'].includes(q.mount) &&
        ['cylinder', 'cone', 'dome'].includes(q.shape) &&
        q.size[0] > 0.8 * p.size[0] &&
        q.size[2] > 0.8 * p.size[2]
    )
  ) {
    // Widen a capsule's shoulders under broad end caps.
    const profile = [
      [0, -0.5],
      [0.45, -0.5],
      [0.482, -0.491],
      [0.498, -0.464],
      [0.5, -0.436],
      [0.5, 0.436],
      [0.498, 0.464],
      [0.482, 0.491],
      [0.45, 0.5],
      [0, 0.5],
    ];
    return new T.LatheGeometry(
      profile.map(([r, y]) => new T.Vector2(r, y)),
      40
    ).scale(...p.size);
  }
  return geometryFor(p);
}

export function assemble(parts) {
  const object = new T.Group(),
    joints = [],
    parents = new Map();
  let index = 0;
  for (const p of twins(parts)) {
    const geometry = support(parts, p);
    const material = new T.MeshStandardMaterial({
      color: p.color,
      roughness: p.shape === 'eye' ? 0.22 : 0.42,
      metalness: p.shape === 'wheel' ? 0.15 : 0.04,
    });
    const branches = [];
    const axle = p.shape === 'wheel' && p.mount === 'bottom' && Math.abs(p.at[0]) > 0.15;
    const pairedAxle =
      axle &&
      !p.pair &&
      parts.some(
        (q) =>
          q.shape === 'wheel' &&
          q.parent === p.parent &&
          q.mount === 'bottom' &&
          q.pair &&
          q.at[0] === p.at[0] &&
          q.at[1] * p.at[1] < 0
      ) &&
      !parts.some(
        (q) =>
          q.shape === 'wheel' && q.parent === p.parent && q.mount === 'bottom' && q.at[0] * p.at[0] < 0
      );
    for (const parent of p.parent ? parents.get(p.parent) : [null]) {
      for (const flip of p.pair || pairedAxle ? [1, -1] : [1]) {
        if (index >= 112) throw Error('Слишком много деталей в сборке.');
        const holder = new T.Group(),
          socket = new T.Group(),
          center = new T.Group(),
          shape = new T.Group();
        const hand = flip * (parent?.hand || 1);
        (parent?.center || object).add(holder);
        holder.scale.x = flip;
        holder.add(socket);
        socket.add(center);
        center.add(shape);
        const id = ++index;
        socket.name = 'Joint' + id;
        center.name = 'Volume' + id;
        const mesh = new T.Mesh(geometry, material);
        mesh.name = 'Part' + id;
        shape.add(mesh);
        adorn(shape, p);
        if (p.rotation) shape.rotation.set(...p.rotation.map(T.MathUtils.degToRad));
        if (parent) {
          const { normal, point, axis, tilt, shifted } = surface(parent, p);
          socket.position.copy(point);
          if (axle && Math.abs(p.at[1]) > 0.1) {
            socket.position.z = Math.sign(p.at[1]) * (parent.size[2] * 0.5 - 0.16 * p.size[2]);
          }
          const wheel = p.shape === 'wheel';
          const detail = ['star', 'eye', 'smile', 'torus'].includes(p.shape);
          const thin = p.size[2] < Math.min(p.size[0], p.size[1]) * 0.25;
          if (
            (detail || (wheel && axis !== 1) || (p.shape === 'box' && thin && axis === 0)) &&
            !p.rotation?.some(Boolean)
          ) {
            const dir = normal.clone();
            if (['eye', 'smile', 'star'].includes(p.shape)) dir.lerp(tilt, 0.57).normalize();
            shape.quaternion.setFromUnitVectors(new T.Vector3(0, 0, 1), dir);
          }
          const facePatch =
            parent.face &&
            p.mount === 'front' &&
            ['box', 'capsule'].includes(p.shape) &&
            p.size[2] < 0.16 * parent.size[2];
          if (facePatch)
            shape.quaternion.premultiply(new T.Quaternion().setFromUnitVectors(normal, tilt));
          // Keep the rest frame upright. A cone turned upside down still has a
          // top face in model space. Motion, in contrast, propagates to all children.
          const local = normal.clone().applyQuaternion(shape.quaternion.clone().invert());
          const extent = Math.hypot(...local.toArray().map((n, i) => n * p.size[i]));
          let depth = detail ? 0.33 : 0.16;
          if (wheel) depth = 0.09;
          if (p.shape === 'sphere' && parent.round)
            depth = extent < 0.5 * Math.max(...p.size) ? 0.58 : 0.28;
          if (p.shape === 'box' && axis === 2 && extent >= 0.72 * parent.size[axis]) depth = 0.72;
          if (p.shape === 'leaf') depth = 0.29;
          if (p.inset !== undefined) depth = p.inset;
          if (shifted) depth = Math.min(depth, 0.18);
          if (facePatch) depth = 0.51;
          center.position.copy(normal).multiplyScalar((0.5 - depth) * extent);
        }
        const probe = new T.Mesh(geometry, material);
        probe.quaternion.copy(shape.quaternion);
        probe.updateMatrixWorld();
        const size = new T.Box3().setFromObject(probe, true).getSize(new T.Vector3()).toArray();
        const motion = p.motion || { eye: 'blink', wheel: 'roll' }[p.shape];
        const spinAxis = new T.Vector3(0, 0, 1).applyQuaternion(shape.quaternion);
        if (motion)
          joints.push({
            socket,
            center,
            motion,
            hand,
            spinAxis,
            side: p.mount === 'left' ? -1 : 1,
            span: Math.min(...p.size),
          });
        branches.push({
          center,
          probe,
          hand,
          size,
          round: p.shape === 'sphere',
          face:
            p.shape === 'sphere' &&
            parts.some(
              (child) => child.parent === p.id && child.shape === 'eye' && child.mount === 'front'
            ),
        });
      }
    }
    parents.set(p.id, branches);
  }
  return { object, joints };
}
const titles = {
  fly: 'Полёт',
  swim: 'Плавание',
  walk: 'Прогулка',
  hover: 'В воздухе',
  drive: 'Поездка',
  still: 'Оживление',
};
export function animateAssembly(item, joints) {
  const root = item.object.children[0],
    action = item.design.action;
  item.clips.unshift(
    bake(titles[action], 4, [root], (_, a) => {
      if (action === 'drive') {
        root.position.x = 0.43 * Math.sin(a);
        root.rotation.y = 0.095 * Math.sin(a);
        root.position.y = 0.018 * (1 - Math.cos(8 * a));
      } else if (action === 'walk') {
        root.position.y = 0.064 * (1 - Math.cos(8 * a));
        root.rotation.z = 0.064 * Math.sin(4 * a);
      } else if (action === 'swim') {
        root.rotation.y = 0.22 * Math.sin(3 * a);
        root.position.y = 0.15 * (1 - Math.cos(2 * a));
        root.rotation.z = 0.075 * Math.sin(2 * a);
      } else if (action === 'still') {
        root.rotation.y = 0.17 * Math.sin(a);
      } else {
        root.position.y = 0.225 * (1 - Math.cos(a));
        root.rotation.z = 0.09 * Math.sin(a);
        root.rotation.x = (action === 'fly' ? 0.14 : 0.05) * Math.sin(2 * a);
      }
    })
  );
  if (!joints.length) return;
  for (const clip of item.clips) {
    const hz = (n) => Math.max(1, Math.round(clip.duration * n));
    const tracks = bake(
      'local',
      clip.duration,
      joints.flatMap((j) => [j.socket, j.center]),
      (t, a) => {
        for (const { socket, center, motion, side, hand, span, spinAxis } of joints) {
          switch (motion) {
            case 'blink':
              center.scale.y = blink(t, clip.duration);
              break;
            case 'spin':
              center.rotateOnAxis(spinAxis, hz(1) * a);
              break;
            case 'roll':
              center.rotateOnAxis(spinAxis, -hand * hz(0.5) * a);
              break;
            case 'pulse':
              center.scale.setScalar(1 + 0.12 * Math.sin(hz(1.75) * a));
              break;
            case 'flap':
              socket.rotation.z = side * 0.51 * Math.sin(hz(1.5) * a);
              break;
            case 'step':
              socket.rotation.x = hand * side * 0.48 * Math.sin(hz(1) * a);
              break;
            case 'wave':
              socket.rotation.z = side * 0.45 * Math.sin(hz(0.75) * a);
              break;
            case 'wag':
              socket.rotation.y = 0.42 * Math.sin(hz(1.25) * a);
              break;
            case 'nod':
              socket.rotation.x = 0.15 * Math.sin(hz(0.75) * a);
              break;
            case 'sway':
              socket.rotation.z = 0.16 * Math.sin(hz(0.5) * a);
              break;
            case 'slide':
              center.position.y += clamp(span * 0.33, 0.01, 0.35) * Math.sin(hz(1) * a);
              break;
          }
        }
      }
    );
    clip.tracks.push(...tracks.tracks);
  }
}
