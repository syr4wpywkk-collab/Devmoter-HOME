import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  compareSemVer,
  formatModuleEventNdjson,
  formatModuleEventSse,
  isCapabilityDiscoveryReport,
  isModuleHealthReport,
  isModuleIntegrationManifest,
  isModuleReadinessReport,
  isModuleOperationalSummary,
  normalizeModuleError,
  normalizeModuleHealthReport,
  satisfiesVersionRequirement,
  validateCapabilityDiscoveryReport,
  validateCoreModuleEvent,
  parseSecurityPrincipal,
  validateModuleErrorResponse,
  validateModuleHealthReport,
  validateModuleIntegrationManifest,
  validateModuleOperationalSummary,
  validateModuleReadinessReport,
  evaluateOperationAuthorization,
  validateLocalServiceAccessRequirement,
  validateOperationAuthorizationRequest
} from "../src/index.ts";

const endpoint = { path: "/v1/integration/health", methods: ["GET"], auth: { scheme: "none" } };
const endpoints = {
  health: endpoint,
  readiness: { ...endpoint, path: "/v1/integration/readiness" },
  capabilities: { ...endpoint, path: "/v1/integration/capabilities" }
};
const boundary = {
  process: "separate",
  inbound: "loopback",
  egress: "user-configured",
  authentication: ["own-session", "security-agent"],
  secrets: ["security-agent-broker"],
  telemetry: "disabled"
};
const manifest = {
  schemaVersion: 1,
  id: "fast",
  name: { ja: "FAST", en: "FAST" },
  version: "0.2.0",
  kind: "service",
  boundary,
  endpoints,
  api: [{ basePath: "/v1", major: 1, state: "current" }],
  capabilities: [{ id: "ai-sessions", status: "available" }],
  dependencies: [{ module: "security-agent", version: "^0.2.0", optional: true, capabilities: ["permissions"] }]
};

test("a concrete service manifest validates", () => {
  assert.deepEqual(validateModuleIntegrationManifest(manifest), []);
  assert.equal(isModuleIntegrationManifest(manifest), true);
});

test("service manifests require discovery endpoints and libraries cannot expose independent endpoints", () => {
  const withSummary = structuredClone(manifest) as any;
  withSummary.endpoints.summary = { path: "/v1/integration/summary", methods: ["GET"], auth: { scheme: "service-token" } };
  assert.deepEqual(validateModuleIntegrationManifest(withSummary), []);
  const missing = { ...manifest, endpoints: undefined };
  assert.ok(validateModuleIntegrationManifest(missing).some((i) => i.code === "missing_endpoint"));
  const library = { ...manifest, kind: "library" };
  assert.ok(validateModuleIntegrationManifest(library).some((i) => i.code === "unexpected_endpoints"));
});

test("manifest validation rejects mutation discovery methods and undeclared API versions", () => {
  const badMethod = structuredClone(manifest);
  badMethod.endpoints.health.methods = ["POST"];
  assert.ok(validateModuleIntegrationManifest(badMethod).some((i) => i.code === "mutation_method"));
  const badVersion = structuredClone(manifest) as any;
  badVersion.endpoints.health.apiVersion = 2;
  assert.ok(validateModuleIntegrationManifest(badVersion).some((i) => i.code === "undeclared_api_version"));
});

test("health reports validate canonical and reject unsafe detail", () => {
  const good = {
    schemaVersion: 1,
    module: { id: "base", version: "0.1.0" },
    status: "fail",
    checkedAt: "2026-11-30T00:00:00Z",
    error: { code: "unavailable", message: "database engine unavailable" }
  };
  assert.deepEqual(validateModuleHealthReport(good), []);
  assert.equal(isModuleHealthReport(good), true);
  assert.ok(validateModuleHealthReport({ ...good, error: undefined }).some((i) => i.code === "missing_error"));
  assert.ok(validateModuleHealthReport({ ...good, details: { apiKey: "x" } }).some((i) => i.code === "secret_field"));
  assert.ok(validateModuleHealthReport({ ...good, details: { upstream: "line\nraw" } }).some((i) => i.code === "unsafe_text"));
  assert.ok(validateModuleHealthReport({ ...good, details: { upstream: "password=correct-horse-1" } }).some((i) => i.code === "secret_value"));
  assert.ok(validateModuleHealthReport({ ...good, details: { upstream: "uses ghp_Zx9Yw8Vu7Ts6Rq5Po4Nm" } }).some((i) => i.code === "secret_value"));
});

