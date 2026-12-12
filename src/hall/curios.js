import {
  Shop,
  paint,
  paper,
  brass,
  gold,
  ebony,
  page,
  TAU,
  rand,
} from "./craft.js";

const sin = Math.sin,
  cos = Math.cos;
const walnut = [0.304, 0.135, 0.068],
  bronze = [0.5, 0.32, 0.14],
  ivory = [1, 0.84, 0.59];
function strokes(g, points, fill, stroke) {
  g.beginPath();
  for (let i = 0; i < points.length; i += 2) g.lineTo(points[i], points[i + 1]);
  if (fill) {
    g.closePath();
    g.fillStyle = fill;
    g.fill();
  }
  if (stroke) {
    g.strokeStyle = stroke;
    g.stroke();
  }
}
function globeMap() {
  // Longitudes, latitudes. Deliberately spare outlines in the style of a pocket globe.
  return paint(768, 384, (g, w, h) => {
    const seed = rand(392);
    g.fillStyle = "#5a8683";
    g.fillRect(0, 0, w, h);
    g.save();
    g.translate(w / 2, h / 2);
    g.scale(w / 360, -h / 180);
    g.lineWidth = 1.1;
    const land = [
      [
        -17, 15, -16, 22, -10, 28, -6, 34, 1, 36, 10, 37, 13, 32, 18, 31, 21,
        33, 31, 31, 39, 17, 44, 12, 51, 12, 49, 5, 43, -2, 40, -9, 40, -16, 35,
        -20, 33, -27, 25, -34, 18, -35, 14, -25, 11, -17, 13, -7, 9, 0, 9, 5, 3,
        6, -4, 5, -10, 6, -17, 13,
      ],
      [
        -9, 36, -9, 43, -2, 44, -5, 48, 0, 49, 5, 52, 11, 55, 10, 58, 15, 56,
        22, 56, 26, 60, 24, 65, 18, 65, 16, 57, 8, 58, 5, 61, 11, 65, 21, 69,
        30, 71, 41, 68, 38, 66, 32, 65, 41, 63, 46, 67, 65, 69, 72, 72, 69, 66,
        82, 73, 99, 77, 118, 73, 124, 72, 129, 74, 135, 72, 151, 71, 160, 69,
        180, 68, 180, 62, 170, 61, 164, 55, 159, 51, 155, 55, 162, 61, 145, 59,
        140, 54, 134, 54, 142, 47, 140, 44, 130, 40, 128, 34, 124, 35, 124, 40,
        118, 38, 121, 29, 115, 23, 108, 21, 105, 16, 109, 12, 105, 9, 100, 15,
        104, 2, 100, 3, 97, 15, 92, 21, 88, 22, 83, 17, 78, 8, 74, 12, 70, 21,
        65, 25, 58, 26, 53, 28, 47, 31, 53, 24, 58, 23, 59, 19, 51, 15, 44, 13,
        39, 20, 35, 29, 35, 33, 29, 36, 31, 40, 39, 41, 34, 45, 30, 46, 26, 42,
        23, 39, 23, 35, 18, 40, 14, 44, 12, 45, 17, 40, 16, 38, 10, 43, 6, 43,
        3, 42, 0, 39, -5, 36,
      ],
      [
        -168, 65, -162, 70, -144, 71, -134, 68, -112, 67, -93, 69, -88, 64, -95,
        61, -92, 56, -83, 54, -79, 51, -76, 58, -79, 62, -63, 60, -57, 53, -66,
        48, -63, 45, -70, 44, -75, 37, -80, 31, -80, 25, -84, 27, -90, 30, -97,
        27, -96, 19, -90, 19, -86, 22, -88, 15, -83, 14, -82, 9, -79, 8, -83, 7,
        -88, 12, -95, 16, -103, 18, -112, 26, -115, 33, -122, 37, -125, 48,
        -135, 56, -138, 59, -144, 60, -149, 59, -162, 55, -165, 60, -159, 63,
      ],
      [
        -81, 9, -77, 9, -74, 12, -62, 10, -52, 4, -49, 0, -38, -4, -34, -7, -39,
        -18, -41, -22, -49, -26, -58, -35, -63, -42, -66, -48, -70, -55, -75,
        -51, -74, -42, -72, -36, -70, -23, -75, -14, -80, -7, -80, -1, -77, 3,
      ],
      [-73, 78, -56, 81, -30, 83, -15, 80, -20, 70, -44, 60, -54, 65, -52, 72],
      [-8, 50, -4, 53, -6, 58, -3, 59, 1, 52],
      [-11, 52, -9, 55, -6, 54, -7, 51],
      [-24, 65, -14, 67, -14, 64, -20, 63],
      [-85, 22, -80, 23, -74, 20, -78, 20],
      [-71, 20, -69, 18, -74, 18],
      [49, -13, 50, -19, 45, -26, 44, -21],
      [
        113, -23, 117, -17, 122, -17, 128, -12, 137, -15, 142, -11, 146, -18,
        153, -26, 151, -34, 146, -38, 139, -35, 134, -32, 130, -32, 123, -34,
        115, -34,
      ],
      [102, 0, 106, -4, 105, -7, 99, -3, 96, 5],
      [109, 2, 118, 7, 118, 1, 115, -4, 110, -3],
      [130, -3, 138, -2, 147, -5, 151, -10, 139, -8],
      [130, 31, 135, 35, 140, 38, 142, 44, 144, 44, 141, 35, 136, 33],
    ];
    for (const outline of land) strokes(g, outline, "#e3bd78", "#79502a");
    for (let i = 0; i < 440; i++) {
      const x = seed() * 360 - 180,
        y = seed() * 142 - 60;
      g.fillStyle = "#79432151";
      g.fillRect(x, y, 0.35, 1.35);
    }
    for (let i = -180; i <= 180; i += 10) {
      g.fillStyle = i % 30 ? "#3d241e60" : "#37171296";
      g.fillRect(i, -90, 0.32, 180);
      g.fillRect(-180, i, 360, 0.32);
    }
    for (const i of [-23, 0, 23]) {
      g.fillStyle = "#8d3420a8";
      g.fillRect(-180, i, 360, 0.78);
    }
    g.restore();
    for (const [text, x, y] of [
      ["AFRICA", 419, 174],
      ["ASIA", 545, 104],
      ["AMERICA", 264, 221],
      ["PACIFIC", 120, 190],
      ["ATLANTIC", 338, 144],
      ["EUROPA", 418, 84],
      ["INDIA", 545, 152],
    ]) {
      g.fillStyle = "#371e11";
      g.font = "bold 9px Georgia";
      g.textAlign = "center";
      g.fillText(text, x, y);
    }
    for (let i = 0; i < 18000; i++) {
      g.fillStyle = seed() < 0.5 ? "#13080025" : "#ffebbd24";
      g.fillRect(seed() * w, seed() * h, 1, 1);
    }
  });
}
function globe(s) {
  const x = -0.015,
    y = 0.23,
    z = -0.14,
    r = 0.151;
  const spin = 0.64,
    tilt = -0.34,
    C = cos(tilt),
    S = sin(tilt);
  const vec = (a, b, c) => [C * a - S * b, S * a + C * b, c];
  const place = ([a, b, c]) => [x + a, y + b, z + c];
  const vertex = (i, j) => {
    const u = i / 40,
      v = j / 22,
      latitude = (v - 0.5) * Math.PI,
      longitude = TAU * (u - 0.5) + spin;
    const normal = vec(
      sin(longitude) * cos(latitude),
      sin(latitude),
      cos(longitude) * cos(latitude),
    );
    const [a, b, c] = normal;
    const spec = Math.max(0, -a * 0.36 + b * 0.58 + c * 0.725) ** 19;
    return [
      place(normal.map((m) => m * r)),
      0.59 + 0.65 * Math.max(0, -a * 0.42 + b * 0.66 + c * 0.61) + spec * 0.47,
    ];
  };
  for (let j = 0; j < 22; j++)
    for (let i = 0; i < 40; i++) {
      const p = [
        vertex(i, j),
        vertex(i + 1, j),
        vertex(i + 1, j + 1),
        vertex(i, j + 1),
      ];
      if (p.every(([v]) => v[2] < z - 0.12)) continue;
      s.quad(
        "globe",
        ...p.map((n) => n[0]),
        1.1,
        [i / 40, j / 22, (i + 1) / 40, (j + 1) / 22],
        p.map((n) => n[1]),
      );
    }
  // Fixed meridian and engraved horizon ring.
  s.mode = 3;
  for (let i = 0; i < 56; i++) {
    const a = (TAU * i) / 56,
      b = (TAU * (i + 1)) / 56;
    const arc = (a, d, f) => place(vec(cos(a) * d, sin(a) * d, f));
    const ring = (a, d, f) => place([cos(a) * d, f, sin(a) * d]);
    for (const pt of [arc, ring]) {
      const d = pt === arc ? 0.17 : 0.195;
      const lit = 0.94 + 0.35 * cos(a - 1.8);
      s.quad(
        "plain",
        pt(a, d, 0.007),
        pt(b, d, 0.007),
        pt(b, d - 0.013, 0.007),
        pt(a, d - 0.013, 0.007),
        gold,
        undefined,
        [lit, lit, lit, lit],
      );
      s.quad(
        "plain",
        pt(a, d, 0.007),
        pt(b, d, 0.007),
        pt(b, d, -0.007),
        pt(a, d, -0.007),
        i % 3 ? brass : gold,
      );
      s.quad(
        "plain",
        pt(a, d - 0.013, 0.007),
        pt(b, d - 0.013, 0.007),
        pt(b, d - 0.013, -0.007),
        pt(a, d - 0.013, -0.007),
        bronze,
      );
      s.quad(
        "plain",
        pt(a, d, 0.0071),
        pt(a + 0.012, d, 0.0071),
        pt(a + 0.012, d - 0.008, 0.0071),
        pt(a, d - 0.008, 0.0071),
        ebony,
      );
    }
  }
  for (const sign of [-1, 1]) {
    const points = [0.147, 0.164, 0.181].map((v) => place(vec(0, v * sign, 0)));
    s.tube(points, 0.007, gold, 3);
    const [px, py, pz] = points[2];
    s.turn(
      px,
      py,
      pz,
      [
        [-0.008, 0],
        [0, 0.012],
        [0.008, 0],
      ],
      gold,
      10,
    );
    s.tube(
      [
        [x + sign * 0.075, 0.039, z],
        [x + sign * 0.14, 0.066, z],
        [x + sign * 0.168, 0.157, z],
        [x + sign * 0.179, 0.223, z],
      ],
      0.0053,
      brass,
      10,
    );
  }
  // Turned mahogany foot with a spun brass collar.
  s.mode = 0;
  s.turn(
    x,
    0,
    z,
    [
      [0, 0.113],
      [0.01, 0.115],
      [0.015, 0.116],
      [0.021, 0.106],
      [0.024, 0.085],
      [0.031, 0.075],
      [0.036, 0.034],
      [0.046, 0.045],
      [0.056, 0.026],
      [0.066, 0.026],
      [0.069, 0],
    ],
    walnut,
    22,
  );
  s.turn(
    x,
    0,
    z,
    [
      [0.011, 0.116],
      [0.015, 0.116],
      [0.019, 0.11],
    ],
    gold,
    22,
  );
  s.turn(
    x,
    0,
    z,
    [
      [0.047, 0.043],
      [0.051, 0.044],
      [0.055, 0.035],
    ],
    brass,
    22,
  );
}
function telescope(s) {
  const x = -0.468,
    z = -0.125;
  s.mode = 3;
  // Tilted spyglass, ocular at the small end.
  const position = (d, a, r) => [
    x + d * 0.956 + sin(a) * r * 0.292,
    0.272 - d * 0.292 + sin(a) * r * 0.956,
    z + cos(a) * r,
  ];
  const profile = [
    [-0.212, 0.059],
    [-0.207, 0.06],
    [-0.201, 0.058],
    [-0.195, 0.05],
    [-0.17, 0.049],
    [-0.163, 0.054],
    [-0.151, 0.054],
    [-0.15, 0.046],
    [0.022, 0.043],
    [0.025, 0.049],
    [0.042, 0.049],
    [0.046, 0.035],
    [0.106, 0.035],
    [0.106, 0.027],
    [0.16, 0.027],
    [0.165, 0.02],
    [0.18, 0.02],
    [0.18, 0.026],
    [0.202, 0.026],
    [0.202, 0],
  ];
  for (let j = 0; j < profile.length - 1; j++) {
    const tint = [3, 6, 8, 10, 15, 17].includes(j)
      ? ebony
      : j === 7
        ? brass
        : gold;
    for (let i = 0; i < 16; i++) {
      const p = (n, k) =>
        position(profile[n][0], (TAU * k) / 16, profile[n][1]);
      const light = (t) =>
        0.58 +
        0.41 * sin((t * TAU) / 16) +
        0.75 * Math.max(0, cos(((t - 2) * TAU) / 16)) ** 10;
      s.quad(
        "plain",
        p(j, i),
        p(j + 1, i),
        p(j + 1, i + 1),
        p(j, i + 1),
        tint,
        undefined,
        [light(i), light(i), light(i + 1), light(i + 1)],
      );
    }
  }
  for (let j = 0; j < 16; j++) {
    const pt = (i, r) => position(-0.211, (i * TAU) / 16, r);
    s.quad(
      "plain",
      pt(j, 0),
      pt(j, 0.059),
      pt(j + 1, 0.059),
      pt(j + 1, 0),
      [0.12, 0.22, 0.255],
    );
  }
  s.turn(
    x,
    0.201,
    z,
    [
      [-0.05, 0.026],
      [-0.043, 0.029],
      [-0.036, 0.016],
      [0, 0.015],
      [0.008, 0.026],
      [0.026, 0.026],
      [0.042, 0.022],
    ],
    gold,
    12,
  );
  for (let i = 0; i < 3; i++) {
    const a = (TAU * i) / 3 + 0.38;
    const pt = (v) => [
      x + cos(a) * (0.15 * v + 0.01),
      0.177 - v * 0.1696,
      z + sin(a) * (0.15 * v + 0.01),
    ];
    s.tube([pt(0), pt(0.3), pt(1)], 0.011, walnut, 2);
    for (const pos of [0.04, 0.76, 0.9])
      s.tube([pt(pos), pt(pos + 0.04), pt(pos + 0.08)], 0.012, gold, 2);
  }
}
function atlases(s) {
  let bottom = 0.002;
  const navy = [0.078, 0.166, 0.22],
    wine = [0.52, 0.107, 0.077],
    green = [0.1, 0.28, 0.235];
  for (const [x, z, w, h, t, pages] of [
    [0.42, 0.033, 0.46, 0.072, navy, false],
    [0.443, 0.017, 0.475, 0.069, wine, true],
    [0.409, 0.052, 0.398, 0.06, green, false],
    [0.431, 0.029, 0.354, 0.051, wine, false],
  ]) {
    const y = bottom + h / 2;
    s.box("plain", x, y, z - 0.144, w - 0.013, h - 0.009, 0.273, page);
    for (const v of [-1, 1])
      s.box("plain", x, y + v * (h / 2 - 0.003), z - 0.145, w, 0.006, 0.29, t);
    if (pages) {
      for (let i = 0; i < 10; i++)
        s.panel(
          "plain",
          x,
          y - 0.024 + i * 0.005,
          z - 0.007,
          w - 0.018,
          0.0009,
          [0.62, 0.47, 0.3],
        );
    } else {
      s.box("plain", x, y, z - 0.008, w, h, 0.017, t);
      for (const u of [-1, 1]) {
        s.panel(
          "plain",
          x + u * w * 0.26,
          y,
          z + 0.0014,
          w * 0.144,
          h * 0.71,
          ebony,
        );
        for (const v of [0.15, 0.37, 0.43, 0.45])
          s.panel(
            "plain",
            x + u * w * v,
            y,
            z + 0.002,
            v === 0.37 ? 0.007 : 0.002,
            h,
            gold,
          );
        s.panel(
          "plain",
          x,
          y + u * h * 0.36,
          z + 0.002,
          w * 0.69,
          0.0018,
          brass,
        );
      }
      s.panel("atlas", x, y, z + 0.0023, 0.11, h * 0.63, 1.25);
    }
    bottom += h + 0.001;
  }
}

