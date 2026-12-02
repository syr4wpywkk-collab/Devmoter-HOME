import type { IncomingMessage, ServerResponse } from "node:http";
import { realpath } from "node:fs/promises";
import path from "node:path";
import { HOME_API_PREFIX } from "@devmoter/contracts";
import type { HomeAuth } from "./home-auth.ts";
import { applySecurityHeaders, rejectForeignHost, sendJson } from "./http.ts";
import { parseLoopbackUrl } from "./loopback.ts";
import { matchesHomeBrowserOrigin } from "./public-origin.ts";
import { readCapped } from "./module-status.ts";
import { revalidateHomeSession } from "./workspace-session.ts";
import { createStaticHandler } from "./static.ts";

export const WRAPPER_MOUNT = "/apps/wrapper/";
export const WRAPPER_API = HOME_API_PREFIX + "/workspaces/wrapper";
const READS = new Set(["bootstrap", "overview", "host", "templates", "frameworks", "activity", "security", "apps", "ios-build-targets"]);
const ID = /^[a-zA-Z0-9_-]{1,128}$/;
const BODY_LIMIT = 256 * 1024;
const RESPONSE_LIMIT = 8 * 1024 * 1024;

export function wrapperWorkspaceRoute(method: string, url: URL): string | null {
  if (!url.pathname.startsWith(WRAPPER_API + "/")) return null;
  const parts = url.pathname.slice(WRAPPER_API.length + 1).split("/");
  if (!parts.every(p => ID.test(p))) return null;
  const [a = "", id = "", action = ""] = parts;
  if (method === "POST") {
    // Existing deterministic architecture preview has no persistent mutation or network fetch.
    return parts.length === 1 && a === "architecture" && !url.search ? "/api/architecture" : null;
  }
  if (method !== "GET") return null;
  if (!(parts.length === 1 && READS.has(a)) &&
      !(a === "apps" && !!id && (parts.length === 2 || (parts.length === 3 && ["logs", "activity"].includes(action))))) return null;
  const query = new URLSearchParams();
  for (const [key, value] of url.searchParams) {
    if (a !== "activity" || parts.length !== 1 || query.has(key) ||
        !(key === "limit" && /^\d{1,3}$/.test(value) && Number(value) >= 1 && Number(value) <= 500 ||
          key === "app" && ID.test(value))) return null;
    query.set(key, value);
  }
  return "/api/" + parts.join("/") + (query.size ? "?" + query.toString() : "");
}


function error(res: ServerResponse, status: number, message: string) {
  sendJson(res, status, { error: message });
}

