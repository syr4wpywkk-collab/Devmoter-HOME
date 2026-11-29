import type { Assessment, Criterion, DecisionProblem, MandatoryRule, Option, Scale } from "../../../../../../packages/decision-engine/src/index.ts";

export type DecideMode = "quick" | "deep" | "research" | "consensus" | "agent" | "manual";
export type Evidence = { id: string; optionId?: string; summary: string; source?: string; retrievedAt?: string };
export type AgentMeta = { risk: "low" | "medium" | "high" | "irreversible"; privileged: boolean };

export type Draft = {
  id: string | null;
  title: string;
  statement: string;
  mode: DecideMode;
  problem: DecisionProblem;
  evidence: Evidence[];
  agent: Record<string, AgentMeta>;
  scenarios: { name: string; weights: Record<string, number> }[];
  finalDecision?: { optionId: string; rationale: string; decidedAt: string };
  outcome?: { note: string; recordedAt: string };
};

export const MODES: { id: DecideMode; label: string; hint: string }[] = [
  { id: "manual", label: "Manual", hint: "手入力の基準・重み・スコアだけで計算。外部AIもAPIキーも不要。" },
  { id: "quick", label: "Quick", hint: "少数の選択肢を軽く比較。" },
  { id: "deep", label: "Deep", hint: "感度分析と不確実性まで確認。" },
  { id: "research", label: "Research", hint: "根拠を集めてから評価。根拠セクションに出典と取得日時を残す。" },
  { id: "consensus", label: "Consensus", hint: "重みのシナリオを並べて比較。" },
  { id: "agent", label: "Agent", hint: "Agent の次の行動候補を評価。高リスク・権限操作は人の確認が必須で、自動実行しない。" },
];

let seq = 0;
export const newId = (prefix: string) => `${prefix}${Date.now().toString(36)}${(seq++).toString(36)}`;

export function sampleDraft(): Draft {
  return {
    id: null,
    title: "社内チャットのデータ保存先",
    statement: "DevMoter のチャット履歴をどこに保存するか決めたい。運用負荷とコストを抑えつつ、外部に出さないことが条件。",
    mode: "manual",
    problem: {
      options: [
        { id: "pg", name: "PostgreSQL" },
        { id: "sqlite", name: "SQLite" },
        { id: "saas", name: "外部SaaS" },
      ],
      criteria: [
        { id: "ops", name: "運用のしやすさ", weight: 35, direction: "benefit", scale: { kind: "ordinal", levels: ["悪い", "普通", "良い", "とても良い"] } },
        { id: "cost", name: "月額コスト", weight: 25, direction: "cost", scale: { kind: "numeric", min: 0, max: 100, unit: "USD" } },
        { id: "scale", name: "拡張性", weight: 25, direction: "benefit", scale: { kind: "ordinal", levels: ["低い", "中", "高い"] } },
        { id: "local", name: "データを外部に出さない", weight: 15, direction: "benefit", scale: { kind: "numeric", min: 0, max: 1 }, mandatory: { kind: "min", value: 1 } },
      ],
      matrix: {
        pg: { ops: { value: 2, source: "manual" }, cost: { value: 20, source: "manual", range: { low: 10, high: 40 } }, scale: { value: 2, source: "manual" }, local: { value: 1, source: "manual" } },
        sqlite: { ops: { value: 3, source: "manual" }, cost: { value: 0, source: "manual" }, scale: { value: 0, source: "manual" }, local: { value: 1, source: "manual" } },
        saas: { ops: { value: 3, source: "manual" }, cost: { value: 60, source: "manual" }, scale: { value: 2, source: "manual" }, local: { value: 0, source: "manual" } },
      },
    },
    evidence: [],
    agent: {},
    scenarios: [],
  };
}

export type Action =
  | { type: "load"; draft: Draft }
  | { type: "meta"; patch: Partial<Pick<Draft, "title" | "statement" | "mode" | "id" | "finalDecision" | "outcome">> }
  | { type: "addOption" }
  | { type: "updateOption"; id: string; patch: Partial<Option> }
  | { type: "removeOption"; id: string }
  | { type: "addCriterion" }
  | { type: "updateCriterion"; id: string; patch: Partial<Criterion> }
  | { type: "setScale"; id: string; scale: Scale }
  | { type: "setMandatory"; id: string; rule: MandatoryRule | undefined }
  | { type: "removeCriterion"; id: string }
  | { type: "setCell"; optionId: string; criterionId: string; patch: Partial<Assessment> | null }
  | { type: "setMatrix"; matrix: DecisionProblem["matrix"] }
  | { type: "setBudget"; budget: DecisionProblem["budget"] }
  | { type: "addEvidence"; evidence: Evidence }
  | { type: "removeEvidence"; id: string }
  | { type: "setAgent"; optionId: string; meta: AgentMeta }
  | { type: "saveScenario"; name: string }
  | { type: "removeScenario"; name: string };

