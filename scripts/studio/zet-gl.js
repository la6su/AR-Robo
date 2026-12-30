// Fixed 720p / 420v. The textures are persistent. Draw immediately on delivery,
// without a video element, Canvas2D, GPU readback or a second animation clock.
const W = 1280,
  H = 720,
  Y = W * H;
export function createPreview(canvas) {
  canvas.width = W;
  canvas.height = H;
  const gl = canvas.getContext('webgl2', {
    alpha: false,
    antialias: false,
    depth: false,
    stencil: false,
    desynchronized: true,
  });
  if (!gl) throw Error('Нет WebGL2 для NV12');
  const program = gl.createProgram();
  function shader(type, source) {
    const s = gl.createShader(type);
    gl.shaderSource(s, source);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw Error(gl.getShaderInfoLog(s));
    gl.attachShader(program, s);
    gl.deleteShader(s);
  }
  shader(
    gl.VERTEX_SHADER,
    `#version 300 es
    out vec2 uv;
    void main() {
      vec2 p=vec2((gl_VertexID<<1)&2,gl_VertexID&2);
      uv=vec2(p.x,1.-p.y);
      gl_Position=vec4(2.*p-1.,0.,1.);
    }`
  );
  shader(
    gl.FRAGMENT_SHADER,
    `#version 300 es
    precision highp float;
    uniform sampler2D luma;
    uniform sampler2D chroma;
    uniform bool rec709;
    in vec2 uv;
    out vec4 pixel;
    void main(){
      float y=(texture(luma,uv).r*255.-16.)/219.;
      vec2 c=(texture(chroma,uv).rg*255.-128.)/224.;
      vec3 rgb=rec709
        ? vec3(1.5748*c.y,-0.187324*c.x-0.468124*c.y,1.8556*c.x)
        : vec3(1.402*c.y,-0.344136*c.x-0.714136*c.y,1.772*c.x);
      pixel=vec4(y+rgb,1.);
    }`
  );
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw Error(gl.getProgramInfoLog(program));
  gl.useProgram(program);
  const rec = gl.getUniformLocation(program, 'rec709');
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
  const textures = ['luma', 'chroma'].map((name, i) => {
    const t = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0 + i);
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texStorage2D(gl.TEXTURE_2D, 1, i ? gl.RG8 : gl.R8, W / (i + 1), H / (i + 1));
    for (const mode of [gl.TEXTURE_MAG_FILTER, gl.TEXTURE_MIN_FILTER])
      gl.texParameteri(gl.TEXTURE_2D, mode, gl.LINEAR);
    for (const axis of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T])
      gl.texParameteri(gl.TEXTURE_2D, axis, gl.CLAMP_TO_EDGE);
    gl.uniform1i(gl.getUniformLocation(program, name), i);
    return t;
  });
  let first = true;
  return {
    desynchronized: gl.getContextAttributes().desynchronized === true,
    draw(bytes, matrix) {
      gl.activeTexture(gl.TEXTURE0);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, W, H, gl.RED, gl.UNSIGNED_BYTE, bytes, 0);
      gl.activeTexture(gl.TEXTURE1);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, W / 2, H / 2, gl.RG, gl.UNSIGNED_BYTE, bytes, Y);
      gl.uniform1i(rec, matrix === 709 ? 1 : 0);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.flush();
      if (first && gl.getError() !== gl.NO_ERROR) throw Error('Ошибка вывода NV12');
      first = false;
    },
    close() {
      for (const t of textures) gl.deleteTexture(t);
      gl.deleteProgram(program);
    },
  };
}

export function createAV(canvas, token, send, fail) {
  const renderer = createPreview(canvas);
  let ws,
    busy = false,
    latest,
    stopped = false,
    lastPTS = -Infinity,
    lastSeq = 0;
  const stats = { frames: 0, skipped: 0, desynchronized: renderer.desynchronized };
  const stop = () => {
    if (stopped) return;
    stopped = true;
    latest = null;
    ws?.close();
    renderer.close();
  };
  function abort(reason) {
    if (stopped) return;
    stop();
    fail(reason);
  }
  function submit(frame) {
    busy = true;
    send(frame, frame.arrival, frame.pts, 'av', frame.seq, frame.arrival);
  }
  function receive({ data }) {
    if (stopped) return;
    const arrival = performance.now();
    const bridgeMs = performance.timeOrigin + arrival;
    try {
      if (!(data instanceof ArrayBuffer) || data.byteLength !== 32 + Y * 1.5)
        throw Error('Размер кадра ZET');
      const header = new DataView(data);
      const seq = header.getUint32(0, true),
        matrix = header.getUint32(4, true),
        pts = header.getFloat64(8, true),
        host = header.getFloat64(16, true),
        stamp = header.getFloat64(24, true);
      if (!(seq > lastSeq && pts > lastPTS && Number.isFinite(pts) && [601, 709].includes(matrix)))
        throw Error('Неверные метки времени AVFoundation');
      lastSeq = seq;
      lastPTS = pts;
      stats.frames++;
      const bytes = new Uint8Array(data, 32);
      renderer.draw(bytes, matrix);
      const frame = {
        format: 'NV12',
        visibleRect: { width: W, height: H },
        displayWidth: W,
        displayHeight: H,
        colorSpace: { fullRange: false },
        bytes,
        seq,
        pts,
        arrival,
        av: {
          bridgeMs: bridgeMs - stamp,
          uploadMs: performance.now() - arrival,
          hostMinusPts: host - pts,
          matrix,
        },
      };
      if (busy) {
        if (latest) stats.skipped++;
        latest = frame;
      } else submit(frame);
      if (!stopped) ws.send(new Uint32Array([seq]));
    } catch (e) {
      abort(e.message);
    }
  }
  return {
    label: 'ZET USB WEBCAM · AVFoundation',
    getSettings: () => ({ width: W, height: H, frameRate: 30 }),
    get readyState() {
      return stopped ? 'ended' : 'live';
    },
    stats,
    start() {
      ws = new WebSocket('ws://127.0.0.1:8086/nv12/' + token);
      ws.binaryType = 'arraybuffer';
      ws.onmessage = receive;
      ws.onerror = () => abort('Нет локального соединения с ZET');
      ws.onclose = () => abort('Остановлен поток AVFoundation');
      canvas.addEventListener('webglcontextlost', () => abort('Потерян контекст видеофона'), {
        once: true,
      });
    },
    ready() {
      busy = false;
      if (stopped || !latest) return;
      const frame = latest;
      latest = null;
      submit(frame);
    },
    stop,
    fallback: () => abort('Ошибка передачи NV12'),
  };
}
