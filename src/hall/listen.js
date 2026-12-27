import { isLibrarySystemPath, isNarratorTag } from "../metadata-common.js";

/** Offline audio engine shared by the transport, tonearm and chapter dialog.
 * Only positions and player settings are persisted. The media source is always
 * a bundled data URL or a user-selected file, never a remote URL.
 */
const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));
const number = (value, fallback = 0) =>
  Number.isFinite(value) ? value : fallback;
const prefix = "dowlit.room3d.v1.";

export function createPlayer({ onChange = () => {}, onError = () => {} } = {}) {
  const audio = new Audio();
  audio.preload = "metadata";
  let book = null,
    track = 0,
    pending = null,
    objectURL = null,
    listened = false;
  let rate = 1,
    volume = 0.8,
    marks = [],
    history = [],
    lastSave = 0;
  let active = false,
    wantsPlay = false,
    playRequest = 0,
    failed = false,
    disposed = false;
  let deadline = 0,
    tick = null,
    warned = false;
  let context, analyser, bins;

  function read(key) {
    try {
      return JSON.parse(localStorage.getItem(prefix + key));
    } catch {
      return null;
    }
  }
  function write(key, value) {
    try {
      localStorage.setItem(prefix + key, JSON.stringify(value));
      window.dispatchEvent(
        new CustomEvent("dowlit-ui-change", { detail: { key: prefix + key } }),
      );
    } catch {
      if (!warned) {
        warned = true;
        onError(
          "Chrome не смог сохранить настройки и место прослушивания. Проверьте свободное место в хранилище.",
        );
      }
    }
  }
  const preferences = read("settings");
  volume = clamp(number(preferences?.volume, volume), 0, 1);
  rate = clamp(number(preferences?.rate, rate), 0.5, 3);
  audio.volume = volume;
  audio.defaultPlaybackRate = rate;

  const duration = () => (Number.isFinite(audio.duration) ? audio.duration : 0);
  const time = () => Math.max(0, pending?.seconds ?? number(audio.currentTime));
  const timerValue = () =>
    deadline < 0 ? -1 : Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
  function save(force = true) {
    if (!book || disposed || (pending?.carry && pending.seconds < 0)) return;
    if (!force && Date.now() - lastSave < 2500) return;
    write("audio." + book.id, {
      track,
      time: time(),
      rate,
      marks,
      history,
      complete: !pending && audio.ended && track === book.tracks.length - 1,
    });
    lastSave = Date.now();
  }

  // Enabling metering must not be a prerequisite for ordinary playback.
  function enableMeter() {
    if (context === undefined) {
      context = null;
      try {
        const ctx = new AudioContext(),
          meter = ctx.createAnalyser();
        meter.fftSize = 512;
        const source = ctx.createMediaElementSource(audio);
        source.connect(ctx.destination);
        source.connect(meter);
        context = ctx;
        analyser = meter;
        bins = new Uint8Array(meter.fftSize);
      } catch {
        /* The standard audio element also works without Web Audio. */
      }
    }
    if (context?.state === "suspended") context.resume().catch(() => {});
  }
  function level() {
    if (!active || !analyser || !volume) return 0;
    analyser.getByteTimeDomainData(bins);
    let power = 0;
    for (const byte of bins) power += (byte - 128) ** 2;
    return Math.min(1, Math.sqrt(power / bins.length) / 28);
  }
  function state() {
    const seconds = time(),
      length = pending ? 0 : duration();
    return {
      id: book?.id ?? null,
      playing: active,
      track,
      time: seconds,
      duration: length,
      progress: length ? clamp(seconds / length, 0, 1) : 0,
      volume,
      rate,
      marks,
      history,
      timer: timerValue(),
      level: level(),
    };
  }
  function publish() {
    if (!disposed) onChange(state());
  }
  function remember() {
    if (!book || !listened || pending || failed || !duration()) return;
    const point = { track, time: time(), at: Date.now() };
    const first = history[0];
    if (first?.track === track && Math.abs(first.time - point.time) < 2) return;
    history = [point, ...history].slice(0, 80);
  }
  function release() {
    if (objectURL) URL.revokeObjectURL(objectURL);
    objectURL = null;
  }
  function reportFailure(error) {
    if (failed || disposed) return;
    failed = true;
    wantsPlay = active = false;
    audio.pause();
    publish();
    onError(
      error?.name === "NotAllowedError"
        ? "Для воспроизведения нажмите кнопку «Слушать»."
        : "Не удалось воспроизвести главу. Проверьте формат файла или выберите другую дорожку.",
      error?.name === "NotAllowedError" ? null : book,
    );
  }
  function startAudio() {
    if (!wantsPlay || disposed) return;
    enableMeter();
    const request = ++playRequest;
    audio.play().catch((error) => {
      if (request === playRequest && wantsPlay) reportFailure(error);
    });
  }
  function install(index, seconds, autoplay, carry = false) {
    let src = book.tracks[index]?.src;
    if (
      !(src instanceof Blob) &&
      !(typeof src === "string" && src.startsWith("data:"))
    ) {
      onError("Не удалось найти запись. Откройте папку с аудиокнигой снова.");
      return;
    }
    playRequest++;
    wantsPlay = autoplay;
    active = failed = listened = false;
    audio.pause();
    release();
    track = index;
    pending = { seconds, carry, fromEnd: carry && seconds < 0 };
    if (src instanceof Blob) src = objectURL = URL.createObjectURL(src);
    audio.src = src;
    audio.defaultPlaybackRate = audio.playbackRate = rate;
    audio.volume = volume;
    if (autoplay && !carry) startAudio();
    publish();
  }

  // Negative offsets mean "count backwards from the end of this track".
  // Durations of the neighbouring tracks are only loaded on demand.
  function place(target, carry) {
    const length = duration();
    if (!length) return;
    if (carry && target < 0 && track > 0)
      return install(track - 1, target, wantsPlay, true);
    if (carry && target >= length && track + 1 < book.tracks.length)
      return install(track + 1, target - length, wantsPlay, true);
    pending = null;
    try {
      audio.currentTime = clamp(target, 0, length);
    } catch (error) {
      reportFailure(error);
      return;
    }
    if (wantsPlay && audio.paused && !audio.ended) startAudio();
    save();
    publish();
  }
  function ready() {
    if (!pending || !duration() || !book || disposed) return;
    const { seconds, carry, fromEnd } = pending;
    place(fromEnd ? duration() + seconds : seconds, carry);
  }
  function load(next, autoplay = false) {
    if (disposed) return;
    if (
      !next?.tracks?.length ||
      next.id == null ||
      !next.tracks.every(
        (t) =>
          t?.src instanceof Blob ||
          (typeof t?.src === "string" && t.src.startsWith("data:")),
      )
    ) {
      onError("В книге пока нет дорожек.");
      return;
    }
    if (book) {
      remember();
      save();
    }
    book = next;
    const stored = read("audio." + book.id);
    const valid = (p) =>
      Number.isInteger(p?.track) &&
      p.track >= 0 &&
      p.track < book.tracks.length &&
      Number.isFinite(p.time) &&
      p.time >= 0 &&
      Number.isFinite(p.at);
    marks = Array.isArray(stored?.marks)
      ? stored.marks.filter((m) => valid(m) && typeof m.id === "string")
      : [];
    history = Array.isArray(stored?.history)
      ? stored.history.filter(valid).slice(0, 80)
      : [];
    rate = clamp(
      number(stored?.rate, number(read("settings")?.rate, 1)),
      0.5,
      3,
    );
    const index = clamp(
      Math.floor(number(stored?.track)),
      0,
      book.tracks.length - 1,
    );
    if (stored?.complete) install(0, 0, !!autoplay);
    else install(index, Math.max(0, number(stored?.time)), !!autoplay);
  }
  function play() {
    if (!book || disposed) return;
    if (failed) return install(track, time(), true);
    if (audio.ended || (!pending && duration() && time() >= duration() - 0.01))
      return install((track + 1) % book.tracks.length, 0, true);
    wantsPlay = true;
    if (!pending?.carry) startAudio();
  }
  function pause() {
    if (disposed) return;
    playRequest++;
    wantsPlay = active = false;
    audio.pause();
    remember();
    save();
    publish();
  }
  function toggle() {
    if (wantsPlay || active) pause();
    else play();
  }
  function go(index, seconds = 0) {
    if (!book || disposed || !Number.isInteger(index) || !book.tracks[index])
      return;
    remember();
    const target = Math.max(0, number(seconds));
    if (index === track && !failed) return seek(target);
    install(index, target, wantsPlay);
  }
  function seek(seconds) {
    if (!book || disposed || !Number.isFinite(seconds)) return;
    if (pending) pending = { seconds: Math.max(0, seconds), carry: false };
    else place(seconds, false);
  }
  function jump(delta) {
    if (!book || disposed || !Number.isFinite(delta)) return;
    if (pending) {
      pending.seconds += delta;
      pending.carry = true;
      return;
    }
    if (!duration()) return;
    const target = time() + delta;
    if (target < 0 || target >= duration()) remember();
    place(target, true);
  }
  function setVolume(n) {
    volume = audio.volume = clamp(number(n, volume), 0, 1);
    write("settings", { rate, volume });
    publish();
  }
  function setRate(n) {
    rate = clamp(number(n, rate), 0.5, 3);
    audio.defaultPlaybackRate = audio.playbackRate = rate;
    write("settings", { rate, volume });
    save();
    publish();
  }
  function stopTimer() {
    clearInterval(tick);
    tick = null;
    deadline = 0;
  }
  function expired() {
    if (deadline <= 0 || Date.now() < deadline) return false;
    stopTimer();
    pause();
    return true;
  }
  function setTimer(minutes) {
    if (disposed) return;
    stopTimer();
    if (minutes === -1) deadline = -1;
    else if (Number.isFinite(minutes) && minutes > 0) {
      deadline = Date.now() + minutes * 60_000;
      tick = setInterval(() => {
        if (!expired()) publish();
      }, 1000);
    }
    publish();
  }
  function removeMark(id) {
    marks = marks.filter((m) => m.id !== id);
    save();
    publish();
  }
  function toggleMark() {
    if (!book || disposed || failed) return;
    const seconds = time();
    const match = marks.find(
      (m) => m.track === track && Math.abs(m.time - seconds) < 2,
    );
    if (match) return removeMark(match.id);
    const at = Date.now();
    marks = [
      { id: at.toString(36) + "-" + track, track, time: seconds, at },
      ...marks,
    ];
    save();
    publish();
  }
  audio.addEventListener("loadedmetadata", ready);
  audio.addEventListener("durationchange", ready);
  audio.addEventListener("playing", () => {
    if (!wantsPlay || audio.paused || disposed) return;
    active = listened = true;
    remember();
    save();
    publish();
  });
  audio.addEventListener("timeupdate", () => {
    if (!book || pending || disposed || expired()) return;
    save(false);
    publish();
  });
  audio.addEventListener("pause", () => {
    if (!audio.paused || !active || audio.ended || pending || disposed) return;
    pause();
  });
  audio.addEventListener("ended", () => {
    if (!book || !audio.ended || pending || disposed) return;
    remember();
    save();
    const advance = wantsPlay && deadline !== -1;
    if (deadline === -1) stopTimer();
    active = wantsPlay = false;
    if (track + 1 < book.tracks.length) install(track + 1, 0, advance);
    else publish();
  });
  audio.addEventListener("error", () => {
    if (audio.error && book) reportFailure(audio.error);
  });
  function hide() {
    save();
  }
  function visibility() {
    if (document.hidden) save();
    else expired();
  }
  window.addEventListener("pagehide", hide);
  document.addEventListener("visibilitychange", visibility);
  function destroy() {
    if (disposed) return;
    save();
    disposed = true;
    playRequest++;
    window.removeEventListener("pagehide", hide);
    document.removeEventListener("visibilitychange", visibility);
    stopTimer();
    audio.pause();
    audio.removeAttribute("src");
    audio.load();
    release();
    context?.close().catch(() => {});
  }
  return {
    load,
    play,
    pause,
    toggle,
    seek,
    jump,
    go,
    setVolume,
    setRate,
    setTimer,
    toggleMark,
    removeMark,
    state,
    destroy,
  };
}

