import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ModuleIntegrationManifest } from "@devmoter/contracts";
import { createModuleRegistry, type ModuleDefinition } from "@devmoter/module-registry";
import { createModuleIntegrationGateway, integrationReportPayload, upstreamModuleError } from "../server/module-integration.ts";
import { parseNdjsonEvents, parseSseEvents } from "../server/module-events.ts";
import type { Fetcher } from "../server/module-status.ts";
import { HOME_SERVICE_TOKEN_FILE_ENV, readHomeServiceToken } from "../server/service-token.ts";
import { TtlCache } from "../server/cache.ts";
import { planModuleEndpoint } from "../server/integration-http.ts";

const NOW = "2026-01-01T00:00:00.000Z";
const TOKEN = `dsasvc_${"0123456789abcdef".repeat(4)}`;

type Handler = (() => Response | Promise<Response>) | Response;

function makeRoot(ids: string[]): string {
  const root = mkdtempSync(path.join(tmpdir(), "home-integration-"));
  for (const id of ids) {
    const dir = path.join(root, "modules", id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "package.json"), JSON.stringify({ version: id === "fast" ? "0.2.0" : "0.2.0" }));
  }
  return root;
}

function definition(id: string, capabilities: string[], dependencies: ModuleDefinition["dependencies"] = []): ModuleDefinition {
  return {
    id,
    name: id,
    nav: id === "security-agent" ? "security" : "development",
    icon: id === "security-agent" ? "shield" : "code",
    description: { ja: id, en: id },
    directory: `modules/${id}`,
    kind: "service",
    versionSource: { type: "package-json", file: "package.json" },
    health: { urlEnv: `DEVMOTER_HOME_${id.toUpperCase().replace(/-/g, "_")}_URL`, path: "/api/health", versionField: "version" },
    capabilities: capabilities.map((capability) => ({ id: capability, label: { ja: capability, en: capability }, status: "available" as const })),
    dependencies,
    order: id === "security-agent" ? 60 : 10
  };
}

function endpoint(path: string, scheme: "none" | "service-token" | "owner-session" = "none", apiVersion = 1, id = "fast") {
  return {
    path,
    methods: ["GET", "HEAD"] as ["GET", "HEAD"],
    apiVersion,
    auth: scheme === "service-token"
      ? {
          scheme,
          authorization: {
            principal: { kind: "service", id: "home" },
            action: "read",
            resource: { kind: "module", id, module: id }
          }
        }
      : { scheme }
  };
}

function manifest(id: string, options: { major?: number; serviceAuth?: "none" | "service-token" | "owner-session"; events?: boolean; dependencies?: ModuleIntegrationManifest["dependencies"] } = {}): ModuleIntegrationManifest {
  const major = options.major ?? 1;
  const serviceAuth = options.serviceAuth ?? "service-token";
  return {
    schemaVersion: 1,
    id,
    name: { ja: id, en: id },
    version: "0.2.0",
    kind: "service",
    boundary: {
      process: "separate",
      inbound: "loopback",
      egress: "user-configured",
      authentication: schemeAuth(serviceAuth),
      secrets: ["module-owned"],
      telemetry: "disabled"
    },
    endpoints: {
      health: endpoint(`/v${major}/integration/health`, "none", major),
      readiness: endpoint(`/v${major}/integration/readiness`, "none", major),
      capabilities: endpoint(`/v${major}/integration/capabilities`, serviceAuth, major, id),
      summary: endpoint(`/v${major}/integration/summary`, serviceAuth, major, id),
      ...(options.events ? { events: endpoint(`/v${major}/integration/events`, "none", major) } : {})
    },
    api: [{ basePath: `/v${major}`, major, state: "current" }],
    capabilities: [{ id: id === "security-agent" ? "countermeasures" : "workspace", status: "available" }],
    dependencies: options.dependencies ?? []
  };
}

