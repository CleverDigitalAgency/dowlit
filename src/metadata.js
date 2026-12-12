import {
  FIELDS,
  BOOK_FIELDS,
  emptyFields,
  validateChanges,
} from "./metadata-common.js";
import { parseMp3, writeMp3 } from "./metadata-id3.js";
import { parseMp4, writeMp4 } from "./metadata-mp4.js";
import { parseEpub, writeEpub, parseFb2, writeFb2 } from "./metadata-xml.js";

export function detectMetadataFormat(filename) {
  const extension = String(filename || "")
    .split(".")
    .pop()
    .toLowerCase();
  return extension === "mp3"
    ? "mp3"
    : ["m4b", "m4a", "mp4"].includes(extension)
      ? "m4b"
      : ["epub", "fb2"].includes(extension)
        ? extension
        : null;
}
const readers = {
  mp3: parseMp3,
  m4b: parseMp4,
  epub: parseEpub,
  fb2: parseFb2,
};
const writers = {
  mp3: writeMp3,
  m4b: writeMp4,
  epub: writeEpub,
  fb2: writeFb2,
};
function input(source, options) {
  const format = detectMetadataFormat(options.filename || source?.name);
  const file = source instanceof Uint8Array ? new Blob([source]) : source;
  if (
    !file ||
    typeof file.slice !== "function" ||
    typeof file.arrayBuffer !== "function"
  )
    throw new Error("Ожидается локальный File, Blob или Uint8Array");
  return { file, format };
}
export async function readMetadata(source, options = {}) {
  const { file, format } = input(source, options);
  if (!format)
    return {
      format: null,
      supported: false,
      editable: false,
      fields: emptyFields(),
      editableFields: [],
      warnings: [
        "Встроенные теги этого формата пока доступны только для чтения внешними программами",
      ],
    };
  try {
    const parsed = await readers[format](file);
    return {
      format,
      supported: true,
      editable: parsed.editable,
      fields: parsed.fields,
      ...(parsed.cover ? { cover: parsed.cover } : {}),
      warnings: parsed.warnings,
      editableFields: parsed.editable
        ? [...(format === "mp3" || format === "m4b" ? FIELDS : BOOK_FIELDS)]
        : [],
    };
  } catch (error) {
    return {
      format,
      supported: true,
      editable: false,
      fields: emptyFields(),
      editableFields: [],
      warnings: [error.message],
    };
  }
}
export async function writeMetadata(source, changes, options = {}) {
  const { file, format } = input(source, options);
  if (!format)
    throw new Error(
      "Редактирование встроенных тегов этого формата не поддерживается",
    );
  validateChanges(
    changes,
    format === "mp3" || format === "m4b" ? FIELDS : BOOK_FIELDS,
  );
  if (!Object.keys(changes).length) return file;
  return writers[format](file, changes);
}
