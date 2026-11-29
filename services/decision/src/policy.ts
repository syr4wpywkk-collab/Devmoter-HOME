import type { ModelInfo } from "./providers/types.ts";
import { ProviderError } from "./providers/types.ts";

export type ModelPolicy = { allowPaidModels: boolean };

/** Paid models need explicit user opt-in; there is never an automatic switch from a free to a paid model. */
export function assertModelAllowed(models: ModelInfo[], modelId: string, policy: ModelPolicy): ModelInfo {
  const m = models.find((x) => x.id === modelId);
  if (!m) throw new ProviderError("policy", `model ${modelId} is not offered by this provider`);
  if (!m.free && !policy.allowPaidModels) throw new ProviderError("policy", `${modelId} is a paid model; enable paid models in Decide settings first`);
  return m;
}

export type Risk = "low" | "medium" | "high" | "irreversible";
export type SecurityAgentStatus = "running" | "stopped" | "unknown";

export type ActionGate = { allowed: boolean; requiresHumanConfirmation: boolean; reason: string };

/**
 * Execution gate for Agent Decide. Jev may rank actions; it never authorizes them. Privileged actions need the
 * Security Agent running (fail closed when stopped or unknown); high-risk or irreversible ones need a human.
 */
export function gateAction(action: { risk: Risk; privileged?: boolean }, security: SecurityAgentStatus): ActionGate {
  if (action.privileged && security !== "running")
    return { allowed: false, requiresHumanConfirmation: true, reason: `Security Agent is ${security}; privileged actions are refused` };
  if (action.risk === "high" || action.risk === "irreversible")
    return { allowed: false, requiresHumanConfirmation: true, reason: `${action.risk} risk: a human must confirm before running it` };
  if (action.privileged) return { allowed: false, requiresHumanConfirmation: true, reason: "privileged: Security Agent authorization is required before running it" };
  return { allowed: true, requiresHumanConfirmation: false, reason: "low-impact action; still not executed automatically by Decide" };
}
