import { contourHints, silhouette } from './inflate.js';
import { rigPrompt } from './rig-spec.js';
import { showLandmarks } from './landmarks.js';
import { fromCanvas } from './drawing.js';
import { dispose } from './assets.js';

export function setupDrawing($, view, onCreated, toAI) {
  const pad = $('pad'),
    ctx = pad.getContext('2d', { willReadFrequently: true }),
    size = pad.width;
  const history = [];
  const gesture = $('gesture'),
    initialNote = $('rigNote').textContent;
  let guide = null,
    manual = gesture.value;
  function setGuide(value) {
    guide = value;
    if (gesture.value !== 'guided') manual = gesture.value;
    $('guided').disabled = $('guided').hidden = !guide;
    gesture.value = guide ? 'guided' : manual;
    $('rigPaper').querySelector('span').textContent = guide ? 'Разметить заново' : 'Оживить с ИИ';
    $('toggleBones').setAttribute('aria-pressed', 'true');
    $('bones').hidden = $('toggleBones').hidden = true;
    $('rigNote').textContent = initialNote;
    $('rigNote').removeAttribute('title');
  }
  $('toggleBones').onclick = () => {
    $('bones').hidden = !$('bones').hidden;
    $('toggleBones').setAttribute('aria-pressed', String(!$('bones').hidden));
  };
  gesture.onchange = refresh;
  let ink = '#262643',
    erasing = false,
    filling = false,
    pointer = null,
    timer,
    content = false,
    version = 0;
  const fill = () => {
    ctx.fillStyle = 'white';
    ctx.fillRect(0, 0, size, size);
  };
  fill();
  function note(message = '') {
    $('sketchError').textContent = message;
    $('sketchError').hidden = !message;
  }
  function preview() {
    clearTimeout(timer);
    if (!content || $('sketch').hidden || !$('creator').open) return;
    let item;
    try {
      item = make();
      $('puffed').src = view.preview(item);
      $('puffed').hidden = false;
      $('puffTip').hidden = true;
      const spec = item.guide;
      $('toggleBones').hidden = !spec;
      $('bones').hidden = !spec || $('toggleBones').getAttribute('aria-pressed') !== 'true';
      if (spec) {
        showLandmarks($('bones'), spec);
        $('guided').textContent = 'ИИ · ' + item.clips[0].name;
        const names = spec.parts.map((p) => p.label).join(', ');
        const n = 1 + 2 * spec.parts.length;
        const unit = { one: 'кость', few: 'кости', many: 'костей' }[
          new Intl.PluralRules('ru').select(n)
        ];
        $('rigNote').textContent =
          spec.name + ' · ' + (names || 'Движение всей фигуры') + ' · ' + n + ' ' + unit;
        $('rigNote').title = [
          'Корпус × ' + spec.depth,
          ...spec.parts.map((p) => p.label + ' × ' + p.depth),
        ].join(' · ');
      } else {
        $('rigNote').textContent = initialNote;
        $('rigNote').removeAttribute('title');
      }
      $('usePaper').disabled = $('rigPaper').disabled = false;
      note();
    } catch (e) {
      if (guide && gesture.value === 'guided') {
        setGuide(null);
        preview();
      } else {
        $('puffed').hidden = true;
        $('puffTip').hidden = false;
      }
      note(e.message);
    } finally {
      if (item) dispose(item.object);
    }
  }
  function make() {
    return fromCanvas(
      pad,
      +$('depth').value / 100,
      gesture.value,
      undefined,
      gesture.value === 'guided' ? guide : null
    );
  }
  function refresh() {
    clearTimeout(timer);
    $('usePaper').disabled = $('rigPaper').disabled = true;
    $('undoStroke').disabled = !history.length;
    $('padTip').hidden = content;
    $('clearPad').disabled = $('paperAI').disabled = !content;
    note();
    if (content) timer = setTimeout(preview, 120);
    else {
      $('puffed').hidden = true;
      $('puffTip').hidden = false;
    }
  }
  function remember() {
    history.push({
      image: ctx.getImageData(0, 0, size, size),
      content,
      guide,
      style: gesture.value,
      hint: $('rigHint').value,
    });
    setGuide(null);
    if (history.length > 10) history.shift();
    version++;
  }
  function bucket(x, y) {
    x = Math.floor(x);
    y = Math.floor(y);
    if (x < 0 || y < 0 || x >= size || y >= size) return;
    const frame = ctx.getImageData(0, 0, size, size),
      rgba = frame.data;
    const seen = new Uint8Array(size * size),
      work = new Uint32Array(size * size);
    const start = x + y * size;
    const target = rgba.slice(start * 4, start * 4 + 3);
    const next = [1, 3, 5].map((i) => parseInt(ink.slice(i, i + 2), 16));
    let n = 0;
    function add(i) {
      if (seen[i]) return;
      seen[i] = 1;
      if (
        Math.max(
          Math.abs(rgba[4 * i] - target[0]),
          Math.abs(rgba[4 * i + 1] - target[1]),
          Math.abs(rgba[4 * i + 2] - target[2])
        ) <= 42
      )
        work[n++] = i;
    }
    add(start);
    for (let i = 0; i < n; i++) {
      const v = work[i];
      if (v < size || v >= size * (size - 1) || v % size === 0 || v % size === size - 1) {
        note('Цвет вытекает за край. Замкните контур кистью.');
        return;
      }
      add(v - 1);
      add(v + 1);
      add(v - size);
      add(v + size);
    }
    remember();
    for (let i = 0; i < n; i++) rgba.set(next, work[i] * 4);
    ctx.putImageData(frame, 0, 0);
    refresh();
  }
  function choose(color) {
    erasing = !color;
    if (erasing) filling = false;
    $('bucket').setAttribute('aria-pressed', filling);
    if (color) ink = color;
    for (const button of $('inks').children)
      button.setAttribute('aria-pressed', button.dataset.ink === color);
    $('eraser').setAttribute('aria-pressed', erasing);
    $('ink').parentElement.classList.toggle(
      'chosen',
      !!color && ![...$('inks').children].some((b) => b.dataset.ink === color)
    );
  }
  for (const [color, title] of [
    ['#262643', 'Чернила'],
    ['#ff6377', 'Коралловый'],
    ['#ffb832', 'Медовый'],
    ['#35c7a6', 'Мята'],
    ['#579bff', 'Голубой'],
    ['#966ef3', 'Фиолетовый'],
  ]) {
    const b = document.createElement('button');
    b.title = title;
    b.setAttribute('aria-label', title);
    b.style.background = b.dataset.ink = color;
    b.onclick = () => choose(color);
    $('inks').append(b);
  }
  choose(ink);
  $('bucket').onclick = () => {
    filling = !filling;
    choose(ink);
  };
  $('eraser').onclick = () => choose(erasing ? ink : null);
  $('ink').oninput = (e) => choose(e.target.value);
  $('ink').onclick = () => choose($('ink').value);
  $('depth').oninput = refresh;
  $('undoStroke').onclick = () => {
    const last = history.pop();
    if (!last) return;
    version++;
    ctx.putImageData(last.image, 0, 0);
    content = last.content;
    setGuide(last.guide);
    gesture.value = last.style;
    $('rigHint').value = last.hint;
    refresh();
  };
  $('creator').addEventListener('keydown', (e) => {
    if (!$('sketch').hidden && (e.metaKey || e.ctrlKey) && e.code === 'KeyZ') {
      e.preventDefault();
      $('undoStroke').click();
    }
  });
  $('clearPad').onclick = () => {
    remember();
    fill();
    content = false;
    $('rigHint').value = '';
    refresh();
  };
  function point(e) {
    const rect = pad.getBoundingClientRect();
    return [
      ((e.clientX - rect.left) * size) / rect.width,
      ((e.clientY - rect.top) * size) / rect.height,
    ];
  }
  pad.onpointerdown = (e) => {
    if (pointer !== null || e.button !== 0) return;
    if (filling) {
      bucket(...point(e));
      return;
    }
    pointer = e.pointerId;
    pad.setPointerCapture(pointer);
    remember();
    clearTimeout(timer);
    content = true;
    $('padTip').hidden = true;
    $('usePaper').disabled = $('rigPaper').disabled = true;
    ctx.beginPath();
    ctx.strokeStyle = erasing ? 'white' : ink;
    ctx.lineWidth = +$('brush').value * (erasing ? 1.8 : 1);
    ctx.lineJoin = ctx.lineCap = 'round';
    const [x, y] = point(e);
    ctx.moveTo(x, y);
    ctx.lineTo(x + 0.001, y);
    ctx.stroke();
  };
  pad.onpointermove = (e) => {
    if (e.pointerId !== pointer) return;
    const points = e.getCoalescedEvents?.();
    for (const pt of points?.length ? points : [e]) ctx.lineTo(...point(pt));
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(...point(e));
  };
  pad.onlostpointercapture =
    pad.onpointercancel =
    pad.onpointerup =
      (e) => {
        if (e.pointerId !== pointer) return;
        pointer = null;
        refresh();
      };
  async function load(source, preset = null) {
    const id = ++version;
    try {
      const image = new Image();
      image.src = source;
      const saved = preset ? await (await fetch(preset)).json() : null;
      await image.decode();
      if (id !== version || !$('creator').open) return;
      const scale = size / Math.max(image.naturalWidth, image.naturalHeight);
      const w = image.naturalWidth * scale,
        h = image.naturalHeight * scale;
      remember();
      // Extend the edge of non-square drawings into the letterbox margins.
      fill();
      ctx.drawImage(image, 0, 0, 1, 1, 0, 0, size, size);
      ctx.drawImage(image, (size - w) / 2, (size - h) / 2, w, h);
      content = true;
      $('rigHint').value = '';
      if (saved) {
        setGuide(saved.guide);
        $('rigHint').value = saved.hint || '';
      }
      refresh();
    } catch {
      note('Не удалось открыть картинку. Выберите PNG, JPG или WebP.');
    }
  }
  $('openPaper').onclick = () => $('paperFile').click();
  $('paperFile').onchange = async (e) => {
    const f = e.target.files[0];
    e.target.value = '';
    if (!f) return;
    if (f.size > 15 * 1024 * 1024 || !['image/png', 'image/jpeg', 'image/webp'].includes(f.type)) {
      note('Нужен PNG, JPG или WebP до 15 МБ.');
      return;
    }
    const url = URL.createObjectURL(f);
    try {
      await load(url);
    } finally {
      URL.revokeObjectURL(url);
    }
  };
  $('tryPaper').onclick = () => {
    $('gesture').value = 'solid';
    load('./drawing.svg');
  };
  $('trySketch').onclick = () => {
    $('gesture').value = 'wings';
    load('./sketch.png');
  };
  $('paperAI').onclick = () => toAI(pad.toDataURL('image/jpeg', 0.91), pad.toDataURL());
  $('usePaper').onclick = () => {
    try {
      onCreated(make());
    } catch (e) {
      note(e.message);
    }
  };
  return {
    load,
    request() {
      const frame = ctx.getImageData(0, 0, size, size);
      const prompt = rigPrompt(contourHints(silhouette(frame.data, size, size)), $('rigHint').value);
      const id = version;
      return {
        input: { task: 'rig', image: pad.toDataURL('image/jpeg', 0.91), prompt },
        apply(data) {
          if (id !== version || !$('creator').open || $('sketch').hidden) return;
          setGuide(data);
          preview();
        },
      };
    },
    resume: refresh,
    pause: () => {
      version++;
      clearTimeout(timer);
      pointer = null;
    },
  };
}
