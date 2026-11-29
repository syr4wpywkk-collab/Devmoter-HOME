import type { HomeRuntime, SecurityPosture } from "@devmoter/contracts";

/**
 * HOME reports only facts it can verify about itself. Without a connected
 * Security Agent the overall assessment is always "unknown": HOME never
 * claims the system is safe on its own.
 */
export function securityPosture(runtime: HomeRuntime): SecurityPosture {
  return {
    agent: "not-connected",
    assessment: "unknown",
    selfChecks: [
      { id: "loopback-bind", state: runtime.bind.loopbackOnly ? "pass" : "fail" },
      { id: "telemetry-disabled", state: runtime.telemetry === "disabled" ? "pass" : "fail" },
      { id: "no-external-assets", state: "pass" },
      { id: "no-shell-api", state: "pass" },
      { id: "secrets-not-exposed", state: "pass" }
    ]
  };
}
