// Laboratory stimulus only. All motion is expressed in black-border widths.
// Neither the phase clock nor the mask is sent to the camera tracker.
export function schedule() {
  const trials = [];
  const speeds = [1.6, 3.2, 5.6],
    masks = [0, 67, 133];
  for (let block = 0; block < 6; block++)
    for (let k = 0; k < 9; k++) {
      const i = Math.floor(k / 3);
      trials.push({
        index: trials.length + 1,
        block,
        speed: speeds[(i + block) % 3],
        dir: block % 2 ? -1 : 1,
        mask: masks[((k % 3) + block + i) % 3],
      });
    }
  return trials;
}
// A turn ends where it started. The following through run leaves the tag
// at the opposite endpoint, ready for the next pair without a jump.
export function rangeSchedule() {
  return schedule().flatMap(({ index, block, speed, mask }) =>
    [false, true].map((straight) => ({
      index: 2 * index - 1 + Number(straight),
      block,
      speed,
      mask,
      straight,
      dir: index % 2 ? 1 : -1,
      baseline: (block + Number(straight)) % 2 === 0,
    }))
  );
}
// Use the original sweep geometry. The two higher rates cross the optical
// flow detector's displacement threshold at 30 Hz. 3.2 is a slow control.
export function velocitySchedule() {
  return rangeSchedule().map((t) => ({ ...t, speed: t.speed === 1.6 ? 4.8 : t.speed }));
}

// Same leftward pass as #92. In the stress condition only the reopening
// edge moves: simulate its three extra missed reads without dropping data.
export function catchupSchedule() {
  const seed = velocitySchedule().find((t) => t.index === 92);
  return Array.from({ length: 84 }, (_, i) => {
    const block = Math.floor(i / 14);
    const slot = (i + 3 * block) % 14;
    return {
      ...seed,
      index: i + 1,
      block,
      mask: slot % 7 === 6 ? 0 : seed.mask,
      extraMs: slot % 7 < 6 && (slot % 7) % 2 === 1 ? 100 : 0,
      baseline: (i + block) % 2 === 0,
    };
  });
}

// Counterbalance the visible clocks within each mask. Keep the two original
// stimuli intact. Detector misses and browser timing are observations.
export function brakingSchedule(controlled = false) {
  const plan = catchupSchedule();
  return Array.from({ length: controlled ? 32 : 80 }, (_, i) => {
    const block = Math.floor(i / 16);
    const slot = (i + block) % 4;
    const source = slot === 0 || slot === 3 ? 52 : 57;
    return {
      ...plan[source - 1],
      source,
      index: i + 1,
      block,
      baseline: slot < 2 === (Math.floor(i / 4) % 2 === 0),
    };
  });
}

// #11 was natural with hold enabled. #19 and #23 were two observations
// of the very same gated stimulus, with opposite visible versions.
export function softBrakeSchedule() {
  const natural = brakingSchedule()[10],
    control = brakingSchedule(true);
  const seeds = { 11: natural, 19: control[18], 23: control[22] };
  return Array.from({ length: 80 }, (_, i) => {
    const block = Math.floor(i / 16);
    const slot = (i + block) % 8;
    const source = [11, 19, 11, 23, 11, 19, 11, 23][slot];
    return {
      ...seeds[source],
      index: i + 1,
      block,
      source,
      baseline: slot < 4 === (Math.floor(i / 8) % 2 === 0),
    };
  });
}

// Repeat #80's physical motion and gate. Alternate ABBA and BAAB within
// each block so slow changes in exposure affect both visible versions.
export function jerkSchedule() {
  const seed = softBrakeSchedule()[79];
  return Array.from({ length: 64 }, (_, i) => ({
    ...seed,
    source: 80,
    index: i + 1,
    block: Math.floor(i / 16),
    baseline: (i % 4 === 0 || i % 4 === 3) === (Math.floor(i / 4) % 2 === 0),
  }));
}

// Repeat #26. Shift only the obstruction, leaving more motion after the
// return without extrapolating beyond either calibrated endpoint.
export function targetSchedule() {
  const seed = jerkSchedule()[25];
  return Array.from({ length: 80 }, (_, i) => {
    const block = Math.floor(i / 16);
    const slot = (i + block) % 4;
    return {
      ...seed,
      source: 26,
      index: i + 1,
      block,
      maskLead: [0, 50, 67, 83][slot],
      baseline: (slot === 0 || slot === 3) === (Math.floor(i / 4) % 2 === 0),
    };
  });
}

