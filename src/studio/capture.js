// One frame in the detector and at most one waiting. Keep the track read
// armed during detection, replacing stale frames instead of accumulating lag.
export function createCapture(stream, video, send, fail, prefer = 'track', eager = () => true) {
  const track = stream.getVideoTracks()[0];
  let reader,
    pending,
    reading = false,
    callback,
    raf,
    watchdog,
    stopped = false,
    busy = false,
    previous;
  let path = prefer;
  const error = () => {
    if (!stopped) fail('Нет кадров с камеры. Проверьте подключение и попробуйте ещё раз.');
  };
  function cancelReader() {
    clearTimeout(watchdog);
    reader?.cancel().catch(() => {});
    reader = null;
  }
  function stop() {
    stopped = true;
    pending?.image.close();
    pending = null;
    cancelReader();
    cancelAnimationFrame(raf);
    if (callback != null) video.cancelVideoFrameCallback?.(callback);
  }
  async function pull() {
    if (reading || stopped || !reader) return;
    const current = reader;
    reading = true;
    try {
      const { value, done } = await current.read();
      reading = false;
      if (current !== reader || stopped) return value?.close();
      if (done) return error();
      clearTimeout(watchdog);
      const start = performance.now();
      offer(value, start, value.timestamp / 1000);
      if (eager()) pull();
    } catch {
      reading = false;
      if (!stopped && current === reader) fallback('track');
    }
  }
  function offer(image, start, timeMs, presented, expected) {
    if (busy) {
      pending?.image.close();
      pending = { image, start, timeMs, presented, expected };
    } else {
      busy = true;
      send(image, start, timeMs, path, presented, expected);
    }
  }
  function schedule() {
    if (video.requestVideoFrameCallback) callback = video.requestVideoFrameCallback(tick);
    else raf = requestAnimationFrame(tick);
  }
  async function tick(now, metadata) {
    if (stopped) return;
    schedule();
    // Safari can leave mediaTime at zero on a live camera while presentedFrames
    // advances. Use the frame counter for identity and a separate clock for cadence.
    const sequence = metadata ? (metadata.presentedFrames ?? now) : video.currentTime;
    if (video.readyState < 2 || sequence === previous || (busy && path !== 'video')) return;
    previous = sequence;
    const timeMs =
      metadata?.mediaTime > 0
        ? metadata.mediaTime * 1000
        : metadata?.presentationTime > 0
          ? metadata.presentationTime
          : video.currentTime * 1000 || now;
    const start = performance.now();
    try {
      if (path === 'video') {
        const image = new VideoFrame(video, { timestamp: Math.round(timeMs * 1000) });
        offer(image, start, timeMs, metadata?.presentedFrames, metadata?.expectedDisplayTime);
        return;
      }
      busy = true;
      const image = await createImageBitmap(video);
      if (stopped) return image.close();
      send(image, start, timeMs, path, metadata?.presentedFrames, metadata?.expectedDisplayTime);
    } catch {
      fallback(path);
    }
  }
  function fallback(from) {
    if (stopped || path !== from) return;
    pending?.image.close();
    pending = null;
    if (from === 'bitmap') return error();
    busy = false;
    path = from === 'track' && typeof VideoFrame === 'function' ? 'video' : 'bitmap';
    if (from !== 'track') return;
    cancelReader();
    video.srcObject = stream;
    video.play().then(() => {
      if (!stopped) schedule();
    }, error);
  }
  function start() {
    if (prefer === 'track' && typeof MediaStreamTrackProcessor === 'function') {
      try {
        reader = new MediaStreamTrackProcessor({ track, maxBufferSize: 1 }).readable.getReader();
        watchdog = setTimeout(() => fallback('track'), 1800);
        return pull();
      } catch {
        // Some engines expose the processor only in workers or reject this track type.
      }
    }
    path = 'track';
    fallback('track');
    if (prefer === 'bitmap') path = 'bitmap';
  }
  function ready() {
    if (stopped) return;
    if (pending) {
      const { image, start, timeMs, presented, expected } = pending;
      pending = null;
      send(image, start, timeMs, path, presented, expected);
    } else busy = false;
    if (reader && (!busy || eager())) pull();
  }
  return { start, ready, stop, fallback };
}

// A 30 Hz setting does not guarantee 30 frames per second in dim light.
// Suggest an experiment only when there is processing headroom.
export function createLightHint() {
  let since,
    shown = false;
  return (now, nominal, hz, costMs) => {
    if (shown) return false;
    if (!(nominal >= 28 && hz < 22 && costMs < 30)) {
      since = undefined;
      return false;
    }
    since ??= now;
    if (now - since < 3000) return false;
    shown = true;
    return true;
  };
}

export function cameraError(e, english = false) {
  if (english) {
    switch (e?.name) {
      case 'NotAllowedError':
      case 'SecurityError':
        return 'Camera access is off. Allow it in your browser’s site settings, or try the demo below.';
      case 'NotFoundError':
      case 'OverconstrainedError':
        return 'No camera found. Connect a camera or try the demo below.';
      default:
        return 'Camera unavailable. Close other camera apps or try the demo below.';
    }
  }
  switch (e?.name) {
    case 'NotAllowedError':
    case 'SecurityError':
      return (
        'Доступ к камере закрыт. Разрешите камеру для ' +
        location.host +
        ' в настройках сайта. На Mac также проверьте «Конфиденциальность и безопасность → Камера» для браузера.'
      );
    case 'NotFoundError':
    case 'OverconstrainedError':
      return 'Камера не найдена. Проверьте подключение и включите камеру снова.';
    case 'NotReadableError':
    case 'AbortError':
      return 'Не удалось получить видео. Закройте другие приложения, использующие камеру, и повторите попытку.';
    default:
      return 'Камера недоступна. Проверьте разрешения браузера или попробуйте демо.';
  }
}
