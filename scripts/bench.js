import { cpus } from 'node:os';
import { frame } from '../lab/fixtures.js';
import { createTracker, intrinsics } from '../lab/tracker.js';

const contrast = Number(process.argv[2] || 24);
const tracker = await createTracker({ contrast });
const K = intrinsics(640, 480, 550),
  modes = ['full', 'fast', 'adaptive'];
const pct = (values, p) =>
  +values
    .slice()
    .sort((a, b) => a - b)
    [Math.ceil(values.length * p) - 1].toFixed(3);
const results = [];
const warmup = frame(6);
for (const mode of modes) for (let j = 0; j < 35; j++) tracker.track(warmup, mode, K);
for (const size of [32, 96, 180]) {
  const inputs = Array.from({ length: 140 }, (_, i) => frame(i, size));
  const rows = modes.map((mode) => ({
    mode,
    size,
    times: [],
    corners: [],
    found: 0,
    fp: 0,
    retries: 0,
  }));
  // Rotate order to spread transient CPU load across variants. No fixture generation in timings.
  for (let pass = 0; pass < 3; pass++)
    for (let m = 0; m < modes.length; m++) {
      const row = rows[(m + pass) % 3];
      tracker.reset();
      for (const image of inputs) {
        const t = performance.now();
        const result = tracker.track(image, row.mode, K);
        const dt = performance.now() - t;
        if (image.expected) row.times.push(dt);
        if (pass) continue;
        const { hit, retries } = result;
        if (!image.expected) {
          if (hit) row.fp++;
          continue;
        }
        row.retries += retries;
        if (!hit) continue;
        row.found++;
        for (let i = 0; i < 4; i++) {
          const [u, v] = image.corners[3 - i];
          const [x, y] = hit.corners[i];
          row.corners.push(Math.hypot(u - x, v - y));
        }
      }
    }
  for (const { times, corners, ...r } of rows)
    results.push({
      ...r,
      p50_ms: pct(times, 0.5),
      p95_ms: pct(times, 0.95),
      p95_corner_px: pct(corners, 0.95),
    });
}
console.log(
  JSON.stringify(
    {
      contrast,
      engine: process.version,
      platform: process.platform,
      arch: process.arch,
      cpu: cpus()[0].model,
      width: 640,
      height: 480,
      visible: 120,
      negative: 20,
      timedPasses: 3,
      metric:
        'Gray pixels to tracker result, 360 visible frame times per configuration. Counts for one pass.',
      results,
    },
    null,
    2
  )
);
