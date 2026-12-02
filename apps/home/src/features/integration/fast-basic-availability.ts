import type { ModuleStatusReport } from "@devmoter/contracts";
import type { Connection } from "../../hooks/useOverview.ts";

export function fastBasicLaunchState(report: ModuleStatusReport | undefined, origin: string, connection: Connection): "ready" | "disabled" | "configuration-required" | "bundle-missing" | "wrong-origin" | "unavailable" {
  if (connection !== "connected" || !report?.fastBasic) return "unavailable";
  if (report.fastBasic.state !== "configured") return report.fastBasic.state;
  if (report.fastBasic.origin !== origin) return "wrong-origin";
  return report.state === "running" && report.reason !== "health-slow" ? "ready" : "unavailable";
}
