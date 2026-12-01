// Canonical DevMoter module-integration v1 projection for FAST.
//
// The rich FAST aggregate remains module-owned and provisional. This file only
// projects already sanitized operational state into the shared health,
// readiness, capability-discovery and operational-summary envelopes. It does
// not create control authority and does not invent the deliberately deferred
// project/session-reference or task-handoff contracts.

const SCHEMA_VERSION = 1;
const MODULE_ID = "fast";
const FALLBACK_VERSION = "0.2.0";
const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const OPERATIONAL_STATES = new Set(["online", "degraded", "offline", "unavailable", "not-integrated"]);

export const INTEGRATION_PATHS = Object.freeze({
  health: "/v1/integration/health",
  readiness: "/v1/integration/readiness",
  capabilities: "/v1/integration/capabilities",
  summary: "/v1/integration/summary"
});

export const INTEGRATION_PUBLIC_PATHS = Object.freeze(new Set([
  INTEGRATION_PATHS.health,
  INTEGRATION_PATHS.readiness
]));

export const INTEGRATION_SERVICE_PATHS = Object.freeze(new Set([
  INTEGRATION_PATHS.capabilities,
  INTEGRATION_PATHS.summary,
  "/api/home/summary"
]));

export function isIntegrationPath(pathname) {
  return pathname === "/api/home/summary" || pathname.startsWith("/v1/integration/");
}

export function isKnownIntegrationPath(pathname) {
  return INTEGRATION_PUBLIC_PATHS.has(pathname) || INTEGRATION_SERVICE_PATHS.has(pathname);
}

function moduleVersion(version) {
  return SEMVER.test(String(version || "")) ? String(version) : FALLBACK_VERSION;
}

function isoTime(value) {
  const ms = Number(value);
  return new Date(Number.isFinite(ms) ? ms : Date.now()).toISOString();
}

