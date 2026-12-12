// A positive file list keeps personal configuration, archives and books out of releases.
import {
  readFileSync,
  realpathSync,
  lstatSync,
  mkdirSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { zipSync } from "../src/vendor/fflate.js";
const root = realpathSync(join(dirname(fileURLToPath(import.meta.url)), ".."));
const read = (n) => readFileSync(join(root, n));
const { version } = JSON.parse(read("manifest.json"));
if (
  !/^\d+\.\d+\.\d+$/.test(version) ||
  JSON.parse(read("package.json")).version !== version
)
  throw Error("Inconsistent release version");
const names = JSON.parse(read("scripts/source-files.json")).sort();
const files = {};
for (const n of names) {
  const file = join(root, n);
  if (
    !/^[.\w/-]+$/.test(n) ||
    n.startsWith("/") ||
    n.includes("..") ||
    !lstatSync(file).isFile() ||
    realpathSync(file) !== file
  )
    throw Error("Invalid source asset: " + n);
  files["dowlit/" + n] = new Uint8Array(read(n));
}
const bytes = zipSync(files, { level: 6, mtime: new Date(2000, 0, 1) });
const dest = join(root, "dist"),
  name = "dowlit-source-" + version + ".zip";
mkdirSync(dest, { recursive: true });
writeFileSync(join(dest, name), bytes);
writeFileSync(
  join(dest, name + ".sha256"),
  createHash("sha256").update(bytes).digest("hex") + "  " + name + "\n",
);
console.log("Built " + name + " (" + names.length + " files)");
