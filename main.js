import { createContinuity, opacity, predictionMs, fadeMs } from './continuity.js';
import { createSession, jitter, profile } from './metrics.js';
import { project } from './tracker.js';
import { partialLimitMs } from './partial.js';
import { makeOverlay } from './overlay.js';
const $ = (id) => document.getElementById(id);
const video = $('video'),
  background = $('background'),
  ctx = background.getContext('2d', { alpha: false });
const worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
const viewer = document.querySelector('.viewer');
let ready = false,
  busy = false,
  live = false,
  epoch = 0,
  frameId = 0,
  skipped = 0,
  lastDisplay = 0;
let samples = [],
  mode = 'adaptive',
  stream,
  callback,
  animation,
  draw;
const continuity = createContinuity();
let session = createSession(),
  viewSignature = '',
  fading = null,
  camProfile = null,
  test = null,
  completed = null;
let simulation = null;
const partialToggle = $('partial');
partialToggle.checked = new URLSearchParams(location.search).get('partial') === '1';
function updatePartialControls() {
  $('partialRow').hidden = $('partialCount').hidden = !partialToggle.checked;
  $('partialCount').textContent = 'Кадров по границам за прогон · 0';
  $('partialTime').textContent = '—';
}
partialToggle.onchange = reset;
updatePartialControls();
const stateNames = {
  tracking: 'Метка найдена',
  partial: 'По видимой части',
  predicted: 'Прогноз позы',
  fading: 'Потеря метки',
  lost: 'Поиск метки',
  searching: 'Поиск метки',
};
const seconds = (ms) => (ms / 1000).toFixed(2);
const msText = (n) => (Number.isFinite(n) ? n.toFixed(2) : '—');
let useVideoFrame =
  typeof VideoFrame === 'function' && new URLSearchParams(location.search).get('capture') !== 'bitmap';
function notice(message = '') {
  $('notice').textContent = message;
  $('notice').hidden = !message;
}
try {
  draw = makeOverlay($('overlay'));
} catch {
  $('robot').checked = false;
  $('robot').disabled = true;
  notice('WebGL 2 недоступен. Активен режим разметки углов.');
}

function clearPose() {
  updatePartialControls();
  continuity.reset();
  session = createSession();
  fading = null;
  $('overlay').style.opacity = 0;
  $('status').classList.remove('found');
  $('status').textContent = 'Поиск метки';
  $('hold').textContent = $('best').textContent = $('raw').textContent = '0.00';
  $('losses').textContent = '0';
  if (test) {
    test = null;
    $('recordLabel').textContent = 'Замер прерван при смене режима.';
  }
  $('measure').textContent = 'Замерить 10 секунд';
  $('measure').disabled = !live;
}
function reset() {
  clearPose();
  viewSignature = '';
  simulation = null;
  samples = [];
  frameId = skipped = lastDisplay = 0;
  epoch++;
  $('export').disabled = true;
  $('stats').textContent = 'Ожидание первого кадра';
  for (const key of ['p50', 'p95', 'latency', 'ratio']) $(key).textContent = '—';
}

function summary(now) {
  const count = samples.length;
  const percentile = (key, p) =>
    samples
      .map((s) => s[key])
      .sort((a, b) => a - b)
      [Math.ceil(p * count) - 1].toFixed(1);
  $('p50').textContent = percentile('ms', 0.5);
  $('p95').textContent = percentile('ms', 0.95);
  $('latency').textContent = percentile('roundtrip', 0.95);
  $('ratio').textContent = Math.round((100 * samples.filter((s) => s.detected).length) / count);
  $('stats').textContent = 'В окне ' + count + ' кадров · Пропущено всего ' + skipped;
  const durations = session.read();
  $('hold').textContent = seconds(durations.holdMs);
  $('best').textContent = seconds(durations.longestHoldMs);
  $('raw').textContent = seconds(durations.longestRawMs);
  $('losses').textContent = durations.losses;
  if (partialToggle.checked)
    $('partialCount').textContent = 'Кадров по границам за прогон · ' + (durations.partialFrames ?? 0);
  const summary = profile(samples);
  for (const [id, key] of [
    ['prepare', 'prepareMs'],
    ['decode', 'detectMs'],
    ['solve', 'poseMs'],
    ['partialTime', 'partialMs'],
    ['read', 'readbackMs'],
    ['gray', 'grayMs'],
    ['frameDraw', 'drawMs'],
  ]) {
    $(id).textContent = msText(summary[key].p50) + ' / ' + msText(summary[key].p95);
  }
  $('roi').textContent = Math.round(100 * summary.roiFraction.p50) + '%';
  $('export').disabled = false;
  lastDisplay = now;
}

