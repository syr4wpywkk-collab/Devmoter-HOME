import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { HOME_API_PREFIX } from "@devmoter/contracts";
import { DEVICE_COOKIE, SESSION_COOKIE, parseCookies, type HomeAuth } from "./home-auth.ts";
import { sendModuleError } from "./http.ts";
import { isLoopbackHost, parseLoopbackUrl } from "./loopback.ts";
import { readCapped } from "./module-status.ts";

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
  const staticReads = ["status", "modes", "settings", "sessions", "runs", "models", "skills", "jobs", "tools", "activity"];
  const allowed =
    (n === 1 && get && staticReads.includes(a)) ||
    (n === 1 && post && (a === "sessions" || a === "runs")) ||
    (n === 1 && method === "PUT" && a === "settings") ||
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

function publicOrigin(req: IncomingMessage): URL | null {
  const host = req.headers.host;
  if (!host || /[\/\\@\s?#]/.test(host)) return null;
  try {
    const parsed = new URL("http://" + host);
    return new URL((isLoopbackHost(parsed.hostname) ? "http://" : "https://") + host);
  } catch { return null; }
}

function sameBrowser(req: IncomingMessage, origin: URL, method: string): boolean {
  const site = req.headers["sec-fetch-site"];
  if (site !== undefined && site !== "same-origin" && site !== "none") return false;
  const supplied = req.headers.origin;
  return supplied === origin.origin || (method === "GET" && supplied === undefined);
}

function error(res: ServerResponse, status: number, code: string, message: string) {
  sendModuleError(res, status, code, message);
}

export function createAgentWorkspaceGateway(env: NodeJS.ProcessEnv, auth: Pick<HomeAuth, "mode" | "check">, fetcher: typeof fetch = fetch) {
  // Never forward HOME credentials, service tokens, or browser Authorization.
  // Bind the separate Agent session to this HOME login/device; restart or rotation requires Agent sign-in again.
  const key = randomBytes(32);
  const signature = (sid: string, binding: string) => createHmac("sha256", key).update(JSON.stringify([sid, binding])).digest("base64url");

  return async function handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const method = req.method ?? "GET";
    const route = agentWorkspaceRoute(method, url);
    if (!route) return error(res, 404, "not_found", "No such Agent workspace operation");
    if (auth.mode !== "required") return error(res, 401, "unauthorized", "Authenticated HOME mode is required");
    const origin = publicOrigin(req);
    if (!origin || !sameBrowser(req, origin, method)) return error(res, 403, "cross_origin", "Cross-origin Agent workspace request refused");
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
    const binding = JSON.stringify([home, device]);

    const base = parseLoopbackUrl(env.DEVMOTER_HOME_AGENT_URL);
    if (!base || base.protocol !== "http:" || base.pathname !== "/" || base.search || base.hash) {
      return error(res, 503, "agent_unavailable", "Agent loopback endpoint is not configured");
    }
    const cookieSuffix = "; Path=" + AGENT_WORKSPACE_PREFIX + "/; HttpOnly; SameSite=Strict" + (origin.protocol === "https:" ? "; Secure" : "");
    const clearCookie = () => res.setHeader("Set-Cookie", COOKIE + "=" + cookieSuffix + "; Max-Age=0");
    const headers: Record<string, string> = { accept: route.stream ? "text/event-stream" : "application/json" };
    const value = cookies.get(COOKIE);
    if (value) {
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
      if (!/^application\/json(?:\s*;|$)/i.test(String(req.headers["content-type"] ?? ""))) {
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
      const upstream = await fetcher(new URL(route.path, base), { method, headers, body, redirect: "manual", signal: controller.signal });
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
        try {
          for (;;) {
            const next = await reader.read();
            if (next.done) break;
            if (!res.write(next.value)) await once(res, "drain", { signal: controller.signal });
          }
        } finally {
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
