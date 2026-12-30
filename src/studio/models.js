import * as T from 'three';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';

const pi = Math.PI;
let idx = 0;
function group(parent, name = '', x = 0, y = 0, z = 0) {
  const g = new T.Group();
  g.name = name || 'Part' + ++idx;
  g.position.set(x, y, z);
  parent?.add(g);
  return g;
}
function enamel(color, roughness = 0.32, metalness = 0.06) {
  return new T.MeshStandardMaterial({ color, roughness, metalness });
}
function lit(c) {
  return new T.MeshBasicMaterial({ color: c, toneMapped: false });
}
function mesh(p, geo, c, x = 0, y = 0, z = 0) {
  const o = new T.Mesh(geo, c?.isMaterial ? c : enamel(c));
  o.name = 'Shape' + ++idx;
  o.position.set(x, y, z);
  p.add(o);
  return o;
}
function ball(p, c, x, y, z, w, h = w, d = w) {
  const g = new T.SphereGeometry(1, 36, 24);
  g.scale(w, h, d);
  return mesh(p, g, c, x, y, z);
}
function box(p, c, x, y, z, w, h, d, r) {
  return mesh(p, new RoundedBoxGeometry(w, h, d, 5, r), c, x, y, z);
}
function disc(p, c, x, y, z, r, h, dir = 'z', top = r) {
  const o = mesh(p, new T.CylinderGeometry(top, r, h, 52), c, x, y, z);
  if (dir === 'z') o.rotation.x = pi / 2;
  if (dir === 'x') o.rotation.z = pi / 2;
  return o;
}
function ring(p, c, x, y, z, r, a, dir = 'z') {
  const o = mesh(p, new T.TorusGeometry(r, a, 12, 56), c, x, y, z);
  if (dir === 'y') o.rotation.x = pi / 2;
  if (dir === 'x') o.rotation.y = pi / 2;
  return o;
}
function path(p, c, points, r, solid = true) {
  const g = new T.TubeGeometry(
    new T.CatmullRomCurve3(points.map((v) => new T.Vector3(...v))),
    26,
    r,
    12,
    false
  );
  const o = mesh(p, g, c);
  if (solid) {
    ball(p, c, ...points[0], r);
    ball(p, c, ...points.at(-1), r);
  }
  return o;
}
function capsule(p, c, x, y, z, w, h, d = w) {
  const g = new T.CapsuleGeometry(w / 2, Math.max(0, h - w), 8, 24);
  g.scale(1, 1, d / w);
  return mesh(p, g, c, x, y, z);
}
function face(p, y, z, sep, r, smile, base = 0x20243a) {
  for (const s of [-1, 1]) {
    ball(p, base, s * sep, y, z, r, 1.26 * r, r * 0.68);
    ball(p, lit(0xffffff), s * sep - 0.26 * r, y + 0.36 * r, z + 0.58 * r, r * 0.265);
  }
  path(
    p,
    base,
    [
      [-smile, y - smile * 0.71, z + 0.045],
      [0, y - smile * 1.14, z + 0.055],
      [smile, y - smile * 0.71, z + 0.045],
    ],
    smile * 0.132
  );
}
function star(p, c, x, y, z, r, n = 5) {
  const shape = new T.Shape();
  for (let i = 0; i < 2 * n; i++) {
    const a = (i * pi) / n,
      rr = r * (i % 2 ? 0.54 : 1);
    shape[i ? 'lineTo' : 'moveTo'](Math.sin(a) * rr, Math.cos(a) * rr);
  }
  shape.closePath();
  const t = r * 0.12;
  return mesh(
    p,
    new T.ExtrudeGeometry(shape, {
      depth: t,
      bevelEnabled: true,
      bevelThickness: t,
      bevelSize: t,
      bevelSegments: 4,
    }),
    c,
    x,
    y,
    z
  );
}

