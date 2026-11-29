import { analyze } from "./aggregation.ts";
import { EPSILON, normalizeWeights } from "./normalization.ts";
import type { AnalysisResult, DecisionProblem } from "./types.ts";

export type SweepPoint = { weight: number; totals: Record<string, number>; ranking: string[] };
export type Crossover = { weight: number; above: string; below: string };

/** Weights with `criterionId` fixed to `share`; the others keep their relative proportions. */
export function weightsWithShare(problem: DecisionProblem, criterionId: string, share: number): Record<string, number> {
  const base = normalizeWeights(problem.criteria);
  const rest = 1 - base[criterionId]!;
  return Object.fromEntries(
    problem.criteria.map((c) => [c.id, c.id === criterionId ? share : rest > EPSILON ? (base[c.id]! / rest) * (1 - share) : (1 - share) / Math.max(1, problem.criteria.length - 1)]),
  );
}

function totalsAt(problem: DecisionProblem, criterionId: string, share: number): AnalysisResult {
  return analyze(problem, { weightOverrides: weightsWithShare(problem, criterionId, share) });
}

/** Totals and ranking while one criterion's weight share moves from 0 to 1. */
export function weightSweep(problem: DecisionProblem, criterionId: string, steps = 20): SweepPoint[] {
  if (problem.criteria.length < 2 || !problem.criteria.some((c) => c.id === criterionId)) return [];
  return Array.from({ length: steps + 1 }, (_, i) => {
    const share = i / steps;
    const r = totalsAt(problem, criterionId, share);
    return { weight: share, totals: Object.fromEntries(r.results.map((x) => [x.optionId, x.total])), ranking: r.ranking };
  });
}

/** Weight shares where two eligible options swap order, refined by bisection. */
export function crossovers(problem: DecisionProblem, criterionId: string, steps = 40): Crossover[] {
  const sweep = weightSweep(problem, criterionId, steps);
  if (!sweep.length) return [];
  const ids = sweep[0]!.ranking;
  const found: Crossover[] = [];
  for (let a = 0; a < ids.length; a++)
    for (let b = a + 1; b < ids.length; b++) {
      const diff = (p: SweepPoint) => p.totals[ids[a]!]! - p.totals[ids[b]!]!;
      for (let i = 1; i < sweep.length; i++) {
        const d0 = diff(sweep[i - 1]!);
        const d1 = diff(sweep[i]!);
        if (Math.sign(d0) === Math.sign(d1) || Math.abs(d0) < EPSILON) continue;
        let lo = sweep[i - 1]!.weight;
        let hi = sweep[i]!.weight;
        for (let k = 0; k < 30; k++) {
          const mid = (lo + hi) / 2;
          const r = totalsAt(problem, criterionId, mid);
          const t = Object.fromEntries(r.results.map((x) => [x.optionId, x.total]));
          if (Math.sign(t[ids[a]!]! - t[ids[b]!]!) === Math.sign(d0)) lo = mid;
          else hi = mid;
        }
        const w = (lo + hi) / 2;
        found.push({ weight: w, above: d1 > 0 ? ids[a]! : ids[b]!, below: d1 > 0 ? ids[b]! : ids[a]! });
      }
    }
  return found.sort((x, y) => x.weight - y.weight);
}

export type StabilityRow = { criterionId: string; currentWeight: number; stable: boolean; nearestTopChange: number | null };

/** Whether the top option survives a +/- `delta` change of each criterion's weight share. */
export function rankStability(problem: DecisionProblem, delta = 0.05): { top: string | null; rows: StabilityRow[]; stable: boolean } {
  const base = analyze(problem);
  const top = base.ranking[0] ?? null;
  if (problem.criteria.length < 2) return { top, rows: [], stable: true };
  const rows = problem.criteria.map((c) => {
    const w = base.weights[c.id]!;
    const stable = [w - delta, w + delta].every((s) => totalsAt(problem, c.id, Math.min(1, Math.max(0, s))).ranking[0] === top);
    const changes = crossovers(problem, c.id).filter((x) => x.above === top || x.below === top).map((x) => Math.abs(x.weight - w));
    return { criterionId: c.id, currentWeight: w, stable, nearestTopChange: changes.length ? Math.min(...changes) : null };
  });
  return { top, rows, stable: rows.every((r) => r.stable) };
}

