import { join } from "node:path";
import {
  analyze, crossovers, monteCarloWinShare, rankStability, uncertaintyBounds, weightSweep,
} from "../../../packages/decision-engine/src/index.ts";
import type { Criterion, DecisionProblem, Matrix } from "../../../packages/decision-engine/src/index.ts";
import { UsageLedger } from "./budget.ts";
import type { BudgetSettings, UsageRecord } from "./budget.ts";
import { EvaluationCache } from "./cache.ts";
import type { EvaluationRun } from "./history.ts";
import { HistoryStore } from "./history.ts";
import { assertModelAllowed, gateAction } from "./policy.ts";
import type { ActionGate, Risk, SecurityAgentStatus } from "./policy.ts";
import { ProviderError } from "./providers/types.ts";
import type { ChoiceAnswer, DecisionProvider, DecisionRequest, DecisionResponse } from "./providers/types.ts";
import { answersToAssessments, planJevRequests } from "./questions.ts";
import type { Evidence } from "./questions.ts";
import { readJson, writeJson } from "./store.ts";

export const METHOD = "weighted-sum v1 (weights normalized to 1, values on 0-100 benefit scale)";

export type Settings = BudgetSettings & { externalEnabled: boolean; allowPaidModels: boolean; requestsPerMinute: number; maxRetries: number };

export const DEFAULT_SETTINGS: Settings = { externalEnabled: false, allowPaidModels: false, monthlyUsd: 5, dailyRequestLimit: 200, requestsPerMinute: 20, maxRetries: 2 };

export type ServiceOptions = {
  dataDir: string;
  providers: DecisionProvider[];
  securityStatus?: () => Promise<SecurityAgentStatus>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
};

export type EvaluateInput = { problem: DecisionProblem; statement: string; evidence?: Evidence[]; provider: string; model: string };

export type AgentCandidate = { id: string; name: string; description?: string; risk: Risk; privileged?: boolean; estimatedCostUsd?: number; fit?: number; tool?: string; model?: string };

const RETRYABLE = new Set(["rate_limit", "timeout", "server", "network"]);
const RISK_LEVEL: Record<Risk, number> = { low: 0, medium: 1, high: 2, irreversible: 3 };

export class DecisionService {
  readonly history: HistoryStore;
  readonly ledger: UsageLedger;
  readonly cache: EvaluationCache;
  private providers: Map<string, DecisionProvider>;
  private settingsPath: string;
  settings: Settings;
  private securityStatus: () => Promise<SecurityAgentStatus>;
  private sleep: (ms: number) => Promise<void>;
  private recent: number[] = [];
  private now: () => Date;

