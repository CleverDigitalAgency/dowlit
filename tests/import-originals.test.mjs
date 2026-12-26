import test from "node:test";
import assert from "node:assert/strict";
import { db } from "../src/db.js";
import { fingerprintFile } from "../src/file-identity.js";
import { inspectSources, planImport, copyImports } from "../src/import-files.js";
import {
  MemoryDirectoryHandle,
  seed,
  read,
  paths,
} from "./helpers/memory-fs.mjs";
import {
  rememberImportedCopy,
  listImportedOriginals,
  validateImportedOriginal,
  deleteImportedOriginal,
  forgetImportedOriginal,
} from "../src/import-originals.js";

async function locate(dir, entry) {
  for (const [name, child] of dir.children) {
    if (child === entry) return [name];
    if (child.kind === "directory") {
      const found = await locate(child, entry);
      if (found) return [name, ...found];
    }
  }
  return null;
}
function directory(name) {
  const dir = new MemoryDirectoryHandle(name);
  dir.resolve = (entry) => locate(dir, entry);
  return dir;
}
const hash = async (handle) => fingerprintFile(await handle.getFile());
async function fixture(t, { withoutHandle = false, retagged = false } = {}) {
  // The browser structured clones FSA handles, retaining their methods.
  // A memory adapter keeps equivalent handle identities under Node.
  const root = directory("Books"),
    parent = directory("Inbox"),
    rootId = "abc";
  const source = await seed(parent, "a.mp3", "original");
  source.queryPermission = async () => source.permission || "granted";
  source.remove = async () => parent.removeEntry(source.name);
  const copy = await seed(
    root,
    "A/001.mp3",
    retagged ? "edited-tags" : "original",
  );
  const meta = new Map([
    ["library-root:abc", { key: "library-root:abc", handle: root, rootId }],
  ]);
  t.mock.method(db, "get", async (_, key) => meta.get(key));
  t.mock.method(db, "prefix", async (_, prefix) =>
    [...meta.values()].filter((r) => r.key.startsWith(prefix)),
  );
  t.mock.method(db, "put", async (_, row) => meta.set(row.key, row));
  t.mock.method(db, "delete", async (_, key) => meta.delete(key));
  const data = {
    root,
    rootId,
    path: "A/001.mp3",
    copyFingerprint: await hash(copy),
    source: {
      path: "Inbox/a.mp3",
      fingerprint: await hash(source),
      file: await source.getFile(),
      handle: withoutHandle ? null : source,
    },
  };
  const remember = async () => {
    const record = await rememberImportedCopy(data);
    return { rootId, root, record, confirmed: true };
  };
  return { root, rootId, source, parent, copy, meta, data, remember };
}

test("only committed copies with a matching full digest are registered locally", async (t) => {
  const { data, meta, remember } = await fixture(t, { retagged: true });
  assert.equal(
    await rememberImportedCopy({
      ...data,
      source: { ...data.source, duplicate: "A/001.mp3" },
    }),
    null,
  );
  await assert.rejects(
    rememberImportedCopy({ ...data, copyFingerprint: data.source.fingerprint }),
    /проверку/,
  );
  assert.equal(meta.size, 1);
  const { record } = await remember();
  assert.equal(record.retagged, true);
  assert.notEqual(record.copyFingerprint, record.originalFingerprint);
  assert.equal(record.originalPath, "Inbox/a.mp3");
  assert.equal(meta.get(record.key).file, undefined);
  assert.equal(meta.get(record.key).source, undefined);
  assert.deepEqual(
    await listImportedOriginals("other", [{ path: data.path }]),
    [],
  );
  assert.equal(
    (await listImportedOriginals("abc", [{ path: data.path }]))[0].matched,
    true,
  );
});

for (const picker of ["file", "directory"]) {
  test(`a ${picker} picker import links the specific external file and leaves skipped duplicates alone`, async (t) => {
    const { root, rootId, source, parent } = await fixture(t);
    const selected = picker === "file" ? source : parent;
    const { files } = await inspectSources(root, [selected]);
    const plan = await planImport(root, [], files, "");
    const { copied, warnings } = await copyImports(root, plan, { rootId });
    assert.equal(warnings, undefined);
    assert.equal(copied.length, 1);
    const rows = [{ path: copied[0], fingerprint: files[0].fingerprint }];
    const retry = await planImport(root, rows, files, "");
    assert.equal(retry[0].duplicate, copied[0]);
    assert.deepEqual((await copyImports(root, retry, { rootId })).copied, []);
    const records = await listImportedOriginals(rootId, rows);
    assert.equal(records.length, 1);
    const [record] = records;
    assert.equal(record.handle, source);
    assert.equal(record.parent, picker === "file" ? null : parent);
    const opts = { root, rootId, record };
    assert.equal(await validateImportedOriginal(opts), true);
    assert.equal(
      await deleteImportedOriginal({ ...opts, confirmed: true }),
      true,
    );
    assert.deepEqual(await paths(parent), []);
    assert.equal(await read(root, copied[0]), "original");
  });
}