function schemeAuth(serviceAuth: "none" | "service-token" | "owner-session"): ("none" | "own-session" | "security-agent")[] {
  if (serviceAuth === "owner-session") return ["own-session"];
  if (serviceAuth === "service-token") return ["security-agent"];
  return ["none"];
}

function writeManifest(root: string, id: string, value: unknown): void {
  writeFileSync(path.join(root, "modules", id, "devmoter.module.json"), JSON.stringify(value));
}

function health(id: string, status: "pass" | "warn" | "fail" = "pass") {
  return { schemaVersion: 1, module: { id, version: "0.2.0" }, status, checkedAt: NOW, ...(status === "fail" ? { error: { code: "unavailable", message: "module failed" } } : {}) };
}

function readiness(id: string, ready = true) {
  return {
    schemaVersion: 1,
    module: { id, version: "0.2.0" },
    status: ready ? "ready" : "not-ready",
    checkedAt: NOW,
    checks: [{ id: "required-store", status: ready ? "pass" : "fail", required: true }]
  };
}

function capabilities(id: string) {
  return {
    schemaVersion: 1,
    module: { id, version: "0.2.0" },
    generatedAt: NOW,
    capabilities: [{
      id: id === "security-agent" ? "countermeasures" : "workspace",
      status: "available",
      endpoints: [{
        path: "/v1/integration/summary",
        methods: ["GET"],
        apiVersion: 1,
        auth: {
          scheme: "service-token",
          authorization: {
            principal: { kind: "service", id: "home" },
            action: "read",
            resource: { kind: "module", id, module: id }
          }
        }
      }]
    }]
  };
}

function summary(id: string) {
  return {
    schemaVersion: 1,
    module: id,
    version: "0.2.0",
    state: "online",
    generatedAt: NOW,
    capabilities: [{ id: id === "security-agent" ? "countermeasures" : "workspace", status: "available" }],
    details: { projects: 1 }
  };
}

function fetcher(handlers: Record<string, Handler>, calls: { url: string; authorization: string | null; cookie: string | null }[] = []): Fetcher {
  return async (url, init) => {
    calls.push({ url: url.href, authorization: init.headers.authorization ?? null, cookie: init.headers.cookie ?? null });
    const handler = handlers[`${url.origin}${url.pathname}`];
    if (!handler) return Response.json({ error: { code: "not_found", message: "not found" } }, { status: 404 });
    if (handler instanceof Response) return handler.clone();
    return handler();
  };
}

function json(value: unknown, status = 200): Response {
  return Response.json(value, { status });
}

function gatewayFor(root: string, definitions: ModuleDefinition[], env: NodeJS.ProcessEnv, fetch: Fetcher, now?: () => Date) {
  return createModuleIntegrationGateway({ root, registry: createModuleRegistry(definitions), env, fetch, statusTtlMs: 1000, timeoutMs: 80, now });
}

test("secret-shaped upstream error text is rejected instead of exposed by HOME", () => {
  const secret = "ghp_Zx9Yw8Vu7Ts6Rq5Po4Nm";
  const leaked = upstreamModuleError({
    error: { code: "unavailable", message: `upstream authorization failed with ${secret}`, retryable: true }
  }, 503, "fast", endpoint("/v1/integration/summary"));
  assert.ok(leaked);
  assert.equal(leaked.code, "dependency_unavailable");
  assert.doesNotMatch(leaked.message, new RegExp(secret));
  const assigned = upstreamModuleError({
    error: { code: "unavailable", message: "unavailable", details: { cause: "password=correct-horse-1" } }
  }, 503, "fast", endpoint("/v1/integration/summary"));
  assert.equal(assigned?.code, "dependency_unavailable");
  assert.doesNotMatch(assigned?.message ?? "", /correct-horse/);
});

const fastDependsOnSecurity: ModuleIntegrationManifest["dependencies"] = [{ module: "security-agent", version: "^0.2.0", optional: true, capabilities: ["countermeasures"] }];

