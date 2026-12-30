import { readFileSync } from 'node:fs';
import { createContinuity } from '../lab/continuity.js';
import { createSession, profile, percentile, poseNoise } from '../lab/metrics.js';

function evaluate(file, stationary, config) {
  const data = JSON.parse(readFileSync(file, 'utf8'));
  const { frames } = data;
  const filter = createContinuity(config),
    session = createSession();
  let gaps = [],
    gap = null;
  for (const f of frames) {
    const out = filter.update(f.detected ? { id: 0, pose: f.pose } : null, f.start, f.K);
    f.filtered = out.pose;
    session.record({ ...f, state: out.state });
    if (!f.detected) {
      if (!gap) {
        gap = { start: f.start, count: 0, bridged: 0, fading: 0, hidden: 0 };
        gaps.push(gap);
      }
      gap.count++;
      if (out.state === 'predicted') gap.bridged++;
      else if (out.state === 'fading') gap.fading++;
      else gap.hidden++;
    } else if (gap) {
      gap.nextHitMs = f.start - gap.start;
      gap = null;
    }
  }
  const elapsedMs = frames.at(-1).start - frames[0].start;
  const hits = frames.filter((f) => f.detected);
  const spans = stationary
    ? { all: frames, settled: frames.filter((f) => f.start >= frames[0].start + 3000) }
    : {};
  const scatter = {};
  for (const [name, seq] of Object.entries(spans)) {
    scatter[name] = { raw: poseNoise(seq, 'pose'), filtered: poseNoise(seq, 'filtered') };
  }
  return {
    elapsedMs,
    observedFps: (1000 * (frames.length - 1)) / elapsedMs,
    session: session.read(),
    gaps,
    ...(stationary ? { scatter } : {}),
    hitsProfile: profile(hits),
    medianSidePx: percentile(hits.map((f) => f.side)),
  };
}
const still = 'results/static-camera.json';
const trials = [70, 100, 150, 210, 300].map((positionTau) => ({
  positionTau,
  ...evaluate(still, true, { positionTau }).scatter.all.filtered,
}));
const result = {
  source:
    'Real ZET USB WEBCAM, AVFoundation 1280x720 to 800x450 gray. No recorded images. Replay of input timestamps and measured poses with current filter.',
  limitations:
    'K estimated, size = 0.08m assumed. Position spread conditional on scale. Settled interval excludes first 3 s. No visual ground truth for motion or occlusion timing. Step RMS = difference between successive measurements.',
  static: evaluate(still, true),
  motion: evaluate('results/motion-camera.json', false),
  positionSweep: trials,
};
console.log(JSON.stringify(result, (_, v) => (typeof v === 'number' ? +v.toFixed(6) : v), 2));
