import { randomUUID } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { AnalysisResult, DecisionProblem } from "../../../packages/decision-engine/src/index.ts";
import type { Evidence } from "./questions.ts";
import { redact } from "./redact.ts";
import { readJson, writeJson } from "./store.ts";

export type DecideMode = "quick" | "deep" | "research" | "consensus" | "agent" | "manual";

export type EvaluationRun = {
  at: string;
  provider: string;
  model: string;
  resolvedModel: string | null;
  cached: boolean;
  inputTokens: number | null;
  outputTokens: number | null;
  costUsd: number;
  costSource: string;
  optionId: string | null;
  answers: unknown;
};

export type AnalysisSnapshot = { at: string; method: string; weights: Record<string, number>; ranking: string[]; totals: Record<string, number>; recommended: string | null; result: AnalysisResult };

export type DecisionRecord = {
  id: string;
  title: string;
  mode: DecideMode;
  createdAt: string;
  updatedAt: string;
  statement: string;
  problem: DecisionProblem;
  evidence: Evidence[];
  evaluations: EvaluationRun[];
  analyses: AnalysisSnapshot[];
  chartData?: unknown;
  finalDecision?: { optionId: string; rationale: string; decidedAt: string };
  outcome?: { note: string; recordedAt: string };
  /** UI-only state kept so a reopened record re-gates and re-compares the same way. */
  agent?: Record<string, { risk: "low" | "medium" | "high" | "irreversible"; privileged: boolean }>;
  scenarios?: { name: string; weights: Record<string, number> }[];
};

const SAFE_ID = /^[0-9a-f-]{36}$/;

/** Decision history as one redacted JSON file per decision under the local data dir. */
export class HistoryStore {
  private dir: string;
  constructor(dataDir: string) {
    this.dir = join(dataDir, "history");
  }

  private file(id: string) {
    if (!SAFE_ID.test(id)) throw new Error("invalid decision id");
    return join(this.dir, `${id}.json`);
  }

  create(input: Omit<DecisionRecord, "id" | "createdAt" | "updatedAt" | "evaluations" | "analyses"> & Partial<Pick<DecisionRecord, "evaluations" | "analyses">>): DecisionRecord {
    const now = new Date().toISOString();
    const rec: DecisionRecord = { evaluations: [], analyses: [], ...input, id: randomUUID(), createdAt: now, updatedAt: now };
    return this.save(rec);
  }

  save(rec: DecisionRecord): DecisionRecord {
    const clean = redact({ ...rec, updatedAt: new Date().toISOString() });
    writeJson(this.file(rec.id), clean);
    return clean;
  }

  get(id: string): DecisionRecord | null {
    const f = this.file(id);
    return existsSync(f) ? readJson<DecisionRecord | null>(f, null) : null;
  }

  list(): Pick<DecisionRecord, "id" | "title" | "mode" | "createdAt" | "updatedAt" | "finalDecision">[] {
    if (!existsSync(this.dir)) return [];
    return readdirSync(this.dir)
      .filter((f) => f.endsWith(".json"))
      .map((f) => readJson<DecisionRecord | null>(join(this.dir, f), null))
      .filter((r): r is DecisionRecord => Boolean(r))
      .map(({ id, title, mode, createdAt, updatedAt, finalDecision }) => ({ id, title, mode, createdAt, updatedAt, finalDecision }))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }
}