test("manifest-driven probes accept canonical 503 readiness, use service tokens only where declared, and verify dependency versions", async () => {
  const root = makeRoot(["fast", "security-agent"]);
  writeManifest(root, "fast", manifest("fast", { dependencies: fastDependsOnSecurity }));
  writeManifest(root, "security-agent", manifest("security-agent"));
  const tokenFile = path.join(root, "home.token");
  writeFileSync(tokenFile, `${TOKEN}\n`);
  chmodSync(tokenFile, 0o600);
  const fast = definition("fast", ["workspace"], fastDependsOnSecurity);
  const security = definition("security-agent", ["countermeasures"]);
  const calls: { url: string; authorization: string | null; cookie: string | null }[] = [];
  const fetch = fetcher({
    "http://127.0.0.1:32001/api/health": () => json({ version: "0.2.0" }),
    "http://127.0.0.1:32001/v1/integration/health": () => json(health("fast")),
    "http://127.0.0.1:32001/v1/integration/readiness": () => json(readiness("fast", false), 503),
    "http://127.0.0.1:32001/v1/integration/capabilities": () => json(capabilities("fast")),
    "http://127.0.0.1:32001/v1/integration/summary": () => json(summary("fast")),
    "http://127.0.0.1:32002/api/health": () => json({ version: "0.2.0" }),
    "http://127.0.0.1:32002/v1/integration/health": () => json(health("security-agent")),
    "http://127.0.0.1:32002/v1/integration/readiness": () => json(readiness("security-agent")),
    "http://127.0.0.1:32002/v1/integration/capabilities": () => json(capabilities("security-agent")),
    "http://127.0.0.1:32002/v1/integration/summary": () => json(summary("security-agent"))
  }, calls);
  const gateway = gatewayFor(root, [fast, security], {
    DEVMOTER_HOME_FAST_URL: "http://127.0.0.1:32001",
    DEVMOTER_HOME_SECURITY_AGENT_URL: "http://127.0.0.1:32002",
    [HOME_SERVICE_TOKEN_FILE_ENV]: tokenFile
  }, fetch);

  const snapshots = await gateway.snapshots();
  const fastSnapshot = snapshots.find((item) => item.id === "fast");
  assert.ok(fastSnapshot);
  assert.equal(fastSnapshot.endpoints.readiness.state, "available");
  assert.equal(fastSnapshot.endpoints.readiness.report?.status, "not-ready");
  assert.equal(fastSnapshot.endpoints.capabilities.state, "available");
  assert.equal(fastSnapshot.endpoints.summary.state, "available");
  assert.equal(fastSnapshot.compatibility.api, "compatible");
  assert.deepEqual(fastSnapshot.compatibility.dependencies[0], {
    module: "security-agent",
    range: "^0.2.0",
    optional: true,
    capabilities: ["countermeasures"],
    observedVersion: "0.2.0",
    state: "satisfied"
  });
  const payload = integrationReportPayload(fastSnapshot);
  assert.equal(payload.health?.module.id, "fast");
  assert.equal(payload.readiness?.status, "not-ready");
  assert.equal(payload.capabilities?.capabilities[0]?.status, "available");
  assert.equal(payload.summary?.state, "online");
  assert.equal(payload.endpointStates?.summary.state, "available");
  assert.equal(payload.endpointStates?.capabilities.auth, "service-token");
  assert.deepEqual(payload.endpointStates?.health, { state: "available", auth: "none" });

  const authed = calls.filter((call) => call.url.includes(":32001/v1/integration/"));
  assert.deepEqual(authed.map((call) => [call.url.split("/").pop(), call.authorization]), [
    ["health", null],
    ["readiness", null],
    ["capabilities", `Bearer ${TOKEN}`],
    ["summary", `Bearer ${TOKEN}`]
  ]);
  assert.ok(!JSON.stringify(snapshots).includes(TOKEN));
});

