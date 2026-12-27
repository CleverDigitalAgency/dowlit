import { Inflate } from "./vendor/fflate.js";
import {
  validateRelativePath,
  pathExists,
  ensureParentDirectory,
  writeFileSafely,
  withLibraryLock,
} from "./local-files.js";

const MAX_ENTRIES = 10000;
const MAX_DIRECTORY = 32 * 1024 * 1024;
const MAX_TOTAL = 20 * 1024 * 1024 * 1024;
const INPUT_CHUNK = 16 * 1024;
const utf8 = new TextDecoder("utf-8", { fatal: true });
const stop = (signal) => {
  if (signal?.aborted)
    throw (
      signal.reason || new DOMException("Распаковка отменена", "AbortError")
    );
};
const crcTable = Uint32Array.from({ length: 256 }, (_, n) => {
  for (let i = 0; i < 8; i++) n = (n >>> 1) ^ (n & 1 ? 0xedb88320 : 0);
  return n >>> 0;
});
function crcUpdate(crc, data) {
  for (let i = 0; i < data.length; i++)
    crc = (crc >>> 8) ^ crcTable[(crc ^ data[i]) & 255];
  return crc >>> 0;
}
const crc32 = (data) => (crcUpdate(0xffffffff, data) ^ 0xffffffff) >>> 0;
const view = (data) =>
  new DataView(data.buffer, data.byteOffset, data.byteLength);
const key = (path) => path.normalize("NFC").toLocaleLowerCase("en-US");
const CP437 =
  "\u00c7\u00fc\u00e9\u00e2\u00e4\u00e0\u00e5\u00e7\u00ea\u00eb\u00e8\u00ef\u00ee\u00ec\u00c4\u00c5\u00c9\u00e6\u00c6\u00f4\u00f6\u00f2\u00fb\u00f9\u00ff\u00d6\u00dc\u00a2\u00a3\u00a5\u20a7\u0192\u00e1\u00ed\u00f3\u00fa\u00f1\u00d1\u00aa\u00ba\u00bf\u2310\u00ac\u00bd\u00bc\u00a1\u00ab\u00bb\u2591\u2592\u2593\u2502\u2524\u2561\u2562\u2556\u2555\u2563\u2551\u2557\u255d\u255c\u255b\u2510\u2514\u2534\u252c\u251c\u2500\u253c\u255e\u255f\u255a\u2554\u2569\u2566\u2560\u2550\u256c\u2567\u2568\u2564\u2565\u2559\u2558\u2552\u2553\u256b\u256a\u2518\u250c\u2588\u2584\u258c\u2590\u2580\u03b1\u00df\u0393\u03c0\u03a3\u03c3\u00b5\u03c4\u03a6\u0398\u03a9\u03b4\u221e\u03c6\u03b5\u2229\u2261\u00b1\u2265\u2264\u2320\u2321\u00f7\u2248\u00b0\u2219\u00b7\u221a\u207f\u00b2\u25a0\u00a0";