function present({
  image,
  result: { hit, partial, rect, q, retries },
  K,
  start,
  ms,
  frameId,
  captureMs,
  workerMs,
  path,
  timings,
}) {
  const now = performance.now(),
    { width: w, height: h } = image;
  if (background.width !== w || background.height !== h) {
    background.width = w;
    background.height = h;
  }
  const signature = [w, h, K.fx, K.fy, K.cx, K.cy, K.source].join('/');
  if (signature !== viewSignature) {
    if (viewSignature) {
      clearPose();
      samples = [];
      lastDisplay = 0;
    }
    viewSignature = signature;
    $('K').textContent =
      K.source === 'demo'
        ? 'Демо · f = 550 px'
        : (K.source === 'profile' ? 'Профиль' : 'Оценка') +
          ' · fx ' +
          Math.round(K.fx) +
          ' · fy ' +
          Math.round(K.fy);
  }
  const filterStart = performance.now();
  const visual = continuity.update(hit, start, K, partial);
  timings.filterMs = performance.now() - filterStart;
  session.record({ start, frameId, detected: !!hit, state: visual.state });
  ctx.drawImage(image, 0, 0);
  if ($('debug').checked) {
    ctx.strokeStyle = '#ff702f';
    ctx.lineWidth = 2;
    ctx.setLineDash([6, 5]);
    ctx.strokeRect(rect.x + 1, rect.y + 1, rect.w - 2, rect.h - 2);
    ctx.setLineDash([]);
  }
  if (hit) {
    ctx.strokeStyle = '#3ee8d7';
    ctx.fillStyle = '#3ee8d7';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    for (const [x, y] of hit.corners) ctx.lineTo(x, y);
    ctx.closePath();
    ctx.stroke();
    for (const [x, y] of hit.corners) ctx.fillRect(x - 3.5, y - 3.5, 7, 7);
  }
  if (partial) {
    ctx.save();
    ctx.strokeStyle = '#b9acff';
    ctx.lineWidth = 2;
    ctx.setLineDash([6, 4]);
    ctx.beginPath();
    for (const [x, y] of project(partial.pose, K, 0.08)) ctx.lineTo(x, y);
    ctx.closePath();
    ctx.stroke();
    ctx.restore();
  }
  draw?.(w, h, K, $('robot').checked && visual.pose);
  $('overlay').style.opacity = visual.alpha;
  fading = visual.pose
    ? { at: now - visual.ageMs, rapid: visual.rapid, measured: !!hit || !!partial }
    : null;
  $('info').textContent = w + ' × ' + h + (hit ? '  /  ' + Math.round(hit.side) + ' px' : '');
  $('search').textContent = (rect.w === w && rect.h === h ? 'FULL' : 'ROI') + ' 1:' + q;
  $('status').classList.toggle('found', !!hit);
  $('status').textContent = stateNames[visual.state];
  $('status').dataset.state = visual.state;
  samples.push({
    frameId,
    start,
    ms,
    roundtrip: now - start,
    timings,
    roiFraction: (rect.w * rect.h) / (w * h),
    state: visual.state,
    alpha: visual.alpha,
    displayPose: visual.pose,
    ageMs: visual.ageMs,
    positionGain: visual.positionGain,
    angleGain: visual.angleGain,
    holdMs: session.read().holdMs,
    captureMs,
    workerMs,
    path,
    detected: !!hit,
    partial: partial || undefined,
    q,
    rect,
    retries,
    side: hit?.side,
    margin: hit?.margin,
    hamming: hit?.hamming,
    corners: hit?.corners,
    pose: hit?.pose,
    K,
  });
  if (test) updateTest(samples.at(-1));
  if (samples.length > 120) samples.shift();
  if (!lastDisplay || now - lastDisplay > 300 || (partial && samples.at(-2)?.state !== 'partial'))
    summary(now);
}

function stopStream() {
  live = false;
  if (callback !== undefined) video.cancelVideoFrameCallback?.(callback);
  cancelAnimationFrame(animation);
  stream?.getTracks().forEach((t) => t.stop());
  video.srcObject = null;
  stream = null;
  $('calibration').hidden = true;
  $('simulate').hidden = false;
  viewer.classList.remove('live');
  $('scale').hidden = false;
  $('source').textContent = 'ДЕМО';
  $('action').textContent = 'Включить камеру';
  reset();
}
function fail(error) {
  stopStream();
  ready = false;
  busy = false;
  $('camera').disabled = true;
  $('status').textContent = 'Ошибка запуска';
  $('status').classList.remove('found');
  notice('Ошибка обработки. Обновите страницу в современном браузере. ' + error);
}
worker.onerror = (event) => fail(event.message);
worker.onmessage = ({ data }) => {
  busy = false;
  if (data.ready) {
    ready = true;
    $('camera').disabled = false;
    return;
  }
  if (data.error && data.path === 'video') {
    useVideoFrame = false;
    return;
  }
  if (data.error) return fail(data.error);
  try {
    if (data.epoch === epoch) present(data);
  } catch (e) {
    fail(e.message);
  } finally {
    data.image.close();
  }
};