const withProblem = (d: Draft, problem: Partial<DecisionProblem>): Draft => ({ ...d, problem: { ...d.problem, ...problem } });

export function reducer(d: Draft, a: Action): Draft {
  switch (a.type) {
    case "load":
      return a.draft;
    case "meta":
      return { ...d, ...a.patch };
    case "addOption": {
      const id = newId("o");
      return withProblem(d, { options: [...d.problem.options, { id, name: `選択肢 ${d.problem.options.length + 1}` }] });
    }
    case "updateOption":
      return withProblem(d, { options: d.problem.options.map((o) => (o.id === a.id ? { ...o, ...a.patch } : o)) });
    case "removeOption": {
      const { [a.id]: _gone, ...matrix } = d.problem.matrix;
      return withProblem(d, { options: d.problem.options.filter((o) => o.id !== a.id), matrix });
    }
    case "addCriterion": {
      const id = newId("c");
      return withProblem(d, { criteria: [...d.problem.criteria, { id, name: `基準 ${d.problem.criteria.length + 1}`, weight: 20, direction: "benefit", scale: { kind: "ordinal", levels: ["低い", "中", "高い"] } }] });
    }
    case "updateCriterion":
      return withProblem(d, { criteria: d.problem.criteria.map((c) => (c.id === a.id ? { ...c, ...a.patch } : c)) });
    case "setScale":
      return withProblem(d, { criteria: d.problem.criteria.map((c) => (c.id === a.id ? { ...c, scale: a.scale } : c)) });
    case "setMandatory":
      return withProblem(d, { criteria: d.problem.criteria.map((c) => (c.id === a.id ? { ...c, mandatory: a.rule } : c)) });
    case "removeCriterion": {
      const matrix = Object.fromEntries(Object.entries(d.problem.matrix).map(([o, row]) => [o, Object.fromEntries(Object.entries(row).filter(([c]) => c !== a.id))]));
      const budget = d.problem.budget?.criterionId === a.id ? undefined : d.problem.budget;
      const scenarios = d.scenarios.map((s) => ({ ...s, weights: Object.fromEntries(Object.entries(s.weights).filter(([c]) => c !== a.id)) }));
      return { ...withProblem(d, { criteria: d.problem.criteria.filter((c) => c.id !== a.id), matrix, budget }), scenarios };
    }
    case "setCell": {
      const row = { ...(d.problem.matrix[a.optionId] ?? {}) };
      if (a.patch === null) delete row[a.criterionId];
      else row[a.criterionId] = { value: null, source: "manual", ...row[a.criterionId], ...a.patch };
      return withProblem(d, { matrix: { ...d.problem.matrix, [a.optionId]: row } });
    }
    case "setMatrix":
      return withProblem(d, { matrix: a.matrix });
    case "setBudget":
      return withProblem(d, { budget: a.budget });
    case "addEvidence":
      return { ...d, evidence: [...d.evidence, a.evidence] };
    case "removeEvidence":
      return { ...d, evidence: d.evidence.filter((e) => e.id !== a.id) };
    case "setAgent":
      return { ...d, agent: { ...d.agent, [a.optionId]: a.meta } };
    case "saveScenario": {
      const weights = Object.fromEntries(d.problem.criteria.map((c) => [c.id, c.weight]));
      return { ...d, scenarios: [...d.scenarios.filter((s) => s.name !== a.name), { name: a.name, weights }] };
    }
    case "removeScenario":
      return { ...d, scenarios: d.scenarios.filter((s) => s.name !== a.name) };
  }
}

/** Per-cell before/after difference of the 0-100 totals, for showing what a Jev re-evaluation changed. */
export function totalsDiff(before: Record<string, number>, after: Record<string, number>) {
  return Object.keys(after).map((id) => ({ id, before: before[id] ?? null, after: after[id]!, delta: before[id] === undefined ? null : after[id]! - before[id]! }));
}
