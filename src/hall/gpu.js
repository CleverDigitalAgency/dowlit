// Loaded only when WebGPU is requested and the browser exposes an adapter.
import { WebGPURenderer, DomText, shaders } from "./vendor/gpu.module.min.js";
import { paintType, typeset } from "./gpu-text.js";
import { W } from "./layout.js";

// Share geometry, animations, picking and the original, mutable scene graph.
// Only materials and text layers are specific to this backend.
export async function createGPU({
  stage,
  maps,
  shader,
  world,
  visible,
  wake,
  fail,
}) {
  const canvas = document.createElement("canvas");
  canvas.id = "gpu-stage";
  canvas.setAttribute("aria-hidden", "true");
  const renderer = new WebGPURenderer({
    canvas,
    antialias: true,
    powerPreference: "high-performance",
  });
  let native;
  try {
    await renderer.init();
    if (!renderer.backend.isWebGPUBackend) throw Error("WebGPU недоступен.");
    native = shaders(maps);
  } catch (error) {
    renderer.dispose().catch(() => {});
    throw error;
  }
  const device = renderer.backend.device;
  const materials = new Map(
    Object.entries(shader.materials).map(([name, mat]) => [
      mat,
      native.materials[name],
    ]),
  );
  const roots = new Map();
  let closed = false,
    failed = false,
    dirty = true,
    building = false,
    task = 0;
  let eye = 0;
  function lost() {
    if (closed || failed) return;
    failed = true;
    fail("Соединение с WebGPU потеряно.");
  }
  function invalid() {
    if (closed || failed) return;
    failed = true;
    fail("Не удалось отрисовать зал в WebGPU.");
  }
  renderer.onDeviceLost = lost;
  device.lost.then(lost);
  device.addEventListener("uncapturederror", invalid);
  renderer.setClearColor(0xa89270);

  function mount(root, books) {
    const row = { root, books, links: [], queued: !!books };
    roots.set(root, row);
    root.traverse((mesh) => {
      if (!mesh.isMesh) return;
      const base = mesh.material;
      if (!materials.has(base))
        materials.set(
          base,
          native.make(base.uniforms.tex.value, !!base.defines?.PRINT_FACE),
        );
      row.links.push([mesh, base]);
      mesh.material = materials.get(base);
    });
  }
  function unmount(row, restore) {
    roots.delete(row.root);
    row.controller?.abort();
    if (row.type) {
      row.type.removeFromParent();
      row.type.dispose();
      if (restore && row.root.parent === world) paintType(row.books, true);
    }
    for (const [mesh, base] of row.links) {
      mesh.material = base;
      if (base.defines?.PRINT_FACE) {
        materials.get(base)?.dispose();
        materials.delete(base);
      }
    }
  }
  function sync() {
    dirty = false;
    for (const row of roots.values())
      if (row.root.parent !== world) unmount(row, false);
    for (const { books } of visible.values())
      if (!roots.has(books.group)) mount(books.group, books);
    for (const root of world.children) if (!roots.has(root)) mount(root);
    schedule();
  }
  // Serialize asynchronous font work. Cover decoding, folder changes and
  // long jumps can evict the target cabinet while a font is being prepared.
  function next() {
    let result;
    for (const row of roots.values()) {
      if (!row.queued || row.root.parent !== world) continue;
      if (
        !result ||
        Math.abs(row.root.position.x - eye) <
          Math.abs(result.root.position.x - eye)
      )
        result = row;
    }
    return result;
  }
  function schedule() {
    if (!task && !closed && !failed && !building && next())
      task = requestAnimationFrame(load);
  }
  async function load() {
    task = 0;
    const row = next();
    if (!row || closed || failed) return;
    row.queued = false;
    building = true;
    row.controller = new AbortController();
    try {
      const type = await typeset(
        DomText,
        renderer,
        row.books,
        row.controller.signal,
      );
      if (!type) return;
      if (
        closed ||
        failed ||
        row.root.parent !== world ||
        roots.get(row.root) !== row
      ) {
        type.dispose();
        return;
      }
      row.type = type;
      paintType(row.books, false);
      row.root.add(type);
      wake();
    } catch (error) {
      if (
        !closed &&
        !failed &&
        !row.controller.signal.aborted &&
        row.root.parent === world
      ) {
        console.warn("Ultra Text", error.name);
        failed = true;
        fail("Не удалось подготовить надписи Ultra Text.");
      }
    } finally {
      row.controller = null;
      building = false;
      schedule();
    }
  }
  function dispose() {
    if (closed) return;
    closed = true;
    cancelAnimationFrame(task);
    device.removeEventListener("uncapturederror", invalid);
    if (canvas.isConnected) stage.style.opacity = "";
    canvas.remove();
    for (const row of roots.values()) unmount(row, true);
    for (const mat of materials.values()) mat.dispose();
    native.materials.shadow.map.dispose();
    materials.clear();
    renderer.dispose().catch(() => {});
  }
  return {
    renderer,
    dispose,
    detach(books) {
      // Dispose Ultra Text before the atlas owner releases its own meshes.
      const row = roots.get(books.group);
      if (row) unmount(row, false);
      dirty = true;
    },
    changed() {
      dirty = true;
    },
    get pending() {
      return dirty || building || !!task;
    },
    get glyphs() {
      let count = 0;
      for (const row of roots.values()) count += row.type?.stats.glyphs || 0;
      return count;
    },
    render(camera, index) {
      if (closed || failed) return;
      eye = index * W;
      if (dirty) sync();
      native.mood.value.copy(shader.mood.value);
      native.hot.value = shader.hot.value;
      renderer.render(world, camera);
      if (!canvas.isConnected) {
        stage.before(canvas);
        stage.style.opacity = "0";
      }
    },
  };
}
