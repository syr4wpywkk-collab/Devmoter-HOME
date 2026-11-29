import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
  assertAllowedEndpoint, DecisionService, exportCsv, gateAction, MockDecisionProvider, parseResponse, presetProvider, ProviderError, redact, SystemOneProvider,
} from "../src/index.ts";
import type { DecisionRequest } from "../src/index.ts";
import { fakeFetch, problem, tmp } from "./helpers.ts";

const KEY = "sk-test-SECRET-key-123456";
const req: DecisionRequest = {
  model: "jev-latest",
  state: { x: 1 },
  questions: {
    pick: { type: "choice", criteria: { a: "A", b: "B" } },
    rate: { type: "score", criteria: ["low", "mid", "high"] },
    ok: { type: "noul" },
  },
};

test("parses Choice, Score and Noul answers", () => {
  const r = parseResponse(req, {
    model: "jev-1.14.0",
    answers: {
      pick: { type: "choice", choice: "b", confidence: 0.2, probabilities: { a: 0.4, b: 0.6 } },
      rate: { type: "score", score: 1.2, confidence: 0.6, legend: { 0: "low", 1: "mid", 2: "high" }, probabilities: { 0: 0.1, 1: 0.6, 2: 0.3 } },
      ok: { type: "noul", noul: 0.8 },
    },
    usage: { input_tokens: 12, output_tokens: 3 },
  });
  assert.equal(r.model, "jev-1.14.0");
  assert.equal((r.answers.pick as any).choice, "b");
  assert.equal((r.answers.rate as any).score, 1.2);
  assert.equal((r.answers.ok as any).noul, 0.8);
  assert.deepEqual(r.usage, { inputTokens: 12, outputTokens: 3, reportedCostUsd: null });
});

test("rejects malformed provider responses", () => {
  const good = { pick: { type: "choice", choice: "a", confidence: 0.5, probabilities: { a: 0.5, b: 0.5 } }, rate: { type: "score", score: 1, confidence: 0.5, probabilities: { 0: 0, 1: 1, 2: 0 } }, ok: { type: "noul", noul: 0.5 } };
  const bad = [
    null,
    { answers: { ...good, ok: undefined } },
    { answers: { ...good, ok: { type: "score" } } },
    { answers: { ...good, ok: { type: "noul", noul: 1.5 } } },
    { answers: { ...good, pick: { ...good.pick, choice: "zzz" } } },
    { answers: { ...good, pick: { ...good.pick, probabilities: { a: 0.9, b: 0.9 } } } },
    { answers: { ...good, rate: { ...good.rate, score: 7 } } },
    { answers: { ...good, rate: { ...good.rate, probabilities: { 9: 1 } } } },
    { error: { message: "refused" } },
  ];
  for (const b of bad) assert.throws(() => parseResponse(req, b), ProviderError);
});

test("SSRF guard only allows https allowlisted hosts", () => {
  assert.ok(assertAllowedEndpoint("https://api.typesafe.ai/v1/systemone"));
  for (const u of ["http://api.typesafe.ai/v1", "https://127.0.0.1/x", "https://localhost/x", "https://169.254.169.254/latest", "https://[::1]/", "https://evil.example.com/", "https://u:p@api.typesafe.ai/", "https://api.typesafe.ai:8443/", "https://api.typesafe.ai.evil.com/"])
    assert.throws(() => assertAllowedEndpoint(u), u);
  assert.throws(() => presetProvider("typesafe", { endpoint: "https://10.0.0.5/v1/systemone" }));
});

function service(opts: { fetch?: ReturnType<typeof fakeFetch>["fn"]; securityStatus?: () => Promise<any> } = {}) {
  const dataDir = tmp();
  const typesafe = presetProvider("typesafe", { apiKey: () => KEY, fetch: opts.fetch ?? fakeFetch().fn });
  const svc = new DecisionService({ dataDir, providers: [new MockDecisionProvider(), typesafe], sleep: async () => {}, securityStatus: opts.securityStatus });
  return { svc, dataDir };
}

test("external calls are opt-in and paid models need explicit permission (no fallback)", async () => {
  const { svc } = service();
  const input = { problem: problem(), statement: "Pick a DB", provider: "typesafe", model: "jev-latest" };
  await assert.rejects(svc.evaluate(input), (e: ProviderError) => e.kind === "policy" && /disabled/.test(e.message));
  svc.updateSettings({ externalEnabled: true });
  await assert.rejects(svc.evaluate(input), (e: ProviderError) => e.kind === "policy" && /paid/.test(e.message));
  const opencode = presetProvider("opencode", { apiKey: () => KEY, fetch: fakeFetch({ status: [429, 429, 429] }).fn });
  const d = tmp();
  const svc2 = new DecisionService({ dataDir: d, providers: [opencode], sleep: async () => {} });
  svc2.updateSettings({ externalEnabled: true });
  await assert.rejects(svc2.evaluate({ ...input, provider: "opencode", model: "jev-1.13-free" }), (e: ProviderError) => e.kind === "rate_limit");
  assert.ok(svc2.ledger.summary().byModel["jev-1.13-free"] >= 1);
  assert.equal(svc2.ledger.summary().byModel["jev-1.13"], undefined);
});

