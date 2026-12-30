// Single-use loopback transport. No encoding, disk, audio, or remote listener.
// ACKs refer to upload, not pose completion or physical display.
import { spawn } from 'node:child_process';
import { WebSocketServer, WebSocket } from 'ws';
import { nativeBinary } from './zet-macos.mjs';

export const packetBytes = 32 + (1280 * 720 * 3) / 2;
export function frameReader(onFrame, size = packetBytes) {
  let packet,
    offset = 0;
  return (chunk) => {
    for (let i = 0; i < chunk.length;) {
      if (!offset) packet = Buffer.allocUnsafe(size);
      const n = Math.min(chunk.length - i, size - offset);
      chunk.copy(packet, offset, i, i + n);
      offset += n;
      i += n;
      if (offset === size) {
        onFrame(packet);
        offset = 0;
      }
    }
  };
}
export function latestFrame(send) {
  let waiting = 0,
    pending,
    last = 0;
  const stats = { received: 0, sent: 0, skipped: 0, acked: 0 };
  function transmit(packet) {
    waiting = packet.readUInt32LE();
    stats.sent++;
    send(packet);
  }
  function push(packet) {
    const seq = packet.readUInt32LE();
    if (seq <= last) throw Error('Out of order AVFoundation packet');
    last = seq;
    stats.received++;
    if (!waiting) return transmit(packet);
    if (pending) stats.skipped++;
    pending = packet;
  }
  function ack(seq) {
    if (!waiting || seq !== waiting) return false;
    stats.acked++;
    waiting = 0;
    if (pending) {
      const current = pending;
      pending = null;
      transmit(current);
    }
    return true;
  }
  return { push, ack, stats };
}

export async function attachAV(server, origin, id) {
  const binary = await nativeBinary();
  const wsServer = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 4 });
  let claimed = false,
    socket,
    child,
    finish,
    stopping = false;
  server.on('upgrade', (req, s, head) => {
    if (
      claimed ||
      stopping ||
      req.url !== '/nv12/' + id ||
      req.headers.origin !== origin ||
      req.headers.host !== new URL(origin).host
    )
      return s.destroy();
    wsServer.handleUpgrade(req, s, head, (ws) => {
      claimed = true;
      socket = ws;
      s.setNoDelay(true);
      let watchdog,
        out = '',
        issue;
      const queue = latestFrame((packet) => {
        if (packet.readUInt32LE() === 1)
          console.log('AVFoundation started · first NV12 packet', packet.length);
        ws.send(packet, { binary: true, compress: false }, (err) => {
          if (err) halt();
        });
        watchdog = setTimeout(halt, 3500);
      });
      function halt() {
        clearTimeout(watchdog);
        if (stopping) return;
        stopping = true;
        child?.kill('SIGTERM');
        if (ws.readyState === WebSocket.OPEN) ws.close();
      }
      ws.on('error', halt);
      ws.on('close', halt);
      ws.on('message', (bytes, binary) => {
        clearTimeout(watchdog);
        if (!binary || bytes.length !== 4 || !queue.ack(bytes.readUInt32LE())) halt();
      });
      child = spawn(binary, ['framed', '1280x720/420v', '30', '130'], {
        stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
      });
      console.log('AVFoundation starting · ZET 720p30');
      child.stdout.setEncoding('utf8').on('data', (s) => {
        out += s;
      });
      child.stderr.on('data', (s) => console.error('AVFoundation', s.toString().slice(0, 200)));
      child.on('error', (e) => {
        issue = e.message;
        halt();
      });
      const consume = frameReader((packet) => {
        if (!stopping && ws.readyState === WebSocket.OPEN) queue.push(packet);
      });
      child.stdio[3].on('data', (chunk) => {
        if (!stopping)
          try {
            consume(chunk);
          } catch (e) {
            issue = e.message;
            halt();
          }
      });
      finish = new Promise((resolve) =>
        child.once('close', (code) => {
          clearTimeout(watchdog);
          if (ws.readyState === WebSocket.OPEN) ws.close();
          const data = { code, ...queue.stats };
          try {
            const { pts, arrival, ...settings } = JSON.parse(out);
            Object.assign(data, settings, {
              frames: pts.length,
              fps: (1000 * (pts.length - 1)) / (pts.at(-1) - pts[0]),
            });
          } catch {
            issue ||= 'Нет показаний AVFoundation';
          }
          if (issue) data.error = issue;
          console.log('AVFoundation', data);
          resolve(data);
        })
      );
      socket.halt = halt;
    });
  });
  return async () => {
    socket?.halt();
    stopping = true;
    socket?.terminate();
    wsServer.close();
    return finish;
  };
}
