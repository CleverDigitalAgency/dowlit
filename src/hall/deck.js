// The local frame is the plinth, +Y up, +Z towards the listener. Measurements
// here are in deck units (6 wide). All artwork is generated locally.
import * as T from "./vendor/three.module.min.js";
import { RoundedBoxGeometry } from "./vendor/RoundedBoxGeometry.js";
import { mergeGeometries } from "./vendor/BufferGeometryUtils.js";

const tau = 2 * Math.PI;
const clamp = (x) => Math.min(1, Math.max(0, x));
const centerX = -0.67,
  centerZ = -0.025,
  radius = 1.7,
  height = 0.24;
const pivotX = 1.72,
  pivotZ = -0.99,
  pivotY = 0.46;
const armLength = 2.3;
const dx = pivotX - centerX,
  dz = pivotZ - centerZ;
const distance = Math.hypot(dx, dz);
const outer = 1.595,
  inner = 0.655;
const angleAt = (r) =>
  Math.atan2(-dx, -dz) +
  Math.acos(
    T.MathUtils.clamp(
      (distance ** 2 + armLength ** 2 - r ** 2) / (2 * distance * armLength),
      -1,
      1,
    ),
  );

// Seek along the real stylus arc, not a straight line across the disc.
function seek(point) {
  const phi = T.MathUtils.clamp(
    Math.atan2(point.x - pivotX, point.z - pivotZ),
    angleAt(inner),
    angleAt(outer),
  );
  const r = Math.hypot(
    dx + armLength * Math.sin(phi),
    dz + armLength * Math.cos(phi),
  );
  return clamp((outer - r) / (outer - inner));
}

function texture(w, h, draw) {
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  let seed = 7921;
  function random() {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  }
  draw(ctx, random);
  const map = new T.CanvasTexture(canvas);
  map.colorSpace = T.SRGBColorSpace;
  map.anisotropy = 4;
  return map;
}

function stops(gradient, colors) {
  colors.forEach(([offset, color]) => gradient.addColorStop(offset, color));
  return gradient;
}

function ring(c, x, y, r, stroke, width, from = 0, to = tau) {
  c.strokeStyle = stroke;
  c.lineWidth = width;
  c.beginPath();
  c.arc(x, y, r, from, to);
  c.stroke();
}

function shadow(c, x, y, radius, center = "#000b") {
  c.fillStyle = stops(c.createRadialGradient(x, y, 0, x, y, radius), [
    [0, center],
    [0.65, center],
    [0.93, "#0002"],
    [1, "#0000"],
  ]);
  c.fillRect(x - radius, y - radius, 2 * radius, 2 * radius);
}

function faceplate(nordic, jazz) {
  return texture(1440, 890, (c, rand) => {
    c.fillStyle = stops(
      c.createLinearGradient(280, 0, 920, 890),
      nordic
        ? [
            [0, "#c9c9bf"],
            [0.47, "#a09f9a"],
            [0.77, "#d2d2c9"],
            [1, "#989795"],
          ]
        : [
            [0, jazz ? "#484b50" : "#504842"],
            [0.49, jazz ? "#1e2227" : "#282727"],
            [0.75, jazz ? "#35393d" : "#3b3936"],
            [1, "#171717"],
          ],
    );
    c.fillRect(0, 0, 1440, 890);
    for (let i = 0; i < 4600; i++) {
      c.fillStyle = rand() < 0.5 ? "#ffffff09" : "#00000012";
      c.fillRect(rand() * 1640 - 120, rand() * 890, rand() * 270, 0.6);
    }
    c.translate(720, 445);
    c.scale(250, 250);
    shadow(c, centerX + 0.055, centerZ + 0.06, 2.02);
    ring(c, centerX + 0.022, centerZ + 0.022, 1.752, "#0005", 0.086);
    for (const [x, z, r] of [
      [pivotX + 0.05, pivotZ + 0.06, 0.67],
      [2.43, 1.2, 0.46],
      [-2.45, 1.29, 0.32],
    ])
      shadow(c, x, z, r);
    const ink = nordic ? "#302f2b" : "#eee6d5";
    c.strokeStyle = ink;
    c.fillStyle = ink;
    c.textAlign = "center";
    c.font = "500 .071px sans-serif";
    c.fillText("S T A R T   /   S T O P", -2.435, 1.62);
    c.fillText("V O L U M E", 2.39, 1.655);
    // Calibrated dial with a 280° sweep.
    for (let i = 0; i <= 40; i++) {
      c.save();
      c.translate(2.39, 1.16);
      c.rotate(T.MathUtils.degToRad(-140 + i * 7));
      c.fillRect(-0.006, -0.39, 0.012, i % 4 ? 0.022 : 0.056);
      c.restore();
    }
    for (const x of [-2.8, 2.8])
      for (const z of [-1.684, 1.684]) {
        ring(c, x, z, 0.045, "#000a", 0.011);
        ring(c, x, z, 0.04, "#fffc", 0.005, 0.8, 2.6);
        c.save();
        c.translate(x, z);
        c.rotate(rand() * 3);
        c.fillStyle = "#000d";
        c.fillRect(-0.03, -0.007, 0.06, 0.014);
        c.restore();
      }
    c.fillStyle = ink;
    c.font = "bold .12px serif";
    c.fillText("33⅓", -2.47, -1.414);
    c.fillRect(-2.685, -1.359, 0.43, 0.006);
    c.font = ".059px sans-serif";
    c.fillText("S T E R E O", -2.47, -1.245);
    ring(c, pivotX, pivotZ, 0.493, "#0008", 0.011);
    ring(c, pivotX, pivotZ, 0.497, "#fff5", 0.009, 0.9, 3);
  });
}

