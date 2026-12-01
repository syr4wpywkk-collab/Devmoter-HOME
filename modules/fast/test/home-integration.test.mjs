import assert from "node:assert/strict";
import test from "node:test";
import {
  createHomeIntegrationAuth,
  createHomeSummaryService,
  HOME_SERVICE_PRINCIPAL
} from "../server/home-integration.mjs";
import { createDefenseGate } from "../server/security-agent-gate.mjs";
import { createHomeIntegrationContract, moduleErrorBody } from "../server/home-integration-contract.mjs";

function summaryDeps(overrides = {}) {
  return {
    version: "9.9.9-test",
    now: () => 1234567890,
    health: async () => ({
      opencode: { online: true, version: "1.0", cwd: "/private/cwd", error: "/private/cwd broke" },
      codex: { online: false, ready: false, code: "not_installed", bin: "/secret/bin", cwd: "/private/cwd", error: "token sk-secret" },
      devin: { online: false, ready: false, code: "not_logged_in", error: "user@example.com" }
    }),
    listProjects: async () => [
      { id: "p1", name: "One", path: "/home/me/one", addedAt: 1, secret: "sk-secret" },
      { id: "p2", name: "Two", path: "/home/me/two", addedAt: 2 }
    ],
    listProviders: async () => [{
      id: "prov", name: "Provider", presetId: "openai", protocol: "openai-compatible", baseUrl: "https://api.example/v1",
      ready: true, credentialSource: "broker", brokerLeaseId: "lease_secretlease", models: ["m1", "m2"], reasoningModes: ["auto"],
      source: "file", editable: true, apiKey: "sk-secret"
    }],
    listAgentRuns: async () => ({
      runs: [
        { id: "run1", state: "running", backend: "codex", model: "m1", createdAt: 10, updatedAt: 20, context: { projectId: "p1" }, task: "secret task", outputDelta: "secret output", capabilityPolicy: { allow: ["commands"] } },
        { id: "run2", state: "waiting_for_approval", backend: "codex", createdAt: 11, updatedAt: 21, pendingApproval: { params: { command: "cat secret" } } }
      ],
      fleets: [{ id: "fleet1", state: "running", queued: 2, runIds: ["run1"], createdAt: 10, updatedAt: 22 }]
    }),
    sessionControlState: async () => ({
      queue: [
        { id: "q1", backend: "codex", sessionId: "s1", sessionKey: "codex:s1", status: "pending", text: "secret queued text" },
        { id: "q2", backend: "opencode", sessionId: "s2", sessionKey: "opencode:s2", status: "needs-review", text: "secret queued text" }
      ],
      budgets: { "codex:s1": { maxTurns: 3 } },
      ownership: { "codex:s1": { owner: "codex" } },
      checkpoints: [{ id: "c1", sessionKey: "codex:s1", messages: [{ text: "secret checkpoint" }] }],
      events: [
        { id: "e1", sessionKey: "codex:s1", type: "handoff", detail: "secret detail", createdAt: 30 },
        { id: "e2", sessionKey: "bad", type: "queue", detail: "secret detail", createdAt: 29 }
      ]
    }),
    listOpenCodeSessions: async () => [
      { id: "oc1", title: "Open", time: { updated: 1730000000100 }, active: true, projectId: "p1", messages: ["secret"], cwd: "/private/cwd" }
    ],
    listCodexThreads: async () => ({ data: [
      { id: "cx1", title: "Codex", updatedAt: 1730000001, active: false, projectId: "p2", turns: [{ text: "secret" }], cwd: "/private/cwd" }
    ] }),
    listDevinSessions: async () => ({ sessions: [
      { sessionId: "dv1", title: "Devin", updatedAt: 1730000002000, status: "running", cwd: "/private/cwd" }
    ] }),
    authHistory: async () => ({ enabled: true, available: true, events: [{ at: 1, method: "local", outcome: "success", source: "local" }], last24h: { failures: 0, locks: 0 } }),
    knowledgeStats: async () => ({ available: true, total: 2, pinned: 1, projectIds: ["p1"], truncated: false }),
    securityAgent: { configured: true, signInEnabled: true },
    ...overrides
  };
}

