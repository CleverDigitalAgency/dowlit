// Both cabinet views use the same cards. Keep the catalogue's individual
// editions intact: the player, reader, bookmarks and file actions use their IDs.
const fold = (s) => (s || "").normalize("NFC").trim().toLowerCase();
const audioFolder =
  /^(?:mp3(?:-(?:\d{2,4}|vbr|zip))?|m4[ab]|flac|ogg|aac|wav|opus)$/i;
const textFolder =
  /^(?:(?:ios\.)?epub|(?:fb2|txt|rtf)(?:\.zip)?|(?:a[46]\.)?pdf|mobi(?:\.prc)?|fb3|docx?|djvu)$/i;
const chapter =
  /^(?:(?:глава|часть|трек|chapter|track|part)\s*)?\d+(?:[\s.)_-]|$)/iu;

export function shelfFormat({ extension, path = "" }) {
  const folder = path.split("/").at(-2);
  if (
    extension === "epub" &&
    (/^ios\.epub$/i.test(folder) || /\.ios\.epub$/i.test(path))
  )
    return "EPUB · iOS";
  if (/^(?:a[46]\.)?pdf$/.test(extension)) {
    const size =
      /^a[46]\.pdf$/i.exec(extension) || /^a[46]\.pdf$/i.exec(folder);
    return size ? "PDF · " + size[0].slice(0, 2).toUpperCase() : "PDF";
  }
  return extension.toUpperCase().replace(/\.ZIP$/, " · ZIP");
}

const order = [
  "mp3",
  "m4b",
  "m4a",
  "epub",
  "fb2",
  "fb2.zip",
  "txt",
  "txt.zip",
  "pdf",
  "a4.pdf",
  "a6.pdf",
];
function priority(book) {
  const rank = order.indexOf(book.extension);
  return rank === -1 ? order.length : rank;
}
const rate = (book) => Number(/(\d+) кбит/.exec(book.version)?.[1] || 0);
function preferred(a, b) {
  // MP3 is the listening copy, even if an export format has a newer
  // playhead. Never transfer chapter offsets between different encodings.
  if (a.kind === "audio" && (a.extension === "mp3" || b.extension === "mp3"))
    return (
      priority(a) - priority(b) ||
      rate(b) - rate(a) ||
      (b.lastPlayed || 0) - (a.lastPlayed || 0)
    );
  return (
    (b.lastPlayed || 0) - (a.lastPlayed || 0) ||
    priority(a) - priority(b) ||
    rate(b) - rate(a)
  );
}

// An untagged M4B has a file-based ID, unlike a directory of MP3 chapters.
// Match alternate encodings by their shared path, never by display title.
function localKey(book) {
  if (!book.path) return;
  const parts = book.path.split("/");
  const filename = parts.pop();
  const stem = fold(
    /\.ios\.epub$/i.test(filename)
      ? filename.slice(0, -9)
      : filename.slice(0, -book.extension.length - 1),
  );
  const audio = book.kind === "audio";
  if (audio && /^(?:cd|disc|диск)[ _.-]*\d+$/i.test(parts.at(-1))) parts.pop();
  if ((audio ? audioFolder : textFolder).test(parts.at(-1))) parts.pop();
  if (audio && book.files.length > 1) {
    const folder = fold(parts.at(-1));
    if (
      folder &&
      book.files.every(({ path }) => chapter.test(path.split("/").at(-1)))
    )
      return [parts, folder];
    return;
  }
  return [parts, stem];
}

function compatible(a, b) {
  return !["author", "narrator", "series", "seriesIndex"].some(
    (key) => a[key] && b[key] && fold(String(a[key])) !== fold(String(b[key])),
  );
}

// A local ID may be based on a directory with no album tags. For example,
// a folder with one unrelated MP3 and M4A can carry the same generated ID.
// A matching stem (above), album title or explicit format directory is needed.
function albumKey(book) {
  const parts = book.path?.split("/") || [];
  const folder = parts.at(-2);
  if (audioFolder.test(folder)) return ["folder", parts.slice(0, -2)];
  if (book.title) return ["album", fold(book.title)];
}

const linked = (book) =>
  book.bookId && !String(book.bookId).startsWith("local:");
const linkedKey = (book) => JSON.stringify([book.rootId, String(book.bookId)]);

// LitRes can supply an accompanying document under an audiobook's own ID.
// This is not the standalone ebook, even when the two titles are identical.
function attachSupplements(cards) {
  const audio = new Map();
  for (const card of cards)
    if (card.kind === "audio" && linked(card)) audio.set(linkedKey(card), card);
  return cards.filter((card) => {
    if (card.kind !== "text" || !linked(card)) return true;
    const parent = audio.get(linkedKey(card));
    if (!parent) return true;
    parent.supplement = card;
    parent.searchTags = [
      parent.searchTags,
      card.title,
      card.version,
      card.searchTags,
      ...card.paths,
    ]
      .filter(Boolean)
      .join(" ");
    return false;
  });
}

export function groupShelfBooks(books) {
  const groups = [],
    byId = new Map(),
    byPath = new Map();
  for (const book of books) {
    const scope = [book.rootId, book.kind];
    const id = String(book.bookId || "");
    const local = !linked(book);
    // A generic ZIP may hold music or several works. It remains in Files.
    if (book.extension === "zip") continue;
    const standalone = book.manualTitle;
    const album = local && id && albumKey(book);
    const key =
      id &&
      !standalone &&
      (!local || album) &&
      JSON.stringify([...scope, id, album]);
    const path = local && !standalone && localKey(book);
    const pathKey = path && JSON.stringify([...scope, path]);
    const match = (items) =>
      items?.find(
        (group) => !local || group.every((other) => compatible(book, other)),
      );
    let group = match(byId.get(key)) || match(byPath.get(pathKey));
    if (!group) groups.push((group = []));
    group.push(book);
    for (const [index, token] of [
      [byId, key],
      [byPath, pathKey],
    ]) {
      if (!token) continue;
      if (!index.has(token)) index.set(token, []);
      const candidates = index.get(token);
      if (!candidates.includes(group)) candidates.push(group);
    }
  }
  const cards = groups.map((editions) => {
    editions.sort(preferred);
    const card = { ...editions[0], editions };
    if (editions.length > 1) {
      if (card.kind === "text") {
        card.files = editions.flatMap((e) => e.files);
        card.paths = editions.flatMap((e) => e.paths);
        card.localIds = editions.flatMap((e) => e.localIds);
        card.size = editions.reduce((sum, e) => sum + e.size, 0);
        card.version = [...new Set(card.files.map(shelfFormat))].join(" · ");
      }
      for (const key of [
        "author",
        "narrator",
        "series",
        "seriesIndex",
        "customCover",
        "embeddedCover",
        "coverPath",
      ]) {
        if (!card[key])
          card[key] = editions.find((book) => book[key])?.[key] || card[key];
      }
      card.searchTags = editions
        .flatMap((b) => [
          b.title,
          b.author,
          b.narrator,
          b.series,
          b.version,
          b.searchTags,
          ...(b.paths || []),
        ])
        .filter(Boolean)
        .join(" ");
    }
    return card;
  });
  return attachSupplements(cards);
}
