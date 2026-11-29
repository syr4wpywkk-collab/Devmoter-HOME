import assert from "node:assert/strict";
import { test } from "node:test";
import { analyze, paretoFront, weightSweep } from "../../decision-engine/src/index.ts";
import { laptopProblem } from "../../decision-engine/test/fixtures.ts";
import { choiceProbabilityPie, contributionStack, criterionBars, heatmap, radarProfiles, rawValueBar, sensitivityLine, totalScoreBar, tradeoffScatter, waterfall, weightsDonut } from "../src/index.ts";

const p = laptopProblem();
const a = analyze(p);
const near = (x: number, y: number) => assert.ok(Math.abs(x - y) < 0.01, `${x} vs ${y}`);

test("chart values come from the analysis, not invented", () => {
  const w = weightsDonut(p, a);
  near((w.config.data.datasets[0]!.data as number[]).reduce((s, x) => s + x, 0), 100);
  const t = totalScoreBar(p, a);
  for (const row of t.table.rows) near(row[2] as number, a.results.find((r) => p.options.find((o) => o.id === r.optionId)!.name === row[0])!.total);
  assert.equal(t.config.data.labels![0], "Laptop A");
  const s = contributionStack(p, a);
  s.table.rows.forEach((row, i) => near((row.slice(1) as number[]).reduce((x, y) => x + y, 0), a.results[i]!.total));
  const wf = waterfall(p, a, "a");
  near(wf.table.rows.at(-1)![1] as number, a.results[0]!.total);
  const cb = criterionBars(p, a);
  assert.equal(cb.table.rows[0]![1], 20);
  assert.equal(radarProfiles(p, a).kind, "radar");
  assert.deepEqual(rawValueBar(p, "price").config.data.datasets[0]!.data, [1600, 800, 1200]);
  const cells = heatmap(p, a);
  assert.equal(cells.length, 9);
  assert.equal(cells.find((c) => c.optionId === "a" && c.criterionId === "perf")!.value, 100);
});

test("sensitivity, scatter and choice charts match their sources", () => {
  const sweep = weightSweep(p, "price", 4);
  const l = sensitivityLine(p, sweep, "price");
  assert.equal(l.config.data.labels!.length, 5);
  near(l.table.rows[0]![1] as number, sweep[0]!.totals.a!);
  const sc = tradeoffScatter(p, a, "price", "perf", paretoFront(a, "price", "perf"));
  assert.equal(sc.config.data.datasets.length, 3);
  const pie = choiceProbabilityPie({ probabilities: { A: 0.7, B: 0.3 }, confidence: 0.4 });
  assert.deepEqual(pie.config.data.datasets[0]!.data, [70, 30]);
  assert.match(pie.description, /Not a real-world success rate/);
});
