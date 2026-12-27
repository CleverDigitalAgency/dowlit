import test from "node:test";
import assert from "node:assert/strict";
import { memoryDatabase } from "../src/db.js";
import { resolveFile, scanDirectory } from "../src/local-files.js";
import {
  reviewBook,
  actionsFor,
  defaults,
  safeForBatch,
  groupLibrary,
  openGroup,
} from "../src/optimizer.js";
import {
  applyOptimization,
  undoOptimization,
  lastBatch,
} from "../src/optimizer-write.js";
import { inspectMp3 } from "../src/mp3-health.js";
import { asciiBytes, uint32 } from "../src/metadata-common.js";
import { mp4Box } from "../src/metadata-mp4.js";
import { readMetadata } from "../src/metadata.js";
import { zipSync } from "../src/vendor/fflate.js";
import { MemoryDirectoryHandle, seed, paths } from "./helpers/memory-fs.mjs";

const title = "На берегу";
const side = title + "/book.json";
const archive = title + "/mp3-zip/На берегу.mp3.zip";
const zipOnly = { zip: true, permanent: true, compact: true, relink: true };
const track = (n, rate = 128) => title + "/mp3-" + rate + "/00" + n + ".mp3";
function mp3(fill = 8, rate = 128, n = 30) {
  const data = new Uint8Array(rate * 3 * n).fill(fill);
  for (let i = 0; i < n; i++)
    data.set([255, 251, rate === 128 ? 148 : 84, 0], i * rate * 3);
  return data;
}
async function fixture(direct, packed, rate = 128, containers = []) {
  const root = new MemoryDirectoryHandle(),
    store = memoryDatabase();
  store.prefix = async (name, prefix) =>
    (await store.all(name)).filter((r) => r.key.startsWith(prefix));
  const files = [];
  const file = async (path) => (await resolveFile(root, path)).getFile();
  const json = async () => JSON.parse(await (await file(side)).text());
  const contents = new Map();
  async function put(key, path, data, format) {
    await seed(root, path, data);
    contents.set(path, data);
    const filename = path.split("/").at(-1);
    files.push({
      key,
      path,
      filename,
      format,
      size: data.length,
      kind: "audio",
      fragment: false,
    });
    await store.put("files", {
      key: "db:" + key,
      fileKey: key,
      accountId: "one",
      bookId: "3",
      format,
      path,
      localPath: path,
      state: "completed",
      localRootId: "root",
      presence: "present",
    });
  }
  for (const [i, bytes] of direct.entries())
    await put("t" + i, track(i + 1, rate), bytes, "mp3-" + rate);
  if (packed) await put("zip", archive, zipSync(packed), "mp3-zip");
  for (const [format, seconds] of containers) {
    const container = new Uint8Array(
      await new Blob([
        mp4Box("ftyp", asciiBytes("M4A ")),
        mp4Box(
          "moov",
          mp4Box(
            "mvhd",
            new Uint8Array(12),
            uint32(1000),
            uint32(seconds * 1000),
          ),
          mp4Box("udta", mp4Box("meta", uint32(0), mp4Box("ilst"))),
        ),
        mp4Box("mdat", new Uint8Array(1600)),
      ]).arrayBuffer(),
    );
    await put(
      format,
      title + "/" + format + "/" + title + "." + format,
      container,
      format,
    );
  }
  const card = new TextEncoder().encode(
    JSON.stringify({
      schemaVersion: 1,
      id: "3",
      title,
      authors: ["Автор"],
      files,
    }),
  );
  await seed(root, side, card);
  contents.set(side, card);
  async function review() {
    const groups = groupLibrary(await scanDirectory(root));
    assert.equal(groups.length, 1);
    return reviewBook(groups[0], await openGroup(root, groups[0]), {
      links: await store.all("files"),
    });
  }
  const report = await review(),
    refresh = async () => {};
  const apply = async (options, opts = {}) =>
    applyOptimization(
      root,
      "root",
      [report],
      groupLibrary(await scanDirectory(root)),
      options,
      { store, refresh, ...opts },
    );
  async function undo({ permanentZip = false } = {}) {
    const journal = await lastBatch("root", store);
    const result = await undoOptimization(root, "root", journal.batch, {
      store,
      refresh,
    });
    assert.deepEqual(result.errors, []);
    const visible = (await paths(root))
      .filter((p) => !p.startsWith("."))
      .sort();
    const expected = new Map(contents);
    if (permanentZip) expected.delete(archive);
    assert.deepEqual(visible, [...expected.keys()].sort());
    for (const [path, source] of expected)
      assert.deepEqual(
        new Uint8Array(await (await file(path)).arrayBuffer()),
        source,
      );
  }
  return { root, file, store, report, apply, review, json, undo };
}

