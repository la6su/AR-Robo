import { readFile, writeFile } from 'node:fs/promises';
import { analyze } from './optical-stats.mjs';
import { layerSignals, layerStats } from './layer-stats.mjs';
import { validExposure } from './zet-exposure.mjs';

const series = [];
const luma = process.argv.includes('--luma');
const preview = process.argv.includes('--preview');
const exposure = process.argv.includes('--exposure');
const capture = process.argv.includes('--capture');
const flow = capture || exposure || process.argv.includes('--flow');
const layers = flow || process.argv.includes('--layers');
for (const path of process.argv
  .slice(2)
  .filter(
    (x) => !['--flow', '--layers', '--luma', '--preview', '--exposure', '--capture'].includes(x)
  )) {
  const report = JSON.parse(await readFile(path, 'utf8'));
  if (
    capture &&
    (report.error || report.segments.length !== 2 || !['av', 'reference'].includes(report.captureTest))
  )
    throw Error('Incomplete capture pair ' + path);
  if (
    exposure &&
    (report.error || report.segments.length !== 4 || !validExposure(report.browser, report.exposure))
  )
    throw Error('Incomplete exposure control');
  const counts = {};
  for (const [index, segment] of report.segments.entries()) {
    const measured = layers && layerStats(report, segment);
    if (layers && (!report.ended || !measured.stats.valid))
      throw Error('Incomplete optical signals in ' + path);
    const { bright, browser, stepMs, sine, steps, times } = layers
      ? measured.total
      : analyze({
          ...report,
          optical: preview ? { period: report.period, a: { side: segment.side } } : report.optical,
          segments: [segment],
        });
    const { rows, stats } = segment;
    const mode = rows[0].background === 'frame' ? 'frame' : segment.name;
    if (luma && rows.some((r) => r.input !== (mode === 'canvas' ? 'canvas' : 'Y')))
      throw Error('Mixed pixel sources in ' + path);
    const origin = rows[0].media;
    const check = exposure && report.exposure.checks[index];
    const name = capture ? report.captureTest : exposure ? check.mode : segment.name;
    counts[name] = (counts[name] || 0) + 1;
    const variant =
      exposure || capture
        ? name + counts[name]
        : flow && rows[0].display
          ? 'display'
          : flow && report.optical.flowOrder.includes('c')
            ? name === 'steady'
              ? 'steady'
              : 'reference'
            : name + counts[name];
    series.push({
      mode: flow ? variant : layers ? segment.name : luma || preview ? mode : null,
      flow: flow || undefined,
      exposure: check || undefined,
      capture: capture ? name : undefined,
      layers: layers ? measured.stats : undefined,
      preview,
      blocks: preview ? sine.blocksMs : undefined,
      worker: times.worker[0],
      hits: stats.hits,
      n: rows.length,
      bright,
      browser,
      step: stepMs,
      sine: sine.ms,
      steps,
      rt: times.rt[0],
      hz: stats.completedHz ?? stats.measuredHz,
      data: rows
        .filter((r) => ['sine', 'step'].includes(r.phase))
        .map((r) => [
          +(r.media - origin).toFixed(1),
          r.phase === 'sine' ? 1 : 0,
          ...(layers ? layerSignals(r) : r.obs.map((o) => o.x)).map((v) =>
            Number.isFinite(v) ? +v.toFixed(2) : null
          ),
          preview || r.id === 0 ? 1 : 0,
        ]),
    });
  }
}
const expected = flow
  ? series.some((r) => r.mode === 'steady')
    ? 12
    : 8
  : preview || layers
    ? 6
    : luma
      ? 5
      : 4;
if (
  series.filter((r) => r.mode !== 'display').length !== expected ||
  new Set(series.map((d) => (d.mode ?? d.bright) + '-' + d.browser)).size !== series.length
)
  throw Error('Missing or duplicate optical runs');
const template = await readFile(new URL('./optical-plot.html', import.meta.url), 'utf8');
await writeFile(
  'results/studio/rigged/' +
    (capture
      ? 'zet-capture.html'
      : exposure
        ? 'zet-exposure.html'
        : flow
          ? 'zet-flow.html'
          : layers
            ? 'zet-layers.html'
            : preview
              ? 'zet-preview.html'
              : luma
                ? 'zet-luma.html'
                : 'zet-latency.html'),
  template.replace('/* observations */ []', JSON.stringify(series))
);
