import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const ORIGIN = "https://devmoter.test";
const source = readFileSync(new URL("../public/sw.js", import.meta.url), "utf8");
const PUBLIC = `${ORIGIN}/manifest.webmanifest`;
const publicResponse = () => new Response("public", { headers: { "cache-control": "public, max-age=60" } });

function loadWorker({ cacheNames = [], network, windows = [], matchFails = false, openFails = false, keysFail = false, putFails = false } = {}) {
  const listeners = new Map();
  const stores = new Map(cacheNames.map(name => [name, new Map()]));
  const deleted = [], fetchCalls = [], matchCalls = [], matchAllCalls = [], openWindowCalls = [];
  const caches = {
    async open(name) {
      if (openFails) throw new Error("cache open failed");
      if (!stores.has(name)) stores.set(name, new Map());
      const store = stores.get(name);
      return {
        async addAll(urls) {
          for (const url of urls) store.set(new URL(url, ORIGIN).href, publicResponse());
        },
        async put(request, response) {
          if (putFails) throw new Error("cache put failed");
          store.set(request.url, response);
        },
        async delete(request) { return store.delete(request.url); },
        async match(request) {
          matchCalls.push(request.url);
          if (matchFails) throw new Error("cache match failed");
          return store.get(request.url)?.clone();
        }
      };
    },
    async keys() {
      if (keysFail) throw new Error("cache keys failed");
      return [...stores.keys()];
    },
    async delete(name) { deleted.push(name); return stores.delete(name); }
  };
  let claimed = false, skipped = false;
  const self = {
    addEventListener(type, handler) { listeners.set(type, handler); },
    async skipWaiting() { skipped = true; },
    clients: {
      async claim() { claimed = true; },
      async matchAll(options) { matchAllCalls.push({ ...options }); return windows; },
      async openWindow(url) { openWindowCalls.push(url); return { url }; }
    },
    location: { origin: ORIGIN },
    registration: {}
  };
  const fetchImpl = async (request, init) => {
    fetchCalls.push({ url: request.url, init });
    if (network) return network(request, init);
    throw new Error("offline");
  };
  const context = vm.createContext({ self, caches, URL, Response, fetch: fetchImpl, console });
  vm.runInContext(source, context);
  return { listeners, stores, deleted, cacheName: vm.runInContext("CACHE", context), fetchCalls, matchCalls, matchAllCalls, openWindowCalls, state: () => ({ claimed, skipped }) };
}

async function dispatch(worker, type, extra = {}) {
  const waits = [];
  let response;
  worker.listeners.get(type)({ waitUntil: promise => waits.push(promise), respondWith: promise => { response = promise; }, ...extra });
  await Promise.all(waits);
  return response === undefined ? undefined : await response;
}

function request(url, init) {
  return new Request(url, init);
}

async function unavailable(response) {
  assert.ok(response instanceof Response);
  assert.equal(response.status, 503);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("retry-after"), "5");
  assert.match(await response.text(), /temporarily unavailable/);
}

function makeClient(url) {
  const events = [];
  return {
    url, events,
    async navigate(target) { events.push(`navigate:${target}`); return this; },
    async focus() { events.push("focus"); return this; }
  };
}

test("install never fetches or precaches an authenticated shell", async () => {
  const worker = loadWorker();
  await dispatch(worker, "install");
  assert.equal(worker.stores.get(worker.cacheName).size, 0);
  assert.deepEqual(worker.fetchCalls, []);
  assert.equal(worker.state().skipped, true);
  assert.match(worker.cacheName, /^devmoter-fast-v\d+$/);
});

test("installation and client claim survive unavailable Cache Storage", async () => {
  const worker = loadWorker({ openFails: true, keysFail: true });
  await dispatch(worker, "install");
  await dispatch(worker, "activate");
  assert.deepEqual(worker.state(), { claimed: true, skipped: true });
});

