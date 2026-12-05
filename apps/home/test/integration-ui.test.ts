import { test } from "node:test";
import assert from "node:assert/strict";
import type { CapabilityDiscoveryReport, ModuleHealthReport, ModuleOperationalSummary, ModuleReadinessReport, ModuleStatusReport } from "@devmoter/contracts";
import { catalogModules, createModuleRegistry } from "@devmoter/module-registry";
import { isHomeOverview } from "../src/services/home-api.ts";
import {
  capabilityListModel,
  capabilityRows,
  dependencyRows,
  devAgentTaskState,
  fastOperations,
  integrationCoverage,
  integrationEndpointIssueGroups,
  libraryConsumerVerification,
  libraryLoadState,
  readModuleIntegration,
  securityOperations,
  wrapperAppsState,
  type OperationalSummaryWithExtensions
} from "../src/features/integration/model.ts";
import { reasonKey, stateLabelKey } from "../src/features/launcher/status.ts";
import { activityFeedState, moduleReasonEnv } from "../src/features/activity/model.ts";
import { translate } from "../src/i18n/messages.ts";

const now = "2026-12-01T00:00:00Z";
const moduleDef = (id: string) => catalogModules.find((module) => module.id === id)!;

function statusReport(id: string, extra: Record<string, unknown> = {}): ModuleStatusReport {
  return { id, state: "running", reason: "healthy", version: id === "fast" ? "0.2.0" : "0.2.0", openUrl: null, checkedAt: now, ...extra } as ModuleStatusReport;
}

function health(id: string, version = "0.2.0"): ModuleHealthReport {
  return { schemaVersion: 1, module: { id, version }, status: "pass", checkedAt: now };
}

function readiness(id: string, version = "0.2.0"): ModuleReadinessReport {
  return { schemaVersion: 1, module: { id, version }, status: "ready", checkedAt: now, checks: [{ id: "configuration", status: "pass", required: true }] };
}

function capabilities(id: string, version = "0.2.0"): CapabilityDiscoveryReport {
  return {
    schemaVersion: 1,
    module: { id, version },
    generatedAt: now,
    capabilities: [
      { id: "home-summary", status: "available" },
      { id: "ai-sessions", status: "degraded", detail: "one backend is offline" }
    ]
  };
}

function summary(id: string, version = "0.2.0", extra: Record<string, unknown> = {}): OperationalSummaryWithExtensions {
  return {
    schemaVersion: 1,
    module: id,
    version,
    state: "online",
    generatedAt: now,
    capabilities: [{ id: "home-summary", status: "available" }],
    ...extra
  } as OperationalSummaryWithExtensions;
}

test("canonical integration reports are accepted only when valid and module-matched", () => {
  const report = statusReport("fast", {
    integration: {
      health: health("fast"),
      readiness: readiness("fast"),
      capabilities: capabilities("fast"),
      summary: summary("fast")
    }
  });
  const read = readModuleIntegration(report);
  assert.equal(read.provided, true);
  assert.equal(read.reported, true);
  assert.equal(read.invalid.length, 0);
  assert.equal(read.health?.status, "pass");
  assert.equal(read.readiness?.status, "ready");
  assert.equal(read.capabilities?.capabilities.length, 2);
  assert.equal(read.summary?.module, "fast");

  for (const [field, value] of Object.entries({ health: health("base"), readiness: readiness("base"), capabilities: capabilities("base"), summary: summary("base") })) {
    const wrong = readModuleIntegration(statusReport("fast", { integration: { [field]: value } }));
    assert.equal(wrong.reported, false, field);
    assert.deepEqual(wrong.invalid, [field], field);
  }
});

test("malformed or secret-shaped summaries are ignored rather than displayed", () => {
  const bad = summary("fast", "0.2.0", { apiToken: "not-a-real-token-but-secret-shaped-key" });
  const read = readModuleIntegration(statusReport("fast", { integration: { summary: bad } }));
  assert.equal(read.summary, null);
  assert.deepEqual(read.invalid, ["summary"]);

  const malformedTime = { ...summary("fast"), generatedAt: "2026-99-99T00:00:00Z" };
  const malformed = readModuleIntegration(statusReport("fast", { integration: { summary: malformedTime } }));
  assert.equal(malformed.summary, null);
  assert.deepEqual(malformed.invalid, ["summary"]);
});

