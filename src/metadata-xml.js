import {
  MAX_BOOK,
  MAX_COVER,
  emptyFields,
  utf8,
  base64Encode,
  base64Decode,
} from "./metadata-common.js";
import { readBookZip, writeBookZip } from "./metadata-zip.js";
const DC = "http://purl.org/dc/elements/1.1/";
const OPF = "http://www.idpf.org/2007/opf";
const FB = "http://www.gribuser.ru/xml/fictionbook/2.0";
const XLINK = "http://www.w3.org/1999/xlink";
const elements = (node) =>
  Array.from(node?.childNodes || []).filter((child) => child.nodeType === 1);
const child = (node, name) =>
  elements(node).find((item) => item.localName === name);
const children = (node, name) =>
  elements(node).filter((item) => item.localName === name);
const text = (node) => node?.textContent?.trim() || "";
const all = (node, name) => Array.from(node.getElementsByTagNameNS("*", name));

function decodeXml(bytes) {
  let encoding = "utf-8";
  if (bytes[0] === 255 && bytes[1] === 254) encoding = "utf-16le";
  else if (bytes[0] === 254 && bytes[1] === 255) encoding = "utf-16be";
  else {
    const head = new TextDecoder().decode(bytes.subarray(0, 256));
    encoding =
      /<\?xml[^>]*encoding\s*=\s*['"]([^'"]+)/i.exec(head)?.[1] || "utf-8";
  }
  try {
    return new TextDecoder(encoding, { fatal: true }).decode(bytes);
  } catch {
    throw new Error("Неизвестная или повреждённая кодировка XML");
  }
}
function parseXml(bytes) {
  if (typeof DOMParser === "undefined")
    throw new Error(
      "Редактор XML работает на странице локальной библиотеки в браузере",
    );
  const source = decodeXml(bytes);
  if (/<!DOCTYPE|<!ENTITY/i.test(source))
    throw new Error(
      "XML с DTD/ENTITY недоступен для безопасного редактирования",
    );
  const document = new DOMParser().parseFromString(source, "application/xml");
  if (document.querySelector("parsererror"))
    throw new Error("Повреждённый XML книги");
  return document;
}
function serialize(document) {
  const source = new XMLSerializer()
    .serializeToString(document)
    .replace(/^\s*<\?xml[^?]*\?>\s*/i, "");
  return utf8.encode(`<?xml version="1.0" encoding="UTF-8"?>\n${source}`);
}
function zipPath(base, href) {
  if (/^[a-z][a-z0-9+.-]*:|^[\/\\]/i.test(href))
    throw new Error("Внешний ресурс обложки не изменяется");
  const parts = base.split("/").slice(0, -1);
  let decoded;
  try {
    decoded = decodeURIComponent(href.split("#")[0].split("?")[0]);
  } catch {
    throw new Error("Некорректный путь ресурса EPUB");
  }
  for (const part of decoded.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (!parts.length)
        throw new Error("Путь ресурса выходит за пределы EPUB");
      parts.pop();
    } else {
      if (/[\\\u0000-\u001f]/.test(part))
        throw new Error("Недопустимый путь EPUB");
      parts.push(part);
    }
  }
  return parts.join("/");
}
function required(changes, key, label) {
  if (Object.hasOwn(changes, key) && !changes[key].trim())
    throw new Error(`Поле «${label}» обязательно для электронной книги`);
}
function newElement(document, ns, name, value) {
  const node = document.createElementNS(ns, name);
  if (value !== undefined) node.textContent = value;
  return node;
}