async function submit() {
  if (!ready || document.hidden) return;
  if (busy) {
    skipped++;
    return;
  }
  busy = true;
  const start = performance.now();
  const data = {
    epoch,
    mode,
    partial: partialToggle.checked,
    start,
    time: start,
    frameId: ++frameId,
    size: +$('size').value,
  };
  try {
    data.path = 'demo';
    if (live) data.intrinsics = camProfile;
    else if (simulation) {
      data.scenario = simulation.kind;
      data.elapsed = start - simulation.start;
      if (data.elapsed > 2400) simulation = null;
    }
    if (live && useVideoFrame) {
      try {
        data.bitmap = new VideoFrame(video, { timestamp: Math.round(start * 1000) });
        data.path = 'video';
      } catch {
        useVideoFrame = false;
      }
    }
    if (live && !data.bitmap) {
      data.bitmap = await createImageBitmap(video);
      data.path = 'bitmap';
    }
    data.captureMs = performance.now() - start;
    if (data.epoch !== epoch) {
      data.bitmap?.close();
      busy = false;
      return;
    }
    worker.postMessage(data, data.bitmap ? [data.bitmap] : []);
  } catch (e) {
    data.bitmap?.close();
    busy = false;
    if (data.path === 'video') {
      useVideoFrame = false;
      return;
    }
    if (data.epoch === epoch) {
      stopStream();
      notice('Не удалось получить видеокадр. ' + e.message);
    }
  }
}

let previousDemo = -100;
function tick(now) {
  if (fading) {
    const age = now - fading.at;
    // Keep a measured frame intact while awaiting its successor. At very low
    // input rates still let a stale frame expire if a camera stops delivering.
    if (!fading.measured || age > predictionMs) {
      const alpha = opacity(age, fading.measured ? false : fading.rapid);
      $('overlay').style.opacity = alpha;
      if (alpha === 0) {
        fading = null;
        $('status').textContent = 'Поиск метки';
        $('status').classList.remove('found');
      }
    }
  }
  if (!live && now - previousDemo >= 32) {
    previousDemo = now;
    submit();
  }
  requestAnimationFrame(tick);
}
requestAnimationFrame(tick);

function scheduleVideo() {
  let lastTime = -1;
  function next() {
    if (!live) return;
    if (video.requestVideoFrameCallback) {
      callback = video.requestVideoFrameCallback(next);
      submit();
    } else {
      animation = requestAnimationFrame(next);
      if (video.readyState >= 2 && lastTime !== video.currentTime) {
        lastTime = video.currentTime;
        submit();
      }
    }
  }
  next();
}
$('camera').onclick = async () => {
  if (live) {
    stopStream();
    return;
  }
  if (!navigator.mediaDevices?.getUserMedia) return notice('Для камеры нужен HTTPS или localhost.');
  $('camera').disabled = true;
  notice();
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: {
        facingMode: { ideal: 'environment' },
        width: { ideal: 1280 },
        height: { ideal: 720 },
        frameRate: { ideal: 60 },
      },
    });
    video.srcObject = stream;
    await video.play();
    if (!stream || document.hidden || !ready) {
      stopStream();
      return;
    }
    live = true;
    reset();
    $('simulate').hidden = true;
    $('calibration').hidden = false;
    viewer.classList.add('live');
    $('action').textContent = 'Остановить камеру';
    $('source').textContent = 'КАМЕРА';
    $('scale').hidden = true;
    stream.getVideoTracks()[0].onended = stopStream;
    scheduleVideo();
  } catch (e) {
    stopStream();
    notice('Камера недоступна. Проверьте разрешение и подключение. ' + e.name);
  } finally {
    $('camera').disabled = !ready;
  }
};
document.addEventListener('visibilitychange', () => {
  if (document.hidden && live) stopStream();
});
window.addEventListener('pagehide', stopStream);

for (const el of document.querySelectorAll('input[name=mode]'))
  el.onchange = () => {
    mode = el.value;
    $('description').textContent = {
      adaptive: 'После захвата ищем метку рядом с её последним положением.',
      fast: 'Контуры ищем на всём кадре в половинном разрешении. Для кода берём исходные пиксели.',
      full: 'Ищем по всему кадру анализа без уменьшения. Подходит для мелких меток.',
    }[mode];
    reset();
  };
