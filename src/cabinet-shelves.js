// Logical groups are independent of screen size. Each book occupies a single slot.
export function shelvesFor(books, { audio, detailed, ratio, rows }) {
  const order = [...books].sort(
    (a, b) =>
      (b.lastPlayed || 0) - (a.lastPlayed || 0) ||
      (b.addedAt || 0) - (a.addedAt || 0) ||
      (b.updatedAt || 0) - (a.updatedAt || 0) ||
      a.title.localeCompare(b.title, "ru", { numeric: true }),
  );
  const firstUnplayed = order.findIndex((book) => !book.lastPlayed);
  const groups = [];
  let start = 0;
  while (start < order.length) {
    const recent = !!order[start].lastPlayed;
    const includeSpines = !audio && !detailed && ratio > 1.35;
    const fit = audio
      ? Math.max(1, Math.min(8, Math.floor(ratio / 1.18 + 0.33)))
      : Math.max(1, Math.min(10, Math.floor(ratio / 0.8)));
    const faces = includeSpines ? Math.min(2, fit) : fit;
    const spines = includeSpines
      ? Math.min(12, Math.max(0, Math.floor((ratio - 0.78) / 0.185)))
      : 0;
    const count =
      spines > 1
        ? Math.min(1 + spines, Math.max(faces, Math.ceil(order.length / rows)))
        : fit;
    // Reserve a separate shelf for new arrivals when a collection already
    // has reading or playback history. Never show a book twice.
    const end =
      recent && firstUnplayed > start
        ? Math.min(start + count, firstUnplayed)
        : start + count;
    const items = order.slice(start, end);
    const label = !start
      ? recent
        ? audio
          ? "Недавно слушали"
          : "Недавно читали"
        : "Недавно добавлены"
      : recent
        ? "Продолжить"
        : start === firstUnplayed
          ? "Недавно добавлены"
          : "Коллекция";
    groups.push({
      items,
      label,
      spines: spines > 1 && items.length > fit ? items.length - 1 : 0,
      start,
    });
    start += items.length;
  }
  return groups;
}
export function artIndex(name) {
  return (
    Array.from(String(name)).reduce(
      (h, c) => (Math.imul(h, 31) + c.codePointAt(0)) >>> 0,
      7,
    ) % 12
  );
}
const searchable = (value) =>
  String(value ?? "")
    .normalize("NFKC")
    .toLocaleLowerCase("ru")
    .replaceAll("ё", "е");

export function narratorCredit(name) {
  if (!name) return "";
  return (/[,;]/.test(name) ? "Читают " : "Читает ") + name;
}

// Compile once per query. Each literal term can match a different field.
export function searchFilter(query) {
  const words = searchable(query).trim().split(/\s+/);
  if (!words[0]) return () => true;
  return (...fields) => {
    const haystack = searchable(fields.join(" "));
    return words.every((word) => haystack.includes(word));
  };
}

export function matchingBooks(books, query, kind) {
  const matches = searchFilter(query);
  return books.filter(
    (book) =>
      (!kind || book.kind === kind) &&
      matches(
        book.title,
        book.author,
        book.narrator,
        book.version,
        book.series,
        book.genre,
        book.seriesIndex,
        book.searchTags,
        book.paths?.join(" ") || book.path,
      ),
  );
}
