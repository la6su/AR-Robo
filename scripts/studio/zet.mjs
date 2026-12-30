// Run with 1280x720 90 --ray for native 420v. Use --ffmpeg to reproduce the old input.
// Mac camera integration test. Live AVFoundation input -> local in-memory pipe ->
// CanvasCaptureMediaStream -> the normal Lumo worker, compositor and animation player.
// No camera frame is saved or sent over the network. Only numeric observations leave the browser.
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import { chromium } from 'playwright';
import { setTimeout as delay } from 'node:timers/promises';
import { createInterface } from 'node:readline';
import { createSession, percentile } from '../../lab/metrics.js';
import assert from 'node:assert/strict';
import { raster } from './raster.mjs';
import { nativeBinary, summarizeTimes } from './zet-macos.mjs';
const ray = process.argv.includes('--ray');
const control = process.argv.includes('--control');
const native =
  !control && !process.argv.includes('--ffmpeg') && (ray || process.argv.includes('--native'));
const executable = native ? await nativeBinary() : null;
const reference = 'results/studio/rigged/zet-1798594122349.json';
const asset = ray ? 'ray.glb' : 'flight-fit.glb';
const dir = ray ? 'results/studio/rigged/' : 'results/studio/vision/',
  origin = 'http://127.0.0.1:8079';
const out = dir + (control ? 'control-' : 'zet-') + Date.now() + '.json';
const resolution = control ? '800x450' : process.argv[2] || '1280x720';
const seconds = Math.min(120, Number(process.argv[3] || 60));
assert.ok(Number.isFinite(seconds) && seconds > 0 && /^\d+x\d+$/.test(resolution));
const cli = createInterface({ input: process.stdin, terminal: false });
let stopped = false,
  phase = 'still',
  camera,
  source,
  sourceDone,
  capture,
  modeFallback = false,
  latest,
  firstInput,
  lastInput,
  seq = 0,
  delivered = 0,
  errors = '';
