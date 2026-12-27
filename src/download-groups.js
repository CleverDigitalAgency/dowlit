const transferring = (job) =>
  job.status === "downloading" || job.status === "starting";

export function matchesJob(job, filter = "all") {
  if (filter === "review")
    return job.status === "completed" && !!job.healthWarning;
  if (filter === "active") return job.status === "queued" || transferring(job);
  return filter === "all" || job.status === filter;
}

const positive = (value) =>
  Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : 0;
const isAsset = (job) =>
  job.asset || job.format === "metadata" || job.format === "cover";

export function summarizeJobs(jobs) {
  const summary = {
    total: jobs.length,
    completed: 0,
    paused: 0,
    failed: 0,
    cancelled: 0,
    active: 0,
    transferring: [],
    received: 0,
    bytes: 0,
    percent: 0,
    unknown: 0,
  };
  let fileProgress = 0;
  for (const job of jobs) {
    // A catalogue entry for a read-only edition is not a transfer.
    if (job.status === "restricted" || job.status === "restored") {
      summary[job.status] = (summary[job.status] || 0) + 1;
      summary.total--;
      continue;
    }
    if (matchesJob(job, "active")) summary.active++;
    else if (
      ["completed", "paused", "failed", "cancelled"].includes(job.status)
    )
      summary[job.status]++;
    if (transferring(job)) summary.transferring.push(job);

    const done = job.status === "completed";
    if (done && job.healthWarning) summary.review = (summary.review || 0) + 1;
    const received = positive(job.bytesReceived);
    const size =
      positive(job.totalBytes) || positive(job.size) || (done ? received : 0);
    summary.bytes += size;
    summary.received += done
      ? size
      : size
        ? Math.min(received, size)
        : received;
    if (!size) summary.unknown++;
    fileProgress += done ? 1 : size ? Math.min(1, received / size) : 0;
  }
  if (
    (summary.restricted || summary.restored) &&
    summary.completed === summary.total &&
    jobs.every(
      (job) => ["restricted", "restored"].includes(job.status) || isAsset(job),
    )
  ) {
    // Previously downloaded cover art and book.json are not the book.
    if (summary.restricted) summary.onlyRestricted = true;
    else summary.onlyRestored = true;
  } else if (summary.total) {
    // With missing lengths, use equal weights for files. A small cover alone
    // should never make a whole audiobook look complete.
    const fraction = summary.unknown
      ? fileProgress / summary.total
      : summary.received / summary.bytes;
    summary.percent =
      summary.completed === summary.total
        ? 100
        : Math.min(99, Math.round(fraction * 100));
  }
  return summary;
}

function typeOf(job, book) {
  const format = job.format;
  if (isAsset(job)) return "assets";
  if (
    /^(?:mp3(?:-\d+|-zip|-vbr)?|m4a|m4b|mp4|aac|flac|opus|ogg|wav)$/i.test(
      format,
    )
  )
    return "audio";
  if (
    /^(?:(?:ios\.)?epub|fb2|fb3|txt|rtf|(?:a[46]\.)?pdf|mobi(?:\.prc)?|djvu)(?:\.zip)?$/i.test(
      format,
    )
  )
    return "text";
  const kind = job.kind || book?.kind;
  return kind === "audio" || kind === "text" ? kind : "other";
}

function append(map, key, job, create) {
  if (!map.has(key)) map.set(key, create());
  const group = map.get(key);
  group.jobs.push(job);
  return group;
}

// A filter selects branches of the tree, never the files used for progress.
// Keep the original queue order within each branch and each priority tier.
function visible(map, filter) {
  const result = [],
    waiting = [];
  for (const group of map.values()) {
    if (filter !== "all" && !group.jobs.some((job) => matchesJob(job, filter)))
      continue;
    if (filter === "active" && !group.jobs.some(transferring))
      waiting.push(group);
    else result.push(group);
  }
  return result.concat(waiting);
}

const bookKey = (account, id) =>
  JSON.stringify([String(account ?? ""), String(id)]);

export function groupDownloads(jobs, books = [], filter = "all") {
  const catalog = new Map(
    books.map((book) => [bookKey(book.accountId, book.id), book]),
  );
  const groups = new Map();
  for (const job of jobs) {
    const hasBook = job.bookId != null && job.bookId !== "";
    const key = hasBook
      ? bookKey(job.accountId, job.bookId)
      : JSON.stringify([String(job.accountId ?? ""), null, String(job.id)]);
    const book =
      hasBook && (catalog.get(key) || catalog.get(bookKey("", job.bookId)));
    const group = append(groups, key, job, () => ({
      key,
      id: job.bookId,
      url: book?.url,
      title: book?.title || job.bookTitle || "Книга",
      jobs: [],
      types: new Map(),
    }));
    const kind = typeOf(job, book);
    const type = append(group.types, kind, job, () => ({
      key: kind,
      jobs: [],
      formats: new Map(),
    }));
    const format = String(job.format || "other");
    const destination = JSON.stringify([
      format,
      job.folderRootId || null,
      job.folderRootId ? null : job.folderRootName || null,
    ]);
    append(type.formats, destination, job, () => ({
      key: format,
      folder: job.folderRootName || "Загрузки Chrome",
      jobs: [],
    }));
  }
  // A cover and catalogue data do not make a service-only edition readable.
  const result = visible(groups, filter).filter(
    (group) =>
      filter !== "completed" ||
      !group.jobs.some(
        (job) => job.status === "restricted" || job.status === "restored",
      ) ||
      group.jobs.some((job) => !isAsset(job) && job.status === "completed"),
  );
  for (const group of result) {
    group.types = visible(group.types, filter);
    for (const type of group.types)
      type.formats = visible(type.formats, filter);
  }
  return result;
}