test("ZIP only becomes ordered, tagged, verified MP3 files with restorable archive and catalogue", async () => {
  const f = await fixture([], { "002.mp3": mp3(2), "001.mp3": mp3(1) });
  assert.equal(f.report.delivery.entries.length, 2);
  const plan = actionsFor(f.report, { ...defaults, permanent: true });
  assert.equal(plan.remove[0].permanent, false);
  const result = await f.apply(defaults);
  assert.deepEqual(result.errors, []);
  assert.equal(
    (await f.json()).files.filter((f) => f.archiveKey === "zip").length,
    2,
  );
  assert.ok(!(await paths(f.root)).includes(archive));
  const parent = await f.store.get("files", "db:zip");
  assert.deepEqual(parent.optimizedTo, ["zip:extracted:1", "zip:extracted:2"]);
  for (const i of [1, 2]) {
    const file = await f.file(track(i));
    assert.equal((await readMetadata(file)).fields.track, "00" + i + "/2");
    assert.equal(
      (await inspectMp3(file)).audio,
      (await inspectMp3(new Blob([mp3(i)]))).audio,
    );
  }
  assert.equal((await f.review()).blocked, false);
  await f.undo();
  assert.equal((await f.store.all("files")).length, 1);
});

test("upgrade a complete lower tier while preserving the old MP3 and the ZIP for undo", async () => {
  const f = await fixture(
    [mp3(1, 64), mp3(2, 64)],
    { "001.mp3": mp3(1), "002.mp3": mp3(2) },
    64,
  );
  assert.ok(f.report.delivery);
  assert.ok(f.report.warnings.length);
  const result = await f.apply(defaults);
  assert.deepEqual(result.errors, []);
  const all = await paths(f.root);
  assert.ok(
    !all.includes(archive) &&
      all.includes(track(2)) &&
      !all.includes(track(1, 64)),
  );
  assert.equal((await inspectMp3(await f.file(track(2)))).bitrate, 128);
  assert.equal((await f.json()).files[1].outputFormat, "mp3-128");
  await f.undo();
});

test("an incomplete or mixed ZIP without a local counterpart is retained", async () => {
  for (const packed of [
    { "001.mp3": mp3(3), "note.txt": Uint8Array.of(1) },
    { "001.mp3": mp3(1), "003.mp3": mp3(2) },
    { "001.mp3": mp3().slice(0, -6) },
  ]) {
    const f = await fixture([], packed);
    assert.ok(!f.report.delivery);
    assert.ok(f.report.warnings.length);
    assert.equal(safeForBatch(f.report), false);
    assert.deepEqual(actionsFor(f.report, defaults).remove, []);
  }
});

test("the main plan drops a verified ZIP of exact copies and short prefixes without trimming the loose tracks", async () => {
  const f = await fixture([mp3(1), mp3(2), mp3(3)], {
    "03.mp3": mp3(3).slice(0, 384 * 11),
    "01.mp3": mp3(1).slice(0, 384 * 19),
    "02.mp3": mp3(2),
  });
  assert.equal(f.report.archives[0].subsetOnly, true);
  assert.equal(safeForBatch(f.report), true);
  assert.deepEqual(
    (await f.apply(defaults, { confirmPermanent: true })).errors,
    [],
  );
  assert.equal(
    (await paths(f.root)).some((p) => p.endsWith(".zip")),
    false,
  );
  for (const i of [1, 2, 3]) {
    const file = await f.file(track(i));
    assert.equal((await readMetadata(file)).fields.track, `00${i}/3`);
    assert.deepEqual(
      new Uint8Array(
        await file.slice((await inspectMp3(file)).offset).arrayBuffer(),
      ),
      mp3(i),
    );
  }
  assert.deepEqual((await f.store.get("files", "db:zip")).optimizedTo.sort(), [
    "t0",
    "t1",
    "t2",
  ]);
  await f.undo({ permanentZip: true });
  assert.equal((await f.store.get("files", "db:zip")).presence, "missing");
});

test("moving a truncated ZIP to backup remains an explicit, reversible action", async () => {
  const f = await fixture([mp3()], { "001.mp3": mp3().slice(0, 384 * 19) });
  assert.equal(
    actionsFor(f.report, { subset: true, permanent: true }).remove[0].permanent,
    false,
  );
  assert.deepEqual((await f.apply({ subset: true })).errors, []);
  await f.undo();
});

