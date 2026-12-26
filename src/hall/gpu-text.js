// One group of glyphs per resident cabinet, local to that cabinet. Reuse
// the very same line breaks and alignments as the WebGL jacket painter.
import { W } from "./layout.js";

const omitText = () => {};

function capture(face, center, context, lines) {
  const sx = face.w / (face.iw - 2 * face.inset);
  const sy = face.h / (face.ih - 2 * face.inset);
  context.save();
  try {
    face.paint(context, (text, x, y, width, size) => {
      const advance =
        context.measureText(text).width + size * 0.015 * text.length;
      const offset =
        context.textBaseline === "middle" ? -size * 0.05 : -size * 0.35;
      lines.push({
        text,
        x: face.x - center + (x - face.iw / 2) * sx,
        y: face.y - (y + offset - face.ih / 2) * sy,
        z: face.z + 0.00035,
        em: size * Math.min(sy, (width * sx) / advance),
        font: context.font,
        color: context.fillStyle,
      });
    });
  } finally {
    context.restore();
  }
}

// Keep raster text in the atlas until the replacement is ready. On return
// to WebGL repaint only the type-bearing panels, never the publisher images.
export function paintType(books, raster) {
  const changed = new Set();
  for (const face of books.prints) {
    if (face.item?.image) continue;
    const tex = face.item ? books.map : books.badge;
    const [left, top] = face.item?.rect || [0, face.atlasY];
    const ctx = tex.image.getContext("2d");
    ctx.save();
    try {
      ctx.translate(left, top);
      face.paint(ctx, raster ? undefined : omitText);
      changed.add(tex);
    } finally {
      ctx.restore();
    }
  }
  for (const tex of changed) tex.needsUpdate = true;
}

export async function typeset(DomText, renderer, books, signal) {
  const scratch = document.createElement("canvas").getContext("2d");
  const lines = [];
  for (const face of books.prints) {
    if (!face.item?.image)
      capture(face, books.group.position.x, scratch, lines);
  }
  if (!lines.length) return null;
  const px = 1000,
    top = 3.1;
  const host = document.createElement("div");
  host.setAttribute("aria-hidden", "true");
  host.style.cssText =
    "position:fixed;pointer-events:none;left:-8000px;top:0;white-space:pre;contain:layout style paint";
  host.style.width = W * px + "px";
  host.style.height = top * px + "px";
  for (const line of lines) {
    const label = document.createElement("span");
    label.dataset.textBlock = "";
    label.dataset.textDepth = line.z;
    Object.assign(label.style, {
      position: "absolute",
      display: "block",
      whiteSpace: "pre",
      textAlign: "center",
      width: "1800px",
      font: line.font,
      fontSize: line.em * px + "px",
      lineHeight: "1",
      letterSpacing: ".015em",
      color: line.color,
      left: (line.x + W / 2) * px - 900 + "px",
      top: (top - line.y - line.em / 2) * px + "px",
    });
    label.textContent = line.text;
    host.append(label);
  }
  document.body.append(host);
  try {
    const type = await DomText.create(renderer, host, {
      signal,
      observe: false,
      anchor: "top-left",
      textBackend: "slug",
      quality: "high",
      pixelsPerUnit: px,
      textDepth: 0,
      includeRootBackground: false,
      cpuWorker: false,
      slug: { worker: false },
      colorGlyphs: "none",
    });
    if (!type.stats.glyphs || type.stats.textBackend !== "slug") {
      type.dispose();
      throw Error("Не удалось подготовить надписи Ultra Text.");
    }
    type.position.set(-W / 2, top, 0);
    return type;
  } finally {
    host.remove();
  }
}
