import type { IncomingMessage, ServerResponse } from "node:http";
import { HOME_API_PREFIX, type HomeOverview, type HomeRuntime, type ModuleState, type ModuleStatusReport } from "@devmoter/contracts";
import type { ModuleRegistry } from "@devmoter/module-registry";
import { EventLog } from "./events.ts";
import { createHomeAuth, type AuthFetcher } from "./home-auth.ts";
import { applySecurityHeaders, rejectForeignHost, sendJson } from "./http.ts";
import { isLoopbackHost } from "./loopback.ts";
import { MetricsCollector } from "./metrics.ts";
import { resolveModuleStatus, type Fetcher } from "./module-status.ts";
import { fetchSandbox } from "./sandbox.ts";
import { securityPosture } from "./security.ts";
import { fetchAgentReport, SECURITY_URL_ENV, type AgentResult } from "./security-agent.ts";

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
  now?: () => Date;
}

export interface HomeApi {
  overview(): Promise<HomeOverview>;
  /** Handles HOME API routes; returns false for any other path. Read-only (GET/HEAD) except `/auth/*`. */
  handle(req: IncomingMessage, res: ServerResponse): Promise<boolean>;
}

export function createHomeApi(options: HomeApiOptions): HomeApi {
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

  const ttl = options.statusTtlMs ?? 5000;
  let cached: { at: number; reports: Promise<ModuleStatusReport[]> } | null = null;
  const lastStates = new Map<string, ModuleState>();

  async function probeAll(): Promise<ModuleStatusReport[]> {
    const reports = await Promise.all(
      options.registry.list().map((definition) =>
        resolveModuleStatus(definition, { root: options.root, env: options.env, fetch: options.fetch, now })
      )
    );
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
    const [system, modules, agent] = await Promise.all([metrics.collect(), moduleReports(), agentReport()]);
    return { home: runtime, system, modules, security: securityPosture(runtime, agent), events: events.list() };
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
    if (pathname !== HOME_API_PREFIX && !pathname.startsWith(`${HOME_API_PREFIX}/`)) return false;
    applySecurityHeaders(res, { csp: false });
    if (rejectForeignHost(req, res, options.allowedHosts)) return true;
    if (pathname.startsWith(`${HOME_API_PREFIX}/auth/`)) {
      if (req.method !== "GET" && req.method !== "HEAD" && req.method !== "POST") {
        res.setHeader("Allow", "GET, HEAD, POST");
        sendJson(res, 405, { error: "method-not-allowed" });
        return true;
      }
      await auth.handle(req, res, pathname.slice(`${HOME_API_PREFIX}/auth`.length));
      return true;
    }
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.setHeader("Allow", "GET, HEAD");
      sendJson(res, 405, { error: "method-not-allowed" });
      return true;
    }
    if (pathname === `${HOME_API_PREFIX}/health`) {
      sendJson(res, 200, { ok: true, version: runtime.version });
      return true;
    }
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
