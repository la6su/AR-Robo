import * as T from 'three';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import {
  group,
  enamel,
  lit,
  mesh,
  disc,
  ring,
  path as tube,
  capsule,
  star,
  bake,
  blink,
} from './models.js';

const pi = Math.PI;

// Spend geometry on the face and helmet. Reuse the same unit spheres for
// repeated details within a character, including when writing its glTF.
function ball(parent, material, x, y, z, w, h = w, d = w) {
  const extent = Math.max(w, h, d);
  const segments = extent > 0.45 ? 40 : extent > 0.09 ? 24 : 16;
  let unit = units.get(material);
  if (!unit) units.set(material, (unit = new Map()));
  if (!unit.has(segments)) unit.set(segments, new T.SphereGeometry(1, segments, segments * 0.75));
  const result = mesh(parent, unit.get(segments), material, x, y, z);
  result.scale.set(w, h, d);
  return result;
}
const units = new WeakMap();
function box(parent, material, x, y, z, w, h, d, r) {
  const levels = r < 0.03 ? 1 : r < 0.08 ? 2 : 3;
  return mesh(parent, new RoundedBoxGeometry(w, h, d, levels, r), material, x, y, z);
}
function path(parent, material, points, r, solid = true) {
  tube(parent, material, points, r, false);
  if (solid) {
    ball(parent, material, ...points[0], r);
    ball(parent, material, ...points.at(-1), r);
  }
}
function ear(parent, mat, x, y, z, w, h, d) {
  const shape = new T.Shape();
  shape.moveTo(-0.5, 0);
  shape.quadraticCurveTo(-0.52, 0.17, -0.11, 0.94);
  shape.quadraticCurveTo(0, 1.1, 0.11, 0.94);
  shape.quadraticCurveTo(0.52, 0.17, 0.5, 0);
  shape.quadraticCurveTo(0, -0.17, -0.5, 0);
  const g = new T.ExtrudeGeometry(shape, {
    depth: 0.38,
    bevelSize: 0.06,
    bevelThickness: 0.11,
    bevelSegments: 3,
    curveSegments: 7,
  });
  g.scale(w, h, d / 0.6);
  g.translate(0, 0, (-0.19 * d) / 0.6);
  return mesh(parent, g, mat, x, y, z);
}

function planet(parent, badge, gold, trim) {
  if (badge === 'star') return star(parent, gold, 0, 0, 0, 0.115);
  if (badge === 'heart') {
    for (const s of [-1, 1])
      capsule(parent, gold, s * 0.042, 0, 0, 0.113, 0.2, 0.08).rotation.z = -s * 0.69;
    return;
  }
  ball(parent, trim, 0, 0, 0, 0.088);
  const belt = ring(parent, gold, 0, 0, 0, 0.128, 0.018, 'y');
  belt.rotation.order = 'ZXY';
  belt.rotation.z = 0.42;
  belt.rotation.x += 0.34;
}