export function globeDisplay(shader) {
  const materials = { ...shader.materials };
  materials.globe = shader.make(paper(globeMap()));
  materials.atlas = shader.make(
    paper(
      paint(256, 72, (g) => {
        g.font = "bold 46px Georgia";
        g.textAlign = "center";
        g.fillStyle = "#f8db8a";
        g.fillText("ATLAS", 128, 52);
      }),
    ),
  );
  const s = new Shop(materials);
  globe(s);
  telescope(s);
  atlases(s);
  return s.group();
}

// The shelf model matches the close-up deck, but uses the room's baked lighting
// and just one small shared print atlas for all the audio cabinets.

const black = [0.057, 0.055, 0.065],
  graphite = [0.185, 0.175, 0.167],
  steel = [0.57, 0.54, 0.49],
  chrome = [0.96, 0.92, 0.81],
  vermilion = [1.23, 0.25, 0.06];
const spindleX = -0.104,
  spindleZ = -0.063,
  recordY = 0.15;
const pivotX = 0.263,
  pivotZ = -0.212,
  pivotY = 0.191,
  reach = 0.356;
const atlasSize = 1024;
const uv = (x, y, w, h) => [
  x / atlasSize,
  1 - (y + h) / atlasSize,
  (x + w) / atlasSize,
  1 - y / atlasSize,
];
const recordPrint = uv(2, 2, 760, 760),
  labelPrint = uv(774, 2, 244, 244),
  fasciaPrint = uv(772, 254, 247, 510),
  meterPrint = uv(3, 775, 640, 117),
  badgePrint = uv(654, 775, 360, 117);