test("missing service-token configuration is unavailable and owner-session credentials are never used implicitly", async () => {
  const root = makeRoot(["fast"]);
  writeManifest(root, "fast", manifest("fast", { serviceAuth: "owner-session" }));
  const fast = definition("fast", ["workspace"]);
  const calls: { url: string; authorization: string | null; cookie: string | null }[] = [];
  const fetch = fetcher({
    "http://127.0.0.1:32011/api/health": () => json({ version: "0.2.0" }),
    "http://127.0.0.1:32011/v1/integration/health": () => json(health("fast")),
    "http://127.0.0.1:32011/v1/integration/readiness": () => json(readiness("fast"))
  }, calls);
  const gateway = gatewayFor(root, [fast], { DEVMOTER_HOME_FAST_URL: "http://127.0.0.1:32011" }, fetch);
  const [snapshot] = await gateway.snapshots();
  assert.equal(snapshot?.endpoints.capabilities.state, "unsupported");
  assert.equal(snapshot?.endpoints.capabilities.error?.code, "unsupported_auth");
  assert.equal(snapshot?.endpoints.summary.state, "unsupported");
  assert.ok(calls.every((call) => call.authorization === null && call.cookie === null));
});

test("invalid, mismatched, timed-out and secret-shaped reports are isolated per module and never echoed", async () => {
  const root = makeRoot(["fast", "security-agent"]);
  writeManifest(root, "fast", manifest("fast", { serviceAuth: "none" }));
  writeManifest(root, "security-agent", manifest("security-agent", { serviceAuth: "none" }));
  const fast = definition("fast", ["workspace"]);
  const security = definition("security-agent", ["countermeasures"]);
  const secretValue = "sk-integration-test-secret";
  const timeout = Object.assign(new Error("timed out"), { name: "TimeoutError" });
  const fetch = fetcher({
    "http://127.0.0.1:32021/api/health": () => json({ version: "0.2.0" }),
    "http://127.0.0.1:32021/v1/integration/health": () => json(health("other-module")),
    "http://127.0.0.1:32021/v1/integration/readiness": () => json({ schemaVersion: 1, module: { id: "fast", version: "0.2.0" }, status: "ready", checkedAt: NOW, checks: [{ id: "bad", status: "fail", required: true }] }),
    "http://127.0.0.1:32021/v1/integration/capabilities": () => { throw timeout; },
    "http://127.0.0.1:32021/v1/integration/summary": () => json({ ...summary("fast"), capabilities: [{ id: "workspace", status: "available", apiKey: secretValue }] }),
    "http://127.0.0.1:32022/api/health": () => json({ version: "0.2.0" }),
    "http://127.0.0.1:32022/v1/integration/health": () => json(health("security-agent")),
    "http://127.0.0.1:32022/v1/integration/readiness": () => json(readiness("security-agent")),
    "http://127.0.0.1:32022/v1/integration/capabilities": () => json(capabilities("security-agent")),
    "http://127.0.0.1:32022/v1/integration/summary": () => json(summary("security-agent"))
  });
  const gateway = gatewayFor(root, [fast, security], {
    DEVMOTER_HOME_FAST_URL: "http://127.0.0.1:32021",
    DEVMOTER_HOME_SECURITY_AGENT_URL: "http://127.0.0.1:32022"
  }, fetch);
  const snapshots = await gateway.snapshots();
  const fastSnapshot = snapshots.find((item) => item.id === "fast");
  const securitySnapshot = snapshots.find((item) => item.id === "security-agent");
  assert.equal(fastSnapshot?.endpoints.health.state, "invalid");
  assert.equal(fastSnapshot?.endpoints.readiness.state, "invalid");
  assert.equal(fastSnapshot?.endpoints.capabilities.state, "unavailable");
  assert.equal(fastSnapshot?.endpoints.capabilities.error?.code, "timeout");
  assert.equal(fastSnapshot?.endpoints.summary.state, "invalid");
  assert.equal(fastSnapshot?.endpoints.summary.error?.issues?.[0]?.code, "secret_field");
  assert.equal(securitySnapshot?.endpoints.health.state, "available");
  assert.equal(securitySnapshot?.endpoints.summary.state, "available");
  assert.ok(!JSON.stringify(snapshots).includes(secretValue));
});

