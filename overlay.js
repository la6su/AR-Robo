import * as THREE from './vendor/three.module.js';
import { createRobot } from './robot.js';

export function makeOverlay(canvas) {
  const override = Number(new URLSearchParams(location.search).get('renderScale'));
  const scale = [1, 1.5, 2].includes(override) ? override : Math.min(window.devicePixelRatio || 1, 1.5);
  const renderer = new THREE.WebGLRenderer({ canvas, alpha: true, antialias: true });
  const scene = new THREE.Scene(),
    camera = new THREE.PerspectiveCamera();
  const model = createRobot(THREE);
  model.matrixAutoUpdate = false;
  const light = new THREE.DirectionalLight(0xfff3dd, 2.2);
  light.position.set(-2, 3, 4);
  scene.add(model, new THREE.HemisphereLight(0xf6faff, 0xb7d2ef, 1.9), light);
  const basis = new THREE.Matrix4().makeScale(1, -1, -1);
  const local = new THREE.Matrix4().makeScale(0.08, -0.08, -0.08);
  return function draw(width, height, K, pose) {
    const w = Math.round(width * scale),
      h = Math.round(height * scale);
    if (canvas.width !== w || canvas.height !== h) renderer.setSize(w, h, false);
    const near = 0.005,
      far = 30;
    camera.projectionMatrix.makePerspective(
      (-K.cx * near) / K.fx,
      ((width - K.cx) * near) / K.fx,
      (K.cy * near) / K.fy,
      (-(height - K.cy) * near) / K.fy,
      near,
      far
    );
    camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert();
    model.visible = !!pose;
    if (pose) {
      const { R: r, t } = pose;
      // Basis change on both sides. Local robot coordinates in units of tag width.
      model.matrix
        .set(r[0], r[1], r[2], t[0], r[3], r[4], r[5], t[1], r[6], r[7], r[8], t[2], 0, 0, 0, 1)
        .premultiply(basis)
        .multiply(local);
      model.matrixWorldNeedsUpdate = true;
    }
    renderer.render(scene, camera);
  };
}
