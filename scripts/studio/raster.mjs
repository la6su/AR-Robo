import { bits } from '../../lab/fixtures.js';

// Rasterize just the ideal ID 0, using the four measured ZET corners to construct
// a projective transform. No recorded camera pixels are involved.
export function raster(corners, width, height) {
  const [p3, p2, p1, p0] = corners;
  const diff = (p, q) => [p[0] - q[0], p[1] - q[1]];
  const [dx1, dy1] = diff(p1, p2),
    [dx2, dy2] = diff(p3, p2),
    [dx3, dy3] = diff(diff(p0, p1), diff(p3, p2));
  const det = dx1 * dy2 - dx2 * dy1;
  const g = (dx3 * dy2 - dx2 * dy3) / det,
    h = (dx1 * dy3 - dx3 * dy1) / det;
  const a = p1[0] * (1 + g) - p0[0],
    b = p3[0] * (1 + h) - p0[0],
    d = p1[1] * (1 + g) - p0[1],
    e = p3[1] * (1 + h) - p0[1];
  const gray = new Uint8Array(width * height).fill(240);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const X = x + 0.5,
        Y = y + 0.5,
        A = a - g * X,
        B = b - h * X,
        C = X - p0[0],
        D = d - g * Y,
        E = e - h * Y,
        F = Y - p0[1],
        k = 8 / (A * E - B * D);
      const u = Math.floor(k * (C * E - B * F)),
        v = Math.floor(k * (A * F - D * C));
      if (bits[v]?.[u] === '1') gray[width * y + x] = 18;
    }
  return gray;
}
