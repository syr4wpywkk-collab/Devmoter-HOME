import type { Assessment, Budget, Criterion, Violation } from "./types.ts";

export function checkMandatory(criterion: Criterion, a: Assessment | undefined): Violation | null {
  const rule = criterion.mandatory;
  if (!rule) return null;
  if (rule.kind === "yes") {
    const p = a?.yesProbability;
    if (p === undefined || !Number.isFinite(p)) return { criterionId: criterion.id, reason: "required yes/no condition has not been evaluated", uncertain: true };
    if (p < rule.threshold) return { criterionId: criterion.id, reason: `P(yes)=${p.toFixed(2)} is below the required ${rule.threshold}`, uncertain: p >= 0.5 };
    return null;
  }
  const v = a?.value;
  if (v === null || v === undefined) return { criterionId: criterion.id, reason: "required value is missing", uncertain: true };
  if (rule.kind === "min" && v < rule.value) return { criterionId: criterion.id, reason: `${v} is below the required minimum ${rule.value}` };
  if (rule.kind === "max" && v > rule.value) return { criterionId: criterion.id, reason: `${v} exceeds the allowed maximum ${rule.value}` };
  if (rule.kind === "equals" && v !== rule.value) return { criterionId: criterion.id, reason: `${v} does not equal the required ${rule.value}` };
  return null;
}

export function checkBudget(budget: Budget | undefined, a: Assessment | undefined): Violation | null {
  if (!budget) return null;
  const v = a?.value;
  if (v === null || v === undefined) return { criterionId: budget.criterionId, reason: "cost is unknown, so the budget cannot be checked", uncertain: true };
  if (v > budget.limit) return { criterionId: budget.criterionId, reason: `cost ${v} exceeds the budget ${budget.limit}` };
  return null;
}
