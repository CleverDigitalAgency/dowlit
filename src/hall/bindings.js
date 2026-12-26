// Printed jackets are level with the camera. Keep a stable contrast even
// for books that have no local artwork or use the large-type mode.
const colours = [
  ["#255663", "#0e2837"],
  ["#914637", "#501c1e"],
  ["#37533f", "#172c27"],
  ["#455a81", "#18253f"],
  ["#73374c", "#381929"],
  ["#266360", "#0e3336"],
  ["#815433", "#42261c"],
  ["#514661", "#292435"],
];
const font = (size, weight, family) =>
  weight +
  " " +
  size +
  "px " +
  (family ||
    '-apple-system, BlinkMacSystemFont, "Segoe UI", Arial, sans-serif');

// The moving atlas and the stationary full-resolution print use the same
// logical dimensions. Reuse line breaks, never glyph pixels or canvas state.
const layouts = new Map();
function lines(g, ...args) {
  const key = JSON.stringify(args);
  const hit = layouts.get(key);
  if (hit) return hit;
  const layout = measureLines(g, ...args);
  if (layouts.size >= 512) layouts.delete(layouts.keys().next().value);
  layouts.set(key, layout);
  return layout;
}
// Fit whole words before resorting to a character break. Do not scale
// horizontally: a badly condensed first line is particularly hard to scan.
function measureLines(
  g,
  value,
  width,
  height,
  large,
  small,
  count,
  weight,
  family,
) {
  const words = value.trim().replace(/\s+/g, " ").slice(0, 360).split(" ");
  for (let size = large; size >= small; size -= 2) {
    g.font = font(size, weight, family);
    const fits = (s) =>
      g.measureText(s).width <= width * (size === small ? 1.1 : 1);
    const limit = Math.min(count, Math.floor(height / (size * 1.095)));
    const list = [];
    let line = "",
      overflow = false;
    for (const word of words) {
      const next = line ? line + " " + word : word;
      if (fits(next)) {
        line = next;
        continue;
      }
      if (line) list.push(line);
      line = word;
      if (!fits(word)) {
        if (size > small) {
          overflow = true;
          break;
        }
        // Avoid single-letter orphan lines on a long Cyrillic word.
        let chars = Array.from(word);
        while (!fits(chars.join("")) && list.length < limit) {
          let n = 2;
          while (
            n < chars.length - 2 &&
            fits(chars.slice(0, n + 1).join("") + "-")
          )
            n++;
          list.push(chars.splice(0, n).join("") + "-");
        }
        line = chars.join("");
      }
      if (list.length >= limit) break;
    }
    if (line) list.push(line);
    if ((overflow || list.length > limit) && size > small) continue;
    if (list.length > limit) {
      list.length = limit;
      let tail = Array.from(list.at(-1));
      while (tail.length && !fits(tail.join("") + "…")) tail.pop();
      list[limit - 1] = tail.join("").trimEnd().replace(/-$/, "") + "…";
    }
    // Move a dangling preposition to the beginning of the next line.
    for (let i = 1; i < list.length; i++) {
      const m = list[i - 1].match(/\s([авксоиу]|на|из|от|за|по|во|до)$/i);
      if (m && fits(m[1] + " " + list[i])) {
        list[i - 1] = list[i - 1].slice(0, m.index);
        list[i] = m[1] + " " + list[i];
      }
    }
    return { list, size, weight, width, family };
  }
}
// The optional writer receives the final lines and their font sizes for
// placing GPU glyphs. Canvas painters use the exact same layout.
function draw(g, lay, x, y, colour, write) {
  g.font = font(lay.size, lay.weight, lay.family);
  g.fillStyle = colour;
  const dy = lay.size * 1.095;
  for (let i = 0; i < lay.list.length; i++) {
    const top = Math.round(y + (i - (lay.list.length - 1) * 0.5) * dy);
    if (write) write(lay.list[i], x, top, lay.width, lay.size);
    else g.fillText(lay.list[i], x, top, lay.width);
  }
}
// Clothbound books use warm paper and dark ink. The gilt bands belong to
// the spine, leaving the full central panel for the title and byline.
const cloth = [
  ["#305361", "#eff0d9", "#c7cdb9"],
  ["#8a3426", "#fff1cb", "#ddbe8b"],
  ["#315541", "#f5efd2", "#cdc8a4"],
  ["#324365", "#fff1d8", "#d4c1ab"],
  ["#742a34", "#fae4c0", "#dfb499"],
  ["#235553", "#f3edce", "#c5c9b1"],
  ["#75411f", "#ffedbf", "#dcbd91"],
  ["#5b3c52", "#f7e5d7", "#d6bfa9"],
];
function hardback(g, b, seed, w, h, write) {
  const [ink, paper, shade] = cloth[seed % cloth.length];
  const joint = Math.round(w * 0.115);
  const cx = (w + joint) / 2;
  const face = g.createLinearGradient(joint, 0, w, h * 1.65);
  face.addColorStop(0, paper);
  face.addColorStop(0.58, shade);
  face.addColorStop(1, paper);
  g.fillStyle = face;
  g.fillRect(0, 0, w, h);
  // Linen, a recessed hinge, and a polished ridge on the folded cloth.
  g.fillStyle = "#783b1010";
  for (let x = 2; x < w; x += 4) g.fillRect(x, 0, 1, h);
  for (let y = 3; y < h; y += 5) g.fillRect(0, y, w, 1);
  g.fillStyle = ink;
  g.fillRect(0, 0, joint, h);
  const edge = g.createLinearGradient(0, 0, joint + 11, 0);
  for (const [k, c] of [
    [0, "#110c08a6"],
    [0.26, "#fff5d943"],
    [0.55, "#16070120"],
    [0.67, "#0e0604a3"],
    [0.74, "#fff6de45"],
    [0.79, "#29100260"],
    [1, "#1d080000"],
  ])
    edge.addColorStop(k, c);
  g.fillStyle = edge;
  g.fillRect(0, 0, joint + 11, h);
  for (const y of [22, 34, h - 38, h - 26]) {
    g.fillStyle = "#19060073";
    g.fillRect(0, y + 4, joint - 4, 4);
    g.fillStyle = "#efc577";
    g.fillRect(0, y, joint - 4, 4);
  }
  g.strokeStyle = ink + "a8";
  g.lineWidth = 2;
  g.strokeRect(joint + 8, 10, w - joint - 16, h - 20);
  const maxW = w - joint - 29;
  const author = b.author?.trim();
  g.textAlign = "center";
  g.textBaseline = "middle";
  if (author) {
    const by = lines(g, author, maxW, 86, 38, 32, 2, 620);
    draw(g, by, cx, 66, ink, write);
    g.fillStyle = ink;
    g.fillRect(cx - maxW * 0.33, 116, maxW * 0.66, 2);
  }
  const title = lines(
    g,
    b.title,
    maxW,
    author ? 196 : 272,
    52,
    34,
    author ? 5 : 7,
    700,
    "Georgia, 'Times New Roman', serif",
  );
  draw(g, title, cx, author ? 225 : 183, "#24180f", write);
  g.fillStyle = ink;
  for (const dx of [-18, 0, 18]) {
    const s = dx ? 5 : 9;
    g.beginPath();
    g.moveTo(cx + dx, h - 34 - s);
    g.lineTo(cx + dx + s, h - 34);
    g.lineTo(cx + dx, h - 34 + s);
    g.lineTo(cx + dx - s, h - 34);
    g.fill();
  }
}