test("a same-size replacement ZIP with different prefix pairings invalidates confirmation", async () => {
  const a = mp3(1),
    b = mp3(2);
  const prefix = a.slice(0, 384 * 18);
  const f = await fixture([a, b], { "001.mp3": prefix, "002.mp3": b });
  assert.equal(f.report.archives[0].subsetOnly, true);
  const handle = await resolveFile(f.root, archive);
  const swapped = zipSync({ "001.mp3": b, "002.mp3": prefix });
  assert.equal(swapped.length, handle.data.size);
  handle.data = new Blob([swapped]);
  assert.equal((await f.review()).archives[0].subsetOnly, true);
  const result = await f.apply(defaults, { confirmPermanent: true });
  assert.ok(result.errors.length);
  assert.equal(result.completed, 0);
  assert.deepEqual(
    new Uint8Array(await (await f.file(archive)).arrayBuffer()),
    swapped,
  );
  assert.equal(await lastBatch("root", f.store), undefined);
});

for (const type of ["prefix", "damaged", "header"]) {
  const loose = type === "header" ? lostHeader().broken : mp3(6);
  if (type === "damaged") loose.fill(0, 384 * 14, 384 * 16);
  const packed = type === "prefix" ? loose.slice(0, 384 * 17) : loose;
  const make = () => fixture([loose], { "001.mp3": packed });

  test(`${type} ZIP cleanup requires confirmation, then leaves MP3 and book.json untouched in ZIP-only mode`, async () => {
    const f = await make();
    const before = await paths(f.root);
    const manifest = await (await f.file(side)).text();
    for (const options of [defaults, zipOnly]) {
      await assert.rejects(f.apply(options), /Подтвердите/);
      assert.deepEqual(await paths(f.root), before);
      assert.equal(await lastBatch("root", f.store), undefined);
    }
    const result = await f.apply(zipOnly, { confirmPermanent: true });
    assert.deepEqual(result.errors, []);
    assert.equal(result.completed, 1);
    assert.deepEqual(
      await paths(f.root),
      before.filter((p) => p !== archive),
    );
    assert.deepEqual(
      new Uint8Array(await (await f.file(track(1))).arrayBuffer()),
      loose,
    );
    assert.equal(await (await f.file(side)).text(), manifest);
    const journal = await lastBatch("root", f.store);
    assert.equal(journal.restorable, 0);
    assert.equal(journal.permanent, 1);
    const record = await f.store.get("files", "db:zip");
    assert.deepEqual(record.optimizedTo, ["t0"]);
    assert.equal(record.presence, "missing");
    assert.deepEqual(actionsFor(await f.review(), zipOnly).remove, []);
  });

  test(`${type} ZIP can stay in place or be fully restored along with the track`, async () => {
    for (const zip of [false, true]) {
      const f = await make();
      const source = await (await f.file(archive)).arrayBuffer();
      const result = await f.apply({ ...defaults, zip, permanent: !zip });
      assert.deepEqual(result.errors, []);
      assert.equal(result.completed, 1);
      const matches = (await paths(f.root)).filter((path) =>
        path.endsWith(".zip"),
      );
      assert.equal(matches.length, 1);
      assert.equal(matches[0] === archive, !zip);
      const journal = await lastBatch("root", f.store);
      assert.equal(journal.permanent, 0);
      let base = f.root;
      if (zip) {
        const backups = await f.root.getDirectoryHandle(".dowlit-backups");
        const operation = await backups.getDirectoryHandle(
          journal.books[0].operation,
        );
        base = await operation.getDirectoryHandle("originals");
      }
      const saved = await (await resolveFile(base, archive)).getFile();
      assert.deepEqual(await saved.arrayBuffer(), source);
      await f.undo();
      const record = await f.store.get("files", "db:zip");
      assert.equal(record.presence, "present");
      assert.equal(record.optimizedTo, undefined);
    }
  });

  test(`${type} ZIP is rechecked before any edits, even with the original size and timestamp`, async () => {
    const f = await make();
    const before = await paths(f.root);
    const handle = await resolveFile(f.root, archive);
    const altered = new Uint8Array(await handle.data.arrayBuffer());
    // Change compressed payload without changing the file length or mtime.
    altered[30 + "001.mp3".length] ^= 8;
    handle.data = new Blob([altered]);
    const result = await f.apply(defaults, { confirmPermanent: true });
    assert.ok(result.errors.length);
    assert.equal(result.completed, 0);
    assert.deepEqual(await paths(f.root), before);
    assert.deepEqual(
      new Uint8Array(await (await f.file(track(1))).arrayBuffer()),
      loose,
    );
    assert.deepEqual(
      new Uint8Array(await (await f.file(archive)).arrayBuffer()),
      altered,
    );
    assert.equal((await f.store.get("files", "db:zip")).presence, "present");
    assert.equal(await lastBatch("root", f.store), undefined);
  });
}