test("HOME summary is aggregated, bounded and free of prompts, outputs, credentials and backend internals", async () => {
  const service = createHomeSummaryService(summaryDeps());
  const summary = await service.summary();

  assert.equal(summary.module, "fast");
  assert.equal(summary.version, "9.9.9-test");
  assert.equal(summary.generatedAt, 1234567890);
  assert.equal(summary.state, "online", "one reachable AI backend is enough for FAST to remain online");
  assert.equal(summary.backends.opencode.state, "online");
  assert.deepEqual(Object.keys(summary.backends.codex).sort(), ["code", "online", "ready", "state"]);
  assert.equal(summary.projects.total, 2);
  assert.deepEqual(summary.projects.items[0], { id: "p1", name: "One", path: "/home/me/one", addedAt: 1 });
  assert.equal(summary.aiSessions.total, 3);
  assert.equal(summary.aiSessions.active, 2);
  assert.equal(summary.aiSessions.byBackend.opencode.total, 1);
  assert.equal(summary.aiSessions.byBackend.codex.total, 1);
  assert.equal(summary.aiSessions.byBackend.devin.total, 1);
  assert.deepEqual(summary.aiSessions.items.map(item => item.id), ["dv1", "cx1", "oc1"]);
  assert.equal(summary.aiSessions.control.queued, 1);
  assert.equal(summary.aiSessions.control.needsReview, 1);
  assert.equal(summary.aiSessions.control.budgets, 1);
  assert.equal(summary.aiSessions.control.checkpoints, 1);
  assert.equal(summary.agentRuns.total, 2);
  assert.equal(summary.agentRuns.active, 2);
  assert.equal(summary.agentRuns.waitingForApproval, 1);
  assert.equal(summary.agentRuns.fleets.active, 1);
  assert.equal(summary.providers.apiChat.total, 1);
  assert.equal(summary.providers.apiChat.ready, 1);
  assert.equal(summary.base.available, true);
  assert.equal(summary.memory.knowledge.total, 2);
  assert.equal(summary.memory.knowledge.pinned, 1);

  const serialized = JSON.stringify(summary);
  for (const forbidden of ["sk-secret", "secret task", "secret output", "secret queued", "secret checkpoint", "secret detail", "secret title", "lease_secretlease", "/private/cwd", "/secret/bin", "user@example.com"]) {
    assert.equal(serialized.includes(forbidden), false, `leaked ${forbidden}`);
  }
});

test("HOME summary stays available and reports unavailable subsystems instead of throwing", async () => {
  const service = createHomeSummaryService(summaryDeps({
    health: async () => { throw new Error("health exploded"); },
    listProjects: async () => { throw new Error("projects exploded"); },
    listProviders: async () => { throw new Error("providers exploded"); },
    listAgentRuns: async () => { throw new Error("runs exploded"); },
    sessionControlState: async () => { throw new Error("control exploded"); },
    listOpenCodeSessions: async () => { throw new Error("opencode exploded"); },
    listCodexThreads: async () => { throw new Error("codex exploded"); },
    listDevinSessions: async () => { throw new Error("devin exploded"); },
    authHistory: async () => { throw new Error("base exploded"); },
    knowledgeStats: async () => { throw new Error("knowledge exploded"); },
    securityAgent: { configured: false, signInEnabled: false }
  }));
  const summary = await service.summary();
  assert.equal(summary.state, "degraded");
  assert.equal(summary.projects.total, 0);
  assert.equal(summary.aiSessions.total, 0);
  assert.equal(summary.agentRuns.total, 0);
  assert.equal(summary.base.available, false);
  assert(summary.notices.some(item => item.code === "security-agent-not-configured"));
  assert(summary.notices.some(item => item.code === "subsystem-unavailable" && item.subsystem === "projects"));
});

function serviceAuthFetch(status, body, seen = {}) {
  return async (url, init) => {
    seen.url = String(url);
    seen.authorization = init.headers.authorization;
    return {
      status,
      async text() { return JSON.stringify(body); }
    };
  };
}

test("HOME service bearer tokens are validated for service:home through the Security Agent", async () => {
  const seen = {};
  const gate = createDefenseGate({
    url: "http://127.0.0.1:8795",
    token: "fast-token",
    fetchImpl: serviceAuthFetch(200, { allowed: true }, seen)
  });
  const auth = createHomeIntegrationAuth({ securityAgentGate: gate });
  const decision = await auth.authenticate({ headers: { authorization: "Bearer home-service-token" }, socket: { remoteAddress: "127.0.0.1" } });
  assert.deepEqual(decision, { ok: true, principal: HOME_SERVICE_PRINCIPAL });
  assert.equal(seen.authorization, "Bearer home-service-token");
  const query = new URL(seen.url).searchParams;
  assert.equal(query.get("principal"), HOME_SERVICE_PRINCIPAL);
  assert.equal(query.get("op"), "read");
});