function legacyMeta(metadata, name) {
  return children(metadata, "meta").find(
    (node) => node.getAttribute("name") === name,
  );
}
function propertyMeta(metadata, property) {
  return children(metadata, "meta").filter(
    (node) => node.getAttribute("property") === property,
  );
}
function epubSeries(metadata) {
  const candidates = propertyMeta(metadata, "belongs-to-collection");
  const node = candidates.find((item) =>
    propertyMeta(metadata, "collection-type").some(
      (type) =>
        type.getAttribute("refines") === `#${item.id}` &&
        text(type) === "series",
    ),
  );
  const position =
    node &&
    propertyMeta(metadata, "group-position").find(
      (item) => item.getAttribute("refines") === `#${node.id}`,
    );
  return {
    node,
    position,
    name:
      legacyMeta(metadata, "calibre:series")?.getAttribute("content") ||
      text(node),
    index:
      legacyMeta(metadata, "calibre:series_index")?.getAttribute("content") ||
      text(position),
  };
}
function epubCover(metadata, manifest) {
  const id = legacyMeta(metadata, "cover")?.getAttribute("content");
  return (
    children(manifest, "item").find((item) =>
      (item.getAttribute("properties") || "")
        .split(/\s+/)
        .includes("cover-image"),
    ) ||
    children(manifest, "item").find((item) => item.getAttribute("id") === id)
  );
}
export async function parseEpub(file) {
  const files = await readBookZip(file);
  if (files["META-INF/rights.xml"] || files["META-INF/signatures.xml"])
    throw new Error(
      "EPUB с DRM или цифровой подписью доступен только для чтения",
    );
  if (files["META-INF/encryption.xml"]) {
    const encryption = parseXml(files["META-INF/encryption.xml"]);
    if (
      all(encryption, "EncryptionMethod").some(
        (node) =>
          ![
            "http://www.idpf.org/2008/embedding",
            "http://ns.adobe.com/pdf/enc#RC",
          ].includes(node.getAttribute("Algorithm")),
      )
    )
      throw new Error("Зашифрованный EPUB не редактируется");
  }
  if (!files["META-INF/container.xml"])
    throw new Error("В EPUB отсутствует container.xml");
  const roots = all(parseXml(files["META-INF/container.xml"]), "rootfile");
  if (roots.length !== 1)
    throw new Error(
      "EPUB с несколькими изданиями внутри пока не редактируется",
    );
  const opfPath = zipPath("", roots[0].getAttribute("full-path") || "");
  if (!files[opfPath]) throw new Error("В EPUB не найден пакет OPF");
  const document = parseXml(files[opfPath]),
    pkg = document.documentElement;
  const metadata = child(pkg, "metadata"),
    manifest = child(pkg, "manifest");
  if (pkg.localName !== "package" || !metadata || !manifest)
    throw new Error("Неизвестная структура пакета EPUB");
  const fields = emptyFields();
  const dc = (name) =>
    children(metadata, name).filter((node) => node.namespaceURI === DC);
  fields.title = text(dc("title")[0]);
  fields.artist = dc("creator").map(text).join("; ");
  fields.genre = dc("subject").map(text).join("; ");
  fields.year = text(dc("date")[0]);
  fields.language = text(dc("language")[0]);
  fields.comment = text(dc("description")[0]);
  const series = epubSeries(metadata);
  fields.series = series.name;
  fields.seriesIndex = series.index;
  const coverItem = epubCover(metadata, manifest);
  let cover;
  if (coverItem) {
    const path = zipPath(opfPath, coverItem.getAttribute("href") || "");
    if (files[path] && files[path].length <= MAX_COVER)
      cover = {
        data: files[path].slice(),
        mime: coverItem.getAttribute("media-type") || "image/jpeg",
      };
  }
  return {
    fields,
    cover,
    warnings: [],
    editable: true,
    files,
    document,
    pkg,
    metadata,
    manifest,
    opfPath,
    coverItem,
  };
}
function cleanRefinements(metadata, id) {
  if (id)
    for (const node of children(metadata, "meta"))
      if (node.getAttribute("refines") === `#${id}`) node.remove();
}
function setDc(parsed, name, value, multiple = false) {
  const nodes = children(parsed.metadata, name).filter(
    (node) => node.namespaceURI === DC,
  );
  const values = value
    ? multiple
      ? value
          .split(";")
          .map((part) => part.trim())
          .filter(Boolean)
      : [value]
    : [];
  for (let index = 0; index < Math.max(nodes.length, values.length); index++) {
    const node = nodes[index];
    if (index >= values.length) {
      cleanRefinements(parsed.metadata, node.id);
      node.remove();
    } else if (node) node.textContent = values[index];
    else
      parsed.metadata.appendChild(
        newElement(parsed.document, DC, `dc:${name}`, values[index]),
      );
  }
}
function setLegacy(parsed, name, value) {
  let node = legacyMeta(parsed.metadata, name);
  if (!value) {
    node?.remove();
    return;
  }
  if (!node) {
    node = newElement(parsed.document, OPF, "meta");
    node.setAttribute("name", name);
    parsed.metadata.appendChild(node);
  }
  node.setAttribute("content", value);
}
function setSeries(parsed, changes) {
  const series = epubSeries(parsed.metadata);
  const name = changes.series ?? series.name,
    index = changes.seriesIndex ?? (changes.series === "" ? "" : series.index);
  if (index && !name)
    throw new Error("Для номера в серии сначала укажите название серии");
  if (parsed.pkg.getAttribute("version")?.startsWith("3")) {
    let node = series.node;
    if (!name) {
      if (node) {
        cleanRefinements(parsed.metadata, node.id);
        node.remove();
      }
    } else {
      if (!node) {
        let id = "dowlit-series",
          count = 1;
        while (
          parsed.document.getElementById(id) ||
          all(parsed.document, "*").some(
            (item) => item.getAttribute("id") === id,
          )
        )
          id = `dowlit-series-${count++}`;
        node = newElement(parsed.document, OPF, "meta");
        node.setAttribute("property", "belongs-to-collection");
        node.setAttribute("id", id);
        parsed.metadata.appendChild(node);
        const type = newElement(parsed.document, OPF, "meta", "series");
        type.setAttribute("refines", `#${id}`);
        type.setAttribute("property", "collection-type");
        parsed.metadata.appendChild(type);
      }
      node.textContent = name;
      let position = series.position;
      if (!index) position?.remove();
      else {
        if (!position) {
          position = newElement(parsed.document, OPF, "meta");
          position.setAttribute("refines", `#${node.id}`);
          position.setAttribute("property", "group-position");
          parsed.metadata.appendChild(position);
        }
        position.textContent = index;
      }
    }
  }
  if (
    !parsed.pkg.getAttribute("version")?.startsWith("3") ||
    legacyMeta(parsed.metadata, "calibre:series")
  ) {
    setLegacy(parsed, "calibre:series", name);
    setLegacy(parsed, "calibre:series_index", name ? index : "");
  }
}
export async function writeEpub(file, changes) {
  const parsed = await parseEpub(file);
  required(changes, "title", "Название");
  required(changes, "language", "Язык");
  const mapping = {
    title: "title",
    artist: "creator",
    genre: "subject",
    year: "date",
    comment: "description",
    language: "language",
  };
  for (const [key, name] of Object.entries(mapping))
    if (Object.hasOwn(changes, key))
      setDc(parsed, name, changes[key], key === "artist" || key === "genre");
  if (Object.hasOwn(changes, "series") || Object.hasOwn(changes, "seriesIndex"))
    setSeries(parsed, changes);
  if (Object.hasOwn(changes, "cover")) {
    if (changes.cover === null) {
      legacyMeta(parsed.metadata, "cover")?.remove();
      for (const item of children(parsed.manifest, "item")) {
        const properties = (item.getAttribute("properties") || "")
          .split(/\s+/)
          .filter((value) => value && value !== "cover-image");
        if (properties.length)
          item.setAttribute("properties", properties.join(" "));
        else item.removeAttribute("properties");
      }
    } else {
      let item = parsed.coverItem;
      if (!item) {
        let name = `dowlit-cover.${changes.cover.mime === "image/png" ? "png" : "jpg"}`,
          count = 1;
        while (parsed.files[zipPath(parsed.opfPath, name)])
          name = `dowlit-cover-${count++}.${changes.cover.mime === "image/png" ? "png" : "jpg"}`;
        let id = "dowlit-cover",
          index = 1;
        while (children(parsed.manifest, "item").some((node) => node.id === id))
          id = `dowlit-cover-${index++}`;
        item = newElement(parsed.document, OPF, "item");
        item.setAttribute("id", id);
        item.setAttribute("href", name);
        parsed.manifest.appendChild(item);
      }
      item.setAttribute("media-type", changes.cover.mime);
      if (parsed.pkg.getAttribute("version")?.startsWith("3"))
        item.setAttribute(
          "properties",
          [
            ...new Set(
              (item.getAttribute("properties") || "")
                .split(/\s+/)
                .filter(Boolean)
                .concat("cover-image"),
            ),
          ].join(" "),
        );
      setLegacy(parsed, "cover", item.id);
      parsed.files[zipPath(parsed.opfPath, item.getAttribute("href"))] =
        changes.cover.data;
    }
  }
  if (parsed.pkg.getAttribute("version")?.startsWith("3")) {
    let modified = propertyMeta(parsed.metadata, "dcterms:modified")[0];
    if (!modified) {
      modified = newElement(parsed.document, OPF, "meta");
      modified.setAttribute("property", "dcterms:modified");
      parsed.metadata.appendChild(modified);
    }
    modified.textContent = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  }
  parsed.files[parsed.opfPath] = serialize(parsed.document);
  return writeBookZip(parsed.files);
}