// Build the shelf only from explicit file selections. No directories are
// persisted, and neither sidecar fields nor track names are treated as markup.
const pathOf = (file) =>
  file.webkitRelativePath || file.relativePath || file.name;
const parentOf = (path) => path.slice(0, Math.max(0, path.lastIndexOf("/")));
const baseOf = (path) => path.split("/").at(-1);
const stemOf = (path) => baseOf(path).replace(/\.[^.]+$/, "");
const clean = (value) =>
  typeof value === "string"
    ? value
        .replace(/[\x00-\x1f]/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 300)
    : "";
const suffix = /\s+\[\d+\]$/;
const supportedAudio =
  /\.(?:mp3|m4a|m4b|mp4|aac|ogg|oga|opus|flac|wav|weba|webm)$/i;
const collator = new Intl.Collator("ru", {
  numeric: true,
  sensitivity: "base",
});
const folded = (name) => name.normalize("NFC").toLowerCase();

function idFor(kind, files) {
  // Only a short opaque key is saved. Names disambiguate equal-sized files.
  let hash = 2166136261,
    extra = 5381;
  for (const file of files) {
    const signature =
      pathOf(file).normalize("NFC") +
      "\0" +
      file.size +
      "\0" +
      file.lastModified +
      "\n";
    for (let i = 0; i < signature.length; i++) {
      hash = Math.imul(hash ^ signature.charCodeAt(i), 16777619);
      extra = (Math.imul(extra, 33) + signature.charCodeAt(i)) | 0;
    }
  }
  return {
    id:
      "local-" +
      kind +
      "-" +
      (hash >>> 0).toString(36) +
      (extra >>> 0).toString(36),
    kind,
    art: (hash >>> 0) % 12,
  };
}

