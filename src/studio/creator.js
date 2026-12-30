import { setupDrawing } from './paint.js';
import { providers, normalizeEndpoint, generate } from './protocol.js';
import { animals, colors, accessories, toy } from './toys.js';
import { dispose, fromDesign } from './assets.js';

export function setupCreator($, onCreated, notify, view) {
  const services = { ...providers };
  const selected = [0, 0, 0];
  const choices = [animals, colors, accessories],
    rows = [$('animals'), $('colors'), $('accessories')];
  function updateToy() {
    const model = fromDesign(toy(...selected));
    $('sampleImage').src = view.preview(model);
    dispose(model.object);
    rows.forEach((row, i) =>
      Array.from(row.children).forEach((b, j) => b.setAttribute('aria-pressed', j === selected[i]))
    );
  }
  choices.forEach((options, i) =>
    options.forEach((value, j) => {
      const button = document.createElement('button');
      if (i === 1) {
        button.style.background = value[1];
        button.title = value[0];
        button.setAttribute('aria-label', value[0]);
      } else button.textContent = value;
      button.onclick = () => {
        selected[i] = j;
        updateToy();
      };
      rows[i].append(button);
    })
  );
  const paint = setupDrawing($, view, onCreated, (source, original) => {
    setPhoto(source, original);
    tab('ai');
  });
  function tab(mode) {
    for (const [id, panel] of [
      ['ai', 'generate'],
      ['toy', 'builder'],
      ['draw', 'sketch'],
    ]) {
      $(panel).hidden = mode !== id;
      $(id + 'Mode').setAttribute('aria-pressed', mode === id);
    }
    $('creator').classList.toggle('drawing', mode === 'draw');
    if (mode === 'toy') updateToy();
    if (mode === 'draw') paint.resume();
  }
  $('toyMode').onclick = () => tab('toy');
  $('aiMode').onclick = () => tab('ai');
  $('drawMode').onclick = () => tab('draw');
  $('tracePhoto').onclick = async () => {
    if (!image) return;
    const source = paperSource;
    tab('draw');
    await paint.load(source);
  };
  $('surprise').onclick = () => {
    choices.forEach((options, i) => (selected[i] = Math.floor(Math.random() * options.length)));
    updateToy();
  };
  $('assemble').onclick = () => onCreated(fromDesign(toy(...selected)));

  let config = null,
    settings = { provider: 'ollama', model: '', key: '', url: '' },
    image = '',
    paperSource = '',
    pending = null;
  const p = $('provider'),
    key = $('token'),
    url = $('endpoint'),
    model = $('llm');
  for (const [id, d] of Object.entries(providers)) p.add(new Option(d.name, id));
  function error(text = '') {
    $('aiError').hidden = !text;
    $('aiError').textContent = text;
  }
  function refresh() {
    const { provider, model, url } = settings,
      d = services[provider],
      configured = !!model;
    const name = provider === 'custom' ? new URL(url).host : d.name;
    $('target').textContent = configured ? name + ' · ' + model : 'Подключить модель';
    $('availability').hidden = provider !== 'ssh';
    $('privacy').textContent =
      provider === 'ssh'
        ? 'Рисунок получит модель на сервере по SSH. Студия сначала проверит её готовность.'
        : !configured
          ? 'Выберите модель ИИ для текста или рисунка. Без подключения можно собрать зверька в конструкторе.'
          : (d.local
              ? 'Запрос получит ' + name + ' на этом компьютере.'
              : 'Сервис ' +
                name +
                ' получит описание и выбранное изображение. Запрос может быть платным.') +
            ' Для картинок нужна модель с поддержкой изображений.';
    $('rigTarget').textContent = $('target').textContent;
    $('rigPrivacy').textContent =
      provider === 'ssh'
        ? 'Студия проверит доступность модели и отправит рисунок и подсказку на сервер по SSH.'
        : $('privacy').textContent;
    $('analyze').querySelector('span').textContent = configured ? 'Оживить' : 'Подключить ИИ';
    $('create').lastChild.textContent = configured ? 'Создать' : 'Подключить ИИ';
  }
  function viaServer(provider, address) {
    return !!config && (provider !== 'custom' || config.custom === address);
  }
  function updateKey() {
    const id = p.value,
      d = services[id];
    let address = '';
    try {
      address = normalizeEndpoint(url.value);
    } catch {}
    const proxy = viaServer(id, address);
    const known = proxy && config.configured.includes(id);
    $('keyField').hidden = id === 'ollama' || id === 'ssh';
    model.readOnly = id === 'ssh';
    key.required = !known && !d.local && id !== 'custom';
    key.placeholder = known ? 'Задан на сервере' : key.required ? 'Вставьте ключ' : 'Необязательно';
    $('connectionHelp').textContent =
      id === 'ssh'
        ? 'Ключ остаётся на сервере. Перед отправкой студия проверит готовность модели.'
        : (d.local ? 'Запустите локальный сервер модели. ' : '') +
          (id === 'custom' ? 'Поддерживается API chat/completions. ' : '') +
          (!proxy ? 'Запрос идёт из браузера напрямую. Сервис должен разрешать CORS. ' : '') +
          (id === 'ollama'
            ? 'Укажите точное имя установленной модели.'
            : 'Введённый ключ хранится только до перезагрузки вкладки.');
  }
  function populate() {
    const id = p.value,
      d = services[id],
      same = id === settings.provider;
    $('customField').hidden = id !== 'custom';
    url.required = id === 'custom';
    url.disabled = id !== 'custom';
    url.value = id === 'custom' ? settings.url || config?.custom || '' : '';
    model.value = same ? settings.model : d.model;
    model.placeholder = d.hint || d.model;
    key.value = same ? settings.key : '';
    updateKey();
  }
  p.onchange = populate;
  url.oninput = () => {
    url.setCustomValidity('');
    key.value = '';
    updateKey();
  };
  model.oninput = () => model.setCustomValidity('');
  $('preferences').onsubmit = (e) => {
    e.preventDefault();
    const provider = p.value;
    if (!model.value.trim()) {
      model.setCustomValidity('Введите название модели.');
      model.reportValidity();
      return;
    }
    let address = '';
    try {
      if (provider === 'custom') address = normalizeEndpoint(url.value);
    } catch (e) {
      url.setCustomValidity(e.message);
      url.reportValidity();
      return;
    }
    settings = { provider, model: model.value.trim(), url: address, key: key.value.trim() };
    $('settings').close();
    refresh();
    error();
    if (!$('creator').open) notify('Настройки сохранены для этой вкладки');
  };
  $('settings').onclose = () => {
    key.value = '';
  };
  if (!document.documentElement.hasAttribute('data-static'))
    fetch('/api/lumo/config', { signal: AbortSignal.timeout(3000) })
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (!data || !Array.isArray(data.configured)) return;
        config = data;
        if (data.ssh) {
          services.ssh = { name: 'Сервер по SSH', local: true, model: data.ssh };
          p.add(new Option('Сервер по SSH', 'ssh'), 0);
        }
        if (!settings.model && !$('settings').open) {
          if (config.ssh) settings = { provider: 'ssh', model: config.ssh, key: '', url: '' };
          else if (config.custom)
            settings = { provider: 'custom', model: config.model, url: config.custom, key: '' };
          else if (config.configured.length) {
            const provider = config.configured[0];
            settings = { provider, model: config.model || services[provider].model, key: '', url: '' };
          } else if (config.model) settings.model = config.model;
          refresh();
        }
      })
      .catch(() => {});
  $('availability').onclick = async () => {
    const button = $('availability');
    button.disabled = true;
    button.textContent = 'Проверяем…';
    error();
    try {
      const r = await fetch('/api/lumo/ssh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      const d = await r.json();
      if (!d.ready) throw Error(d.error);
      button.textContent = 'Модель готова · проверить ещё раз';
    } catch (e) {
      button.textContent = 'Проверить ещё раз';
      error(e.message);
    } finally {
      button.disabled = false;
    }
  };
  function setPhoto(value, original = value) {
    paperSource = original;
    image = value;
    $('reference').hidden = !image;
    $('tracePhoto').hidden = !image;
    $('addPhoto').hidden = !!image;
    const img = $('reference').querySelector('img');
    if (image) img.src = image;
    else img.removeAttribute('src');
  }
  $('reference').querySelector('button').onclick = () => setPhoto('');
  $('addPhoto').onclick = () => $('picture').click();
  $('picture').onchange = async () => {
    const f = $('picture').files[0];
    $('picture').value = '';
    if (!f) return;
    try {
      if (f.size > 15 * 1024 * 1024 || !/^image\/(png|jpeg|webp)$/.test(f.type)) throw Error();
      const bmp = await createImageBitmap(f);
      const ratio = Math.min(1, 1024 / Math.max(bmp.width, bmp.height));
      const c = document.createElement('canvas');
      c.width = Math.max(1, bmp.width * ratio);
      c.height = Math.max(1, bmp.height * ratio);
      const g = c.getContext('2d');
      g.fillStyle = 'white';
      g.fillRect(0, 0, c.width, c.height);
      g.drawImage(bmp, 0, 0, c.width, c.height);
      bmp.close();
      if ($('creator').open) {
        setPhoto(c.toDataURL('image/jpeg', 0.84), c.toDataURL());
        error();
      }
    } catch {
      error('Добавьте картинку JPG, PNG или WebP до 15 МБ.');
    }
  };
  for (const b of document.querySelectorAll('.ideas button'))
    b.onclick = () => {
      $('prompt').value = b.textContent;
      $('prompt').focus();
    };
  $('creator').onclose = () => {
    pending?.abort();
    paint.pause();
    setPhoto('');
    error();
  };
  function busy(v) {
    $('toyMode').disabled = $('drawMode').disabled = v;
    for (const field of $('generate').querySelectorAll('button:not(.close),textarea'))
      field.disabled = v;
    if (v) $('create').lastChild.textContent = 'Собираем…';
    else refresh();
  }
  async function send(input, signal) {
    if (!viaServer(input.provider, input.url)) return generate(input, signal);
    const response = await fetch('/api/lumo/create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
      redirect: 'error',
      signal,
    });
    const data = await response.json();
    if (!response.ok) throw Error(data.error || 'Ошибка сервера.');
    return data;
  }
  let analyzing;
  const rigModal = $('rigging');
  rigModal.onclose = () => analyzing?.abort();
  function rigBusy(value) {
    $('rigHint').disabled =
      $('analyze').disabled =
      $('rigForm').querySelector('.connection').disabled =
        value;
    if (value) $('analyze').querySelector('span').textContent = 'Ищем суставы…';
    else refresh();
  }
  $('rigForm').onsubmit = async (e) => {
    e.preventDefault();
    if (analyzing || pending) return;
    if (!settings.model) {
      $('rigTarget').parentElement.click();
      return;
    }
    const controller = new AbortController();
    analyzing = controller;
    const signal = controller.signal;
    const timeout = setTimeout(() => controller.abort('timeout'), 151000);
    $('rigError').hidden = true;
    rigBusy(true);
    try {
      const { input, apply } = paint.request();
      const data = await send({ ...settings, ...input }, signal);
      if (!signal.aborted && rigModal.open) {
        rigModal.close();
        apply(data);
      }
    } catch (e) {
      if (!signal.aborted || signal.reason === 'timeout') {
        $('rigError').textContent =
          signal.reason === 'timeout'
            ? 'Время ожидания истекло. Попробуйте ещё раз.'
            : e instanceof TypeError
              ? 'Нет связи с моделью. Проверьте адрес и разрешение CORS.'
              : e.message;
        $('rigError').hidden = false;
      }
    } finally {
      clearTimeout(timeout);
      analyzing = null;
      rigBusy(false);
    }
  };
  $('generate').onsubmit = async (e) => {
    e.preventDefault();
    if (pending) return;
    if (!settings.model) {
      $('target').parentElement.click();
      return;
    }
    const input = { ...settings, prompt: $('prompt').value.trim(), image };
    if (!input.prompt && !image) return error('Добавьте описание или картинку.');
    const { signal } = (pending = new AbortController());
    const timeout = setTimeout(() => pending?.abort('timeout'), 151000);
    busy(true);
    error();
    try {
      const data = await send(input, signal);
      if (signal.aborted) return;
      const result = fromDesign(data);
      $('creator').close();
      $('prompt').value = '';
      onCreated(result);
    } catch (e) {
      if (signal.reason === 'timeout') error('Время ожидания истекло. Попробуйте ещё раз.');
      else if (!signal.aborted)
        error(
          e instanceof TypeError ? 'Нет связи с моделью. Проверьте адрес и разрешение CORS.' : e.message
        );
    } finally {
      clearTimeout(timeout);
      pending = null;
      busy(false);
    }
  };
  return (id) => {
    if (id === 'rigged') return paint.load('./sketch.png', './sketch-rig.json');
    if (id === 'rigging') {
      $('rigError').hidden = true;
      refresh();
    }
    if (id === 'settings') {
      p.value = settings.provider;
      model.setCustomValidity('');
      url.setCustomValidity('');
      populate();
    }
    if (id === 'creator') {
      $('availability').textContent = 'Проверить доступность';
      tab(settings.model ? 'ai' : 'draw');
      refresh();
    }
  };
}