function buildHelmet(head, spec, m) {
  const { fur, suit, trim, light, dark, pink, gold, snow } = m;
  // The missing front cap is a real opening, so no transparent sorting or hidden face.
  const start = 1.145;
  const shell = new T.SphereGeometry(1, 56, 36, 0, 2 * pi, start, pi - start);
  shell.rotateX(pi / 2);
  mesh(head, shell.scale(1.055, 0.99, 0.96), suit, 0, 0, 0).name = 'HelmetShell';
  const liner = new T.SphereGeometry(1, 48, 30, 0, 2 * pi, start, pi - start);
  liner.rotateX(pi / 2);
  const inside = dark.clone();
  inside.side = T.DoubleSide;
  mesh(head, liner.scale(1.02, 0.96, 0.93), inside, 0, 0, 0);
  for (const [r, t, z, c] of [
    [0.958, 0.076, 0.395, suit],
    [0.908, 0.049, 0.432, trim],
    [0.866, 0.045, 0.434, dark],
    [0.896, 0.013, 0.484, light],
  ])
    ring(head, c, 0, 0, z, r, t).scale.y = 0.94;
  for (const s of [-1, 1]) {
    disc(head, dark, 1.014 * s, -0.033, 0, 0.334, 0.114, 'x');
    disc(head, suit, 1.092 * s, -0.033, 0, 0.309, 0.134, 'x');
    disc(head, trim, 1.166 * s, -0.033, 0, 0.208, 0.044, 'x');
    disc(head, light, 1.19 * s, -0.033, 0, 0.126, 0.024, 'x');
    box(head, dark, s * 0.082, 0.071, -0.955, 0.046, 0.16, 0.026, 0.012);
  }
  const face = group(head, 'Face', 0, -0.02, 0.336);
  const rx = 0.867,
    ry = 0.766,
    rz = 0.658;
  const front = (x, y) => rz * Math.sqrt(Math.max(0, 1 - (x / rx) ** 2 - (y / ry) ** 2));
  ball(face, fur, 0, 0, 0, rx, ry, rz).name = 'Fur';
  const whisker = fur.color.getHSL({}).l < 0.13 ? snow : dark;
  const mark = enamel(fur.color.clone().multiplyScalar(0.57));
  const cheeks = enamel(0xff9a9c);
  if (spec.pattern === 'tabby') {
    for (let i = -1; i <= 1; i++) {
      const x = 0.165 * i;
      const stripe = [];
      for (let j = 0; j <= 8; j++) {
        const y = 0.43 + 0.075 * Math.abs(i) + j * 0.029;
        stripe.push([x, y, front(x, y) - 0.025]);
      }
      path(face, mark, stripe, 0.052);
    }
  }
  const eyes = [];
  for (const s of [-1, 1]) {
    const earBase = group(head, 'Ear' + (s > 0 ? 'R' : 'L'), s * 0.554, 0.606, 0.34);
    earBase.scale.setScalar(spec.earScale);
    earBase.rotation.z = -s * 0.32;
    if (spec.species === 'rabbit') {
      capsule(earBase, fur, 0, 0.472, 0, 0.387, 1.22, 0.29);
      capsule(earBase, pink, 0, 0.531, 0.111, 0.212, 0.87, 0.104);
    } else if (spec.species === 'bear') {
      ball(earBase, fur, 0, 0.235, 0, 0.305, 0.314, 0.174);
      ball(earBase, pink, 0, 0.255, 0.128, 0.18, 0.18, 0.068);
    } else if (spec.species === 'dog') {
      earBase.rotation.z = -s * 0.68;
      capsule(earBase, mark, s * 0.16, 0.01, 0.15, 0.414, 0.93, 0.236).rotation.z = -s * 0.45;
    } else {
      const k = spec.species === 'fox' ? 1.26 : 1;
      ear(earBase, fur, 0, 0, 0, 0.554, 0.528 * k, 0.32);
      ear(earBase, pink, 0, 0.107, 0.166, 0.296, 0.302 * k, 0.049);
    }
    const ex = s * 0.334,
      ey = 0.054;
    if (spec.pattern === 'patch' && s < 0)
      ball(face, mark, ex, 0.121, front(ex, 0.121) - 0.104, 0.263, 0.303, 0.159).rotation.y = -0.31;
    const eye = group(face, 'Eye' + (s > 0 ? 'R' : 'L'), ex, ey, front(ex, ey) + 0.017);
    eyes.push(eye);
    eye.rotation.y = s * 0.23;
    if (fur.color.getHSL({}).l < 0.09) ball(eye, snow, 0, 0, -0.002, 0.122, 0.155, 0.053);
    ball(eye, dark, 0, 0, 0, 0.108, 0.142, 0.064);
    ball(eye, lit(0xffffff), -0.026, 0.055, 0.057, 0.032);
    ball(eye, snow, 0.037, -0.044, 0.059, 0.013);
    ball(face, cheeks, s * 0.474, -0.119, front(0.474, -0.119), 0.095, 0.046, 0.022).rotation.y =
      s * 0.5;
    ball(face, snow, s * 0.121, -0.134, 0.619, 0.197, 0.153, 0.089);
    path(
      face,
      dark,
      [
        [0, -0.139, 0.718],
        [s * 0.036, -0.17, 0.717],
        [s * 0.081, -0.166, 0.717],
        [s * 0.104, -0.145, 0.711],
      ],
      0.012
    );
    if (spec.species === 'cat' || spec.species === 'fox') {
      for (const i of [-1, 1]) {
        const v = -0.192 + i * 0.041;
        path(
          face,
          whisker,
          [
            [s * 0.472, v, front(0.472, v) + 0.006],
            [s * 0.611, v + 0.025 * i, 0.462],
            [s * 0.75, v + 0.06 * i, 0.399],
          ],
          0.012
        );
      }
    }
  }
  const nose = spec.species === 'cat' || spec.species === 'rabbit' ? pink : dark;
  ball(face, nose, 0, -0.098, 0.718, 0.069, 0.046, 0.035).name = 'Nose';
  ball(face, snow, -0.017, -0.082, 0.75, 0.013);
  // A small satellite beacon on the helmet's far side.
  disc(head, trim, -0.928, 0.463, -0.087, 0.076, 0.162, 'y');
  disc(head, dark, -0.928, 0.64, -0.087, 0.028, 0.284, 'y');
  ball(head, gold, -0.928, 0.803, -0.087, 0.092);
  return eyes;
}

