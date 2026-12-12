// Materialize only the reviewed source archive in a new directory, never the working tree.
import { createHash } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
  realpathSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { unzipSync } from "../src/vendor/fflate.js";

const root = realpathSync(fileURLToPath(new URL("../", import.meta.url)));
const read = (name) => readFileSync(join(root, name));
const { version } = JSON.parse(read("manifest.json"));
if (!/^\d+\.\d+\.\d+$/.test(version)) throw Error("Неверная версия расширения");
const filename = "dowlit-source-" + version + ".zip";
const archive = read("dist/" + filename);
const digest = createHash("sha256").update(archive).digest("hex");
if (
  read("dist/" + filename + ".sha256")
    .toString()
    .trim() !==
  digest + "  " + filename
)
  throw Error("Неверная контрольная сумма архива исходников.");
const files = unzipSync(archive);
const names = JSON.parse(read("scripts/source-files.json"));
if (
  names.length !== Object.keys(files).length ||
  new Set(names.map((x) => x.toLowerCase())).size !== names.length
)
  throw Error("Проверьте состав исходников.");
for (const n of names) {
  const bytes = files["dowlit/" + n];
  if (
    !/^[.\w-]+(?:\/[.\w-]+)*$/.test(n) ||
    n.includes("..") ||
    /(^|\/)(\.git|\.dowlit[^/]*|\.env[^/]*|config[^/]*\.json|book\.json|node_modules|dist|work|downloads)(\/|$)|\.(sqlite|mp3|m4a|m4b|fb2|epub|zip)$/i.test(
      n,
    ) ||
    !bytes ||
    !read(n).equals(bytes)
  )
    throw Error("Проверьте файл " + n);
}
let dest = root;
for (const part of ["dist", "github", "dowlit"]) {
  dest = join(dest, part);
  try {
    mkdirSync(dest);
  } catch (e) {
    if (e.code !== "EEXIST") throw e;
  }
  if (!lstatSync(dest).isDirectory() || realpathSync(dest) !== dest)
    throw Error("Нужна локальная папка без символьных ссылок.");
}
if (readdirSync(dest).length) {
  const entries = readdirSync(dest, { recursive: true, withFileTypes: true });
  const pristine =
    entries.every(
      (item) => !item.isSymbolicLink() && (item.isDirectory() || item.isFile()),
    ) &&
    entries.filter((e) => e.isFile()).length === names.length &&
    !entries.some((e) => e.name === ".git") &&
    names.every((n) =>
      readFileSync(join(dest, n)).equals(files["dowlit/" + n]),
    );
  if (!pristine)
    throw Error(
      "Папка dist/github/dowlit уже содержит другие файлы. Перенесите её в другое место и повторите команду. Ничего не перезаписано.",
    );
} else {
  for (const name of names) {
    const file = join(dest, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, files["dowlit/" + name], { flag: "wx" });
  }
}
console.log(
  "Готово для нового репозитория · " + names.length + " файлов\n" + dest,
);
