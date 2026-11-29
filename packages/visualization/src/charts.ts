import type { AnalysisResult, DecisionProblem } from "../../decision-engine/src/index.ts";
import type { SweepPoint } from "../../decision-engine/src/index.ts";

/** Okabe-Ito palette: distinguishable with common color-vision deficiencies. */
export const PALETTE = ["#0072B2", "#E69F00", "#009E73", "#CC79A7", "#56B4E9", "#D55E00", "#F0E442", "#000000"];
export const color = (i: number) => PALETTE[i % PALETTE.length];

export type ChartKind = "pie" | "doughnut" | "bar" | "radar" | "line" | "scatter";

/** A chart is its Chart.js config plus a plain table of the same numbers for screen readers and export. */
export type ChartSpec = {
  id: string;
  title: string;
  description: string;
  kind: ChartKind;
  config: { type: ChartKind; data: { labels?: string[]; datasets: Record<string, unknown>[] }; options: Record<string, unknown> };
  table: { columns: string[]; rows: (string | number)[][] };
};

const round = (n: number, d = 1) => Math.round(n * 10 ** d) / 10 ** d;
const names = (p: DecisionProblem) => new Map(p.options.map((o) => [o.id, o.name]));
const cnames = (p: DecisionProblem) => new Map(p.criteria.map((c) => [c.id, c.name]));
const baseOptions = (extra: Record<string, unknown> = {}) => ({ responsive: true, maintainAspectRatio: false, animation: false, ...extra });

export function weightsDonut(p: DecisionProblem, a: AnalysisResult): ChartSpec {
  const labels = p.criteria.map((c) => c.name);
  const values = p.criteria.map((c) => round(a.weights[c.id]! * 100, 2));
  return {
    id: "weights",
    title: "Criterion weights",
    description: "Share of the total weight each criterion carries (sums to 100%).",
    kind: "doughnut",
    config: { type: "doughnut", data: { labels, datasets: [{ label: "Weight %", data: values, backgroundColor: labels.map((_, i) => color(i)) }] }, options: baseOptions() },
    table: { columns: ["Criterion", "Weight %"], rows: labels.map((l, i) => [l, values[i]!]) },
  };
}

/** Jev Choice probabilities: the model's distribution over options, not real-world odds. */
export function choiceProbabilityPie(choice: { probabilities: Record<string, number>; confidence: number }): ChartSpec {
  const labels = Object.keys(choice.probabilities);
  const values = labels.map((l) => round(choice.probabilities[l]! * 100, 1));
  return {
    id: "choice",
    title: "Jev choice probabilities",
    description: `Jev's probability for each option being the best fit (model confidence ${round(choice.confidence * 100)}%). Not a real-world success rate.`,
    kind: "pie",
    config: { type: "pie", data: { labels, datasets: [{ label: "Probability %", data: values, backgroundColor: labels.map((_, i) => color(i)) }] }, options: baseOptions() },
    table: { columns: ["Option", "Probability %"], rows: labels.map((l, i) => [l, values[i]!]) },
  };
}

export function totalScoreBar(p: DecisionProblem, a: AnalysisResult): ChartSpec {
  const n = names(p);
  const sorted = [...a.results].sort((x, y) => (x.rank ?? 1e9) - (y.rank ?? 1e9) || y.total - x.total);
  const labels = sorted.map((r) => `${n.get(r.optionId)}${r.eligible ? "" : " (excluded)"}`);
  const values = sorted.map((r) => round(r.total, 2));
  return {
    id: "totals",
    title: "Overall score",
    description: "Weighted total on a 0-100 scale; excluded options violate a required condition.",
    kind: "bar",
    config: {
      type: "bar",
      data: { labels, datasets: [{ label: "Score", data: values, backgroundColor: sorted.map((r) => (r.eligible ? color(0) : "#9CA3AF")) }] },
      options: baseOptions({ indexAxis: "y", scales: { x: { min: 0, max: 100 } } }),
    },
    table: { columns: ["Option", "Rank", "Score"], rows: sorted.map((r, i) => [n.get(r.optionId)!, r.rank ?? "excluded", values[i]!]) },
  };
}

