import type { Assessment, Criterion } from "./types.ts";

export const EPSILON = 1e-9;

export function normalizeWeights(criteria: Criterion[], overrides: Record<string, number> = {}): Record<string, number> {
  const raw = criteria.map((c) => [c.id, Math.max(0, overrides[c.id] ?? c.weight)] as const);
  const total = raw.reduce((s, [, w]) => s + w, 0);
  if (total <= 0) throw new RangeError("criteria weights must not all be zero");
  return Object.fromEntries(raw.map(([id, w]) => [id, w / total]));
}

/** Level values on the common 0-100 scale, before direction is applied. */
export function ordinalLevelValues(criterion: Criterion): { values: number[]; assumedEqualInterval: boolean } {
  if (criterion.scale.kind !== "ordinal") throw new TypeError(`${criterion.id} is not ordinal`);
  const n = criterion.scale.levels.length;
  if (criterion.scale.values) return { values: [...criterion.scale.values], assumedEqualInterval: false };
  return { values: Array.from({ length: n }, (_, i) => (n === 1 ? 100 : (i / (n - 1)) * 100)), assumedEqualInterval: true };
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

function orient(criterion: Criterion, v: number): number {
  return criterion.direction === "cost" ? 100 - v : v;
}

/** Converts a raw value to 0-100 where higher is always better. */
export function normalizeValue(criterion: Criterion, raw: number): number {
  if (criterion.scale.kind === "numeric") {
    const { min, max } = criterion.scale;
    return orient(criterion, clamp(((raw - min) / (max - min)) * 100, 0, 100));
  }
  const { values } = ordinalLevelValues(criterion);
  const pos = clamp(raw, 0, values.length - 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  const v = values[lo]! + (values[hi]! - values[lo]!) * (pos - lo);
  return orient(criterion, v);
}

/**
 * Normalized value for an assessment. A Jev Score with level probabilities is mapped through the
 * user's level values (sum p_k * value_k) instead of treating the expected index as equal-interval.
 */
export function normalizeAssessment(criterion: Criterion, a: Assessment | undefined): number | null {
  if (!a) return null;
  if (criterion.scale.kind === "ordinal" && a.levelProbabilities) {
    const { values } = ordinalLevelValues(criterion);
    let sum = 0;
    let mass = 0;
    for (const [k, p] of Object.entries(a.levelProbabilities)) {
      const i = Number(k);
      if (!Number.isInteger(i) || i < 0 || i >= values.length || !Number.isFinite(p) || p < 0) continue;
      sum += p * values[i]!;
      mass += p;
    }
    if (mass > EPSILON) return orient(criterion, sum / mass);
  }
  if (a.value === null || !Number.isFinite(a.value)) return null;
  return normalizeValue(criterion, a.value);
}
