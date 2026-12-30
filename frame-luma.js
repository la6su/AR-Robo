// copyTo copies all planes in the native format. Consume only plane 0 for
// tracking and reuse both the backing store and the resize tables across frames.
const yuv = new Set(['NV12', 'I420', 'I420A', 'I422', 'I444']);
const packed = new Set(['BGRA', 'BGRX', 'RGBA', 'RGBX']);
function axis(source, target) {
  const pos = new Int32Array(target),
    frac = new Uint16Array(target);
  for (let i = 0; i < target; i++) {
    const center = Math.min(source - 1, Math.max(0, ((i + 0.5) * source) / target - 0.5));
    pos[i] = Math.min(source - 2, Math.floor(center));
    frac[i] = Math.round((center - pos[i]) * 256);
  }
  return { pos, frac };
}
const limited = Uint8Array.from({ length: 256 }, (_, i) =>
  Math.min(255, Math.max(0, Math.round(((i - 16) * 255) / 219)))
);

export function createFrameReader() {
  let scratch, tables, rejected;
  return async function read(frame, width, height, timings) {
    const fmt = frame?.format,
      rect = frame?.visibleRect;
    const raw = fmt === 'NV12' && frame.bytes instanceof Uint8Array;
    timings.format = fmt ?? null;
    if (
      !rect ||
      (!yuv.has(fmt) && !packed.has(fmt)) ||
      frame.rotation ||
      frame.flip ||
      rect.width !== frame.displayWidth ||
      rect.height !== frame.displayHeight ||
      rect.width < width ||
      rect.height < height ||
      width < 2 ||
      height < 2 ||
      (!raw && !frame.copyTo)
    )
      return null;
    const sw = rect.width,
      sh = rect.height;
    const key = [fmt, sw, sh, width, height].join('/');
    if (rejected === key) return null;
    try {
      const size = raw ? frame.bytes.byteLength : frame.allocationSize();
      if (!(size > 0 && size <= 48 * 1024 * 1024)) return null;
      if (raw && (sw % 2 || sh % 2 || size !== sw * sh * 1.5)) return null;
      if (!raw && (!scratch || scratch.length < size)) scratch = new Uint8Array(size);
      const storage = raw ? frame.bytes : scratch;
      const planes = raw
        ? [
            { offset: 0, stride: sw },
            { offset: sw * sh, stride: sw },
          ]
        : await frame.copyTo(storage);
      const { offset, stride } = planes[0];
      const isY = yuv.has(fmt),
        rowBytes = sw * (isY ? 1 : 4);
      if (
        !Number.isInteger(offset) ||
        offset < 0 ||
        !Number.isInteger(stride) ||
        stride < rowBytes ||
        offset + (sh - 1) * stride + rowBytes > size
      )
        throw new RangeError('Invalid VideoFrame layout');
      if (tables?.key !== key)
        tables = {
          key,
          x: axis(sw, width),
          y: axis(sh, height),
          gray: isY ? null : new Uint8Array(sw * sh),
        };
      const { x, y, gray } = tables;
      if (!isY) {
        const red = fmt[0] === 'B' ? 2 : 0,
          blue = 2 - red;
        for (let j = 0, d = 0; j < sh; j++) {
          for (let i = 0, s = offset + stride * j; i < sw; i++, s += 4)
            gray[d++] =
              (77 * storage[s + red] + 150 * storage[s + 1] + 29 * storage[s + blue] + 128) >> 8;
        }
      }
      const full = !isY || frame.colorSpace?.fullRange !== false;
      const src = gray || storage,
        pitch = gray ? sw : stride,
        base = gray ? 0 : offset;
      // Views are valid until the next read. The worker has one frame in flight.
      return {
        method: isY ? 'Y' : 'RGB',
        bytes: storage,
        planes,
        fmt,
        full,
        sw,
        sh,
        width,
        height,
        // Borrowed by sparse flow only until the next read. It copies a
        // small patch of samples, never a second full-resolution plane.
        plane: { src, pitch, base, sw, sh, width, height },
        write(area, out, ptr) {
          const end = area.x + area.w;
          for (let j = area.y; j < area.y + area.h; j++) {
            const start = base + y.pos[j] * pitch,
              fy = y.frac[j];
            for (let i = area.x; i < end; i++) {
              const a = start + x.pos[i],
                b = a + pitch,
                fx = x.frac[i];
              const top = src[a] * (256 - fx) + src[a + 1] * fx;
              const bottom = src[b] * (256 - fx) + src[b + 1] * fx;
              const v = (top * (256 - fy) + bottom * fy + 32768) >> 16;
              out[ptr++] = full ? v : limited[v];
            }
          }
        },
      };
    } catch (e) {
      rejected = key;
      timings.copyError = e.name;
      return null;
    }
  };
}
