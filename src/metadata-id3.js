// ID3v2.3/v2.4 and legacy ID3v1. MPEG bytes remain Blob slices.
import {
  MAX_TAG,
  FIELDS,
  emptyFields,
  isNarratorTag,
  concat,
  ascii,
  asciiBytes,
  uint32,
  read32,
  syncSafe,
  readSyncSafe,
  utf8,
} from "./metadata-common.js";
const TEXT = {
  title: "TIT2",
  artist: "TPE1",
  album: "TALB",
  albumArtist: "TPE2",
  composer: "TCOM",
  genre: "TCON",
  track: "TRCK",
  disc: "TPOS",
  language: "TLAN",
};

function deunsync(bytes) {
  // Keep a bounded byte buffer even for a large embedded cover.
  const result = new Uint8Array(bytes.length);
  let count = 0;
  for (let i = 0; i < bytes.length; i++) {
    result[count++] = bytes[i];
    if (bytes[i] === 255 && bytes[i + 1] === 0) i++;
  }
  return result.subarray(0, count);
}
function textDecode(bytes, encoding, previousText) {
  const hasBom =
    (bytes[0] === 254 && bytes[1] === 255) ||
    (bytes[0] === 255 && bytes[1] === 254);
  const bom = hasBom ? bytes : previousText || bytes;
  const charset =
    encoding === 0
      ? "windows-1252"
      : encoding === 1
        ? bom[0] === 254 && bom[1] === 255
          ? "utf-16be"
          : "utf-16le"
        : encoding === 2
          ? "utf-16be"
          : encoding === 3
            ? "utf-8"
            : null;
  if (!charset) throw new Error("Неизвестная кодировка текста ID3");
  return new TextDecoder(charset)
    .decode(bytes)
    .replace(/\0+$/g, "")
    .replace(/\0/g, "; ");
}
function splitText(bytes, encoding, start = 0) {
  const wide = encoding === 1 || encoding === 2;
  let end = start;
  while (end < bytes.length) {
    if (bytes[end] === 0 && (!wide || bytes[end + 1] === 0))
      return [bytes.subarray(start, end), bytes.subarray(end + (wide ? 2 : 1))];
    end += wide ? 2 : 1;
  }
  return [bytes.subarray(start), new Uint8Array()];
}
function encodedText(value, version, terminated = false) {
  if (version === 4)
    return concat(
      Uint8Array.of(3),
      utf8.encode(value),
      terminated ? Uint8Array.of(0) : new Uint8Array(),
    );
  const bytes = new Uint8Array(2 + value.length * 2 + (terminated ? 2 : 0));
  bytes.set([255, 254]);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < value.length; i++)
    view.setUint16(2 + i * 2, value.charCodeAt(i), true);
  return concat(Uint8Array.of(1), bytes);
}
function frame(id, payload, version) {
  return concat(
    asciiBytes(id),
    version === 4 ? syncSafe(payload.length) : uint32(payload.length),
    new Uint8Array(2),
    payload,
  );
}

function legacyLayout(bytes) {
  // ID3v1.1 uses the last two comment bytes for a separator and a track.
  const hasTrack = bytes[125] === 0 && bytes[126] !== 0;
  return [
    ["title", 3, 33],
    ["artist", 33, 63],
    ["album", 63, 93],
    ["year", 93, 97],
    ["comment", 97, hasTrack ? 125 : 127],
    ...(hasTrack ? [["track", 126, 127]] : []),
    ["genre", 127, 128],
  ];
}

function legacyTag(tail) {
  if (tail.length < 132) return null;
  const bytes = tail.slice(-128);
  if (ascii(bytes, 0, 3) !== "TAG") return null;
  // A marker in binary audio is not enough to justify editing its last bytes.
  for (const [key, start, end] of legacyLayout(bytes)) {
    if (key === "track" || key === "genre") continue;
    if (
      bytes
        .subarray(start, end)
        .some((byte) => byte > 0 && byte < 32 && ![9, 10, 13].includes(byte))
    )
      return null;
  }
  return bytes;
}

