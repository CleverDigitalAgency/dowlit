import assert from "node:assert/strict";
import test from "node:test";
import {
  arrange,
  authorsOf,
  bookShelves,
  key,
  seriesOf,
} from "../src/hall/arrange.js";
import { cabinetSizes, shelfRows, shelves, W } from "../src/hall/layout.js";

const title = (n, author, kind = "text") => ({
  id: kind + n,
  title: "Том " + n,
  kind,
  author,
});

test("metadata uses normalized exact names and preserves original spelling", () => {
  assert.equal(key("  ФЁДОР\tОрлоВ "), key("Федор Орлов"));
  assert.deepEqual(
    authorsOf({
      authors: ["Марк Север", "МАРК  СЕВЕР", null, "Анна Юг"],
      author: "Имя автора",
    }),
    ["Марк Север", "Анна Юг"],
  );
  assert.deepEqual(authorsOf({ author: "Марк Север, Анна Юг" }), [
    "Марк Север",
    "Анна Юг",
  ]);
  assert.deepEqual(authorsOf({ author: "Север, Марк" }), ["Север, Марк"]);
  assert.deepEqual(
    seriesOf({ series: "Путь", seriesNames: ["путь", " Ветер ", "", null] }),
    ["Путь", "Ветер"],
  );
});

test("a grouped card inherits just one shelf and can return to automatic placement", () => {
  const book = {
    ...title(1, "Автор", "audio"),
    id: "m4b",
    variants: [{ id: "m4b" }, { id: "mp3" }, { id: "m4a" }],
  };
  const library = { audio: [book] };
  const saved = Object.freeze({
    mp3: "Старая полка",
    m4a: "Другая полка",
    missing: "Без изменений",
  });
  const books = bookShelves([book], saved);
  assert.deepEqual(books, { m4b: saved.mp3, missing: saved.missing });
  assert.equal(arrange(library, { books }).placements.get(book).name, saved.mp3);
  assert.equal(bookShelves([book], { ...saved, m4b: "Полка" }).m4b, "Полка");
  delete books.m4b;
  assert.deepEqual(bookShelves([book], books), { missing: saved.missing });
  assert.deepEqual(bookShelves([book]), {});
});

test("one work in two formats counts once, co-authors count separately", () => {
  const author = "Марк Север";
  const first = title(1, author);
  const copy = title(1, author, "audio");
  const shared = {
    ...title(2, "Анна Юг, Марк Север"),
    authors: ["Анна Юг", author],
  };
  const library = {
    text: [first, shared],
    audio: [copy, title(3, "МАРК СЕВЕР", "audio")],
  };
  assert.equal(arrange(library).placements.get(first).via, "common");
  assert.equal(
    arrange(library, { threshold: 3 }).placements.get(copy).name,
    author,
  );
  library.text.push(title(4, author));
  const { placements } = arrange(library);
  for (const { name, via } of placements.values()) {
    assert.equal(name, author);
    assert.equal(via, "author");
  }
  assert.equal(placements.size, 5);
  assert.equal(
    arrange(library, { threshold: 5 }).placements.get(first).via,
    "common",
  );
});

test("series and individual rules are reversible and keep bylines and files intact", () => {
  const owner = "Сергей Лукьяненко";
  const original = title(1, owner);
  const other = { ...title(2, "Автор А", "audio"), series: "Дозоры" };
  const branch = {
    ...title(3, "Автор Б", "audio"),
    series: "Сборники",
    seriesNames: ["Другой цикл"],
  };
  const unrelated = { ...title(4, "Автор В"), series: "Дозоры в горах" };
  const exception = { ...title(5, "Автор Г"), series: "Дозоры" };
  const library = {
    text: [original, unrelated, exception],
    audio: [other, branch],
  };
  const before = structuredClone(library);
  const prefs = {
    books: { [exception.id]: "Избранное" },
    series: { [key("Дозоры")]: owner, [key("Другой цикл")]: owner },
  };
  const { placements, units } = arrange(library, prefs);
  assert.equal(placements.get(original).name, owner);
  assert.equal(placements.get(original).via, "author");
  for (const book of [other, branch]) {
    const { name, via, index } = placements.get(book);
    assert.equal(name, owner);
    assert.equal(via, "series");
    assert.ok(units[index].items.includes(book));
  }
  assert.equal(placements.get(unrelated).via, "common");
  assert.equal(placements.get(exception).name, "Избранное");
  assert.equal(placements.get(exception).via, "book");
  assert.deepEqual(library, before);
  assert.equal(
    arrange(library, { series: prefs.series }).placements.get(exception).via,
    "series",
  );
  assert.ok(
    [...arrange(library).placements.values()].every((p) => p.via === "common"),
  );
});

