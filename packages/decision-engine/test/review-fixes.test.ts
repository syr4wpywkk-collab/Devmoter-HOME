import assert from "node:assert/strict";
import { test } from "node:test";
import { analyze, compareScenarios, crossovers, monteCarloWinShare, rankStability, weightSweep } from "../src/index.ts";
import { laptopProblem } from "./fixtures.ts";
import type { DecisionProblem } from "../src/index.ts";

const analyzeTotal = (p: DecisionProblem, id: string) => analyze(p).results.find((r) => r.optionId === id)!.total;

test("sensitivity with a single criterion returns empty results instead of throwing", () => {
  const p = laptopProblem();
  p.criteria = [p.criteria[0]!];
  assert.deepEqual(weightSweep(p, "price"), []);
  assert.deepEqual(crossovers(p, "price"), []);
  assert.deepEqual(rankStability(p).rows, []);
});

test("a scenario that no longer validates is reported, not thrown", () => {
  const p = laptopProblem();
  const [s] = compareScenarios(p, [{ name: "only-gone", weights: { gone: 1, price: 0, perf: 0, battery: 0 } }]);
  assert.ok(s!.error);
  assert.deepEqual(s!.ranking, []);
});

test("simulated values also drive budget checks", () => {
  const p = laptopProblem();
  p.budget = { criterionId: "price", limit: 1000 };
  p.matrix.b!.price = { value: 800, source: "manual", range: { low: 1100, high: 1500 } };
  const share = monteCarloWinShare(p, 50, 3);
  assert.equal(share.b, 0);
  assert.equal(analyze(p, { valueOverrides: { b: { price: 1200 } } }).results.find((r) => r.optionId === "b")!.eligible, false);
});

test("uncertainty bounds keep an option whose range straddles the budget", async () => {
  const { uncertaintyBounds } = await import("../src/index.ts");
  const p = laptopProblem();
  p.criteria[0]!.direction = "benefit";
  p.budget = { criterionId: "price", limit: 1000 };
  p.matrix.b!.price = { value: 800, source: "manual", range: { low: 700, high: 1300 } };
  const b = uncertaintyBounds(p).find((r) => r.optionId === "b")!;
  assert.ok(b);
  const capped = laptopProblem();
  capped.criteria[0]!.direction = "benefit";
  capped.matrix.b!.price = { value: 1000, source: "manual" };
  assert.equal(b.bestTotal, analyzeTotal(capped, "b"));
});
