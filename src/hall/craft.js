import * as T from "./vendor/three.module.min.js";
const woodURL = new URL("../wood.webp",import.meta.url).href;
const poleURL = new URL("../pole.webp",import.meta.url).href;
import { carve } from "./carving.js";
import { parquet, runner } from "./floor.js";
import { W, Y, P, jacket } from "./layout.js";
export { W, Y, P };
export const TAU = 2 * Math.PI,
  clamp = T.MathUtils.clamp;
export function rand(seed) {
  return () =>
    (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296;
}
export function paint(w, h, draw) {
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  draw(canvas.getContext("2d"), w, h);
  return canvas;
}
export function paper(source, repeat = false) {
  const t = new T.CanvasTexture(source);
  if (repeat) t.wrapS = t.wrapT = T.RepeatWrapping;
  t.anisotropy = 2;
  return t;
}
export const themes = {
  walnut: {
    name: "Закат",
    sub: "Орех, медовый свет и длинные тени",
    wood: "#ae683b",
    clay: "#533929",
    tone: [1.07, 1.095, 1.095, 0.95],
  },
  jazz: {
    name: "Полночь",
    sub: "Синий час и тёплый свет бра",
    wood: "#614539",
    clay: "#233b4d",
    tone: [0.59, 0.65, 0.83, 1.36],
  },
  nordic: {
    name: "Утро",
    sub: "Мягкое солнце из окна",
    wood: "#c89260",
    clay: "#8aab9e",
    tone: [1.19, 1.24, 1.3, 0.55],
  },
};
function wallpaper() {
  return paint(384, 384, (g, w, h) => {
    g.fillStyle = "#34403c";
    g.fillRect(0, 0, w, h);
    for (let y = -96; y < 480; y += 96)
      for (let x = -96; x < 480; x += 192) {
        g.save();
        g.translate(x + (y % 192 ? 96 : 0), y);
        g.strokeStyle = "#caae6850";
        g.lineWidth = 1;
        for (const s of [1, -1]) {
          g.scale(s, 1);
          g.beginPath();
          g.moveTo(0, -93);
          g.bezierCurveTo(18, -47, 71, -32, 54, 5);
          g.bezierCurveTo(45, 31, 24, 29, 0, 86);
          g.moveTo(0, 60);
          g.quadraticCurveTo(18, 25, 32, 9);
          g.bezierCurveTo(65, -30, 1, -43, 15, -4);
          g.bezierCurveTo(25, 17, 39, -11, 26, -6);
          g.moveTo(0, 38);
          g.bezierCurveTo(4, 15, 19, 15, 0, -17);
          g.stroke();
        }
        g.restore();
      }
    const r = rand(37);
    for (let i = 0; i < 45000; i++) {
      g.fillStyle = r() < 0.5 ? "#0001" : "#fff1";
      g.fillRect(r() * w, r() * h, 1.6, 1.6);
    }
  });
}
export async function textures() {
  const [wood, pole] = await Promise.all(
    [woodURL, poleURL].map((u) => new T.ImageLoader().loadAsync(u)),
  );
  const maps = {
    wood: paper(wood, true),
    pole: paper(pole, true),
    wall: paper(wallpaper(), true),
    plain: paper(
      paint(1, 1, (g) => {
        g.fillStyle = "white";
        g.fillRect(0, 0, 1, 1);
      }),
    ),
    floor: paper(parquet(wood), true),
    rug: paper(runner(), true),
  };
  for (const n of ["capital", "frieze", "door", "arch"])
    maps[n] = paper(carve(n, wood));
  return maps;
}
// Work in perceptual colour, with light falloff in room coordinates. All opaque
// pieces sharing a texture are submitted in one batch per section.
const vertexShader = `
 attribute vec3 tint;
 attribute vec2 part;
 uniform float hot;
 varying vec2 coord;
 varying vec3 tone;
 varying vec3 point;
 varying float mode;
 void main(){
   float selected=abs(part.x-hot)<.1?1.:0.;
   vec3 p=position;
   p.z+=${jacket.lift}*selected;
   vec4 wp=modelMatrix*vec4(p,1.);
   coord=uv;point=wp.xyz;tone=tint*(1.+.057*selected);mode=part.y;
   gl_Position=projectionMatrix*viewMatrix*wp;
 }`;
const fragmentShader = `
 uniform sampler2D tex;
 #ifdef PRINT_FACE
 uniform sampler2D printMap;
 uniform bool precisePrint;
 uniform vec4 printPlane;
 #endif
 uniform vec4 mood;
 varying vec2 coord;
 varying vec3 tone;
 varying vec3 point;
 varying float mode;
 float sq(float a){return a*a;}
 void main(){
   #ifdef PRINT_FACE
   vec4 base=texture2D(tex,coord,-.55);
   if(precisePrint){
     if(printPlane.z>0.){
       vec2 p=(point.xy-printPlane.xy)*printPlane.zw;
       vec4 ink=texture2D(printMap,p+.5);
       float edge=1.-smoothstep(.46,.5,max(abs(p.x),abs(p.y)));
       if(ink.a>.95) base=mix(base,ink,edge);
     }else{
       vec4 ink=texelFetch(printMap,ivec2(gl_FragCoord.xy),0);
       if(ink.a>.95) base=ink;
     }
   }
   #else
   vec4 base=texture2D(tex,coord);
   #endif
   if(base.a<.42)discard;
   vec3 color=base.rgb*tone;
   float x=point.x,y=point.y,z=point.z;
   // Two lamps per long shelf. Recesses occur only at the actual ends,
   // not at the centre seam between the lamps.
   const float span=${W};
   float side=abs(fract(x/span+.5)-.5)*span;
   float post=abs(side-span*.25);
   float fall=max(0.,2.725-y);
   float poolWidth=.66+fall*.16;
   float glow=(1.-smoothstep(poolWidth-.28,poolWidth+.06,post))*smoothstep(0.,.17,fall)/(1.+fall*.91+sq(z-.028)*5.);
   float sun=(x-.86*y-1.62*z)*.96+2.8;
   float lightbar=smoothstep(.04,.16,abs(fract(sun)-.5))*smoothstep(.0,.13,abs(fract(y*.84+z*.32)-.5));
   float light=lightbar*(.5+.6*mood.z)*smoothstep(.0,1.,1.-abs(fract((x-.73*y-1.62*z+.65)*.131)-.5)*2.)*smoothstep(.15,1.,mood.x);
   vec3 ambient=mood.rgb*(.86+.095*smoothstep(.0,1.7,y));
   vec3 lum=ambient+vec3(1.,.76,.47)*(glow*.48*mood.w+light*.42);

   if(mode<.5){
    color*=lum;
    float mantle=(1.-smoothstep(.19,.6,post))*smoothstep(.01,.25,2.91-y)*smoothstep(2.38,2.68,y);
    color+=vec3(.31,.177,.049)*mantle*(1.-smoothstep(.11,.32,z))*mood.w;
    color+=vec3(1.,.62,.27)*.12*glow*(1.-smoothstep(.02,.1,abs(z-.12)))*mood.w;
    color=mix(color,vec3(dot(color,vec3(.39,.45,.16))),.135);
    if(y>.674 && y<2.62 && z<.085&&z>-.43)color*=.61+.39*smoothstep(-.2,.15,z);
   }else if(mode<1.5){
    // Felt-lined shelf. Recesses, corners and book feet are in shade.
    float high=mod(y-${Y}+.001,${P});
    float occ=(.58+.42*smoothstep(.02,.225,z+.245))*(.61+.39*smoothstep(.0,.16,span*.5-.068-side))*
      (.64+.36*smoothstep(.0,.18,.454-high))*(.56+.44*smoothstep(0.,.041,high));
    vec3 lighting=(ambient*.86+vec3(1.,.80,.59)*(glow*.28*mood.w+light*.18)+.04);
    color*=lighting*occ*1.045;

    color+=vec3(.044,.038,.025)*(light+.14)*smoothstep(-.19,.02,z);
    color+=vec3(1.,.625,.261)*glow*.225*mood.w*smoothstep(.03,.34,-z);
    color+=vec3(.105,.058,.022)*glow*mood.w*smoothstep(.3,.426,high);
    // Matte lettering keeps its contrast without reflections across the type.
    if(mode>1.1) {
      color=base.rgb*tone*(vec3(.88)+.12*lighting)*(.86+.14*occ);
      color+=vec3(.04,.031,.016)*glow;
    }
   }else if(mode<2.5){
    // Floor and carpet. Broad reflections from the windows and gallery lights.
    float pool=1./(1.+sq(post*2.5)+sq(z*.48));
    float reflected=1./(1.+sq(post*4.)+sq((z-1.4)*1.45));
    color*=mood.rgb*(.62+.27*light)+vec3(1.,.76,.48)*(pool*.9+light*.51);
    color+=vec3(.31,.193,.088)*reflected*smoothstep(.02,.8,z);
    color*=.27+.73*smoothstep(.075,.55,z);
   }else if(mode<3.5){
    color*=lum*.77;
    color+=vec3(.19,.13,.036)*glow;
   }else{
    color*=vec3(.94,.82+.09*mood.x,.74+.16*mood.z);
   }
   // Roll off direct sunlight gently to preserve cream titles and brass inlays.
   vec3 soft=max(color-.65,vec3(0.));
   color=min(vec3(.65),color)+.403*soft/(soft+.299);
   color+=vec3(.023,.015,.010);
   color=mix(color,vec3(.65,.525,.396),smoothstep(3.6,10.,distance(point,cameraPosition))*.25);
   gl_FragColor=vec4(color,1.);
 }`;
export function shaders(maps) {
  const hot = { value: -1 },
    mood = { value: new T.Vector4(...themes.walnut.tone) };
  const printMap = { value: null },
    printPlane = { value: new T.Vector4() },
    precise = { value: false };
  const make = (tex, printed = false) =>
    new T.ShaderMaterial({
      defines: printed ? { PRINT_FACE: 1 } : {},
      vertexShader,
      fragmentShader,
      side: T.DoubleSide,
      uniforms: {
        tex: { value: tex },
        hot,
        mood,
        printMap,
        printPlane,
        precisePrint: precise,
      },
    });
  const materials = Object.fromEntries(
    Object.entries(maps).map(([k, t]) => [k, make(t)]),
  );
  const contact = paper(
    paint(96, 96, (g, w, h) => {
      g.fillStyle = "#170702dc";
      g.filter = "blur(7px)";
      g.fillRect(14, 14, 68, 68);
    }),
  );
  materials.shadow = new T.MeshBasicMaterial({
    map: contact,
    transparent: true,
    opacity: 0.8,
    depthWrite: false,
    side: T.DoubleSide,
  });
  return { hot, mood, make, materials, printMap, printPlane, precise };
}
export const brass = [0.78, 0.56, 0.275],
  ebony = [0.126, 0.088, 0.057],
  gold = [0.96, 0.76, 0.43],
  page = [0.76, 0.64, 0.43];
const rgb = (c, f = 1) =>
  typeof c === "number"
    ? [c * f, c * f, c * f]
    : [c[0] * f, c[1] * f, c[2] * f];
const uvFull = [0, 0, 1, 1];
export class Shop {
  constructor(mat) {
    this.mat = mat;
    this.batches = new Map();
    this.id = 0;
    this.mode = 0;
  }
  quad(key, a, b, c, d, col = 1, uv = uvFull, shading = [1, 1, 1, 1]) {
    if (!this.batches.has(key))
      this.batches.set(key, { p: [], t: [], v: [], u: [], i: [] });
    const { p, t, v, u, i } = this.batches.get(key),
      n = p.length / 3;
    p.push(...a, ...b, ...c, ...d);
    for (let j = 0; j < 4; j++) {
      t.push(...rgb(col, shading[j]));
      v.push(this.id, this.mode);
    }
    u.push(uv[0], uv[1], uv[2], uv[1], uv[2], uv[3], uv[0], uv[3]);
    i.push(n, n + 1, n + 2, n, n + 2, n + 3);
  }
  panel(k, x, y, z, w, h, c = 1, uv, ao) {
    const l = x - w * 0.5,
      r = x + w * 0.5,
      b = y - h * 0.5,
      t = y + h * 0.5;
    this.quad(k, [l, b, z], [r, b, z], [r, t, z], [l, t, z], c, uv, ao);
  }
  box(key, x, y, z, w, h, d, col = 1, front = key) {
    const l = x - w * 0.5,
      r = x + w * 0.5,
      b = y - h * 0.5,
      t = y + h * 0.5,
      n = z - d * 0.5,
      f = z + d * 0.5;
    const u =
      key === "wood"
        ? [
            x * 0.45,
            y * 0.73,
            x * 0.45 + w * 0.8,
            y * 0.73 + Math.min(1, h * 2),
          ]
        : key === "pole"
          ? [x, y, x + w * 1.8, y + Math.min(1.6, h * 0.7)]
          : uvFull;
    if (front)
      this.panel(
        front,
        x,
        y,
        f,
        w,
        h,
        col,
        front === key ? u : uvFull,
        [0.9, 0.94, 1.04, 1.03],
      );
    this.quad(
      key,
      [l, b, f],
      [l, b, n],
      [l, t, n],
      [l, t, f],
      rgb(col, 0.72),
      undefined,
      [1, 0.5, 0.5, 1],
    );
    this.quad(
      key,
      [r, b, f],
      [r, b, n],
      [r, t, n],
      [r, t, f],
      rgb(col, 0.56),
      undefined,
      [1, 0.52, 0.52, 1],
    );
    this.quad(
      key,
      [l, t, f],
      [r, t, f],
      [r, t, n],
      [l, t, n],
      rgb(col, 1.2),
      undefined,
      [1, 1, 0.35, 0.35],
    );
    this.quad(
      key,
      [l, b, f],
      [r, b, f],
      [r, b, n],
      [l, b, n],
      rgb(col, 0.43),
      undefined,
      [1, 1, 0.55, 0.55],
    );
  }
  course(key, x, z, w, y0, y1, d0, d1, col, ends = true) {
    const a = x - w / 2,
      b = x + w / 2;
    this.quad(
      key,
      [a, y0, z + d0],
      [b, y0, z + d0],
      [b, y1, z + d1],
      [a, y1, z + d1],
      col,
      [0, y0 * 1.6, w * 0.7, y1 * 1.6],
    );
    if (ends)
      for (const q of [a, b])
        this.quad(
          key,
          [q, y0, z - 0.1],
          [q, y0, z + d0],
          [q, y1, z + d1],
          [q, y1, z - 0.1],
          rgb(col, 0.7),
        );
  }
  // Turned solids for mouldings, lamp shades and brass fittings.
  turn(x, y, z, profile, color = brass, n = 20, key = "plain", groove = 0) {
    const angle = (i) => (i / n) * TAU;
    const node = (i, j) => {
      const [h, r] = profile[j],
        a = angle(i),
        rr = r * (i % 2 ? 1 - groove : 1);
      return [x + Math.cos(a) * rr, y + h, z + Math.sin(a) * rr];
    };
    for (let i = 0; i < n; i++) {
      const v = angle(i + 0.5);
      const refl =
        Math.pow(Math.max(0, Math.sin(v - 0.52)), 15) +
        0.67 * Math.pow(Math.max(0, Math.sin(v + 1.18)), 18);
      const f =
        this.mode === 4
          ? 0.91 + 0.09 * Math.cos(v * 6)
          : 0.43 + 0.43 * Math.sin(v + 0.44) + refl;
      for (let j = 0; j < profile.length - 1; j++) {
        const [h1, r1] = profile[j],
          [h2, r2] = profile[j + 1];
        const slope = clamp((r1 - r2) / (Math.abs(h2 - h1) + 0.002), -1, 1);
        const hi = this.mode === 4 ? 1 : 0.43 + 0.64 * f + 0.36 * slope;
        this.quad(
          key,
          node(i, j),
          node(i + 1, j),
          node(i + 1, j + 1),
          node(i, j + 1),
          rgb(color, hi * (i % 2 && groove ? 0.87 : 1)),
          [i / n, h1, (i + 1) / n, h2],
        );
      }
    }
  }
  tube(points, r, color = brass, segments = 8) {
    const curve = new T.CatmullRomCurve3(
      points.map((p) => new T.Vector3(...p)),
    );
    const path = curve.getPoints(segments),
      { normals, binormals } = curve.computeFrenetFrames(segments, false);
    const v = (j, i) =>
      path[j]
        .clone()
        .addScaledVector(normals[j], Math.cos((i * TAU) / 8) * r)
        .addScaledVector(binormals[j], Math.sin((i * TAU) / 8) * r)
        .toArray();
    for (let j = 0; j < segments; j++)
      for (let i = 0; i < 8; i++)
        this.quad(
          "plain",
          v(j, i),
          v(j, i + 1),
          v(j + 1, i + 1),
          v(j + 1, i),
          rgb(color, 0.77 + 0.57 * Math.cos((i * TAU) / 8 + 0.23)),
        );
  }
  group() {
    const group = new T.Group();
    for (const [key, { p, t, v, u, i }] of this.batches) {
      const geo = new T.BufferGeometry();
      for (const [name, arr, k] of [
        ["position", p, 3],
        ["uv", u, 2],
        ["tint", t, 3],
        ["part", v, 2],
      ])
        geo.setAttribute(name, new T.Float32BufferAttribute(arr, k));
      geo.setIndex(i);
      group.add(new T.Mesh(geo, this.mat[key]));
    }
    this.batches.clear();
    return group;
  }
}
