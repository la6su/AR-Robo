import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { createTracker } from '../lab/tracker.js';
const tracker = await createTracker();
const dir = process.argv[2],
  rows = [];
const center = (id, flat) => ({
  id,
  x: (flat[0] + flat[2] + flat[4] + flat[6]) / 4,
  y: (flat[1] + flat[3] + flat[5] + flat[7]) / 4,
});
for (const file of readdirSync(dir)
  .filter((x) => x.endsWith('.jpg'))
  .sort()) {
  const path = dir + '/' + file;
  const bytes = execFileSync('.work/read-jpeg', [path]);
  const header = bytes.indexOf('GRAY ') + 5;
  const start = bytes.indexOf(10, header);
  const [width, height] = bytes.subarray(header, start).toString().split(' ').map(Number);
  const gray = bytes.subarray(start + 1);
  const reference = readFileSync(path.replace('.jpg', '.txt'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => {
      const [id, ...xy] = line.match(/[-.0-9]+/g).map(Number);
      return center(id, xy);
    });
  for (const [q, refine] of [
    [1, false],
    [1, true],
    [2, true],
  ]) {
    const hits = tracker.scan({ width, height, gray }, { x: 0, y: 0, w: width, h: height }, q, refine);
    const remaining = [...reference];
    let strict = 0;
    for (const hit of hits) {
      const c = center(hit.id, hit.corners.flat());
      const distances = remaining.map((r) =>
        r.id === c.id ? Math.hypot(c.x - r.x, c.y - r.y) : Infinity
      );
      const d = Math.min(...distances);
      if (d > 4) continue;
      remaining.splice(distances.indexOf(d), 1);
      if (hit.hamming <= 1 && hit.margin >= 20) strict++;
    }
    const matched = reference.length - remaining.length;
    rows.push({
      file,
      q,
      refine,
      references: reference.length,
      matched,
      strict,
      other: hits.length - matched,
    });
    if (!refine && (matched !== reference.length || matched !== hits.length)) process.exitCode = 1;
  }
}
console.log(
  JSON.stringify(
    {
      basis:
        'AprilTag 3.4.5 regression detections. Same ID, centre within 4 px. Strict adds hamming <= 1 and margin >= 20, no pose gate.',
      rows,
    },
    null,
    2
  )
);
