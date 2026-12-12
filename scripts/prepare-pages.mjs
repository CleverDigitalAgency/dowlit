// Only change the deployment directory. Downloadable ZIPs remain reproducible.
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { join } from "node:path";

export function preparePages(
  directory,
  { GITHUB_REPOSITORY: repo, PAGES_BASE_URL: base },
) {
  if (
    !/^[a-z\d-]+\/[a-z\d_.-]+$/i.test(repo || "") ||
    repo.endsWith("/.") ||
    repo.endsWith("/..")
  )
    throw Error("Укажите GITHUB_REPOSITORY в виде owner/repo.");
  const url = new URL(base);
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !/^\/[a-zA-Z0-9._/-]*$/.test(url.pathname)
  )
    throw Error("Нужен адрес GitHub Pages с HTTPS без параметров.");
  const home = url.href.replace(/\/*$/, "/");
  const github = "https://github.com/" + repo;
  for (const page of [
    "index.html",
    "guide.html",
    "privacy.html",
    "changes.html",
  ]) {
    const dest = join(directory, page);
    const canonical = page === "index.html" ? home : home + page;
    const head = [
      '<link rel="canonical" href="' + canonical + '">',
      '<meta property="og:url" content="' + canonical + '">',
      '<meta property="og:image" content="' + home + 'cabinet.png">',
      '<meta property="og:image:alt" content="Книжные шкафы и проигрыватель в кабинете Dowlit">',
      '<meta name="twitter:card" content="summary_large_image">',
    ];
    const raw = readFileSync(dest, "utf8");
    if (raw.includes('rel="canonical"'))
      throw Error("Запустите сборку заново перед публикацией.");
    let result = raw.replace("</head>", head.join("\n") + "\n</head>");
    if (page === "index.html") {
      result = result
        .replace(
          /<a\b[^>]*data-repository[^>]*>[^<]*<\/a>/,
          '<a class="wide" href="' + github + '">GitHub ↗</a>',
        )
        .replace(
          /<a\b[^>]*data-issues[^>]*>/,
          '<a href="' + github + '/issues">',
        )
        .replace(
          '<a href="changes.html">',
          '<a href="' + github + '">Репозиторий</a>\n<a href="changes.html">',
        );
      if (
        !result.includes(github + '/issues"') ||
        !result.includes(">GitHub ↗</a>")
      )
        throw Error("Проверьте ссылки GitHub в site/index.html.");
    }
    writeFileSync(dest, result);
  }
  return home;
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const home = preparePages(
    fileURLToPath(new URL("../dist/site/", import.meta.url)),
    process.env,
  );
  console.log("Подготовлен сайт для " + home);
}