// Preserve each credit separately. In particular "Грин, Александр" may be a
// single inverted name, whereas two full names can be comma-separated.
function labels(value, people = false) {
  const seen = new Set();
  const result = [];
  for (const entry of [].concat(value ?? [])) {
    if (people && entry?.role && entry.role !== "author") continue;
    const name =
      clean(entry) ||
      clean(entry?.full_name) ||
      clean(entry?.name) ||
      (!people && clean(entry?.title));
    if (!name) continue;
    const parts = people ? name.split(/;|\s+[&/]\s+/) : [name];
    for (const part of parts) {
      const names = part.split(",");
      const split = people && names.every((n) => /\S\s+\S/.test(n.trim()));
      for (const label of split ? names : [part]) {
        const text = label.trim();
        if (!text || seen.has(folded(text))) continue;
        seen.add(folded(text));
        result.push(text);
      }
    }
  }
  return result;
}

// Trust a named file or album folder, never an arbitrary ancestor like
// "Фантастика". The usual numbered chapter names must stay track titles.
function named(label) {
  const match = /^(.{2,100}?)\s+[-–—]\s+(.+)$/u.exec(label);
  if (!match) return;
  const authors = labels(match[1], true);
  if (
    !authors.length ||
    authors.some(
      (name) =>
        !/^\p{Lu}[\p{L}.'’-]*(?: \p{Lu}[\p{L}.'’-]*){0,3}$/u.test(name) ||
        /^(глава|часть|книга|трек|дорожка|диск|том|альбом|chapter|track|disc|cd|без автора)(\s|$)/iu.test(
          name,
        ),
    )
  )
    return;
  return { authors, title: match[2] };
}

