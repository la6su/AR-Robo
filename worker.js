import { cameraIntrinsics, createTracker, intrinsics } from './tracker.js';
import { bits } from './fixtures.js';
import { createFrameReader } from './frame-luma.js';
import { createMarkerFlow } from './flow.js';

// A virtual camera feeds a projected print to the real detector. The pose is never
// passed into the tracker. Draw contiguous white runs over a solid black quad.
function demo(ctx, K, time, size, scenario, elapsed) {
  const { width: w, height: h } = ctx.canvas;
  const { sin, cos } = Math,
    t = time / 1000;
  ctx.fillStyle = '#20262c';
  ctx.fillRect(0, 0, w, h);
  ctx.strokeStyle = '#30373f';
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (let x = 0; x < w; x += 32) {
    ctx.moveTo(x + 0.5, 0);
    ctx.lineTo(x + 0.5, h);
  }
  for (let y = 0; y < h; y += 32) {
    ctx.moveTo(0, y + 0.5);
    ctx.lineTo(w, y + 0.5);
  }
  ctx.stroke();
  let a = 0.35 * sin(0.75 * t),
    b = 0.28 * cos(0.46 * t),
    c = -0.19 + 0.18 * sin(0.64 * t);
  let u = 58 * sin(0.86 * t),
    v = 16 * sin(1.35 * t);
  if (scenario === 'arc') {
    // Simulate a desk marker seen from a shallow orbit. Only pixels go to the tracker.
    a = 0.19 * sin(0.7 * t);
    b = -0.84 + 0.07 * cos(0.62 * t);
    c = 0.18 * cos(0.45 * t);
    u *= 0.43;
    v = 32 + 5 * sin(t);
  }
  if (scenario === 'forma') {
    // A repeatable desk view for comparing clips. The pose still comes from pixel detection.
    a = 0.16;
    b = -0.88;
    c = 0;
    u = 0;
    v = 16;
  }
  if (scenario === 'edge') {
    const k = Math.max(0, Math.min(1, elapsed / 930, (2200 - elapsed) / 930));
    const s = k * k * (3 - 2 * k);
    u += (w / 2 - u) * s;
    a *= 1 - s;
    b *= 1 - s;
    c *= 1 - s;
  }
  function point(i, j) {
    const x = ((i - 4) * size) / 8,
      y = ((j - 4) * size) / 8;
    const dx = x * cos(a) + y * sin(a) * sin(b),
      dy = y * cos(b);
    const scale = 1 / (1 + (-x * sin(a) + y * cos(a) * sin(b)) / K.fx);
    return [
      K.cx + scale * (u + dx * cos(c) - dy * sin(c)),
      K.cy + scale * (v + dy * cos(c) + dx * sin(c)),
    ];
  }
  function quad(x, y, x1, y1, color) {
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.moveTo(...point(x, y));
    ctx.lineTo(...point(x1, y));
    ctx.lineTo(...point(x1, y1));
    ctx.lineTo(...point(x, y1));
    ctx.closePath();
    ctx.fill();
  }
  ctx.shadowBlur = 22;
  ctx.shadowColor = '#080c1080';
  ctx.shadowOffsetY = 12;
  quad(-1, -1, 9, 9, '#fbfaf6');
  ctx.shadowBlur = 0;
  ctx.shadowOffsetY = 0;
  quad(0, 0, 8, 8, '#111417');
  bits.forEach((row, y) => {
    for (const match of row.matchAll(/0+/g))
      quad(match.index, y, match.index + match[0].length, y + 1, '#fbfaf6');
  });
  // Cover pixels before running the detector, with no visibility hint to the tracker.
  if (scenario === 'half' && elapsed < 600) {
    ctx.save();
    ctx.translate(K.cx + u, K.cy + v);
    ctx.scale(size / 100, size / 100);
    ctx.fillStyle = '#a49d92';
    ctx.beginPath();
    ctx.roundRect(2, -69, 83, 150, 18);
    ctx.fill();
    ctx.restore();
  }
  if ((scenario === 'short' && elapsed < 100) || (scenario === 'long' && elapsed < 1000)) {
    ctx.save();
    ctx.translate(K.cx + u, K.cy + v);
    ctx.scale(size / 100, size / 100);
    ctx.fillStyle = '#a49d92';
    ctx.beginPath();
    ctx.roundRect(-42, -20, 85, 110, 24);
    for (let i = 0; i < 4; i++) ctx.roundRect(-40 + i * 21, -58 - Math.sin(i) * 13, 18, 76, 9);
    ctx.fill();
    ctx.restore();
  }
}

const readFrame = createFrameReader();
const flow = createMarkerFlow(0.08);
let baseline,
  directCanvas,
  observeScreen,
  tracker,
  ctx,
  generation = -1;