function valuesAt(problem: DecisionProblem, pick: (optionId: string, low: number, high: number, criterionId: string) => number, withinBudget = false) {
  const overrides: Record<string, Record<string, number>> = {};
  for (const o of problem.options)
    for (const c of problem.criteria) {
      const range = problem.matrix[o.id]?.[c.id]?.range;
      if (!range) continue;
      const cap = withinBudget && problem.budget?.criterionId === c.id && range.low <= problem.budget.limit ? problem.budget.limit : Infinity;
      (overrides[o.id] ??= {})[c.id] = pick(o.id, range.low, Math.min(range.high, cap), c.id);
    }
  return overrides;
}

export type UncertaintyRow = { optionId: string; worstTotal: number; bestTotal: number; bestRank: number; worstRank: number };

/** Best and worst achievable total and rank per option given the user's value ranges (budget ranges clipped to the limit). */
export function uncertaintyBounds(problem: DecisionProblem): UncertaintyRow[] {
  const dir = new Map(problem.criteria.map((c) => [c.id, c.direction]));
  const favorable = (low: number, high: number, cid: string) => (dir.get(cid) === "cost" ? low : high);
  const unfavorable = (low: number, high: number, cid: string) => (dir.get(cid) === "cost" ? high : low);
  const best = analyze(problem, { valueOverrides: valuesAt(problem, (_o, l, h, c) => favorable(l, h, c), true) });
  const worst = analyze(problem, { valueOverrides: valuesAt(problem, (_o, l, h, c) => unfavorable(l, h, c), true) });
  const total = (r: AnalysisResult, id: string) => r.results.find((x) => x.optionId === id)!.total;
  // Eligible if any bound keeps it within constraints (a range can straddle a budget limit).
  const eligible = problem.options.map((o) => o.id).filter((id) => [best, worst].some((r) => r.results.find((x) => x.optionId === id)!.eligible));
  return eligible.map((id) => {
    const others = eligible.filter((x) => x !== id);
    return {
      optionId: id,
      worstTotal: total(worst, id),
      bestTotal: total(best, id),
      bestRank: 1 + others.filter((x) => total(worst, x) > total(best, id) + EPSILON).length,
      worstRank: 1 + others.filter((x) => total(best, x) > total(worst, id) + EPSILON).length,
    };
  });
}

export type Scenario = { name: string; weights: Record<string, number> };

export function compareScenarios(problem: DecisionProblem, scenarios: Scenario[]) {
  return scenarios.map((s) => {
    const weights = Object.fromEntries(problem.criteria.map((c) => [c.id, s.weights[c.id] ?? 0]));
    try {
      const r = analyze(problem, { weightOverrides: weights });
      return { name: s.name, ranking: r.ranking, recommended: r.recommended, totals: Object.fromEntries(r.results.map((x) => [x.optionId, x.total])), error: null as string | null };
    } catch (e) {
      return { name: s.name, ranking: [] as string[], recommended: null, totals: {} as Record<string, number>, error: (e as Error).message };
    }
  });
}

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Share of simulated draws (uniform inside each user range) in which each option ranks first.
 * This is a property of the stated ranges, not a real-world probability of success.
 */
export function monteCarloWinShare(problem: DecisionProblem, samples = 500, seed = 1): Record<string, number> {
  const rand = mulberry32(seed);
  const wins: Record<string, number> = Object.fromEntries(problem.options.map((o) => [o.id, 0]));
  for (let i = 0; i < samples; i++) {
    const r = analyze(problem, { valueOverrides: valuesAt(problem, (_o, l, h) => l + (h - l) * rand()) });
    const top = r.ranking[0];
    if (top) wins[top] = (wins[top] ?? 0) + 1;
  }
  return Object.fromEntries(Object.entries(wins).map(([k, v]) => [k, v / samples]));
}

/** Options not dominated on the two criteria (normalized, higher is better). */
export function paretoFront(result: AnalysisResult, xCriterion: string, yCriterion: string): string[] {
  const pts = result.results
    .filter((r) => r.eligible)
    .map((r) => ({ id: r.optionId, x: r.contributions.find((c) => c.criterionId === xCriterion)?.normalized, y: r.contributions.find((c) => c.criterionId === yCriterion)?.normalized }))
    .filter((p): p is { id: string; x: number; y: number } => typeof p.x === "number" && typeof p.y === "number");
  return pts.filter((p) => !pts.some((q) => q !== p && q.x >= p.x && q.y >= p.y && (q.x > p.x || q.y > p.y))).map((p) => p.id);
}
