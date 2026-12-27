import { cabinetSizes, packCabinets, shelfPlan, shelfRows } from "./layout.js";

// Only the shelf assignment changes. The original book objects are also the
// keys used by the player, search and selection in the 3D room.
const clean = (s) =>
  typeof s === "string" ? s.normalize("NFC").replace(/\s+/gu, " ").trim() : "";

export function key(name) {
  return clean(name).toLowerCase().replace(/ё/g, "е");
}

function unique(values) {
  const labels = new Map();
  for (const value of values) {
    const name = clean(value);
    const id = key(name);
    if (id && !labels.has(id)) labels.set(id, name);
  }
  return [...labels.values()];
}

export function authorsOf(book) {
  if (Array.isArray(book.authors)) {
    const names = unique(book.authors);
    if (names.length) return names;
  }
  // A comma can also mean "surname, name". Split only unambiguous lists.
  const parts = clean(book.author).split(/;|\s+[&/]\s+/u);
  return unique(
    parts.flatMap((part) => {
      const names = part.split(/,\s*/u);
      return names.every((n) => n.trim().includes(" ")) ? names : [part];
    }),
  );
}

export function seriesOf(book) {
  return unique([
    book.series,
    ...(Array.isArray(book.seriesNames) ? book.seriesNames : []),
  ]);
}

// Earlier halls let each recording have its own shelf. Fold those rules
// into the card so resetting it won't resurrect a hidden variant's shelf.
export function bookShelves(books, saved) {
  if (!saved) return {};
  const result = { ...saved };
  for (const book of books) {
    for (const { id } of book.variants || []) {
      if (id === book.id || !Object.hasOwn(result, id)) continue;
      if (!Object.hasOwn(result, book.id) && clean(result[id]))
        result[book.id] = result[id];
      delete result[id];
    }
  }
  return result;
}

const order = new Intl.Collator("ru", { numeric: true, sensitivity: "base" });
const anonymous = new Set([
  "неизвестный автор",
  "автор неизвестен",
  "без автора",
  "разные авторы",
  "unknown",
  "unknown artist",
]);

// A caption describes a row that already exists. It never moves a book,
// changes the grouping threshold or overrides a named collection.
function labelSharedRows(wall, placements, authors) {
  const deck = wall.findIndex((u) => u.kind === "audio");
  for (const [index, unit] of wall.entries()) {
    if (unit.name) continue;
    const rows = shelfRows(unit.kind, index - deck);
    for (const { start, size, shelf } of shelfPlan(
      unit.items.length,
      rows,
      unit.rowSizes,
    )) {
      const books = unit.items.slice(start, start + size);
      for (const book of books) placements.get(book).shelf = shelf;
      if (size < 2) continue;
      if (!books.every((b) => placements.get(b).via === "common")) continue;
      const bylines = books.map(authorsOf);
      const author = key(bylines[0][0]);
      if (
        !author ||
        anonymous.has(author) ||
        !bylines.every(
          (names) => names.length === 1 && key(names[0]) === author,
        )
      )
        continue;
      if (new Set(books.map((b) => key(b.title)).filter(Boolean)).size < 2)
        continue;
      const label = { name: authors.get(author).name, shelf };
      (unit.labels ??= []).push(label);
      for (const book of books) placements.get(book).rowLabel = label;
    }
  }
}

export function arrange(library, prefs = {}) {
  prefs ??= {};
  const threshold =
    Number.isInteger(prefs.threshold) && prefs.threshold > 0
      ? prefs.threshold
      : 4;
  const rules = new Map();
  for (const [series, target] of Object.entries(prefs.series || {})) {
    if (key(series) && clean(target)) rules.set(key(series), clean(target));
  }

  // Count distinct works across formats. Work out active destinations first,
  // so that a cycle pinned to an author also joins their earlier books.
  const authors = new Map(),
    forced = new Map(),
    records = [];
  for (const kind of ["text", "audio"]) {
    for (const book of library[kind] || []) {
      const title = key(book.title);
      const ids = authorsOf(book).map((name) => {
        const id = key(name);
        if (!authors.has(id)) authors.set(id, { name, titles: new Set() });
        if (title) authors.get(id).titles.add(title);
        return id;
      });
      const override =
        book.id != null && Object.hasOwn(prefs.books || {}, book.id)
          ? clean(prefs.books[book.id])
          : "";
      const series = seriesOf(book)
        .map((name) => rules.get(key(name)))
        .find(Boolean);
      const target = key(override || series);
      if (target && !forced.has(target)) forced.set(target, override || series);
      records.push({
        book,
        kind,
        ids,
        target,
        via: override ? "book" : "series",
      });
    }
  }

  function authorShelf(ids) {
    // A pinned author takes priority. Otherwise prefer the largest body of
    // work, using the byline order as a deterministic tie-breaker.
    let best = "",
      count = threshold - 1;
    for (const id of ids) {
      if (forced.has(id)) return id;
      const n = authors.get(id).titles.size;
      if (n > count && !anonymous.has(id)) {
        best = id;
        count = n;
      }
    }
    return best;
  }

  const groups = { text: new Map(), audio: new Map() };
  const placements = new Map(),
    units = [];
  const textCounts = new Map();
  for (const entry of records) {
    entry.shelf = entry.target || authorShelf(entry.ids);
    if (entry.kind === "text")
      textCounts.set(entry.shelf, (textCounts.get(entry.shelf) || 0) + 1);
  }
  for (const entry of records) {
    const { book, kind, shelf, target } = entry;
    // A large audio collection should not leave a whole cabinet for a
    // single printed volume. Keep manually targeted shelves of any size.
    const id =
      kind === "text" &&
      !forced.has(shelf) &&
      textCounts.get(shelf) < Math.min(3, threshold)
        ? ""
        : shelf;
    const name = forced.get(id) || authors.get(id)?.name || "";
    const via = target ? entry.via : id ? "author" : "common";
    const group = groups[kind];
    if (!group.has(name)) group.set(name, []);
    group.get(name).push(book);
    placements.set(book, { name, via, index: -1 });
  }
  for (const kind of ["text", "audio"]) {
    const group = groups[kind];
    const names = [...group.keys()].filter(Boolean).sort(order.compare);
    // Keep both general collections together in the middle of the wall.
    if (group.has("")) {
      if (kind === "text") names.push("");
      else names.unshift("");
    }
    // Order before packing so only the first two audio cabinets reserve
    // the display row, even after moving a favourite collection to the front.
    if (kind === "audio" && key(prefs.preferredAudio)) {
      const i = names.findIndex((n) => key(n) === key(prefs.preferredAudio));
      if (i > 0) names.unshift(...names.splice(i, 1));
    }
    const first = units.length;
    for (const name of names) {
      const books = group.get(name);
      const sizes = cabinetSizes(kind, units.length - first, books.length);
      let start = 0;
      for (const count of sizes) {
        const items = books.slice(start, start + count);
        units.push({ kind, name, items });
        start += count;
      }
    }
  }
  const wall = packCabinets(units, placements);
  labelSharedRows(wall, placements, authors);
  return { units: wall, placements };
}
