import {
  createElement,
  Upload,
  Sparkles,
  Waypoints,
  Settings,
  SunMoon,
  Monitor,
  Moon,
  Sun,
  Box,
  Scan,
  Camera,
  Expand,
  Minimize,
  Minus,
  Plus,
  RotateCcw,
  Orbit,
  Palette,
  SwitchCamera,
  Pencil,
  Eraser,
  PaintBucket,
  Undo2,
  Heart,
  Download,
  Repeat,
  SkipBack,
  Pause,
  Play,
  SkipForward,
  ArrowRight,
  ChevronRight,
  X,
  ImagePlus,
  Check,
  Hand,
  Wind,
  Music2,
  ArrowUpFromLine,
  Rotate3d,
  Waves,
  Clapperboard,
  Trash2,
} from 'lucide';
import { examples, buildExample } from './models.js';
import { dispose, fromFiles, fromDesign } from './assets.js';
import { createView } from './view.js';
import { savedRay } from './drawing.js';
import { setupCreator } from './creator.js';
import { connectAR } from './ar.js';

const $ = (id) => document.getElementById(id);
const iconMap = {
  upload: Upload,
  sparkles: Sparkles,
  joints: Waypoints,
  settings: Settings,
  auto: SunMoon,
  monitor: Monitor,
  sun: Sun,
  moon: Moon,
  check: Check,
  box: Box,
  scan: Scan,
  camera: Camera,
  expand: Expand,
  minus: Minus,
  plus: Plus,
  reset: RotateCcw,
  orbit: Orbit,
  palette: Palette,
  flip: SwitchCamera,
  edit: Pencil,
  pencil: Pencil,
  eraser: Eraser,
  bucket: PaintBucket,
  undo: Undo2,
  trash: Trash2,
  heart: Heart,
  download: Download,
  loop: Repeat,
  prev: SkipBack,
  pause: Pause,
  next: SkipForward,
  arrow: ArrowRight,
  right: ChevronRight,
  close: X,
  image: ImagePlus,
};
const clipIcons = {
  Полёт: Wind,
  Плавание: Waves,
  Дыхание: Wind,
  Пружинка: ArrowUpFromLine,
  Поворот: Rotate3d,
  'В воздухе': Wind,
  Поездка: Orbit,
  Прогулка: ArrowUpFromLine,
  Оживление: Sparkles,
  Приветствие: Hand,
  Ожидание: Wind,
  Танец: Music2,
  Прыжок: ArrowUpFromLine,
  Вращение: Rotate3d,
  Парение: Wind,
  Невесомость: Orbit,
  Покачивание: Waves,
};
function element(tag, classname = '', text = '') {
  const e = document.createElement(tag);
  e.className = classname;
  e.textContent = text;
  return e;
}
function label(button, title) {
  button.title = title;
  button.setAttribute('aria-label', title);
}
function pressed(button, state) {
  button.setAttribute('aria-pressed', state);
}
function icon(type) {
  const svg = createElement(type);
  svg.setAttribute('aria-hidden', 'true');
  return svg;
}
for (const i of document.querySelectorAll('[data-icon]')) i.replaceWith(icon(iconMap[i.dataset.icon]));
for (const b of document.querySelectorAll('button[title]')) label(b, b.title);
label($('upload'), 'Загрузить модель');
let timer;
function notify(msg) {
  clearTimeout(timer);
  $('toast').hidden = false;
  $('toast').textContent = msg;
  timer = setTimeout(() => ($('toast').hidden = true), 3650);
}
const time = (t) =>
  Math.floor(t / 60) +
  ':' +
  String(Math.floor(t) % 60).padStart(2, '0') +
  ',' +
  (Math.floor(t * 10 + 1e-6) % 10);
