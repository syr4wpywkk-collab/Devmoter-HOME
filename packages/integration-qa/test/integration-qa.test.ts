import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { auditIntegrationRepository } from "../src/static-audit.ts";
import { probeIntegrationModule, probeIntegrationModules, liveReportHasBlockingFailures } from "../src/live-probe.ts";
import { checkIntegrationMerge } from "../src/merge-check.ts";

const NOW = "2026-01-01T00:00:00.000Z";

function fixtureRoot(): string {
  const root = mkdtempSync(path.join(tmpdir(), "integration-qa-static-"));
  mkdirSync(path.join(root, "modules/fast"), { recursive: true });
  mkdirSync(path.join(root, "modules/wrapper/docs"), { recursive: true });
  writeFileSync(path.join(root, "modules/fast/package.json"), JSON.stringify({ version: "0.2.0" }));
  writeFileSync(path.join(root, "modules/wrapper/PROVENANCE.json"), JSON.stringify({
    schemaVersion: 1,
    module: "wrapper",
    origin: "first-party-in-tree",
    repository: "https://github.com/syr4wpywkk-collab/Devmoter-HOME.git",
    path: "modules/wrapper",
    upstreamSnapshot: null
  }));
  writeFileSync(path.join(root, "modules/wrapper/docs/OSS_LICENSES.md"), "# test fixture\n");
  writeFileSync(path.join(root, "modules/SOURCES.tsv"), [
    "module\trepository\tref\tcommit",
    "fast\thttps://example.invalid/fast\tmain\t0123456789abcdef0123456789abcdef01234567",
    "base\thttps://example.invalid/base\tmain\t1123456789abcdef0123456789abcdef01234567",
    "office\thttps://example.invalid/office\tmain\t2123456789abcdef0123456789abcdef01234567",
    "math-engine\thttps://example.invalid/math\tmain\t3123456789abcdef0123456789abcdef01234567",
    "security-agent\thttps://example.invalid/security\tmain\t4123456789abcdef0123456789abcdef01234567",
    "devagent\thttps://example.invalid/devagent\tmain\t5123456789abcdef0123456789abcdef01234567",
    ""
  ].join("\n"));
  return root;
}

function validFastManifest(): unknown {
  const endpoint = (pathName: string) => ({ path: pathName, methods: ["GET"], apiVersion: 1, auth: { scheme: "none" } });
  return {
    schemaVersion: 1,
    id: "fast",
    name: { ja: "FAST", en: "FAST" },
    version: "0.2.0",
    kind: "service",
    boundary: {
      process: "separate",
      inbound: "loopback",
      egress: "user-configured",
      authentication: ["own-session", "security-agent"],
      secrets: ["module-owned", "security-agent-broker"],
      telemetry: "disabled"
    },
    endpoints: {
      health: endpoint("/v1/integration/health"),
      readiness: endpoint("/v1/integration/readiness"),
      capabilities: endpoint("/v1/integration/capabilities")
    },
    api: [{ basePath: "/v1", major: 1, state: "current" }],
    capabilities: [
      { id: "workspace", status: "available" },
      { id: "ai-sessions", status: "available" },
      { id: "office", status: "not-integrated" }
    ],
    dependencies: [
      { module: "security-agent", version: "^0.2.0", optional: true, capabilities: ["countermeasures", "secrets", "logins"] },
      { module: "base", version: "^0.1.0", optional: true, capabilities: ["rest-api"] }
    ]
  };
}

test("static audit validates an adopted module manifest without inventing integration state", async () => {
  const root = fixtureRoot();
  writeFileSync(path.join(root, "modules/fast/devmoter.module.json"), JSON.stringify(validFastManifest(), null, 2));
  const report = await auditIntegrationRepository({ root, now: () => new Date(NOW) });
  const fast = report.modules.find((module) => module.id === "fast");
  assert.equal(fast?.manifest, "valid");
  assert.equal(fast?.consistent, true);
  assert.equal(report.counts.blocker, 0, JSON.stringify(report.issues, null, 2));
  assert.ok(report.counts.warning > 0, "missing adoption by the other modules remains explicitly visible");
  assert.ok(report.issues.some((issue) => issue.code === "manifest-missing" && issue.severity === "warning"));
});