function printAtlas() {
  return paint(atlasSize, atlasSize, (g) => {
    const random = rand(335);
    const circle = (r, color, width) => {
      g.beginPath();
      g.arc(0, 0, r, 0, TAU);
      if (width) {
        g.strokeStyle = color;
        g.lineWidth = width;
        g.stroke();
      } else {
        g.fillStyle = color;
        g.fill();
      }
    };
    // Groove reflections stay aligned with the window as the label turns.
    g.save();
    g.translate(382, 382);
    const shine = g.createConicGradient(-0.78, 0, 0);
    for (const offset of [0, 0.5]) {
      for (const [a, color] of [
        [0, "#060608"],
        [0.076, "#28272c"],
        [0.126, "#09090b"],
        [0.176, "#101115"],
        [0.22, "#303135"],
        [0.251, "#929298"],
        [0.267, "#cec4a9"],
        [0.272, "#797874"],
        [0.29, "#4d4c4d"],
        [0.308, "#25252a"],
        [0.33, "#343439"],
        [0.35, "#121214"],
        [0.39, "#040405"],
        [0.45, "#16161b"],
        [0.5, "#060608"],
      ])
        shine.addColorStop(a + offset, color);
    }
    circle(379, shine);
    for (let r = 134; r < 376; r += 1.85)
      circle(r, random() > 0.5 ? "#fff1" : "#0007", 0.85);
    for (const r of [132, 147, 186, 243, 289, 341, 365, 376]) {
      circle(r, "#000b", 3);
      circle(r + 2, "#ffffff56", 1.1);
    }
    circle(378, "#b7b8bb", 1.3);
    g.restore();
    // A deliberately asymmetric print makes motion legible even at a distance.
    g.save();
    g.translate(896, 124);
    circle(121, "#fed478");
    circle(115, "#ac311b");
    g.beginPath();
    g.arc(0, 0, 115, 0, Math.PI);
    g.fillStyle = "#ed9a3f";
    g.fill();
    circle(102, "#ffdfa1", 2);
    g.textAlign = "center";
    g.fillStyle = "#fff7ce";
    g.font = "italic bold 42px Georgia, serif";
    g.fillText("Dowlit", 0, -27);
    g.fillStyle = "#542516";
    g.font = "bold 18px Georgia, serif";
    g.fillText("33 ⅓", 0, 57);
    g.fillRect(-25, 68, 50, 2);
    g.restore();

    // The brushed metal fascia occupies the strip alongside the vinyl print.
    // Its contact shadows and dial divisions remain fixed to the plinth.
    g.save();
    g.translate(895.5, 509);
    g.rotate(-Math.PI / 2);
    g.scale(510 / 0.872, 247 / 0.536);
    g.beginPath();
    g.rect(-0.436, -0.268, 0.872, 0.536);
    g.clip();
    const metal = g.createLinearGradient(-0.32, -0.21, 0.32, 0.21);
    for (const [t, color] of [
      [0, "#6c6359"],
      [0.34, "#3b3834"],
      [0.81, "#57534c"],
      [1, "#383533"],
    ])
      metal.addColorStop(t, color);
    g.fillStyle = metal;
    g.fillRect(-0.436, -0.268, 0.872, 0.536);
    for (let i = 0; i < 1800; i++) {
      g.fillStyle = random() < 0.5 ? "#ffffff09" : "#00000012";
      g.fillRect(
        random() - 0.54,
        random() * 0.536 - 0.268,
        0.13 * random(),
        0.0011,
      );
    }
    for (const [x, z, r] of [
      [spindleX, spindleZ, 0.33],
      [pivotX, pivotZ, 0.11],
      [-0.375, 0.128, 0.061],
      [0.365, 0.128, 0.075],
    ]) {
      const y = z + 0.065;
      const shadow = g.createRadialGradient(
        x,
        y,
        r * 0.58,
        x + 0.007,
        y + 0.011,
        r,
      );
      shadow.addColorStop(0, "#0f0905e6");
      shadow.addColorStop(0.6, "#0f09057a");
      shadow.addColorStop(1, "#0f090500");
      g.fillStyle = shadow;
      g.fillRect(x - r, y - r, r * 2 + 0.01, r * 2 + 0.02);
    }
    g.fillStyle = "#ffe2a2";
    g.translate(0.365, 0.193);
    for (let i = -12; i <= 12; i++) {
      g.save();
      g.rotate(i * 0.2);
      g.fillRect(-0.001, -0.066, 0.002, i % 3 ? 0.005 : 0.01);
      g.restore();
    }
    g.restore();

    // The small VU gauges and the brass manufacturer's badge.
    for (const x of [163, 483]) {
      g.save();
      g.translate(x, 887);
      const glass = g.createRadialGradient(0, 0, 6, 0, -10, 170);
      glass.addColorStop(0, "#fff6bc");
      glass.addColorStop(0.62, "#ffca64");
      glass.addColorStop(1, "#a4521b");
      g.fillStyle = glass;
      g.fillRect(-157, -114, 314, 121);
      g.translate(0, 61);
      for (let i = -10; i <= 10; i++) {
        g.save();
        g.rotate(i * 0.1);
        g.fillStyle = i < 4 ? "#221813" : "#9c2819";
        g.fillRect(-1, -138, 3, i % 2 ? 6 : 14);
        g.restore();
      }
      g.rotate(x === 163 ? -0.46 : 0.19);
      g.fillStyle = "#221813";
      g.fillRect(-3, -144, 6, 108);
      g.restore();
    }
    g.fillStyle = "#181714";
    g.fillRect(650, 771, 368, 125);
    g.fillStyle = "#f8dfaf";
    g.font = "italic bold 81px Georgia, serif";
    g.textAlign = "center";
    g.fillText("Dowlit", 834, 861);
  });
}