async function sidecar(file) {
  if (!file || file.size > 1024 * 1024) return {};
  try {
    const raw = JSON.parse(await file.text());
    const data = raw?.book ?? raw?.payload?.data ?? raw;
    const people =
      data?.authors ??
      data?.author ??
      [].concat(data?.persons ?? []).filter((p) => p?.role === "author");
    const id = data?.id ?? data?.bookId;
    return {
      bookId:
        (typeof id === "string" || Number.isSafeInteger(id)) &&
        /^[1-9]\d*$/.test(id)
          ? String(id)
          : "",
      title: clean(data?.title),
      authors: labels(people, true),
      reader: labels(
        data?.narrators ??
          data?.narrator ??
          data?.readers ??
          data?.reader ??
          []
            .concat(data?.persons ?? [])
            .filter((p) => p?.role === "reader" || p?.role === "narrator"),
      ).join(", "),
      seriesNames: labels(
        data?.series ??
          data?.seriesNames ??
          data?.seriesName ??
          data?.series_name,
      ),
    };
  } catch {
    return {};
  }
}

// A small read-only ID3v2 parser for standalone previews. Unknown, compressed
// and oversized tags are skipped. Return the original picture as a File slice.
async function id3(file) {
  const head = new Uint8Array(await file.slice(0, 10).arrayBuffer());
  if (
    head[0] !== 73 ||
    head[1] !== 68 ||
    head[2] !== 51 ||
    ![3, 4].includes(head[3]) ||
    head[5] & 192
  )
    return {};
  const size = (bytes, i, safe) => {
    let n = 0;
    for (let j = i; j < i + 4; j++) n = n * (safe ? 128 : 256) + bytes[j];
    return n;
  };
  const length = size(head, 6, true);
  if (length > 12 * 1024 * 1024 || length + 10 > file.size) return {};
  const bytes = new Uint8Array(await file.slice(10, 10 + length).arrayBuffer());
  const fields = {};
  let cover = null;
  const names = {
    TIT2: "title",
    TALB: "album",
    TPE1: "artist",
    TPE2: "albumArtist",
  };
  for (let start = 0; start + 10 < length;) {
    const type = String.fromCharCode(...bytes.slice(start, start + 4));
    const offset = start + 10,
      end = offset + size(bytes, start + 4, head[3] === 4);
    if (end <= offset || end > length || !/^[A-Z0-9]{4}$/.test(type)) break;
    const encoding = bytes[offset],
      compressed = bytes[start + 9];
    start = end;
    if (compressed || encoding > 3) continue;
    if (
      (Object.hasOwn(names, type) || type === "TXXX") &&
      end - offset < 4096
    ) {
      const codec = [
        "windows-1252",
        bytes[offset + 1] === 254 ? "utf-16be" : "utf-16le",
        "utf-16be",
        "utf-8",
      ][encoding];
      const values = new TextDecoder(codec)
        .decode(bytes.subarray(offset + 1, end))
        .split("\0")
        .map(clean);
      if (type === "TXXX") {
        if (/^series$/i.test(values[0]))
          (fields.series ??= []).push(...values.slice(1));
        else if (isNarratorTag(values[0]))
          (fields.narrators ??= []).push(...values.slice(1));
      } else if (type === "TPE1" || type === "TPE2") {
        (fields[names[type]] ??= []).push(...values);
      } else fields[names[type]] = values[0];
    } else if (type === "APIC" && !cover) {
      const mimeEnd = bytes.indexOf(0, offset + 1);
      if (mimeEnd === -1 || mimeEnd + 2 >= end || mimeEnd - offset > 30)
        continue;
      const mime = String.fromCharCode(
        ...bytes.subarray(offset + 1, mimeEnd),
      ).toLowerCase();
      if (!/^image\/(?:png|jpe?g|webp)$/.test(mime)) continue;
      const step = encoding === 1 || encoding === 2 ? 2 : 1;
      let i = mimeEnd + 2;
      while (i < end && (bytes[i] || (step === 2 && bytes[i + 1]))) i += step;
      i += step;
      if (i < end)
        cover = new File(
          [file.slice(10 + i, 10 + end)],
          "cover." + mime.slice(6),
          { type: mime },
        );
    }
  }
  return { fields, cover };
}

