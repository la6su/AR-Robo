import * as T from 'three';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
function badge(star) {
  const points = star ? 10 : 3;
  const path = new T.Shape();
  for (let i = 0; i < points; i++) {
    const a = (i * 2 * Math.PI) / points,
      r = star && i % 2 ? 0.24 : 0.5;
    path[i ? 'lineTo' : 'moveTo'](Math.sin(a) * r, Math.cos(a) * r);
  }
  path.closePath();
  const geo = new T.ExtrudeGeometry(path, {
    depth: 1,
    bevelSegments: 3,
    bevelSize: 0.02,
    bevelThickness: 0.045,
  });
  geo.center();
  geo.computeBoundingBox();
  const s = geo.boundingBox.getSize(new T.Vector3());
  return geo.scale(1 / s.x, 1 / s.y, 1 / s.z);
}

function dome() {
  const profile = [new T.Vector2(0, -0.5)];
  for (let i = 0; i <= 18; i++) {
    const a = ((i / 18) * Math.PI) / 2;
    profile.push(new T.Vector2(0.5 * Math.cos(a), Math.sin(a) - 0.5));
  }
  return new T.LatheGeometry(profile, 40);
}
function leaf(size) {
  const axis = size.indexOf(Math.max(...size));
  const g = new T.SphereGeometry(0.5, 32, 24);
  const a = g.attributes.position;
  for (let i = 0; i < a.count; i++) {
    const u = a.getComponent(i, axis) * 2;
    const k = Math.sqrt(Math.max(0, 1 - u * u));
    for (let j = 0; j < 3; j++) if (j !== axis) a.setComponent(i, j, a.getComponent(i, j) * k);
  }
  g.computeVertexNormals();
  return g;
}
export function geometryFor(p) {
  const [x, y, z] = p.size;
  let geometry;
  switch (p.shape) {
    case 'eye':
      geometry = new T.SphereGeometry(0.5, 28, 20);
      break;
    case 'leaf':
      geometry = leaf(p.size);
      break;
    case 'dome':
      geometry = dome();
      break;
    case 'wheel':
      geometry = new T.CylinderGeometry(0.5, 0.5, 1, 44).rotateX(Math.PI / 2);
      break;
    case 'smile': {
      const arc = new T.QuadraticBezierCurve3(
        new T.Vector3(-x * 0.44, y * 0.33, 0),
        new T.Vector3(0, -y * 0.86, z * 0.6),
        new T.Vector3(x * 0.44, y * 0.33, 0)
      );
      return new T.TubeGeometry(arc, 22, Math.min(x * 0.064, y * 0.18, z * 0.45), 10);
    }

    case 'triangle':
    case 'star':
      geometry = badge(p.shape === 'star');
      break;
    case 'sphere':
      geometry = new T.SphereGeometry(0.5, 32, 20);
      break;
    case 'box':
      geometry = new RoundedBoxGeometry(1, 1, 1, 3, 0.12);
      break;
    case 'capsule':
      geometry = new T.CapsuleGeometry(0.5, 1, 8, 24).scale(1, 0.5, 1);
      break;
    case 'cylinder':
      geometry = new T.CylinderGeometry(0.5, 0.5, 1, 40);
      break;
    case 'torus':
      geometry = new T.TorusGeometry(0.396, 0.104, 16, 44).scale(1, 1, 1 / 0.208);
      break;
    case 'cone':
      geometry = new T.ConeGeometry(0.5, 1, 40);
      break;
  }
  return geometry.scale(x, y, z);
}
