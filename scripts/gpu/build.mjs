// Optional maintainer build. The extension ships the prebuilt local module.
import { build } from "esbuild";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
const dir = dirname(fileURLToPath(import.meta.url));
const vendor = resolve(dir, "../../src/hall/vendor");
const read = (name) => readFileSync(resolve(dir, name), "utf8");
const replace = (source, from, to) => {
  if (!source.includes(from))
    throw Error("Unexpected Ultra Text source: " + from);
  return source.replace(from, to);
};
// Select the ordinary JS / GPU paths without attempting to load worker scripts
// or compile WASM under the extension's script-src 'self' policy.
function omit(source, start, end, substitute) {
  const i = source.indexOf(start),
    j = source.indexOf(end, i + start.length);
  if (i < 0 || j < 0) throw Error("Unexpected Ultra Text feature: " + start);
  return source.slice(0, i) + substitute + "\n" + source.slice(j);
}
const offline = {
  name: "dowlit-gpu",
  setup(b) {
    // Reuse all core classes from the existing WebGL module, so Three's
    // caches, scene ids and instanceof checks are shared by both renderers.
    b.onLoad({ filter: /\/three\/build\/three\.core\.js$/ }, ({ path }) => ({
      contents: `
      export * from "./three.module.min.js";
      import { MathUtils, TextureUtils } from "./three.module.min.js";
      export const { RAD2DEG, floorPowerOfTwo, generateUUID } = MathUtils;
      export const { getByteLength } = TextureUtils;
      export { ReversedDepthFuncs, isTypedArray, yieldToMain } from "../src/utils.js";
      `,
      resolveDir: dirname(path),
    }));
    b.onResolve({ filter: /^\.\/three\.module\.min\.js$/ }, ({ path }) => ({
      path,
      external: true,
    }));
    b.onResolve(
      { filter: /^\.\.\/\.\.\/src\/hall\/(craft|layout)\.js$/ },
      ({ path }) => ({
        path: path.replace("../../src/hall/", "../"),
        external: true,
      }),
    );
    b.onLoad(
      { filter: /\/ultra-text\/dist\/slug\/coverage\.js$/ },
      ({ path }) => {
        // Three r188 requires explicit registration after assigning NodeCode.code.
        let contents = replace(
          read(path),
          "{ isGlobal: g0 }",
          "{ isGlobal: g0, getIncludes: () => [] }",
        );
        contents = replace(
          contents,
          "b.shaderStage).code = this.#c;",
          "b.shaderStage).code = this.#c; b.addCode(codeKey(this.#fn));",
        );
        return { contents, resolveDir: dirname(path) };
      },
    );
    b.onLoad(
      {
        filter:
          /\/ultra-text\/dist\/(atlas\/cpuWorker|windfoil\/trace\/traceWorker)\.js$/,
      },
      ({ path }) => {
        // The no-Worker branches remain intact. Remove even unreachable URLs
        // pointing at npm's worker assets, which do not ship in the extension.
        const end = path.endsWith("cpuWorker.js")
          ? "var NOOP_PREWARMED"
          : "function prepareTraceWorker(";
        const contents = omit(
          read(path),
          "function spawnWorker() {",
          end,
          "function spawnWorker() { return null; }",
        );
        return { contents, resolveDir: dirname(path) };
      },
    );
    b.onLoad(
      {
        filter:
          /\/ultra-text\/dist\/atlas\/(cpuSdfWasm|appendAtlas|colorGlyphs)\.js$/,
      },
      ({ path }) => {
        let contents = read(path);
        if (path.endsWith("cpuSdfWasm.js")) {
          contents = omit(
            contents,
            "var WASM_B64 =",
            "export { SEED_COST",
            `
        function prewarmCpuSdfWasm(){return false}
        function encodeSdfWasm(){return null}
        function encodeSdfWasmSlices(){return null}`,
          );
        } else if (path.endsWith("appendAtlas.js")) {
          contents = omit(
            contents,
            "var GUSTAVSON_WASM_B64 =",
            "function alignScratch",
            "function encodeGustavsonSdfPatch(){return null}",
          );
        } else {
          contents = omit(
            contents,
            "var COLOR_WASM_PAGE =",
            "function rowHasWords",
            "",
          );
          contents = omit(
            contents,
            "function decodeColorWasm",
            "function encodeColorBand",
            `
        function prewarmColorGlyphsWasm(){return false}
        function tryColorWasm(){return null}`,
          );
        }
        return { contents, resolveDir: dirname(path) };
      },
    );
  },
};
const {
  metafile,
  outputFiles: [out],
} = await build({
  absWorkingDir: dir,
  stdin: {
    contents: `export {shaders} from "./materials.js";
    export {WebGPURenderer} from "three/webgpu";
    export {DomText} from "ultra-text";`,
    resolveDir: dir,
    loader: "js",
  },
  bundle: true,
  metafile: true,
  write: false,
  format: "esm",
  target: "chrome120",
  minify: true,
  legalComments: "inline",
  define: { Worker: "undefined" },
  plugins: [offline],
});
const allowed = new Set([
  "./three.module.min.js",
  "../layout.js",
  "../craft.js",
]);
for (const entry of Object.values(metafile.outputs)) {
  for (const { kind, path } of entry.imports) {
    if (kind !== "import-statement" || !allowed.has(path))
      throw Error("Unexpected dependency: " + path);
  }
}
const blocked = out.text.match(
  /\beval\s*\(|\bnew\s+(?:Worker|Function)\s*\(|\bWebAssembly\b|AGFzbQE|\.worker-[\w-]+\.js|\bimport\s*\(|\bfetch\s*\(|XMLHttpRequest/,
);
if (blocked) throw Error("Unsupported in the offline module: " + blocked[0]);
const notices = [
  "three/LICENSE",
  "@chenglou/pretext/LICENSE",
  ...[
    "LICENSE",
    "THIRD_PARTY_NOTICES.md",
    "licenses/GLYPH-MIT.txt",
    "licenses/SLUG-MIT.txt",
    "licenses/WINDFOIL-APACHE-2.0.txt",
  ].map((n) => "ultra-text/" + n),
];
const preamble = `Dowlit WebGPU renderer
Three.js 0.188.0 (WebGPU and TSL), Ultra Text 1.7.0 and Pretext 1.0.0.
Dowlit changes to Ultra Text: register Slug WGSL shaders for Three.js r188,
omit worker and WASM acceleration in favor of built-in JavaScript/WebGPU paths.
See scripts/gpu for the reproducible build and source changes.`;
const license =
  [
    preamble,
    ...notices.map(
      (name) => name + "\n\n" + read("node_modules/" + name).trim(),
    ),
  ].join("\n\n") + "\n";
writeFileSync(resolve(vendor, "gpu-LICENSE.txt"), license);
writeFileSync(resolve(vendor, "gpu.module.min.js"), out.contents);
console.log("WebGPU module", out.contents.length, "bytes");
