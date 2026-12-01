import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, request, type Server } from "node:http";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { builtinModules, createModuleRegistry } from "@devmoter/module-registry";
import { isHomeOverview } from "../src/services/home-api.ts";
import { createHomeApi } from "../server/api.ts";
import { createStaticHandler } from "../server/static.ts";

const root = mkdtempSync(path.join(tmpdir(), "home-api-"));
for (const dir of ["fast", "base", "office", "math-engine", "security-agent", "wrapper"]) mkdirSync(path.join(root, "modules", dir), { recursive: true });
const dist = path.join(root, "dist");
mkdirSync(path.join(dist, "assets"), { recursive: true });
writeFileSync(path.join(dist, "index.html"), "<!doctype html>home");
writeFileSync(path.join(dist, "recovery.html"), "<!doctype html>recovery");
writeFileSync(path.join(root, "secret.txt"), "top secret");

const api = createHomeApi({
  root,
  version: "0.1.0",
  registry: createModuleRegistry(builtinModules),
  env: { DEVMOTER_HOME_FAST_URL: "http://127.0.0.1:9", OPENAI_API_KEY: "sk-should-never-appear" },
  bind: { host: "127.0.0.1", port: 0 },
  fetch: async () => {
    throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
  }
});
const serveStatic = createStaticHandler(dist);
const server: Server = createServer((req, res) => {
  void api.handle(req, res).then((handled) => (handled ? undefined : serveStatic(req, res)));
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = (server.address() as { port: number }).port;
after(() => server.close());

function call(method: string, pathname: string, host = `127.0.0.1:${port}`) {
  return new Promise<{ status: number; headers: Record<string, unknown>; body: string }>((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, method, path: pathname, headers: { host } }, (res) => {
      let body = "";
      res.on("data", (chunk) => (body += chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

test("overview reports honest states and no secrets", async () => {
  const res = await call("GET", "/api/home/v1/overview");
  assert.equal(res.status, 200);
  assert.ok(!res.body.includes("sk-should-never-appear"));
  const overview = JSON.parse(res.body) as unknown;
  assert.ok(isHomeOverview(overview));
  const states = Object.fromEntries(overview.modules.map((m) => [m.id, m.state]));
  assert.deepEqual(states, {
    fast: "stopped",
    devagent: "not-integrated",
    base: "unavailable",
    office: "unavailable",
    "math-engine": "unavailable",
    "security-agent": "unavailable",
    wrapper: "unavailable"
  });
  assert.equal(overview.security.agent, "not-connected");
  assert.equal(overview.security.assessment, "unknown");
  assert.equal(overview.home.telemetry, "disabled");
  assert.equal(overview.home.bind.loopbackOnly, true);
});

test("API is read-only", async () => {
  for (const method of ["POST", "PUT", "DELETE", "PATCH"]) {
    const res = await call(method, "/api/home/v1/overview");
    assert.equal(res.status, 405, method);
  }
  assert.equal((await call("GET", "/api/home/v1/exec")).status, 404);
});

test("foreign Host headers are refused", async () => {
  assert.equal((await call("GET", "/api/home/v1/health", "attacker.example")).status, 421);
  assert.equal((await call("GET", "/", "attacker.example")).status, 421);
});

test("static files: CSP, recovery route and no traversal", async () => {
  const index = await call("GET", "/");
  assert.equal(index.status, 200);
  assert.match(String(index.headers["content-security-policy"]), /default-src 'self'/);
  assert.equal(index.headers["x-frame-options"], "DENY");
  assert.equal((await call("GET", "/recovery")).body, "<!doctype html>recovery");
  assert.equal((await call("GET", "/../secret.txt")).status, 404);
  assert.equal((await call("GET", "/%2e%2e/secret.txt")).status, 404);
  assert.equal((await call("GET", "/server.mjs")).status, 404);
});

test("FAST workspace is not exposed in auth-off mode or via arbitrary operations", async () => {
  const route = "/api/home/v1/workspaces/fast/sessions";
  assert.equal((await call("GET", route)).status, 401);
  assert.equal((await call("POST", route)).status, 405);
  assert.equal((await call("GET", route, "attacker.example")).status, 421);
  assert.equal((await call("GET", "/api/home/v1/workspaces/fast/exec")).status, 404);
});