test("no empty or mixed cabinets, duplicates, losses or unbalanced trailing units", () => {
  const text = Array.from({ length: 57 }, (_, i) => title(i, "Ян"));
  const audio = Array.from({ length: 13 }, (_, i) => title(i, "Аня", "audio"));
  text.push(title(70, ""), title(71, "Автор неизвестен"));
  audio.push(title(50, "", "audio"));
  const { units, placements } = arrange({ text, audio });
  assert.deepEqual(
    units.map((u) => u.name),
    ["Ян", "Ян", "Ян", "", "", "Аня", "Аня"],
  );
  assert.deepEqual(
    units.map((u) => u.items.length),
    [19, 19, 19, 2, 1, 7, 6],
  );
  const seen = new Set();
  for (const [i, u] of units.entries()) {
    for (const book of u.items) {
      assert.ok(!seen.has(book));
      seen.add(book);
      assert.equal(book.kind, u.kind);
      assert.equal(placements.get(book).index, i);
      assert.equal(placements.get(book).name, u.name);
    }
  }
  assert.equal(seen.size, text.length + audio.length);
});

test("automatic author shelves avoid isolated printed copies unless explicitly targeted", () => {
  const owner = "Анна Лесная";
  const audio = Array.from({ length: 8 }, (_, i) => title(i, owner, "audio"));
  const text = [title(17, owner), title(18, owner)];
  const regular = arrange({ text, audio });
  assert.equal(regular.units[0].name, "");
  assert.equal(regular.placements.get(text[0]).via, "common");
  assert.equal(regular.placements.get(audio[0]).name, owner);
  const pinned = arrange({ text, audio }, { books: { text17: owner } });
  assert.equal(pinned.units[0].name, owner);
  assert.equal(pinned.placements.get(text[0]).via, "book");
  text.push(title(19, owner));
  assert.equal(arrange({ text, audio }).units[0].name, owner);
});

test("a featured author reserves the display row before partitioning", () => {
  const owner = "Анна Лесная";
  const common = Array.from({ length: 16 }, (_, i) => title(i, "", "audio"));
  const works = Array.from({ length: 25 }, (_, i) =>
    title(i + 16, owner, "audio"),
  );
  const { units, placements } = arrange(
    { text: [title(1, "")], audio: [...common, ...works] },
    { preferredAudio: owner },
  );
  assert.deepEqual(
    units.map((u) => u.items.length),
    [1, 9, 8, 8, 16],
  );
  assert.equal(placements.get(works[0]).index, 1);
  assert.equal(placements.get(common[0]).index, 4);
  assert.deepEqual(cabinetSizes("audio", 0, 40), [12, 12, 16]);
  assert.deepEqual(cabinetSizes("audio", 1, 28), [12, 16]);
  assert.deepEqual(cabinetSizes("text", 0, 56), [28, 28]);
});

test("full and partial rows fit the clear span without overlapping vinyl or pages", () => {
  for (const kind of ["audio", "text"]) {
    for (const index of [0, 1, 2]) {
      const rows = shelfRows(kind, index);
      const max = kind === "audio" ? 4 : 7;
      for (let n = 1; n <= rows * max; n++) {
        const books = Array.from({ length: n }, (_, i) =>
          title(i, "Анна", kind),
        );
        const items = shelves(books, kind, index + 1, rows);
        assert.deepEqual(
          items.map((item) => item.b),
          books,
        );
        const occupancy = Array(rows).fill(0);
        let previous;
        for (const item of items) {
          assert.ok(item.shelf >= 0 && item.shelf < rows);
          assert.ok(++occupancy[item.shelf] <= max);
          const left = item.x - item.w / 2;
          const right = item.x + item.w / 2 + item.overhang;
          assert.ok(left > -W / 2 + 0.11 && right < W / 2 - 0.11);
          if (previous?.shelf === item.shelf)
            assert.ok(left > previous.x + previous.w / 2 + previous.overhang);
          if (kind === "text") assert.ok(item.w < item.h);
          else assert.ok(item.w >= 0.524);
          previous = item;
        }
        assert.ok(Math.max(...occupancy) - Math.min(...occupancy) <= 1);
      }
    }
  }
});

