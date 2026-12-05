import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { HOME_API_PREFIX, type HomeOverview, type HomeRuntime, type ModuleState, type ModuleStatusReport } from "@devmoter/contracts";
import { catalogModules, createModuleRegistry, type ModuleRegistry } from "@devmoter/module-registry";
import { handleFastChatRead, handleFastChatSend, handleFastChatInterrupt, handleFastChatDecline, handleFastChatAccept } from "./fast-chat-read.ts";
import { projectFastWorkspace } from "./fast-workspace.ts";
import { WRAPPER_API, WRAPPER_MOUNT, createWrapperWorkspaceGateway, createWrapperWorkspaceStatic } from "./wrapper-workspace.ts";
import { AGENT_WORKSPACE_PREFIX, createAgentWorkspaceGateway } from "./agent-workspace.ts";
import { FAST_UI_API, createFastUiGateway } from "./fast-ui-gateway.ts";
import { FAST_UI_MOUNT, createFastUiStatic, fastBasicAvailability } from "./fast-ui-static.ts";
import { EventLog } from "./events.ts";
import { validateAuthStartupConfig } from "./config.ts";
import { createHomeAuth, type AuthFetcher } from "./home-auth.ts";
import { FAST_SSO_PREFIX, createFastSsoBroker } from "./fast-sso.ts";
import { applySecurityHeaders, rejectForeignHost, sendJson, sendModuleError } from "./http.ts";
import { isLoopbackHost } from "./loopback.ts";
import { MetricsCollector } from "./metrics.ts";
import { resolveModuleStatus, type Fetcher } from "./module-status.ts";
import { createModuleIntegrationGateway, integrationReportPayload } from "./module-integration.ts";
import { createModuleEventCollector } from "./module-events.ts";
import { fetchSandbox } from "./sandbox.ts";
import { securityPosture } from "./security.ts";
import { fetchAgentReport, SECURITY_URL_ENV, type AgentResult } from "./security-agent.ts";
import { createSettingsBackupStore } from "./settings-backup.ts";

export interface HomeApiOptions {
  root: string;
  version: string;
  registry: ModuleRegistry;
  env: NodeJS.ProcessEnv;
  bind: { host: string; port: number | null };
  /** Proxy Host names accepted besides loopback (see readAllowedHosts). */
  allowedHosts?: ReadonlySet<string>;
  fetch?: Fetcher;
  authFetch?: AuthFetcher;
  statusTtlMs?: number;
  eventWindowMs?: number;
  /** Catalog used by the integration API; defaults to the same active product catalog as HOME navigation. */
  integrationRegistry?: ModuleRegistry;
  now?: () => Date;
}

export interface HomeApi {
  overview(): Promise<HomeOverview>;
  /** Handles HOME API routes; returns false for any other path. Read-only (GET/HEAD) except `/auth/*`. */
  handle(req: IncomingMessage, res: ServerResponse): Promise<boolean>;
}