test("capability rows use runtime discovery first, summary as fallback, and never invent availability", () => {
  const definition = moduleDef("fast");
  const discoveryOnly = readModuleIntegration(statusReport("fast", { integration: { capabilities: capabilities("fast") } }));
  const rows = capabilityRows(definition, discoveryOnly);
  assert.equal(rows.find((row) => row.id === "ai-sessions")?.runtime, "degraded");
  assert.equal(rows.find((row) => row.id === "ai-sessions")?.runtimeSource, "discovery");
  assert.equal(rows.find((row) => row.id === "workspace")?.runtime, null);

  const summaryOnly = readModuleIntegration(statusReport("fast", { integration: { summary: summary("fast") } }));
  const fallback = capabilityRows(definition, summaryOnly).find((row) => row.id === "home-summary");
  assert.equal(fallback?.runtime, "available");
  assert.equal(fallback?.runtimeSource, "summary");

  const empty = capabilityRows(definition, readModuleIntegration(statusReport("fast")));
  assert.ok(empty.length > 0);
  assert.ok(empty.every((row) => row.runtime === null));
});

test("endpoint issue groups merge identical acquisition failures once (#460)", () => {
  const unavailable = { state: "unavailable", auth: "none", errorCode: "connection_refused", retryable: true };
  const read = readModuleIntegration(statusReport("fast", {
    integration: {
      endpointStates: {
        health: unavailable,
        readiness: { ...unavailable, state: "error" },
        capabilities: unavailable,
        summary: unavailable
      }
    }
  }));
  const groups = integrationEndpointIssueGroups(read);
  assert.equal(groups.length, 1);
  assert.deepEqual(groups[0]?.endpoints, ["health", "readiness", "capabilities", "summary"]);
  assert.equal(groups[0]?.endpoint.errorCode, "connection_refused");

  const mixed = readModuleIntegration(statusReport("fast", {
    integration: {
      endpointStates: {
        health: { state: "available", auth: "none" },
        readiness: unavailable,
        capabilities: { state: "unauthorized", auth: "service-token", errorCode: "forbidden", status: 403 },
        summary: unavailable
      }
    }
  }));
  const mixedGroups = integrationEndpointIssueGroups(mixed);
  assert.equal(mixedGroups.length, 2);
  assert.deepEqual(mixedGroups.find((group) => group.endpoint.state === "unavailable")?.endpoints, ["readiness", "summary"]);
  assert.deepEqual(mixedGroups.find((group) => group.endpoint.state === "unauthorized")?.endpoints, ["capabilities"]);
});

test("capability list model separates runtime evidence from declarations (#460)", () => {
  const definition = moduleDef("fast");
  const missing = capabilityListModel(definition, readModuleIntegration(statusReport("fast")));
  assert.equal(missing.runtimeReported, false);
  assert.deepEqual(missing.runtimeRows, []);
  assert.deepEqual(missing.declaredRows.map((row) => row.id), ["workspace", "ai-sessions", "office"]);
  assert.equal(missing.declaredOnlyCount, 3);

  const discovery = capabilityListModel(definition, readModuleIntegration(statusReport("fast", { integration: { capabilities: capabilities("fast") } })));
  assert.equal(discovery.runtimeReported, true);
  assert.deepEqual(discovery.runtimeRows.map((row) => row.id), ["home-summary", "ai-sessions"]);
  assert.equal(discovery.declaredOnlyCount, 2);

  const fallback = capabilityListModel(definition, readModuleIntegration(statusReport("fast", { integration: { summary: summary("fast") } })));
  assert.equal(fallback.runtimeReported, true);
  assert.deepEqual(fallback.runtimeRows.map((row) => row.id), ["home-summary"]);
  assert.equal(fallback.declaredOnlyCount, 3);

  const emptyRuntime = capabilityListModel(definition, readModuleIntegration(statusReport("fast", { integration: { capabilities: { ...capabilities("fast"), capabilities: [] } } })));
  assert.equal(emptyRuntime.runtimeReported, true);
  assert.deepEqual(emptyRuntime.runtimeRows, []);
  assert.equal(emptyRuntime.declaredOnlyCount, 3);
});