function horizontal(s, x, y, z, d, rect, light = 1) {
  const a = x - d / 2,
    b = x + d / 2,
    f = z + d / 2,
    n = z - d / 2;
  s.quad("print", [a, y, f], [b, y, f], [b, y, n], [a, y, n], light, rect);
}
function shadow(s, x, z, w, d) {
  s.quad(
    "shadow",
    [x - w / 2, 0.001, z + d / 2],
    [x + w / 2, 0.001, z + d / 2],
    [x + w / 2, 0.001, z - d / 2],
    [x - w / 2, 0.001, z - d / 2],
  );
}

// Turn the loudspeaker profile outwards. The rolled surround and recessed
// paper cone are separate from the dome protruding at the centre.
function driver(s, x, y, scale) {
  const steps = 32;
  const pt = (i, r, z) => [
    x + Math.cos((TAU * i) / steps) * r * scale,
    y + Math.sin((TAU * i) / steps) * r * scale,
    0.089 + z * scale,
  ];
  const profile = [
    [0.094, 0],
    [0.094, 0.008, black],
    [0.09, 0.012, brass],
    [0.084, 0.012, gold],
    [0.081, 0.006, black],
    [0.075, 0.012, graphite],
    [0.065, 0.012, black],
    [0.061, 0.004, graphite],
    [0.028, 0.002, graphite],
    [0.026, 0.004, black],
    [0.019, 0.015, scale === 1 ? steel : gold],
    [0, 0.018, scale === 1 ? graphite : brass],
  ];
  for (let i = 0; i < steps; i++) {
    for (let j = 1; j < profile.length; j++) {
      const [r, z] = profile[j - 1],
        [rr, zz, c] = profile[j];
      const reflection = (k) => {
        const light = Math.sin((TAU * k) / steps + 0.64);
        return (
          0.74 +
          (zz >= z ? 0.37 : -0.36) * light +
          (c === gold ? 0.73 * Math.pow(light, 10) : 0)
        );
      };
      const a = reflection(i),
        b = reflection(i + 1);
      s.quad(
        "plain",
        pt(i, r, z),
        pt(i + 1, r, z),
        pt(i + 1, rr, zz),
        pt(i, rr, zz),
        c,
        undefined,
        [a, b, b, a],
      );
    }
  }
}
function speaker(s, x) {
  shadow(s, x, -0.065, 0.35, 0.48);
  s.box("plain", x, 0.009, -0.061, 0.21, 0.018, 0.274, black);
  s.box("wood", x, 0.172, -0.066, 0.242, 0.318, 0.294, 1.1);
  s.box("plain", x, 0.171, 0.083, 0.221, 0.298, 0.012, [0.125, 0.105, 0.093]);
  driver(s, x, 0.137, 1);
  driver(s, x, 0.273, 0.427);
}