test("normalization preserves MPEG bytes, M4A and M4B when removing the identical ZIP of damaged tracks", async () => {
  const broken = mp3();
  broken.fill(0, 384 * 15, 384 * 17);
  const healthy = mp3(2);
  const { broken: header, audio } = lostHeader();
  const f = await fixture(
    [broken, healthy, header],
    { "001.mp3": broken, "002.mp3": healthy, "003.mp3": header },
    128,
    [
      ["m4b", 300],
      ["m4a", 200],
    ],
  );
  assert.equal(f.report.health, "damaged");
  assert.equal(f.report.archives[0].unsafe, true);
  assert.equal(safeForBatch(f.report), true);
  const planned = actionsFor(f.report, defaults);
  assert.deepEqual(
    planned.remove.map((i) => i.from),
    [archive],
  );
  assert.equal(planned.remove[0].permanent, true);
  assert.equal(planned.edits.find((e) => e.from === track(1)).compact, true);
  assert.deepEqual(
    (await f.apply(defaults, { confirmPermanent: true })).errors,
    [],
  );
  const journal = await lastBatch("root", f.store);
  assert.equal(journal.permanent, 1);
  assert.equal(journal.books[0].steps.at(-1).from, archive);
  assert.ok(
    journal.books[0].steps.find((s) => s.from === track(1)).snapshotPath,
  );
  for (const [index, original] of [broken, healthy, audio].entries()) {
    const file = await f.file(track(index + 1));
    const info = await inspectMp3(file);
    assert.equal(info.status, index ? "ok" : "damaged");
    assert.equal((await readMetadata(file)).fields.track, `00${index + 1}/3`);
    assert.deepEqual(
      new Uint8Array(await file.slice(info.offset).arrayBuffer()),
      original,
    );
  }
  for (const ext of ["m4b", "m4a"]) {
    const file = await f.file(`${title}/${ext}/${title}.${ext}`);
    assert.equal((await readMetadata(file)).fields.album, title);
  }
  assert.equal(
    (await paths(f.root)).some((p) => p.endsWith(".zip")),
    false,
  );
  await f.undo({ permanentZip: true });
});

test("an unrecognized MP3 prevents automatic processing of the book even with byte-identical copies", async () => {
  const unknown = new Uint8Array(2000);
  const f = await fixture([unknown, mp3()], {
    "001.mp3": unknown,
    "002.mp3": mp3(),
  });
  assert.equal(f.report.archives[0].exact, true);
  assert.equal(f.report.tracks[0].status, "unknown");
  assert.equal(safeForBatch(f.report), false);
  assert.deepEqual(actionsFor(f.report, defaults).edits, []);
  assert.deepEqual(actionsFor(f.report, defaults).remove, []);
  assert.deepEqual(actionsFor(f.report, zipOnly).remove, []);
});

test("ZIP survives a failed retag of a damaged track, and undo recovers the earlier track", async () => {
  const broken = mp3(2);
  broken.fill(0, 384 * 18);
  const f = await fixture([mp3(1), broken], {
    "001.mp3": mp3(1),
    "002.mp3": broken,
  });
  const original = await (await f.file(archive)).arrayBuffer();
  const failing = await resolveFile(f.root, track(2));
  failing.failWrite = true;
  const result = await f.apply(defaults, { confirmPermanent: true });
  assert.ok(result.errors.length);
  assert.equal(result.completed, 0);
  assert.deepEqual(await (await f.file(archive)).arrayBuffer(), original);
  assert.equal((await f.store.get("files", "db:zip")).presence, "present");
  assert.equal((await lastBatch("root", f.store)).permanent, 0);
  failing.failWrite = false;
  await f.undo();
});

