import { join } from "node:path";
import { ProviderError } from "./providers/types.ts";
import type { Usage } from "./providers/types.ts";
import { readJson, writeJson } from "./store.ts";

export type Price = { inputUsdPerMTok: number; outputUsdPerMTok: number };

/** Configured prices, not guaranteed: TypeSafe lists Jev 1.13/1.14 at $0.042 per million input tokens, output free. */
export const DEFAULT_PRICES: Record<string, Price> = {
  "jev-latest": { inputUsdPerMTok: 0.042, outputUsdPerMTok: 0 },
  "jev-1.14.0": { inputUsdPerMTok: 0.042, outputUsdPerMTok: 0 },
  "jev-1.13.0": { inputUsdPerMTok: 0.042, outputUsdPerMTok: 0 },
  "jev-1.14": { inputUsdPerMTok: 0.042, outputUsdPerMTok: 0 },
  "jev-1.13": { inputUsdPerMTok: 0.042, outputUsdPerMTok: 0 },
  "jev-1.13-free": { inputUsdPerMTok: 0, outputUsdPerMTok: 0 },
  "typesafe/jev-1.13": { inputUsdPerMTok: 0.042, outputUsdPerMTok: 0 },
  "mock-jev": { inputUsdPerMTok: 0, outputUsdPerMTok: 0 },
};

export type UsageRecord = {
  at: string;
  provider: string;
  model: string;
  resolvedModel: string | null;
  ok: boolean;
  cached: boolean;
  latencyMs: number;
  inputTokens: number | null;
  outputTokens: number | null;
  /** "reported" = cost from the API; "computed" = configured price x API-reported tokens; "estimated" = no token report. */
  costUsd: number;
  costSource: "reported" | "computed" | "estimated";
  error?: string;
};

export type BudgetSettings = { monthlyUsd: number; dailyRequestLimit: number };

export class UsageLedger {
  private path: string;
  private records: UsageRecord[];
  settings: BudgetSettings;
  prices: Record<string, Price>;
  private now: () => Date;

  constructor(dataDir: string, settings: BudgetSettings, opts: { prices?: Record<string, Price>; now?: () => Date } = {}) {
    this.path = join(dataDir, "usage.json");
    this.records = readJson<UsageRecord[]>(this.path, []);
    this.settings = settings;
    this.prices = { ...DEFAULT_PRICES, ...(opts.prices ?? {}) };
    this.now = opts.now ?? (() => new Date());
  }

  price(model: string): Price | null {
    return this.prices[model] ?? null;
  }

  estimateCost(model: string, inputTokens: number): number {
    const p = this.price(model);
    if (!p) return Number.POSITIVE_INFINITY;
    return (inputTokens * p.inputUsdPerMTok) / 1e6;
  }

  private sum(prefix: string, pick: (r: UsageRecord) => number) {
    return this.records.filter((r) => r.at.startsWith(prefix)).reduce((s, r) => s + pick(r), 0);
  }

  summary() {
    const iso = this.now().toISOString();
    const month = iso.slice(0, 7);
    const day = iso.slice(0, 10);
    const monthRecords = this.records.filter((r) => r.at.startsWith(month) && !r.cached);
    const failures = monthRecords.filter((r) => !r.ok).length;
    const spent = this.sum(month, (r) => (r.cached ? 0 : r.costUsd));
    return {
      month,
      monthlyBudgetUsd: this.settings.monthlyUsd,
      monthSpentUsd: spent,
      remainingUsd: Math.max(0, this.settings.monthlyUsd - spent),
      monthRequests: monthRecords.length,
      dayRequests: this.records.filter((r) => r.at.startsWith(day) && !r.cached).length,
      dailyRequestLimit: this.settings.dailyRequestLimit,
      daySpentUsd: this.sum(day, (r) => (r.cached ? 0 : r.costUsd)),
      inputTokens: monthRecords.reduce((s, r) => s + (r.inputTokens ?? 0), 0),
      outputTokens: monthRecords.reduce((s, r) => s + (r.outputTokens ?? 0), 0),
      cacheHits: this.records.filter((r) => r.at.startsWith(month) && r.cached).length,
      failureRate: monthRecords.length ? failures / monthRecords.length : 0,
      avgLatencyMs: monthRecords.length ? monthRecords.reduce((s, r) => s + r.latencyMs, 0) / monthRecords.length : 0,
      costIncludesEstimates: monthRecords.some((r) => r.costSource !== "reported"),
      byModel: Object.fromEntries([...new Set(monthRecords.map((r) => r.model))].map((m) => [m, monthRecords.filter((r) => r.model === m).length])),
    };
  }

  /** Fails closed: unknown price, exhausted budget or daily request cap all refuse the call. */
  assertAllowed(model: string, estimatedInputTokens: number): number {
    const estimate = this.estimateCost(model, estimatedInputTokens);
    if (!Number.isFinite(estimate)) throw new ProviderError("budget", `no price is configured for ${model}; refusing to call it`);
    const s = this.summary();
    if (s.dayRequests + this.pendingRequests >= this.settings.dailyRequestLimit) throw new ProviderError("budget", "daily request limit reached");
    if (estimate > 0 && s.monthSpentUsd + this.pendingUsd + estimate > this.settings.monthlyUsd) throw new ProviderError("budget", `monthly budget $${this.settings.monthlyUsd} would be exceeded`);
    return estimate;
  }

  private pendingRequests = 0;
  private pendingUsd = 0;

  /** assertAllowed plus a hold on the estimate until `release`, so concurrent calls cannot share the same headroom. */
  reserve(model: string, estimatedInputTokens: number): { estimate: number; release: () => void } {
    const estimate = this.assertAllowed(model, estimatedInputTokens);
    this.pendingRequests += 1;
    this.pendingUsd += estimate;
    let done = false;
    return {
      estimate,
      release: () => {
        if (done) return;
        done = true;
        this.pendingRequests -= 1;
        this.pendingUsd -= estimate;
      },
    };
  }

  record(entry: Omit<UsageRecord, "at" | "costUsd" | "costSource"> & { usage?: Usage; estimatedCost: number }): UsageRecord {
    const p = this.price(entry.model);
    let costUsd = entry.estimatedCost;
    let costSource: UsageRecord["costSource"] = "estimated";
    if (entry.usage?.reportedCostUsd !== null && entry.usage?.reportedCostUsd !== undefined) {
      costUsd = entry.usage.reportedCostUsd;
      costSource = "reported";
    } else if (p && entry.usage?.inputTokens !== null && entry.usage?.inputTokens !== undefined) {
      costUsd = (entry.usage.inputTokens * p.inputUsdPerMTok + (entry.usage.outputTokens ?? 0) * p.outputUsdPerMTok) / 1e6;
      costSource = "computed";
    }
    if (entry.cached || !entry.ok) costUsd = entry.cached ? 0 : costUsd;
    const { usage: _u, estimatedCost: _e, ...rest } = entry;
    const rec: UsageRecord = { ...rest, at: this.now().toISOString(), costUsd, costSource };
    this.records.push(rec);
    writeJson(this.path, this.records.slice(-5000));
    return rec;
  }
}
