import { openArchiveReader } from "./archive.js";
import { compareMp3Archive, writeMp3Entry } from "./mp3-quality.js";

// Hold at most one decompressed chapter. An entry is accepted only after
// writeMp3Entry verified the ZIP member's name, length and checksum.
export async function extractMp3Blob(
  archive,
  track,
  { signal, onProgress } = {},
) {
  const chunks = [];
  let bytes = 0;
  await writeMp3Entry(
    archive,
    track,
    (chunk) => {
      chunks.push(new Blob([chunk]));
      bytes += chunk.length;
      return onProgress?.({ bytes, totalBytes: track.size });
    },
    { signal },
  );
  signal?.throwIfAborted();
  return new Blob(chunks, { type: "audio/mpeg" });
}

export function mp3Folder(tracks) {
  return tracks.every((t) => t.constant && t.bitrate === tracks[0].bitrate)
    ? "mp3-" + tracks[0].bitrate
    : "mp3-vbr";
}

export async function inspectZipTracks(archive, options = {}) {
  const result = await compareMp3Archive(archive, [], options);
  if (!result.useArchive) return result;
  const { tracks } = result;
  const reader = await openArchiveReader(archive, options);
  // A PDF, bonus material or an unidentified file must not disappear when
  // discarding the temporary archive. Leave such an original for review.
  if (reader.entries.length !== tracks.length)
    return { useArchive: false, reason: "В ZIP есть другие файлы помимо MP3" };
  if (options.requireOrder && tracks.length > 1) {
    const numbers = tracks.map(({ name }) =>
      Number(
        /^(?:(?:часть|глава|трек|part|chapter|track)[ ._-]*)?(\d{1,6})(?=\D|$)/iu.exec(
          name.split("/").pop(),
        )?.[1],
      ),
    );
    if (
      ![0, 1].includes(numbers[0]) ||
      !numbers.every((n, i) => n === numbers[0] + i)
    )
      return {
        useArchive: false,
        reason: "Не удалось подтвердить порядок и полноту дорожек в ZIP",
      };
  }
  return { ...result, outputFormat: mp3Folder(tracks) };
}

export function extractedKey(job, track) {
  const fileKey = job.fileKey + ":extracted:" + track;
  return {
    fileKey,
    key: [job.accountId, job.bookId, fileKey, "folder", job.folderRootId].join(
      ":",
    ),
  };
}
