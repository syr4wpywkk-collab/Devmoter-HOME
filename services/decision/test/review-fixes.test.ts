import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { createDecideServer, DecisionService, exportCsv, MockDecisionProvider, redact, SystemOneProvider, UsageLedger } from "../src/index.ts";
import { fakeFetch, problem, tmp } from "./helpers.ts";

test("index.html only carries the token when opened with ?token=", async () => {
  const staticDir = tmp();
  writeFileSync(join(staticDir, "index.html"), "<html><head></head><body></body></html>");
  const service = new DecisionService({ dataDir: tmp(), providers: [new MockDecisionProvider()] });
  const { server } = createDecideServer({ service, token: "s3cret", staticDir });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    assert.doesNotMatch(await (await fetch(`${base}/`)).text(), /s3cret/);
    assert.doesNotMatch(await (await fetch(`${base}/?token=wrong`)).text(), /s3cret/);
    assert.match(await (await fetch(`${base}/?token=s3cret`)).text(), /__DECIDE_TOKEN__="s3cret"/);
  } finally {
    server.close();
  }
});

test("PUT history with null clears a final decision", async () => {
  const service = new DecisionService({ dataDir: tmp(), providers: [new MockDecisionProvider()] });
  const { server } = createDecideServer({ service, token: "t" });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const h = { "x-decide-token": "t", "content-type": "application/json" };
  try {
    const rec = await (await fetch(`${base}/api/decide/history`, { method: "POST", headers: h, body: JSON.stringify({ title: "x", mode: "manual", statement: "", problem: problem(), evidence: [], finalDecision: { optionId: "a", rationale: "", decidedAt: "" }, scenarios: [{ name: "s", weights: { ops: 1 } }] }) })).json();
    await fetch(`${base}/api/decide/history/${rec.id}`, { method: "PUT", headers: h, body: JSON.stringify({ finalDecision: null }) });
    const back = await (await fetch(`${base}/api/decide/history/${rec.id}`, { headers: h })).json();
    assert.equal(back.finalDecision, undefined);
    assert.equal(back.scenarios[0].name, "s");
  } finally {
    server.close();
  }
});

test("CSV quotes carriage returns and redact masks secret-looking keys", () => {
  const p = problem();
  p.options[0].name = "ok\r=HYPERLINK(1)";
  const csv = exportCsv({ id: "x", title: "t", mode: "manual", createdAt: "", updatedAt: "", statement: "", problem: p, evidence: [], evaluations: [], analyses: [] });
  assert.ok(csv.includes('"ok\r=HYPERLINK(1)"'));
  const out = JSON.stringify(redact({ probabilities: { "sk-abcdefghijklmnop": 0.5 } }));
  assert.doesNotMatch(out, /sk-abcdefghijklmnop/);
});

test("in-flight reservations count toward the daily cap", () => {
  const dir = tmp();
  mkdirSync(dir, { recursive: true });
  const ledger = new UsageLedger(dir, { monthlyUsd: 5, dailyRequestLimit: 1 });
  const hold = ledger.reserve("jev-1.14.0", 100);
  assert.throws(() => ledger.reserve("jev-1.14.0", 100), /daily request limit/);
  hold.release();
  assert.ok(ledger.reserve("jev-1.14.0", 100));
});

test("retries stop at the daily cap", async () => {
  const { fn, calls } = fakeFetch({ status: [429, 429, 429] });
  const provider = new SystemOneProvider({ id: "typesafe", label: "T", endpoint: "https://api.typesafe.ai/v1/systemone", apiKey: () => "k", fetch: fn, models: [{ id: "jev-1.14.0", free: false }] });
  const service = new DecisionService({ dataDir: tmp(), providers: [provider], sleep: async () => {} });
  service.updateSettings({ externalEnabled: true, allowPaidModels: true, dailyRequestLimit: 1, maxRetries: 3 });
  const p = problem();
  await assert.rejects(service.evaluate({ problem: p, statement: "s", provider: "typesafe", model: "jev-1.14.0" }), /daily request limit|rate/);
  assert.equal(calls.length, 1);
});

test("a failing usage write still releases the reservation", async () => {
  const { fn } = fakeFetch({ status: [500] });
  const provider = new SystemOneProvider({ id: "typesafe", label: "T", endpoint: "https://api.typesafe.ai/v1/systemone", apiKey: () => "k", fetch: fn, models: [{ id: "jev-1.14.0", free: false }] });
  const service = new DecisionService({ dataDir: tmp(), providers: [provider], sleep: async () => {} });
  service.updateSettings({ externalEnabled: true, allowPaidModels: true, dailyRequestLimit: 5, maxRetries: 0 });
  const record = service.ledger.record.bind(service.ledger);
  service.ledger.record = () => { throw new Error("disk full"); };
  await assert.rejects(service.evaluate({ problem: problem(), statement: "s", provider: "typesafe", model: "jev-1.14.0" }), /disk full/);
  service.ledger.record = record;
  const hold = service.ledger.reserve("jev-1.14.0", 10);
  assert.ok(hold);
  for (let i = 0; i < 4; i++) service.ledger.reserve("jev-1.14.0", 10);
});