// Two pixels of bleed match the atlas UV inset. Preserve the whole
// publisher design, including the top line and marks along the foot.
function illustrated(g, image, w, h, audio) {
  const spine = audio ? 0 : Math.round(h * 0.028);
  const width = w - 4 - spine,
    height = h - 4;
  const factor = Math.min(width / image.width, height / image.height);
  const dw = image.width * factor,
    dh = image.height * factor;
  g.fillStyle = audio ? "#221c1a" : "#402a1b";
  g.fillRect(0, 0, w, h);
  g.imageSmoothingEnabled = true;
  g.imageSmoothingQuality = "high";
  g.drawImage(
    image,
    2 + spine + (width - dw) / 2,
    2 + (height - dh) / 2,
    dw,
    dh,
  );
  const bind = g.createLinearGradient(2, 0, spine + (audio ? 9 : 19), 0);
  if (audio) {
    bind.addColorStop(0, "#120d0c91");
    bind.addColorStop(0.42, "#ffffff40");
  } else {
    bind.addColorStop(0, "#1c120c");
    bind.addColorStop(0.21, "#9d774f");
    bind.addColorStop(0.47, "#362316");
    bind.addColorStop(0.58, "#160f0cc2");
    bind.addColorStop(0.81, "#ffdda631");
  }
  bind.addColorStop(1, "#24160d00");
  g.fillStyle = bind;
  g.fillRect(2, 2, spine + 19, h - 4);
  g.strokeStyle = "#fff4df4f";
  g.lineWidth = 1.6;
  g.strokeRect(3, 3, w - 6, h - 6);
  g.fillStyle = "#22130855";
  g.fillRect(2, h - 6, w - 4, 4);
}
export function paintCover(g, b, seed, w, h, image, write) {
  g.beginPath();
  g.rect(0, 0, w, h);
  g.clip();
  if (image) return illustrated(g, image, w, h, b.kind === "audio");
  if (b.kind !== "audio") return hardback(g, b, seed, w, h, write);
  const [top, bottom] = colours[seed % colours.length];
  const tint = g.createLinearGradient(0, 0, w * 0.56, h);
  tint.addColorStop(0, top);
  tint.addColorStop(1, bottom);
  g.fillStyle = tint;
  g.fillRect(0, 0, w, h);
  const edge = 11;
  const cx = w / 2;
  g.lineWidth = 2;
  g.strokeStyle = "#ffe2a367";
  g.strokeRect(edge, 11, w - edge - 11, h - 22);
  g.lineWidth = 1.5;
  g.strokeStyle = "#ffe1a517";
  for (let j = 0; j < 10; j++) {
    g.beginPath();
    g.arc(w * 0.94, h * 0.085, 15 + j * 9, 0, Math.PI * 2);
    g.stroke();
  }
  const maxW = w - edge - 46;
  const author = b.author?.trim();
  g.textAlign = "center";
  g.textBaseline = "middle";
  const title = lines(
    g,
    b.title,
    maxW,
    author ? 217 : 334,
    64,
    46,
    author ? 4 : 6,
    670,
  );
  draw(g, title, cx, author ? 128 : 190, "#fffdf4", write);
  if (!author) return;
  const by = lines(g, author, maxW, 108, 46, 40, 2, 530);
  g.fillStyle = "#ffdc91a6";
  g.fillRect(cx - w * 0.23, 244, w * 0.46, 2);
  draw(g, by, cx, 305, "#ffe4ae", write);
}
