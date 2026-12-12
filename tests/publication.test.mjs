import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { preparePages } from "../scripts/prepare-pages.mjs";

test("Pages config preserves subpaths and keeps downloads local to the selected repository", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "dowlit-pages-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pages = ["index.html", "guide.html", "changes.html", "privacy.html"];
  for (const name of pages) {
    const html =
      name === "index.html"
        ? readFileSync(new URL("../site/index.html", import.meta.url))
        : "<head></head><body></body>";
    writeFileSync(join(dir, name), html);
  }
  const env = {
    GITHUB_REPOSITORY: "example-user/books",
    PAGES_BASE_URL: "https://example-user.github.io/books",
  };
  preparePages(dir, env);
  for (const name of pages) {
    const html = readFileSync(join(dir, name), "utf8");
    assert.ok(
      html.includes(
        'rel="canonical" href="' +
          env.PAGES_BASE_URL +
          "/" +
          (name === "index.html" ? "" : name) +
          '"',
      ),
    );
    assert.ok(
      html.includes('content="' + env.PAGES_BASE_URL + '/cabinet.png"'),
    );
    if (name === "index.html") {
      assert.match(
        html,
        /href="https:\/\/github\.com\/example-user\/books\/issues"/,
      );
      assert.ok(html.includes('href="dowlit-extension-{{version}}.zip"'));
      assert.ok(!html.includes("data-repository"));
      assert.ok(!html.includes("data-source"));
      const [main, footer] = html.split('<footer id="code">');
      assert.ok(!main.includes(">Репозиторий</a>"));
      assert.ok(
        footer.includes(
          'href="https://github.com/example-user/books">Репозиторий</a>',
        ),
      );
    }
  }
});
test("Pages rejects unsafe deployment addresses before changing any file", () => {
  for (const [repo, url] of [
    ["foo/bar", "javascript:alert(1)"],
    ["owner/..", "https://example.org/"],
    ["foo/bar", "https://user:password@example.org/"],
    ['user/foo"><script>', "https://example.org/"],
  ]) {
    assert.throws(
      () =>
        preparePages("not-used", {
          GITHUB_REPOSITORY: repo,
          PAGES_BASE_URL: url,
        }),
      /GITHUB_REPOSITORY|HTTPS/,
    );
  }
});
test("public source contains the required workflows, guide, notices, and all extension modules", () => {
  const read = (name) =>
    readFileSync(new URL("../" + name, import.meta.url), "utf8");
  const list = JSON.parse(read("scripts/source-files.json"));
  assert.equal(new Set(list).size, list.length);
  for (const file of [
    ".github/workflows/pages.yml",
    ".github/workflows/release-draft.yml",
    ".github/workflows/check.yml",
    "docs/CHANGELOG.md",
    "docs/GUIDE.md",
    "PRIVACY.md",
    "LICENSE",
    "scripts/prepare-pages.mjs",
    "scripts/prepare-github.mjs",
    "tests/browser-site.mjs",
    "tests/browser-audio-batch.mjs",
  ])
    assert.ok(list.includes(file), file);
  for (const [, file] of read("scripts/build-extension.mjs").matchAll(
    /^\s*"(src\/[^"]+)",/gm,
  ))
    assert.ok(list.includes(file), file);
  for (const file of list)
    assert.doesNotMatch(
      file,
      /(^|\/)(config\.json|\.git|\.env.*|\.dowlit[^/]*|book\.json|dist|node_modules)(\/|$)|\.(mp3|m4a|m4b|epub|fb2|sqlite|pem|zip)$/i,
    );
});
