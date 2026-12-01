// HOME-facing integration surface for FAST.
//
// This module is intentionally read-only. It exposes aggregate state and stable
// object references that HOME can correlate, but never prompts, model outputs,
// credentials, backend command lines, working directories or free-form backend
// errors. FAST remains the only executor; this file adds no control authority.

import { createHash } from "node:crypto";
import { isLoopbackAddress } from "./auth.mjs";
import { createFixedWindowLimiter } from "./rate-limit.mjs";

export const HOME_SERVICE_PRINCIPAL = "service:home";
const DEFAULT_TIMEOUT_MS = 1800;
const MAX_PROJECTS = 100;
const MAX_SESSIONS = 80;
const MAX_RUNS = 80;
const MAX_FLEETS = 80;
const MAX_PROVIDERS = 100;
const MAX_MODELS = 80;
const MAX_EVENTS = 20;

function text(value, max = 240) {
  if (typeof value !== "string") return null;
  const cleaned = value.replace(/[\0-\x1f\x7f]/g, " ").replace(/\s+/g, " ").trim();
  return cleaned ? cleaned.slice(0, max) : null;
}

function idText(value, max = 200) {
  const valueText = text(value, max);
  return valueText && !/[\s/\\]/.test(valueText) ? valueText : null;
}

function finiteNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function timeMs(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function listFrom(value) {
  if (Array.isArray(value)) return value;
  if (!value || typeof value !== "object") return [];
  for (const key of ["data", "sessions", "threads", "items", "results"]) {
    if (Array.isArray(value[key])) return value[key];
  }
  return [];
}

function publicBackend(raw) {
  const online = Boolean(raw?.online);
  const ready = typeof raw?.ready === "boolean" ? raw.ready : online;
  const out = {
    state: online ? "online" : "offline",
    online,
    ready,
    code: null
  };
  const code = idText(raw?.code, 80);
  if (code) out.code = code;
  const version = text(raw?.version, 80);
  if (version) out.version = version;
  return out;
}

function publicProject(raw) {
  const id = idText(raw?.id);
  const path = text(raw?.path, 1000);
  if (!id || !path) return null;
  return {
    id,
    name: text(raw?.name, 240) || id,
    path,
    addedAt: finiteNumber(raw?.addedAt)
  };
}

function publicProvider(raw) {
  const id = idText(raw?.id);
  if (!id) return null;
  return {
    id,
    name: text(raw?.name, 160) || id,
    presetId: idText(raw?.presetId, 80) || "custom",
    protocol: idText(raw?.protocol, 80) || "unknown",
    ready: Boolean(raw?.ready),
    credentialSource: ["vault", "broker", "api-key"].includes(raw?.credentialSource) ? raw.credentialSource : "unknown",
    models: (Array.isArray(raw?.models) ? raw.models : []).map(model => text(model, 160)).filter(Boolean).slice(0, MAX_MODELS),
    reasoningModes: (Array.isArray(raw?.reasoningModes) ? raw.reasoningModes : []).map(mode => idText(mode, 40)).filter(Boolean).slice(0, 16),
    source: raw?.source === "env" ? "env" : "file",
    editable: Boolean(raw?.editable),
    projectId: idText(raw?.projectId)
  };
}

function sessionId(raw) {
  return idText(raw?.id || raw?.sessionId || raw?.threadId || raw?.session_id || raw?.thread_id);
}

function publicSession(raw, backend) {
  const id = sessionId(raw);
  if (!id) return null;
  const rawStatus = raw?.status ?? raw?.state;
  const status = String(typeof rawStatus === "object" && rawStatus !== null ? rawStatus.type ?? "" : rawStatus ?? "").toLowerCase();
  const timestamp = raw?.updatedAt ?? raw?.updated_at ?? raw?.time?.updated ?? raw?.lastActivityAt ?? raw?.last_active_at ?? raw?.createdAt ?? raw?.created_at ?? raw?.time?.created;
  const updatedAt = timeMs(backend === "codex" && typeof timestamp === "number" && Math.abs(timestamp) < 1e11 ? timestamp * 1000 : timestamp);
  return {
    backend,
    id,
    title: text(raw?.title || raw?.name, 180),
    active: Boolean(raw?.active) || ["running", "in_progress", "active"].includes(status),
    updatedAt,
    projectId: idText(raw?.projectId || raw?.project_id)
  };
}

function publicRun(raw) {
  const id = idText(raw?.id);
  if (!id) return null;
  return {
    id,
    backend: idText(raw?.backend, 40) || "codex",
    state: idText(raw?.state, 40) || "unknown",
    model: text(raw?.model, 160),
    projectId: idText(raw?.context?.projectId || raw?.projectId),
    parentRunId: idText(raw?.parentRunId),
    sessionId: idText(raw?.sessionId),
    createdAt: finiteNumber(raw?.createdAt),
    updatedAt: finiteNumber(raw?.updatedAt),
    waitingForApproval: Boolean(raw?.pendingApproval)
  };
}

function publicFleet(raw) {
  const id = idText(raw?.id);
  if (!id) return null;
  return {
    id,
    state: idText(raw?.state, 40) || "unknown",
    queued: Math.max(0, Number(raw?.queued) || 0),
    runCount: Array.isArray(raw?.runIds) ? raw.runIds.length : 0,
    createdAt: finiteNumber(raw?.createdAt),
    updatedAt: finiteNumber(raw?.updatedAt)
  };
}

function sessionKeyParts(key) {
  const value = text(key, 300);
  if (!value) return null;
  const colon = value.indexOf(":");
  if (colon < 1) return null;
  return { backend: value.slice(0, colon), sessionId: value.slice(colon + 1) };
}

function publicControlEvent(raw) {
  const type = idText(raw?.type, 40);
  const parts = sessionKeyParts(raw?.sessionKey);
  if (!type || !parts) return null;
  return {
    type,
    backend: parts.backend,
    sessionId: parts.sessionId,
    at: finiteNumber(raw?.createdAt)
  };
}

function countBy(items, field) {
  const counts = {};
  for (const item of items) {
    const key = item?.[field] || "unknown";
    counts[key] = (counts[key] || 0) + 1;
  }
  return counts;
}

async function capture(task, timeoutMs) {
  const pending = Promise.resolve().then(task).then(
    value => ({ ok: true, value }),
    () => ({ ok: false, value: null })
  );
  let timer = null;
  const timeout = new Promise(resolve => {
    timer = setTimeout(() => resolve({ ok: false, value: null, timeout: true }), timeoutMs);
    timer.unref?.();
  });
  const result = await Promise.race([pending, timeout]);
  if (!result.timeout) clearTimeout(timer);
  return result;
}

function unavailableNotice(subsystem) {
  return { code: "subsystem-unavailable", subsystem };
}

export function createHomeSummaryService({
  version = "0.2.0",
  now = Date.now,
  health = async () => ({}),
  listProjects = async () => [],
  listProviders = async () => [],
  listAgentRuns = async () => ({ runs: [], fleets: [] }),
  sessionControlState = async () => ({}),
  listOpenCodeSessions = async () => [],
  listCodexThreads = async () => [],
  listDevinSessions = async () => [],
  authHistory = async () => ({ enabled: false }),
  knowledgeStats = async () => ({ available: true, total: 0, pinned: 0, projectIds: [] }),
  securityAgent = { configured: false, signInEnabled: false },
  securityAgentStatus = null,
  timeoutMs = DEFAULT_TIMEOUT_MS
} = {}) {
  async function summary() {
    const captured = await Promise.all([
      capture(health, timeoutMs),
      capture(listProjects, timeoutMs),
      capture(listProviders, timeoutMs),
      capture(listAgentRuns, timeoutMs),
      capture(sessionControlState, timeoutMs),
      capture(listOpenCodeSessions, timeoutMs),
      capture(listCodexThreads, timeoutMs),
      capture(listDevinSessions, timeoutMs),
      capture(authHistory, timeoutMs),
      capture(knowledgeStats, timeoutMs),
      capture(typeof securityAgentStatus === "function" ? securityAgentStatus : async () => securityAgent, timeoutMs)
    ]);
    const [healthR, projectsR, providersR, runsR, controlR, openCodeR, codexR, devinR, baseR, knowledgeR, securityR] = captured;
    const securityState = securityR.ok && securityR.value && typeof securityR.value === "object"
      ? securityR.value
      : { ...securityAgent, available: false };
    const notices = [];

    const rawHealth = healthR.ok ? healthR.value || {} : {};
    const backends = {
      opencode: publicBackend(rawHealth.opencode),
      codex: publicBackend(rawHealth.codex),
      devin: publicBackend(rawHealth.devin)
    };
    if (!healthR.ok) notices.push(unavailableNotice("backend-health"));

    const allProjects = projectsR.ok ? listFrom(projectsR.value).map(publicProject).filter(Boolean) : [];
    const projects = allProjects.slice(0, MAX_PROJECTS);
    if (!projectsR.ok) notices.push(unavailableNotice("projects"));

    const providers = providersR.ok ? listFrom(providersR.value).map(publicProvider).filter(Boolean).slice(0, MAX_PROVIDERS) : [];
    if (!providersR.ok) notices.push(unavailableNotice("providers"));

    const runPayload = runsR.ok && runsR.value && typeof runsR.value === "object" ? runsR.value : { runs: [], fleets: [] };
    const runs = (Array.isArray(runPayload.runs) ? runPayload.runs : []).map(publicRun).filter(Boolean);
    const fleets = (Array.isArray(runPayload.fleets) ? runPayload.fleets : []).map(publicFleet).filter(Boolean);
    if (!runsR.ok) notices.push(unavailableNotice("agent-runs"));

    const controlRaw = controlR.ok && controlR.value && typeof controlR.value === "object" ? controlR.value : {};
    const queue = Array.isArray(controlRaw.queue) ? controlRaw.queue : [];
    const events = (Array.isArray(controlRaw.events) ? controlRaw.events : [])
      .map(publicControlEvent).filter(Boolean)
      .sort((a, b) => (b.at || 0) - (a.at || 0))
      .slice(0, MAX_EVENTS);
    if (!controlR.ok) notices.push(unavailableNotice("session-control"));

    const sessionInputs = [
      ["opencode", openCodeR],
      ["codex", codexR],
      ["devin", devinR]
    ];
    const sessions = [];
    const byBackend = {};
    for (const [backend, result] of sessionInputs) {
      const items = result.ok ? listFrom(result.value).map(item => publicSession(item, backend)).filter(Boolean) : [];
      sessions.push(...items);
      byBackend[backend] = {
        state: backends[backend]?.state || "offline",
        available: result.ok,
        total: items.length,
        active: items.filter(item => item.active).length
      };
      if (!result.ok) notices.push(unavailableNotice(`${backend}-sessions`));
    }
    sessions.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    const boundedSessions = sessions.slice(0, MAX_SESSIONS);

    const base = baseR.ok && baseR.value && typeof baseR.value === "object" ? baseR.value : { enabled: false };
    if (!baseR.ok) notices.push(unavailableNotice("base"));
    const knowledge = knowledgeR.ok && knowledgeR.value && typeof knowledgeR.value === "object" ? knowledgeR.value : { available: false };
    if (!knowledgeR.ok) notices.push(unavailableNotice("knowledge"));
    if (knowledgeR.ok && knowledge.available === false) notices.push(unavailableNotice("knowledge"));

    if (!securityState.configured) notices.push({ code: "security-agent-not-configured" });
    if (securityState.configured && securityState.available === false) notices.push({ code: "security-agent-unavailable" });
    if (base.enabled && base.available === false) notices.push({ code: "base-unavailable" });
    for (const [backend, item] of Object.entries(backends)) {
      if (!item.online) notices.push({ code: "backend-offline", backend });
    }

    const isActiveRun = run => ["starting", "running", "waiting_for_approval"].includes(run.state) || run.waitingForApproval;
    const activeRuns = runs.filter(isActiveRun);
    const recentFirst = (a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0);
    const runItems = [...runs].sort((a, b) => Number(isActiveRun(b)) - Number(isActiveRun(a)) || recentFirst(a, b)).slice(0, MAX_RUNS);
    const fleetItems = [...fleets].sort((a, b) => Number(b.state === "running") - Number(a.state === "running") || recentFirst(a, b)).slice(0, MAX_FLEETS);
    const online = Object.values(backends).some(backend => backend.online);
    return {
      module: "fast",
      version: text(version, 80) || "unknown",
      state: online ? "online" : "degraded",
      generatedAt: finiteNumber(now()) ?? Date.now(),
      auth: {
        summary: {
          owner: true,
          servicePrincipal: HOME_SERVICE_PRINCIPAL,
          securityAgentRequired: true
        },
        securityAgent: {
          configured: Boolean(securityState.configured),
          available: securityState.configured ? securityState.available !== false : false,
          signInEnabled: Boolean(securityState.signInEnabled)
        }
      },
      backends,
      projects: { total: allProjects.length, items: projects },
      aiSessions: {
        total: sessions.length,
        active: sessions.filter(item => item.active).length,
        byBackend,
        items: boundedSessions,
        control: {
          queued: queue.filter(item => item?.status === "pending").length,
          needsReview: queue.filter(item => item?.status === "needs-review").length,
          budgets: Object.keys(controlRaw.budgets && typeof controlRaw.budgets === "object" ? controlRaw.budgets : {}).length,
          ownerships: Object.keys(controlRaw.ownership && typeof controlRaw.ownership === "object" ? controlRaw.ownership : {}).length,
          checkpoints: Array.isArray(controlRaw.checkpoints) ? controlRaw.checkpoints.length : 0,
          recentEvents: events
        }
      },
      providers: {
        apiChat: {
          total: providers.length,
          ready: providers.filter(provider => provider.ready).length,
          items: providers
        }
      },
      agentRuns: {
        total: runs.length,
        active: activeRuns.length,
        waitingForApproval: runs.filter(run => run.state === "waiting_for_approval" || run.waitingForApproval).length,
        byState: countBy(runs, "state"),
        fleets: {
          total: fleets.length,
          active: fleets.filter(fleet => fleet.state === "running").length,
          items: fleetItems
        },
        items: runItems
      },
      base: {
        configured: Boolean(base.enabled),
        available: Boolean(base.enabled && base.available),
        signInHistory: base.enabled ? {
          events: Array.isArray(base.events) ? base.events.length : 0,
          last24h: {
            failures: Math.max(0, Number(base.last24h?.failures) || 0),
            locks: Math.max(0, Number(base.last24h?.locks) || 0)
          }
        } : null
      },
      memory: {
        knowledge: {
          available: knowledge.available !== false,
          total: Math.max(0, Number(knowledge.total) || 0),
          pinned: Math.max(0, Number(knowledge.pinned) || 0),
          projectIds: (Array.isArray(knowledge.projectIds) ? knowledge.projectIds : []).map(projectId => idText(projectId)).filter(Boolean).slice(0, MAX_PROJECTS),
          truncated: Boolean(knowledge.truncated)
        }
      },
      capabilities: [
        { id: "ai-sessions", status: "available" },
        { id: "projects", status: "available" },
        { id: "provider-status", status: "available" },
        { id: "agent-runs", status: "available" },
        { id: "base-history", status: base.enabled ? "available" : "unavailable" },
        { id: "security-agent-authz", status: securityState.configured && securityState.available !== false ? "available" : "unavailable" },
        { id: "home-summary", status: "available" },
        { id: "devagent-task-handoff", status: "not-integrated" },
        { id: "home-control", status: "not-integrated" }
      ],
      notices: notices.slice(0, 40)
    };
  }

  return { summary };
}

function bearerToken(req) {
  const value = String(req?.headers?.authorization || "");
  const match = /^bearer\s+(.+)$/i.exec(value);
  if (!match) return null;
  const token = match[1].trim();
  return token && token.length <= 512 ? token : null;
}

function ipKey(req) {
  return createHash("sha256").update(String(req?.socket?.remoteAddress || "unknown")).digest("hex").slice(0, 24);
}

export function createHomeIntegrationAuth({
  securityAgentGate,
  principal = HOME_SERVICE_PRINCIPAL,
  limiter = createFixedWindowLimiter({ windowMs: 60_000, perKey: 30, global: 180 })
} = {}) {
  return {
    principal,
    async authenticate(req) {
      const token = bearerToken(req);
      if (!token) return { ok: false, status: 401, code: "unauthorized", error: "Authentication required" };
      if (!isLoopbackAddress(req?.socket?.remoteAddress)) {
        return { ok: false, status: 403, code: "forbidden", error: "HOME service authentication is loopback only" };
      }
      const slot = limiter(ipKey(req));
      if (!slot.ok) return { ok: false, status: 429, code: "too_many_requests", error: "Too many authentication attempts", retryAfterSeconds: slot.retryAfterSeconds };
      if (!securityAgentGate || typeof securityAgentGate.validateServiceToken !== "function") {
        return { ok: false, status: 503, code: "dependency_unavailable", error: "Security Agent service authentication is not configured", retryable: true };
      }
      const decision = await securityAgentGate.validateServiceToken(token, principal, "read");
      if (!decision.authenticated) {
        return {
          ok: false,
          status: decision.unavailable ? 503 : 401,
          code: decision.unavailable ? "dependency_unavailable" : "unauthorized",
          error: decision.unavailable ? "Security Agent is unavailable" : "Invalid service token",
          retryable: decision.unavailable === true
        };
      }
      if (!decision.authorized) {
        return { ok: false, status: 403, code: "forbidden", error: "Security Agent denied this service principal" };
      }
      return { ok: true, principal };
    }
  };
}