test("activation removes only old FAST caches, including build-stamped ones", async () => {
  const old = ["devmoter-fast-v1", "devmoter-fast-v21", "devmoter-fast-v24-abc123"];
  const foreign = ["unrelated-old", "devmoter-home-v1", "devmoter-agent-v1"];
  const worker = loadWorker({ cacheNames: [...old, ...foreign] });
  for (const name of old) worker.stores.get(name).set(`${ORIGIN}/login.js`, new Response("legacy"));
  await dispatch(worker, "install");
  await dispatch(worker, "activate");
  assert.deepEqual(worker.deleted.sort(), old.sort());
  assert.deepEqual([...worker.stores.keys()], [...foreign, worker.cacheName]);
  assert.equal(worker.stores.get(worker.cacheName).size, 0);
  assert.equal(worker.state().claimed, true);
});

test("authenticated navigation and assets are network-only, even if old entries exist", async () => {
  let online = true;
  const worker = loadWorker({ network: async () => {
    if (!online) throw new Error("offline");
    return new Response("authenticated", { headers: { "cache-control": "public" } });
  } });
  await dispatch(worker, "install");
  for (const path of ["/", "/assets/app.js", "/page", "/?session=secret"]) {
    const req = request(ORIGIN + path);
    const res = await dispatch(worker, "fetch", { request: req });
    assert.equal(await res.text(), "authenticated");
    assert.equal(worker.fetchCalls.at(-1).init.cache, "no-store");
    assert.equal(worker.stores.get(worker.cacheName).has(req.url), false);
    worker.stores.get(worker.cacheName).set(req.url, publicResponse());
    online = false;
    await unavailable(await dispatch(worker, "fetch", { request: req }));
    online = true;
  }
  assert.deepEqual(worker.matchCalls, []);
});

test("only explicitly public anonymous metadata can be cached and served offline", async () => {
  let online = true;
  const worker = loadWorker({ network: async () => {
    if (!online) throw new Error("offline");
    return publicResponse();
  } });
  const req = request(PUBLIC);
  assert.equal(await (await dispatch(worker, "fetch", { request: req })).text(), "public");
  assert.equal(worker.fetchCalls[0].init.credentials, "omit");
  assert.equal(worker.stores.get(worker.cacheName).has(PUBLIC), true);
  online = false;
  assert.equal(await (await dispatch(worker, "fetch", { request: req })).text(), "public");
});

test("private, no-store, no-cache, redirected and HTTP-error responses do not persist", async () => {
  const redirect = publicResponse();
  Object.defineProperty(redirect, "redirected", { value: true });
  for (const response of [
    new Response("private", { headers: { "cache-control": "public, private" } }),
    new Response("no-store", { headers: { "cache-control": "public, no-store" } }),
    new Response("no-cache", { headers: { "cache-control": "public, no-cache" } }),
    new Response("unspecified"), redirect, new Response("not found", { status: 404 })
  ]) {
    const worker = loadWorker({ network: async () => response });
    await dispatch(worker, "install");
    worker.stores.get(worker.cacheName).set(PUBLIC, publicResponse());
    assert.equal(await dispatch(worker, "fetch", { request: request(PUBLIC) }), response);
    assert.equal(worker.stores.get(worker.cacheName).has(PUBLIC), false);
    assert.deepEqual(worker.matchCalls, []);
  }
});

test("public metadata query and Authorization are never cached", async () => {
  const worker = loadWorker({ network: async () => publicResponse() });
  for (const req of [request(PUBLIC + "?token=fixture"), request(PUBLIC, { headers: { authorization: "Bearer fixture" } })]) {
    assert.equal((await dispatch(worker, "fetch", { request: req })).status, 200);
  }
  assert.equal(worker.stores.has(worker.cacheName), false);
});

test("network rejection, empty fetch result, cache miss and cache rejection return 503", async () => {
  for (const options of [{}, { network: async () => undefined }, { matchFails: true }, { openFails: true }]) {
    const worker = loadWorker(options);
    await unavailable(await dispatch(worker, "fetch", { request: request(PUBLIC) }));
    await unavailable(await dispatch(worker, "fetch", { request: request(ORIGIN + "/") }));
  }
});

