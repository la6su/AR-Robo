import { chromium } from 'playwright';
import fs from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';
let model;

const origin = 'http://127.0.0.1:' + (process.env.PORT || 8079),
  root = 'results/studio/vision';
const suffix = process.argv[2] || 'flight';
if (!/^[a-z0-9-]+$/.test(suffix)) throw Error('Use an unused file stem.');
const out = root + '/' + suffix;
const deadline = Date.now() + Number(process.env.WAIT_MINUTES || 0) * 60000;
if ((await fs.readdir(root)).some((f) => f.startsWith(suffix + '.')))
  throw Error('Choose a new file stem');
async function ready() {
  const r = await fetch(origin + '/api/lumo/ssh', {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: '{}',
    signal: AbortSignal.timeout(18000),
  });
  const d = await r.json();
  if (d.ready && d.model) {
    model = d.model;
    return true;
  }
  console.log(new Date().toISOString(), d.error || 'Unavailable');
  return false;
}
while (!(await ready())) {
  if (Date.now() >= deadline) process.exit(75);
  await delay(60000);
}
console.log('Model ready');
const browser = await chromium.launch({ args: ['--enable-unsafe-swiftshader'] });
try {
  const page = await browser.newPage({
    viewport: { width: 1350, height: 910 },
    reducedMotion: 'reduce',
  });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.route('**/*', (r) =>
    r
      .request()
      .url()
      .startsWith(origin + '/')
      ? r.continue()
      : r.abort()
  );
  await page.goto(origin + '/studio/');
  await page.waitForFunction(
    () => window.__IMG2THREEJS_READY__ && document.querySelector('#provider option[value=ssh]')
  );
  await page.click('#ai');
  await page.waitForSelector('#availability');
  await page.setInputFiles('#picture', root + '/drawing.png');
  await page.waitForSelector('#reference');
  assert.equal(await page.inputValue('#prompt'), '');
  const start = Date.now();
  const [response] = await Promise.all([
    page.waitForResponse((r) => r.url() === origin + '/api/lumo/create', { timeout: 160000 }),
    page.click('#create'),
  ]);
  const data = await response.json();
  if (!response.ok()) throw Error(data.error);
  const info = {
    at: new Date(start).toISOString(),
    model: response.headers()['x-lumo-model'],
    tokens: JSON.parse(response.headers()['x-lumo-tokens']),
    roundTripMs: Date.now() - start,
    input: 'drawing.png',
    prompt: '',
    parts: data.parts.length,
  };
  assert.equal(info.model, model);
  delete info.model;
  await fs.writeFile(out + '.json', JSON.stringify(data, null, 2), { flag: 'wx' });
  console.log(info);
  await page.waitForFunction((name) => document.getElementById('name').textContent === name, data.name);
  info.clips = await page.locator('.clip span').allTextContents();
  await page.click('#download');
  const [file] = await Promise.all([page.waitForEvent('download'), page.click('#glb')]);
  await file.saveAs(out + '.glb');
  const buf = await fs.readFile(out + '.glb'),
    gltf = JSON.parse(buf.subarray(20, 20 + buf.readUInt32LE(12)));
  if (data.action) assert.ok(gltf.meshes.length > 0 && gltf.animations.length >= 4);
  else assert.equal(gltf.meshes.length, data.parts.length);
  assert.deepEqual(
    gltf.animations.map((a) => a.name),
    info.clips
  );
  info.animatedNodes = gltf.animations.map((a) => [
    ...new Set(a.channels.map((ch) => gltf.nodes[ch.target.node].name)),
  ]);
  await page.screenshot({ path: out + '.png', fullPage: true });
  await page.click('#showAR');
  await page.click('#testAR');
  await page.waitForFunction(() =>
    document.querySelector('#status').textContent.includes('Метка найдена')
  );
  await page.screenshot({ path: out + '-demo.png', fullPage: true });
  await page.click('#mode3');
  await page.setInputFiles('#files', out + '.glb');
  await page.waitForFunction((name) => document.getElementById('name').textContent === name, suffix);
  assert.deepEqual(await page.locator('.clip span').allTextContents(), info.clips);
  info.demo = true;
  info.reimport = true;
  assert.deepEqual(errors, []);
  await fs.writeFile(out + '.report.json', JSON.stringify(info, null, 2), { flag: 'wx' });
  console.log('OK', data.name, info.clips, 'GLB + AR demo + reimport');
} finally {
  await browser.close();
}