function vinylSurface(warm) {
  return texture(1024, 1024, (c, rand) => {
    // A radial sheen belongs to the light, while only the label spins.
    c.fillStyle = stops(c.createConicGradient(-0.66, 512, 512), [
      [0, "#070709"],
      [0.035, "#222228"],
      [0.08, "#0b0a0c"],
      [0.125, "#141316"],
      [0.185, "#030305"],
      [0.229, "#24242a"],
      [0.27, "#56565c"],
      [0.285, warm ? "#aba493" : "#a4a8b4"],
      [0.294, "#666566"],
      [0.32, "#242426"],
      [0.345, "#343439"],
      [0.39, "#111115"],
      [0.45, "#050508"],
      [0.49, "#18181d"],
      [0.54, "#060609"],
      [0.58, "#272832"],
      [0.64, "#0b0b0d"],
      [0.71, "#111118"],
      [0.765, "#414142"],
      [0.785, warm ? "#968f87" : "#908e9a"],
      [0.806, "#454548"],
      [0.838, "#17171a"],
      [0.9, "#050509"],
      [0.94, "#17171d"],
      [1, "#070709"],
    ]);
    c.fillRect(0, 0, 1024, 1024);
    for (let r = 179; r < 509; r += 2.05) {
      ring(c, 512, 512, r, "#0009", 0.7 + rand() * 0.7);
      ring(
        c,
        512,
        512,
        r + 0.93,
        "#fff4",
        0.2 + rand() * 0.15,
        Math.PI * (1.19 + rand() * 0.24),
        Math.PI * (1.39 + rand() * 0.15),
      );
      ring(
        c,
        512,
        512,
        r + 0.87,
        "#fff4",
        0.25,
        Math.PI * (0.23 + rand() * 0.18),
        Math.PI * (0.46 + rand() * 0.14),
      );
    }
    for (const r of [175, 194, 249, 300, 360, 388, 449, 490, 504, 509]) {
      ring(c, 512, 512, r, "#000a", 4);
      ring(c, 512, 512, r + 2, "#ffffff4a", 1);
    }
    ring(c, 512, 512, 511, "#ffffff82", 2);
  });
}

function strobes() {
  return texture(2048, 32, (c) => {
    c.fillStyle = stops(c.createLinearGradient(0, 0, 0, 32), [
      [0, "#fcfbef"],
      [0.1, "#605f5c"],
      [0.58, "#959794"],
      [0.93, "#2d2a27"],
      [1, "#d2d0c6"],
    ]);
    c.fillRect(0, 0, 2048, 32);
    for (let row = 0; row < 3; row++) {
      const step = 2048 / [160, 200, 148][row];
      for (let x = 0; x < 2048; x += step) {
        c.fillStyle = "#212120";
        c.fillRect(x, row * 8 + 5, step * 0.69, 6);
        c.fillStyle = "#fffde9";
        c.fillRect(x + 1, row * 8 + 5, step * 0.54, 2.5);
      }
    }
  });
}

