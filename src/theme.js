// Run in <head> so the first frame already uses the chosen palette.
(() => {
  if (window.frameElement?.classList.contains("page"))
    document.documentElement.classList.add("in-cabinet");
  const key = "dowlit-theme";
  const system = matchMedia("(prefers-color-scheme: dark)");
  const modes = {
    system: ["Системная", "M3 4h18v13H3zM8 21h8m-4-4v4"],
    light: [
      "Светлая",
      "M16 12a4 4 0 1 1-8 0 4 4 0 0 1 8 0ZM12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5",
    ],
    dark: ["Тёмная", "M20.5 15A9 9 0 0 1 9 3.5 9 9 0 1 0 20.5 15Z"],
  };
  let mode = "system";
  let select, icon;
  function render() {
    const dark = mode === "system" ? system.matches : mode === "dark";
    document.documentElement.dataset.theme = dark ? "dark" : "light";
    if (select) {
      select.value = mode;
      icon.setAttribute("d", modes[mode][1]);
    }
  }
  function restore() {
    const saved = localStorage.getItem(key);
    mode = Object.hasOwn(modes, saved) ? saved : "system";
    render();
  }
  restore();
  system.addEventListener("change", render);
  window.addEventListener("storage", (event) => {
    if (event.key === key || event.key === null) restore();
  });
  window.addEventListener("pageshow", restore);
  window.addEventListener("dowlit-preferences-restored", restore);

  document.addEventListener("DOMContentLoaded", () => {
    const label = document.querySelector(".theme-switch");
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("aria-hidden", "true");
    icon = document.createElementNS(svg.namespaceURI, "path");
    svg.append(icon);

    select = document.createElement("select");
    select.id = "theme-select";
    select.setAttribute("aria-label", "Тема оформления");
    for (const [value, [title]] of Object.entries(modes)) {
      select.add(new Option(title, value));
    }
    select.addEventListener("change", () => {
      mode = select.value;
      render();
      localStorage.setItem(key, mode);
      window.dispatchEvent(new Event("dowlit-ui-change"));
    });
    label.append(svg, select);
    render();
  });
})();
