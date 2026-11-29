import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname, join, normalize } from "node:path";
import { DecisionValidationError } from "../../../packages/decision-engine/src/index.ts";
import { EXPORT_FORMATS, exportRecord } from "./export.ts";
import type { ExportFormat } from "./export.ts";
import { ProviderError } from "./providers/types.ts";
import type { DecisionService } from "./service.ts";

const MAX_BODY = 1024 * 1024;
const LOCAL_HOSTS = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/;
const STATUS: Record<string, number> = { auth: 502, rate_limit: 429, timeout: 504, invalid_request: 400, invalid_response: 502, refused: 502, network: 503, server: 502, budget: 402, policy: 403 };
const MIME: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".json": "application/json", ".png": "image/png" };

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function readBody(req: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > MAX_BODY) throw new HttpError(413, "request body too large");
    chunks.push(c as Buffer);
  }
  if (!size) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "body must be JSON");
  }
}

function send(res: ServerResponse, status: number, body: unknown, type = "application/json") {
  res.writeHead(status, { "content-type": type, "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" });
  res.end(typeof body === "string" ? body : JSON.stringify(body));
}

export type ServerOptions = { service: DecisionService; token?: string; staticDir?: string };

/** Localhost-only API. Requires the session token; API keys stay in this process and are never returned. */
export function createDecideServer(opts: ServerOptions) {
  const token = opts.token ?? randomBytes(24).toString("base64url");
  const svc = opts.service;
  const matches = (got: string) => {
    const a = Buffer.from(got);
    const b = Buffer.from(token);
    return a.length === b.length && timingSafeEqual(a, b);
  };
  const authorized = (req: IncomingMessage) => matches(String(req.headers["x-decide-token"] ?? ""));

  const routes: [string, RegExp, (m: RegExpMatchArray, body: any, url: URL, res: ServerResponse) => Promise<unknown> | unknown][] = [
    ["GET", /^\/api\/decide\/status$/, async () => ({ providers: svc.providerInfo(), settings: svc.settings, usage: svc.ledger.summary(), exportFormats: EXPORT_FORMATS })],
    ["PUT", /^\/api\/decide\/settings$/, (_m, b) => svc.updateSettings(b ?? {})],
    ["POST", /^\/api\/decide\/analyze$/, (_m, b) => svc.analyze(b.problem, b.focusCriterion)],
    ["POST", /^\/api\/decide\/evaluate$/, (_m, b) => svc.evaluate(b)],
    ["POST", /^\/api\/decide\/agent$/, (_m, b) => svc.agentDecide(b)],
    ["GET", /^\/api\/decide\/history$/, () => svc.history.list()],
    ["POST", /^\/api\/decide\/history$/, (_m, b) => svc.history.create(b)],
    ["GET", /^\/api\/decide\/history\/([0-9a-f-]{36})$/, (m) => svc.history.get(m[1]) ?? Promise.reject(new HttpError(404, "not found"))],
    ["PUT", /^\/api\/decide\/history\/([0-9a-f-]{36})$/, (m, b) => {
      const existing = svc.history.get(m[1]);
      if (!existing) throw new HttpError(404, "not found");
      const merged: Record<string, unknown> = { ...existing, ...b, id: existing.id, createdAt: existing.createdAt };
      for (const k of ["finalDecision", "outcome"]) if (merged[k] === null) delete merged[k];
      return svc.history.save(merged as never);
    }],
    ["GET", /^\/api\/decide\/history\/([0-9a-f-]{36})\/export$/, (m, _b, url, res) => {
      const rec = svc.history.get(m[1]);
      if (!rec) throw new HttpError(404, "not found");
      const format = (url.searchParams.get("format") ?? "md") as ExportFormat;
      if (!EXPORT_FORMATS.includes(format)) throw new HttpError(400, "unsupported export format");
      const out = exportRecord(rec, format);
      res.writeHead(200, { "content-type": out.type, "content-disposition": `attachment; filename="decision-${rec.id}.${out.ext}"`, "cache-control": "no-store" });
      res.end(out.body);
      return undefined;
    }],
  ];

  const serveStatic = (path: string, query: string | null, res: ServerResponse) => {
    if (!opts.staticDir) return false;
    const rel = normalize(path).replace(/^(\.\.[/\\])+/, "");
    let file = join(opts.staticDir, rel);
    if (!file.startsWith(opts.staticDir) || !existsSync(file) || rel === "/" || rel === "") file = join(opts.staticDir, "index.html");
    if (!existsSync(file)) return false;
    let body: string | Buffer = readFileSync(file);
    // The token is only handed to a page opened with the URL the CLI prints, so other local users cannot fetch it.
    if (file.endsWith("index.html") && query !== null && matches(query)) body = body.toString("utf8").replace("</head>", `<script>window.__DECIDE_TOKEN__=${JSON.stringify(token)}</script></head>`);
    res.writeHead(200, { "content-type": MIME[extname(file)] ?? "application/octet-stream", "x-content-type-options": "nosniff", "x-frame-options": "DENY" });
    res.end(body);
    return true;
  };

  const server = createServer(async (req, res) => {
    try {
      if (!LOCAL_HOSTS.test(String(req.headers.host ?? ""))) throw new HttpError(421, "host not allowed");
      const url = new URL(req.url ?? "/", "http://localhost");
      if (!url.pathname.startsWith("/api/")) {
        if (req.method === "GET" && serveStatic(url.pathname, url.searchParams.get("token"), res)) return;
        throw new HttpError(404, "not found");
      }
      if (url.pathname === "/api/health" && req.method === "GET") return send(res, 200, { ok: true, service: "devmoter-decide", version: "0.1.0" });
      if (!authorized(req)) throw new HttpError(401, "missing or invalid session token");
      for (const [method, re, handler] of routes) {
        const m = url.pathname.match(re);
        if (!m || method !== req.method) continue;
        const body = method === "GET" ? {} : await readBody(req);
        const out = await handler(m, body, url, res);
        if (out !== undefined) send(res, 200, out);
        return;
      }
      throw new HttpError(404, "not found");
    } catch (err) {
      if (res.headersSent) return res.end();
      if (err instanceof HttpError) return send(res, err.status, { error: err.message });
      if (err instanceof ProviderError) return send(res, STATUS[err.kind] ?? 502, { error: err.message, kind: err.kind });
      if (err instanceof DecisionValidationError) return send(res, 400, { error: err.message, issues: err.issues });
      return send(res, 500, { error: "internal error" });
    }
  });
  return { server, token };
}
