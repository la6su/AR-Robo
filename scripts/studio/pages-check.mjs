// Run against the Pages output at its project subpath. No physical camera, key or AI service.
import { chromium } from 'playwright';
import { buildPages } from '../pages.mjs';
import { readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { join, dirname, extname } from 'node:path';
import assert from 'node:assert/strict';

const types = {
  '.js': 'text/javascript',
  '.wasm': 'application/wasm',
  '.html': 'text/html',
  '.svg': 'image/svg+xml',
  '.css': 'text/css',
  '.json': 'application/json',
  '.webp': 'image/webp',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
};
const browser = await chromium.launch({ args: ['--enable-unsafe-swiftshader'] });
const errors = [];
const site = process.argv[2] ? null : await buildPages();
let server;
try {
  let base = process.argv[2];
  if (site) {
    server = createServer(async (req, res) => {
      let url = new URL(req.url, 'http://localhost').pathname;
      if (url.endsWith('/')) url += 'index.html';
      try {
        if (!url.startsWith('/AR-Robo/')) throw Error('Outside the project');
        const data = await readFile(join(dirname(site), url));
        res.writeHead(200, { 'Content-Type': types[extname(url)] || 'application/octet-stream' });
        res.end(data);
      } catch {
        res.writeHead(404);
        res.end();
      }
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    base = 'http://127.0.0.1:' + server.address().port + '/AR-Robo/';
  }
  const page = await browser.newPage({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
  });
  page.setDefaultTimeout(16000);
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('response', (r) => {
    if (!r.ok() && r.status() >= 400) errors.push(r.status() + ' ' + r.url());
  });
  page.on('request', (r) => {
    if (r.url().includes('/api/lumo/')) errors.push('Server API probe on a static page');
  });
  await page.addInitScript(() => {
    window.calls = [];
    Object.defineProperty(navigator, 'mediaDevices', {
      value: {
        enumerateDevices: async () => [],
        getUserMedia: async (options) => {
          window.calls.push(options);
          if (!window.allowVideo) throw new DOMException('Denied', 'NotAllowedError');
          const img = document.querySelector('.tag img');
          await img.decode();
          const canvas = document.createElement('canvas');
          canvas.width = 480;
          canvas.height = 720;
          const ctx = canvas.getContext('2d');
          function draw() {
            ctx.fillStyle = '#dedede';
            ctx.fillRect(0, 0, 480, 720);
            ctx.drawImage(img, 90, 210, 300, 300);
          }
          draw();
          const stream = canvas.captureStream(24);
          window.testTrack = stream.getVideoTracks()[0];
          const timer = setInterval(
            () => (window.testTrack.readyState === 'ended' ? clearInterval(timer) : draw()),
            42
          );
          return stream;
        },
      },
    });
  });
  const tracking = () =>
    page.waitForFunction(
      () =>
        document.querySelector('#trackingLabel').textContent.includes('Tracking') &&
        Number(document.querySelector('#model').style.opacity) > 0.9
    );
  await page.goto(base);
  await page.waitForSelector('#startAR:enabled');
  assert.equal(await page.evaluate(() => window.calls.length), 0);
  for (const [width, height] of [
    [320, 568],
    [768, 1024],
    [1280, 820],
    [390, 844],
  ]) {
    await page.setViewportSize({ width, height });
    assert.ok(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      'horizontal overflow at ' + width
    );
  }
  await page.click('#startAR');
  await page.waitForSelector('#arError:visible');
  assert.match(await page.textContent('#arError'), /access is off/);
  await page.click('#testAR');
  await tracking();
  assert.equal(await page.evaluate(() => window.calls.length), 1);
  assert.equal((await page.locator('#stage').boundingBox()).width, 390);
  await page.click('#mode3');
  await page.evaluate(() => (window.allowVideo = true));
  await page.click('#startAR');
  await tracking();
  const opts = await page.evaluate(() => window.calls.at(-1));
  assert.equal(opts.audio, false);
  assert.equal(opts.video.facingMode.ideal, 'environment');
  await page.click('#mode3');
  await page.waitForFunction(() => window.testTrack.readyState === 'ended');
  console.log(
    'OK mobile camera flow, permission denial, synthetic portrait stream, tag detection and release'
  );
  await page.goto(base + '?demo=1');
  await tracking();
  assert.equal(await page.evaluate(() => window.calls.length), 0);
  await page.goto(base + 'tracker.html?partial=1');
  await page.waitForFunction(() => Number(document.querySelector('#hold').textContent) > 0.1);
  assert.ok(await page.isChecked('#partial'));
  await page.goto(base + 'studio/?sample=ray');
  await page.waitForFunction(() => window.__IMG2THREEJS_READY__);
  await page.click('#modeAR');
  await page.click('#testAR');
  await page.waitForFunction(() =>
    document.querySelector('#status').textContent.includes('Метка найдена')
  );
  await page.goto(base + 'studio/?draw=rigged');
  await page.waitForSelector('#bones:visible');
  assert.deepEqual(errors, []);
  console.log('OK deep links, tracker, studio, rig editor and WebAssembly at', base);
} finally {
  await browser.close();
  server?.close();
  if (site) await rm(dirname(site), { recursive: true, force: true });
}
