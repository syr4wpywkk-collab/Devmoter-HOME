import { createReadStream } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { applySecurityHeaders, CONTENT_SECURITY_POLICY, rejectForeignHost, sendJson } from "./http.ts";

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
  ".txt": "text/plain; charset=utf-8"
};

/** Serves the built UI from distDir only; unknown extensions and paths outside distDir are refused. */
export function createStaticHandler(distDir: string, options: { allowedHosts?: ReadonlySet<string>; inlineStyles?: boolean; agentMount?: boolean } = {}) {
  const root = path.resolve(distDir);
  return async function serveStatic(req: IncomingMessage, res: ServerResponse): Promise<void> {
    applySecurityHeaders(res, { csp: true });
    if (options.inlineStyles) res.setHeader("Content-Security-Policy", CONTENT_SECURITY_POLICY.replace("style-src 'self'", "style-src 'self' 'unsafe-inline'"));
    if (rejectForeignHost(req, res, options.allowedHosts)) return;
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.setHeader("Allow", "GET, HEAD");
      sendJson(res, 405, { error: "method-not-allowed" });
      return;
    }
    let pathname: string;
    try {
      pathname = decodeURIComponent(new URL(req.url ?? "/", "http://localhost").pathname);
    } catch {
      sendJson(res, 400, { error: "bad-path" });
      return;
    }
    if (pathname.includes("\0")) {
      sendJson(res, 400, { error: "bad-path" });
      return;
    }
    if (options.agentMount) {
      const mount = "/apps/agent/";
      if (!pathname.startsWith(mount)) return sendJson(res, 404, { error: "not-found" });
      const relative = pathname.slice(mount.length);
      if (relative !== "" && relative !== "index.html" && relative !== "icon.svg" &&
          relative !== "manifest.webmanifest" && !/^assets\/[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(relative)) {
        return sendJson(res, 404, { error: "not-found" });
      }
      res.setHeader("Content-Security-Policy", CONTENT_SECURITY_POLICY.replace("style-src 'self'", "style-src 'self' 'unsafe-inline'"));
      pathname = "/" + relative;
    }
    if (pathname === "/" || pathname === "") pathname = "/index.html";
    if (pathname === "/recovery" || pathname === "/recovery/") pathname = "/recovery.html";
    const file = path.resolve(root, `.${pathname}`);
    const type = TYPES[path.extname(file)];
    if (!file.startsWith(root + path.sep) || !type) {
      sendJson(res, 404, { error: "not-found" });
      return;
    }
    try {
      if (options.agentMount && !(await realpath(file)).startsWith((await realpath(root)) + path.sep)) {
        return sendJson(res, 404, { error: "not-found" });
      }
      const info = await stat(file);
      if (!info.isFile()) throw new Error("not a file");
      res.statusCode = 200;
      res.setHeader("Content-Type", type);
      res.setHeader("Content-Length", info.size);
      res.setHeader("Cache-Control", pathname.startsWith("/assets/") ? "public, max-age=31536000, immutable" : "no-cache");
      if (req.method === "HEAD") {
        res.end();
        return;
      }
      const stream = createReadStream(file);
      stream.on("error", () => res.destroy());
      stream.pipe(res);
    } catch {
      sendJson(res, 404, { error: "not-found" });
    }
  };
}
