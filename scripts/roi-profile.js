// Start the lab with npm start, then run this script from the project root.
// PLAYWRIGHT_BROWSERS_PATH="$PWD/.work/hold/browsers" node scripts/roi-profile.js
import { cpus } from 'node:os';
import { existsSync, writeFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { bits } from '../lab/fixtures.js';

const local = new URL('../.work/hold/node_modules/playwright/index.mjs', import.meta.url);
const { chromium } = await import(existsSync(local) ? local : 'playwright');
const browser = await chromium.launch();
const config = {
  width: 800,
  height: 450,
  side: 210,
  cx: 375,
  cy: 150,
  frames: 120,
  warmup: 30,
  modes: ['full', 'fast', 'adaptive'],
};

function percentiles(values) {
  const sorted = values.slice().sort((a, b) => a - b);
  const percentile = (p) => +sorted[Math.ceil(p * sorted.length) - 1].toFixed(3);
  return { p50: percentile(0.5), p95: percentile(0.95) };
}

try {
  const page = await browser.newPage();
  // Same origin as the production worker, without loading the interactive lab.
  await page.goto('http://127.0.0.1:8079/tag36h11-0.svg');
  const measurements = await page.evaluate(
    async (options) => {
      const { width, height, side, cx, cy, frames, warmup, modes, bits } = options;
      const canvas = new OffscreenCanvas(width, height);
      const ctx = canvas.getContext('2d', { alpha: false });
      const cell = side / 8;
      function render(index) {
        const theta = (index * 2 * Math.PI) / frames;
        ctx.fillStyle = '#303943';
        ctx.fillRect(0, 0, width, height);
        ctx.save();
        ctx.translate(cx + 25 * Math.sin(theta), cy + 8 * Math.sin(2 * theta));
        ctx.rotate(0.06 * Math.sin(3 * theta));
        ctx.fillStyle = '#fff';
        ctx.fillRect(-5 * cell, -5 * cell, 10 * cell, 10 * cell);
        ctx.fillStyle = '#111';
        ctx.fillRect(-side / 2, -side / 2, side, side);
        ctx.fillStyle = '#fff';
        bits.forEach((row, y) => {
          for (const match of row.matchAll(/0+/g))
            ctx.fillRect((match.index - 4) * cell, (y - 4) * cell, match[0].length * cell, cell);
        });
        ctx.restore();
        return new VideoFrame(canvas, { timestamp: Math.round(((index + warmup) * 1e6) / 30) });
      }

      function receive(worker) {
        return new Promise((resolve, reject) => {
          worker.onerror = (error) => reject(new Error(error.message));
          worker.onmessage = ({ data }) => (data.error ? reject(new Error(data.error)) : resolve(data));
        });
      }

      const workers = modes.map(() => new Worker('/worker.js', { type: 'module' }));
      const samples = modes.map(() => []);
      try {
        const ready = await Promise.all(workers.map(receive));
        if (!ready.every((msg) => msg.ready)) throw new Error('Worker initialization failed');
        for (let i = -warmup; i < frames; i++) {
          const frame = render(i);
          try {
            // Rotate order without changing any tracker's own history. Never queue two frames.
            for (let j = 0; j < modes.length; j++) {
              const k = (i + warmup + j) % modes.length;
              const bitmap = frame.clone();
              const packet = { mode: modes[k], bitmap, epoch: +(i >= 0), frameId: i, path: 'video' };
              const reply = receive(workers[k]);
              workers[k].postMessage(packet, [bitmap]);
              const { result, image, timings, workerMs, ms, frameId } = await reply;
              image.close();
              if (frameId !== i) throw new Error('Unexpected frame ID');
              if (i < 0) continue;
              const { rect, retries, hit } = result;
              samples[k].push({
                found: hit?.id === 0,
                side: hit?.side,
                retries,
                areaPct: (100 * rect.w * rect.h) / (width * height),
                durations: { ...timings, ms, workerMs },
              });
            }
          } finally {
            frame.close();
          }
        }
        return samples;
      } finally {
        workers.forEach((worker) => worker.terminate());
      }
    },
    { ...config, bits }
  );

  const rows = measurements.map((samples, i) => {
    const mode = config.modes[i];
    assert.equal(samples.length, config.frames);
    const roi = samples.filter((s) => s.areaPct < 100);
    const found = samples.filter((s) => s.found);
    assert.equal(found.length, config.frames);
    assert.equal(roi.length, mode === 'adaptive' ? config.frames - 1 : 0);
    for (const { durations: t } of samples) {
      assert.ok(Object.values(t).every((v) => Number.isFinite(v) && v >= 0));
      const sum = t.prepareMs + t.detectMs + t.poseMs + t.outputMs + t.otherMs;
      assert.ok(Math.abs(sum - t.workerMs) < 1e-6);
      assert.ok(Math.abs(t.drawMs + t.readbackMs + t.grayMs + t.copyMs - t.prepareMs) < 1e-6);
    }
    return {
      mode,
      found: found.length,
      retries: samples.reduce((n, s) => n + s.retries, 0),
      roiFrames: roi.length,
      analyzedAreaPct: percentiles(samples.map((s) => s.areaPct)),
      detectedSidePx: percentiles(found.map((s) => s.side)),
      timings: Object.fromEntries(
        Object.keys(samples[0].durations).map((field) => [
          field,
          percentiles(samples.map((s) => s.durations[field])),
        ])
      ),
    };
  });
  const output = {
    browser: 'Headless Chromium ' + browser.version(),
    platform: process.platform,
    arch: process.arch,
    cpu: cpus()[0].model,
    config,
    input:
      'Synthetic canvas VideoFrame of tag36h11 ID 0 on white paper. Motion ±25 px x, ±8 px y, ±0.06 rad roll. No physical camera.',
    method:
      'One warmed Worker per mode. Identical frames processed sequentially in rotating order without pacing. Reset before frame 0, initial full scan included.',
    metrics:
      'Milliseconds, nearest-rank percentiles. workerMs = prepareMs + detectMs + poseMs + outputMs + otherMs per frame. prepareMs includes draw, readback, gray and copy. ms covers tracker.track only. Percentiles do not add. Sub-tick durations may appear as zero.',
    excludes: 'Sensor, capture, frame generation, message transport, Three.js rendering and display.',
    rows,
  };
  writeFileSync(
    new URL('../results/roi-profile.json', import.meta.url),
    JSON.stringify(output, null, 2) + '\n'
  );
  console.log(JSON.stringify(output, null, 2));
} finally {
  await browser.close();
}
