// CSS dimensions remain the coordinate system for camera and input. Keep the
// renderer at pixelRatio 1 and supply integer physical dimensions directly.
export function bufferSize(w, h, dpr, limits, box) {
  const pixels = (css, observed) => {
    const n = css * dpr;
    return Math.max(
      1,
      observed && Math.abs(observed - n) < 1 ? observed : Math.round(n),
    );
  };
  const width = pixels(w, box?.inlineSize),
    height = pixels(h, box?.blockSize);
  const fit = Math.min(1, limits[0] / width, limits[1] / height);
  return [
    Math.max(1, Math.floor(width * fit)),
    Math.max(1, Math.floor(height * fit)),
  ];
}

function displayLimits(renderer) {
  if (renderer.isWebGPURenderer) {
    const max = renderer.backend.device.limits.maxTextureDimension2D;
    return [max, max];
  }
  const gl = renderer.getContext();
  const max = Math.min(
    renderer.capabilities.maxTextureSize,
    gl.getParameter(gl.MAX_RENDERBUFFER_SIZE),
  );
  return Array.from(gl.getParameter(gl.MAX_VIEWPORT_DIMS), (n) =>
    Math.min(n, max),
  );
}
export function watchDisplay(canvas, renderer, resize) {
  const limits = displayLimits(renderer);
  let media,
    ratio,
    previous = "",
    lastBox;
  function measure(entry) {
    const dpr = window.devicePixelRatio || 1;
    // Moving the window between monitors can leave the CSS box unchanged.
    if (dpr !== ratio) {
      media?.removeEventListener("change", measure);
      ratio = dpr;
      media = matchMedia("(resolution: " + ratio + "dppx)");
      media.addEventListener("change", measure);
      lastBox = null;
    }
    const w = canvas.clientWidth,
      h = canvas.clientHeight;
    if (!w || !h) return;
    if (entry?.devicePixelContentBoxSize?.length)
      lastBox = entry.devicePixelContentBoxSize[0];
    const [width, height] = bufferSize(w, h, dpr, limits, lastBox);
    const key = [w, h, width, height].join("/");
    if (key === previous) return;
    previous = key;
    resize(w, h, width, height);
  }
  const observer = new ResizeObserver(([entry]) => measure(entry));
  observer.observe(canvas, {
    box:
      typeof ResizeObserverEntry !== "undefined" &&
      "devicePixelContentBoxSize" in ResizeObserverEntry.prototype
        ? "device-pixel-content-box"
        : "content-box",
  });
  window.addEventListener("resize", measure);
  measure();
  // Chrome can skip both resize and resolution events for a DPR-only
  // change. Check a single number at idle, without laying out or rendering.
  function checkRatio() {
    if (!document.hidden && window.devicePixelRatio !== ratio) measure();
  }
  const timer = setInterval(checkRatio, 500);
  document.addEventListener("visibilitychange", checkRatio);
  return {
    disconnect() {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", checkRatio);
      observer.disconnect();
      media.removeEventListener("change", measure);
      window.removeEventListener("resize", measure);
    },
  };
}
