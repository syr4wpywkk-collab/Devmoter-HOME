import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import http from "node:http";
import { chmod, mkdtemp, rm, writeFile, access } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const password = "home-integration-test-password-1234";
const basic = `Basic ${Buffer.from(`devmoter:${password}`).toString("base64")}`;
const homeToken = "home-service-token-for-integration-test";

async function freePort() {
  const probe = createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const port = probe.address().port;
  await new Promise((resolve, reject) => probe.close(error => error ? reject(error) : resolve()));
  return port;
}

async function waitForReady(child, timeoutMs = 30000) {
  let output = "";
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`FAST did not become ready: ${output}`)), timeoutMs);
    const onData = chunk => {
      output += chunk.toString();
      if (output.includes("DevMoter FAST:")) {
        clearTimeout(timer);
        child.stdout.off("data", onData);
        resolve();
      }
    };
    child.stdout.on("data", onData);
    child.once("exit", code => {
      clearTimeout(timer);
      reject(new Error(`FAST exited early with code ${code}: ${output}`));
    });
  });
}

async function stopChild(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  child.kill("SIGTERM");
  await Promise.race([exited, new Promise(resolve => setTimeout(resolve, 2000))]);
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
}

test("GET /api/home/summary authorizes service:home through Security Agent without launching AI backends", async t => {
  const home = await mkdtemp(join(tmpdir(), "devmoter-home-integration-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const fastPort = await freePort();
  const agentPort = await freePort();
  const origin = `http://127.0.0.1:${fastPort}`;
  const agentChecks = [];
  const agent = http.createServer((req, res) => {
    const target = new URL(req.url, "http://agent");
    if (target.pathname === "/v1/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, version: "0.2.0" }));
      return;
    }
    agentChecks.push({ principal: target.searchParams.get("principal"), op: target.searchParams.get("op"), authorization: req.headers.authorization });
    if (req.headers.authorization === `Bearer ${homeToken}` && target.searchParams.get("principal") === "service:home") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ allowed: true }));
      return;
    }
    res.writeHead(403, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "other-principal" }));
  });
  await new Promise(resolve => agent.listen(agentPort, "127.0.0.1", resolve));
  t.after(() => agent.close());

  const codexMarker = join(home, "codex-started");
  const fakeCodex = join(home, "fake-codex");
  await writeFile(fakeCodex, `#!/bin/sh\necho started > ${JSON.stringify(codexMarker)}\nexit 1\n`);
  await chmod(fakeCodex, 0o755);

  const child = spawn(process.execPath, ["server.mjs"], {
    cwd: repoRoot,
    env: {
      ...process.env,
      HOME: home,
      POCKET_HOST: "127.0.0.1",
      POCKET_PORT: String(fastPort),
      CODEX_BIN: fakeCodex,
      DEVIN_BIN: "__devmoter_test_devin_not_started__",
      OPENCODE_URL: "http://127.0.0.1:1",
      DEVMOTER_AUTH_PASSWORD: password,
      DEVMOTER_SECURITY_AGENT_URL: `http://127.0.0.1:${agentPort}`,
      DEVMOTER_SECURITY_AGENT_TOKEN: "fast-service-token"
    },
    stdio: ["ignore", "pipe", "pipe"]
  });

  try {
    await waitForReady(child);

    assert.equal((await fetch(`${origin}/api/home/summary`)).status, 401);
    const invalid = await fetch(`${origin}/api/home/summary`, { headers: { authorization: "Bearer invalid-service-token" } });
    assert.equal(invalid.status, 401);

    const response = await fetch(`${origin}/api/home/summary`, { headers: { authorization: `Bearer ${homeToken}` } });
    assert.equal(response.status, 200);
    const summary = await response.json();
    assert.equal(summary.module, "fast");
    assert.equal(summary.state, "degraded");
    assert.equal(summary.backends.codex.online, false);
    assert.equal(summary.backends.devin.online, false);
    assert.equal(summary.auth.summary.servicePrincipal, "service:home");
    assert(summary.capabilities.some(item => item.id === "home-summary" && item.status === "available"));
    const serialized = JSON.stringify(summary);
    for (const forbidden of ["fast-service-token", homeToken, password, '"bin"', '"cwd"', "secretRef", "brokerLeaseId"]) {
      assert.equal(serialized.includes(forbidden), false, `leaked ${forbidden}`);
    }
    assert(agentChecks.some(check => check.principal === "service:home" && check.op === "read" && check.authorization === `Bearer ${homeToken}`));

    const ownerResponse = await fetch(`${origin}/api/home/summary`, { headers: { authorization: basic } });
    assert.equal(ownerResponse.status, 200);

    const publicHealth = await fetch(`${origin}/v1/integration/health`);
    assert.equal(publicHealth.status, 200);
    const health = await publicHealth.json();
    assert.equal(health.schemaVersion, 1);
    assert.deepEqual(health.module, { id: "fast", version: "0.2.0" });
    assert.equal(health.status, "pass");
    assert.equal(typeof health.checkedAt, "string");

    const publicReadiness = await fetch(`${origin}/v1/integration/readiness`);
    assert.equal(publicReadiness.status, 200);
    const readiness = await publicReadiness.json();
    assert.equal(readiness.schemaVersion, 1);
    assert.equal(readiness.status, "ready");
    assert(readiness.checks.some(check => check.id === "configuration" && check.required === true && check.status === "pass"));
    assert(readiness.checks.some(check => check.id === "security-agent" && check.dependency === "security-agent"));
    assert.equal(JSON.stringify(readiness).includes(password), false);

    const methodDenied = await fetch(`${origin}/v1/integration/health`, { method: "POST" });
    assert.equal(methodDenied.status, 405);
    assert.equal((await methodDenied.json()).error.code, "method_not_allowed");
    const unknown = await fetch(`${origin}/v1/integration/unknown`);
    assert.equal(unknown.status, 404);
    assert.equal((await unknown.json()).error.code, "not_found");

    const unauthenticatedCapabilities = await fetch(`${origin}/v1/integration/capabilities`);
    assert.equal(unauthenticatedCapabilities.status, 401);
    assert.equal((await unauthenticatedCapabilities.json()).error.code, "unauthorized");
    const invalidCanonical = await fetch(`${origin}/v1/integration/summary`, { headers: { authorization: "Bearer invalid-service-token" } });
    assert.equal(invalidCanonical.status, 401);
    assert.equal((await invalidCanonical.json()).error.code, "unauthorized");

    const machineHeaders = { authorization: `Bearer ${homeToken}` };
    const capabilityResponse = await fetch(`${origin}/v1/integration/capabilities`, { headers: machineHeaders });
    assert.equal(capabilityResponse.status, 200);
    const capabilities = await capabilityResponse.json();
    assert.equal(capabilities.schemaVersion, 1);
    assert(capabilities.capabilities.some(item => item.id === "home-summary" && item.status === "available"));
    assert.equal(capabilities.capabilities.find(item => item.id === "devagent-task-handoff")?.status, "not-integrated");
    assert.equal(capabilities.capabilities.find(item => item.id === "home-control")?.status, "not-integrated");
    assert(capabilities.capabilities.every(item => item.status !== "not-integrated" || !item.endpoints), "unimplemented capabilities must not advertise callable endpoints");

    const canonicalResponse = await fetch(`${origin}/v1/integration/summary`, { headers: machineHeaders });
    assert.equal(canonicalResponse.status, 200);
    const canonical = await canonicalResponse.json();
    assert.equal(canonical.schemaVersion, 1);
    assert.equal(canonical.module, "fast");
    assert.equal(canonical.version, "0.2.0");
    assert.equal(typeof canonical.generatedAt, "string");
    assert(Number.isNaN(Number(canonical.generatedAt)), "canonical generatedAt is ISO time, not epoch milliseconds");
    assert.equal(typeof canonical.aiSessions?.total, "number");
    const canonicalSerialized = JSON.stringify(canonical);
    for (const forbidden of ["fast-service-token", homeToken, password, '"bin"', '"cwd"', "secretRef", "brokerLeaseId"]) {
      assert.equal(canonicalSerialized.includes(forbidden), false, `canonical summary leaked ${forbidden}`);
    }

    const canonicalOwner = await fetch(`${origin}/v1/integration/summary`, { headers: { authorization: basic } });
    assert.equal(canonicalOwner.status, 200, "the existing owner session remains compatible with canonical read endpoints");
    const headResponse = await fetch(`${origin}/v1/integration/summary`, { method: "HEAD", headers: machineHeaders });
    assert.equal(headResponse.status, 200);
    assert.equal(await headResponse.text(), "");

    await assert.rejects(access(codexMarker), /ENOENT/, "a HOME status poll must not launch Codex");
    await assert.rejects(access(join(home, ".config", "opencode-pocket", "projects.json")), /ENOENT/, "a HOME status poll must not bootstrap the project registry");
    await assert.rejects(access(join(home, ".local", "share", "devmoter-fast", "knowledge")), /ENOENT/, "a HOME status poll must not initialize knowledge storage");
  } finally {
    await stopChild(child);
  }
});
