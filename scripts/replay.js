import { readFileSync } from 'node:fs';
import { createContinuity } from '../lab/continuity.js';
import { createSession, percentile } from '../lab/metrics.js';
if (!process.argv[2]) throw Error('node scripts/replay.js <export.json>');
const data = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const { width, height, frames } = data;
const tracked = frames.filter((f) => f.detected);
const session = createSession(),
  continuity = createContinuity();
for (const f of frames) {
  const visual = continuity.update(f.detected ? { id: 0, pose: f.pose } : null, f.start, f.K, f.partial);
  session.record({ ...f, state: visual.state });
}
const roi = tracked.filter((f) => f.rect.w * f.rect.h < width * height);
const describe = (rows) => {
  const get = (key) => rows.map((f) => f[key]);
  return {
    frames: rows.length,
    msP50: percentile(get('ms')),
    roundtripP50: percentile(get('roundtrip')),
    roundtripP95: percentile(get('roundtrip'), 0.95),
    rmsPxP50: percentile(rows.map((f) => f.pose?.rms)),
    averageRoi: rows.length
      ? rows.reduce((s, f) => s + f.rect.w * f.rect.h, 0) / (rows.length * width * height)
      : null,
  };
};
console.log(
  JSON.stringify(
    {
      width,
      height,
      unit: 'ms, px',
      session: session.read(),
      all: describe(frames),
      onTarget: describe(tracked),
      localOnly: describe(roi),
      preLock: describe(frames.slice(0, session.read().startupFrames)),
      hamming: [...new Set(tracked.map((f) => f.hamming))],
      firstCorners: tracked[0]?.corners,
      K: tracked[0]?.K,
      firstTimestamp: frames[0].start,
      lastTimestamp: frames.at(-1).start,
      note: 'Durations use input timestamps. Startup is relative to first logged frame. Only measured poses in export. No timing of physical entry available.',
    },
    null,
    2
  )
);
