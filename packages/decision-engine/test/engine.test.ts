import assert from "node:assert/strict";
import { test } from "node:test";
import {
  analyze, compareScenarios, crossovers, DecisionValidationError, monteCarloWinShare, normalizeAssessment, normalizeValue,
  normalizeWeights, paretoFront, rankStability, uncertaintyBounds, weightSweep,
} from "../src/index.ts";
import { laptopProblem } from "./fixtures.ts";

const close = (a: number, b: number, eps = 1e-6) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);

test("weights normalize to 1", () => {
  const w = normalizeWeights(laptopProblem().criteria);
  close(Object.values(w).reduce((s, x) => s + x, 0), 1);
  close(w.price!, 0.4);
  assert.throws(() => normalizeWeights([{ ...laptopProblem().criteria[0]!, weight: 0 }]));
});

test("cost criteria are reversed and benefit criteria are not", () => {
  const [price, , battery] = laptopProblem().criteria;
  close(normalizeValue(price!, 500), 75);
  close(normalizeValue(battery!, 5), 25);
  close(normalizeValue(price!, 5000), 0);
});

test("weighted total matches S_i = sum w_j * s_ij", () => {
  const r = analyze(laptopProblem());
  const a = r.results.find((x) => x.optionId === "a")!;
  close(a.total, 0.4 * 20 + 0.4 * 100 + 0.2 * 50);
  const b = r.results.find((x) => x.optionId === "b")!;
  close(b.total, 0.4 * 60 + 0.4 * 50 + 0.2 * 60);
  assert.deepEqual(r.ranking, ["a", "b", "c"]);
  assert.equal(r.recommended, "a");
  assert.ok(r.assumptions.some((x) => x.criterionId === "perf" && /equally spaced/.test(x.message)));
});

test("Jev score probabilities map through user level values, not equal intervals", () => {
  const perf = { ...laptopProblem().criteria[1]!, scale: { kind: "ordinal" as const, levels: ["low", "mid", "high"], values: [0, 80, 100] } };
  close(normalizeAssessment(perf, { value: 1, source: "jev", levelProbabilities: { "0": 0.5, "2": 0.5 } })!, 50);
  close(normalizeAssessment(perf, { value: 1, source: "manual" })!, 80);
});

test("mandatory violation excludes a high-scoring option", () => {
  const p = laptopProblem();
  p.criteria[2]!.mandatory = { kind: "min", value: 12 };
  const r = analyze(p);
  const a = r.results.find((x) => x.optionId === "a")!;
  assert.equal(a.eligible, false);
  assert.equal(a.rank, null);
  assert.deepEqual(r.ranking, ["b"]);
});

test("budget limit flags options over budget", () => {
  const p = laptopProblem();
  p.budget = { criterionId: "price", limit: 1000 };
  assert.deepEqual(analyze(p).ranking, ["b"]);
});

test("Noul mandatory rule uses P(yes) threshold", () => {
  const p = laptopProblem();
  p.criteria.push({ id: "warranty", name: "Warranty", weight: 0, direction: "benefit", scale: { kind: "numeric", min: 0, max: 1 }, mandatory: { kind: "yes", threshold: 0.8 } });
  p.matrix.a!.warranty = { value: null, source: "jev", yesProbability: 0.6 };
  p.matrix.b!.warranty = { value: null, source: "jev", yesProbability: 0.9 };
  const r = analyze(p);
  assert.deepEqual(r.ranking, ["b"]);
});

test("missing values renormalize over covered weight and lower coverage", () => {
  const p = laptopProblem();
  p.matrix.a!.perf = undefined;
  const a = analyze(p).results.find((x) => x.optionId === "a")!;
  assert.deepEqual(a.missing, ["perf"]);
  close(a.coverage, 0.6);
  close(a.total, (0.4 * 20 + 0.2 * 50) / 0.6);
  p.missingPolicy = "exclude-option";
  assert.equal(analyze(p).results.find((x) => x.optionId === "a")!.eligible, false);
});

test("low coverage asks for more information instead of recommending", () => {
  const p = laptopProblem();
  for (const id of ["a", "b", "c"]) p.matrix[id] = { battery: p.matrix[id]!.battery };
  const r = analyze(p);
  assert.equal(r.recommended, null);
  assert.equal(r.needsMoreInformation, true);
});

test("ties share a rank and block a recommendation", () => {
  const p = laptopProblem();
  p.matrix.c = structuredClone(p.matrix.a!);
  const r = analyze(p);
  assert.deepEqual(r.ties, [["a", "c"]]);
  assert.equal(r.results.find((x) => x.optionId === "c")!.rank, 1);
  assert.equal(r.results.find((x) => x.optionId === "b")!.rank, 3);
  assert.equal(r.recommended, null);
});

test("invalid input is rejected", () => {
  const p = laptopProblem();
  p.matrix.a!.price = { value: Number.NaN, source: "manual" };
  assert.throws(() => analyze(p), DecisionValidationError);
  assert.throws(() => analyze({ ...laptopProblem(), options: [] }), DecisionValidationError);
});

test("weight override recalculates locally", () => {
  const r = analyze(laptopProblem(), { weightOverrides: { price: 90, perf: 5, battery: 5 } });
  assert.equal(r.ranking[0], "b");
});

test("sensitivity: sweep, crossover, stability", () => {
  const p = laptopProblem();
  const sweep = weightSweep(p, "price", 10);
  assert.equal(sweep.length, 11);
  assert.equal(sweep[0]!.ranking[0], "a");
  assert.equal(sweep[10]!.ranking[0], "b");
  const x = crossovers(p, "price").find((c) => c.above === "b" && c.below === "a")!;
  // a: 20p + (1-p)(2/3*100+1/3*50)=..., b: 60p + (1-p)(2/3*50+1/3*80)
  const ta = (s: number) => 20 * s + (1 - s) * (100 * 2 / 3 + 50 / 3);
  const tb = (s: number) => 60 * s + (1 - s) * (50 * 2 / 3 + 60 / 3);
  close(ta(x.weight), tb(x.weight), 1e-4);
  const st = rankStability(p, 0.05);
  assert.equal(st.top, "a");
  assert.ok(st.rows.every((r) => r.currentWeight > 0));
});

test("uncertainty bounds and Monte Carlo use stated ranges", () => {
  const p = laptopProblem();
  p.matrix.c!.perf = { value: 3, source: "manual", range: { low: 2, high: 4 } };
  p.matrix.c!.price = { value: 1200, source: "manual", range: { low: 400, high: 1200 } };
  const rows = uncertaintyBounds(p);
  const c = rows.find((r) => r.optionId === "c")!;
  assert.equal(c.bestRank, 1);
  assert.ok(c.bestTotal > c.worstTotal);
  const share = monteCarloWinShare(p, 200, 7);
  close(Object.values(share).reduce((s, v) => s + v, 0), 1);
  assert.deepEqual(monteCarloWinShare(p, 50, 3), monteCarloWinShare(p, 50, 3));
});

test("scenarios and pareto front", () => {
  const p = laptopProblem();
  const s = compareScenarios(p, [{ name: "cheap", weights: { price: 1, perf: 0, battery: 0 } }, { name: "fast", weights: { price: 0, perf: 1, battery: 0 } }]);
  assert.equal(s[0]!.ranking[0], "b");
  assert.equal(s[1]!.ranking[0], "a");
  assert.deepEqual(paretoFront(analyze(p), "price", "perf").sort(), ["a", "b", "c"]);
  p.matrix.c!.perf = { value: 1, source: "manual" };
  assert.deepEqual(paretoFront(analyze(p), "price", "perf").sort(), ["a", "b"]);
});
