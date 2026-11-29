import type { SecurityPosture } from "@devmoter/contracts";
import type { StatusTone } from "@devmoter/ui";

export type SecuritySummary = "unavailable" | "not-connected" | "unreachable" | "ok" | "attention" | "partial";

/** One reading of the posture shared by the overview tile, header chip and Security Center. */
export function securitySummary(security: SecurityPosture | undefined): SecuritySummary {
  if (!security) return "unavailable";
  if (security.agent !== "connected") return security.agent;
  if (security.assessment === "ok") return "ok";
  if (security.assessment === "attention") return "attention";
  return "partial";
}

export function securityTone(summary: SecuritySummary): StatusTone {
  if (summary === "ok") return "success";
  if (summary === "attention") return "danger";
  if (summary === "unavailable") return "muted";
  return "warning";
}
