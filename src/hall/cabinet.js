import {
  W,
  Y,
  P,
  TAU,
  Shop,
  brass,
  gold,
  ebony,
  page,
  paint,
  paper,
} from "./craft.js";
import { paintCover } from "./bindings.js";
import { shelves, jacket } from "./layout.js";

export function casework(materials, last = false) {
  const s = new Shop(materials),
    half = W / 2;
  const beam = (x, z, w, y, list) => {
    for (let j = 1; j < list.length; j++) {
      const [a, d] = list[j - 1],
        [b, e, c] = list[j];
      s.course("wood", x, z, w, y + a, y + b, d, e, c);
    }
  };
  s.box("wood", 0, 1.62, -0.432, W, 3.24, 0.08, 0.56);
  s.box("pole", 0, 0.32, -0.165, W, 0.615, 0.548, 0.72);
  beam(0, 0, W, 0, [
    [0, 0.187],
    [0.017, 0.19, 0.47],
    [0.04, 0.19, 0.98],
    [0.05, 0.187, 1.4],
    [0.069, 0.175, 0.73],
    [0.082, 0.157, 1.2],
    [0.095, 0.157, 0.94],
    [0.105, 0.124, 1.25],
    [0.114, 0.128, 0.53],
  ]);
  // Two pairs of doors and two carved friezes keep the relief in proportion.
  const doorWidth = (W - 0.2) / 4;
  for (const panel of [-1, 1]) {
    const mid = panel * doorWidth;
    for (const sign of [-1, 1]) {
      const x = mid + (sign * doorWidth) / 2;
      s.box("wood", x, 0.347, 0.128, doorWidth - 0.01, 0.449, 0.06, 1);
      s.panel("door", x, 0.347, 0.16, doorWidth - 0.022, 0.439, 1.29);
      const hx = mid + sign * 0.082;
      s.mode = 3;
      s.box("plain", hx, 0.382, 0.174, 0.027, 0.061, 0.028, brass);
      s.turn(
        hx,
        0.378,
        0.202,
        [
          [-0.031, 0],
          [-0.02, 0.014],
          [-0.009, 0.023],
          [0.01, 0.023],
          [0.022, 0.016],
          [0.026, 0],
        ],
        gold,
        12,
      );
      s.mode = 0;
    }
  }
  beam(0, 0, W, 0.568, [
    [0, 0.132],
    [0.01, 0.136, 0.54],
    [0.031, 0.179, 0.74],
    [0.039, 0.181, 1.07],
    [0.048, 0.208, 0.58],
    [0.059, 0.224, 0.88],
    [0.065, 0.224, 1.25],
    [0.087, 0.218, 0.86],
    [0.097, 0.22, 1.17],
  ]);
  s.box("wood", 0, 0.669, -0.078, W, 0.012, 0.61, 0.94);
  for (let j = 0; j < 4; j++) {
    const y = Y + j * P;
    s.mode = 1;
    s.panel(
      "wood",
      0,
      y + 0.226,
      -0.389,
      W - 0.11,
      0.455,
      0.61,
      [0, 0, 2, 1],
      [0.32, 0.34, 0.51, 0.47],
    );
    for (let k = -6; k <= 6; k++)
      s.panel("plain", k * 0.228, y + 0.226, -0.388, 0.004, 0.452, ebony);
    s.mode = 0;
    const h = y + P;
    s.box("wood", 0, h - 0.025, -0.163, W - 0.13, 0.05, 0.513, 0.92);
    beam(0, 0, W - 0.13, h, [
      [-0.052, 0.067],
      [-0.046, 0.093, 0.56],
      [-0.038, 0.1, 0.83],
      [-0.028, 0.094, 1.22],
      [-0.012, 0.094, 0.99],
      [-0.007, 0.102, 0.72],
      [0, 0.099, 1.33],
    ]);
    s.panel("plain", 0, h - 0.028, 0.096, W - 0.17, 0.003, brass);
  }
  const roof = Y + 4 * P;
  s.box("wood", 0, roof + 0.138, -0.081, W, 0.276, 0.38, 0.78);
  for (const x of [-W / 4, W / 4]) {
    s.panel("frieze", x, roof + 0.134, 0.133, half - 0.18, 0.201, 1.27);
    pictureLight(s, roof, x);
  }
  s.panel("capital", 0, roof + 0.134, 0.134, 0.18, 0.197, 1.2);
  beam(0, 0, W, roof, [
    [0, 0.112],
    [0.015, 0.152, 0.7],
    [0.024, 0.152, 1.05],
    [0.037, 0.13, 1.29],
  ]);
  for (let i = -28; i <= 28; i++) {
    s.box("wood", i * 0.054, roof + 0.266, 0.118, 0.034, 0.049, 0.077, 0.92);
  }
  beam(0, 0, W, roof + 0.232, [
    [0, 0.122],
    [0.012, 0.148, 0.48],
    [0.017, 0.148, 1.32],
    [0.026, 0.109, 0.6],
    [0.059, 0.12, 0.48],
    [0.077, 0.166, 0.64],
    [0.097, 0.169, 1.04],
    [0.106, 0.172, 1.46],
    [0.117, 0.167, 0.68],
    [0.151, 0.216, 0.8],
    [0.164, 0.224, 1.16],
    [0.178, 0.226, 1.04],
    [0.189, 0.223, 1.52],
    [0.2, 0.182, 0.46],
  ]);
  s.panel("plain", 0, roof + 0.329, 0.174, W, 0.006, brass);
  for (const sign of [-1, 1]) {
    const x = sign * half;
    s.box("pole", x - sign * 0.054, 1.645, -0.107, 0.058, 1.965, 0.583, 0.85);
    s.panel(
      "arch",
      x - sign * 0.187,
      roof - 0.173,
      0.127,
      0.245,
      0.245,
      1.15,
      sign === 1 ? [1, 0, 0, 1] : undefined,
    );
    if (sign === 1 && !last) continue;
    s.box("pole", x, 1.637, 0.02, 0.171, 1.881, 0.319);
    s.box("pole", x, 0.33, 0.121, 0.179, 0.48, 0.148, 0.98);
    s.panel("capital", x, 0.35, 0.197, 0.163, 0.163, 1.16);
    s.box("wood", x, roof + 0.137, 0.147, 0.21, 0.233, 0.101, 0.82);
    s.panel("capital", x, roof + 0.139, 0.203, 0.202, 0.217, 1.29);
    for (const v of [-1, 1]) {
      s.box("pole", x + 0.075 * v, 1.628, 0.187, 0.017, 1.84, 0.026, 0.68);
      s.panel("plain", x + 0.07 * v, 1.628, 0.202, 0.004, 1.84, brass);
    }
    for (let i = -3; i <= 3; i++) {
      const a = x + i * 0.018;
      s.panel(
        "pole",
        a,
        1.627,
        0.19,
        0.018,
        1.824,
        0.84,
        [0, 0, 0.21, 1],
        [0.42, 1.23, 1.28, 0.46],
      );
      s.panel("pole", a + 0.008, 1.627, 0.193, 0.004, 1.824, 1.27);
    }
    for (const [y, flip] of [
      [0.673, 1],
      [2.64, -1],
    ]) {
      beam(x, 0.13, 0.213, y, [
        [0, 0.09],
        [0.022 * flip, 0.09, 0.83],
        [0.027 * flip, 0.083, 1.43],
        [0.046 * flip, 0.055, 0.75],
        [0.063 * flip, 0.063, 1.15],
        [0.078 * flip, 0.084, 0.77],
        [0.093 * flip, 0.08, 1.23],
        [0.105 * flip, 0.059, 0.59],
      ]);
      s.panel("plain", x, y + 0.085 * flip, 0.218, 0.215, 0.008, brass);
    }
  }
  return s.group();
}
// A shielded picture light, carried on two curved brass goosenecks.
// The open side of the hood faces the shelves, never the visitor.
function pictureLight(s, roof, center) {
  const y = roof + 0.13,
    z = 0.462;
  for (const sign of [-1, 1]) {
    const x = center + 0.295 * sign;
    s.mode = 3;
    s.box("plain", x, y - 0.037, 0.153, 0.074, 0.074, 0.035, ebony);
    s.box("plain", x, y - 0.037, 0.175, 0.056, 0.062, 0.016, brass);
    s.tube(
      [
        [x, y - 0.038, 0.177],
        [x, y - 0.065, 0.246],
        [x, y - 0.052, 0.318],
        [x, y - 0.021, 0.379],
        [x, y + 0.002, z],
      ],
      0.011,
      brass,
      12,
    );
  }
  // Curved profile, rolled ends, polished central band and dark lower lip.
  s.mode = 0;
  const curve = [
    [-0.055, -0.05, 0.54],
    [-0.055, 0.013, 0.66],
    [-0.042, 0.035, 0.82],
    [-0.023, 0.048, 0.96],
    [0, 0.051, 1.06],
    [0.022, 0.048, 1.32],
    [0.034, 0.04, 1.59],
    [0.038, 0.036, 1.05],
    [0.046, 0.029, 0.76],
    [0.054, 0.012, 0.49],
    [0.057, -0.01, 0.42],
    [0.06, -0.048, 0.37],
    [0.066, -0.052, 0.96],
    [0.065, -0.06, 0.73],
    [0.054, -0.062, 0.38],
    [0.051, -0.06, 0.66],
  ];
  const ref = [0.84, 0.64, 0.36],
    buff = [0.9, 0.74, 0.52];
  for (let i = 1; i < curve.length; i++) {
    const [p, h] = curve[i - 1],
      [q, k, bright] = curve[i];
    for (const dir of [-1, 1]) {
      s.quad(
        "plain",
        [center, y + h, z + p],
        [center + 0.526 * dir, y + h, z + p],
        [center + 0.526 * dir, y + k, z + q],
        [center, y + k, z + q],
        ref,
        [0, 0, 1, 1],
        [bright, bright * 0.7, bright * 0.74, bright],
      );
      for (const x of [0.319, 0.496, 0.528]) {
        s.quad(
          "plain",
          [center + (x - 0.007) * dir, y + h + 0.003, z + p * 1.05],
          [center + (x + 0.007) * dir, y + h + 0.003, z + p * 1.05],
          [center + (x + 0.007) * dir, y + k + 0.003, z + q * 1.05],
          [center + (x - 0.007) * dir, y + k + 0.003, z + q * 1.05],
          buff,
          [0, 0, 1, 1],
          [bright * 0.73, bright * 1.06, bright * 1.16, bright * 0.79],
        );
      }
      s.quad(
        "plain",
        [center + 0.528 * dir, y, z],
        [center + 0.528 * dir, y + h, z + p],
        [center + 0.528 * dir, y + k, z + q],
        [center + 0.528 * dir, y, z],
        brass,
        undefined,
        [0.49, 0.74, 0.65, 0.51],
      );
    }
  }
  s.mode = 4;
  // Only a warm reflection along the lip is visible under the shield.
  s.panel(
    "plain",
    center,
    y - 0.059,
    z + 0.052,
    1.003,
    0.008,
    [1.35, 1.06, 0.59],
  );
  s.quad(
    "plain",
    [center - 0.5, y - 0.033, z + 0.044],
    [center + 0.5, y - 0.033, z + 0.044],
    [center + 0.5, y - 0.033, z - 0.037],
    [center - 0.5, y - 0.033, z - 0.037],
    [1.36, 1.06, 0.69],
  );
  s.mode = 0;
}
export function floorAndCeiling(mat, from, to) {
  const s = new Shop(mat),
    x = (to + from) / 2,
    w = to - from;
  s.mode = 2;
  const plane = (k, y, a, b, length, color) =>
    s.quad(k, [from, y, b], [to, y, b], [to, y, a], [from, y, a], color, [
      0,
      0,
      w / length,
      (b - a) / length,
    ]);
  plane("floor", 0, -0.54, 7, 2.18, 1.17);
  plane("rug", 0.008, 0.91, 2.84, 1.93, 1.03);
  s.mode = 0;
  s.panel("wall", x, 2.3, -0.49, w, 4.62, 1.23, [0, 0, w / 0.85, 4.62 / 0.85]);
  for (const side of [-1, 1]) {
    const wx = side < 0 ? from + 0.66 : to - 0.66;
    s.box("wood", wx, 0.34, -0.405, 1.32, 0.68, 0.195);
    s.box("wood", wx, 0.68, -0.35, 1.32, 0.082, 0.205);
    for (const i of [-1, 1])
      s.panel("door", wx + i * 0.325, 0.337, -0.302, 0.615, 0.478, 1.25);
    s.mode = 4;
    s.panel("window", wx, 1.96, -0.43, 1.14, 2.55, 1.02);
    s.box("wood", wx, 0.725, -0.302, 1.258, 0.075, 0.244, 1.17);
    s.mode = 0;
  }
  s.quad(
    "wall",
    [from, 3.74, -0.51],
    [to, 3.74, -0.51],
    [to, 3.74, 7],
    [from, 3.74, 7],
    1.32,
    [0, 0, w, 7.5],
  );
  for (let k = 0; k < 8; k++)
    s.box("wood", x, 3.673, k * 0.93 - 0.38, w, 0.128, 0.103, 1.04);
  for (let l = from; l < to; l += 0.86)
    s.box("wood", l, 3.676, 3, 0.103, 0.134, 7.7, 0.84);
  s.box("wood", x, 3.568, -0.32, w, 0.089, 0.31, 0.95);
  s.panel("plain", x, 3.573, -0.156, w, 0.012, brass);
  // Brass mouldings in the upper wall.
  for (const y of [3.21, 3.471])
    s.box("wood", x, y, -0.475, w, 0.027, 0.046, 1.32);
  return s.group();
}
export function wallEnd(mat, width, record = false) {
  const s = new Shop(mat);
  s.panel("wall", 0, 1.87, -0.015, width, 3.74, 1.16, [
    0,
    0,
    width / 0.78,
    3.74 / 0.78,
  ]);
  s.box("wood", 0, 0.345, 0, width, 0.69, 0.099);
  for (let x = -width / 2 + 0.326; x < width / 2; x += 0.656)
    s.panel("door", x, 0.344, 0.062, 0.631, 0.502);
  s.box("wood", 0, 0.689, 0.025, width, 0.06, 0.158);
  if (mat.window) {
    s.mode = 4;
    for (const x of [-1.21, 1.213]) {
      s.panel("window", x, 1.99, 0.008, 1.88, 2.68, 1.07);
      s.box("wood", x, 0.713, 0.079, 2.08, 0.088, 0.272, 1.22);
    }
  }
  return s.group();
}
function roman(i) {
  let str = "";
  for (const [n, t] of [
    [1000, "M"],
    [900, "CM"],
    [500, "D"],
    [400, "CD"],
    [100, "C"],
    [90, "XC"],
    [50, "L"],
    [40, "XL"],
    [10, "X"],
    [9, "IX"],
    [5, "V"],
    [4, "IV"],
    [1, "I"],
  ]) {
    while (i >= n) {
      str += t;
      i -= n;
    }
  }
  return str;
}
function plate(g, x, y, w, h, number, name, write) {
  g.fillStyle = "#382112";
  g.fillRect(x, y, w, h);
  g.strokeStyle = "#d2a670";
  g.lineWidth = 4;
  g.strokeRect(x + 6, y + 7, w - 12, h - 14);
  g.fillStyle = "#ffde94";
  g.font = name ? "bold 52px Arial" : "bold 46px Georgia";
  g.textAlign = "center";
  const text = name || roman(number);
  if (write) write(text, x + w / 2, y + 56, w - 62, name ? 52 : 46);
  else g.fillText(text, x + w / 2, y + 56, w - 62);
  for (const q of [-1, 1]) {
    g.fillStyle = "#c69947";
    g.beginPath();
    g.arc(x + w / 2 + q * (w / 2 - 21), y + h / 2, 5, 0, TAU);
    g.fill();
  }
}

