// One local ZET capture. Type hand, edge or stop followed by Enter to mark the run.
// No images leave the in-memory pipe. All comparisons use the same raw detections.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createInterface } from 'node:readline';
import { createTracker, intrinsics, project } from '../lab/tracker.js';
import { createContinuity } from '../lab/continuity.js';
import { createSession } from '../lab/metrics.js';

const output = process.argv[2] || 'results/zet-' + Date.now() + '.json';
if (fs.existsSync(output)) throw Error('Choose a new file');
const width = 800,
  height = 450,
  K = intrinsics(width, height);
const tracker = await createTracker(),
  base = createContinuity(),
  next = createContinuity();
const sessions = [createSession(), createSession()],
  frames = [],
  marks = [];
const proc = spawn('ffmpeg', [
  '-hide_banner',
  '-nostdin',
  '-nostats',
  '-f',
  'avfoundation',
  '-framerate',
  '30',
  '-video_size',
  '1280x720',
  '-pixel_format',
  'uyvy422',
  '-i',
  'ZET USB WEBCAM:none',
  '-an',
  '-t',
  '80',
  '-vf',
  'scale=800:450,format=gray,showinfo',
  '-fps_mode',
  'passthrough',
  '-pix_fmt',
  'gray',
  '-f',
  'rawvideo',
  'pipe:1',
]);
const input = createInterface({ input: process.stdin, terminal: false });
let phase = 'ready',
  stopped = false,
  seq = 0,
  streak = 0,
  lastLog = -1e3,
  offset = 0,
  line = '';
const times = [],
  pending = [],
  bytes = width * height;
let data = Buffer.alloc(bytes);
function stop() {
  if (stopped) return;
  stopped = true;
  proc.kill('SIGTERM');
}
const timer = setTimeout(stop, 85000);
input.on('line', (s) => {
  const key = s.trim();
  if (key === 'stop') return stop();
  if (!['hand', 'edge', 'ready'].includes(key)) return;
  phase = key;
  marks.push({ phase, afterFrame: frames.length, afterPts: frames.at(-1)?.start });
  console.log('PHASE', phase, frames.length);
});
proc.on('close', (code) => {
  clearTimeout(timer);
  input.close();
  process.stdin.pause();
  if (!frames.length) {
    console.error('No timed frames', code);
    process.exitCode = 1;
    return;
  }
  const report = {
    source:
      'ZET USB WEBCAM via AVFoundation, 1280x720 requested 30 Hz, no audio. Identical processed frames for both modes. Stage labels are operator cues, not visual annotations.',
    width,
    height,
    K,
    estimatedK: true,
    marker: 'tag36h11/0',
    sizeMeters: 0.08,
    clock: 'ffmpeg showinfo pts in ms',
    marks,
    baseline: sessions[0].read(),
    experiment: sessions[1].read(),
    frames,
  };
  fs.writeFileSync(output, JSON.stringify(report, null, 2), { flag: 'wx' });
  console.log('STOPPED', output, frames.length, JSON.stringify([report.baseline, report.experiment]));
});
function drain() {
  while (!stopped && pending.length && times[seq] != null) {
    const start = times[seq],
      gray = pending.shift(),
      timings = {};
    const t = performance.now();
    const { hit, partial, q, rect, retries } = tracker.track(
      { width, height, gray, start, partial: true },
      'adaptive',
      K,
      timings
    );
    const ms = performance.now() - t;
    const old = base.update(hit, start, K),
      out = next.update(hit, start, K, partial);
    const frameId = ++seq,
      detected = !!hit;
    const rec = {
      frameId,
      phase,
      start,
      detected,
      ms,
      timings,
      roiFraction: (rect.w * rect.h) / bytes,
      q,
      retries,
      side: hit?.side,
      margin: hit?.margin,
      hamming: hit?.hamming,
      corners: hit?.corners,
      pose: hit?.pose,
      partial: partial || undefined,
      baseline: old.state,
      baselineAlpha: old.alpha,
      state: out.state,
      alpha: out.alpha,
      displayPose: out.pose,
    };
    sessions[0].record({ ...rec, state: old.state });
    sessions[1].record(rec);
    frames.push(rec);
    streak = hit && hit.hamming === 0 ? streak + 1 : 0;
    if (start - lastLog >= 980 || streak === 4 || (partial && frames.at(-2)?.state !== 'partial')) {
      const pose = hit?.pose ?? partial?.pose;
      const c = pose ? project(pose, K, 0.08) : null;
      const bb = c
        ? ['x', 'y']
            .map(
              (l, i) =>
                l +
                [
                  Math.round(Math.min(...c.map((p) => p[i]))),
                  Math.round(Math.max(...c.map((p) => p[i]))),
                ].join('..')
            )
            .join(' ')
        : '';
      console.log(
        Math.round(start),
        phase,
        out.state,
        streak === 4 ? 'LOCK' : '',
        bb,
        hit?.side?.toFixed(0) || '',
        'partial',
        sessions[1].read().partialFrames || 0
      );
      lastLog = start;
    }
  }
}
proc.stderr.on('data', (chunk) => {
  const lines = (line + chunk.toString()).split(/[\n\r]/);
  line = lines.pop();
  for (const s of lines) {
    const m = s.match(/showinfo.*?n:\s*(\d+).*?pts_time:\s*([-+e.\d]+)/);
    if (m) times[Number(m[1])] = 1000 * Number(m[2]);
    else if (/error|failed|not found|denied/i.test(s)) console.error(s.slice(0, 200));
  }
  drain();
});
proc.stdout.on('data', (chunk) => {
  for (let pos = 0; !stopped && pos < chunk.length;) {
    const n = Math.min(bytes - offset, chunk.length - pos);
    chunk.copy(data, offset, pos, pos + n);
    pos += n;
    offset += n;
    if (offset === bytes) {
      pending.push(data);
      offset = 0;
      data = Buffer.allocUnsafe(bytes);
      drain();
      if (pending.length > 10) {
        console.error('PTS unavailable');
        stop();
      }
    }
  }
});