test("legacy upstream error strings are classified but not copied into HOME responses", async () => {
  const root = makeRoot(["fast"]);
  writeManifest(root, "fast", manifest("fast", { serviceAuth: "none" }));
  const fast = definition("fast", ["workspace"]);
  const secretish = "sk-legacy-upstream-value";
  const fetch = fetcher({
    "http://127.0.0.1:32031/api/health": () => json({ version: "0.2.0" }),
    "http://127.0.0.1:32031/v1/integration/health": () => json(health("fast")),
    "http://127.0.0.1:32031/v1/integration/readiness": () => json(readiness("fast")),
    "http://127.0.0.1:32031/v1/integration/capabilities": () => json({ error: secretish }, 500),
    "http://127.0.0.1:32031/v1/integration/summary": () => json(summary("fast"))
  });
  const gateway = gatewayFor(root, [fast], { DEVMOTER_HOME_FAST_URL: "http://127.0.0.1:32031" }, fetch);
  const [snapshot] = await gateway.snapshots();
  assert.equal(snapshot?.endpoints.capabilities.error?.code, "module_error");
  assert.deepEqual(snapshot?.endpoints.capabilities.error?.details, { legacy: true, status: 500 });
  assert.ok(!JSON.stringify(snapshot).includes(secretish));
});

test("unsupported API majors fail closed before any network probe", async () => {
  const root = makeRoot(["fast"]);
  writeManifest(root, "fast", manifest("fast", { major: 2, serviceAuth: "none" }));
  const fast = definition("fast", ["workspace"]);
  const urls: string[] = [];
  const fetch: Fetcher = async (url) => {
    urls.push(url.href);
    return json({});
  };
  const gateway = gatewayFor(root, [fast], { DEVMOTER_HOME_FAST_URL: "http://127.0.0.1:32041" }, fetch);
  const [snapshot] = await gateway.snapshots();
  assert.equal(snapshot?.endpoints.health.state, "unsupported");
  assert.equal(snapshot?.endpoints.health.error?.code, "version_not_supported");
  assert.equal(snapshot?.compatibility.api, "incompatible");
  assert.ok(urls.some((url) => url.endsWith("/api/health")), "legacy process health is still probed");
  assert.ok(!urls.some((url) => url.includes("/v2/integration/")), "v2 integration endpoints are not probed");
});

test("event parsing validates source, secrets and UTF-8 encoded size", () => {
  const event = {
    specversion: "1.0",
    id: "evt-1",
    source: "/modules/fast",
    type: "module.state-changed.v1",
    time: NOW,
    datacontenttype: "application/json",
    data: { module: { id: "fast", version: "0.2.0" }, state: "running", previousState: "stopped", reason: "healthy" }
  };
  const valid = parseSseEvents(`data: ${JSON.stringify(event)}\n\n`, "fast");
  assert.equal(valid.events.length, 1);
  assert.equal(valid.invalid, 0);
  assert.equal(parseSseEvents(`: heartbeat\ndata: ${JSON.stringify(event)}\n\n`, "fast").events.length, 1);
  assert.equal(parseSseEvents(`data: ${JSON.stringify({...event, token: "opaque"})}\n\n`, "fast").invalid, 1);
  const wrongSource = parseSseEvents(`data: ${JSON.stringify({ ...event, source: "/modules/base" })}\n\n`, "fast");
  assert.equal(wrongSource.events.length, 0);
  assert.equal(wrongSource.invalid, 1);
  const secret = parseSseEvents(`data: ${JSON.stringify({ ...event, id: "evt-2", data: { ...event.data, token: "x" } })}\n\n`, "fast");
  assert.equal(secret.events.length, 0);
  assert.equal(secret.invalid, 1);
  const oversized = parseSseEvents(`data: ${JSON.stringify({ ...event, id: "evt-3", data: { ...event.data, text: "あ".repeat(23000) } })}\n\n`, "fast");
  assert.equal(oversized.events.length, 0);
  assert.equal(oversized.invalid, 1);
});