test("architecture audit distinguishes a prepared integration CI template from an active workflow", async () => {
  const root = fixtureRoot();
  const workflow = "matrix:\n  os: [ubuntu-24.04, ubuntu-24.04-arm]\nsteps:\n  - run: npm run check\n";
  mkdirSync(path.join(root, "docs/qa"), { recursive: true });
  writeFileSync(path.join(root, "docs/qa/integration-ci-workflow.yml"), workflow);
  const prepared = await auditIntegrationRepository({ root });
  assert.equal(prepared.architecture.integrationCiTemplateConfigured, true);
  assert.equal(prepared.architecture.integrationCiActive, false);
  assert.ok(prepared.issues.some((item) => item.code === "arm64-integration-ci-inactive"));

  mkdirSync(path.join(root, ".github/workflows"), { recursive: true });
  writeFileSync(path.join(root, ".github/workflows/integration-qa.yml"), workflow);
  const active = await auditIntegrationRepository({ root });
  assert.equal(active.architecture.integrationCiActive, true);
  assert.equal(active.issues.some((item) => item.code === "arm64-integration-ci-inactive"), false);
});

test("static audit rejects endpoints advertised for unimplemented capabilities", async () => {
  const root = fixtureRoot();
  const manifest = validFastManifest() as { capabilities: { id: string; status: string; endpoints?: unknown[] }[] };
  manifest.capabilities.find((capability) => capability.id === "office")!.endpoints = [{ path: "/v1/office", methods: ["GET"], apiVersion: 1, auth: { scheme: "none" } }];
  writeFileSync(path.join(root, "modules/fast/devmoter.module.json"), JSON.stringify(manifest));
  const report = await auditIntegrationRepository({ root });
  assert.ok(report.issues.some((issue) => issue.code === "unimplemented-capability-endpoint" && issue.severity === "blocker"));
});

test("static audit makes missing and invalid adoption blocking only in enforcement mode", async () => {
  const root = fixtureRoot();
  writeFileSync(path.join(root, "modules/fast/devmoter.module.json"), JSON.stringify({ schemaVersion: 1, id: "fast" }));
  const lenient = await auditIntegrationRepository({ root });
  assert.equal(lenient.counts.blocker, 0);
  const strict = await auditIntegrationRepository({ root, requireManifests: true });
  assert.ok(strict.counts.blocker > 0);
  assert.ok(strict.issues.some((issue) => issue.code === "manifest-invalid" && issue.severity === "blocker"));
});

const token = "qa-live-service-token-0123456789";

function canonicalPayloads(id: string): Record<string, unknown> {
  const identity = { id, version: "1.0.0" };
  return {
    "/v1/integration/health": { schemaVersion: 1, module: identity, status: "pass", checkedAt: NOW },
    "/v1/integration/readiness": { schemaVersion: 1, module: identity, status: "ready", checkedAt: NOW, checks: [] },
    "/v1/integration/capabilities": { schemaVersion: 1, module: identity, generatedAt: NOW, capabilities: [{ id: "workspace", status: "available" }] },
    "/v1/integration/summary": { schemaVersion: 1, module: id, version: "1.0.0", state: "online", generatedAt: NOW, capabilities: [{ id: "workspace", status: "available" }] }
  };
}

async function startFixture(id: string, options: { malformed?: boolean; secretSummary?: boolean; authCount?: { value: number } } = {}): Promise<{ server: Server; url: string }> {
  const payloads = canonicalPayloads(id);
  if (options.secretSummary) (payloads["/v1/integration/summary"] as { apiKey?: string }).apiKey = "not-a-real-key-but-secret-shaped";
  const server = createServer((req, res) => {
    const pathname = new URL(req.url ?? "/", "http://fixture").pathname;
    if (pathname === "/v1/integration/capabilities" || pathname === "/v1/integration/summary") {
      if (req.headers.authorization !== `Bearer ${token}`) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { code: "unauthorized", message: "token required", retryable: false } }));
        return;
      }
      if (options.authCount) options.authCount.value += 1;
    }
    if (!(pathname in payloads)) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(options.malformed ? "not json" : JSON.stringify(payloads[pathname]));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  return { server, url: `http://127.0.0.1:${port}` };
}

const servers: Server[] = [];
after(() => {
  for (const server of servers) server.close();
});

test("live probe validates canonical endpoints and authentication separation", async () => {
  const fixture = await startFixture("fixture-a");
  servers.push(fixture.server);
  const withoutToken = await probeIntegrationModule({ id: "fixture-a", baseUrl: fixture.url });
  assert.equal(withoutToken.endpoints.health.state, "available");
  assert.equal(withoutToken.endpoints.readiness.state, "available");
  assert.equal(withoutToken.endpoints.capabilities.state, "auth-required");
  assert.equal(withoutToken.endpoints.summary.state, "auth-required");
  const withToken = await probeIntegrationModule({ id: "fixture-a", baseUrl: fixture.url, serviceToken: token });
  assert.equal(withToken.endpoints.capabilities.state, "available");
  assert.equal(withToken.endpoints.summary.state, "available");
});

