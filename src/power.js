// One extension-wide Chrome request. A port disconnect also handles a tab crash.
const portName = "dowlit-playback-power";
const preference = "player-awake";

export function installPowerGuard(api) {
  const players = new Set();
  function release() {
    try {
      api.power?.releaseKeepAwake();
    } catch {
      // The namespace can disappear when the user revokes permission.
    }
  }
  api.runtime.onConnect.addListener((port) => {
    if (port.name !== portName) return;
    if (
      port.sender?.id !== api.runtime.id ||
      port.sender.url?.split(/[?#]/)[0] !==
        api.runtime.getURL("src/player.html")
    ) {
      port.disconnect();
      return;
    }
    port.onDisconnect.addListener(() => {
      if (players.delete(port) && !players.size) release();
    });
    port.onMessage.addListener(() => {
      if (players.has(port)) return;
      try {
        if (!players.size) api.power.requestKeepAwake("system");
        players.add(port);
        port.postMessage({ active: true });
      } catch {
        if (players.delete(port) && !players.size) release();
        port.disconnect();
      }
    });
  });
  api.permissions.onRemoved.addListener(({ permissions }) => {
    if (!permissions?.includes("power")) return;
    if (players.size) release();
    const closing = [...players];
    players.clear();
    for (const port of closing) port.disconnect();
  });
}

export function playbackPower(api, storage, changed, report) {
  let enabled = false,
    active = false,
    playing = false;
  let pending = false,
    generation = 0;
  let port = null,
    heartbeat = 0;
  function disconnect() {
    clearInterval(heartbeat);
    const old = port;
    port = null;
    active = false;
    old?.disconnect();
  }
  function sync() {
    if (!playing || !enabled) disconnect();
    else if (!port) {
      try {
        const connection = api.runtime.connect({ name: portName });
        port = connection;
        connection.onMessage.addListener((reply) => {
          if (port !== connection) return;
          active = !!reply.active;
          changed();
        });
        connection.onDisconnect.addListener(() => {
          void api.runtime.lastError;
          if (port !== connection) return;
          disable();
          report(new Error("Защита от сна отключена. Включите её снова."));
        });
        // A message before Chrome's idle timeout keeps the release guard alive.
        heartbeat = setInterval(() => {
          if (connection === port) connection.postMessage(true);
        }, 20000);
        connection.postMessage(true);
      } catch {
        disable();
        report(new Error("Не удалось включить защиту от сна."));
      }
    }
    changed();
  }
  function disable() {
    generation++;
    pending = enabled = false;
    storage.removeItem(preference);
    sync();
  }
  api.permissions.onRemoved.addListener(({ permissions }) => {
    if (permissions?.includes("power")) disable();
  });
  return {
    get enabled() {
      return enabled;
    },
    get active() {
      return active;
    },
    get pending() {
      return pending;
    },
    async restore() {
      const token = generation;
      const granted =
        storage.getItem(preference) === "yes" &&
        (await api.permissions.contains({ permissions: ["power"] }));
      if (token !== generation) return;
      enabled = granted;
      if (!granted) storage.removeItem(preference);
      sync();
    },
    setPlaying(value) {
      if (playing === value) return;
      playing = value;
      sync();
    },
    async toggle() {
      if (enabled) return disable();
      if (pending) return;
      const token = ++generation;
      pending = true;
      changed();
      try {
        // Start in the click handler, before any async work.
        const ok = await api.permissions.request({ permissions: ["power"] });
        if (token !== generation) return;
        if (!ok)
          throw new Error("Chrome не разрешил предотвращать сон компьютера.");
        storage.setItem(preference, "yes");
        enabled = true;
      } finally {
        if (token === generation) {
          pending = false;
          sync();
        }
      }
    },
  };
}