test("dependency rows distinguish satisfied, stopped, incompatible and unreported targets", () => {
  const definitions = catalogModules;
  const fast = moduleDef("fast");
  const securityRunning = statusReport("security-agent", { version: "0.2.0", state: "running" });
  const baseRunning = statusReport("base", { version: "0.1.0", state: "running" });
  assert.equal(dependencyRows(fast, definitions, [securityRunning, baseRunning])[0]?.availability, "unknown");
  const required = fast.dependencies?.[0]?.capabilities ?? [];
  const withCapabilities = (status: "available" | "unavailable") => statusReport("security-agent", { integration: { capabilities: { ...capabilities("security-agent"), capabilities: required.map(id => ({ id, status })) } } });
  assert.equal(dependencyRows(fast, definitions, [withCapabilities("available"), baseRunning])[0]?.availability, "satisfied");
  assert.equal(dependencyRows(fast, definitions, [withCapabilities("unavailable"), baseRunning])[0]?.availability, "unavailable");
  assert.equal(dependencyRows(fast, definitions, [{ ...securityRunning, state: "stopped", reason: "connection-refused", openUrl: null }, baseRunning])[0]?.availability, "unavailable");
  assert.equal(dependencyRows(fast, definitions, [{ ...securityRunning, version: "0.1.0" }, baseRunning])[0]?.availability, "incompatible");
  assert.equal(dependencyRows(fast, definitions, [{ ...securityRunning, version: null }, baseRunning])[0]?.availability, "unknown");
  const missing = dependencyRows(fast, definitions, [baseRunning])[0];
  assert.equal(missing?.availability, "unknown");
  assert.equal(missing?.targetState, "unreported");
});

test("coverage uses active service reports as the denominator and excludes libraries", () => {
  const integrated = statusReport("fast", { integration: { health: health("fast") } });
  const office = statusReport("office", { state: "unavailable", reason: "no-runtime", version: "0.1.0" });
  const baseUnreported = statusReport("base");
  const coverage = integrationCoverage(catalogModules, [integrated, office, baseUnreported]);
  assert.equal(coverage.total, 2);
  assert.equal(coverage.reported, 1);
  assert.equal(coverage.unreported, 1);
  assert.equal(coverage.libraries, 1);
});

test("endpoint acquisition metadata distinguishes not-declared, auth failure and fetch failure safely", () => {
  const endpointStates = {
    health: { state: "available", auth: "none" },
    readiness: { state: "unavailable", auth: "none", errorCode: "connection_refused", retryable: true },
    capabilities: { state: "unauthorized", auth: "service-token", errorCode: "forbidden", status: 403 },
    summary: { state: "not_declared", auth: null, errorCode: "<script>", status: 99999 }
  };
  const read = readModuleIntegration(statusReport("base", { integration: { endpointStates } }));
  assert.equal(read.endpointStates?.summary.state, "not_declared");
  assert.equal(read.endpointStates?.summary.errorCode, null);
  assert.equal(read.endpointStates?.summary.status, null);
  assert.equal(read.endpointStates?.capabilities.status, 403);
  assert.equal(read.endpointStates?.capabilities.errorCode, "forbidden");
  assert.equal(read.endpointStates?.readiness.errorCode, "connection_refused");
});

test("library load and consumer verification never claim use without runtime evidence", () => {
  const office = moduleDef("office");
  const report = statusReport("office", { state: "unavailable", reason: "no-runtime", version: "0.1.0" });
  assert.equal(libraryLoadState(report), "loaded");
  assert.equal(libraryConsumerVerification(office, catalogModules, [report]), "unverified");
  const sameNamedProductCapability = statusReport("fast", { integration: { capabilities: { ...capabilities("fast"), capabilities: [{ id: "office", status: "available" }] } } });
  assert.equal(libraryConsumerVerification(office, catalogModules, [report, sameNamedProductCapability]), "unverified");
});

