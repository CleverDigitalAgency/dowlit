// A checkpoint never starts work. The writer owns the library lock, confirmation,
// rollback of an unfinished book and all checks against the live files.
import { db } from "./db.js";
import { fingerprintFile } from "./file-identity.js";
import { FIELDS } from "./metadata-common.js";
import { actionsFor, signature } from "./optimizer.js";

const keyFor = (id) => "optimizer:" + id + ":resume";
const bookKey = (id, batch, index) => keyFor(id) + ":" + batch + ":" + index;
const journalKey = (id, batch, index) =>
  "optimizer:" + id + ":journal:" + batch + ":" + index;
const changed = "План обработки изменился. Проверьте библиотеку заново.";

const optionKeys = [
  "zip",
  "extract",
  "subset",
  "repair",
  "relink",
  "copy",
  "replace",
  "lower",
  "names",
  "folders",
  "numbers",
  "tags",
  "credits",
  "cover",
  "permanent",
  "compact",
];
export const snapshotOptions = (options) =>
  Object.fromEntries(optionKeys.map((k) => [k, options[k] === true]));

// Do not serialize file handles, original jobs, temporary URLs, or arbitrary
// properties of the book manifest. Keep delivery keys in their original order
// for the writer's exact comparison with a freshly inspected ZIP.
const fields = new Set([
  ...FIELDS,
  ...`key base author bookId signature managed items archives lower warnings blocked
    health tracks alternatives infoNotes delivery matches autoRelink cardOnly canNormalizeAudio
    restricted copyFormats from to changes fields reason size localId fileKey
    snapshotBytes path directory exact unsafe matched total pairs entry truncated
    subsetOnly sameDefects reserve at seconds other start starts count differences format
    status issues bitrate hash offset channels sampleRate expected output entries
    source basic create name crc constant cover`.split(/\s+/),
]);
function sanitize(value) {
  if (
    value == null ||
    typeof value === "boolean" ||
    typeof value === "string" ||
    Number.isFinite(value)
  )
    return value;
  if (Array.isArray(value)) return value.map(sanitize);
  if (
    typeof value !== "object" ||
    Object.getPrototypeOf(value) !== Object.prototype
  )
    return;
  const result = {};
  for (const [key, item] of Object.entries(value)) {
    if (!fields.has(key)) continue;
    const clean = sanitize(item);
    if (clean !== undefined) result[key] = clean;
  }
  return result;
}
function groupFor({ key, base, managed, title, author, narrator, items }) {
  return {
    key,
    base,
    managed,
    title,
    author,
    narrator,
    rows: items
      .filter((i) => !/(^|\/)book\.json$/.test(i.from))
      .map(({ from, localId }) => ({ path: from, localId })),
  };
}

// Restoring a backup changes its timestamp. Accept the new timestamp only for
// the same bytes at the original path, never for an untouched sibling file.
export async function rebaseReview(review, files, steps, { signal } = {}) {
  signal?.throwIfAborted();
  const expected = JSON.parse(review.signature);
  const current = new Map(files.map((row) => [row.path, row]));
  const restored = new Map();
  if (current.size !== files.length || current.size !== expected.length)
    throw Error(changed);
  for (const step of steps) {
    if (step.created) continue;
    if (
      !step.from ||
      restored.has(step.from) ||
      (step.bookId != null && String(step.bookId) !== String(review.bookId))
    )
      throw Error(changed);
    restored.set(step.from, step);
  }
  for (const [path, size, modified, localId] of expected) {
    signal?.throwIfAborted();
    const row = current.get(path);
    const step = restored.get(path);
    current.delete(path);
    restored.delete(path);
    if (!row || row.file.size !== size || (row.localId ?? null) !== localId)
      throw Error(changed);
    if (step && !step.permanent) {
      if (
        !step.original ||
        (await fingerprintFile(row.file, { signal })) !== step.original
      )
        throw Error(changed);
    } else if (step?.done || row.file.lastModified !== modified)
      throw Error(changed);
  }
  if (restored.size) throw Error(changed);
  return { ...review, signature: signature(files) };
}

// Bind the accepted plan to its input signature, options and book. If the
// planner changes after an extension update, require a new preview.
async function describe(batch, index, options, review, plan) {
  const bytes = new TextEncoder().encode(
    JSON.stringify([batch, index, options, review, plan]),
  );
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return {
    index,
    key: review.key,
    bookId: review.bookId,
    title: review.title,
    permanent: plan.remove.filter((item) => item.permanent).length,
    digest: Array.from(hash, (x) => x.toString(16).padStart(2, "0")).join(""),
  };
}

async function checkpoint(rootId, store) {
  const state = await store.get("meta", keyFor(rootId));
  if (!state) return;
  if (
    state.version !== 1 ||
    state.rootId !== rootId ||
    !state.batch ||
    state.completed + state.remaining.length !== state.total ||
    state.remaining.some(
      ({ index }, i, rows) =>
        !Number.isSafeInteger(index) ||
        index < 0 ||
        (i && index <= rows[i - 1].index),
    )
  )
    throw Error(changed);
  return state;
}

