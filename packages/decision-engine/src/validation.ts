import type { DecisionProblem } from "./types.ts";

export class DecisionValidationError extends Error {
  issues: string[];
  constructor(issues: string[]) {
    super(`Invalid decision problem: ${issues.join("; ")}`);
    this.name = "DecisionValidationError";
    this.issues = issues;
  }
}

const finite = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n);

export function validateProblem(problem: DecisionProblem): string[] {
  const issues: string[] = [];
  if (!Array.isArray(problem.options) || problem.options.length === 0) issues.push("at least one option is required");
  if (!Array.isArray(problem.criteria) || problem.criteria.length === 0) issues.push("at least one criterion is required");
  const ids = new Set<string>();
  for (const item of [...(problem.options ?? []), ...(problem.criteria ?? [])]) {
    if (!item.id || typeof item.id !== "string") issues.push("every option and criterion needs an id");
    else if (ids.has(item.id)) issues.push(`duplicate id ${item.id}`);
    ids.add(item.id);
  }
  for (const c of problem.criteria ?? []) {
    if (!finite(c.weight) || c.weight < 0) issues.push(`criterion ${c.id} weight must be a finite number >= 0`);
    if (c.direction !== "benefit" && c.direction !== "cost") issues.push(`criterion ${c.id} direction must be benefit or cost`);
    if (c.scale?.kind === "numeric") {
      if (!finite(c.scale.min) || !finite(c.scale.max) || c.scale.max <= c.scale.min) issues.push(`criterion ${c.id} numeric scale needs min < max`);
    } else if (c.scale?.kind === "ordinal") {
      if (!Array.isArray(c.scale.levels) || c.scale.levels.length < 2) issues.push(`criterion ${c.id} ordinal scale needs at least 2 levels`);
      if (c.scale.values && (c.scale.values.length !== c.scale.levels.length || !c.scale.values.every((v) => finite(v) && v >= 0 && v <= 100)))
        issues.push(`criterion ${c.id} level values must be one 0-100 number per level`);
    } else issues.push(`criterion ${c.id} has an unknown scale`);
  }
  const total = (problem.criteria ?? []).reduce((s, c) => s + (finite(c.weight) ? c.weight : 0), 0);
  if ((problem.criteria ?? []).length > 0 && total <= 0) issues.push("criteria weights must not all be zero");
  for (const [optionId, row] of Object.entries(problem.matrix ?? {})) {
    for (const [criterionId, a] of Object.entries(row ?? {})) {
      if (!a) continue;
      if (a.value !== null && !finite(a.value)) issues.push(`value for ${optionId}/${criterionId} must be finite or null`);
      if (a.range && (!finite(a.range.low) || !finite(a.range.high) || a.range.low > a.range.high)) issues.push(`range for ${optionId}/${criterionId} needs low <= high`);
    }
  }
  return issues;
}

export function assertValidProblem(problem: DecisionProblem): void {
  const issues = validateProblem(problem);
  if (issues.length) throw new DecisionValidationError(issues);
}
