export type QuickModuleActionId = "manage-databases" | "create-document" | "calculator";

export type QuickModuleExecutionState =
  | "ready"
  | "error"
  | "unauthorized"
  | "stopped"
  | "unconfigured"
  | "cancelled"
  | "planned";

export interface QuickModulePolicy {
  actionId: QuickModuleActionId;
  moduleId: "base" | "office" | "math-engine";
  requiresHomeAuth: boolean;
  allowArbitrarySql: false;
  supportedFormats?: readonly ("pptx" | "pdf" | "xlsx")[];
  uiStatus: "planned";
}

export const QUICK_MODULE_POLICIES: Record<QuickModuleActionId, QuickModulePolicy> = {
  "manage-databases": {
    actionId: "manage-databases",
    moduleId: "base",
    requiresHomeAuth: true,
    allowArbitrarySql: false,
    uiStatus: "planned"
  },
  "create-document": {
    actionId: "create-document",
    moduleId: "office",
    requiresHomeAuth: true,
    allowArbitrarySql: false,
    supportedFormats: ["pptx", "pdf", "xlsx"],
    uiStatus: "planned"
  },
  calculator: {
    actionId: "calculator",
    moduleId: "math-engine",
    requiresHomeAuth: false,
    allowArbitrarySql: false,
    uiStatus: "planned"
  }
};

export interface QuickModuleEvaluationInput {
  actionId: QuickModuleActionId;
  authenticated: boolean;
  configured: boolean;
  running: boolean;
  cancelled?: boolean;
  hasError?: boolean;
}

/**
 * Evaluates whether a Quick Action module route can proceed or must fail closed.
 * Unimplemented UIs remain "planned" and never fabricate success.
 */
export function evaluateQuickModuleAccess(input: QuickModuleEvaluationInput): {
  allowed: boolean;
  state: QuickModuleExecutionState;
} {
  const policy = QUICK_MODULE_POLICIES[input.actionId];
  if (input.cancelled) {
    return { allowed: false, state: "cancelled" };
  }
  if (input.hasError) {
    return { allowed: false, state: "error" };
  }
  if (policy.requiresHomeAuth && !input.authenticated) {
    return { allowed: false, state: "unauthorized" };
  }
  if (!input.configured) {
    return { allowed: false, state: "unconfigured" };
  }
  if (!input.running) {
    return { allowed: false, state: "stopped" };
  }
  if (policy.uiStatus === "planned") {
    return { allowed: false, state: "planned" };
  }
  return { allowed: true, state: "ready" };
}
