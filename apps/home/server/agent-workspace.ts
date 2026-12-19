import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { HOME_API_PREFIX } from "@devmoter/contracts";
import { DEVICE_COOKIE, SESSION_COOKIE, parseCookies, type HomeAuth } from "./home-auth.ts";
import { sendModuleError } from "./http.ts";
import { parseLoopbackUrl } from "./loopback.ts";
import { homePublicOrigin, matchesHomeBrowserOrigin, isJsonRequest } from "./public-origin.ts";
import { readCapped } from "./module-status.ts";
import { revalidateHomeSession, watchHomeSession } from "./workspace-session.ts";
import { readHomeServiceToken } from "./service-token.ts";

export const AGENT_WORKSPACE_PREFIX = HOME_API_PREFIX + "/workspaces/agent";
const COOKIE = "devmoter_home_agent_session";
const AGENT_COOKIE = "dm_agent_session";
const BODY_LIMIT = 1024 * 1024;
const JSON_LIMIT = 8 * 1024 * 1024;
const SID = /^[A-Za-z0-9_-]{43}$/;
const ID = /^[A-Za-z0-9_.:-]{1,200}$/;

// This is the existing first-party Agent UI's explicit API surface, not a general proxy.
export function agentWorkspaceRoute(method: string, url: URL): { path: string; stream: boolean } | null {
  if (!url.pathname.startsWith(AGENT_WORKSPACE_PREFIX + "/")) return null;
  let parts: string[];
  try { parts = url.pathname.slice(AGENT_WORKSPACE_PREFIX.length + 1).split("/").map(decodeURIComponent); }
  catch { return null; }
  if (parts.some(p => !ID.test(p) || p === "." || p === "..")) return null;
  const [a = "", b = "", c = ""] = parts;
  const n = parts.length;
  const get = method === "GET", post = method === "POST";
  const staticReads = ["status", "modes", "settings", "sessions", "runs", "models", "skills", "jobs", "tools", "activity", "projects", "memories", "mcp", "agents"];
  const resources = ["projects", "memories", "mcp", "agents"];
  const allowed =
    (n === 1 && get && staticReads.includes(a)) ||
    (n === 1 && post && (a === "sessions" || a === "runs" || resources.includes(a))) ||
    (n === 1 && method === "PUT" && a === "settings") ||
    (n === 2 && resources.includes(a) && ["PATCH", "DELETE"].includes(method)) ||
    (n === 2 && a === "auth" && ((get && b === "status") || (post && ["login", "logout"].includes(b)))) ||
    (n === 2 && a === "sessions" && ["PATCH", "DELETE"].includes(method)) ||
    (n === 2 && a === "runs" && get) ||
    (n === 3 && a === "sessions" && ((get && c === "messages") || (post && c === "fork"))) ||
    (n === 3 && a === "runs" && ((get && c === "events") || (post && ["stop", "approval", "clarify", "steer"].includes(c))));
  if (!allowed) return null;
  const stream = get && a === "runs" && n === 3 && c === "events";
  const queryKey = get && n === 1 && a === "sessions" ? "q" : stream ? "after" : null;
  const query = new URLSearchParams();
  for (const [key, value] of url.searchParams) {
    if (key !== queryKey || query.has(key) || (key === "q" ? value.length > 200 : !/^\d{1,16}$/.test(value))) return null;
    query.set(key, value);
  }
  return { path: "/api/" + parts.map(encodeURIComponent).join("/") + (query.size ? "?" + query.toString() : ""), stream };
}

function error(res: ServerResponse, status: number, code: string, message: string) {
  sendModuleError(res, status, code, message);
}

