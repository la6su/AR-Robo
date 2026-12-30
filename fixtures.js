// AprilTag 3.4.5, apriltag_to_image(tag36h11_create(), 0), minus the white margin.
// 1 is black. The printed side and ground-truth corners refer to this 8×8 square.
export const bits = [
  '11111111',
  '10010101',
  '11000101',
  '11001111',
  '10101111',
  '11010011',
  '11110111',
  '11111111',
];

const width = 640,
  height = 480;
const paper = bits
  .join('')
  .split('')
  .map((bit) => (bit === '1' ? 26 : 232));

function background(index) {
  const gray = new Uint8Array(width * height);
  let state = index + 1;
  for (let y = 0, i = 0; y < height; y++) {
    for (let x = 0; x < width; x++, i++) {
      state = (Math.imul(state, 1664525) + 1013904223) | 0;
      const u = (x + (y >> 4) + index) % 117,
        v = (y + (index >> 1)) % 83;
      const shade =
        u < 3 || v < 3
          ? 73
          : u > 20 && u < 69 && v > 17 && v < 66
            ? u < 25 || v < 22 || u > 64 || v > 61
              ? 45
              : 187
            : 126;
      gray[i] = shade + (x >> 4) + (state >> 28);
    }
  }
  return gray;
}

// 120 projected views followed by 20 negatives. Coordinates start at the outer
// edge of pixel (0,0), so its centre is (0.5, 0.5) as in AprilTag's detector.
export function frame(index, size = 96) {
  const gray = background(index);
  if (index >= 120) return { gray, width, height, corners: [], expected: false };

  const { cos, sin } = Math;
  const t = (index * Math.PI) / 60;
  const side = Math.min(200, size * (1 + 0.09 * sin(3 * t)));
  const cx = 320 + Math.min(144, 310 - side) * sin(t);
  const cy = 240 + Math.min(85, 230 - side) * sin(2 * t + 0.3);
  const yaw = 0.64 * sin(t * 2),
    pitch = 0.39 * cos(t * 3),
    roll = 0.71 * sin(t + 0.6);

  // Rotated plane seen by a pinhole camera with f = 550 px. For an offset
  // (u,v) from the marker centre, (x,y) = (a*u+b*v,c*u+d*v)/(1+p*u+q*v).
  const p = -sin(yaw) / 550,
    q = (cos(yaw) * sin(pitch)) / 550;
  const a = cos(roll) * cos(yaw) - (cx - 320) * p;
  const b = cos(roll) * sin(yaw) * sin(pitch) - sin(roll) * cos(pitch) - (cx - 320) * q;
  const c = sin(roll) * cos(yaw) - (cy - 240) * p;
  const d = sin(roll) * sin(yaw) * sin(pitch) + cos(roll) * cos(pitch) - (cy - 240) * q;
  const corners = [
    [-1, -1],
    [1, -1],
    [1, 1],
    [-1, 1],
  ].map(([u, v]) => {
    const scale = 1 / (2 / side + p * u + q * v);
    return [cx + scale * (a * u + b * v), cy + scale * (c * u + d * v)];
  });

  // Inverse mapping, one white cell of margin and four samples per pixel
  // spread horizontally for mild, varying motion blur.
  const det = a * d - b * c,
    dx = q * c - p * d,
    dy = p * b - q * a;
  const blur = 0.35 + 0.5 * cos(t) ** 2;
  const scale = 8 / side;
  function sample(x, y, bg) {
    const k = scale / (det + x * dx + y * dy);
    const u = (d * x - b * y) * k + 4,
      v = (a * y - c * x) * k + 4;
    if (u < -1 || u >= 9 || v < -1 || v >= 9) return bg;
    if (u < 0 || u >= 8 || v < 0 || v >= 8) return 232;
    return paper[(v | 0) * 8 + (u | 0)];
  }
  const r = Math.ceil(1.12 * side + 2);
  for (let j = Math.max(0, Math.floor(cy - r)); j < Math.min(height, cy + r); j++) {
    for (let i = Math.max(0, Math.floor(cx - r)); i < Math.min(width, cx + r); i++) {
      const x = i + 0.5 - cx,
        y = j + 0.5 - cy,
        pos = j * width + i;
      const bg = gray[pos];
      const sum =
        sample(x - blur, y - 0.24, bg) +
        sample(x + blur, y + 0.24, bg) +
        sample(x - blur / 3, y + 0.24, bg) +
        sample(x + blur / 3, y - 0.24, bg);
      if (sum !== 4 * bg) gray[pos] = sum / 4 + (bg & 15) - 7;
    }
  }
  return { gray, width, height, corners, expected: true };
}
