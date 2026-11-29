import { createHash } from "node:crypto";
import { validateRequest } from "../schema.ts";
import type { Answer, DecisionProvider, DecisionRequest, DecisionResponse, ModelInfo } from "./types.ts";

function unit(seed: string): number {
  return parseInt(createHash("sha256").update(seed).digest("hex").slice(0, 8), 16) / 0xffffffff;
}

function spread(keys: string[], seed: string): Record<string, number> {
  const raw = keys.map((k) => 0.2 + unit(`${seed}:${k}`));
  const total = raw.reduce((s, x) => s + x, 0);
  return Object.fromEntries(keys.map((k, i) => [k, raw[i] / total]));
}

/** Deterministic offline stand-in for Jev used in tests and demos. Never talks to the network. */
export class MockDecisionProvider implements DecisionProvider {
  readonly id = "mock";
  readonly label = "Mock (offline demo)";
  readonly external = false;
  calls = 0;

  models(): ModelInfo[] {
    return [{ id: "mock-jev", free: true, description: "deterministic offline mock" }];
  }

  async evaluate(request: DecisionRequest): Promise<DecisionResponse> {
    validateRequest(request);
    this.calls += 1;
    const base = JSON.stringify(request.state);
    const answers: Record<string, Answer> = {};
    for (const [name, q] of Object.entries(request.questions)) {
      const seed = `${base}:${name}`;
      if (q.type === "noul") answers[name] = { type: "noul", noul: unit(seed) };
      else if (q.type === "choice") {
        const probabilities = spread(Object.keys(q.criteria), seed);
        const choice = Object.entries(probabilities).sort((a, b) => b[1] - a[1])[0][0];
        const n = Object.keys(probabilities).length;
        answers[name] = { type: "choice", choice, probabilities, confidence: (n * probabilities[choice] - 1) / (n - 1) };
      } else {
        const keys = q.criteria.map((_, i) => String(i));
        const probabilities = spread(keys, seed);
        const score = keys.reduce((s, k) => s + Number(k) * probabilities[k], 0);
        answers[name] = { type: "score", score, probabilities, confidence: Math.max(...Object.values(probabilities)), legend: Object.fromEntries(q.criteria.map((l, i) => [String(i), l])) };
      }
    }
    const inputTokens = Math.ceil(JSON.stringify(request).length / 4);
    return { model: request.model, answers, usage: { inputTokens, outputTokens: 0, reportedCostUsd: null } };
  }
}
