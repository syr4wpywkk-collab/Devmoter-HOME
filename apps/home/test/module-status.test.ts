import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ModuleDefinition } from "@devmoter/module-registry";
import { parseCargoWorkspaceVersion, resolveModuleStatus, type Fetcher } from "../server/module-status.ts";
import { parseMemAvailable, percent } from "../server/metrics.ts";

const root = mkdtempSync(path.join(tmpdir(), "home-status-"));
mkdirSync(path.join(root, "modules/svc"), { recursive: true });
writeFileSync(path.join(root, "modules/svc/package.json"), JSON.stringify({ version: "1.2.3" }));

const service: ModuleDefinition = {
  id: "svc",
  name: "Svc",
  nav: "development",
  icon: "code",
  description: { ja: "", en: "" },
  directory: "modules/svc",
  kind: "service",
  versionSource: { type: "package-json", file: "package.json" },
  health: { urlEnv: "SVC_URL", path: "/api/health", versionField: "version", openPath: "/" },
  capabilities: [],
  order: 1
};
const env = { SVC_URL: "http://127.0.0.1:1" };
const respond = (response: Response | Error): Fetcher => async () => {
  if (response instanceof Error) throw response;
  return response;
};
const refused = Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });

test("missing directory is Not Integrated", async () => {
  const r = await resolveModuleStatus({ ...service, directory: "modules/absent" }, { root, env });
  assert.equal(r.state, "not-integrated");
  assert.equal(r.reason, "not-in-checkout");
});

test("library and sources-only modules never report Running", async () => {
  assert.equal((await resolveModuleStatus({ ...service, kind: "library", health: undefined }, { root, env })).state, "unavailable");
  assert.equal((await resolveModuleStatus({ ...service, kind: "sources-only", health: undefined }, { root, env })).state, "not-integrated");
});

test("unconfigured and non-loopback endpoints", async () => {
  const unconfigured = await resolveModuleStatus(service, { root, env: {} });
  assert.deepEqual([unconfigured.state, unconfigured.reason, unconfigured.version], ["unavailable", "endpoint-not-configured", "1.2.3"]);
  let called = false;
  const remote = await resolveModuleStatus(service, { root, env: { SVC_URL: "http://203.0.113.5" }, fetch: async () => ((called = true), new Response()) });
  assert.deepEqual([remote.state, remote.reason], ["error", "endpoint-rejected"]);
  assert.equal(called, false);
});

test("health responses map to states", async () => {
  const healthy = await resolveModuleStatus(service, { root, env, fetch: respond(Response.json({ version: "2.0.0", secret: "x" })) });
  assert.deepEqual([healthy.state, healthy.version, healthy.openUrl], ["running", "2.0.0", "http://127.0.0.1:1/"]);
  assert.equal((await resolveModuleStatus(service, { root, env, fetch: respond(new Response("", { status: 401 })) })).reason, "auth-required");
  assert.equal((await resolveModuleStatus(service, { root, env, fetch: respond(new Response("", { status: 500 })) })).state, "error");
  assert.equal((await resolveModuleStatus(service, { root, env, fetch: respond(new Response("not json")) })).reason, "bad-response");
  const stopped = await resolveModuleStatus(service, { root, env, fetch: respond(refused) });
  assert.deepEqual([stopped.state, stopped.openUrl], ["stopped", null]);
  const timeout = Object.assign(new Error("t"), { name: "TimeoutError" });
  const dead = async () => false;
  assert.equal((await resolveModuleStatus(service, { root, env, fetch: respond(timeout), reachable: dead })).reason, "timeout");
  const slow = await resolveModuleStatus(service, { root, env, fetch: respond(timeout), reachable: async () => true });
  assert.deepEqual([slow.state, slow.reason, slow.version, slow.openUrl], ["running", "health-slow", "1.2.3", "http://127.0.0.1:1/"]);
});

test("modules without a UI get no Open link", async () => {
  const r = await resolveModuleStatus({ ...service, health: { urlEnv: "SVC_URL", path: "/v1/health" } }, { root, env, fetch: respond(Response.json({})) });
  assert.deepEqual([r.state, r.openUrl], ["running", null]);
});

test("oversized or malformed versions are not trusted", async () => {
  const big = await resolveModuleStatus(service, { root, env, fetch: respond(new Response("x".repeat(70 * 1024))) });
  assert.equal(big.state, "running");
  assert.equal(big.version, "1.2.3");
  const html = await resolveModuleStatus(service, { root, env, fetch: respond(Response.json({ version: "<img src=x>" })) });
  assert.equal(html.version, "1.2.3");
});

test("cargo workspace version and metric helpers", () => {
  assert.equal(parseCargoWorkspaceVersion('[package]\nversion = "9"\n[workspace.package]\nversion = "0.4.1"\n'), "0.4.1");
  assert.equal(parseCargoWorkspaceVersion("[package]\nversion = \"1\""), null);
  assert.equal(parseMemAvailable("MemTotal: 100 kB\nMemAvailable:   2048 kB\n"), 2048 * 1024);
  assert.equal(parseMemAvailable("MemTotal: 100 kB"), null);
  assert.equal(percent(1, 3), 33.3);
  assert.equal(percent(1, 0), 0);
});