test("legacy health forms are compatibility input, not canonical output", () => {
  assert.deepEqual(normalizeModuleHealthReport({ ok: true, version: "0.2.0" }), { format: "legacy", status: "pass", version: "0.2.0" });
  assert.deepEqual(normalizeModuleHealthReport({ status: "degraded" }), { format: "legacy", status: "warn", version: null });
  assert.deepEqual(normalizeModuleHealthReport({ online: false, version: "0.2.0" }), { format: "legacy", status: "warn", version: "0.2.0" });
  assert.equal(normalizeModuleHealthReport({ unrelated: true }), null);
});

test("readiness consistency is enforced", () => {
  const ready = {
    schemaVersion: 1,
    module: { id: "fast", version: "0.2.0" },
    status: "ready",
    checkedAt: "2026-11-30T00:00:00Z",
    checks: [{ id: "security-agent", status: "skipped", required: false, dependency: "security-agent" }]
  };
  assert.deepEqual(validateModuleReadinessReport(ready), []);
  assert.equal(isModuleReadinessReport(ready), true);
  const inconsistent = { ...ready, status: "not-ready" };
  assert.ok(validateModuleReadinessReport(inconsistent).some((i) => i.code === "inconsistent_status"));
  const requiredSkip = { ...ready, checks: [{ id: "security-agent", status: "skipped", required: true }] };
  assert.ok(validateModuleReadinessReport(requiredSkip).some((i) => i.code === "invalid_skip"));
});

test("capability discovery rejects planned endpoints and unknown internal requirements", () => {
  const report = {
    schemaVersion: 1,
    module: { id: "fast", version: "0.2.0" },
    generatedAt: "2026-11-30T00:00:00Z",
    capabilities: [
      { id: "ai-sessions", status: "available", endpoints: [{ path: "/api/sessions", methods: ["GET"], auth: { scheme: "owner-session" } }] },
      { id: "office", status: "planned", endpoints: [{ path: "/api/office", methods: ["GET"], auth: { scheme: "owner-session" } }] },
      { id: "dependent", status: "available", requiresCapabilities: ["missing"] }
    ]
  };
  const issues = validateCapabilityDiscoveryReport(report);
  assert.ok(issues.some((i) => i.code === "uncallable_endpoint"));
  assert.ok(issues.some((i) => i.code === "unknown_capability"));
  assert.equal(isCapabilityDiscoveryReport({ ...report, capabilities: [report.capabilities[0]] }), true);
});

test("current and legacy errors normalize without treating legacy text as a safe message", () => {
  const current = { error: { code: "timeout", message: "timed out", retryable: true } };
  assert.deepEqual(validateModuleErrorResponse(current), []);
  assert.ok(validateModuleErrorResponse({ error: { code: "unavailable", message: "upstream said Bearer abcdefghijklmnop" } }).some((i) => i.code === "secret_value"));
  assert.ok(validateModuleErrorResponse({ error: { code: "unavailable", message: "unavailable", details: { cause: "api_key=abcd1234abcd" } } }).some((i) => i.code === "secret_value"));
  assert.deepEqual(normalizeModuleError(current), { format: "current", code: "timeout", message: "timed out", retryable: true, requestId: null, details: null });
  assert.deepEqual(normalizeModuleError({ error: "not-found" }), { format: "legacy-string", code: "not-found", message: null, retryable: null, requestId: null, details: null });
  assert.equal(normalizeModuleError({ error: { code: "bad" } }), null);
});

