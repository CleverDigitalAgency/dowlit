import { watchDisplay } from "./display.js";
// A local view of the same audio engine. Closing the view releases the
// meshes and observers, but never unloads or pauses the current book.
import * as T from "./vendor/three.module.min.js";
import { makeDeck } from "./deck.js";
import { loadTimber, roomLight } from "./surfaces.js";
import { coverUrl } from "./library.js";

const owners = new WeakMap();
const clamp = (n) => Math.max(0, Math.min(1, n));
const vector = new T.Vector3(0, 1, 0);
const recordPlane = new T.Plane(vector, -0.31);

function placeLights(scene) {
  const key = new T.DirectionalLight(0xffe6c1, 2.05);
  key.position.set(-3, 6, 8);
  const fill = new T.DirectionalLight(0xd4e6ff, 0.68);
  fill.position.set(6, 5, 2);
  const rim = new T.DirectionalLight(0xffce7e, 1.25);
  rim.position.set(1, 3, -8);
  scene.add(key, fill, rim, new T.HemisphereLight(0xfff0da, 0x795742, 1.1));
  scene.environment = roomLight();
  scene.environmentIntensity = 0.63;
}

function release(scene) {
  const resources = new Set();
  if (scene.environment) resources.add(scene.environment);
  scene.traverse((object) => {
    if (!object.isMesh) return;
    resources.add(object.geometry);
    for (const material of [object.material].flat()) {
      resources.add(material);
      for (const value of Object.values(material))
        if (value?.isTexture) resources.add(value);
    }
  });
  for (const resource of resources) resource.dispose();
  scene.clear();
}

// Local image only. Crop a portrait cover to the central disc rather than
// stretching its artwork, and keep large originals out of GPU memory.
async function labelTexture(book) {
  const image = await new T.ImageLoader().loadAsync(coverUrl(book));
  const c = document.createElement("canvas");
  c.width = c.height = 384;
  const g = c.getContext("2d");
  const size = Math.min(image.width, image.height);
  const sx = (image.width - size) * 0.5,
    sy = (image.height - size) * 0.5;
  // Extend the cut edges to the circular bleed. Leave enough headroom
  // for the author and title on the square illustrated demo sleeves.
  if (book.cover) {
    g.drawImage(image, sx, sy, size, size, 0, 0, 384, 384);
  } else {
    g.drawImage(image, sx, sy, size, size, 46, 47, 292, 292);
    g.drawImage(c, 46, 47, 2, 292, 0, 47, 46, 292);
    g.drawImage(c, 336, 47, 2, 292, 338, 47, 46, 292);
    g.drawImage(c, 0, 47, 384, 2, 0, 0, 384, 47);
    g.drawImage(c, 0, 337, 384, 2, 0, 339, 384, 45);
  }
  g.strokeStyle = "#ffda8b";
  g.lineWidth = 2;
  g.beginPath();
  g.arc(192, 192, 184, 0, 2 * Math.PI);
  g.stroke();
  const map = new T.CanvasTexture(c);
  map.colorSpace = T.SRGBColorSpace;
  map.anisotropy = 4;
  return map;
}