function cabinet(s) {
  shadow(s, 0, -0.078, 1.17, 0.61);
  for (const x of [-0.371, 0.371])
    for (const z of [-0.281, 0.145]) {
      s.turn(
        x,
        0,
        z,
        [
          [0, 0.035],
          [0.022, 0.042],
          [0.031, 0.04],
        ],
        black,
        12,
      );
      s.turn(
        x,
        0,
        z,
        [
          [0.01, 0.041],
          [0.018, 0.042],
        ],
        steel,
        12,
      );
    }
  s.box("plain", 0, 0.028, -0.065, 0.899, 0.014, 0.56, black);
  s.box("wood", 0, 0.069, -0.065, 0.912, 0.08, 0.57, 1.12);
  for (const y of [0.039, 0.099])
    s.panel("plain", 0, y, 0.2207, 0.892, 0.003, gold);
  s.panel("plain", 0, 0.069, 0.221, 0.35, 0.06, brass);
  s.panel("plain", 0, 0.069, 0.222, 0.344, 0.056, black);
  s.panel("plain", -0.31, 0.069, 0.221, 0.181, 0.05, brass);
  s.mode = 4;
  s.panel("print", 0, 0.069, 0.223, 0.332, 0.046, 1.23, meterPrint);
  s.panel("print", -0.31, 0.069, 0.222, 0.175, 0.045, 1.18, badgePrint);
  s.mode = 0;
  for (let i = 0; i < 13; i++)
    s.panel("plain", 0.229 + i * 0.014, 0.069, 0.221, 0.007, 0.035, black);
  s.box("plain", 0, 0.109, -0.065, 0.885, 0.009, 0.549, graphite);
  // Brushed metal control panel set into the walnut plinth.
  s.quad(
    "print",
    [-0.436, 0.114, -0.333],
    [-0.436, 0.114, 0.203],
    [0.436, 0.114, 0.203],
    [0.436, 0.114, -0.333],
    1.18,
    fasciaPrint,
  );
  for (const x of [-0.375, 0.365]) {
    const r = x > 0 ? 0.049 : 0.038;
    s.turn(
      x,
      0.114,
      0.128,
      [
        [0, r * 1.14],
        [0.012, r * 1.13],
        [0.013, 0],
      ],
      black,
      24,
    );
    if (x < 0)
      s.turn(
        x,
        0.127,
        0.128,
        [
          [0, r],
          [0.004, r],
          [0.005, 0],
        ],
        vermilion,
        24,
      );
    const y = x > 0 ? 0.155 : 0.14;
    s.turn(
      x,
      0,
      0.128,
      [
        [0.127, r * 0.86],
        [y, r * 0.86],
        [y + 0.005, r * 0.77],
        [y + 0.005, 0],
      ],
      [0.72, 0.69, 0.65],
      32,
      "plain",
      0.045,
    );
    if (x > 0)
      s.box("plain", x + 0.022, y + 0.006, 0.128, 0.025, 0.002, 0.005, black);
  }
  for (const z of [-0.012, 0.034])
    s.turn(
      0.376,
      0.114,
      z,
      [
        [0, 0.011],
        [0.01, 0.011],
        [0.011, 0],
      ],
      z < 0 ? vermilion : gold,
      12,
    );
}

