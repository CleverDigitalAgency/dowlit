const $ = (selector) => document.querySelector(selector);
const menu = $(".menu-toggle");
const collapse = () => menu.setAttribute("aria-expanded", "false");
const narrow = matchMedia("(max-width: 830px)");
function layout() {
  collapse();
  menu.hidden = !narrow.matches;
}
layout();
narrow.addEventListener("change", layout);
menu.addEventListener("click", () => {
  menu.setAttribute(
    "aria-expanded",
    String(menu.getAttribute("aria-expanded") !== "true"),
  );
});
document.addEventListener("click", (event) => {
  if (!menu.contains(event.target)) collapse();
});
document.addEventListener("focusin", (event) => {
  if (!event.target.closest(".nav")) collapse();
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && menu.getAttribute("aria-expanded") === "true") {
    collapse();
    menu.focus();
  }
});

const copy = $("#copy");
if (navigator.clipboard?.writeText) {
  copy.hidden = false;
  let reset;
  copy.addEventListener("click", async () => {
    const code = $(".copy-row code");
    const result = copy.querySelector("span");
    try {
      await navigator.clipboard.writeText(code.textContent);
      result.textContent = "Скопировано";
    } catch {
      getSelection()?.selectAllChildren(code);
      result.textContent = "Скопируйте адрес";
    }
    clearTimeout(reset);
    reset = setTimeout(() => {
      result.textContent = "Копировать";
    }, 2500);
  });
}

// Links also work as direct access to the original captures without JS.
const screens = [...document.querySelectorAll(".tour-nav a")];
const preview = $(".frame");
const modal = $("#tour-dialog");
const larger = $("#tour-original");
const strip = $(".tour-nav");
$(".pager").hidden = false;
let current = 0;
function showScreen(index) {
  current = (index + screens.length) % screens.length;
  const selected = screens[current];
  screens.forEach((link, i) => {
    if (i === current) link.setAttribute("aria-current", "true");
    else link.removeAttribute("aria-current");
  });
  const title = selected.textContent.trim();
  preview.href = selected.href;
  preview.setAttribute("aria-label", "Увеличить снимок · " + title);
  const image = preview.querySelector("img");
  image.alt = selected.dataset.alt;
  image.src = selected.href;
  $("#caption").textContent = selected.dataset.caption;
  $("#counter").textContent = current + 1 + " / " + screens.length;
  if (strip.scrollWidth > strip.clientWidth) {
    strip.scrollLeft +=
      selected.getBoundingClientRect().left +
      selected.offsetWidth / 2 -
      strip.getBoundingClientRect().left -
      strip.clientWidth / 2;
  }
  if (modal.open) loadLarger();
}
function loadLarger() {
  const selected = screens[current];
  $("#tour-title").textContent = selected.textContent.trim();
  const image = larger.querySelector("img");
  larger.href = selected.href;
  image.src = selected.href;
  image.alt = selected.dataset.alt;
}
function plainClick(event) {
  return (
    !event.metaKey &&
    !event.ctrlKey &&
    !event.shiftKey &&
    !event.altKey &&
    event.button === 0
  );
}
screens.forEach((link, index) => {
  link.addEventListener("click", (event) => {
    if (!plainClick(event)) return;
    event.preventDefault();
    showScreen(index);
  });
});
function arrow(event) {
  if (!["ArrowLeft", "ArrowRight"].includes(event.key)) return;
  event.preventDefault();
  const from = screens.indexOf(event.target);
  showScreen(
    (from < 0 ? current : from) + (event.key === "ArrowLeft" ? -1 : 1),
  );
  if (!modal.open && from >= 0) screens[current].focus({ preventScroll: true });
}
$(".tour").addEventListener("keydown", arrow);
preview.addEventListener("click", (event) => {
  if (!plainClick(event) || !modal.showModal) return;
  event.preventDefault();
  loadLarger();
  modal.showModal();
});
document.querySelectorAll("[data-move]").forEach((button) => {
  button.addEventListener("click", () =>
    showScreen(current + Number(button.dataset.move)),
  );
});
modal.addEventListener("click", (event) => {
  if (event.target === modal || event.target.id === "tour-close") modal.close();
});
