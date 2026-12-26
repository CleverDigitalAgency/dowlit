import test from "node:test";
import assert from "node:assert/strict";
import {
  processPendingJobs,
  processingCandidates,
} from "../src/postprocess.js";

function harness(overrides = {}) {
  const job = {
    id: "1:10:11",
    status: "completed",
    extractArchives: true,
    path: "LitRes/Author/Book [10]/mp3-zip/book.zip",
    actualFilename: "/Downloads/LitRes/Author/Book [10]/mp3-zip/book (1).zip",
    postprocess: { status: "pending" },
  };
  const calls = [];
  const state = { account: { id: "1" }, jobs: [job] };
  const config = {
    rpc: async (action, params) => {
      calls.push({ action, params });
      if (action === "getState") return state;
      if (action === "claimProcessing")
        return { claimed: job.postprocess.status === "pending" };
      if (action === "finishProcessing")
        job.postprocess = {
          status: params.error ? "failed" : "completed",
          ...params,
        };
      return {};
    },
    getRoot: async () => ({ name: "LitRes" }),
    getRootId: async () => "root-a",
    resolve: async (_root, path) => {
      assert.equal(path, "Author/Book [10]/mp3-zip/book (1).zip");
      return { getFile: async () => new Blob(["zip fixture"]) };
    },
    extract: async (_file, _root, path, options) => {
      assert.equal(path, "Author/Book [10]/mp3-zip/book (1) — распаковано");
      assert.equal(options.keepArchive, true);
      return { files: [{ path: path + "/track.mp3", size: 12 }] };
    },
    scan: async () => [
      {
        path: "book/track.mp3",
        name: "track.mp3",
        size: 12,
        handle: { private: "handle" },
        unrelated: "excluded",
      },
    ],
    ...overrides,
  };
  return { job, calls, state, config };
}

test("automatic processing locates Chrome uniquified name under selected download folder", () => {
  assert.deepEqual(
    processingCandidates(
      {
        path: "LitRes/A/book.zip",
        actualFilename: "C:\\Downloads\\LitRes\\A\\book (1).zip",
      },
      "LitRes",
    ),
    ["A/book (1).zip", "LitRes/A/book (1).zip"],
  );
  assert.equal(
    processingCandidates(
      {
        path: "LitRes/A/book.zip",
        localPath: "New/archive.zip",
        localRootId: "root-a",
      },
      "LitRes",
      "root-a",
    )[0],
    "New/archive.zip",
  );
  assert.equal(
    processingCandidates(
      {
        path: "LitRes/A/book.zip",
        localPath: "New/archive.zip",
        localRootId: "root-b",
      },
      "LitRes",
      "root-a",
    )[0],
    "A/book.zip",
  );
});
test("automatic extraction persists completion once and sends a serializable local scan", async () => {
  const h = harness();
  assert.equal((await processPendingJobs(h.config)).processed, 1);
  assert.equal(h.job.postprocess.status, "completed");
  const files = h.calls.find((call) => call.action === "recordLocalScan").params
    .files;
  assert.equal(files[0].handle, undefined);
  assert.equal(files[0].unrelated, undefined);
  assert.equal((await processPendingJobs(h.config)).processed, 0);
  assert.equal(
    h.calls.filter((call) => call.action === "finishProcessing").length,
    1,
  );
});
test("without folder permission extraction stays pending without claiming the job", async () => {
  const h = harness({ getRoot: async () => null });
  assert.deepEqual(await processPendingJobs(h.config), {
    processed: 0,
    waitingForFolder: true,
  });
  assert.equal(h.job.postprocess.status, "pending");
  assert.equal(
    h.calls.some((call) => call.action === "claimProcessing"),
    false,
  );
});
test("missing archives and failed extraction produce recoverable job errors", async () => {
  const h = harness({
    resolve: async () => {
      throw new DOMException("Missing", "NotFoundError");
    },
  });
  assert.equal((await processPendingJobs(h.config)).processed, 0);
  assert.equal(h.job.postprocess.status, "failed");
  assert.match(h.job.postprocess.error, /не найден/);
  assert.equal(
    h.calls.some((call) => call.action === "recordLocalScan"),
    false,
  );
});

test("auto extraction uses verified download length, still rejects a later replacement", async () => {
  const h = harness();
  h.job.size = 12345;
  h.job.verifiedSize = new Blob(["zip fixture"]).size;
  await processPendingJobs(h.config);
  assert.equal(h.job.postprocess.status, "completed");
  const changed = harness();
  changed.job.size = h.job.verifiedSize;
  changed.job.verifiedSize = h.job.verifiedSize + 1;
  await processPendingJobs(changed.config);
  assert.equal(changed.job.postprocess.status, "failed");
});

test("replaced archive of different size is not extracted automatically", async () => {
  const h = harness({
    extract: async () => {
      assert.fail("Must not extract a replaced archive");
    },
  });
  h.job.size = 12345;
  await processPendingJobs(h.config);
  assert.equal(h.job.postprocess.status, "failed");
  assert.match(h.job.postprocess.error, /Размер архива изменился/);
});
test("active lease and non-archive downloads are not processed", async () => {
  const h = harness();
  h.job.postprocess = { status: "processing", leaseUntil: Date.now() + 100000 };
  assert.equal((await processPendingJobs(h.config)).processed, 0);
  h.job.postprocess = { status: "pending" };
  h.job.extractArchives = false;
  assert.equal((await processPendingJobs(h.config)).processed, 0);
});

test("closing page leaves cancelled archive pending and next lock holder may reclaim abandoned work", async () => {
  const h = harness({
    extract: async () => {
      throw new DOMException("Page closed", "AbortError");
    },
  });
  await processPendingJobs(h.config);
  assert.equal(
    h.calls.find((call) => call.action === "finishProcessing").params.cancelled,
    true,
  );
  h.job.postprocess = { status: "processing", leaseUntil: Date.now() + 100000 };
  h.config.rpc = async (action) =>
    action === "getState" ? h.state : { claimed: false };
  await processPendingJobs({ ...h.config, reclaimAbandoned: true });
});

test("automatic extraction keeps each queued job root when the active folder changes", async () => {
  const h = harness();
  h.job.folderRootId = "root-a";
  const root = { name: "LitRes" },
    captured = [];
  h.config.getRoot = async () => {
    assert.fail("Must not use newly selected folder B");
  };
  h.config.getRootById = async (id) => {
    captured.push(id);
    return root;
  };
  assert.equal((await processPendingJobs(h.config)).processed, 1);
  assert.deepEqual(captured, ["root-a"]);
  assert.equal(
    h.calls.find((c) => c.action === "recordLocalScan").params.rootId,
    "root-a",
  );
});
