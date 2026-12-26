import { cabinetArt, disposeArt } from "./jackets.js";
import { createPress } from "./print.js";
import { watchDisplay } from "./display.js";
import { turntable, globeDisplay } from "./curios.js";
import * as T from "./vendor/three.module.min.js";
import { W, Y, P, clamp, paper, shaders, textures, themes } from "./craft.js";
import { casework, wallEnd, floorAndCeiling, fillSection } from "./cabinet.js";
import { shelfRows, jacket } from "./layout.js";
import { windowArt } from "./window.js";

const naturalTan = Math.tan((61 * Math.PI) / 360);
const reduced = matchMedia("(prefers-reduced-motion: reduce)");
const vec = new T.Vector3();
const keys = new Set();
const edgeTravel = W / 2 - 0.23;
const intro = { z: 3.83, y: 1.575, yaw: -0.351, pitch: -0.016 };
const stopEvents = () =>
  document.querySelector("dialog[open]") ||
  document.body.classList.contains("fallback");

export async function createRoom(canvas, cb) {
  let gl,
    gpu,
    renderer,
    observer,
    loading = false,
    webglReason = "",
    revision = 0;
  const world = new T.Scene(),
    camera = new T.PerspectiveCamera(61, 1, 0.038, 23);
  camera.rotation.order = "YXZ";
  const maps = await textures();
  maps.window = paper(windowArt());
  const shader = shaders(maps);
  const press = createPress(shader);
  const types = new Map(),
    mats = shader.materials;
  const visible = new Map();
  let deckIndex = -1,
    lastSpin = 0;
  let units = [],
    walls = [],
    left = 0,
    right = 0,
    max = 0,
    middle = 0,
    uid = 0,
    theme = cb.theme;
  let tan = naturalTan,
    w = 1,
    h = 1,
    form = 0,
    hot = null,
    drag = null,
    moving = 0,
    frame = 0,
    last = 0,
    nativeWidth = 0,
    nativeHeight = 0,
    quality = 1,
    active = false;
  let hold = null,
    framedIndex = null,
    previousHud = "",
    goal = {},
    current = {},
    duration = 0.115,
    scale = 1,
    needFull = true;
  const wave = () => {
    if (!frame && !document.hidden) frame = requestAnimationFrame(draw);
  };
  function wake(full = true) {
    if (full !== false) {
      needFull = true;
      wave();
    }
  }
  function engine() {
    return gpu ? "webgpu" : renderer ? "webgl" : "list";
  }
  // The input canvas is permanent. Both renderers share the same scene,
  // motion state and selection, even when a device is lost mid-gesture.
  function activate(reason) {
    observer?.disconnect();
    observer = null;
    renderer = gpu?.renderer ?? gl;
    if (!gpu && gl?.getContext().isContextLost()) {
      renderer = null;
      reason = "Потеряна связь с WebGL.";
    }
    previousHud = "";
    cb.graphics?.({ active: engine(), reason, pending: false });
    if (!renderer) return;
    camera.coordinateSystem = gpu
      ? T.WebGPUCoordinateSystem
      : T.WebGLCoordinateSystem;
    camera.updateProjectionMatrix();
    observer = watchDisplay(canvas, renderer, resize);
    last = 0;
    wake();
  }
  function useGL(reason = "") {
    ++revision;
    loading = false;
    const old = gpu;
    gpu = null;
    old?.dispose();
    press.invalidate();
    if (!gl) {
      try {
        gl = new T.WebGLRenderer({
          canvas,
          alpha: false,
          antialias: true,
          powerPreference: "high-performance",
        });
        gl.setClearColor(0xa89270);
        // Three restores its resources first. The context may have been
        // reclaimed while this canvas was hidden behind the WebGPU view.
        const restore = () => {
          if (!gpu) {
            press.invalidate();
            activate(webglReason);
          }
        };
        canvas.addEventListener("webglcontextlost", restore);
        canvas.addEventListener("webglcontextrestored", restore);
      } catch {
        gl = null;
        reason = [reason, "WebGL 2 недоступен."].filter(Boolean).join(" ");
      }
    }
    webglReason = reason;
    activate(reason);
  }
  async function setRenderer(mode = "auto") {
    if (mode === "webgl") return useGL();
    if (gpu || loading) return;
    if (!navigator.gpu) return useGL("WebGPU недоступен в этом браузере.");
    const ticket = ++revision;
    loading = true;
    cb.graphics?.({ active: engine(), pending: true });
    const fail = (reason) => {
      if (ticket === revision) useGL(reason);
    };
    // A slow or superseded request must never replace a later selection.
    const request = import("./gpu.js")
      .then(({ createGPU }) => {
        if (ticket !== revision) return;
        return createGPU({
          stage: canvas,
          maps,
          shader,
          world,
          visible,
          wake,
          fail,
        });
      })
      .then((result) => {
        if (ticket !== revision) {
          result?.dispose();
          return;
        }
        gpu = result;
        loading = false;
        press.release();
        activate("");
      })
      .catch(() => fail("Не удалось запустить WebGPU."));
    let timer;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => {
        fail("WebGPU слишком долго запускается.");
        resolve();
      }, 10000);
    });
    await Promise.race([request, timeout]);
    clearTimeout(timer);
  }
  function setMood(name) {
    if (!themes[name]) return;
    theme = name;
    shader.mood.value.set(...themes[name].tone);
    wake();
  }
  // Swap only the books. Furniture, the playing record, the camera and
  // the search selection survive a switch between print and artwork.
  function dress(i, entry) {
    const old = entry.books;
    const books = fillSection(
      units[i],
      i,
      shader,
      () => ++uid,
      entry.rows,
      cb.illustrated() ? entry.images : null,
    );
    books.group.position.x = i * W;
    world.add(books.group);
    if (old) {
      if (hold && framedIndex === i)
        hold = books.items.find((item) => item.b === hold.b);
      if (hot && old.items.includes(hot)) {
        hot = books.items.find((item) => item.b === hot.b);
        shader.hot.value = hot?.key ?? -1;
      }
      gpu?.detach(old);
      old.dispose();
      press.invalidate();
      wake();
    }
    entry.books = books;
    gpu?.changed();
  }
  function getArt(i, entry) {
    if (
      !cb.illustrated() ||
      entry.loading ||
      entry.images ||
      !units[i].items.some((b) => b.cover)
    )
      return;
    entry.loading = true;
    const alive = () => visible.get(i) === entry;
    cabinetArt(units[i].items, alive).then((images) => {
      if (!alive()) {
        disposeArt(images);
        return;
      }
      entry.images = images;
      entry.loading = false;
      if (cb.illustrated() && images.size) dress(i, entry);
    });
  }
  function changeCovers() {
    for (const [i, entry] of visible) {
      if (entry.images?.size) dress(i, entry);
      else getArt(i, entry);
    }
  }
  function addSection(i) {
    if (i < 0 || i >= units.length || visible.has(i)) return;
    const u = units[i],
      key = i === units.length - 1;
    if (!types.has(key)) types.set(key, casework(mats, key));
    const furniture = types.get(key).clone();
    furniture.position.x = i * W;

    const rows = shelfRows(u.kind, i - deckIndex);
    const featured = rows === 3;
    if (featured) {
      const deck = i === deckIndex;
      const prop = deck ? "deck" : "globe";
      if (!types.has(prop))
        types.set(prop, deck ? turntable(shader) : globeDisplay(shader));
      const display = types.get(prop).clone();
      display.position.y = Y;
      furniture.add(display);
    }
    world.add(furniture);
    const entry = {
      rows,
      furniture,
      disc: furniture.getObjectByName("platter"),
      arm: furniture.getObjectByName("pickup"),
    };
    visible.set(i, entry);
    dress(i, entry);
    getArt(i, entry);
  }
  function removeSection(i) {
    const entry = visible.get(i);
    if (!entry) return;
    entry.furniture.removeFromParent();
    gpu?.detach(entry.books);
    entry.books.dispose();
    if (entry.images) disposeArt(entry.images);
    visible.delete(i);
  }
  function populate(force = false) {
    const idx = clamp(Math.round(current.x / W), 0, units.length - 1);
    if (!force && form === idx) return;
    form = idx;
    for (const i of visible.keys()) if (Math.abs(i - idx) > 6) removeSection(i);
    addSection(idx);
    for (let radius = 1; radius <= 5; radius++) {
      addSection(idx - radius);
      addSection(idx + radius);
    }
  }
  function introPose() {
    const z = w / h < 0.78 ? 3.05 : intro.z;
    const yaw = units.length < 3 || w / h < 0.8 ? 0 : intro.yaw;
    return {
      ...intro,
      z,
      yaw,
      x: clamp(
        (deckIndex > 0 ? (deckIndex - 1) * W : middle) + Math.tan(yaw) * z,
        -0.39,
        max + 0.39,
      ),
    };
  }
  // Fit the cabinet rails, four shelf faces and nameplate between the
  // toolbar and transport. Only spend spare horizontal space on the book.
  function widthFit() {
    return 0.23 + ((W + 0.31) * h) / (2 * tan * w);
  }
  function maxDepth() {
    return Math.max(4.59, widthFit());
  }
  function focus(index, depth = 2.39, item) {
    const top = Math.min(h * 0.22, w <= 615 ? 96 : 74);
    const bottom = Math.min(h * 0.26, w <= 785 ? 119 : 76);
    const usable = h - top - bottom;
    const z = Math.max(
      depth,
      widthFit(),
      0.235 + (2.13 * h) / (2 * tan * usable),
    );
    const span = (z - 0.23) * tan;
    const spare = Math.max(0, (span * w) / h - (W + 0.31) / 2);
    const offset = item ? clamp(item.x * 0.26, -spare, spare) : 0;
    return {
      x: index * W + offset,
      z,
      y: 1.6 + ((top - bottom) * span) / h,
      yaw: 0,
      pitch: 0,
    };
  }
  function build(index) {
    press.release();
    clearPin();
    resetHover();
    keys.clear();
    for (const i of visible.keys()) removeSection(i);
    for (const f of walls) {
      f.removeFromParent();
      f.children.forEach((o) => o.geometry.dispose());
    }
    units = cb.units();
    deckIndex = units.findIndex((u) => u.kind === "audio");
    if (!units.length) units = [{ kind: "text", items: [] }];
    max = (units.length - 1) * W;
    middle = max / 2;
    const wing = Math.max(1.32, 3.06 - max / 2);
    left = -W / 2 - wing;
    right = max + W / 2 + wing;
    const base = floorAndCeiling(mats, left, right);
    walls = [base];
    for (const side of [-1, 1]) {
      const end = wallEnd(mats, 7.5);
      end.position.set(side === -1 ? left : right, 0, 3.25);
      end.rotation.y = side === -1 ? Math.PI / 2 : -Math.PI / 2;
      walls.push(end);
    }
    for (const part of walls) world.add(part);
    framedIndex = index ?? Math.max(0, deckIndex);
    goal = focus(framedIndex);
    current = { ...goal };
    previousHud = "";
    populate(true);
    wake();
  }
  function limits(p) {
    p.z = clamp(p.z, 0.69, maxDepth());
    p.pitch = clamp(p.pitch, -0.78, 0.72);
    p.yaw = clamp(p.yaw, -1.32, 1.32);
    p.x = clamp(p.x, -edgeTravel, max + edgeTravel);
    const m = clamp((p.z - 0.76) / 2.68, 0, 1);
    p.y = clamp(p.y, 0.62 + 0.69 * m, 2.65 - 0.93 * m);
  }
  function aim(p, t = 0.158) {
    clearPin();
    resetHover();
    Object.assign(goal, p);
    limits(goal);
    duration = t;
    wave();
  }
  function home() {
    aim(introPose(), 0.19);
  }
  function go(index, depth) {
    index = clamp(index, 0, units.length - 1);
    const dest = focus(index, depth);
    if (Math.abs(dest.x - current.x) > 5 * W) {
      // Skip unvisited sections on a long jump from search or author index.
      current = { ...dest, z: reduced.matches ? dest.z : dest.z + 0.14 };
      wake();
    }
    aim(dest, 0.147);
    framedIndex = index;
  }
  function center(p) {
    return clamp(
      Math.round((p.x - Math.tan(p.yaw) * p.z) / W),
      0,
      units.length - 1,
    );
  }
  function step(n) {
    const index = center(goal) + n;
    go(index, goal.z < 1.25 ? 2.17 : Math.min(3.18, goal.z));
  }
  function view(kind) {
    if (kind === "home") return home();
    const i =
      kind === "text"
        ? units.findLastIndex((u) => u.kind === "text")
        : deckIndex;
    if (i >= 0) go(i);
    else cb.empty?.(kind);
  }
  function setCamera(p) {
    camera.position.set(p.x, p.y, p.z);
    camera.rotation.set(p.pitch, p.yaw, 0, "YXZ");
    camera.updateMatrixWorld();
  }
  // Project a screen point onto the front of the wall. Scale and translation
  // are solved together so a pinch holds the book under the fingers.
  function projected(x, y, p) {
    const f = camera.aspect;
    const ray = vec
      .set(((2 * x) / w - 1) * tan * f, (1 - (2 * y) / h) * tan, -1)
      .applyEuler(new T.Euler(p.pitch, p.yaw, 0, "YXZ"));
    const k = (p.z - 0.035) / Math.max(0.14, -ray.z);
    return { x: p.x + ray.x * k, y: p.y + ray.y * k };
  }
  function zoom(r, x = w / 2, y = h / 2, t = 0.105) {
    const z = clamp(goal.z * r, 0.69, maxDepth());
    if (Math.abs(z - goal.z) < 0.00001) return;
    const a = projected(x, y, goal);
    const yaw = goal.yaw * clamp(z / goal.z, 0.32, 1);
    const b = projected(x, y, { ...goal, z, yaw });
    aim({ z, yaw, x: goal.x + a.x - b.x, y: goal.y + a.y - b.y }, t);
  }
  const marker = cb.marker;
  marker.onclick = () => {
    if (hold) cb.select(hold.b);
  };
  function clearPin() {
    framedIndex = null;
    if (!hold) return;
    hold = null;
    marker.hidden = true;
    marker.removeAttribute("aria-label");
  }
  function pin(book) {
    const idx = units.findIndex((u) => u.items.includes(book));
    if (idx < 0) return;
    keys.clear();
    addSection(idx);
    const item = visible.get(idx).books.items.find((it) => it.b === book);
    if (!item) return;
    const dest = focus(idx, 2.39, item);
    // A short approach is easier to follow than flying past a long wall.
    const delta = current.x - dest.x;
    if (Math.abs(delta) > 1.65 * W)
      current = {
        ...dest,
        x: dest.x + Math.sign(delta) * 0.68,
        z: dest.z + 0.42,
      };
    aim(dest, 0.115);
    hold = item;
    framedIndex = idx;
    marker.setAttribute(
      "aria-label",
      book.title +
        " · Шкаф " +
        (idx + 1) +
        ", полка " +
        (item.shelf + 1) +
        ". Открыть карточку",
    );
    marker.hidden = false;
    marker.classList.remove("in-view");
    // Commit the reset even when the same title is selected twice at rest.
    void marker.offsetWidth;
    marker.focus({ preventScroll: true });
    wake();
  }
  // The marker is independent of hover. Project the printed face, so
  // keyboard activation and the highlight follow the exact same edition.
  function placeMarker() {
    if (
      !hold ||
      Math.abs(current.x - goal.x) > 0.45 ||
      Math.abs(current.yaw) + Math.abs(current.pitch) > 0.025 ||
      Math.abs(current.z - goal.z) > 0.27
    )
      return;
    const { x, y, z, w: width, h: height } = hold;
    const left = framedIndex * W + x - width / 2;
    const front = z + jacket.ink + (!gpu && hot === hold ? jacket.lift : 0);
    vec.set(left, y + height, front).project(camera);
    const snap = (v) => Math.round(v * devicePixelRatio) / devicePixelRatio;
    const sx = snap(((vec.x + 1) * w) / 2);
    const sy = snap(((1 - vec.y) * h) / 2);
    vec.set(left + width, y, front).project(camera);
    marker.style.transform = "translate3d(" + sx + "px," + sy + "px,0)";
    marker.style.width = snap(((vec.x + 1) * w) / 2) - sx + "px";
    marker.style.height = snap(((1 - vec.y) * h) / 2) - sy + "px";
    marker.classList.add("in-view");
  }
  function locate(x, y) {
    const pos = projected(x, y, current),
      index = Math.round(pos.x / W);
    if (!visible.has(index)) return null;
    const local = pos.x - index * W;
    if (Math.abs(local) > W / 2 - 0.034) return null;
    const items = visible.get(index).books.items;
    const item = items.find((it) => {
      const scale = (current.z - it.z) / (current.z - 0.035);
      const dx = (pos.x - current.x) * scale + current.x - index * W - it.x;
      const dy = (pos.y - current.y) * scale + current.y - it.y;
      return (
        dy >= -0.004 &&
        dy < it.h + 0.004 &&
        Math.abs(dx) <= it.w * 0.5 + (dx > 0 ? it.overhang : 0.002)
      );
    });
    return { index, local, y: pos.y, item };
  }
  function resetHover() {
    if (hot) {
      hot = null;
      shader.hot.value = -1;
      wake();
    }
    canvas.style.cursor = "grab";
    cb.hint(null);
  }
  function onDeck(where) {
    return (
      where &&
      where.index === deckIndex &&
      where.y > Y - 0.035 &&
      where.y < Y + P - 0.02 &&
      Math.abs(where.local) < 1.15
    );
  }
  function point(e) {
    if (stopEvents()) return;
    const where = locate(e.x, e.y);
    if (!where?.item) {
      resetHover();
      if (onDeck(where)) {
        canvas.style.cursor = "pointer";
        cb.hint({ deck: true }, e);
      }
      return;
    }
    const it = where.item;
    if (hot !== it) {
      hot = it;
      shader.hot.value = it.key;
      wake();
    }
    canvas.style.cursor = "pointer";
    cb.hint({ book: it.b }, e);
  }
  function onWheel(e) {
    if (stopEvents()) return;
    e.preventDefault();
    const mul = e.deltaMode === 1 ? 17 : e.deltaMode === 2 ? h : 1;
    let dx = e.deltaX * mul,
      dy = e.deltaY * mul;
    if (e.ctrlKey || e.metaKey) {
      zoom(
        Math.exp(clamp(dy * 0.0105, -0.6, 0.6)),
        e.clientX,
        e.clientY,
        0.036,
      );
      return;
    }
    // Continuous pixel deltas include the trackpad's own momentum. Never round,
    // debounce, add inertia, or advance a fixed number of shelves.
    const ratio = (2 * tan * goal.z) / h;
    const deep = goal.z < 1.88;
    if (deep && !e.shiftKey) {
      aim({ x: goal.x + dx * ratio, y: goal.y - dy * ratio }, 0.03);
    } else {
      const shift = Math.abs(dx) > Math.abs(dy) ? dx : dy;
      const target = goal.x + shift * ratio;
      if (
        (target < -edgeTravel && goal.yaw < 0) ||
        (target > max + edgeTravel && goal.yaw > 0)
      ) {
        const over =
          target < 0 ? target + edgeTravel : target - max - edgeTravel;
        aim(
          {
            x: target,
            yaw:
              Math.sign(goal.yaw) *
              Math.max(0, Math.abs(goal.yaw) - Math.abs(over) / goal.z),
          },
          0.045,
        );
      } else aim({ x: target }, Math.abs(shift) > 66 ? 0.067 : 0.036);
    }
  }
  function resize(width, height, pixelsX, pixelsY) {
    nativeWidth = pixelsX;
    nativeHeight = pixelsY;
    scale = 1;
    moving = 0;
    const changed = width !== w || height !== h;
    w = width;
    h = height;
    camera.aspect = w / h;
    tan = Math.max(naturalTan, 0.28 / camera.aspect);
    camera.fov = (Math.atan(tan) * 360) / Math.PI;
    camera.updateProjectionMatrix();
    if (changed && framedIndex !== null) {
      goal = focus(framedIndex, 2.39, hold);
      current = { ...goal };
    }
    wake();
  }
  function viewport() {
    // Only a sustained slow pan may trade resolution for frame time.
    // Never downsample a 1x desktop, and restore every pixel on the last frame.
    const factor = Math.min(
      1,
      Math.max(scale, w / nativeWidth, h / nativeHeight),
    );
    const width = Math.round(nativeWidth * factor),
      height = Math.round(nativeHeight * factor);
    const canvas = renderer.domElement;
    if (canvas.width !== width || canvas.height !== height)
      renderer.setSize(width, height, false);
    quality = (gpu ? canvas.width : gl.getContext().drawingBufferWidth) / w;
  }
  function keyMotion(dt) {
    if (!keys.size) return;
    const k = (plus, minus) =>
      (keys.has(plus) ? 1 : 0) - (keys.has(minus) ? 1 : 0);
    const dx = k("KeyD", "KeyA"),
      dz = k("KeyS", "KeyW"),
      turn = k("KeyQ", "KeyE");
    const a = goal.yaw,
      speed = dt * (keys.has("ShiftLeft") ? 3.55 : 1.91);
    aim(
      {
        x: goal.x + (Math.cos(a) * dx + Math.sin(a) * dz) * speed,
        z: goal.z + (-Math.sin(a) * dx + Math.cos(a) * dz) * speed,
        yaw: a + turn * dt * 1.28,
        y: goal.y + k("ArrowUp", "ArrowDown") * speed,
      },
      0.061,
    );
  }
  function draw(now) {
    frame = 0;
    if (!renderer || document.hidden || !nativeWidth || !nativeHeight) return;
    const dt =
      now - last > 135 ? 1 / 60 : clamp((now - last) / 1000, 0.001, 0.063);
    last = now;
    if (stopEvents()) keys.clear();
    keyMotion(dt);
    const prev = active;
    active = keys.size > 0;
    const alpha = reduced.matches ? 1 : 1 - Math.exp(-dt / duration);
    for (const name of ["x", "y", "z", "yaw", "pitch"]) {
      const d = goal[name] - current[name];
      if (Math.abs(d) > 0.00016) {
        current[name] += alpha * d;
        active = true;
      } else current[name] = goal[name];
    }
    if (active && prev && dt > 0.031) moving++;
    else moving = Math.max(0, moving - 1);
    if (!active) {
      scale = 1;
      moving = 0;
    } else if (moving >= 7 && scale > 0.36) {
      scale *= 0.8;
      moving = 0;
    }
    // Run the motor only while the turntable is on screen. Idle rooms
    // and offscreen playback don't pay for a continuous render loop.
    const deck = visible.get(deckIndex);
    const state = deck && cb.state();
    if (deck && state) {
      const arm = deck.arm;
      arm.rotation.y =
        arm.userData.start + arm.userData.travel * state.progress;
    }
    const spin =
      deck &&
      state.playing &&
      !reduced.matches &&
      !stopEvents() &&
      Math.abs(center(current) - deckIndex) <=
        Math.ceil(((w / h) * current.z * tan) / W) &&
      Math.abs(current.y - 0.9) < current.z * tan + 0.45;
    const motorFrame = spin && now - lastSpin > 1000 / 30;
    if (motorFrame) {
      deck.disc.rotation.y = (-state.time * Math.PI * 10) / 9;
      lastSpin = now;
    }
    if (active || prev || needFull || motorFrame) {
      const updateFrame = active || prev || needFull;
      needFull = false;
      populate();
      setCamera(current);
      if (gpu) {
        try {
          viewport();
          gpu.render(camera, center(current));
          // Free the retired multisampled buffer and stale draw references.
          if (gl && canvas.width !== 1 && !gl.getContext().isContextLost()) {
            gl.setSize(1, 1, false);
            gl.renderLists.dispose();
          }
        } catch {
          useGL("Не удалось отрисовать зал в WebGPU.");
          return;
        }
      } else {
        viewport();
        press.update(gl.getContext(), camera, current, visible, hot, active);
        gl.render(world, camera);
      }
      if (hold && updateFrame) placeMarker();
      const i = center(current);
      const shelf = hold && framedIndex === i ? hold.shelf + 1 : 0;
      const signature =
        i + "-" + units.length + "-" + Math.round(current.z * 15) + "-" + shelf;
      if (signature !== previousHud) {
        cb.position?.(
          i,
          units.length,
          current.z,
          units[i].kind,
          units[i].name,
          maxDepth(),
          shelf,
        );
        previousHud = signature;
      }
    }
    if (active || spin) wave();
  }
  canvas.addEventListener("wheel", onWheel, { passive: false });
  canvas.addEventListener("contextmenu", (e) => e.preventDefault());
  canvas.addEventListener("pointerdown", (e) => {
    if (e.button > 2 || stopEvents()) return;
    resetHover();
    canvas.setPointerCapture(e.pointerId);
    drag = {
      x: e.clientX,
      y: e.clientY,
      id: e.pointerId,
      pose: { ...goal },
      pan: e.shiftKey || e.button === 1,
      look: e.button === 2,
      moved: false,
    };
    canvas.style.cursor = "grabbing";
  });
  canvas.addEventListener("pointermove", (e) => {
    if (!drag) {
      if (e.pointerType !== "touch" && !active) point(e);
      return;
    }
    if (drag.id !== e.pointerId) return;
    const x = e.clientX - drag.x,
      y = e.clientY - drag.y;
    if (!drag.moved && Math.hypot(x, y) < 4) return;
    drag.moved = true;
    const p = drag.pose;
    if (drag.pan) {
      const r = (2 * tan * p.z) / h;
      aim({ x: p.x - x * r, y: p.y + y * r }, 0.031);
    } else
      aim(
        { yaw: p.yaw + (x * 1.45) / h, pitch: p.pitch + (y * 1.27) / h },
        0.026,
      );
    canvas.style.cursor = "grabbing";
  });
  canvas.addEventListener("pointerup", (e) => {
    const d = drag;
    if (!d || d.id !== e.pointerId) return;
    drag = null;
    canvas.style.cursor = "grab";
    if (d.moved || d.look || d.pan) return;
    const loc = locate(e.clientX, e.clientY);
    if (hold && loc?.item !== hold) clearPin();
    if (loc?.item) cb.select(loc.item.b);
    else if (onDeck(loc)) cb.phono();
    else if (loc != null) go(loc.index, goal.z < 2.65 ? 3.24 : 2.23);
  });
  canvas.addEventListener("pointerleave", () => {
    if (!drag) resetHover();
  });
  const stop = () => {
    drag = null;
    keys.clear();
    resetHover();
  };
  canvas.addEventListener("pointercancel", stop);
  window.addEventListener("blur", stop);
  window.addEventListener("keydown", (e) => {
    if (
      stopEvents() ||
      e.altKey ||
      e.metaKey ||
      e.ctrlKey ||
      e.target.matches("input,textarea") ||
      e.target.closest(".finder")
    )
      return;
    if (
      [
        "KeyW",
        "KeyA",
        "KeyS",
        "KeyD",
        "KeyQ",
        "KeyE",
        "ArrowUp",
        "ArrowDown",
        "ShiftLeft",
      ].includes(e.code)
    ) {
      if (e.code !== "ShiftLeft") e.preventDefault();
      keys.add(e.code);
      wave();
    } else if (["Equal", "Minus", "Digit0"].includes(e.code)) {
      e.preventDefault();
      if (e.code === "Digit0") home();
      else zoom(e.code === "Equal" ? 0.75 : 1.32);
    }
  });
  window.addEventListener("keyup", (e) => keys.delete(e.code));
  document.addEventListener("visibilitychange", () => {
    stop();
    last = 0;
    wake();
  });
  await setRenderer(cb.renderer);
  setMood(theme);
  build();
  setCamera(current);
  return {
    setRenderer,
    wake,
    sections: () =>
      units.map((u) => ({ kind: u.kind, name: u.name, count: u.items.length })),
    changeView: view,
    switchTheme: setMood,
    changeCovers,
    step,
    go,
    home,
    pin,
    zoom,
    reload: build,
    get stats() {
      return {
        motor: visible.get(deckIndex)?.disc.rotation.y,
        ...renderer?.info.render,
        ...renderer?.info.memory,
        renderer: engine(),
        pending: loading || !!gpu?.pending,
        glyphs: gpu?.glyphs || 0,
        pose: { ...current },
        units: units.length,
        scale,
        quality,
        press: shader.precise.value,
        artwork: cb.illustrated()
          ? [...visible.values()].reduce((n, e) => n + (e.images?.size || 0), 0)
          : 0,
        loadingArt: [...visible.values()].some((entry) => entry.loading),
        active,
      };
    },
  };
}
