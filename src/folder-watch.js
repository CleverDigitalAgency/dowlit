import { scanDirectory } from "./local-files.js";

// A lightweight snapshot of names and file metadata. Watching never requests
// access, hashes existing files or writes a portable catalog.
export function inventoryStamp(rows) {
  return JSON.stringify(
    rows
      .filter((r) => r.name !== "book.json")
      .map((r) => [
        r.path,
        r.size,
        r.lastModified,
        r.title || "",
        r.author || "",
        r.narrator || "",
        r.series || "",
        r.seriesIndex || "",
        String(r.bookId || ""),
      ])
      .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)),
  );
}
export function watchFolder({ enabled, onChange, onDenied }) {
  let timer,
    observer,
    current,
    candidate,
    controller,
    running = false;
  const schedule = (delay) => {
    clearTimeout(timer);
    if (current) timer = setTimeout(check, delay);
  };
  function stop() {
    clearTimeout(timer);
    observer?.disconnect();
    observer = null;
    current = null;
    candidate = null;
    controller?.abort();
  }
  async function check() {
    const state = current;
    if (!state || running) return;
    if (document.hidden || !enabled()) return schedule(2000);
    running = true;
    controller = new AbortController();
    let delay = state.delay;
    try {
      const stamp = inventoryStamp(
        await scanDirectory(state.root, { signal: controller.signal }),
      );
      if (current !== state || !enabled()) return;
      if (stamp === state.stamp) candidate = null;
      else if (stamp !== candidate) {
        // File copies and folder moves arrive in bursts. Confirm a stable
        // inventory before reconciling identities, archives and positions.
        candidate = stamp;
        delay = 850;
      } else {
        await onChange();
      }
    } catch (error) {
      if (current === state && error.name === "NotAllowedError") {
        stop();
        onDenied?.();
      }
    } finally {
      running = false;
      if (current) schedule(current === state ? delay : current.delay);
    }
  }
  function start(root, files) {
    stop();
    if (!root) return;
    const state = (current = {
      root,
      stamp: inventoryStamp(files),
      delay: Math.min(60000, 3500 + files.length * 4),
    });
    if (globalThis.FileSystemObserver) {
      try {
        const local = (observer = new FileSystemObserver((changes) => {
          if (
            current === state &&
            changes.some(
              (change) =>
                !change.relativePathComponents?.some(
                  (p) =>
                    /^\.dowlit(?:-temp|-backups)?$/i.test(p) ||
                    /\.(?:part|crdownload|crswap)$/i.test(p),
                ),
            )
          )
            schedule(500);
        }));
        local
          .observe(root, { recursive: true })
          .then(() => {
            if (current === state) state.delay = 60000;
            else local.disconnect();
          })
          .catch(() => local.disconnect());
      } catch {
        observer = null;
      }
    }
    schedule(1000);
  }
  const wake = () => schedule(250);
  window.addEventListener("focus", wake);
  document.addEventListener("visibilitychange", wake);
  return { start, stop, wake };
}
