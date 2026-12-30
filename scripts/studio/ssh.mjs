// An optional SSH connection. Only operator settings form the remote command.
// The image and prompt travel over stdin after both readiness checks.
import { spawn } from 'node:child_process';
import { requestFor, parseAnswer } from '../../src/studio/protocol.js';

const args = ['-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', '-o', 'ClearAllForwardings=yes'];
const permit = 'printf \'\\n__LUMO__\\n\' && read -r -t 12 answer && test "$answer" = go';
const busy = 'Сервер занят. Повторите попытку позже.';
const offline = 'Нет связи с моделью. Проверьте подключение к серверу.';

export function sshProfile(env) {
  const host = env.LUMO_SSH_HOST;
  if (!host) return null;
  const model = env.LUMO_MODEL;
  const port = Number(env.LUMO_SSH_PORT);
  const service = env.LUMO_SSH_SERVICE;
  const gate = env.LUMO_SSH_GATE;
  const key = env.LUMO_SSH_KEY_FILE;
  const lockFile = env.LUMO_SSH_LOCK_FILE;
  const relative = (path) =>
    typeof path === 'string' &&
    path.split('/').every((part) => /^[\w.-]+$/.test(part) && part !== '.' && part !== '..');
  if (
    !/^[\w][\w.-]*$/.test(host) ||
    !model ||
    model.length > 160 ||
    !/^[\x21-\x7e]+$/.test(model) ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535 ||
    !service ||
    !gate?.trim() ||
    !relative(key) ||
    !relative(lockFile)
  )
    throw Error('Проверьте настройки SSH в .env.');
  const url = 'http://127.0.0.1:' + port;
  return {
    host,
    model,
    service,
    // Trusted shell command defined by the administrator, never supplied by a client.
    status: '( set -o pipefail; ' + gate + ' )',
    health: 'curl -q --noproxy "*" -fsS --max-time 4 ' + url + '/health',
    lock: 'exec 9<"$HOME/' + lockFile + '" && flock -n -E 75 9',
    post: `exec curl -q --noproxy "*" --max-time 135 -sS -H 'Content-Type: application/json' -H @<(/usr/bin/jq -er '"Authorization: Bearer " + .api_key' "$HOME/${key}") --data-binary @- -w '\\n%{http_code}' ${url}/v1/chat/completions`,
  };
}

export function checkGate(data) {
  if (data?.allowed !== true) throw Error(busy);
  if (data.active !== true) throw Error('Модель выключена.');
}

export function checkHealth(h, { model, service }) {
  if (h?.status !== 'ok' || h.loaded !== true || h.service !== service || h.model !== model)
    throw Error('Выбранная модель ещё не готова.');
}

export function payload({ prompt, image, task }, model) {
  const { body } = requestFor({
    provider: 'custom',
    model,
    url: 'http://127.0.0.1/v1',
    prompt,
    image,
    task,
  });
  if (image && task !== 'rig')
    body.messages[0].content +=
      ' Use the visible silhouette and palette of the supplied drawing. Describe the actual object, preserving its orientation, colors, distinct markings, and number of features. Attach all parts to the body, place facial features on the front surface, and keep the figure centered. Output compact JSON with no comments.';
  return {
    ...body,
    temperature: task === 'rig' ? 0 : 0.15,
    max_tokens: 4800,
    chat_template_kwargs: { enable_thinking: false },
  };
}
export function decodeCompletion(text, task, model) {
  const idx = text.lastIndexOf('\n');
  if (text.slice(idx + 1) !== '200') throw Error('Сервер отклонил запрос. Проверьте доступ к модели.');
  const result = JSON.parse(text.slice(0, idx));
  if (result.model && result.model !== model) throw Error('Изменилась модель на сервере.');
  if (result.choices?.[0]?.finish_reason === 'length')
    throw Error('Модель не закончила описание. Попробуйте более простую форму.');
  const design = parseAnswer(result.choices?.[0]?.message?.content, task);
  return {
    design,
    tokens: { input: result.usage?.prompt_tokens, output: result.usage?.completion_tokens },
  };
}
export async function runSSH(profile, input = null, signal, launch = spawn) {
  const { host, model, lock, status, health, post } = profile;
  const request = input ? JSON.stringify(payload(input, model)) : null;
  const command = request
    ? [lock, status, permit, health, permit, post].join(' && ')
    : [status, permit, health].join(' && ');
  const child = launch('/usr/bin/ssh', [...args, host, command], {
    stdio: ['pipe', 'pipe', 'ignore'],
    timeout: request ? 149000 : 13000,
    signal,
  });
  child.stdin.on('error', () => {});
  const close = new Promise((resolve) => {
    child.once('error', () => resolve(-1));
    child.once('close', (code) => resolve(code));
  });
  const separator = '\n__LUMO__\n';
  let buf = '',
    phase = 0;
  try {
    child.stdout.setEncoding('utf8');
    for await (const data of child.stdout) {
      buf += data;
      if (buf.length > 600000) throw Error('Ответ сервера слишком большой.');
      if (phase < 2 && buf.includes(separator)) {
        const pos = buf.indexOf(separator);
        const value = JSON.parse(buf.slice(0, pos));
        buf = buf.slice(pos + separator.length);
        if (phase === 0) {
          checkGate(value);
          phase = 1;
          child.stdin.write('go\n');
        } else {
          checkHealth(value, profile);
          phase = 2;
          child.stdin.end('go\n' + request);
        }
      }
    }
    const code = await close;
    if (code === 75) throw Error(busy);
    if (code !== 0 || phase !== (request ? 2 : 1))
      throw Error(
        phase === 2 ? 'Нет ответа от сервера. Проверьте состояние модели перед повтором.' : offline
      );
    if (!request) {
      checkHealth(JSON.parse(buf), profile);
      return { ready: true, model };
    }
    return decodeCompletion(buf, input.task, model);
  } catch (e) {
    if (e instanceof SyntaxError || e.code || signal?.aborted) throw Error(offline);
    throw e;
  } finally {
    child.stdin.end();
    if (child.exitCode === null && !child.killed) child.kill();
  }
}
