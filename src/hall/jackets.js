// Only the separate, local bundle can provide pictures for a listing.
// An arbitrary URL supplied in a catalogue must never cause a request.
export function bundledArt(text) {
  const files = new Map();
  if (!text) return files;
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return files;
  }
  for (const [id, src] of Object.entries(data || {})) {
    if (
      !/^litres-\d+$/.test(id) ||
      typeof src !== "string" ||
      src.length > 28 * 1024 * 1024
    )
      continue;
    const header = /^data:(image\/(?:jpeg|png|webp));base64,/.exec(src);
    if (!header) continue;
    try {
      const binary = atob(src.slice(header[0].length));
      if (binary.length < 24) continue;
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      files.set(id, new Blob([bytes], { type: header[1] }));
    } catch {
      /* A bad jacket doesn't invalidate the rest of the shelf. */
    }
  }
  return files;
}

export function attachArt(books, files) {
  for (const b of books) {
    if (b.online && !b.cover && files.has(b.id)) b.cover = files.get(b.id);
  }
}

// Hold decoded images for resident cabinets only. Queueing limits the peak
// number of large local files decoded during a jump across the room.
const queue = [];
let busy = 0;
function drain() {
  while (busy < 4 && queue.length) {
    const { book, alive, finish } = queue.shift();
    if (!alive()) {
      finish();
      continue;
    }
    busy++;
    decode(book.cover)
      .then(finish, () => finish())
      .finally(() => {
        busy--;
        drain();
      });
  }
}
async function decode(file) {
  const picture = await createImageBitmap(file);
  const scale = 1024 / Math.max(picture.width, picture.height);
  if (scale >= 1) return picture;
  try {
    return await createImageBitmap(picture, {
      resizeWidth: Math.max(1, Math.round(picture.width * scale)),
      resizeHeight: Math.max(1, Math.round(picture.height * scale)),
      resizeQuality: "high",
    });
  } finally {
    picture.close();
  }
}
export async function cabinetArt(books, alive) {
  const result = new Map();
  const sources = books.filter(
    (b) => b.cover instanceof Blob && b.cover.size <= 20 * 1024 * 1024,
  );
  const pending = sources.map(
    (book) =>
      new Promise((resolve) => {
        queue.push({
          book,
          alive,
          finish: (image) => {
            if (image) {
              if (alive()) result.set(book, image);
              else image.close();
            }
            resolve();
          },
        });
      }),
  );
  drain();
  await Promise.all(pending);
  return result;
}
export function disposeArt(images) {
  for (const image of images.values()) image.close();
  images.clear();
}