function clearLegacy(bytes, changes) {
  if (!bytes) return null;
  const layout = legacyLayout(bytes);
  const clear = layout.filter(([key]) => changes[key] === "");
  if (!clear.length) return null;
  if (clear.length === layout.length) return new Uint8Array();
  for (const [key, start, end] of clear)
    bytes.fill(key === "genre" ? 255 : 0, start, end);
  return bytes;
}

function userTextField(name) {
  if (isNarratorTag(name)) return "narrator";
  if (/^series$/i.test(name)) return "series";
  if (/^(seriesnumber|series[-_ ]?(index|part))$/i.test(name))
    return "seriesIndex";
}

export async function parseMp3(file) {
  const head = new Uint8Array(await file.slice(0, 10).arrayBuffer());
  const fields = emptyFields(FIELDS),
    narrators = new Set(),
    warnings = [],
    frames = [];
  let version = 4,
    end = 0,
    editable = true,
    cover;
  if (ascii(head, 0, 3) === "ID3") {
    version = head[3];
    if (![3, 4].includes(version))
      throw new Error(
        `ID3v2.${version} доступен только для чтения другим редактором; поддерживаются ID3v2.3 и 2.4`,
      );
    const flags = head[5],
      size = readSyncSafe(head, 6);
    if (flags & (version === 3 ? 0x1f : 0x0f))
      throw new Error(
        "Неизвестные флаги ID3: безопасное редактирование невозможно",
      );
    end = 10 + size + (version === 4 && flags & 0x10 ? 10 : 0);
    if (size > MAX_TAG || end > file.size)
      throw new Error(
        "Повреждённый или слишком большой тег ID3 (максимум 64 МБ)",
      );
    let body = new Uint8Array(await file.slice(10, 10 + size).arrayBuffer());
    if (version === 3 && flags & 0x80) body = deunsync(body);
    if (version === 4 && flags & 0x80) {
      editable = false;
      warnings.push(
        "ID3v2.4 с глобальной рассинхронизацией пока доступен только для чтения",
      );
    }
    if (version === 4 && flags & 0x10) {
      const footer = new Uint8Array(
        await file.slice(10 + size, end).arrayBuffer(),
      );
      if (
        ascii(footer, 0, 3) !== "3DI" ||
        footer[3] !== 4 ||
        readSyncSafe(footer, 6) !== size
      )
        throw new Error("Повреждённый завершающий блок ID3");
    }
    let offset = 0;
    if (flags & 0x40) {
      offset = version === 4 ? readSyncSafe(body, 0) : read32(body, 0) + 4;
      if (offset < (version === 4 ? 6 : 10) || offset > body.length)
        throw new Error("Повреждённый расширенный заголовок ID3");
      if (version === 4 && body[5] & 0x40) {
        editable = false;
        warnings.push(
          "Составной ID3 update-тег нельзя безопасно редактировать",
        );
      }
      warnings.push(
        "При записи необязательный расширенный заголовок ID3 (CRC и ограничения) будет удалён; кадры сохранятся",
      );
    }
    while (offset < body.length) {
      if (body[offset] === 0) {
        if (body.subarray(offset).some((value) => value !== 0))
          throw new Error("Неизвестные данные после кадров ID3");
        break;
      }
      if (offset + 10 > body.length) throw new Error("Обрезанный кадр ID3");
      const id = ascii(body, offset, offset + 4);
      if (!/^[A-Z0-9]{4}$/.test(id))
        throw new Error("Некорректный идентификатор кадра ID3");
      const length =
        version === 4
          ? readSyncSafe(body, offset + 4)
          : read32(body, offset + 4);
      if (!length || offset + 10 + length > body.length)
        throw new Error("Повреждённый размер кадра ID3");
      const status = body[offset + 8],
        format = body[offset + 9];
      if (
        status & (version === 3 ? 0x1f : 0x8f) ||
        format & (version === 3 ? 0x1f : 0xb0)
      )
        throw new Error("Неизвестные флаги кадра ID3");
      let data = body.subarray(offset + 10, offset + 10 + length);
      const encoded = version === 3 ? !!(format & 0xc0) : !!(format & 0x0c);
      if (encoded) {
        editable = false;
        warnings.push("Сжатые или зашифрованные кадры ID3 не изменяются");
      }
      if (version === 4 && (format & 2 || flags & 0x80)) data = deunsync(data);
      if (!encoded) {
        if (
          (version === 3 && format & 0x20) ||
          (version === 4 && format & 0x40)
        )
          data = data.subarray(1);
        if (version === 4 && format & 1) {
          readSyncSafe(data, 0);
          data = data.subarray(4);
        }
      }
      const record = {
        id,
        raw: body.slice(offset, offset + 10 + length),
        data,
        encoded,
        description: null,
      };
      frames.push(record);
      if (["SEEK", "ASPI", "RBUF", "CHAP"].includes(id)) {
        editable = false;
        warnings.push(
          "ID3 содержит главы или абсолютные ссылки на аудио; для сохранения их смещений требуется специализированный редактор",
        );
      }
      if (!encoded && data.length) {
        try {
          const key = Object.keys(TEXT).find((key) => TEXT[key] === id);
          if (key) fields[key] = textDecode(data.subarray(1), data[0]);
          else if (id === "TDRC" || id === "TYER")
            fields.year = textDecode(data.subarray(1), data[0]);
          else if (id === "COMM" && data.length >= 4) {
            const [description, value] = splitText(data, data[0], 4);
            record.description = textDecode(description, data[0]);
            if (!record.description || !fields.comment)
              fields.comment = textDecode(value, data[0], description);
          } else if (id === "TXXX") {
            const [description, value] = splitText(data, data[0], 1);
            record.description = textDecode(description, data[0]);
            record.userField = userTextField(record.description);
            if (record.userField) {
              const decoded = textDecode(value, data[0], description);
              if (record.userField === "narrator") {
                if (decoded) narrators.add(decoded);
              } else fields[record.userField] = decoded;
            }
          } else if (id === "APIC") {
            const mimeEnd = data.indexOf(0, 1);
            if (mimeEnd < 1 || mimeEnd + 2 >= data.length)
              throw new Error("Повреждённый APIC");
            const mime = ascii(data, 1, mimeEnd),
              type = data[mimeEnd + 1];
            const [, image] = splitText(data, data[0], mimeEnd + 2);
            record.pictureType = type;
            if ((!cover || type === 3) && image.length)
              cover = { data: image.slice(), mime };
          }
        } catch {
          editable = false;
          warnings.push(`Не удалось безопасно прочитать кадр ${id}`);
        }
      }
      offset += 10 + length;
    }
  }
  if (end >= file.size) throw new Error("В MP3 отсутствуют аудиоданные");
  const audioHead = new Uint8Array(
    await file.slice(end, end + 4).arrayBuffer(),
  );
  if (
    audioHead.length < 4 ||
    audioHead[0] !== 255 ||
    (audioHead[1] & 0xe0) !== 0xe0 ||
    (audioHead[1] & 6) === 0 ||
    (audioHead[1] & 0x18) === 8
  )
    throw new Error("После тегов не найден заголовок MPEG-аудио");
  const tail = new Uint8Array(
    await file.slice(Math.max(end, file.size - 138)).arrayBuffer(),
  );
  if (
    ascii(tail, Math.max(0, tail.length - 10), Math.max(0, tail.length - 7)) ===
      "3DI" ||
    (tail.length >= 138 && ascii(tail, 0, 3) === "3DI")
  ) {
    editable = false;
    warnings.push(
      "Файл содержит дополнительный завершающий ID3-тег; редактирование отключено",
    );
  }
  fields.narrator = [...narrators].join("; ");
  const legacy = legacyTag(tail);
  if (!end && legacy) {
    for (const [key, start, stop] of legacyLayout(legacy)) {
      if (key === "track") fields.track = String(legacy[start]);
      else if (key === "genre") {
        if (legacy[start] !== 255) fields.genre = String(legacy[start]);
      } else fields[key] = textDecode(legacy.subarray(start, stop), 0).trim();
    }
  }
  return {
    legacy,
    fields,
    cover,
    warnings: [...new Set(warnings)],
    editable,
    version,
    end,
    frames,
  };
}

