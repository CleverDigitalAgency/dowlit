// A tap on a 3D book opens its card on pointerup. Some touch browsers then
// dispatch the same tap's click to the new dialog (including its backdrop).
const stage = document.querySelector("#stage");
const sheet = document.querySelector("#sheet");
let pressedStage = false;
document.addEventListener(
  "pointerdown",
  (event) => {
    pressedStage = event.target === stage;
  },
  true,
);
sheet.addEventListener(
  "click",
  (event) => {
    if (!pressedStage || event.detail === 0) return;
    pressedStage = false;
    event.preventDefault();
    event.stopImmediatePropagation();
  },
  true,
);
