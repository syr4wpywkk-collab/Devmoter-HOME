export type ChoiceQuestion = { type: "choice"; instructions?: string; criteria: Record<string, string> };
export type ScoreQuestion = { type: "score"; instructions?: string; criteria: string[] };
export type NoulQuestion = { type: "noul"; instructions?: string; criteria?: { true?: string; false?: string } };
export type Question = ChoiceQuestion | ScoreQuestion | NoulQuestion;

export type DecisionRequest = { model: string; state: unknown; questions: Record<string, Question> };

export type ChoiceAnswer = { type: "choice"; choice: string; confidence: number; probabilities: Record<string, number> };
export type ScoreAnswer = { type: "score"; score: number; confidence: number; legend: Record<string, string>; probabilities: Record<string, number> };
export type NoulAnswer = { type: "noul"; noul: number };
export type Answer = ChoiceAnswer | ScoreAnswer | NoulAnswer;

export type Usage = { inputTokens: number | null; outputTokens: number | null; reportedCostUsd: number | null };

export type DecisionResponse = { model: string; answers: Record<string, Answer>; usage: Usage };

export type ModelInfo = { id: string; free: boolean; description?: string };

export type ProviderErrorKind = "auth" | "rate_limit" | "timeout" | "invalid_request" | "invalid_response" | "refused" | "network" | "server" | "budget" | "policy";

export class ProviderError extends Error {
  kind: ProviderErrorKind;
  status?: number;
  retryAfterMs?: number;
  constructor(kind: ProviderErrorKind, message: string, extra: { status?: number; retryAfterMs?: number } = {}) {
    super(message);
    this.name = "ProviderError";
    this.kind = kind;
    this.status = extra.status;
    this.retryAfterMs = extra.retryAfterMs;
  }
}

/** A typed-judgment backend. Jev is one implementation; future decision models plug in here. */
export interface DecisionProvider {
  readonly id: string;
  readonly label: string;
  readonly external: boolean;
  models(): ModelInfo[];
  evaluate(request: DecisionRequest, signal?: AbortSignal): Promise<DecisionResponse>;
}