export async function parseFb2(file) {
  if (file.size > MAX_BOOK)
    throw new Error("Редактор FB2 поддерживает файлы не более 100 МБ");
  const document = parseXml(new Uint8Array(await file.arrayBuffer())),
    root = document.documentElement;
  const info = child(child(root, "description"), "title-info");
  if (root.localName !== "FictionBook" || root.namespaceURI !== FB || !info)
    throw new Error("Неизвестная структура FB2");
  const fields = emptyFields();
  fields.title = text(child(info, "book-title"));
  fields.artist = children(info, "author")
    .map(
      (author) =>
        ["first-name", "middle-name", "last-name"]
          .map((name) => text(child(author, name)))
          .filter(Boolean)
          .join(" ") || text(child(author, "nickname")),
    )
    .filter(Boolean)
    .join("; ");
  fields.genre = children(info, "genre").map(text).join("; ");
  fields.comment =
    children(child(info, "annotation"), "p").map(text).join("\n") ||
    text(child(info, "annotation"));
  fields.year = text(child(info, "date"));
  fields.language = text(child(info, "lang"));
  const sequence = child(info, "sequence");
  fields.series = sequence?.getAttribute("name") || "";
  fields.seriesIndex = sequence?.getAttribute("number") || "";
  const image = child(child(info, "coverpage"), "image"),
    reference =
      image?.getAttributeNS(XLINK, "href") || image?.getAttribute("href");
  const binary = reference?.startsWith("#")
    ? children(root, "binary").find((node) => node.id === reference.slice(1))
    : null;
  let cover;
  if (binary)
    cover = {
      data: base64Decode(text(binary)),
      mime: binary.getAttribute("content-type") || "image/jpeg",
    };
  return {
    fields,
    cover,
    warnings: [
      "Жанры FB2 записываются стандартными кодами, например sf или nonf_biography",
    ],
    editable: true,
    document,
    root,
    info,
  };
}
const FB_ORDER = [
  "genre",
  "author",
  "book-title",
  "annotation",
  "keywords",
  "date",
  "coverpage",
  "lang",
  "src-lang",
  "translator",
  "sequence",
];
function appendFb(parsed, node) {
  const position = FB_ORDER.indexOf(node.localName);
  const after = elements(parsed.info).find(
    (item) => FB_ORDER.indexOf(item.localName) > position,
  );
  parsed.info.insertBefore(node, after || null);
}
function setFb(parsed, name, value) {
  let node = child(parsed.info, name);
  if (!value) {
    node?.remove();
    return null;
  }
  if (!node) {
    node = newElement(parsed.document, FB, name);
    appendFb(parsed, node);
  }
  node.textContent = value;
  return node;
}
export async function writeFb2(file, changes) {
  const parsed = await parseFb2(file);
  for (const [key, label] of [
    ["title", "Название"],
    ["artist", "Автор"],
    ["genre", "Жанр"],
    ["language", "Язык"],
  ])
    required(changes, key, label);
  if (Object.hasOwn(changes, "title"))
    setFb(parsed, "book-title", changes.title);
  if (Object.hasOwn(changes, "language"))
    setFb(parsed, "lang", changes.language);
  if (Object.hasOwn(changes, "artist")) {
    const names = changes.artist
        .split(";")
        .map((value) => value.trim())
        .filter(Boolean),
      existing = children(parsed.info, "author");
    for (let i = 0; i < Math.max(existing.length, names.length); i++) {
      if (!names[i]) {
        existing[i]?.remove();
        continue;
      }
      const author = existing[i] || newElement(parsed.document, FB, "author");
      if (!existing[i]) appendFb(parsed, author);
      for (const part of elements(author))
        if (
          ["first-name", "middle-name", "last-name", "nickname"].includes(
            part.localName,
          )
        )
          part.remove();
      // Nickname is the schema-supported full-name alternative; keep id/homepage/email.
      author.insertBefore(
        newElement(parsed.document, FB, "nickname", names[i]),
        author.firstChild,
      );
    }
  }
  if (Object.hasOwn(changes, "genre")) {
    const genres = changes.genre
      .split(";")
      .map((value) => value.trim())
      .filter(Boolean);
    if (
      !genres.length ||
      genres.some((value) => !/^[a-z][a-z0-9_]*$/.test(value))
    )
      throw new Error(
        "Жанр FB2 задаётся кодом, например sf или nonf_biography; несколько кодов разделяйте ;",
      );
    children(parsed.info, "genre").forEach((node) => node.remove());
    for (const value of genres)
      appendFb(parsed, newElement(parsed.document, FB, "genre", value));
  }
  if (Object.hasOwn(changes, "comment")) {
    let annotation = child(parsed.info, "annotation");
    if (!changes.comment) annotation?.remove();
    else {
      if (!annotation) {
        annotation = newElement(parsed.document, FB, "annotation");
        appendFb(parsed, annotation);
      }
      annotation.textContent = "";
      for (const line of changes.comment.split(/\r?\n/))
        annotation.appendChild(newElement(parsed.document, FB, "p", line));
    }
  }
  if (Object.hasOwn(changes, "year")) {
    if (changes.year && !/^\d{4}(?:-\d{2}-\d{2})?$/.test(changes.year))
      throw new Error("Дата FB2: ГГГГ или ГГГГ-ММ-ДД");
    const date = setFb(parsed, "date", changes.year);
    if (date)
      date.setAttribute(
        "value",
        changes.year.length === 4 ? `${changes.year}-01-01` : changes.year,
      );
  }
  if (
    Object.hasOwn(changes, "series") ||
    Object.hasOwn(changes, "seriesIndex")
  ) {
    const name = changes.series ?? parsed.fields.series,
      index =
        changes.seriesIndex ??
        (changes.series === "" ? "" : parsed.fields.seriesIndex);
    if (index && !name)
      throw new Error("Для номера в серии сначала укажите название серии");
    if (index && !/^\d+$/.test(index))
      throw new Error(
        "Номер в серии FB2 должен быть целым неотрицательным числом",
      );
    let sequence = child(parsed.info, "sequence");
    if (!name) sequence?.remove();
    else {
      if (!sequence) {
        sequence = newElement(parsed.document, FB, "sequence");
        appendFb(parsed, sequence);
      }
      sequence.setAttribute("name", name);
      if (index) sequence.setAttribute("number", index);
      else sequence.removeAttribute("number");
    }
  }
  if (Object.hasOwn(changes, "cover")) {
    let page = child(parsed.info, "coverpage");
    if (changes.cover === null) page?.remove();
    else {
      let id = `dowlit-cover.${changes.cover.mime === "image/png" ? "png" : "jpg"}`,
        index = 1;
      while (all(parsed.document, "*").some((node) => node.id === id))
        id = `dowlit-cover-${index++}.${changes.cover.mime === "image/png" ? "png" : "jpg"}`;
      const binary = newElement(
        parsed.document,
        FB,
        "binary",
        base64Encode(changes.cover.data),
      );
      binary.setAttribute("id", id);
      binary.setAttribute("content-type", changes.cover.mime);
      parsed.root.appendChild(binary);
      if (!page) {
        page = newElement(parsed.document, FB, "coverpage");
        appendFb(parsed, page);
      }
      let image = child(page, "image");
      if (!image) {
        image = newElement(parsed.document, FB, "image");
        page.appendChild(image);
      }
      image.setAttributeNS(XLINK, "l:href", `#${id}`);
    }
  }
  const bytes = serialize(parsed.document);
  if (bytes.length > MAX_BOOK)
    throw new Error("Обновлённый FB2 превышает 100 МБ");
  return new Blob([bytes], { type: "application/x-fictionbook+xml" });
}