function dials(jazz, nordic) {
  return texture(1024, 160, (c) => {
    c.fillStyle = "#151312";
    c.fillRect(0, 0, 1024, 160);
    for (const x of [256, 768]) {
      c.save();
      c.translate(x, 80);
      const glass = jazz
        ? ["#ffe880", "#ffba48", "#b9571e"]
        : nordic
          ? ["#fffcef", "#f5eaca", "#b7a983"]
          : ["#fff5c7", "#ffdd8a", "#d78c43"];
      c.fillStyle = stops(c.createRadialGradient(0, 140, 20, 0, 120, 270), [
        [0, glass[0]],
        [0.51, glass[1]],
        [1, glass[2]],
      ]);
      c.fillRect(-249, -77, 498, 154);
      c.fillStyle = stops(c.createLinearGradient(0, -77, 0, 77), [
        [0, "#0007"],
        [0.16, "#0000"],
        [0.93, "#0000"],
        [1, "#320e0070"],
      ]);
      c.fillRect(-249, -77, 498, 154);
      c.translate(0, 132);
      const black = "#291c10",
        red = "#bc391f";
      ring(c, 0, 0, 174, black, 4, -2.56, -1.18);
      ring(c, 0, 0, 174, red, 9, -1.18, -0.58);
      c.textAlign = "center";
      for (let i = -12; i <= 12; i++) {
        c.save();
        c.rotate(i * 0.082);
        c.fillStyle = i > 4 ? red : black;
        c.fillRect(-1.7, -174, 3.4, i % 3 ? 9 : 20);
        c.restore();
      }
      c.font = "600 21px serif";
      c.fillStyle = black;
      c.fillText("VU", 0, -77);
      c.restore();
    }
  });
}

// Batch each rigid part by material. No per-frame geometry or texture work.
function bake(parent) {
  const byMaterial = new Map();
  for (const node of [...parent.children]) {
    if (!node.isMesh || node.userData.dynamic) continue;
    if (!byMaterial.has(node.material)) byMaterial.set(node.material, []);
    byMaterial.get(node.material).push(node);
  }
  for (const [material, parts] of byMaterial) {
    if (parts.length < 2) continue;
    const geometries = parts.map((node) => {
      node.updateMatrix();
      parent.remove(node);
      const geo = node.geometry.index
        ? node.geometry.toNonIndexed()
        : node.geometry;
      if (geo !== node.geometry) node.geometry.dispose();
      return geo.applyMatrix4(node.matrix);
    });
    const merged = mergeGeometries(geometries);
    for (const geo of geometries) geo.dispose();
    parent.add(new T.Mesh(merged, material));
  }
}

