const key = "dowlit.gallery.v1.renderer";
let temporary;

export function readRenderer() {
  if (temporary) return temporary;
  try {
    return localStorage.getItem(key) === "webgl" ? "webgl" : "auto";
  } catch {
    return "auto";
  }
}

function description(mode) {
  return mode === "webgl"
    ? "Зал будет открываться в WebGL, даже если доступен WebGPU."
    : "Если WebGPU недоступен, зал откроется в WebGL.";
}

export function rendererField() {
  const mode = readRenderer();
  return `<label class="renderer-choice">Графика 3D-зала
    <select id="hall-renderer" aria-describedby="hall-graphics">
      <option value="auto">Авто · WebGPU + Ultra Text</option>
      <option value="webgl"${mode === "webgl" ? " selected" : ""}>Только WebGL</option>
    </select>
  </label>
  <small id="hall-graphics" class="field-help" role="status">${description(mode)}</small>`;
}

// Panels are rebuilt on each opening. Listen once per document, including
// when the panel is closed but another tab changes the active hall.
export function watchRenderer(onChange) {
  function sync() {
    const mode = readRenderer();
    const select = document.getElementById("hall-renderer");
    if (select) {
      select.value = mode;
      if (!onChange)
        document.getElementById("hall-graphics").textContent =
          description(mode);
    }
    onChange?.(mode);
  }
  document.addEventListener("change", ({ target }) => {
    if (target.id !== "hall-renderer") return;
    try {
      localStorage.setItem(key, target.value);
      window.dispatchEvent(new Event("dowlit-ui-change"));
      temporary = undefined;
    } catch {
      temporary = target.value;
    }
    sync();
  });
  window.addEventListener("storage", (event) => {
    if (event.key !== key && event.key !== null) return;
    temporary = undefined;
    sync();
  });
}
