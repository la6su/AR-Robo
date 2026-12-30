import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, stat } from 'node:fs/promises';
import { percentile } from '../../lab/metrics.js';

// Reuse the same executable between tests, including its macOS camera consent.
export async function nativeBinary() {
  const source = 'scripts/studio/zet-av.m',
    binary = '.work/studio/zet-av';
  const build = await stat(binary).catch(() => null);
  if (!build || build.mtimeMs < (await stat(source)).mtimeMs) {
    await mkdir('.work/studio', { recursive: true });
    await promisify(execFile)('clang', [
      '-fobjc-arc',
      '-O2',
      '-framework',
      'Foundation',
      '-framework',
      'AVFoundation',
      '-framework',
      'CoreMedia',
      '-framework',
      'CoreVideo',
      source,
      '-o',
      binary,
    ]);
  }
  return binary;
}

export function summarizeTimes(pts) {
  const times = pts.filter((t) => t - pts[0] >= 600);
  if (times.length < 5) throw Error('Not enough timestamps');
  const gaps = times.slice(1).map((t, i) => t - times[i]);
  return {
    samples: times.length,
    fps: ((times.length - 1) * 1000) / (times.at(-1) - times[0]),
    medianMs: percentile(gaps),
    p95Ms: percentile(gaps, 0.95),
    maxMs: Math.max(...gaps),
  };
}
