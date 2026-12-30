import { createSession } from '../../lab/metrics.js';
import { createCapture, cameraError, createLightHint } from './capture.js';
import { createVideoSync, createSmoothSync, createDisplayPose } from './video-sync.js';
import { createContinuity, createCadence } from '../../lab/continuity.js';
import { createVisibility, reliableReturn, usableResume } from './recovery.js';
import { createMotionBrake } from './motion-brake.js';
import { createTravelLimit } from './travel-limit.js';

export function createPoseFilter(retainFlowVelocity) {
  const filter = createContinuity({ retainFlowVelocity });
  const brake = createMotionBrake(),
    constrain = createTravelLimit();
  return (result, stamp, K, windowMs, media) => {
    const observed = filter.update(result.hit, stamp, K, result.partial, windowMs, media);
    const base = brake(observed, K, stamp, media, result.hit);
    const limited = constrain(base, K, media ?? stamp, result.hit, result.partial?.flow);
    return { observed, base, limited };
  };
}
export function connectAR(view, $, notify, openDialog, workerPath = '../worker.js') {
  const en = document.documentElement.lang === 'en';
  const searching = en ? 'Point at the marker' : 'Ищем метку…';
  const states = en
    ? { tracking: 'Tracking', partial: 'Partial view', predicted: 'Predicting', fading: 'Losing marker' }
    : {
        tracking: 'Метка найдена',
        partial: 'Видна часть метки',
        predicted: 'Прогноз',
        fading: 'Теряем метку',
      };

  const query = new URLSearchParams(location.search);
  const measure = query.has('measure');
  const poseProbe =
    measure && location.host === '127.0.0.1:8086' && (query.has('drift') || query.has('sweep'));
  const optical = measure && location.host === '127.0.0.1:8086' && query.has('optical') ? {} : null;
  const compareRange = optical && query.has('range');
  const compareReturn = compareRange && query.has('catchup');
  const compareClocks = compareReturn && query.has('braking');
  const compareBrake = compareReturn && query.has('brakePair');
  const compareJerk = compareBrake && query.has('jerkPair');
  const compareMotion = compareJerk && query.has('motionPair');
  const compareResume = compareMotion && query.has('resumePair') && !query.has('stressMotion');
  const compareFastReturn = compareResume && query.has('fastReturnPair');
  const controlled = compareClocks && query.has('controlled');
  const compareVelocity = compareRange && query.has('velocity') && !compareReturn;
  const direct = query.get('pixels') !== 'canvas';
  // On the video-element path an ImageBitmap hand-off can block on the
  // deferred canvas conversion. Return the same native frame as the pose.
  const background = query.get('background');
  const canSync = typeof $('video').requestVideoFrameCallback === 'function';
  if ($('videoOptions')) $('videoOptions').hidden = !canSync;
  if ($('videoMode') && canSync && background === 'native')
    $('videoMode').value =
      query.get('sync') === '0' ? 'raw' : query.get('flow') === '1' ? 'flow' : 'sync';
  const returnFrame =
    direct &&
    (background === 'frame' ||
      (background !== 'bitmap' &&
        typeof MediaStreamTrackProcessor !== 'function' &&
        typeof VideoFrame === 'function'));
  const preferred =
    measure && ['video', 'bitmap'].includes(query.get('capture')) ? query.get('capture') : 'track';
  const video = $('video'),
    feed = $('feed'),
    blit = !returnFrame && !(measure && query.has('canvas2d')) && feed.getContext('bitmaprenderer'),
    ctx = blit || feed.getContext('2d', { alpha: false });
  let worker = null,
    stream = null,
    epoch = 0,
    devices = [],
    demo = false,
    raf,
    clockRAF,
    capture,
    active = false;
  function readProfile(text) {
    const { width, height, fx, fy, cx, cy } = JSON.parse(text);
    if (
      ![width, height].every((x) => Number.isSafeInteger(x) && x > 0) ||
      ![fx, fy, cx, cy].every(Number.isFinite) ||
      fx <= 0 ||
      fy <= 0 ||
      cx < 0 ||
      cy < 0 ||
      cx >= width ||
      cy >= height
    )
      throw Error();
    return { width, height, fx, fy, cx, cy };
  }
  function setUI(on, nativeMode = false) {
    active = on;
    $('stage').classList.toggle('ar-mode', on);
    if (on) $('arError').hidden = true;
    $('mode3').setAttribute('aria-pressed', !on);
    $('modeAR')?.setAttribute('aria-pressed', on);
    if ($('showAR'))
      $('showAR').querySelector('span').textContent = on ? 'Вернуться в 3D' : 'Показать в AR';
    if ($('hint')) $('hint').hidden = on;
    if ($('bg')) $('bg').hidden = on;
    if ($('palette')) $('palette').hidden = true;
    $('bg')?.setAttribute('aria-expanded', false);
    $('flip').hidden = !on || demo || devices.length < 2;
    $('placement').hidden = $('status').hidden = feed.hidden = !on;
    video.hidden = !(on && nativeMode && !demo);
    if (!video.hidden) feed.hidden = true;
    $('trackingLabel').textContent = searching;
    $('status').title = '';
    $('cameraInfo').hidden = true;
    $('fps').textContent = '';
    $('fps').title = '';
    $('cameraChoice').replaceChildren();
    feed.width = 0;
    view.mode(on ? 4 / 3 : 0);
  }
  function stop() {
    epoch++;
    cancelAnimationFrame(raf);
    cancelAnimationFrame(clockRAF);
    capture?.stop();
    capture = null;
    worker?.terminate();
    worker = null;
    stream?.getTracks().forEach((t) => t.stop());
    stream = null;
    video.srcObject = null;
    devices = [];
    if (active) setUI(false);
  }
  async function start(synthetic, deviceId) {
    let intrinsics = null;
    const file = $('intrinsics')?.files[0];
    if (file && !synthetic && !deviceId) {
      try {
        if (file.size > 65536) throw Error();
        intrinsics = readProfile(await file.text());
        if (!$('ar').open) return;
      } catch {
        $('arError').hidden = false;
        $('arError').textContent = 'Нужен JSON с width, height, fx, fy, cx, cy в пикселях, до 64 КБ.';
        return;
      }
    }
    if ($('intrinsics')) $('intrinsics').value = '';
    stop();
    const videoMode = $('videoMode')?.value ?? 'flow';
    const nativeMode = canSync && !synthetic && videoMode !== 'paired';
    const av = nativeMode && optical && query.has('av');
    const id = epoch,
      trackPose = createPoseFilter(!compareRange || compareVelocity || compareReturn),
      previousPose = compareVelocity || controlled ? createPoseFilter(false) : null,
      visibility = createVisibility(),
      sync = createVideoSync(),
      smooth = createSmoothSync(),
      present = createDisplayPose(),
      cadence = createCadence(),
      lightHint = createLightHint(),
      completed = [],
      session = createSession();
    demo = synthetic;
    $('ar')?.close();
    setUI(true, nativeMode);
    if (av) video.hidden = true;
    let frame = 0,
      previous = -Infinity,
      lastRate = -Infinity,
      timing;
    let fading = false;
    // Both directions use the same envelope. A new measurement cannot
    // accidentally set opacity to 1 halfway through a reveal.
    function fade() {
      if (id !== epoch) return;
      const alpha = visibility.sample(performance.now());
      const canvas = $('model');
      if (canvas.style.opacity !== String(alpha)) canvas.style.opacity = String(alpha);
      if (alpha > 0) requestAnimationFrame(fade);
      else {
        fading = false;
        $('trackingLabel').textContent = searching;
      }
    }
    function fail(message) {
      if (id !== epoch) return;
      stop();
      openDialog('ar');
      $('arError').hidden = false;
      $('arError').textContent = message;
    }
    function animateDemo(start) {
      if (id !== epoch) return;
      if (start - previous < 32) {
        raf = requestAnimationFrame(animateDemo);
        return;
      }
      previous = start;
      send(null, performance.now(), start, 'demo');
    }
    function send(bitmap, start, mediaTime, path, presented, expected) {
      if (id !== epoch) return bitmap?.close?.();
      const native = nativeMode && !demo && optical?.layer !== 'paired';
      const flow =
        native && (optical?.layer ? ['flow', 'steady'].includes(optical.layer) : videoMode === 'flow');
      try {
        worker.postMessage(
          {
            epoch: id,
            bitmap,
            mode: 'adaptive',
            scenario: demo ? 'arc' : undefined,
            size: 125,
            time: start,
            partial: true,
            direct: !demo && (optical?.direct ?? direct),
            returnFrame,
            native,
            flow,
            optical: optical?.regions,
            intrinsics,
            frameId: ++frame,
            start,
            captureMs: performance.now() - start,
            path,
          },
          bitmap ? [av ? bitmap.bytes.buffer : bitmap] : []
        );
        timing = cadence(Number.isFinite(mediaTime) ? mediaTime : start);
        timing.mediaTime = mediaTime;
        timing.presented = presented;
        if (av) timing.av = bitmap.av;
        timing.native = native;
        timing.flow = flow;
        timing.steady = flow && optical?.layer !== 'flow';
        timing.display = timing.steady && (!optical || query.has('display'));
        timing.compensate = native && optical?.layer !== 'raw' && ['sync', 'flow'].includes(videoMode);
        timing.expected =
          Number.isFinite(expected) && Math.abs(expected - start) < 250 ? expected : start;
      } catch {
        bitmap?.close?.();
        if (demo)
          fail(en ? 'Unable to start the preview. Please reload.' : 'Не удалось запустить демо.');
        else capture.fallback(path);
      }
    }
    try {
      if (av) {
        // Only the loopback optical runner provides this source.
        const detail = { send, fail };
        window.dispatchEvent(new CustomEvent('lumo:av', { detail }));
        capture = detail.source;
        if (!capture) return fail('Не подключён стенд AVFoundation');
        window.dispatchEvent(new CustomEvent('lumo:camera', { detail: { track: capture, optical } }));
      } else if (!demo) {
        if (!window.isSecureContext)
          return fail(
            en
              ? 'Open the HTTPS version to use the camera.'
              : 'Для камеры откройте студию по HTTPS или на 127.0.0.1.'
          );
        if (!navigator.mediaDevices?.getUserMedia)
          return fail(
            en
              ? 'Open this page in Safari or Chrome to use the camera.'
              : 'Браузер не предоставляет доступ к камере. Откройте студию в отдельной вкладке или выберите демо.'
          );
        $('trackingLabel').textContent = en ? 'Waiting for camera access…' : 'Ждём доступа к камере…';
        const acquired = await navigator.mediaDevices.getUserMedia({
          video: {
            ...(deviceId ? { deviceId: { exact: deviceId } } : { facingMode: { ideal: 'environment' } }),
            width: { ideal: 1280 },
            height: { ideal: 720 },
            frameRate: { ideal: 30 },
          },
          audio: false,
        });
        if (id !== epoch) {
          acquired.getTracks().forEach((t) => t.stop());
          return;
        }
        stream = acquired;
        const track = stream.getVideoTracks()[0];
        track.onended = () => fail(en ? 'Camera disconnected.' : 'Камера отключена.');
        capture = createCapture(
          stream,
          video,
          send,
          fail,
          nativeMode ? 'video' : preferred,
          () => optical?.direct ?? direct
        );
        if (measure && location.host === '127.0.0.1:8086')
          window.dispatchEvent(
            new CustomEvent('lumo:camera', {
              detail: { track, optical, probeDraw: poseProbe ? view.probeDraw : undefined },
            })
          );
        $('trackingLabel').textContent = searching;
        const choice = $('cameraChoice');
        const current = track.getSettings().deviceId;
        choice.add(new Option(track.label || (en ? 'Camera' : 'Камера'), current || ''));
        choice.disabled = true;
        $('cameraInfo').hidden = false;
        // A denied camera list must not block an already granted live stream.
        navigator.mediaDevices
          .enumerateDevices?.()
          .then((available) => {
            if (id !== epoch) return;
            devices = available.filter((x) => x.kind === 'videoinput' && x.deviceId);
            if (devices.length < 2) return;
            choice.replaceChildren(
              ...devices.map(
                (d, i) => new Option(d.label || (en ? 'Camera ' : 'Камера ') + (i + 1), d.deviceId)
              )
            );
            const selected = devices.find(
              (d) => d.deviceId === current || (!current && d.label === track.label)
            );
            if (selected) choice.value = selected.deviceId;
            else choice.selectedIndex = -1;
            choice.disabled = false;
            $('flip').hidden = false;
          })
          .catch(() => {});
      }
      if (nativeMode) {
        const tick = (now) => {
          if (id !== epoch) return;
          sync.tick(now);
          smooth.tick(now);
          clockRAF = requestAnimationFrame(tick);
        };
        clockRAF = requestAnimationFrame(tick);
      }
      const workerURL = new URL(workerPath, location.href);
      if (measure && query.has('compareResolution'))
        workerURL.searchParams.set('compareResolution', '1');
      if (optical) workerURL.searchParams.set('optical', '1');
      worker = new Worker(workerURL, { type: 'module' });
      let ready = false;
      worker.onerror = (error) => {
        console.error('AR worker', error.message || 'Module load failed');
        if (en)
          return fail(
            ready
              ? 'Tracking stopped. Try again.'
              : 'Cannot load the tracker. Check your connection and reload.'
          );
        fail(
          ready
            ? 'Трекер остановился при обработке кадра. Попробуйте ещё раз.'
            : location.host === '127.0.0.1:8086'
              ? 'Не загрузился модуль трекера. Если тест завершён, откройте студию на 127.0.0.1:8079/studio/.'
              : 'Не загрузился модуль трекера. Проверьте соединение с сервером студии и обновите страницу.'
        );
      };
      worker.onmessage = function handleFrame({ data }) {
        if (id !== epoch) {
          data.image?.close();
          return;
        }
        if (data.error && ['video', 'track'].includes(data.path)) return capture.fallback(data.path);
        if (data.error) {
          console.error('AR tracker', data.error);
          if (en)
            return fail(
              ready
                ? 'Unable to process the video. Try a different camera.'
                : 'The tracker could not start. Check your connection and browser support for WebAssembly SIMD and OffscreenCanvas.'
            );
          if (ready)
            return fail(
              /OffscreenCanvas/i.test(data.error)
                ? 'Не удалось создать OffscreenCanvas для обработки кадров.'
                : 'Трекер не смог обработать кадр. Попробуйте ещё раз или выберите другую камеру.'
            );
          return fail(
            /CompileError|WebAssembly.*validat/i.test(data.error)
              ? 'Не удалось скомпилировать трекер. Проверьте поддержку WebAssembly SIMD.'
              : 'Не удалось загрузить трекер detector.wasm. Проверьте доступность файлов студии.'
          );
        }
        if (data.ready) {
          ready = true;
          if (demo) raf = requestAnimationFrame(animateDemo);
          else capture.start();
          return;
        }
        if (data.provisional) {
          if (data.frameId !== frame || !timing?.flow || !fading || !view.allowProvisional) return;
          const age = performance.now() - data.start;
          if (age > (timing.period || 33)) return;
          timing.earlyMs = age;
          timing.motion = data.provisional;
          view.locate(
            {
              pose: data.provisional.pose,
              alpha: visibility.sample(performance.now()),
              state: 'provisional',
            },
            data.K,
            data.width,
            data.height,
            timing.period
          );
          return;
        }
        const { image, K, result, start } = data;
        // Optional loopback-only experiment. Keep the camera and detector
        // running; log every withheld detection and callback delay.
        if ((controlled || compareBrake) && optical.gate && !data.control) {
          data.control = optical.gate(result.hit?.id, timing.mediaTime);
          if (data.control.withheld) {
            result.hit = null;
            result.partial = null;
          }
          if (data.control.delayMs) return setTimeout(() => handleFrame({ data }), data.control.delayMs);
        }
        const w = data.width ?? image.width,
          h = data.height ?? image.height;
        const arrived = performance.now();
        const { windowMs, period, native, expected } = timing;
        if (!av && video.hidden === native) video.hidden = !native;
        if (feed.hidden !== native) feed.hidden = native;
        if (!native && (feed.width !== w || feed.height !== h)) {
          feed.width = w;
          feed.height = h;
        }
        if (!native && blit) ctx.transferFromImageBitmap(image);
        else if (!native) {
          try {
            ctx.drawImage(image, 0, 0, w, h);
          } catch {
            if (data.timings.returnFrame) return capture.fallback(data.path);
            return fail(en ? 'Unable to display the camera feed.' : 'Не удалось показать кадр камеры.');
          } finally {
            image.close();
          }
        }
        data.timings.blitMs = performance.now() - arrived;
        const stamp = native ? expected : start;
        const current = trackPose(result, stamp, K, windowMs, timing.mediaTime);
        const noHold = previousPose?.(result, stamp, K, windowMs, timing.mediaTime);
        const { observed, base, limited } = data.control?.disableHold ? noHold : current;
        const reference = compareReturn ? limited : (noHold?.limited ?? base);
        const baseline = compareRange && !!optical.baseline;
        const filtered = baseline ? reference : limited;
        const synced = timing.compensate
          ? (timing.steady ? smooth : sync).apply(
              filtered,
              result.hit,
              K,
              expected,
              period,
              performance.now()
            )
          : null;
        if (intrinsics && K.source !== 'profile') {
          notify('Пропорции кадра не совпали с профилем. Используем оценку фокуса.');
          intrinsics = null;
        }
        const visible = visibility.update(filtered, performance.now());
        if (visible.alpha && !fading) {
          fading = true;
          requestAnimationFrame(fade);
        }
        session.record({
          start,
          frameId: data.frameId,
          detected: !!result.hit,
          state: filtered.state,
          windowMs: filtered.windowMs,
        });
        const stats = session.read(),
          { holdMs, longestHoldMs } = stats;
        const received = performance.now();
        const shown = timing.display ? present(synced, filtered, expected) : synced;
        const confirmed = reliableReturn(result.hit, filtered);
        const renders = view.locate(
          {
            ...filtered,
            ...visible,
            id: result.hit?.id,
            side: result.hit?.side,
            // Only the loopback braking experiment runs the previous
            // adaptive controller (A) with render time for the speed estimate.
            mediaTime: compareClocks && baseline ? undefined : timing.mediaTime,
            confirmed: confirmed && (!compareReturn || compareClocks || compareBrake || !baseline),
            resumeReliable: usableResume(result.hit),
            allowIdleStep: timing.display && timing.flow,
            // Preserve the archived A/B protocols on their original controller.
            fastReturn: !optical || compareResume,
            disableSoftBrake: compareBrake && !compareJerk && baseline,
            // Keep the historical A/B protocols on their original curves.
            disableJerkLimit: !compareMotion && (compareJerk ? baseline : compareReturn),
            disableMotionCompensation: compareMotion ? baseline : compareReturn,
            pose: shown?.pose ?? filtered.pose,
            subframe: timing.display && shown?.subframe,
            comparison: compareBrake
              ? {
                  ...limited,
                  confirmed,
                  disableSoftBrake: !compareJerk && !baseline,
                  disableJerkLimit: !compareMotion && (!compareJerk || !baseline),
                  disableMotionCompensation: compareResume
                    ? false
                    : compareMotion
                      ? !baseline
                      : compareReturn,
                  // In the fast-return pair both arms keep the short-ID
                  // and idle-step logic. Only the displayed arm accelerates.
                  disableResume: compareResume && !compareFastReturn,
                }
              : compareClocks
                ? { ...limited, confirmed, mediaTime: baseline ? timing.mediaTime : undefined }
                : compareReturn
                  ? { ...limited, confirmed: confirmed && baseline }
                  : compareRange
                    ? baseline
                      ? limited
                      : reference
                    : undefined,
          },
          K,
          w,
          h,
          period
        );
        if (measure)
          window.dispatchEvent(
            new CustomEvent('lumo:tracking', {
              detail: {
                start,
                id: result.hit?.id,
                state: filtered.state,
                alpha: visible.alpha,
                reappeared: visible.reappeared,
                brakeGain: filtered.brakeGain,
                rangePx: limited.rangePx,
                retainedMs: limited.retainedMs,
                flowQuality: result.partial?.flow
                  ? [result.partial.confidence, result.partial.support]
                  : null,
                comparison: compareRange ? { baseline, other: view.comparisonPose } : undefined,
                control: data.control,
                forecast: poseProbe && filtered.brakeGain != null ? observed.pose : undefined,
                holdMs,
                poses: poseProbe
                  ? [result.hit?.pose, filtered.pose, shown?.pose ?? filtered.pose, view.renderedPose]
                  : undefined,
                recoveryMs: view.recoveryMs,
                recoveryPositionMs: view.recoveryPositionMs,
                roundtrip: received - start,
                captureMs: data.captureMs,
                path: data.path,
                av: timing.av,
                background: av
                  ? 'nv12-webgl'
                  : native
                    ? 'native'
                    : data.timings.returnFrame
                      ? 'frame'
                      : blit
                        ? 'bitmaprenderer'
                        : '2d',
                expected: timing.expected,
                leadMs: synced?.leadMs ?? 0,
                flow: timing.flow,
                steady: timing.steady,
                display: timing.display,
                shape:
                  timing.display &&
                  shown?.pose &&
                  [filtered.pose, shown.pose].map((p) => [p.t[2], ...p.R]),
                earlyMs: timing.earlyMs,
                motion: timing.motion,
                flowBridge: !!result.partial?.flow,
                partialPose: poseProbe ? result.partial?.pose : undefined,
                poseOnly: data.timings.poseOnly === true,
                period,
                mediaTime: timing.mediaTime,
                presented: timing.presented,
                windowMs: filtered.windowMs ?? windowMs,
                renders,
                workerMs: data.workerMs,
                ms: data.ms,
                timings: data.timings,
                renderMs: performance.now() - received,
                frame: data.frameId,
                q: result.q,
                baseline: result.baseline,
                retries: result.retries,
                margin: result.hit?.margin,
                corners: result.hit?.corners,
                side: result.hit?.side,
                rms: result.hit?.pose?.rms,
                hamming: result.hit?.hamming,
                placement: $('placement').textContent,
                K,
                w,
                h,
                session: stats,
              },
            })
          );
        const state = states[filtered.state] || (en ? searching : 'Наведите камеру на метку');
        const seconds = (ms) =>
          en ? (ms / 1000).toFixed(1) + ' s' : (ms / 1000).toFixed(1).replace('.', ',') + ' с';
        const label =
          (demo ? (en ? 'Demo · ' : 'Демо · ') : '') + state + (holdMs ? ' · ' + seconds(holdMs) : '');
        if ($('trackingLabel').textContent !== label) $('trackingLabel').textContent = label;
        if (!demo) {
          // A median period can still read "30" when the worker misses one in ten.
          // Count completed results over a rolling two-second window instead.
          completed.push(received);
          while (completed.length > 2 && completed[1] < received - 2000) completed.shift();
          const span = received - completed[0];
          if (span >= 550 && received - lastRate >= 500) {
            const hz = ((completed.length - 1) * 1000) / span;
            const { width, height, frameRate } = (
              av ? capture : stream.getVideoTracks()[0]
            ).getSettings();
            const size = width && height ? width + ' × ' + height + ' · ' : '';
            $('fps').textContent = Math.round(hz) + (en ? ' fps' : ' кадр/с');
            $('fps').title = en
              ? size + hz.toFixed(1) + ' fps'
              : size + 'Обработано ' + hz.toFixed(1).replace('.', ',') + ' кадр/с';
            if (!measure && lightHint(received, frameRate, hz, received - start))
              notify(
                en
                  ? 'Try brighter, even light on the marker.'
                  : 'Кадры приходят редко. Попробуйте лучше осветить метку без бликов.'
              );
            lastRate = received;
          }
        }
        const title =
          (en ? 'Longest hold ' : 'Самое долгое удержание ') +
          seconds(longestHoldMs) +
          (K.source === 'profile' ? ' · Профиль камеры' : '');
        if ($('status').title !== title) $('status').title = title;
        if (demo) raf = requestAnimationFrame(animateDemo);
        else capture.ready();
      };
    } catch (e) {
      fail(cameraError(e, en));
    }
  }
  $('placement').onclick = view.switchPlacement;
  $('startAR').onclick = () => start(false);
  $('testAR').onclick = () => start(true);
  $('mode3').onclick = stop;
  if ($('modeAR'))
    $('modeAR').onclick = () => {
      if (!active) openDialog('ar');
    };
  if ($('showAR')) $('showAR').onclick = () => (active ? stop() : openDialog('ar'));
  $('cameraChoice').onchange = (e) => start(false, e.target.value);
  $('flip').onclick = () => {
    const current = stream?.getVideoTracks()[0].getSettings().deviceId;
    if (devices.length > 1)
      start(
        false,
        devices[(devices.findIndex((d) => d.deviceId === current) + 1) % devices.length].deviceId
      );
  };
  window.addEventListener('pagehide', stop);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden && active && !demo) stop();
  });
  return stop;
}