test("HOME service token validation fails closed for denial, wrong shape, unavailable agent and missing configuration", async () => {
  const deniedGate = createDefenseGate({
    url: "http://127.0.0.1:8795",
    token: "fast-token",
    fetchImpl: serviceAuthFetch(403, { allowed: false, reason: "stop" })
  });
  const denied = createHomeIntegrationAuth({ securityAgentGate: deniedGate });
  assert.equal((await denied.authenticate({ headers: { authorization: "Bearer xxxxxxxxxxxxxxxx" }, socket: { remoteAddress: "127.0.0.1" } })).ok, false);

  const otherPrincipal = createDefenseGate({
    url: "http://127.0.0.1:8795",
    token: "fast-token",
    fetchImpl: serviceAuthFetch(403, { error: "other-principal" })
  });
  assert.equal((await createHomeIntegrationAuth({ securityAgentGate: otherPrincipal }).authenticate({ headers: { authorization: "Bearer xxxxxxxxxxxxxxxx" }, socket: { remoteAddress: "127.0.0.1" } })).ok, false);

  const unavailable = createDefenseGate({
    url: "http://127.0.0.1:1",
    token: "fast-token",
    timeoutMs: 20,
    fetchImpl: async () => { throw new Error("down"); }
  });
  const unavailableDecision = await createHomeIntegrationAuth({ securityAgentGate: unavailable }).authenticate({ headers: { authorization: "Bearer xxxxxxxxxxxxxxxx" }, socket: { remoteAddress: "127.0.0.1" } });
  assert.equal(unavailableDecision.ok, false);
  assert.equal(unavailableDecision.status, 503);

  assert.equal((await createHomeIntegrationAuth({ securityAgentGate: null }).authenticate({ headers: { authorization: "Bearer xxxxxxxxxxxxxxxx" }, socket: { remoteAddress: "127.0.0.1" } })).status, 503);
  assert.equal((await createHomeIntegrationAuth({ securityAgentGate: unavailable }).authenticate({ headers: {}, socket: { remoteAddress: "127.0.0.1" } })).ok, false);
});

test("HOME service authentication is limited to loopback callers", async () => {
  let called = 0;
  const gate = createDefenseGate({
    url: "http://127.0.0.1:8795",
    token: "fast-token",
    fetchImpl: async (...args) => { called += 1; return serviceAuthFetch(200, { allowed: true })(...args); }
  });
  const decision = await createHomeIntegrationAuth({ securityAgentGate: gate }).authenticate({
    headers: { authorization: "Bearer home-service-token" },
    socket: { remoteAddress: "192.0.2.10" }
  });
  assert.equal(decision.ok, false);
  assert.equal(decision.status, 403);
  assert.equal(called, 0, "remote bearer tokens are rejected before reaching the Security Agent");
});



test("canonical integration health, readiness, capability and summary envelopes satisfy contract v1 invariants", async () => {
  const now = () => 1730000000000;
  const summaryService = createHomeSummaryService(summaryDeps({ now }));
  const contract = createHomeIntegrationContract({ version: "0.2.0", now, summaryService });

  const health = contract.health();
  assert.equal(health.schemaVersion, 1);
  assert.deepEqual(health.module, { id: "fast", version: "0.2.0" });
  assert.equal(health.status, "pass");
  assert.match(health.checkedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);

  const readiness = await contract.readiness();
  assert.equal(readiness.schemaVersion, 1);
  assert.equal(readiness.status, "ready");
  assert(readiness.checks.length >= 3);
  assert(readiness.checks.some(check => check.id === "configuration" && check.required === true && check.status === "pass"));
  assert(readiness.checks.every(check => ["pass", "fail", "skipped"].includes(check.status)));
  assert.equal(new Set(readiness.checks.map(check => check.id)).size, readiness.checks.length);

  const report = await contract.capabilities();
  assert.equal(report.schemaVersion, 1);
  assert(report.capabilities.some(item => item.id === "home-summary" && item.status === "available" && item.endpoints?.[0]?.path === "/v1/integration/summary"));
  for (const item of report.capabilities) {
    assert.match(item.id, /^[a-z][a-z0-9-]{0,63}$/);
    assert(["available", "degraded", "unavailable", "not-integrated"].includes(item.status));
    if (!["available", "degraded"].includes(item.status)) assert.equal(item.endpoints, undefined, "unavailable capabilities must not advertise callable endpoints");
  }
  for (const id of ["devagent-task-handoff", "home-control", "cross-module-project-refs", "cross-module-session-refs", "base-memory-content"]) {
    assert.equal(report.capabilities.find(item => item.id === id)?.status, "not-integrated", `${id} must not be misrepresented as implemented`);
  }

  const summary = await contract.summary();
  assert.equal(summary.schemaVersion, 1);
  assert.equal(summary.module, "fast");
  assert.equal(summary.version, "0.2.0");
  assert.equal(summary.state, "online");
  assert.equal(summary.generatedAt, new Date(1730000000000).toISOString());
  assert.equal(typeof summary.generatedAt, "string", "canonical summaries must not use the provisional epoch-millisecond shape");
  assert(summary.capabilities.some(item => item.id === "home-summary" && item.status === "available"));
  assert(summary.notices.every(item => /^[a-z][a-z0-9]*(?:_[a-z0-9]+){0,5}$/.test(item.code)));
  assert(summary.notices.every(item => !item.subsystem && !item.backend), "canonical notices carry bounded machine codes/messages, not ad hoc extension fields");

  const serialized = JSON.stringify(summary);
  for (const forbidden of ["sk-secret", "secret task", "secret output", "secret queued", "secret checkpoint", "secret detail", "secret title", "lease_secretlease", "/private/cwd", "/secret/bin", "user@example.com"]) {
    assert.equal(serialized.includes(forbidden), false, `canonical summary leaked ${forbidden}`);
  }

  const secretField = /pass(word)?|secret|token|api[_-]?key|authorization|cookie|private[_-]?key|recovery[_-]?key/i;
  const assertSafeJson = (value, path = "summary", depth = 0) => {
    assert(depth <= 12, `${path} exceeds the contract JSON depth bound`);
    assert.notEqual(value, undefined, `${path} is undefined and therefore not JSON`);
    if (value === null || typeof value === "string" || typeof value === "boolean") return;
    if (typeof value === "number") {
      assert(Number.isFinite(value), `${path} is not finite`);
      return;
    }
    if (Array.isArray(value)) {
      value.forEach((item, index) => assertSafeJson(item, `${path}[${index}]`, depth + 1));
      return;
    }
    assert.equal(typeof value, "object", `${path} is not JSON data`);
    for (const [key, child] of Object.entries(value)) {
      assert.equal(secretField.test(key), false, `${path}.${key} looks secret-bearing`);
      assertSafeJson(child, `${path}.${key}`, depth + 1);
    }
  };
  assertSafeJson(summary);
});

