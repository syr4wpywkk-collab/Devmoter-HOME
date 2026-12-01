import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const probeScript = path.join(root, "scripts/probe-modules.sh");
const upScript = path.join(root, "scripts/devmoter-up.sh");

function fixture(status: string) {
  const home = mkdtempSync(path.join(tmpdir(), "devmoter-probe-test-"));
  const bin = path.join(home, "bin");
  mkdirSync(bin, { recursive: true });
  const logic = `#!/bin/sh
url=""
for arg in "$@"; do url="$arg"; done
printf '%s\\n' "$url" >> "$PROBE_LOG"
printf '%s' "$PROBE_STATUS"
`;
  writeFileSync(path.join(bin, "curl"), logic);
  writeFileSync(path.join(bin, "sleep"), "#!/bin/sh\nexit 0\n");
  chmodSync(path.join(bin, "curl"), 0o755);
  chmodSync(path.join(bin, "sleep"), 0o755);
  return {
    log: path.join(home, "probe.log"),
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      PROBE_LOG: path.join(home, "probe.log"),
      PROBE_STATUS: status,
      DEVMOTER_UP_WAIT_SECONDS: "3"
    }
  };
}

function run(args: string[], env: NodeJS.ProcessEnv) {
  return spawnSync("bash", [probeScript, ...args], { env, encoding: "utf8", timeout: 10_000 });
}

test("module readiness probes accept FAST's 401 and never fail the update for an unavailable module", () => {
  const f = fixture("401");
  const result = run(["fast=http://127.0.0.1:8787/api/health", "base=http://127.0.0.1:8796/v1/health"], f.env);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /fast: http:\/\/127\.0\.0\.1:8787\/api\/ で起動しました/);
  assert.match(result.stdout, /base: http:\/\/127\.0\.0\.1:8796\/v1\/ で起動しました/);
  assert.doesNotMatch(result.stderr, /unbound variable|set -u/i);
  assert.deepEqual(readFileSync(f.log, "utf8").trim().split("\n"), [
    "http://127.0.0.1:8787/api/health",
    "http://127.0.0.1:8796/v1/health"
  ]);
});

test("wrapper is included in validated loopback module probes", () => {
  const f = fixture("200");
  const result = run(["wrapper=http://127.0.0.1:8791/v1/integration/health"], f.env);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /wrapper: .*起動しました/);
});

test("module readiness probes report transport failure without a set -u failure", () => {
  const f = fixture("000");
  const result = run(["agent=http://127.0.0.1:8650/healthz"], f.env);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /agent: 起動を確認できませんでした/);
  assert.doesNotMatch(result.stderr, /unbound variable|set -u/i);
});

test("module probe arguments are validated as controlled input", () => {
  const f = fixture("200");
  for (const spec of ["noise=http://127.0.0.1:8787/api/health", "fast", "fast=https://127.0.0.1:8787/api/health"]) {
    const result = run([spec], f.env);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /invalid module probe/);
    assert.doesNotMatch(result.stderr, /unbound variable/);
  }
});

test("devmoter-up validates setup output into an array before probing modules", () => {
  const source = readFileSync(upScript, "utf8");
  assert.match(source, /ready_modules=\(\)/);
  assert.match(source, /while IFS= read -r line/);
  assert.match(source, /fast\|base\|agent/);
  assert.match(source, /bash scripts\/probe-modules\.sh "\$\{module_probes\[@\]\}"/);
  assert.doesNotMatch(source, /for m in \$ready\b/, "the readiness loop must not word-split a mutable string");
  for (const script of [upScript, probeScript]) {
    const syntax = spawnSync("bash", ["-n", script], { encoding: "utf8" });
    assert.equal(syntax.status, 0, syntax.stderr);
  }
});