test("live parallel probes demonstrate failure isolation when one module is stopped", async () => {
  const alive = await startFixture("fixture-alive");
  const stopped = await startFixture("fixture-stopped");
  servers.push(alive.server);
  await new Promise<void>((resolve) => stopped.server.close(() => resolve()));
  const report = await probeIntegrationModules([
    { id: "fixture-alive", baseUrl: alive.url, serviceToken: token },
    { id: "fixture-stopped", baseUrl: stopped.url, serviceToken: token }
  ]);
  assert.equal(report.failureIsolation, "demonstrated");
  assert.equal(report.modules.find((module) => module.id === "fixture-alive")?.endpoints.health.state, "available");
  assert.equal(report.modules.find((module) => module.id === "fixture-stopped")?.endpoints.health.state, "unavailable");
  assert.equal(liveReportHasBlockingFailures(report, false, true), false);
  assert.equal(liveReportHasBlockingFailures(report, true, true), true);
});

test("live probe rejects malformed JSON and secret-bearing payloads", async () => {
  const malformed = await startFixture("fixture-bad", { malformed: true });
  servers.push(malformed.server);
  const bad = await probeIntegrationModule({ id: "fixture-bad", baseUrl: malformed.url, serviceToken: token });
  assert.equal(bad.endpoints.health.state, "invalid");

  const leaking = await startFixture("fixture-leak", { secretSummary: true });
  servers.push(leaking.server);
  const leak = await probeIntegrationModule({ id: "fixture-leak", baseUrl: leaking.url, serviceToken: token });
  assert.equal(leak.endpoints.summary.state, "invalid");
  assert.ok(leak.endpoints.summary.issues.some((issue) => /secret/i.test(issue)));
});

test("live probes do not cache positive authentication decisions across concurrent requests", async () => {
  const authCount = { value: 0 };
  const fixture = await startFixture("fixture-auth", { authCount });
  servers.push(fixture.server);
  await Promise.all(Array.from({ length: 4 }, () => probeIntegrationModule({ id: "fixture-auth", baseUrl: fixture.url, serviceToken: token })));
  assert.equal(authCount.value, 8, "each capabilities and summary probe re-authenticates; no positive decision cache is used");
});