// Bake the same articulated clips used in the viewer into ordinary glTF TRS tracks.
export function bake(name, duration, parts, pose) {
  const take = parts.map((o) => [
    o,
    o.position.clone(),
    o.quaternion.clone(),
    o.scale.clone(),
    [],
    [],
    [],
  ]);
  function restore() {
    for (const [o, p, q, s] of take) {
      o.position.copy(p);
      o.quaternion.copy(q);
      o.scale.copy(s);
    }
  }
  const keys = [],
    n = Math.ceil(24 * duration);
  for (let i = 0; i <= n; i++) {
    restore();
    pose(i / n, (2 * pi * i) / n);
    keys.push((i * duration) / n);
    for (const [o, , , , p, q, s] of take) {
      p.push(...o.position.toArray());
      s.push(...o.scale.toArray());
      const v = o.quaternion.toArray();
      if (i && v.reduce((sum, a, j) => sum + a * q[q.length - 4 + j], 0) < 0)
        for (let j = 0; j < 4; j++) v[j] *= -1;
      q.push(...v);
    }
  }
  restore();
  const tracks = [];
  for (const [o, , , , p, q, s] of take) {
    for (const [type, vec, stride] of [
      ['position', p, 3],
      ['quaternion', q, 4],
      ['scale', s, 3],
    ]) {
      const init =
        type === 'position'
          ? o.position.toArray()
          : type === 'quaternion'
            ? o.quaternion.toArray()
            : o.scale.toArray();
      if (vec.every((v, i) => Math.abs(v - init[i % stride]) < 1e-6)) continue;
      tracks.push(
        type === 'quaternion'
          ? new T.QuaternionKeyframeTrack(o.name + '.' + type, keys, vec)
          : new T.VectorKeyframeTrack(o.name + '.' + type, keys, vec)
      );
    }
  }
  return new T.AnimationClip(name, duration, tracks);
}

export function blink(t, duration) {
  const n = Math.max(1, Math.round(duration / 3));
  const seconds = (Math.abs(((t * n) % 1) - 0.61) * duration) / n;
  return 0.075 + 0.925 * T.MathUtils.smoothstep(seconds, 0.018, 0.107);
}

export function easyClips(p) {
  return [
    bake('Парение', 4, [p], (_, a) => {
      p.position.y += 0.16 * (1 - Math.cos(a));
      p.rotation.z += 0.055 * Math.sin(a);
    }),
    bake('Вращение', 6, [p], (_, a) => (p.rotation.y += a)),
    bake('Прыжок', 1.8, [p], (_, a) => {
      p.position.y += 0.8 * Math.max(0, Math.sin(a));
      p.scale.y *= 1 - 0.12 * Math.max(0, -Math.cos(2 * a)) * (a > pi ? 1 : 0);
    }),
    bake('Покачивание', 3, [p], (_, a) => {
      p.rotation.z += 0.17 * Math.sin(a);
      p.rotation.y += 0.34 * Math.sin(a);
    }),
  ];
}

