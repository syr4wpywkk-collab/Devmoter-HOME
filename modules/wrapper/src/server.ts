import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { FRAMEWORKS, REJECTED_CANDIDATES, GENERATION_MODES, IMPLEMENTED_MODES, type ApplicationManifest } from "../../../packages/wrapper-contracts/src/index.ts";
import { WrapperService, RefusedError } from "./service.ts";
import { InputError, parseCreateAppInput } from "./input.ts";
import { TEMPLATES } from "./templates/catalog.ts";
import { CRITERIA, DEFAULT_WEIGHTS, type Weights } from "./architecture/engine.ts";
import { SECURITY_MECHANISMS } from "./security/scan.ts";
import { IPA_BUILD_TARGETS } from "./ios/build-targets.ts";
import { resolveInside } from "./fs-util.ts";
import { parseOrigin } from "../../../packages/wrapper-contracts/src/index.ts";

const MAX_BODY = 256 * 1024;
const UI_MIME: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".json": "application/json", ".woff2": "font/woff2", ".png": "image/png" };
const UI_CSP = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-src http://127.0.0.1:* http://localhost:*; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'self'";

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function json(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" });
  res.end(JSON.stringify(body));
}

function readBody(req: http.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const type = String(req.headers["content-type"] ?? "");
    if (!type.startsWith("application/json")) return reject(new HttpError(415, "JSON body required"));
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY) { reject(new HttpError(413, "body too large")); req.destroy(); } else chunks.push(chunk);
    });
    req.on("end", () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}")); } catch { reject(new HttpError(400, "invalid JSON")); }
    });
    req.on("error", reject);
  });
}

function parseWeights(raw: unknown): Weights {
  const weights = { ...DEFAULT_WEIGHTS };
  if (raw && typeof raw === "object") {
    for (const c of CRITERIA) {
      const v = (raw as Record<string, unknown>)[c.id];
      if (typeof v === "number" && v >= 0 && v <= 5) weights[c.id] = v;
    }
  }
  return weights;
}

export interface WrapperServer {
  server: http.Server;
  csrfToken: string;
  url: string;
}

/**
 * Wrapper's local control API and UI. Loopback only, Host header pinned (DNS
 * rebinding), every state change needs the per-process CSRF token and a
 * same-origin request, so a page in a generated app's WebView cannot drive it.
 */