export function createHomeApi(options: HomeApiOptions): HomeApi {
  validateAuthStartupConfig(options.env);
  const now = options.now ?? (() => new Date());
  const runtime: HomeRuntime = {
    version: options.version,
    startedAt: now().toISOString(),
    bind: { host: options.bind.host, port: options.bind.port, loopbackOnly: isLoopbackHost(options.bind.host) },
    telemetry: "disabled"
  };
  const metrics = new MetricsCollector(options.root);
  const events = new EventLog(50, now);
  events.add({ code: "home.started" });
  if (!options.env[SECURITY_URL_ENV]) events.add({ code: "security.agent-not-connected" });

  const auth = createHomeAuth(options.env, options.authFetch);
  const fastSso = createFastSsoBroker(options.env, auth);
  const wrapperWorkspace = createWrapperWorkspaceGateway(options.env, auth);
  const wrapperStatic = createWrapperWorkspaceStatic(options.root, options.allowedHosts);
  const agentWorkspace = createAgentWorkspaceGateway(options.env, auth);
  const settingsBackup = createSettingsBackupStore({
    stateDir: options.env.DEVMOTER_HOME_STATE_DIR?.trim() || path.join(options.root, "runtime", "home"),
    version: options.version,
    now
  });
  const fastUi = createFastUiGateway(options.env, auth);
  const fastStatic = createFastUiStatic(options.root, options.env, options.allowedHosts);
  const integrationRegistry = options.integrationRegistry ?? createModuleRegistry(catalogModules);
  const integration = createModuleIntegrationGateway({
    root: options.root,
    registry: integrationRegistry,
    env: options.env,
    fetch: options.fetch,
    statusTtlMs: options.statusTtlMs,
    now
  });
  const integrationEvents = createModuleEventCollector({
    manifests: integration.manifests,
    snapshots: integration.snapshots,
    env: options.env,
    fetch: options.fetch,
    eventWindowMs: options.eventWindowMs,
    ttlMs: Math.min(options.statusTtlMs ?? 5000, 2000),
    now,
    version: options.version
  });

  const ttl = options.statusTtlMs ?? 5000;
  let cached: { at: number; reports: Promise<ModuleStatusReport[]> } | null = null;
  const lastStates = new Map<string, ModuleState>();

  async function probeAll(): Promise<ModuleStatusReport[]> {
    const reports = await Promise.all(
      options.registry.list().map((definition) =>
        resolveModuleStatus(definition, { root: options.root, env: options.env, fetch: options.fetch, now })
      )
    );
    const fast = reports.find(report => report.id === "fast");
    if (fast) fast.fastBasic = await fastBasicAvailability(options.root, options.env, options.allowedHosts);
    for (const report of reports) {
      const previous = lastStates.get(report.id);
      if (previous && previous !== report.state) {
        events.add({ code: "module.state-changed", moduleId: report.id, from: previous, to: report.state });
      }
      lastStates.set(report.id, report.state);
    }
    return reports;
  }

  function moduleReports(): Promise<ModuleStatusReport[]> {
    const at = now().getTime();
    if (!cached || at - cached.at >= ttl) {
      const reports = probeAll();
      cached = { at, reports };
      reports.catch(() => {
        cached = null;
      });
    }
    return cached.reports;
  }

  let agentCache: { at: number; result: Promise<AgentResult> } | null = null;
  function agentReport(): Promise<AgentResult> {
    const at = now().getTime();
    if (!agentCache || at - agentCache.at >= ttl) agentCache = { at, result: fetchAgentReport(options.env, options.fetch) };
    return agentCache.result;
  }

  async function overview(): Promise<HomeOverview> {
    const integrationSnapshots = integration.snapshots().catch(() => null);
    const [system, moduleStatuses, agent, integrationStates] = await Promise.all([metrics.collect(), moduleReports(), agentReport(), integrationSnapshots]);
    let modules = moduleStatuses;
    if (integrationStates) {
      const byId = new Map(integrationStates.map((snapshot) => [snapshot.id, snapshot]));
      modules = moduleStatuses.map((report) => {
        const snapshot = byId.get(report.id);
        return snapshot ? { ...report, integration: integrationReportPayload(snapshot) } : report;
      });
    }
    return { home: runtime, system, modules, security: securityPosture(runtime, agent), events: events.list() };
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
    if ((req.url ?? "").startsWith(WRAPPER_MOUNT)) {
      await wrapperStatic(req, res);
      return true;
    }
    if ((req.url ?? "").startsWith(FAST_UI_MOUNT)) {
      await fastStatic(req, res);
      return true;
    }
    if (pathname !== HOME_API_PREFIX && !pathname.startsWith(`${HOME_API_PREFIX}/`)) return false;
    applySecurityHeaders(res, { csp: false });
    const integrationRoute = pathname === `${HOME_API_PREFIX}/integration` || pathname.startsWith(`${HOME_API_PREFIX}/integration/`);
    if (rejectForeignHost(req, res, options.allowedHosts, integrationRoute ? "module" : "legacy")) return true;
    if (pathname.startsWith(FAST_SSO_PREFIX + "/")) {
      await fastSso(req, res, new URL(req.url ?? "/", "http://localhost"));
      return true;
    }
    if (pathname.startsWith(AGENT_WORKSPACE_PREFIX + "/")) {
      await agentWorkspace(req, res, new URL(req.url ?? "/", "http://localhost"));
      return true;
    }
    if (pathname.startsWith(WRAPPER_API + "/")) {
      await wrapperWorkspace(req, res, new URL(req.url ?? "/", "http://localhost"));
      return true;
    }
    if (pathname === FAST_UI_API || pathname.startsWith(FAST_UI_API + "/")) {
      await fastUi(req, res);
      return true;
    }
    if (pathname === `${HOME_API_PREFIX}/workspaces/fast/chat/accept`) {
      await handleFastChatAccept(req, res, auth, options.env);
      return true;
    }
    if (pathname === `${HOME_API_PREFIX}/workspaces/fast/chat/decline`) {
      await handleFastChatDecline(req, res, auth, options.env);
      return true;
    }
    if (pathname === `${HOME_API_PREFIX}/workspaces/fast/chat/interrupt`) {
      await handleFastChatInterrupt(req, res, auth, options.env);
      return true;
    }
    if (pathname === `${HOME_API_PREFIX}/workspaces/fast/chat/send`) {
      await handleFastChatSend(req, res, auth, options.env);
      return true;
    }
    if (pathname === `${HOME_API_PREFIX}/workspaces/fast/chat/read`) {
      await handleFastChatRead(req, res, auth, options.env);
      return true;
    }
    if (pathname.startsWith(`${HOME_API_PREFIX}/auth/`)) {
      if (req.method !== "GET" && req.method !== "HEAD" && req.method !== "POST") {
        res.setHeader("Allow", "GET, HEAD, POST");
        sendJson(res, 405, { error: "method-not-allowed" });
        return true;
      }
      await auth.handle(req, res, pathname.slice(`${HOME_API_PREFIX}/auth`.length));
      return true;
    }
    if (pathname.startsWith(`${HOME_API_PREFIX}/settings/`)) {
      if (auth.mode === "required") {
        const session = await auth.check(req);
        if (session === "none") {
          sendJson(res, 401, { error: "login-required" });
          return true;
        }
        if (session === "unavailable") {
          sendJson(res, 503, { error: "auth-unavailable" });
          return true;
        }
      }
      await settingsBackup.handle(req, res, pathname.slice(`${HOME_API_PREFIX}/settings`.length));
      return true;
    }
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.setHeader("Allow", "GET, HEAD");
      if (integrationRoute) sendModuleError(res, 405, "method_not_allowed", "Integration API routes are read-only");
      else sendJson(res, 405, { error: "method-not-allowed" });
      return true;
    }
    if (pathname === `${HOME_API_PREFIX}/health`) {
      sendJson(res, 200, { ok: true, version: runtime.version });
      return true;
    }
    const fastWorkspaceRoute = pathname === `${HOME_API_PREFIX}/workspaces/fast/sessions`;
    if (fastWorkspaceRoute && auth.mode !== "required") {
      sendModuleError(res, 401, "unauthorized", "Authenticated HOME mode is required for workspaces");
      return true;
    }
    if (auth.mode === "required") {
      const session = await auth.check(req);
      if (session === "none") {
        if (integrationRoute) sendModuleError(res, 401, "unauthorized", "Sign in to HOME before reading integration state");
        else sendJson(res, 401, { error: "login-required" });
        return true;
      }
      if (session === "unavailable") {
        if (integrationRoute) sendModuleError(res, 503, "unavailable", "HOME authentication is unavailable", { retryable: true });
        else sendJson(res, 503, { error: "auth-unavailable" });
        return true;
      }
    }
    if (fastWorkspaceRoute) {
      try {
        const snapshot = await integration.snapshot("fast");
        const endpoint = snapshot?.endpoints.summary;
        const workspace = endpoint?.state === "available" ? projectFastWorkspace(endpoint.report) : null;
        if (!workspace) {
          sendModuleError(res, 503, "dependency_unavailable", "FAST session metadata is unavailable", { retryable: true });
          return true;
        }
        const historyEnabled = options.env.DEVMOTER_HOME_FAST_CHAT === "1";
        sendJson(res, 200, { ...workspace, chat: {
          historyEnabled,
          sendEnabled: historyEnabled && options.env.DEVMOTER_HOME_FAST_SEND === "1",
          interruptEnabled: historyEnabled && options.env.DEVMOTER_HOME_FAST_INTERRUPT === "1",
          declineEnabled: historyEnabled && options.env.DEVMOTER_HOME_FAST_DECLINE === "1",
          acceptEnabled: historyEnabled && options.env.DEVMOTER_HOME_FAST_DECLINE === "1" && options.env.DEVMOTER_HOME_FAST_ACCEPT === "1"
        } });
      } catch {
        sendModuleError(res, 503, "dependency_unavailable", "FAST session metadata is unavailable", { retryable: true });
      }
      return true;
    }
    if (integrationRoute) {
      try {
        if (pathname === `${HOME_API_PREFIX}/integration/modules`) {
          sendJson(res, 200, { schemaVersion: 1, generatedAt: now().toISOString(), modules: await integration.snapshots() });
          return true;
        }
        if (pathname === `${HOME_API_PREFIX}/integration/events`) {
          sendJson(res, 200, await integrationEvents.events());
          return true;
        }
        const id = pathname.slice(`${HOME_API_PREFIX}/integration/modules/`.length);
        if (/^[a-z][a-z0-9-]{1,31}$/.test(id)) {
          const snapshot = await integration.snapshot(id);
          if (snapshot) {
            sendJson(res, 200, { schemaVersion: 1, generatedAt: now().toISOString(), module: snapshot });
            return true;
          }
        }
        sendModuleError(res, 404, "not_found", "No such integration module or route");
      } catch {
        sendModuleError(res, 500, "internal_error", "Integration state could not be collected", { retryable: true });
      }
      return true;
    }
    if (pathname === `${HOME_API_PREFIX}/overview`) {
      try {
        sendJson(res, 200, await overview());
      } catch {
        sendJson(res, 500, { error: "overview-failed" });
      }
      return true;
    }
    if (pathname === `${HOME_API_PREFIX}/security/sandbox`) {
      sendJson(res, 200, await fetchSandbox(options.env, options.fetch));
      return true;
    }
    sendJson(res, 404, { error: "not-found" });
    return true;
  }

  return { overview, handle };
}
