import { saveBookInfo, resetBookInfo } from "./book-info.js";
import { MAX_COVER } from "./metadata-common.js";
import { coverFor } from "./cabinet-catalog.js";

export function editInfo(book, { panel, esc, labeled, done }) {
  const labels = {
    title: "Название",
    author: "Автор",
    narrator: "Чтец",
    genre: "Жанр",
    series: "Серия",
    seriesIndex: "Номер в серии",
  };
  const fields = Object.entries(labels).filter(
    ([name]) => name !== "narrator" || book.kind === "audio",
  );
  panel(
    "edit-info",
    "Сведения о книге",
    '<form id="book-info"><div class="info-grid"><div class="info-art">' +
      '<div class="info-photo"><img hidden alt="Обложка"><span>Нет обложки</span></div>' +
      '<input hidden type="file" accept="image/jpeg,image/png,image/webp" id="info-picture">' +
      '<button class="pick-art" type="button">Обложка…</button>' +
      '<button class="revert-art" type="button" hidden>Вернуть исходную</button></div><div class="info-fields">' +
      fields
        .map(
          ([name, title]) =>
            "<label>" +
            title +
            '<input name="' +
            name +
            '" value="' +
            esc(book[name]) +
            '" maxlength="512" ' +
            (name === "title" ? "required" : "") +
            "></label>",
        )
        .join("") +
      '</div></div><p class="soft">При включённом переносе сведения и обложка сохраняются и в папке библиотеки. Имена файлов и встроенные теги останутся прежними.</p>' +
      '<p role="alert" hidden></p><div class="info-buttons">' +
      (book.customized
        ? '<button type="button" id="reset-info">Сбросить</button>'
        : "") +
      labeled("card", "", "Назад") +
      '<button class="mainact" type="submit">Сохранить</button></div></form>',
  );
  const form = document.querySelector("#book-info"),
    image = form.querySelector("img"),
    file = form.querySelector("#info-picture"),
    alert = form.querySelector('[role="alert"]'),
    revert = form.querySelector(".revert-art");
  let cover,
    url,
    version = 0;
  const message = (error) => {
    alert.hidden = !error;
    alert.textContent = error?.message || "";
  };
  async function preview() {
    const token = ++version;
    const blob =
      cover ||
      (await coverFor(cover === null ? { ...book, customCover: "" } : book));
    if (token !== version || !form.isConnected) return;
    if (url) URL.revokeObjectURL(url);
    image.hidden = !blob;
    image.nextElementSibling.hidden = !!blob;
    if (blob) image.src = url = URL.createObjectURL(blob);
    revert.hidden = !(cover || (book.customCover && cover !== null));
  }
  form.querySelector(".pick-art").onclick = () => file.click();
  file.onchange = async () => {
    const blob = file.files[0];
    file.value = "";
    if (!blob) return;
    const save = form.querySelector('[type="submit"]');
    save.disabled = true;
    file.disabled = true;
    try {
      if (!/^image\/(jpeg|webp|png)$/.test(blob.type) || blob.size > MAX_COVER)
        throw Error("Выберите JPEG, PNG или WebP до 20 МБ.");
      const test = await createImageBitmap(blob, { resizeWidth: 128 });
      test.close();
      cover = blob;
      message();
      await preview();
    } catch {
      message(
        Error(
          "Не удалось открыть обложку. Выберите JPEG, PNG или WebP до 20 МБ.",
        ),
      );
    } finally {
      file.disabled = false;
      save.disabled = false;
    }
  };
  revert.onclick = () => {
    cover = null;
    preview().catch(message);
  };
  async function submit(reset) {
    if (form.ariaBusy === "true") return;
    form.ariaBusy = "true";
    try {
      if (reset) await resetBookInfo(book);
      else
        await saveBookInfo(book, Object.fromEntries(new FormData(form)), cover);
      window.dispatchEvent(
        new CustomEvent("dowlit-ui-change", { detail: book.rootId }),
      );
      if (form.isConnected) await done();
    } catch (error) {
      message(error);
    } finally {
      form.ariaBusy = "false";
    }
  }
  const reset = form.querySelector("#reset-info");
  if (reset)
    reset.onclick = () => {
      if (reset.dataset.confirm) submit(true);
      else {
        reset.textContent = "Сбросить всё?";
        reset.dataset.confirm = "yes";
      }
    };
  form.onsubmit = (e) => {
    e.preventDefault();
    submit(false);
  };
  preview().catch(message);
  return () => {
    version++;
    if (url) URL.revokeObjectURL(url);
  };
}
