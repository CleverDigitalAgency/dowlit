// Base colors for the gallery. Room lighting, reflections and shadows are separate.
const tile = 1024;
const turn = 2 * Math.PI;
function surface(w = tile, h = tile) {
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  return canvas.getContext("2d", { alpha: false, willReadFrequently: true });
}
function randomStream(seed) {
  return () => {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
}

// Point de Hongrie. Planks turn 90 degrees at each mitred joint. Index and
// source UVs wrap independently, including the split board at each tile edge.
export function parquet(woodImage) {
  const ctx = surface(),
    source = surface(1152, 512);
  source.drawImage(woodImage, 0, 0, 1152, 512);
  const wood = source.getImageData(0, 0, 1152, 512).data;
  const out = ctx.createImageData(tile, tile);
  const pixels = out.data,
    random = randomStream(15);
  const columns = 6,
    rows = 20,
    width = tile / columns,
    pitch = tile / rows;
  const boards = Array.from({ length: columns * rows }, (_, n) => {
    const angle = ((n / rows) | 0) % 2;
    const exposure = 0.8 + random() * 0.33 + angle * 0.12;
    return {
      x: random() * 210 + 120,
      y: random() * 345 + 20,
      scale: 1.62 + random() * 0.64,
      mirror: random() > 0.5,
      warm: random() * 10 - 5,
      exposure,
      split: random() * 0.45,
    };
  });
  for (let x = 0; x < tile; x++) {
    const strip = Math.floor((x + 0.5) / width);
    const across = x + 0.5 - strip * width;
    const u = strip % 2 ? width - across : across;
    const vertical = Math.min(across, width - across);
    for (let y = 0; y < tile; y++) {
      const v = y + 0.5 + u;
      const row = Math.floor(v / pitch),
        offset = v - row * pitch;
      const b = boards[strip * rows + (row % rows)];
      let along = 2 * u - offset;
      if (b.mirror) along = 2 * width - along - pitch;
      const px = b.x + along * b.scale;
      const py = b.y + offset * b.scale + 2 * Math.sin(px * 0.021);
      const i = ((px | 0) + (py | 0) * 1152) * 4;
      const horizontal = Math.min(offset, pitch - offset) * 0.707107;
      const seam = Math.min(horizontal, vertical);
      const shadow = Math.min(1, 0.31 + 0.75 * Math.max(0, seam - b.split));
      const bevel = Math.max(0, 1 - Math.abs(seam - 1.12 - b.split));
      const specular = (
        horizontal < vertical ? offset < pitch / 2 : across < width / 2
      )
        ? 21
        : -12;
      const noise = (random() - 0.5) * 6;
      const factor = b.exposure * shadow;
      const edge = specular * bevel + noise;
      const target = (x + y * tile) * 4;
      pixels[target] = (wood[i] * 0.94 + b.warm) * factor + edge;
      pixels[target + 1] = (wood[i + 1] + 6) * factor + edge;
      pixels[target + 2] = (wood[i + 2] + 9 - b.warm) * factor + edge;
      pixels[target + 3] = 255;
    }
  }
  ctx.putImageData(out, 0, 0);
  return ctx.canvas;
}

// Woven carpet with a repeating row of stepped medallions, boteh and
// hooked rosettes. Only the long axis repeats; the short axis has selvages.
export function runner() {
  const g = surface();
  const navy = "#192737",
    blue = "#2e4957",
    green = "#4a6861",
    red = "#832e26",
    ruby = "#601d1d",
    brick = "#b04e31",
    gold = "#c48c4d",
    straw = "#dbc28c",
    black = "#2a2022",
    cream = "#e7d5a6";
  g.lineCap = "square";
  g.lineJoin = "miter";
  function stroke(color, w) {
    g.strokeStyle = color;
    g.lineWidth = w;
    g.stroke();
  }
  function shape(xy, fill, outline, width = 2) {
    g.beginPath();
    g.moveTo(xy[0], xy[1]);
    for (let i = 2; i < xy.length; i += 2) g.lineTo(xy[i], xy[i + 1]);
    if (fill) {
      g.closePath();
      g.fillStyle = fill;
      g.fill();
    }
    if (outline) stroke(outline, width);
  }
  function at(x, y, scale, angle, draw) {
    g.save();
    g.translate(x, y);
    g.rotate(angle);
    g.scale(scale, scale);
    draw();
    g.restore();
  }
  function around(n, distance, draw, phase = 0) {
    g.save();
    g.rotate(phase);
    for (let i = 0; i < n; i++) {
      g.save();
      g.translate(0, -distance);
      draw(i);
      g.restore();
      g.rotate(turn / n);
    }
    g.restore();
  }
  // A geometric octagram assembled by mirroring half an arm.
  function star(radius, fill, outline, width = 2, n = 8, depth = 0.7) {
    const points = [];
    for (let i = 0; i < 2 * n; i++) {
      const theta = (turn * i) / (n * 2);
      const r = radius * (i % 2 === 0 ? 1 : depth);
      points.push(r * Math.cos(theta), r * Math.sin(theta));
    }
    shape(points, fill, outline, width);
  }
  function rosette(r, ground, petals, center) {
    star(r, ground, black, 1.6, 8, 0.76);
    star(r * 0.81, petals, null, 0, 8, 0.47);
    star(r * 0.36, ground, null, 0, 4, 1);
    star(r * 0.22, center, null, 0, 4, 0.77);
  }
  function boteh(fill, ground) {
    shape(
      [
        0, 14, -8, 9, -8, 2, -4, -2, -4, -7, 1, -12, 8, -12, 8, -6, 4, -6, 3,
        -1, 8, 4, 8, 10,
      ],
      fill,
      black,
      1.45,
    );
    shape([0, -4, -4, 3, -4, 6, 0, 10, 4, 6, 4, 3], ground);
    shape([-1, 3, 1, 3, 1, 6, -1, 6], straw);
  }
  function sprig(color, second) {
    shape([0, 16, 0, 5, -10, -5, -10, -10, -4, -10, -4, -6], null, color, 2.6);
    shape([0, 5, 9, -4, 9, -12, 6, -12], null, color, 2);
    shape([0, 6, -5, -3, 0, -15, 5, -3], second, black, 1.2);
    shape([0, 1, -1, -5, 0, -10, 1, -5], color);
  }
  function field() {
    g.fillStyle = red;
    g.fillRect(0, 0, tile, tile);
    for (let r = -3; r <= 3; r++) {
      for (let c = 0; c <= 8; c++) {
        const x = c * 128;
        const y = 512 + r * 104;
        at(x, y, 1, 0, () => {
          shape([-64, 0, 0, -52, 64, 0, 0, 52], null, ruby, 6);
          shape([-64, 0, 0, -52, 64, 0, 0, 52], null, gold, 1.6);
          around(4, 31, (i) =>
            sprig(i % 2 ? gold : straw, i % 2 ? blue : brick),
          );
          rosette(20, navy, (r + c) % 2 ? gold : straw, brick);
          at(64, 52, 1, 0, () => {
            around(
              4,
              28,
              (i) => boteh(i % 2 ? gold : green, ruby),
              Math.PI / 4,
            );
            rosette(17, black, brick, straw);
          });
          at(64, 0, 1, 0, () => star(8, straw, black, 1.4, 4, 0.55));
          at(0, 52, 1, 0, () => star(8, gold, black, 1.4, 4, 0.55));
        });
      }
    }
  }
  function medal() {
    around(8, 245, (i) => {
      shape([-13, 14, -13, -9, 0, -22, 13, -9, 13, 14], navy, straw, 3);
      sprig(gold, green);
    });
    // Projecting arms have an angular, stepped outline like knotted pile.
    const ring = (s, color, edge, line) => {
      const arm = [
        -70, -169, -70, -180, -45, -180, -45, -200, -30, -200, -30, -218, 0,
        -246, 30, -218, 30, -200, 45, -200, 45, -180, 70, -180, 70, -169,
      ];
      const pts = [];
      for (let j = 0; j < 8; j++) {
        const cos = Math.cos((j * turn) / 8) * s,
          sin = Math.sin((j * turn) / 8) * s;
        for (let i = 0; i < arm.length; i += 2)
          pts.push(
            cos * arm[i] - sin * arm[i + 1],
            sin * arm[i] + cos * arm[i + 1],
          );
      }
      shape(pts, color, edge, line);
    };
    ring(1, red, black, 4);
    ring(0.98, straw, navy, 3);
    ring(0.943, navy, ruby, 3);
    ring(0.92, blue, gold, 2);
    ring(0.885, navy, black, 2);
    around(8, 178, (i) => {
      rosette(25, ruby, i % 2 ? straw : gold, green);
      for (let k of [-1, 1])
        at(k * 29, 17, 1, (k * Math.PI) / 5, () => boteh(straw, green));
      at(0, 39, 0.8, 0, () => sprig(straw, brick));
    });
    around(
      8,
      141,
      () => {
        rosette(16, green, cream, brick);
        around(4, 19, (i) => star(5, i % 2 ? gold : brick, null, 0, 4, 0.5));
      },
      Math.PI / 8,
    );
    star(134, green, black, 3, 8, 0.82);
    star(128, gold, straw, 3, 8, 0.82);
    star(120, ruby, black, 3, 8, 0.82);
    star(114, red, brick, 2, 8, 0.82);
    around(8, 86, () => sprig(straw, green));
    around(8, 73, () => rosette(13, black, gold, straw), Math.PI / 8);
    star(69, navy, straw, 2.5, 8, 0.8);
    star(61, green, gold, 2, 8, 0.73);
    around(8, 39, () => boteh(straw, ruby));
    rosette(29, navy, brick, cream);
  }
  function border() {
    const band = (y, h, color) => {
      g.fillStyle = color;
      g.fillRect(0, y, tile, h);
    };
    band(0, 190, black);
    band(3, 182, ruby);
    band(8, 173, gold);
    band(10, 169, navy);
    band(16, 157, straw);
    band(18, 154, red);
    band(43, 103, navy);
    band(47, 95, brick);
    band(51, 87, gold);
    band(53, 83, navy);
    for (let i = 0; i <= 32; i++) {
      for (let y of [30, 159])
        at(i * 32, y, 1, 0, () => {
          shape([-16, 0, -8, -10, 8, 10, 16, 0], null, gold, 2);
          rosette(10, i % 2 ? green : navy, i % 2 ? gold : cream, red);
        });
      for (let y of [11, 177])
        at(i * 32, y, 1, 0, () => {
          shape([-16, -3, -8, 3, 0, -3, 8, 3, 16, -3], null, straw, 2);
        });
    }
    for (let i = 0; i <= 8; i++)
      at(128 * i, 94, 1, 0, () => {
        shape(
          [-61, 0, -27, -33, 27, -33, 61, 0, 27, 33, -27, 33],
          blue,
          gold,
          2.5,
        );
        around(4, 31, (j) => {
          if (j % 2) sprig(straw, brick);
        });
        rosette(35, ruby, straw, gold);
        rosette(18, navy, brick, cream);
        for (let k of [-1, 1])
          at(64, k * 23, 1, k > 0 ? Math.PI : 0, () => sprig(straw, green));
        at(64, 0, 1, 0, () => rosette(12, red, gold, straw));
      });
  }
  field();
  for (let i = 0; i <= 2; i++) at(i * 512, 512, i === 1 ? 1 : 0.76, 0, medal);
  border();
  g.save();
  g.translate(0, tile);
  g.scale(1, -1);
  border();
  g.restore();

  // Small thread displacement, uneven dyes, short wool tufts and abrasion.
  // All frequencies across X are periodic to avoid a line at the repeat.
  const img = g.getImageData(0, 0, tile, tile);
  const source = img.data,
    output = g.createImageData(tile, tile),
    data = output.data;
  const random = randomStream(1612);
  const warp = Array.from(
    { length: tile },
    (_, x) =>
      Math.sin((x * turn * 5) / tile) * 0.9 +
      Math.sin((x * turn * 19) / tile) * 0.3,
  );
  const fibers = Array.from({ length: tile }, () => random() - 0.5);
  for (let y = 0; y < tile; y++) {
    const weft = 0.82 * Math.sin(y * 0.043) + 0.46 * Math.sin(y * 0.139);
    const dye = 0.94 + 0.037 * Math.sin(y * 0.032) + (random() - 0.5) * 0.09;
    const wear = Math.max(0, 1 - Math.abs(y - 512) / 298);
    const drift = Math.round(38 * Math.sin(y * 0.019) + weft * 7);
    for (let x = 0; x < tile; x++) {
      const dx = weft + random() * 1.6 - 0.8;
      const dy = warp[x] + random() * 1.3 - 0.65;
      const sample =
        ((Math.round(x + dx) & 1023) +
          1024 * Math.max(0, Math.min(1023, Math.round(y + dy)))) *
        4;
      const i = (y * 1024 + x) * 4;
      const pile = (random() + random() - 1) * 0.27 + fibers[x] * 0.1;
      const abrasion = wear * (0.091 + 0.046 * warp[(x + drift) & 1023]);
      const fade =
        (random() - 0.5) * 21 + (random() < 0.045 ? 22 : 0) + abrasion * 119;
      const k = dye + pile - abrasion;
      data[i] = source[sample] * k + fade + 7;
      data[i + 1] = source[sample + 1] * k + fade + 6;
      data[i + 2] = source[sample + 2] * k + fade + 5;
      data[i + 3] = 255;
    }
  }
  g.putImageData(output, 0, 0);
  return g.canvas;
}