test("core event payloads and encodings are validated without adding absent data", () => {
  const health = {
    schemaVersion: 1,
    module: { id: "fast", version: "0.2.0" },
    status: "pass",
    checkedAt: "2026-11-30T00:00:00Z"
  };
  const event = {
    specversion: "1.0" as const,
    id: "evt-1",
    source: "/modules/fast",
    type: "module.health-changed.v1",
    time: "2026-11-30T00:00:00Z",
    datacontenttype: "application/json" as const,
    data: { report: health }
  };
  assert.deepEqual(validateCoreModuleEvent(event), []);
  assert.match(formatModuleEventSse(event), /^id: evt-1\nevent: module\.health-changed\.v1\ndata: /);
  assert.throws(() => formatModuleEventNdjson({ ...event, data: undefined }), /invalid module event/);
  const secretEvent = structuredClone(event) as any;
  secretEvent.data.report.details = { token: "abc" };
  assert.ok(validateCoreModuleEvent(secretEvent).some((i) => i.code === "secret_field"));
});


test("timestamps and endpoint paths reject calendar rollover and hidden traversal", () => {
  const report = {
    schemaVersion: 1,
    module: { id: "base", version: "0.1.0" },
    status: "pass",
    checkedAt: "2026-02-30T00:00:00Z"
  };
  assert.ok(validateModuleHealthReport(report).some((i) => i.code === "invalid_time"));
  assert.ok(validateModuleHealthReport({ ...report, checkedAt: "2026-01-01T24:00:00Z" }).some((i) => i.code === "invalid_time"));
  for (const path of ["/v1/../admin", "/v1/%2e%2e/admin", "/v1/\\admin", "//v1/admin"]) {
    const bad = structuredClone(manifest);
    bad.endpoints.health.path = path;
    assert.ok(validateModuleIntegrationManifest(bad).some((i) => i.code === "invalid_path"), path);
  }
});

test("malformed canonical health is not reclassified as legacy", () => {
  assert.equal(normalizeModuleHealthReport({ schemaVersion: 2, status: "pass" }), null);
  assert.equal(normalizeModuleHealthReport({ module: { id: "base" }, status: "pass" }), null);
  assert.deepEqual(normalizeModuleHealthReport({ ok: true, module: "agent", version: "0.1.0" }), { format: "legacy", status: "pass", version: "0.1.0" });
});

test("not-integrated capabilities are explicit and cannot advertise endpoints", () => {
  const capability = { id: "home-control", status: "not-integrated" };
  const report = {
    schemaVersion: 1,
    module: { id: "fast", version: "0.2.0" },
    generatedAt: "2026-11-30T00:00:00Z",
    capabilities: [capability]
  };
  assert.deepEqual(validateCapabilityDiscoveryReport(report), []);
  const bad = structuredClone(report) as any;
  bad.capabilities[0].endpoints = [{ path: "/api/control", methods: ["GET"], auth: { scheme: "owner-session" } }];
  assert.ok(validateCapabilityDiscoveryReport(bad).some((i) => i.code === "uncallable_endpoint"));
  const unavailable = structuredClone(report) as any;
  unavailable.capabilities[0].status = "unavailable";
  unavailable.capabilities[0].endpoints = bad.capabilities[0].endpoints;
  assert.ok(validateCapabilityDiscoveryReport(unavailable).some((i) => i.code === "uncallable_endpoint"));
});

test("same-report capability requirements cannot be cyclic or self-referential", () => {
  const report = {
    schemaVersion: 1,
    module: { id: "fast", version: "0.2.0" },
    generatedAt: "2026-11-30T00:00:00Z",
    capabilities: [
      { id: "one", status: "available", requiresCapabilities: ["two"] },
      { id: "two", status: "available", requiresCapabilities: ["one"] },
      { id: "self", status: "available", requiresCapabilities: ["self"] }
    ]
  };
  const issues = validateCapabilityDiscoveryReport(report);
  assert.ok(issues.some((i) => i.code === "cyclic_dependency"));
  assert.ok(issues.some((i) => i.code === "self_dependency"));
  const acyclic = structuredClone(report) as any;
  acyclic.capabilities[1].requiresCapabilities = [];
  acyclic.capabilities[2].requiresCapabilities = ["one"];
  assert.deepEqual(validateCapabilityDiscoveryReport(acyclic), []);
});

