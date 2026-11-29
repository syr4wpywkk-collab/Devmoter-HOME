import { ProviderError } from "./providers/types.ts";
import type { Answer, DecisionRequest, DecisionResponse, Question } from "./providers/types.ts";

export const LIMITS = { questions: 64, choices: 32, scoreLevels: 10, textLength: 2000, labelLength: 255, stateBytes: 64 * 1024 };
const NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const prob = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1;

export function validateRequest(req: DecisionRequest): void {
  const bad = (m: string) => new ProviderError("invalid_request", m);
  if (typeof req.model !== "string" || !req.model) throw bad("model is required");
  const names = Object.keys(req.questions ?? {});
  if (names.length === 0 || names.length > LIMITS.questions) throw bad(`1-${LIMITS.questions} questions are required`);
  if (Buffer.byteLength(JSON.stringify(req.state ?? null)) > LIMITS.stateBytes) throw bad("state is too large");
  for (const [name, q] of Object.entries(req.questions)) {
    if (!NAME.test(name)) throw bad(`invalid question name ${name}`);
    if (q.instructions !== undefined && (typeof q.instructions !== "string" || q.instructions.length > LIMITS.textLength)) throw bad(`${name}: instructions too long`);
    if (q.type === "choice") {
      const keys = Object.keys(q.criteria ?? {});
      if (keys.length < 2 || keys.length > LIMITS.choices) throw bad(`${name}: choice needs 2-${LIMITS.choices} options`);
      for (const [k, v] of Object.entries(q.criteria)) if (!k || k.length > LIMITS.labelLength || typeof v !== "string" || v.length > LIMITS.textLength) throw bad(`${name}: invalid choice ${k}`);
    } else if (q.type === "score") {
      if (!Array.isArray(q.criteria) || q.criteria.length < 2 || q.criteria.length > LIMITS.scoreLevels) throw bad(`${name}: score needs 2-${LIMITS.scoreLevels} levels`);
      if (!q.criteria.every((l) => typeof l === "string" && l.length > 0 && l.length <= LIMITS.textLength)) throw bad(`${name}: invalid score level`);
    } else if (q.type !== "noul") throw bad(`${name}: unsupported question type`);
  }
}

function parseAnswer(name: string, q: Question, raw: unknown): Answer {
  const bad = (m: string) => new ProviderError("invalid_response", `${name}: ${m}`);
  if (!isObj(raw)) throw bad("answer is missing");
  if (raw.type !== q.type) throw bad(`expected ${q.type}, got ${String(raw.type)}`);
  if (q.type === "noul") {
    if (!prob(raw.noul)) throw bad("noul must be a probability");
    return { type: "noul", noul: raw.noul };
  }
  if (!prob(raw.confidence)) throw bad("confidence must be a probability");
  if (!isObj(raw.probabilities)) throw bad("probabilities are missing");
  const probs = raw.probabilities;
  const allowed = q.type === "choice" ? Object.keys(q.criteria) : q.criteria.map((_, i) => String(i));
  for (const [k, p] of Object.entries(probs)) {
    if (!allowed.includes(k)) throw bad(`unknown probability key ${k}`);
    if (!prob(p)) throw bad(`probability for ${k} is invalid`);
  }
  const sum = Object.values(probs).reduce<number>((s, p) => s + (p as number), 0);
  if (Math.abs(sum - 1) > 0.02) throw bad(`probabilities sum to ${sum.toFixed(3)}, not 1`);
  if (q.type === "choice") {
    if (typeof raw.choice !== "string" || !allowed.includes(raw.choice)) throw bad("choice is not one of the options");
    return { type: "choice", choice: raw.choice, confidence: raw.confidence, probabilities: probs as Record<string, number> };
  }
  if (typeof raw.score !== "number" || !Number.isFinite(raw.score) || raw.score < 0 || raw.score > q.criteria.length - 1) throw bad("score is out of range");
  const legend = isObj(raw.legend) ? Object.fromEntries(Object.entries(raw.legend).map(([k, v]) => [k, String(v)])) : Object.fromEntries(q.criteria.map((l, i) => [String(i), l]));
  return { type: "score", score: raw.score, confidence: raw.confidence, legend, probabilities: probs as Record<string, number> };
}

const tokens = (v: unknown) => (typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : null);

/** Strictly parses a System One-shaped response; anything unexpected is rejected rather than guessed. */
export function parseResponse(req: DecisionRequest, raw: unknown): DecisionResponse {
  if (!isObj(raw)) throw new ProviderError("invalid_response", "response is not an object");
  if (isObj(raw.error) || typeof raw.error === "string") throw new ProviderError("refused", `provider returned an error: ${String(isObj(raw.error) ? raw.error.message : raw.error).slice(0, 200)}`);
  if (!isObj(raw.answers)) throw new ProviderError("invalid_response", "answers are missing");
  const answers: Record<string, Answer> = {};
  for (const [name, q] of Object.entries(req.questions)) answers[name] = parseAnswer(name, q, raw.answers[name]);
  const usage = isObj(raw.usage) ? raw.usage : {};
  const cost = typeof usage.cost === "number" && Number.isFinite(usage.cost) && usage.cost >= 0 ? usage.cost : null;
  return {
    model: typeof raw.model === "string" && raw.model ? raw.model : req.model,
    answers,
    usage: { inputTokens: tokens(usage.input_tokens ?? usage.prompt_tokens), outputTokens: tokens(usage.output_tokens ?? usage.completion_tokens), reportedCostUsd: cost },
  };
}
