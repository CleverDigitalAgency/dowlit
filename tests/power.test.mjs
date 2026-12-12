import { test } from "node:test";
import assert from "node:assert/strict";
import { installPowerGuard, playbackPower } from "../src/power.js";

function event() {
  const listeners = [];
  return {
    addListener(fn) {
      listeners.push(fn);
    },
    fire(data) {
      for (const fn of listeners) fn(data);
    },
  };
}

function harness() {
  const calls = [],
    errors = [],
    options = new Map(),
    ports = [];
  const storage = {
    getItem: (key) => options.get(key),
    setItem: (key, value) => options.set(key, value),
    removeItem: (key) => options.delete(key),
  };
  const api = {
    power: {
      requestKeepAwake: (level) => calls.push(level),
      releaseKeepAwake: () => calls.push("release"),
    },
    permissions: {
      onRemoved: event(),
      contains: async () => true,
      request: async ({ permissions }) => {
        assert.deepEqual(permissions, ["power"]);
        return true;
      },
    },
    runtime: {
      id: "test",
      getURL: (path) => "chrome-extension://test/" + path,
      onConnect: event(),
      connect({ name }) {
        const client = { onMessage: event(), onDisconnect: event() };
        const port = {
          name,
          sender: {
            id: "test",
            url: "chrome-extension://test/src/player.html?embedded",
          },
          onMessage: event(),
          onDisconnect: event(),
          postMessage: client.onMessage.fire,
          disconnect: client.onDisconnect.fire,
        };
        client.disconnect = port.onDisconnect.fire;
        client.postMessage = port.onMessage.fire;
        ports.push(port);
        api.runtime.onConnect.fire(port);
        return client;
      },
    },
  };
  installPowerGuard(api);
  const create = () =>
    playbackPower(
      api,
      storage,
      () => {},
      (err) => errors.push(err),
    );
  return { api, calls, errors, ports, create, power: create() };
}

test("power is opt-in, only held during playback, and permits the display to turn off", async () => {
  const { power, calls } = harness();
  await power.restore();
  power.setPlaying(true);
  assert.deepEqual(calls, []);
  await power.toggle();
  assert.equal(power.active, true);
  power.setPlaying(true);
  power.setPlaying(false);
  assert.equal(power.active, false);
  assert.equal(power.enabled, true);
  power.setPlaying(true);
  await power.toggle();
  assert.deepEqual(calls, ["system", "release", "system", "release"]);
});
test("pausing during the Chrome prompt never acquires a wake request", async () => {
  const { power, api, calls } = harness();
  power.setPlaying(true);
  let resolve;
  api.permissions.request = () =>
    new Promise((done) => {
      resolve = done;
    });
  const consent = power.toggle();
  power.setPlaying(false);
  resolve(true);
  await consent;
  assert.deepEqual(calls, []);
  assert.equal(power.enabled, true);
});
test("denial and revocation do not leave a stale wake request", async () => {
  const { power, api, calls } = harness();
  api.permissions.request = async () => false;
  power.setPlaying(true);
  await assert.rejects(power.toggle(), /не разрешил/);
  assert.equal(power.enabled, false);
  api.permissions.request = async () => true;
  await power.toggle();
  api.permissions.onRemoved.fire({ permissions: ["power"] });
  assert.equal(power.enabled, false);
  assert.equal(power.active, false);
  assert.deepEqual(calls, ["system", "release"]);
});
test("a closing player cannot release a newer player's active request", async () => {
  const { power, calls, create, ports } = harness();
  await power.toggle();
  power.setPlaying(true);
  const next = create();
  await next.restore();
  next.setPlaying(true);
  ports[0].onDisconnect.fire();
  assert.deepEqual(calls, ["system"]);
  power.setPlaying(false);
  next.setPlaying(false);
  assert.deepEqual(calls, ["system", "release"]);
});
test("missing power namespace fails closed and keeps audio controls available", async () => {
  const { api, power, errors, calls } = harness();
  delete api.power;
  await power.toggle();
  power.setPlaying(true);
  assert.equal(power.active, false);
  assert.equal(power.enabled, false);
  assert.equal(errors.length, 1);
  assert.deepEqual(calls, []);
});
