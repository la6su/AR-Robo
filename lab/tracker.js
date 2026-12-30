import { createPartial } from './partial.js';
import init from './vendor/detector.js';

export function intrinsics(width, height, f = 0.86 * Math.max(width, height)) {
  return { fx: f, fy: f, cx: width / 2, cy: height / 2 };
}

// A profile is valid for a resize of the calibrated view, not a crop or rotation.
// The worker rounds the short edge to a whole pixel when limiting the long edge.
export function cameraIntrinsics(width, height, profile) {
  const { fx, fy, cx, cy, width: w, height: h } = profile ?? {};
  if (
    Number.isSafeInteger(w) &&
    w > 0 &&
    Number.isSafeInteger(h) &&
    h > 0 &&
    [fx, fy, cx, cy].every(Number.isFinite) &&
    fx > 0 &&
    fy > 0 &&
    cx >= 0 &&
    cx < w &&
    cy >= 0 &&
    cy < h &&
    Math.abs(width * h - height * w) <= Math.max(w, h) / 2
  ) {
    const sx = width / w,
      sy = height / h;
    if (Number.isFinite(fx * sx) && Number.isFinite(fy * sy))
      return { fx: fx * sx, fy: fy * sy, cx: cx * sx, cy: cy * sy, source: 'profile' };
  }
  return { ...intrinsics(width, height), source: 'estimated' };
}

const littleEndian = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;

// Same integer luma as src/bridge.c. Write directly to the existing WASM input
// so the conversion can be timed without staging an additional RGBA copy.
export function writeGray(rgba, out, ptr) {
  if (littleEndian && rgba.byteOffset % 4 === 0) {
    const pixels = new Uint32Array(rgba.buffer, rgba.byteOffset, rgba.length / 4);
    for (let i = 0; i < pixels.length; i++) {
      const p = pixels[i];
      // The high 16 bits of this product are 77*R + 29*B. 29*R fits in the low half.
      const rb = Math.imul(p & 0x00ff00ff, (77 << 16) | 29);
      out[ptr++] = (rb + (p & 0xff00) * (150 << 8) + (128 << 16)) >>> 24;
    }
  } else {
    for (let i = 0; i < rgba.length; i += 4)
      out[ptr++] = (77 * rgba[i] + 150 * rgba[i + 1] + 29 * rgba[i + 2] + 128) >> 8;
  }
}

// Reproject order BL, BR, TR, TL. The AprilTag frame uses y down and z into the paper.
export function project(pose, K, size) {
  const { R, t } = pose;
  return [
    [-1, 1],
    [1, 1],
    [1, -1],
    [-1, -1],
  ].map(([u, v]) => {
    const component = (i) => t[i] + ((R[3 * i] * u + R[3 * i + 1] * v) * size) / 2;
    const z = component(2);
    return z <= 0
      ? [Infinity, Infinity]
      : [(K.fx * component(0)) / z + K.cx, (K.fy * component(1)) / z + K.cy];
  });
}

function choosePose(candidates, hit, K, size, last) {
  let best = null,
    cost = Infinity;
  for (const pose of candidates) {
    const points = project(pose, K, size);
    const mse =
      points.reduce(
        (s, [x, y], i) => s + (x - hit.corners[i][0]) ** 2 + (y - hit.corners[i][1]) ** 2,
        0
      ) / 4;
    pose.rms = Math.sqrt(mse);
    if (!Number.isFinite(pose.rms) || pose.rms > Math.max(2, 0.04 * hit.side)) continue;
    // A weak continuity prior can only break a near tie, never override a clear fit.
    const trace = last ? pose.R.reduce((s, r, i) => s + r * last.R[i], 0) : 3;
    const angle = Math.acos(Math.min(1, Math.max(-1, (trace - 1) / 2)));
    const score = pose.rms + Math.min(0.35, 0.7 * angle);
    if (score < cost) {
      cost = score;
      best = pose;
    }
  }
  return best;
}

