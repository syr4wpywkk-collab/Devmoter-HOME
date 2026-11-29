import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FetchLike } from "../src/index.ts";
import type { DecisionProblem } from "../../../packages/decision-engine/src/index.ts";

export const tmp = () => mkdtempSync(join(tmpdir(), "decide-"));

export function problem(): DecisionProblem {
  return {
    options: [{ id: "a", name: "Postgres" }, { id: "b", name: "SQLite" }],
    criteria: [
      { id: "ops", name: "Operability", weight: 2, direction: "benefit", scale: { kind: "ordinal", levels: ["poor", "ok", "good"] } },
      { id: "cost", name: "Cost", weight: 1, direction: "cost", scale: { kind: "numeric", min: 0, max: 100 } },
      { id: "oss", name: "Open source", weight: 0, direction: "benefit", scale: { kind: "numeric", min: 0, max: 1 }, mandatory: { kind: "yes", threshold: 0.7 } },
    ],
    matrix: { a: { cost: { value: 40, source: "manual" } }, b: { cost: { value: 5, source: "manual" } } },
  };
}

/** Fake System One server: answers every question validly and records what it was sent. */
export function fakeFetch(opts: { status?: number[]; body?: (req: any) => unknown } = {}) {
  const calls: { url: string; headers: Record<string, string>; body: any }[] = [];
  const statuses = [...(opts.status ?? [])];
  const fn: FetchLike = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, headers: init.headers, body });
    const status = statuses.shift() ?? 200;
    const answers: Record<string, unknown> = {};
    for (const [name, q] of Object.entries<any>(body.questions)) {
      if (q.type === "noul") answers[name] = { type: "noul", noul: 0.9 };
      else if (q.type === "score") answers[name] = { type: "score", score: 1.5, confidence: 0.5, legend: Object.fromEntries(q.criteria.map((l: string, i: number) => [i, l])), probabilities: { "0": 0, "1": 0.5, "2": 0.5 } };
      else { const k = Object.keys(q.criteria); answers[name] = { type: "choice", choice: k[0], confidence: 0.4, probabilities: Object.fromEntries(k.map((x, i) => [x, i === 0 ? 0.7 : 0.3 / (k.length - 1)])) }; }
    }
    const payload = opts.body ? opts.body(body) : { model: body.model === "jev-latest" ? "jev-1.14.0" : body.model, answers, usage: { input_tokens: 1000, output_tokens: 3 } };
    return { status, headers: { get: (h: string) => (h === "retry-after" && status === 429 ? "0" : null) }, text: async () => JSON.stringify(payload) };
  };
  return { fn, calls };
}
