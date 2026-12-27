import { icon } from "../src/cabinet-icons.js";
import { zipSync } from "../src/vendor/fflate.js";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const read = (path) => readFileSync(join(root, path), "utf8");
const dest = join(root, "dist", "site");
const { version, minimum_chrome_version: minimum } = JSON.parse(
  read("manifest.json"),
);
if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error("Invalid version");
const assets = {
  "LICENSE.txt": "LICENSE",
  "icon.svg": "site/icon.svg",
  "cabinet-paper.svg": "src/cabinet-paper.svg",
  "reading-room.webp": "site/reading-room.webp",
  "reading-room-small.webp": "site/reading-room-small.webp",
  "tour-cabinet.webp": "site/tour-cabinet.webp",
  "tour-download.png": "site/tour-download.png",
  "tour-queue.png": "site/tour-queue.png",
  "hall-books.webp": "site/hall-books.webp",
  "hall.webp": "site/hall.webp",
  "cabinet.png": "site/cabinet.png",
  "tour-reader.png": "site/tour-reader.png",
  "tour-player.png": "site/tour-player.png",
  "tour-litres.png": "site/tour-litres.png",
  "tour-editor.png": "site/tour-editor.png",
  "tour-optimizer.png": "site/tour-optimizer.png",

  "style.css": "site/style.css",
  "site.js": "site/site.js",
  "hall/mobile.css": "site/hall-mobile.css",
  "hall/mobile.js": "site/hall-mobile.js",
};
// Only the standalone hall and its public runtime dependencies belong on Pages.
for (const file of JSON.parse(read("scripts/source-files.json"))) {
  if (file.startsWith("src/hall/")) assets[file.slice(4)] = file;
}
for (const file of [
  "cabinet-icons.js",
  "cabinet-art.js",
  "wood.webp",
  "pole.webp",
  "reader-text.js",
  "metadata-common.js",
  "metadata-zip.js",
  "vendor/fflate.js",
  "vendor/fflate-LICENSE.txt",
  "vendor/lucide-LICENSE.txt",
])
  assets[file] = "src/" + file;
let size;
for (const type of ["extension", "source"]) {
  const file = `dowlit-${type}-${version}.zip`;
  const sha = file + ".sha256";
  const data = readFileSync(join(root, "dist", file));
  const digest = createHash("sha256").update(data).digest("hex");
  if (read("dist/" + sha).trim() !== `${digest}  ${file}`)
    throw new Error(`Invalid checksum for ${file}`);
  assets[file] = "dist/" + file;
  assets[sha] = "dist/" + sha;
  if (type === "extension")
    size = (data.length / (1024 * 1024)).toFixed(1).replace(".", ",") + " МБ";
}
const index = read("site/index.html")
  .replace(/{{icon:(\w+)}}/g, (_, name) => {
    const svg = icon(name);
    if (svg.includes("undefined")) throw new Error("Unknown site icon " + name);
    return svg;
  })
  .replaceAll("{{version}}", version)
  .replaceAll("{{minimum}}", minimum)
  .replaceAll("{{size}}", size);

// A small text-only Markdown subset for the bundled guide and privacy notice.
// No runtime renderer, network access or HTML from documents.
const escape = (value) =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
const format = (value) =>
  escape(value)
    .replace(/\x60([^\x60]+)\x60/g, "<code>$1</code>")
    .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>");