test("TTL cache coalesces in-flight work, expires entries, and clears failures", async () => {
  let nowMs = 0;
  let loads = 0;
  const cache = new TtlCache(100, async () => {
    loads += 1;
    await new Promise((resolve) => setTimeout(resolve, 1));
    return loads;
  }, () => new Date(nowMs));
  const [a, b] = await Promise.all([cache.get(), cache.get()]);
  assert.equal(a, 1);
  assert.equal(b, 1);
  assert.equal(loads, 1);
  nowMs = 101;
  assert.equal(await cache.get(), 2);
  assert.equal(loads, 2);

  let failures = 0;
  const failing = new TtlCache(100, async () => {
    failures += 1;
    if (failures === 1) throw new Error("boom");
    return failures;
  }, () => new Date(nowMs));
  await assert.rejects(failing.get(), /boom/);
  assert.equal(await failing.get(), 2);
});

test("manifest malformed or oversized states are non-fatal and fail closed", async () => {
  const invalidRoot = makeRoot(["fast"]);
  writeFileSync(path.join(invalidRoot, "modules/fast/devmoter.module.json"), "{not-json");
  const fast = definition("fast", ["workspace"]);
  const invalidGateway = gatewayFor(invalidRoot, [fast], { DEVMOTER_HOME_FAST_URL: "http://127.0.0.1:32051" }, async () => json({}));
  const [invalidSnapshot] = await invalidGateway.snapshots();
  assert.equal(invalidSnapshot?.manifest.state, "invalid");
  assert.equal(invalidSnapshot?.manifest.issues[0]?.code, "invalid_json");
  assert.equal(invalidSnapshot?.endpoints.health.state, "invalid");
  assert.equal(invalidSnapshot?.compatibility.api, "unknown");

  const oversizedRoot = makeRoot(["fast"]);
  writeFileSync(path.join(oversizedRoot, "modules/fast/devmoter.module.json"), `{"schemaVersion":1,"padding":"${"x".repeat(128 * 1024)}"}`);
  const oversizedGateway = gatewayFor(oversizedRoot, [fast], { DEVMOTER_HOME_FAST_URL: "http://127.0.0.1:32051" }, async () => json({}));
  const [oversizedSnapshot] = await oversizedGateway.snapshots();
  assert.equal(oversizedSnapshot?.manifest.state, "invalid");
  assert.equal(oversizedSnapshot?.manifest.issues[0]?.code, "payload_too_large");
});

test("non-loopback module URLs are rejected before network access", async () => {
  const root = makeRoot(["fast"]);
  writeManifest(root, "fast", manifest("fast", { serviceAuth: "none" }));
  const fast = definition("fast", ["workspace"]);
  let called = false;
  const fetch: Fetcher = async () => {
    called = true;
    return json({});
  };
  const gateway = gatewayFor(root, [fast], { DEVMOTER_HOME_FAST_URL: "https://example.com" }, fetch);
  const [snapshot] = await gateway.snapshots();
  assert.equal(called, false);
  assert.equal(snapshot?.endpoints.health.error?.code, "endpoint_rejected");
  assert.equal(snapshot?.endpoints.readiness.error?.code, "endpoint_rejected");
});

test("oversized module payloads are capped rather than trusted", async () => {
  const root = makeRoot(["fast"]);
  writeManifest(root, "fast", manifest("fast", { serviceAuth: "none" }));
  const fast = definition("fast", ["workspace"]);
  const oversizedCapabilities = { ...capabilities("fast"), filler: "x".repeat(256 * 1024) };
  const fetch = fetcher({
    "http://127.0.0.1:32061/api/health": () => json({ version: "0.2.0" }),
    "http://127.0.0.1:32061/v1/integration/health": () => json(health("fast")),
    "http://127.0.0.1:32061/v1/integration/readiness": () => json(readiness("fast")),
    "http://127.0.0.1:32061/v1/integration/capabilities": () => json(oversizedCapabilities),
    "http://127.0.0.1:32061/v1/integration/summary": () => json(summary("fast"))
  });
  const gateway = gatewayFor(root, [fast], { DEVMOTER_HOME_FAST_URL: "http://127.0.0.1:32061" }, fetch);
  const [snapshot] = await gateway.snapshots();
  assert.equal(snapshot?.endpoints.capabilities.error?.code, "payload_too_large");
  assert.equal(snapshot?.endpoints.capabilities.state, "error");
});

