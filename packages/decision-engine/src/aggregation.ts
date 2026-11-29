import { checkBudget, checkMandatory } from "./constraints.ts";
import { EPSILON, normalizeAssessment, normalizeWeights, ordinalLevelValues } from "./normalization.ts";
import { rankResults } from "./ranking.ts";
import type { AnalysisResult, Assumption, Contribution, DecisionProblem, OptionResult } from "./types.ts";
import { assertValidProblem } from "./validation.ts";

export type AnalyzeOptions = { weightOverrides?: Record<string, number>; valueOverrides?: Record<string, Record<string, number>> };

/** S_i = sum_j w_j * s_ij with weights normalized to 1 and s_ij on a 0-100 benefit scale. */
export function analyze(problem: DecisionProblem, opts: AnalyzeOptions = {}): AnalysisResult {
  assertValidProblem(problem);
  const weights = normalizeWeights(problem.criteria, opts.weightOverrides);
  const policy = problem.missingPolicy ?? "renormalize";
  const minCoverage = problem.minCoverage ?? 0.6;
  const assumptions: Assumption[] = [];
  for (const c of problem.criteria) {
    if (c.scale.kind === "ordinal" && ordinalLevelValues(c).assumedEqualInterval)
      assumptions.push({ criterionId: c.id, message: `"${c.name}" levels are treated as equally spaced (0-100); set level values to change this.` });
    if (c.direction === "cost") assumptions.push({ criterionId: c.id, message: `"${c.name}" is a cost: lower raw values score higher.` });
  }

  const results: OptionResult[] = problem.options.map((o) => {
    const row = problem.matrix[o.id] ?? {};
    const contributions: Contribution[] = [];
    const missing: string[] = [];
    const violations = [];
    let covered = 0;
    for (const c of problem.criteria) {
      const a = row[c.id];
      const override = opts.valueOverrides?.[o.id]?.[c.id];
      const effective = override !== undefined ? { ...(a ?? { source: "manual" as const }), value: override, levelProbabilities: undefined } : a;
      const normalized = normalizeAssessment(c, effective);
      if (normalized === null) missing.push(c.id);
      else covered += weights[c.id]!;
      contributions.push({ criterionId: c.id, weight: weights[c.id]!, normalized, contribution: normalized === null ? 0 : weights[c.id]! * normalized });
      const v = checkMandatory(c, effective);
      if (v) violations.push(v);
    }
    if (problem.budget) {
      const bid = problem.budget.criterionId;
      const override = opts.valueOverrides?.[o.id]?.[bid];
      const v = checkBudget(problem.budget, override !== undefined ? { ...(row[bid] ?? { source: "manual" as const }), value: override } : row[bid]);
      if (v) violations.push(v);
    }
    let total = contributions.reduce((s, x) => s + x.contribution, 0);
    if (policy === "renormalize" && covered > EPSILON && covered < 1 - EPSILON) {
      total = total / covered;
      for (const x of contributions) x.contribution = x.contribution / covered;
    }
    const eligible = violations.length === 0 && !(policy === "exclude-option" && missing.length > 0);
    return { optionId: o.id, total, contributions, missing, coverage: covered, violations, eligible, rank: null };
  });

  const { ranking, ties } = rankResults(results, problem.options);
  const top = ranking[0] ?? null;
  const topResult = results.find((r) => r.optionId === top);
  const topTied = ties.some((t) => t.includes(top ?? ""));
  const needsMoreInformation = !topResult || topResult.coverage < minCoverage || topTied || results.every((r) => !r.eligible);
  return { weights, results, ranking, recommended: needsMoreInformation ? null : top, needsMoreInformation, assumptions, ties };
}
