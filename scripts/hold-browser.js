import fs from 'node:fs';
import { resolve } from 'node:path';
import { frame } from '../lab/fixtures.js';
import assert from 'node:assert/strict';
const { chromium } = await import('../.work/hold/node_modules/playwright/index.mjs');
const temp = fs.mkdtempSync(resolve('.work/hold', 'test-'));
const input = temp + '/still.y4m',
  fd = fs.openSync(input, 'w'),
  source = frame(5, 160);
fs.writeSync(fd, 'YUV4MPEG2 W640 H480 F30:1 Ip A1:1 C420jpeg\n');
for (let i = 0; i < 12; i++) {
  fs.writeSync(fd, 'FRAME\n');
  fs.writeSync(fd, source.gray);
  fs.writeSync(fd, new Uint8Array(640 * 240).fill(128));
}
fs.closeSync(fd);
let browser;
try {
  browser = await chromium.launch({
    args: [
      '--enable-unsafe-swiftshader',
      '--use-fake-ui-for-media-stream',
      '--use-fake-device-for-media-stream',
      '--use-file-for-fake-video-capture=' + input,
    ],
  });
  const page = await browser.newPage({ viewport: { width: 1280, height: 1040 } });
  page.setDefaultTimeout(16000);
  const errors = [];
  page.on('pageerror', (e) => {
    errors.push(e.message);
    console.error(e.message);
  });
  const read = async (s) => page.locator(s).innerText();
  const get = async (s) => {
    const promise = page.waitForEvent('download');
    await page.click(s);
    return JSON.parse(fs.readFileSync(await (await promise).path()));
  };
  await page.goto('http://127.0.0.1:8079/');
  await page.waitForSelector('#status.found');
  await page.waitForTimeout(1000);
  await page.screenshot({ path: '.work/hold/desktop.png', fullPage: true });
  for (const sim of ['short', 'long', 'edge']) {
    await page.click('[data-sim="' + sim + '"]');
    await page.waitForTimeout(sim === 'edge' ? 2600 : sim === 'short' ? 600 : 1350);
    const report = await get('#export');
    const states = report.frames.map((f) => f.state);
    console.log(sim, report.session, [...new Set(states)]);
    assert.ok(report.frames.every((f) => f.detected === !!f.pose));
    assert.ok(states.includes('predicted'));
    if (sim === 'short') assert.ok(!states.includes('lost'));
    else assert.ok(states.includes('fading') && states.includes('lost'));
    assert.ok(report.frames.at(-1).detected);
  }
  await page.check('#partial');
  await page.waitForSelector('#status.found');
  await page.waitForTimeout(600);
  await page.click('[data-sim="half"]');
  await page.waitForSelector('#status[data-state="partial"]', { timeout: 1500 });
  await page.waitForTimeout(300);
  await page.screenshot({ path: '.work/hold/partial.png', fullPage: true });
  await page.waitForTimeout(850);
  const half = await get('#export');
  assert.ok(half.partialEnabled && half.session.partialFrames > 0);
  assert.equal(half.session.losses, 0);
  assert.ok(
    half.frames
      .filter((f) => f.partial)
      .every((f) => !f.detected && !f.pose && f.displayPose && f.state === 'partial')
  );
  assert.ok(half.frames.at(-1).detected && half.window.partialMs.p50 != null);
  console.log('partial', half.session, half.window.partialMs);
  await page.click('[data-sim="edge"]');
  await page.waitForTimeout(2500);
  const clipped = await get('#export');
  assert.ok(
    clipped.frames.at(-1).detected && clipped.session.partialFrames > half.session.partialFrames
  );
  console.log('Edge on', clipped.session);
  await page.click('[data-sim="long"]');
  await page.waitForTimeout(1360);
  const covered = await get('#export');
  assert.equal(covered.session.partialFrames, clipped.session.partialFrames);
  assert.ok(covered.session.losses > clipped.session.losses && covered.frames.at(-1).detected);
  fs.writeFileSync(
    '.work/hold/partial-browser.json',
    JSON.stringify(
      {
        browser: browser.version(),
        synthetic: true,
        half: half.session,
        firstMaskMatchMs: half.window.partialMs,
        afterEdge: clipped.session,
        afterLong: covered.session,
      },
      null,
      2
    ) + '\n'
  );
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: '.work/hold/mobile.png', fullPage: true });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.click('#camera');
  await page.waitForFunction(() => document.querySelector('#K').textContent.startsWith('Оценка'));
  await page.waitForSelector('#status.found');
  await page.click('#measure');
  await page.waitForSelector('#saveTest:visible');
  const result = await get('#saveTest');
  assert.ok(result.frames.length > 120 && result.jitter.durationMs >= 10000);
  assert.ok(result.frames.every((f) => f.detected && f.timings && f.K.source === 'estimated'));
  assert.ok(Number.isFinite(result.jitter.filtered.stepRmsDeg));
  assert.match(await read('#recordLabel'), /Между соседними кадрами/);
  console.log('static', result.jitter, result.session);
  const live = await get('#export');
  assert.equal(live.frames.length, 120);
  assert.ok(live.session.longestHoldMs >= 10000);
  await page.locator('#calibration summary').click();
  await page.locator('#profileFile').setInputFiles({
    name: 'K.json',
    mimeType: 'application/json',
    buffer: Buffer.from(
      JSON.stringify({ width: 1280, height: 960, fx: 1100, fy: 1100, cx: 640, cy: 480 })
    ),
  });
  await page.waitForFunction(() => document.querySelector('#K').textContent.startsWith('Профиль'));
  console.log('K', await read('#K'));
  await page.click('#clearProfile');
  await page.waitForFunction(() => document.querySelector('#K').textContent.startsWith('Оценка'));
  await page.click('#camera');
  assert.equal(await page.locator('#video').evaluate((v) => v.srcObject), null);
  assert.deepEqual(errors, []);
  console.log('All browser checks OK');
} finally {
  await browser?.close();
  fs.rmSync(temp, { recursive: true, force: true });
}
