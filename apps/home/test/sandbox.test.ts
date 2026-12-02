import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fetchSandbox, parseSandbox } from "../server/sandbox.ts";

const tokenDir = mkdtempSync(path.join(tmpdir(), "home-sbx-"));
const TOKEN = "0123456789abcdef0123456789abcdef";
writeFileSync(path.join(tokenDir, "api-token"), `${TOKEN}\n`);
const env = { DEVMOTER_HOME_SECURITY_URL: "http://127.0.0.1:8795", DEVMOTER_HOME_SECURITY_TOKEN_FILE: path.join(tokenDir, "api-token") };

const AT = "2026-11-30T00:53:20Z";
const run = (id: string, extra: Record<string, unknown> = {}) => ({ id, agent: "devv", started_at: AT, finished_at: "2026-11-30T00:53:21.200Z", backend: "bubblewrap", command: ["npm", "test"], network: "none", limits: { cpus: 1 }, outcome: "ok", exit_code: 0, staging: "committed", detail: null, ...extra });
const sample = () => ({
  version: 1,
  checked_at: AT,
  backends: [
    { backend: "bubblewrap", available: true, version: "0.6.1", enforces: ["network", "filesystem", "memory", "teleport"], note: null, later: true },
    { backend: "gvisor", available: false, version: null, enforces: [], note: "runsc not found" }
  ],
  verification: { checked_at: AT, backend: "bubblewrap", passed: true, checks: [{ name: "no_network", passed: true, detail: "connect refused" }] },
  runs: [run("run-2", { outcome: "timeout", exit_code: null, staging: "rolled_back" }), run("run-1")],
  isolated: [{ id: "cm-1", measure: "stop_agent", target: "agent:devv", reason: "token leak", applied_at: 1_796_000_000_000 }]
});

test("a valid sandbox state is parsed, newest run first, unknown fields ignored", () => {
  const s = parseSandbox(sample())!;
  assert.equal(s.checkedAt, "2026-11-30T00:53:20.000Z");
  assert.deepEqual(s.backends[0]!.enforces, ["network", "filesystem", "memory"], "unknown confinement is never claimed");
  assert.deepEqual(s.backends[1], { backend: "gvisor", available: false, version: null, enforces: [], note: "runsc not found" });
  assert.equal(s.verification?.passed, true);
  assert.equal(s.verification?.arch, null, "older state without platform metadata is explicit, not guessed");
  assert.equal(s.verification?.os, null);
  assert.deepEqual(s.runs.map((r) => r.id), ["run-2", "run-1"]);
  assert.deepEqual(s.runs[1], { id: "run-1", agent: "devv", backend: "bubblewrap", command: ["npm", "test"], startedAt: "2026-11-30T00:53:20.000Z", finishedAt: "2026-11-30T00:53:21.200Z", network: "none", outcome: "ok", exitCode: 0, staging: "committed", detail: null });
  assert.equal(s.runs[0]!.staging, "rolled_back");
  assert.deepEqual(s.isolated[0], { id: "cm-1", measure: "stop_agent", target: "agent:devv", reason: "token leak", appliedAt: "2026-11-30T00:53:20.000Z" });
});

test("every active isolating measure stays visible, even past 50", () => {
  const isolated = Array.from({ length: 60 }, (_, i) => ({ id: `cm-${i}`, measure: "stop_agent", target: `agent:a${i}`, reason: "r", applied_at: 1_796_000_000_000 }));
  assert.equal(parseSandbox({ ...sample(), isolated })?.isolated.length, 60);
});

test("a run refused before a backend was chosen keeps the panel readable", () => {
  const refused = run("run-r", { backend: null, network: "allowlist", outcome: "refused", exit_code: null, finished_at: null, staging: "none", staged: false, detail: "no egress proxy" });
  const s = parseSandbox({ ...sample(), runs: [refused, run("run-1")] });
  assert.ok(s);
  assert.equal(s.runs[0]!.backend, null);
  assert.equal(s.runs[0]!.network, "allowlist");
  assert.equal(parseSandbox({ ...sample(), runs: [run("run-x", { backend: "chroot" })] }), null);
});

test("a verification without checks is not a pass", () => {
  const v = sample();
  assert.equal(parseSandbox({ ...v, verification: { ...v.verification, checks: [] } })!.verification?.passed, false);
});

test("the never-run state has no verification, which is not safe", () => {
  const s = parseSandbox({ version: 1, checked_at: null, backends: [], verification: null, runs: [], isolated: [] })!;
  assert.equal(s.verification, null);
  assert.equal(s.checkedAt, null);
});

test("anything malformed rejects the whole state", () => {
  const bad = (mutate: (v: ReturnType<typeof sample>) => unknown) => {
    const v = sample();
    assert.equal(parseSandbox(mutate(v) ?? v), null);
  };
  bad((v) => ({ ...v, version: 2 }));
  bad((v) => ({ ...v, verification: { ...v.verification, passed: "yes" } }));
  bad((v) => ({ ...v, verification: { ...v.verification, checks: [{ id: "x", passed: true }] } }));
  bad((v) => ({ ...v, verification: { ...v.verification, checked_at: "yesterday" } }));
  bad((v) => ({ ...v, verification: { ...v.verification, arch: 64 } }));
  bad((v) => ({ ...v, backends: [{ ...v.backends[0], backend: "chroot" }] }));
  bad((v) => ({ ...v, backends: [{ ...v.backends[0], enforces: "all" }] }));
  bad((v) => ({ ...v, runs: [run("a", { outcome: "maybe" })] }));
  bad((v) => ({ ...v, runs: [run("a", { command: "npm test" })] }));
  bad((v) => ({ ...v, runs: [run("a", { staging: "half" })] }));
  bad((v) => ({ ...v, runs: [run("a", { network: "internet" })] }));
  bad((v) => ({ ...v, runs: Array.from({ length: 51 }, (_, i) => run(`r${i}`)) }));
  bad((v) => ({ ...v, isolated: [{ ...v.isolated[0], measure: "warn" }] }));
  bad((v) => ({ ...v, isolated: [{ ...v.isolated[0], id: "cm-1; rm -rf /" }] }));
  bad((v) => ({ ...v, isolated: undefined }));
  bad((v) => ({ ...v, checked_at: "2026-13-45" }));
});

test("fetches /v1/sandbox with the owner token and fails closed", async () => {
  const seen: { url: string; auth: string | undefined }[] = [];
  const answer = (status: number, body: unknown) => async (url: URL, init: { headers: Record<string, string> }) => {
    seen.push({ url: url.href, auth: init.headers.authorization });
    return new Response(JSON.stringify(body), { status });
  };
  const ok = await fetchSandbox(env, answer(200, sample()));
  assert.equal(ok.agent, "connected");
  assert.deepEqual(seen[0], { url: "http://127.0.0.1:8795/v1/sandbox", auth: `Bearer ${TOKEN}` });
  assert.deepEqual(await fetchSandbox(env, answer(503, { error: "sandbox-state-unreadable" })), { agent: "unreadable" });
  assert.deepEqual(await fetchSandbox(env, answer(401, { error: "unauthorized" })), { agent: "unreachable" });
  assert.deepEqual(await fetchSandbox(env, answer(200, { ...sample(), version: 9 })), { agent: "unreachable" });
  assert.deepEqual(await fetchSandbox({}, answer(200, sample())), { agent: "not-connected" });
  assert.deepEqual(await fetchSandbox({ ...env, DEVMOTER_HOME_SECURITY_URL: "http://example.com" }, answer(200, sample())), { agent: "unreachable" });
  assert.equal(seen.length, 4, "a non-loopback agent is never contacted");
});
