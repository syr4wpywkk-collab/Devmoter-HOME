// Standalone loopback developer preview; intentionally absent from production
// routes, systemd, package scripts and Vite's production entry points.
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { AntigravityBridge } from "../../server/antigravity-bridge.mjs";
import { FixtureTransport } from "./fixture-transport.mjs";
import { MODELS } from "./history.mjs";

let bridge = null;
let busy = false;
const assets = new Map([
  ["/", ["index.html", "text/html; charset=utf-8"]],
  ["/preview.mjs", ["preview.mjs", "text/javascript; charset=utf-8"]],
  ["/history.mjs", ["history.mjs", "text/javascript; charset=utf-8"]]
]);
function json(res, status, body) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}
async function input(req) {
  let length = 0;
  const chunks = [];
  for await (const chunk of req) {
    length += chunk.length;
    if (length > 1024) throw new Error("Input too large");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
}
const server = createServer(async (req, res) => {
  const address = server.address();
  const host = "127.0.0.1:" + address.port;
  res.setHeader("cache-control", "no-store");
  res.setHeader("x-content-type-options", "nosniff");
  res.setHeader("content-security-policy", "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
  if (req.headers.host !== host ||
      (req.headers.origin && req.headers.origin !== "http://" + host) ||
      req.headers["sec-fetch-site"] === "cross-site") {
    return json(res, 403, { error: "Local preview only" });
  }
  try {
    if (req.method === "GET" && assets.has(req.url)) {
      const [name, type] = assets.get(req.url);
      const data = await readFile(new URL(name, import.meta.url));
      res.writeHead(200, { "content-type": type });
      return res.end(data);
    }
    if (req.method === "GET" && req.url === "/fixture/state") {
      return json(res, 200, { snapshot: bridge?.snapshot() ?? null });
    }
    if (req.method !== "POST" || req.headers.origin !== "http://" + host ||
        req.headers["content-type"] !== "application/json") {
      return json(res, 404, { error: "Unavailable" });
    }
    if (req.url === "/fixture/stop") {
      await input(req);
      return json(res, 200, { snapshot: await bridge?.interrupt() ?? null });
    }
    if (req.url !== "/fixture/send") return json(res, 404, { error: "Unavailable" });
    if (busy) return json(res, 409, { error: "Fixture busy" });
    busy = true;
    try {
      const { model } = await input(req);
      if (!MODELS.some(item => item.id === model)) return json(res, 400, { error: "Unknown fixture model" });
      bridge?.close();
      bridge = new AntigravityBridge({ adapter: new FixtureTransport(model) });
      await bridge.start({ cwd: "/fixture-only" });
      // The browser's entered text remains in the browser. Only a fixed
      // synthetic prompt traverses the actual bridge.
      return json(res, 200, { snapshot: await bridge.send("Synthetic preview prompt") });
    } finally { busy = false; }
  } catch {
    if (!res.headersSent) json(res, 400, { error: "Fixture request failed" });
    else res.end();
  }
});
server.requestTimeout = 5000;
server.headersTimeout = 5000;
server.listen(0, "127.0.0.1", () => {
  console.log("Offline Antigravity UI fixture: http://127.0.0.1:" + server.address().port);
});
function shutdown() {
  bridge?.close();
  server.close();
}
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
