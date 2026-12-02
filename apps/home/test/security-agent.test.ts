import { test } from "node:test";
import assert from "node:assert/strict";
import { assess, fetchAgentReport, parseAgentPosture } from "../server/security-agent.ts";
import { securityPosture } from "../server/security.ts";
import type { HomeRuntime } from "@devmoter/contracts";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const tokenDir = mkdtempSync(path.join(tmpdir(), "home-sec-"));
const TOKEN = "0123456789abcdef0123456789abcdef";
writeFileSync(path.join(tokenDir, "api-token"), `${TOKEN}\n`);

const runtime: HomeRuntime = { version: "0", startedAt: "", bind: { host: "127.0.0.1", port: 1, loopbackOnly: true }, telemetry: "disabled" };

function posture(scans: unknown[], audit = { state: "ok", events: 3 }) {
  return {
    version: 1,
    agent_version: "0.2.0",
    last_scan: { version: 1, agent_version: "0.2.0", generated_at_ms: 1_800_000_000_000, scans },
    audit,
    recovery: { keys_active: 1, backup_engine: false },
    mechanisms: [{ id: "detection", status: "available" }]
  };
}

const scanned = (source: string, findings: unknown[] = []) => ({ source, target: "/repo", coverage: "scanned", findings, truncated: false });
const finding = (severity: string) => ({ rule_id: "betterleaks.github-pat", source: "betterleaks", severity, target: ".env", line: 3, message: "GitHub token", fingerprint: "9f2c4e1b7a6d5c3e" });

test("only full coverage with no findings and an intact audit chain is ok", () => {
  assert.equal(assess(parseAgentPosture(posture([scanned("betterleaks"), scanned("ast_grep")]))!), "ok");
  const partial = posture([scanned("ast_grep"), { source: "betterleaks", target: "/repo", coverage: "not_scanned", findings: [] }]);
  assert.equal(assess(parseAgentPosture(partial)!), "unknown");
  assert.equal(assess(parseAgentPosture(posture([scanned("betterleaks", [finding("high")])]))!), "attention");
  assert.equal(assess(parseAgentPosture(posture([scanned("ast_grep")], { state: "broken", events: 0 }))!), "attention");
  assert.equal(assess(parseAgentPosture(posture([scanned("ast_grep")], { state: "missing", events: 0 }))!), "unknown");
  assert.equal(assess(parseAgentPosture({ ...posture([]), last_scan: null })!), "unknown");
  assert.equal(assess(parseAgentPosture(posture([]))!), "unknown");
});

test("malformed or hostile posture is rejected as a whole", () => {
  assert.equal(parseAgentPosture(null), null);
  assert.equal(parseAgentPosture({ ...posture([]), version: 2 }), null);
  assert.equal(parseAgentPosture(posture([{ ...scanned("x"), coverage: "safe" }])), null);
  assert.equal(parseAgentPosture(posture([scanned("x", [{ ...finding("high"), severity: "none" }])])), null);
  assert.equal(parseAgentPosture(posture([scanned("x", [{ ...finding("high"), fingerprint: undefined }])])), null);
  assert.equal(parseAgentPosture({ ...posture([]), mechanisms: [{ id: "root", status: "available" }] }), null);
});

test("recovery lifecycle is parsed; older agents without it still parse", () => {
  const base = posture([]);
  const old = parseAgentPosture(base)!;
  assert.deepEqual(old.recovery, { keysActive: 1, backupEngine: false, keys: [], lastBackup: null, schedule: null, backupOverdue: false, lastRestoreTest: null, backupProtection: null, incidentsUnresolved: 0 });
  const full = parseAgentPosture({
    ...base,
    recovery: {
      keys_active: 1,
      backup_engine: true,
      keys: [{ id: "rk_1", created_at: 1_700_000_000_000, rotation_due: true, test_due: true, phc: "$argon2id$secret" }],
      last_backup: { at: 1_800_000_000_000, ok: false },
      schedule: "daily",
      backup_overdue: true,
      last_restore_test: { at: 1_800_000_000_000, ok: true },
      backup_protection: { repo: "/backup", sources: ["/data", "/security"], databases: 1, files: 42, bytes: 2048, complete: false, measured_at: 1_800_000_000_000 },
      incidents_unresolved: 2
    }
  })!;
  assert.deepEqual(full.recovery.keys, [{ id: "rk_1", createdAt: new Date(1_700_000_000_000).toISOString(), lastTestedAt: null, rotationDue: true, testDue: true }]);
  assert.equal(full.recovery.schedule, "daily");
  assert.equal(full.recovery.backupOverdue, true);
  assert.equal(full.recovery.lastBackup?.ok, false);
  assert.equal(full.recovery.incidentsUnresolved, 2);
  assert.deepEqual(full.recovery.backupProtection, {
    repo: "/backup",
    sources: ["/data", "/security"],
    databases: 1,
    files: 42,
    bytes: 2048,
    complete: false,
    measuredAt: new Date(1_800_000_000_000).toISOString()
  });
  assert.ok(!JSON.stringify(full).includes("argon2"), "only the listed fields pass");
  const bad = (recovery: unknown) => parseAgentPosture({ ...base, recovery: { ...base.recovery, ...(recovery as object) } });
  assert.equal(bad({ schedule: "yearly" }), null);
  assert.equal(bad({ last_backup: { at: -1, ok: true } }), null);
  assert.equal(bad({ keys: [{ id: "rk", created_at: 1, rotation_due: "no", test_due: false }] }), null);
  assert.equal(bad({ incidents_unresolved: 1.5 }), null);
  assert.equal(bad({ last_restore_test: { at: Number.MAX_SAFE_INTEGER, ok: true } }), null, "out-of-range times are refused, not thrown");
  assert.equal(bad({ backup_protection: { sources: "/data", complete: true } }), null);
});