test("core events must describe their source module", () => {
  const health = {
    schemaVersion: 1,
    module: { id: "base", version: "0.1.0" },
    status: "pass",
    checkedAt: "2026-11-30T00:00:00Z"
  };
  const event = {
    specversion: "1.0",
    id: "evt-2",
    source: "/modules/fast",
    type: "module.health-changed.v1",
    time: "2026-11-30T00:00:00Z",
    datacontenttype: "application/json",
    data: { report: health }
  };
  assert.ok(validateCoreModuleEvent(event).some((i) => i.code === "source_mismatch"));
  assert.ok(validateCoreModuleEvent({ ...event, source: "/modules/base" }).length === 0);
});

test("semantic version prerelease numeric identifiers compare without integer precision loss", () => {
  assert.equal(compareSemVer("1.0.0-2", "1.0.0-10"), -1);
  assert.equal(compareSemVer("1.0.0-9007199254740993", "1.0.0-9007199254740992"), 1);
});

test("security principal strings use the KIND:ID wire shape", () => {
  assert.deepEqual(parseSecurityPrincipal("service:home"), { kind: "service", id: "home" });
  assert.equal(parseSecurityPrincipal("service:bad id"), null);
  assert.equal(parseSecurityPrincipal("service:"), null);
});

test("operational summaries standardize state, capabilities, notices and timestamps", () => {
  const summary = {
    schemaVersion: 1,
    module: "fast",
    version: "0.2.0",
    state: "degraded",
    generatedAt: "2026-11-30T00:00:00Z",
    capabilities: [
      { id: "ai-sessions", status: "available" },
      { id: "home-control", status: "not-integrated", detail: "shared contract pending" }
    ],
    notices: [{ severity: "warning", code: "dependency_unavailable", message: "BASE history unavailable", at: "2026-11-30T00:00:00Z" }],
    projects: [{ id: "module-specific-extension" }]
  };
  assert.deepEqual(validateModuleOperationalSummary(summary), []);
  assert.equal(isModuleOperationalSummary(summary), true);
  assert.ok(validateModuleOperationalSummary({ ...summary, generatedAt: "1767225600000" }).some((i) => i.code === "invalid_time"));
  assert.ok(validateModuleOperationalSummary({ ...summary, tokenDebug: { enabled: false } }).some((i) => i.code === "secret_field"));
  assert.ok(validateModuleOperationalSummary({ ...summary, extension: { nested: { apiKey: "x" } } }).some((i) => i.code === "secret_field"));
  assert.ok(validateModuleOperationalSummary({ ...summary, notJson: undefined }).some((i) => i.code === "invalid_json"));
  const duplicate = structuredClone(summary);
  duplicate.capabilities.push(duplicate.capabilities[0]!);
  assert.ok(validateModuleOperationalSummary(duplicate).some((i) => i.code === "duplicate_id"));
});

test("small semantic-version range grammar is deterministic", () => {
  assert.equal(satisfiesVersionRequirement("0.2.1", "^0.2.0"), true);
  assert.equal(satisfiesVersionRequirement("0.3.0", "^0.2.0"), false);
  assert.equal(satisfiesVersionRequirement("1.2.3", "~1.2.0"), true);
  assert.equal(satisfiesVersionRequirement("1.3.0", "~1.2.0"), false);
  assert.equal(satisfiesVersionRequirement("2.0.0", ">=1.0.0"), true);
  assert.equal(satisfiesVersionRequirement("bad", "*"), false);
});

