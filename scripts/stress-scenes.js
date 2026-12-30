import { bits, frame } from '../lab/fixtures.js';
const width = 640;
// The projected diagonals intersect at the marker centre.
export function center([[x, y], [u, v], [a, b], [c, d]]) {
  const x1 = a - x,
    y1 = b - y,
    x2 = c - u,
    y2 = d - v;
  const s = ((u - x) * y2 - (v - y) * x2) / (x1 * y2 - y1 * x2);
  return [x + x1 * s, y + y1 * s];
}

// Five sub-exposures over one quarter of a frame, sampled symmetrically around ground truth.
export function fast(i, step) {
  const t = 1 + step * i;
  const samples = [-2, -1, 0, 1, 2].map((dt) => frame((t + (dt * step) / 16) % 120));
  const { gray, corners } = samples[2];
  for (let j = 0; j < gray.length; j++)
    gray[j] =
      (samples[0].gray[j] + samples[1].gray[j] + gray[j] + samples[3].gray[j] + samples[4].gray[j]) / 5;
  return { gray, truth: center(corners) };
}

// A palm with four fingers and a thumb. The detector only sees the resulting pixels.
export function hand(i, masked) {
  const { gray, corners } = frame(i / 2);
  const truth = center(corners);
  if (masked) {
    const [cx, cy] = truth.map(Math.round),
      tips = [-60, -78, -69, -46];
    for (let y = -100; y < 100; y++) {
      for (let x = -88; x < 72; x++) {
        const palm = (x / 63) ** 2 + ((y - 37) / 70) ** 2 < 1;
        const thumb = ((x + 56 + 0.54 * y) / 18) ** 2 + (y / 44) ** 2 < 1;
        const finger = Math.round((x + 44) / 29);
        const onFinger =
          finger >= 0 &&
          finger < 4 &&
          y <= 21 &&
          (x + 44 - 29 * finger) ** 2 + Math.max(0, tips[finger] - y) ** 2 < 13 ** 2;
        if (palm || thumb || onFinger) gray[(cy + y) * width + cx + x] = 155 + (x >> 2) - (y >> 3);
      }
    }
  }
  return { gray, truth, masked };
}

// An axis-aligned 96 px marker. Holding its centre on x=640 hides exactly 50%
// of the black square for four consecutive frames before reversing direction.
export function edge(i) {
  const { gray } = frame(120 + (i % 20));
  const x = Math.max(352, width - 24 * Math.max(0, 18 - i, i - 21));
  const y = 240;
  for (let v = -60; v < 60; v++) {
    for (let u = -60; u < 60 && x + u < width; u++) {
      const row = bits[Math.floor(v / 12) + 4];
      gray[(y + v) * width + x + u] = row?.[Math.floor(u / 12) + 4] === '1' ? 26 : 232;
    }
  }
  return { gray, truth: [x, y], masked: x + 48 > width, half: x === width };
}
