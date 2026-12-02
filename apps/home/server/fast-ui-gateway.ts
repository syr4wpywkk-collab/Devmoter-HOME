import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { HOME_API_PREFIX } from "@devmoter/contracts";
import { type HomeAuth, parseCookies, DEVICE_COOKIE } from "./home-auth.ts";
import { sendJson } from "./http.ts";
import { isLoopbackHost, parseLoopbackUrl } from "./loopback.ts";
import { readCapped } from "./module-status.ts";

// Keep the HOME auth cookie's existing path; do not broaden it to /apps/*.
export const FAST_UI_API = HOME_API_PREFIX + "/workspaces/fast-ui";
const READS = new Set(["auth/status", "auth/passkey/status", "health", "codex/health", "devin/health", "projects", "office/documents"]);
const AUTH_WRITES = new Set(["auth/agent/login", "auth/passkey/login/options", "auth/passkey/login/verify", "auth/logout", "auth/passkey/logout"]);
const SESSION_NAMES = ["devmoter_session", "devmoter_passkey"] as const;
const COOKIE_PREFIX = "__Secure-dm_home_fast_";
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const MAX_BODY = 256 * 1024;
const MAX_RESPONSE = 4 * 1024 * 1024;

export function fastUiRoute(method: string, raw: string): string | null {
  if (!raw.startsWith(FAST_UI_API + "/")) return null;
  const suffix = raw.slice(FAST_UI_API.length + 1);
  // Exact raw target match; no URL normalization, arbitrary upstream path or query.
  if (method === "GET" && READS.has(suffix) || method === "POST" && AUTH_WRITES.has(suffix)) return "/api/" + suffix;
  return null;
}

function configuredOrigin(value: string | undefined): URL | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !isLoopbackHost(url.hostname) && !url.username && !url.password &&
      url.pathname === "/" && !url.search && !url.hash ? url : null;
  } catch { return null; }
}

function fail(res: ServerResponse, status: number, error: string) {
  sendJson(res, status, { error });
}

