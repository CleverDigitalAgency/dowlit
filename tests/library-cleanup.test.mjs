import test from "node:test";
import assert from "node:assert/strict";
import { memoryDatabase } from "../src/db.js";
import { planCleanup, applyCleanup } from "../src/library-cleanup.js";
import { MemoryDirectoryHandle, seed, read } from "./helpers/memory-fs.mjs";

async function fixture() {
  const root = new MemoryDirectoryHandle();
  const store = memoryDatabase();
  const paths = [
    "Переезд",
    "Личное",
    "Загрузка",
    "Черновик",
    "Другая библиотека",
  ];
  for (const path of paths)
    await root.getDirectoryHandle(path, { create: true });
  const move = (name, done = true) => ({
    done,
    from: name + "/file.mp3",
    to: "Цель/file.mp3",
  });
  await store.putMany("meta", [
    {
      key: "optimizer:r:journal:1",
      complete: true,
      steps: [move(paths[0]), move(paths[2], false)],
    },
    { key: "optimizer:r:journal:2", complete: false, steps: [move(paths[3])] },
    { key: "optimizer:x:journal:1", complete: true, steps: [move(paths[4])] },
  ]);
  return { root, store, preview: () => planCleanup(root, "r", { store }) };
}

test("only completed moves in this library qualify and preview is single use and read only", async () => {
  const { root, preview } = await fixture();
  const plan = await preview();
  assert.deepEqual(plan.folders, [{ path: "Переезд" }]);
  assert.equal(root.children.size, 5);
  plan.folders.push({ path: "Личное" });
  const result = await applyCleanup(root, "r", plan);
  assert.deepEqual(result.folders, { removed: 1, skipped: 0 });
  assert.equal(root.children.size, 4);
  await root.getDirectoryHandle("Личное");
  await assert.rejects(applyCleanup(root, "r", plan), /заново/);
  assert.deepEqual((await preview()).folders, []);
});
test("another library, a changed plan and an interrupted optimization cannot authorize deletion", async () => {
  const { root, store, preview } = await fixture();
  await assert.rejects(
    applyCleanup(new MemoryDirectoryHandle(), "r", await preview()),
    /заново/,
  );
  await assert.rejects(applyCleanup(root, "other", await preview()), /заново/);
  await assert.rejects(
    applyCleanup(root, "r", { ...(await preview()) }),
    /заново/,
  );
  const plan = await preview();
  await store.put("meta", {
    key: "optimizer:r:resume",
    version: 1,
    batch: "b",
    rootId: "r",
    completed: 0,
    total: 1,
    remaining: [{ index: 0 }],
  });
  await assert.rejects(preview(), /завершите/);
  await assert.rejects(applyCleanup(root, "r", plan), /завершите/);
  assert.equal(root.children.size, 5);
});
test("downloads started after preview block application, cancellation and new files preserve contents", async () => {
  const { root, store, preview } = await fixture();
  const plan = await preview();
  await store.put("jobs", { id: "1", folderRootId: "r", status: "running" });
  await assert.rejects(applyCleanup(root, "r", plan), /загрузок/);
  await store.put("jobs", {
    id: "1",
    folderRootId: "r",
    status: "completed",
    postprocess: { status: "pending" },
  });
  await assert.rejects(preview(), /загрузок/);
  await store.delete("jobs", "1");
  const cancelled = await applyCleanup(root, "r", await preview(), {
    signal: AbortSignal.abort(),
  });
  assert.equal(cancelled.cancelled, true);
  assert.equal(cancelled.folders.removed, 0);
  const refreshed = await preview();
  await seed(root, "Переезд/новое.txt", "new");
  const result = await applyCleanup(root, "r", refreshed);
  assert.deepEqual(result.folders, { removed: 0, skipped: 1 });
  assert.equal(result.warnings.length, 1);
  assert.equal(await read(root, "Переезд/новое.txt"), "new");
});
test("a reinstalled profile can match old managed names, but not unrelated paths or a different book", async () => {
  const root = new MemoryDirectoryHandle();
  const store = memoryDatabase();
  const backup =
    ".dowlit-backups/00000000-0000-4000-8000-000000000000/originals/Старое/book.json";
  const book = (id, path) =>
    JSON.stringify({
      schemaVersion: 1,
      id,
      files: [
        { key: "t", path },
        { key: "x", path: "Чужое/a.mp3" },
      ],
    });
  const live = "Новое/book.json";
  const original = book("1", "Старое/mp3/1.mp3");
  await seed(root, backup, original);
  await seed(root, live, book("2", "Новое/1.mp3"));
  await seed(root, "Новое/1.mp3", "mp3");
  await root.getDirectoryHandle("Чужое", { create: true });
  const old = await root.getDirectoryHandle("Старое", { create: true });
  await old.getDirectoryHandle("mp3", { create: true });
  const records = ["metadata", "t", "x"].map((key) => ({
    key,
    fileKey: key,
    bookId: "1",
    localRootId: "r",
    presence: "present",
    localPath: key === "metadata" ? live : "Новое/1.mp3",
  }));
  await store.putMany("files", records);
  assert.deepEqual((await planCleanup(root, "r", { store })).folders, []);
  await seed(root, live, book("1", "Новое/1.mp3"));
  const plan = await planCleanup(root, "r", { store });
  assert.deepEqual(plan.folders, [{ path: "Старое/mp3" }, { path: "Старое" }]);
  assert.equal((await applyCleanup(root, "r", plan)).folders.removed, 2);
  assert.equal(await read(root, backup), original);
  await root.getDirectoryHandle("Чужое");
});