// Show the normal Studio curve throughout. Interleave unobstructed travel
// with the original mask and the early mask of the moving #31 repeat.
export function responseSchedule() {
  const seed = jerkSchedule()[25];
  return Array.from({ length: 32 }, (_, i) => {
    const block = Math.floor(i / 16);
    const slot = (i + block) % 4;
    return {
      ...seed,
      source: 26,
      index: i + 1,
      block,
      baseline: false,
      mask: slot % 2 ? seed.mask : 0,
      maskLead: slot === 3 ? 83 : 0,
    };
  });
}

// Same geometry as the unforced response trial #31. Only the monitor
// obstruction is scheduled. Let real camera misses determine the sample.
export function resumeSchedule() {
  const seed = responseSchedule()[30];
  return Array.from({ length: 80 }, (_, i) => ({
    ...seed,
    source: 31,
    index: i + 1,
    block: Math.floor(i / 16),
  }));
}

export function trialGate(stats, source) {
  if (stats.resumePair) return null;
  if (stats.motionPair) return stats.stressMotion ? brakingGate(52) : null;
  if (stats.brakePair) return source === 11 ? null : brakingGate(52);
  return stats.controlled ? brakingGate(source) : null;
}

// Supplement only. Never fabricate a pose or a timestamp. Suppress successful
// reads after a real loss, then delay just the first confirmed callback.
export function brakingGate(source) {
  let last,
    lost = false,
    done = false;
  return (id, media) => {
    const info = { detected: id ?? null, disableHold: source === 57 };
    if (source !== 52 || done) return info;
    if (id === 0 && !lost) last = media;
    if (id == null && last != null) lost = true;
    if (lost && id === 0) {
      if (media - last < 298) info.withheld = true;
      else {
        done = true;
        info.delayMs = 23;
      }
    }
    return info;
  };
}

export function stimulus({ speed, dir, mask, straight, extraMs = 0, maskLead = 0 }, ms) {
  const u = Math.abs(ms);
  const shutterMs = ms + maskLead;
  return {
    x:
      dir *
      (straight ? Math.max(-1, Math.min(1, (ms * speed) / 1000)) : Math.max(-1, 1 - (u * speed) / 1000)),
    cover: !mask
      ? 0
      : shutterMs > -mask / 2 && shutterMs < mask / 2 + extraMs
        ? 2
        : shutterMs < 0 && -shutterMs < mask / 2 + 36
          ? 1
          : 0,
  };
}

