import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, request, type Server } from "node:http";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createModuleRegistry, type ModuleDefinition } from "@devmoter/module-registry";
import { createHomeApi } from "../server/api.ts";
import type { Fetcher } from "../server/module-status.ts";

const NOW = "2026-01-01T00:00:00.000Z";
const root = mkdtempSync(path.join(tmpdir(), "home-integration-api-"));
mkdirSync(path.join(root, "modules/fast"), { recursive: true });
writeFileSync(path.join(root, "modules/fast/package.json"), JSON.stringify({ version: "0.2.0" }));

const fast: ModuleDefinition = {
  id: "fast",
  name: "FAST",
  nav: "development",
  icon: "code",
  description: { ja: "FAST", en: "FAST" },
  directory: "modules/fast",
  kind: "service",
  versionSource: { type: "package-json", file: "package.json" },
  health: { urlEnv: "DEVMOTER_HOME_FAST_URL", path: "/api/health", versionField: "version" },
  capabilities: [{ id: "workspace", label: { ja: "workspace", en: "workspace" }, status: "available" }],
  order: 10
};

const integrationEndpoint = (pathName: string) => ({
  path: pathName,
  methods: ["GET", "HEAD"],
  apiVersion: 1,
  auth: { scheme: "none" }
});
writeFileSync(path.join(root, "modules/fast/devmoter.module.json"), JSON.stringify({
  schemaVersion: 1,
  id: "fast",
  name: { ja: "FAST", en: "FAST" },
  version: "0.2.0",
  kind: "service",
  boundary: { process: "separate", inbound: "loopback", egress: "user-configured", authentication: ["none"], secrets: ["none"], telemetry: "disabled" },
  endpoints: {
    health: integrationEndpoint("/v1/integration/health"),
    readiness: integrationEndpoint("/v1/integration/readiness"),
    capabilities: integrationEndpoint("/v1/integration/capabilities"),
    summary: integrationEndpoint("/v1/integration/summary"),
    events: integrationEndpoint("/v1/integration/events")
  },
  api: [{ basePath: "/v1", major: 1, state: "current" }],
  capabilities: [{ id: "workspace", status: "available" }],
  dependencies: []
}));

let legacyHealthy = true;
const moduleEvent = {
  specversion: "1.0",
  id: "evt-fast-1",
  source: "/modules/fast",
  type: "module.state-changed.v1",
  time: NOW,
  datacontenttype: "application/json",
  data: { module: { id: "fast", version: "0.2.0" }, state: "running", previousState: "stopped", reason: "healthy" }
};
const invalidEvent = { ...moduleEvent, id: "evt-fast-invalid", source: "/modules/base" };
const sse = `data: ${JSON.stringify(moduleEvent)}\n\ndata: ${JSON.stringify(moduleEvent)}\n\ndata: ${JSON.stringify(invalidEvent)}\n\n`;
const canonical = {
  "/v1/integration/health": { schemaVersion: 1, module: { id: "fast", version: "0.2.0" }, status: "pass", checkedAt: NOW },
  "/v1/integration/readiness": { schemaVersion: 1, module: { id: "fast", version: "0.2.0" }, status: "ready", checkedAt: NOW, checks: [{ id: "store", status: "pass", required: true }] },
  "/v1/integration/capabilities": { schemaVersion: 1, module: { id: "fast", version: "0.2.0" }, generatedAt: NOW, capabilities: [{ id: "workspace", status: "available" }] },
  "/v1/integration/summary": { schemaVersion: 1, module: "fast", version: "0.2.0", state: "online", generatedAt: NOW, capabilities: [{ id: "workspace", status: "available" }] }
};
const fetcher: Fetcher = async (url) => {
  if (url.pathname === "/api/health") {
    return legacyHealthy ? Response.json({ version: "0.2.0" }) : Response.json({ error: { code: "internal_error", message: "bad" } }, { status: 500 });
  }
  if (url.pathname === "/v1/integration/events") {
    return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
  }
  const body = canonical[url.pathname as keyof typeof canonical];
  return body ? Response.json(body) : Response.json({ error: { code: "not_found", message: "not found" } }, { status: 404 });
};