  constructor(opts: ServiceOptions) {
    this.settingsPath = join(opts.dataDir, "settings.json");
    this.settings = { ...DEFAULT_SETTINGS, ...readJson<Partial<Settings>>(this.settingsPath, {}) };
    this.now = opts.now ?? (() => new Date());
    this.ledger = new UsageLedger(opts.dataDir, this.settings, { now: this.now });
    this.cache = new EvaluationCache(opts.dataDir, { now: () => this.now().getTime() });
    this.history = new HistoryStore(opts.dataDir);
    this.providers = new Map(opts.providers.map((p) => [p.id, p]));
    this.securityStatus = opts.securityStatus ?? (async () => "unknown");
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  updateSettings(patch: Partial<Settings>): Settings {
    const num = (v: unknown, lo: number, hi: number) => typeof v === "number" && Number.isFinite(v) && v >= lo && v <= hi;
    const next = { ...this.settings };
    if (typeof patch.externalEnabled === "boolean") next.externalEnabled = patch.externalEnabled;
    if (typeof patch.allowPaidModels === "boolean") next.allowPaidModels = patch.allowPaidModels;
    if (num(patch.monthlyUsd, 0, 10_000)) next.monthlyUsd = patch.monthlyUsd!;
    if (num(patch.dailyRequestLimit, 0, 100_000)) next.dailyRequestLimit = Math.floor(patch.dailyRequestLimit!);
    if (num(patch.requestsPerMinute, 1, 600)) next.requestsPerMinute = Math.floor(patch.requestsPerMinute!);
    if (num(patch.maxRetries, 0, 5)) next.maxRetries = Math.floor(patch.maxRetries!);
    this.settings = next;
    this.ledger.settings = next;
    writeJson(this.settingsPath, next);
    return next;
  }

  providerInfo() {
    return [...this.providers.values()].map((p) => ({
      id: p.id,
      label: p.label,
      external: p.external,
      configured: !p.external || Boolean((p as { hasKey?: () => boolean }).hasKey?.()),
      models: p.models(),
    }));
  }

  /** Manual/local analysis: never touches the network. */
  analyze(problem: DecisionProblem, focusCriterion?: string) {
    const result = analyze(problem);
    const criterionId = focusCriterion && problem.criteria.some((c) => c.id === focusCriterion) ? focusCriterion : problem.criteria[0]?.id;
    const hasRanges = problem.options.some((o) => problem.criteria.some((c) => problem.matrix[o.id]?.[c.id]?.range));
    return {
      method: METHOD,
      result,
      sensitivity: {
        criterionId,
        sweep: weightSweep(problem, criterionId, 20),
        crossovers: crossovers(problem, criterionId),
        stability: rankStability(problem, 0.05),
      },
      uncertainty: hasRanges ? { bounds: uncertaintyBounds(problem), winShare: monteCarloWinShare(problem, 300, 42) } : null,
    };
  }

  private throttle() {
    const t = this.now().getTime();
    this.recent = this.recent.filter((x) => t - x < 60_000);
    if (this.recent.length >= this.settings.requestsPerMinute) throw new ProviderError("rate_limit", "local requests-per-minute limit reached");
    this.recent.push(t);
  }

  private async call(provider: DecisionProvider, req: DecisionRequest): Promise<{ response: DecisionResponse; record: UsageRecord; cached: boolean }> {
    const hit = this.cache.get(provider.id, req);
    if (hit) {
      const record = this.ledger.record({ provider: provider.id, model: req.model, resolvedModel: hit.model, ok: true, cached: true, latencyMs: 0, inputTokens: null, outputTokens: null, estimatedCost: 0 });
      return { response: hit, record, cached: true };
    }
    const estimatedTokens = Math.ceil(JSON.stringify(req).length / 3);
    for (let attempt = 0; ; attempt++) {
      this.throttle();
      const hold = provider.external ? this.ledger.reserve(req.model, estimatedTokens) : { estimate: 0, release: () => {} };
      const estimatedCost = hold.estimate;
      const started = Date.now();
      let retryWait = 0;
      try {
        const response = await provider.evaluate(req);
        const record = this.ledger.record({
          provider: provider.id, model: req.model, resolvedModel: response.model, ok: true, cached: false, latencyMs: Date.now() - started,
          inputTokens: response.usage.inputTokens, outputTokens: response.usage.outputTokens, usage: response.usage, estimatedCost,
        });
        this.cache.set(provider.id, req, response);
        return { response, record, cached: false };
      } catch (err) {
        const e = err instanceof ProviderError ? err : new ProviderError("server", (err as Error).message);
        this.ledger.record({ provider: provider.id, model: req.model, resolvedModel: null, ok: false, cached: false, latencyMs: Date.now() - started, inputTokens: null, outputTokens: null, estimatedCost: 0, error: e.kind });
        if (!RETRYABLE.has(e.kind) || attempt >= this.settings.maxRetries) throw e;
        retryWait = Math.min(10_000, e.retryAfterMs ?? 500 * 2 ** attempt);
      } finally {
        hold.release();
      }
      await this.sleep(retryWait);
    }
  }

  /**
   * Explicit Jev (re-)evaluation. Fails closed on policy, budget and auth errors, never switches models,
   * and returns a merged matrix plus the local analysis so the user can compare before/after.
   */
  async evaluate(input: EvaluateInput) {
    const provider = this.providers.get(input.provider);
    if (!provider) throw new ProviderError("policy", `unknown provider ${input.provider}`);
    if (provider.external && !this.settings.externalEnabled) throw new ProviderError("policy", "external Jev calls are disabled; enable them in Decide settings");
    assertModelAllowed(provider.models(), input.model, { allowPaidModels: this.settings.allowPaidModels });
    const before = analyze(input.problem);
    const plan = planJevRequests({ ...input.problem, statement: input.statement, evidence: input.evidence }, input.model);
    const matrix: Matrix = structuredClone(input.problem.matrix);
    const runs: EvaluationRun[] = [];
    let choice: (ChoiceAnswer & { optionIds: Record<string, string> }) | null = null;
    for (const item of plan.requests) {
      const { response, record, cached } = await this.call(provider, item.request);
      runs.push({
        at: record.at, provider: provider.id, model: input.model, resolvedModel: response.model, cached,
        inputTokens: response.usage.inputTokens, outputTokens: response.usage.outputTokens, costUsd: record.costUsd, costSource: record.costSource,
        optionId: item.optionId, answers: response.answers,
      });
      if (item.optionId) matrix[item.optionId] = { ...(matrix[item.optionId] ?? {}), ...answersToAssessments(item.map, response.answers, matrix[item.optionId] ?? {}) };
      else if (response.answers.best?.type === "choice")
        choice = { ...(response.answers.best as ChoiceAnswer), optionIds: Object.fromEntries(input.problem.options.map((o) => [o.name, o.id])) };
    }
    const problem = { ...input.problem, matrix };
    return { problem, runs, choice, before, after: this.analyze(problem), usage: this.ledger.summary() };
  }

  /** Agent Decide: ranks next-action candidates and gates them. Nothing is executed here. */
  async agentDecide(input: { task: string; candidates: AgentCandidate[]; weights?: Partial<Record<"fit" | "risk" | "cost", number>> }) {
    if (!Array.isArray(input.candidates) || input.candidates.length === 0) throw new ProviderError("invalid_request", "at least one candidate is required");
    const criteria: Criterion[] = [
      { id: "fit", name: "Task fit", weight: input.weights?.fit ?? 50, direction: "benefit", scale: { kind: "numeric", min: 0, max: 100 } },
      { id: "risk", name: "Risk", weight: input.weights?.risk ?? 30, direction: "cost", scale: { kind: "ordinal", levels: ["low", "medium", "high", "irreversible"] } },
      { id: "cost", name: "Cost (USD)", weight: input.weights?.cost ?? 20, direction: "cost", scale: { kind: "numeric", min: 0, max: Math.max(1, ...input.candidates.map((c) => c.estimatedCostUsd ?? 0)) } },
    ];
    const problem: DecisionProblem = {
      options: input.candidates.map((c) => ({ id: c.id, name: c.name, description: c.description })),
      criteria,
      matrix: Object.fromEntries(input.candidates.map((c) => [c.id, {
        fit: { value: c.fit ?? null, source: "manual" as const },
        risk: { value: RISK_LEVEL[c.risk] ?? 3, source: "manual" as const },
        cost: { value: c.estimatedCostUsd ?? 0, source: "manual" as const },
      }])),
    };
    const security = await this.securityStatus().catch(() => "unknown" as const);
    const analysis = analyze(problem);
    const gates: Record<string, ActionGate> = Object.fromEntries(input.candidates.map((c) => [c.id, gateAction(c, security)]));
    return { task: input.task, security, analysis, gates, selected: analysis.recommended, autoExecute: false };
  }
}
