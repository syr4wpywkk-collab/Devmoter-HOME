export type Direction = "benefit" | "cost";

export type NumericScale = { kind: "numeric"; min: number; max: number; unit?: string };
export type OrdinalScale = {
  kind: "ordinal";
  levels: string[];
  /** User-confirmed 0-100 value for each level. Omitted means equal intervals, which is reported as an assumption. */
  values?: number[];
};
export type Scale = NumericScale | OrdinalScale;

export type MandatoryRule =
  | { kind: "min"; value: number }
  | { kind: "max"; value: number }
  | { kind: "equals"; value: number }
  | { kind: "yes"; threshold: number };

export type Criterion = {
  id: string;
  name: string;
  weight: number;
  direction: Direction;
  scale: Scale;
  mandatory?: MandatoryRule;
  description?: string;
};

export type Option = { id: string; name: string; description?: string };

export type ScoreSource = "manual" | "jev" | "evidence" | "imported";

export type Assessment = {
  /** Raw value on the criterion's scale (numeric value, or ordinal level index / expected score). */
  value: number | null;
  source: ScoreSource;
  /** Inclusive raw-value range the user believes the real value lies in. */
  range?: { low: number; high: number };
  /** Jev level probabilities for Score answers (key = level index). */
  levelProbabilities?: Record<string, number>;
  /** Jev Noul probability of "yes" for mandatory yes/no rules. */
  yesProbability?: number;
  /** Model confidence; never a real-world success probability. */
  confidence?: number;
  note?: string;
};

export type Matrix = Record<string, Record<string, Assessment | undefined>>;

export type MissingPolicy = "renormalize" | "zero" | "exclude-option";

export type Budget = { criterionId: string; limit: number };

export type DecisionProblem = {
  options: Option[];
  criteria: Criterion[];
  matrix: Matrix;
  missingPolicy?: MissingPolicy;
  budget?: Budget;
  /** Minimum coverage (0-1 of total weight) an option needs before it can be recommended. */
  minCoverage?: number;
};

export type Contribution = { criterionId: string; weight: number; normalized: number | null; contribution: number };

export type Violation = { criterionId: string; reason: string; uncertain?: boolean };

export type OptionResult = {
  optionId: string;
  total: number;
  contributions: Contribution[];
  missing: string[];
  coverage: number;
  violations: Violation[];
  eligible: boolean;
  rank: number | null;
};

export type Assumption = { criterionId: string; message: string };

export type AnalysisResult = {
  weights: Record<string, number>;
  results: OptionResult[];
  ranking: string[];
  recommended: string | null;
  needsMoreInformation: boolean;
  assumptions: Assumption[];
  ties: string[][];
};
