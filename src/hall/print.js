import * as T from "./vendor/three.module.min.js";
import { jacket } from "./layout.js";

// The ordinary jacket atlas handles camera motion and perspective. When the
// reader stops facing a shelf, typeset the visible faces at exactly one
// canvas pixel per framebuffer pixel. Only jacket and plaque fragments read
// this texture, so the woodwork, lighting and depth test remain in 3D.
export function createPress(shader) {
  let g, stamp;
  function release() {
    shader.printMap.value?.dispose();
    shader.printMap.value = null;
    shader.precise.value = false;
    g = null;
    stamp = null;
  }
  function update(gl, camera, pose, sections, hot, moving) {
    shader.precise.value = false;
    if (moving) return;
    const width = gl.drawingBufferWidth,
      height = gl.drawingBufferHeight;
    if (!width || !height) return;
    const mx = (width * camera.projectionMatrix.elements[0]) / 2;
    const my = (height * camera.projectionMatrix.elements[5]) / 2;
    const angled = !!(pose.yaw || pose.pitch);
    // At oblique angles keep the mipmapped jacket atlas for distant type.
    // For a close-up, print a high-resolution patch on the plane of the
    // shelf and let the GPU project it, including perspective foreshortening.
    // Allow some margin for the far edge in a rotated view.
    const distance =
      (pose.z - jacket.z - jacket.ink) *
      (1 + Math.min(0.2, Math.abs(pose.yaw) + Math.abs(pose.pitch)));
    if (angled && my / distance < jacket.pixels / jacket.height) return;
    const cx = angled ? pose.x - distance * Math.sin(pose.yaw) : pose.x;
    const cy = angled ? pose.y + distance * Math.sin(pose.pitch) : pose.y;
    if (!g || g.canvas.width !== width || g.canvas.height !== height) {
      release();
      const source = document.createElement("canvas");
      source.width = width;
      source.height = height;
      g = source.getContext("2d");
      if (!g) return;
      const texture = new T.CanvasTexture(source);
      texture.generateMipmaps = false;
      texture.minFilter = texture.magFilter = T.LinearFilter;
      shader.printMap.value = texture;
    }
    shader.precise.value = true;
    if (angled)
      shader.printPlane.value.set(
        cx,
        cy,
        mx / (distance * width),
        my / (distance * height),
      );
    else shader.printPlane.value.set(0, 0, 0, 0);
    const key = [angled, cx, cy, pose.z, mx, my, angled ? 0 : hot?.key].join(
      "/",
    );
    if (stamp === key) return;
    stamp = key;
    g.clearRect(0, 0, width, height);
    for (const { books } of sections.values()) {
      for (const face of books.prints) {
        const depth = angled
          ? distance
          : pose.z - face.z - (hot && face.item === hot ? jacket.lift : 0);
        const w = (face.w * mx) / depth,
          h = (face.h * my) / depth;
        const x = width / 2 + ((face.x - cx) * mx) / depth - w / 2;
        const y = height / 2 + ((cy - face.y) * my) / depth - h / 2;
        if (x >= width || y >= height || x + w <= 0 || y + h <= 0) continue;
        g.save();
        g.translate(x, y);
        g.scale(w / (face.iw - 2 * face.inset), h / (face.ih - 2 * face.inset));
        g.translate(-face.inset, -face.inset);
        face.paint(g);
        g.restore();
      }
    }
    shader.printMap.value.needsUpdate = true;
  }
  return {
    update,
    release,
    invalidate() {
      stamp = null;
    },
  };
}