async function bytes(file, start, length, signal) {
  stop(signal);
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(length) ||
    start < 0 ||
    length < 0 ||
    start + length > file.size
  )
    throw new Error("ZIP повреждён: диапазон выходит за границы архива");
  const value = new Uint8Array(
    await file.slice(start, start + length).arrayBuffer(),
  );
  stop(signal);
  if (value.length !== length)
    throw new Error("Не удалось прочитать архив полностью");
  return value;
}
function decodeName(raw, flags, extra) {
  let unicode;
  for (let offset = 0; offset + 4 <= extra.length; ) {
    const data = view(extra),
      tag = data.getUint16(offset, true),
      length = data.getUint16(offset + 2, true);
    offset += 4;
    if (offset + length > extra.length)
      throw new Error("ZIP повреждён: дополнительные поля");
    if (tag === 0x0001)
      throw new Error(
        "ZIP64 пока не поддерживается. Используйте обычный ZIP или распакуйте архив средствами системы.",
      );
    if (
      tag === 0x7075 &&
      length >= 5 &&
      extra[offset] === 1 &&
      data.getUint32(offset + 1, true) === crc32(raw)
    )
      unicode = utf8.decode(extra.subarray(offset + 5, offset + length));
    offset += length;
  }
  if (flags & 0x800) return utf8.decode(raw);
  if (unicode !== undefined) return unicode;
  return Array.from(raw, (byte) =>
    byte < 128 ? String.fromCharCode(byte) : CP437[byte - 128],
  ).join("");
}
function archivePath(name, directory) {
  if (name.includes("\\"))
    throw new Error("ZIP содержит неоднозначный путь с обратной косой чертой");
  const path = directory ? name.replace(/\/$/, "") : name;
  try {
    return validateRelativePath(path);
  } catch (error) {
    throw new Error(`Небезопасный путь в ZIP: ${error.message}`);
  }
}
async function parseArchive(file, { signal } = {}) {
  if (!file || typeof file.slice !== "function" || file.size < 22)
    throw new Error("Это не полный ZIP-архив");
  const tailStart = Math.max(0, file.size - 65557);
  const tail = await bytes(file, tailStart, file.size - tailStart, signal);
  const tv = view(tail);
  let end = -1;
  for (let i = tail.length - 22; i >= 0; i--) {
    if (
      tv.getUint32(i, true) === 0x06054b50 &&
      i + 22 + tv.getUint16(i + 20, true) === tail.length
    ) {
      end = i;
      break;
    }
  }
  if (end < 0)
    throw new Error(
      "Не найден каталог ZIP: архив повреждён или скачан не полностью",
    );
  const count = tv.getUint16(end + 10, true),
    directorySize = tv.getUint32(end + 12, true),
    directoryOffset = tv.getUint32(end + 16, true);
  if (
    tv.getUint16(end + 4, true) ||
    tv.getUint16(end + 6, true) ||
    tv.getUint16(end + 8, true) !== count
  )
    throw new Error("Многотомные ZIP-архивы не поддерживаются");
  if (
    count === 0xffff ||
    directorySize === 0xffffffff ||
    directoryOffset === 0xffffffff ||
    (end >= 20 && tv.getUint32(end - 20, true) === 0x07064b50)
  )
    throw new Error(
      "ZIP64 пока не поддерживается. Распакуйте архив средствами системы.",
    );
  if (count > MAX_ENTRIES || directorySize > MAX_DIRECTORY)
    throw new Error(
      "ZIP превышает безопасный предел количества файлов или размера каталога",
    );
  if (directoryOffset + directorySize > tailStart + end)
    throw new Error("ZIP повреждён: неверное положение каталога");
  const data = await bytes(file, directoryOffset, directorySize, signal),
    dv = view(data);
  const entries = [],
    names = new Map();
  let offset = 0,
    total = 0;
  for (let index = 0; index < count; index++) {
    stop(signal);
    if (offset + 46 > data.length || dv.getUint32(offset, true) !== 0x02014b50)
      throw new Error("ZIP повреждён: запись каталога");
    const flags = dv.getUint16(offset + 8, true),
      method = dv.getUint16(offset + 10, true),
      crc = dv.getUint32(offset + 16, true);
    const compressedSize = dv.getUint32(offset + 20, true),
      size = dv.getUint32(offset + 24, true),
      nameLength = dv.getUint16(offset + 28, true),
      extraLength = dv.getUint16(offset + 30, true),
      commentLength = dv.getUint16(offset + 32, true);
    const attributes = dv.getUint32(offset + 38, true),
      localOffset = dv.getUint32(offset + 42, true),
      host = dv.getUint16(offset + 4, true) >>> 8;
    if (flags & 0x61)
      throw new Error(
        "Зашифрованные и защищённые ZIP-архивы не поддерживаются",
      );
    if (![0, 8].includes(method))
      throw new Error(`Метод сжатия ZIP ${method} не поддерживается`);
    if ([compressedSize, size, localOffset].includes(0xffffffff))
      throw new Error("ZIP64 пока не поддерживается");
    if (dv.getUint16(offset + 34, true))
      throw new Error("Многотомные ZIP-архивы не поддерживаются");
    if (offset + 46 + nameLength + extraLength + commentLength > data.length)
      throw new Error("ZIP повреждён: длина записи");
    const rawName = data.slice(offset + 46, offset + 46 + nameLength),
      extra = data.subarray(
        offset + 46 + nameLength,
        offset + 46 + nameLength + extraLength,
      );
    let name;
    try {
      name = decodeName(rawName, flags, extra);
    } catch (error) {
      throw new Error(`Невозможно прочитать имя в ZIP: ${error.message}`);
    }
    const mode = attributes >>> 16,
      unixType = mode & 0xf000;
    if (
      [3, 19].includes(host) &&
      unixType &&
      ![0x8000, 0x4000].includes(unixType)
    )
      throw new Error("ZIP содержит символическую ссылку или специальный файл");
    const directory =
      name.endsWith("/") || unixType === 0x4000 || !!(attributes & 0x10);
    const path = archivePath(name, directory);
    if (directory && size)
      throw new Error("ZIP повреждён: папка содержит данные");
    if (localOffset >= directoryOffset)
      throw new Error("ZIP повреждён: неверный адрес файла");
    if (method === 0 && size !== compressedSize)
      throw new Error("ZIP повреждён: размер несжатого файла");
    if (size > 10 * 1024 * 1024 && size / Math.max(1, compressedSize) > 1000)
      throw new Error(
        "Слишком высокий коэффициент сжатия ZIP; распаковка остановлена для защиты диска",
      );
    total += size;
    if (!Number.isSafeInteger(total) || total > MAX_TOTAL)
      throw new Error("Распакованный архив превышает предел 20 ГБ");
    if (names.has(key(path)))
      throw new Error(
        `ZIP содержит повторяющиеся или различающиеся только регистром имена: ${path}`,
      );
    names.set(key(path), directory);
    entries.push({
      name: path,
      size,
      compressedSize,
      directory,
      flags,
      method,
      crc,
      localOffset,
      rawName,
    });
    offset += 46 + nameLength + extraLength + commentLength;
  }
  if (offset !== data.length)
    throw new Error(
      "ZIP содержит неподдерживаемые дополнительные записи каталога",
    );
  for (const entry of entries) {
    const parts = entry.name.split("/");
    for (let length = 1; length < parts.length; length++)
      if (names.get(key(parts.slice(0, length).join("/"))) === false)
        throw new Error("ZIP содержит конфликт файла и папки");
  }
  return { entries, totalBytes: total, directoryOffset };
}
export async function listArchive(file, options = {}) {
  return (await parseArchive(file, options)).entries.map(
    ({ name, size, compressedSize, directory }) => ({
      name,
      size,
      compressedSize,
      directory,
    }),
  );
}
async function localData(file, entry, directoryOffset, signal) {
  const header = await bytes(file, entry.localOffset, 30, signal),
    hv = view(header);
  if (
    hv.getUint32(0, true) !== 0x04034b50 ||
    hv.getUint16(6, true) !== entry.flags ||
    hv.getUint16(8, true) !== entry.method
  )
    throw new Error(`ZIP повреждён: локальный заголовок ${entry.name}`);
  const nameLength = hv.getUint16(26, true),
    extraLength = hv.getUint16(28, true);
  const rawName = await bytes(file, entry.localOffset + 30, nameLength, signal);
  if (
    rawName.length !== entry.rawName.length ||
    rawName.some((byte, i) => byte !== entry.rawName[i])
  )
    throw new Error(
      "Имя файла в локальном заголовке ZIP не совпадает с каталогом",
    );
  if (
    !(entry.flags & 8) &&
    (hv.getUint32(14, true) !== entry.crc ||
      hv.getUint32(18, true) !== entry.compressedSize ||
      hv.getUint32(22, true) !== entry.size)
  )
    throw new Error(
      "Размер или контрольная сумма в заголовках ZIP не совпадают",
    );
  const start = entry.localOffset + 30 + nameLength + extraLength;
  const end = start + entry.compressedSize;
  if (end > directoryOffset)
    throw new Error("ZIP повреждён: данные пересекают каталог");
  let descriptorEnd = end;
  if (entry.flags & 8) {
    const raw = await bytes(
        file,
        end,
        Math.min(16, directoryOffset - end),
        signal,
      ),
      dv = view(raw);
    const base =
      raw.length >= 4 && dv.getUint32(0, true) === 0x08074b50 ? 4 : 0;
    if (
      raw.length < base + 12 ||
      dv.getUint32(base, true) !== entry.crc ||
      dv.getUint32(base + 4, true) !== entry.compressedSize ||
      dv.getUint32(base + 8, true) !== entry.size
    )
      throw new Error("ZIP повреждён: описание потока данных");
    descriptorEnd += base + 12;
  }
  return { start, end, descriptorEnd };
}
async function validateRanges(file, parsed, signal) {
  const ranges = [];
  for (const entry of parsed.entries) {
    entry.range = await localData(file, entry, parsed.directoryOffset, signal);
    ranges.push([entry.localOffset, entry.range.descriptorEnd]);
  }
  ranges.sort((a, b) => a[0] - b[0]);
  if (ranges.some((range, index) => index && range[0] < ranges[index - 1][1]))
    throw new Error("ZIP содержит пересекающиеся области файлов");
}