test("a renamed, retagged copy authorizes removal of the one original only after confirmation", async (t) => {
  const { remember, root, rootId, parent, copy, meta } = await fixture(t, {
    retagged: true,
  });
  const opts = await remember();
  const dir = await root.getDirectoryHandle("A");
  dir.children.delete(copy.name);
  root.children.set("now.mp3", copy);
  const [record] = await listImportedOriginals(rootId, [
    { path: "now.mp3", fingerprint: await hash(copy) },
  ]);
  assert.equal(record.matched, true);
  assert.equal(record.path, "now.mp3");
  assert.equal(await validateImportedOriginal({ ...opts, record }), true);
  await assert.rejects(
    deleteImportedOriginal({ ...opts, record, confirmed: false }),
    /Подтвердите/,
  );
  assert.equal(await read(parent, "a.mp3"), "original");
  assert.equal(await deleteImportedOriginal({ ...opts, record }), true);
  assert.deepEqual(await paths(parent), []);
  assert.equal(await read(root, "now.mp3"), "edited-tags");
  assert.equal(meta.has(record.key), false);
  await assert.rejects(deleteImportedOriginal({ ...opts, record }));
});

test("a File without a durable handle can be relinked by a selected parent with full byte checks", async (t) => {
  const { remember, parent, root } = await fixture(t, { withoutHandle: true });
  const opts = await remember();
  await assert.rejects(validateImportedOriginal(opts), {
    name: "NotAllowedError",
  });
  const wrong = directory("Other");
  await seed(wrong, "a.mp3", "mismatch");
  await assert.rejects(
    deleteImportedOriginal({ ...opts, parent: wrong }),
    /изменились/,
  );
  assert.equal(await read(wrong, "a.mp3"), "mismatch");
  const next = await seed(parent, "b.txt", "untouched");
  parent.queryPermission = async ({ mode }) =>
    mode === "read" ? "granted" : "prompt";
  assert.equal(await validateImportedOriginal({ ...opts, parent }), true);
  await assert.rejects(deleteImportedOriginal({ ...opts, parent }), {
    name: "NotAllowedError",
  });
  parent.queryPermission = async () => "granted";
  await deleteImportedOriginal({ ...opts, parent });
  assert.deepEqual(await paths(parent), [next.name]);
  assert.equal(await read(root, "A/001.mp3"), "original");
});

test("changed or missing copy, modified original, reselected wrong file and lost rights all block deletion", async (t) => {
  const { remember, root, parent, copy, source } = await fixture(t);
  const opts = await remember();
  const before = source.data;
  assert.ok(await validateImportedOriginal(opts));
  copy.data = new Blob(["mismatch"]); // same size and mtime
  await assert.rejects(deleteImportedOriginal(opts), /изменились/);
  copy.data = before;
  source.data = new Blob(["mismatch"]);
  await assert.rejects(deleteImportedOriginal(opts), /изменились/);
  source.data = before;
  const wrong = directory("Other");
  await seed(wrong, "a.mp3", "original");
  await assert.rejects(
    deleteImportedOriginal({ ...opts, parent: wrong }),
    /изменились/,
  );
  assert.equal(await read(wrong, "a.mp3"), "original");
  source.permission = "denied";
  await assert.rejects(deleteImportedOriginal(opts), {
    name: "NotAllowedError",
  });
  source.permission = "granted";
  await (await root.getDirectoryHandle("A")).removeEntry("001.mp3");
  await assert.rejects(deleteImportedOriginal(opts), { name: "NotFoundError" });
  assert.equal(await read(parent, "a.mp3"), "original");
});

test("a file under this library or any connected one must never be removed", async (t) => {
  const { root, remember, data, meta, parent, source } = await fixture(t);
  const opts = await remember();
  const inside = await seed(root, "a.mp3", "original");
  assert.equal(
    await rememberImportedCopy({
      ...data,
      source: { ...data.source, handle: inside },
    }),
    null,
  );
  const other = directory("other");
  other.children.set("Inbox", parent);
  meta.set("library-root:other", {
    key: "library-root:other",
    handle: other,
    rootId: "other",
  });
  assert.equal(await rememberImportedCopy(data), null);
  await assert.rejects(deleteImportedOriginal(opts), /библиотек/);
  assert.equal(await read(parent, "a.mp3"), "original");
  meta.delete("library-root:other");
  delete root.resolve;
  await assert.rejects(deleteImportedOriginal(opts), /библиотек/);
  assert.equal(source, await parent.getFileHandle("a.mp3"));
});

