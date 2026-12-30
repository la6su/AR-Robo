import { rigInstructions, rigSpec } from './rig-spec.js';
import { assemblyInstructions, assembly } from './assembly-spec.js';
import { astronautParams, characterInstructions, roles } from './character.js';

export const providers = {
  ollama: {
    name: 'Ollama',
    model: '',
    hint: 'Имя из ollama list',
    local: true,
    url: 'http://127.0.0.1:11434/api/chat',
  },
  lmstudio: {
    name: 'LM Studio',
    model: '',
    hint: 'Имя загруженной модели',
    local: true,
    url: 'http://127.0.0.1:1234/v1/chat/completions',
  },
  openai: { name: 'OpenAI', model: 'gpt-4.1-mini', url: 'https://api.openai.com/v1/chat/completions' },
  gemini: {
    name: 'Google Gemini',
    model: 'gemini-2.5-flash',
    url: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
  },
  anthropic: {
    name: 'Anthropic',
    model: '',
    hint: 'ID модели Claude',
    url: 'https://api.anthropic.com/v1/messages',
  },
  openrouter: {
    name: 'OpenRouter',
    model: '',
    hint: 'Провайдер и модель через /',
    url: 'https://openrouter.ai/api/v1/chat/completions',
  },
  custom: { name: 'Свой API · OpenAI-совместимый', model: '', hint: 'ID вашей модели' },
};
export const instructions = assemblyInstructions + characterInstructions;
function parseJSON(raw) {
  if (typeof raw === 'string') {
    if (raw.length > 150000) throw Error('Слишком большой ответ модели.');
    try {
      raw = JSON.parse(
        raw
          .trim()
          .replace(/^\s*```(?:json)?\s*/i, '')
          .replace(/\s*```\s*$/, '')
      );
    } catch {
      throw Error(
        'Модель вернула ответ не в формате JSON. Попробуйте ещё раз или выберите другую модель.'
      );
    }
  }
  return raw;
}
export function parseAnswer(raw, task) {
  return task === 'rig' ? rigSpec(parseJSON(raw)) : parseDesign(raw);
}
export function parseDesign(raw) {
  raw = parseJSON(raw);
  const name =
    typeof raw?.name === 'string' && raw.name.trim() ? raw.name.trim().slice(0, 40) : 'Моя модель';
  if (raw?.astronaut && !raw.parts?.length) return { name, astronaut: astronautParams(raw.astronaut) };
  if (!Array.isArray(raw?.parts) || raw.parts.length < 1 || raw.parts.length > 80)
    throw Error('Нужно от 1 до 80 деталей модели.');
  if (raw.parts.some((p) => p?.mount) || (raw.parts[0]?.id && !raw.parts[0].position))
    return assembly(raw, name);
  function vec(v, lo, hi) {
    if (!Array.isArray(v) || v.length !== 3 || !v.every((n) => Number.isFinite(n) && n >= lo && n <= hi))
      throw Error('Некорректные размеры или координаты детали.');
    return v.slice();
  }
  const parts = raw.parts.map((p) => {
    if (
      !['sphere', 'box', 'cylinder', 'cone', 'capsule', 'torus', 'star', 'triangle'].includes(
        p?.shape
      ) ||
      typeof p.color !== 'string' ||
      !/^#[0-9a-f]{6}$/i.test(p.color)
    )
      throw Error('Не удалось прочитать форму или цвет детали.');
    return {
      shape: p.shape,
      ...(roles.includes(p.role) ? { role: p.role } : {}),
      ...(['blink', 'pulse', 'flap', 'spin'].includes(p.motion) ? { motion: p.motion } : {}),
      color: p.color,
      size: vec(p.size, 0.01, 8),
      position: vec(p.position, -8, 8),
      rotation: vec(p.rotation ?? [0, 0, 0], -360, 360),
    };
  });
  return {
    name,
    parts,
  };
}
export function normalizeEndpoint(value) {
  let u;
  try {
    u = new URL(value);
  } catch {
    throw Error('Укажите URL сервиса, включая /v1.');
  }
  if (
    u.username ||
    u.password ||
    u.search ||
    u.hash ||
    !(
      u.protocol === 'https:' ||
      (u.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname))
    )
  )
    throw Error('Используйте HTTPS или локальный адрес без параметров.');
  u.pathname = u.pathname.replace(/\/+$/, '');
  if (!u.pathname.endsWith('/chat/completions'))
    u.pathname = u.pathname.replace(/\/+$/, '') + '/chat/completions';
  return u.href;
}
export function requestFor({ provider, model, key, prompt, image, url, task }) {
  if (!Object.hasOwn(providers, provider)) throw Error('Выберите провайдера.');
  if (typeof model !== 'string' || !model.trim() || model.length > 160)
    throw Error('Укажите имя модели.');
  if (typeof prompt !== 'string' || prompt.length > 1200 || (!prompt.trim() && !image))
    throw Error('Добавьте описание или картинку.');
  if (
    image &&
    (typeof image !== 'string' ||
      image.length > 2100000 ||
      !/^data:image\/jpeg;base64,[A-Za-z0-9+/]+=*$/.test(image))
  )
    throw Error('Не удалось прочитать картинку.');
  if (task !== undefined && task !== 'rig') throw Error('Неизвестный тип запроса.');
  if (task === 'rig' && !image) throw Error('Добавьте рисунок для разметки.');
  const system = task === 'rig' ? rigInstructions : instructions;
  const target = providers[provider].url || normalizeEndpoint(url);
  const headers = { 'Content-Type': 'application/json' };
  if (key) headers.Authorization = 'Bearer ' + key;
  const text =
    task === 'rig'
      ? prompt.trim() || 'Locate the joints and estimate thickness for this exact drawing.'
      : prompt.trim() || 'Собери модель предмета с картинки.';
  let body = {
    model: model.trim(),
    messages: [
      { role: 'system', content: system },
      {
        role: 'user',
        content: image
          ? [
              { type: 'text', text },
              { type: 'image_url', image_url: { url: image } },
            ]
          : text,
      },
    ],
    stream: false,
  };
  if (provider === 'ollama') {
    body.format = 'json';
    body.messages[1] = { role: 'user', content: text, ...(image && { images: [image.split(',')[1]] }) };
  }
  if (provider === 'anthropic') {
    delete headers.Authorization;
    headers['x-api-key'] = key;
    headers['anthropic-version'] = '2023-06-01';
    body = {
      model,
      max_tokens: 6000,
      system,
      messages: [
        {
          role: 'user',
          content: [
            ...(image
              ? [
                  {
                    type: 'image',
                    source: { type: 'base64', media_type: 'image/jpeg', data: image.split(',')[1] },
                  },
                ]
              : []),
            { type: 'text', text },
          ],
        },
      ],
    };
  }
  return { target, headers, body };
}
export async function generate(input, signal) {
  const { target, headers, body } = requestFor(input);
  const res = await fetch(target, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal,
    redirect: 'error',
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
  });
  if (!res.ok) {
    await res.body?.cancel();
    throw Error(
      {
        401: 'Проверьте API-ключ.',
        403: 'Нет доступа к этой модели.',
        429: 'Достигнут лимит запросов.',
        404: 'Проверьте имя модели и адрес сервиса.',
        400: 'Проверьте модель и поддержку изображений.',
      }[res.status] || 'Ошибка сервиса ИИ (' + res.status + ').'
    );
  }
  const reader = res.body.getReader(),
    decoder = new TextDecoder();
  let raw = '',
    size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > 600000) {
      await reader.cancel();
      throw Error('Слишком большой ответ сервиса.');
    }
    raw += decoder.decode(value, { stream: true });
  }
  let r;
  try {
    r = JSON.parse(raw + decoder.decode());
  } catch {
    throw Error('Ответ сервиса не удалось прочитать.');
  }
  return parseAnswer(
    r.choices?.[0]?.message?.content ??
      r.message?.content ??
      r.content?.find?.((c) => c.type === 'text')?.text,
    input.task
  );
}
