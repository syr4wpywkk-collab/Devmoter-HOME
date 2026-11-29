import { createHash } from "node:crypto";
import { join } from "node:path";
import type { DecisionRequest, DecisionResponse } from "./providers/types.ts";
import { readJson, writeJson } from "./store.ts";

type Entry = { at: number; response: DecisionResponse };

function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonical);
  if (v && typeof v === "object") return Object.fromEntries(Object.keys(v).sort().map((k) => [k, canonical((v as Record<string, unknown>)[k])]));
  return v;
}

/** Caches identical (provider, model, state, questions) evaluations. Aliases like jev-latest expire sooner. */
export class EvaluationCache {
  private path: string;
  private entries: Record<string, Entry>;
  private ttlMs: number;
  private aliasTtlMs: number;
  private now: () => number;

  constructor(dataDir: string, opts: { ttlMs?: number; aliasTtlMs?: number; now?: () => number } = {}) {
    this.path = join(dataDir, "cache.json");
    this.entries = readJson<Record<string, Entry>>(this.path, {});
    this.ttlMs = opts.ttlMs ?? 7 * 24 * 3600_000;
    this.aliasTtlMs = opts.aliasTtlMs ?? 3600_000;
    this.now = opts.now ?? Date.now;
  }

  key(provider: string, req: DecisionRequest): string {
    return createHash("sha256").update(JSON.stringify(canonical({ provider, ...req }))).digest("hex");
  }

  get(provider: string, req: DecisionRequest): DecisionResponse | null {
    const e = this.entries[this.key(provider, req)];
    if (!e) return null;
    const ttl = /latest|preview/.test(req.model) ? this.aliasTtlMs : this.ttlMs;
    return this.now() - e.at <= ttl ? e.response : null;
  }

  set(provider: string, req: DecisionRequest, response: DecisionResponse): void {
    this.entries[this.key(provider, req)] = { at: this.now(), response };
    writeJson(this.path, this.entries);
  }
}
