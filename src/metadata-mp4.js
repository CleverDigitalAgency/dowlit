// Relocate only moov; absolute chunk offsets and all mdat/chapter bytes stay put.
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
  utf8,
} from "./metadata-common.js";
const TYPES = {
  title: "©nam",
  artist: "©ART",
  album: "©alb",
  albumArtist: "aART",
  composer: "©wrt",
  genre: "©gen",
  year: "©day",
  comment: "©cmt",
  track: "trkn",
  disc: "disk",
};
const FREEFORM = {
  narrator: "NARRATOR",
  language: "LANGUAGE",
  series: "SERIES",
  seriesIndex: "SERIES-PART",
};
const CONTAINERS = new Set([
  "moov",
  "trak",
  "mdia",
  "minf",
  "stbl",
  "udta",
  "edts",
  "dinf",
  "tref",
]);

export function mp4Box(type, ...parts) {
  const body = concat(...parts);
  if (type.length !== 4 || body.length + 8 > 0xffffffff)
    throw new Error("Слишком большой блок MP4");
  return concat(uint32(body.length + 8), asciiBytes(type), body);
}
export function atoms(bytes, start = 0, end = bytes.length) {
  const result = [];
  for (let offset = start; offset < end;) {
    if (offset + 8 > end) throw new Error("Повреждённый заголовок MP4");
    const originalSize = read32(bytes, offset),
      type = ascii(bytes, offset + 4, offset + 8);
    let size = originalSize,
      header = 8;
    if (size === 1) {
      if (offset + 16 > end) throw new Error("Обрезанный 64-битный блок MP4");
      const large = new DataView(
        bytes.buffer,
        bytes.byteOffset + offset + 8,
        8,
      ).getBigUint64(0);
      if (large > BigInt(Number.MAX_SAFE_INTEGER))
        throw new Error("Размер MP4 превышает безопасный диапазон");
      size = Number(large);
      header = 16;
    } else if (size === 0) size = end - offset;
    if (size < header || offset + size > end)
      throw new Error("Повреждённый размер блока MP4");
    result.push({
      type,
      start: offset,
      end: offset + size,
      size,
      header,
      originalSize,
      raw: bytes.subarray(offset, offset + size),
      body: bytes.subarray(offset + header, offset + size),
    });
    if (result.length > 100000) throw new Error("Слишком много блоков MP4");
    offset += size;
  }
  return result;
}
function children(atom, prefix = 0) {
  return atoms(atom.body, prefix);
}
function one(list, type) {
  const values = list.filter((atom) => atom.type === type);
  if (values.length > 1)
    throw new Error(
      `Несколько блоков ${type}: безопасное редактирование не поддерживается`,
    );
  return values[0];
}
function scanSafety(atom, depth = 0) {
  if (depth > 16) throw new Error("Слишком глубокая структура MP4");
  if (
    ["cmov", "mvex", "sinf", "encv", "enca", "drms", "drmi", "pssh"].includes(
      atom.type,
    )
  )
    throw new Error(
      "Сжатый, фрагментированный или защищённый MP4 доступен только для чтения",
    );
  if (CONTAINERS.has(atom.type))
    for (const child of children(atom)) scanSafety(child, depth + 1);
  if (atom.type === "stsd") {
    if (atom.body.length < 8) throw new Error("Повреждённый stsd MP4");
    for (const sample of atoms(atom.body, 8))
      if (["enca", "encv", "drms", "drmi"].includes(sample.type))
        throw new Error("Защищённые аудиоданные MP4 нельзя редактировать");
  }
}
export async function topAtoms(file, limit = 100000) {
  const result = [];
  for (let offset = 0; offset < file.size;) {
    const head = new Uint8Array(
      await file.slice(offset, offset + 16).arrayBuffer(),
    );
    if (head.length < 8) throw new Error("Обрезанный MP4");
    const originalSize = read32(head, 0),
      type = ascii(head, 4, 8);
    let size = originalSize,
      header = 8;
    if (size === 1) {
      if (head.length < 16) throw new Error("Обрезанный MP4");
      const big = new DataView(head.buffer).getBigUint64(8);
      if (big > BigInt(Number.MAX_SAFE_INTEGER))
        throw new Error("Слишком большой MP4");
      size = Number(big);
      header = 16;
    } else if (!size) size = file.size - offset;
    if (size < header || offset + size > file.size)
      throw new Error("Повреждённый размер MP4");
    if (["moof", "mfra", "sidx", "ssix", "pssh"].includes(type))
      throw new Error(
        "Фрагментированный или защищённый MP4 доступен только для чтения",
      );
    result.push({
      type,
      start: offset,
      end: offset + size,
      size,
      header,
      originalSize,
    });
    if (result.length > limit) throw new Error("Слишком много блоков MP4");
    offset += size;
  }
  return result;
}
function dataPayload(atom) {
  const data = children(atom).find((item) => item.type === "data");
  if (!data || data.body.length < 8) return null;
  return {
    type: read32(data.body, 0) & 0xffffff,
    bytes: data.body.subarray(8),
  };
}
function freeformName(atom) {
  if (atom.type !== "----") return null;
  const list = children(atom),
    mean = list.find((item) => item.type === "mean"),
    name = list.find((item) => item.type === "name");
  if (
    !mean ||
    !name ||
    new TextDecoder().decode(mean.body.subarray(4)) !== "com.apple.iTunes"
  )
    return null;
  return new TextDecoder().decode(name.body.subarray(4));
}
function freeformKey(entry) {
  const name = freeformName(entry);
  if (!name) return;
  if (isNarratorTag(name)) return "narrator";
  return Object.keys(FREEFORM).find(
    (key) => FREEFORM[key] === name.toUpperCase(),
  );
}
function decodeString(data) {
  if (!data) return "";
  if (data.type !== 1 && data.type !== 2) return "";
  return new TextDecoder(data.type === 2 ? "utf-16be" : "utf-8")
    .decode(data.bytes)
    .replace(/\0+$/g, "");
}
function numberText(data) {
  if (!data || data.bytes.length < 6) return "";
  const view = new DataView(
    data.bytes.buffer,
    data.bytes.byteOffset,
    data.bytes.byteLength,
  );
  const value = view.getUint16(2),
    total = view.getUint16(4);
  return value ? `${value}${total ? `/${total}` : ""}` : "";
}
function metadataPath(moov) {
  const moovChildren = children(moov),
    udta = one(moovChildren, "udta");
  const directMeta = one(moovChildren, "meta");
  const udtaChildren = udta ? children(udta) : [];
  const nestedMeta = one(udtaChildren, "meta");
  if (directMeta && nestedMeta)
    throw new Error("Несколько систем метаданных MP4: изменение отключено");
  const meta = nestedMeta || directMeta;
  let metaChildren = [],
    ilst;
  if (meta) {
    if (meta.body.length < 4 || read32(meta.body, 0) !== 0)
      throw new Error("Неизвестная версия блока meta MP4");
    metaChildren = children(meta, 4);
    if (metaChildren.some((atom) => atom.type === "keys"))
      throw new Error(
        "Метаданные MP4 с индексированными ключами mdta пока доступны только для чтения",
      );
    ilst = one(metaChildren, "ilst");
  }
  return {
    moovChildren,
    udta,
    udtaChildren,
    meta,
    metaChildren,
    ilst,
    direct: !!directMeta,
  };
}