export function createFastUiGateway(env: NodeJS.ProcessEnv, auth: Pick<HomeAuth, "mode" | "check">, fetcher: typeof fetch = fetch) {
  const key = randomBytes(32);
  const sign = (name: string, token: string, binding: string) =>
    createHmac("sha256", key).update(JSON.stringify([name, token, binding])).digest("base64url");
  const cookieName = (name: string) => COOKIE_PREFIX + name;
  const suffix = "; Path=" + FAST_UI_API + "/; Secure; HttpOnly; SameSite=Strict";
  function unwrap(name: string, wrapped: string | undefined, binding: string): string | null {
    const [token, sig, extra] = (wrapped ?? "").split(".");
    if (extra !== undefined || !TOKEN.test(token ?? "") || !TOKEN.test(sig ?? "")) return null;
    return timingSafeEqual(Buffer.from(sig), Buffer.from(sign(name, token, binding))) ? token : null;
  }
  function projectCookie(raw: string, binding: string): string | null {
    const [pair, ...attributes] = raw.split(";");
    const idx = pair.indexOf("=");
    const name = pair.slice(0, idx);
    const token = pair.slice(idx + 1);
    if (idx < 0 || !SESSION_NAMES.some(n => n === name)) return null;
    const max = attributes.map(x => x.trim()).find(x => /^Max-Age=\d+$/i.test(x));
    if (!max) return null;
    const ttl = Number(max.split("=")[1]);
    if (ttl === 0) return cookieName(name) + "=" + suffix + "; Max-Age=0";
    if (!Number.isSafeInteger(ttl) || ttl < 1 || !TOKEN.test(token)) return null;
    // Scope and bind FAST credentials to the HOME session; no raw upstream cookies.
    return cookieName(name) + "=" + token + "." + sign(name, token, binding) + suffix + "; Max-Age=" + Math.min(ttl, 43200);
  }
  return async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (env.DEVMOTER_HOME_FAST_UI_EXPERIMENTAL !== "1") return fail(res, 404, "not-found");
    const method = req.method ?? "GET";
    const route = fastUiRoute(method, req.url ?? "");
    if (!route) return fail(res, 404, "FAST UI operation not available");
    const origin = configuredOrigin(env.DEVMOTER_HOME_FAST_UI_ORIGIN);
    const base = parseLoopbackUrl(env.DEVMOTER_HOME_FAST_URL);
    if (!origin || !base || base.protocol !== "http:" || base.pathname !== "/" || base.search || base.hash) {
      return fail(res, 503, "FAST UI origin or loopback endpoint is not configured");
    }
    const site = req.headers["sec-fetch-site"];
    if (req.headers.host !== origin.host ||
        (site !== undefined && site !== "same-origin" && site !== "none") ||
        (req.headers.origin !== origin.origin && !(method === "GET" && req.headers.origin === undefined))) {
      return fail(res, 403, "Cross-origin FAST UI request refused");
    }
    if (auth.mode !== "required") return fail(res, 401, "HOME authentication required");
    if (method === "GET") req.headers["x-devmoter-background"] = "1";
    const session = await auth.check(req);
    if (session === "none") return fail(res, 401, "HOME login required");
    if (session === "unavailable") return fail(res, 503, "HOME authentication unavailable");
    const cookies = parseCookies(req.headers.cookie);
    const device = cookies.get(DEVICE_COOKIE);
    if (session.state !== "active" || !session.current || !session.thisDevice || session.suspicious || !device) {
      return fail(res, 403, "Current HOME session on this device required");
    }
    const binding = JSON.stringify([session.id, session.user, device]);
    const upstreamCookies = SESSION_NAMES.flatMap(name => {
      const token = unwrap(name, cookies.get(cookieName(name)), binding);
      return token ? [name + "=" + token] : [];
    });
    // Never send HOME cookies, service credentials, browser Authorization,
    // device headers or arbitrary forwarded headers. Keep the actual external
    // authority (never impersonate a local bootstrap request).
    const headers: Record<string, string> = { accept: "application/json", host: origin.host };
    if (req.headers.origin === origin.origin) headers.origin = origin.origin;
    if (upstreamCookies.length) headers.cookie = upstreamCookies.join("; ");
    let body: string | undefined;
    if (method === "POST") {
      if (!/^application\/json(?:\s*;|$)/i.test(String(req.headers["content-type"] ?? ""))) return fail(res, 415, "JSON required");
      if (Number(req.headers["content-length"] ?? 0) > MAX_BODY) return fail(res, 413, "Request too large");
      const chunks: Buffer[] = [];
      let size = 0;
      try {
        for await (const chunk of req) {
          const bytes = Buffer.from(chunk);
          size += bytes.length;
          if (size > MAX_BODY) return fail(res, 413, "Request too large");
          chunks.push(bytes);
        }
        body = Buffer.concat(chunks).toString("utf8");
        const data: unknown = JSON.parse(body);
        if (!data || typeof data !== "object" || Array.isArray(data)) return fail(res, 400, "JSON object required");
      } catch { return fail(res, 400, "Invalid JSON"); }
      headers["content-type"] = "application/json";
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20_000);
    const close = () => controller.abort();
    res.once("close", close);
    try {
      const upstream = await fetcher(new URL(route, base), { method, headers, body, signal: controller.signal, redirect: "manual" });
      if (upstream.status >= 300 && upstream.status < 400 ||
          !/^application\/json(?:\s*;|$)/i.test(upstream.headers.get("content-type") ?? "")) {
        await upstream.body?.cancel();
        return fail(res, 502, "Unexpected FAST response");
      }
      const raw = await readCapped(upstream, MAX_RESPONSE);
      if (raw === null) return fail(res, 502, "FAST response too large");
      const data: unknown = JSON.parse(raw);
      if (method === "POST" && AUTH_WRITES.has(route.slice("/api/".length)) && upstream.ok) {
        const projected = upstream.headers.getSetCookie().map(v => projectCookie(v, binding)).filter((v): v is string => v !== null);
        if (projected.length) res.setHeader("Set-Cookie", projected);
      }
      sendJson(res, upstream.status, data);
    } catch {
      if (!res.headersSent) fail(res, 502, "FAST unavailable");
    } finally {
      clearTimeout(timer);
      res.removeListener("close", close);
    }
  };
}
