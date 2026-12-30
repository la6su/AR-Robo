import { readFile, writeFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { pathToFileURL } from 'node:url';
import { inspectLive } from './catchup-live.mjs';
import { crossing, stats } from './sweep-stats.mjs';

// Measure at the *same* marker position in the video and the silhouette.
// The centre of the sweep is often still behind the shutter. Use the
// witness from the first exposed frame as a separate crossing line.
function measureReveal(seq, shutter) {
  const last = shutter.at(-1);
  const open = seq[seq.indexOf(last) + 1];
  if (!open || open.media - last.media > 80 || !Number.isFinite(open.source)) return {};
  const x = open.source;
  const video = crossing(seq, 'video', 1, x),
    ray = crossing(seq, 'ray', 1, x);
  return {
    revealX: x,
    revealFrame: open.frame,
    revealVideo: video,
    revealRay: ray,
    revealLag: video != null && ray != null ? ray - video : null,
    stableAfterReveal: video == null ? null : stableDelay(seq, video),
  };
}

function stableDelay(seq, start) {
  const after = seq.filter((p) => p.t >= start);
  const close = (p) =>
    Number.isFinite(p.video) && Number.isFinite(p.ray) && Math.abs(p.video - p.ray) <= 5;
  const stable = after.find(
    (p, i) =>
      i + 2 < after.length &&
      after[i + 2].media - p.media < 85 &&
      close(p) &&
      close(after[i + 1]) &&
      close(after[i + 2])
  );
  return stable ? stable.t - start : null;
}

// The first physical detection, the first accepted detection, and the
// display's optical crossing are three different events. Never mix clocks.
export function analyzeResponse(report) {
  const { optical } = report;
  if (
    optical.naturalMotion &&
    (optical.stressMotion ||
      !optical.motionPair ||
      report.segments[0].rows.some((r) => r.control != null))
  )
    throw Error('Unexpected control in natural measurement');
  const ctx = inspectLive(report);
  const items = [],
    issues = [];
  for (const { t, seq, zero, shutter } of ctx.trials) {
    if (
      zero == null ||
      !!t.mask !== !!shutter.length ||
      (optical.naturalMotion && seq.some((p) => p.baseline !== false))
    ) {
      issues.push({ index: t.index, reason: 'Missing motion, mask or Studio curve' });
      continue;
    }
    const video = crossing(seq, 'video', 1, ctx.mid),
      ray = crossing(seq, 'ray', 1, ctx.mid);
    const item = {
      index: t.index,
      mask: t.mask + t.extraMs,
      lead: t.maskLead || 0,
      video,
      ray,
      rayMinusVideo: video == null || ray == null ? null : ray - video,
      skipped: seq.filter((p) => p.control?.withheld).length,
      timerMs: seq.reduce((v, p) => v + (p.control?.delayMs || 0), 0),
    };
    if (optical.naturalMotion) {
      // Only calibrated scalar positions, in the same coordinates as the
      // crossings. Leave gaps where the camera lost the silhouette.
      item.positions = seq
        .filter((p) => p.t >= -240 && p.t <= 480)
        .map((p) => [p.t, p.source, p.video, p.ray, p.flag >= 0.015]);
    }
    items.push(item);
    if (!t.mask) {
      item.misses = seq.filter((p) => Math.abs(p.t) < 170 && p.id !== 0).length;
      continue;
    }
    Object.assign(item, measureReveal(seq, shutter));
    // A real ID already visible after the shutter counts even if the
    // old stress test discarded that observation. Locate the first loss
    // around the shutter rather than around the midpoint of the travel.
    const loss = shutter.find((p) => p.id == null);
    const raw =
      loss && seq.find((p) => p.media > loss.media && (p.control?.detected === 0 || p.id === 0));
    const accepted = raw && seq.find((p) => p.media >= raw.media && p.id === 0);
    if (!accepted) {
      issues.push({ index: t.index, reason: 'No loss and confirmed return' });
      continue;
    }
    const draw = ctx.findDraw(accepted);
    item.detectedFrame = raw.frame;
    item.acceptedFrame = accepted.frame;
    item.suppressedMs = accepted.media - raw.media;
    item.displacement = Math.abs(raw.source - accepted.source);
    item.openToDraw = draw[0] - t.opened;
    // rt is logged after the timer. Only count observed time from the
    // first available result when that result had no injected timer.
    item.readyToDraw = raw.control?.delayMs ? null : draw[0] - (raw.start + raw.rt);
    item.errorOnReturn = Math.abs(accepted.anchorX - accepted.source);
    item.stableFromDetection = stableDelay(seq, raw.t);
  }
  const groups = [];
  for (const key of new Set(items.map((e) => e.mask + '/' + e.lead))) {
    const group = items.filter((e) => e.mask + '/' + e.lead === key);
    const metrics = Object.fromEntries(
      [
        'video',
        'ray',
        'rayMinusVideo',
        'revealLag',
        'stableAfterReveal',
        'openToDraw',
        'readyToDraw',
        'suppressedMs',
        'displacement',
        'errorOnReturn',
        'stableFromDetection',
      ].map((k) => [k, stats(group.map((p) => p[k]))])
    );
    groups.push({ key, n: group.length, missed: group.filter((e) => e.misses).length, ...metrics });
  }
  return {
    natural: !report.segments[0].rows.some((r) => r.control != null),
    ...(optical.naturalMotion ? { mid: ctx.mid } : {}),
    frames: ctx.points.length,
    trials: ctx.trials.length,
    withheld: items.reduce((v, p) => v + p.skipped, 0),
    delayed: items.filter((p) => p.timerMs).length,
    readyToDraw: stats(items.map((p) => p.readyToDraw)),
    groups,
    issues,
    items,
  };
}

export async function saveResponse(file, result) {
  const root = file.slice(0, -5) + '-response';
  await writeFile(root + '.json', JSON.stringify(result) + '\n');
  if (result.mid != null) {
    const template = await readFile(new URL('./response-plot.html', import.meta.url), 'utf8');
    const payload = JSON.stringify({ ...result, raw: basename(file) }).replaceAll('<', '\\u003c');
    await writeFile(
      root + '.html',
      template.replace('/* REPORT */ null', () => payload)
    );
  }
  const ms = (v) => (v?.median == null ? '—' : v.median.toFixed(1).replace('.', ',') + ' (' + v.n + ')');
  const lines = [
    '# Скат на ZET · Отклик на движение',
    '',
    ...(result.mid != null ? ['[Графики по проходам](' + basename(root) + '.html)', ''] : []),
    '[Журнал](' + basename(file) + ') · [Расчёт](' + basename(root) + '.json)',
    '',
    'Проходов ' +
      result.trials +
      '. Отброшено успешных чтений ' +
      result.withheld +
      '. Программных пауз ' +
      result.delayed +
      '. Проблем при проверке ' +
      result.issues.length +
      '.',
    '',
    'Медианы в миллисекундах. В скобках число наблюдений. Метка, её видео и скат пересекают одну откалиброванную вертикаль. Положительная разница означает, что скат отстаёт от видео. При перекрытии может пропасть видимый силуэт.',
    '',
    '| Маска / сдвиг, мс | Видео | Скат | Отставание в центре | Отставание при выходе | До совмещения | От открытия до отрисовки по ID | От готового ID до отрисовки |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
    ...result.groups.map(
      (g) =>
        '| ' +
        g.key +
        ' | ' +
        [g.video, g.ray, g.rayMinusVideo, g.revealLag, g.stableAfterReveal, g.openToDraw, g.readyToDraw]
          .map(ms)
          .join(' | ') +
        ' |'
    ),
    '',
    'Для выхода из-за маски берётся положение ориентира в первом кадре после исчезновения зелёного индикатора. Отставание при выходе показывает, на сколько позже скат пересёк эту точку по сравнению с меткой на видео. Время совмещения отсчитывается от пересечения этой точки видео до первого из трёх последовательных кадров с расхождением по горизонтали не более 5 px.',
    '',
    'От открытия до отрисовки учитывается путь через монитор и камеру. От готового ID до отрисовки измерен интервал от обработки первого доступного распознавания в браузере до отправки WebGL первой принятой позы. Физический вывод на экран в этот интервал не входит.',
  ];
  await writeFile(root + '.md', lines.join('\n') + '\n');
  return root + '.md';
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  for (const file of process.argv.slice(2).filter((s) => s !== '--save')) {
    const r = analyzeResponse(JSON.parse(await readFile(file, 'utf8')));
    console.log(file, {
      withheld: r.withheld,
      delayed: r.delayed,
      issues: r.issues,
      readyToDraw: r.readyToDraw,
    });
    const med = (x) => (x ? x.median.toFixed(1) + ' (' + x.n + ')' : '–');
    console.table(
      r.groups.map((g) => ({
        mask: g.key,
        n: g.n,
        missed: g.missed,
        ...Object.fromEntries(
          [
            'video',
            'ray',
            'rayMinusVideo',
            'revealLag',
            'stableAfterReveal',
            'openToDraw',
            'readyToDraw',
            'errorOnReturn',
            'stableFromDetection',
          ].map((k) => [k, med(g[k])])
        ),
      }))
    );
    if (process.argv.includes('--save')) console.log(await saveResponse(file, r));
  }
}
