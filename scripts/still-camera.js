import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createTracker, intrinsics } from '../lab/tracker.js';
import { createContinuity } from '../lab/continuity.js';
import { createSession, jitter, profile } from '../lab/metrics.js';

const width = 800,
  height = 450,
  pitch = width * height,
  K = { ...intrinsics(width, height), source: 'estimated' };
const tracker = await createTracker(),
  filter = createContinuity(),
  session = createSession();
const file = process.argv[2] || 'results/static-camera.json';
if (fs.existsSync(file)) throw Error('Result file exists');
const duration = Number(process.argv[6] || 10);
if (!(duration > 0 && duration <= 60)) throw Error('Invalid duration');
const size = process.argv[3] || '1280x720';
const fps = Number(process.argv[4] || 30);
const source = process.argv[5] || 'ZET USB WEBCAM';
const crop = 'scale=800:450:force_original_aspect_ratio=increase,crop=800:450,format=gray,showinfo';
const proc = spawn('ffmpeg', [
  '-hide_banner',
  '-nostdin',
  '-f',
  'avfoundation',
  '-framerate',
  String(fps),
  '-video_size',
  size,
  '-pixel_format',
  'uyvy422',
  '-i',
  source + ':none',
  '-an',
  '-t',
  String(duration + 8),
  '-vf',
  crop,
  '-fps_mode',
  'passthrough',
  '-pix_fmt',
  'gray',
  '-f',
  'rawvideo',
  'pipe:1',
]);
const captureTimes = [];
let line = '',
  block = Buffer.alloc(pitch),
  at = 0,
  frames = [],
  started = false,
  done = false;
const timeout = setTimeout(() => proc.kill('SIGTERM'), (duration + 12) * 1000);
proc.stderr.on('data', (chunk) => {
  const parts = (line + chunk.toString()).split(/[\n\r]/);
  line = parts.pop();
  for (const s of parts) {
    const ts = s.match(/showinfo.*?n:\s*(\d+).*?pts_time:\s*([-+e.\d]+)/);
    if (ts) captureTimes[+ts[1]] = Number(ts[2]) * 1000;
    else if (!s.includes('showinfo') && !s.includes('frame=') && !s.includes('deprecated pixel format'))
      console.error(s.slice(0, 170));
  }
});
function stop() {
  if (done) return;
  done = true;
  proc.kill('SIGTERM');
}
proc.on('close', (code) => {
  clearTimeout(timeout);
  if (!fs.existsSync(file)) {
    console.error('No completed series, exit', code);
    process.exitCode = 1;
  }
});
let count = 0;
function consume() {
  const i = count++;
  const start = captureTimes[i] ?? (1000 * i) / fps;
  const timings = {};
  const begin = performance.now();
  const { hit, rect, q, retries } = tracker.track(
    { width, height, gray: block },
    'adaptive',
    K,
    timings
  );
  const ms = performance.now() - begin;
  if (i % 10 === 0)
    console.log(
      i,
      Math.round(start),
      !!hit,
      hit?.side?.toFixed(1),
      hit?.pose.t.map((v) => v.toFixed(3))
    );
  if (!started && !hit) {
    if (start > 6000) stop();
    return;
  }
  if (!started) {
    started = true;
    console.log('locked frame', i);
  }
  const out = filter.update(hit, start, K);
  timings.prepareMs = timings.copyMs;
  const rec = {
    frameId: i + 1,
    start,
    clock: captureTimes[i] != null ? 'pts' : 'nominal',
    detected: !!hit,
    state: out.state,
    displayPose: out.pose,
    alpha: out.alpha,
    pose: hit?.pose,
    corners: hit?.corners,
    hamming: hit?.hamming,
    side: hit?.side,
    margin: hit?.margin,
    K,
    rect,
    q,
    retries,
    roiFraction: (rect.w * rect.h) / pitch,
    ms,
    timings,
  };
  frames.push(rec);
  session.record(rec);
  if (start - frames[0].start >= duration * 1000 - 0.05) {
    const report = {
      source: 'AVFoundation, ' + source,
      input: size,
      requestedFps: fps,
      observedFps: (1000 * (frames.length - 1)) / (start - frames[0].start),
      width,
      height,
      sizeMeters: 0.08,
      unit: 'ms, px, metres. Grayscale input after ffmpeg scale. No browser timing.',
      session: session.read(),
      jitter: jitter(frames),
      profile: profile(frames),
    };
    console.log(JSON.stringify(report));
    fs.writeFileSync(file, JSON.stringify({ ...report, frames }, null, 2), { flag: 'wx' });
    stop();
  }
}
proc.stdout.on('data', (buf) => {
  let pos = 0;
  while (!done && pos < buf.length) {
    const n = Math.min(pitch - at, buf.length - pos);
    buf.copy(block, at, pos, pos + n);
    pos += n;
    at += n;
    if (at === pitch) {
      at = 0;
      consume();
    }
  }
});
