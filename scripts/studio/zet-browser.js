// Loaded only by the temporary loopback runner. Use Studio's own getUserMedia path.
const $ = (id) => document.getElementById(id);
const query = new URLSearchParams(location.search);
const token = location.hash.slice(1);
const av = query.has('av');
const drift = query.has('drift');
if (!token || location.hostname !== '127.0.0.1') throw Error('Missing local test session');
const post = async (data) => {
  const r = await fetch('/observe/' + token, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  });
  if (!r.ok) throw Error('Session no longer available');
  if (data.final || data.exposureAction) return r.json();
};
const exposure = async (exposureAction) => {
  const result = await post({ exposureAction });
  if (result.error) throw Error(result.error);
  return result;
};
const log = (info) => post({ at: Math.round(performance.now()), ...info }).catch(() => {});
const sleep = (n) => new Promise((r) => setTimeout(r, n));
const settings = (t) => {
  const { width, height, frameRate, resizeMode, aspectRatio } = t.getSettings();
  return { width, height, frameRate, resizeMode, aspectRatio };
};
let motion,
  screenLock,
  track,
  segment,
  last,
  name,
  timer,
  error,
  done = false;
const segments = [],
  joints = [];
const report = { segments, agent: navigator.userAgent, visible: document.visibilityState };
function stop() {
  clearInterval(timer);
  if ($('mode3').getAttribute('aria-pressed') === 'false') $('mode3').click();
  track?.stop();
}
async function wait(check, timeout, issue) {
  const end = performance.now() + timeout;
  while (!check()) {
    if (error) throw Error(error);
    if (performance.now() > end) throw Error(issue);
    await sleep(100);
  }
}
window.addEventListener('lumo:camera', ({ detail }) => {
  track = detail.track;
  if (motion) motion.sensor = detail.optical;
  if (query.has('recovery') || query.has('catchup')) motion.probeDraw = detail.probeDraw;
  log({ state: 'camera', zet: /ZET/i.test(track.label), settings: settings(track) });
});
window.addEventListener('error', (e) => log({ state: 'script', message: e.message?.slice(0, 120) }));
document.addEventListener('visibilitychange', () => {
  if (document.hidden && track && !done) {
    error = 'Тест прерван при скрытии вкладки';
    stop();
  }
});
const round = (x) => (Number.isFinite(x) ? Number(x.toFixed(3)) : null);
function pixels() {
  const gl = $('model').getContext('webgl2');
  const w = gl.drawingBufferWidth,
    h = gl.drawingBufferHeight;
  const image = new Uint8Array(w * h * 4);
  gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, image);
  let n = 0;
  for (let i = 3; i < image.length; i += 4) if (image[i] > 200) n++;
  return n;
}
window.addEventListener('lumo:tracking', ({ detail: d }) => {
  last = d;
  motion?.update(d);
  if (!segment) return;
  const row = {
    start: round(d.start),
    media: round(d.mediaTime),
    presented: d.presented,
    draws: d.renders,
    path: d.path,
    av: d.av && {
      bridgeMs: round(d.av.bridgeMs),
      uploadMs: round(d.av.uploadMs),
      hostMinusPts: round(d.av.hostMinusPts),
      matrix: d.av.matrix,
    },
    clip: name,
    id: d.id,
    state: d.state,
    alpha: round(d.alpha),
    losses: d.session.losses,
    hold: round(d.holdMs),
    rt: round(d.roundtrip),
    worker: round(d.workerMs),
    capture: round(d.captureMs),
    render: round(d.renderMs),
    rms: round(d.rms),
    ham: d.hamming,
    side: round(d.side),
    window: round(d.windowMs),
    joint: joints.map((o) => {
      const q = o.quaternion;
      return +(q.x + q.y * 2 + q.z * 3).toFixed(5);
    }),
  };
  if (motion) {
    Object.assign(row, motion.row(d));
  } else if (d.start - (segment.lastProbe ?? -Infinity) > 1200) {
    segment.lastProbe = d.start;
    row.pixels = pixels();
  }
  segment.rows.push(row);
});
function startSection(title) {
  if (!title) {
    segment = null;
    return;
  }
  segment = { name: title, settings: settings(track), rows: [] };
  segments.push(segment);
}
function play(i) {
  const b = document.querySelectorAll('.clip')[i];
  b.click();
  name = b.querySelector('span').textContent;
}
async function run() {
  await post({ state: 'ready', agent: report.agent, visible: report.visible });
  await wait(() => window.__IMG2THREEJS_READY__, 12000, 'Не запустилась студия');
  const glb = await (await fetch('/ray.glb')).blob();
  const dt = new DataTransfer();
  dt.items.add(new File([glb], 'ray.glb', { type: 'model/gltf-binary' }));
  $('files').files = dt.files;
  $('files').dispatchEvent(new Event('change'));
  await wait(() => $('name').textContent === 'ray', 8000, 'Не открылся ray.glb');
  window.__IMG2THREEJS_VIEWER__.scene.traverse((o) => {
    if (o.isBone && /^Art(Joint|Flex)\d+$/.test(o.name)) joints.push(o);
  });
  if (joints.length !== 6 || document.querySelectorAll('.clip').length !== 5)
    throw Error('Неожиданный скелет');
  await wait(() => !document.hidden, 25000, 'Страница скрыта');
  if ((query.has('flowOrder') || drift) && navigator.wakeLock) {
    // The test stimulus itself is the screen. Release the transient display
    // lock as soon as the bench ends, including failure and cancellation.
    try {
      screenLock = await navigator.wakeLock.request('screen');
    } catch {}
  }
  play(0);
  if (drift)
    motion = (await import('/drift.js')).prepare({
      $,
      wait,
      sleep,
      log,
      report,
      getSection: () => segment,
    });
  if (av) {
    const { createAV } = await import('/zet-gl.js');
    const canvas = document.createElement('canvas');
    canvas.id = 'nv12';
    $('model').before(canvas);
    window.addEventListener(
      'lumo:av',
      ({ detail }) => {
        detail.source = createAV(canvas, token, detail.send, detail.fail);
        report.preview = detail.source.stats;
      },
      { once: true }
    );
  }
  if (query.has('optical'))
    motion = (await import('/motion.js')).prepare({ $, wait, sleep, log, report, exposure });
  await log({ state: 'request', asset: glb.size, joints: joints.length });
  $('showAR').click();
  $('startAR').click();
  await wait(
    () => track || !$('arError').hidden,
    query.has('exposureOrder') || query.has('reference') ? 155000 : 80000,
    'Нет ответа на запрос камеры'
  );
  if (!track) throw Error($('arError').textContent);
  if (!/ZET/i.test(track.label)) {
    const selection = (await navigator.mediaDevices.enumerateDevices()).find(
      (d) => d.kind === 'videoinput' && /ZET/i.test(d.label)
    );
    if (!selection) throw Error('Браузер не показал ZET');
    await wait(
      () => [...$('cameraChoice').options].some((o) => o.value === selection.deviceId),
      3000,
      'Нет ZET в списке'
    );
    track = null;
    $('cameraChoice').value = selection.deviceId;
    $('cameraChoice').dispatchEvent(new Event('change'));
    await wait(() => track, 10000, 'ZET не открылась');
  }
  if (!/ZET/i.test(track.label)) throw Error('Неверная камера');
  report.device = 'ZET USB WEBCAM';
  const { width, height, frameRate, resizeMode } = track.getCapabilities?.() ?? {};
  report.caps = { width, height, frameRate, resizeMode };
  report.initial = settings(track);
  await log({ state: 'ZET', settings: report.initial, caps: report.caps });
  if (query.has('exposureOrder') || query.has('reference')) {
    const paused = document.createElement('p');
    paused.style.cssText =
      'position:fixed;inset:15% 10% auto;z-index:3000;border-radius:20px;padding:22px;background:#fff;color:#35295e;text-align:center;font-size:18px';
    paused.textContent =
      'Камера на паузе. Нажмите значок камеры в строке адреса и возобновите показ видео.';
    const check = () => {
      paused.hidden = !track.muted;
      log({ state: 'paused', muted: track.muted });
    };
    document.body.append(paused);
    track.addEventListener('mute', check);
    track.addEventListener('unmute', check);
    check();
    await sleep(600);
    await wait(() => !track.muted, 80000, 'Камера оставалась на паузе');
  }
  if (query.has('diagnose')) {
    const video = $('video');
    let n = 0;
    const observe = (_, meta) => {
      n++;
      if (n < 4 || n % 90 === 0)
        log({
          state: 'callback',
          n,
          media: meta.mediaTime,
          presented: meta.presentedFrames,
          video: video.currentTime,
          hidden: video.hidden,
        });
      if (!done) video.requestVideoFrameCallback(observe);
    };
    video.requestVideoFrameCallback?.(observe);
    setTimeout(() => {
      if (done || last?.frame > 20) return;
      report.revealVideo = { frame: last?.frame, callbacks: n };
      log({ state: 'reveal', ...report.revealVideo });
      video.hidden = false;
      video.style.cssText =
        'position:fixed;left:1px;bottom:1px;width:2px;height:2px;opacity:.01;pointer-events:none';
      video.play().catch((e) => log({ state: 'play', error: e.name }));
    }, 4700);
  }
  let mutedSince;
  timer = setInterval(() => {
    if (track.muted) {
      mutedSince ??= performance.now();
      if (performance.now() - mutedSince > 15000)
        error = 'Браузер приостановил камеру. Проверьте значок камеры на вкладке.';
    } else mutedSince = undefined;
    if (track.readyState !== 'live' || !$('arError').hidden)
      error = $('arError').textContent || 'Поток остановлен';
    const rows = segment?.rows || [];
    log({
      state: segment?.name || 'warmup',
      clip: name,
      count: rows.length,
      ...(query.has('catchup')
        ? {
            draws: report.optical.draws?.length,
            trial: rows.at(-1)?.step,
            activated: new Set(
              rows
                .filter((r) => r.recoveryPosition < r.recovery || r.otherPosition < r.recovery)
                .map((r) => r.step)
            ).size,
          }
        : {}),
      hits: rows.filter((r) => r.id === 0).length,
      ...(query.has('recovery')
        ? {
            returns: rows.filter((r, i) => r.id === 0 && i && rows[i - 1].id !== 0).length,
            corrected: rows.filter((r) => r.recoveryMs).length,
            braked: rows.filter((r) => r.brakeGain != null).length,
            reveals: rows.filter((r) => r.reappeared).length,
            bridges: rows.filter((r) => r.flowBridge).length,
          }
        : {}),
      ...(query.has('flowOrder')
        ? {
            early: rows.filter((r) => r.motion || r.early).length,
            bridge: rows.filter((r) => r.flowBridge).length,
          }
        : {}),
      hz:
        rows.length > 1 ? round(((rows.length - 1) * 1000) / (rows.at(-1).start - rows[0].start)) : null,
      path: last?.path,
      input: last?.timings?.input,
      background: last?.background,
      format: last?.timings?.format,
      copyError: last?.timings?.copyError,
      rt: round(last?.roundtrip),
      side: round(last?.side),
      signal: last?.timings?.optical?.map(({ x, mass, redX, tealX, red, teal }) =>
        query.has('layers') ? [redX, tealX, red, teal] : [x, mass]
      ),
      period: last?.period,
      hold: last?.holdMs,
      visible: document.visibilityState,
      frame: last?.frame,
      muted: track.muted,
      video: [
        $('video').readyState,
        $('video').paused,
        round($('video').currentTime),
        $('video').getVideoPlaybackQuality?.().totalVideoFrames,
      ],
    });
  }, 3100);
  await wait(() => last?.frame >= 6, av ? 50000 : 11000, 'Нет кадров трекера');
  if (motion) {
    await motion.run(startSection);
    report.last = settings(track);
    report.analysisSize = [last.w, last.h];
    return;
  }
  await sleep(950);
  if (!query.has('single')) {
    startSection('initial');
    await wait(
      () => segment.rows.length > 1 && segment.rows.at(-1).start - segment.rows[0].start > 7000,
      12500,
      'Тайм-аут первой серии'
    );
    segment = null;
    try {
      await track.applyConstraints({
        width: { exact: 1280 },
        height: { exact: 720 },
        frameRate: { exact: 30 },
      });
      report.exact = 'applied';
    } catch (e) {
      report.exact = e.name + ' ' + (e.constraint || '');
    }
    await log({ state: 'exact', result: report.exact, settings: settings(track) });
    await sleep(1400);
  }
  await wait(() => last?.id === 0, 30000, 'Не видно метку ID 0');
  startSection(report.exact === 'applied' ? 'exact' : 'studio');
  for (let i = 0; i < 5; i++) {
    play(i);
    const from = performance.now();
    await wait(() => segment.rows.at(-1)?.start >= from + 7050, 11000, 'Остановился трекер');
  }
  report.last = settings(track);
  report.analysisSize = [last.w, last.h];
  report.background = last.background;
}
try {
  await run();
} catch (e) {
  report.error = e.name + ' ' + e.message.slice(0, 180);
} finally {
  done = true;
  if (query.has('exposureOrder')) {
    try {
      await exposure('restore');
    } catch (e) {
      report.error ??= e.message;
    }
  }
  screenLock?.release().catch(() => {});
  segment = null;
  stop();
  if ($('play')?.title === 'Пауза') $('play').click();
  report.ended = track?.readyState === 'ended';
  document.title = report.error ? 'Lumo · проверка прервана' : 'Lumo · замер завершён';
  for (const child of document.body.children) {
    child.inert = true;
    child.hidden = true;
  }
  const panel = document.createElement('main');
  panel.style.cssText =
    'max-width:510px;margin:20vh auto;padding:32px;text-align:center;line-height:1.55';
  const heading = document.createElement('h1'),
    message = document.createElement('p'),
    link = document.createElement('a');
  heading.textContent = report.error ? 'Замер прерван' : 'Замер завершён';
  message.style.margin = '18px 0';
  message.textContent =
    (report.error ? report.error + ' · ' : '') + 'Камера выключена. Эту вкладку можно закрыть.';
  link.href =
    'http://127.0.0.1:8079/studio/?sample=ray' +
    (query.has('layers') || drift ? '&background=native' : '') +
    (query.has('flowOrder') || drift ? '&flow=1' : '');
  link.textContent = 'Открыть ската в студии →';
  panel.append(heading, message, link);
  document.body.append(panel);

  try {
    const result = await post({ ...report, final: true });
    if (result.error) {
      heading.textContent = document.title = 'Замер прерван';
      message.textContent = result.error + ' · Камера выключена.';
    } else if (Number.isFinite(result.step) && !query.has('flowOrder')) {
      message.textContent =
        'Медианная задержка при скачке около ' +
        Math.round(result.step / 5) * 5 +
        ' мс. Камера выключена.';
    }
  } catch {
    heading.textContent = document.title = 'Камера выключена';
    message.textContent = 'Тестовый сервер не подтвердил сохранение измерений. Вкладку можно закрыть.';
  }
}
