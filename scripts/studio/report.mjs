import { readFile, writeFile } from 'node:fs/promises';
import { createTracker } from '../../lab/tracker.js';
import { raster } from './raster.mjs';
import { createContinuity } from '../../lab/continuity.js';
import { createSession, percentile } from '../../lab/metrics.js';

const dir = 'results/studio/vision/';
const read = async (n) => JSON.parse(await readFile(dir + n + '.json', 'utf8'));
const pair = await read('zet-1798588811635'),
  masks = await read('zet-1798588928494');
const { frames } = pair;
function stats(test) {
  const session = createSession();
  for (const r of frames) {
    const detected = !!test(r);
    session.record({
      start: r.start,
      frameId: r.frame,
      detected,
      state: detected ? 'tracking' : 'lost',
    });
  }
  const { detected, longestRawMs, interruptions } = session.read();
  return { detected, longestRawMs, interruptions };
}
function describe(list) {
  return { median: percentile(list), p95: percentile(list, 0.95) };
}
const t = await createTracker(),
  filter = createContinuity();
const { corners, w: width, h: height, K } = frames[0],
  base = raster(corners, width, height);
const center = Math.round(corners.reduce((sum, c) => sum + c[0], 0) / 4);
const ramp = Array.from({ length: 20 }, (_, i) => Math.round((i * center) / 20));
const offsets = [0, 0, ...ramp, ...Array(4).fill(center), ...ramp.toReversed(), 0, 0];
const edge = [];
for (const [i, shift] of offsets.entries()) {
  const gray = new Uint8Array(width * height).fill(128);
  for (let y = 0; y < height; y++)
    gray.set(base.subarray(y * width + shift, (y + 1) * width), y * width);
  const start = i * 100;
  const { hit, partial } = t.track({ gray, width, height, start, partial: true }, 'adaptive', K);
  const f = filter.update(hit, start, K, partial);
  edge.push({ i, shift, state: f.state, alpha: f.alpha });
}
const summary = {
  live: {
    source: pair.started,
    n: frames.length,
    before: stats((f) => f.baseline.hit),
    after: stats((f) => f.id === 0),
    beforeMs: describe(frames.map((f) => f.baseline.ms)),
    afterMs: describe(frames.map((f) => f.ms)),
    correctedBits: frames.filter((f) => f.hamming === 1).length,
    reprojection: describe(frames.map((f) => f.rms)),
    byClip: pair.byClip,
  },
  liveWithDigitalMask: masks.frames
    .slice(17, 79)
    .map((r) => [r.frame, Math.round(r.start - masks.frames[0].start), r.phase, r.state]),
  synthetic: {
    description: 'Ideal pixels and measured quadrilateral, shift left, 10Hz, half visible at max offset',
    center,
    edge,
  },
};
console.log(
  JSON.stringify({
    ...summary.live,
    syntheticHalf: edge.filter((e) => e.shift === center),
    syntheticStates: edge.map((e) => e.state[0]).join(''),
  })
);
await writeFile(dir + 'summary.json', JSON.stringify(summary, null, 2));
const rows = frames.map((f) => [
  Math.round(f.start - frames[0].start),
  Number(f.baseline.hit),
  Number(f.id === 0),
  f.q,
  f.rms?.toFixed(2),
  f.hamming,
]);
await writeFile(
  dir + 'timeline.js',
  'const rows=' +
    JSON.stringify(rows) +
    ';\n' +
    String.raw`
const pick=document.getElementById('sample');
function show(){
 const index=Number(pick.value),[ms,b,a,q,r,h]=rows[index];
 document.getElementById('cursor').style.left=((index+.5)/rows.length*100)+'%';
 document.getElementById('detail').textContent='Кадр '+(index+1)+' · '+(ms/1000).toFixed(2).replace('.',',')+' с · Было '+(b?'чтение':'пропуск')+' · Сейчас '+(a?'чтение':'пропуск')+' · Масштаб 1/'+q+' · Ошибка '+r.replace('.',',')+' px · Hamming '+h;
}
for(const [j,id] of ['before','after'].entries()){
 const c=document.getElementById(id),ctx=c.getContext('2d');
 rows.forEach((f,i)=>{ctx.fillStyle=f[j+1]?'#29b399':'#ff9370';ctx.fillRect(i*4,0,4,c.height)});
 c.onclick=e=>{pick.value=Math.floor(e.offsetX/c.clientWidth*rows.length);show()};
}
pick.oninput=show;show();
`
);