cli.on('line', (line) => {
  const s = line.trim();
  if (s === 'stop') stopped = true;
  else if (['hand', 'edge', 'still', 'return'].includes(s)) phase = s;
  console.log('CUE', phase, seq);
});
const browser = await chromium.launch({ args: ['--enable-unsafe-swiftshader'] });
function closeCamera() {
  if (source && !source.killed && source.exitCode === null) {
    source.kill('SIGTERM');
    // Let NV12 finish its last frame before FFmpeg sees EOF.
    setTimeout(() => {
      if (source.exitCode === null) source.kill('SIGKILL');
    }, 2000).unref();
  }
  if (native && source && source.exitCode === null) return;
  if (!camera || camera.killed) return;
  // Release a pending read from pipe:0 even when synthetic production has stopped.
  if (control) camera.stdin.end();
  camera.kill('SIGTERM');
}
process.once('exit', closeCamera);
try {
  const page = await browser.newPage({ viewport: { width: 980, height: 740 }, reducedMotion: 'reduce' });
  page.on('pageerror', (e) => console.log(e.name, e.message.slice(0, 100)));
  await page.route('**/*', async (r) => {
    const url = r.request().url();
    if (url === origin + '/zet-live-frame') {
      while (!stopped && (!latest || delivered === seq)) await delay(5);
      if (stopped) return r.abort().catch(() => {});
      delivered = seq;
      return r
        .fulfill({ body: latest, contentType: 'image/jpeg', headers: { 'Cache-Control': 'no-store' } })
        .catch(() => {});
    }
    if (!url.startsWith(origin + '/') || url.includes('/api/lumo/create')) return r.abort();
    return r.continue();
  });
  await page.goto(
    origin + '/studio/?measure' + (process.argv.includes('--compare') ? '&compareResolution' : '')
  );
  await page.waitForFunction(() => window.__IMG2THREEJS_READY__);
  await page.setInputFiles('#files', dir + asset);
  await page.waitForFunction(
    (name) => document.querySelector('#name').textContent === name,
    asset.slice(0, -4)
  );
  const clips = await page.locator('.clip span').allTextContents();
  assert.equal(clips.length, 5);
  if (ray) assert.equal(clips[0], 'Плавание');
  const joints = ray
    ? await page.evaluate(() => {
        const names = [];
        window.__IMG2THREEJS_VIEWER__.scene.traverse((o) => {
          if (o.isBone && /^Art(Joint|Flex)\d+$/.test(o.name)) names.push(o.name);
        });
        return names;
      })
    : [];
  if (ray) assert.equal(joints.length, 6);
  await page.evaluate(
    ({ masks, joints }) => {
      let anchor = null,
        first = 0;
      const phases = new Map();
      if (masks) {
        // Draw only into the captured input. Do not send stage names or coordinates to the detector.
        const post = Worker.prototype.postMessage;
        Worker.prototype.postMessage = function (data, transfer) {
          if (!anchor || !data?.bitmap) return post.call(this, data, transfer);
          const n = data.frameId - first;
          let phase = 'visible',
            shift = 0;
          if (n === 18) phase = 'brief';
          if (n >= 36 && n < 42) phase = 'half';
          if (n >= 62 && n < 74) phase = 'full';
          if (n >= 98 && n < 126) {
            phase = 'towardEdge';
            shift = Math.round(anchor.x * Math.min((n - 97) / 11, 1, (126 - n) / 11));
            if (shift === Math.round(anchor.x)) phase = 'edge';
          }
          phases.set(data.frameId, phase);
          if (phase === 'visible') return post.call(this, data, transfer);
          const { bitmap } = data;
          const c = new OffscreenCanvas(
              bitmap.displayWidth ?? bitmap.width,
              bitmap.displayHeight ?? bitmap.height
            ),
            ctx = c.getContext('2d', { alpha: false });
          ctx.fillStyle = '#827975';
          ctx.fillRect(0, 0, c.width, c.height);
          ctx.drawImage(bitmap, -shift, 0);
          bitmap.close();
          if (!shift) {
            ctx.fillStyle = '#ce9878';
            ctx.fillRect(
              phase === 'half' ? anchor.x : anchor.x - anchor.side,
              0,
              anchor.side * 2,
              c.height
            );
          }
          data.bitmap = c.transferToImageBitmap();
          return post.call(this, data, [data.bitmap]);
        };
      }
      const c = document.createElement('canvas'),
        ctx = c.getContext('2d', { alpha: false });
      const get = async () => {
        const r = await fetch('/zet-live-frame', { cache: 'no-store' });
        const frame = await createImageBitmap(await r.blob());
        if (c.width !== frame.width || c.height !== frame.height) {
          c.width = frame.width;
          c.height = frame.height;
        }
        ctx.drawImage(frame, 0, 0);
        frame.close();
      };
      Object.defineProperty(navigator, 'mediaDevices', {
        value: {
          enumerateDevices: async () => [],
          getUserMedia: async (constraints) => {
            if (constraints.audio !== false) throw Error('audio not allowed');
            await get();
            const stream = c.captureStream(0),
              track = stream.getVideoTracks()[0];
            window.track = track;
            (async () => {
              while (track.readyState === 'live') {
                await get();
                track.requestFrame();
              }
            })().catch(() => {});
            return stream;
          },
        },
      });
      window.rows = [];
      window.addEventListener('lumo:tracking', ({ detail: r }) => {
        if (masks && !anchor && r.id === 0 && r.hamming === 0) {
          anchor = { x: r.corners.reduce((s, p) => s + p[0], 0) / 4, side: r.side };
          first = r.frame;
        }
        if (masks) r.mask = phases.get(r.frame) || 'prepare';
        const scene = window.__IMG2THREEJS_VIEWER__.scene;
        const o = scene.getObjectByName('Part4');
        const clip = document.querySelector('.clip[aria-pressed=true] span').textContent;
        const item = {
          ...r,
          clip,
          ...(joints.length
            ? {
                rotations: joints.map((name) => scene.getObjectByName(name).quaternion.toArray()),
              }
            : {
                scaleY: o?.scale.y,
                angleY: o?.parent?.parent?.parent?.rotation.y,
              }),
          playhead: Number(document.querySelector('#seek').value),
        };
        if ((r.frame - 1) % (joints.length ? 5 : 10) === 0) {
          // Sample alpha of the transparent WebGL layer only, never the camera feed.
          const gl = document.querySelector('#model').getContext('webgl2');
          const pixels = new Uint8Array(4 * gl.drawingBufferWidth * gl.drawingBufferHeight);
          gl.readPixels(
            0,
            0,
            gl.drawingBufferWidth,
            gl.drawingBufferHeight,
            gl.RGBA,
            gl.UNSIGNED_BYTE,
            pixels
          );
          let count = 0;
          for (let i = 3; i < pixels.length; i += 4) if (pixels[i] > 200) count++;
          item.opaquePixels = count;
        }
        window.rows.push(item);
      });
    },
    { masks: process.argv.includes('--masks'), joints }
  );
  await page.click('#play');
  await page.click('#showAR');
  const started = new Date().toISOString();
  if (native) {
    source = spawn(executable, ['stream', resolution + '/420v', '30', String(Math.ceil(seconds + 5))], {
      stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
    });
    let text = '';
    source.stdout.on('data', (d) => {
      text += d;
    });
    source.stderr.on('data', (d) => {
      errors = (errors + String(d)).slice(-600);
    });
    source.on('error', (e) => {
      errors = e.message;
      stopped = true;
    });
    sourceDone = new Promise((resolve) =>
      source.once('close', (code) => {
        if (code === 0 && text) {
          try {
            capture = JSON.parse(text);
            capture.presentation = summarizeTimes(capture.pts);
            capture.delivery = summarizeTimes(capture.arrival);
          } catch (e) {
            errors += e.message;
          }
        } else if (!errors) errors = 'Native ZET capture failed';
        resolve();
      })
    );
  }
  camera = spawn(
    'ffmpeg',
    [
      '-hide_banner',
      '-nostdin',
      '-loglevel',
      'warning',
      ...(control || native
        ? [
            '-f',
            'rawvideo',
            '-pix_fmt',
            native ? 'nv12' : 'gray',
            '-s',
            resolution,
            '-framerate',
            native ? '30' : '10',
            '-i',
            'pipe:0',
          ]
        : [
            '-f',
            'avfoundation',
            '-framerate',
            '30',
            '-video_size',
            resolution,
            '-pixel_format',
            'uyvy422',
            '-i',
            'ZET USB WEBCAM:none',
          ]),
      '-an',
      ...(ray ? ['-frames:v', String(Math.ceil((seconds + 5) * 30))] : ['-t', String(seconds + 5)]),
      '-vf',
      'scale=800:450:force_original_aspect_ratio=decrease',
      '-fps_mode',
      'passthrough',
      '-pix_fmt',
      'yuvj420p',
      '-c:v',
      'mjpeg',
      '-q:v',
      '2',
      '-threads',
      '2',
      '-f',
      'image2pipe',
      'pipe:1',
    ],
    { stdio: [control || native ? 'pipe' : 'ignore', 'pipe', 'pipe'] }
  );
  camera.on('error', (e) => {
    errors = e.message;
    stopped = true;
    closeCamera();
  });
  if (native) {
    camera.stdin.on('error', (e) => {
      if (!stopped) errors += e.message;
    });
    source.stdio[3].pipe(camera.stdin);
  }
  if (control) {
    // Match the cadence of the recorded corner data using fresh synthetic pixels.
    const { frames } = JSON.parse(await fs.readFile(reference, 'utf8'));
    let index = 0;
    camera.stdin.on('error', (e) => {
      if (!stopped) console.warn(e.message);
    });
    const timer = setInterval(() => {
      if (stopped || camera.stdin.destroyed) return clearInterval(timer);
      if (!camera.stdin.writableNeedDrain)
        camera.stdin.write(raster(frames[index++ % frames.length].corners, 800, 450));
    }, 100);
    timer.unref();
  }
  let pending = Buffer.alloc(0);
  camera.stderr.on('data', (d) => {
    errors = (errors + String(d)).slice(-600);
    if (!modeFallback && /falling back to default/i.test(errors)) {
      modeFallback = true;
      console.warn('FFmpeg could not set the requested camera mode. Measuring the fallback.');
    }
  });
  camera.stdout.on('data', (d) => {
    pending = Buffer.concat([pending, d]);
    let end;
    while ((end = pending.indexOf(Buffer.from([255, 217]))) >= 0) {
      latest = pending.subarray(0, end + 2);
      lastInput = performance.now();
      firstInput ??= lastInput;
      seq++;
      pending = pending.subarray(end + 2);
    }
  });
  camera.on('close', (code, signal) => {
    if (!stopped) console.warn('Capture ended', code, signal, errors);
    stopped = true;
  });
  console.log(
    control ? 'Synthetic control' : native ? 'ZET 420v native' : 'ZET via FFmpeg',
    started,
    resolution
  );
  await page.click('#startAR');
  const frames = [],
    began = Date.now();
  let firstVisible,
    nextLog = 0,
    switched = 0;
  while (!stopped && Date.now() - began < seconds * 1000) {
    await delay(240);
    const batch = await page.evaluate(() => window.rows.splice(0));
    for (const row of batch) frames.push({ ...row, phase: row.mask || phase });
    const ms = Date.now() - began;
    if (ms > nextLog) {
      const t = frames.at(-1);
      console.log(
        Math.round(ms / 1000),
        's',
        seq,
        'in',
        frames.length,
        'processed',
        t?.state,
        t?.session.detected,
        'hits',
        Math.round(t?.holdMs ?? 0),
        'ms',
        t?.clip
      );
      nextLog = ms + 2600;
    }
    if (!frames.length && ms > 11000) {
      console.log('no stream', await page.textContent('#arError'));
      break;
    }
    if (ray) {
      // Wait for a real pose before timing each clip. If hands move the
      // marker, restart the interval from the next usable tracking sample.
      for (const row of batch) {
        if (row.clip !== clips[switched]) continue;
        if (!row.holdMs && row.state !== 'tracking') firstVisible = undefined;
        else firstVisible ??= row.start;
      }
      if (firstVisible == null || frames.at(-1)?.start - firstVisible < 6900) continue;
      if (switched === clips.length - 1) break;
      firstVisible = undefined;
    }
    if (ray || (frames.length > 10 && ms > 7500 * (switched + 1))) {
      switched = switched + 1;
      await page
        .locator('.clip')
        .nth(switched % clips.length)
        .click();
    }
  }
  stopped = true;
  closeCamera();
  await page.click('#mode3');
  const ended = await page.evaluate(() => window.track?.readyState === 'ended');
  if (sourceDone) await sourceDone;
  if (!frames.length) throw Error(errors || 'No camera frames');
  if (
    native &&
    (!capture?.presentation ||
      capture.active !== resolution + '/420v' ||
      capture.active !== capture.output)
  )
    throw Error('Could not verify ZET capture format and cadence. ' + errors);
  const final = frames.at(-1),
    first = frames[0],
    N = frames.length;
  const fixed = createSession();
  for (const f of frames) {
    fixed.record({ start: f.start, frameId: f.frame, detected: f.id === 0, state: f.state });
  }
  const gaps = frames.slice(1).map((f, i) => f.start - frames[i].start);
  const stats = {
    baselineHits: frames[0].baseline ? frames.filter((f) => f.baseline?.hit).length : null,
    ...final.session,
    analysisHz: ((N - 1) * 1000) / (final.start - first.start),
    resolution: [first.w, first.h],
    sourceImages: seq,
    modeFallback,
    ...(native && {
      nativeHz: capture.presentation.fps,
      nativeFrames: capture.pts.length,
      nativeDrops: capture.dropped,
      sameLumaGrid: capture.identicalNeighbors,
    }),
    sourceHz: seq > 1 ? ((seq - 1) * 1000) / (lastInput - firstInput) : null,
    renderHz: ((final.renders - first.renders) * 1000) / (final.start - first.start),
    paths: [...new Set(frames.map((f) => f.path))],
    background: first.background,
    gapMs: [percentile(gaps), percentile(gaps, 0.95), Math.max(...gaps)],
    gapsOver150: gaps.filter((dt) => dt > 150).length,
    fixed150: fixed.read(),
    streamEnded: ended,
  };
  for (const k of [
    'ms',
    'roundtrip',
    'rms',
    'renderMs',
    'side',
    'hamming',
    'captureMs',
    'workerMs',
    'period',
    'windowMs',
  ]) {
    const values = frames.map((f) => f[k]).filter(Number.isFinite);
    stats[k] = [
      percentile(values),
      percentile(values, 0.95),
      values.length ? Math.max(...values) : null,
    ];
  }
  const byClip = Object.fromEntries(
    clips.map((c) => {
      const f = frames.filter((r) => r.clip === c && r.alpha > 0);
      return [
        c,
        {
          visible: f.length,
          playheadSamples: new Set(f.map((r) => r.playhead)).size,
          nonempty: f.filter((r) => r.opaquePixels > 0).length,
          ...(ray
            ? {
                tracking: f.filter((r) => r.id === 0).length,
                renderedSamples: f.filter((r) => Number.isFinite(r.opaquePixels)).length,
                jointRangeDeg: joints.map((_, i) => {
                  const q = f[0]?.rotations[i];
                  if (!q) return null;
                  const distances = f.map((r) =>
                    Math.abs(r.rotations[i].reduce((s, x, k) => s + x * q[k], 0))
                  );
                  return +((Math.acos(Math.min(1, ...distances)) * 360) / Math.PI).toFixed(1);
                }),
              }
            : { scaleSamples: new Set(f.map((r) => r.scaleY)).size }),
        },
      ];
    })
  );
  await fs.writeFile(
    out,
    JSON.stringify({
      started,
      source: control
        ? 'Synthetic ID 0, coordinates from ' + reference + ', no camera'
        : native
          ? 'ZET USB WEBCAM via native AVFoundation 420v, NV12 pipe to FFmpeg, MJPEG in memory, no audio'
          : 'ZET USB WEBCAM via FFmpeg avfoundation uyvy422, MJPEG in memory, no audio',
      capture,
      resolution,
      asset,
      ...(ray && { joints }),
      stats,
      byClip,
      frames,
    }),
    { flag: 'wx' }
  );
  console.log(out, JSON.stringify({ stats, byClip }));
  if (
    ray &&
    Object.values(byClip).some(
      (c) =>
        !c.renderedSamples ||
        c.nonempty !== c.renderedSamples ||
        c.playheadSamples < 2 ||
        !c.jointRangeDeg.every((d) => d > 0)
    )
  ) {
    console.warn(
      'Incomplete AR test: not all five clips have visible pixels and motion at all six joints.'
    );
    process.exitCode = 2;
  }
} finally {
  stopped = true;
  closeCamera();
  cli.close();
  await browser.close();
}