test("Jev evaluation fills the matrix, records usage, hits the cache and never leaks the key", async () => {
  const fake = fakeFetch({ status: [429] });
  const { svc, dataDir } = service({ fetch: fake.fn });
  svc.updateSettings({ externalEnabled: true, allowPaidModels: true });
  const out = await svc.evaluate({ problem: problem(), statement: "Pick a DB", provider: "typesafe", model: "jev-latest" });
  assert.equal(fake.calls[0].headers.authorization, `Bearer ${KEY}`);
  assert.ok(fake.calls.every((c) => !JSON.stringify(c.body).includes(KEY)));
  assert.equal(out.problem.matrix.a.ops?.source, "jev");
  assert.equal(out.problem.matrix.a.oss?.yesProbability, 0.9);
  assert.equal(out.runs[0].resolvedModel, "jev-1.14.0");
  assert.equal(out.choice?.choice, "Postgres");
  assert.equal(out.after.result.results.length, 2);
  const calls = fake.calls.length;
  const again = await svc.evaluate({ problem: problem(), statement: "Pick a DB", provider: "typesafe", model: "jev-latest" });
  assert.equal(fake.calls.length, calls);
  assert.ok(again.runs.every((r) => r.cached));
  const u = svc.ledger.summary();
  assert.ok(u.cacheHits >= 3 && u.inputTokens === 3000 && u.monthSpentUsd > 0);
  const rec = svc.history.create({ title: "DB", mode: "deep", statement: "x", problem: out.problem, evidence: [{ id: "e", summary: `token ${KEY}` }], evaluations: out.runs, analyses: [] });
  for (const f of readdirSync(dataDir, { recursive: true }) as string[]) {
    if (f.endsWith(".json")) assert.ok(!readFileSync(join(dataDir, f), "utf8").includes(KEY), f);
  }
  assert.ok(!JSON.stringify(svc.providerInfo()).includes(KEY));
  assert.ok(svc.history.get(rec.id));
});

test("budget stop refuses calls once the monthly budget would be exceeded", async () => {
  const { svc } = service();
  svc.updateSettings({ externalEnabled: true, allowPaidModels: true, monthlyUsd: 0.0000001 });
  await assert.rejects(svc.evaluate({ problem: problem(), statement: "x", provider: "typesafe", model: "jev-1.14.0" }), (e: ProviderError) => e.kind === "budget");
  svc.updateSettings({ monthlyUsd: 5, dailyRequestLimit: 0 });
  await assert.rejects(svc.evaluate({ problem: problem(), statement: "y", provider: "typesafe", model: "jev-1.14.0" }), (e: ProviderError) => e.kind === "budget");
});

test("Manual Decide works while the network is down", async () => {
  const down = (async () => { throw new TypeError("fetch failed"); }) as any;
  const { svc } = service({ fetch: down });
  svc.updateSettings({ externalEnabled: true, allowPaidModels: true });
  await assert.rejects(svc.evaluate({ problem: problem(), statement: "x", provider: "typesafe", model: "jev-1.14.0" }), (e: ProviderError) => e.kind === "network");
  const p = problem();
  p.matrix.a.ops = { value: 2, source: "manual" };
  p.matrix.b.ops = { value: 1, source: "manual" };
  p.criteria[2].mandatory = undefined;
  const out = svc.analyze(p);
  assert.equal(out.result.recommended, "a");
  assert.ok(out.sensitivity.sweep.length > 0);
});

test("mock provider works offline and deterministically", async () => {
  const { svc } = service();
  const a = await svc.evaluate({ problem: problem(), statement: "x", provider: "mock", model: "mock-jev" });
  assert.ok(a.problem.matrix.a.ops?.levelProbabilities);
});

test("Agent Decide refuses privileged actions when Security Agent is stopped and never auto-executes", async () => {
  const { svc } = service({ securityStatus: async () => "stopped" });
  const out = await svc.agentDecide({
    task: "clean up",
    candidates: [
      { id: "rm", name: "Delete old branches", risk: "irreversible", privileged: true, fit: 95 },
      { id: "ls", name: "List branches", risk: "low", fit: 60 },
    ],
  });
  assert.equal(out.autoExecute, false);
  assert.equal(out.gates.rm.allowed, false);
  assert.match(out.gates.rm.reason, /Security Agent is stopped/);
  assert.equal(out.gates.ls.allowed, true);
  assert.equal(gateAction({ risk: "high" }, "running").requiresHumanConfirmation, true);
  assert.equal(gateAction({ risk: "low", privileged: true }, "unknown").allowed, false);
});

test("redaction and CSV export are safe", () => {
  const r = redact({ apiKey: "x", nested: { token: "y", note: `use ${KEY}`, inputTokens: 5 } });
  assert.deepEqual(r, { nested: { note: "use [REDACTED]", inputTokens: 5 } });
  const csv = exportCsv({ id: "1", title: "t", mode: "manual", createdAt: "", updatedAt: "", statement: "", evidence: [], evaluations: [], analyses: [], problem: { options: [{ id: "a", name: "=HYPERLINK(1)" }], criteria: [], matrix: {} } });
  assert.match(csv, /'=HYPERLINK/);
});

test("SystemOneProvider requires a key and maps timeouts", async () => {
  const p = new SystemOneProvider({ id: "t", label: "T", endpoint: "https://api.typesafe.ai/v1/systemone", models: [], apiKey: () => undefined });
  await assert.rejects(p.evaluate(req), (e: ProviderError) => e.kind === "auth");
  const slow = new SystemOneProvider({ id: "t", label: "T", endpoint: "https://api.typesafe.ai/v1/systemone", models: [], apiKey: () => KEY, timeoutMs: 20, fetch: (_u, init) => new Promise((_r, rej) => init.signal.addEventListener("abort", () => rej(init.signal.reason))) });
  await assert.rejects(slow.evaluate(req), (e: ProviderError) => e.kind === "timeout");
});