export async function attachDeck(canvas, player, book) {
  owners.get(canvas)?.();
  const events = new AbortController();
  const scene = new T.Scene();
  const camera = new T.PerspectiveCamera(18, 1.55, 0.3, 48);
  const ray = new T.Raycaster(),
    cursor = new T.Vector2(),
    location = new T.Vector3();
  const reduce = matchMedia("(prefers-reduced-motion: reduce)");
  const original = {
    touchAction: canvas.style.touchAction,
    cursor: canvas.style.cursor,
    title: canvas.title,
  };
  let renderer,
    deck,
    resize,
    drag,
    stopped = false,
    ticket = 0,
    timer = 0,
    last = 0,
    dirty = true,
    previous;
  let label;
  function stop() {
    if (stopped) return;
    stopped = true;
    owners.delete(canvas);
    events.abort();
    resize?.disconnect();
    cancelAnimationFrame(ticket);
    clearTimeout(timer);
    if (drag && canvas.hasPointerCapture(drag.id))
      canvas.releasePointerCapture(drag.id);
    canvas.style.touchAction = original.touchAction;
    canvas.style.cursor = original.cursor;
    canvas.title = original.title;
    if (!deck) label?.dispose();
    release(scene);
    renderer?.dispose();
  }
  function hide() {
    stop();
    canvas.hidden = true;
  }
  owners.set(canvas, stop);
  const listen = (target, name, handler) =>
    target.addEventListener(name, handler, { signal: events.signal });
  function invalidate() {
    dirty = true;
    clearTimeout(timer);
    if (!ticket && !stopped && !document.hidden)
      ticket = requestAnimationFrame(draw);
  }
  function draw(now) {
    try {
      render(now);
    } catch {
      hide();
    }
  }
  function render(now) {
    ticket = 0;
    if (stopped || document.hidden || !deck) return;
    if (!canvas.isConnected) {
      stop();
      return;
    }
    const state = player.state();
    const dt = last ? Math.min(0.12, (now - last) / 1000) : 1 / 60;
    last = now;
    const playing = state.playing && !reduce.matches;
    const moving = deck.update({
      ...state,
      playing,
      dt,
      lift: drag?.control === "tonearm" ? 0.39 : 0,
    });
    const changed =
      dirty ||
      moving ||
      playing ||
      previous?.playing !== playing ||
      previous?.moving ||
      previous?.volume !== state.volume ||
      previous?.progress !== state.progress;
    if (changed) {
      renderer.render(scene, camera);
      dirty = false;
      previous = {
        volume: state.volume,
        progress: state.progress,
        moving,
        playing,
      };
    }
    if (moving || playing || drag) ticket = requestAnimationFrame(draw);
    else
      timer = setTimeout(() => {
        if (!stopped && !ticket && !document.hidden)
          ticket = requestAnimationFrame(draw);
      }, 85);
  }
  function fit(width, height, pixelsX, pixelsY) {
    renderer.setSize(pixelsX, pixelsY, false);
    camera.aspect = width / height;
    const span = Math.max(4.13, 6.68 / camera.aspect);
    camera.fov = T.MathUtils.radToDeg(2 * Math.atan(span / 46));
    camera.updateProjectionMatrix();
    invalidate();
  }
  function cast(event) {
    const box = canvas.getBoundingClientRect();
    cursor.set(
      (2 * (event.clientX - box.left)) / box.width - 1,
      1 - (2 * (event.clientY - box.top)) / box.height,
    );
    ray.setFromCamera(cursor, camera);
  }
  function hit(event) {
    cast(event);
    const object = ray.intersectObject(deck.group, true)[0]?.object;
    for (let node = object; node; node = node.parent)
      if (node.userData.control) return node.userData.control;
    return "";
  }
  function hint(control) {
    canvas.style.cursor =
      drag && control !== "play"
        ? "grabbing"
        : control === "play"
          ? "pointer"
          : control
            ? "grab"
            : original.cursor;
    canvas.title =
      control === "tonearm"
        ? "Перемотка · потяните иглу"
        : control === "volume"
          ? "Громкость · потяните вверх или вниз"
          : control === "play"
            ? player.state().playing
              ? "Пауза"
              : "Слушать"
            : original.title;
  }
  function needle() {
    const point = ray.ray.intersectPlane(recordPlane, location);
    return point ? deck.seek(point) : null;
  }
  function press(event) {
    if (event.button !== 0 || drag) return;
    const control = hit(event);
    if (!control) return;
    const state = player.state();
    drag = {
      control,
      id: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      volume: state.volume,
    };
    if (control === "tonearm")
      drag.offset = state.progress - (needle() ?? state.progress);
    canvas.setPointerCapture(event.pointerId);
    hint(control);
    invalidate();
  }
  function move(event) {
    if (!drag) {
      if (event.pointerType !== "touch") hint(hit(event));
      return;
    }
    if (event.pointerId !== drag.id) return;
    const dx = event.clientX - drag.x,
      dy = event.clientY - drag.y;
    if (Math.hypot(dx, dy) < 2 && !drag.moved) return;
    drag.moved = true;
    if (drag.control === "volume")
      player.setVolume(
        clamp(
          drag.volume + (dx - dy) / Math.min(170, canvas.clientWidth * 0.35),
        ),
      );
    if (drag.control === "tonearm") {
      cast(event);
      const progress = needle();
      const length = player.state().duration;
      if (progress !== null && length)
        player.seek(clamp(progress + drag.offset) * length);
    }
    invalidate();
  }
  function finish(event) {
    if (!drag || event.pointerId !== drag.id) return;
    if (event.type === "pointerup") {
      if (drag.control === "play" && !drag.moved) player.toggle();
      else if (drag.control !== "play") move(event);
    }
    drag = null;
    hint("");
    invalidate();
  }
  try {
    canvas.hidden = false;
    const context = canvas.getContext("webgl2", {
      alpha: true,
      antialias: true,
      premultipliedAlpha: true,
    });
    if (!context) {
      hide();
      return stop;
    }
    // A freshly constructed renderer can reuse a previously active canvas.
    context.pixelStorei(context.UNPACK_FLIP_Y_WEBGL, false);
    context.pixelStorei(context.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    renderer = new T.WebGLRenderer({
      canvas,
      context,
      alpha: true,
      antialias: true,
    });
    renderer.setClearColor(0x000000, 0);
    listen(canvas, "webglcontextlost", hide);
    const [[wood], cover] = await Promise.all([
      loadTimber(),
      labelTexture(book).catch(() => null),
    ]);
    if (stopped) {
      cover?.dispose();
      return stop;
    }
    label = cover;
    const map = new T.Texture(wood);
    map.colorSpace = T.SRGBColorSpace;
    map.needsUpdate = true;
    placeLights(scene);
    const finishWood = new T.MeshStandardMaterial({
      map,
      color: 0xffe1bc,
      roughness: 0.48,
      metalness: 0.08,
      bumpMap: map,
      bumpScale: 0.012,
    });
    deck = makeDeck({ wood: finishWood, theme: "walnut" });
    scene.add(deck.group);
    if (label) deck.setLabel(label);
    deck.disc.userData.control = "play";
    const angle = 0.764,
      range = 23;
    camera.position.set(
      0,
      range * Math.sin(angle) - 0.19,
      range * Math.cos(angle),
    );
    camera.lookAt(0, -0.19, 0);
    camera.updateMatrixWorld();
    canvas.style.touchAction = "none";
    listen(canvas, "pointerdown", press);
    listen(canvas, "pointermove", move);
    for (const type of ["pointerup", "pointercancel", "lostpointercapture"])
      listen(canvas, type, finish);
    listen(canvas, "pointerleave", () => {
      if (!drag) hint("");
    });
    listen(document, "visibilitychange", invalidate);
    resize = watchDisplay(canvas, renderer, fit);
  } catch (error) {
    if (!stopped) hide();
  }
  return stop;
}
