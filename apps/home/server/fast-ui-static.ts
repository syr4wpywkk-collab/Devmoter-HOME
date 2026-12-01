import { realpath, readFile } from "node:fs/promises";
import path from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { applySecurityHeaders, rejectForeignHost, sendJson } from "./http.ts";
import { createStaticHandler } from "./static.ts";
import { configuredOrigin } from "./fast-ui-gateway.ts";

export const FAST_UI_MOUNT = "/apps/fast/";
export function fastUiAssetPath(raw: string): string | null {
  const target = raw.split("?", 1)[0] ?? "";
  if (target === FAST_UI_MOUNT) return "/index.html";
  if (!target.startsWith(FAST_UI_MOUNT)) return null;
  const name = target.slice(FAST_UI_MOUNT.length);
  if (["index.html", "login.html", "login.js", "icon-192.png", "apple-touch-icon.png"].includes(name) ||
      /^assets\/[A-Za-z0-9_-][A-Za-z0-9_.-]*\.(?:js|css|svg|png|woff2|woff|ttf)$/.test(name)) return "/" + name;
  return null;
}
export function createFastUiStatic(root: string, env: NodeJS.ProcessEnv, allowedHosts?: ReadonlySet<string>) {
  const dir = path.resolve(root, "modules/fast/dist-home");
  const serve = createStaticHandler(dir, { allowedHosts, inlineStyles: true });
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    applySecurityHeaders(res, { csp: true });
    if (rejectForeignHost(req, res, allowedHosts)) return;
    const origin = configuredOrigin(env.DEVMOTER_HOME_FAST_UI_ORIGIN);
    if (env.DEVMOTER_HOME_FAST_UI_EXPERIMENTAL !== "1" || !origin || req.headers.host !== origin.host) {
      return sendJson(res, 404, { error: "FAST basic UI is disabled" });
    }
    const asset = fastUiAssetPath(req.url ?? "");
    if (!asset) return sendJson(res, 404, { error: "not-found" });
    try {
      const resolved = await realpath(dir);
      const marker = JSON.parse(await readFile(path.join(resolved, "build.json"), "utf8")) as { mount?: unknown; experimental?: unknown };
      if (marker.mount !== FAST_UI_MOUNT || marker.experimental !== true) throw new Error("invalid mounted bundle");
      const file = await realpath(path.join(resolved, asset));
      if (!file.startsWith(resolved + path.sep)) return sendJson(res, 404, { error: "not-found" });
    } catch { return sendJson(res, 503, { error: "FAST mounted bundle is missing; build:home is required" }); }
    const original = req.url;
    req.url = asset;
    try { await serve(req, res); }
    finally { req.url = original; }
  };
}
