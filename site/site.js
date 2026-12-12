const covers = Array.from(document.querySelectorAll(".cover"));
const book = document.getElementById("book");
const time = document.getElementById("time");
const progress = document.getElementById("progress");

covers.forEach((cover, index) => {
  cover.addEventListener("click", () => {
    covers.forEach((item, other) => {
      const position = (other - index + covers.length) % covers.length;
      item.className = "cover " + ["front", "right", "left"][position];
      item.setAttribute("aria-pressed", String(item === cover));
    });
    book.textContent = cover.getAttribute("aria-label");
    time.textContent = cover.dataset.position;
    progress.value = Number(cover.dataset.progress);
  });
});

// Without JavaScript, each gallery link still opens the original screenshot.
const screens = [...document.querySelectorAll(".tour-nav a")];
const preview = document.querySelector(".cabinet-preview");
const modal = document.getElementById("tour-dialog");
const larger = document.getElementById("tour-original");
let screenIndex = 0;
function showScreen(index) {
  screenIndex = (index + screens.length) % screens.length;
  const selected = screens[screenIndex];
  screens.forEach((link, i) => {
    if (i === screenIndex) link.setAttribute("aria-current", "true");
    else link.removeAttribute("aria-current");
  });
  for (const link of preview.querySelectorAll("a")) link.href = selected.href;
  const image = preview.querySelector("img");
  image.alt = selected.dataset.alt;
  image.src = selected.href;
  preview.querySelector("figcaption span").textContent =
    selected.dataset.caption;
  if (modal.open) loadLarger();
}
function loadLarger() {
  const selected = screens[screenIndex];
  document.getElementById("tour-title").textContent = selected.textContent;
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
function arrow(event) {
  if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
  event.preventDefault();
  const start = modal.open ? screenIndex : screens.indexOf(event.currentTarget);
  showScreen(start + (event.key === "ArrowLeft" ? -1 : 1));
  if (!modal.open) screens[screenIndex].focus();
}
screens.forEach((link, index) => {
  link.addEventListener("click", (event) => {
    if (!plainClick(event)) return;
    event.preventDefault();
    showScreen(index);
  });
  link.addEventListener("keydown", arrow);
});
preview.addEventListener("click", (event) => {
  if (!event.target.closest("a") || !plainClick(event) || !modal.showModal)
    return;
  event.preventDefault();
  loadLarger();
  modal.showModal();
});
modal.addEventListener("keydown", arrow);
modal.addEventListener("click", (event) => {
  const move = event.target.closest("[data-move]");
  if (move) showScreen(screenIndex + Number(move.dataset.move));
  if (event.target === modal || event.target.id === "tour-close") modal.close();
});
