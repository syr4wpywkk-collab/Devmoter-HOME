import type { Assessment, DecisionProblem } from "../../../packages/decision-engine/src/index.ts";
import type { DecisionRequest, Question, ScoreAnswer } from "./providers/types.ts";

export type Evidence = { id: string; optionId?: string; criterionId?: string; summary: string; source?: string; retrievedAt?: string };

export type JevPlan = { requests: { optionId: string | null; request: DecisionRequest; map: Record<string, { criterionId?: string; kind: "score" | "noul" | "choice" }> }[] };

const trim = (s: string | undefined, n: number) => (s ?? "").slice(0, n);

/**
 * One batched request per option: Score for ordinal criteria, Noul for yes/no requirements, plus one
 * Choice across all options. Only names, descriptions and relevant evidence summaries are sent.
 */
export function planJevRequests(problem: DecisionProblem & { statement: string; evidence?: Evidence[] }, model: string): JevPlan {
  const requests: JevPlan["requests"] = [];
  for (const o of problem.options) {
    const questions: Record<string, Question> = {};
    const map: JevPlan["requests"][number]["map"] = {};
    problem.criteria.forEach((c, i) => {
      if (c.scale.kind === "ordinal") {
        questions[`c${i}`] = { type: "score", instructions: trim(`Rate the option on: ${c.name}. ${c.description ?? ""}`, 2000), criteria: c.scale.levels.map((l) => trim(l, 255)) };
        map[`c${i}`] = { criterionId: c.id, kind: "score" };
      }
      if (c.mandatory?.kind === "yes") {
        questions[`r${i}`] = { type: "noul", instructions: trim(`Does the option satisfy this requirement: ${c.name}? ${c.description ?? ""}`, 2000) };
        map[`r${i}`] = { criterionId: c.id, kind: "noul" };
      }
    });
    if (Object.keys(questions).length === 0) continue;
    const evidence = (problem.evidence ?? []).filter((e) => !e.optionId || e.optionId === o.id).slice(0, 20).map((e) => ({ summary: trim(e.summary, 1000), source: e.source }));
    requests.push({ optionId: o.id, request: { model, state: { decision: trim(problem.statement, 2000), option: { name: o.name, description: trim(o.description, 1000) }, evidence }, questions }, map });
  }
  if (problem.options.length >= 2) {
    const criteria = Object.fromEntries(problem.options.map((o) => [trim(o.name, 255), trim(o.description || o.name, 2000)]));
    if (Object.keys(criteria).length === problem.options.length)
      requests.push({
        optionId: null,
        request: {
          model,
          state: { decision: trim(problem.statement, 2000), criteria: problem.criteria.map((c) => ({ name: c.name, direction: c.direction, importance: c.weight })) },
          questions: { best: { type: "choice", instructions: "Which option best fits the decision given the criteria?", criteria } },
        },
        map: { best: { kind: "choice" } },
      });
  }
  return { requests };
}

/** Converts parsed Jev answers into engine assessments (keeps probabilities and confidence separate). */
export function answersToAssessments(map: JevPlan["requests"][number]["map"], answers: Record<string, unknown>, prev: Record<string, Assessment | undefined> = {}) {
  const out: Record<string, Assessment> = {};
  for (const [name, m] of Object.entries(map)) {
    const a = answers[name] as ScoreAnswer | { type: "noul"; noul: number } | undefined;
    if (!a || !m.criterionId) continue;
    const existing = prev[m.criterionId] ?? out[m.criterionId];
    if (a.type === "score") out[m.criterionId] = { ...existing, value: a.score, source: "jev", levelProbabilities: a.probabilities, confidence: a.confidence };
    else if (a.type === "noul") out[m.criterionId] = { ...(existing ?? { value: null, source: "jev" }), ...(out[m.criterionId] ?? {}), yesProbability: a.noul };
  }
  return out;
}