export function createWrapperWorkspaceGateway(env: NodeJS.ProcessEnv, auth: Pick<HomeAuth, "mode" | "check">, fetcher: typeof fetch = fetch) {
  // The installer documents this explicit identity as the FAST owner sign-in account.
  // Preserve the legacy owner default; never authorize arbitrary authenticated users.
  const owner = env.DEVMOTER_SECURITY_AGENT_SIGN_IN_USER === undefined
    ? "owner" : env.DEVMOTER_SECURITY_AGENT_SIGN_IN_USER.trim();
  const ownerConfigured = /^[A-Za-z0-9._-]{1,64}$/.test(owner);
  return async function handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const method = req.method ?? "GET";
    const route = wrapperWorkspaceRoute(method, url);
    if (!route) return error(res, 404, "Wrapper operation is not available in HOME");
    if (auth.mode !== "required") return error(res, 401, "Authenticated HOME mode is required");
    if (!matchesHomeBrowserOrigin(req, method === "GET") ||
        (method === "POST" && req.headers["x-devmoter-wrapper-preview"] !== "1")) {
      return error(res, 403, "Cross-origin Wrapper request refused");
    }
    // Architecture preview is automatic/debounced; it must not extend unattended HOME sessions.
    req.headers["x-devmoter-background"] = "1";
    const session = await auth.check(req);
    if (session === "none") return error(res, 401, "Sign in to HOME first");
    if (session === "unavailable") return error(res, 503, "HOME authentication is unavailable");
    if (!ownerConfigured || session.user !== owner || session.state !== "active" || !session.current || !session.thisDevice || session.suspicious) {
      return error(res, 403, "A current owner session on this device is required");
    }
    const base = parseLoopbackUrl(env.DEVMOTER_HOME_WRAPPER_URL);
    if (!base || base.protocol !== "http:" || base.pathname !== "/" || base.search || base.hash) {
      return error(res, 503, "Wrapper loopback endpoint is not configured");
    }
    const headers: Record<string, string> = { accept: "application/json" };
    let body: string | undefined;
    if (method === "POST") {
      if (!/^application\/json(?:\s*;|$)/i.test(String(req.headers["content-type"] ?? ""))) return error(res, 415, "JSON required");
      if (Number(req.headers["content-length"] ?? 0) > BODY_LIMIT) return error(res, 413, "Request too large");
      const chunks: Buffer[] = [];
      let size = 0;
      try {
        for await (const chunk of req) {
          const bytes = Buffer.from(chunk);
          size += bytes.length;
          if (size > BODY_LIMIT) return error(res, 413, "Request too large");
          chunks.push(bytes);
        }
        body = Buffer.concat(chunks).toString("utf8");
        const parsed: unknown = JSON.parse(body);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return error(res, 400, "JSON object required");
      } catch { return error(res, 400, "Invalid JSON"); }
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12_000);
    const close = () => controller.abort();
    res.once("close", close);
    try {
      // Only this fixed, non-mutating preview is relayed as POST. Never hand the
      // upstream process-wide CSRF credential or HOME/owner tokens to the browser.
      if (method === "POST") {
        const boot = await fetcher(new URL("/api/bootstrap", base), { headers: { accept: "application/json" }, redirect: "manual", signal: controller.signal });
        const text = await readCapped(boot, RESPONSE_LIMIT);
        const data = text === null ? null : JSON.parse(text) as { csrfToken?: unknown } | null;
        if (!boot.ok || !data || typeof data.csrfToken !== "string" || !/^[a-f0-9]{64}$/.test(data.csrfToken)) return error(res, 502, "Wrapper preview authorization unavailable");
        headers["x-csrf-token"] = data.csrfToken;
        headers["content-type"] = "application/json";
        headers.origin = base.origin;
      }
      const before = await revalidateHomeSession(auth, req, session);
      if (before !== 200 || controller.signal.aborted) return error(res, before === 200 ? 503 : before, "HOME session is no longer valid");
      const upstream = await fetcher(new URL(route, base), { method, headers, body, redirect: "manual", signal: controller.signal });
      if (upstream.status >= 300 && upstream.status < 400 || !/^application\/json(?:\s*;|$)/i.test(upstream.headers.get("content-type") ?? "")) {
        await upstream.body?.cancel();
        return error(res, 502, "Invalid Wrapper response");
      }
      const raw = await readCapped(upstream, RESPONSE_LIMIT);
      if (raw === null) return error(res, 502, "Wrapper response too large");
      const finalCheck = await revalidateHomeSession(auth, req, session);
      if (finalCheck !== 200 || controller.signal.aborted) return error(res, finalCheck === 200 ? 503 : finalCheck, "HOME session is no longer valid");
      const data: unknown = JSON.parse(raw);
      if (route === "/api/bootstrap") {
        if (!data || typeof data !== "object" || Array.isArray(data)) return error(res, 502, "Invalid Wrapper bootstrap");
        const projected = { ...(data as Record<string, unknown>) };
        delete projected.csrfToken;
        sendJson(res, upstream.status, projected);
      } else {
        sendJson(res, upstream.status, data);
      }
    } catch {
      if (!res.headersSent) error(res, 502, "Wrapper service unavailable");
    } finally {
      clearTimeout(timer);
      res.removeListener("close", close);
    }
  };
}

export function wrapperAssetPath(rawUrl: string): string | null {
  // No SPA fallback, generated apps, raw source or arbitrary directories on the HOME origin.
  const p = rawUrl.split("?", 1)[0] ?? "";
  if (p === WRAPPER_MOUNT) return "/index.html";
  if (!p.startsWith(WRAPPER_MOUNT)) return null;
  const relative = p.slice(WRAPPER_MOUNT.length);
  return relative === "index.html" || /^assets\/[A-Za-z0-9_-][A-Za-z0-9_.-]*\.(?:js|css|svg|png|woff2)$/.test(relative) ? "/" + relative : null;
}

export function createWrapperWorkspaceStatic(root: string, allowedHosts?: ReadonlySet<string>) {
  const dist = path.resolve(root, "apps/wrapper/dist");
  const staticHandler = createStaticHandler(dist, { allowedHosts });
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    applySecurityHeaders(res, { csp: true });
    if (rejectForeignHost(req, res, allowedHosts)) return;
    const asset = wrapperAssetPath(req.url ?? "");
    if (!asset) return error(res, 404, "Wrapper asset not found");
    try {
      const [resolvedRoot, file] = await Promise.all([realpath(dist), realpath(path.join(dist, asset))]);
      if (!file.startsWith(resolvedRoot + path.sep)) return error(res, 404, "Wrapper asset not found");
    } catch { return error(res, asset === "/index.html" ? 503 : 404, "Wrapper UI is not built or asset is missing"); }
    const original = req.url;
    req.url = asset;
    try { await staticHandler(req, res); }
    finally { req.url = original; }
  };
}
