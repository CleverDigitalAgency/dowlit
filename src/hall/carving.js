// Carved walnut reliefs. The "chisel" sweeps a variable profile down
// a cubic Bézier centreline. Neighbouring sweeps meet along cut ridges.
// Light, contact shading and satin reflections are baked once, in texels.
const sizes = {
  frieze: [1280, 160],
  capital: [320, 320],
  door: [660, 400],
  arch: [320, 320],
};
const tau = Math.PI * 2;
const abs = Math.abs,
  min = Math.min,
  max = Math.max,
  sqrt = Math.sqrt,
  sin = Math.sin,
  cos = Math.cos;
export function carve(kind, woodImage) {
  const [w, h] = sizes[kind];
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  const g = c.getContext("2d", { willReadFrequently: true });
  if (woodImage) g.drawImage(woodImage, 0, 0, w, h);
  else {
    g.fillStyle = "#874b32";
    g.fillRect(0, 0, w, h);
  }
  const pixels = g.getImageData(0, 0, w, h);
  const data = pixels.data;
  const z = new Float32Array(w * h);
  let ux = 1,
    uy = 0,
    vx = 0,
    vy = 1,
    tx = 0,
    ty = 0;
  function at(x, y, a, k, mirror, draw) {
    const old = [ux, uy, vx, vy, tx, ty];
    tx += ux * x + vx * y;
    ty += uy * x + vy * y;
    const u = cos(a) * k,
      v = sin(a) * k;
    ux = old[0] * u + old[2] * v;
    uy = old[1] * u + old[3] * v;
    vx = (old[2] * u - old[0] * v) * mirror;
    vy = (old[3] * u - old[1] * v) * mirror;
    draw();
    [ux, uy, vx, vy, tx, ty] = old;
  }
  function dot(x, y, r, b, d, leaf) {
    const X = tx + x * ux + y * vx,
      Y = ty + x * uy + y * vy;
    const s = Math.hypot(ux, uy);
    b *= s;
    d *= s;
    r = max(0.64, r * s);
    const r2 = r * r,
      x0 = max(0, Math.ceil(X - r)),
      x1 = min(w - 1, Math.floor(X + r));
    const y0 = max(0, Math.ceil(Y - r)),
      y1 = min(h - 1, Math.floor(Y + r));
    for (let j = y0; j <= y1; ++j) {
      const dy = (j - Y) * (j - Y);
      for (let i = x0; i <= x1; ++i) {
        const dd = dy + (i - X) * (i - X);
        if (dd > r2) continue;
        const k = i + j * w;
        const p = dd / r2;
        let lift = sqrt(1 - p);
        if (leaf) {
          const q = sqrt(p);
          // Slightly hollowed surface, steep foliate edge, fine raised vein.
          lift = lift * 0.55 + 0.38 * abs(q - 0.34) + 0.19 * max(0, 1 - q * 9);
        }
        const v = b + d * lift;
        if (z[k] < v) z[k] = v;
      }
    }
  }
  function sweep(points, b = 1.9, depth = 7, leaf = true) {
    const [ax, ay, ar, bx, by, br, cx, cy, cr, dx, dy, dr] = points;
    const len =
      Math.hypot(ax - bx, ay - by) +
      Math.hypot(bx - cx, by - cy) +
      Math.hypot(cx - dx, cy - dy);
    const n = Math.ceil(len * Math.hypot(ux, uy) * 0.84);
    for (let i = 0; i <= n; ++i) {
      const t = i / n,
        l = 1 - t,
        p = l * l * l,
        q = 3 * l * l * t,
        r = 3 * t * t * l,
        m = t * t * t;
      const x = p * ax + q * bx + r * cx + m * dx,
        y = p * ay + q * by + r * cy + m * dy;
      const width = p * ar + q * br + r * cr + m * dr;
      dot(x, y, width, b, depth * min(1, 0.2 + width / 8), leaf);
    }
  }
  function pearl(x, y, r, d = 1) {
    dot(x, y, r * 1.36, 0.4, 3);
    dot(x, y, r, 3.2, r * d);
  }
  function blossom(rays) {
    for (let j = 0; j < rays; j++)
      at(0, 0, (tau * (j + 0.5)) / rays, 1, 1, () => {
        sweep([11, 0, 2, 22, -2, 8, 32, -3, 9, 42, 0, 2], 1.5, 5);
      });
    for (let j = 0; j < rays; j++)
      at(0, 0, (tau * j) / rays, 1, 1, () => {
        sweep([7, 0, 2, 19, -1, 6, 30, -2, 12, 37, 0, 6], 3, 9);
      });
    dot(0, 0, 16, 8, 2);
    pearl(0, 0, 11);
    dot(0, 0, 10, 10, 7);
  }
  // A deeply cut acanthus fan, rooted at (0,0), reaching +x
  function palm() {
    for (const flip of [1, -1])
      at(0, 0, 0, 1, flip, () => {
        sweep([1, 1, 0, 12, 30, 10, 42, 50, 12, 50, 38, 1], 1.4, 6);
        sweep([7, 3, 1, 31, 24, 10, 39, 47, 9, 69, 32, 0], 1.4, 8);
        sweep([20, 5, 0, 47, 14, 6, 56, 36, 11, 77, 20, 0], 1.7, 9);
        sweep([24, 1, 0, 48, 7, 5, 60, 24, 10, 87, 10, 0], 2, 11);
      });
    sweep([0, 0, 1, 35, 0, 4, 79, 0, 15, 100, 0, 0.1], 3.2, 12);
  }
  function scroll() {
    // The main stem rolls inwards around a single raised eye.
    for (let i = 0; i <= 420; i++) {
      const t = i / 420,
        a = t * tau * 1.24 - Math.PI * 0.5;
      const r = 52 - 48 * t;
      dot(201 + cos(a) * r, 0 + sin(a) * r, 7.3 - t * 3, 2.4, 7.5 - 2 * t);
    }
    pearl(201, 0, 8);
    sweep([4, 42, 1, 58, 56, 13, 106, -55, 9, 201, -52, 7], 2, 7.5, false);
    // Flutes of the spandrel.
    sweep([9, 39, 1, 42, 36, 12, 56, -14, 9, 112, -31, 0], 1.6, 7);
    sweep([9, 33, 0, 39, 17, 13, 52, -26, 12, 97, -39, 0], 2, 8);
    sweep([11, 26, 0, 30, 2, 13, 38, -38, 13, 77, -47, 1], 1.8, 9);
    sweep([16, 11, 1, 28, -19, 7, 18, -39, 12, 51, -50, 0.1], 2, 8);
    sweep([10, 27, 1, 6, 13, 7, 19, -17, 12, 6, -39, 0], 2, 9);
    sweep([51, -49, 0.5, 85, -53, 8, 105, -42, 7, 146, -61, 1], 2, 7);
    // Fans on the inside of the S curve.
    sweep([42, 39, 0.1, 77, 37, 12, 107, -9, 18, 151, -11, 0.1], 2, 7);
    sweep([37, 44, 0.5, 88, 47, 11, 110, -2, 16, 145, 12, 0.1], 1.6, 8);
    sweep([48, 51, 0, 99, 52, 11, 118, 11, 13, 152, 29, 0.1], 1.6, 8.5);
    sweep([74, 56, 0, 112, 51, 9, 125, 24, 12, 162, 44, 0.1], 2, 8);
    sweep([114, 56, 0, 131, 45, 6, 154, 47, 9, 190, 55, 0.1], 2, 7);
    sweep([95, -6, 1, 139, -36, 12, 141, -17, 9, 172, -38, 0.1], 1.5, 7);
    // Swept feathers curling outside the volute.
    sweep([199, -51, 1, 231, -53, 5, 254, -38, 11, 256, -1, 1], 2, 9);
    sweep([211, -56, 0.1, 247, -56, 12, 276, -30, 11, 261, 0, 1], 2, 8);
    sweep([244, -52, 1, 274, -52, 7, 289, -30, 11, 266, -5, 1], 2, 8);
    sweep([184, 35, 0.2, 232, 59, 11, 255, 20, 8, 254, 2, 0.1], 1.7, 8);
    sweep([205, 49, 0.2, 249, 54, 13, 256, 29, 10, 270, -5, 0], 2, 8);
    sweep([236, 55, 0, 265, 49, 11, 276, 20, 10, 281, 0, 1], 2, 8);
    sweep([260, 54, 0, 282, 49, 9, 289, 38, 10, 286, 14, 1], 2, 8);
    // Inner rolled edge.
    sweep([163, -13, 1, 165, -42, 8, 205, -50, 9, 224, -24, 0.2], 2.4, 6);
    sweep([177, -25, 1, 201, -41, 8, 216, -24, 8, 218, -14, 0.1], 1.8, 7);
    sweep([176, 8, 0.5, 191, 30, 8, 218, 21, 8, 223, 6, 0], 1.9, 6);
  }
  function base(d) {
    // Moulding profile from outside to inside.
    const outline = [
      [0, 0],
      [3, 5],
      [5, 5],
      [7, 2],
      [8, 3],
      [10, 2],
      [11, 0],
    ];
    for (let i = 1; i < outline.length; i++) {
      const [p, a] = outline[i - 1],
        [q, b] = outline[i];
      if (d < q) return a + ((b - a) * (d - p)) / (q - p);
    }
    return 0;
  }
  function border(profile) {
    const m = profile.length - 1;
    for (let i = 0; i < w * h; i++) {
      const x = i % w,
        y = (i / w) | 0;
      const d = min(x, w - 1 - x, y, h - 1 - y);
      z[i] = profile[min(d, m)];
    }
  }
  if (kind === "frieze") {
    border(Array.from({ length: 16 }, (_, i) => base(i)));
    for (const s of [1, -1]) {
      at(w / 2 + s * 43, h / 2, s < 0 ? Math.PI : 0, 1, s, scroll);
      at(w / 2 + s * 330, h / 2, s < 0 ? Math.PI : 0, 1, -s, scroll);
    }
    at(w / 2, h / 2, 0, 1.13, 1, blossom.bind(null, 10));
    for (const s of [1, -1]) {
      at(
        w / 2,
        h / 2 + s * 47,
        s > 0 ? Math.PI / 2 : -Math.PI / 2,
        0.19,
        1,
        palm,
      );
    }
  }
  if (kind === "capital") {
    border(Array.from({ length: 32 }, (_, i) => base(i * 0.69) * 1.5));
    for (let j = 0; j < 4; j++)
      at(160, 160, (tau * j) / 4, 1, 1, () => {
        at(67, 0, 0, 0.68, 1, palm);
        at(70, 70, Math.PI * 0.25, 0.88, 1, palm);
      });
    for (let j = 0; j < 8; j++)
      at(160, 160, (tau * (j + 0.5)) / 8, 1, 1, () => {
        sweep([90, 0, 1, 104, -6, 4, 122, -4, 12, 137, 0, 1], 2, 10);
      });
    dot(160, 160, 94, 1, 6);
    for (let i = 0; i < 44; ++i)
      pearl(
        160 + 87 * cos((tau * i) / 44),
        160 + 87 * sin((tau * i) / 44),
        4.45,
      );
    at(160, 160, 0, 1.7, 1, () => blossom(10));
  }
  if (kind === "door") {
    const profile = [
      0, 1, 2, 5, 7, 9, 10, 11, 11, 11, 11, 10, 8, 7, 6, 7, 9, 9, 7, 6, 4, 2, 1,
      0, 0, 0, 0, 0, 0, 0, 1, 2, 2, 1, 0, 1, 3, 6, 8, 10, 12, 13, 14, 14, 14,
      13, 11, 9, 9, 10, 11, 11, 11, 11, 11, 11, 11, 11,
    ];
    border(profile);
    const ground = z.slice();
    z.fill(0);
    for (const dx of [-1, 1])
      for (const dy of [-1, 1])
        at(
          330 + dx * 253,
          200 + dy * 124,
          dx > 0 ? Math.PI : 0,
          1,
          dx * dy,
          () => {
            at(0, 0, 0.405, 0.74, 1, palm);
            at(0, 0, Math.PI * 0.34, 0.74, -1, palm);
            sweep([2, 2, 2, 47, 3, 7, 66, 36, 7, 159, 7, 0.1], 2.6, 8);
            sweep([3, 2, 2, 4, 46, 7, 39, 54, 6, 8, 96, 0.1], 2.6, 8);
            at(42, 40, 0.735, 0.4, 1, palm);
            pearl(3, 3, 7);
          },
        );
    for (const s of [1, -1])
      at(w / 2 + s * 37, h / 2, s < 0 ? Math.PI : 0, 0.7, s, scroll);
    at(w / 2, h / 2, 0, 1.1, 1, () => blossom(9));
    for (let i = 0; i < w * h; i++) z[i] = ground[i] + z[i] * 0.83;
  }
  if (kind === "arch") {
    for (let i = 0; i < w * h; i++) {
      const x = i % w,
        y = (i / w) | 0,
        d = Math.hypot(w - x, h - y) - w;
      if (d <= 0) continue;
      z[i] = base(min(x, y, d * 0.75)) * 2 + 1;
    }
    at(48, 48, Math.PI * 0.25, 1.02, 1, () => blossom(10));
    at(85, 31, -0.12, 0.785, 1, palm);
    at(31, 85, Math.PI * 0.5 + 0.12, 0.785, -1, palm);
  }
  // Sand down the rough tool marks before looking up relief normals.
  const smooth = new Float32Array(w * h);
  for (let i = w + 1; i < z.length - w - 1; i++) {
    smooth[i] =
      z[i] * 0.25 +
      (z[i - 1] + z[i + 1] + z[i + w] + z[i - w]) * 0.125 +
      (z[i - w - 1] + z[i - w + 1] + z[i + w - 1] + z[i + w + 1]) * 0.0625;
  }
  let avg = 0;
  for (let i = 0; i < data.length; i += 4) avg += data[i];
  avg /= w * h;
  let seed = 43;
  for (let i = 0; i < z.length; i++) {
    const x = i % w,
      y = (i / w) | 0,
      j = i * 4;
    if (kind === "arch" && z[i] === 0) {
      data[j + 3] = 0;
      continue;
    }
    const dh = smooth[i],
      dx = (smooth[i + 1] - smooth[i - 1]) * 0.34 || 0,
      dy = (smooth[i + w] - smooth[i - w]) * 0.34 || 0;
    const n = 1 / sqrt(1 + dx * dx + dy * dy);
    const primary = (dx * 0.46 + dy * 0.72 + 0.52) * n;
    const spec = max(0, (dx * 0.26 + dy * 0.41 + 0.874) * n);
    const gloss = spec ** 24;
    let shadow = 0,
      ao = 0;
    if (x > 13 && y > 13 && x < w - 14 && y < h - 14) {
      for (let d = 2; d <= 12; d += 5) {
        shadow = max(shadow, (smooth[i - w * d - (d >> 1)] - dh) / d);
        ao +=
          max(0, smooth[i + d] - dh) +
          max(0, smooth[i - d] - dh) +
          max(0, smooth[i + d * w] - dh) +
          max(0, smooth[i - d * w] - dh);
      }
    }
    seed = Math.imul(seed, 16807) >>> 0;
    const grain = (data[j] - avg) * 0.58 + (seed / 4294967296 - 0.5) * 7;
    const key = 1 - min(1, max(0, shadow - 0.35) * 0.95);
    const ambient = max(0.4, 1 - ao * 0.016);

    const depth = kind === "door" ? 1 : 0.84 + 0.16 * min(1, dh * 0.25);
    const irradiance =
      (0.49 + 0.84 * max(0, primary) * key + 0.33 * key * gloss) *
      ambient *
      depth;
    const shine = key * (gloss * 33 + max(0, primary - 0.66) * 21);
    data[j] = (115 + grain) * irradiance + shine;
    data[j + 1] = (66 + grain * 0.66) * irradiance + shine * 0.84;
    data[j + 2] = (42 + grain * 0.39) * irradiance + shine * 0.63;
  }
  g.putImageData(pixels, 0, 0);
  return c;
}