export function criterionBars(p: DecisionProblem, a: AnalysisResult): ChartSpec {
  const n = names(p);
  const labels = p.criteria.map((c) => c.name);
  const datasets = a.results.map((r, i) => ({
    label: n.get(r.optionId),
    data: p.criteria.map((c) => {
      const v = r.contributions.find((x) => x.criterionId === c.id)?.normalized;
      return v === null || v === undefined ? null : round(v, 2);
    }),
    backgroundColor: color(i),
  }));
  return {
    id: "criteria",
    title: "Score by criterion",
    description: "Each option's 0-100 value per criterion (higher is better; cost criteria are already reversed). Gaps are missing values.",
    kind: "bar",
    config: { type: "bar", data: { labels, datasets }, options: baseOptions({ scales: { y: { min: 0, max: 100 } } }) },
    table: { columns: ["Option", ...labels], rows: datasets.map((d) => [String(d.label), ...d.data.map((v) => (v === null ? "-" : v))]) },
  };
}

export function rawValueBar(p: DecisionProblem, criterionId: string): ChartSpec {
  const c = p.criteria.find((x) => x.id === criterionId)!;
  const labels = p.options.map((o) => o.name);
  const values = p.options.map((o) => p.matrix[o.id]?.[criterionId]?.value ?? null);
  const unit = c.scale.kind === "numeric" && c.scale.unit ? ` (${c.scale.unit})` : "";
  return {
    id: `raw-${criterionId}`,
    title: `${c.name}${unit}`,
    description: `Raw ${c.name} values as entered${c.direction === "cost" ? "; lower is better" : ""}.`,
    kind: "bar",
    config: { type: "bar", data: { labels, datasets: [{ label: c.name, data: values, backgroundColor: color(1) }] }, options: baseOptions() },
    table: { columns: ["Option", `${c.name}${unit}`], rows: labels.map((l, i) => [l, values[i] ?? "-"]) },
  };
}

export function radarProfiles(p: DecisionProblem, a: AnalysisResult): ChartSpec {
  const spec = criterionBars(p, a);
  const datasets = spec.config.data.datasets.map((d, i) => ({ ...d, backgroundColor: `${color(i)}33`, borderColor: color(i), fill: true }));
  return { ...spec, id: "radar", title: "Option profiles", kind: "radar", config: { type: "radar", data: { ...spec.config.data, datasets }, options: baseOptions({ scales: { r: { min: 0, max: 100 } } }) } };
}

export function contributionStack(p: DecisionProblem, a: AnalysisResult): ChartSpec {
  const n = names(p);
  const labels = a.results.map((r) => n.get(r.optionId)!);
  const datasets = p.criteria.map((c, i) => ({ label: c.name, data: a.results.map((r) => round(r.contributions.find((x) => x.criterionId === c.id)!.contribution, 2)), backgroundColor: color(i) }));
  return {
    id: "stack",
    title: "What makes up each score",
    description: "Weighted contribution of each criterion to the option's total.",
    kind: "bar",
    config: { type: "bar", data: { labels, datasets }, options: baseOptions({ scales: { x: { stacked: true }, y: { stacked: true, min: 0, max: 100 } } }) },
    table: { columns: ["Option", ...p.criteria.map((c) => c.name)], rows: labels.map((l, i) => [l, ...datasets.map((d) => d.data[i]!)]) },
  };
}

export function sensitivityLine(p: DecisionProblem, sweep: SweepPoint[], criterionId: string): ChartSpec {
  const n = names(p);
  const labels = sweep.map((s) => `${round(s.weight * 100, 0)}%`);
  const ids = Object.keys(sweep[0]?.totals ?? {});
  const datasets = ids.map((id, i) => ({ label: n.get(id), data: sweep.map((s) => round(s.totals[id]!, 2)), borderColor: color(i), backgroundColor: color(i), pointRadius: 0 }));
  const cname = cnames(p).get(criterionId);
  return {
    id: "sensitivity",
    title: `Score as the weight of "${cname}" changes`,
    description: `Totals when ${cname} carries 0-100% of the weight; other weights keep their proportions. Crossing lines are rank changes.`,
    kind: "line",
    config: { type: "line", data: { labels, datasets }, options: baseOptions({ scales: { y: { min: 0, max: 100 } } }) },
    table: { columns: [`${cname} weight`, ...ids.map((id) => n.get(id)!)], rows: sweep.map((s, i) => [labels[i]!, ...ids.map((id) => round(s.totals[id]!, 2))]) },
  };
}

