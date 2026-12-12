import test from "node:test";
import assert from "node:assert/strict";
import { indexBooks } from "../src/hall/search.js";
import { arrange } from "../src/hall/arrange.js";
import { shelves } from "../src/hall/layout.js";

test("query ranks exact names and keeps the matching media variant", () => {
  const items = [
    { title: "Зима в лесу", author: "Вера Петрова", kind: "text" },
    { title: "Лес", author: "Николай", kind: "text" },
    { title: "Лесной дозор", kind: "text" },
    {
      title: "Лес",
      author: "Николай",
      kind: "audio",
      reader: "Пётр Соснов",
      series: "Озёра",
      formats: ["MP3"],
      variants: [{ format: "M4B" }],
      tracks: [{ title: "Глава 16" }],
    },
  ];
  const find = indexBooks(
    items,
    new Map([[items[3], { name: "Приключения" }]]),
  );
  assert.deepEqual(
    find("лес").map((r) => r.i),
    [1, 3, 2, 0],
  );
  assert.equal(find("лес", "audio")[0].b, items[3]);
  assert.equal(find("лесной\u00a0дозор")[0].b, items[2]);
  assert.equal(find(" озера ПеТР  глав 16 прикл MP3 M4B ")[0].b, items[3]);
  assert.deepEqual(find("ничего"), []);
});

test("small author groups share a cabinet with separate rows and keep the turntable visible", () => {
  const audio = Array.from({ length: 37 }, (_, i) => ({
    id: i,
    kind: "audio",
    title: "Том " + i,
    author: i < 24 ? "Основной" : i < 29 ? "Анна" : i < 33 ? "Виктор" : "Елена",
  }));
  const { units, placements } = arrange(
    { audio },
    { preferredAudio: "Основной" },
  );
  assert.deepEqual(
    units.map((u) => u.items.length),
    [12, 12, 13],
  );
  const shared = units[2];
  assert.deepEqual(shared.rowSizes, [3, 2, 4, 4]);
  assert.deepEqual(
    shared.labels.map((l) => l.name),
    ["Анна", "Виктор", "Елена"],
  );
  const rowItems = shelves(shared.items, shared.kind, 3, 4, shared.rowSizes);
  assert.equal(rowItems.length, 13);
  for (const { b, shelf } of rowItems) {
    const label = shared.labels.find((l) => l.shelf >= shelf);
    assert.equal(label.name, b.author);
    assert.equal(placements.get(b).index, 2);
    assert.equal(placements.get(b).name, b.author);
  }
});

test("mixed shelf counts keep every edition in the correct slot and inside the texture", () => {
  for (let n = 1; n <= 65; n++) {
    const library = { audio: [], text: [] };
    for (const kind of Object.keys(library)) {
      for (let j = 0; j < n * 2; j++)
        library[kind].push({
          kind,
          title: "Издание " + j,
          id: kind + j,
          author: "Автор " + Math.floor(j / (4 + (n % 12))),
        });
    }
    const { units, placements } = arrange(library);
    const seen = new Set();
    const audioStart = units.findIndex((u) => u.kind === "audio");
    for (const [i, u] of units.entries()) {
      const rows = u.kind === "audio" && i - audioStart < 2 ? 3 : 4;
      for (const { b, rect, shelf } of shelves(
        u.items,
        u.kind,
        i + 1,
        rows,
        u.rowSizes,
      )) {
        assert.equal(placements.get(b).index, i);
        assert.equal(b.kind, u.kind);
        assert(shelf < rows);
        assert(rect[0] + rect[2] <= 2048 && rect[1] + rect[3] <= 2048);
        assert(!seen.has(b));
        seen.add(b);
      }
    }
    assert.equal(seen.size, 4 * n);
  }
});
