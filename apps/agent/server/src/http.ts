import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { extname, join, normalize, resolve } from 'node:path';
import { z } from 'zod';
import type { AuditLog } from './audit.ts';
import { EngineError, type Engine, type ModelInventory } from './engines/types.ts';
import { MODES, isModeId } from './policy/modes.ts';
import type { SecurityAuthorizer, HomeDelegationAuthorizer, HomeDelegatedIdentity } from './policy/security.ts';
import { PRODUCT_ADAPTERS, classifyTool } from './policy/tools.ts';
import { RunError, isTerminal, type RunRecord, type RunSupervisor } from './runs.ts';
import { Settings, type SettingsStore } from './settings.ts';
import {
  AgentPatch, MemoryPatch, McpPatch, NewAgent, NewMemory, NewMcp, NewProject, ProjectPatch, ResourceId, ResourceStore,
} from './resources.ts';

export const MODULE_VERSION = '0.1.0';

export interface AppDeps {
  engine: Engine;
  runs: RunSupervisor;
  security: SecurityAuthorizer;
  audit: AuditLog;
  settings: SettingsStore;
  /** Local projects, memories, MCP servers and agent profiles (#390-#393). */
  resources?: ResourceStore;
  accessToken: string;
  allowedHosts: string[];
  staticDir: string | null;
  homeUrl?: string;
  /** Explicit owner-operated HOME delegation; separate from direct Agent login. */
  authorizeHomeDelegation?: HomeDelegationAuthorizer;
}

class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

interface Ctx {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  params: string[];
  body: () => Promise<unknown>;
  continuation?: () => Promise<boolean>;
}

type Handler = (ctx: Ctx) => Promise<unknown>;

const COOKIE = 'dm_agent_session';
const BODY_LIMIT = 1024 * 1024;
const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml',
  '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.png': 'image/png',
  '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf', '.ico': 'image/x-icon',
};
const SECURITY_HEADERS: Record<string, string> = {
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'self'; form-action 'self'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
};