function platter(s) {
  s.turn(
    spindleX,
    0.114,
    spindleZ,
    [
      [0, 0.277],
      [0.017, 0.277],
      [0.026, 0.273],
      [0.034, 0.27],
      [0.034, 0],
    ],
    black,
    64,
  );
  s.turn(
    spindleX,
    0.114,
    spindleZ,
    [
      [0.011, 0.278],
      [0.024, 0.278],
      [0.028, 0.273],
    ],
    chrome,
    64,
  );
  s.turn(
    spindleX,
    0.114,
    spindleZ,
    [
      [0.015, 0.2784],
      [0.02, 0.2784],
    ],
    graphite,
    64,
  );
  s.mode = 4;
  horizontal(s, spindleX, recordY, spindleZ, 0.54, recordPrint, 1.21);
  s.mode = 0;
  s.turn(
    spindleX,
    recordY + 0.002,
    spindleZ,
    [
      [0, 0.014],
      [0.005, 0.014],
      [0.006, 0.008],
      [0.019, 0.007],
      [0.02, 0],
    ],
    chrome,
    16,
  );
  const spinning = new Shop(s.mat);
  spinning.mode = 4;
  horizontal(spinning, 0, 0, 0, 0.181, labelPrint, 1.23);
  const group = spinning.group();
  group.position.set(spindleX, recordY + 0.001, spindleZ);
  group.name = "platter";
  return group;
}