function bip(root) {
  const gold = enamel(0xffae19, 0.29, 0.12),
    yellow = enamel(0xffbc22, 0.26, 0.07),
    orange = enamel(0xf57212, 0.3, 0.1);
  const ivory = enamel(0xfff9ec, 0.29, 0.05),
    white = enamel(0xf7f8ff, 0.26),
    edge = enamel(0xb7bacb, 0.38, 0.16);
  const ink = enamel(0x282641, 0.42, 0.18),
    gasket = enamel(0x16192e, 0.5),
    silver = enamel(0x7d859e, 0.29, 0.55);
  const pane = enamel(0x080f22, 0.2, 0.26);
  pane.envMapIntensity = 0.44;
  const mint = lit(0x71fff9),
    rose = lit(0xff9273);
  const body = group(root, 'Bip', 0, 1.33);
  const head = group(body, 'Head', 0, 1.13, 0.08);
  head.rotation.set(0.015, -0.09, 0.105);
  // rounded yellow shell, contrasting gaskets and softly domed smoked lens
  box(head, orange, 0, 0, -0.165, 2.25, 1.545, 1.26, 0.545);
  box(head, gold, 0, 0, -0.22, 2.22, 1.515, 1.24, 0.52);
  box(head, yellow, 0, 0, 0.084, 2.32, 1.6, 1.42, 0.545);
  box(head, orange, 0, -0.015, 0.427, 2.15, 1.383, 0.87, 0.427);
  box(head, ink, 0, -0.01, 0.401, 2.118, 1.339, 0.83, 0.4);
  const glass = box(head, pane, 0, -0.007, 0.575, 2.03, 1.245, 0.718, 0.358);
  const attr = glass.geometry.attributes.position;
  for (let i = 0; i < attr.count; i++)
    attr.setZ(i, attr.getZ(i) - 0.042 * attr.getX(i) ** 2 - 0.055 * attr.getY(i) ** 2);
  glass.geometry.computeVertexNormals();
  const eyes = [];
  for (const s of [-1, 1]) {
    const ear = group(head, 'Speaker' + (s === 1 ? 'R' : 'L'), s * 1.113, -0.03, 0.004);
    disc(ear, ink, 0, 0, 0, 0.398, 0.165, 'x');
    ring(ear, gasket, 0, 0, 0, 0.379, 0.048, 'x');
    disc(ear, ivory, s * 0.09, 0, 0, 0.357, 0.133, 'x');
    ring(ear, ivory, s * 0.149, 0, 0, 0.295, 0.06, 'x');
    disc(ear, orange, s * 0.161, 0, 0, 0.265, 0.037, 'x');
    ball(ear, yellow, s * 0.18, 0, 0, 0.068, 0.241, 0.241);
    ring(ear, ivory, s * 0.239, 0, 0, 0.087, 0.015, 'x');
    // eye capsules, lower cheek lights and tiny LED clusters
    const eye = group(head, s === 1 ? 'RightEye' : 'LeftEye', s * 0.392, 0.049, 0.933);
    eyes.push(eye);
    capsule(eye, lit(0x19cdc9), 0, 0, -0.001, 0.205, 0.405, 0.055);
    capsule(eye, mint, 0, 0.012, 0.013, 0.175, 0.369, 0.05);
    for (let i = 0; i < 3; i++)
      ball(head, rose, s * (0.528 + i * 0.066), -0.205, 0.924 - i * 0.007, 0.024, 0.021, 0.015);
    for (let i = 0; i < 3; i++)
      capsule(head, ink, s * 1.154, 0.1 - i * 0.075, -0.423, 0.025, 0.085, 0.025).rotation.x = pi / 2;
  }
  path(
    head,
    mint,
    [
      [-0.128, -0.139, 0.94],
      [-0.074, -0.193, 0.94],
      [0, -0.211, 0.94],
      [0.076, -0.193, 0.94],
      [0.128, -0.139, 0.94],
    ],
    0.027
  );
  const antenna = group(head, 'Signal', -0.43, 0.746, -0.06);
  antenna.rotation.z = 0.27;
  disc(antenna, orange, 0, 0.045, 0, 0.146, 0.1, 'y', 0.122);
  disc(antenna, ink, 0, 0.1, 0, 0.1, 0.07, 'y');
  capsule(antenna, silver, 0, 0.25, 0, 0.08, 0.37);
  ball(antenna, orange, 0, 0.452, 0, 0.168);
  ball(antenna, yellow, 0, 0.478, 0.003, 0.164);
  // torso, collar, inset chest badge
  disc(body, ink, 0, 0.368, 0, 0.36, 0.25, 'y');
  ring(body, edge, 0, 0.319, 0, 0.36, 0.044, 'y');
  box(body, gold, 0, -0.035, -0.345, 1.27, 0.854, 0.7, 0.27);
  box(body, ivory, 0, -0.005, 0, 1.21, 0.983, 1.034, 0.39);
  box(body, ink, 0, -0.441, 0, 0.948, 0.235, 0.787, 0.112);
  box(body, edge, 0, 0.005, 0.487, 0.555, 0.38, 0.117, 0.056);
  box(body, gasket, 0, 0.014, 0.512, 0.501, 0.333, 0.132, 0.066);
  for (let i = -1; i <= 1; i++)
    capsule(body, i === 1 ? lit(0x448290) : mint, i * 0.101, 0.012, 0.582, 0.058, 0.151, 0.02);
  for (const side of [-1, 1]) {
    for (let i = 0; i < 2; i++)
      ball(body, silver, side * (0.35 + 0.068 * i), -0.27, 0.49 - i * 0.014, 0.02);
  }
  const limbs = [],
    hips = [];
  for (const s of [-1, 1]) {
    const arm = group(body, s === 1 ? 'WaveArm' : 'Shoulder', s * 0.56, 0.156, 0);
    limbs.push(arm);
    arm.rotation.z = s === 1 ? 1.66 : -0.76;
    arm.rotation.x = s === 1 ? 0.22 : -0.24;
    ball(arm, ink, 0, 0, 0, 0.216);
    capsule(arm, ivory, 0, s === 1 ? -0.309 : -0.231, 0, 0.343, s === 1 ? 0.654 : 0.538);
    disc(arm, orange, 0, -0.31, 0, 0.177, 0.058, 'y');
    const elbow = group(arm, s === 1 ? 'ElbowR' : 'ElbowL', 0, s === 1 ? -0.63 : -0.488, 0);
    limbs.push(elbow);
    elbow.rotation.z = s === 1 ? 0.72 : 0.24;
    elbow.rotation.x = -0.36;
    ball(elbow, gasket, 0, 0, 0, 0.176);
    disc(elbow, silver, 0, 0, 0.11, 0.094, 0.1);
    capsule(elbow, white, 0, -0.237, 0, 0.396, 0.528);
    disc(elbow, orange, 0, -0.395, 0, 0.186, 0.088, 'y');
    ring(elbow, gold, 0, -0.431, 0, 0.17, 0.034, 'y');
    const palm = group(elbow, s === 1 ? 'PalmR' : 'PalmL', 0, -0.59, 0);
    limbs.push(palm);
    palm.rotation.z = s === 1 ? 0.54 : -0.25;
    ball(palm, ink, 0, 0, 0, 0.204, 0.169, 0.133);
    for (let j = -1; j <= 1; j++) {
      const h = s === 1 ? 0.25 : 0.12;
      capsule(
        palm,
        ink,
        j * 0.133,
        -h * 0.764 - 0.022,
        0.049,
        0.127,
        h + 0.065 - 0.035 * Math.abs(j)
      ).rotation.z = j * 0.165;
    }
    capsule(palm, ink, s * 0.178, -0.035, 0.119, 0.129, 0.232).rotation.z = s * 0.74;
    ball(palm, gold, 0, 0, 0.13, 0.074, 0.068, 0.015);
    const hip = group(body, s === 1 ? 'HipR' : 'HipL', s * 0.292, -0.465, 0);
    hips.push(hip);
    hip.rotation.z = s * 0.26;
    hip.rotation.x = s === 1 ? 0.27 : -0.68;
    capsule(hip, ink, 0, -0.161, 0, 0.281, 0.48);
    disc(hip, silver, 0, -0.23, 0, 0.153, 0.092, 'y');
    box(hip, ivory, 0, -0.46, 0.032, 0.462, 0.512, 0.537, 0.19);
    box(hip, gold, 0, -0.561, 0.12, 0.485, 0.32, 0.704, 0.131);
    box(hip, orange, 0, -0.674, 0.107, 0.495, 0.14, 0.7, 0.065);
    box(hip, gasket, 0, -0.739, 0.103, 0.48, 0.116, 0.681, 0.056);
    for (let j = -1; j <= 1; j++) box(hip, ink, 0, -0.797, 0.11 + j * 0.15, 0.35, 0.028, 0.071, 0.012);
  }
  const parts = [body, head, antenna, ...eyes, ...limbs, ...hips];
  function action(name, length, fn) {
    return bake(name, length, parts, (t, a) => {
      body.position.y += 0.07 + 0.075 * Math.sin(a);
      head.rotation.y += 0.105 * Math.sin(a);
      antenna.rotation.z += 0.075 * Math.sin(a * 2);
      for (const e of eyes) e.scale.y = 1 - 0.94 * Math.max(0, 1 - Math.abs(t - 0.76) * 47);
      fn(t, a);
    });
  }
  return [
    action('Приветствие', 3.2, (t, a) => {
      limbs[4].rotation.z += 0.22 * Math.sin(a * 3);
      limbs[5].rotation.z += 0.24 * Math.sin(a * 3 - 0.4);
      limbs[0].rotation.z -= 0.105 * Math.sin(a);
      hips[0].rotation.x -= 0.21 * Math.sin(a);
      head.rotation.z += 0.049 * Math.sin(a);
    }),
    action('Ожидание', 4, (t, a) => {
      limbs[3].rotation.z = 0.554 + 0.096 * Math.sin(a);
      limbs[4].rotation.z = -0.42;
      hips[0].rotation.x = -0.19;
      head.rotation.z += 0.098 * Math.cos(a);
    }),
    action('Танец', 2.4, (t, a) => {
      body.rotation.z = 0.19 * Math.sin(2 * a);
      body.position.x = 0.17 * Math.sin(2 * a);
      body.position.y += 0.125 * Math.sin(a * 4);
      head.rotation.z -= 0.21 * Math.sin(a * 2);
      limbs[0].rotation.z = -1.24 - 0.34 * Math.cos(2 * a);
      limbs[1].rotation.z = -1 - 0.62 * Math.cos(2 * a);
      limbs[4].rotation.z -= 0.6 * Math.cos(2 * a);
      hips[0].rotation.x = 0.67 * Math.sin(2 * a);
      hips[1].rotation.x = -0.67 * Math.sin(2 * a);
    }),
    action('Прыжок', 1.8, (t, a) => {
      const j = Math.sin(a / 2) ** 6;
      body.position.y += 0.61 * j - 0.108 * Math.sin(a * 2);
      hips[1].rotation.x -= 0.98 * j;
      hips[0].rotation.x += 0.6 * j;
      limbs[0].rotation.z -= 1.4 * j;
      limbs[4].rotation.z -= 0.31 * j;
      head.rotation.x -= 0.13 * j;
    }),
    action('Вращение', 4, (t, a) => {
      body.rotation.y = a;
      limbs[0].rotation.z = -1.27;
      limbs[4].rotation.z = 0.15;
    }),
  ];
}
function rocket(o) {
  const red = 0xff4c35,
    cream = 0xfff5e1,
    blue = 0x20305d,
    ice = 0x53c7fb;
  ball(o, cream, 0, 1.98, 0, 0.91, 1.61, 0.91);
  const points = [
    [0.809, 2.7],
    [0.78, 2.81],
    [0.65, 3.04],
    [0.48, 3.27],
    [0.26, 3.5],
    [0.09, 3.62],
    [0, 3.65],
  ].map((v) => new T.Vector2(...v));
  mesh(o, new T.LatheGeometry(points, 48), red);
  ring(o, red, 0, 2.69, 0, 0.811, 0.037, 'y');
  ring(o, red, 0, 1.125, 0, 0.77, 0.072, 'y');
  disc(o, blue, 0, 0.69, 0, 0.47, 0.351, 'y', 0.565);
  disc(o, 0xfdbc45, 0, 0.48, 0, 0.494, 0.131, 'y');
  for (let i = 0; i < 3; i++) {
    const fin = group(o, 'Fin' + i);
    fin.rotation.y = (i * 2 * pi) / 3 + pi;
    const f = ball(fin, red, 0, 0.905, 0.827, 0.19, 0.766, 0.331);
    f.rotation.x = -0.345;
    ball(fin, blue, 0, 0.24, 1.065, 0.169, 0.108, 0.188);
  }
  ring(o, blue, 0, 2.082, 0.85, 0.41, 0.091);
  ring(o, 0xffcb63, 0, 2.082, 0.934, 0.37, 0.036);
  ball(o, ice, 0, 2.082, 0.9, 0.354, 0.354, 0.112);
  ball(o, lit(0xffffff), -0.126, 2.22, 1, 0.082, 0.054, 0.021);
  ball(o, 0xff8a30, 0, 0.262, 0, 0.26, 0.41, 0.26);
  o.rotation.z = -0.29;
}

