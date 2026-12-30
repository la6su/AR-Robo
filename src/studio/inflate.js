// Canvas -> bounded triangular surface. No inference, remote requests or file I/O.
// Flood only the connected paper outside the drawing. Enclosed white faces stay white.
export function silhouette(pixels, width, height) {
  const n = width * height;
  if (n > 2048 * 2048 || width < 8 || height < 8 || pixels.length !== n * 4)
    throw Error('Не удалось прочитать рисунок.');
  const outside = new Uint8Array(n),
    queue = new Int32Array(n);
  const bg = [0, 1, 2].map(
    (c) => [0, width - 1, n - width, n - 1].map((i) => pixels[4 * i + c]).sort((a, b) => a - b)[1]
  );
  let start = 0,
    end = 0;
  function flood(i) {
    if (outside[i]) return;
    const k = 4 * i;
    if (
      pixels[k + 3] > 35 &&
      Math.max(
        Math.abs(pixels[k] - bg[0]),
        Math.abs(pixels[k + 1] - bg[1]),
        Math.abs(pixels[k + 2] - bg[2])
      ) > 32
    )
      return;
    outside[i] = 1;
    queue[end++] = i;
  }
  for (let x = 0; x < width; x++) {
    flood(x);
    flood(n - 1 - x);
  }
  for (let y = 0; y < height; y++) {
    flood(y * width);
    flood((y + 1) * width - 1);
  }
  while (start < end) {
    const i = queue[start++],
      x = i % width;
    if (i >= width) flood(i - width);
    if (i + width < n) flood(i + width);
    if (x) flood(i - 1);
    if (x + 1 < width) flood(i + 1);
  }
  if (n - end < Math.max(20, n * 0.001))
    throw Error('Нарисуйте фигуру покрупнее или добавьте рисунок на ровном фоне.');
  if (end < n * 0.018) throw Error('Оставьте вокруг рисунка немного свободного места.');
  let x0 = width,
    y0 = height,
    x1 = 0,
    y1 = 0;
  const counts = new Uint32Array(4096);
  let best = 0,
    tone = [154, 140, 237];
  for (let i = 0; i < n; i++)
    if (!outside[i]) {
      const x = i % width,
        y = Math.floor(i / width),
        k = 4 * i;
      x0 = Math.min(x0, x);
      y0 = Math.min(y0, y);
      x1 = Math.max(x1, x);
      y1 = Math.max(y1, y);
      const r = pixels[k],
        g = pixels[k + 1],
        b = pixels[k + 2];
      const bin = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
      const sat = Math.max(r, g, b) - Math.min(r, g, b);
      const score = ++counts[bin] * (sat > 35 ? 4 : 1);
      if (score > best) {
        best = score;
        tone = [r, g, b];
      }
    }
  // Dilate edge colours into the texture gutter so a thin white fringe cannot
  // leak into the silhouette during interpolation or mipmap sampling.
  const rgb = pixels.slice(),
    seen = outside.slice();
  // Ignore partially covered paper pixels as sources of gutter colour.
  for (let i = 0; i < n; i++)
    if (!outside[i] && (outside[i - 1] || outside[i + 1] || outside[i - width] || outside[i + width])) {
      const k = 4 * i;
      if (
        Math.max(
          Math.abs(pixels[k] - bg[0]),
          Math.abs(pixels[k + 1] - bg[1]),
          Math.abs(pixels[k + 2] - bg[2])
        ) < 108
      )
        seen[i] = 1;
    }
  start = end = 0;
  for (let i = 0; i < n; i++)
    if (!seen[i] && (seen[i - 1] || seen[i + 1] || seen[i - width] || seen[i + width])) queue[end++] = i;
  for (let step = 0; step < 12; step++) {
    const stop = end;
    while (start < stop) {
      const i = queue[start++];
      for (const j of [i - width, i + width, i - 1, i + 1])
        if (seen[j]) {
          seen[j] = 0;
          queue[end++] = j;
          for (let c = 0; c < 4; c++) rgb[4 * j + c] = rgb[4 * i + c];
        }
    }
  }
  return { outside, width, height, x0, y0, x1, y1, tone, rgb };
}