test("cache write and clone failures never lose a successful live response", async () => {
  const response = publicResponse();
  const broken = publicResponse();
  broken.clone = () => { throw new Error("clone failed"); };
  for (const options of [{ network: async () => response, putFails: true }, { network: async () => broken }]) {
    const worker = loadWorker(options);
    assert.equal((await dispatch(worker, "fetch", { request: request(PUBLIC) })).status, 200);
  }
});

test("bypass rules leave login, pair, API, sibling apps and non-GET requests untouched", async () => {
  const worker = loadWorker();
  for (const path of ["/api", "/api/health", "/login.html", "/login.js", "/login.js?v=1", "/pair.html", "/pair.js", "/sw.js", "/apps", "/apps/agent/", "/apps/fast/assets/app.js", "/apps/wrapper/"]) {
    assert.equal(await dispatch(worker, "fetch", { request: request(ORIGIN + path) }), undefined, path);
  }
  assert.equal(await dispatch(worker, "fetch", { request: request(ORIGIN, { method: "POST" }) }), undefined);
  assert.deepEqual(worker.fetchCalls, []);
  assert.deepEqual(worker.matchCalls, []);
});

test("cross-origin, non-http and malformed targets are not intercepted", async () => {
  const worker = loadWorker();
  for (const url of ["https://evil.example/seeded.js", "https://evil.example/script.js", "http://devmoter.test/app.js", "https://devmoter.test:8443/app.js", "https://sub.devmoter.test/app.js", "blob:https://devmoter.test/id", "data:text/javascript,alert(1)", "not-a-valid-url"]) {
    assert.equal(await dispatch(worker, "fetch", { request: { method: "GET", url } }), undefined, url);
  }
  assert.deepEqual(worker.fetchCalls, []);
  assert.deepEqual(worker.matchCalls, []);
});

test("foreign and legacy cache entries never satisfy requests", async () => {
  const worker = loadWorker({ cacheNames: ["devmoter-home-v1", "devmoter-fast-v24"] });
  for (const store of worker.stores.values()) store.set(PUBLIC, publicResponse());
  await unavailable(await dispatch(worker, "fetch", { request: request(PUBLIC) }));
});

test("notification click navigates and focuses only a same-origin FAST window", async () => {
  const foreign = makeClient("https://evil.example/app");
  const sibling = makeClient(ORIGIN + "/apps/agent/");
  const current = makeClient(ORIGIN + "/old");
  const worker = loadWorker({ windows: [foreign, sibling, current] });
  let closed = false;
  const target = "/?backend=codex&session=thread-1#latest";
  await dispatch(worker, "notificationclick", { notification: { close() { closed = true; }, data: { url: target } } });
  assert.equal(closed, true);
  assert.deepEqual(worker.matchAllCalls, [{ type: "window", includeUncontrolled: true }]);
  assert.deepEqual(foreign.events, []);
  assert.deepEqual(sibling.events, []);
  assert.deepEqual(current.events, [`navigate:${ORIGIN}${target}`, "focus"]);
  assert.deepEqual(worker.openWindowCalls, []);
});

test("notification opens same-origin absolute targets or falls back to FAST root", async () => {
  const targets = ["https://evil.example/phish", "http://devmoter.test/downgrade", "https://devmoter.test:8443/alt-port", "//evil.example/protocol-relative", "///evil.example/triple-slash", "/\\evil.example/backslash", "javascript:alert(1)", "java\tscript:alert(1)", "data:text/html,<script>alert(1)</script>", "blob:https://devmoter.test/123", "https://[invalid", "", undefined, "/apps/agent/"];
  for (const url of [...targets, ORIGIN + "/sessions/42"]) {
    const expected = url === ORIGIN + "/sessions/42" ? url : ORIGIN + "/";
    const current = makeClient(ORIGIN + "/current");
    for (const windows of [[], [current]]) {
      current.events.length = 0;
      const worker = loadWorker({ windows });
      await dispatch(worker, "notificationclick", { notification: { close() {}, data: { url } } });
      if (windows.length) assert.deepEqual(current.events, [`navigate:${expected}`, "focus"]);
      else assert.deepEqual(worker.openWindowCalls, [expected]);
    }
  }
});
