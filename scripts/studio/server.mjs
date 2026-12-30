// Desktop-only bridge: fixed known destinations or one endpoint configured by the operator.
import { createServer } from 'node:http';
import fs from 'node:fs';
import { resolve, extname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { providers, generate, normalizeEndpoint } from '../../src/studio/protocol.js';
import { runSSH, sshProfile } from './ssh.mjs';
const ssh = sshProfile(process.env);
let inFlight = false;
const root = fs.realpathSync(fileURLToPath(new URL('../../lab', import.meta.url)));
const port = Number(process.env.PORT || 8079),
  origins = ['localhost', '127.0.0.1'].map((h) => h + ':' + port);
const env = {
  openai: 'OPENAI_API_KEY',
  gemini: 'GEMINI_API_KEY',
  anthropic: 'ANTHROPIC_API_KEY',
  openrouter: 'OPENROUTER_API_KEY',
  custom: 'LUMO_API_KEY',
};
const custom = process.env.LUMO_BASE_URL ? normalizeEndpoint(process.env.LUMO_BASE_URL) : null;
const configured = Object.keys(env).filter((k) => !!process.env[env[k]] && (k !== 'custom' || custom));
const mime = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.glb': 'model/gltf-binary',
  '.wasm': 'application/wasm',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.json': 'application/json',
};
const server = createServer(async (req, res) => {
  const send = (code, message) => {
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(message));
  };
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Permissions-Policy', 'camera=(self), microphone=()');
  if (!origins.includes(req.headers.host)) return send(403, {});
  try {
    const path = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
    if (path === '/api/lumo/config' && req.method === 'GET')
      return send(200, {
        configured,
        custom,
        model: process.env.LUMO_MODEL || '',
        ssh: ssh?.model ?? null,
      });
    if ((path === '/api/lumo/create' || path === '/api/lumo/ssh') && req.method === 'POST') {
      if (
        req.headers.origin !== 'http://' + req.headers.host ||
        req.headers['content-type'] !== 'application/json'
      )
        return send(403, { error: 'Запрос разрешён только из локальной студии.' });
      let content = '',
        n = 0;
      req.setEncoding('utf8');
      for await (const chunk of req) {
        n += Buffer.byteLength(chunk);
        if (n > 2300000) return send(413, { error: 'Слишком большой запрос.' });
        content += chunk;
      }
      const input = JSON.parse(content),
        p = input?.provider;
      if (p === 'ssh' || path === '/api/lumo/ssh') {
        const probe = path === '/api/lumo/ssh';
        if (!ssh || (!probe && input.model !== ssh.model))
          return send(403, { error: 'Профиль SSH не подключён.' });
        if (inFlight) return send(409, { error: 'Студия уже ждёт ответа сервера.' });
        inFlight = true;
        const controller = new AbortController();
        res.on('close', () => controller.abort());
        try {
          const data = await runSSH(ssh, probe ? null : input, controller.signal);
          if (!probe) {
            res.setHeader('X-Lumo-Model', ssh.model);
            res.setHeader('X-Lumo-Tokens', JSON.stringify(data.tokens));
          }
          return send(200, probe ? data : data.design);
        } catch (e) {
          return send(503, { error: e.message });
        } finally {
          inFlight = false;
        }
      }
      if (
        !Object.hasOwn(providers, p) ||
        (p === 'custom' && (!custom || normalizeEndpoint(input.url) !== custom))
      )
        return send(400, { error: 'Сервис не настроен на этом сервере.' });
      if (p === 'custom') input.url = custom;
      if (typeof input.key !== 'string' || input.key.length > 4100)
        return send(400, { error: 'Проверьте ключ.' });
      if (!input.key && configured.includes(p)) input.key = process.env[env[p]];
      const controller = new AbortController();
      res.once('close', () => controller.abort());
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(150000)]);
      try {
        return send(200, await generate(input, signal));
      } catch (e) {
        return send(422, {
          error: signal.aborted
            ? 'Сервис не успел ответить.'
            : e instanceof TypeError
              ? 'Нет связи с провайдером. Проверьте запуск сервера модели и его адрес.'
              : e.message,
        });
      }
    }
    if (!['GET', 'HEAD'].includes(req.method)) return send(405, {});
    let file = resolve(root, '.' + path);
    if (!file.startsWith(root + sep) && file !== root) return send(404, {});
    if (fs.statSync(file).isDirectory()) {
      if (!path.endsWith('/')) {
        res.writeHead(308, { Location: encodeURI(path + '/') });
        return res.end();
      }
      file = resolve(file, 'index.html');
    }
    file = fs.realpathSync(file);
    if (!file.startsWith(root + sep) || !fs.statSync(file).isFile()) return send(404, {});
    res.writeHead(200, {
      'Content-Type': mime[extname(file)] || 'application/octet-stream',
      'Content-Length': fs.statSync(file).size,
    });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(file)
      .on('error', () => res.destroy())
      .pipe(res);
  } catch {
    if (!res.headersSent) send(404, { error: 'Проверьте адрес и запрос.' });
    else res.end();
  }
});
server.listen(port, '127.0.0.1', () => console.log('Lumo · http://127.0.0.1:' + port + '/studio/'));