test("canonical runtime capability states degrade truthfully and module errors use the shared envelope", async () => {
  const summaryService = createHomeSummaryService(summaryDeps({
    health: async () => ({
      opencode: { online: false, ready: false },
      codex: { online: false, ready: false },
      devin: { online: false, ready: false }
    }),
    authHistory: async () => ({ enabled: true, available: false }),
    securityAgentStatus: async () => ({ configured: true, available: false, signInEnabled: true }),
    knowledgeStats: async () => ({ available: false, total: 0, pinned: 0, projectIds: [] })
  }));
  const contract = createHomeIntegrationContract({ version: "not-a-semver", summaryService });
  const report = await contract.capabilities();
  assert.equal(report.module.version, "0.2.0", "non-semver build metadata falls back to the module release version");
  assert.equal(report.capabilities.find(item => item.id === "ai-sessions")?.status, "unavailable");
  assert.equal(report.capabilities.find(item => item.id === "agent-runs")?.status, "degraded");
  assert.equal(report.capabilities.find(item => item.id === "base-history")?.status, "unavailable");
  assert.equal(report.capabilities.find(item => item.id === "security-agent-authz")?.status, "unavailable");
  assert.equal(report.capabilities.find(item => item.id === "knowledge-memory")?.status, "unavailable");

  const readiness = await contract.readiness();
  assert.equal(readiness.checks.find(check => check.id === "security-agent")?.status, "fail");
  assert.equal(readiness.checks.find(check => check.id === "base-history")?.status, "fail");
  assert.equal(readiness.checks.find(check => check.id === "knowledge-store")?.status, "fail");
  assert.equal(readiness.status, "ready", "optional dependency failure degrades capabilities without making the FAST process itself unready");

  assert.deepEqual(moduleErrorBody("dependency_unavailable", "Security Agent is unavailable", { retryable: true }), {
    error: { code: "dependency_unavailable", message: "Security Agent is unavailable", retryable: true }
  });
});


test("HOME retains active runs and fleets beyond the history display limit", async () => {
  const runs = Array.from({ length: 80 }, (_, i) => ({ id: "old" + i, state: "completed", updatedAt: i }));
  runs.push({ id: "pending", state: "waiting_for_approval", updatedAt: 81 });
  const fleets = Array.from({ length: 80 }, (_, i) => ({ id: "oldfleet" + i, state: "completed" }));
  fleets.push({ id: "current", state: "running" });
  const s = await createHomeSummaryService(summaryDeps({ listAgentRuns: async () => ({ runs, fleets }) })).summary();
  assert.equal(s.agentRuns.total, 81);
  assert.equal(s.agentRuns.active, 1);
  assert.equal(s.agentRuns.waitingForApproval, 1);
  assert.equal(s.agentRuns.items[0].id, "pending");
  assert.equal(s.agentRuns.fleets.total, 81);
  assert.equal(s.agentRuns.fleets.items[0].id, "current");
});
