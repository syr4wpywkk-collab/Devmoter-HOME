import assert from "node:assert/strict";
import { test } from "node:test";
import type { AddressInfo } from "node:net";
import { request } from "node:http";
import { createDecideServer, DecisionService, MockDecisionProvider } from "../src/index.ts";
import { problem, tmp } from "./helpers.ts";

test("localhost API requires the token, rejects foreign hosts and round-trips history + export", async () => {
  const service = new DecisionService({ dataDir: tmp(), providers: [new MockDecisionProvider()] });
  const { server, token } = createDecideServer({ service, token: "t0k" });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const h = { "x-decide-token": token, "content-type": "application/json" };
  try {
    assert.equal((await fetch(`${base}/api/decide/status`)).status, 401);
    const port = (server.address() as AddressInfo).port;
    const foreign = await new Promise<number>((resolve, reject) => {
      const r = request({ host: "127.0.0.1", port, path: "/api/decide/status", headers: { ...h, host: "evil.com" } }, (res) => { res.resume(); resolve(res.statusCode ?? 0); });
      r.on("error", reject);
      r.end();
    });
    assert.equal(foreign, 421);
    const status = await (await fetch(`${base}/api/decide/status`, { headers: h })).json();
    assert.equal(status.settings.externalEnabled, false);
    const p = problem();
    p.criteria[2].mandatory = undefined;
    p.matrix.a.ops = { value: 2, source: "manual" };
    const an = await (await fetch(`${base}/api/decide/analyze`, { method: "POST", headers: h, body: JSON.stringify({ problem: p }) })).json();
    assert.ok(an.result.ranking.length === 2);
    const bad = await fetch(`${base}/api/decide/analyze`, { method: "POST", headers: h, body: JSON.stringify({ problem: { ...p, options: [] } }) });
    assert.equal(bad.status, 400);
    const rec = await (await fetch(`${base}/api/decide/history`, { method: "POST", headers: h, body: JSON.stringify({ title: "DB", mode: "manual", statement: "s", problem: p, evidence: [], analyses: [{ at: "", method: "m", weights: an.result.weights, ranking: an.result.ranking, totals: {}, recommended: an.result.recommended, result: an.result }] }) })).json();
    const md = await (await fetch(`${base}/api/decide/history/${rec.id}/export?format=md`, { headers: h })).text();
    assert.match(md, /# DB/);
    assert.equal((await fetch(`${base}/api/decide/history/${rec.id}/export?format=pptx`, { headers: h })).status, 400);
    const ag = await fetch(`${base}/api/decide/evaluate`, { method: "POST", headers: h, body: JSON.stringify({ problem: p, statement: "s", provider: "nope", model: "x" }) });
    assert.equal(ag.status, 403);
  } finally {
    server.close();
  }
});