test("merge check assembles refs in a temporary worktree and reports conflicts truthfully", () => {
  const root = mkdtempSync(path.join(tmpdir(), "integration-qa-git-"));
  const run = (args: string[], cwd = root) => {
    const result = spawnSync("git", args, { cwd, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  };
  const output = (args: string[], cwd = root): string => {
    const result = spawnSync("git", args, { cwd, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return (result.stdout ?? "").trim();
  };

  writeFileSync(path.join(root, "base.txt"), "base\n");
  run(["init", "-q", "-b", "main"]);
  run(["config", "user.email", "qa@example.invalid"]);
  run(["config", "user.name", "QA"]);
  run(["add", "base.txt"]);
  run(["commit", "-qm", "base"]);
  const baseHead = output(["rev-parse", "HEAD"]);

  run(["checkout", "-qb", "one"]);
  writeFileSync(path.join(root, "one.txt"), "one\n");
  writeFileSync(path.join(root, "base.txt"), "one change\n");
  run(["add", "one.txt", "base.txt"]);
  run(["commit", "-qm", "one"]);

  run(["checkout", "-q", "main"]);
  run(["checkout", "-qb", "two"]);
  writeFileSync(path.join(root, "two.txt"), "two\n");
  run(["add", "two.txt"]);
  run(["commit", "-qm", "two"]);

  run(["checkout", "-q", "main"]);
  run(["checkout", "-qb", "conflicting"]);
  writeFileSync(path.join(root, "base.txt"), "conflict\n");
  run(["add", "base.txt"]);
  run(["commit", "-qm", "conflicting change"]);

  const success = checkIntegrationMerge({ repository: root, base: baseHead, refs: ["one", "two"] });
  assert.equal(success.ok, true);
  assert.deepEqual(success.steps.map((step) => step.status), ["merged", "merged"]);
  const failure = checkIntegrationMerge({ repository: root, base: baseHead, refs: ["one", "conflicting"] });
  assert.equal(failure.ok, false);
  assert.equal(failure.steps[1]?.status, "conflict");
  assert.ok(failure.steps[1]?.conflicts.includes("base.txt"));
});

test("live probes do not confuse an optional summary 404 with an offline module", async () => {
  const report = await probeIntegrationModules([{ id: "fixture-one", baseUrl: "http://127.0.0.1:1234", summaryExpected: false }, { id: "fixture-two", baseUrl: "http://127.0.0.1:1235", summaryExpected: false }], {
    fetcher: async (input) => {
      const url = new URL(String(input));
      const id = url.port === "1234" ? "fixture-one" : "fixture-two";
      if (url.pathname.endsWith("/summary")) return new Response(null, { status: 404 });
      return Response.json(canonicalPayloads(id)[url.pathname]);
    }
  });
  assert.equal(report.counts["not-declared"], 2);
  assert.equal(report.failureIsolation, "not-demonstrated");
  assert.equal(liveReportHasBlockingFailures(report, true, false), false);
});
test("static audit checks manifest-only dependency references", async () => {
  const root = fixtureRoot();
  const manifest = validFastManifest() as { dependencies: unknown[] };
  manifest.dependencies.push({ module: "missing-service", version: "^1.0.0" });
  writeFileSync(path.join(root, "modules/fast/devmoter.module.json"), JSON.stringify(manifest));
  const report = await auditIntegrationRepository({ root });
  assert.ok(report.issues.some(issue => issue.code === "dependency-unknown-module" && issue.severity === "blocker"));
});

test("a declared summary 404 is a blocking live failure", async () => {
  const report = await probeIntegrationModules([{ id: "fixture-one", baseUrl: "http://127.0.0.1:1234", summaryExpected: true }], {
    fetcher: async input => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/summary")) return new Response(null, { status: 404 });
      return Response.json(canonicalPayloads("fixture-one")[url.pathname]);
    }
  });
  assert.equal(report.modules[0]?.endpoints.summary.state, "unavailable");
  assert.equal(liveReportHasBlockingFailures(report, true, false), true);
});
test("canonical 503 readiness is distinct from a transport failure", async () => {
  const report = await probeIntegrationModules([{ id: "fixture-one", baseUrl: "http://127.0.0.1:1234", summaryExpected: false }], {
    fetcher: async input => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/readiness")) return Response.json({ schemaVersion: 1, module: { id: "fixture-one", version: "1.0.0" }, status: "not-ready", checkedAt: NOW, checks: [{ id: "engine", status: "fail", required: true }] }, { status: 503 });
      return Response.json(canonicalPayloads("fixture-one")[url.pathname]);
    }
  });
  assert.equal(report.modules[0]?.endpoints.readiness.state, "not-ready");
  assert.equal(liveReportHasBlockingFailures(report, true, false), true);
});
test("a failed streamed body does not discard other endpoint results", async () => {
  const report = await probeIntegrationModules([{ id: "fixture-one", baseUrl: "http://127.0.0.1:1234", summaryExpected: false }], {
    fetcher: async input => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/health")) return new Response(new ReadableStream({ start(controller) { controller.error(new Error("closed")); } }));
      return Response.json(canonicalPayloads("fixture-one")[url.pathname]);
    }
  });
  assert.equal(report.modules[0]?.endpoints.health.state, "error");
  assert.equal(report.modules[0]?.endpoints.capabilities.state, "available");
});

test("manifest-only dependency on a not-integrated capability is unavailable, not unknown", async () => {
  const root = fixtureRoot();
  const fast = validFastManifest() as { dependencies: { module: string; version: string; optional: boolean; capabilities: string[] }[] };
  fast.dependencies.find(dependency => dependency.module === "base")!.capabilities.push("test-unintegrated");
  const base = {
    ...(validFastManifest() as Record<string, unknown>),
    id: "base",
    version: "0.1.0",
    capabilities: [{ id: "rest-api", status: "available" }, { id: "admin-ui", status: "planned" }, { id: "test-unintegrated", status: "not-integrated" }],
    dependencies: [{ module: "security-agent", version: "^0.2.0", optional: true, capabilities: ["countermeasures"] }]
  };
  mkdirSync(path.join(root, "modules/base"), { recursive: true });
  writeFileSync(path.join(root, "modules/base/package.json"), JSON.stringify({ version: "0.1.0" }));
  writeFileSync(path.join(root, "modules/base/devmoter.module.json"), JSON.stringify(base));
  writeFileSync(path.join(root, "modules/fast/devmoter.module.json"), JSON.stringify(fast));
  const report = await auditIntegrationRepository({ root });
  assert.ok(report.issues.some(issue => issue.code === "dependency-unavailable-capability" && issue.message.includes("test-unintegrated") && issue.message.includes("not-integrated")));
});