function onTime(t, d) {
  $('seek').value = t / d;
  $('seek').style.setProperty('--progress', (t / d) * 100 + '%');
  $('current').textContent = time(t);
  $('duration').textContent = time(d);
}
function onPlay(playing) {
  $('play').replaceChildren(icon(playing ? Pause : Play));
  label($('play'), playing ? 'Пауза' : 'Играть');
}
function download(blob, name) {
  const link = element('a');
  link.download = name.replace(/[\\/:*?"<>|]/g, '-');
  link.href = URL.createObjectURL(blob);
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 30000);
}
function store(method, value) {
  return new Promise((resolve, reject) => {
    const db = indexedDB.open('lumo', 1);
    db.onupgradeneeded = () => db.result.createObjectStore('collection', { keyPath: 'id' });
    db.onerror = () => reject(db.error);
    db.onsuccess = () => {
      const tx = db.result.transaction('collection', method === 'getAll' ? 'readonly' : 'readwrite');
      const req = tx.objectStore('collection')[method](...(value === undefined ? [] : [value]));
      tx.oncomplete = () => resolve(req.result);
      tx.onabort = () => reject(tx.error);
      db.result.close();
    };
  });
}
async function main() {
  const view = createView(onTime, onPlay, (n) => ($('percent').textContent = n + '%'));
  const presets = examples.map(([id, name, color]) => ({
    id,
    name,
    color,
    thumb: 'thumbs/' + id + '.webp',
    builtin: true,
  }));
  if (new URLSearchParams(location.search).has('renderThumbs')) {
    window.previews = {};
    for (const p of presets) {
      const example = buildExample(p.id);
      window.previews[p.id] = view.preview(example);
      dispose(example.object);
    }
    window.previewsDone = true;
    return;
  }
  let current,
    active = 0,
    saved = [],
    onlySaved = false,
    removeId,
    loading = false;
  const creator = setupCreator($, show, notify, view);
  function openDialog(id) {
    if (id === 'library') library(false);
    if (id === 'ar') $('arError').hidden = true;
    if (id === 'rename') $('newName').value = current.name;
    if (id === 'export') {
      $('json').hidden = !current.design;
      $('json').textContent = current.design?.astronaut
        ? 'Параметры персонажа · JSON'
        : 'Описание деталей · JSON';
    }
    creator(id);
    $(id).showModal();
    if (id === 'rename') $('newName').select();
  }
  const stopAR = connectAR(view, $, notify, openDialog);
  function closeAll() {
    document.querySelectorAll('dialog[open]').forEach((d) => d.close());
  }
  for (const b of document.querySelectorAll('[data-open]')) b.onclick = () => openDialog(b.dataset.open);
  for (const d of document.querySelectorAll('dialog')) {
    d.querySelectorAll('.close').forEach((b) => (b.onclick = () => d.close()));
    d.onclick = (e) => {
      if (e.target !== d) return;
      const box = d.getBoundingClientRect();
      if (e.clientX < box.left || e.clientX > box.right || e.clientY < box.top || e.clientY > box.bottom)
        d.close();
    };
    d.setAttribute('aria-label', d.querySelector('h2').textContent);
  }
  $('home').onclick = () => {
    stopAR();
    view.reset();
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };
  function highlight() {
    for (const [i, b] of [...$('clips').children].entries()) pressed(b, active === i);
    const c = $('clips'),
      button = c.children[active];
    if (
      button.offsetTop - c.offsetTop < c.scrollTop ||
      button.offsetTop + button.offsetHeight - c.offsetTop > c.scrollTop + c.clientHeight
    )
      c.scrollTop = button.offsetTop - c.offsetTop;
    if (c.scrollWidth > c.clientWidth) c.scrollLeft = button.offsetLeft - c.offsetLeft - 9;
  }
  function choose(i) {
    active = (i + current.clips.length) % current.clips.length;
    view.select(active);
    highlight();
  }
  function show(item) {
    closeAll();
    stopAR();
    view.show(item);
    current = item;
    active = 0;
    $('name').textContent = item.name;
    $('clipCount').textContent = item.clips.length;
    $('clips').replaceChildren(
      ...item.clips.map((clip, i) => {
        const b = element('button', 'clip'),
          name = clip.name || 'Анимация ' + (i + 1);
        b.append(
          icon(Object.hasOwn(clipIcons, name) ? clipIcons[name] : Clapperboard),
          element('span', '', name),
          element('small', '', Number(clip.duration.toFixed(1)).toLocaleString('ru') + ' с')
        );
        b.title = name;
        b.onclick = () => choose(i);
        return b;
      })
    );
    $('clips').scrollTop = 0;
    highlight();
    refresh();
    $('busy').hidden = true;
  }
  $('play').onclick = view.toggle;
  $('loop').onclick = () => {
    const state = $('loop').getAttribute('aria-pressed') !== 'true';
    pressed($('loop'), state);
    view.repeat(state);
  };
  $('prev').onclick = () => choose(active - 1);
  $('next').onclick = () => choose(active + 1);
  $('speed').onchange = (e) => {
    view.speed(+e.target.value);
    $('speedText').textContent = e.target.selectedOptions[0].textContent;
  };
  $('seek').oninput = (e) => view.seek(+e.target.value);
  $('minus').onclick = () => view.zoom(-0.1);
  $('plus').onclick = () => view.zoom(0.1);
  $('percent').onclick = () => view.zoom(0);
  $('reset').onclick = view.reset;
  $('photo').onclick = async () =>
    download(await view.snapshot($('video').hidden ? $('feed') : $('video')), current.name + '.png');
  function expand() {
    const on = $('stage').classList.toggle('expanded');
    document.body.style.overflow = on ? 'hidden' : '';
    $('expand').replaceChildren(icon(on ? Minimize : Expand));
    label($('expand'), on ? 'Свернуть' : 'На весь экран');
  }
  $('expand').onclick = expand;
  window.addEventListener('keydown', (e) => {
    if (document.querySelector('dialog[open]')) return;
    if (e.key === 'Escape' && $('stage').classList.contains('expanded')) expand();
    if (e.code === 'Space' && (e.target === document.body || e.target === $('model'))) {
      e.preventDefault();
      view.toggle();
    }
  });
  for (const [id, color, title] of [
    ['auto', '', 'Как в студии'],
    ['iris', '#d8d1ff', 'Сиреневый'],
    ['mint', '#b5e7d6', 'Мятный'],
    ['peach', '#ffcdac', 'Персиковый'],
    ['milk', '#f4f4f6', 'Светлый'],
    ['night', '#303352', 'Ночной'],
  ]) {
    const b = element('button');
    label(b, title);
    if (color) b.style.background = color;
    else b.append(icon(SunMoon));
    pressed(b, id === 'auto');
    b.onclick = () => {
      $('stage').dataset.theme = id;
      for (const e of $('palette').children) pressed(e, e === b);
      palette(false);
    };
    $('palette').append(b);
  }
  function palette(show) {
    $('palette').hidden = !show;
    $('bg').setAttribute('aria-expanded', show);
  }
  $('bg').onclick = () => palette($('palette').hidden);
  document.addEventListener('pointerdown', (e) => {
    if (!e.target.closest('.bottom-right')) palette(false);
  });
  $('edit').onclick = () => openDialog('rename');
  $('rename').querySelector('form').onsubmit = async (e) => {
    e.preventDefault();
    const name = $('newName').value.trim();
    if (!name) return;
    current.name = name;
    $('name').textContent = name;
    $('rename').close();
    const entry = saved.find((r) => r.id === current.id);
    if (entry) await persist({ ...entry, name });
    refresh();
  };
  $('download').onclick = () => openDialog('export');
  $('glb').onclick = async () => {
    const title = current.name;
    $('glb').disabled = true;
    try {
      download(await view.exportFile(), title + '.glb');
      $('export').close();
    } catch {
      $('export').close();
      notify('Экспорт не удался. Проверьте материалы и анимации модели.');
    } finally {
      $('glb').disabled = false;
    }
  };
  $('json').onclick = () => {
    const blob = new Blob([JSON.stringify({ ...current.design, name: current.name }, null, 2)], {
      type: 'application/json',
    });
    download(blob, current.name + '.json');
    $('export').close();
  };
  async function loadingModel(fn) {
    if (loading) return;
    loading = true;
    closeAll();
    $('busy').hidden = false;
    $('busy').lastChild.textContent = ' Открываем модель';
    try {
      show(await fn());
      if (innerWidth < 851) window.scrollTo({ top: 0, behavior: 'smooth' });
    } catch (e) {
      notify(e instanceof SyntaxError ? 'В файле ошибка JSON. Проверьте формат.' : e.message);
    } finally {
      loading = false;
      $('busy').hidden = true;
    }
  }
  function tile(entry, canDelete) {
    const { id, name, color, thumb } = entry;
    const box = element('div', 'tile'),
      b = element('button', 'thumb'),
      art = element('span', 'art'),
      img = element('img');
    img.src = thumb;
    img.alt = '';
    art.style.setProperty('--tile', color);
    art.append(img);
    pressed(b, id === current.id);
    if (id === current.id) {
      const check = element('span', 'check');
      check.append(icon(Check));
      art.append(check);
    }
    b.append(art, element('span', 'label', name));
    b.title = name;
    b.onclick = () =>
      loadingModel(async () => {
        const model = entry.builtin
          ? buildExample(id)
          : entry.design
            ? fromDesign(entry.design)
            : await fromFiles(entry.files);
        return { ...model, id, name };
      });
    box.append(b);
    if (canDelete) {
      const remove = element('button', 'icon delete');
      remove.append(icon(Trash2));
      label(remove, 'Убрать ' + name);
      remove.onclick = () => confirmRemove(entry);
      box.append(remove);
    }
    return box;
  }
  const collection = () => presets.map((p) => saved.find((e) => e.id === p.id) || p);
  function refresh() {
    const yes = saved.some((d) => d.id === current.id);
    pressed($('save'), yes);
    label($('save'), yes ? 'Убрать из коллекции' : 'Сохранить в коллекцию');
    $('save').querySelector('svg').style.fill = yes ? 'currentColor' : 'none';
    $('examples').replaceChildren(...collection().map((p) => tile(p, false)));
    if ($('library').open) library(onlySaved);
  }
  function library(filter) {
    onlySaved = filter;
    pressed($('all'), !filter);
    pressed($('saved'), filter);
    const list = filter ? saved : [...saved.filter((s) => !s.builtin), ...collection()];
    document.querySelector('.library').replaceChildren(
      ...list.map((p) =>
        tile(
          p,
          saved.some((s) => s.id === p.id)
        )
      )
    );
    $('libNote').textContent = list.length
      ? 'Сохранённые модели доступны в этом браузере на этом устройстве.'
      : 'Нажмите на сердечко возле названия модели, чтобы добавить её сюда.';
  }
  $('all').onclick = () => library(false);
  $('saved').onclick = () => library(true);
  function confirmRemove(entry) {
    removeId = entry.id;
    $('removeText').textContent =
      '«' + entry.name + '» исчезнет из сохранённых моделей в этом браузере.';
    openDialog('remove');
  }
  $('confirmRemove').onclick = async () => {
    $('remove').close();
    try {
      await store('delete', removeId);
      saved = saved.filter((e) => e.id !== removeId);
      refresh();
    } catch {
      notify('Не удалось изменить коллекцию.');
    }
  };
  async function persist(entry) {
    try {
      await store('put', entry);
      saved = [entry, ...saved.filter((s) => s.id !== entry.id)];
      notify('Сохранено в коллекцию');
      refresh();
    } catch {
      notify('Не удалось сохранить в браузере. Скачайте GLB на устройство.');
    }
  }
  $('save').onclick = async () => {
    const { name, id, design, files, color } = current;
    const entry = saved.find((e) => e.id === id);
    if (entry) return confirmRemove(entry);
    const preset = presets.find((e) => e.id === id);
    $('save').disabled = true;
    try {
      const entry = preset
        ? { ...preset, name }
        : { name, id, design, files, color, thumb: view.preview() };
      if (current.sculpted) {
        const blob = await view.exportFile();
        entry.files = [new File([blob], 'drawing.glb', { type: blob.type })];
      }
      await persist(entry);
    } catch {
      notify('Не удалось сохранить модель. Попробуйте скачать её в GLB.');
    } finally {
      $('save').disabled = false;
    }
  };
  for (const b of document.querySelectorAll('[data-import]')) b.onclick = () => openDialog('importer');
  $('pick').onclick = () => $('files').click();
  function loadFiles(list) {
    const files = Array.from(list);
    if (files.length) loadingModel(() => fromFiles(files));
  }
  $('files').onchange = () => {
    loadFiles($('files').files);
    $('files').value = '';
  };
  window.addEventListener('dragover', (e) => {
    e.preventDefault();
    $('drop').hidden = !!document.querySelector('dialog[open]');
  });
  window.addEventListener('dragleave', (e) => {
    if (!e.relatedTarget) $('drop').hidden = true;
  });
  window.addEventListener('drop', (e) => {
    e.preventDefault();
    $('drop').hidden = true;
    if ($('creator').open || $('settings').open) return;
    loadFiles(e.dataTransfer.files);
  });
  const sample = new URLSearchParams(location.search).get('sample');
  if (['flight', 'astro', 'explorer', 'glider', 'truck', 'orbiter', 'spirit', 'ray'].includes(sample)) {
    try {
      if (sample === 'ray') show(await savedRay());
      else {
        const data = await fetch('./' + sample + '.json');
        show(fromDesign(await data.json()));
      }
    } catch {
      show(buildExample('bip'));
      notify('Не удалось открыть пример.');
    }
  } else show(buildExample('bip'));
  const url = new URL(location.href);
  if (url.searchParams.has('draw')) {
    openDialog('creator');
    $('drawMode').click();
    if (url.searchParams.get('draw') === 'sketch') $('trySketch').click();
    if (url.searchParams.get('draw') === 'rigged') creator('rigged');
    if (url.searchParams.get('draw') === 'rocket') $('tryPaper').click();
    $('creator').addEventListener(
      'close',
      () => {
        url.searchParams.delete('draw');
        history.replaceState(null, '', url);
      },
      { once: true }
    );
  }
  try {
    saved = await store('getAll');
    refresh();
  } catch {
    notify('Хранилище браузера недоступно. Модели можно скачать в GLB.');
  }
}
main().catch((e) => {
  console.error(e);
  $('busy').textContent = 'Для 3D нужен WebGL 2. Проверьте настройки браузера.';
});
