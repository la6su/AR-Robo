// The tag is the only stimulus. The ray is Studio's real WebGL canvas. Neither
// the timer nor the detector feeds an answer to the optical centroid reader.
export function prepare({ $, wait, sleep, log, report, exposure }) {
  const sweep = new URLSearchParams(location.search).has('sweep');
  const range = new URLSearchParams(location.search).has('range');
  const velocity = new URLSearchParams(location.search).has('velocity');
  const catchup = new URLSearchParams(location.search).has('catchup');
  const clockPair = catchup && new URLSearchParams(location.search).has('braking');
  const brakePair = catchup && new URLSearchParams(location.search).has('brakePair');
  const motionPair = brakePair && new URLSearchParams(location.search).has('motionPair');
  const naturalMotion = motionPair && !new URLSearchParams(location.search).has('stressMotion');
  const resumePair = naturalMotion && new URLSearchParams(location.search).has('resumePair');
  const controlled = clockPair && new URLSearchParams(location.search).has('controlled');
  const spacing = sweep ? 2.08 : 0.223 / 0.185;
  const board = document.createElement('section'),
    tag = document.createElement('img'),
    label = document.createElement('p'),
    title = document.createElement('h2'),
    stop = document.createElement('button');
  board.style.cssText =
    'position:fixed;inset:0;z-index:2000;overflow:hidden;background:#070810;color:white;text-align:center;isolation:isolate';
  const unit = Math.min(innerWidth, innerHeight * 1.72, 1080);
  let mid = innerWidth / 2,
    cy = innerHeight / 2,
    left = mid,
    right = mid + unit * 0.223,
    size = unit * 0.185,
    amplitude = unit * 0.053;
  tag.src = '../tag36h11-0.svg';
  tag.style.cssText =
    'position:absolute;width:' +
    1.5 * size +
    'px;height:' +
    1.5 * size +
    'px;left:' +
    (left - 0.75 * size) +
    'px;top:' +
    (cy - 0.75 * size) +
    'px;z-index:2;will-change:transform';
  title.textContent = 'Lumo   ·   Задержка движения';
  title.style.cssText = 'position:absolute;top:6%;width:100%;font-size:clamp(15px,2vw,25px)';
  label.style.cssText =
    'position:absolute;bottom:9%;width:100%;color:#adaef7;font-size:clamp(12px,1.3vw,19px)';
  label.textContent = 'Направьте ZET на монитор · Покажите всё окно';
  stop.textContent = 'Остановить';
  stop.style.cssText =
    'position:absolute;right:2%;top:4%;z-index:3;border-radius:20px;padding:8px 14px;background:#282c44;color:white';
  stop.onclick = () => $('mode3').click();
  board.append(title, tag, label, stop);
  document.body.append(board);
  const layers = new URLSearchParams(location.search).has('layers');
  const av = new URLSearchParams(location.search).has('av');
  const surfaces = [$('video'), $('feed'), ...(av ? [$('nv12')] : []), $('model')];
  const flowOrder = new URLSearchParams(location.search).get('flowOrder');
  const exposureOrder = new URLSearchParams(location.search).get('exposureOrder');
  const crop = document.createElement('div');
  const marks = document.createElement('div');
  if (layers) {
    // Keep both real display layers in one clipping rectangle before the
    // camera starts. Moving a playing video between parents can pause it.
    crop.style.cssText = 'position:absolute;overflow:hidden;width:4px;height:4px;opacity:.001';
    crop.append(...surfaces);
    board.prepend(crop);
    board.append(marks);
  }
  let frame,
    sequence = [],
    mode = 'align',
    step = 0,
    rx = 0;
  const stats = (report.optical = {
    ...(clockPair ? { clockPair: true } : {}),
    ...(brakePair ? { brakePair: true, tickDraws: [] } : {}),
    ...(brakePair && new URLSearchParams(location.search).has('jerkPair') ? { jerkPair: true } : {}),
    ...(motionPair ? { motionPair, naturalMotion, stressMotion: !naturalMotion } : {}),
    ...(resumePair ? { resumePair, limitFirstStep: true, fastReturn: true, referenceTicks: [] } : {}),
    ...(resumePair && new URLSearchParams(location.search).has('fastReturnPair')
      ? { fastReturnPair: true }
      : {}),
    ...(controlled ? { controlled: true } : {}),
    ...(range ? { rangeVersion: catchup ? 'catchup' : velocity ? 'velocity' : 'guarded' } : {}),
    layers,
    flowOrder,
    bright: new URLSearchParams(location.search).has('bright'),
    viewport: [innerWidth, innerHeight],
    unit,
    period: 1240,
    amplitude,
  });
  function update(d) {
    frame = d;
    if (d.id === 0 && d.corners) {
      const x = d.corners.reduce((n, p) => n + p[0], 0) / 4,
        y = d.corners.reduce((n, p) => n + p[1], 0) / 4;
      sequence.push({ x, y, side: d.side });
      if (sequence.length > 12) sequence.shift();
    } else sequence.length = 0;
  }
  function position(x) {
    rx = x;
    tag.style.transform = 'translate3d(' + x + 'px,0,0)';
    if (layers) marks.style.transform = tag.style.transform;
  }
  // Fit both targets to the visible portion of the monitor. Refine the
  // estimate with a fresh observation before calibrating the other side.
  function fit(a) {
    const k = size / a.side;
    const next = sweep
      ? Math.min(size, unit * 0.119, frame.w * 0.107 * k)
      : Math.min(size, frame.w * 0.13 * k);
    const bound = (x, margin, extent) => Math.max(margin, Math.min(x, extent - margin));
    const cx = bound(left + (frame.w / 2 - a.x) * k, next * (sweep ? 4.1 : 2.4), innerWidth);
    const y = bound(cy + (frame.h / 2 - a.y) * k, next * 1.15, innerHeight);
    if (left !== mid && Math.hypot(cx - mid, y - cy) < next * 0.2 && size < next * 1.08) return false;
    mid = cx;
    cy = y;
    size = next;
    amplitude = size * (sweep ? 1 : 0.053 / 0.185);
    left = mid - size * spacing;
    right = mid + size * spacing;
    Object.assign(tag.style, {
      width: size * 1.5 + 'px',
      height: size * 1.5 + 'px',
      left: left - 0.75 * size + 'px',
      top: cy - 0.75 * size + 'px',
    });
    Object.assign(stats, { left, right, cy, amplitude, size });
    return true;
  }
  function valid() {
    if (sequence.length < 10) return false;
    const a = sequence.at(-1);
    return (
      a.side > 35 &&
      sequence.every((p) => Math.hypot(p.x - a.x, p.y - a.y) < Math.max(3, 0.042 * a.side))
    );
  }
  function average() {
    return Object.fromEntries(
      ['x', 'y', 'side'].map((k) => [k, sequence.reduce((n, p) => n + p[k], 0) / sequence.length])
    );
  }
  const row = (d) =>
    sweep
      ? sweepRow(d)
      : {
          phase: mode,
          step,
          command: Math.round(rx * 100) / 100,
          tag: d.corners ? d.corners.reduce((n, p) => n + p[0], 0) / 4 : null,
          obs: d.timings.optical,
          probeMs: d.timings.probeMs,
          format: d.timings.format,
          input: d.timings.input,
          background: d.background,
          ...(layers
            ? { expected: d.expected, leadMs: +d.leadMs.toFixed(2), poseOnly: d.poseOnly }
            : {}),
          ...(flowOrder
            ? {
                flow: d.flow,
                steady: d.steady,
                display: d.display,
                shape: d.shape,
                flowMs: d.timings.flowMs,
                flowBridge: d.flowBridge,
                earlyMs: d.earlyMs,
                motion:
                  d.motion &&
                  [d.motion.dx, d.motion.dy, d.motion.confidence, d.motion.support].map(
                    (n) => +n.toFixed(3)
                  ),
              }
            : {}),
          blitMs: d.timings.blitMs,
          nativeMs: d.timings.nativeMs,
          scaleMs: d.timings.copyMs,
          grayMs: d.timings.grayMs,
          outMs: d.timings.outputMs,
          prepareMs: d.timings.prepareMs,
          drawMs: d.timings.drawMs,
          readMs: d.timings.readbackMs,
          detectMs: d.timings.detectMs,
          poseMs: d.timings.poseMs,
        };
  function sweepRow(d) {
    const x = (p) => (p ? +(d.K.cx + (d.K.fx * p.t[0]) / p.t[2]).toFixed(4) : null);
    const [raw, filtered, , drawn] = d.poses;
    return {
      phase: mode,
      step,
      frame: d.frame,
      tag: x(raw),
      filteredX: x(filtered),
      anchorX: x(drawn),
      ...(velocity
        ? {
            retainedMs: d.retainedMs ?? 0,
            quality: d.flowQuality,
            expected: d.expected,
            margin: d.margin,
            // Full camera inputs for deterministic offline checks; no images.
            pose:
              (raw ?? d.partialPose) ? [...(raw ?? d.partialPose).t, ...(raw ?? d.partialPose).R] : null,
          }
        : {}),
      ...(range
        ? {
            baseline: d.comparison.baseline,
            otherX: x(d.comparison.other),
            cut: d.rangePx == null ? 0 : +d.rangePx.toFixed(5),
          }
        : {}),
      flow: d.flow,
      display: d.display,
      background: d.background,
      flowBridge: d.flowBridge,
      early: d.earlyMs != null,
      brake: d.brakeGain,
      returned: d.reappeared,
      recovery: d.recoveryMs,
      recoveryPosition: d.recoveryPositionMs,
      ...(catchup ? { otherPosition: bench.probeDraw().otherPositionMs } : {}),
      ...(controlled || brakePair ? { control: d.control } : {}),
      obs: d.timings.optical?.map(({ red, redX, teal, tealX, green }) => ({
        red,
        redX,
        teal,
        tealX,
        green,
      })),
      input: d.timings.input,
      format: d.timings.format,
    };
  }
  async function run(startSection) {
    const limit = performance.now() + 82000;
    let a,
      b,
      adjustments = 0,
      attempt = 0;
    while (performance.now() < limit) {
      position(0);
      label.textContent = '1 / 2   ·   Направьте ZET на всё окно и зафиксируйте камеру';
      sequence = [];
      await sleep(650);
      sequence = [];
      try {
        await wait(valid, 1800, 'scan');
      } catch (e) {
        if (e.message !== 'scan') throw e;
        const grid = [
          [0.5, 0.72],
          [0.29, 0.72],
          [0.71, 0.72],
          [0.29, 0.5],
          [0.71, 0.5],
          [0.5, 0.3],
          [0.29, 0.3],
          [0.71, 0.3],
          [0.5, 0.5],
        ];
        const [u, v] = grid[attempt++ % grid.length];
        mid = left = innerWidth * u;
        cy = innerHeight * v;
        size = unit * 0.15;
        adjustments = 0;
        Object.assign(tag.style, {
          width: size * 1.5 + 'px',
          height: size * 1.5 + 'px',
          left: left - 0.75 * size + 'px',
          top: cy - 0.75 * size + 'px',
        });
        await log({ align: 'scan', u, v });
        continue;
      }
      a = average();
      await log({ align: 'left', a });
      if (adjustments < 2 && fit(a)) {
        adjustments++;
        continue;
      }
      position(right - left);
      sequence = [];
      label.textContent = '2 / 2   ·   Проверяем правую сторону экрана';
      await sleep(630);
      sequence = [];
      try {
        await wait(() => valid() && average().x > a.x + a.side, 4900, 'right');
      } catch (e) {
        if (e.message !== 'right') throw e;
        await log({ align: 'right missed' });
        continue;
      }
      b = average();
      if (b.x - a.x > 1.45 * a.side && Math.abs(b.y - a.y) < a.side * 0.72) break;
      await log({ align: 'adjust', a, b });
      b = null;
    }
    if (!b) throw Error('Не видны обе стороны окна');
    position(0);
    sequence = [];
    await sleep(550);
    sequence = [];
    await wait(() => valid() && Math.abs(average().x - a.x) < 0.12 * a.side, 9500, 'Камера сместилась');
    a = average();
    const { w, h } = frame;
    const regions = [a, b].map(({ x, y, side }) => {
      const dx = Math.min(side * (sweep ? 1.95 : 1.13), (b.x - a.x) * 0.485),
        dy = side * (sweep ? 1.1 : layers ? 1.01 : 0.87);
      const l = Math.max(0, Math.floor(x - dx)),
        t = Math.max(0, Math.floor(y - dy));
      return {
        x: l,
        y: t,
        w: Math.min(w, Math.ceil(x + dx)) - l,
        h: Math.min(h, Math.ceil(y + dy)) - t,
      };
    });
    if (layers) regions[0].layers = true;
    if (sweep) regions[0].sweep = true;
    this.sensor.regions = regions;
    Object.assign(stats, { a, b, regions });
    if (stats.bright) {
      // Illuminate the surroundings, leaving the two sampled regions dark.
      board.style.background = 'white';
      title.style.color = '#171a2a';
      label.style.cssText = 'position:absolute;top:12%;width:100%;color:#31315b;font-size:16px';
      const strip = document.createElement('div');
      strip.style.cssText = 'position:absolute;background:#070810;z-index:-1;';
      Object.assign(strip.style, {
        left: left - (sweep ? 2.04 : 1.36) * size + 'px',
        width: right - left + (sweep ? 4.08 : 2.72) * size + 'px',
        top: cy - 1.17 * size + 'px',
        height: 2.34 * size + 'px',
      });
      board.append(strip);
    }
    if (frame.placement === 'На столе') $('placement').click();
    // Fixed translation and magnification from the neutral observation. During
    // motion the WebGL canvas never follows the stimulus via CSS or JS.
    const model = $('model'),
      scale = size / a.side;
    if (layers) {
      const rx = size * (sweep ? 1.9 : 1.14),
        ry = size * 0.98;
      Object.assign(crop.style, {
        left: right - rx + 'px',
        top: cy - ry + 'px',
        width: rx * 2 + 'px',
        height: ry * 2 + 'px',
        opacity: '1',
      });
      for (const el of surfaces) {
        Object.assign(el.style, {
          position: 'absolute',
          width: w * scale + 'px',
          height: h * scale + 'px',
          left: rx - a.x * scale + 'px',
          top: ry - a.y * scale + 'px',
          objectFit: 'fill',
          pointerEvents: 'none',
        });
      }
      Object.assign(marks.style, {
        position: 'absolute',
        left: left - size * 0.3 + 'px',
        top: cy - size * 0.72 + 'px',
        width: size * 0.6 + 'px',
        height: 1.44 * size + 'px',
        zIndex: 3,
        willChange: 'transform',
        pointerEvents: 'none',
      });
      for (const edge of ['top', 'bottom']) {
        const stripe = document.createElement('div');
        Object.assign(stripe.style, {
          position: 'absolute',
          [edge]: 0,
          width: '100%',
          height: sweep ? '10%' : '8.5%',
          background: '#ff0000',
        });
        marks.append(stripe);
      }
    } else {
      model.style.cssText =
        'position:absolute;z-index:1;pointer-events:none;width:' +
        w * scale +
        'px;height:' +
        h * scale +
        'px;left:' +
        (right - a.x * scale) +
        'px;top:' +
        (cy - a.y * scale) +
        'px;';
      board.prepend(model);
    }
    label.textContent = 'Камера зафиксирована   ·   Не двигайте её до окончания';
    await sleep(stats.bright ? 3400 : 1300);
    await log({
      align: 'ready',
      a,
      b,
      regions,
      signals: frame.timings.optical,
      placement: frame.placement,
    });
    const pair = new URLSearchParams(location.search).get('pair');
    const order = flowOrder
      ? [...flowOrder].map((c) => ({ a: 'sync', b: 'flow', c: 'steady' })[c])
      : layers
        ? ['paired', 'raw', 'sync']
        : pair
          ? pair === 'direct'
            ? ['direct', 'canvas']
            : ['canvas', 'direct']
          : ['optical'];
    for (const [index, section] of order.entries()) {
      if (exposureOrder) {
        await exposure('begin');
        await sleep(1450);
        const signal = () =>
          valid() && frame.timings.optical?.[1]?.red > 0.045 && frame.timings.optical?.[1]?.teal > 0.035;
        if (exposureOrder[index] === 'B' && index === exposureOrder.indexOf('B') && !signal()) {
          await log({ dim: frame.timings.optical });
          await exposure('relax');
          await sleep(1400);
        }
        await wait(signal, 4300, 'Слабый сигнал при смене выдержки');
      }
      if (layers) {
        this.sensor.layer = section;
        title.textContent = 'Lumo   ·   Видео и WebGL   ·   ' + (index + 1) + ' / ' + order.length;
        if (av)
          title.textContent =
            'ZET   ·   AVFoundation и WebGL   ·   ' + (index + 1) + ' / ' + order.length;
        if (exposureOrder)
          title.textContent =
            'ZET   ·   ' +
            (exposureOrder[index] === 'A' ? 'Автоэкспозиция' : 'Короткая выдержка') +
            '   ·   ' +
            (index + 1) +
            ' / ' +
            order.length;
        label.textContent = 'Подготовка серии   ·   Не двигайте камеру';
        await sleep(1200);
        if ((section !== 'paired') !== (frame.background === (av ? 'nv12-webgl' : 'native')))
          throw Error('Не удалось переключить видеофон');
      } else if (pair) {
        this.sensor.direct = section === 'direct';
        title.textContent = 'Lumo   ·   Серия ' + (index + 1) + ' из 2';
        label.textContent = 'Камера зафиксирована   ·   Подготовка серии';
        await sleep(1450);
      }
      await log({ section, input: frame.timings.input, format: frame.timings.format, flow: frame.flow });
      if (exposureOrder) await exposure('start');
      startSection(section);
      if (sweep) {
        const { runSweep, trialGate } = await import('/sweep.js');
        if (velocity) stats.K = frame.K;
        if (catchup) {
          if (!bench.probeDraw) throw Error('Нет измерения рендера');
          // Read the submitted matrix after every actual scene render, including
          // correction ticks and provisional poses. No pixel or video capture.
          let anchor = window.__IMG2THREEJS_VIEWER__.scene;
          while (anchor.parent && anchor.matrixAutoUpdate) anchor = anchor.parent;
          if (!anchor.parent?.isScene || anchor.matrixAutoUpdate) throw Error('Нет привязки ската');
          const scene = anchor.parent,
            prior = scene.onAfterRender;
          const { cx, cy, fx, fy } = frame.K;
          stats.draws = [];
          stats.ticks = [];
          stats.returnClock = 'media';
          stats.softBrake = true;
          const num = (x) => (x == null ? null : +x.toFixed(5));
          const tick = () => {
            if (mode !== 'finish') {
              // Keep the same precision as the WebGL submission timestamps.
              stats.ticks.push(num(performance.now()));
              if (brakePair) stats.tickDraws.push(stats.draws.at(-1)?.[1] ?? null);
              // The old curve can still be active on a tick where the
              // visible model no longer needs a WebGL submission.
              if (resumePair) stats.referenceTicks.push(xy(bench.probeDraw().other));
              requestAnimationFrame(tick);
            }
          };
          requestAnimationFrame(tick);
          const xy = (p) =>
            p ? [num(cx + (fx * p.t[0]) / p.t[2]), num(cy + (fy * p.t[1]) / p.t[2])] : [null, null];
          scene.onAfterRender = function (...args) {
            prior?.apply(this, args);
            if (!anchor.visible || mode === 'finish') return;
            const m = anchor.matrix.elements;
            const p = bench.probeDraw();
            stats.draws.push([
              num(performance.now()),
              p.draw,
              num(cx - (fx * m[12]) / m[14]),
              num(cy + (fy * m[13]) / m[14]),
              ...xy(p.other),
              ...xy(p.target),
              num(p.start),
              p.duration,
              num(p.positionMs),
              num(p.otherStart),
              p.otherDuration,
              num(p.otherPositionMs),
              num(+$('model').style.opacity),
              num(p.sampledAt),
              p.frameMs,
            ]);
          };
        }
        await runSweep({
          stats,
          compare: range
            ? (baseline, source) => {
                this.sensor.baseline = baseline;
                this.sensor.gate = trialGate(stats, source);
              }
            : null,
          marks,
          size,
          title,
          label,
          log,
          sleep,
          position,
          stage: (name, index) => {
            mode = name;
            step = index;
          },
          active: () =>
            board.isConnected &&
            !document.hidden &&
            frame &&
            $('mode3').getAttribute('aria-pressed') !== 'true',
        });
      } else await measure();
      if (catchup) mode = 'finish';
      startSection(null);
      if (exposureOrder) await exposure('end');
    }
    stats.placement = frame.placement;
  }
  async function measure() {
    step = 0;
    mode = 'align';
    await sleep(900);
    mode = 'step';
    label.textContent = 'Резкое движение   ·   Плавание';
    position(-amplitude);
    await sleep(900);
    for (let i = 1; i <= 24; i++) {
      step = i;
      position(i % 2 ? amplitude : -amplitude);
      await sleep(layers ? 518 + ((i * 83) % 109) : 685 + ((i * 83) % 173));
      if (
        !board.isConnected ||
        document.hidden ||
        !frame ||
        $('mode3').getAttribute('aria-pressed') === 'true'
      )
        throw Error('Измерение остановлено');
    }
    position(0);
    mode = 'settle';
    await sleep(850);
    label.textContent = 'Плавное движение   ·   Плавание';
    mode = 'sine';
    const began = performance.now();
    await new Promise((resolve, reject) => {
      function move(now) {
        const dt = now - began;
        if (!board.isConnected || document.hidden || $('mode3').getAttribute('aria-pressed') === 'true')
          return reject(Error('Измерение остановлено'));
        if (dt >= stats.period * 12) return resolve();
        position(amplitude * Math.sin((2 * Math.PI * dt) / stats.period));
        requestAnimationFrame(move);
      }
      requestAnimationFrame(move);
    });
    mode = 'finish';
    position(0);
    await sleep(600);
  }
  const bench = { run, update, row };
  return bench;
}