function pickup(s) {
  const arm = new Shop(s.mat);
  s.turn(
    pivotX,
    0.114,
    pivotZ,
    [
      [0, 0.073],
      [0.017, 0.073],
      [0.025, 0.064],
      [0.027, 0.055],
      [0.044, 0.045],
      [0.055, 0.044],
      [0.055, 0],
    ],
    black,
    32,
  );
  s.turn(
    pivotX,
    0.114,
    pivotZ,
    [
      [0.012, 0.074],
      [0.019, 0.074],
      [0.024, 0.062],
    ],
    brass,
    32,
  );
  s.turn(
    pivotX,
    0.114,
    pivotZ,
    [
      [0.025, 0.055],
      [0.039, 0.055],
      [0.041, 0.046],
    ],
    chrome,
    24,
  );
  arm.turn(
    0,
    0,
    0,
    [
      [-0.026, 0.032],
      [0.021, 0.032],
      [0.026, 0.028],
      [0.026, 0],
    ],
    steel,
    24,
  );
  arm.turn(
    0,
    0,
    0,
    [
      [0.018, 0.033],
      [0.023, 0.033],
      [0.024, 0.027],
    ],
    gold,
    24,
  );
  arm.turn(
    0,
    0,
    0,
    [
      [0.026, 0.017],
      [0.029, 0.017],
      [0.029, 0],
    ],
    chrome,
    16,
  );
  arm.tube(
    [
      [0, 0, -0.1],
      [0, 0, -0.05],
      [0, 0, 0],
    ],
    0.011,
    steel,
    2,
  );
  for (const [z, r, c] of [
    [-0.11, 0.03, steel],
    [-0.093, 0.032, chrome],
    [-0.083, 0.03, black],
    [-0.073, 0.032, chrome],
    [-0.063, 0.028, brass],
  ])
    arm.tube(
      [
        [0, 0, z],
        [0, 0, z + 0.006],
        [0, 0, z + 0.012],
      ],
      r,
      c,
      2,
    );
  const bend = [
    [0, 0, 0],
    [0, 0, 0.145],
    [0.011, 0, 0.197],
    [0.033, 0, 0.251],
    [0.03, 0, 0.288],
    [0.009, 0, 0.329],
  ];
  arm.tube(bend, 0.01, chrome, 16);
  arm.tube(
    bend.map(([x, y, z]) => [x - 0.005, y + 0.008, z]),
    0.003,
    gold,
    14,
  );
  arm.box("plain", 0.006, 0, reach - 0.012, 0.034, 0.018, 0.071, black);
  arm.box("plain", 0.006, 0.01, reach - 0.012, 0.03, 0.005, 0.054, steel);
  arm.box("plain", 0, -0.015, reach, 0.026, 0.013, 0.035, black);
  arm.box("plain", 0, -0.026, reach, 0.022, 0.009, 0.027, vermilion);
  arm.box("plain", 0, -0.035, reach, 0.003, 0.011, 0.003, chrome);
  arm.box("plain", 0.03, 0.016, reach, 0.044, 0.005, 0.006, chrome);
  const group = arm.group();
  group.position.set(pivotX, pivotY, pivotZ);
  group.name = "pickup";
  // The stylus follows an arc about the pivot, from lead-in to run-out.
  const dx = pivotX - spindleX,
    dz = pivotZ - spindleZ,
    d = Math.hypot(dx, dz);
  const angle = (r) =>
    Math.atan2(-dx, -dz) +
    Math.acos((d * d + reach * reach - r * r) / (2 * d * reach));
  const start = angle(0.246);
  group.userData = { start, travel: angle(0.107) - start };
  group.rotation.y = start;
  return group;
}

export function turntable(shader) {
  const s = new Shop({
    ...shader.materials,
    print: shader.make(paper(printAtlas())),
  });
  cabinet(s);
  for (const x of [-1.008, 1.008]) speaker(s, x);
  const disc = platter(s),
    arm = pickup(s);
  const group = s.group();
  group.name = "Dowlit Hi-Fi";
  group.add(disc, arm);
  return group;
}
