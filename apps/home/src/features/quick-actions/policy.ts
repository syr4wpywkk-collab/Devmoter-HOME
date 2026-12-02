import type { ModuleState } from "@devmoter/contracts";

export type DevQuickActionId = "new-project" | "ai-session" | "launch-agent";

export interface QuickActionPolicy {
  id: DevQuickActionId;
  moduleId: "fast" | "devagent";
  /** Same-origin HTTPS entrypoint when the backing module is running. */
  httpsEntrypoint: "/apps/fast/" | "/apps/agent/";
  /** Whether explicit user confirmation is required before mutating or launching. */
  requiresExplicitConfirmation: boolean;
  /** Whether permission/scope summary must be shown before execution. */
  requiresPermissionReview: boolean;
}

export const DEV_QUICK_ACTION_POLICIES: Record<DevQuickActionId, QuickActionPolicy> = {
  "new-project": {
    id: "new-project",
    moduleId: "fast",
    httpsEntrypoint: "/apps/fast/",
    requiresExplicitConfirmation: true,
    requiresPermissionReview: false
  },
  "ai-session": {
    id: "ai-session",
    moduleId: "fast",
    httpsEntrypoint: "/apps/fast/",
    requiresExplicitConfirmation: true,
    requiresPermissionReview: false
  },
  "launch-agent": {
    id: "launch-agent",
    moduleId: "devagent",
    httpsEntrypoint: "/apps/agent/",
    requiresExplicitConfirmation: true,
    requiresPermissionReview: true
  }
};

export type QuickActionReadiness =
  | { status: "ready"; entrypoint: string; requiresConfirmation: boolean; requiresPermissionReview: boolean }
  | { status: "unauthorized" | "cancelled" | "unconfigured" | "stopped" | "unavailable" };

export interface EvaluateQuickActionInput {
  actionId: DevQuickActionId;
  moduleState: ModuleState | undefined;
  authorized: boolean;
  configured: boolean;
  cancelled?: boolean;
}

/**
 * Evaluates whether a Quick Action's backing module entrypoint can be offered,
 * without ever faking success or bypassing authorization/confirmation checks.
 */
export function evaluateQuickActionReadiness(input: EvaluateQuickActionInput): QuickActionReadiness {
  if (input.cancelled) {
    return { status: "cancelled" };
  }
  if (!input.authorized) {
    return { status: "unauthorized" };
  }
  if (!input.configured) {
    return { status: "unconfigured" };
  }
  if (input.moduleState === "stopped") {
    return { status: "stopped" };
  }
  if (input.moduleState !== "running") {
    return { status: "unavailable" };
  }

  const policy = DEV_QUICK_ACTION_POLICIES[input.actionId];
  return {
    status: "ready",
    entrypoint: policy.httpsEntrypoint,
    requiresConfirmation: policy.requiresExplicitConfirmation,
    requiresPermissionReview: policy.requiresPermissionReview
  };
}