export async function parseMp4(file) {
  const top = await topAtoms(file),
    moovInfo = one(top, "moov");
  if (
    !top.some((atom) => atom.type === "ftyp") ||
    !top.some((atom) => atom.type === "mdat") ||
    !moovInfo
  )
    throw new Error("Не найден обычный аудиоконтейнер MP4 (ftyp/moov/mdat)");
  if (moovInfo.size > MAX_TAG)
    throw new Error("Блок метаданных MP4 превышает 64 МБ");
  const bytes = new Uint8Array(
    await file.slice(moovInfo.start, moovInfo.end).arrayBuffer(),
  );
  const moov = atoms(bytes)[0];
  scanSafety(moov);
  const path = metadataPath(moov),
    entries = path.ilst ? children(path.ilst) : [];
  const fields = emptyFields(FIELDS),
    narrators = new Set();
  let cover;
  for (const entry of entries) {
    const data = dataPayload(entry);
    if (!data) continue;
    const key = Object.keys(TYPES).find((key) => TYPES[key] === entry.type);
    if (key)
      fields[key] =
        key === "track" || key === "disc"
          ? numberText(data)
          : decodeString(data);
    const freeKey = freeformKey(entry);
    if (freeKey) {
      const decoded = decodeString(data);
      if (freeKey === "narrator") {
        if (decoded) narrators.add(decoded);
      } else fields[freeKey] = decoded;
    }
    if (entry.type === "covr" && [13, 14].includes(data.type))
      cover = {
        data: data.bytes.slice(),
        mime: data.type === 14 ? "image/png" : "image/jpeg",
      };
    if (entry.type === "gnre" && !fields.genre && data.bytes.length >= 2)
      fields.genre = String(
        new DataView(
          data.bytes.buffer,
          data.bytes.byteOffset,
          data.bytes.byteLength,
        ).getUint16(data.bytes.length - 2),
      );
  }
  fields.narrator = [...narrators].join("; ");
  return {
    fields,
    cover,
    warnings: [],
    editable: true,
    top,
    moovInfo,
    moov,
    path,
    entries,
  };
}
function dataBox(bytes, type = 1) {
  return mp4Box("data", uint32(type), new Uint8Array(4), bytes);
}
function itemBox(type, value) {
  if (type !== "trkn" && type !== "disk")
    return mp4Box(type, dataBox(utf8.encode(value)));
  const match = /^(\d{1,5})(?:\/(\d{1,5}))?$/.exec(value.trim());
  if (!match || Number(match[1]) > 65535 || Number(match[2] || 0) > 65535)
    throw new Error(
      "Номер дорожки/диска: целое число или номер/всего, максимум 65535",
    );
  const bytes = new Uint8Array(8),
    view = new DataView(bytes.buffer);
  view.setUint16(2, Number(match[1]));
  view.setUint16(4, Number(match[2] || 0));
  return mp4Box(type, dataBox(bytes, 0));
}
function freeformBox(name, value) {
  return mp4Box(
    "----",
    mp4Box("mean", new Uint8Array(4), utf8.encode("com.apple.iTunes")),
    mp4Box("name", new Uint8Array(4), utf8.encode(name)),
    dataBox(utf8.encode(value)),
  );
}
function replaceChild(list, original, replacement) {
  return original
    ? list.map((atom) => (atom === original ? replacement : atom.raw))
    : [...list.map((atom) => atom.raw), replacement];
}