const extension = (file) => file.name.split(".").at(-1).toLowerCase();
const fileTitle = (file) =>
  clean(stemOf(file.name).replace(/\s*\[[^\]]+-[\da-f]{8}\]$/i, "")) ||
  file.name;

// Keep the directory and the full basename as evidence. Two unrelated
// editions can share a display title, especially after metadata cleanup.
function looseDocument(file) {
  const path = pathOf(file);
  const suffix = /\.(a[46]\.pdf|ios\.epub)$/i.exec(file.name)?.[1];
  const stem = suffix ? file.name.slice(0, -suffix.length - 1) : stemOf(path);
  const format = !suffix
    ? extension(file).toUpperCase()
    : /^ios/i.test(suffix)
      ? "EPUB · iOS"
      : "PDF · " + suffix.slice(0, 2).toUpperCase();
  return {
    key: "document:" + JSON.stringify([parentOf(path), folded(stem)]),
    title: suffix ? clean(stem) : fileTitle(file),
    format,
  };
}

// Backups use Title/book.json alongside one subfolder per format.
// Require the nearest sidecar, a matching ID and a known format folder,
// never a title match between directories. The two media stay independent.
async function backupVariant(files, notes) {
  const dir = parentOf(pathOf(files[0]));
  const ext = extension(files[0]);
  if (!files.every((file) => extension(file) === ext)) return;
  const direct = notes.has(dir);
  const unpacked = !direct && / — распаковано$/i.test(dir);
  const formatDir = unpacked ? parentOf(dir) : dir;
  if (unpacked && notes.has(formatDir)) return;
  const root = direct ? dir : parentOf(formatDir);
  const data = await notes.get(root);
  if (!data?.bookId) return;
  const number = /\[(\d+)\]$/.exec(root)?.[1];
  if (number && number !== data.bookId) return;
  const folder = folded(baseOf(formatDir));
  let format = ext.toUpperCase();
  if (direct) {
    const document =
      !supportedAudio.test(files[0].name) && looseDocument(files[0]);
    if (
      !data.title ||
      folded(document?.title || fileTitle(files[0])) !== folded(data.title)
    )
      return;
    if (document) format = document.format;
  } else if (unpacked) {
    if (folder !== (ext === "mp3" ? "mp3-zip" : ext + ".zip")) return;
    format += " · из ZIP";
  } else if (ext === "mp3" && /^mp3-\d{2,4}$/.test(folder))
    format = "MP3 · " + folder.slice(4) + " кбит/с";
  else if (ext === "mp3" && folder === "mp3-vbr")
    format = "MP3 · переменный битрейт";
  else if (ext === "pdf" && /^a[46]\.pdf$/.test(folder))
    format = "PDF · " + folder.slice(0, 2).toUpperCase();
  else if (ext === "epub" && folder === "ios.epub") format = "EPUB · iOS";
  else if (
    folder !== ext &&
    !(folder === "m4b" && (ext === "m4a" || ext === "mp4"))
  )
    return;
  return { key: "backup:" + root, format };
}