// Solve -Laplacian(u)=4 on the silhouette with zero boundary conditions.
// A circle has u=r^2-x^2-y^2, so the two sheets +/-sqrt(u) form a sphere.
// Thin appendages inflate less than broad regions without a hand-authored profile.
export function inflate(mask, depth = 0.82, resolution = 144) {
  const { width, height, outside, x0, x1, y0, y1 } = mask;
  const cell = Math.max(x1 - x0 + 1, y1 - y0 + 1) / resolution;
  const nx = Math.ceil((x1 - x0 + 1) / cell) + 4,
    ny = Math.ceil((y1 - y0 + 1) / cell) + 4;
  const inside = new Uint8Array(nx * ny),
    field = new Float32Array(nx * ny),
    live = [];
  for (let y = 2; y < ny - 2; y++)
    for (let x = 2; x < nx - 2; x++) {
      let hits = 0;
      for (const dy of [0.18, 0.5, 0.82])
        for (const dx of [0.18, 0.5, 0.82]) {
          const px = Math.floor(x0 + (x - 2 + dx) * cell),
            py = Math.floor(y0 + (y - 2 + dy) * cell);
          if (px < width && py < height && !outside[px + py * width]) hits++;
        }
      const i = y * nx + x;
      if (hits >= 3) {
        inside[i] = 1;
        live.push(i);
      }
    }
  if (live.length < 30) throw Error('Контур слишком тонкий. Обведите его широкой кистью.');
  for (let step = 0; step < 155; step++) {
    let change = 0;
    for (const i of live) {
      const next = 0.25 * (field[i - 1] + field[i + 1] + field[i - nx] + field[i + nx]) + 1;
      const diff = next - field[i];
      field[i] += 1.86 * diff;
      change = Math.max(change, Math.abs(diff));
    }
    if (change < 0.01) break;
  }
  const pos = [],
    uv = [],
    front = [],
    rear = [],
    edge = new Map();
  const index = new Int32Array(nx * ny);
  const unit = 3.55 / resolution;
  function vertex(x, y, z) {
    const id = pos.length / 3;
    pos.push((x - (nx - 1) * 0.5) * unit, (ny - 2.5 - y) * unit, z);
    uv.push((x0 + (x - 1.5) * cell) / width, 1 - (y0 + (y - 1.5) * cell) / height);
    return id;
  }
  for (const i of live) {
    const x = i % nx,
      y = Math.floor(i / nx);
    const z = unit * depth * Math.sqrt(Math.max(0.1, field[i]));
    index[i] = vertex(x, y, z);
    vertex(x, y, -z);
  }
  // Clip each grid triangle at the half-cell contour. Adjacent triangles and
  // the two surfaces share the same rim vertices, including diagonal edges.
  function midpoint(i, j) {
    const key = Math.min(i, j) * inside.length + Math.max(i, j);
    let id = edge.get(key);
    if (id === undefined) {
      id = vertex(((i % nx) + (j % nx)) * 0.5, (Math.floor(i / nx) + Math.floor(j / nx)) * 0.5, 0);
      edge.set(key, id);
    }
    return id;
  }
  const rimStart = pos.length / 3;
  const back = (i) => (i >= rimStart ? i : i + 1);
  function triangle(a, b, c) {
    if (!inside[a] && !inside[b] && !inside[c]) return;
    const loop = [];
    let i = c;
    for (const j of [a, b, c]) {
      if (inside[i] !== inside[j]) loop.push(midpoint(i, j));
      if (inside[j]) loop.push(index[j]);
      i = j;
    }
    for (let k = 2; k < loop.length; k++) {
      front.push(loop[0], loop[k - 1], loop[k]);
      rear.push(back(loop[0]), back(loop[k]), back(loop[k - 1]));
    }
  }
  for (let y = 0; y < ny - 1; y++)
    for (let x = 0; x < nx - 1; x++) {
      const i = x + y * nx;
      triangle(i, i + nx, i + 1);
      triangle(i + nx, i + nx + 1, i + 1);
    }
  // Relax jagged half-cell boundaries and smooth the transition into the sides.
  const tris = front.concat(rear),
    degree = new Uint8Array(pos.length / 3);
  const sum = new Float32Array(pos.length);
  for (const v of tris) degree[v]++;
  for (let it = 0; it < 10; it++) {
    sum.fill(0);
    for (let k = 0; k < tris.length; k++) {
      const v = tris[k] * 3,
        j = tris[k % 3 === 2 ? k - 2 : k + 1] * 3;
      sum[v] += pos[j];
      sum[v + 1] += pos[j + 1];
      sum[v + 2] += pos[j + 2];
    }
    for (let k = 0; k < pos.length; k++) pos[k] += 0.49 * (sum[k] / degree[Math.floor(k / 3)] - pos[k]);
  }
  for (let v = 0; v < pos.length / 3; v++) {
    uv[v * 2] = (x0 + (pos[3 * v] / unit + (nx - 4) * 0.5) * cell) / width;
    uv[v * 2 + 1] = 1 - (y0 + (ny - 4 - pos[3 * v + 1] / unit) * cell) / height;
  }
  return { pos, uv, tris, split: front.length };
}

// A small set of salient contour tips helps a vision model notice short
// appendages. Vote for support points in many directions. Round edges distribute
// their votes, while a pointed end attracts votes from a wider range of angles.
export function contourHints({ outside, width, height, x0, x1, y0, y1 }) {
  const edge = [];
  for (let y = y0; y <= y1; y++) {
    let a = x0,
      b = x1;
    while (a <= b && outside[y * width + a]) a++;
    while (b >= a && outside[y * width + b]) b--;
    if (a <= b) edge.push([a, y], [b, y]);
  }
  const span = Math.max(x1 - x0, y1 - y0);
  const hits = [];
  for (let i = 0; i < 120; i++) {
    const angle = (i * Math.PI) / 60,
      dx = Math.cos(angle),
      dy = Math.sin(angle);
    let far = -Infinity,
      best;
    for (const pt of edge) {
      const score = pt[0] * dx + pt[1] * dy;
      if (score > far) {
        far = score;
        best = pt;
      }
    }
    const match = hits.find(({ pt }) => Math.hypot(pt[0] - best[0], pt[1] - best[1]) < span * 0.035);
    if (match) match.votes++;
    else hits.push({ pt: best, votes: 1 });
  }
  const major = [];
  for (const candidate of hits.sort((a, b) => b.votes - a.votes)) {
    if (candidate.votes < 7 || major.length === 10) break;
    if (
      major.every(({ pt }) => Math.hypot(pt[0] - candidate.pt[0], pt[1] - candidate.pt[1]) > span * 0.15)
    )
      major.push(candidate);
  }
  return major.map(({ pt: [x, y] }) => [
    Math.round((1000 * x) / width),
    Math.round((1000 * y) / height),
  ]);
}