test("FAST operations read real reported values and leave absent values unknown", () => {
  const fastSummary = summary("fast", "0.2.0", {
    aiSessions: {
      total: 4,
      active: 2,
      byBackend: { opencode: { state: "online", available: true, total: 3, active: 2 } },
      items: [{ id: "s1", title: "  session\none  ", backend: "opencode", active: true, updatedAt: 1764542400000 }],
      control: { queued: 1, needsReview: 2 }
    },
    agentRuns: { total: 5, active: 1, waitingForApproval: 2 },
    projects: { total: 3, items: [{ id: "p1", name: "project", addedAt: now }] }
  });
  const parsed = fastOperations(fastSummary);
  assert.equal(parsed?.sessionsTotal, 4);
  assert.equal(parsed?.sessionsActive, 2);
  assert.equal(parsed?.controlQueued, 1);
  assert.equal(parsed?.controlNeedsReview, 2);
  assert.equal(parsed?.runsWaitingForApproval, 2);
  assert.equal(parsed?.projectsTotal, 3);
  assert.equal(parsed?.recentSessions[0]?.title, "session one");
  assert.equal(parsed?.recentSessions[0]?.updatedAt, new Date(1764542400000).toISOString());

  const absent = fastOperations(summary("fast"));
  assert.equal(absent, null);
  const invalidNumbers = fastOperations(summary("fast", "0.2.0", { aiSessions: { total: -1, active: Number.NaN } }));
  assert.equal(invalidNumbers, null);
});

test("DevAgent, Wrapper and Security parsers expose only reported operational facts", () => {
  const agent = devAgentTaskState(summary("devagent", "0.1.0", {
    runs: { active: 2, waitingForApproval: 1 },
    engine: { kind: "hermes", reachable: true },
    security: { configured: true, available: false }
  }));
  assert.deepEqual(agent, { active: 2, waitingForApproval: 1, runsReported: true, engineKind: "hermes", engineReachable: true, securityConfigured: true, securityAvailable: false });
  assert.equal(devAgentTaskState(summary("agent", "0.1.0", { runs: { active: 9 } })), null, "legacy agent id is not reclassified as canonical devagent");
  const engineOnly = devAgentTaskState(summary("devagent", "0.1.0", { engine: { kind: "hermes", reachable: true } }));
  assert.equal(engineOnly?.runsReported, false, "engine facts do not count as task-count reporting");
  const zeroRuns = devAgentTaskState(summary("devagent", "0.1.0", { runs: { active: 0, waitingForApproval: 0 } }));
  assert.equal(zeroRuns?.runsReported, true, "zero is a valid reported count");

  const wrapper = wrapperAppsState(summary("wrapper", "0.1.0", {
    details: { applications: 2, running: 1, awaitingApproval: 1, failedBuilds: 0, sandbox: "available" },
    applications: { readable: true, count: 2, states: [
      { id: "a1", name: "App one", status: "running", approval: { state: "approved-current" }, runtime: { running: true }, updatedAt: now },
      { id: "a2", status: "awaiting-approval", runtime: { running: false } }
    ] }
  }));
  assert.equal(wrapper?.total, 2);
  assert.equal(wrapper?.running, 1);
  assert.equal(wrapper?.apps.length, 2);
  assert.equal(wrapper?.apps[0]?.approvalState, "approved-current");

  const security = securityOperations(summary("security-agent", "0.2.0", {
    details: { auditEvents: 12, activeCountermeasures: 1, activeRecoveryMethods: 2, unresolvedIncidents: 3, sandboxVerification: "verified" }
  }));
  assert.deepEqual(security, { auditEvents: 12, activeCountermeasures: 1, activeRecoveryMethods: 2, unresolvedIncidents: 3, sandboxVerification: "verified" });
  assert.equal(securityOperations(summary("security-agent")), null);
});

test("HOME overview validation remains forward-compatible with additive integration reports", () => {
  const overview = {
    home: { version: "0.1.0", startedAt: now, bind: { host: "127.0.0.1", port: 8788, loopbackOnly: true }, telemetry: "disabled" },
    system: {
      cpu: { state: "ok", percent: 1 },
      memory: { state: "ok", percent: 2 },
      storage: { state: "ok", percent: 3 }
    },
    modules: [statusReport("fast", { integration: { health: health("fast") } })],
    security: { selfChecks: [], agent: "not-connected", assessment: "unknown" },
    events: []
  };
  assert.equal(isHomeOverview(overview), true);
});

test("HOME UI can activate the catalog Wrapper route without registry collision", () => {
  const registry = createModuleRegistry(catalogModules);
  assert.equal(registry.byNav("projects")?.id, "wrapper");
  assert.deepEqual(registry.list().map((module) => module.id), ["fast", "devagent", "base", "office", "math-engine", "security-agent", "wrapper"]);
});

