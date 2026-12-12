import { readBookZip } from "./metadata-zip.js";

const MAX_SOURCE = 32 * 1024 * 1024;
const MAX_CHARS = 8 * 1024 * 1024;
const MAX_BLOCKS = 65_000;
const large = () => new Error("Книга слишком велика для текстовой читалки.");
const elements = (node, name) =>
  Array.from(node.getElementsByTagNameNS("*", name));
const first = (node, name) => node.getElementsByTagNameNS("*", name)[0];
const compact = (value) => (value || "").replace(/\s+/g, " ").trim();

// Keep the browser's encoding handling local, including older Russian editions.
export function decodeText(bytes, xml = false) {
  if (bytes.length > MAX_SOURCE) throw large();
  const head = new TextDecoder().decode(bytes.subarray(0, 256));
  const encoding =
    bytes[0] === 255 && bytes[1] === 254
      ? "utf-16le"
      : bytes[0] === 254 && bytes[1] === 255
        ? "utf-16be"
        : xml && /^\s*<\?xml[^>]*encoding\s*=\s*['"]([^'"]+)/i.exec(head)?.[1];
  try {
    return new TextDecoder(encoding || "utf-8", { fatal: true }).decode(bytes);
  } catch {
    if (encoding) throw new Error("Не удалось распознать кодировку книги.");
    return new TextDecoder("windows-1251").decode(bytes);
  }
}

export function chapterPath(base, ref) {
  const invalid = () => new Error("Недопустимый путь к главе EPUB.");
  let decoded;
  try {
    decoded = decodeURIComponent(ref.split(/[?#]/)[0]);
  } catch {
    throw invalid();
  }
  if (!decoded || /^[a-z][a-z0-9+.-]*:|^\/|[\\\0-\x1f]/i.test(decoded))
    throw invalid();
  const path = base.split("/").slice(0, -1);
  for (const part of decoded.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (!path.length) throw invalid();
      path.pop();
    } else path.push(part);
  }
  return path.join("/");
}

function parse(bytes) {
  if (!bytes) throw new Error("В книге не хватает файла с содержанием.");
  let source = decodeText(bytes, true);
  if (/<!ENTITY|<!DOCTYPE[^>]*\[/i.test(source))
    throw new Error("Книга содержит неподдерживаемые XML-объявления.");
  // Remove external DTDs and put XHTML/SVG elements into inert namespaces.
  // Only plain text leaves this module, never book markup or resources.
  source = source
    .replace(
      /(xmlns(?::[\w.-]+)?\s*=\s*["'])https?:\/\/www\.w3\.org\/(1999\/xhtml|2000\/svg)(?=["'])/g,
      "$1urn:dowlit:inert:$2",
    )
    .replace(/<!DOCTYPE[^>]*>|<\?xml-stylesheet[^>]*\?>/gi, "")
    .replace(
      /&(nbsp|mdash|ndash|laquo|raquo|hellip|shy|copy|rsquo|lsquo|ldquo|rdquo);/g,
      (_, name) =>
        ({
          nbsp: " ",
          mdash: "—",
          ndash: "–",
          laquo: "«",
          raquo: "»",
          hellip: "…",
          shy: "",
          copy: "©",
          rsquo: "’",
          lsquo: "‘",
          ldquo: "“",
          rdquo: "”",
        })[name],
    );
  const doc = new DOMParser().parseFromString(source, "application/xml");
  if (first(doc, "parsererror"))
    throw new Error(
      "Не удалось разобрать разметку книги. Проверьте формат и целостность файла.",
    );
  return doc;
}

function collect(title) {
  const blocks = [],
    toc = [];
  let length = 0;
  function push(value, heading = false) {
    const text = compact(value);
    if (!text) return;
    length += text.length;
    if (length > MAX_CHARS || blocks.length >= MAX_BLOCKS) throw large();
    if (heading) toc.push({ title: text.slice(0, 240), index: blocks.length });
    blocks.push({ text, heading });
  }
  function finish(bookTitle) {
    if (!blocks.length)
      throw new Error(
        "Не найден текст. Читалка открывает книги без защиты, с текстовым слоем.",
      );
    const name = (compact(bookTitle) || title).slice(0, 400);
    if (!toc.length || toc[0].index > 0)
      toc.unshift({ title: toc.length ? "Начало книги" : name, index: 0 });
    return { title: name, blocks, toc };
  }
  return { blocks, toc, push, finish };
}

const headings = /^(h[1-6]|title|subtitle)$/;
const boundaries =
  /^(p|div|section|v|li|blockquote|article|tr|dt|dd|br|text-author|stanza|empty-line|pre)$/;
const hidden =
  /^(script|style|noscript|iframe|object|embed|video|audio|svg|binary|image|link|form|nav|head|template)$/;
function treeText(root, book) {
  let run = [];
  function flush(title = false) {
    book.push(run.join(""), title);
    run = [];
  }
  function visit(node, depth, inHeading = false) {
    if (depth > 100) throw new Error("Слишком сложная разметка книги.");
    if (node.nodeType === 3 || node.nodeType === 4) {
      run.push(node.nodeValue);
      return;
    }
    if (node.nodeType !== 1) return;
    const tag = node.localName.toLowerCase();
    if (
      hidden.test(tag) ||
      node.hasAttribute("hidden") ||
      node.getAttribute("aria-hidden") === "true"
    )
      return;
    const heading = !inHeading && headings.test(tag);
    const block = !inHeading && (heading || boundaries.test(tag));
    if (block) flush();
    else if (tag === "td" || tag === "th" || tag === "br" || tag === "p")
      run.push(" ");
    for (const child of node.childNodes)
      visit(child, depth + 1, heading || inHeading);
    if (block) flush(heading);
  }
  visit(root, 0);
  flush();
}

function epubText(files, book) {
  const container = parse(files["META-INF/container.xml"]);
  const ref = first(container, "rootfile")?.getAttribute("full-path");
  const path = chapterPath("", ref);
  const doc = parse(files[path]);
  const manifest = new Map(
    elements(doc, "item").map((i) => [i.getAttribute("id"), i]),
  );
  const seen = new Set();
  let bytes = 0;
  for (const el of elements(doc, "itemref")) {
    const item = manifest.get(el.getAttribute("idref"));
    if (!item) throw new Error("Не найдена глава в оглавлении EPUB.");
    if (
      item.getAttribute("properties")?.split(/\s+/).includes("nav") ||
      item.getAttribute("media-type")?.startsWith("image/")
    )
      continue;
    const key = chapterPath(path, item.getAttribute("href"));
    if (seen.has(key)) continue;
    seen.add(key);
    bytes += files[key]?.length || 0;
    if (bytes > MAX_SOURCE || seen.size > 2500) throw large();
    const page = parse(files[key]),
      body = first(page, "body");
    if (!body) continue;
    const start = book.blocks.length,
      before = book.toc.length;
    treeText(body, book);
    if (book.blocks.length > start && book.toc.length === before) {
      const name =
        compact(first(page, "title")?.textContent) ||
        book.blocks[start].text.slice(0, 70);
      book.toc.push({ index: start, title: name.slice(0, 240) });
    }
  }
  return book.finish(first(doc, "title")?.textContent);
}

export async function readBook(file) {
  const format = /\.(epub|fb2|txt)(\.zip)?$/i.exec(file.name);
  if (!format || (format[1].toLowerCase() === "epub" && format[2]))
    throw new Error(
      "Поддерживаются EPUB, FB2 и TXT, в том числе FB2 и TXT внутри ZIP.",
    );
  const kind = format[1].toLowerCase(),
    book = collect(file.name.slice(0, format.index));
  if (kind === "epub") return epubText(await readBookZip(file), book);
  let bytes;
  if (format[2]) {
    const files = await readBookZip(file, { epub: false });
    const names = Object.keys(files).filter(
      (name) =>
        name.toLowerCase().endsWith("." + kind) &&
        !name.startsWith("__MACOSX/"),
    );
    if (names.length !== 1)
      throw new Error("Распакуйте архив и выберите одну книгу для чтения.");
    bytes = files[names[0]];
  } else {
    if (file.size > MAX_SOURCE) throw large();
    bytes = new Uint8Array(await file.arrayBuffer());
  }
  if (kind === "txt") {
    const source = decodeText(bytes);
    if (source.length > MAX_CHARS) throw large();
    for (const [line] of source.matchAll(/[^\r\n]+/g)) {
      const text = line.trim();
      book.push(
        text,
        text.length < 140 &&
          /^(?:глава|часть|chapter|part)\s+\S|^(?:пролог|эпилог|предисловие|введение)$/i.test(
            text,
          ),
      );
    }
    return book.finish();
  }
  const doc = parse(bytes);
  if (doc.documentElement.localName.toLowerCase() !== "fictionbook")
    throw new Error("Файл не является книгой FB2.");
  for (const body of elements(doc, "body")) treeText(body, book);
  return book.finish(first(doc, "book-title")?.textContent);
}
