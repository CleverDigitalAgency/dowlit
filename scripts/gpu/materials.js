// The timber, inlays and lighting use the same perceptual values as the
// hand-written WebGL shader. WebGPURenderer applies sRGB at the final pass.
import { DoubleSide, MeshBasicNodeMaterial, Vector4 } from "three/webgpu";
import {
  Fn,
  attribute,
  cameraPosition,
  positionWorld,
  sRGBTransferEOTF,
  texture,
  uniform,
  uv,
  varying,
  vec3,
  vec4,
  wgslFn,
} from "three/tsl";
import { W, Y, P } from "../../src/hall/layout.js";
import { paint, paper, themes } from "../../src/hall/craft.js";

const illuminate = wgslFn(`
fn hallLight(base: vec4f, tone: vec3f, point: vec3f, mode: f32, mood: vec4f, eye: vec3f) -> vec3f {
  if (base.a < 0.42) { discard; }
  var colour = base.rgb * tone;
  let x = point.x;
  let y = point.y;
  let z = point.z;
  let span = ${W};
  let side = abs(fract(x / span + 0.5) - 0.5) * span;
  let post = abs(side - span * 0.25);
  let fall = max(0.0, 2.725 - y);
  let poolWidth = 0.66 + fall * 0.16;
  let glow = (1.0 - smoothstep(poolWidth - 0.28, poolWidth + 0.06, post))
    * smoothstep(0.0, 0.17, fall) / (1.0 + fall * 0.91 + (z - 0.028) * (z - 0.028) * 5.0);

  // Keep window bars in world space while the camera pans along the wall.
  let sun = (x - 0.86 * y - 1.62 * z) * 0.96 + 2.8;
  let bars = smoothstep(0.04, 0.16, abs(fract(sun) - 0.5))
    * smoothstep(0.0, 0.13, abs(fract(y * 0.84 + z * 0.32) - 0.5));
  let light = bars * (0.5 + 0.6 * mood.z)
    * smoothstep(0.0, 1.0, 1.0 - abs(fract((x - 0.73 * y - 1.62 * z + 0.65) * 0.131) - 0.5) * 2.0)
    * smoothstep(0.15, 1.0, mood.x);
  let ambient = mood.rgb * (0.86 + 0.095 * smoothstep(0.0, 1.7, y));
  let lum = ambient + vec3f(1.0, 0.76, 0.47) * (glow * 0.48 * mood.w + light * 0.42);

  if (mode < 0.5) {
    colour *= lum;
    let mantle = (1.0 - smoothstep(0.19, 0.6, post))
      * smoothstep(0.01, 0.25, 2.91 - y) * smoothstep(2.38, 2.68, y);
    colour += vec3f(0.31, 0.177, 0.049) * mantle * (1.0 - smoothstep(0.11, 0.32, z)) * mood.w;
    colour += vec3f(1.0, 0.62, 0.27) * 0.12 * glow
      * (1.0 - smoothstep(0.02, 0.1, abs(z - 0.12))) * mood.w;
    colour = mix(colour, vec3f(dot(colour, vec3f(0.39, 0.45, 0.16))), 0.135);
    if (y > 0.674 && y < 2.62 && z < 0.085 && z > -0.43) {
      colour *= 0.61 + 0.39 * smoothstep(-0.2, 0.15, z);
    }
  } else if (mode < 1.5) {
    let high = fract((y - ${Y} + 0.001) / ${P}) * ${P};
    let occ = (0.58 + 0.42 * smoothstep(0.02, 0.225, z + 0.245))
      * (0.61 + 0.39 * smoothstep(0.0, 0.16, span * 0.5 - 0.068 - side))
      * (0.64 + 0.36 * smoothstep(0.0, 0.18, 0.454 - high))
      * (0.56 + 0.44 * smoothstep(0.0, 0.041, high));
    let lighting = ambient * 0.86 + vec3f(1.0, 0.8, 0.59) * (glow * 0.28 * mood.w + light * 0.18)
      + vec3f(0.04);
    if (mode > 1.1) {
      colour *= (vec3f(0.88) + 0.12 * lighting) * (0.86 + 0.14 * occ);
      colour += vec3f(0.04, 0.031, 0.016) * glow;
    } else {
      colour *= lighting * occ * 1.045;
      colour += vec3f(0.044, 0.038, 0.025) * (light + 0.14) * smoothstep(-0.19, 0.02, z);
      colour += vec3f(1.0, 0.625, 0.261) * glow * 0.225 * mood.w * smoothstep(0.03, 0.34, -z);
      colour += vec3f(0.105, 0.058, 0.022) * glow * mood.w * smoothstep(0.3, 0.426, high);
    }
  } else if (mode < 2.5) {
    let floorZ = (z - 1.4) * 1.45;
    let pool = 1.0 / (1.0 + post * post * 6.25 + z * z * 0.2304);
    let reflected = 1.0 / (1.0 + post * post * 16.0 + floorZ * floorZ);
    colour *= mood.rgb * (0.62 + 0.27 * light) + vec3f(1.0, 0.76, 0.48) * (pool * 0.9 + light * 0.51);
    colour += vec3f(0.31, 0.193, 0.088) * reflected * smoothstep(0.02, 0.8, z);
    colour *= 0.27 + 0.73 * smoothstep(0.075, 0.55, z);
  } else if (mode < 3.5) {
    colour *= lum * 0.77;
    colour += vec3f(0.19, 0.13, 0.036) * glow;
  } else {
    colour *= vec3f(0.94, 0.82 + 0.09 * mood.x, 0.74 + 0.16 * mood.z);
  }
  let soft = max(colour - vec3f(0.65), vec3f(0.0));
  colour = min(vec3f(0.65), colour) + 0.403 * soft / (soft + vec3f(0.299));
  colour += vec3f(0.023, 0.015, 0.010);
  return mix(colour, vec3f(0.65, 0.525, 0.396), smoothstep(3.6, 10.0, distance(point, eye)) * 0.25);
}
`);

export function shaders(maps) {
  const hot = uniform(-1, "float");
  const mood = uniform(new Vector4(...themes.walnut.tone));
  const part = attribute("part", "vec2");
  const selected = part.x.sub(hot).abs().lessThan(0.1).select(1, 0);
  // The Ultra Text geometry remains on the shelf. A warm highlight keeps
  // the type in front of the moving pointer without altering cover depth.
  const tone = varying(
    attribute("tint", "vec3").mul(
      vec3(0.14, 0.088, 0.015).mul(selected).add(1),
    ),
  );

  function make(tex, printed = false) {
    const material = new MeshBasicNodeMaterial({
      side: DoubleSide,
      toneMapped: false,
    });
    const sample = texture(tex, uv());
    material.fragmentNode = Fn(() => {
      const surface = printed ? sample.bias(-0.55) : sample;
      const colour = illuminate(
        surface,
        tone,
        positionWorld,
        part.y,
        mood,
        cameraPosition,
      );
      return vec4(sRGBTransferEOTF(colour), 1);
    })();
    return material;
  }
  const materials = Object.fromEntries(
    Object.entries(maps).map(([k, t]) => [k, make(t)]),
  );
  const contact = paper(
    paint(96, 96, (g) => {
      g.fillStyle = "#170702dc";
      g.filter = "blur(7px)";
      g.fillRect(14, 14, 68, 68);
    }),
  );
  materials.shadow = new MeshBasicNodeMaterial({
    map: contact,
    transparent: true,
    opacity: 0.8,
    depthWrite: false,
    side: DoubleSide,
  });
  return { hot, mood, make, materials, precise: { value: false } };
}