// Recognise alternate encodings within one album. Do not treat the last
// chapter in another format (e.g. 01.mp3, 02.mp3, 03.m4b) as the whole book.
function parallelAlbum(files, dir, data) {
  const codecs = new Map();
  for (const file of files) {
    const ext = extension(file);
    if (!codecs.has(ext)) codecs.set(ext, []);
    codecs.get(ext).push(file);
  }
  if (codecs.size < 2) return;
  const groups = [...codecs.values()];
  const stems = (tracks) => tracks.map((f) => folded(fileTitle(f)));
  const first = stems(groups[0]);
  const numbered =
    /^(?:(?:глава|часть|трек|chapter|track)\s*)?\d+(?:[\s.)_-]|$)/iu;
  // Two or more loose books may each have alternate encodings. A pair
  // of named files must never become consecutive tracks in one playlist.
  if (!data && files.every((f) => !numbered.test(fileTitle(f)))) {
    const names = files.map((f) => folded(stemOf(f.name)));
    if (new Set(names).size < names.length)
      return files.map((f, i) => ({
        files: [f],
        key: "audio:" + JSON.stringify([dir, names[i]]),
        standalone: true,
      }));
  }
  const together = () =>
    groups.map((files) => ({ files, key: "album:" + dir }));
  if (
    (first.length === 1 || first.every((name) => numbered.test(name))) &&
    groups.every(
      (tracks) =>
        tracks.length === first.length &&
        stems(tracks).every((name, i) => name === first[i]),
    )
  )
    return together();
  const full = files.filter((f) => ["m4b", "m4a"].includes(extension(f)));
  const parts = codecs.get("mp3");
  if (
    !parts ||
    !full.length ||
    parts.length + full.length !== files.length ||
    full.length + 1 !== codecs.size
  )
    return;
  const name = folded(fileTitle(full[0]));
  if (full.some((f) => folded(fileTitle(f)) !== name)) return;
  const folder = clean(baseOf(dir).replace(suffix, ""));
  const sameTitle = [folder, named(folder)?.title, data?.title].some(
    (label) => label && folded(label) === name,
  );
  const chapters = stems(parts);
  const prefix = chapters.every((title) => title.startsWith(name + " "));
  if (!sameTitle && !prefix) return;
  if (
    !chapters.every((title) =>
      numbered.test(
        prefix ? title.slice(name.length).replace(/^[\s–—._-]+/, "") : title,
      ),
    )
  )
    return;
  return together();
}