test("loading and disconnected module states remain visually distinct", () => {
  assert.equal(stateLabelKey(undefined, "connecting"), "state.checking");
  assert.equal(reasonKey(undefined, "connecting"), "reason.checking");
  assert.equal(stateLabelKey(undefined, "disconnected"), "state.unknown");
  assert.equal(reasonKey(undefined, "disconnected"), "reason.unknown");
});

 test("activity reportedness and invalid date handling", () => {
  const partial = fastOperations(summary("fast", "0.2.0", { aiSessions: { total: 4 } }));
  assert.equal(partial?.sessionsReported, false);
  assert.equal(partial?.projectsReported, false);
  const empty = fastOperations(summary("fast", "0.2.0", { projects: { items: [] } }));
  assert.equal(empty?.projectsReported, true);
  const invalid = fastOperations(summary("fast", "0.2.0", { aiSessions: { items: [{ id: "s1", updatedAt: 1e20 }] } }));
  assert.equal(invalid?.recentSessions[0]?.updatedAt, null);
});

test("activity feed state keeps loading, offline, unreported, invalid, empty and reported distinct", () => {
  const valid = statusReport("fast", { integration: { summary: summary("fast") } });
  const withoutIntegration = statusReport("fast");
  const invalid = statusReport("fast", { integration: { summary: summary("fast", "0.2.0", { apiToken: "secret-shaped-key" }) } });
  const input = { connection: "connected" as const, hasOverview: true, fieldReported: true, empty: false };

  assert.equal(activityFeedState({ ...input, connection: "connecting", hasOverview: false, report: undefined }), "loading");
  assert.equal(activityFeedState({ ...input, connection: "disconnected", hasOverview: false, report: undefined }), "offline");
  assert.equal(activityFeedState({ ...input, report: undefined }), "module-unreported");
  assert.equal(activityFeedState({ ...input, report: withoutIntegration }), "summary-unreported");
  assert.equal(activityFeedState({ ...input, report: invalid }), "invalid-summary");
  assert.equal(activityFeedState({ ...input, report: valid, fieldReported: false }), "field-unreported");
  assert.equal(activityFeedState({ ...input, report: valid, empty: true }), "empty");
  assert.equal(activityFeedState({ ...input, report: valid }), "reported");
});

test("activity reason text substitutes the module env var instead of leaking {env}", () => {
  const unconfigured = statusReport("fast", { state: "unavailable", reason: "endpoint-not-configured" });
  const env = moduleReasonEnv(unconfigured, catalogModules);
  assert.equal(env, "DEVMOTER_HOME_FAST_URL");
  for (const locale of ["ja", "en"] as const) {
    const text = translate(locale, "reason.endpoint-not-configured", { env });
    if (locale === "ja") {
      assert.ok(!text.includes("DEVMOTER_HOME_FAST_URL"), `${locale}: ${text}`);
    } else {
      assert.ok(text.includes("DEVMOTER_HOME_FAST_URL"), `${locale}: ${text}`);
    }
    assert.ok(!text.includes("{env}"), `${locale}: ${text}`);
  }
  // Unknown modules fall back to an empty substitution, never the placeholder.
  assert.equal(moduleReasonEnv(statusReport("nope"), catalogModules), "");
});

test("Wrapper not-configured/offline/online states are distinct and Office/Math Engine are excluded from service denominator", () => {
  const serviceModules = catalogModules.filter((module) => module.kind === "service");
  assert.equal(serviceModules.some((module) => module.id === "office" || module.id === "math-engine"), false);
  assert.equal(serviceModules.length, 5);

  const coverage = integrationCoverage(catalogModules, [
    statusReport("fast", { state: "online", integration: { health: health("fast") } }),
    statusReport("devagent", { state: "online", integration: { health: health("devagent") } }),
    statusReport("base", { state: "online", integration: { health: health("base") } }),
    statusReport("security-agent", { state: "online", integration: { health: health("security-agent") } }),
    statusReport("wrapper", { state: "not_configured", reason: "not_configured" }),
    statusReport("office", { state: "online" }),
    statusReport("math-engine", { state: "online" })
  ]);
  assert.equal(coverage.total, 5);
  assert.equal(coverage.reported, 4);
  assert.equal(coverage.unreported, 1);
  assert.equal(coverage.libraries, 2);
});
