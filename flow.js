// Short-lived translational optical flow for a *verified* planar marker.
// Search a sparse patch over a wide area before local Lucas–Kanade refinement.
// All matching is between exposures; there is no tag dictionary or ID decoder here.
function pixel(p, x, y) {
  const i = Math.floor(x),
    j = Math.floor(y);
  const a = x - i,
    b = y - j;
  const k = p.base + j * p.pitch + i,
    l = k + p.pitch,
    v = p.src;
  return (v[k] * (1 - a) + v[k + 1] * a) * (1 - b) + (v[l] * (1 - a) + v[l + 1] * a) * b;
}
function samePlane(a, b) {
  return (
    a.sw === b.sw && a.sh === b.sh && a.width === b.width && a.height === b.height && a.pitch === b.pitch
  );
}

export function createMarkerFlow(size) {
  // 64 interior sample values seed the displacement. Refine the four
  // quadrants independently on the edges of the previous image.
  const indices = new Int32Array(64),
    ref = new Float32Array(64);
  const edges = new Float32Array(4 * 32 * 5);
  let prev;
  function reset() {
    prev = null;
  }
  function observe(p, hit, K, now) {
    reset();
    if (
      !p ||
      hit?.id !== 0 ||
      hit.hamming !== 0 ||
      hit.margin < 32 ||
      hit.side < 52 ||
      !Number.isFinite(now)
    )
      return;
    const { R, t } = hit.pose;
    const sx = p.sw / p.width,
      sy = p.sh / p.height;
    const side = hit.side;
    const r = Math.max(1.5, (side * Math.min(sx, sy)) / 40);
    let sum = 0,
      sq = 0,
      x0 = p.sw,
      x1 = 0,
      y0 = p.sh,
      y1 = 0;
    for (let k = 0; k < 64; k++) {
      const col = k % 8,
        row = k >> 3;
      const i = ((col - 3.5) * size) / 8,
        j = ((row - 3.5) * size) / 8;
      const z = t[2] + R[6] * i + R[7] * j;
      const x = (K.cx + (K.fx * (t[0] + R[0] * i + R[1] * j)) / z) * sx - 0.5;
      const y = (K.cy + (K.fy * (t[1] + R[3] * i + R[4] * j)) / z) * sy - 0.5;
      const margin = 5 * r + 2;
      if (!(x >= margin && x < p.sw - margin && y >= margin && y < p.sh - margin)) return;
      x0 = Math.min(x0, x);
      x1 = Math.max(x1, x);
      y0 = Math.min(y0, y);
      y1 = Math.max(y1, y);
      const ix = Math.round(y) * p.pitch + Math.round(x);
      indices[k] = ix;
      const value = (ref[k] = p.src[p.base + ix]);
      sum += value;
      sq += value * value;
      const quadrant = (row >> 2) * 2 + (col >> 2);
      let h = (quadrant * 32 + ((row % 4) * 4 + (col % 4)) * 2) * 5;
      for (let axis = 0; axis < 2; axis++) {
        const a = axis ? i : i + size / 16,
          b = axis ? j + size / 16 : j;
        const depth = t[2] + R[6] * a + R[7] * b;
        const u = (K.cx + (K.fx * (t[0] + R[0] * a + R[1] * b)) / depth) * sx - 0.5;
        const v = (K.cy + (K.fy * (t[1] + R[3] * a + R[4] * b)) / depth) * sy - 0.5;
        if (!(u > r && v > r && u < p.sw - r - 1 && v < p.sh - r - 1)) return;
        edges[h++] = u;
        edges[h++] = v;
        edges[h++] = pixel(p, u, v);
        edges[h++] = (pixel(p, u + r, v) - pixel(p, u - r, v)) / (2 * r);
        edges[h++] = (pixel(p, u, v + r) - pixel(p, u, v - r)) / (2 * r);
      }
    }
    const variance = sq - (sum * sum) / 64;
    if (variance < 64 * 24 * 24) return;
    for (let i = 0; i < 64; i++) ref[i] -= sum / 64;
    // Keep only geometry and samples, not the borrowed video buffer.
    const { sw, sh, width, height, pitch } = p;
    prev = {
      sw,
      sh,
      width,
      height,
      pitch,
      now,
      side,
      sx,
      sy,
      variance,
      mean: sum / 64,
      pose: hit.pose,
      x0: x0 - 5 * r - 2,
      x1: x1 + 5 * r + 2,
      y0: y0 - 5 * r - 2,
      y1: y1 + 5 * r + 2,
    };
  }

  function follow(p, K, now) {
    const s = prev;
    reset(); // Never chain unverified estimates across several frames.
    if (!s || !p || !samePlane(p, s) || !(now > s.now && now - s.now <= 100)) return null;
    const { sx, sy, side, pose } = s;
    const src = p.src;
    let gain, bias;
    function score(dx, dy) {
      if (s.x0 + dx < 0 || s.x1 + dx >= p.sw || s.y0 + dy < 0 || s.y1 + dy >= p.sh) return -1;
      const offset = p.base + dy * p.pitch + dx;
      let sum = 0,
        sq = 0,
        dot = 0;
      for (let k = 0; k < 64; k++) {
        const v = src[offset + indices[k]];
        sum += v;
        sq += v * v;
        dot += ref[k] * v;
      }
      gain = dot / s.variance;
      bias = sum / 64 - gain * s.mean;
      if (gain < 0.31 || gain > 1.8) return -1;
      return dot / Math.sqrt(s.variance * Math.max(1, sq - (sum * sum) / 64));
    }
    // Leave small motion to the measured pose and its normal predictor.
    const stationary = score(0, 0);
    if (stationary > 0.91) return null;
    const stride = side / 20;
    let best = 0.66,
      bx = 0,
      by = 0;
    for (let j = -15; j <= 15; j++) {
      const dy = Math.round(j * stride * sy);
      for (let i = -15; i <= 15; i++) {
        if (i * i + j * j > 225) continue;
        const dx = Math.round(i * stride * sx);
        const c = score(dx, dy);
        if (c > best) {
          best = c;
          bx = dx;
          by = dy;
        }
      }
    }
    if (best < stationary + 0.055 || Math.hypot(bx / sx, by / sy) < side * 0.11) return null;
    // A flat black cell gives the same cost over several adjacent samples.
    // Centre that local plateau before taking a gradient step.
    let sumX = 0,
      sumY = 0,
      votes = 0;
    for (let j = -2; j <= 2; j++)
      for (let i = -2; i <= 2; i++) {
        const x = bx + Math.round(i * stride * sx),
          y = by + Math.round(j * stride * sy);
        if (score(x, y) >= best - 0.025) {
          sumX += x;
          sumY += y;
          votes++;
        }
      }
    bx = Math.round(sumX / votes);
    by = Math.round(sumY / votes);
    // Optimize translations independently. Bias and gain compensate for a
    // change in illumination or a partially integrated exposure.
    if (score(bx, by) < 0.66) return null;
    const shifts = [];
    const bound = side * 0.067;
    for (let q = 0; q < 4; q++) {
      let u = 0,
        v = 0,
        ok = true;
      const dampingSteps = [0.95, 0.87, 0.8, 0.65, 0.5, 0.3];
      for (const damping of dampingSteps) {
        let xx = 0,
          xy = 0,
          yy = 0,
          xt = 0,
          yt = 0;
        for (let i = q * 160; i < (q + 1) * 160; i += 5) {
          const gx = edges[i + 3],
            gy = edges[i + 4];
          if (gx * gx + gy * gy < 2) continue;
          const dt = (pixel(p, edges[i] + bx + u, edges[i + 1] + by + v) - bias) / gain - edges[i + 2];
          const w = 1 / (1 + (dt / 85) ** 2);
          xx += w * gx * gx;
          xy += w * gx * gy;
          yy += w * gy * gy;
          xt += w * gx * dt;
          yt += w * gy * dt;
        }
        const det = xx * yy - xy * xy;
        if (!(det > 4 * (xx + yy))) {
          ok = false;
          break;
        }
        u += (damping * (xy * yt - yy * xt)) / det;
        v += (damping * (xy * xt - xx * yt)) / det;
        if (!(Math.hypot(u / sx, v / sy) < bound)) {
          ok = false;
          break;
        }
      }
      if (ok) shifts.push([(bx + u) / sx, (by + v) / sy]);
    }
    const consensus = shifts
      .map(([x, y]) => shifts.filter(([u, v]) => Math.hypot(x - u, y - v) < side * 0.048))
      .sort((a, b) => b.length - a.length)[0];
    if (!consensus || consensus.length < 3) return null;
    const avg = (i) => consensus.reduce((n, a) => n + a[i], 0) / consensus.length;
    const dx = avg(0),
      dy = avg(1);
    const confidence = score(Math.round(dx * sx), Math.round(dy * sy));
    if (!(confidence >= 0.69 && Math.hypot(dx, dy) >= side * 0.14)) return null;
    const [x, y, z] = pose.t;
    return {
      dx,
      dy,
      confidence,
      support: consensus.length,
      ageSinceIdMs: now - s.now,
      pose: { R: pose.R, t: [x + (dx * z) / K.fx, y + (dy * z) / K.fy, z] },
    };
  }
  return { observe, follow, reset };
}