export function createWrapperServer(service: WrapperService): WrapperServer {
  const { host, port, uiDist } = service.config;
  const csrfToken = randomBytes(32).toString("hex");
  const allowedHosts = new Set([`${host}:${port}`, `localhost:${port}`]);

  const guard = (req: http.IncomingMessage) => {
    if (!allowedHosts.has(String(req.headers.host))) throw new HttpError(421, "unexpected Host header");
    const site = req.headers["sec-fetch-site"];
    const origin = req.headers.origin;
    if (origin && !allowedHosts.has(origin.replace(/^http:\/\//, ""))) throw new HttpError(403, "cross-origin request refused");
    if (req.method !== "GET" && req.method !== "HEAD") {
      if (site && site !== "same-origin") throw new HttpError(403, "cross-site request refused");
      const token = String(req.headers["x-csrf-token"] ?? "");
      const a = Buffer.from(token);
      const b = Buffer.from(csrfToken);
      if (a.length !== b.length || !timingSafeEqual(a, b)) throw new HttpError(403, "missing or invalid CSRF token");
    } else if (site && site !== "same-origin" && site !== "none") {
      throw new HttpError(403, "cross-site request refused");
    }
  };

  async function api(req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<void> {
    const parts = url.pathname.split("/").filter(Boolean).slice(1);
    const method = req.method ?? "GET";
    const [a, id, action] = parts;
    if (method === "GET" && a === "bootstrap") {
      return json(res, 200, { csrfToken, version: "0.1.0", modes: GENERATION_MODES, implementedModes: IMPLEMENTED_MODES, criteria: CRITERIA, defaultWeights: DEFAULT_WEIGHTS, settings: { host, port, dataDir: service.config.dataDir, appPortRange: service.config.appPortRange, maxBuildsKept: service.config.maxBuildsKept, exposure: "loopback", externalPublication: "not available" } });
    }
    if (method === "GET" && a === "overview") return json(res, 200, service.overview());
    if (method === "GET" && a === "host") return json(res, 200, service.host());
    if (method === "GET" && a === "templates") return json(res, 200, TEMPLATES);
    if (method === "GET" && a === "ios-build-targets") return json(res, 200, IPA_BUILD_TARGETS.map(({ id: targetId, label, instructions, configEnv }) => ({ id: targetId, label, instructions, configured: configEnv.every((k) => Boolean(process.env[k])), configEnv })));
    if (method === "GET" && a === "frameworks") return json(res, 200, { allowlist: FRAMEWORKS, rejected: REJECTED_CANDIDATES });
    if (method === "GET" && a === "activity") return json(res, 200, service.activity.list(Math.min(500, Number(url.searchParams.get("limit") ?? 200)), url.searchParams.get("app") ?? undefined));
    if (method === "GET" && a === "security") {
      const apps = service.listApps();
      return json(res, 200, {
        mechanisms: SECURITY_MECHANISMS,
        sandbox: service.host().sandbox,
        securityAgent: { connected: false, reason: "modules/security-agent は取り込み済みだが、HOME に実行時 API がまだない。Wrapper 内蔵の検査で代替している" },
        apps: apps.map((x) => ({ id: x.id, name: x.name, status: x.status, quarantine: x.quarantine, findings: x.builds[0]?.findings ?? [], pendingEscalations: x.pendingEscalations }))
      });
    }
    if (method === "POST" && a === "analyze") {
      const body = (await readBody(req)) as { url?: unknown; allowPrivateNetwork?: unknown };
      const target = typeof body.url === "string" ? parseOrigin(body.url.trim()) : null;
      if (!target) throw new HttpError(400, "http(s) の URL を入力してください");
      return json(res, 200, await service.analyze(target.toString(), body.allowPrivateNetwork === true));
    }
    if (method === "POST" && a === "architecture") {
      const body = (await readBody(req)) as Record<string, unknown>;
      const input = parseCreateAppInput({ name: "preview", ...body });
      const frame = body.frameAllowed === true ? true : body.frameAllowed === false ? false : null;
      return json(res, 200, service.architecture(input, frame, parseWeights(body.weights)));
    }
    if (a === "exports" && id && method === "GET") {
      const file = service.exportFile(id);
      res.writeHead(200, { "content-type": id.endsWith(".apk") ? "application/vnd.android.package-archive" : "application/gzip", "content-disposition": `attachment; filename="${id}"`, "cache-control": "no-store" });
      fs.createReadStream(file).pipe(res);
      return;
    }
    if (a !== "apps") throw new HttpError(404, "not found");
    if (!id) {
      if (method === "GET") return json(res, 200, service.listApps());
      if (method === "POST") return json(res, 201, await service.createApp(await readBody(req)));
      throw new HttpError(405, "method not allowed");
    }
    if (!action) {
      if (method === "GET") return json(res, 200, service.getApp(id));
      if (method === "DELETE") {
        const body = (await readBody(req)) as { confirm?: unknown; deleteData?: unknown };
        return json(res, 200, await service.deleteApp(id, String(body.confirm ?? ""), body.deleteData === true));
      }
      throw new HttpError(405, "method not allowed");
    }
    if (method === "GET") {
      if (action === "logs") return json(res, 200, service.logs(id));
      if (action === "source") return json(res, 200, service.sourceFiles(id));
      if (action === "activity") return json(res, 200, service.activity.list(200, id));
      throw new HttpError(404, "not found");
    }
    if (method === "PUT" && action === "manifest") return json(res, 200, service.updateManifest(id, (await readBody(req)) as ApplicationManifest));
    if (method !== "POST") throw new HttpError(405, "method not allowed");
    const body = req.headers["content-type"] ? ((await readBody(req)) as Record<string, unknown>) : {};
    switch (action) {
      case "approve": return json(res, 200, service.approve(id, String(body.hash ?? "")));
      case "build": return json(res, 200, await service.build(id));
      case "rollback": return json(res, 200, service.rollback(id, String(body.buildId ?? "")));
      case "start": return json(res, 200, await service.start(id));
      case "stop": return json(res, 200, await service.stop(id));
      case "restart": return json(res, 200, await service.restart(id));
      case "quarantine": return json(res, 200, await service.quarantine(id, String(body.reason ?? "")));
      case "release": return json(res, 200, service.release(id));
      case "export": { const r = service.exportSource(id); return json(res, 200, { name: r.name, bytes: r.bytes, files: r.files }); }
      case "backup": { const r = service.backup(id); return json(res, 200, { name: r.name, bytes: r.bytes }); }
      case "apk": return json(res, 200, await service.buildApk(id));
      case "ios": return json(res, 200, service.exportIos(id));
      default: throw new HttpError(404, "not found");
    }
  }

  function serveUi(res: http.ServerResponse, pathname: string): void {
    const headers = { "content-security-policy": UI_CSP, "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", "x-frame-options": "SAMEORIGIN" };
    let file: string;
    try {
      file = resolveInside(uiDist, `.${decodeURIComponent(pathname)}`);
    } catch {
      file = path.join(uiDist, "index.html");
    }
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) file = path.join(uiDist, "index.html");
    if (!fs.existsSync(file)) {
      res.writeHead(503, { ...headers, "content-type": "text/plain; charset=utf-8" });
      res.end("Wrapper UI is not built. Run: npm --prefix apps/wrapper run build");
      return;
    }
    res.writeHead(200, { ...headers, "content-type": UI_MIME[path.extname(file)] ?? "application/octet-stream" });
    fs.createReadStream(file).pipe(res);
  }

  const server = http.createServer(async (req, res) => {
    try {
      guard(req);
      const url = new URL(req.url ?? "/", `http://${host}:${port}`);
      if (url.pathname.startsWith("/api/")) return await api(req, res, url);
      if (req.method !== "GET" && req.method !== "HEAD") throw new HttpError(405, "method not allowed");
      return serveUi(res, url.pathname);
    } catch (error) {
      if (error instanceof HttpError || error instanceof RefusedError) return json(res, error.status, { error: error.message });
      if (error instanceof InputError) return json(res, 400, { error: "入力に問題があります", issues: error.issues });
      console.error(error);
      return json(res, 500, { error: "internal error" });
    }
  });
  return { server, csrfToken, url: `http://${host}:${port}/` };
}