test("same-file reselection and directory replacement cannot trigger a directory removal", async (t) => {
  const { remember, parent, root, copy } = await fixture(t, {
    withoutHandle: true,
  });
  const opts = await remember();
  const dir = await root.getDirectoryHandle("A");
  dir.children.set("a.mp3", copy);
  copy.name = "a.mp3";
  await assert.rejects(
    deleteImportedOriginal({ ...opts, parent: dir }),
    /библиотек/,
  );
  await parent.removeEntry("a.mp3");
  const empty = await parent.getDirectoryHandle("a.mp3", { create: true });
  await assert.rejects(deleteImportedOriginal({ ...opts, parent }), {
    name: "TypeMismatchError",
  });
  assert.equal(await parent.getDirectoryHandle("a.mp3"), empty);
  assert.equal(await read(root, "A/001.mp3"), "original");
});

test("a replaced handle during validation, ambiguous renames or a stale record fail closed", async (t) => {
  const { remember, parent, root, rootId, source, copy } = await fixture(t);
  const opts = await remember();
  const one = { path: "x.mp3", fingerprint: await hash(copy) };
  const [record] = await listImportedOriginals(rootId, [
    one,
    { ...one, path: "y.mp3" },
  ]);
  assert.equal(record.matched, false);
  await assert.rejects(deleteImportedOriginal({ ...opts, record }));
  const get = source.getFile.bind(source);
  source.getFile = async () => {
    await seed(parent, "a.mp3", "new file");
    return get();
  };
  await assert.rejects(
    deleteImportedOriginal({ ...opts, parent }),
    /изменились/,
  );
  assert.equal(await read(parent, "a.mp3"), "new file");
  await assert.rejects(
    deleteImportedOriginal({ ...opts, root: directory("other") }),
  );
  assert.equal(await forgetImportedOriginal(opts.record), true);
  assert.deepEqual(
    await listImportedOriginals(rootId, [{ path: "A/001.mp3" }]),
    [],
  );
  assert.equal(await read(root, "A/001.mp3"), "original");
  assert.equal(await read(parent, "a.mp3"), "new file");
});

test("the original remains when cancelled or an additional legacy root contains it", async (t) => {
  const { parent, remember, meta } = await fixture(t);
  const opts = await remember();
  const ctrl = new AbortController();
  ctrl.abort();
  await assert.rejects(
    deleteImportedOriginal({ ...opts, signal: ctrl.signal }),
    { name: "AbortError" },
  );
  meta.set("local-library-root", {
    key: "local-library-root",
    rootId: "old",
    handle: parent,
  });
  await assert.rejects(deleteImportedOriginal(opts), /библиотек/);
  assert.equal(await read(parent, "a.mp3"), "original");
  assert.ok(meta.has(opts.record.key));
});

test("a name replaced during the final getFile check is never removed by directory", async (t) => {
  const { remember, parent, source, meta } = await fixture(t);
  const opts = await remember();
  delete source.remove;
  const get = source.getFile.bind(source);
  let reads = 0;
  source.getFile = async () => {
    const file = await get();
    if (++reads === 2) await seed(parent, file.name, "replacement");
    return file;
  };
  await assert.rejects(
    deleteImportedOriginal({ ...opts, parent }),
    /изменились/,
  );
  assert.equal(await read(parent, "a.mp3"), "replacement");
  assert.ok(meta.has(opts.record.key));
});

test("a denied handle operation never falls back to a directory removal", async (t) => {
  const { remember, parent, source, meta } = await fixture(t);
  const opts = await remember();
  source.remove = async () => {
    throw new DOMException("Denied", "NotAllowedError");
  };
  await assert.rejects(deleteImportedOriginal({ ...opts, parent }), {
    name: "NotAllowedError",
  });
  assert.equal(await read(parent, "a.mp3"), "original");
  assert.ok(meta.has(opts.record.key));
});

test("unsupported file removal needs a verified parent and checks it again before fallback", async (t) => {
  const { remember, parent, source, meta } = await fixture(t);
  const opts = await remember();
  source.remove = async () => {
    throw new DOMException("Unsupported", "NotSupportedError");
  };
  await assert.rejects(deleteImportedOriginal(opts), /выберите папку/);
  assert.equal(await read(parent, "a.mp3"), "original");
  assert.equal(await deleteImportedOriginal({ ...opts, parent }), true);
  assert.deepEqual(await paths(parent), []);
  assert.ok(!meta.has(opts.record.key));
});

test("a replaced entry during unsupported handle removal blocks the fallback", async (t) => {
  const { remember, parent, source, meta } = await fixture(t);
  const opts = await remember();
  source.remove = async () => {
    await seed(parent, source.name, "replacement");
    throw new DOMException("Unsupported", "NotSupportedError");
  };
  await assert.rejects(
    deleteImportedOriginal({ ...opts, parent }),
    /изменились/,
  );
  assert.equal(await read(parent, "a.mp3"), "replacement");
  assert.ok(meta.has(opts.record.key));
});