let clock = Date.parse(NOW);
const now = () => new Date(clock);
const registry = createModuleRegistry([fast]);
const api = createHomeApi({
  root,
  version: "0.1.0",
  registry,
  integrationRegistry: registry,
  env: { DEVMOTER_HOME_FAST_URL: "http://127.0.0.1:32101" },
  bind: { host: "127.0.0.1", port: 0 },
  fetch: fetcher,
  statusTtlMs: 40,
  eventWindowMs: 5,
  now
});
const server: Server = createServer((req, res) => {
  void api.handle(req, res).then((handled) => {
    if (!handled) {
      res.statusCode = 404;
      res.end();
    }
  });
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = (server.address() as { port: number }).port;
after(() => server.close());

function call(method: string, pathname: string, host = `127.0.0.1:${port}`) {
  return new Promise<{ status: number; headers: Record<string, unknown>; body: string }>((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, method, path: pathname, headers: { host } }, (res) => {
      let body = "";
      res.on("data", (chunk) => (body += chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

test("overview carries additive canonical integration reports without changing legacy module status fields", async () => {
  const res = await call("GET", "/api/home/v1/overview");
  assert.equal(res.status, 200);
  const body = JSON.parse(res.body);
  const report = body.modules.find((item: { id: string }) => item.id === "fast");
  assert.equal(report.state, "running");
  assert.equal(report.version, "0.2.0");
  assert.equal(report.integration.health.module.id, "fast");
  assert.equal(report.integration.readiness.status, "ready");
  assert.equal(report.integration.capabilities.capabilities[0].id, "workspace");
  assert.equal(report.integration.summary.state, "online");
  assert.equal(report.integration.endpointStates.summary.state, "available");
  assert.equal(report.integration.endpointStates.summary.auth, "none");
  assert.equal(report.integration.endpointStates.events, undefined);
});

test("integration module routes expose detailed snapshots and canonical errors for unknown routes and methods", async () => {
  const list = await call("GET", "/api/home/v1/integration/modules");
  assert.equal(list.status, 200);
  const modules = JSON.parse(list.body);
  assert.equal(modules.schemaVersion, 1);
  const snapshot = modules.modules.find((item: { id: string }) => item.id === "fast");
  assert.equal(snapshot.endpoints.health.state, "available");
  assert.equal(snapshot.compatibility.api, "compatible");

  const one = await call("GET", "/api/home/v1/integration/modules/fast");
  assert.equal(one.status, 200);
  assert.equal(JSON.parse(one.body).module.id, "fast");

  const missing = await call("GET", "/api/home/v1/integration/not-a-route");
  assert.equal(missing.status, 404);
  assert.equal(JSON.parse(missing.body).error.code, "not_found");
  const post = await call("POST", "/api/home/v1/integration/modules");
  assert.equal(post.status, 405);
  assert.equal(JSON.parse(post.body).error.code, "method_not_allowed");
  const foreign = await call("GET", "/api/home/v1/integration/modules", "attacker.example");
  assert.equal(foreign.status, 421);
  assert.equal(JSON.parse(foreign.body).error.code, "misdirected_request");
});

test("integration events are bounded CloudEvents and HOME observes module state transitions independently of overview polling", async () => {
  const first = await call("GET", "/api/home/v1/integration/events");
  assert.equal(first.status, 200);
  const firstBody = JSON.parse(first.body);
  assert.equal(firstBody.mode, "bounded-pull");
  assert.ok(firstBody.events.some((event: { type: string }) => event.type === "home.started.v1"));
  assert.ok(firstBody.events.some((event: { id: string }) => event.id === "evt-fast-1"));
  const fastSource = firstBody.sources.find((source: { module: string }) => source.module === "fast");
  assert.equal(fastSource.state, "available");
  assert.equal(fastSource.events, 1);
  assert.equal(fastSource.invalidEvents, 1);

  legacyHealthy = false;
  clock += 100;
  const second = await call("GET", "/api/home/v1/integration/events");
  assert.equal(second.status, 200);
  const secondBody = JSON.parse(second.body);
  const transition = secondBody.events.find((event: { type: string }) => event.type === "home.module-state-observed.v1");
  assert.ok(transition);
  assert.equal(transition.data.module.id, "fast");
  assert.equal(transition.data.previousState, "running");
  assert.equal(transition.data.state, "error");
});

test("required HOME authentication protects integration routes with the canonical error envelope", async () => {
  const authApi = createHomeApi({
    root,
    version: "0.1.0",
    registry,
    integrationRegistry: registry,
    env: { DEVMOTER_HOME_AUTH: "required", DEVMOTER_HOME_FAST_URL: "http://127.0.0.1:32101" },
    bind: { host: "127.0.0.1", port: 0 },
    fetch: fetcher,
    statusTtlMs: 40,
    now
  });
  const authServer = createServer((req, res) => void authApi.handle(req, res));
  await new Promise<void>((resolve) => authServer.listen(0, "127.0.0.1", resolve));
  const authPort = (authServer.address() as { port: number }).port;
  try {
    const result = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port: authPort, method: "GET", path: "/api/home/v1/integration/modules", headers: { host: `127.0.0.1:${authPort}` } }, (res) => {
        let body = "";
        res.on("data", (chunk) => (body += chunk));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      });
      req.on("error", reject);
      req.end();
    });
    assert.equal(result.status, 401);
    assert.equal(JSON.parse(result.body).error.code, "unauthorized");
  } finally {
    authServer.close();
  }
});