test("findings are sorted by severity, capped, and keep no extra fields", () => {
  const many = Array.from({ length: 60 }, (_, i) => ({ ...finding(i === 59 ? "critical" : "low"), secret: "sk-live-should-not-pass" }));
  const report = parseAgentPosture(posture([scanned("betterleaks", many)]))!;
  assert.equal(report.findings.length, 50);
  assert.equal(report.findingTotal, 60);
  assert.equal(report.findings[0]?.severity, "critical");
  assert.ok(!JSON.stringify(report).includes("sk-live-should-not-pass"));
});

test("findings with a disposition in force are left out and counted", () => {
  const p = posture([scanned("betterleaks", [{ ...finding("critical"), fingerprint: "f1" }, { ...finding("low"), fingerprint: "f2" }])]);
  const target = (p.last_scan as { scans: { target: string }[] }).scans[0]!.target;
  const report = parseAgentPosture({ ...p, suppressed: [{ target, fingerprint: "f1" }, { target: "elsewhere", fingerprint: "f2" }, 7] })!;
  assert.deepEqual(report.findings.map((f) => f.fingerprint), ["f2"]);
  assert.equal(report.findingTotal, 1);
  assert.equal(report.suppressedTotal, 1);
  assert.equal(parseAgentPosture({ ...posture([scanned("betterleaks", [finding("low")])]), suppressed: "all" })!.suppressedTotal, 0, "a malformed list suppresses nothing");
});

test("agent URL must be loopback; failures are unreachable, never ok", async () => {
  assert.deepEqual(await fetchAgentReport({}), { agent: "not-connected" });
  let called = false;
  const spy = async () => {
    called = true;
    return new Response("{}");
  };
  assert.deepEqual(await fetchAgentReport({ DEVMOTER_HOME_SECURITY_URL: "http://192.168.1.5:8795" }, spy), { agent: "unreachable" });
  assert.deepEqual(await fetchAgentReport({ DEVMOTER_HOME_SECURITY_URL: "http://user:pw@127.0.0.1:8795" }, spy), { agent: "unreachable" });
  assert.equal(called, false, "non-loopback targets are never contacted");
  assert.deepEqual(await fetchAgentReport({ DEVMOTER_HOME_SECURITY_URL: "http://127.0.0.1:8795", DEVMOTER_HOME_SECURITY_TOKEN_FILE: path.join(tokenDir, "missing") }, spy), { agent: "unreachable" });
  assert.equal(called, false, "without the token nothing is contacted");
  const env = { DEVMOTER_HOME_SECURITY_URL: "http://127.0.0.1:8795", DEVMOTER_HOME_SECURITY_TOKEN_FILE: path.join(tokenDir, "api-token") };
  assert.deepEqual(await fetchAgentReport(env, async () => new Response("nope", { status: 500 })), { agent: "unreachable" });
  assert.deepEqual(await fetchAgentReport(env, async () => new Response("{bad json")), { agent: "unreachable" });
  assert.deepEqual(await fetchAgentReport(env, async () => new Response("x".repeat(600 * 1024))), { agent: "unreachable" });
  let seen: URL | null = null;
  let auth = "";
  const ok = await fetchAgentReport(env, async (url, init) => {
    seen = url;
    auth = init.headers.authorization ?? "";
    return new Response(JSON.stringify(posture([scanned("ast_grep")])));
  });
  assert.equal(String(seen), "http://127.0.0.1:8795/v1/posture");
  assert.equal(auth, `Bearer ${TOKEN}`);
  auth = "";
  await fetchAgentReport({ DEVMOTER_HOME_SECURITY_URL: "http://127.0.0.1:8795", DEVMOTER_SECURITY_DIR: tokenDir }, async (_url, init) => {
    auth = init.headers.authorization ?? "";
    return new Response("{}", { status: 200 });
  });
  assert.equal(auth, `Bearer ${TOKEN}`, "token follows DEVMOTER_SECURITY_DIR like the agent");
  assert.ok(ok.agent === "connected" && !JSON.stringify(ok).includes(TOKEN), "token never leaves the server");
  assert.equal(ok.agent, "connected");
});

test("HOME posture: not connected stays unknown; failing self-check forces attention", () => {
  assert.equal(securityPosture(runtime).assessment, "unknown");
  assert.equal(securityPosture(runtime, { agent: "unreachable" }).agent, "unreachable");
  const report = parseAgentPosture(posture([scanned("ast_grep")]))!;
  assert.equal(securityPosture(runtime, { agent: "connected", report }).assessment, "ok");
  const exposed = { ...runtime, bind: { ...runtime.bind, loopbackOnly: false } };
  assert.equal(securityPosture(exposed, { agent: "connected", report }).assessment, "attention");
});

test("a suppressed finding matches on the full scan target, not the shortened one", () => {
  const target = "r".repeat(400);
  const p = posture([{ ...scanned("betterleaks", [{ ...finding("critical"), fingerprint: "f1" }]), target }]);
  const report = parseAgentPosture({ ...p, suppressed: [{ target, fingerprint: "f1" }] })!;
  assert.equal(report.suppressedTotal, 1);
  assert.equal(report.scans[0]!.target.length, 300);
});