test("service-token files require the exact service:home wire shape and never accept owner/opaque tokens", async () => {
  const root = makeRoot(["fast"]);
  const tokenFile = path.join(root, "token");
  assert.equal(await readHomeServiceToken({}), null);
  assert.equal(await readHomeServiceToken({ [HOME_SERVICE_TOKEN_FILE_ENV]: tokenFile }), null);
  writeFileSync(tokenFile, "short");
  assert.equal(await readHomeServiceToken({ [HOME_SERVICE_TOKEN_FILE_ENV]: tokenFile }), null);
  writeFileSync(tokenFile, "token with whitespace 123456");
  assert.equal(await readHomeServiceToken({ [HOME_SERVICE_TOKEN_FILE_ENV]: tokenFile }), null);
  writeFileSync(tokenFile, `${"a".repeat(64)}\n`);
  assert.equal(await readHomeServiceToken({ [HOME_SERVICE_TOKEN_FILE_ENV]: tokenFile }), null);
  writeFileSync(tokenFile, `${TOKEN}\n`);
  chmodSync(tokenFile, 0o644);
  if (process.platform !== "win32") assert.equal(await readHomeServiceToken({ [HOME_SERVICE_TOKEN_FILE_ENV]: tokenFile }), null);
  chmodSync(tokenFile, 0o600);
  assert.equal(await readHomeServiceToken({ [HOME_SERVICE_TOKEN_FILE_ENV]: tokenFile }), TOKEN);
});

test("NDJSON event streams are bounded and malformed lines are isolated", () => {
  const event = {
    specversion: "1.0",
    id: "ndjson-1",
    source: "/modules/fast",
    type: "module.state-changed.v1",
    time: NOW,
    datacontenttype: "application/json",
    data: { module: { id: "fast", version: "0.2.0" }, state: "running", previousState: "stopped" }
  };
  const parsed = parseNdjsonEvents(`${JSON.stringify(event)}\nnot-json\n${JSON.stringify({ ...event, id: "ndjson-2", type: "module.custom.v1", data: { ok: true } })}\n`, "fast");
  assert.equal(parsed.events.length, 2);
  assert.equal(parsed.invalid, 1);
  assert.equal(parsed.truncated, false);
  const bounded = parseNdjsonEvents(Array.from({ length: 5 }, (_, index) => JSON.stringify({ ...event, id: `bounded-${index}` })).join("\n"), "fast", 2);
  assert.equal(bounded.events.length, 2);
  assert.equal(bounded.truncated, true);
});


test("service credential planning rejects a mismatched target resource or authority before any fetch", () => {
  const def = definition("fast", ["workspace"]);
  const env = { DEVMOTER_HOME_FAST_URL: "http://127.0.0.1:32001" };
  const good = manifest("fast");
  assert.equal(planModuleEndpoint(def, good, "summary", env, TOKEN).headers.authorization, "Bearer " + TOKEN);
  for (const bad of [
    endpoint("/v1/integration/summary", "service-token", 1, "security-agent"),
    endpoint("//example.invalid/v1/integration/summary", "service-token"),
    endpoint("https://example.invalid/v1/integration/summary", "service-token"),
    endpoint("//127.0.0.1:32002/v1/integration/summary", "service-token")
  ]) {
    const value = { ...good, endpoints: { ...good.endpoints, summary: bad } };
    const result = planModuleEndpoint(def, value, "summary", env, TOKEN);
    assert.equal(result.ready, false);
    assert.equal(result.url, null);
    assert.equal(result.headers.authorization, undefined);
  }
});