function disc(s, x, y, z, r) {
  // Circular edge and a comb of highlights on the exposed vinyl.
  const pt = (angle, rad) => [
    x + rad * Math.cos(angle),
    y + rad * Math.sin(angle),
    z,
  ];
  for (let i = -18; i < 18; i++) {
    const a = (i * TAU) / 80,
      b = a + TAU / 80,
      shine = Math.pow(Math.abs(Math.cos(a * 0.98 - 0.62)), 38);
    for (const [f, o, c] of [
      [0, 0.93, 0.055 + 0.32 * shine],
      [0.93, 0.97, 0.09 + 0.27 * shine],
      [0.97, 0.99, 0.19 + 0.27 * shine],
      [0.99, 1, 0.035],
    ]) {
      s.quad("plain", pt(a, r * f), pt(a, r * o), pt(b, r * o), pt(b, r * f), [
        c,
        c * 0.97,
        c * 1.03,
      ]);
    }
  }
}
// Keep the printed faces parallel to the wall for legibility. The inset
// sheets and two overhanging boards recede towards the right, exposing
// the fore-edge even from the central viewing position.
function hardcover(s, { x, y, z, w, h, overhang }) {
  const left = x - w / 2;
  const right = x + w / 2;
  const board = [0.24, 0.126, 0.079];
  const pt = (x0, y0, t) => [x0 + t * overhang, y0, z - t * 0.078];
  function edge(x0, a, b, pad, color, shade) {
    s.quad(
      "plain",
      pt(x0, y + pad, a),
      pt(x0, y + pad, b),
      pt(x0, y + h - pad, b),
      pt(x0, y + h - pad, a),
      color,
      undefined,
      shade,
    );
  }
  function ends(a, b, pad, color) {
    for (const v of [y + pad, y + h - pad]) {
      s.quad(
        "plain",
        pt(left, v, a),
        pt(right - pad, v, a),
        pt(right - pad, v, b),
        pt(left, v, b),
        color,
        undefined,
        [1.1, 1.1, 0.73, 0.73],
      );
    }
  }
  edge(left, 0, 1, 0, board);
  for (const a of [0, 0.91]) {
    edge(right, a, a + 0.09, 0, board, [0.92, 0.58, 0.67, 1.2]);
    ends(a, a + 0.09, 0, board);
  }
  s.panel("plain", x + overhang, y + h / 2, z - 0.078, w, h, board);
  const pad = 0.004;
  ends(0.09, 0.91, pad, page);
  // A few signatures with lightly shaded seams give the paper depth.
  const cuts = [0.09, 0.28, 0.43, 0.66, 0.81, 0.91];
  for (let i = 1; i < cuts.length; i++) {
    const shadow = i === cuts.length - 1 ? 0.53 : 0.83;
    edge(right - pad, cuts[i - 1], cuts[i], pad, page, [
      0.95,
      shadow,
      shadow * 1.1,
      1.13,
    ]);
  }
}
function binding(s, it, uv) {
  const { x, y, z, w, h, b } = it;
  const shade = [0.2, 0.123, 0.075];
  const a = x - w * 0.65 - 0.019,
    c = x + w * 0.65 + 0.019,
    front = Math.min(0.099, z + 0.044);
  s.quad(
    "shadow",
    [a, y + 0.002, front],
    [c, y + 0.002, front],
    [c, y + 0.002, -0.354],
    [a, y + 0.002, -0.354],
  );
  s.panel(
    "shadow",
    x + 0.042,
    y + h * 0.456,
    -0.358,
    w * 1.29 + 0.139,
    h * 1.09,
  );
  if (b.kind === "audio") {
    disc(s, x + w * 0.5 - 0.062, y + h * 0.5, z - 0.03, h * 0.49);
    s.box("plain", x, y + h * 0.5, z - 0.0125, w, h, 0.025, shade, null);
  } else {
    hardcover(s, it);
  }
  s.mode = 1.25;
  s.panel("ink", x, y + h * 0.5, z + jacket.ink, w, h, 1, uv);
  s.mode = 1;
}