export function astronaut(spec) {
  const m = {
    fur: enamel(spec.fur, 0.58),
    suit: enamel(spec.suit, 0.31, 0.09),
    trim: enamel(spec.trim, 0.31, 0.17),
    light: lit(spec.light),
    dark: enamel(0x202139, 0.42, 0.04),
    pink: enamel(0xff9297),
    gold: enamel(0xffaa26, 0.29, 0.12),
    snow: enamel(0xfff8ea),
  };
  const { suit, trim, light, dark, pink, gold, snow } = m;
  const object = group(null, 'Explorer');
  const body = group(object, 'Torso', 0, 1.15, 0);
  const head = group(body, 'Helmet', 0, 0.385 + 0.812 * spec.headScale, 0);
  head.scale.setScalar(spec.headScale);
  const eyes = buildHelmet(head, spec, m);
  const floating = spec.pose === 'float',
    wave = spec.pose === 'wave';
  const limbs = [],
    hips = [];
  // Suit, pressure seal, life support backpack and removable control unit.
  ball(body, suit, 0, -0.033, 0, 0.616, 0.669, 0.5);
  for (const [y, r, t, c] of [
    [0.31, 0.501, 0.073, dark],
    [0.376, 0.528, 0.059, trim],
    [0.409, 0.502, 0.044, suit],
    [-0.335, 0.506, 0.052, trim],
  ])
    ring(body, c, 0, y, 0, r, t, 'y').scale.y = 0.83;
  box(body, dark, 0, 0.017, -0.5, 1.04, 1.031, 0.528, 0.156);
  box(body, suit, 0, 0.036, -0.628, 0.926, 0.986, 0.433, 0.15);
  for (const s of [-1, 1]) {
    capsule(body, trim, s * 0.496, 0.014, -0.565, 0.23, 0.856, 0.24);
    disc(body, gold, s * 0.496, -0.386, -0.565, 0.104, 0.116, 'y');
  }
  for (const i of [-1, 0, 1]) box(body, trim, 0, 0.1 + i * 0.123, -0.84, 0.5, 0.062, 0.047, 0.022);
  const panel = group(body, 'Console', 0, -0.016, 0.482);
  box(panel, dark, 0, 0, 0, 0.732, 0.437, 0.14, 0.065);
  box(panel, suit, 0, 0, 0.043, 0.697, 0.396, 0.118, 0.053);
  disc(panel, dark, -0.151, 0, 0.103, 0.155, 0.029);
  planet(group(panel, 'Patch', -0.151, 0, 0.132), spec.badge, gold, trim);
  box(panel, dark, 0.161, 0.038, 0.105, 0.224, 0.116, 0.039, 0.018);
  const beacon = group(panel, 'Signal', 0.165, 0.038, 0.131);
  for (let i = -1; i <= 1; i++) box(beacon, light, i * 0.057, 0, 0, 0.032, 0.066, 0.013, 0.006);
  for (let i = -1; i <= 1; i++)
    disc(panel, i === 1 ? gold : trim, 0.165 + i * 0.077, -0.087, 0.11, 0.031, 0.034);
  const tail = group(body, 'Tail', -0.383, -0.312, -0.286);
  if (floating) tail.rotation.z = 0.27;
  if (spec.species === 'cat' || spec.species === 'fox') {
    const r = spec.species === 'cat' ? 0.105 : 0.167;
    path(
      tail,
      m.fur,
      [
        [0, 0, 0],
        [-0.257, -0.112, -0.039],
        [-0.657, -0.168, -0.031],
        [-0.947, 0.009, -0.02],
        [-0.996, 0.268, 0.032],
      ],
      r
    );
    path(
      tail,
      trim,
      [
        [-0.996, 0.205, 0.021],
        [-0.996, 0.27, 0.032],
        [-0.988, 0.335, 0.04],
      ],
      r * 1.078,
      false
    );
    path(
      tail,
      snow,
      [
        [-0.989, 0.309, 0.037],
        [-0.952, 0.409, 0.046],
        [-0.89, 0.457, 0.053],
      ],
      r
    );
  }
  for (const s of [-1, 1]) {
    const side = s > 0 ? 'R' : 'L',
      raised = wave && s > 0;
    const arm = group(body, 'Shoulder' + side, 0.526 * s, 0.118, 0);
    arm.rotation.z = s * (raised ? 1.38 : floating ? 1.11 : 0.538);
    arm.rotation.x = -0.19;
    ball(arm, dark, 0, 0, 0, 0.208);
    capsule(arm, suit, 0, -0.187, 0, 0.438, 0.671, 0.44);
    disc(arm, trim, 0, -0.161, 0, 0.223, 0.118, 'y');
    const elbow = group(arm, 'Elbow' + side, 0, -0.41, 0);
    elbow.rotation.z = s * (raised ? 1.483 : floating ? 0.31 : -0.158);
    elbow.rotation.x = raised ? -0.36 : -0.48;
    ring(elbow, dark, 0, -0.013, 0, 0.174, 0.031, 'y');
    capsule(elbow, suit, 0, -0.146, 0, 0.426, 0.519, 0.41);
    disc(elbow, trim, 0, -0.267, 0, 0.211, 0.116, 'y');
    ring(elbow, gold, 0, -0.315, 0, 0.192, 0.025, 'y');
    const paw = group(elbow, 'Paw' + side, 0, -0.478, 0);
    ball(paw, suit, 0, 0, 0, 0.212, 0.212, 0.177);
    ball(paw, suit, -s * 0.174, -0.005, 0.074, 0.09, 0.121, 0.096);
    ball(paw, pink, 0, -0.011, 0.169, 0.093, 0.069, 0.022);
    for (let i = -1; i <= 1; i++) {
      const y = -0.123 + 0.029 * Math.abs(i);
      ball(paw, suit, i * 0.119, y, 0, 0.092, 0.116, 0.128);
      ball(paw, pink, i * 0.101, y - 0.021, 0.126, 0.034, 0.04, 0.019);
    }
    limbs.push(arm, elbow, paw);
    const hip = group(body, 'Hip' + side, s * 0.3, -0.456, 0);
    hips.push(hip);
    hip.rotation.z = s * (floating ? 0.356 : 0.119);
    hip.rotation.x = floating ? (s < 0 ? -0.79 : 0.21) : -0.07;
    capsule(hip, suit, 0, -0.184, 0, 0.476, 0.659, 0.477);
    disc(hip, dark, 0, -0.298, 0, 0.24, 0.125, 'y');
    box(hip, suit, 0, -0.435, 0.062, 0.515, 0.417, 0.661, 0.183);
    box(hip, trim, 0, -0.553, 0.074, 0.546, 0.194, 0.706, 0.09);
    box(hip, dark, 0, -0.626, 0.077, 0.527, 0.105, 0.68, 0.05);
    for (let i = -1; i <= 1; i++)
      box(hip, trim, 0, -0.678, 0.073 + i * 0.176, 0.363, 0.026, 0.078, 0.012);
    box(hip, gold, 0, -0.415, 0.378, 0.21, 0.057, 0.04, 0.018);
  }
  const joints = [body, head, beacon, tail, ...eyes, ...limbs, ...hips];
  function clip(name, seconds, move) {
    return bake(name, seconds, joints, (t, a) => {
      for (const eye of eyes) eye.scale.y = blink(t, seconds);
      tail.rotation.x += 0.24 * Math.sin(a);
      beacon.scale.y += 0.21 * Math.sin(a * 3);
      head.rotation.z += 0.048 * Math.sin(a);
      body.position.y += 0.046 * (1 - Math.cos(a));
      move(a);
    });
  }
  const hello = clip('Приветствие', 3.2, (a) => {
    limbs[3].rotation.z = 1.4 + 0.081 * Math.sin(2 * a);
    limbs[4].rotation.z = 1.48 + 0.293 * Math.sin(3 * a);
    limbs[5].rotation.z = 0.17 * Math.sin(3 * a);
    head.rotation.z -= 0.09;
  });
  const drift = clip('Невесомость', 4, (a) => {
    body.rotation.z = 0.094 * Math.cos(a);
    body.position.y += 0.128 * (1 - Math.cos(a));
    hips[0].rotation.x -= 0.21 * Math.sin(a);
    hips[1].rotation.x += 0.21 * Math.sin(a);
    for (const i of [0, 3]) limbs[i].rotation.z += (i === 0 ? -1 : 1) * 0.177 * Math.sin(a);
  });
  const idle = clip('Ожидание', 3.6, (a) => {
    head.rotation.y = 0.183 * Math.sin(a);
  });
  const first = wave ? hello : floating ? drift : idle;
  const clips = [
    first,
    ...[hello, drift, idle].filter((c) => c !== first),
    clip('Прыжок', 1.8, (a) => {
      const up = Math.max(0, Math.sin(a));
      body.position.y += 0.56 * up;
      limbs[0].rotation.z -= 0.59 * up;
      limbs[3].rotation.z += 0.41 * up;
      hips[1].rotation.x -= 0.54 * up;
    }),
    clip('Вращение', 6, (a) => (body.rotation.y += a)),
  ];
  return { object, clips };
}