test("all seven cross-language schemas are present and parse as draft 2020-12", () => {
  for (const name of ["module-manifest", "health-report", "readiness-report", "capability-discovery", "error-response", "module-event", "module-summary"]) {
    const schema = JSON.parse(readFileSync(new URL(`../schemas/${name}.schema.json`, import.meta.url), "utf8"));
    assert.equal(schema.$schema, "https://json-schema.org/draft/2020-12/schema");
    assert.equal(typeof schema.$id, "string");
  }
  const capabilitySchema = JSON.parse(readFileSync(new URL("../schemas/capability-discovery.schema.json", import.meta.url), "utf8"));
  assert.ok(capabilitySchema.properties.capabilities.items.properties.status.enum.includes("not-integrated"));
  const eventSchema = JSON.parse(readFileSync(new URL("../schemas/module-event.schema.json", import.meta.url), "utf8"));
  assert.match(eventSchema.properties.source.pattern, /modules/);
  const summarySchema = JSON.parse(readFileSync(new URL("../schemas/module-summary.schema.json", import.meta.url), "utf8"));
  assert.deepEqual(summarySchema.required, ["schemaVersion", "module", "version", "state", "generatedAt", "capabilities"]);
});

test("event data cap measures serialized UTF-8 bytes", () => {
  const event = {
    specversion: "1.0" as const, id: "bytes", source: "/modules/fast", type: "custom.event.v1",
    time: "2026-11-30T00:00:00Z", datacontenttype: "application/json" as const
  };
  const overhead = new TextEncoder().encode(JSON.stringify({ text: "" })).byteLength;
  const exact = { ...event, data: { text: "a".repeat(64 * 1024 - overhead) } };
  assert.deepEqual(validateCoreModuleEvent(exact), []);
  const large = { ...event, data: { text: "あ".repeat(30000) } };
  assert.ok(validateCoreModuleEvent(large).some((i) => i.code === "too_large"));
  assert.throws(() => formatModuleEventNdjson(large), /invalid module event/);
  assert.throws(() => formatModuleEventSse(large), /invalid module event/);
});

test("operational summary extensions are checked inside capabilities and notices", () => {
  const summary = {
    schemaVersion: 1, module: "fast", version: "0.2.0", state: "online",
    generatedAt: "2026-11-30T00:00:00Z",
    capabilities: [{ id: "core", status: "available", extension: { count: 2 } }],
    notices: [{ severity: "info", code: "ready", message: "ready", extension: { count: 1 } }]
  };
  assert.deepEqual(validateModuleOperationalSummary(summary), []);
  assert.ok(validateModuleOperationalSummary({ ...summary, capabilities: [{ ...summary.capabilities[0], apiKey: "example" }] }).some((i) => i.code === "secret_field"));
  assert.ok(validateModuleOperationalSummary({ ...summary, notices: [{ ...summary.notices[0], extension: { token: "example" } }] }).some((i) => i.code === "secret_field"));
});

test("manifest schema and validator agree on module identifier shape", () => {
  const schema = JSON.parse(readFileSync(new URL("../schemas/module-manifest.schema.json", import.meta.url), "utf8"));
  const pattern = new RegExp(schema.properties.id.pattern);
  for (const id of ["fast", "security-agent", "x", "FAST", "../fast", "a/b", "a".repeat(33)]) {
    assert.equal(pattern.test(id), isModuleIntegrationManifest({ ...manifest, id, dependencies: [] }), id);
  }
});

test("capability events permit canonical policy references but not credentials", () => {
  const auth = {
    scheme: "service-token",
    authorization: { principal: { kind: "service", id: "home" }, action: "read", resource: { kind: "module", id: "fast" } }
  };
  const report = {
    schemaVersion: 1, module: { id: "fast", version: "0.2.0" }, generatedAt: "2026-11-30T00:00:00Z",
    capabilities: [{ id: "core", status: "available", endpoints: [{ path: "/v1/data", methods: ["GET"], auth }] }]
  };
  const event = {
    specversion: "1.0" as const, id: "policy", source: "/modules/fast", type: "module.capabilities-changed.v1",
    time: "2026-11-30T00:00:00Z", datacontenttype: "application/json" as const, data: { report }
  };
  assert.deepEqual(validateCoreModuleEvent(event), []);
  assert.doesNotThrow(() => formatModuleEventNdjson(event));
  const credential = structuredClone(event) as any;
  credential.data.report.capabilities[0].endpoints[0].auth.authorization = "Bearer example";
  assert.ok(validateCoreModuleEvent(credential).some((i) => i.code === "secret_field"));
  const extra = structuredClone(event) as any;
  extra.data.report.capabilities[0].endpoints[0].auth.authorization.principal.token = "example";
  assert.ok(validateCoreModuleEvent(extra).some((i) => i.code === "secret_field"));
  assert.ok(validateCoreModuleEvent({ ...event, type: "custom.event.v1" }).some((i) => i.code === "secret_field"));
});

