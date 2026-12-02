import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import ts from "typescript-legacy";
import * as deviceGate from "../src/device-gate.mjs";
import * as i18n from "../src/i18n-core.mjs";
import { fastAppPath } from "../src/home-mount-paths.mjs";

const source = await readFile(new URL("../src/host-agent-runtime.ts", import.meta.url), "utf8");
const code = ts.transpileModule(source, {
  compilerOptions: {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.CommonJS
  }
}).outputText;

const settle = () => new Promise(resolve => setImmediate(resolve));
const response = (status, body = { runs: [], fleets: [] }) => ({
  status,
  ok: status >= 200 && status < 300,
  json: async () => body
});

function mount(t, initialFetch) {
  const window = new EventTarget();
  const document = new EventTarget();
  document.visibilityState = "visible";
  const navigator = { onLine: true };
  const streams = [];
  const requests = [];
  const timers = new Map();
  let timerId = 0;
  let now = 10_000;
  let handler = initialFetch;

  class FakeDate extends Date {
    static now() { return now; }
  }

  class FakeEventSource extends EventTarget {
    constructor(url) {
      super();
      this.url = url;
      this.closed = false;
      streams.push(this);
    }
    close() { this.closed = true; }
  }

  window.setTimeout = (fn, delay) => {
    const id = ++timerId;
    timers.set(id, { fn, delay });
    return id;
  };

  window.clearTimeout = id => timers.delete(id);

  const exports = {};

  vm.runInNewContext(code, {
    exports,
    require(name) {
      if (name === "./device-gate.mjs") return deviceGate;
      if (name === "./i18n") return i18n;
      if (name === "./home-mount-paths.mjs") {
        return { fastAppPath: path => fastAppPath(path, "/apps/fast/") };
      }
      throw new Error(`Unexpected import: ${name}`);
    },
    window,
    document,
    navigator,
    Date: FakeDate,
    AbortController,
    EventSource: FakeEventSource,
    Headers,
    structuredClone,
    fetch: (path, init) => {
      requests.push({ path, method: init.method || "GET" });
      return handler(path, init);
    }
  });

  const runtime = new exports.HostAgentRuntime();
  t.after(() => runtime.dispose());

  return {
    runtime, window, document, navigator, streams, requests, timers,
    setFetch(fn) { handler = fn; },
    trust(detail) {
      window.dispatchEvent(new CustomEvent("devmoter:device-trust-changed", { detail }));
    },
    visibility(value) {
      document.visibilityState = value;
      document.dispatchEvent(new Event("visibilitychange"));
    },
    advance(ms) { now += ms; },
    runTimer() {
      const [id, timer] = timers.entries().next().value;
      timers.delete(id);
      now += timer.delay;
      timer.fn();
    }
  };
}

for (const status of [401, 403]) {
  test(`initial ${status} blocks SSE and repeated reads until registration`, async t => {
    const app = mount(t, async () => response(status, { error: "Denied" }));

    // The Agent Console also calls refresh() at mount; it must share the probe.
    assert.equal(app.streams.length, 0);
    await assert.rejects(app.runtime.refresh(), { name: "DeviceAuthError", status });
    await settle();

    assert.equal(app.requests.length, 1);
    assert.equal(app.streams.length, 0);
    assert.equal(app.timers.size, 0);

    await assert.rejects(app.runtime.refresh(), { name: "DeviceAuthError", status });

    app.window.dispatchEvent(new Event("online"));
    app.window.dispatchEvent(new Event("pageshow"));

    await settle();

    assert.equal(app.requests.length, 1);

    app.setFetch(async () => response(200));
    app.trust({ trusted: true });

    await settle();

    assert.equal(app.requests.length, 2);
    assert.equal(app.streams.length, 1);
    assert.equal(app.streams[0].url, "/api/home/v1/workspaces/fast-ui/agent-runs/events");
  });
}

test("SSE failure probes once after backoff and stops on refusal", async t => {
  const app = mount(t, async () => response(200));

  await settle();

  const stream = app.streams[0];

  app.setFetch(async () => response(403, { error: "Trusted device required" }));

  stream.onerror();

  assert.equal(stream.closed, true);
  assert.equal(app.timers.size, 1);
  assert.equal([...app.timers.values()][0].delay, 1500);
  assert.equal(app.requests.length, 1);

  app.runTimer();

  await settle();

  assert.equal(app.requests.length, 2);
  assert.equal(app.streams.length, 1);
  assert.equal(app.timers.size, 0);

  stream.onerror();

  assert.equal(app.timers.size, 0);
});

test("hidden tab closes SSE and foreground resume opens exactly one stream", async t => {
  const app = mount(t, async () => response(200));

  await settle();

  app.visibility("hidden");

  assert.equal(app.streams[0].closed, true);

  app.window.dispatchEvent(new Event("pageshow"));
  app.window.dispatchEvent(new Event("online"));

  await settle();

  assert.equal(app.requests.length, 1);
  assert.equal(app.streams.length, 1);

  app.visibility("visible");
  app.window.dispatchEvent(new Event("pageshow"));

  await settle();

  assert.equal(app.requests.length, 2);
  assert.equal(app.streams.length, 2);
  assert.equal(app.streams[1].closed, false);
});

test("stale denial cannot re-block a newly verified device", async t => {
  let resolveOld;
  const old = new Promise(resolve => { resolveOld = resolve; });
  const app = mount(t, () => old);

  app.setFetch(async () => response(200));
  app.trust({ trusted: true });

  await settle();

  assert.equal(app.streams.length, 1);

  resolveOld(response(401, { error: "Trusted device required" }));

  await settle();

  assert.equal(app.streams[0].closed, false);

  await app.runtime.refresh();

  assert.equal(app.requests.length, 3);
});

test("revocation invalidates an old successful snapshot and disposal stops reconnection", async t => {
  let resolveOld;
  const app = mount(t, () => new Promise(resolve => { resolveOld = resolve; }));

  app.trust({ revokedCurrent: true });

  resolveOld(response(200));

  await settle();

  assert.equal(app.streams.length, 0);

  await assert.rejects(app.runtime.refresh(), { name: "DeviceAuthError" });

  app.runtime.dispose();
  app.setFetch(async () => response(200));

  app.trust({ trusted: true });
  app.visibility("visible");

  await settle();

  assert.equal(app.requests.length, 1);
  assert.equal(app.timers.size, 0);
});

test("another tab can register the device; foreground rechecks after cooldown", async t => {
  const app = mount(t, async () => response(401, { error: "Denied" }));

  await settle();

  app.setFetch(async () => response(200));

  app.visibility("hidden");
  app.advance(1500);
  app.visibility("visible");

  await settle();

  assert.equal(app.requests.length, 2);
  assert.equal(app.streams.length, 1);
});