test("a damaged tail gets byte verification even with a full backup", async () => {
  const broken = mp3();
  broken.fill(0, 384 * 28);
  const f = await fixture([broken]);
  const options = { ...defaults, compact: false };
  const edit = actionsFor(f.report, options).edits.find(
    (i) => i.from === track(1),
  );
  assert.equal(edit.verifyAudio, true);
  assert.ok(!edit.compact);
  assert.deepEqual((await f.apply(options)).errors, []);
  const file = await f.file(track(1));
  const info = await inspectMp3(file);
  assert.equal(info.status, "damaged");
  assert.equal((await readMetadata(file)).fields.track, "001/1");
  assert.deepEqual(
    new Uint8Array(await file.slice(info.offset).arrayBuffer()),
    broken,
  );
  await f.undo();
});

test("a track defect cannot override an unrelated ZIP warning", async () => {
  const broken = mp3();
  broken.fill(0, 384 * 28);
  const f = await fixture([broken], {
    "001.mp3": broken,
    "notes.txt": Uint8Array.of(1),
  });
  assert.equal(f.report.tracks[0].status, "damaged");
  assert.equal(safeForBatch(f.report), false);
  assert.deepEqual(actionsFor(f.report, defaults).remove, []);
});

test("a single different byte beyond a shared damaged gap protects the entire ZIP", async () => {
  const loose = mp3(3);
  loose.fill(0, 384 * 14, 384 * 16);
  const packed = loose.slice();
  packed[384 * 27 + 100] ^= 1;
  const f = await fixture([mp3(1), loose], {
    "001.mp3": mp3(1),
    "002.mp3": packed,
  });
  assert.equal(f.report.tracks[1].status, "damaged");
  assert.equal(f.report.archives[0].matched, 1);
  assert.equal(f.report.archives[0].exact, false);
  assert.deepEqual(actionsFor(f.report, defaults).remove, []);
  assert.deepEqual(actionsFor(f.report, zipOnly).remove, []);
});

test("explicit replacement of a damaged MP3 can be undone", async () => {
  const broken = mp3();
  broken.fill(0, 384 * 15);
  const f = await fixture([broken], { "001.mp3": broken });
  assert.equal(safeForBatch(f.report), true);
  assert.deepEqual(actionsFor(f.report, { replace: true }).remove, []);
  const file = new File([mp3()], "001.mp3");
  f.report.replacement = {
    path: track(1),
    hash: (await inspectMp3(file)).hash,
    original: f.report.tracks[0].hash,
  };
  assert.deepEqual(
    (await f.apply({ replace: true }, { copySource: file })).errors,
    [],
  );
  assert.equal((await inspectMp3(await f.file(track(1)))).status, "ok");
  assert.ok((await paths(f.root)).includes(archive));
  await f.undo();
});

function lostHeader() {
  const audio = mp3(),
    view = new DataView(audio.buffer);
  view.setUint32(36, 0x496e666f);
  view.setUint32(40, 3);
  view.setUint32(44, 29);
  view.setUint32(48, audio.length);
  const broken = new Uint8Array(90 + audio.length);
  broken.set(audio, 90);
  return { broken, audio };
}

test("the default batch rebuilds a confirmed lost ID3 header, ZIP-only never does", async () => {
  const { broken, audio } = lostHeader();
  const f = await fixture([broken], { "001.mp3": broken });
  assert.equal(f.report.tracks[0].status, "header");
  assert.equal(safeForBatch(f.report), true);
  assert.deepEqual(actionsFor(f.report, zipOnly).edits, []);
  assert.deepEqual(
    actionsFor(f.report, zipOnly).remove.map((i) => i.from),
    [archive],
  );
  const plan = actionsFor(f.report, defaults);
  assert.ok(plan.edits.find((i) => i.from === track(1)).repair);
  assert.equal(plan.remove[0].permanent, true);
  assert.deepEqual(
    (await f.apply(defaults, { confirmPermanent: true })).errors,
    [],
  );
  const fixed = await f.file(track(1));
  assert.equal((await readMetadata(fixed)).fields.track, "001/1");
  assert.equal(
    (await inspectMp3(fixed)).audio,
    (await inspectMp3(new Blob([audio]))).audio,
  );
  assert.equal(
    (await paths(f.root)).some((p) => p.endsWith(".zip")),
    false,
  );
  await f.undo({ permanentZip: true });
});

