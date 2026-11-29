import type { DecisionRecord } from "./history.ts";

/** Formats that are actually wired. PNG is produced by the canvas in the UI; PDF/XLSX/PPTX are not connected yet. */
export const EXPORT_FORMATS = ["md", "json", "csv"] as const;
export type ExportFormat = (typeof EXPORT_FORMATS)[number];

const csvCell = (v: unknown) => {
  const s = v === null || v === undefined ? "" : String(v);
  const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};

export function exportCsv(rec: DecisionRecord): string {
  const latest = rec.analyses.at(-1);
  const header = ["option", "rank", "total", "eligible", ...rec.problem.criteria.map((c) => `${c.name} (raw)`), ...rec.problem.criteria.map((c) => `${c.name} (0-100)`)];
  const rows = rec.problem.options.map((o) => {
    const r = latest?.result.results.find((x) => x.optionId === o.id);
    return [
      o.name,
      r?.rank ?? "",
      r ? r.total.toFixed(2) : "",
      r?.eligible ?? "",
      ...rec.problem.criteria.map((c) => rec.problem.matrix[o.id]?.[c.id]?.value ?? ""),
      ...rec.problem.criteria.map((c) => r?.contributions.find((x) => x.criterionId === c.id)?.normalized?.toFixed(2) ?? ""),
    ];
  });
  return [header, ...rows].map((r) => r.map(csvCell).join(",")).join("\n") + "\n";
}

export function exportMarkdown(rec: DecisionRecord): string {
  const latest = rec.analyses.at(-1);
  const name = (id: string | null | undefined) => rec.problem.options.find((o) => o.id === id)?.name ?? "-";
  const lines = [`# ${rec.title}`, "", rec.statement, "", `Mode: ${rec.mode} · Updated: ${rec.updatedAt}`, ""];
  lines.push("## Criteria", "", "| Criterion | Weight | Direction | Scale |", "|---|---|---|---|");
  for (const c of rec.problem.criteria)
    lines.push(`| ${c.name} | ${((latest?.weights[c.id] ?? 0) * 100).toFixed(1)}% | ${c.direction} | ${c.scale.kind === "numeric" ? `${c.scale.min}-${c.scale.max}${c.scale.unit ? ` ${c.scale.unit}` : ""}` : c.scale.levels.join(" < ")} |`);
  lines.push("", "## Result", "", `Method: ${latest?.method ?? "not analyzed"}`, "", "| Rank | Option | Total (0-100) | Notes |", "|---|---|---|---|");
  for (const r of latest?.result.results ?? [])
    lines.push(`| ${r.rank ?? "excluded"} | ${name(r.optionId)} | ${r.total.toFixed(1)} | ${[...r.violations.map((v) => v.reason), r.missing.length ? `missing: ${r.missing.join(", ")}` : ""].filter(Boolean).join("; ")} |`);
  lines.push("", `Recommended: ${latest?.recommended ? name(latest.recommended) : "none (more information needed)"}`);
  if (latest?.result.assumptions.length) lines.push("", "## Assumptions", "", ...latest.result.assumptions.map((a) => `- ${a.message}`));
  if (rec.evidence.length) lines.push("", "## Evidence", "", ...rec.evidence.map((e) => `- ${e.summary}${e.source ? ` (${e.source}${e.retrievedAt ? `, ${e.retrievedAt}` : ""})` : ""}`));
  if (rec.evaluations.length) {
    const models = [...new Set(rec.evaluations.map((e) => e.resolvedModel ?? e.model))];
    lines.push("", "## Jev evaluations", "", `${rec.evaluations.length} request(s), model(s): ${models.join(", ")}. Jev probabilities and confidence describe the model's judgment, not real-world success rates.`);
  }
  if (rec.finalDecision) lines.push("", "## Decision", "", `${name(rec.finalDecision.optionId)} — ${rec.finalDecision.rationale} (${rec.finalDecision.decidedAt})`);
  if (rec.outcome) lines.push("", "## Outcome", "", rec.outcome.note);
  return lines.join("\n") + "\n";
}

export function exportRecord(rec: DecisionRecord, format: ExportFormat): { body: string; type: string; ext: string } {
  if (format === "json") return { body: JSON.stringify(rec, null, 2), type: "application/json", ext: "json" };
  if (format === "csv") return { body: exportCsv(rec), type: "text/csv; charset=utf-8", ext: "csv" };
  return { body: exportMarkdown(rec), type: "text/markdown; charset=utf-8", ext: "md" };
}
