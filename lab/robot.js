// Coordinates are in hundredths of the marker width, with +Z toward the viewer.
export function createRobot(THREE) {
  const robot = new THREE.Group();
  robot.name = 'Orbiter';

  const ceramic = 0xfff8ec,
    edge = 0xc3d3de,
    orange = 0xff6419;
  const joint = 0x233349,
    rubber = 0x122238,
    aqua = 0x4effef;
  const shell = new THREE.MeshPhongMaterial({ vertexColors: true, shininess: 28, specular: 0x303030 });
  const glass = new THREE.MeshPhongMaterial({ vertexColors: true, shininess: 62, specular: 0x354858 });
  const glow = new THREE.MeshBasicMaterial({ vertexColors: true, toneMapped: false });

  // Bake transforms and colors into three indexed meshes. No per-part draw calls.
  const batches = new Map();
  const at = (x, y, z, angle = 0) => new THREE.Matrix4().makeRotationZ(angle).setPosition(x, y, z);
  function part(geometry, tint, transform, material = shell) {
    if (!batches.has(material))
      batches.set(material, { positions: [], normals: [], colors: [], indices: [] });
    const b = batches.get(material);
    const base = b.positions.length / 3;
    geometry.applyMatrix4(transform);
    const { position, normal } = geometry.attributes;
    const color = new THREE.Color(tint);
    for (let i = 0; i < position.count; i++) {
      b.positions.push(position.getX(i) / 100, position.getY(i) / 100, position.getZ(i) / 100);
      b.normals.push(normal.getX(i), normal.getY(i), normal.getZ(i));
      b.colors.push(color.r, color.g, color.b);
    }
    for (const index of geometry.index.array) b.indices.push(base + index);
    geometry.dispose();
  }

  // Project each face grid onto a rounded cuboid with flat center panels.
  function roundBox(w, h, d, radius, steps = 2) {
    const count = 2 * steps + 1;
    const g = new THREE.BoxGeometry(1, 1, 1, count, count, count);
    const { position, normal } = g.attributes;
    const v = new THREE.Vector3(),
      n = new THREE.Vector3();
    const core = new THREE.Vector3(w / 2 - radius, h / 2 - radius, d / 2 - radius);
    const bevel = (x) => Math.sign(x) * Math.max(0, Math.abs(x) * 2 * count - 1);
    for (let i = 0; i < position.count; i++) {
      v.fromBufferAttribute(position, i);
      n.set(bevel(v.x), bevel(v.y), bevel(v.z)).normalize();
      v.set(Math.sign(v.x), Math.sign(v.y), Math.sign(v.z)).multiply(core).addScaledVector(n, radius);
      position.setXYZ(i, v.x, v.y, v.z);
      normal.setXYZ(i, n.x, n.y, n.z);
    }
    return g;
  }
  const ball = (x, y, z) => new THREE.SphereGeometry(1, 16, 10).scale(x, y, z);
  const pill = (length, width) => new THREE.CapsuleGeometry(width / 2, length - width, 4, 12);

  // Backpack, neck, torso and instrument panel.
  part(roundBox(35, 18, 11, 4), orange, at(0, -13, 6, 0.08));
  part(pill(16, 9), rubber, at(-1, -3, 17));
  part(roundBox(21, 10, 14, 4), joint, at(1, -23, 16, 0.08));
  part(roundBox(29, 22, 21, 8, 3), ceramic, at(0, -14, 17, 0.08));
  const chest = at(0, -14, 27, 0.08);
  part(roundBox(13, 8, 4, 2), joint, chest);
  for (let i = -1; i <= 1; i++) {
    part(
      pill(4.2, 1.8),
      i < 1 ? aqua : 0x537283,
      chest.clone().multiply(at(i * 3.1, 0, 2, -0.22)),
      glow
    );
  }

  // Free-floating boots, kicked out at different angles.
  for (const side of [-1, 1]) {
    const leg = at(7 * side, -24, 16, side < 0 ? -0.42 : 0.87);
    const local = (...args) => leg.clone().multiply(at(...args));
    part(pill(18, 8), joint, local(0, -6.5, 0));
    part(roundBox(11, 8, 12, 3.5), edge, local(0, -6.5, 0));
    part(roundBox(13, 5, 15, 2.4), orange, local(0, -10.3, 1.6));
    part(roundBox(14, 4, 17, 2), rubber, local(side, -18, 3));
    part(roundBox(14, 7.5, 17, 3.7), ceramic, local(side, -14.2, 3));
  }

  // Trailing arm and a raised glove.
  part(pill(24, 9), joint, at(-20, -14, 15, -0.96));
  part(pill(13, 11), ceramic, at(-20, -14, 16, -0.96));
  part(roundBox(16, 11, 11, 4.8), ceramic, at(-30, -19, 18, 0.18));
  part(roundBox(5, 11.6, 12, 2.4), orange, at(-35, -20, 18, 0.18));
  part(ball(5.5, 5, 5), joint, at(-40, -20.5, 18));
  part(ball(2.7, 3.7, 3), joint, at(-39, -17.5, 21, 0.45));
  part(pill(22, 10), joint, at(21, -11, 16, 1.47));
  part(pill(14, 11), ceramic, at(20, -11, 16, 1.47));
  part(ball(5.7, 5.7, 5.7), joint, at(29, -11, 16));
  part(roundBox(11, 16, 11, 4.8), ceramic, at(33, -5, 18, -0.56));
  part(roundBox(13, 5, 12, 2.3), orange, at(36, 0, 19, -0.4));
  const wave = at(38, 6.5, 20, -0.21);
  part(roundBox(11, 11, 8, 3.9), joint, wave);
  for (let i = -1; i <= 1; i++) {
    part(pill(9 - Math.abs(i) * 1.5, 3.5), joint, wave.clone().multiply(at(i * 3.9, 5.6, 0, -i * 0.13)));
  }
  part(pill(8, 4), joint, wave.clone().multiply(at(-5.4, 1.4, 2, 0.7)));
  part(ball(2.4, 2.4, 1), orange, wave.clone().multiply(at(0, 0, 3.8)));

  // Tilted helmet. The face lights remain legible under any environment light.
  const head = at(-3, 15.5, 21, 0.09);
  const face = (...args) => head.clone().multiply(at(...args));
  part(pill(14, 2.6), joint, face(-10, 20.5, -1, 0.36));
  part(ball(4.2, 4.2, 4.2), orange, face(-12.2, 26.4, -1));
  for (const side of [-1, 1]) {
    part(roundBox(9, 18, 16, 4.4), joint, face(side * 24, 0, -1));
    part(roundBox(8, 15, 15, 3.9), orange, face(side * 26, 0, -1));
  }
  part(roundBox(51, 35, 25, 12, 5), ceramic, head);
  part(roundBox(43, 26, 16, 8, 5), 0x0d2036, face(0, 0, 8.6), glass);
  for (const side of [-1, 1]) {
    part(pill(8.7, 4).scale(1, 1, 0.4), aqua, face(side * 8.6, 1.3, 16.65), glow);
    part(pill(3.9, 1.65), 0xff9865, face(side * 14, -4, 16.55, Math.PI / 2), glow);
  }
  const arc = Math.PI * 0.66;
  part(
    new THREE.TorusGeometry(3.6, 0.82, 8, 16, arc),
    aqua,
    face(0, -2, 16.65, -(Math.PI + arc) / 2),
    glow
  );

  for (const [material, b] of batches) {
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(b.positions, 3));
    geometry.setAttribute('normal', new THREE.Float32BufferAttribute(b.normals, 3));
    geometry.setAttribute('color', new THREE.Float32BufferAttribute(b.colors, 3));
    geometry.setIndex(b.indices);
    robot.add(new THREE.Mesh(geometry, material));
  }
  return robot;
}