$('size').oninput = () => {
  $('sizeValue').textContent = $('size').value + ' px';
  reset();
};
function download(output, name) {
  const link = document.createElement('a');
  link.href = URL.createObjectURL(
    new Blob([JSON.stringify(output, null, 2)], { type: 'application/json' })
  );
  link.download = 'ar-robo-' + name + '-' + Date.now() + '.json';
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}
function report(frames) {
  return {
    version: 3,
    partialEnabled: partialToggle.checked,
    partialLimitMs,
    mode,
    source: live ? 'camera' : 'demo',
    tag: 'tag36h11/0',
    sizeMeters: 0.08,
    width: background.width,
    height: background.height,
    skipped,
    submitted: frameId,
    session: session.read(),
    window: profile(frames),
    predictionMs,
    fadeMs,
    units:
      'ms, px, t in m. Session spans all processed frames since reset. Window uses exported frames. Startup ends at first detection. Raw runs require actual hits. Hold includes edge matches and prediction, excludes fading. partial.rms is normal edge residual in px. partialMs times attempted matches only. roundtrip ends before filtering and render. ms includes readback, grayscale, detection, pose and any edge matching. prepareMs includes draw, readback and gray. roiFraction is final search area.',
    frames,
  };
}
$('export').onclick = () => download(report(samples), (live ? 'camera' : 'demo') + '-' + mode);
$('measure').onclick = () => {
  if (!live) return;
  if (test) {
    test = null;
    $('recordLabel').textContent = 'Замер остановлен.';
    $('measure').textContent = 'Замерить 10 секунд';
    return;
  }
  test = [];
  $('recordLabel').textContent = 'Ожидаю метку. Зафиксируйте камеру и отпечаток.';
  $('measure').textContent = 'Остановить замер';
};
function updateTest(f) {
  if (!test.length && !f.detected) return;
  test.push(f);
  const elapsed = f.start - test[0].start;
  $('recordLabel').textContent =
    'Не двигайте метку · ' + Math.max(0, 10 - elapsed / 1000).toFixed(1) + ' с';
  if (elapsed < 10000) return;
  const stats = jitter(test);
  const testSession = createSession();
  test.forEach(testSession.record);
  completed = { ...report(test), session: testSession.read(), jitter: stats };
  $('recordLabel').textContent = stats.filtered
    ? stats.hits +
      '/' +
      stats.frames +
      ' кадров · Разброс RMS до и после фильтра ' +
      stats.raw.positionMm.toFixed(3) +
      ' → ' +
      stats.filtered.positionMm.toFixed(3) +
      ' мм, ' +
      stats.raw.angleDeg.toFixed(3) +
      '° → ' +
      stats.filtered.angleDeg.toFixed(3) +
      '°.'
    : 'Недостаточно данных. Попробуйте ещё раз.';
  if (stats.filtered?.stepRmsMm != null) {
    $('recordLabel').textContent +=
      ' Между соседними кадрами ' +
      stats.raw.stepRmsMm.toFixed(3) +
      ' → ' +
      stats.filtered.stepRmsMm.toFixed(3) +
      ' мм, ' +
      stats.raw.stepRmsDeg.toFixed(3) +
      '° → ' +
      stats.filtered.stepRmsDeg.toFixed(3) +
      '°.';
  }
  test = null;
  $('saveTest').hidden = false;
  $('measure').textContent = 'Замерить 10 секунд';
}
$('saveTest').onclick = () => download(completed, 'static-10s');
$('profileFile').onchange = async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  e.target.value = '';
  try {
    const p = JSON.parse(await file.text());
    if (
      ![p.width, p.height].every((n) => Number.isSafeInteger(n) && n > 0) ||
      ![p.fx, p.fy, p.cx, p.cy].every(Number.isFinite) ||
      p.fx <= 0 ||
      p.fy <= 0 ||
      p.cx < 0 ||
      p.cx >= p.width ||
      p.cy < 0 ||
      p.cy >= p.height
    )
      throw Error();
    const { fx, fy, cx, cy, width, height } = p;
    const w = background.width,
      h = background.height;
    if (Math.abs(w * height - h * width) > Math.max(width, height) / 2) {
      notice('Пропорции кадра отличаются от профиля. Профиль не применён.');
      return;
    }
    camProfile = { width, height, fx, fy, cx, cy };
    $('clearProfile').hidden = false;
    notice();
    reset();
  } catch {
    notice('Для профиля нужен JSON с width, height, fx, fy, cx, cy в пикселях.');
  }
};
$('clearProfile').onclick = () => {
  camProfile = null;
  $('clearProfile').hidden = true;
  notice();
  reset();
};
for (const b of document.querySelectorAll('[data-sim]'))
  b.onclick = () => {
    if (!live) simulation = { start: performance.now(), kind: b.dataset.sim };
  };