createTracker()
  .then(async (t) => {
    tracker = t;
    const query = new URL(self.location.href).searchParams;
    if (query.has('optical')) ({ observeScreen } = await import('./optical.js'));
    if (query.has('compareResolution')) {
      baseline = await createTracker({ adaptiveResolution: false });
    }
    postMessage({ ready: true });
  })
  .catch((e) => postMessage({ error: String(e) }));

self.onmessage = async ({ data }) => {
  const { bitmap, mode, size, time, epoch, start, frameId, captureMs, path } = data;
  const enter = performance.now();
  try {
    if (generation !== epoch) {
      tracker.reset();
      flow.reset();
      baseline?.reset();
      generation = epoch;
    }
    const w = bitmap?.displayWidth ?? bitmap?.width ?? 640;
    const h = bitmap?.displayHeight ?? bitmap?.height ?? 480;
    const scale = Math.min(1, 800 / Math.max(w, h));
    const width = Math.round(w * scale),
      height = Math.round(h * scale);
    const timings = { format: bitmap?.format ?? null };
    const copyStart = performance.now();
    const luma = data.direct && bitmap ? await readFrame(bitmap, width, height, timings) : null;
    timings.nativeMs = performance.now() - copyStart;
    timings.input = luma?.method || 'canvas';
    const direct = !!luma;
    const native = !!bitmap && data.native === true;
    const returnFrame = direct && data.returnFrame && !native;
    if (
      !returnFrame &&
      !(native && direct) &&
      (!ctx || directCanvas !== direct || width !== ctx.canvas.width || height !== ctx.canvas.height)
    ) {
      directCanvas = direct;
      ctx = new OffscreenCanvas(width, height).getContext('2d', {
        alpha: false,
        willReadFrequently: !direct,
      });
    }
    const K = bitmap
      ? cameraIntrinsics(width, height, data.intrinsics)
      : { ...intrinsics(width, height, 550), source: 'demo' };
    const drawStart = performance.now();
    if (native && direct) timings.poseOnly = true;
    else if (returnFrame) timings.returnFrame = true;
    else if (bitmap) ctx.drawImage(bitmap, 0, 0, width, height);
    else demo(ctx, K, time, size, data.scenario, data.elapsed);
    // On the optical bench the live preview contains another copy of ID 0.
    // Exclude its panel from acquisition, never from the optical measurements.
    const excludeFromX = observeScreen && data.optical?.[0]?.layers ? data.optical[1].x : undefined;
    const t0 = performance.now();
    const enabled = native && direct && data.flow === true;
    let provisional;
    if (enabled) {
      provisional = flow.follow(luma.plane, K, start);
      timings.flowSearchMs = performance.now() - t0;
      if (provisional) {
        // The intermediate display update does not complete the capture,
        // modify the detector or advance its hold timer.
        postMessage({ provisional, K, width, height, epoch, start, frameId });
      }
    } else flow.reset();
    const result = tracker.track(
      { width, height, context: ctx, luma, partial: data.partial, start, excludeFromX },
      mode,
      K,
      timings
    );
    if (enabled) {
      const before = performance.now();
      flow.observe(luma.plane, result.hit, K, start);
      timings.flowMs = timings.flowSearchMs + performance.now() - before;
      if (provisional && !result.hit && !result.partial && !timings.otherId)
        result.partial = { ...provisional, flow: true };
    }
    const t1 = performance.now();
    if (observeScreen && data.optical) {
      timings.optical = observeScreen(ctx, data.optical, luma);
      timings.probeMs = performance.now() - t1;
    }
    if (baseline) {
      const other = baseline.track(
        { width, height, context: ctx, luma, partial: data.partial, start },
        mode,
        K
      );
      result.baseline = {
        hit: !!other.hit,
        partial: !!other.partial,
        q: other.q,
        ms: performance.now() - t1,
      };
    }
    const image = native ? null : returnFrame ? bitmap : ctx.canvas.transferToImageBitmap();
    const end = performance.now();
    const ms = t1 - t0;
    const workerMs = end - enter;
    timings.drawMs = t0 - drawStart;
    timings.outputMs = end - t1 - (timings.probeMs || 0);
    timings.prepareMs =
      timings.nativeMs + timings.drawMs + timings.readbackMs + timings.grayMs + timings.copyMs;
    // Setup, ROI selection, hit filtering and other glue. postMessage is outside workerMs.
    timings.otherMs = Math.max(
      0,
      workerMs -
        (timings.probeMs || 0) -
        timings.prepareMs -
        timings.detectMs -
        timings.poseMs -
        (timings.flowMs || 0) -
        (timings.partialMs || 0) -
        timings.outputMs
    );
    postMessage(
      {
        image,
        width,
        height,
        K,
        ms,
        result,
        epoch,
        start,
        frameId,
        captureMs,
        path,
        timings,
        workerMs,
      },
      image ? [image] : []
    );
  } catch (e) {
    postMessage({ error: String(e), path });
  } finally {
    bitmap?.close?.();
  }
};