export async function writeMp4(file, changes) {
  const parsed = await parseMp4(file),
    kept = [];
  for (const entry of parsed.entries) {
    const key = Object.keys(TYPES).find((key) => TYPES[key] === entry.type);
    const freeKey = freeformKey(entry);
    if (
      (key && Object.hasOwn(changes, key)) ||
      (freeKey && Object.hasOwn(changes, freeKey)) ||
      (entry.type === "covr" && Object.hasOwn(changes, "cover")) ||
      (entry.type === "gnre" && Object.hasOwn(changes, "genre"))
    )
      continue;
    kept.push(entry.raw);
  }
  for (const [key, type] of Object.entries(TYPES))
    if (changes[key]) kept.push(itemBox(type, changes[key]));
  for (const [key, name] of Object.entries(FREEFORM))
    if (changes[key]) kept.push(freeformBox(name, changes[key]));
  if (changes.cover)
    kept.push(
      mp4Box(
        "covr",
        dataBox(
          changes.cover.data,
          changes.cover.mime === "image/png" ? 14 : 13,
        ),
      ),
    );
  const ilst = mp4Box("ilst", ...kept),
    path = parsed.path;
  let metaChildren = replaceChild(path.metaChildren, path.ilst, ilst);
  if (!path.meta)
    metaChildren = [
      mp4Box(
        "hdlr",
        new Uint8Array(8),
        asciiBytes("mdir"),
        asciiBytes("appl"),
        new Uint8Array(9),
      ),
      ...metaChildren,
    ];
  const meta = mp4Box("meta", new Uint8Array(4), ...metaChildren);
  const replacement = path.direct
    ? meta
    : mp4Box("udta", ...replaceChild(path.udtaChildren, path.meta, meta));
  const moov = mp4Box(
    "moov",
    ...replaceChild(
      path.moovChildren,
      path.direct ? path.meta : path.udta,
      replacement,
    ),
  );
  if (moov.length > MAX_TAG)
    throw new Error("Итоговые метаданные MP4 превышают 64 МБ");
  // A trailing moov can be replaced in place without changing any media offsets.
  if (parsed.moovInfo.end === file.size)
    return new Blob([file.slice(0, parsed.moovInfo.start), moov], {
      type: file.type || "audio/mp4",
    });
  const pieces = [];
  for (const atom of parsed.top) {
    if (atom.type === "moov") {
      // Same size as original; keep every subsequent mdat/stco/co64 offset valid.
      pieces.push(mp4Box("free", new Uint8Array(atom.size - 8)));
    } else if (!atom.originalSize) {
      if (atom.size > 0xffffffff)
        throw new Error(
          "MP4 с неограниченным mdat больше 4 ГБ нельзя безопасно дописать",
        );
      pieces.push(uint32(atom.size), file.slice(atom.start + 4, atom.end));
    } else pieces.push(file.slice(atom.start, atom.end));
  }
  pieces.push(moov);
  return new Blob(pieces, { type: file.type || "audio/mp4" });
}