function region({ width, height }, last) {
  const xs = last.corners.map((p) => p[0]),
    ys = last.corners.map((p) => p[1]);
  const pad = Math.max(24, Math.ceil(last.side * 0.52));
  const x = Math.max(0, Math.floor(Math.min(...xs)) - pad);
  const y = Math.max(0, Math.floor(Math.min(...ys)) - pad);
  const w = Math.min(width, Math.ceil(Math.max(...xs)) + pad) - x;
  const h = Math.min(height, Math.ceil(Math.max(...ys)) + pad) - y;
  return w * h < 0.7 * width * height ? { x, y, w, h } : null;
}

export async function createTracker({
  id = 0,
  size = 0.08,
  contrast = 24,
  adaptiveResolution = true,
} = {}) {
  const wasm = await init(),
    ptr = wasm._init();
  const continuation = createPartial(size);
  let last = null,
    misses = 0,
    fineFrames = 0,
    fineRecovery = 0,
    signature;
  function reset() {
    continuation.reset();
    last = null;
    misses = 0;
    fineFrames = 0;
    fineRecovery = 0;
  }

  // Sample only the requested rectangle. One native copy also covers retries.
  function scan(image, rect, decimate = 1, refine = true, timings) {
    const { x, y, w, h } = rect;
    const { width, height, gray, context, luma } = image;
    if (w < 16 || h < 16 || w > 1280 || h > 1280 || x < 0 || y < 0 || x + w > width || y + h > height)
      throw new RangeError('Invalid scan region');
    const begin = timings ? performance.now() : 0;
    let read;
    if (luma) {
      luma.write(rect, wasm.HEAPU8, ptr);
    } else if (gray) {
      if (gray.length !== width * height) throw new RangeError('Invalid image size');
      if (w === width && h === height) wasm.HEAPU8.set(gray, ptr);
      else
        for (let j = 0; j < h; j++) {
          const offset = (j + y) * width + x;
          wasm.HEAPU8.set(gray.subarray(offset, offset + w), ptr + j * w);
        }
    } else {
      const rgba = context.getImageData(x, y, w, h).data;
      if (timings) read = performance.now();
      writeGray(rgba, wasm.HEAPU8, ptr);
    }
    const prepared = timings ? performance.now() : 0;
    if (timings) {
      if (gray || luma) timings.copyMs += prepared - begin;
      else {
        timings.readbackMs += read - begin;
        timings.grayMs += prepared - read;
      }
    }
    return detectPrepared(rect, decimate, refine, timings, prepared);
  }

  function detectPrepared({ x, y, w, h }, decimate, refine, timings, prepared) {
    const count = wasm._scan(w, h, decimate, +refine, 0, contrast);
    const hits = [];
    for (let i = 0; i < count; i++) {
      const start = wasm._details(i) / 8;
      const d = wasm.HEAPF64.subarray(start, start + 11);
      const corners = Array.from({ length: 4 }, (_, j) => [d[3 + 2 * j] + x, d[4 + 2 * j] + y]);
      const side = corners.reduce((sum, [a, b], k) => {
        const [c, d] = corners[(k + 1) % 4];
        return sum + Math.hypot(a - c, b - d) / 4;
      }, 0);
      hits.push({ i, id: d[0], hamming: d[1], margin: d[2], corners, side });
    }
    if (timings) timings.detectMs += performance.now() - prepared;
    return hits;
  }

  function solve(hit, K, rect) {
    const start = wasm._poses(hit.i, size, K.fx, K.fy, K.cx - rect.x, K.cy - rect.y) / 8;
    const candidates = [];
    for (const offset of [start, start + 13]) {
      const p = wasm.HEAPF64.subarray(offset, offset + 13);
      if (p[11] > 0)
        candidates.push({ R: Array.from(p.subarray(0, 9)), t: Array.from(p.subarray(9, 12)) });
    }
    return choosePose(candidates, hit, K, size, last?.pose);
  }

  function track(image, mode = 'adaptive', K = intrinsics(image.width, image.height), timings) {
    // Reset once per frame. A failed ROI and its full-frame retry both count.
    if (timings) {
      timings.readbackMs = timings.grayMs = timings.copyMs = 0;
      timings.detectMs = timings.poseMs = 0;
    }
    const enabled = id === 0 && image.partial === true && Number.isFinite(image.start);
    if (!enabled) continuation.reset();
    if (timings) delete timings.partialMs;
    const key = [mode, image.width, image.height, K.fx, K.fy, K.cx, K.cy].join('/');
    if (key !== signature) {
      reset();
      signature = key;
    }
    const full = { x: 0, y: 0, w: image.width, h: image.height };
    const auto = mode === 'adaptive';
    const roi = auto && last && region(image, last);
    let rect = roi || full;
    let q = auto ? ((last ? last.side < 72 : misses % 4 === 3) ? 1 : 2) : mode === 'full' ? 1 : 2;
    // A large, oblique or soft tag may decode only at native resolution. Keep
    // that scale for a short run instead of immediately going back to half size.
    const learn = auto && adaptiveResolution;
    if (learn && (fineFrames > 0 || (!last && fineRecovery > 0))) q = 1;
    const cold = !last && !misses;
    let retries = 0,
      preparedRect = null;
    for (;;) {
      const decoded =
        preparedRect === rect
          ? detectPrepared(rect, q, true, timings, timings ? performance.now() : 0)
          : scan(image, rect, q, true, timings);
      preparedRect = rect;
      if (enabled && decoded.some((d) => d.id !== id)) {
        continuation.reset();
        if (timings) timings.otherId = true;
      }
      const hits = decoded
        .filter(
          (d) =>
            d.id === id &&
            d.hamming <= 1 &&
            d.margin >= 20 &&
            (image.excludeFromX == null || d.corners.every(([x]) => x < image.excludeFromX))
        )
        .sort((a, b) => b.side - a.side);
      for (const hit of hits) {
        const start = timings ? performance.now() : 0;
        const pose = solve(hit, K, rect);
        if (timings) timings.poseMs += performance.now() - start;
        if (!pose) continue;
        if (learn) {
          // Cover a brief occlusion as well. If the fine pass was necessary,
          // try it for up to 16 missed frames before reverting to periodic scans.
          fineRecovery = q === 1 ? 16 : 0;
          if (q === 2) fineFrames = 0;
          else if (fineFrames) fineFrames--;
          else if (hit.side >= 72) fineFrames = 24;
        }
        last = { ...hit, pose };
        misses = 0;
        if (enabled) continuation.observe(last, image.start);
        return { hit: last, rect, q, retries };
      }
      if (learn && q === 2 && (last || cold)) {
        // Try the same pixels before dropping a known lock or delaying startup.
        q = 1;
        retries++;
        continue;
      }
      if (rect === full) break;
      // Reacquire on the same input frame after a sudden displacement.
      rect = full;
      retries++;
    }
    last = null;
    fineFrames = 0;
    fineRecovery = Math.max(0, fineRecovery - 1);
    misses++;
    // The full scan has already filled the WASM luma buffer. Read it synchronously,
    // without another canvas readback. A continuation never changes detector state.
    if (enabled && continuation.ready(image.start)) {
      const start = timings ? performance.now() : 0;
      const partial = continuation.follow(
        wasm.HEAPU8.subarray(ptr, ptr + full.w * full.h),
        full.w,
        full.h,
        image.start,
        K
      );
      if (timings) timings.partialMs = performance.now() - start;
      return { hit: null, partial, rect, q, retries };
    }
    continuation.reset();
    return { hit: null, rect, q, retries };
  }
  return { track, scan, reset };
}
