// Temporary loopback bench. No image, microphone or WebGL readback.
export function prepare({ $, wait, sleep, log, report, getSection }) {
  const recovery = new URLSearchParams(location.search).has('recovery');
  const turns = new URLSearchParams(location.search).has('turns');
  const hiddenTurns = new URLSearchParams(location.search).has('hiddenTurns');
  const edgeTurns = new URLSearchParams(location.search).has('edgeTurns');
  const bench = { row, run, update };
  const panel = document.createElement('section');
  panel.style.cssText =
    'position:fixed;left:50%;top:10px;transform:translateX(-50%);z-index:3000;width:min(540px,72vw);padding:14px 20px;border-radius:20px;box-shadow:0 6px 24px #1514322b;background:#15162dee;color:white;text-align:left;pointer-events:none;line-height:1.28';
  panel.innerHTML =
    '<div style="display:flex;align-items:center;gap:12px"><div style="flex:1"><div style="font-size:12px;color:#acaaff;font-weight:650;letter-spacing:1px"></div><strong style="font-size:clamp(16px,2.1vw,22px)"></strong></div><b style="font-size:27px;font-variant-numeric:tabular-nums;color:#72f2cc"></b></div><div style="height:4px;background:#ffffff20;border-radius:4px;margin-top:10px"><div style="height:100%;background:#76eac8;border-radius:4px;transform-origin:left;"></div></div>';
  const badge = panel.firstChild.firstChild.firstChild,
    title = panel.querySelector('strong'),
    counter = panel.querySelector('b'),
    bar = panel.lastChild.firstChild;
  document.body.append(panel);
  const cue = (phase, action, t = 0, duration = 0) => {
    badge.textContent = phase;
    title.textContent = action;
    counter.textContent = duration ? Math.ceil(Math.max(0, duration - t) / 1000) + ' с' : '';
    bar.style.transform = 'scaleX(' + (duration ? Math.max(0, 1 - t / duration) : 1) + ')';
  };
  cue('ZET  /  LUMO', 'Покажите метку целиком');
  let last,
    goodSince,
    stable = 0;
  const model = window.__IMG2THREEJS_VIEWER__.scene;
  let anchor = model;
  while (anchor.parent && anchor.matrixAutoUpdate) anchor = anchor.parent;
  if (!anchor.parent?.isScene || anchor.matrixAutoUpdate) throw Error('Нет привязки Three.js');
  const scene = anchor.parent,
    prior = scene.onAfterRender;
  scene.onAfterRender = function (...args) {
    prior?.apply(this, args);
    const section = getSection();
    if (!section?.rendered || !anchor.visible || !last?.K) return;
    const m = anchor.matrix.elements,
      k = last.K;
    const x = k.cx - (k.fx * m[12]) / m[14],
      y = k.cy + (k.fy * m[13]) / m[14];
    const draw = [
      +performance.now().toFixed(3),
      +x.toFixed(5),
      +y.toFixed(5),
      +(-1000 * m[14]).toFixed(4),
    ];
    if (recovery) {
      const { draw: n, target, start, duration } = bench.probeDraw();
      const [u, v, w] = target.t;
      draw.push(
        n,
        +(k.cx + (k.fx * u) / w).toFixed(5),
        +(k.cy + (k.fy * v) / w).toFixed(5),
        start == null ? null : +start.toFixed(3),
        duration,
        +$('model').style.opacity
      );
    }
    section.rendered.push(draw);
  };
  const pose = (p) => (p ? [...p.t, ...p.R].map((v) => +v.toFixed(9)) : null);
  function update(d) {
    last = d;
    if (d.id === 0 && d.side > 36) {
      goodSince ??= d.start;
      stable = d.start - goodSince;
    } else {
      goodSince = null;
      stable = 0;
    }
  }
  function row(d) {
    const [raw, filtered, shown, rendered] = d.poses;
    return {
      raw: pose(raw),
      filtered: pose(filtered),
      shown: pose(shown),
      renderedPose: pose(rendered),
      recoveryMs: d.recoveryMs,
      reappeared: d.reappeared,
      brakeGain: d.brakeGain,
      forecast: d.forecast && pose(d.forecast),
      corners: d.corners?.map(([x, y]) => [+x.toFixed(4), +y.toFixed(4)]),
      expected: d.expected,
      leadMs: +d.leadMs.toFixed(3),
      flow: d.flow,
      display: d.display,
      earlyMs: d.earlyMs,
      flowBridge: d.flowBridge,
      partialPose: hiddenTurns ? pose(d.partialPose) : undefined,
      frame: d.frame,
      background: d.background,
    };
  }
  async function run(startSection) {
    const deadline = performance.now() + 165000;
    const preparation = hiddenTurns ? 15000 : turns ? 12000 : recovery ? 8500 : 4000;
    let observer;
    let countdownStart;
    try {
      if (recovery && !bench.probeDraw) throw Error('Нет измерения рендера');
      await wait(
        () => {
          if (performance.now() > deadline) throw Error('Не удалось удержать метку перед стартом');
          if (stable < 600) {
            cue('ZET  /  ПОИСК', 'Покажите всю метку ID 0 и чёрную рамку');
            return false;
          }
          if (countdownStart == null) {
            log({ state: 'locked', side: last.side, waitMs: preparation });
            countdownStart = last.start;
          }
          // A brief miss must not restart the entire preparation. Still
          // require 600 ms of consecutive verified readings at the start.
          const elapsed = hiddenTurns ? last.start - countdownStart : stable - 600;
          cue('МЕТКА НАЙДЕНА  /  ПОДГОТОВКА', 'Держите метку неподвижно', elapsed, preparation);
          return elapsed >= preparation;
        },
        166000,
        'Нет метки'
      );
      if (last.placement === 'На столе') $('placement').click();
      await sleep(350);
      if (!last.flow || !last.display || !last.poses) throw Error('Нет измерения сглаженной позы');
      report.K = last.K;
      report.placement = last.placement;
      report.markerMeters = 0.08;
      report.sessionStart = last.session;
      if (recovery)
        report.drawFields = [
          't',
          'x',
          'y',
          'depthMm',
          'draw',
          'targetX',
          'targetY',
          'recoveryStart',
          'duration',
          'opacity',
        ];
      if (turns) {
        // CSS opacity changes between WebGL submissions, including paused animation.
        const model = $('model');
        report.opacityChanges = [[performance.now(), Number(model.style.opacity)]];
        observer = new MutationObserver(() => {
          const value = Number(model.style.opacity);
          if (value !== report.opacityChanges.at(-1)[1])
            report.opacityChanges.push([+performance.now().toFixed(3), value]);
        });
        observer.observe(model, { attributes: true, attributeFilter: ['style'] });
      }
      if (hiddenTurns) report.protocol = edgeTurns ? 'edge-turns' : 'hidden-turns';
      const phases = edgeTurns
        ? [
            ['move', 'Плавно двигайте метку. Ладонь держите сбоку', 4000],
            ['reverse', 'Быстро двигайте метку влево и вправо, пока без руки', 5000],
            [
              'swipe',
              'Быстро заводите угол метки за ладонь и сразу обратно. Повторяйте без пауз',
              12000,
            ],
            [
              'cover',
              'На скорости прячьте четверть метки за ладонью и резко возвращайте. Повторяйте',
              10000,
            ],
            ['finish', 'Верните всю метку в кадр. Плавно остановитесь', 4000],
          ]
        : hiddenTurns
          ? [
              ['move', 'Плавно двигайте метку влево и вправо без руки', 6000],
              ['reverse', 'Быстро меняйте направление без перекрытия', 9000],
              [
                'swipe',
                'На ходу прикройте на миг и сразу разверните под рукой. Повторяйте каждые 2–3 с',
                30000,
              ],
              [
                'cover',
                'Прикройте на треть секунды. Разверните под рукой и откройте на обратном ходу. Повторяйте',
                18000,
              ],
              ['finish', 'Уберите руку и плавно двигайте метку', 6000],
            ]
          : turns
            ? [
                ['move', 'Плавно двигайте метку влево и вправо', 8000],
                ['reverse', 'Резко меняйте направление влево и вправо. Метку пока не закрывайте', 12000],
                ['swipe', 'На разворотах быстро проводите рукой перед меткой каждые 2–3 с', 24000],
                ['cover', 'Закройте на секунду, сдвиньте и откройте. Повторите три раза', 12000],
                ['finish', 'Плавно двигайте метку без перекрытий', 6000],
              ]
            : recovery
              ? [
                  ['move', 'Плавно двигайте метку влево и вправо', 10000],
                  ['swipe', 'Двигайте метку и быстро проводите рукой перед ней каждые 2–3 с', 26000],
                  ['cover', 'Закройте метку рукой на секунду и откройте. Повторите ещё раз', 9000],
                  ['finish', 'Плавно двигайте метку без перекрытий', 6000],
                ]
              : [
                  ['still', 'Держите метку неподвижно', 12000],
                  ['move', 'Плавно двигайте влево и вправо', 15000],
                  ['turn', 'Плавно поворачивайте и наклоняйте', 15000],
                ];
      for (const [i, [name, action, duration]] of phases.entries()) {
        const begin = performance.now();
        startSection(name);
        Object.assign(getSection(), { begin, duration, rendered: [] });
        log({ phase: name, duration });
        await wait(
          () => {
            const elapsed = performance.now() - begin;
            cue(
              i +
                1 +
                ' / ' +
                phases.length +
                '   ·   ' +
                (last.id === 0
                  ? 'МЕТКА В КАДРЕ'
                  : recovery
                    ? 'МЕТКА ПЕРЕКРЫТА'
                    : 'ВЕРНИТЕ МЕТКУ ЦЕЛИКОМ'),
              action,
              elapsed,
              duration
            );
            return elapsed >= duration;
          },
          duration + 2000,
          'Остановка этапа'
        );
        startSection(null);
      }
      report.sessionEnd = last.session;
      report.background = last.background;
    } finally {
      observer?.disconnect();
      scene.onAfterRender = prior;
      panel.remove();
    }
  }
  return bench;
}
