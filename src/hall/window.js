// Morning in the park seen through a mahogany fanlight. The arched silhouette
// occupies the complete canvas and the spring line is at exactly 450 px.
export function windowArt() {
  const W = 900,
    H = 1280,
    PI = Math.PI,
    TAU = 2 * PI;
  const layer = () => {
    const c = document.createElement("canvas");
    c.width = W;
    c.height = H;
    return c.getContext("2d", { willReadFrequently: true });
  };
  const g = layer(),
    p = layer();
  let seed = 7838641;
  function rand() {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  }
  function fillGradient(gr, stops) {
    for (const [at, color] of stops) gr.addColorStop(at, color);
    return gr;
  }
  function glow(ctx, x, y, r, stops) {
    ctx.fillStyle = fillGradient(
      ctx.createRadialGradient(x, y, 0, x, y, r),
      stops,
    );
    ctx.fillRect(x - r, y - r, r * 2, r * 2);
  }
  function line(ctx, w, col) {
    ctx.lineWidth = w;
    ctx.strokeStyle = col;
    ctx.stroke();
  }
  function blob(x, y, rx, ry, color) {
    p.fillStyle = color;
    p.beginPath();
    p.ellipse(x, y, rx, ry, 0, 0, TAU);
    p.fill();
  }
  function between(a, b) {
    return a + (b - a) * rand();
  }
  function choose(palette) {
    return palette[(palette.length * rand()) | 0];
  }

  const arch = new Path2D();
  arch.moveTo(0, H);
  arch.lineTo(0, 450);
  arch.arc(450, 450, 450, PI, TAU);
  arch.lineTo(W, H);
  arch.closePath();
  g.clip(arch);
  g.fillStyle = fillGradient(g.createLinearGradient(0, 0, 0, H), [
    [0, "#b1d1dc"],
    [0.36, "#fff7df"],
    [0.65, "#fff9da"],
    [0.779, "#fff3ca"],
    [0.78, "#dbd8a0"],
    [1, "#a59d57"],
  ]);
  g.fillRect(0, 0, W, H);
  function bake(blur, opacity) {
    g.save();
    g.globalAlpha = opacity;
    g.filter = "blur(" + blur + "px)";
    g.drawImage(p.canvas, 0, 0);
    g.restore();
    p.clearRect(0, 0, W, H);
  }
  // Several layers of backlit foliage. Soft out-of-focus disks and fine
  // sprays at the edge of each crown suggest leaf clusters at a distance.
  const distant = [
    "#84918a",
    "#a1ae9c",
    "#a8ab76",
    "#beb584",
    "#d5bd72",
    "#dbb778",
  ];
  const ochre = [
    "#956341",
    "#ad702d",
    "#ba7d2c",
    "#b68932",
    "#df9f36",
    "#f4c455",
    "#eed880",
  ];
  const olive = [
    "#546237",
    "#716d2c",
    "#929333",
    "#a9ab42",
    "#d7ba38",
    "#e8c345",
    "#f1dc90",
  ];
  const dark = [
    "#3b4534",
    "#4c5130",
    "#535122",
    "#68621d",
    "#8d7825",
    "#a58828",
    "#c3912b",
  ];
  function crown(x, y, r, palette, fine = false) {
    if (x < -2 * r || x > W + 2 * r || y < -2 * r || y > H + 2 * r) return;
    for (let i = 0; i < 11; i++) {
      const size = between(0.17, 0.45) * r;
      const a = rand() * TAU,
        t = rand() * 0.83 * r;
      const xx = x + Math.cos(a) * t,
        yy = y + Math.sin(a) * t * 0.84;
      p.globalAlpha = between(0.29, 0.79);
      blob(xx, yy, size, size * 0.81, choose(palette));
      const pieces = fine ? 11 : 5;
      p.globalAlpha = between(0.48, 0.94);
      for (let j = 0; j < pieces; j++) {
        const dx = xx + between(-1.15, 1.15) * size;
        const dy = yy + between(-1, 1) * size;
        const d = Math.max(0.8, between(0.07, 0.34) * size);
        blob(dx, dy, d, d * between(0.45, 1.28), choose(palette));
      }
    }
    p.globalAlpha = 1;
  }
  function branch(x, y, dir, len, w, n, palette, bark) {
    const dx = Math.cos(dir) * len,
      dy = Math.sin(dir) * len;
    const ex = x + dx,
      ey = y + dy;
    p.beginPath();
    p.moveTo(x, y);
    p.lineTo(x + 0.36 * dx + between(-0.09, 0.09) * len, y + 0.38 * dy);
    p.lineTo(x + 0.72 * dx, y + 0.73 * dy + between(-0.08, 0.08) * len);
    p.lineTo(ex, ey);
    line(p, w, bark);
    if (n <= 0) {
      if (rand() < 0.92)
        crown(ex, ey, len * between(0.68, 1.37), palette, true);
      return;
    }
    for (let i = -1; i <= 1; i++) {
      if (i === 0 && rand() < 0.42) continue;
      const angle = dir + i * between(0.22, 0.86) + between(-0.22, 0.22);
      branch(
        ex,
        ey,
        angle,
        len * between(0.55, 0.79),
        w * between(0.51, 0.7),
        n - 1,
        palette,
        bark,
      );
    }
  }
  p.lineCap = "round";
  p.lineJoin = "round";
  // Far bank and distant trees.
  for (let i = 0; i < 48; i++) {
    const x = between(-40, W + 40),
      h = rand() * 230 + 65;
    p.fillStyle = "#9e9d7a";
    p.fillRect(x - 1, 955 - h, 3, h + 38);
    crown(x, 974 - h, between(35, 112), distant);
  }
  for (let i = 0; i < 84; i++)
    crown(rand() * W, between(937, 1000), between(12, 47), distant);
  bake(9, 0.78);
  // A lit clearing through the trees and a path bending towards the water.
  p.fillStyle = fillGradient(p.createLinearGradient(0, 987, 0, H), [
    [0, "#c5bb77"],
    [0.22, "#d4bd62"],
    [0.61, "#b7a654"],
    [1, "#86823c"],
  ]);
  p.fillRect(-10, 987, W + 20, H - 980);
  for (let i = 0; i < 770; i++) {
    const x = rand() * W,
      y = between(980, H);
    p.globalAlpha = 0.18;
    const col = choose(olive);
    blob(x, y, between(2, 32), between(1, 4), col);
  }
  p.globalAlpha = 1;
  p.beginPath();
  p.moveTo(440, 990);
  p.bezierCurveTo(630, 1038, 660, 1035, 457, 1109);
  p.bezierCurveTo(322, 1159, 232, 1206, 210, H);
  p.lineTo(643, H);
  p.bezierCurveTo(410, 1174, 556, 1141, 645, 1081);
  p.bezierCurveTo(711, 1037, 590, 1009, 455, 990);
  p.fillStyle = "#ede0b7";
  p.fill();
  // The long cast shadows break up the foreground.
  for (let i = 0; i < 17; i++) {
    p.beginPath();
    const x = rand() * W,
      y = between(1004, 1300);
    p.moveTo(x, y);
    p.lineTo(x + between(30, 500), y + between(5, 63));
    line(p, between(3, 21), "#77604242");
  }
  bake(4.5, 1);
  for (let i = 0; i < 16; i++) {
    const x = between(-130, 240) + (i % 2 ? 715 : 0);
    const y = between(972, 1050);
    const h = between(112, 198);
    p.beginPath();
    p.moveTo(x, y);
    p.lineTo(x, y - h * 1.61);
    line(p, between(3, 12), "#71543d");
    branch(
      x,
      y - h,
      -PI * 0.5,
      h * 0.55,
      5,
      3,
      i % 3 === 0 ? ochre : olive,
      "#755a3d",
    );
    crown(x, y - h * 1.8, h * 0.33, i % 3 === 0 ? ochre : olive);
  }
  for (let i = 0; i < 35; i++)
    crown(rand() * W, between(974, 1015), between(12, 28), olive);
  bake(4.85, 0.77);
  glow(g, 465, 785, 565, [
    [0, "#fffae7ef"],
    [0.44, "#fff3c8a6"],
    [1, "#fdedca00"],
  ]);

  // Near trees frame a bright central opening.
  p.beginPath();
  p.moveTo(910, H);
  p.bezierCurveTo(894, 1105, 884, 900, 859, 724);
  p.lineTo(790, 558);
  p.lineTo(854, 693);
  p.lineTo(935, 515);
  p.lineTo(922, H);
  p.fillStyle = "#4b3624";
  p.fill();
  for (const [x, y, dir, len, w, pal] of [
    [903, 1024, -1.64, 280, 43, dark],
    [871, 784, -2.09, 195, 19, ochre],
    [879, 694, -1.56, 226, 26, olive],
    [860, 672, -2.53, 155, 12, olive],
    [962, 505, -2.29, 221, 21, ochre],
    [950, 287, -2.56, 155, 13, olive],
    [-17, 837, -1.44, 194, 19, ochre],
    [-38, 726, -0.76, 121, 11, olive],
    [-69, 576, -0.82, 188, 28, ochre],
    [-50, 335, -0.98, 144, 8, olive],
  ])
    branch(x, y, dir, len, w, 5, pal, "#4e3623");
  for (let i = 0; i < 72; i++) {
    const x = rand() * 309;
    crown(
      i % 2 ? x : W - x,
      between(1080 + x * 0.31, 1290),
      between(26, 76),
      i % 6 < 2 ? olive : dark,
    );
  }
  bake(2.6, 0.93);
  // Closer layers of mottled, sunlit leaves partly obscure the canopy.
  function twigs(x, y, bearing, length, depth, palette) {
    if (x < -150 || x > 1050 || y < -20 || y > H + 40) return;
    const X = x + Math.cos(bearing) * length,
      Y = y + Math.sin(bearing) * length;
    p.beginPath();
    p.moveTo(x, y);
    p.quadraticCurveTo(
      (x + X) * 0.5 + length * between(-0.18, 0.18),
      (y + Y) * 0.5,
      X,
      Y,
    );
    line(p, Math.max(0.7, length * 0.036), "#5f391eb3");
    if (depth > 0) {
      for (let i = -1; i <= 1; i++) {
        twigs(
          X,
          Y,
          bearing + between(-0.23, 0.23) + i * between(0.29, 0.79),
          length * between(0.43, 0.82),
          depth - 1,
          palette,
        );
      }
    } else {
      for (let j = 0; j < 30; j++) {
        const a = rand() * TAU,
          r = rand() * 24;
        p.fillStyle = choose(palette);
        p.globalAlpha = between(0.44, 0.99);
        p.beginPath();
        p.ellipse(
          X + r * Math.cos(a),
          Y + r * Math.sin(a),
          between(1.2, 5),
          between(1.4, 8),
          a,
          0,
          TAU,
        );
        p.fill();
      }
    }
    p.globalAlpha = 1;
  }
  twigs(928, 147, 2.78, 107, 4, ochre);
  twigs(856, 429, -2.25, 115, 4, olive);
  twigs(916, 358, 2.97, 116, 4, ochre);
  twigs(-38, 536, -0.41, 98, 4, olive);
  twigs(-25, 347, -0.57, 126, 4, ochre);
  twigs(-30, 696, -0.6, 95, 4, ochre);
  for (let i = 0; i < 13; i++) {
    const x = rand() * 204;
    twigs(
      i % 2 ? x : W - x,
      1291,
      -PI * 0.5 + between(-0.35, 0.35),
      between(48, 87),
      3,
      i % 3 ? dark : olive,
    );
  }
  bake(1.76, 0.86);

  // Backlit mist, lens scattering and a few isolated glints.
  glow(g, 307, 386, 605, [
    [0, "#fffef7"],
    [0.24, "#ffffeed9"],
    [0.59, "#ffecac6b"],
    [1, "#ffe29e00"],
  ]);
  g.save();
  g.globalCompositeOperation = "screen";
  glow(g, 390, 653, 466, [
    [0, "#fff1d1c2"],
    [0.45, "#ffd8846f"],
    [1, "#ff943400"],
  ]);
  glow(g, 304, 385, 360, [
    [0, "#fff6cf"],
    [0.34, "#ffbf6399"],
    [1, "#ff943400"],
  ]);
  for (let i = 0; i < 120; i++) {
    const x = between(20, 880),
      y = between(260, 1190);
    if (Math.abs(x - 450) < 210 || (y > 690 && y < 1130)) continue;
    glow(g, x, y, between(2, 9), [
      [0, "#fff3b877"],
      [0.81, "#ffd99253"],
      [1, "#ffc47800"],
    ]);
  }
  g.restore();
  // Small variations in the crown glass refract the park behind the window.
  const image = g.getImageData(0, 0, W, H),
    rgba = image.data,
    src = rgba.slice();
  for (let y = 1; y < H - 1; y++) {
    const t = Math.round(
      Math.sin(y * 0.07) * 0.88 + Math.sin(y * 0.031) * 0.58,
    );
    for (let x = 3; x < W - 3; x++) {
      const i = (y * W + x) * 4;
      if (!src[i + 3]) continue;
      const off = (t + Math.round((rand() - 0.5) * 1.34)) * 4;
      const grit = (rand() - 0.5) * 6;
      for (let j = 0; j < 3; j++) rgba[i + j] = src[i + j + off] + grit;
    }
  }
  g.putImageData(image, 0, 0);

  // Timber glazing bars, a fine light-catching bead on the reveal and
  // deeper shadows where a horizontal tenon meets its stile.
  function bar(x1, y1, x2, y2, w = 13) {
    g.save();
    g.translate(x1, y1);
    g.rotate(Math.atan2(y2 - y1, x2 - x1));
    const length = Math.hypot(x2 - x1, y2 - y1);
    g.fillStyle = fillGradient(g.createLinearGradient(0, -w / 2, 0, w / 2), [
      [0, "#713b1e"],
      [0.09, "#c38c56"],
      [0.15, "#925f39"],
      [0.26, "#58321c"],
      [0.34, "#4c2b18"],
      [0.77, "#422312"],
      [0.85, "#26150f"],
      [0.94, "#613819"],
      [1, "#e0ab68"],
    ]);
    g.fillRect(0, -w / 2, length, w);
    for (let i = 0; i < (length * w) / 79; i++) {
      const depth = (rand() - 0.5) * w * 0.87;
      const pos = rand() * length;
      g.beginPath();
      g.moveTo(pos, depth);
      g.lineTo(
        Math.min(pos + rand() * 139, length),
        depth + between(-0.86, 0.86),
      );
      line(g, 0.74, rand() < 0.48 ? "#ffe49a1a" : "#160e071e");
    }
    g.restore();
  }
  function arc(r, w, base = "#44271a", shine = "#bf874b") {
    g.beginPath();
    g.arc(450, 450, r, PI, TAU);
    line(g, w, base);
    g.beginPath();
    g.arc(450, 450, r - w * 0.42, PI, TAU);
    line(g, w * 0.14, shine);
  }
  // Curved fanlight with a narrow amber leaded border.
  arc(371, 44, "#d796355c", "#fff1be99");
  for (let i = 1; i < 8; i++) {
    const a = PI + (i * PI) / 8,
      dx = Math.cos(a),
      dy = Math.sin(a);
    bar(450 + 82 * dx, 450 + 82 * dy, 450 + 439 * dx, 450 + 439 * dy, 11);
  }
  for (const r of [348, 394]) arc(r, 5, "#563920", "#d49243");
  for (let j = 0; j < 8; j++) {
    g.save();
    g.translate(450, 450);
    g.rotate(((j - 3.5) * PI) / 8);
    g.beginPath();
    g.moveTo(-72, -364);
    g.lineTo(-20, -370);
    g.lineTo(0, -391);
    g.lineTo(20, -370);
    g.lineTo(0, -349);
    g.lineTo(-20, -370);
    g.fillStyle = "#926023a9";
    g.fill();
    line(g, 3, "#604026");
    g.beginPath();
    g.moveTo(20, -370);
    g.lineTo(72, -364);
    line(g, 3, "#604026");
    g.restore();
  }
  arc(84, 15);
  arc(72, 3);
  for (let i = 0; i < 4; i++) {
    g.fillStyle = ["#ffbd3410", "#96aadb08", "#d5e9e508", "#859d8e15"][i];
    g.fillRect(i * 210 + 30, 452, 210, H - 452);
  }
  for (let j = 1; j <= 3; j++)
    bar(30 + j * 210, 1280, 30 + j * 210, 450, j === 2 ? 22 : 14);
  for (let j = 1; j <= 2; j++) {
    for (let i = 0; i < 4; i++)
      bar(32 + i * 210, 450 + j * 267, 28 + (i + 1) * 210, 450 + j * 267, 15);
  }
  bar(6, 449, 894, 449, 34);
  bar(6, 467, 894, 467, 6);
  // The outer jamb wraps continuously around the arch.
  for (const [inset, width, color] of [
    [19, 38, "#472718"],
    [17, 34, "#694127"],
    [15, 30, "#855335"],
    [32, 8, "#482415"],
    [32, 5, "#8f5a34"],
    [33, 2, "#bf8447"],
    [23, 7, "#593117"],
    [21, 1, "#cf9052"],
    [17, 3, "#59361b"],
    [16, 1, "#bc814d"],
    [4, 6, "#663617"],
    [6, 2, "#b27843"],
  ]) {
    g.beginPath();
    g.moveTo(inset, H);
    g.lineTo(inset, 450);
    g.arc(450, 450, 450 - inset, PI, TAU);
    g.lineTo(W - inset, H);
    g.lineTo(inset, H);
    line(g, width, color);
  }
  bar(0, 1263, 900, 1263, 35);
  // Short, intermittent burnished lines in the curved veneer.
  for (let i = 0; i < 780; i++) {
    const r = between(415, 449),
      angle = between(PI, TAU);
    g.beginPath();
    g.arc(450, 450, r, angle, Math.min(TAU, angle + between(0.015, 0.19)));
    line(g, 0.8, rand() > 0.58 ? "#ffc67821" : "#120c081a");
  }
  for (let i = 0; i < 640; i++) {
    const x = between(1, 35),
      y = between(450, H);
    const edge = rand() < 0.5 ? x : W - x;
    g.beginPath();
    g.moveTo(edge, y);
    g.lineTo(edge + between(-0.5, 0.5), Math.min(H, y + between(5, 138)));
    line(g, 0.65, rand() > 0.58 ? "#ffc67821" : "#120c081a");
  }
  // A little spill softens the sun-side muntins; avoid clipping the rest.
  g.save();
  g.globalCompositeOperation = "source-atop";
  glow(g, 295, 359, 346, [
    [0, "#fff3b29a"],
    [0.39, "#ffd7773d"],
    [1, "#f8a94800"],
  ]);
  glow(g, 295, 359, 138, [
    [0, "#fffef8f8"],
    [0.14, "#fffdf2d1"],
    [0.58, "#fff6bc52"],
    [1, "#ffd87900"],
  ]);
  g.restore();
  return g.canvas;
}