export async function writeMp3(file, changes, { legacyPlayers = false } = {}) {
  const tag = await parseMp3(file);
  if (!tag.editable) throw new Error(tag.warnings.join(". "));
  // Older stereo players commonly support v2.3 with a UTF-16 BOM. Never
  // convert an existing v2.4 header: its private frames use different flags.
  if (!tag.end && legacyPlayers) tag.version = 3;
  // Only explicit clears reach the old tail. When adding ID3v2 for the
  // first time, copy existing values so new readers still see all fields.
  const legacy = clearLegacy(tag.legacy, changes);
  if (!tag.end && tag.legacy) changes = { ...tag.fields, ...changes };
  const replacements = new Map();
  for (const [key, id] of Object.entries(TEXT))
    if (Object.hasOwn(changes, key))
      replacements.set(
        id,
        changes[key]
          ? [frame(id, encodedText(changes[key], tag.version), tag.version)]
          : [],
      );
  if (Object.hasOwn(changes, "year")) {
    replacements.set("TYER", []);
    replacements.set("TDRC", []);
    const id = tag.version === 3 ? "TYER" : "TDRC";
    if (changes.year)
      replacements.set(id, [
        frame(id, encodedText(changes.year, tag.version), tag.version),
      ]);
  }
  const output = [];
  for (const record of tag.frames) {
    if (replacements.has(record.id)) continue;
    if (record.id === "COMM" && Object.hasOwn(changes, "comment")) continue;
    if (record.userField && Object.hasOwn(changes, record.userField)) continue;
    if (
      record.id === "APIC" &&
      Object.hasOwn(changes, "cover") &&
      (changes.cover === null || record.pictureType === 3)
    )
      continue;
    output.push(record.raw);
  }
  for (const records of replacements.values()) output.push(...records);
  if (changes.comment) {
    const value = encodedText(changes.comment, tag.version),
      description = encodedText("", tag.version, true);
    output.push(
      frame(
        "COMM",
        concat(
          value.subarray(0, 1),
          asciiBytes("eng"),
          description.subarray(1),
          value.subarray(1),
        ),
        tag.version,
      ),
    );
  }
  for (const [key, description] of [
    ["narrator", "NARRATOR"],
    ["series", "SERIES"],
    ["seriesIndex", "SERIESNUMBER"],
  ])
    if (changes[key]) {
      const name = encodedText(description, tag.version, true),
        value = encodedText(changes[key], tag.version);
      output.push(frame("TXXX", concat(name, value.subarray(1)), tag.version));
    }
  if (changes.cover) {
    const description = encodedText("", tag.version, true);
    output.push(
      frame(
        "APIC",
        concat(
          description.subarray(0, 1),
          asciiBytes(changes.cover.mime),
          Uint8Array.of(0, 3),
          description.subarray(1),
          changes.cover.data,
        ),
        tag.version,
      ),
    );
  }
  const body = concat(...output, new Uint8Array(1024));
  if (body.length > MAX_TAG) throw new Error("Итоговый тег превышает 64 МБ");
  const header = concat(
    asciiBytes("ID3"),
    Uint8Array.of(tag.version, 0, 0),
    syncSafe(body.length),
  );
  const payload = legacy
    ? [file.slice(tag.end, file.size - 128), legacy]
    : [file.slice(tag.end)];
  return new Blob([header, body, ...payload], {
    type: file.type || "audio/mpeg",
  });
}
