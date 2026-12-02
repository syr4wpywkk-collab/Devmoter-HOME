export type FeatureToggleStatus = "enabled" | "disabled" | "unsupported";

export interface FeatureControlEntry {
  id: string;
  label: string;
  supported: boolean;
  enabled: boolean;
  dependenciesSatisfied: boolean;
  inFlight: boolean;
}

export interface FeatureToggleDecision {
  allowed: boolean;
  reason: "ok" | "unsupported" | "dependency-unsatisfied" | "in-flight";
  status: FeatureToggleStatus;
}

/**
 * Evaluates whether a feature can be toggled.
 * Enabling a feature never grants permissions; auth/permission checks remain separate.
 */
export function evaluateFeatureToggle(
  entry: FeatureControlEntry,
  nextEnabled: boolean
): FeatureToggleDecision {
  if (!entry.supported) {
    return { allowed: false, reason: "unsupported", status: "unsupported" };
  }
  if (nextEnabled && !entry.dependenciesSatisfied) {
    return { allowed: false, reason: "dependency-unsatisfied", status: "disabled" };
  }
  if (!nextEnabled && entry.inFlight) {
    return { allowed: false, reason: "in-flight", status: "enabled" };
  }
  return {
    allowed: true,
    reason: "ok",
    status: nextEnabled ? "enabled" : "disabled",
  };
}

/**
 * Server-side enforcement guard: throws if the feature is unsupported or disabled.
 */
export function assertFeatureEnabled(entry: FeatureControlEntry): void {
  if (!entry.supported) {
    throw new Error(`Feature "${entry.id}" is unsupported.`);
  }
  if (!entry.enabled) {
    throw new Error(`Feature "${entry.id}" is disabled.`);
  }
}
