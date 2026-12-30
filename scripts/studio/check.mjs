import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { constants, copyFile, mkdir, readFile, mkdtemp, rm } from 'node:fs/promises';
import { chromium } from 'playwright';
import assert from 'node:assert/strict';
async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}
const requests = [];
const sampleRig = JSON.parse(await readFile('lab/studio/sketch-rig.json', 'utf8'));
const provider = createServer(async (req, res) => {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  const body = JSON.parse(raw);
  requests.push({ body, route: req.url, key: req.headers.authorization });
  const content = body.messages[0].content.includes('landmark detector')
    ? JSON.stringify(sampleRig.guide)
    : body.messages[1].content === 'Кот-космонавт'
      ? await readFile('lab/studio/explorer.json', 'utf8')
      : JSON.stringify({
          name: 'Мятный шар',
          parts: [{ shape: 'sphere', size: [2, 2, 2], position: [0, 1, 0], color: '#64d8bd' }],
        });
  res.end(JSON.stringify({ choices: [{ message: { content } }] }));
});
const base = 'http://127.0.0.1:' + (await listen(provider)) + '/v1';
const portProbe = createServer(),
  port = await listen(portProbe);
await new Promise((r) => portProbe.close(r));
const origin = 'http://127.0.0.1:' + port;
const server = spawn(process.execPath, ['scripts/studio/server.mjs'], {
  env: { PORT: String(port), LUMO_BASE_URL: base, LUMO_API_KEY: 'test-only-server-key' },
  stdio: ['ignore', 'pipe', 'inherit'],
});
let browser, tmp;
try {
  await once(server.stdout, 'data');
  const config = await (await fetch(origin + '/api/lumo/config')).text();
  assert.ok(!config.includes('test-only-server-key'));
  for (const [from, url, status] of [
    ['https://example.org', base, 403],
    [origin, 'https://example.org', 400],
  ]) {
    const res = await fetch(origin + '/api/lumo/create', {
      method: 'POST',
      headers: { Origin: from, 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'custom', url, key: '' }),
    });
    assert.equal(res.status, status);
  }
  await mkdir('.work/studio', { recursive: true });
  tmp = await mkdtemp('.work/studio/check-');
  browser = await chromium.launch({ args: ['--enable-unsafe-swiftshader'] });
  const page = await browser.newPage({
    viewport: { width: 1366, height: 910 },
    reducedMotion: 'reduce',
  });
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror', (e) => {
    errors.push(e.message);
    console.error(e.message);
  });
  page.on('console', (m) => {
    if (m.type() === 'error') console.error(m.text().slice(0, 250));
  });
  await page.route('**/*', (route) => {
    if (
      !route
        .request()
        .url()
        .startsWith(origin + '/')
    ) {
      errors.push('Outside origin');
      return route.abort();
    }
    return route.continue();
  });
  const click = (s) => page.locator(s).first().click();
  const expectName = (name) =>
    page.waitForFunction((t) => document.querySelector('#name').textContent === t, name);
  const waitReady = () => page.waitForFunction(() => window.__IMG2THREEJS_READY__ === true);
  const clips = () => page.locator('.clip span').allTextContents();
  const download = async (selector) => {
    const [file] = await Promise.all([page.waitForEvent('download'), click(selector)]);
    const path = tmp + '/' + file.suggestedFilename();
    await file.saveAs(path);
    return path;
  };
  await page.goto(origin + '/studio/?measure');
  await waitReady();
  await page.evaluate(() => document.fonts.ready);
  assert.equal(await page.locator('#examples img').count(), 6);
  const names = await clips();
  assert.equal(names.length, 5);
  assert.ok(
    await page.evaluate(() =>
      [...document.images].filter((i) => i.closest('#examples')).every((i) => i.naturalWidth)
    )
  );
  const theme = async (mode, scheme) => {
    await page.waitForFunction(
      ([m, s]) =>
        document.querySelector('#themes [aria-pressed=true]')?.dataset.mode === m &&
        getComputedStyle(document.documentElement).colorScheme === s &&
        document.querySelector('meta[name=theme-color]').content ===
          getComputedStyle(document.body).getPropertyValue('--page').trim(),
      [mode, scheme]
    );
  };
  await theme('system', 'light');
  await page.emulateMedia({ colorScheme: 'dark' });
  await theme('system', 'dark');
  await click('#theme');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await theme('light', 'light');
  await page.reload();
  await waitReady();
  await theme('light', 'light');
  await click('#theme');
  await click('[data-mode=dark]');
  await page.emulateMedia({ colorScheme: 'light' });
  await theme('dark', 'dark');
  await click('#theme');
  await page.keyboard.press('Escape');
  assert.equal(await page.getAttribute('#theme', 'aria-expanded'), 'false');
  for (const width of [320, 366, 390, 421, 601, 630, 848, 851, 860, 1024, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await page.evaluate(() => document.fonts.ready);
    assert.ok(
      await page.evaluate(
        () =>
          document.documentElement.scrollWidth === innerWidth &&
          document.querySelector('.tools').getBoundingClientRect().right <=
            document.querySelector('.bar').getBoundingClientRect().right + 1
      ),
      'layout ' + width
    );
  }
  await click('#plus');
  assert.equal(await page.textContent('#percent'), '110%');
  await click('#reset');
  await click('#bg');
  await click('#palette button[title="Мятный"]');
  await click('#theme');
  await click('[data-mode=system]');
  await theme('system', 'light');
  assert.equal(await page.getAttribute('#stage', 'data-theme'), 'mint');
  assert.equal(await page.textContent('#percent'), '100%');
  console.log('OK automatic theme, manual override, reload, keyboard, reset and independent background');
  await click('#expand');
  await page.keyboard.press('Escape');
  await click('#play');
  await page.waitForFunction(() => Number(document.querySelector('#seek').value) > 0.02);
  await click('#play');
  await click('#next');
  await page.selectOption('#speed', '1.5');
  assert.equal(await page.textContent('#speedText'), '1,5×');
  await click('#loop');
  await page.locator('#seek').fill('0.98');
  await page.waitForFunction(() => document.querySelector('#play').title === 'Играть');
  await click('#loop');
  await click('#prev');
  await click('#play');
  console.log('OK layout, playback, timeline, looping, zoom, palette');
  const png = await download('#photo');
  assert.ok((await readFile(png)).byteLength > 1000);
  await click('#download');
  const glb = await download('#glb');
  const data = await readFile(glb);
  assert.equal(data.readUInt32LE(0), 0x46546c67);
  const doc = JSON.parse(data.subarray(20, 20 + data.readUInt32LE(12)));
  assert.deepEqual(
    doc.animations.map((a) => a.name),
    names
  );
  assert.ok(doc.animations.every((a) => a.channels.length));
  await click('#examples .tile:nth-child(2) button');
  await expectName('Луна');
  await page.setInputFiles('#files', glb);
  await expectName('Бип');
  assert.deepEqual(await clips(), names);
  const elbow = () =>
    page.evaluate(() =>
      window.__IMG2THREEJS_VIEWER__.scene.getObjectByName('ElbowR').quaternion.toArray()
    );
  const rest = await elbow();
  await page.locator('#seek').fill('0.25');
  assert.notDeepEqual(await elbow(), rest);
  if (process.env.STUDIO_EXAMPLE === '1') {
    await mkdir('results/studio', { recursive: true });
    await copyFile(glb, 'results/studio/Bip.glb', constants.COPYFILE_EXCL);
  }
  await click('#edit');
  await page.fill('#newName', 'Пилот');
  await click('#rename .primary');
  await expectName('Пилот');
  await click('#save');
  await page.waitForSelector('#save[aria-pressed=true]');
  await page.reload();
  await waitReady();
  await click('nav [data-open=library]');
  await click('#saved');
  await click('.library .thumb');
  await expectName('Пилот');
  assert.deepEqual(await clips(), names);
  await click('#save');
  await click('#confirmRemove');
  await page.waitForSelector('#save[aria-pressed=false]');
  console.log('OK snapshot, GLB export/reimport with 5 clips, rename, IndexedDB restore and removal');
  await page.setInputFiles('#files', 'lab/lino/Lino-Home.glb');
  await expectName('Lino-Home');
  assert.deepEqual(await clips(), ['Animation']);
  if (process.env.STUDIO_GEOMETRY) {
    await page.setInputFiles('#files', process.env.STUDIO_GEOMETRY);
    await expectName('img2');
    assert.equal((await clips()).length, 4);
    console.log('OK img2threejs export imported');
  }
  await page.setInputFiles('#files', {
    name: 'rejected.gltf',
    mimeType: 'model/gltf+json',
    buffer: Buffer.from(
      JSON.stringify({
        asset: { version: '2.0' },
        scenes: [{ nodes: [0] }],
        nodes: [{ mesh: 0 }],
        meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
        accessors: [
          { componentType: 5126, count: 3, type: 'VEC3', bufferView: 0, min: [0, 0, 0], max: [1, 1, 0] },
        ],
        bufferViews: [{ buffer: 0, byteLength: 36 }],
        buffers: [{ uri: 'https://example.org/chunk.bin', byteLength: 36 }],
      })
    ),
  });
  await page.waitForFunction(() =>
    document.querySelector('#toast').textContent.includes('Внешние ссылки')
  );
  console.log('OK imported external GLB, blocked remote glTF reference');
  await click('#ai');
  await click('#toyMode');
  await click('#animals button:nth-child(3)');
  await click('#accessories button:nth-child(3)');
  await click('#assemble');
  await expectName('Котёнок');
  assert.equal((await clips()).length, 4);
  assert.equal(requests.length, 0);
  console.log('OK offline constructor');
  await click('#ai');
  await click('#aiMode');
  await click('#target');
  await page.selectOption('#provider', 'custom');
  await page.fill('#llm', 'mock-vision');
  await click('#preferences .primary');
  await page.fill('#prompt', 'Мятный шар');
  await page.setInputFiles('#picture', 'lab/studio/thumbs/luna.webp');
  await page.waitForSelector('#reference', { state: 'visible' });
  assert.equal(requests.length, 0);
  await click('#create');
  await expectName('Мятный шар');
  assert.equal(requests.length, 1);
  const { body, route, key } = requests[0];
  assert.equal(key, 'Bearer test-only-server-key');
  assert.equal(route, '/v1/chat/completions');
  assert.equal(body.model, 'mock-vision');
  assert.equal(body.messages[1].content[0].text, 'Мятный шар');
  assert.ok(body.messages[1].content[1].image_url.url.startsWith('data:image/jpeg;base64,'));
  await click('#download');
  const json = await download('#json');
  assert.equal(JSON.parse(await readFile(json, 'utf8')).parts[0].color, '#64d8bd');
  console.log('OK local mock provider, text + image, proxy, generated geometry, JSON export');
  await click('#examples .thumb');
  await expectName('Бип');
  await click('#showAR');
  await click('#testAR');
  await page.waitForFunction(() =>
    document.querySelector('#status').textContent.includes('Метка найдена')
  );
  assert.ok(await page.evaluate(() => document.querySelector('#model').style.opacity === '1'));
  await click('#mode3');
  await page.waitForSelector('#feed', { state: 'hidden' });
  const opticalProbe = await page.evaluate(
    () =>
      new Promise((resolve, reject) => {
        const worker = new Worker('/worker.js?optical=1', { type: 'module' });
        worker.onerror = () => {
          worker.terminate();
          reject(Error('Optical worker failed'));
        };
        worker.onmessage = ({ data }) => {
          if (data.ready) {
            worker.postMessage({
              epoch: 1,
              frameId: 1,
              start: 0,
              time: 0,
              mode: 'adaptive',
              size: 125,
              scenario: 'arc',
              optical: [
                { x: 0, y: 0, w: 320, h: 480 },
                { x: 320, y: 0, w: 320, h: 480 },
              ],
            });
            return;
          }
          worker.terminate();
          data.image?.close();
          if (data.error) reject(Error(data.error));
          else resolve(data.timings.optical);
        };
      })
  );
  assert.ok(opticalProbe[0].x < 320 && opticalProbe[1].x >= 320);
  console.log('OK synchronized optical observations on synthetic marker');
  // Real WebCodecs layouts, native frame transfer, GPU background and ROI
  // retries. The only image source is the bundled marker.
  const yuv = await page.evaluate(async () => {
    const canvas = document.createElement('canvas');
    const w = (canvas.width = 1280),
      h = (canvas.height = 720);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = 'gray';
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(document.querySelector('.marker img'), 460, 180, 360, 360);
    const rgba = ctx.getImageData(0, 0, w, h).data;
    const pixels = new Uint8Array(w * h * 1.5).fill(128);
    for (let i = 0; i < w * h; i++) pixels[i] = rgba[4 * i];
    const worker = new Worker('/worker.js?optical=1', { type: 'module' });
    const receive = () =>
      new Promise((resolve, reject) => {
        worker.onmessage = ({ data }) => (data.error ? reject(Error(data.error)) : resolve(data));
        worker.onerror = () => reject(Error('Frame worker failed'));
      });
    const rows = [];
    try {
      await receive();
      for (const [i, format] of ['NV12', 'I420', 'I420', 'NV12'].entries()) {
        const bitmap = new VideoFrame(pixels, {
          format,
          codedWidth: w,
          codedHeight: h,
          timestamp: i * 33000,
        });
        const result = receive();
        worker.postMessage(
          {
            epoch: 1,
            frameId: i + 1,
            start: i * 33,
            mode: 'adaptive',
            bitmap,
            direct: i !== 2,
            returnFrame: i === 3,
            optical: [{ x: 320, y: 145, w: 160, h: 160 }],
          },
          [bitmap]
        );
        const { image, timings, result: r } = await result;
        if (i === 3 && !(image instanceof VideoFrame)) throw Error('Expected native video background');
        ctx.drawImage(image, 0, 0, 800, 450);
        image.close();
        rows.push({
          id: r.hit?.id,
          input: timings.input,
          x: timings.optical[0].x,
          white: ctx.getImageData(302, 126, 1, 1).data[0],
          black: ctx.getImageData(333, 157, 1, 1).data[0],
        });
      }
    } finally {
      worker.terminate();
    }
    return rows;
  });
  assert.deepEqual(
    yuv.map((r) => r.input),
    ['Y', 'Y', 'canvas', 'Y']
  );
  assert.ok(
    yuv.every((r) => r.id === 0 && Math.abs(r.x - 400) < 24 && r.white > 200 && r.black < 45),
    JSON.stringify(yuv)
  );
  console.log('OK NV12 + I420 to WASM, synchronized color image and canvas fallback');
  // Only an artificial stream from a local canvas. Never request a physical camera.
  const mockCamera = () => {
    const canvas = document.createElement('canvas');
    canvas.width = 640;
    canvas.height = 480;
    const ctx = canvas.getContext('2d');
    const img = document.querySelector('.marker img');
    function draw() {
      ctx.fillStyle = 'gray';
      ctx.fillRect(0, 0, 640, 480);
      if (!window.occluded) ctx.drawImage(img, 170 + (window.shiftX || 0), 90, 300, 300);
    }
    Object.defineProperty(navigator, 'mediaDevices', {
      value: {
        getUserMedia: async ({ video, audio }) => {
          if (audio !== false) throw Error('Audio must be disabled');
          if (window.cameraError) throw new DOMException('Mock error', window.cameraError);
          draw();
          clearInterval(window.drawing);
          window.oldStream = window.testStream;
          window.testStream = canvas.captureStream(20);
          const track = window.testStream.getVideoTracks()[0];
          const id = video.deviceId?.exact ?? 'one';
          Object.defineProperty(track, 'getSettings', { value: () => ({ deviceId: id }) });
          window.drawing = setInterval(draw, 50);
          return window.testStream;
        },
        enumerateDevices: async () =>
          ['one', 'two'].map((deviceId) => ({
            deviceId,
            kind: 'videoinput',
            label: 'Mock ' + deviceId,
          })),
      },
    });
    window.addEventListener('lumo:tracking', ({ detail }) => {
      window.latestTracking = detail;
      if (detail.motion) window.earlyTracking = detail;
    });
  };
  await page.evaluate(mockCamera);
  await click('#modeAR');
  for (const [error, hint] of [
    ['NotAllowedError', 'настройках сайта'],
    ['NotFoundError', 'не найдена'],
    ['NotReadableError', 'другие приложения'],
  ]) {
    await page.evaluate((name) => {
      window.cameraError = name;
    }, error);
    await click('#startAR');
    await page.waitForSelector('#arError', { state: 'visible' });
    assert.ok((await page.textContent('#arError')).includes(hint));
    assert.equal(await page.evaluate(() => !!window.testStream), false);
  }
  await page.evaluate(() => {
    window.cameraError = null;
  });
  // A stale tab can load the UI but fail to fetch the worker on AR startup.
  await page.route('**/worker.js', (route) => route.abort('connectionrefused'), { times: 1 });
  await click('#startAR');
  await page.waitForSelector('#arError', { state: 'visible' });
  assert.match(await page.textContent('#arError'), /Не загрузился модуль трекера/);
  assert.equal(await page.evaluate(() => window.testStream.getTracks()[0].readyState), 'ended');
  console.log('OK unavailable tracker module and stream cleanup');
  await page.setInputFiles('#intrinsics', {
    name: 'profile.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify({ width: 640, height: 480, fx: 550, fy: 550, cx: 320, cy: 240 })),
  });
  await click('#startAR');
  await page.waitForFunction(
    () =>
      !document.querySelector('#feed').hidden &&
      document.querySelector('#status').textContent.includes('Метка найдена') &&
      document.querySelector('#status').title.includes('Профиль камеры')
  );
  await page.waitForFunction(() => document.querySelector('#fps').textContent.includes('кадр/с'));
  assert.deepEqual(
    await page.evaluate(() => [window.latestTracking.path, window.latestTracking.background]),
    ['track', 'bitmaprenderer']
  );
  // A short interruption should ease into a displaced marker. Inspect the
  // real Three.js anchor, including frames between camera callbacks.
  await page.evaluate(() => {
    let anchor = window.__IMG2THREEJS_VIEWER__.scene;
    while (anchor.matrixAutoUpdate && anchor.parent) anchor = anchor.parent;
    const position = () => -anchor.matrix.elements[12] / anchor.matrix.elements[14];
    let from, first, duration;
    function check({ detail: d }) {
      if (d.state === 'predicted' || d.state === 'fading') {
        from = position();
        window.shiftX = 64;
        window.occluded = false;
      } else if (from != null && d.state === 'tracking') {
        if (first == null) {
          first = position();
          duration = d.recoveryMs;
        } else if (!d.recoveryMs) {
          window.removeEventListener('lumo:tracking', check);
          window.recovered = { duration, ratio: (first - from) / (position() - from) };
        }
      }
    }
    window.addEventListener('lumo:tracking', check);
    window.occluded = true;
  });
  await page.waitForFunction(() => window.recovered);
  const recovery = await page.evaluate(() => window.recovered);
  assert.ok(recovery.duration >= 50 && recovery.duration <= 120, JSON.stringify(recovery));
  assert.ok(Math.abs(recovery.ratio - 0.25) < 0.04, JSON.stringify(recovery));
  console.log('OK visible recovery', recovery);
  await page.evaluate(() => (window.occluded = true));
  await page.waitForFunction(() => document.querySelector('#model').style.opacity === '0');
  await page.waitForFunction(() => window.latestTracking.state === 'lost');
  const draws = await page.evaluate(() => window.latestTracking.renders);
  const frame = await page.evaluate(() => window.latestTracking.frame);
  await page.waitForFunction((n) => window.latestTracking.frame >= n + 4, frame);
  assert.equal(await page.evaluate(() => window.latestTracking.renders), draws);
  await page.evaluate(() => {
    window.reveal = [];
    window.addEventListener('lumo:tracking', function start({ detail }) {
      if (detail.id !== 0) return;
      window.removeEventListener('lumo:tracking', start);
      function read() {
        const alpha = Number(document.querySelector('#model').style.opacity);
        window.reveal.push(alpha);
        if (alpha < 1) requestAnimationFrame(read);
      }
      read();
    });
    window.occluded = false;
  });
  await page.waitForFunction(
    () =>
      document.querySelector('#model').style.opacity === '1' &&
      document.querySelector('#status').textContent.includes('Метка найдена')
  );
  assert.equal(await page.evaluate(() => window.latestTracking.recoveryMs), 0);
  await page.waitForFunction(() => window.reveal.at(-1) === 1);
  const reveal = await page.evaluate(() => window.reveal);
  assert.ok(
    reveal[0] === 0.1 && reveal.every((v, i) => !i || v >= reveal[i - 1]),
    JSON.stringify(reveal)
  );
  console.log('OK loss and fade-in', reveal);
  await page.selectOption('#cameraChoice', 'two');
  await page.waitForFunction(
    () =>
      window.oldStream?.getVideoTracks()[0].readyState === 'ended' &&
      document.querySelector('#cameraChoice').value === 'two' &&
      document.querySelector('#trackingLabel').textContent.includes('Метка найдена')
  );
  await click('#mode3');
  assert.equal(
    await page.evaluate(() => {
      clearInterval(window.drawing);
      return window.testStream.getTracks()[0].readyState;
    }),
    'ended'
  );
  for (const [path, background, manual] of [
    ['video', 'bitmaprenderer'],
    ['bitmap', '2d'],
    ['video', 'native'],
    ['video', 'native', true],
    ['video', 'native', 'flow'],
  ]) {
    await page.goto(
      origin +
        '/studio/?measure&capture=' +
        path +
        (background === '2d' ? '&canvas2d' : '') +
        (background === 'native' && !manual ? '&background=native' : '')
    );
    await waitReady();
    await page.evaluate(mockCamera);
    // On Safari a live WebRTC stream can present new frames with mediaTime
    // pinned at zero. Verify both video-element paths keep tracking in this case.
    await page.evaluate(() => {
      const video = document.querySelector('#video');
      const next = video.requestVideoFrameCallback.bind(video);
      video.requestVideoFrameCallback = (cb) =>
        next((now, metadata) => cb(now, { ...metadata, mediaTime: 0 }));
    });
    await click('#modeAR');
    assert.equal(
      await page.inputValue('#videoMode'),
      background === 'native' && !manual ? 'sync' : 'paired'
    );
    if (manual) {
      await click('#ar summary');
      await page.selectOption('#videoMode', manual === 'flow' ? 'flow' : 'raw');
    }
    await click('#startAR');
    await page.waitForFunction(
      () =>
        window.latestTracking?.state === 'tracking' &&
        window.latestTracking.period &&
        window.latestTracking.frame >= 6 &&
        window.latestTracking.presented >= 6
    );
    assert.deepEqual(
      await page.evaluate(() => [window.latestTracking.path, window.latestTracking.background]),
      [path, background]
    );
    if (background === 'native') {
      if (manual === 'flow') {
        await page.evaluate(() => (window.shiftX = 105));
        await page.waitForFunction(() => window.earlyTracking?.motion.dx > 100);
        assert.ok(
          await page.evaluate(() => window.earlyTracking.earlyMs <= window.earlyTracking.roundtrip)
        );
      }
      if (manual) assert.equal(await page.evaluate(() => window.latestTracking.leadMs), 0);
      assert.deepEqual(
        await page.evaluate(() => {
          const video = document.querySelector('#video'),
            model = document.querySelector('#model');
          const a = video.getBoundingClientRect(),
            b = model.getBoundingClientRect();
          return [
            !video.hidden && !video.paused && !!video.srcObject,
            document.querySelector('#feed').hidden,
            window.latestTracking.poseOnly,
            model.getContext('webgl2').getContextAttributes().alpha,
            a.width > 0 &&
              a.height > 0 &&
              ['top', 'left', 'width', 'height'].every((k) => Math.abs(a[k] - b[k]) < 1),
          ];
        }),
        [true, true, true, true, true]
      );
    }
    await click('#mode3');
    assert.ok(
      await page.evaluate(() => {
        const video = document.querySelector('#video');
        return video.hidden && !video.srcObject;
      })
    );
    assert.equal(
      await page.evaluate(() => {
        clearInterval(window.drawing);
        return window.testStream.getTracks()[0].readyState;
      }),
      'ended'
    );
  }
  console.log(
    'OK AR demo, permissions, camera selection, track/video/bitmap, profile, loss, paused rendering, recovery and cleanup'
  );
  await page.goto(origin + '/studio/?sample=flight');
  await waitReady();
  await expectName('Ракета');
  assert.equal((await clips()).length, 5);
  assert.equal(requests.length, 1);
  await click('#showAR');
  await click('#testAR');
  await page.waitForFunction(() =>
    document.querySelector('#status').textContent.includes('Метка найдена')
  );
  assert.equal(await page.textContent('#placement'), 'На столе');
  await click('#placement');
  assert.equal(await page.textContent('#placement'), 'На листе');
  await click('#mode3');
  console.log('OK saved design, no extra requests, AR tabletop and page placements');
  await click('#ai');
  await click('#aiMode');
  await click('#target');
  await page.selectOption('#provider', 'custom');
  await page.fill('#llm', 'mock-vision');
  await click('#preferences .primary');
  await click('.ideas button:first-child');
  await click('#create');
  await expectName('Кот-космонавт');
  assert.ok(requests.at(-1).body.messages[0].content.includes('astronaut'));
  const poses = await clips();
  assert.equal(poses[0], 'Невесомость');
  await click('#download');
  const suit = await download('#glb');
  await click('#examples .thumb');
  await expectName('Бип');
  await page.setInputFiles('#files', suit);
  await expectName('Кот-космонавт');
  assert.deepEqual(await clips(), poses);
  await click('.clip:nth-child(2)');
  await click('#play');
  const paw = () =>
    page.evaluate(() =>
      window.__IMG2THREEJS_VIEWER__.scene.getObjectByName('PawR').quaternion.toArray()
    );
  const firstPose = await paw();
  await page.locator('#seek').fill('0.25');
  assert.notDeepEqual(await paw(), firstPose);
  await page.setInputFiles('#files', 'lab/studio/astro.json');
  await page.waitForFunction(() => document.querySelector('.clip span').textContent === 'Приветствие');
  assert.equal((await clips()).length, 5);
  await page.emulateMedia({ colorScheme: 'dark' });
  await theme('system', 'dark');
  await click('#download');
  const recovered = JSON.parse(await readFile(await download('#json'), 'utf8'));
  assert.equal(recovered.astronaut.species, 'cat');
  assert.equal(recovered.astronaut.suit, '#e8e8e8');
  assert.equal(requests.length, 2);
  console.log('OK astronaut preset, exported paw animation, offline recovery of original JSON');
  await page.goto(origin + '/studio/?draw');
  await waitReady();
  for (const width of [320, 390, 610, 1024]) {
    await page.setViewportSize({ width, height: 844 });
    assert.ok(
      await page.evaluate(() => {
        const d = document.querySelector('#creator');
        return d.scrollWidth <= d.clientWidth && d.getBoundingClientRect().right <= innerWidth;
      }),
      'drawing dialog ' + width
    );
  }
  await page.setViewportSize({ width: 1250, height: 950 });
  const rect = await page.locator('#pad').boundingBox();
  const xy = (x, y) => [rect.x + rect.width * x, rect.y + rect.height * y];
  await page.mouse.move(...xy(0.23, 0.26));
  await page.mouse.down();
  for (const [x, y] of [
    [0.76, 0.26],
    [0.71, 0.66],
    [0.39, 0.75],
    [0.23, 0.26],
  ])
    await page.mouse.move(...xy(x, y));
  await page.mouse.up();
  await click('#inks button:nth-child(4)');
  await click('#bucket');
  await page.mouse.click(...xy(0.5, 0.4));
  await click('#bucket');
  const fillColor = () =>
    page.locator('#pad').evaluate((e) => e.getContext('2d').getImageData(360, 288, 1, 1).data[0]);
  assert.equal(await fillColor(), 53);
  await click('#undoStroke');
  assert.equal(await fillColor(), 255);
  await click('#clearPad');
  assert.ok(await page.isDisabled('#usePaper'));
  await page.setInputFiles('#paperFile', 'lab/studio/sketch.png');
  await page.waitForSelector('#usePaper:enabled');
  const beforeHandoff = await page.locator('#pad').evaluate((e) => e.toDataURL());
  await click('#paperAI');
  assert.ok(await page.isVisible('#reference'));
  assert.equal(requests.length, 2);
  await click('#tracePhoto');
  await page.waitForSelector('#usePaper:enabled');
  assert.ok(beforeHandoff === (await page.locator('#pad').evaluate((e) => e.toDataURL())));
  await page.selectOption('#gesture', 'wings');
  await click('#usePaper');
  await expectName('Мой рисунок');
  assert.equal((await clips())[0], 'Полёт');
  await click('#download');
  const sculpted = await download('#glb');
  const binary = await readFile(sculpted);
  const scene = JSON.parse(binary.subarray(20, 20 + binary.readUInt32LE(12)));
  assert.equal(scene.skins[0].joints.length, 4);
  assert.equal(scene.images.length, 1);
  assert.equal(scene.animations.length, 5);
  await click('#save');
  await page.waitForSelector('#save[aria-pressed=true]');
  await page.reload();
  await waitReady();
  await click('nav [data-open=library]');
  await click('#saved');
  await click('.library .thumb');
  await expectName('Мой рисунок');
  const wing = () =>
    page.evaluate(() =>
      window.__IMG2THREEJS_VIEWER__.scene.getObjectByName('DrawingBone1').quaternion.toArray()
    );
  const restWing = await wing();
  await page.locator('#seek').fill('0.06');
  assert.notDeepEqual(await wing(), restWing);
  assert.equal(requests.length, 2);
  console.log(
    'OK freehand contour, fill and undo, local upload, AI handoff, textured skin and saved GLB'
  );
  await page.goto(origin + '/studio/?draw=sketch');
  await page.waitForSelector('#rigPaper:enabled');
  const pad = () => page.locator('#pad').evaluate((e) => e.toDataURL());
  const original = await pad();
  await click('#rigPaper');
  assert.equal(requests.length, 2);
  await click('#rigTarget');
  await page.selectOption('#provider', 'custom');
  await page.fill('#llm', 'mock-vision');
  await click('#preferences .primary');
  await page.fill('#rigHint', 'Скат');
  await click('#analyze');
  await page.waitForSelector('#bones:visible');
  assert.equal(requests.length, 3);
  assert.match(requests.at(-1).body.messages[1].content[0].text, /Скат/);
  assert.equal(requests.at(-1).body.messages[1].content[1].type, 'image_url');
  assert.ok(original === (await pad()));
  await click('#toggleBones');
  assert.ok(await page.isHidden('#bones'));
  await click('#clearPad');
  assert.ok(await page.isDisabled('#rigPaper'));
  await click('#undoStroke');
  await page.waitForSelector('#bones:visible');
  assert.ok(original === (await pad()));
  await page.selectOption('#gesture', 'soft');
  await page.waitForSelector('#bones', { state: 'hidden' });
  await page.selectOption('#gesture', 'guided');
  await page.waitForSelector('#bones:visible');
  await click('#usePaper');
  await expectName(sampleRig.guide.name);
  await click('#download');
  const rigged = await download('#glb');
  const buffer = await readFile(rigged);
  const docRig = JSON.parse(buffer.subarray(20, 20 + buffer.readUInt32LE(12)));
  assert.equal(docRig.skins[0].joints.length, 1 + 2 * sampleRig.guide.parts.length);
  assert.equal(docRig.images.length, 1);
  assert.equal(docRig.animations.length, 5);
  await click('#examples .thumb');
  await expectName('Бип');
  await page.setInputFiles('#files', rigged);
  await expectName(sampleRig.guide.name);
  const joints = () =>
    page.evaluate(() => {
      const list = [];
      window.__IMG2THREEJS_VIEWER__.scene.traverse((o) => {
        if (o.isBone && o.name.startsWith('ArtFlex')) list.push(o.quaternion.toArray());
      });
      return list;
    });
  const start = await joints();
  await page.locator('#seek').fill('0.12');
  const moved = await joints();
  assert.equal(start.length, sampleRig.guide.parts.length);
  start.forEach((v, i) => assert.notDeepEqual(v, moved[i]));
  await page.goto(origin + '/studio/?draw=rigged');
  await page.waitForSelector('#bones:visible');
  assert.equal(requests.length, 3);
  for (const width of [320, 390, 610, 820]) {
    await page.setViewportSize({ width, height: 844 });
    assert.ok(await page.locator('#creator').evaluate((d) => d.scrollWidth <= d.clientWidth));
  }
  console.log(
    'OK vision rig, preserved drawing, undo, local toggle, GLB joint replay and offline sample'
  );
  await page.goto(origin + '/studio/?sample=ray');
  await waitReady();
  await expectName(sampleRig.guide.name);
  assert.equal((await clips())[0], 'Плавание');
  assert.equal(requests.length, 3);
  assert.deepEqual(errors, []);
} finally {
  await browser?.close();
  server.kill();
  provider.close();
  if (tmp) await rm(tmp, { recursive: true, force: true });
}
