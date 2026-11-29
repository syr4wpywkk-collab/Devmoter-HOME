import { EPSILON } from "./normalization.ts";
import type { Option, OptionResult } from "./types.ts";

/**
 * Ranks eligible options by total (competition ranking: equal totals share a rank, "1-1-3").
 * Ties keep the user's option order so the result is deterministic. Ineligible options get rank null.
 */
export function rankResults(results: OptionResult[], options: Option[]): { ranking: string[]; ties: string[][] } {
  const order = new Map(options.map((o, i) => [o.id, i]));
  const eligible = results.filter((r) => r.eligible).sort((a, b) => b.total - a.total || (order.get(a.optionId)! - order.get(b.optionId)!));
  const ties: string[][] = [];
  let rank = 0;
  eligible.forEach((r, i) => {
    const prev = eligible[i - 1];
    if (!prev || Math.abs(prev.total - r.total) > EPSILON) rank = i + 1;
    else {
      const group = ties.find((t) => t.includes(prev.optionId));
      if (group) group.push(r.optionId);
      else ties.push([prev.optionId, r.optionId]);
    }
    r.rank = rank;
  });
  for (const r of results) if (!r.eligible) r.rank = null;
  return { ranking: eligible.map((r) => r.optionId), ties };
}
