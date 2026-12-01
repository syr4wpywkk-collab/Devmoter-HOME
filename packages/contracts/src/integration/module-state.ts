// Module state vocabulary shared by HOME status reports and cross-module events.
// These are operator-facing integration states, not process exit codes.

export const MODULE_STATES = ["running", "stopped", "unavailable", "error", "not-integrated"] as const;
export type ModuleState = (typeof MODULE_STATES)[number];

/** Why a module has the state it has. Codes, never free text from upstream. */
export const MODULE_STATE_REASONS = [
  "healthy",
  "auth-required",
  "endpoint-not-configured",
  "endpoint-rejected",
  "connection-refused",
  "timeout",
  "health-slow",
  "bad-response",
  "probe-failed",
  "no-runtime",
  "sources-only",
  "not-in-checkout"
] as const;
export type ModuleStateReason = (typeof MODULE_STATE_REASONS)[number];
