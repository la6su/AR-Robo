// Local optical bench only. Both observations are from the same camera exposure.
// Do not use decoded poses, commanded motion, DOM positions or WebGL readback here.
// A synchronous GPU readback would put the old stall back into the fast
// path. Reconstruct only the sparse optical samples from the same copy.
function samples(frame, x, y, w, h) {
  const { bytes, planes, fmt, full, sw, sh, width, height } = frame;
  const pixels = new Uint8ClampedArray(w * h * 4);
  const packed = frame.method === 'RGB',
    nv = fmt === 'NV12',
    blue = fmt[0] === 'B' ? 0 : 2;
  const [p, u, v] = planes;
  for (let j = 0; j < h; j += 2) {
    const row = Math.floor(((y + j + 0.5) * sh) / height);
    const uvRow = fmt === 'I444' || fmt === 'I422' ? row : row >> 1;
    for (let i = 0, k = j * w * 4; i < w; i += 2, k += 8) {
      const col = Math.floor(((x + i + 0.5) * sw) / width);
      const idx = p.offset + row * p.stride;
      if (packed) {
        pixels[k] = bytes[idx + 4 * col + 2 - blue];
        pixels[k + 1] = bytes[idx + 4 * col + 1];
        pixels[k + 2] = bytes[idx + 4 * col + blue];
        continue;
      }
      const uvCol = fmt === 'I444' ? col : col >> 1;
      const a = u.offset + u.stride * uvRow + uvCol * (nv ? 2 : 1);
      const b = nv ? a + 1 : v.offset + v.stride * uvRow + uvCol;
      const l = full ? bytes[idx + col] : ((bytes[idx + col] - 16) * 255) / 219;
      const cb = (bytes[a] - 128) * (full ? 1 : 255 / 224),
        cr = (bytes[b] - 128) * (full ? 1 : 255 / 224);
      pixels[k] = l + 1.402 * cr;
      pixels[k + 1] = l - 0.344 * cb - 0.714 * cr;
      pixels[k + 2] = l + 1.772 * cb;
    }
  }
  return pixels;
}
export function observeScreen(ctx, regions, frame) {
  return regions.map(({ x, y, w, h }) => {
    const pixels = frame ? samples(frame, x, y, w, h) : ctx.getImageData(x, y, w, h).data;
    let mass = 0,
      sx = 0,
      sy = 0,
      cyan = 0,
      cx = 0,
      red = 0,
      rx = 0,
      teal = 0,
      green = 0,
      tx = 0;
    for (let j = 0, k = 0; j < h; j += 2) {
      k = 4 * j * w;
      for (let i = 0; i < w; i += 2, k += 8) {
        const r = pixels[k],
          g = pixels[k + 1],
          b = pixels[k + 2];
        const weight = Math.max(0, r + 2 * g + b - 220);
        mass += weight;
        sx += weight * i;
        sy += weight * j;
        const tint = Math.max(0, Math.min(g, b) - r - 18);
        cyan += tint;
        cx += tint * i;
        if (regions[0].layers) {
          const c = Math.max(0, Math.min(g, b) - r - 42);
          teal += c;
          tx += i * c;
          // Two colored marks on the quiet margins of the source tag.
          // Ignore the central band containing the ray's pink cheeks.
          if (Math.abs(j / h - 0.5) > 0.22) {
            // The preview has passed through the screen and camera twice.
            // Retain the dimmer chroma, particularly during a split exposure.
            const s = Math.max(0, r - Math.max(g, b) - 19);
            if (regions[0].sweep) green += Math.max(0, g - Math.max(r, b) - 28);
            red += s;
            rx += i * s;
          }
        }
      }
    }
    const round = (n) => Math.round(n * 1000) / 1000;
    return {
      x: mass ? round(x + sx / mass) : null,
      y: mass ? round(y + sy / mass) : null,
      mass: round(mass / (w * h)),
      cyan: round(cyan / (w * h)),
      colorX: cyan ? round(x + cx / cyan) : null,
      ...(regions[0].sweep ? { green: round(green / (w * h)) } : {}),
      ...(regions[0].layers
        ? {
            redX: red ? round(x + rx / red) : null,
            red: round(red / (w * h)),
            tealX: teal ? round(x + tx / teal) : null,
            teal: round(teal / (w * h)),
          }
        : {}),
    };
  });
}
