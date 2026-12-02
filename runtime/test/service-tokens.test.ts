import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadRuntimeConfig } from "../src/config.ts";
import { bindingsForRuntime, provisionServiceTokens, scopedServiceTokenBindings, SERVICE_TOKEN_BINDINGS, serviceTokenFile, serviceTokenPaths, type ServiceTokenBinding } from "../src/service-tokens.ts";
import type { CommandRunner } from "../src/systemd.ts";

function fixture(securityEnabled = true) {
  const root = mkdtempSync(path.join(tmpdir(), "devmoter-service-tokens-"));
  const envFile = path.join(root, "config", "devmoter-home", "env");
  const securityDir = path.join(root, "security");
  const binDir = path.join(root, "bin");
  mkdirSync(path.dirname(envFile), { recursive: true });
  mkdirSync(securityDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  const securityBin = path.join(binDir, "devmoter-security");
  writeFileSync(securityBin, "#!/bin/sh\n");
  chmodSync(securityBin, 0o755);
  writeFileSync(envFile, `DEVMOTER_SECURITY_AGENT=${securityEnabled ? "on" : "off"}\nDEVMOTER_SECURITY_DIR=${securityDir}\nDEVMOTER_SECURITY_BIN_DIR=${binDir}\n`);
  const config = loadRuntimeConfig({ envFile, processEnv: { HOME: root, XDG_CONFIG_HOME: path.join(root, "config"), XDG_DATA_HOME: path.join(root, "data") } });
  return { root, envFile, securityDir, binDir, securityBin, config };
}

function digest(token: string) {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

function principalParts(principal: string) {
  const [kind, id] = principal.split(":", 2);
  return { kind, id };
}

function writeStore(securityDir: string, records: Array<{ id: string; token: string; principal: string; signIn: boolean; revoked?: boolean }>) {
  const tokens = Object.fromEntries(records.map((record) => [record.id, {
    principal: principalParts(record.principal),
    digest: digest(record.token),
    ...(record.signIn ? { sign_in: true } : {}),
    issued_at: 1,
    revoked_at: record.revoked ? 2 : null
  }]));
  writeFileSync(path.join(securityDir, "service-tokens.json"), JSON.stringify({ version: 1, tokens }), { mode: 0o600 });
}

function issuingRunner(securityDir: string, calls: string[][]): CommandRunner {
  return (_command, args) => {
    calls.push([...args]);
    const storeFile = path.join(securityDir, "service-tokens.json");
    const store = JSON.parse(readFileSync(storeFile, "utf8")) as { tokens: Record<string, any> };
    if (args[1] === "revoke") {
      const id = args[args.indexOf("--id") + 1] ?? "";
      if (!store.tokens[id]) return { status: 1, stdout: "", stderr: "unknown token" };
      store.tokens[id]!.revoked_at = 99;
      writeFileSync(storeFile, JSON.stringify(store), { mode: 0o600 });
      return { status: 0, stdout: "", stderr: "" };
    }
    const principal = args[args.indexOf("--principal") + 1] ?? "";
    const token = `dsasvc_${randomBytes(32).toString("hex")}`;
    store.tokens[`id-${calls.length}`] = {
      principal: principalParts(principal),
      digest: digest(token),
      ...(args.includes("--sign-in") ? { sign_in: true } : {}),
      issued_at: calls.length,
      revoked_at: null
    };
    writeFileSync(storeFile, JSON.stringify(store), { mode: 0o600 });
    return { status: 0, stdout: `${token}\n`, stderr: "" };
  };
}

test("active exactly scoped service tokens are reused and file permissions are repaired", () => {
  const f = fixture();
  const home = SERVICE_TOKEN_BINDINGS.find((binding) => binding.id === "home") as ServiceTokenBinding;
  const token = `dsasvc_${"a".repeat(64)}`;
  writeStore(f.securityDir, [{ id: "home-1", token, principal: "service:home", signIn: false }]);
  const file = serviceTokenFile(f.config, "home", { HOME: f.root });
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${token}\n`, { mode: 0o644 });
  chmodSync(file, 0o644);

  const results = provisionServiceTokens({ config: f.config, processEnv: { HOME: f.root }, bindings: [home], runner: () => ({ status: 42, stdout: "", stderr: "must not issue" }) });
  assert.deepEqual(results.map((result) => result.state), ["kept"]);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(readFileSync(file, "utf8"), `${token}\n`);
});

test("missing or wrongly scoped tokens are replaced without exposing token values", () => {
  const f = fixture();
  const fast = { ...(SERVICE_TOKEN_BINDINGS.find((binding) => binding.id === "fast") as ServiceTokenBinding), signIn: true };
  writeStore(f.securityDir, []);
  const calls: string[][] = [];
  const results = provisionServiceTokens({ config: f.config, processEnv: { HOME: f.root }, bindings: [fast], runner: issuingRunner(f.securityDir, calls) });

  assert.deepEqual(results.map((result) => result.state), ["issued"]);
  assert.deepEqual(calls, [["service", "issue", "--principal", "agent:fast-codex", "--sign-in"]]);
  const file = path.join(serviceTokenPaths(f.config, { HOME: f.root }).tokenDir, "fast.token");
  const written = readFileSync(file, "utf8").trim();
  assert.match(written, /^dsasvc_[0-9a-f]{64}$/);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(statSync(path.dirname(file)).mode & 0o777, 0o700);
  assert.equal(JSON.stringify(results).includes(written), false);

  const second = provisionServiceTokens({ config: f.config, processEnv: { HOME: f.root }, bindings: [fast], runner: issuingRunner(f.securityDir, calls) });
  assert.deepEqual(second.map((result) => result.state), ["kept"], "the newly issued stored credential is reusable");
});

test("changing a token's scope replaces the file and revokes the predecessor", () => {
  const f = fixture();
  const oldToken = `dsasvc_${"c".repeat(64)}`;
  writeStore(f.securityDir, [{ id: "fast-old", token: oldToken, principal: "agent:fast-codex", signIn: false }]);
  const file = serviceTokenFile(f.config, "fast", { HOME: f.root });
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${oldToken}\n`, { mode: 0o600 });
  const widened = { ...(SERVICE_TOKEN_BINDINGS.find((binding) => binding.id === "fast") as ServiceTokenBinding), signIn: true };
  const calls: string[][] = [];

  const results = provisionServiceTokens({ config: f.config, processEnv: { HOME: f.root }, bindings: [widened], runner: issuingRunner(f.securityDir, calls) });
  assert.deepEqual(results.map((result) => result.state), ["issued"]);
  assert.notEqual(readFileSync(file, "utf8").trim(), oldToken);
  assert.ok(calls.some((args) => args[1] === "revoke" && args.includes("fast-old")));
  const store = JSON.parse(readFileSync(path.join(f.securityDir, "service-tokens.json"), "utf8"));
  assert.equal(typeof store.tokens["fast-old"].revoked_at, "number");
  assert.equal(JSON.stringify(results).includes(oldToken), false);
});

test("a missing Security Agent binary is reported as skipped, not as a healthy connection", () => {
  const f = fixture();
  writeStore(f.securityDir, []);
  const missing = path.join(f.root, "missing-bin");
  writeFileSync(f.envFile, `DEVMOTER_SECURITY_DIR=${f.securityDir}\nDEVMOTER_SECURITY_BIN_DIR=${missing}\n`);
  const config = loadRuntimeConfig({ envFile: f.envFile, processEnv: { HOME: f.root } });
  const results = provisionServiceTokens({ config, processEnv: { HOME: f.root }, bindings: [SERVICE_TOKEN_BINDINGS[0] as ServiceTokenBinding] });
  assert.equal(results[0]?.state, "skipped");
  assert.match(results[0]?.detail ?? "", /not installed/);
});

test("FAST receives sign-in scope only when owner sign-in is configured", () => {
  const f = fixture();
  assert.equal(scopedServiceTokenBindings(f.config).find((binding) => binding.id === "fast")?.signIn, false);
  writeFileSync(f.envFile, `DEVMOTER_SECURITY_DIR=${f.securityDir}\nDEVMOTER_SECURITY_BIN_DIR=${f.binDir}\nDEVMOTER_SECURITY_AGENT_SIGN_IN_USER=owner.name-1\n`);
  const configured = loadRuntimeConfig({ envFile: f.envFile, processEnv: { HOME: f.root } });
  assert.equal(scopedServiceTokenBindings(configured).find((binding) => binding.id === "fast")?.signIn, true);
});

test("issuance failure does not write a token file or leak service token material", () => {
  const f = fixture();
  writeStore(f.securityDir, []);
  const secret = `dsasvc_${"b".repeat(64)}`;
  const results = provisionServiceTokens({
    config: f.config,
    processEnv: { HOME: f.root },
    bindings: [SERVICE_TOKEN_BINDINGS[0] as ServiceTokenBinding],
    runner: () => ({ status: 1, stdout: "", stderr: `failure while handling ${secret}` })
  });
  assert.equal(results[0]?.state, "failed");
  assert.equal(JSON.stringify(results).includes(secret), false);
  assert.match(results[0]?.detail ?? "", /dsasvc_\[redacted\]/);
  assert.equal(serviceTokenFile(f.config, "home", { HOME: f.root }).includes("service-tokens"), true);
});


test("Agent gateway token is provisioned only for explicit valid owner SSO", () => {
  const f = fixture();
  for (const [sso, auth, modules, owner, expected] of [
    ["0", "required", "agent", "owner", false],
    ["1", "off", "agent", "owner", false],
    ["1", "required", "fast", "owner", false],
    ["1", "required", "agent", "", false],
    ["1", "required", "agent", "owner", true]
  ] as const) {
    writeFileSync(f.envFile, `DEVMOTER_SECURITY_AGENT=on\nDEVMOTER_HOME_AGENT_SSO=${sso}\nDEVMOTER_HOME_AUTH=${auth}\nDEVMOTER_HOME_MODULES=${modules}\nDEVMOTER_SECURITY_AGENT_SIGN_IN_USER=${owner}\n`);
    const config = loadRuntimeConfig({ envFile: f.envFile, processEnv: {} });
    const gateway = bindingsForRuntime(config).find(x => x.id === "home-agent-gateway");
    assert.equal(!!gateway, expected);
    if (gateway) { assert.equal(gateway.principal, "service:home-agent-gateway"); assert.equal(gateway.signIn, false); }
  }
});