// For large comparisons, let the browser pull just the compressed range with
// backpressure. Fall back before reading, never replay a partially sent entry.
function nativeInflater(file, { start, end }, signal) {
  if (typeof DecompressionStream !== "function") return null;
  const range = file.slice(start, end);
  if (typeof range.stream !== "function") return null;
  let decoder;
  try {
    decoder = new DecompressionStream("deflate-raw");
  } catch {
    return null;
  }
  return range.stream().pipeThrough(decoder, { signal }).getReader();
}
async function readData(file, entry, write, signal, bulk) {
  const reader = bulk && entry.method === 8 &&
    nativeInflater(file, entry.range, signal);
  if (reader) {
    try {
      for (;;) {
        stop(signal);
        const { value, done } = await reader.read();
        if (done) return;
        await write(value);
      }
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }
  const { start, end } = entry.range;
  // Only stored data can use larger reads in the fallback. Keep the bounded
  // inflater input for compressed entries even during a bulk comparison.
  const limit = bulk && entry.method === 0 ? 256 * 1024 : INPUT_CHUNK;
  const chunks = [];
  const inflater =
    entry.method === 8
      ? new Inflate((chunk) => {
          if (chunk.length) chunks.push(chunk);
        })
      : null;
  let offset = start;
  // Feed the inflater a final chunk even for an empty compressed entry.
  do {
    const data = await bytes(
      file,
      offset,
      Math.min(limit, end - offset),
      signal,
    );
    offset += data.length;
    if (inflater) inflater.push(data, offset === end);
    else if (data.length) chunks.push(data);
    for (const chunk of chunks) await write(chunk);
    chunks.length = 0;
  } while (offset < end);
}

// The sink must be provisional until this promise resolves: the final CRC
// and byte count can only be verified after consuming the entire entry.
async function streamEntry(file, entry, write, signal, bulk = false) {
  let entryBytes = 0,
    crc = 0xffffffff;
  stop(signal);
  await readData(
    file,
    entry,
    async (chunk) => {
      stop(signal);
      entryBytes += chunk.length;
      if (entryBytes > entry.size)
        throw new Error("ZIP распаковывается сверх объявленного размера");
      crc = crcUpdate(crc, chunk);
      await write(chunk);
    },
    signal,
    bulk,
  );
  stop(signal);
  if (entryBytes !== entry.size || (crc ^ 0xffffffff) >>> 0 !== entry.crc)
    throw new Error(`ZIP: размер или CRC не совпадает для ${entry.name}`);
}

// Read-only access for inspecting an archive without extracting it to disk.
// Keep offsets private, including when reopening a track saved in IndexedDB.
export async function openArchiveReader(file, { signal, bulk = false } = {}) {
  const parsed = await parseArchive(file, { signal });
  await validateRanges(file, parsed, signal);
  const entries = parsed.entries.filter((entry) => !entry.directory);
  const byName = new Map(entries.map((entry) => [entry.name, entry]));
  return {
    entries: entries.map(({ name, size, crc }) => ({ name, size, crc })),
    async read(name, write, { signal } = {}) {
      const entry = byName.get(name);
      if (!entry) throw new Error("Файл отсутствует в ZIP");
      await streamEntry(file, entry, write, signal, bulk);
    },
  };
}
async function removeOutput(root, path) {
  const { directory, name } = await ensureParentDirectory(root, path);
  await directory.removeEntry(name);
}
export async function extractArchive(
  file,
  root,
  targetDirectory,
  options = {},
) {
  return withLibraryLock(root, () =>
    extractLocked(file, root, targetDirectory, options),
  );
}
async function jsonFile(directory, name, maximum = 16 * 1024 * 1024) {
  let handle;
  try {
    handle = await directory.getFileHandle(name);
  } catch (error) {
    if (error.name === "NotFoundError") return null;
    throw error;
  }
  const file = await handle.getFile();
  if (file.size > maximum)
    throw new Error("Журнал распаковки повреждён: превышен безопасный размер");
  try {
    return JSON.parse(await file.text());
  } catch {
    throw new Error(
      "Журнал распаковки повреждён; выберите новую папку назначения",
    );
  }
}
async function saveJson(directory, name, value) {
  const handle = await directory.getFileHandle(name, { create: true });
  const writable = await handle.createWritable({
    keepExistingData: false,
    mode: "exclusive",
  });
  try {
    await writable.write(new Blob([JSON.stringify(value)]));
    await writable.close();
  } catch (error) {
    await writable.abort().catch(() => {});
    throw error;
  }
}
async function receiptDirectory(root, identity, create = false) {
  try {
    const backups = await root.getDirectoryHandle(".dowlit-backups", {
      create,
    });
    const extractions = await backups.getDirectoryHandle("extractions", {
      create,
    });
    return await extractions.getDirectoryHandle(identity, { create });
  } catch (error) {
    if (!create && error.name === "NotFoundError") return null;
    throw error;
  }
}
async function matchesChecksum(file, entry, signal) {
  if (file.size !== entry.size) return false;
  let crc = 0xffffffff,
    size = 0;
  const reader = file.stream().getReader();
  try {
    while (true) {
      stop(signal);
      const { value, done } = await reader.read();
      if (done) break;
      size += value.length;
      crc = crcUpdate(crc, value);
    }
    return size === entry.size && (crc ^ 0xffffffff) >>> 0 === entry.crc;
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
async function fileAt(root, path) {
  const { directory, name } = await ensureParentDirectory(root, path);
  return (await directory.getFileHandle(name)).getFile();
}
async function extractLocked(
  file,
  root,
  targetDirectory,
  { signal, onProgress, keepArchive = true } = {},
) {
  if (file.name && !/\.zip$/i.test(file.name))
    throw new Error(
      "Распаковка доступна только для файлов .zip. EPUB и FB3 остаются книгами.",
    );
  validateRelativePath(targetDirectory);
  const parsed = await parseArchive(file, { signal }),
    entries = parsed.entries.filter((entry) => !entry.directory);
  const outputs = entries.map((entry, index) => ({
    entry,
    index,
    path: validateRelativePath(`${targetDirectory}/${entry.name}`),
    restored: false,
  }));
  // Identity binds receipts to this archive and exact destination, never just a filename.
  const identityData = JSON.stringify({
    sourceSize: file.size,
    sourceModified: file.lastModified || 0,
    targetDirectory,
    entries: parsed.entries.map(
      ({ name, size, compressedSize, crc, localOffset, directory }) => ({
        name,
        size,
        compressedSize,
        crc,
        localOffset,
        directory,
      }),
    ),
  });
  if (new TextEncoder().encode(identityData).length > 4 * 1024 * 1024)
    throw new Error(
      "Каталог ZIP слишком велик для безопасного журнала восстановления",
    );
  const identity = Array.from(
    new Uint8Array(
      await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(identityData),
      ),
    ),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("");
  let receipts = await receiptDirectory(root, identity),
    manifest = receipts ? await jsonFile(receipts, "manifest.json") : null;
  if (
    manifest &&
    (manifest.schemaVersion !== 1 ||
      manifest.identity !== identity ||
      manifest.identityData !== identityData)
  )
    throw new Error(
      "Журнал распаковки не соответствует архиву; существующие файлы не изменены",
    );
  for (const output of outputs) {
    stop(signal);
    if (!(await pathExists(root, output.path))) continue;
    const record = manifest
      ? await jsonFile(receipts, `${output.index}.json`, 65536)
      : null;
    const owned =
      record &&
      ["writing", "completed"].includes(record.state) &&
      record.path === output.path &&
      record.size === output.entry.size &&
      record.crc === output.entry.crc;
    if (!owned)
      throw new Error(
        `Распаковка не перезаписывает существующие файлы: ${output.path}`,
      );
    const existing = await fileAt(root, output.path);
    if (await matchesChecksum(existing, output.entry, signal)) {
      output.restored = true;
      continue;
    }
    // Native createWritable commits atomically. A crash before close can only leave
    // the empty file reserved by this journal; nonempty mismatches are never touched.
    if (
      record.state === "writing" &&
      existing.size === 0 &&
      output.entry.size > 0
    ) {
      await removeOutput(root, output.path);
      continue;
    }
    throw new Error(
      `Файл из предыдущей распаковки изменился: ${output.path}. Выберите новую папку назначения.`,
    );
  }
  await validateRanges(file, parsed, signal);
  if (!receipts) receipts = await receiptDirectory(root, identity, true);
  manifest = {
    schemaVersion: 1,
    identity,
    identityData,
    state: "staging",
    targetDirectory,
    sourceName: file.name || "",
    totalBytes: parsed.totalBytes,
    files: outputs.map(({ path, entry }) => ({
      path,
      size: entry.size,
      crc: entry.crc,
    })),
    updatedAt: new Date().toISOString(),
  };
  await saveJson(receipts, "manifest.json", manifest);
  const internal = await root.getDirectoryHandle(".dowlit-temp", {
    create: true,
  });
  const operationId = `extract-${identity}`;
  const staging = await internal.getDirectoryHandle(operationId, {
    create: true,
  });
  const newlyCommitted = [];
  let totalWritten = outputs
      .filter((output) => output.restored)
      .reduce((sum, output) => sum + output.entry.size, 0),
    completed = outputs.filter((output) => output.restored).length;
  try {
    for (const { entry, path, restored } of outputs) {
      if (restored) continue;
      stop(signal);
      const { directory, name } = await ensureParentDirectory(
        staging,
        entry.name,
        { create: true },
      );
      const handle = await directory.getFileHandle(name, { create: true });
      const writer = await handle.createWritable({
        keepExistingData: false,
        mode: "exclusive",
      });
      try {
        await streamEntry(
          file,
          entry,
          async (chunk) => {
            totalWritten += chunk.length;
            await writer.write(chunk);
            onProgress?.({
              completed,
              total: outputs.length,
              bytes: totalWritten,
              totalBytes: parsed.totalBytes,
              path,
            });
          },
          signal,
        );
        await writer.close();
        if ((await handle.getFile()).size !== entry.size)
          throw new Error("Не удалось проверить распакованный файл");
      } catch (error) {
        await writer.abort().catch(() => {});
        throw error;
      }
    }
    for (const { path, restored } of outputs)
      if (!restored && (await pathExists(root, path)))
        throw new Error(`Целевой файл появился во время распаковки: ${path}`);
    await saveJson(receipts, "manifest.json", {
      ...manifest,
      state: "committing",
    });
    for (const { entry, path, index, restored } of outputs) {
      if (restored) continue;
      stop(signal);
      const { directory, name } = await ensureParentDirectory(
        staging,
        entry.name,
      );
      const staged = await (await directory.getFileHandle(name)).getFile();
      const record = {
        state: "writing",
        path,
        size: entry.size,
        crc: entry.crc,
        startedAt: new Date().toISOString(),
      };
      await saveJson(receipts, `${index}.json`, record);
      await writeFileSafely(root, path, staged, {
        backup: false,
        overwrite: false,
        signal,
        alreadyLocked: true,
      });
      newlyCommitted.push({ path, entry });
      completed++;
      await saveJson(receipts, `${index}.json`, {
        ...record,
        state: "completed",
        completedAt: new Date().toISOString(),
      });
      onProgress?.({
        completed,
        total: outputs.length,
        bytes: totalWritten,
        totalBytes: parsed.totalBytes,
        path,
      });
    }
    await saveJson(receipts, "manifest.json", {
      ...manifest,
      state: "completed",
      completedAt: new Date().toISOString(),
    });
    onProgress?.({
      completed: outputs.length,
      total: outputs.length,
      bytes: totalWritten,
      totalBytes: parsed.totalBytes,
      path: targetDirectory,
    });
    return {
      files: outputs.map(({ path, entry }) => ({ path, size: entry.size })),
      totalBytes: totalWritten,
    };
  } catch (error) {
    for (const { path, entry } of newlyCommitted.reverse()) {
      try {
        if (await matchesChecksum(await fileAt(root, path), entry))
          await removeOutput(root, path);
      } catch {}
    }
    await saveJson(receipts, "manifest.json", {
      ...manifest,
      state: "interrupted",
      error: String(error.message || error),
    }).catch(() => {});
    throw error;
  } finally {
    await internal
      .removeEntry(operationId, { recursive: true })
      .catch(() => {});
    void keepArchive;
  }
}