// A section owns one atlas. Only neighbouring sections keep GPU resources.
export function fillSection(
  { items: data, kind, name, rowSizes, labels = [] },
  index,
  shader,
  serial,
  rows,
  images,
) {
  const items = shelves(data, kind, index + 1, rows, rowSizes, images);
  const w = Math.max(1, ...items.map((it) => it.rect[0] + it.rect[2]));
  const h = Math.max(1, ...items.map((it) => it.rect[1] + it.rect[3]));
  const ink = paint(w, h, (g) => {
    g.fillStyle = "#452916";
    g.fillRect(0, 0, w, h);
    for (const it of items) {
      const [x, y, width, height] = it.rect;
      g.save();
      g.translate(x, y);
      paintCover(g, it.b, it.seed, width, height, it.image);
      g.restore();
    }
  });
  const map = paper(ink);
  map.anisotropy = 8;
  const mat = shader.make(map, true);
  const plates = labels.slice();
  if (!plates.some((p) => p.shelf === 3)) plates.push({ name, shelf: 3 });
  const badge = paper(
    paint(1010, 80 * plates.length, (g, w) => {
      plates.forEach((p, i) =>
        plate(g, 0, 80 * i, p.name ? w : 340, 80, index + 1, p.name),
      );
    }),
  );
  badge.anisotropy = 8;
  const tag = shader.make(badge, true);
  const prints = [];
  const s = new Shop({ ...shader.materials, ink: mat, tag });
  s.mode = 1;
  for (const it of items) {
    s.id = it.key = serial();
    s.mode = 1;
    const [x, y, iw, ih] = it.rect;
    prints.push({
      item: it,
      x: index * W + it.x,
      y: it.y + it.h / 2,
      z: it.z + jacket.ink,
      w: it.w,
      h: it.h,
      iw,
      ih,
      inset: 2,
      paint: (g, write) =>
        paintCover(g, it.b, it.seed, iw, ih, it.image, write),
    });
    binding(s, it, [
      (x + 2) / w,
      1 - (y + ih - 2) / h,
      (x + iw - 2) / w,
      1 - (y + 2) / h,
    ]);
  }
  s.mode = 4;
  s.id = 0;
  plates.forEach(({ name, shelf }, i) => {
    const bottom = shelf === 3;
    const width = name
      ? bottom
        ? 1.1
        : Math.min(1.3, Math.max(0.88, name.length * 0.042))
      : 0.318;
    const height = bottom ? 0.084 : 0.068;
    const y = bottom ? 0.615 : Y + P * (3 - shelf) - height / 2;
    const z = bottom ? 0.23 : 0.112;
    s.box("plain", 0, y, z, width, height, 0.012, brass);
    const iw = name ? 1010 : 340;
    prints.push({
      x: index * W,
      atlasY: i * 80,
      y,
      z: z + 0.008,
      w: width - 0.008,
      h: height - 0.003,
      iw,
      ih: 80,
      inset: 0,
      paint: (g, write) => plate(g, 0, 0, iw, 80, index + 1, name, write),
    });
    s.panel("tag", 0, y, z + 0.008, width - 0.008, height - 0.003, 1.15, [
      0,
      1 - (i + 1) / plates.length,
      name ? 1 : 340 / 1010,
      1 - i / plates.length,
    ]);
  });
  const group = s.group();
  return {
    items,
    prints,
    group,
    map,
    badge,
    dispose() {
      map.dispose();
      badge.dispose();
      mat.dispose();
      tag.dispose();
      group.children.forEach((o) => o.geometry.dispose());
      group.removeFromParent();
    },
  };
}