export async function runSweep({
  stats,
  marks,
  size,
  title,
  label,
  log,
  sleep,
  position,
  stage,
  compare,
  active,
}) {
  const shutter = document.createElement('div'),
    flags = [];
  shutter.style.cssText = 'position:absolute;display:none;background:#959595;';
  Object.assign(shutter.style, {
    width: size * 1.1 + 'px',
    height: size * 1.1 + 'px',
    left: -size * 0.25 + 'px',
    top: size * 0.17 + 'px',
  });
  marks.append(shutter);
  const catchup = stats.rangeVersion === 'catchup';
  const velocity = catchup || stats.rangeVersion === 'velocity';
  // Hide the white margin for the lead-in, keeping the cell texture
  // available for real optical flow. Keep the red reference stripes on top.
  const rim = document.createElement('div');
  if (velocity) {
    Object.assign(rim.style, {
      position: 'absolute',
      display: 'none',
      zIndex: '-1',
      left: -0.46 * size + 'px',
      top: -0.04 * size + 'px',
      width: 1.52 * size + 'px',
      height: 1.52 * size + 'px',
      boxSizing: 'border-box',
      border: 0.3 * size + 'px solid black',
    });
    marks.prepend(rim);
  }
  for (const edge of ['top', 'bottom']) {
    const flag = document.createElement('div');
    flag.style.cssText =
      'position:absolute;left:112%;height:10%;width:32%;background:#00ff00;display:none';
    flag.style[edge] = '0';
    marks.append(flag);
    flags.push(flag);
  }
  function mask(value, dir) {
    const hideMargin = velocity && value === 1;
    if (velocity) rim.style.display = hideMargin ? 'block' : 'none';
    shutter.style.display = value && !hideMargin ? 'block' : 'none';
    shutter.style.clipPath =
      value === 1 ? (dir > 0 ? 'inset(0 0 70% 70%)' : 'inset(0 70% 70% 0)') : 'none';
    flags.forEach((f) => (f.style.display = value === 2 ? 'block' : 'none'));
  }
  function check() {
    if (!active()) throw Error('Стенд остановлен');
  }
  title.textContent = stats.fastReturnPair
    ? 'Lumo   ·   Скат   /   Ускоренный возврат'
    : stats.resumePair
      ? 'Lumo   ·   Скат   /   Возврат ID   ·   Условия № 31'
      : stats.naturalMotion
        ? 'Lumo   ·   Отклик ската   /   Без искусственной задержки'
        : stats.motionPair
          ? 'Lumo   ·   Стресс-тест № 26   /   Пропуски до 300 мс и пауза 23 мс'
          : stats.jerkPair
            ? 'Lumo   ·   Рывок при возврате ската   /   № 80'
            : stats.brakePair
              ? 'Lumo   ·   Плавное торможение   /   № 11, 19 и 23'
              : stats.clockPair
                ? 'Lumo   ·   Торможение ската   /   № 52 и № 57'
                : catchup
                  ? 'Lumo   ·   Возврат ската   /   № 92'
                  : compare
                    ? 'Lumo   ·   Прогноз за преградой'
                    : 'Lumo   ·   Разворот за преградой';
  label.textContent = 'Калибровка пяти положений   ·   Зафиксируйте камеру';
  stats.trials = [];
  stats.stops = [0, -1, -0.5, 0.5, 1, 0];
  for (const [i, p] of stats.stops.entries()) {
    check();
    stage('calibrate', i);
    position(p * size);
    await sleep(930);
  }
  const plan = stats.resumePair
    ? resumeSchedule()
    : stats.naturalMotion
      ? responseSchedule()
      : stats.motionPair
        ? targetSchedule()
        : stats.jerkPair
          ? jerkSchedule()
          : stats.brakePair
            ? softBrakeSchedule()
            : stats.clockPair
              ? brakingSchedule(stats.controlled)
              : catchup
                ? catchupSchedule()
                : velocity
                  ? velocitySchedule()
                  : compare
                    ? rangeSchedule()
                    : schedule();
  for (const trial of plan) {
    const { index, dir, block, speed } = trial;
    check();
    if (compare) compare(trial.baseline, trial.source);
    stage('run', index);
    position(-dir * size);
    label.textContent =
      index +
      ' / ' +
      plan.length +
      (stats.naturalMotion
        ? trial.maskLead
          ? '   ·   Раннее перекрытие'
          : ''
        : stats.brakePair
          ? '   ·   Условия №' +
            trial.source +
            (!stats.motionPair && trial.source !== 11 ? '   ·   Пропуски до 300 мс и пауза 23 мс' : '') +
            (trial.maskLead ? '   ·   раньше на ' + trial.maskLead + ' мс' : '') +
            (trial.baseline ? '   /   A' : '   /   B')
          : compare
            ? (trial.straight ? '   ·   Прямо' : '   ·   Разворот') +
              (trial.baseline ? '  /  A' : '  /  B')
            : '') +
      '   ·   ' +
      speed.toFixed(1).replace('.', ',') +
      ' ширины метки/с   ·   ' +
      (trial.mask ? trial.mask + (trial.extraMs || 0) + ' мс' : 'Без перекрытия');
    if (
      (index - 1) % (stats.clockPair || stats.brakePair ? 16 : catchup ? 14 : compare ? 18 : 9) ===
      0
    ) {
      await log({ block: block + 1, index });
      await sleep(540);
    }
    await sleep((catchup ? 380 : 145) + ((index * 29) % 40));
    const leg = (trial.straight ? 1000 : 2000) / speed;
    trial.frames = 0;
    trial.maxInterval = 0;
    await new Promise((resolve, reject) => {
      let last;
      function draw(t) {
        if (!active()) return reject(Error('Тест прерван'));
        trial.begin ??= t;
        if (last != null) trial.maxInterval = Math.max(trial.maxInterval, t - last);
        last = t;
        trial.frames++;
        // A straight run must not pause at the midpoint waiting for vsync.
        if (trial.straight) trial.turn ??= trial.begin + leg;
        else if (t - trial.begin >= leg) trial.turn ??= t;
        const ms = t - (trial.turn ?? trial.begin + leg);
        const point = stimulus(trial, ms);
        position(point.x * size);
        mask(point.cover, dir);
        if (point.cover === 2) trial.closed ??= t;
        if (trial.closed && point.cover === 0) trial.opened ??= t;
        if (ms >= leg) {
          trial.end = t;
          resolve();
        } else requestAnimationFrame(draw);
      }
      requestAnimationFrame(draw);
    });
    stats.trials.push(trial);
    await sleep(catchup ? 435 : 205);
  }
  stage('verify', 0);
  position(0);
  mask(0, 1);
  await sleep(1050);
}