const anchors = new Map([
  ["Свои книги без ЛитРес", "local"],
  ["Скачивание и форматы", "download"],
  ["Проверка и оптимизация", "optimize"],
  ["Имена, теги и архивы", "organize"],
  ["Плеер и клавиши", "player"],
  ["3D-зал", "hall"],
  ["Копия на устройство", "device"],
  ["Перенос на другой компьютер", "portable"],
]);
function documentPage(path) {
  const [heading, ...blocks] = read(path)
    .replaceAll(
      "dowlit-extension-<версия>.zip",
      "dowlit-extension-" + version + ".zip",
    )
    .trim()
    .replaceAll("\r\n", "\n")
    .split(/\n\s*\n/);
  if (!heading.startsWith("# ")) throw new Error("Missing title in " + path);
  const title = escape(heading.slice(2));
  const toc = [];
  const body = blocks
    .map((block) => {
      if (block.startsWith("## ")) {
        const label = block.slice(3);
        const id = anchors.get(label) || "section-" + (toc.length + 1);
        toc.push(`<a href="#${id}">${format(label)}</a>`);
        return `<h2 id="${id}">${format(label)}</h2>`;
      }
      if (block.startsWith("### ")) return `<h3>${format(block.slice(4))}</h3>`;
      const marker = /^(?:-|\d+\.) /;
      if (marker.test(block)) {
        const tag = block.startsWith("- ") ? "ul" : "ol";
        const items = block
          .split(/\n(?=(?:-|\d+\.) )/)
          .map((item) => `<li>${format(item.replace(marker, ""))}</li>`);
        return `<${tag}>${items.join("")}</${tag}>`;
      }
      return `<p>${format(block)}</p>`;
    })
    .join("\n");
  return `<!doctype html>
<html lang="ru">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${title.includes(version) ? title : title + " · Dowlit " + version}</title>
  <link rel="icon" type="image/svg+xml" href="icon.svg">
  <link rel="stylesheet" href="style.css">
</head>
<body>
<a class="skip" href="#main">К содержимому</a>
<header class="mast">
  <nav class="wrap nav" aria-label="Основная навигация">
    <a href="index.html" class="brand" aria-label="Dowlit — на главную">${icon("BookOpen")}Dowlit</a>
    <a href="index.html" class="back-home">На главную</a>
    <a class="nav-cta" href="index.html#install">${icon("ArrowDownToLine")}Установка</a>
  </nav>
</header>
<main id="main" class="wrap guide">
  <h1>${title}</h1>
  <div class="guide-layout">
    <nav class="toc" aria-label="Содержание">${toc.join("")}</nav>
    <article class="guide-body">${body}</article>
  </div>
</main>
<footer><div class="wrap footnote">
  <span>Dowlit ${version}</span>
  <a href="changes.html">Что нового</a>
  <a href="guide.html">Руководство</a>
  <a href="privacy.html">Приватность</a>
  <a href="index.html#code">Исходный код</a>
</div></footer>
</body>
</html>`;
}
const pages = {
  "index.html": index,
  "guide.html": documentPage("docs/GUIDE.md"),
  "changes.html": documentPage("docs/CHANGELOG.md"),
  "privacy.html": documentPage("PRIVACY.md"),
};
// A cached stylesheet or gallery script from a different site revision can
// outlive the HTML on Pages. Fingerprint UI assets independently of the ZIP.
const revisions = new Map();
function revision(file) {
  if (!revisions.has(file)) {
    const bytes = readFileSync(join(root, assets[file]));
    revisions.set(
      file,
      createHash("sha256").update(bytes).digest("hex").slice(0, 12),
    );
  }
  return revisions.get(file);
}
for (const [name, html] of Object.entries(pages)) {
  for (const [, link] of html.matchAll(/(?:href|src|srcset)="([^"]+)"/g)) {
    if (link === "https://www.litres.ru/") continue;
    const [file, fragment] = link.split("#");
    if (Object.hasOwn(assets, file)) continue;
    const page = pages[file || name];
    if (!page || (fragment && !page.includes(`id="${fragment}"`)))
      throw new Error(`Broken link in ${name}: ${link}`);
  }
  pages[name] = html.replace(
    /(href|src|srcset)="([\w-]+\.(?:css|js|png|svg|webp))"/g,
    (_, attr, file) => attr + '="' + file + "?v=" + revision(file) + '"',
  );
}
// The touch layout belongs to the standalone site, not the desktop ZIP.
const hall = "hall/index.html";
pages[hall] = read(assets[hall]).replace(
  "</head>",
  `  <link rel="stylesheet" href="mobile.css?v=${revision("hall/mobile.css")}" />
    <script type="module" src="mobile.js?v=${revision("hall/mobile.js")}"></script>
  </head>`,
);
delete assets[hall];
rmSync(dest, { recursive: true, force: true });
mkdirSync(dest, { recursive: true });
for (const [name, path] of Object.entries(assets)) {
  mkdirSync(dirname(join(dest, name)), { recursive: true });
  copyFileSync(join(root, path), join(dest, name));
}
for (const [name, html] of Object.entries(pages))
  writeFileSync(join(dest, name), html);
console.log(`Product page: ${join(dest, "index.html")}`);

// Bundle exactly the pages and resources above, without any other dist files.
const siteName = "dowlit-site-" + version + ".zip";
const siteEntries = Object.fromEntries(
  [...Object.keys(assets), ...Object.keys(pages)]
    .sort()
    .map((name) => [name, readFileSync(join(dest, name))]),
);
const siteBytes = zipSync(siteEntries, {
  level: 6,
  mtime: new Date(2000, 0, 1),
});
writeFileSync(join(root, "dist", siteName), siteBytes);
writeFileSync(
  join(root, "dist", siteName + ".sha256"),
  createHash("sha256").update(siteBytes).digest("hex") + "  " + siteName + "\n",
);
const instructions = read("docs/GUIDE.md")
  .replace(/^#{1,4} /gm, "")
  .replaceAll("**", "")
  .replaceAll(String.fromCharCode(96), "");
writeFileSync(join(root, "dist", "Установка.txt"), instructions);
console.log("Built " + siteName);
