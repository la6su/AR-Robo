import { pixels, locate, sampleGrid, darkCenter } from './preview-meter.js';

const $ = (id) => document.getElementById(id);
const video = document.querySelector('video'),
  dot = $('dot'),
  crop = $('crop');
const token = location.hash.slice(1);
if (!token || location.host !== '127.0.0.1:8086') throw Error('Missing local test session');
const report = {
  agent: navigator.userAgent,
  segments: [],
  viewport: [innerWidth, innerHeight],
  period: 1240,
};
const post = async (data) => {
  const res = await fetch('/observe/' + token, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  });
  if (!res.ok) throw Error('Сервер измерений недоступен');
  if (data.final) return res.json();
};
const log = (info) => post(info).catch(() => {});
const round = (x) => (Number.isFinite(x) ? +x.toFixed(3) : null);
const fields = [
  'width',
  'height',
  'frameRate',
  'resizeMode',
  'latency',
  'exposureMode',
  'exposureTime',
  'brightness',
  'focusMode',
];
const pick = (o) => Object.fromEntries(fields.filter((k) => o?.[k] !== undefined).map((k) => [k, o[k]]));
let track,
  callback,
  timer,
  stopped = false,
  failure,
  bytes,
  requestGrid,
  active,
  phase,
  step,
  counter = 0,
  format,
  reading = false,
  dropped = 0;
