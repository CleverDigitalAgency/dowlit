import * as T from "./vendor/three.module.min.js";
const woodSrc = new URL("../wood.webp",import.meta.url).href;
const postSrc = new URL("../pole.webp",import.meta.url).href;
export function paint(w, h, draw, srgb = true) {
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  const g = c.getContext("2d", { alpha: true });
  draw(g, w, h);
  const tex = new T.CanvasTexture(c);
  if (srgb) tex.colorSpace = T.SRGBColorSpace;
  tex.anisotropy = 4;
  return tex;
}
const gradient = (g, coords, stops) => {
  const grad = g.createLinearGradient(...coords);
  stops.forEach(([v, c]) => grad.addColorStop(v, c));
  return grad;
};
function studio() {
  const tex = paint(512, 256, (g, w, h) => {
    g.fillStyle = gradient(
      g,
      [0, 0, 0, h],
      [
        [0, "#a8937e"],
        [0.38, "#696052"],
        [0.5, "#261c17"],
        [0.63, "#695a46"],
        [1, "#100d0b"],
      ],
    );
    g.fillRect(0, 0, w, h);
    for (const [x, y, ww, hh, col] of [
      [7, 55, 38, 72, "#fff9e7"],
      [60, 33, 29, 130, "#111015"],
      [91, 51, 9, 103, "#fffaed"],
      [172, 68, 74, 60, "#ffebcd"],
      [284, 21, 48, 110, "#08090b"],
      [335, 43, 10, 130, "#fff6f2"],
      [374, 61, 30, 77, "#fff6f3"],
      [440, 84, 45, 37, "#160f09"],
    ]) {
      g.fillStyle = col;
      g.fillRect(x, y, ww, hh);
    }
  });
  tex.mapping = T.EquirectangularReflectionMapping;
  return tex;
}
export const roomLight = studio;
export async function loadTimber() {
  return await Promise.all(
    [woodSrc, postSrc].map((url) => new T.ImageLoader().loadAsync(url)),
  );
}