// A crash can occur after the writer committed a complete journal but before
// the pointer advanced. Never run that book again or mutate data on UI open.
async function progress(state, store) {
  if (!state) return;
  const { rootId, batch, remaining } = state;
  for (const [i, { index }] of remaining.entries()) {
    const journal = await store.get("meta", journalKey(rootId, batch, index));
    if (journal && (journal.batch !== batch || journal.index !== index))
      throw Error(changed);
    if (journal?.complete === true) continue;
    return {
      ...state,
      completed: state.completed + i,
      remaining: remaining.slice(i),
      partial: !!journal?.steps?.length,
    };
  }
}

export async function pendingBatch(rootId, store = db) {
  return progress(await checkpoint(rootId, store), store);
}

const entryKeys = (state) =>
  state.remaining.map(({ index }) => bookKey(state.rootId, state.batch, index));

export async function beginBatch(
  rootId,
  reviews,
  plans,
  selected,
  { store = db, signal } = {},
) {
  signal?.throwIfAborted();
  const options = snapshotOptions(selected);
  if (
    !rootId ||
    options.copy ||
    options.replace ||
    reviews.length !== plans.length
  )
    throw Error(changed);
  const previous = await checkpoint(rootId, store);
  if (await progress(previous, store))
    throw Error("Сначала продолжите или отмените предыдущую обработку.");

  const batch = crypto.randomUUID(),
    started = Date.now();
  const records = [],
    entries = [],
    remaining = [],
    seen = new Set();
  for (const [index, original] of reviews.entries()) {
    signal?.throwIfAborted();
    const accepted = plans[index];
    if (!accepted.edits.length && !accepted.remove.length) continue;
    const review = sanitize(original);
    if (!review.key || !review.signature || seen.has(review.key))
      throw Error(changed);
    seen.add(review.key);
    const plan = actionsFor(review, options);
    if (JSON.stringify(plan) !== JSON.stringify(accepted)) throw Error(changed);
    remaining.push(await describe(batch, index, options, review, plan));
    records.push({ key: bookKey(rootId, batch, index), review });
    entries.push({ index, review, group: groupFor(review), plan });
  }
  signal?.throwIfAborted();
  if (entries.length) {
    const state = {
      key: keyFor(rootId),
      rootId,
      version: 1,
      batch,
      started,
      options,
      total: remaining.length,
      completed: 0,
      remaining,
    };
    await store.putMany(
      "meta",
      [state, ...records],
      previous ? entryKeys(previous) : [],
    );
  }
  return { batch, started, entries };
}

async function loadEntry({ rootId, batch, options }, expected, store) {
  const { index } = expected;
  const record = await store.get("meta", bookKey(rootId, batch, index));
  if (!record?.review) throw Error(changed);
  const review = sanitize(record.review);
  const selected = snapshotOptions(options);
  const plan = actionsFor(review, selected);
  const actual = await describe(batch, index, selected, review, plan);
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw Error(changed);
  return { index, review, group: groupFor(review), plan };
}

export async function batchEntries(rootId, batch, store = db) {
  const state = await pendingBatch(rootId, store);
  if (!state || state.batch !== batch) throw Error(changed);
  return Promise.all(
    state.remaining.map((row) => loadEntry(state, row, store)),
  );
}

// The original journal must stay recoverable until the replacement checkpoint
// commits. A failed transaction leaves the verified rollback safe to retry.
export async function rebaseBatch(rootId, batch, index, review, store = db) {
  const state = await checkpoint(rootId, store);
  const pending = await progress(state, store);
  if (
    !pending?.partial ||
    pending.batch !== batch ||
    pending.remaining[0].index !== index
  )
    throw Error(changed);
  const row = pending.remaining[0];
  const entry = await loadEntry(state, row, store);
  if (
    !review.signature ||
    JSON.stringify({ ...review, signature: entry.review.signature }) !==
      JSON.stringify(entry.review)
  )
    throw Error(changed);
  entry.review.signature = review.signature;
  const updated = await describe(
    batch,
    index,
    state.options,
    entry.review,
    entry.plan,
  );
  state.remaining[state.remaining.indexOf(row)] = updated;
  const record = { key: bookKey(rootId, batch, index), review: entry.review };
  await store.putMany(
    "meta",
    [state, record],
    [journalKey(rootId, batch, index)],
  );
  return entry;
}

export async function advanceBatch(rootId, batch, index, store = db) {
  const state = await checkpoint(rootId, store);
  if (!state || state.batch !== batch) throw Error(changed);
  const next = await progress(state, store);
  const count = state.remaining.length - (next?.remaining.length ?? 0);
  if (!count || state.remaining[count - 1].index !== index)
    throw Error(changed);
  const remove = entryKeys(state).slice(0, count);
  if (!next) remove.push(state.key);
  await store.putMany("meta", next ? [next] : [], remove);
}

export async function forgetBatch(rootId, batch, store = db) {
  const state = await checkpoint(rootId, store);
  if (!state || state.batch !== batch) return false;
  await store.putMany("meta", [], [state.key, ...entryKeys(state)]);
  return true;
}