test("empty input and inherited properties do not create shelves", () => {
  assert.deepEqual(arrange({ text: [], audio: [] }), {
    units: [],
    placements: new Map(),
  });
  const book = { ...title(1, "Анна"), id: "constructor", series: "__proto__" };
  const { placements } = arrange(
    { audio: [book] },
    { threshold: 0, books: {}, series: { "другая серия": "Анна" } },
  );
  assert.equal(placements.get(book).via, "common");
});

test("co-author priority favours a pinned shelf, then the most represented author", () => {
  const coauthored = {
    ...title(1, "Анна Юг, Марк Север"),
    authors: ["Анна Юг", "Марк Север"],
  };
  const others = [2, 3, 4, 5].map((n) => title(n, "Марк Север"));
  const cycle = { ...title(6, "Автор В"), series: "Ветер" };
  const library = { text: [coauthored, ...others, cycle] };
  assert.equal(
    arrange(library, null).placements.get(coauthored).name,
    "Марк Север",
  );
  const { placements } = arrange(library, { series: { ветер: "Анна Юг" } });
  assert.equal(placements.get(coauthored).name, "Анна Юг");
  assert.equal(placements.get(cycle).name, "Анна Юг");
  assert.equal(placements.get(others[0]).name, "Марк Север");
});

test("a whole author row gets a caption below threshold without moving or regrouping books", () => {
  const featured = Array.from({ length: 20 }, (_, i) =>
    title(i, "Анна Север", "audio"),
  );
  const mixed = Array.from({ length: 14 }, (_, i) =>
    title(20 + i, i >= 8 && i <= 10 ? "Фёдор Берег" : "Другой " + i, "audio"),
  );
  mixed[9].author = " ФЕДОР   БЕРЕГ ";
  const audio = [...featured, ...mixed],
    text = [title(90, "Другой")];
  for (const threshold of [4, 5, 6]) {
    const { units, placements } = arrange(
      { text, audio },
      { preferredAudio: "Анна Север", threshold },
    );
    assert.equal(units.length, 4);
    assert.deepEqual(units[3].items, mixed);
    assert.deepEqual(units[3].labels, [{ name: "Фёдор Берег", shelf: 2 }]);
    assert.equal(units[1].labels, undefined);
    for (const item of shelves(mixed, "audio", 4, 4)) {
      const pos = placements.get(item.b);
      assert.equal(pos.index, 3);
      assert.equal(pos.via, "common");
      assert.equal(pos.name, "");
      assert.equal(pos.shelf, item.shelf);
      assert.equal(
        pos.rowLabel,
        item.shelf === 2 ? units[3].labels[0] : undefined,
      );
    }
  }
});

test("captions follow display rows and bottom rails for both media kinds", () => {
  for (const kind of ["audio", "text"]) {
    const rows = kind === "audio" ? 3 : 4;
    const items = Array.from({ length: rows * 2 }, (_, i) =>
      title(i, "Автор " + Math.floor(i / 2), kind),
    );
    const { units } = arrange({ [kind]: items });
    assert.deepEqual(
      units[0].labels,
      Array.from({ length: rows }, (_, shelf) => ({
        name: "Автор " + shelf,
        shelf,
      })),
    );
  }
});

test("no automatic row claims anonymous titles, duplicates, joint works or mixed bylines", () => {
  const text = [
    title(1, "Автор неизвестен"),
    title(2, "Автор неизвестен"),
    title(3, "Олег"),
    title(3, "Олег"),
    title(4, "Алексей"),
    title(5, "Алексей; Борис"),
    title(6, "Марк"),
    title(7, "Анна"),
  ];
  assert.equal(arrange({ text }).units[0].labels, undefined);
});
test("manually named rows take priority over automatic captions in a shared cabinet", () => {
  const text = Array.from({ length: 8 }, (_, i) =>
    title(i, i < 4 ? "Анна Север" : i < 6 ? "Марк Юг" : "Том " + i),
  );
  const { units, placements } = arrange(
    { text },
    {
      threshold: 6,
      books: Object.fromEntries(
        text.slice(0, 4).map((b) => [b.id, "Наш цикл"]),
      ),
    },
  );
  assert.equal(units.length, 1);
  assert.deepEqual(units[0].labels, [
    { name: "Наш цикл", shelf: 1 },
    { name: "Марк Юг", shelf: 2 },
  ]);
  assert.equal(placements.get(text[2]).via, "book");
  assert.equal(placements.get(text[2]).rowLabel, undefined);
});
