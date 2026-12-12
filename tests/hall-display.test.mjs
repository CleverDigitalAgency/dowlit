import assert from "node:assert/strict";
import test from "node:test";
import { bufferSize } from "../src/hall/display.js";

test("renders native desktop pixels within hardware limits", () => {
  const limits = [16384, 16384];
  assert.deepEqual(bufferSize(1512, 828, 2, limits), [3024, 1656]);
  assert.deepEqual(bufferSize(2560, 1440, 3, limits), [7680, 4320]);
  assert.deepEqual(bufferSize(1024, 640, 0.75, limits), [768, 480]);
  assert.deepEqual(bufferSize(800, 600, 1.25, limits), [1000, 750]);
});

test("keeps a trusted device pixel box and ignores stale measurements", () => {
  const box = { inlineSize: 1501, blockSize: 1127 };
  assert.deepEqual(bufferSize(1001, 751, 1.5, [8192, 8192], box), [1501, 1127]);
  assert.deepEqual(bufferSize(1001, 751, 2, [8192, 8192], box), [2002, 1502]);
});

test("hardware fallback scales the two axes together", () => {
  assert.deepEqual(bufferSize(3840, 2160, 2, [4096, 4096]), [4096, 2304]);
  assert.deepEqual(bufferSize(2160, 3840, 2, [8192, 4096]), [2304, 4096]);
});
