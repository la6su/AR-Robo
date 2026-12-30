import * as T from 'three';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { bounds, dispose, toGLB } from './assets.js';
import { createRecovery, displayPeriod } from './recovery.js';

function shadow() {
  const c = document.createElement('canvas');
  c.width = c.height = 256;
  const g = c.getContext('2d'),
    grad = g.createRadialGradient(128, 128, 0, 128, 128, 128);
  grad.addColorStop(0, '#2d204d88');
  grad.addColorStop(0.4, '#37285255');
  grad.addColorStop(1, '#38295100');
  g.fillStyle = grad;
  g.fillRect(0, 0, 256, 256);
  const map = new T.CanvasTexture(c);
  map.colorSpace = T.SRGBColorSpace;
  const o = new T.Mesh(
    new T.PlaneGeometry(1, 1),
    new T.MeshBasicMaterial({ transparent: true, map, depthWrite: false, opacity: 0.66 })
  );
  o.rotation.x = -Math.PI / 2;
  return o;
}
export function createView(onTime, onPlay, onZoom) {
  const canvas = document.querySelector('#model'),
    surface = canvas.parentElement,
    stage = surface.parentElement;
  const renderer = new T.WebGLRenderer({
    canvas,
    antialias: true,
    alpha: true,
    powerPreference: 'high-performance',
  });
  renderer.toneMapping = T.NeutralToneMapping;
  renderer.toneMappingExposure = 0.815;
  const scene = new T.Scene(),
    camera = new T.OrthographicCamera(-1, 1, 1, -1, 0.01, 60),
    arCamera = new T.PerspectiveCamera();
  const env = new RoomEnvironment(),
    pmrem = new T.PMREMGenerator(renderer);
  scene.environment = pmrem.fromScene(env, 0.04).texture;
  scene.environmentIntensity = 0.43;
  env.dispose();
  pmrem.dispose();
  scene.add(new T.HemisphereLight(0xfffaff, 0xd1d3ff, 1.05));
  for (const [x, y, z, c, intensity] of [
    [-4, 6, 4, 0xfff3e5, 2.06],
    [4, 2, 4, 0xe4eeff, 0.86],
    [2, 4, -3, 0xfff6f0, 2.6],
  ]) {
    const l = new T.DirectionalLight(c, intensity);
    l.position.set(x, y, z);
    scene.add(l);
  }
  const anchor = new T.Group(),
    pivot = new T.Group(),
    offset = new T.Group(),
    shade = shadow();
  scene.add(anchor);
  anchor.matrixAutoUpdate = false;
  anchor.add(pivot, shade);
  pivot.add(offset);
  let item,
    mixer,
    action,
    duration,
    index,
    running = false,
    loop = true,
    speed = 1;
  let yaw = 0,
    pitch = 0,
    zoom = 1,
    height = 0,
    width = 0,
    depth = 0,
    arRatio = 0,
    dirty = true;
  const displayTicks = [];
  const recovery = createRecovery(),
    pose = new T.Matrix4(),
    basis = new T.Matrix4().makeScale(1, -1, -1);
  const plane = new T.Matrix4()
    .makeScale(0.03, -0.03, -0.03)
    .multiply(new T.Matrix4().makeRotationX(Math.PI / 2));
  const parallel = new T.Matrix4().makeScale(0.0195, -0.0195, -0.0195);
  let onPage = null;
  function setPlacement(value) {
    onPage = value;
    shade.visible = !onPage;
    const b = document.getElementById('placement');
    if (document.documentElement.lang === 'en') {
      b.textContent = onPage ? 'Flat' : 'Upright';
      b.title = onPage ? 'Stand Ray up' : 'Lay Ray flat';
    } else {
      b.textContent = onPage ? 'На листе' : 'На столе';
      b.title = onPage ? 'Поставить перпендикулярно листу' : 'Повернуть вдоль листа';
    }
    orient();
  }
  function layout() {
    let w = stage.clientWidth,
      h = stage.clientHeight;
    if (arRatio) {
      w = Math.min(w, h * arRatio);
      h = w / arRatio;
    }
    surface.style.width = arRatio ? w + 'px' : '';
    surface.style.height = arRatio ? h + 'px' : '';
    const scale = Math.min(devicePixelRatio, 2, 2400 / Math.max(w, h));
    renderer.setSize(Math.max(1, (w * scale) | 0), Math.max(1, (h * scale) | 0), false);
    const a = w / h;
    const span = Math.max(height + 0.13 * depth, Math.max(width, 0.74 * depth) / a, 2.55);
    const y = span / 1.425,
      x = y * a;
    Object.assign(camera, { top: y, bottom: -y, left: -x, right: x });
    camera.position.set(0, height * 0.5 + 2.25, 10);
    camera.lookAt(0, height * 0.5, 0);
    camera.updateProjectionMatrix();
    dirty = true;
  }
  function orient() {
    pivot.rotation.set(arRatio ? 0 : pitch, yaw, 0, 'YXZ');
    pivot.scale.setScalar(zoom);
    pivot.position.y = onPage ? 0 : height * 0.5 * zoom;
    shade.scale.set(Math.max(width * 0.99, 1.8) * zoom, Math.max(depth * 1.35, 1.9) * zoom, 1);
    if (!arRatio) camera.position.y = height * 0.5 * zoom + 2.25;
    dirty = true;
  }
  function changeZoom(n) {
    zoom = T.MathUtils.clamp(n, 0.35, 3.5);
    onZoom(Math.round(100 * zoom));
    orient();
  }
  function reset() {
    yaw = arRatio ? 0 : item?.id === 'sol' ? -0.09 : -0.25;
    pitch = 0;
    changeZoom(1);
  }
  let lastRender = -Infinity,
    comparison,
    intermediate,
    nextCamera = -Infinity,
    renders = 0,
    projection;
  function render() {
    renderer.render(scene, arRatio ? arCamera : camera);
    lastRender = performance.now();
    renders++;
    dirty = false;
  }
  function play(value) {
    if (value && action.time >= duration) action.reset().play();
    running = value;
    action.paused = !running;
    onPlay(running);
    dirty = true;
  }
  function repeat(v) {
    loop = v;
    action.clampWhenFinished = true;
    action.setLoop(loop ? T.LoopRepeat : T.LoopOnce, loop ? Infinity : 1);
  }
  function select(i, auto = true, t = 0) {
    action?.stop();
    index = i;
    const clip = item.clips[i];
    duration = clip.duration;
    action = mixer.clipAction(clip);
    repeat(loop);
    action.reset().play();
    action.time = t;
    play(auto);
    mixer.update(0);
    onTime(action.time, duration);
    dirty = true;
  }
  function seek(progress) {
    action.time = duration * progress;
    // Evaluate the final frame even while paused, without wrapping to zero.
    action.paused = true;
    mixer.update(0);
    action.paused = !running;
    onTime(action.time, duration);
    dirty = true;
  }
  function show(next) {
    const { size, center, extent } = bounds(next.object);
    if (item) {
      mixer.stopAllAction();
      mixer.uncacheRoot(item.object);
      offset.clear();
      dispose(item.object);
    }
    item = next;
    mixer = new T.AnimationMixer(item.object);
    action = null;
    mixer.addEventListener('finished', () => play(false));
    const k = 3.7 / extent;
    offset.scale.setScalar(k);
    offset.position.copy(center).multiplyScalar(-k);
    offset.add(item.object);
    height = size.y * k;
    width = size.x * k;
    depth = size.z * k;
    layout();
    reset();
    select(0, !matchMedia('(prefers-reduced-motion: reduce)').matches);
    render();
    window.__IMG2THREEJS_VIEWER__ = { scene: item.object };
    window.__IMG2THREEJS_READY__ = true;
  }
  // Use a studio camera for thumbnails even while the live AR projection is active.
  function preview(model = item) {
    const { size, center } = bounds(model.object);
    const ratio = 1.18,
      span = Math.max(size.y + 0.14 * size.z, size.x / ratio) * 0.565;
    const lens = new T.OrthographicCamera(
      -span * ratio,
      span * ratio,
      span,
      -span,
      0.01 * span,
      30 * span
    );
    lens.position
      .set(...(model.id === 'sol' ? [0.09, 0.225, 1] : [0.255, 0.225, 1]))
      .multiplyScalar(span * 6)
      .add(center);
    lens.lookAt(center);
    const stage = new T.Scene();
    stage.environment = scene.environment;
    stage.environmentIntensity = scene.environmentIntensity;
    for (const light of scene.children) if (light.isLight) stage.add(light.clone());
    const parent = model.object.parent;
    stage.add(model.object);
    try {
      renderer.setSize(590, 500, false);
      renderer.render(stage, lens);
      return canvas.toDataURL('image/webp', 0.94);
    } finally {
      stage.remove(model.object);
      if (parent) parent.add(model.object);
      layout();
      orient();
      if (item) render();
    }
  }
  async function exportFile() {
    const saved = { item, index, running, t: action.time };
    running = false;
    action.stop();
    try {
      return await toGLB(item);
    } finally {
      if (item === saved.item) select(saved.index, saved.running, saved.t);
    }
  }
  function snapshot(feed) {
    render();
    const c = document.createElement('canvas');
    c.width = canvas.width;
    c.height = canvas.height;
    const ctx = c.getContext('2d');
    if (arRatio) ctx.drawImage(feed, 0, 0, c.width, c.height);
    else {
      const css = getComputedStyle(stage);
      const grad = ctx.createRadialGradient(
        c.width * 0.5,
        c.height * 0.43,
        0,
        c.width * 0.5,
        c.height * 0.43,
        c.width * 0.66
      );
      grad.addColorStop(0, css.getPropertyValue('--glow').trim());
      grad.addColorStop(1, css.getPropertyValue('--base').trim());
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, c.width, c.height);
    }
    ctx.globalAlpha = arRatio ? Number(canvas.style.opacity) : 1;
    ctx.drawImage(canvas, 0, 0);
    return new Promise((resolve) => c.toBlob(resolve));
  }
  function mode(ratio, draw = true) {
    recovery.reset();
    comparison = null;
    intermediate = null;
    arRatio = ratio;
    nextCamera = -Infinity;
    setPlacement(null);
    anchor.visible = !arRatio;
    anchor.matrix.identity();
    anchor.matrixWorldNeedsUpdate = true;
    canvas.style.opacity = '1';
    layout();
    reset();
    if (draw) render();
  }
  function applyPose({ R: r, t: p }) {
    pose.set(r[0], r[1], r[2], p[0], r[3], r[4], r[5], p[1], r[6], r[7], r[8], p[2], 0, 0, 0, 1);
    // Choose once per AR session so changing the angle doesn't flip the model.
    if (onPage === null) setPlacement(Math.abs(r[8]) > 0.89);
    anchor.matrix
      .copy(pose)
      .premultiply(basis)
      .multiply(onPage ? parallel : plane);
    anchor.matrixWorldNeedsUpdate = true;
  }
  function locate(filtered, K, w, h, period) {
    intermediate = null;
    if (arRatio !== w / h) mode(w / h, false);
    // The fade can finish between camera frames.
    if (canvas.style.opacity === '0') {
      recovery.reset();
      comparison?.reset();
    }
    const now = performance.now();
    if (filtered.pose && filtered.subframe) {
      const {
        R,
        t: [x, y, z],
      } = filtered.pose;
      const [dx, dy] = filtered.subframe;
      intermediate = { pose: { R, t: [x + dx, y + dy, z] } };
      filtered = { ...filtered, pose: { R, t: [x - dx, y - dy, z] } };
    }
    const frameMs = displayPeriod(displayTicks);
    const current = recovery.update(filtered, K, now, frameMs);
    // The local A/B rig follows both recovery curves on the same display
    // clock. Only predictions differ. A measured pose includes video sync
    // and subframe offsets and must be shared verbatim by both versions.
    const other = filtered.comparison;
    if (other) {
      comparison ??= createRecovery({ resumeMotion: !other.disableResume });
      const missing = filtered.state === 'predicted' || filtered.state === 'fading';
      comparison.update(
        {
          ...filtered,
          pose: missing ? other.pose : filtered.pose,
          unbraked: other.unbraked,
          mediaTime: Object.hasOwn(other, 'mediaTime') ? other.mediaTime : filtered.mediaTime,
          confirmed: other.confirmed ?? filtered.confirmed,
          fastReturn: false,
          disableSoftBrake: other.disableSoftBrake,
          disableJerkLimit: other.disableJerkLimit ?? filtered.disableJerkLimit,
          disableMotionCompensation:
            other.disableMotionCompensation ?? filtered.disableMotionCompensation,
        },
        K,
        now,
        frameMs
      );
    } else if (comparison && filtered.state === 'provisional') comparison.update(filtered, K, now);
    anchor.visible = !!current;
    const alpha = String(filtered.alpha || 0);
    if (canvas.style.opacity !== alpha) canvas.style.opacity = alpha;
    nextCamera = now + (period || 0);
    if (anchor.visible) {
      const n = 0.005;
      if (
        !projection ||
        projection.w !== w ||
        projection.h !== h ||
        projection.fx !== K.fx ||
        projection.fy !== K.fy ||
        projection.cx !== K.cx ||
        projection.cy !== K.cy
      ) {
        projection = { ...K, w, h };
        arCamera.projectionMatrix.makePerspective(
          (-K.cx * n) / K.fx,
          ((w - K.cx) * n) / K.fx,
          (K.cy * n) / K.fy,
          (-(h - K.cy) * n) / K.fy,
          n,
          30
        );
        arCamera.projectionMatrixInverse.copy(arCamera.projectionMatrix).invert();
      }
      applyPose(current);
      // Commit the pose in the same task as the associated camera image.
      render();
      // Correction ticks may draw sooner. They must not postpone this subframe.
      if (intermediate) intermediate.due = lastRender + period * 0.2;
    }
    return renders;
  }
  new ResizeObserver(() => {
    layout();
    orient();
  }).observe(stage);
  const pointers = new Map();
  function distance() {
    const [a, b] = pointers.values();
    return Math.max(1, Math.hypot(a.x - b.x, a.y - b.y));
  }
  function rotate(dx, dy) {
    yaw += dx * 0.009;
    pitch = T.MathUtils.clamp(pitch + dy * 0.009, -1.1, 1.1);
    orient();
  }
  canvas.onpointerdown = (e) => {
    canvas.setPointerCapture(e.pointerId);
    pointers.set(e.pointerId, e);
  };
  canvas.onlostpointercapture =
    canvas.onpointerup =
    canvas.onpointercancel =
      (e) => pointers.delete(e.pointerId);
  canvas.onpointermove = (e) => {
    const prev = pointers.get(e.pointerId);
    if (!prev) return;
    const d = pointers.size === 2 ? distance() : null;
    pointers.set(e.pointerId, e);
    if (d) changeZoom((zoom * distance()) / d);
    else rotate(e.x - prev.x, e.y - prev.y);
  };
  canvas.onwheel = (e) => {
    e.preventDefault();
    changeZoom(zoom * Math.exp(-e.deltaY * 0.0012));
  };
  canvas.onkeydown = (e) => {
    const diff = { ArrowLeft: [-12, 0], ArrowRight: [12, 0], ArrowUp: [0, -12], ArrowDown: [0, 12] }[
      e.key
    ];
    if (diff) {
      e.preventDefault();
      rotate(...diff);
    }
  };
  let last = performance.now(),
    lastTime = -Infinity;
  function frame(now) {
    requestAnimationFrame(frame);
    displayTicks.push(now);
    if (displayTicks.length > 7) displayTicks.shift();
    const dt = Math.max(0, Math.min(arRatio ? 0.25 : 0.1, (now - last) / 1000));
    last = now;
    if (running) {
      mixer.update(dt * speed);
      if (!arRatio || !running || now - lastTime >= 90) {
        onTime(action.time, duration);
        lastTime = now;
      }
      if (!arRatio) dirty = true;
    }
    if (!item || (arRatio && (!anchor.visible || canvas.style.opacity === '0'))) return;
    if (arRatio && (intermediate || recovery.active || comparison?.active)) {
      const stamp = performance.now();
      const due = intermediate && stamp > intermediate.due;
      if (due || comparison?.active)
        comparison?.sample(stamp, due ? intermediate.pose : undefined, true);
      if (due || recovery.active) {
        applyPose(recovery.sample(stamp, due ? intermediate.pose : undefined, true));
        if (due) intermediate = null;
        render();
        return;
      }
    }
    // At low camera rates keep animating between observations. Never delay a
    // camera update, and avoid submitting a second draw just before one is due.
    const betweenFrames =
      arRatio && running && now - lastRender >= 30 && (nextCamera - now > 12 || now - nextCamera > 8);
    if (dirty || betweenFrames) render();
  }
  requestAnimationFrame(frame);
  return {
    show,
    reset,
    locate,
    get allowProvisional() {
      return recovery.allowProvisional && canvas.style.opacity !== '0';
    },
    get renderedPose() {
      return recovery.shown;
    },
    get comparisonPose() {
      return comparison?.shown;
    },
    get recoveryMs() {
      return recovery.duration;
    },
    get recoveryPositionMs() {
      return recovery.positionMs;
    },
    // Sampled synchronously in scene.onAfterRender, before render increments its counter.
    probeDraw: () => ({
      draw: renders + 1,
      sampledAt: recovery.sampledAt,
      frameMs: displayPeriod(displayTicks),
      target: recovery.target,
      start: recovery.startedAt,
      duration: recovery.duration,
      positionMs: recovery.positionMs,
      other: comparison?.shown,
      otherPositionMs: comparison?.positionMs,
      otherStart: comparison?.startedAt,
      otherDuration: comparison?.duration,
    }),
    switchPlacement: () => setPlacement(!onPage),
    mode,
    preview,
    exportFile,
    snapshot,
    select,
    seek,
    repeat,
    toggle: () => play(!running),
    speed: (v) => (speed = v),
    zoom: (v) => changeZoom(v === 0 ? 1 : zoom + v),
  };
}