export function tradeoffScatter(p: DecisionProblem, a: AnalysisResult, xId: string, yId: string, pareto: string[] = []): ChartSpec {
  const n = names(p);
  const c = cnames(p);
  const pts = a.results.map((r) => ({ id: r.optionId, x: r.contributions.find((k) => k.criterionId === xId)?.normalized ?? null, y: r.contributions.find((k) => k.criterionId === yId)?.normalized ?? null }));
  const datasets = pts.filter((pt) => pt.x !== null && pt.y !== null).map((pt, i) => ({ label: `${n.get(pt.id)}${pareto.includes(pt.id) ? " ★" : ""}`, data: [{ x: round(pt.x!, 2), y: round(pt.y!, 2) }], backgroundColor: color(i), pointRadius: pareto.includes(pt.id) ? 8 : 5 }));
  return {
    id: "scatter",
    title: `${c.get(xId)} vs ${c.get(yId)}`,
    description: "Trade-off on two criteria (0-100, higher is better). ★ marks options no other option beats on both.",
    kind: "scatter",
    config: { type: "scatter", data: { datasets }, options: baseOptions({ scales: { x: { min: 0, max: 100, title: { display: true, text: c.get(xId) } }, y: { min: 0, max: 100, title: { display: true, text: c.get(yId) } } } }) },
    table: { columns: ["Option", c.get(xId)!, c.get(yId)!], rows: pts.map((pt) => [n.get(pt.id)!, pt.x === null ? "-" : round(pt.x, 2), pt.y === null ? "-" : round(pt.y, 2)]) },
  };
}

/** Floating bars from 0 to the total, one step per criterion contribution, for one option. */
export function waterfall(p: DecisionProblem, a: AnalysisResult, optionId: string): ChartSpec {
  const r = a.results.find((x) => x.optionId === optionId)!;
  let acc = 0;
  const steps = p.criteria.map((c) => {
    const v = r.contributions.find((x) => x.criterionId === c.id)!.contribution;
    const bar = [round(acc, 2), round(acc + v, 2)];
    acc += v;
    return { label: c.name, bar, value: round(v, 2) };
  });
  const labels = [...steps.map((s) => s.label), "Total"];
  const data = [...steps.map((s) => s.bar), [0, round(r.total, 2)]];
  return {
    id: "waterfall",
    title: `How ${names(p).get(optionId)} reaches its score`,
    description: "Each criterion adds its weighted contribution; the last bar is the total.",
    kind: "bar",
    config: { type: "bar", data: { labels, datasets: [{ label: "Contribution", data, backgroundColor: labels.map((_, i) => (i === labels.length - 1 ? color(0) : color(2))) }] }, options: baseOptions({ scales: { y: { min: 0, max: 100 } } }) },
    table: { columns: ["Step", "Contribution"], rows: [...steps.map((s) => [s.label, s.value] as (string | number)[]), ["Total", round(r.total, 2)]] },
  };
}

export type HeatCell = { optionId: string; criterionId: string; value: number | null; background: string; foreground: string };

/** Evaluation matrix as heatmap cells (0-100 benefit scale). Rendered as an HTML table so it stays accessible. */
export function heatmap(p: DecisionProblem, a: AnalysisResult): HeatCell[] {
  const cells: HeatCell[] = [];
  for (const r of a.results)
    for (const c of p.criteria) {
      const v = r.contributions.find((x) => x.criterionId === c.id)?.normalized ?? null;
      const t = v === null ? 0 : v / 100;
      const light = Math.round(96 - t * 56);
      cells.push({ optionId: r.optionId, criterionId: c.id, value: v === null ? null : round(v, 1), background: v === null ? "transparent" : `hsl(205 70% ${light}%)`, foreground: light < 60 ? "#fff" : "#111" });
    }
  return cells;
}
