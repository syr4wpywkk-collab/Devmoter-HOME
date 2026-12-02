import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { request, type IncomingMessage, type ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { once } from "node:events";
import { HOME_API_PREFIX } from "@devmoter/contracts";
import { type HomeAuth, parseCookies, DEVICE_COOKIE } from "./home-auth.ts";
import { sendJson } from "./http.ts";
import { isLoopbackHost, parseLoopbackUrl } from "./loopback.ts";
import { readCapped } from "./module-status.ts";
import { revalidateHomeSession, watchHomeSession } from "./workspace-session.ts";

// Keep the HOME auth cookie's existing path; do not broaden it to /apps/*.
export const FAST_UI_API = HOME_API_PREFIX + "/workspaces/fast-ui";
const READS = new Set(["auth/status", "auth/passkey/status", "health", "codex/health", "devin/health", "projects", "office/documents"]);
const BASIC_RPC = new Set(["thread/list", "thread/read", "thread/resume", "thread/start", "turn/start", "turn/interrupt", "model/list", "account/rateLimits/read"]);
const MUTATING_RPC = new Set(["thread/resume", "thread/start", "turn/start", "turn/interrupt"]);
const ID = /^[A-Za-z0-9_-]{1,128}$/;
const AUTH_WRITES = new Set(["auth/agent/login", "auth/passkey/login/options", "auth/passkey/login/verify", "auth/logout", "auth/passkey/logout"]);
const SESSION_NAMES = ["devmoter_session", "devmoter_passkey"] as const;
const COOKIE_PREFIX = "__Secure-dm_home_fast_";
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const MAX_BODY = 256 * 1024;
const MAX_RESPONSE = 4 * 1024 * 1024;

export function fastUiRoute(method: string, raw: string): string | null {
  if (!raw.startsWith(FAST_UI_API + "/")) return null;
  const suffix = raw.slice(FAST_UI_API.length + 1);
  // Exact raw target match; no arbitrary upstream path or query.
  if (method === "GET" && (READS.has(suffix) || suffix === "codex/events") ||
      method === "POST" && (AUTH_WRITES.has(suffix) || ["codex/rpc", "codex/approval", "safety/guard"].includes(suffix))) return "/api/" + suffix;
  if (method === "GET" && /^dev\/session-context\?projectId=[A-Za-z0-9_-]{1,128}$/.test(suffix)) return "/api/" + suffix;
  return null;
}

export function configuredOrigin(value: string | undefined): URL | null {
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

// Node fetch may overwrite Host with the loopback destination. Use an explicit
// HTTP request to preserve the configured real public authority. No redirects.
export const fastLoopbackFetch: typeof fetch = async (input, init = {}) => {
  const url = new URL(String(input));
  if (url.protocol !== "http:" || !isLoopbackHost(url.hostname) || url.username || url.password) throw new Error("Invalid FAST endpoint");
  const headers = Object.fromEntries(new Headers(init.headers).entries());
  return new Promise<Response>((resolve, reject) => {
    const req = request(url, { method: init.method, headers, signal: init.signal ?? undefined, setHost: false }, upstream => {
      const h = new Headers();
      for (let i = 0; i < upstream.rawHeaders.length; i += 2) {
        const name = upstream.rawHeaders[i], value = upstream.rawHeaders[i + 1];
        if (name !== undefined && value !== undefined) h.append(name, value);
      }
      const status = upstream.statusCode ?? 502;
      if ([204, 205, 304].includes(status)) { upstream.resume(); resolve(new Response(null, { status, headers: h })); return; }
      resolve(new Response(Readable.toWeb(upstream) as ReadableStream<Uint8Array>, { status, headers: h }));
    });
    req.on("error", reject);
    req.end(typeof init.body === "string" ? init.body : undefined);
  });
};

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
export function basicCodexRequest(value: unknown): { method: string; text?: string; mutation: boolean } | null {
  if (!record(value) || Object.keys(value).some(k => k !== "method" && k !== "params") ||
      typeof value.method !== "string" || !BASIC_RPC.has(value.method) || !record(value.params)) return null;
  const method = value.method, p = value.params;
  const only = (...keys: string[]) => Object.keys(p).every(k => keys.includes(k));
  const validId = (v: unknown) => typeof v === "string" && ID.test(v);
  const str = (v: unknown, max: number) => v === undefined || typeof v === "string" && v.length <= max;
  if (method === "thread/start" && (!only("model", "projectId", "developerInstructions") || !str(p.model, 200) ||
      p.projectId !== undefined && !validId(p.projectId) || !str(p.developerInstructions, 64000))) return null;
  if (method === "thread/read" && (!only("threadId", "includeTurns") || !validId(p.threadId) ||
      p.includeTurns !== undefined && typeof p.includeTurns !== "boolean")) return null;
  if (method === "thread/resume" && (!only("threadId") || !validId(p.threadId))) return null;
  if (method === "turn/interrupt" && (!only("threadId", "turnId") || !validId(p.threadId) || !validId(p.turnId))) return null;
  if (method === "thread/list" && (!only("limit", "cursor") || !str(p.cursor, 1024) ||
      p.limit !== undefined && (typeof p.limit !== "number" || !Number.isInteger(p.limit) || p.limit < 1 || p.limit > 100))) return null;
  if (method === "model/list" && (!only("limit", "cursor", "includeHidden") || !str(p.cursor, 1024) ||
      p.limit !== undefined && (typeof p.limit !== "number" || !Number.isInteger(p.limit) || p.limit < 1 || p.limit > 100) ||
      p.includeHidden !== undefined && typeof p.includeHidden !== "boolean")) return null;
  if (method === "account/rateLimits/read" && !only()) return null;
  if (method === "turn/start") {
    if (!only("threadId", "input", "clientUserMessageId", "model", "effort") || !validId(p.threadId) ||
        !validId(p.clientUserMessageId) || !str(p.model, 200) || !str(p.effort, 40) ||
        !Array.isArray(p.input) || p.input.length !== 1) return null;
    const item: unknown = p.input[0];
    if (!record(item) || Object.keys(item).some(k => k !== "type" && k !== "text") ||
        item.type !== "text" || typeof item.text !== "string" || !item.text.trim() || item.text.length > 64000) return null;
    return { method, text: item.text, mutation: true };
  }
  return { method, mutation: MUTATING_RPC.has(method) };
}

export function createFastUiGateway(env: NodeJS.ProcessEnv, auth: Pick<HomeAuth, "mode" | "check">, fetcher: typeof fetch = fastLoopbackFetch) {
  const key = randomBytes(32);
  const sign = (name: string, token: string, binding: string) =>
    createHmac("sha256", key).update(JSON.stringify([name, token, binding])).digest("base64url");
  const cookieName = (name: string) => COOKIE_PREFIX + name;
  const suffix = "; Path=" + FAST_UI_API + "/; Secure; HttpOnly; SameSite=Strict";
  function unwrap(name: string, wrapped: string | undefined, binding: string): string | null {
    const [token, sig, extra] = (wrapped ?? "").split(".");
    if (extra !== undefined || token === undefined || sig === undefined || !TOKEN.test(token) || !TOKEN.test(sig)) return null;
    return timingSafeEqual(Buffer.from(sig), Buffer.from(sign(name, token, binding))) ? token : null;
  }
  function projectCookie(raw: string, binding: string): string | null {
    const [pair = "", ...attributes] = raw.split(";");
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
    if (env.DEVMOTER_HOME_FAST_UI_EXPERIMENTAL !== "1" || env.DEVMOTER_HOME_FAST_FULL_URL) return fail(res, 404, "not-found");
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
    const stream = route === "/api/codex/events";
    const headers: Record<string, string> = { accept: stream ? "text/event-stream" : "application/json", host: origin.host, origin: origin.origin };
    if (upstreamCookies.length) headers.cookie = upstreamCookies.join("; ");
    let body: string | undefined;
    let guardedText: string | undefined;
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
        if (!record(data)) return fail(res, 400, "JSON object required");
        if (route === "/api/codex/rpc") {
          const rpc = basicCodexRequest(data);
          if (!rpc) return fail(res, 403, "Only basic Codex operations are available");
          guardedText = rpc.text;
          if (rpc.mutation) {
            const op = req.headers["x-pocket-operation-id"];
            if (typeof op !== "string" || !/^[A-Za-z0-9_.:-]{1,160}$/.test(op)) return fail(res, 400, "Operation ID required");
            if (rpc.method === "turn/start" && (data.params as Record<string, unknown>).clientUserMessageId !== op) return fail(res, 400, "Operation ID mismatch");
            headers["x-pocket-operation-id"] = op;
          }
        }
        if (route === "/api/codex/approval") {
          if (data.decision !== "decline" || Object.keys(data).some(k => k !== "id" && k !== "decision") ||
              !(typeof data.id === "number" && Number.isSafeInteger(data.id) || typeof data.id === "string" && data.id.length <= 128)) {
            return fail(res, 403, "Approval acceptance is host-only in basic mode");
          }
          const op = req.headers["x-pocket-operation-id"];
          if (typeof op !== "string" || !/^[A-Za-z0-9_.:-]{1,160}$/.test(op)) return fail(res, 400, "Operation ID required");
          headers["x-pocket-operation-id"] = op;
        }
      } catch { return fail(res, 400, "Invalid JSON"); }
      headers["content-type"] = "application/json";
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), stream ? 45_000 : 20_000);
    const close = () => controller.abort();
    res.once("close", close);
    try {
      // Recheck text on the server. Basic mode refuses warnings as well as
      // blocks; the host UI remains the path for reviewed overrides.
      if (guardedText !== undefined) {
        const guardHeaders: Record<string, string> = { ...headers, accept: "application/json" };
        delete guardHeaders["x-pocket-operation-id"];
        const guard = await fetcher(new URL("/api/safety/guard", base), {
          method: "POST", headers: guardHeaders, body: JSON.stringify({ task: guardedText }), signal: controller.signal, redirect: "manual"
        });
        const rawGuard = await readCapped(guard, 128 * 1024);
        if (!guard.ok || rawGuard === null || JSON.parse(rawGuard)?.decision !== "allow") return fail(res, 403, "FAST safety review requires host attention");
      }
      const before = await revalidateHomeSession(auth, req, session);
      if (before !== 200 || controller.signal.aborted) return fail(res, before === 200 ? 503 : before, "HOME session is no longer valid");
      const upstream = await fetcher(new URL(route, base), { method, headers, body, signal: controller.signal, redirect: "manual" });
      const after = await revalidateHomeSession(auth, req, session);
      if (after !== 200 || controller.signal.aborted) {
        await upstream.body?.cancel();
        return fail(res, after === 200 ? 503 : after, "HOME session is no longer valid");
      }
      if (stream && upstream.ok) {
        if (!upstream.body || !/^text\/event-stream(?:\s*;|$)/i.test(upstream.headers.get("content-type") ?? "")) {
          await upstream.body?.cancel(); return fail(res, 502, "Invalid FAST event stream");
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
      if (upstream.status >= 300 && upstream.status < 400 ||
          !/^application\/json(?:\s*;|$)/i.test(upstream.headers.get("content-type") ?? "")) {
        await upstream.body?.cancel();
        return fail(res, 502, "Unexpected FAST response");
      }
      const raw = await readCapped(upstream, MAX_RESPONSE);
      if (raw === null) return fail(res, 502, "FAST response too large");
      const finalCheck = await revalidateHomeSession(auth, req, session);
      if (finalCheck !== 200 || controller.signal.aborted) return fail(res, finalCheck === 200 ? 503 : finalCheck, "HOME session is no longer valid");
      const data: unknown = JSON.parse(raw);
      if (method === "POST" && AUTH_WRITES.has(route.slice("/api/".length)) && upstream.ok) {
        const projected = upstream.headers.getSetCookie().map(v => projectCookie(v, binding)).filter((v): v is string => v !== null);
        if (projected.length) res.setHeader("Set-Cookie", projected);
      }
      sendJson(res, upstream.status, data);
    } catch {
      if (!res.headersSent) fail(res, 502, "FAST unavailable");
      else if (!res.writableEnded) res.end();
    } finally {
      clearTimeout(timer);
      res.removeListener("close", close);
    }
  };
}