function whale(o) {
  const c = 0x43c1ec,
    b = 0x2280d6,
    milk = 0xfffee9;
  ball(o, c, 0, 1.39, 0, 1.41, 1.139, 1.46);
  ball(o, milk, 0, 1.006, 0.136, 1.309, 0.815, 1.364);
  for (const s of [-1, 1]) {
    const fin = ball(o, b, s * 1.306, 1.012, 0.067, 0.65, 0.182, 0.393);
    fin.rotation.z = s * 0.32;
    fin.rotation.y = s * 0.38;
    const eye = ball(o, 0x1c244b, s * 0.656, 1.45, 1.29, 0.108, 0.139, 0.108);
    ball(o, lit(0xffffff), s * 0.656 - 0.027, 1.485, 1.38, 0.032);
    ball(o, 0xff9991, s * 0.84, 1.245, 1.164, 0.132, 0.065, 0.044).rotation.y = s * 0.71;
  }
  path(
    o,
    0x141d44,
    [
      [-0.183, 1.31, 1.431],
      [0, 1.205, 1.463],
      [0.183, 1.31, 1.431],
    ],
    0.031
  );
  ball(o, c, 0, 1.434, -1.05, 0.829, 0.722, 1.26).rotation.x = 0.31;
  for (const s of [-1, 1])
    ball(o, c, s * 0.424, 2.011, -2.015, 0.643, 0.202, 0.392).rotation.z = s * 0.64;
  for (const [x, y, z, r] of [
    [-0.48, 2.965, 0.11, 0.155],
    [0.294, 3.45, 0.12, 0.19],
    [-0.116, 3.205, -0.116, 0.122],
  ]) {
    ball(o, 0x70daff, x, y, z, r);
    ball(o, lit(0xffffff), x - r * 0.26, y + r * 0.4, z + r * 0.86, r * 0.23);
  }
  ring(o, b, 0, 2.51, 0.02, 0.146, 0.034, 'y');
  o.rotation.y = -0.44;
}
function shroom(o) {
  const brick = 0xff5641,
    cream = 0xffe6af,
    bark = 0x884433,
    leaf = 0x42ae6c;
  ball(o, 0x73c967, 0, 0.23, 0, 1.611, 0.32, 1.429);
  ball(o, cream, 0, 1.025, 0, 1.034, 1.278, 1.02);
  ball(o, 0xffb779, 0, 1.848, 0, 1.561, 0.252, 1.579);
  const points = [
    [0, 1.725],
    [1.12, 1.724],
    [1.57, 1.797],
    [1.696, 1.995],
    [1.653, 2.168],
    [1.305, 2.602],
    [0.88, 2.994],
    [0.545, 3.22],
    [0.215, 3.315],
    [0, 3.32],
  ].map((a) => new T.Vector2(...a));
  mesh(o, new T.LatheGeometry(points, 64), brick);
  for (let i = 0; i < 11; i++) {
    const a = i * 2.399,
      y = i % 2 ? 2.283 : 2.86,
      r = i % 2 ? 1.569 : 1.04;
    const spot = group(o, 'Spot' + i, Math.sin(a) * r, y, Math.cos(a) * r);
    spot.rotation.y = a;
    ball(spot, 0xfff2d5, 0, 0, 0, 0.223, 0.222, 0.056).rotation.x = -0.68;
  }
  capsule(o, bark, 0, 0.811, 1.01, 0.726, 1.066, 0.294);
  capsule(o, 0xc56e35, 0, 0.802, 1.073, 0.601, 0.941, 0.266);
  ball(o, 0xffba39, 0.159, 0.821, 1.219, 0.071);
  for (const s of [-1, 1]) {
    const window = group(o, s < 0 ? 'West' : 'East', s * 0.777, 1.214, 0.663);
    window.rotation.y = s * 0.87;
    disc(window, 0xffb54a, 0, 0, 0, 0.249, 0.144);
    ring(window, bark, 0, 0, 0.073, 0.245, 0.044);
    box(window, bark, 0, 0, 0.09, 0.033, 0.46, 0.025, 0.01);
    box(window, bark, 0, 0, 0.09, 0.46, 0.033, 0.025, 0.01);
    for (let j = 0; j < 4; j++)
      ball(o, leaf, s * (0.727 + 0.172 * j), 0.49, 0.806 - 0.104 * j, 0.252, 0.32 - j * 0.025, 0.213);
  }
  for (let i = 0; i < 10; i++) {
    let a = i * 1.76;
    ball(o, 0xffeb83, Math.sin(a) * 1.31, 0.445, Math.cos(a) * 1.081, 0.072);
  }
}
function cat(o) {
  const c = 0x9c80f4,
    l = 0xd6c6ff,
    b = 0x382453,
    pink = 0xff93ad;
  ball(o, c, 0, 1, 0, 0.887, 0.889, 0.76);
  ball(o, l, 0, 0.824, 0.395, 0.648, 0.62, 0.44);
  box(o, c, 0, 2, 0.07, 2.421, 1.67, 1.76, 0.821);
  for (const s of [-1, 1]) {
    const ear = group(o, s === 1 ? 'R' : 'L', s * 0.762, 2.723, -0.032);
    ear.rotation.z = -s * 0.32;
    disc(ear, c, 0, 0, 0, 0.454, 1.001, 'y', 0.089);
    ball(ear, c, 0, 0.5, 0, 0.089);
    ball(ear, pink, 0, -0.025, 0.191, 0.191, 0.348, 0.124).rotation.x = -0.24;
    ball(o, c, s * 0.56, 0.35, 0.404, 0.386, 0.333, 0.421);
    ball(o, l, s * 0.56, 0.355, 0.643, 0.294, 0.218, 0.2);
    capsule(o, c, s * 0.772, 1.011, 0.477, 0.44, 0.715).rotation.z = s * 0.466;
    ball(o, pink, s * 0.732, 1.814, 0.91, 0.138, 0.062, 0.025).rotation.y = 0.45 * s;
  }
  face(o, 2.114, 0.947, 0.455, 0.121, 0.149, b);
  ball(o, pink, 0, 1.991, 1.023, 0.074, 0.047, 0.044);
  path(
    o,
    c,
    [
      [0.5, 0.683, -0.336],
      [1.242, 0.666, -0.387],
      [1.517, 0.978, -0.469],
      [1.443, 1.354, -0.41],
    ],
    0.162
  );
  star(o, 0xffc72d, 0, 1.127, 0.879, 0.17);
}
function orbit(o) {
  const g = group(o, 'Planet', 0, 1.57, 0);
  g.rotation.z = 0.357;
  ball(g, 0xff9644, 0, 0, 0, 1.196);
  for (const [y, c, thickness] of [
    [0.62, 0xffba56, 0.12],
    [0.36, 0xee784a, 0.074],
    [-0.266, 0xffca64, 0.19],
    [-0.53, 0xffb852, 0.092],
  ]) {
    const r = Math.sqrt(1.196 ** 2 - y ** 2);
    ring(g, c, 0, y, 0, r - 0.026, thickness, 'y');
  }
  for (const [r, h, c] of [
    [1.63, 0.151, 0x8982fa],
    [1.866, 0.07, 0xffede1],
    [2.034, 0.058, 0xde8bfe],
  ])
    ring(g, c, 0, 0, 0, r, h, 'y');
  for (const [x, y, z, r, c] of [
    [-1.6, 0.356, 0.394, 0.255, 0xffc247],
    [1.39, -0.61, -0.58, 0.346, 0x665bd6],
    [1.24, 1.42, 0.046, 0.16, 0x95c6fd],
  ]) {
    ball(g, c, x, y, z, r);
  }
  for (const [x, y] of [
    [-0.985, 1.645],
    [1.014, -1.243],
  ])
    star(g, 0xffd21d, x, y, 0, 0.154, 4);
  g.rotation.x = 0.175;
}
export const examples = [
  ['bip', 'Бип', '#e7e2ff', bip],
  ['luna', 'Луна', '#f6e2f6', cat],
  ['cosmo', 'Ракета', '#ffead9', rocket],
  ['blue', 'Китёнок', '#d7efff', whale],
  ['forest', 'Грибной дом', '#e2f2d9', shroom],
  ['sol', 'Сатурн', '#e8e5ff', orbit],
];
export function buildExample(id) {
  idx = 0;
  const [, name, color, build] = examples.find(([key]) => key === id);
  const object = group(null, 'Lumo');
  const pivot = group(object, 'Motion');
  const details = group(pivot, 'Design');
  const clips = build(details) || easyClips(pivot);
  return { object, clips, name, color, id };
}

// Shared geometry builders for articulated characters.
export { group, enamel, lit, mesh, disc, ring, path, capsule, star };