function close() {
  stopped = true;
  clearInterval(timer);
  if (callback != null) video.cancelVideoFrameCallback(callback);
  track?.stop();
  video.srcObject = null;
}
function abort(msg) {
  failure = msg;
  close();
}
$('stop').onclick = () => abort('Остановлено');
document.addEventListener('visibilitychange', () => {
  if (document.hidden && !stopped) abort('Вкладка скрыта');
});
window.addEventListener('pagehide', close);
function check() {
  if (failure) throw Error(failure);
}
async function pause(ms) {
  await new Promise((r) => setTimeout(r, ms));
  check();
}
async function wait(test, time = 5000) {
  const limit = performance.now() + time;
  while (!test()) {
    if (performance.now() > limit) throw Error('Нет новых кадров ZET');
    await pause(40);
  }
}
function message(text) {
  $('status').textContent = text;
}
function pos(x) {
  dot.style.transform = 'translate3d(' + x + 'px,0,0)';
}
async function sample(now, meta) {
  if (stopped) return;
  callback = video.requestVideoFrameCallback(sample);
  counter++;
  if (!active && !requestGrid) return;
  if (reading) {
    dropped++;
    return;
  }
  const seg = active,
    mode = phase,
    n = step,
    grid = requestGrid;
  const start = performance.now();
  let frame;
  reading = true;
  try {
    frame = new VideoFrame(video, { timestamp: Math.round(now * 1000) });
    format = frame.format;
    if (!bytes || bytes.length < frame.allocationSize()) bytes = new Uint8Array(frame.allocationSize());
    const [plane] = await frame.copyTo(bytes);
    const view = pixels(frame, bytes, plane);
    if (grid && grid === requestGrid) {
      grid(sampleGrid(view));
      requestGrid = null;
    }
    if (seg && seg === active) {
      const obs = seg.regions.map((r) => darkCenter(view, r));
      const media = round(meta.presentationTime || now);
      if (media <= seg.rows.at(-1)?.media) {
        dropped++;
        return;
      }
      seg.rows.push({
        media,
        phase: mode,
        step: n,
        obs,
        now: round(now),
        presented: meta.presentedFrames,
        expected: round(meta.expectedDisplayTime),
        captureTime: round(meta.captureTime),
        videoTime: round(meta.mediaTime * 1000),
        probeMs: round(performance.now() - start),
      });
    }
  } catch (e) {
    abort('Проба видеопотока · ' + e.message);
  } finally {
    frame?.close();
    reading = false;
  }
}
async function grab() {
  let frame;
  requestGrid = (g) => {
    frame = g;
  };
  await wait(() => !!frame, 2500);
  return frame;
}
function box(el, x, y, w, h) {
  Object.assign(el.style, { left: x + 'px', top: y + 'px', width: w + 'px', height: h + 'px' });
}
function illumination(grid, rect) {
  const values = [];
  for (let i = 0; i < grid.grid.length; i++) {
    const x = (i % grid.w) * grid.step,
      y = Math.floor(i / grid.w) * grid.step;
    if (Math.abs(x - rect.x) < rect.rx && Math.abs(y - rect.y) < rect.ry) values.push(grid.grid[i]);
  }
  values.sort((a, b) => a - b);
  return Math.round(values[Math.floor(values.length * 0.75)] * 0.64);
}
async function calibrate() {
  const unit = Math.min(innerWidth, 1080, innerHeight * 1.6),
    radius = unit * 0.038,
    amp = unit * 0.048;
  const left = innerWidth / 2 - unit * 0.18,
    right = innerWidth / 2 + unit * 0.18;
  for (let trial = 0; trial < 8; trial++) {
    const cy = innerHeight * [0.76, 0.6, 0.46, 0.7][trial % 4];
    crop.style.opacity = '.001';
    dot.hidden = true;
    pos(0);
    message('Калибровка · Не двигайте камеру');
    await pause(430);
    const blank = await grab();
    const points = [];
    for (const x of [left, right]) {
      box(dot, x - radius, cy - radius, radius * 2, radius * 2);
      dot.hidden = false;
      await pause(440);
      points.push(locate(blank, await grab()));
    }
    const [a, b] = points;
    await log({ align: trial, a, b });
    if (!a || !b || b.x - a.x < 5 * a.radius || Math.abs(b.y - a.y) > 3 * a.radius) continue;
    const k = (b.x - a.x) / (right - left);
    const span = (amp + radius) * k;
    if (
      a.x < span * 1.2 ||
      b.x + span * 1.2 > video.videoWidth ||
      Math.min(a.y, b.y) < 1.9 * k * radius ||
      Math.max(a.y, b.y) + k * radius * 1.9 > video.videoHeight
    )
      continue;
    const regions = points.map((p) => ({ x: p.x, y: p.y, rx: span * 1.23, ry: k * radius * 1.8 }));
    // CSS alone shows the original stream. This transform is fixed for the
    // entire series. The crop excludes the echo to avoid a feedback loop.
    const halfW = (amp + radius) * 1.7,
      halfH = radius * 2.7;
    box(crop, right - halfW, cy - halfH, 2 * halfW, 2 * halfH);
    box(video, halfW - a.x / k, halfH - a.y / k, video.videoWidth / k, video.videoHeight / k);
    box(dot, left - radius, cy - radius, 2 * radius, 2 * radius);
    crop.style.opacity = '1';
    await pause(720);
    const warm = await grab();
    for (const r of regions) r.limit = illumination(warm, r);
    await log({ scene: [left, right, cy], limits: regions.map((r) => r.limit), k, format });
    if (regions.some((r) => !(r.limit > 38))) continue;
    return { regions, amp, side: k * radius * 2, layout: { left, right, cy, k } };
  }
  throw Error('Камера не видит обе точки. Покажите всё окно.');
}
async function record(name, index) {
  $('title').textContent =
    'ZET · ' + video.videoWidth + ' × ' + video.videoHeight + ' · ' + index + ' / 3';
  const geometry = await calibrate();
  const seg = {
    name,
    ...geometry,
    settings: pick(track.getSettings()),
    size: [video.videoWidth, video.videoHeight],
    format,
    rows: [],
  };
  const skipped = dropped;
  phase = 'step';
  step = 0;
  active = seg;
  message('Резкое движение · Оставьте вкладку открытой');
  pos(-seg.amp);
  await pause(720);
  const initial = seg.rows.slice(-6);
  if (initial.length < 4 || initial.some((r) => r.obs.some((p) => !Number.isFinite(p.x))))
    throw Error('Слабый оптический сигнал');
  report.segments.push(seg);
  for (let i = 1; i <= 24; i++) {
    step = i;
    pos(i % 2 ? seg.amp : -seg.amp);
    await pause(518 + ((i * 83) % 109));
  }
  phase = 'settle';
  pos(0);
  message('Плавное движение · Не двигайте камеру');
  await pause(500);
  phase = 'sine';
  const start = performance.now();
  await new Promise((resolve, reject) => {
    function move(now) {
      if (failure) return reject(Error(failure));
      const t = now - start;
      if (t >= report.period * 12) return resolve();
      pos(seg.amp * Math.sin((2 * Math.PI * t) / report.period));
      requestAnimationFrame(move);
    }
    requestAnimationFrame(move);
  });
  active = null;
  pos(0);
  seg.skipped = dropped - skipped;
  dot.hidden = true;
  crop.style.opacity = '.001';
  await log({ end: name, settings: seg.settings, samples: seg.rows.length, skipped: seg.skipped });
}
async function run() {
  box(crop, innerWidth / 2, innerHeight / 2, 4, 4);
  box(video, 0, 0, 4, 4);
  await log({ ready: true, viewport: report.viewport });
  const media = navigator.mediaDevices;
  const device = (await media.enumerateDevices()).find(
    (d) => d.kind === 'videoinput' && /ZET/i.test(d.label)
  );
  const open = async (id) =>
    (
      await media.getUserMedia({
        video: {
          width: { ideal: 1280 },
          height: { ideal: 720 },
          frameRate: { ideal: 30 },
          ...(id ? { deviceId: { exact: id } } : {}),
        },
        audio: false,
      })
    ).getVideoTracks()[0];
  track = await open(device?.deviceId);
  if (!/ZET/i.test(track.label)) {
    const zet = (await media.enumerateDevices()).find(
      (d) => d.kind === 'videoinput' && /ZET/i.test(d.label)
    );
    track.stop();
    if (!zet) throw Error('ZET не найдена');
    track = await open(zet.deviceId);
  }
  check();
  if (!/ZET/i.test(track.label)) throw Error('Выбрана другая камера');
  report.device = 'ZET USB WEBCAM';
  report.caps = pick(track.getCapabilities?.());
  report.support = pick(media.getSupportedConstraints());
  await log({
    device: report.device,
    settings: pick(track.getSettings()),
    caps: report.caps,
    support: report.support,
  });
  track.onended = () => abort('Камера отключена');
  video.srcObject = new MediaStream([track]);
  await video.play();
  callback = video.requestVideoFrameCallback(sample);
  timer = setInterval(() => {
    const rows = active?.rows;
    log({
      series: active?.name || 'warmup',
      phase,
      frame: counter,
      n: rows?.length,
      hz:
        rows?.length > 1
          ? round(((rows.length - 1) * 1000) / (rows.at(-1).media - rows[0].media))
          : null,
      signal: rows?.at(-1)?.obs,
      skipped: dropped,
    });
  }, 5000);
  await wait(() => counter >= 20, 10000);
  for (const [i, [name, w, h]] of [
    ['720-A', 1280, 720],
    ['480', 640, 480],
    ['720-B', 1280, 720],
  ].entries()) {
    message('Настройка видеопотока');
    if (i || video.videoWidth !== w || video.videoHeight !== h) {
      try {
        await track.applyConstraints({
          width: { exact: w },
          height: { exact: h },
          frameRate: { ideal: 30 },
        });
      } catch (e) {
        await log({ name, retry: e.name });
        const id = track.getSettings().deviceId;
        track.stop();
        track = (
          await media.getUserMedia({
            audio: false,
            video: {
              deviceId: { exact: id },
              width: { exact: w },
              height: { exact: h },
              frameRate: { ideal: 30 },
            },
          })
        ).getVideoTracks()[0];
        if (!/ZET/i.test(track.label)) throw Error('Сменилась камера');
        video.srcObject = new MediaStream([track]);
        await video.play();
      }
      await pause(1050);
    }
    await log({
      name,
      settings: pick(track.getSettings()),
      actual: [video.videoWidth, video.videoHeight],
    });
    await record(name, i + 1);
  }
}
try {
  await run();
} catch (e) {
  report.error = e.message.slice(0, 200);
} finally {
  close();
  report.ended = track?.readyState === 'ended';
  document.querySelector('main').hidden = true;
  $('end').hidden = false;
  try {
    const reply = await post({ ...report, final: true });
    $('result').textContent = reply.error || 'Измерения сохранены. Эту вкладку можно закрыть.';
  } catch {
    $('result').textContent = 'Сервер не подтвердил получение данных.';
  }
}