const SessionId = z.string().min(1).max(200).regex(/^[A-Za-z0-9_.:-]+$/);
const CreateSession = z.object({ title: z.string().max(200).optional() }).strict();
const Rename = z.object({ title: z.string().min(1).max(200) }).strict();
const StartRun = z.object({
  sessionId: SessionId,
  input: z.string().min(1).max(100_000),
  mode: z.string().refine(isModeId, 'unknown mode'),
  model: z.string().max(200).optional(),
  provider: z.string().max(100).optional(),
  reasoningEffort: z.enum(['low', 'medium', 'high']).optional(),
  idempotencyKey: z.string().regex(/^[!-~]{1,255}$/).optional(),
}).strict().refine((v) => !v.provider || v.model, { message: 'provider requires model', path: ['model'] });
const Approval = z.object({ requestId: z.string().min(1).max(256), choice: z.enum(['once', 'session', 'always', 'deny']) }).strict();
const Clarification = z.object({ requestId: z.string().min(1).max(256), answer: z.string().min(1).max(16_384) }).strict();
const Steer = z.object({ input: z.string().min(1).max(16_384) }).strict();
const Login = z.object({ token: z.string().min(1).max(512) }).strict();

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const r = schema.safeParse(value);
  if (!r.success) throw new HttpError(400, 'invalid_request', r.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '));
  return r.data;
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

function runView(r: RunRecord) {
  return {
    runId: r.runId, sessionId: r.sessionId, mode: r.mode.id, status: r.status, startedAt: r.startedAt, endedAt: r.endedAt,
    inputTokens: r.inputTokens, outputTokens: r.outputTokens, pendingApprovals: r.pending.size, pendingClarifications: r.pendingClarifications.size,
  };
}

export function createApp(deps: AppDeps): Server {
  const sessions = new Set<string>();
  const resources = deps.resources ?? new ResourceStore(null);
  // Fail closed: a management change must be auditable before it is applied.
  const audited = (kind: string): void => {
    if (!deps.audit.isAvailable()) throw new HttpError(503, 'audit_unavailable', 'Audit log is unavailable; changes are blocked until it recovers');
    deps.audit.record({ kind });
  };
  const checkProject = (projectId: string | null | undefined): void => {
    if (projectId !== null && projectId !== undefined && !resources.hasProject(projectId)) {
      throw new HttpError(400, 'invalid_request', 'projectId must reference a project');
    }
  };

  const isAuthed = (req: IncomingMessage) => {
    const cookie = req.headers.cookie ?? '';
    const m = cookie.split(/;\s*/).find((c) => c.startsWith(`${COOKIE}=`));
    if (m && sessions.has(m.slice(COOKIE.length + 1))) return true;
    const auth = req.headers.authorization;
    return typeof auth === 'string' && auth.startsWith('Bearer ') && safeEqual(auth.slice(7), deps.accessToken);
  };

  const ensureModelAllowed = async (model?: string, provider?: string) => {
    const inventory: ModelInventory = await deps.engine.listModels();
    const wanted = model
      ? inventory.models.find((m) => m.model === model && (!provider || m.provider === provider))
      : inventory.models.find((m) => m.model === inventory.current.model && m.provider === inventory.current.provider);
    if (model && !wanted) throw new HttpError(400, 'unknown_model', 'Model is not available from the engine');
    const external = wanted ? wanted.external : true;
    if (external && !deps.settings.get().allowExternalAi) {
      throw new HttpError(403, 'external_ai_blocked', 'Sending prompts to an external AI provider is turned off in Settings');
    }
  };

  const moduleIdentity = { id: 'devagent', version: MODULE_VERSION };
  // Coalesce concurrent status probes; a slow upstream must not hang HOME.
  let factsInFlight: Promise<{ engine: Awaited<ReturnType<Engine['status']>> | null; security: Awaited<ReturnType<SecurityAuthorizer['status']>> | null }> | null = null;
  const integrationFacts = async () => {
    if (!factsInFlight) {
      factsInFlight = Promise.all([
        Promise.resolve().then(() => deps.engine.status()).catch(() => null),
        Promise.resolve().then(() => deps.security.status()).catch(() => null),
      ]).then(([engine, security]) => ({ engine, security })).finally(() => { factsInFlight = null; });
    }
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        factsInFlight,
        new Promise<{ engine: null; security: null }>(resolve => { timer = setTimeout(() => resolve({ engine: null, security: null }), 900); timer.unref?.(); }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  const publicRoutes: [string, RegExp, Handler][] = [
    ['GET', /^\/v1\/integration\/health$/, async () => ({ schemaVersion: 1, module: moduleIdentity, status: 'pass', checkedAt: new Date().toISOString() })],
    ['GET', /^\/v1\/integration\/readiness$/, async ({ res }) => {
      const { engine, security } = await integrationFacts();
      const ready = engine?.reachable === true && engine.authenticated === true && engine.capabilities.runs && engine.capabilities.sessions;
      const checks = [
        { id: 'execution-engine', required: true, status: ready ? 'pass' : 'fail' },
        { id: 'security-agent', dependency: 'security-agent', required: false, status: security?.available ? 'pass' : security?.configured === false ? 'skipped' : 'fail' },
      ];
      send(res, ready ? 200 : 503, { schemaVersion: 1, module: moduleIdentity, status: ready ? 'ready' : 'not-ready', checkedAt: new Date().toISOString(), checks });
      return undefined;
    }],
    ['GET', /^\/v1\/integration\/capabilities$/, async () => {
      const { engine, security } = await integrationFacts();
      const connected = engine?.reachable === true && engine.authenticated === true;
      const status = (available: boolean | undefined) => connected && available ? 'available' : 'unavailable';
      return { schemaVersion: 1, module: moduleIdentity, generatedAt: new Date().toISOString(), capabilities: [
        { id: 'agent-runs', status: status(engine?.capabilities.runs) },
        { id: 'sessions', status: status(engine?.capabilities.sessions) },
        { id: 'approvals', status: connected && engine?.capabilities.approvals ? security?.available ? 'available' : 'degraded' : 'unavailable' },
        { id: 'automations', status: 'planned' },
      ] };
    }],
    ['GET', /^\/healthz$/, async () => ({ ok: true, module: 'agent', version: MODULE_VERSION })],
    ['GET', /^\/api\/auth\/status$/, async ({ req }) => ({ authenticated: isAuthed(req) })],
    ['POST', /^\/api\/auth\/login$/, async ({ body, res }) => {
      const { token } = parse(Login, await body());
      if (!safeEqual(token, deps.accessToken)) {
        deps.audit.record({ kind: 'auth.login', decision: 'deny' });
        throw new HttpError(401, 'invalid_token', 'Access token is not valid');
      }
      const sid = randomBytes(32).toString('base64url');
      sessions.add(sid);
      res.setHeader('Set-Cookie', `${COOKIE}=${sid}; HttpOnly; SameSite=Strict; Path=/`);
      deps.audit.record({ kind: 'auth.login', decision: 'allow' });
      return { authenticated: true };
    }],
    ['POST', /^\/api\/auth\/logout$/, async ({ req, res }) => {
      const m = (req.headers.cookie ?? '').split(/;\s*/).find((c) => c.startsWith(`${COOKIE}=`));
      if (m) sessions.delete(m.slice(COOKIE.length + 1));
      res.setHeader('Set-Cookie', `${COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`);
      return { authenticated: false };
    }],
  ];

  const routes: [string, RegExp, Handler][] = [
    ['GET', /^\/api\/status$/, async () => {
      const [engine, security] = await Promise.all([deps.engine.status(), deps.security.status()]);
      return { version: MODULE_VERSION, engine, security, activeRuns: deps.runs.active().length, settings: deps.settings.get(), telemetry: false, homeUrl: deps.homeUrl ?? null };
    }],
    ['GET', /^\/api\/home\/summary$/, async () => homeSummary(deps)],
    ['GET', /^\/api\/modes$/, async () => ({ data: Object.values(MODES).map(({ instructions: _i, ...m }) => m) })],
    ['GET', /^\/api\/settings$/, async () => deps.settings.get()],
    ['PUT', /^\/api\/settings$/, async ({ body }) => {
      // Fail closed: a settings change must be auditable.
      if (!deps.audit.isAvailable()) throw new HttpError(503, 'audit_unavailable', 'Audit log is unavailable; settings changes are blocked until it recovers');
      const patch = parse(Settings.partial().strict(), await body());
      deps.audit.record({ kind: 'settings.update', reason: Object.keys(patch).join(',') });
      return deps.settings.update(patch);
    }],
    ['GET', /^\/api\/projects$/, async () => ({ data: resources.listProjects() })],
    ['POST', /^\/api\/projects$/, async ({ body }) => {
      const input = parse(NewProject, await body());
      audited('project.create');
      return resources.createProject(input);
    }],
    ['PATCH', /^\/api\/projects\/([^/]+)$/, async ({ params, body }) => {
      const id = parse(ResourceId, params[0]);
      const patch = parse(ProjectPatch, await body());
      if (!resources.hasProject(id)) throw new HttpError(404, 'not_found', 'No such project');
      audited('project.update');
      const updated = resources.updateProject(id, patch);
      if (!updated) throw new HttpError(404, 'not_found', 'No such project');
      return updated;
    }],
    ['DELETE', /^\/api\/projects\/([^/]+)$/, async ({ params }) => {
      const id = parse(ResourceId, params[0]);
      if (!resources.hasProject(id)) throw new HttpError(404, 'not_found', 'No such project');
      audited('project.delete');
      if (!resources.removeProject(id)) throw new HttpError(404, 'not_found', 'No such project');
      return { ok: true };
    }],
    ['GET', /^\/api\/memories$/, async () => ({ data: resources.listMemories() })],
    ['POST', /^\/api\/memories$/, async ({ body }) => {
      const input = parse(NewMemory, await body());
      if (input.scope === 'project' && !input.projectId) throw new HttpError(400, 'invalid_request', 'projectId is required for project-scoped memory');
      checkProject(input.projectId);
      audited('memory.create');
      return resources.createMemory(input);
    }],
    ['PATCH', /^\/api\/memories\/([^/]+)$/, async ({ params, body }) => {
      const id = parse(ResourceId, params[0]);
      const patch = parse(MemoryPatch, await body());
      const current = resources.listMemories().find((memory) => memory.id === id);
      if (!current) throw new HttpError(404, 'not_found', 'No such memory');
      const scope = patch.scope ?? current.scope;
      const projectId = patch.projectId !== undefined ? patch.projectId : current.projectId;
      if (scope === 'project' && !projectId) throw new HttpError(400, 'invalid_request', 'projectId is required for project-scoped memory');
      checkProject(projectId);
      const normalized = scope === 'project' ? patch : { ...patch, projectId: patch.projectId === undefined ? null : patch.projectId };
      audited('memory.update');
      const updated = resources.updateMemory(id, normalized);
      if (!updated) throw new HttpError(404, 'not_found', 'No such memory');
      return updated;
    }],
    ['DELETE', /^\/api\/memories\/([^/]+)$/, async ({ params }) => {
      const id = parse(ResourceId, params[0]);
      if (!resources.listMemories().some((memory) => memory.id === id)) throw new HttpError(404, 'not_found', 'No such memory');
      audited('memory.delete');
      if (!resources.removeMemory(id)) throw new HttpError(404, 'not_found', 'No such memory');
      return { ok: true };
    }],
    ['GET', /^\/api\/mcp$/, async () => ({ data: resources.listMcpServers() })],
    ['POST', /^\/api\/mcp$/, async ({ body }) => {
      const input = parse(NewMcp, await body());
      audited('mcp.create');
      return resources.createMcpServer(input);
    }],
    ['PATCH', /^\/api\/mcp\/([^/]+)$/, async ({ params, body }) => {
      const id = parse(ResourceId, params[0]);
      const patch = parse(McpPatch, await body());
      if (!resources.listMcpServers().some((server) => server.id === id)) throw new HttpError(404, 'not_found', 'No such MCP server');
      audited('mcp.update');
      const updated = resources.updateMcpServer(id, patch);
      if (!updated) throw new HttpError(404, 'not_found', 'No such MCP server');
      return updated;
    }],
    ['DELETE', /^\/api\/mcp\/([^/]+)$/, async ({ params }) => {
      const id = parse(ResourceId, params[0]);
      if (!resources.listMcpServers().some((server) => server.id === id)) throw new HttpError(404, 'not_found', 'No such MCP server');
      audited('mcp.delete');
      if (!resources.removeMcpServer(id)) throw new HttpError(404, 'not_found', 'No such MCP server');
      return { ok: true };
    }],
    ['GET', /^\/api\/agents$/, async () => ({ data: resources.listAgents() })],
    ['POST', /^\/api\/agents$/, async ({ body }) => {
      const input = parse(NewAgent, await body());
      checkProject(input.projectId);
      if (input.memoryScope === 'project' && !input.projectId) throw new HttpError(400, 'invalid_request', 'projectId is required for project-scoped memory');
      audited('agent.create');
      return resources.createAgent(input);
    }],
    ['PATCH', /^\/api\/agents\/([^/]+)$/, async ({ params, body }) => {
      const id = parse(ResourceId, params[0]);
      const patch = parse(AgentPatch, await body());
      const current = resources.listAgents().find((agent) => agent.id === id);
      if (!current) throw new HttpError(404, 'not_found', 'No such agent');
      const projectId = patch.projectId !== undefined ? patch.projectId : current.projectId;
      const memoryScope = patch.memoryScope ?? current.memoryScope;
      checkProject(projectId);
      if (memoryScope === 'project' && !projectId) throw new HttpError(400, 'invalid_request', 'projectId is required for project-scoped memory');
      audited('agent.update');
      const updated = resources.updateAgent(id, patch);
      if (!updated) throw new HttpError(404, 'not_found', 'No such agent');
      return updated;
    }],
    ['DELETE', /^\/api\/agents\/([^/]+)$/, async ({ params }) => {
      const id = parse(ResourceId, params[0]);
      if (!resources.listAgents().some((agent) => agent.id === id)) throw new HttpError(404, 'not_found', 'No such agent');
      audited('agent.delete');
      if (!resources.removeAgent(id)) throw new HttpError(404, 'not_found', 'No such agent');
      return { ok: true };
    }],
    ['GET', /^\/api\/sessions$/, async ({ url }) => ({ data: await deps.engine.listSessions(url.searchParams.get('q')?.slice(0, 200) || undefined) })],
    ['POST', /^\/api\/sessions$/, async ({ body }) => deps.engine.createSession(parse(CreateSession, await body()).title)],
    ['GET', /^\/api\/sessions\/([^/]+)\/messages$/, async ({ params }) => ({ data: await deps.engine.getMessages(parse(SessionId, params[0])) })],
    ['PATCH', /^\/api\/sessions\/([^/]+)$/, async ({ params, body }) => {
      await deps.engine.renameSession(parse(SessionId, params[0]), parse(Rename, await body()).title);
      return { ok: true };
    }],
    ['DELETE', /^\/api\/sessions\/([^/]+)$/, async ({ params }) => {
      await deps.engine.deleteSession(parse(SessionId, params[0]));
      return { ok: true };
    }],
    ['POST', /^\/api\/sessions\/([^/]+)\/fork$/, async ({ params }) => deps.engine.forkSession(parse(SessionId, params[0]))],
    ['GET', /^\/api\/runs$/, async () => ({ data: deps.runs.all().map(runView) })],
    ['POST', /^\/api\/runs$/, async ({ body, continuation }) => {
      const input = parse(StartRun, await body());
      await ensureModelAllowed(input.model, input.provider);
      const mode = MODES[input.mode as keyof typeof MODES];
      const run = await deps.runs.start(
        { sessionId: input.sessionId, input: input.input, model: input.model, provider: input.provider, reasoningEffort: input.reasoningEffort, idempotencyKey: input.idempotencyKey },
        mode, continuation,
      );
      return runView(run);
    }],
    ['GET', /^\/api\/runs\/([^/]+)$/, async ({ params }) => {
      const run = deps.runs.get(params[0]);
      if (!run) throw new HttpError(404, 'run_not_found', 'Run not found');
      return runView(run);
    }],
    ['GET', /^\/api\/runs\/([^/]+)\/events$/, async (ctx) => streamRun(ctx, deps.runs)],
    ['POST', /^\/api\/runs\/([^/]+)\/stop$/, async ({ params }) => {
      await deps.runs.stop(params[0], 'user');
      return { ok: true };
    }],
    ['POST', /^\/api\/runs\/([^/]+)\/approval$/, async ({ params, body }) => {
      const { requestId, choice } = parse(Approval, await body());
      await deps.runs.approve(params[0], requestId, choice);
      return { ok: true };
    }],
    ['POST', /^\/api\/runs\/([^/]+)\/clarify$/, async ({ params, body }) => {
      const { requestId, answer } = parse(Clarification, await body());
      await deps.runs.clarify(params[0], requestId, answer);
      return { ok: true };
    }],
    ['POST', /^\/api\/runs\/([^/]+)\/steer$/, async ({ params, body }) => {
      const { input } = parse(Steer, await body());
      await deps.runs.steer(params[0], input);
      return { ok: true };
    }],
    ['GET', /^\/api\/models$/, async () => deps.engine.listModels()],
    ['GET', /^\/api\/skills$/, async () => ({ data: await deps.engine.listSkills() })],
    ['GET', /^\/api\/jobs$/, async () => ({ data: await deps.engine.listJobs() })],
    ['GET', /^\/api\/tools$/, async () => {
      const toolsets = await deps.engine.listToolsets();
      return {
        toolsets: toolsets.map((t) => ({ ...t, tools: (t.tools ?? []).map(classifyTool) })),
        productAdapters: PRODUCT_ADAPTERS,
      };
    }],
    ['GET', /^\/api\/activity$/, async () => ({ data: deps.audit.recent.slice(-200).reverse() })],
  ];

  const hostAllowed = (req: IncomingMessage) => deps.allowedHosts.includes(String(req.headers.host ?? ''));
  const originAllowed = (req: IncomingMessage) => {
    const origin = req.headers.origin;
    if (!origin) return true;
    try {
      return deps.allowedHosts.includes(new URL(origin).host);
    } catch {
      return false;
    }
  };

  return createServer(async (req, res) => {
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
    try {
      const url = new URL(req.url ?? '/', 'http://local');
      if (!hostAllowed(req)) throw new HttpError(421, 'host_not_allowed', 'Host not allowed');
      const method = req.method ?? 'GET';
      if (method !== 'GET' && method !== 'HEAD' && !originAllowed(req)) throw new HttpError(403, 'origin_not_allowed', 'Cross-origin request refused');
      const match = (table: [string, RegExp, Handler][]) => {
        for (const [m, re, h] of table) {
          const r = re.exec(url.pathname);
          if (r && m === method) return { h, params: r.slice(1).map(decodeURIComponent) };
        }
        return null;
      };
      const ctx = (params: string[]): Ctx => ({ req, res, url, params, body: () => readJson(req) });
      // A delegation credential is accepted only for the explicitly enabled Agent API,
      // on loopback, and never falls back to the standalone bearer/cookie mechanism.
      const delegation = req.headers["x-devmoter-home-delegation"];
      if (delegation !== undefined) {
        const peer = req.socket.remoteAddress ?? "";
        const hit = match(routes);
        const status = method === "GET" && url.pathname === "/api/auth/status";
        if (!deps.authorizeHomeDelegation || !["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(peer) ||
            req.headers.cookie !== undefined || req.headers.authorization !== undefined ||
            req.headers["sec-fetch-site"] !== undefined || typeof delegation !== "string" ||
            !/^dsasvc_[0-9a-f]{64}$/.test(delegation) ||
            (!status && (!hit || url.pathname === "/api/home/summary"))) {
          throw new HttpError(403, "agent_sso_denied", "Agent delegation refused");
        }
        const id = req.headers["x-devmoter-home-session-id"], user = req.headers["x-devmoter-home-user"], device = req.headers["x-devmoter-home-device"];
        if (typeof id !== "string" || typeof user !== "string" || typeof device !== "string") throw new HttpError(403, "agent_sso_denied", "Parent identity required");
        const identity: HomeDelegatedIdentity = { id, user, device };
        const authorize = deps.authorizeHomeDelegation;
        const op = method === "GET" ? "read" : "mutation";
        if (!(await authorize(delegation, op, identity))) {
          throw new HttpError(403, "agent_sso_denied", "Agent delegation refused");
        }
        if (status) { send(res, 200, { authenticated: true }); return; }
        if (!hit) throw new HttpError(404, "not_found", "No such endpoint");
        const out = await hit.h({ ...ctx(hit.params), continuation: () => authorize(delegation, "mutation", identity) });
        if (out !== undefined) send(res, 200, out);
        return;
      }
      const pub = match(publicRoutes);
      if (pub) {
        const out = await pub.h(ctx(pub.params));
        if (!res.writableEnded) send(res, 200, out);
        return;
      }
      if (url.pathname.startsWith('/api/')) {
        if (!isAuthed(req)) throw new HttpError(401, 'unauthorized', 'Sign in to DevMoter Agent first');
        const hit = match(routes);
        if (!hit) throw new HttpError(404, 'not_found', 'No such endpoint');
        const out = await hit.h(ctx(hit.params));
        if (out !== undefined) send(res, 200, out);
        return;
      }
      if (url.pathname.startsWith('/v1/integration/')) throw new HttpError(404, 'not_found', 'No such integration endpoint');
      if (method === 'GET' || method === 'HEAD') return serveStatic(deps.staticDir, url.pathname, res);
      throw new HttpError(404, 'not_found', 'Not found');
    } catch (err) {
      const e = err instanceof HttpError || err instanceof RunError || err instanceof EngineError
        ? err
        : new HttpError(500, 'internal_error', 'Internal error');
      if (!(err instanceof HttpError || err instanceof RunError || err instanceof EngineError)) {
        deps.audit.record({ kind: 'http.error', reason: (err as Error)?.name ?? 'error' });
      }
      if (!res.headersSent) send(res, e.status, { error: { code: e.code, message: e.message } });
      else res.end();
    }
  });
}

async function homeSummary(deps: AppDeps) {
  const [engine, security] = await Promise.all([deps.engine.status(), deps.security.status()]);
  const active = deps.runs.active();
  const denials = deps.audit.recent.filter((e) => e.decision === 'deny').slice(-5).reverse();
  return {
    module: 'agent',
    version: MODULE_VERSION,
    state: !engine.reachable ? 'offline' : !engine.authenticated ? 'degraded' : 'online',
    engine: { kind: engine.engine, reachable: engine.reachable },
    security: { available: security.available, configured: security.configured },
    runs: {
      active: active.length,
      waitingForApproval: active.filter((r) => r.status === 'waiting_for_approval').length,
    },
    notices: denials.map((d) => ({ at: d.at, kind: d.kind, tool: d.tool ?? null, reason: d.reason ?? null })),
  };
}

function streamRun({ req, res, params, url }: Ctx, runs: RunSupervisor): Promise<undefined> {
  const run = runs.get(params[0]);
  if (!run) throw new HttpError(404, 'run_not_found', 'Run not found');
  const after = Number(req.headers['last-event-id'] ?? url.searchParams.get('after') ?? 0) || 0;
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive' });
  res.write(': open\n\n');
  return new Promise((done) => {
    let unsubscribe = () => {};
    const close = () => {
      unsubscribe();
      clearInterval(ping);
      res.end();
      done(undefined);
    };
    const ping = setInterval(() => res.write(': ping\n\n'), 15_000);
    unsubscribe = runs.subscribe(run.runId, after, (e) => {
      res.write(`id: ${e.seq}\ndata: ${JSON.stringify(e.event)}\n\n`);
      if (e.event.type === 'run.completed' || e.event.type === 'run.failed' || e.event.type === 'run.cancelled') setImmediate(close);
    });
    if (isTerminal(run.status) && (run.events.at(-1)?.seq ?? 0) <= after) setImmediate(close);
    req.on('close', close);
  });
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const type = String(req.headers['content-type'] ?? '');
  if (!type.startsWith('application/json')) throw new HttpError(415, 'unsupported_media_type', 'Expected application/json');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > BODY_LIMIT) throw new HttpError(413, 'body_too_large', 'Request body too large');
    chunks.push(chunk as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  } catch {
    throw new HttpError(400, 'invalid_json', 'Body is not valid JSON');
  }
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

function serveStatic(dir: string | null, pathname: string, res: ServerResponse): void {
  if (!dir) throw new HttpError(404, 'not_found', 'UI is not built (run npm run build)');
  const root = resolve(dir);
  let file = resolve(join(root, normalize(decodeURIComponent(pathname))));
  if (!file.startsWith(root)) throw new HttpError(404, 'not_found', 'Not found');
  if (!existsSync(file) || statSync(file).isDirectory()) file = join(root, 'index.html');
  if (!existsSync(file)) throw new HttpError(404, 'not_found', 'UI is not built (run npm run build)');
  const immutable = file.includes(`${root}/assets/`);
  res.writeHead(200, {
    'Content-Type': MIME[extname(file)] ?? 'application/octet-stream',
    'Cache-Control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
  });
  createReadStream(file).pipe(res);
}