test("repairing ID3 preserves audio and does not change a second damaged track", async () => {
  const { broken, audio } = lostHeader();
  const other = mp3(2);
  other.fill(0, 384 * 12);
  const f = await fixture([broken, other]);
  assert.equal(f.report.health, "damaged");
  assert.equal(actionsFor(f.report, { repair: true }).edits.length, 1);
  assert.deepEqual((await f.apply({ repair: true })).errors, []);
  assert.equal(
    (await inspectMp3(await f.file(track(1)))).audio,
    (await inspectMp3(new Blob([audio]))).audio,
  );
  assert.deepEqual(
    new Uint8Array(await (await f.file(track(2))).arrayBuffer()),
    other,
  );
  await f.undo();
});

test("cancellation after committing a new track retains a reversible checkpoint", async () => {
  const f = await fixture([], { "001.mp3": mp3() });
  const ctrl = new AbortController(),
    put = f.store.put.bind(f.store);
  f.store.put = async (k, v) => {
    await put(k, v);
    if (k === "meta" && v.steps?.some((s) => s.created && s.committed))
      ctrl.abort();
  };
  const result = await f.apply(defaults, { signal: ctrl.signal });
  assert.ok(result.errors.length);
  assert.ok((await paths(f.root)).includes(archive));
  await f.undo();
});

test("M4A and M4B of different lengths coexist with MP3 and never block a verified ZIP cleanup", async () => {
  const f = await fixture([mp3()], { "001.mp3": mp3() }, 128, [
    ["m4b", 500],
    ["m4a", 300],
  ]);
  assert.equal(f.report.infoNotes.length, 2);
  assert.deepEqual(f.report.warnings, []);
  assert.equal(f.report.health, "optimize");
  assert.deepEqual(
    actionsFor(f.report, defaults).remove.map((e) => e.from),
    [archive],
  );
  assert.deepEqual(
    (await f.apply({ ...defaults, permanent: false })).errors,
    [],
  );
  const active = (await paths(f.root)).filter((p) => !p.startsWith("."));
  assert.deepEqual(
    active
      .filter((p) => /\.(mp3|m4a|m4b|zip)$/.test(p))
      .map((p) => p.split(".").pop())
      .sort(),
    ["m4a", "m4b", "mp3"],
  );
  await f.undo();
});
test("MP3 ZIP with lower bitrate or different tags needs a separate reversible decision", async () => {
  const tagged = new Uint8Array(10 + mp3().length);
  tagged.set([73, 68, 51, 3, 0, 0, 0, 0, 0, 0]);
  tagged.set(mp3(), 10);
  for (const [packed, reason] of [
    [tagged, "tags"],
    [mp3(4, 64), "lower"],
  ]) {
    const f = await fixture([mp3()], { "001.mp3": packed });
    assert.equal(f.report.archives[0].reserve, reason);
    assert.equal(
      actionsFor(f.report, { ...defaults, permanent: true }).remove.length,
      0,
    );
    assert.equal(
      actionsFor(f.report, { subset: true, permanent: true }).remove[0]
        .permanent,
      false,
    );
    assert.deepEqual((await f.apply({ subset: true })).errors, []);
    await f.undo();
  }
});
test("extraction respects tag settings and preserves the MPEG data with its original tags when disabled", async () => {
  const f = await fixture([], { "001 — Глава на рассвете.mp3": mp3() });
  const result = await f.apply({ extract: true, names: true });
  assert.deepEqual(result.errors, []);
  const created = (await paths(f.root)).find(
    (p) => !p.startsWith(".") && p.endsWith(".mp3"),
  );
  assert.match(created, /рассвете/);
  assert.deepEqual(
    new Uint8Array(await (await f.file(created)).arrayBuffer()),
    mp3(),
  );
  await f.undo();
});
test("upgraded MP3s resume with the same source and format, and undo restores the download warnings", async () => {
  const f = await fixture([mp3(4, 64)], { "001.mp3": mp3() }, 64);
  const prior = await f.store.get("files", "db:t0");
  await f.store.put("files", { ...prior, healthWarning: "Требуется проверка" });
  await f.store.put("jobs", {
    ...prior,
    id: prior.key,
    status: "completed",
    folderRootId: "root",
    healthWarning: "Требуется проверка",
  });
  assert.deepEqual((await f.apply(defaults)).errors, []);
  for (const t of ["files", "jobs"]) {
    const r = await f.store.get(t, prior.key);
    assert.equal(r.outputFormat, "mp3-128");
    assert.equal(r.audioSource, "zip");
    assert.equal(r.healthWarning, "");
  }
  await f.undo();
  for (const t of ["files", "jobs"]) {
    const r = await f.store.get(t, prior.key);
    assert.equal(r.outputFormat, undefined);
    assert.equal(r.healthWarning, "Требуется проверка");
  }
});