export function createAgentWorkspaceGateway(env: NodeJS.ProcessEnv, auth: Pick<HomeAuth, "mode" | "check"> & Partial<Pick<HomeAuth, "handle">>, fetcher: typeof fetch = fetch) {
  // Never forward HOME user credentials, ordinary service tokens, or browser Authorization.
  // Optional owner-only delegation uses a dedicated, independently verified service principal.
  // Bind to the verified HOME session identity rather than its rotating bearer token.
  // A new login or gateway restart still requires independent Agent sign-in.
  const sso = env.DEVMOTER_HOME_AGENT_SSO === "1";
  const owner = env.DEVMOTER_SECURITY_AGENT_SIGN_IN_USER?.trim();
  const key = randomBytes(32);
  const signature = (sid: string, binding: string) => createHmac("sha256", key).update(JSON.stringify([sid, binding])).digest("base64url");

  return async function handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const method = req.method ?? "GET";
    const route = agentWorkspaceRoute(method, url);
    if (!route) return error(res, 404, "not_found", "No such Agent workspace operation");
    if (auth.mode !== "required") return error(res, 401, "unauthorized", "Authenticated HOME mode is required");
    const origin = homePublicOrigin(req);
    if (!origin || !matchesHomeBrowserOrigin(req, method === "GET")) return error(res, 403, "cross_origin", "Cross-origin Agent workspace request refused");
    // Do not let background Agent status polling or SSE reconnect keep HOME alive.
    if (method === "GET") req.headers["x-devmoter-background"] = "1";
    const session = await auth.check(req);
    if (session === "none") return error(res, 401, "home_login_required", "Sign in to HOME first");
    if (session === "unavailable") return error(res, 503, "home_auth_unavailable", "HOME authentication is unavailable");
    if (session.state !== "active" || session.current !== true || session.thisDevice !== true || session.suspicious !== false) {
      return error(res, 403, "home_session_denied", "Current HOME session on this device required");
    }
    const cookies = parseCookies(req.headers.cookie);
    const home = cookies.get(SESSION_COOKIE), device = cookies.get(DEVICE_COOKIE);
    if (!home || !device) return error(res, 401, "home_login_required", "Sign in to HOME first");
    if (!session.id || !session.user) return error(res, 403, "home_session_denied", "Verified HOME identity required");
    const binding = JSON.stringify([session.id, session.user, device]);

    const base = parseLoopbackUrl(env.DEVMOTER_HOME_AGENT_URL);
    if (!base || base.protocol !== "http:" || base.pathname !== "/" || base.search || base.hash) {
      return error(res, 503, "agent_unavailable", "Agent loopback endpoint is not configured");
    }
    const cookieSuffix = "; Path=" + AGENT_WORKSPACE_PREFIX + "/; HttpOnly; SameSite=Strict" + (origin.startsWith("https:") ? "; Secure" : "");
    const clearCookie = () => res.setHeader("Set-Cookie", COOKIE + "=" + cookieSuffix + "; Max-Age=0");
    const headers: Record<string, string> = { accept: route.stream ? "text/event-stream" : "application/json" };
    if (sso) {
      if (!owner || !/^[A-Za-z0-9._-]{1,64}$/.test(owner) || session.user !== owner) {
        return error(res, 403, "home_session_denied", "Configured HOME owner required");
      }
      if (route.path === "/api/auth/login") return error(res, 409, "agent_sso_managed", "Sign in through HOME");
      if (route.path === "/api/auth/logout") {
        if (!auth.handle || !isJsonRequest(req)) return error(res, 503, "agent_sso_unavailable", "HOME sign-out unavailable");
        return auth.handle(req, res, "/logout");
      }
      // Read only the dedicated file. Never fall back to the general service:home credential.
      const token = await readHomeServiceToken({ DEVMOTER_HOME_SERVICE_TOKEN_FILE: env.DEVMOTER_HOME_AGENT_SSO_TOKEN_FILE });
      if (!token) return error(res, 503, "agent_sso_unavailable", "Agent delegation unavailable");
      headers["x-devmoter-home-delegation"] = token;
      // Identity metadata is taken from the checked HOME session, never client headers.
      headers["x-devmoter-home-session-id"] = session.id;
      headers["x-devmoter-home-user"] = session.user;
      headers["x-devmoter-home-device"] = device;
    }
    const value = cookies.get(COOKIE);
    if (!sso && value) {
      const [sid, sig, extra] = value.split(".");
      if (extra === undefined && sid !== undefined && sig !== undefined && SID.test(sid) && SID.test(sig) &&
          timingSafeEqual(Buffer.from(sig), Buffer.from(signature(sid, binding)))) {
        headers.cookie = AGENT_COOKIE + "=" + sid;
      }
    }
    // Only after checking the exact public origin, present the fixed internal origin expected by Agent.
    if (method !== "GET") headers.origin = base.origin;
    const lastEvent = req.headers["last-event-id"];
    if (route.stream && typeof lastEvent === "string" && /^\d{1,16}$/.test(lastEvent)) headers["last-event-id"] = lastEvent;
    let body: string | undefined;
    if (["POST", "PUT", "PATCH"].includes(method)) {
      if (!isJsonRequest(req)) {
        return error(res, 415, "unsupported_media_type", "Expected JSON");
      }
      if (Number(req.headers["content-length"] ?? 0) > BODY_LIMIT) return error(res, 413, "body_too_large", "Agent request too large");
      const chunks: Buffer[] = [];
      let size = 0;
      try {
        for await (const chunk of req) {
          const bytes = Buffer.from(chunk);
          size += bytes.length;
          if (size > BODY_LIMIT) return error(res, 413, "body_too_large", "Agent request too large");
          chunks.push(bytes);
        }
        body = Buffer.concat(chunks).toString("utf8");
        JSON.parse(body);
      } catch { return error(res, 400, "invalid_json", "Invalid Agent request body"); }
      headers["content-type"] = "application/json";
    }
    const controller = new AbortController();
    // SSE reconnects with Last-Event-ID; periodically force a fresh HOME and Agent auth check.
    const timer = setTimeout(() => controller.abort(), route.stream ? 30_000 : 20_000);
    const close = () => controller.abort();
    res.once("close", close);
    try {
      const before = await revalidateHomeSession(auth, req, session);
      if (before !== 200 || controller.signal.aborted) return error(res, before === 200 ? 503 : before, "home_session_denied", "HOME session is no longer valid");
      const upstream = await fetcher(new URL(route.path, base), { method, headers, body, redirect: "manual", signal: controller.signal });
      const after = await revalidateHomeSession(auth, req, session);
      if (after !== 200 || controller.signal.aborted) {
        await upstream.body?.cancel();
        return error(res, after === 200 ? 503 : after, "home_session_denied", "HOME session is no longer valid");
      }
      const type = upstream.headers.get("content-type") ?? "";
      if (upstream.status >= 300 && upstream.status < 400) {
        await upstream.body?.cancel();
        return error(res, 502, "agent_bad_response", "Agent redirect refused");
      }
      if (route.stream && upstream.ok) {
        if (!type.toLowerCase().startsWith("text/event-stream") || !upstream.body) {
          await upstream.body?.cancel();
          return error(res, 502, "agent_bad_response", "Invalid Agent event stream");
        }
        res.statusCode = 200;
        res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
        res.setHeader("Cache-Control", "no-store, no-transform");
        res.setHeader("X-Accel-Buffering", "no");
        res.flushHeaders();
        const reader = upstream.body.getReader();
        const stopWatch = watchHomeSession(auth, req, session, controller, () => { res.end(); });
        const cancelReader = () => { void reader.cancel().catch(() => {}); };
        controller.signal.addEventListener("abort", cancelReader, { once: true });
        try {
          for (;;) {
            const next = await reader.read();
            if (next.done || controller.signal.aborted) break;
            if (!res.write(next.value)) await once(res, "drain", { signal: controller.signal });
          }
        } finally {
          stopWatch();
          controller.signal.removeEventListener("abort", cancelReader);
          await reader.cancel().catch(() => {});
        }
        res.end();
        return;
      }
      if (!type.toLowerCase().startsWith("application/json")) {
        await upstream.body?.cancel();
        return error(res, 502, "agent_bad_response", "Invalid Agent JSON response");
      }
      const raw = await readCapped(upstream, JSON_LIMIT);
      if (raw === null) return error(res, 502, "agent_bad_response", "Agent response too large");
      const finalCheck = await revalidateHomeSession(auth, req, session);
      if (finalCheck !== 200 || controller.signal.aborted) return error(res, finalCheck === 200 ? 503 : finalCheck, "home_session_denied", "HOME session is no longer valid");
      const payload: unknown = JSON.parse(raw);
      if (method === "POST" && route.path === "/api/auth/login" && upstream.ok) {
        const set = upstream.headers.get("set-cookie") ?? "";
        const sid = /^dm_agent_session=([A-Za-z0-9_-]{43})(?:;|$)/.exec(set)?.[1];
        if (!sid || !payload || typeof payload !== "object" || (payload as { authenticated?: unknown }).authenticated !== true) {
          return error(res, 502, "agent_bad_response", "Agent did not establish a session");
        }
        res.setHeader("Set-Cookie", COOKIE + "=" + sid + "." + signature(sid, binding) + cookieSuffix);
      } else if ((method === "POST" && route.path === "/api/auth/logout" && upstream.ok) || upstream.status === 401) {
        clearCookie();
      }
      res.statusCode = upstream.status;
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.setHeader("Cache-Control", "no-store");
      res.end(raw);
    } catch {
      if (!res.headersSent) error(res, 502, "agent_unavailable", "Agent request failed");
      else if (!res.writableEnded) res.end();
    } finally {
      clearTimeout(timer);
      res.removeListener("close", close);
    }
  };
}
