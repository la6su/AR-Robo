// A short-lived loopback origin for the installed macOS browsers.
// Browser camera by default. Only --av opens a single-use native ZET pipe.
import { createServer } from 'node:http';
import fs from 'node:fs/promises';
import { resolve, extname, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { summary } from './zet-web-stats.mjs';
import { analyze } from './optical-stats.mjs';
import { previewStats } from './preview-stats.mjs';
import { layerStats } from './layer-stats.mjs';
import { analyzeSweep, saveSweep } from './sweep-stats.mjs';
import { analyzeRange, saveRange } from './range-stats.mjs';
import { analyzeLive, saveCatchup } from './catchup-live.mjs';
import { analyzeResponse, saveResponse } from './response.mjs';
import { exposureBench, buildExposure, validExposure } from './zet-exposure.mjs';

const apps = { safari: 'com.apple.Safari', yandex: 'ru.yandex.desktop.yandex-browser' };
const browser = process.argv[2];
const controlled = process.argv.includes('--braking-control');
const stressMotion = process.argv.includes('--target-motion-stress');
const fastReturnPair = process.argv.includes('--fast-return');
const resumePair = fastReturnPair || process.argv.includes('--resume');
const naturalMotion = resumePair || process.argv.includes('--target-motion');
const motionPair = naturalMotion || stressMotion;
const jerkPair = motionPair || process.argv.includes('--jerk');
const brakePair = jerkPair || process.argv.includes('--soft-brake');
const braking = controlled || process.argv.includes('--braking');
const catchup = brakePair || braking || process.argv.includes('--catchup');
const velocity = catchup || process.argv.includes('--velocity');
const range = velocity || process.argv.includes('--range');
const sweep = range || process.argv.includes('--sweep');
if (sweep && process.argv.length !== 4) throw Error('Use --sweep alone');
const edgeTurns = process.argv.includes('--edge-turns');
const hiddenTurns = edgeTurns || process.argv.includes('--hidden-turns');
const turns = hiddenTurns || process.argv.includes('--turns');
const recovery = turns || process.argv.includes('--recovery');
const drift = recovery || process.argv.includes('--drift');
if (drift && process.argv.length !== 4) throw Error('Use just one camera protocol');
const preview = process.argv.includes('--preview');
const av = process.argv.includes('--av'),
  reference = process.argv.includes('--reference');
const capturePair = av || reference;
if (capturePair && process.argv.length !== 4) throw Error('Run --av or --reference alone');
const exposure = process.argv.includes('--exposure') && exposureBench(browser);
const display = sweep || capturePair || !!exposure || process.argv.includes('--display');
const steady = display || process.argv.includes('--steady');
const flow = steady || process.argv.includes('--flow');
const layers = flow || process.argv.includes('--layers');
const optical = layers || process.argv.includes('--optical');
const pair = optical && process.argv.includes('--pair');
if (!Object.hasOwn(apps, browser)) throw Error('Use safari or yandex');
if (exposure) {
  if (process.argv.length !== 4) throw Error('Run --exposure without other camera flags');
  await buildExposure();
}
const id = randomUUID(),
  port = 8086,
  host = '127.0.0.1:' + port,
  origin = 'http://' + host;
const root = await fs.realpath('lab'),
  dir = 'results/studio/rigged/';
const mime = {
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.html': 'text/html',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
  '.glb': 'model/gltf-binary',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.json': 'application/json',
  '.woff2': 'font/woff2',
};
const started = new Date();
const out =
  dir +
  (drift
    ? recovery
      ? turns
        ? hiddenTurns
          ? edgeTurns
            ? 'edge-turns-'
            : 'hidden-turns-'
          : 'turns-'
        : 'recovery-'
      : 'drift-'
    : capturePair
      ? av
        ? 'av-'
        : 'reference-'
      : exposure
        ? 'exposure-'
        : preview
          ? 'preview-'
          : flow
            ? steady
              ? display
                ? sweep
                  ? range
                    ? velocity
                      ? catchup
                        ? brakePair
                          ? jerkPair
                            ? motionPair
                              ? naturalMotion
                                ? resumePair
                                  ? fastReturnPair
                                    ? 'fast-return-live-'
                                    : 'resume-live-'
                                  : 'response-'
                                : 'motion-live-'
                              : 'jerk-live-'
                            : 'soft-brake-live-'
                          : braking
                            ? controlled
                              ? 'braking-control-'
                              : 'braking-'
                            : 'catchup-'
                        : 'velocity-'
                      : 'range-'
                    : 'sweep-'
                  : 'display-'
                : 'steady-'
              : 'flow-'
            : layers
              ? 'layers-'
              : pair
                ? 'pixels-'
                : optical
                  ? 'optical-'
                  : 'web-') +
  browser +
  '-' +
  started.getTime() +
  '.json';
let done = false;
// In this optical test the monitor illuminates the scene. The system can
// dim the backlight even with a browser wake lock. Keep the assertion
// short and tied to fresh progress messages from the visible test tab.
let lastLight = -Infinity;
let closing;
const restore = () => (closing ??= exposure.close());
const server = createServer(async (req, res) => {
  function send(status, data = '', type = 'text/plain') {
    res.writeHead(status, {
      'Content-Type': type,
      'Cache-Control': 'no-store',
      'Permissions-Policy': 'camera=(self), microphone=()',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(data);
  }
  if (req.headers.host !== host) return send(403);
  const path = new URL(req.url, origin).pathname;
  try {
    if (
      req.method === 'POST' &&
      path === '/observe/' + id &&
      req.headers.origin === origin &&
      req.headers['content-type'] === 'application/json' &&
      !done
    ) {
      let text = '';
      req.setEncoding('utf8');
      for await (const part of req) {
        text += part;
        if (text.length > (sweep ? 10000000 : layers || drift ? 6000000 : 3500000)) return send(413);
      }
      const data = JSON.parse(text);
      if (exposure && data.exposureAction) {
        try {
          const value =
            data.exposureAction === 'restore'
              ? (await restore())?.restored
              : await exposure.advance(data.exposureAction);
          return send(200, JSON.stringify(value ?? {}), 'application/json');
        } catch (e) {
          await restore().catch(() => {});
          return send(200, JSON.stringify({ error: e.message }), 'application/json');
        }
      }
      if (!data.final) {
        if (capturePair && data.visible === 'visible' && data.frame && Date.now() - lastLight > 20000) {
          lastLight = Date.now();
          execFile('/usr/bin/caffeinate', ['-u', '-t', '5'], () => {});
        }
        console.log('WEB', JSON.stringify(data).slice(0, 440));
        return send(200);
      }
      if (preview) {
        let valid = data.ended && data.segments.length === 3 && !data.error;
        for (const s of data.segments) {
          try {
            s.stats = previewStats(s, data.period);
            valid &&= s.stats.valid;
            const { dx, ...numbers } = s.stats;
            console.log(s.name, JSON.stringify(numbers));
          } catch (e) {
            valid = false;
            console.log(e.message);
          }
        }
        const error = data.error || (!valid ? 'Проверьте качество оптического сигнала' : null);
        await fs.writeFile(out, JSON.stringify({ browser, started, ...data, error }) + '\n', {
          flag: 'wx',
        });
        console.log(out, error || 'OK', 'ended', data.ended);
        done = true;
        send(200, JSON.stringify({ error }), 'application/json');
        process.exitCode = valid ? 0 : 2;
        server.close();
        return;
      }
      for (const segment of data.segments) segment.stats = summary(segment.rows);
      if (exposure) {
        try {
          data.exposure = await restore();
          if (!data.error && !validExposure(browser, data.exposure))
            data.error = 'Нет подтверждения выдержки';
        } catch (e) {
          data.error = e.message;
        }
      }
      if (av) {
        data.nativeCapture = await closeAV();
        const c = data.nativeCapture;
        if (
          !data.error &&
          (!c ||
            c.code !== 0 ||
            c.error ||
            c.active !== '1280x720/420v' ||
            c.output !== c.active ||
            // A callback already in progress during SIGTERM can finish
            // after the last requested frame. Validate the observed range.
            c.frames < c.received ||
            c.frames - c.received > 1 ||
            c.sent + c.skipped > c.received ||
            c.acked > c.sent ||
            data.segments.some((s) =>
              s.rows.some(
                (r, i) =>
                  !Number.isInteger(r.presented) ||
                  r.presented < 1 ||
                  r.presented > c.received ||
                  (i && r.presented <= s.rows[i - 1].presented)
              )
            ) ||
            !data.preview?.frames ||
            data.preview.frames > c.sent)
        )
          data.error = 'Проверьте фактический формат и кадры AVFoundation';
      }
      const result = {
        browser,
        started,
        asset: 'ray.glb',
        source: av
          ? 'AVFoundation 420v → loopback NV12 → WebGL2, no audio'
          : 'Browser getUserMedia, no audio',
        captureTest: capturePair ? (av ? 'av' : 'reference') : undefined,
        ...data,
      };
      let sweepAnalysis;
      if (sweep && !result.error) {
        try {
          if (naturalMotion && !result.optical?.naturalMotion) throw Error('Missing natural mode');
          if (resumePair && !result.optical?.resumePair) throw Error('Missing resume comparison');
          if (fastReturnPair && !result.optical?.fastReturnPair)
            throw Error('Missing fast-return reference');
          sweepAnalysis = naturalMotion
            ? analyzeResponse(result)
            : catchup
              ? analyzeLive(result)
              : range
                ? analyzeRange(result)
                : analyzeSweep(result);
        } catch (e) {
          result.error = 'Неполный замер разворотов · ' + e.message;
        }
      } else if (optical && !result.error) {
        try {
          for (const segment of result.segments) {
            if (layers) {
              const { total, stats } = layerStats(result, segment);
              segment.latency = total;
              segment.layers = stats;
              console.log(
                'SYNC',
                segment.name,
                stats.valid,
                stats.relative.stepMs,
                stats.relative.sineMs
              );
            } else segment.latency = analyze({ ...result, segments: [segment] });
            console.log(
              segment.name,
              segment.latency.inputs,
              'p50/p95, sine (ms)',
              segment.latency.stepMs,
              segment.latency.sine.ms
            );
          }
          result.latency = (
            result.segments.find(
              (s) => s.name === (steady ? 'steady' : flow ? 'flow' : layers ? 'sync' : 'direct')
            ) || result.segments[0]
          )?.latency;
          if (
            result.segments.length !==
              (capturePair
                ? 2
                : exposure
                  ? 4
                  : display
                    ? 1
                    : steady
                      ? 2
                      : flow
                        ? 4
                        : layers
                          ? 3
                          : pair
                            ? 2
                            : 1) ||
            (flow &&
              result.segments.filter((s) => s.name === 'flow').length !==
                (display ? 0 : steady ? 1 : 2)) ||
            (display && result.segments.some((s) => s.rows.some((r) => !r.display))) ||
            (steady && !result.segments.some((s) => s.name === 'steady')) ||
            (layers && result.segments.some((s) => !s.layers.valid)) ||
            result.segments.some((s) => s.latency.steps !== 24 || !(s.latency.sine.output?.r2 > 0.8))
          )
            result.error = 'Неполный оптический сигнал. Проверьте положение окна и камеры.';
        } catch (e) {
          result.error = e.message;
        }
      }
      if (
        drift &&
        !result.error &&
        (!result.ended ||
          result.segments.map((s) => s.name).join('/') !==
            (turns
              ? 'move/reverse/swipe/cover/finish'
              : recovery
                ? 'move/swipe/cover/finish'
                : 'still/move/turn') ||
          result.segments.some(
            (s) =>
              !s.stats?.hits ||
              !s.rows.some((r) => r.raw && r.shown && r.flow) ||
              !s.rendered?.length ||
              (recovery && !s.rendered.every((d) => d.length === 10)) ||
              s.stats.clips[0].movingJoints !== 6
          ))
      )
        result.error = 'Не все этапы получили позу метки и отрисовку ската';
      await fs.writeFile(out, JSON.stringify(result) + '\n', { flag: 'wx' });
      if (sweepAnalysis) {
        try {
          if (sweepAnalysis.rejected?.length)
            console.warn('Исключённые проходы', sweepAnalysis.rejected);
          if (catchup && sweepAnalysis.issues.length)
            console.warn('Исключённые проходы', sweepAnalysis.issues);
          console.log(
            naturalMotion ? 'Отчёт' : 'График',
            await (naturalMotion ? saveResponse : catchup ? saveCatchup : range ? saveRange : saveSweep)(
              out,
              sweepAnalysis
            )
          );
        } catch (e) {
          result.error = 'Замеры сохранены. Ошибка экспорта графика · ' + e.message;
        }
      }
      done = true;
      for (const r of data.segments) console.log(r.name, r.settings, JSON.stringify(r.stats));
      if (result.latency)
        console.log('Step p50/p95, sine (ms)', result.latency.stepMs, result.latency.sine.ms);
      console.log(out, result.error || 'OK', 'ended', data.ended);
      send(
        200,
        JSON.stringify({ error: result.error, step: result.latency?.stepMs[0] }),
        'application/json'
      );
      const verified =
        data.ended &&
        !result.error &&
        data.segments.length > 0 &&
        (pair || layers || drift ? data.segments : data.segments.slice(-1)).every(
          ({ stats }) =>
            stats?.clips.length === (optical || drift ? 1 : 5) &&
            stats.clips.every(
              (c) => c.movingJoints === 6 && (optical || drift || c.visibleProbes > 0) && c.hits > 0
            )
        );
      if (!verified) console.error('Incomplete camera or animation check');
      process.exitCode = verified ? 0 : 2;
      server.close();
      return;
    }
    if (req.method !== 'GET') return send(403);
    if (preview) {
      if (path === '/preview/')
        return send(
          200,
          await fs.readFile('scripts/studio/zet-preview.html'),
          'text/html; charset=utf-8'
        );
      if (path === '/preview.js' || path === '/preview-meter.js')
        return send(
          200,
          await fs.readFile(
            'scripts/studio/' + (path === '/preview.js' ? 'zet-preview.js' : 'preview-meter.js')
          ),
          mime['.js']
        );
      return send(404);
    }
    if (path === '/api/lumo/config')
      return send(
        200,
        JSON.stringify({ configured: [], custom: null, model: '', ssh: null }),
        'application/json'
      );
    if (path === '/studio/') {
      const html = await fs.readFile(root + '/studio/index.html', 'utf8');
      return send(
        200,
        html.replace('</body>', '<script type="module" src="/test.js"></script></body>'),
        'text/html; charset=utf-8'
      );
    }
    if (path === '/drift.js' && drift)
      return send(200, await fs.readFile('scripts/studio/zet-drift.js'), mime['.js']);
    if (path === '/motion.js' && optical)
      return send(200, await fs.readFile('scripts/studio/zet-optical.js'), mime['.js']);
    if (path === '/sweep.js' && sweep)
      return send(200, await fs.readFile('scripts/studio/zet-sweep.js'), mime['.js']);
    if (path === '/zet-gl.js' && av)
      return send(200, await fs.readFile('scripts/studio/zet-gl.js'), mime['.js']);
    if (path === '/test.js')
      return send(200, await fs.readFile('scripts/studio/zet-browser.js'), mime['.js']);
    if (path === '/ray.glb') return send(200, await fs.readFile(dir + 'ray.glb'), mime['.glb']);
    const file = await fs.realpath(resolve(root, '.' + path));
    if (!file.startsWith(root + sep) || !mime[extname(file)]) return send(404);
    send(200, await fs.readFile(file), mime[extname(file)]);
  } catch (e) {
    if (req.method === 'POST') console.error(e.message);
    send(404);
  }
});
const closeAV = av && (await (await import('./zet-bridge.mjs')).attachAV(server, origin, id));
await new Promise((r) => server.listen(port, '127.0.0.1', r));
const query = new URLSearchParams({ measure: '1' });
if (sweep) query.set('sweep', '1');
if (range) query.set('range', '1');
if (velocity) query.set('velocity', '1');
if (catchup) query.set('catchup', '1');
if (braking) query.set('braking', '1');
if (brakePair) query.set('brakePair', '1');
if (jerkPair) query.set('jerkPair', '1');
if (motionPair) query.set('motionPair', '1');
if (resumePair) query.set('resumePair', '1');
if (fastReturnPair) query.set('fastReturnPair', '1');
if (stressMotion) query.set('stressMotion', '1');
if (controlled) query.set('controlled', '1');
if (drift) {
  query.set('drift', '1');
  if (recovery) query.set('recovery', '1');
  if (turns) query.set('turns', '1');
  if (hiddenTurns) query.set('hiddenTurns', '1');
  if (edgeTurns) query.set('edgeTurns', '1');
  query.set('background', 'native');
  query.set('flow', '1');
}
for (const path of ['video', 'bitmap'])
  if (process.argv.includes('--' + path)) query.set('capture', path);
if (optical) query.set('optical', '1');
if (layers) {
  if (capturePair) query.set(av ? 'av' : 'reference', '1');
  if (exposure) query.set('exposureOrder', exposure.order);
  if (display) query.set('display', '1');
  if (flow)
    query.set(
      'flowOrder',
      capturePair
        ? 'cc'
        : exposure
          ? 'cccc'
          : display
            ? 'c'
            : steady
              ? browser === 'safari'
                ? 'bc'
                : 'cb'
              : browser === 'safari'
                ? 'abba'
                : 'baab'
    );
  query.set('layers', '1');
  query.set('bright', '1');
  query.set('background', 'native');
}
if (pair) query.set('pair', browser === 'safari' ? 'canvas' : 'direct');
if (process.argv.includes('--canvas')) query.set('pixels', 'canvas');
if (process.argv.includes('--frame')) query.set('background', 'frame');
if (process.argv.includes('--bitmap-output')) query.set('background', 'bitmap');
if (optical && process.argv.includes('--bright')) query.set('bright', '1');
if (process.argv.includes('--single') || optical) query.set('single', '1');
if (process.argv.includes('--diagnose')) query.set('diagnose', '1');
console.log('Opening', browser, origin);
await promisify(execFile)('/usr/bin/open', [
  '-b',
  apps[browser],
  origin + (preview ? '/preview/' : '/studio/?' + query) + '#' + id,
]);
setTimeout(
  () => {
    if (!done) {
      console.error('No result');
      if (exposure) restore().catch(console.error);
      if (av) closeAV().catch(console.error);
      process.exitCode = 2;
      server.close();
    }
  },
  exposure || reference || drift || range
    ? 425000
    : flow
      ? 340000
      : preview || pair || layers
        ? 265000
        : 185000
).unref();