function detail(value, fallback) {
  const cleaned = String(value || fallback || "")
    .replace(/[\0-\x1f\x7f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);
  return cleaned || fallback;
}

function snakeCode(value) {
  const code = String(value || "")
    .replace(/-/g, "_")
    .replace(/[^a-z0-9_]/g, "")
    .slice(0, 80);
  return /^[a-z][a-z0-9]*(?:_[a-z0-9]+){0,5}$/.test(code) ? code : "subsystem_unavailable";
}

function machineAuth() {
  return {
    scheme: "service-token",
    authorization: {
      principal: { kind: "service", id: "home" },
      action: "read",
      resource: { kind: "module", id: MODULE_ID, module: MODULE_ID }
    }
  };
}

function integrationEndpoint(path) {
  return {
    path,
    methods: ["GET", "HEAD"],
    apiVersion: 1,
    auth: machineAuth()
  };
}

function capability(id, status, options = {}) {
  const out = { id, status };
  if (options.detail && status !== "available") out.detail = detail(options.detail, "Capability is not currently available");
  if (options.requiresModules) out.requiresModules = options.requiresModules;
  if (options.endpoint && (status === "available" || status === "degraded")) out.endpoints = [integrationEndpoint(options.endpoint)];
  return out;
}

function runtimeCapabilities(summary) {
  const backends = summary?.backends && typeof summary.backends === "object" ? summary.backends : {};
  const anyBackend = Object.values(backends).some(backend => backend?.online === true);
  const codexOnline = backends.codex?.online === true;
  const base = summary?.base && typeof summary.base === "object" ? summary.base : {};
  const security = summary?.auth?.securityAgent && typeof summary.auth.securityAgent === "object" ? summary.auth.securityAgent : {};
  const knowledge = summary?.memory?.knowledge && typeof summary.memory.knowledge === "object" ? summary.memory.knowledge : {};
  const unavailable = new Set((Array.isArray(summary?.notices) ? summary.notices : [])
    .filter(notice => notice?.code === "subsystem-unavailable")
    .map(notice => notice.subsystem));
  const sessionSourceFailures = ["opencode-sessions", "codex-sessions", "devin-sessions"].filter(item => unavailable.has(item)).length;

  return [
    capability("workspace", "available"),
    capability("ai-sessions", anyBackend ? (sessionSourceFailures ? "degraded" : "available") : "unavailable", {
      detail: anyBackend ? "At least one AI session metadata source is unavailable" : "No AI backend is currently reachable"
    }),
    capability("projects", unavailable.has("projects") ? "unavailable" : "available", {
      detail: "The FAST project registry is not currently readable"
    }),
    capability("provider-status", unavailable.has("providers") ? "unavailable" : "available", {
      detail: "The FAST provider registry is not currently readable"
    }),
    capability("agent-runs", unavailable.has("agent-runs") ? "unavailable" : (codexOnline ? "available" : "degraded"), {
      detail: unavailable.has("agent-runs") ? "The FAST agent-run registry is not currently readable" : "Codex-backed execution is offline; existing run metadata remains readable"
    }),
    capability("base-history", base.configured && base.available ? "available" : "unavailable", {
      requiresModules: ["base"],
      detail: base.configured ? "The optional BASE history dependency is unreachable" : "The optional BASE history dependency is not configured"
    }),
    capability("security-agent-authz", security.configured && security.available !== false ? "available" : "unavailable", {
      requiresModules: ["security-agent"],
      detail: security.configured ? "The Security Agent dependency is unreachable" : "The optional Security Agent integration is not configured"
    }),
    capability("knowledge-memory", knowledge.available === false ? "unavailable" : "available", {
      detail: "The FAST knowledge store is not currently readable"
    }),
    capability("home-summary", "available", { endpoint: INTEGRATION_PATHS.summary }),
    capability("office", "not-integrated", {
      detail: "Office invocation from HOME is a deferred cross-product contract"
    }),
    capability("devagent-task-handoff", "not-integrated", {
      detail: "FAST-DevAgent task handoff is a deferred shared contract"
    }),
    capability("home-control", "not-integrated", {
      detail: "FAST exposes read-only state to HOME; control remains inside FAST"
    }),
    capability("cross-module-project-refs", "not-integrated", {
      detail: "Stable cross-module project references are a deferred shared contract"
    }),
    capability("cross-module-session-refs", "not-integrated", {
      detail: "Stable cross-module AI-session references are a deferred shared contract"
    }),
    capability("base-memory-content", "not-integrated", {
      detail: "BASE memory content exchange is a deferred shared contract"
    })
  ];
}

function canonicalNotice(raw, at) {
  const code = snakeCode(raw?.code);
  const subject = detail(raw?.subsystem || raw?.backend || "", "");
  const messages = {
    subsystem_unavailable: subject ? `FAST subsystem ${subject} is unavailable` : "A FAST subsystem is unavailable",
    security_agent_not_configured: "Security Agent integration is not configured",
    base_unavailable: "BASE history is unavailable",
    security_agent_unavailable: "Security Agent is unavailable",
    backend_offline: subject ? `AI backend ${subject} is offline` : "An AI backend is offline"
  };
  return {
    severity: "warning",
    code,
    message: detail(messages[code], "FAST integration is degraded").slice(0, 300),
    at
  };
}

export function moduleErrorBody(code, message, { retryable, details } = {}) {
  const error = { code, message };
  if (typeof retryable === "boolean") error.retryable = retryable;
  if (details && typeof details === "object" && !Array.isArray(details)) error.details = details;
  return { error };
}

export function createHomeIntegrationContract({
  version = FALLBACK_VERSION,
  now = Date.now,
  summaryService
} = {}) {
  if (!summaryService || typeof summaryService.summary !== "function") {
    throw new Error("Home integration contract requires the FAST summary service");
  }
  const identity = () => ({ id: MODULE_ID, version: moduleVersion(version) });

  async function aggregate() {
    return summaryService.summary();
  }

  function health() {
    return {
      schemaVersion: SCHEMA_VERSION,
      module: identity(),
      status: "pass",
      checkedAt: new Date(now()).toISOString()
    };
  }

  async function readiness() {
    const summary = await aggregate();
    const checkedAt = new Date(now()).toISOString();
    const backendCheck = id => ({
      id: `${id}-backend`,
      status: summary?.backends?.[id]?.online === true ? "pass" : "fail",
      required: false,
      detail: "optional AI backend"
    });
    const base = summary?.base && typeof summary.base === "object" ? summary.base : {};
    const security = summary?.auth?.securityAgent && typeof summary.auth.securityAgent === "object" ? summary.auth.securityAgent : {};
    const securityConfigured = security.configured === true;
    const securityAvailable = securityConfigured && security.available !== false;
    const knowledgeAvailable = summary?.memory?.knowledge?.available !== false;
    return {
      schemaVersion: SCHEMA_VERSION,
      module: identity(),
      status: "ready",
      checkedAt,
      checks: [
        { id: "configuration", status: "pass", required: true, detail: "server configuration loaded" },
        backendCheck("opencode"),
        backendCheck("codex"),
        backendCheck("devin"),
        {
          id: "security-agent",
          status: securityConfigured ? (securityAvailable ? "pass" : "fail") : "skipped",
          required: false,
          dependency: "security-agent",
          detail: "optional authentication and countermeasure dependency"
        },
        {
          id: "base-history",
          status: base.configured ? (base.available ? "pass" : "fail") : "skipped",
          required: false,
          dependency: "base",
          detail: "optional sign-in history dependency"
        },
        {
          id: "knowledge-store",
          status: knowledgeAvailable ? "pass" : "fail",
          required: false,
          detail: "FAST-owned memory index"
        }
      ]
    };
  }

  async function capabilities() {
    const summary = await aggregate();
    return {
      schemaVersion: SCHEMA_VERSION,
      module: identity(),
      generatedAt: new Date(now()).toISOString(),
      capabilities: runtimeCapabilities(summary)
    };
  }

  async function operationalSummary() {
    const legacy = await aggregate();
    const generatedAt = isoTime(legacy?.generatedAt);
    const {
      module: _module,
      version: _version,
      state: _state,
      generatedAt: _generatedAt,
      capabilities: _capabilities,
      notices: legacyNotices,
      ...extensions
    } = legacy && typeof legacy === "object" ? legacy : {};
    const capabilitiesList = runtimeCapabilities(legacy).map(item => {
      const out = { id: item.id, status: item.status };
      if (item.detail) out.detail = item.detail;
      return out;
    });
    return {
      schemaVersion: SCHEMA_VERSION,
      module: MODULE_ID,
      version: moduleVersion(version),
      state: OPERATIONAL_STATES.has(legacy?.state) ? legacy.state : "unavailable",
      generatedAt,
      capabilities: capabilitiesList,
      notices: (Array.isArray(legacyNotices) ? legacyNotices : []).slice(0, 40).map(item => canonicalNotice(item, generatedAt)),
      ...extensions
    };
  }

  return { health, readiness, capabilities, summary: operationalSummary };
}