function ranked(variants) {
  const priority = (book) => {
    const order = ["MP3", "M4B", "M4A", "EPUB", "FB2", "TXT", "PDF"];
    const ix = order.indexOf(book.format.split(" · ")[0]);
    return ix < 0 ? order.length : ix;
  };
  const rate = (book) => Number(/(\d+) кбит/.exec(book.format)?.[1] || 0);
  variants.sort(
    (a, b) =>
      priority(a) - priority(b) ||
      rate(b) - rate(a) ||
      collator.compare(a.format, b.format),
  );
  const primary = { ...variants[0], variants };
  // The full M4B may have no readable tags while a track supplies credits.
  if (!primary.author) {
    const credited = variants.find((v) => v.author);
    if (credited) {
      primary.author = credited.author;
      primary.authors = credited.authors;
    }
  }
  if (!primary.cover)
    primary.cover = variants.find((v) => v.cover)?.cover || null;
  if (!primary.reader) {
    const reader = variants.find((v) => v.reader)?.reader;
    if (reader) primary.reader = reader;
  }
  return primary;
}

export async function scanFiles(files, readMetadata) {
  const groups = new Map(),
    images = new Map(),
    notes = new Map(),
    docCount = new Map(),
    documents = [];
  const unique = new Set();
  for (const file of files) {
    const path = pathOf(file);
    if (
      !path ||
      !file.size ||
      isLibrarySystemPath(path) ||
      path.split("/").some((part) => part.startsWith(".")) ||
      unique.has(path)
    )
      continue;
    unique.add(path);
    const dir = parentOf(path);
    if (supportedAudio.test(path)) {
      if (!groups.has(dir)) groups.set(dir, []);
      groups.get(dir).push(file);
    } else if (/\.(?:txt|fb2|epub|pdf)$/i.test(path)) {
      documents.push(file);
      docCount.set(dir, (docCount.get(dir) || 0) + 1);
    } else if (
      /\.(?:png|jpe?g|webp)$/i.test(path) &&
      file.size <= 20 * 1024 * 1024
    )
      images.set(folded(dir + "/" + stemOf(path)), file);
    else if (/^book\.json$/i.test(file.name)) notes.set(dir, sidecar(file));
  }
  async function describe(file, trackCount = 0, standalone = false) {
    const audio = trackCount > 0;
    const single = trackCount <= 1;
    const path = pathOf(file),
      dir = parentOf(path);
    let fields = {},
      art = null;
    try {
      const tags = readMetadata
        ? await readMetadata(file)
        : /\.mp3$/i.test(path)
          ? await id3(file)
          : null;
      fields = tags?.fields || {};
      const cover = tags?.cover;
      if (cover instanceof File) art = cover;
      else if (
        cover?.data?.length &&
        cover.data.length <= 20 * 1024 * 1024 &&
        /^image\/(?:png|jpe?g|webp)$/i.test(cover.mime)
      )
        art = new File([cover.data], "cover." + cover.mime.slice(6), {
          type: cover.mime,
        });
    } catch {
      /* File and folder names remain usable. */
    }
    let image = images.get(folded(dir + "/" + stemOf(path))),
      note;
    for (let sub = dir; ; sub = parentOf(sub)) {
      note ||= notes.get(sub);
      for (const name of ["cover", "folder", "обложка", "front"])
        image ||= images.get(folded(sub + "/" + name));
      if (!sub || (note && image)) break;
    }
    const data = await note;
    // A Dowlit backup puts its files one level below "Title [bookId]".
    const parent = baseOf(parentOf(dir));
    const folder = clean(
      (suffix.test(parent) ? parent : baseOf(dir)).replace(suffix, ""),
    );
    const basename = audio ? fileTitle(file) : looseDocument(file).title;
    const parsed =
      (single && named(basename)) ||
      ((audio || docCount.get(dir) === 1) && named(folder));
    let authors = data?.authors || [];
    for (const credit of [
      fields.authors,
      fields.author,
      fields.albumArtist,
      fields.artist,
    ]) {
      if (authors.length) break;
      authors = labels(credit, true);
    }
    if (!authors.length && parsed) authors = parsed.authors;
    const seriesNames = data?.seriesNames?.length
      ? data.seriesNames
      : labels(fields.series ?? fields.seriesName);
    const chapter = clean(fields.title);
    return {
      title:
        clean(data?.title) ||
        (audio ? clean(fields.album) : chapter) ||
        parsed?.title ||
        (standalone && single ? basename : "") ||
        (audio ? folder : "") ||
        (single ? chapter || basename : "Мои записи"),
      author: authors.join(", "),
      authors,
      reader: audio
        ? data?.reader ||
          labels(fields.narrators ?? fields.narrator ?? fields.reader).join(
            ", ",
          )
        : "",
      series: seriesNames[0] || "",
      seriesNames,
      chapter,
      cover: image || art || null,
    };
  }

  const editions = { audio: new Map(), text: new Map() };
  async function collect(book, files, albumKey) {
    const linked = await backupVariant(files, notes);
    const loose = !linked && book.kind === "text" && looseDocument(files[0]);
    let key = albumKey ?? linked?.key ?? loose?.key ?? book.id;
    const shelf = editions[book.kind];
    const format =
      linked?.format ||
      loose?.format ||
      [...new Set(files.map(extension))].join(" + ").toUpperCase();
    // File names alone cannot resolve contradictory metadata. Keep separate
    // cards for distinct authors, narrators and works in a shared folder.
    const credits = ["author", "reader", "series", "title"];
    if (
      (loose || albumKey) &&
      shelf
        .get(key)
        ?.some(
          (prior) =>
            prior.format === format ||
            credits.some(
              (field) =>
                book[field] &&
                prior[field] &&
                folded(book[field]) !== folded(prior[field]),
            ),
        )
    )
      key = book.id;
    if (!shelf.has(key)) shelf.set(key, []);
    shelf.get(key).push({ ...book, format });
  }
  const order = (a, b) => collator.compare(pathOf(a), pathOf(b));
  for (const [dir, group] of [...groups].sort(([a], [b]) =>
    collator.compare(a, b),
  )) {
    group.sort(order);
    const album = parallelAlbum(group, dir, await notes.get(dir));
    for (const { files, key, standalone } of album || [{ files: group }]) {
      const { chapter, ...book } = await describe(
        files[0],
        files.length,
        standalone,
      );
      const tracks = files.map((file) => ({
        title: fileTitle(file),
        src: file,
      }));
      if (files.length === 1 && chapter) tracks[0].title = chapter;
      await collect(
        {
          ...idFor("audio", files),
          ...book,
          tracks,
        },
        files,
        key,
      );
    }
  }
  for (const file of documents.sort(order)) {
    const { chapter, ...book } = await describe(file);
    await collect(
      {
        ...idFor("text", [file]),
        ...book,
        file,
        tracks: [],
      },
      [file],
    );
  }
  return {
    audio: Array.from(editions.audio.values(), ranked),
    text: Array.from(editions.text.values(), ranked),
  };
}
