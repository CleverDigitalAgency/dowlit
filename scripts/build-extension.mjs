#!/usr/bin/env node
// Dependency-free deterministic ZIP: fixed timestamps, stable order, STORE method.
// Only explicit extension assets can enter the distribution.
import {
  readFileSync,
  writeFileSync,
  mkdirSync,
  rmSync,
  copyFileSync,
  existsSync,
  lstatSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const files = [
  "manifest.json",
  "LICENSE",
  "PRIVACY.md",
  "icons/icon16.png",
  "icons/icon48.png",
  "icons/icon128.png",
  "src/api.js",
  "src/core.js",
  "src/manifest-paths.js",
  "src/library-migration.js",
  "src/import-quality.js",
  "src/mp3-quality.js",
  "src/download-tags.js",
  "src/download-mime.js",
  "src/download-validation.js",
  "src/chapter-name.js",
  "src/audio-delivery.js",
  "src/cover-source.js",
  "src/db.js",
  "src/queue.js",
  "src/download-cards.js",
  "src/download-groups.js",
  "src/download-router.js",
  "src/folder-downloads.js",
  "src/html-from-archive.js",
  "src/sync.js",
  "src/background.js",
  "src/library.html",
  "src/library.css",
  "src/library.js",
  "src/popup.html",
  "src/popup.js",
  "src/demo.js",
  "src/cleanup-folders.js",
  "src/cleanup-ui.js",
  "src/library-cleanup.js",
  "src/receipt-cleanup.js",
  "src/receipt-recovery.js",
  "src/cleanup-history.js",
  "src/portable-journal.js",
  "src/local-files.js",
  "src/archive.js",
  "src/local.html",
  "src/local.css",
  "src/local.js",
  "src/local-book-rows.js",
  "src/optimizer.js",
  "src/optimizer-snapshot.js",
  "src/optimizer-resume.js",
  "src/zip-tracks.js",
  "src/mp3-health.js",
  "src/optimizer-identities.js",
  "src/optimizer-links.js",
  "src/optimizer-health.js",
  "src/optimizer-zip.js",
  "src/optimizer-names.js",
  "src/optimizer-write.js",
  "src/optimizer-ui.js",
  "src/optimizer.css",
  "src/local-device.js",
  "src/local-device.css",
  "src/originals-ui.js",
  "src/theme.js",
  "src/listening.js",
  "src/listening.css",
  "src/player.html",
  "src/player.css",
  "src/player.js",
  "src/player-state.js",
  "src/audio-batch.js",
  "src/audio-batch-ui.js",
  "src/audio-batch.css",
  "src/audio-catalog.js",
  "src/audio-index.js",
  "src/portable-client.js",
  "src/portable-downloads.js",
  "src/portable-profile.js",
  "src/portable-snapshot.js",
  "src/portable-ui.js",
  "src/portable-store.js",
  "src/chapters.js",
  "src/theme.css",
  "src/folder-address.js",
  "src/folder-address.css",
  "src/postprocess.js",
  "src/metadata.js",
  "src/metadata-common.js",
  "src/metadata-id3.js",
  "src/metadata-mp4.js",
  "src/metadata-xml.js",
  "src/metadata-zip.js",
  "src/vendor/fflate.js",
  "src/vendor/fflate-LICENSE.txt",
  "src/audio-groups.css",
  "src/audio-groups.js",
  "src/book-info.js",
  "src/cabinet-import.css",
  "src/cabinet-import.js",
  "src/cabinet-info.js",
  "src/cabinet-tools.css",
  "src/file-identity.js",
  "src/folder-watch.js",
  "src/import-files.js",
  "src/import-originals.js",
  "src/cabinet-art.js",
  "src/cabinet-catalog.js",
  "src/cabinet-copy.js",
  "src/cabinet-icons.js",
  "src/cabinet-paper.svg",
  "src/cabinet-shelves.js",
  "src/shelf-books.js",
  "src/cabinet-sql-worker.js",
  "src/cabinet-sqlite.js",
  "src/cabinet.css",
  "src/cabinet.html",
  "src/cabinet.js",
  "src/noise.webp",
  "src/pole.webp",
  "src/power-background.js",
  "src/power.js",
  "src/reader-store.js",
  "src/reader-text.js",
  "src/reader.css",
  "src/reader.html",
  "src/reader.js",
  "src/vendor/lucide-LICENSE.txt",
  "src/vendor/sql-LICENSE.txt",
  "src/vendor/sql-asm.js",
  "src/wood.webp",
  "src/hall-cabinet.js",
  "src/hall/arrange.js",
  "src/hall/bindings.js",
  "src/hall/cabinet.js",
  "src/hall/carving.js",
  "src/hall/catalog.js",
  "src/hall/collection.js",
  "src/hall/craft.js",
  "src/hall/curios.js",
  "src/hall/deck.js",
  "src/hall/display.js",
  "src/hall/floor.js",
  "src/hall/gpu-text.js",
  "src/hall/gpu.js",
  "src/hall/index.html",
  "src/hall/jackets.js",
  "src/hall/layout.js",
  "src/hall/library.js",
  "src/hall/listen.js",
  "src/hall/main.css",
  "src/hall/main.js",
  "src/hall/more.js",
  "src/hall/music.js",
  "src/hall/phonograph.js",
  "src/hall/print.js",
  "src/hall/read.css",
  "src/hall/read.js",
  "src/hall/render-settings.js",
  "src/hall/room.js",
  "src/hall/search.js",
  "src/hall/stories.js",
  "src/hall/surfaces.js",
  "src/hall/travel.js",
  "src/hall/vendor/BufferGeometryUtils.js",
  "src/hall/vendor/RoundedBoxGeometry.js",
  "src/hall/vendor/gpu-LICENSE.txt",
  "src/hall/vendor/gpu.module.min.js",
  "src/hall/vendor/three-LICENSE.txt",
  "src/hall/vendor/three.module.min.js",
  "src/hall/vendor/wood-LICENSE.txt",
  "src/hall/window.js",
].sort();
const allowed = new Set(files);
for (const path of files) {
  const full = join(root, path);
  if (
    !existsSync(full) ||
    !lstatSync(full).isFile() ||
    lstatSync(full).isSymbolicLink()
  )
    throw new Error(`Expected regular extension asset: ${path}`);
}
const manifest = JSON.parse(readFileSync(join(root, "manifest.json"), "utf8"));
if (manifest.manifest_version !== 3 || manifest.background?.type !== "module")
  throw new Error("Expected Manifest V3 module worker");
if (!/^\d+\.\d+\.\d+(?:\.\d+)?$/.test(manifest.version))
  throw new Error("Invalid manifest version");
const manifestPaths = [
  manifest.background?.service_worker,
  manifest.action?.default_popup,
  manifest.options_ui?.page,
  manifest.options_page,
  manifest.devtools_page,
  ...Object.values(manifest.icons || {}),
  ...Object.values(manifest.action?.default_icon || {}),
  ...(manifest.content_scripts || []).flatMap((value) => [
    ...(value.js || []),
    ...(value.css || []),
  ]),
  ...(manifest.web_accessible_resources || []).flatMap(
    (value) => value.resources || [],
  ),
].filter(Boolean);
for (const path of manifestPaths)
  if (!allowed.has(path.split(/[?#]/)[0]))
    throw new Error(
      `Manifest references an asset outside the release allowlist: ${path}`,
    );
for (const path of files.filter((path) => /\.(js|html)$/.test(path))) {
  const text = readFileSync(join(root, path), "utf8");
  const references = path.endsWith(".js")
    ? [
        ...text.matchAll(
          /(?:\bfrom\s*|\bimport\s*(?:\(\s*)?)['"](\.[^'"]+)['"]/g,
        ),
      ].map((match) => match[1])
    : [...text.matchAll(/(?:src|href)=["']([^"']+)["']/g)]
        .map((match) => match[1])
        .filter((value) => /\.(js|css)(?:[?#]|$)/.test(value));
  for (const reference of references) {
    if (/^(https?:)?\/\//i.test(reference))
      throw new Error(`Remote runtime asset is not allowed: ${path}`);
    const relative = join(dirname(path), reference.split(/[?#]/)[0]);
    if (!allowed.has(relative))
      throw new Error(`Missing runtime dependency ${relative} from ${path}`);
  }
}

const crcTable = Uint32Array.from({ length: 256 }, (_, number) => {
  let result = number;
  for (let i = 0; i < 8; i++)
    result = (result >>> 1) ^ (result & 1 ? 0xedb88320 : 0);
  return result >>> 0;
});
function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 0xff];
  return (crc ^ 0xffffffff) >>> 0;
}
const locals = [],
  central = [];
let offset = 0;
for (const path of files) {
  const name = Buffer.from(path, "utf8");
  const data = readFileSync(join(root, path));
  const crc = crc32(data);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(0x800, 6);
  local.writeUInt16LE(0x21, 12); // 1980-01-01, time 00:00:00
  local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(data.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(name.length, 26);
  const entry = Buffer.alloc(46);
  entry.writeUInt32LE(0x02014b50, 0);
  entry.writeUInt16LE(0x314, 4);
  entry.writeUInt16LE(20, 6);
  entry.writeUInt16LE(0x800, 8);
  entry.writeUInt16LE(0x21, 14);
  entry.writeUInt32LE(crc, 16);
  entry.writeUInt32LE(data.length, 20);
  entry.writeUInt32LE(data.length, 24);
  entry.writeUInt16LE(name.length, 28);
  entry.writeUInt32LE((0o100644 * 0x10000) >>> 0, 38);
  entry.writeUInt32LE(offset, 42);
  locals.push(local, name, data);
  central.push(entry, name);
  offset += local.length + name.length + data.length;
}
const centralBytes = Buffer.concat(central);
const end = Buffer.alloc(22);
end.writeUInt32LE(0x06054b50, 0);
end.writeUInt16LE(files.length, 8);
end.writeUInt16LE(files.length, 10);
end.writeUInt32LE(centralBytes.length, 12);
end.writeUInt32LE(offset, 16);
const zip = Buffer.concat([...locals, centralBytes, end]);
const dist = join(root, "dist");
const unpacked = join(dist, "dowlit-extension");
mkdirSync(dist, { recursive: true });
rmSync(unpacked, { recursive: true, force: true });
for (const path of files) {
  const destination = join(unpacked, path);
  mkdirSync(dirname(destination), { recursive: true });
  copyFileSync(join(root, path), destination);
}
const name = `dowlit-extension-${manifest.version}.zip`;
writeFileSync(join(dist, name), zip);
const digest = createHash("sha256").update(zip).digest("hex");
writeFileSync(join(dist, name + ".sha256"), `${digest}  ${name}\n`);
console.log(
  `Built ${name}: ${files.length} files, ${zip.length} bytes\nSHA-256 ${digest}\nUnpacked: ${unpacked}`,
);
