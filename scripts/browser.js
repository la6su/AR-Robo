// Desktop smoke test. All input is synthetic. Requires npm start in another terminal.
import { chromium } from '../.work/node_modules/playwright/index.mjs';
import { mkdtempSync, openSync, writeSync, closeSync, readFileSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { cpus } from 'node:os';
import assert from 'node:assert/strict';
import { frame } from '../lab/fixtures.js';

const temp = mkdtempSync(resolve('.work', 'virtual-'));
const input = temp + '/camera.y4m';
let browser;
try {
  const fd = openSync(input, 'w');
  writeSync(fd, 'YUV4MPEG2 W640 H480 F30:1 Ip A1:1 C420jpeg\n');
  const chroma = new Uint8Array(640 * 240).fill(128);
  for (let i = 0; i < 120; i++) {
    writeSync(fd, 'FRAME\n');
    writeSync(fd, frame(i, 96).gray);
    writeSync(fd, chroma);
  }
  closeSync(fd);
  browser = await chromium.launch({
    args: [
      '--enable-unsafe-swiftshader',
      '--use-fake-ui-for-media-stream',
      '--use-fake-device-for-media-stream',
      '--use-file-for-fake-video-capture=' + input,
    ],
  });
  const page = await browser.newPage({ viewport: { width: 1280, height: 940 } });
  const errors = [];
  page.on('pageerror', (err) => errors.push(err.message));
  const rows = [];
  const high = process.argv.includes('--2x');
  const runs = high
    ? [
        ['bitmap', ['adaptive']],
        ['video', ['adaptive']],
        ['video', ['adaptive']],
        ['bitmap', ['adaptive']],
      ]
    : [
        ['video', ['full', 'fast', 'adaptive']],
        ['bitmap', ['adaptive', 'fast', 'full']],
        ['bitmap', ['adaptive']],
        ['video', ['adaptive']],
      ];
  for (const [path, modes] of runs) {
    await page.goto('http://127.0.0.1:8079/?capture=' + path + '&renderScale=' + (high ? 2 : 1));
    await page.waitForSelector('#status.found');
    assert.equal(await page.isDisabled('#robot'), false);
    await page.setViewportSize({ width: 390, height: 844 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.click('#camera');
    await page.waitForFunction(() => document.querySelector('#source').textContent === 'КАМЕРА');
    for (const mode of modes) {
      await page.click('input[value=' + mode + ']');
      await page.waitForFunction(() =>
        document.querySelector('#stats').textContent.startsWith('В окне 120 ')
      );
      const download = page.waitForEvent('download');
      await page.click('#export');
      const data = JSON.parse(readFileSync(await (await download).path()));
      assert.equal(data.mode, mode);
      assert.equal(data.source, 'camera');
      const { frames, width, height, skipped, submitted } = data;
      assert.equal(frames.length, 120);
      const found = frames.filter((f) => f.detected).length;
      assert.ok(found > 100);
      const pct = (field, p) =>
        +frames
          .map((f) => f[field])
          .sort((a, b) => a - b)
          [Math.ceil(120 * p) - 1].toFixed(2);
      assert.ok(frames.every((f) => f.path === path));
      for (const f of frames) f.overhead = f.roundtrip - f.captureMs - f.workerMs;
      rows.push({
        mode,
        path,
        width,
        height,
        found,
        skipped,
        submitted,
        capture_p95: pct('captureMs', 0.95),
        worker_p95: pct('workerMs', 0.95),
        transport_and_scheduling_p95: pct('overhead', 0.95),
        detector_p50: pct('ms', 0.5),
        detector_p95: pct('ms', 0.95),
        roundtrip_p50: pct('roundtrip', 0.5),
        roundtrip_p95: pct('roundtrip', 0.95),
      });
    }
    await page.click('#camera');
    assert.equal(await page.locator('#video').evaluate((v) => v.srcObject), null);
  }
  assert.deepEqual(errors, []);
  console.log(
    JSON.stringify(
      {
        version: browser.version(),
        os: process.platform,
        cpu: cpus()[0].model,
        renderScale: high ? 2 : 1,
        input:
          'Virtual camera. 120 projected tag36h11 ID 0 frames, 96 px nominal at 640x480, looping at 30 Hz.',
        window:
          'Last 120 processed frames in each mode, not phase aligned. Desktop Chromium headless, 390x844 viewport.',
        metrics:
          'ms. Detector includes getImageData. Roundtrip includes capture request to pose reply, without sensor, render or display.',
        rows,
      },
      null,
      2
    )
  );
} finally {
  await browser?.close();
  rmSync(temp, { recursive: true, force: true });
}
