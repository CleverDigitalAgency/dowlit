// Wall dimensions, the packing limit and the positions used for rendering
// and picking must agree, including in the two display cabinets.
export const W = 3.16,
  Y = 0.675,
  P = 0.492;

// Shared by the mesh, picking, face texture and search outline.
export const jacket = {
  z: 0.076,
  ink: 0.0005,
  lift: 0.028,
  height: 0.401,
  pixels: 380,
};

const columns = { audio: 4, text: 7 };

export function shelfRows(kind, index) {
  return kind === "audio" && index < 2 ? 3 : 4;
}

export function cabinetSizes(kind, first, count) {
  const sizes = [];
  let free = 0;
  while (free < count) {
    const capacity = columns[kind] * shelfRows(kind, first + sizes.length);
    sizes.push(capacity);
    free += capacity;
  }
  // Smaller cabinets come first. Balance the last two without overflowing
  // the turntable or globe reserved in the bottom rows of the first two.
  return sizes.map((limit, i) => {
    const size = Math.min(limit, Math.ceil(count / (sizes.length - i)));
    count -= size;
    return size;
  });
}

// The shelf index on the wall can differ from its row in the texture atlas
// when a sparse cabinet has empty space at the top.
export function* shelfPlan(count, rows, rowSizes) {
  const top = rowSizes ? 0 : Math.floor((rows - Math.min(rows, count)) / 2);
  let start = 0;
  for (let r = 0; r < rows; r++) {
    const size = rowSizes
      ? rowSizes[r]
      : Math.ceil((count - start) / (rows - r));
    if (!size) break;
    yield { start, size, shelf: r + top, r };
    start += size;
  }
}

export function shelves(data, kind, number, rows, rowSizes, images) {
  const audio = kind === "audio";
  const out = [];
  for (const { start, size, shelf, r } of shelfPlan(
    data.length,
    rows,
    rowSizes,
  )) {
    const defaultWidth = audio
      ? size === columns.audio
        ? 0.524
        : 0.644
      : size === 7
        ? 0.317
        : 0.35;
    const overhang = audio ? 0.135 : 0.031;
    const step = audio
      ? Math.min(1.02, 2.816 / size)
      : Math.min(0.513, 2.814 / size);
    let atlasX = 0;
    for (let i = 0; i < size; i++) {
      const offset = start + i;
      const image = images?.get(data[offset]);
      const ratio = image?.width / image?.height;
      // Match the physical sleeve to the artwork. Keep the original
      // slot centre, shelf order and cabinet capacity in both modes.
      const width = image
        ? Math.min(
            defaultWidth,
            jacket.height *
              (audio
                ? Math.max(1, Math.min(1.2, ratio))
                : Math.max(0.66, Math.min(0.78, ratio + 0.028))),
          )
        : defaultWidth;
      const texWidth = Math.min(
        Math.floor(2048 / size),
        Math.round((width / jacket.height) * jacket.pixels),
      );
      out.push({
        b: data[offset],
        image,
        kind,
        shelf,
        seed: (number * 3 + offset * 5 + shelf * 2) % 8,
        w: width,
        h: jacket.height,
        overhang,
        x: (i - (size - 1) / 2) * step - overhang / 2,
        y: Y + P * (3 - shelf),
        z: jacket.z,
        rect: [atlasX, r * jacket.pixels, texWidth, jacket.pixels],
      });
      atlasX += texWidth;
    }
  }
  return out;
}

// Several short collections can share a case without sharing a row.
// Keep the two Hi-Fi cabinets intact so their bottom displays stay reserved.
export function packCabinets(units, placements) {
  const wall = [];
  let audio = 0;
  for (const unit of units) {
    const { kind, name, items } = unit;
    const previous = wall.at(-1);
    const rows = Math.ceil(items.length / columns[kind]);
    const display = kind === "audio" && audio++ < 2;
    if (
      !display &&
      previous?.parts &&
      previous.kind === kind &&
      rows + previous.rowCount <= 4
    ) {
      previous.parts.push({ name, items, rows });
      previous.items.push(...items);
      previous.name = "";
      previous.rowCount += rows;
    } else {
      const part = !display && name && rows <= 2;
      wall.push(
        part
          ? {
              ...unit,
              items: [...items],
              rowCount: rows,
              parts: [{ name, items, rows }],
            }
          : unit,
      );
    }
    for (const b of items) placements.get(b).index = wall.length - 1;
  }
  for (const u of wall) {
    if (!u.parts) continue;
    // A volume related to a pinned audio series stays in the author index.
    // When it shares a cabinet with general texts, don't isolate it on an
    // otherwise empty shelf. Explicit text assignments still get their rail.
    const blend =
      u.kind === "text" &&
      u.parts.some((p) => !p.name) &&
      u.parts.every(
        (p) =>
          !p.name ||
          (p.items.length <= 2 &&
            p.items.every((b) => placements.get(b).via === "author")),
      );
    if (u.parts.length === 1) {
      delete u.parts;
    } else if (!blend) {
      // Use spare shelves for the longest row first.
      while (u.rowCount < 4 && u.rowCount < u.items.length) {
        const part = u.parts.reduce((a, b) =>
          b.items.length / b.rows > a.items.length / a.rows ? b : a,
        );
        part.rows++;
        u.rowCount++;
      }
      u.labels = [];
      u.rowSizes = [];
      for (const { name, items, rows } of u.parts) {
        let remaining = items.length;
        for (let n = rows; n > 0; n--) {
          const size = Math.ceil(remaining / n);
          u.rowSizes.push(size);
          remaining -= size;
        }
        if (name) u.labels.push({ name, shelf: u.rowSizes.length - 1 });
      }
    }
    delete u.rowCount;
  }
  return wall;
}
