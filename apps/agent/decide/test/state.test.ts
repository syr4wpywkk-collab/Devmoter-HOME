import assert from "node:assert/strict";
import { test } from "node:test";
import { analyze } from "../../../../packages/decision-engine/src/index.ts";
import { reducer, sampleDraft, totalsDiff } from "../src/features/decide/state.ts";

test("sample excludes the option that sends data outside", () => {
  const r = analyze(sampleDraft().problem);
  assert.equal(r.results.find((x) => x.optionId === "saas")!.eligible, false);
  assert.ok(r.recommended);
});

test("weight slider changes recalculate the ranking locally", () => {
  let d = sampleDraft();
  const before = analyze(d.problem).ranking[0];
  d = reducer(d, { type: "updateCriterion", id: "cost", patch: { weight: 100 } });
  d = reducer(d, { type: "updateCriterion", id: "ops", patch: { weight: 0 } });
  d = reducer(d, { type: "updateCriterion", id: "scale", patch: { weight: 0 } });
  const after = analyze(d.problem).ranking[0];
  assert.equal(before, "pg");
  assert.equal(after, "sqlite");
});

test("adding/removing options and criteria keeps the matrix consistent", () => {
  let d = sampleDraft();
  d = reducer(d, { type: "addOption" });
  const added = d.problem.options.at(-1)!.id;
  d = reducer(d, { type: "setCell", optionId: added, criterionId: "ops", patch: { value: 1 } });
  assert.equal(d.problem.matrix[added]!.ops!.value, 1);
  d = reducer(d, { type: "removeCriterion", id: "ops" });
  assert.equal(d.problem.matrix.pg!.ops, undefined);
  d = reducer(d, { type: "removeOption", id: added });
  assert.equal(d.problem.matrix[added], undefined);
  assert.deepEqual(totalsDiff({ a: 1 }, { a: 3, b: 2 }), [{ id: "a", before: 1, after: 3, delta: 2 }, { id: "b", before: null, after: 2, delta: null }]);
});
