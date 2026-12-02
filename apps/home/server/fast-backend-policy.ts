export type FastBackendId = "codex" | "opencode" | "devin" | "antigravity";

export type FastBackendOperation =
  | "summary"
  | "history"
  | "send"
  | "interrupt"
  | "new_session"
  | "resume"
  | "model_select"
  | "approval";

export interface FastBackendPolicy {
  readonly id: FastBackendId;
  readonly homeSummaryEnabled: boolean;
  readonly homeInteractiveEnabled: boolean;
  readonly supportedOperations: readonly FastBackendOperation[];
  readonly requiresSameOriginGateway: true;
  readonly forbidRawPortExposure: true;
  readonly forbidCredentialForwarding: true;
}

const BACKEND_POLICIES: Record<FastBackendId, FastBackendPolicy> = {
  codex: {
    id: "codex",
    homeSummaryEnabled: true,
    homeInteractiveEnabled: true,
    supportedOperations: ["summary", "history", "send", "interrupt", "approval"],
    requiresSameOriginGateway: true,
    forbidRawPortExposure: true,
    forbidCredentialForwarding: true,
  },
  opencode: {
    id: "opencode",
    homeSummaryEnabled: true,
    homeInteractiveEnabled: false,
    supportedOperations: ["summary"],
    requiresSameOriginGateway: true,
    forbidRawPortExposure: true,
    forbidCredentialForwarding: true,
  },
  devin: {
    id: "devin",
    homeSummaryEnabled: true,
    homeInteractiveEnabled: false,
    supportedOperations: ["summary"],
    requiresSameOriginGateway: true,
    forbidRawPortExposure: true,
    forbidCredentialForwarding: true,
  },
  antigravity: {
    id: "antigravity",
    homeSummaryEnabled: false,
    homeInteractiveEnabled: false,
    supportedOperations: [],
    requiresSameOriginGateway: true,
    forbidRawPortExposure: true,
    forbidCredentialForwarding: true,
  },
};

/** Returns the HOME integration policy for a FAST backend. */
export function getFastBackendPolicy(backend: FastBackendId): FastBackendPolicy {
  return BACKEND_POLICIES[backend];
}

/** Checks whether a specific operation is currently permitted in HOME for the given backend. */
export function isFastBackendOperationAllowed(
  backend: FastBackendId,
  operation: FastBackendOperation,
): boolean {
  const policy = BACKEND_POLICIES[backend];
  return policy.supportedOperations.includes(operation);
}