test("operation authorization is evaluated per operation and fails closed (#485)", () => {
  const request = {
    principal: { kind: "service", id: "home" },
    action: "read",
    resource: { kind: "module", id: "fast" },
    operation: "thread.read",
    context: { kind: "interactive", requestId: "req-1" },
    change: false,
  };
  const issues = (value: unknown) => {
    const out: import("../src/index.ts").ContractIssue[] = [];
    validateOperationAuthorizationRequest(value, "", out);
    return out;
  };
  assert.deepEqual(issues(request), []);
  assert.deepEqual(evaluateOperationAuthorization(request, { allowed: true, reason: "policy" }), { allowed: true, reason: "allowed" });
  assert.deepEqual(evaluateOperationAuthorization(request, { allowed: false, reason: "no-grant" }), { allowed: false, reason: "denied" });
  // Missing, unknown or malformed requests and decisions are denied.
  assert.deepEqual(evaluateOperationAuthorization(request, null), { allowed: false, reason: "denied" });
  assert.deepEqual(evaluateOperationAuthorization({ ...request, context: { kind: "unknown" } }, { allowed: true, reason: "policy" }), { allowed: false, reason: "invalid-request" });
  assert.deepEqual(evaluateOperationAuthorization({ ...request, change: "no" }, { allowed: true, reason: "policy" }), { allowed: false, reason: "invalid-request" });
  assert.deepEqual(evaluateOperationAuthorization({ ...request, operation: "Thread Read" }, { allowed: true, reason: "policy" }), { allowed: false, reason: "invalid-request" });
  assert.ok(issues({ ...request, context: { kind: "interactive", requestId: "bad id" } }).some((i) => i.code === "invalid_request_id"));
  // Permission changes are a separate explicit operation kind/flag.
  assert.deepEqual(issues({ ...request, operation: "permission.grant", change: true }), []);
});

test("local service access keeps loopback and authenticated boundaries distinct (#491)", () => {
  const owner = { boundary: "owner-session", loopbackOnly: true, failClosed: true, exposes: "summary" };
  const issues = (value: unknown) => {
    const out: import("../src/index.ts").ContractIssue[] = [];
    validateLocalServiceAccessRequirement(value, "", out);
    return out;
  };
  assert.deepEqual(issues(owner), []);
  assert.deepEqual(issues({ ...owner, boundary: "loopback", exposes: "availability" }), []);
  assert.deepEqual(issues({ ...owner, boundary: "service-token", exposes: "operation" }), []);
  assert.ok(issues({ ...owner, failClosed: false }).some((i) => i.code === "invalid_boundary"));
  assert.ok(issues({ ...owner, loopbackOnly: false }).some((i) => i.code === "invalid_boundary"));
  assert.ok(issues({ ...owner, boundary: "none" }).some((i) => i.code === "invalid_boundary"));
  assert.ok(issues({ ...owner, exposes: "operation" }).some((i) => i.code === "invalid_exposes"));
  // Unauthenticated loopback access must not expose operations.
  assert.ok(issues({ ...owner, boundary: "loopback", exposes: "operation" }).some((i) => i.code === "invalid_exposes"));
  assert.ok(issues({ ...owner, exposes: "secrets" }).some((i) => i.code === "invalid_exposes"));
});
