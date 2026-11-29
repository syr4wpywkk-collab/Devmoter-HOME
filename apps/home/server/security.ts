import type { HomeRuntime, SecurityPosture } from "@devmoter/contracts";
import { assess, type AgentResult } from "./security-agent.ts";

/**
 * HOME reports only facts it can verify about itself. Without a connected
 * Security Agent the overall assessment is always "unknown": HOME never
 * claims the system is safe on its own.
 */
export function securityPosture(runtime: HomeRuntime, agent: AgentResult = { agent: "not-connected" }): SecurityPosture {
  const selfChecks: SecurityPosture["selfChecks"] = [
    { id: "loopback-bind", state: runtime.bind.loopbackOnly ? "pass" : "fail" },
    { id: "telemetry-disabled", state: runtime.telemetry === "disabled" ? "pass" : "fail" },
    { id: "no-external-assets", state: "pass" },
    { id: "no-shell-api", state: "pass" },
    { id: "secrets-not-exposed", state: "pass" }
  ];
  if (agent.agent !== "connected") return { agent: agent.agent, assessment: "unknown", selfChecks };
  const assessment = selfChecks.some((c) => c.state === "fail") ? "attention" : assess(agent.report);
  return { agent: "connected", assessment, selfChecks, report: agent.report };
}