export function makeDeck({ wood, theme = "walnut" } = {}) {
  const jazz = theme === "jazz",
    nordic = theme === "nordic";
  const group = new T.Group();
  group.name = "Dowlit · turntable";
  const part = (parent, name) => {
    const p = new T.Group();
    p.name = name;
    parent.add(p);
    return p;
  };
  const lit = (color, metalness, roughness, strength = 0.025) =>
    new T.MeshStandardMaterial({
      color,
      metalness,
      roughness,
      emissive: color,
      emissiveIntensity: strength,
    });
  const print = (map, strength = 0.24) =>
    new T.MeshStandardMaterial({
      color: 0xffffff,
      map,
      metalness: 0.22,
      roughness: 0.52,
      emissiveMap: map,
      emissive: 0xffffff,
      emissiveIntensity: strength,
    });
  const plain = (color, map = null) =>
    new T.MeshBasicMaterial({ color, map, toneMapped: false });
  const dark = lit(0x161718, 0.35, 0.46);
  const gasket = lit(0x080808, 0.1, 0.74);
  const nickel = lit(0xd9dbd9, 0.73, 0.22, 0.12);
  const steel = lit(0x65625d, 0.72, 0.32, 0.045);
  const gilt = lit(
    jazz ? 0xe49a68 : nordic ? 0xc7cac9 : 0xe8b56c,
    0.77,
    0.25,
    0.14,
  );
  const edge = lit(0xf2ede3, 0.72, 0.18, 0.2);
  const mark = plain(0xffe5ab);
  const red = lit(0xbc331e, 0.25, 0.34, 0.25);
  const mesh = (p, g, m, x, y, z) => {
    const o = new T.Mesh(g, m);
    o.position.set(x, y, z);
    p.add(o);
    return o;
  };
  const box = (p, m, x, y, z, w, h, d, bevel = 0) =>
    mesh(
      p,
      bevel
        ? new RoundedBoxGeometry(w, h, d, 1, bevel)
        : new T.BoxGeometry(w, h, d),
      m,
      x,
      y,
      z,
    );
  const cyl = (p, m, x, y, z, r, h, segments = 48, base = r) =>
    mesh(p, new T.CylinderGeometry(r, base, h, segments), m, x, y, z);
  const plane = (p, m, x, y, z, w, h, flat = false) => {
    const o = mesh(p, new T.PlaneGeometry(w, h), m, x, y, z);
    if (flat) o.rotation.x = -Math.PI / 2;
    return o;
  };
  const circle = (p, m, x, y, z, r) => {
    const o = mesh(p, new T.CircleGeometry(r, 112), m, x, y, z);
    o.rotation.x = -Math.PI / 2;
    return o;
  };
  const zone = (p, id) => p.traverse((o) => (o.userData.control = id));

  // Laminated plinth, brass inlay and shock-absorbing feet.
  box(
    group,
    wood || lit(0x754023, 0.13, 0.43),
    0,
    -0.275,
    0,
    6,
    0.55,
    3.74,
    0.073,
  );
  box(group, dark, 0, -0.525, 0, 5.95, 0.095, 3.68, 0.035);
  box(group, gilt, 0, -0.461, 1.868, 5.88, 0.017, 0.012, 0.004);
  box(group, gilt, 0, -0.083, 1.868, 5.88, 0.017, 0.012, 0.004);
  box(group, dark, 0, -0.005, 0, 5.84, 0.068, 3.6, 0.031);
  plane(group, print(faceplate(nordic, jazz)), 0, 0.03, 0, 5.76, 3.56, true);
  for (const x of [-2.42, 2.42])
    for (const z of [-1.37, 1.37]) {
      cyl(group, gasket, x, -0.63, z, 0.25, 0.18);
      cyl(group, steel, x, -0.623, z, 0.265, 0.096);
      cyl(group, nickel, x, -0.595, z, 0.27, 0.028);
      cyl(group, gilt, x, -0.662, z, 0.262, 0.021);
    }

  // VU windows and engraved nameplate are flush with the listener side.
  box(group, gilt, 0, -0.268, 1.864, 2.124, 0.387, 0.053, 0.02);
  box(group, dark, 0, -0.268, 1.89, 2.078, 0.351, 0.033, 0.016);
  plane(
    group,
    plain(0xffffff, dials(jazz, nordic)),
    0,
    -0.268,
    1.909,
    2.02,
    0.316,
  );
  const needlemat = plain(0x2b140a);
  const meters = [-0.505, 0.505].map((x) => {
    const needle = plane(group, needlemat, x, -0.268, 1.911, 0.015, 0.28);
    needle.userData.dynamic = true;
    return { x, needle, value: 0 };
  });
  const badge = texture(560, 144, (c) => {
    c.fillStyle = "#181614";
    c.fillRect(0, 0, 560, 144);
    c.strokeStyle = c.fillStyle = nordic
      ? "#eeeeea"
      : jazz
        ? "#ffbc89"
        : "#f2d5a0";
    c.lineWidth = 3;
    c.strokeRect(6, 6, 548, 132);
    c.font = "italic bold 100px Georgia,serif";
    c.textAlign = "center";
    c.fillText("Dowlit", 280, 104);
  });
  plane(group, plain(0xffffff, badge), -1.99, -0.265, 1.875, 1.11, 0.285);
  for (let i = 0; i < 13; ++i)
    box(
      group,
      dark,
      1.55 + i * 0.087,
      -0.265,
      1.869,
      0.038,
      0.216,
      0.018,
      0.007,
    );
  for (const x of [-2.78, 2.78]) {
    cyl(group, gilt, x, -0.265, 1.873, 0.045, 0.02, 16).rotation.x =
      Math.PI / 2;
    box(group, steel, x, -0.265, 1.884, 0.057, 0.012, 0.008).rotation.z =
      x * 0.3;
  }

  // Heavy platter and an independently removable pressing.
  const platter = part(group, "Platter");
  platter.position.set(centerX, 0, centerZ);
  cyl(platter, gasket, 0, 0.082, 0, 1.759, 0.1, 112);
  cyl(platter, nickel, 0, 0.119, 0, 1.759, 0.074, 112, 1.747);
  mesh(
    platter,
    new T.CylinderGeometry(1.755, 1.755, 0.091, 112, 1, true),
    print(strobes(), 0.38),
    0,
    0.124,
    0,
  );
  cyl(platter, edge, 0, 0.176, 0, 1.755, 0.015, 112);
  cyl(platter, dark, 0, 0.193, 0, 1.736, 0.023, 112);
  cyl(platter, gasket, 0, 0.205, 0, 1.703, 0.02, 112);
  bake(platter);
  const disc = part(group, "Vinyl");
  disc.position.set(centerX, height, centerZ);
  cyl(disc, dark, 0, -0.012, 0, radius, 0.024, 112);
  const surface = circle(
    disc,
    print(vinylSurface(!nordic), 0.53),
    0,
    0.001,
    0,
    radius,
  );
  surface.material.metalness = 0.86;
  surface.material.roughness = 0.34;
  surface.material.envMapIntensity = 0.27;
  circle(disc, gilt, 0, 0.003, 0, 0.549);
  const ink = new T.MeshStandardMaterial({
    color: 0xc4652d,
    roughness: 0.67,
    emissive: 0xc4652d,
    emissiveIntensity: 0.42,
  });
  const label = circle(disc, ink, 0, 0.005, 0, 0.536);
  label.userData.externalTexture = true;
  cyl(disc, dark, 0, 0.007, 0, 0.094, 0.014);
  cyl(disc, nickel, 0, 0.029, 0, 0.048, 0.063);
  cyl(disc, edge, 0, 0.065, 0, 0.029, 0.018, 24, 0.046);
  bake(disc);
  function setLabel(map) {
    ink.color.set(map ? 0xffffff : 0xc4652d);
    ink.emissive.copy(ink.color);
    ink.map = ink.emissiveMap = map || null;
    ink.needsUpdate = true;
  }

  // Isolated controls let the host route clicks by userData.control.
  const power = part(group, "Start");
  power.position.set(-2.48, 0, 1.26);
  cyl(power, gasket, 0, 0.059, 0, 0.253, 0.053);
  cyl(power, nickel, 0, 0.092, 0, 0.242, 0.026);
  cyl(power, dark, 0, 0.12, 0, 0.209, 0.04);
  const led = plain(0xffb151);
  cyl(power, led, 0, 0.142, 0, 0.179, 0.015);
  cyl(power, steel, 0, 0.16, 0, 0.15, 0.042);
  cyl(power, nickel, 0, 0.187, 0, 0.134, 0.02, 48, 0.15);
  bake(power);
  zone(power, "play");
  const dial = part(group, "Volume");
  dial.position.set(2.39, 0, 1.16);
  cyl(dial, gasket, 0, 0.044, 0, 0.32, 0.026);
  cyl(dial, steel, 0, 0.122, 0, 0.291, 0.156);
  for (let i = 0; i < 44; i++) {
    const a = (tau * i) / 44;
    cyl(
      dial,
      nickel,
      0.287 * Math.cos(a),
      0.135,
      0.287 * Math.sin(a),
      0.011,
      0.11,
      5,
    );
  }
  cyl(dial, nickel, 0, 0.208, 0, 0.263, 0.04, 64, 0.298);
  cyl(dial, gilt, 0, 0.23, 0, 0.244, 0.011, 64);
  cyl(dial, nickel, 0, 0.24, 0, 0.23, 0.014, 64);
  box(dial, dark, 0, 0.248, -0.162, 0.031, 0.006, 0.145);
  bake(dial);
  zone(dial, "volume");
  for (const z of [0.28, 0.53]) {
    cyl(group, gasket, 2.46, 0.07, z, 0.065, 0.078, 18);
    cyl(group, z === 0.28 ? led : mark, 2.46, 0.116, z, 0.046, 0.032, 18);
  }
  // Adjustable base with a gimballed bearing and an arm rest.
  for (const [material, y, r, h] of [
    [gasket, 0.062, 0.463, 0.055],
    [steel, 0.101, 0.433, 0.044],
    [gilt, 0.133, 0.439, 0.025],
    [dark, 0.16, 0.4, 0.046],
    [nickel, 0.214, 0.346, 0.076],
    [dark, 0.273, 0.315, 0.061],
    [gilt, 0.31, 0.303, 0.018],
    [steel, 0.363, 0.254, 0.087],
  ])
    cyl(group, material, pivotX, y, pivotZ, r, h);
  cyl(group, steel, 1.921, 0.222, 0.215, 0.08, 0.378, 24);
  cyl(group, dark, 1.921, 0.393, 0.215, 0.109, 0.063, 24);
  for (const side of [-1, 1])
    cyl(group, gilt, 1.921 + side * 0.09, 0.45, 0.215, 0.019, 0.14, 12);
  // Cue lever.
  cyl(group, dark, 2.47, 0.133, -0.72, 0.079, 0.22, 24);
  cyl(group, nickel, 2.46, 0.314, -0.67, 0.028, 0.24, 18).rotation.x = 0.63;
  cyl(group, gasket, 2.46, 0.423, -0.59, 0.057, 0.095, 18).rotation.x = 0.63;
  bake(group);

  const hinge = part(group, "Tonearm yaw");
  hinge.position.set(pivotX, pivotY, pivotZ);
  const arm = part(hinge, "Pickup");
  // Show counterweight serrations with alternating bright / dark collars.
  for (const [m, z, r, h] of [
    [steel, -0.275, 0.07, 0.7],
    [gasket, -0.613, 0.186, 0.095],
    [nickel, -0.546, 0.193, 0.058],
    [steel, -0.485, 0.18, 0.066],
    [nickel, -0.432, 0.192, 0.041],
    [gilt, -0.38, 0.165, 0.061],
    [dark, -0.312, 0.141, 0.081],
    [edge, -0.267, 0.134, 0.014],
  ])
    cyl(arm, m, 0, 0, z, r, h, 36).rotation.x = Math.PI / 2;
  cyl(arm, steel, 0, 0.026, 0, 0.194, 0.254);
  cyl(arm, gilt, 0, 0.158, 0, 0.205, 0.043);
  cyl(arm, dark, 0, 0.19, 0, 0.17, 0.04);
  cyl(arm, nickel, 0, 0.22, 0, 0.107, 0.025);
  box(arm, steel, 0, 0.236, 0, 0.126, 0.011, 0.024).rotation.y = -0.34;
  for (const side of [-1, 1]) {
    cyl(arm, nickel, side * 0.181, 0, 0, 0.094, 0.104, 24).rotation.z =
      Math.PI / 2;
    cyl(arm, gilt, side * 0.235, 0, 0, 0.055, 0.02, 24).rotation.z =
      Math.PI / 2;
  }
  const path = new T.CatmullRomCurve3(
    [
      [0, 0, 0],
      [0, 0, 0.44],
      [0.002, 0, 1.0],
      [0.07, 0, 1.29],
      [0.202, 0, 1.58],
      [0.213, 0, 1.78],
      [0.153, 0, 1.98],
    ].map((v) => new T.Vector3(...v)),
  );
  mesh(arm, new T.TubeGeometry(path, 26, 0.047, 14, false), nickel, 0, 0, 0);
  mesh(
    arm,
    new T.TubeGeometry(path, 26, 0.013, 7, false),
    edge,
    -0.015,
    0.041,
    0,
  );
  const shell = part(arm, "Cartridge");
  shell.position.z = armLength;
  shell.rotation.y = -0.448;
  for (const [m, z, r, h] of [
    [gilt, -0.36, 0.071, 0.101],
    [dark, -0.297, 0.075, 0.046],
    [edge, -0.258, 0.056, 0.047],
  ])
    cyl(shell, m, 0, 0, z, r, h, 24).rotation.x = Math.PI / 2;
  box(shell, dark, 0, -0.019, -0.065, 0.19, 0.091, 0.41, 0.023);
  box(shell, steel, 0, 0.042, -0.056, 0.172, 0.045, 0.372, 0.017);
  box(shell, gasket, 0, -0.095, -0.02, 0.151, 0.09, 0.229, 0.015);
  box(shell, red, 0, -0.15, -0.005, 0.139, 0.051, 0.17, 0.016);
  cyl(shell, nickel, 0, -0.196, 0, 0.008, 0.043, 10);
  for (const x of [-0.053, 0.053])
    cyl(shell, gilt, x, 0.076, -0.022, 0.023, 0.024, 12);
  // Finger lift.
  box(
    shell,
    nickel,
    0.167,
    0.081,
    0.019,
    0.225,
    0.027,
    0.045,
    0.01,
  ).rotation.z = 0.43;
  for (const child of [...shell.children]) arm.attach(child);
  arm.remove(shell);
  bake(arm);
  zone(arm, "tonearm");

  // Baked soft contact shadow follows the headshell across the record.
  const shadowTexture = texture(120, 420, (c) => {
    c.shadowColor = "#000f";
    c.shadowBlur = 12;
    c.lineWidth = 14;
    c.strokeStyle = "#000d";
    c.beginPath();
    c.moveTo(48, 2);
    c.lineTo(48, 168);
    c.bezierCurveTo(48, 247, 120, 240, 52, 369);
    c.stroke();
    c.lineWidth = 35;
    c.beginPath();
    c.moveTo(63, 334);
    c.lineTo(42, 392);
    c.stroke();
  });
  const shade = plane(
    hinge,
    new T.MeshBasicMaterial({
      map: shadowTexture,
      transparent: true,
      depthWrite: false,
    }),
    0.11,
    -0.212,
    1.175,
    0.746,
    2.61,
    true,
  );
  shade.raycast = () => {};
  let rpm = 0,
    spin = 0,
    phase = 0;
  function update({
    dt = 0,
    playing = false,
    progress = 0,
    volume = 1,
    level = 0,
    lift = 0,
  } = {}) {
    dt = Math.max(0, Math.min(0.15, dt));
    lift = clamp(lift);
    // A short motor ramp and a slower coast when paused.
    rpm = T.MathUtils.damp(
      rpm,
      playing && !lift ? 33 + 1 / 3 : 0,
      playing ? 8 : 5,
      dt,
    );
    if (rpm < 0.025) rpm = 0;
    phase += dt;
    spin = (spin + rpm * (tau / 60) * dt) % tau;
    disc.rotation.y = -spin;
    surface.rotation.z = spin;
    const r = outer - (outer - inner) * clamp(progress);
    hinge.rotation.y = T.MathUtils.lerp(
      angleAt(r),
      0.164,
      clamp((lift - 0.42) / 0.58),
    );
    arm.rotation.x = -lift * 0.081;
    shade.material.opacity = 0.68 - lift * 0.39;
    dial.rotation.y = T.MathUtils.degToRad(140 - 280 * clamp(volume));
    led.color.set(playing ? 0xff6931 : 0xffbc64);
    for (const [i, m] of meters.entries()) {
      const target = playing
        ? clamp(
            Math.sqrt(Math.max(0, level)) *
              (0.95 + 0.06 * Math.sin(phase * 17 + i * 1.4)),
          )
        : 0;
      m.value = T.MathUtils.damp(
        m.value,
        target,
        target > m.value ? 18 : 6,
        dt,
      );
      const a = -0.96 + 1.93 * m.value;
      const near = 0.118 / Math.cos(a),
        far = 0.357;
      const mid = (near + far) * 0.5;
      m.needle.position.set(
        m.x + Math.sin(a) * mid,
        -0.268 - 0.255 + Math.cos(a) * mid,
        1.911,
      );
      m.needle.rotation.z = -a;
      m.needle.scale.y = (far - near) / 0.28;
    }
    return rpm > 0 || meters.some((m) => m.value > 0.001);
  }
  update();
  return { group, disc, arm: hinge, update, setLabel, seek };
}
