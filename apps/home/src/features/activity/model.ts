import type { ModuleStatusReport } from "@devmoter/contracts";
import type { ModuleDefinition } from "@devmoter/module-registry";
import type { Connection } from "../../hooks/useOverview.ts";
import { readModuleIntegration } from "../integration/model.ts";

/**
 * Environment variable named by the `reason.endpoint-not-configured` message
 * for a report's module. Activity notices must pass this as the `{env}`
 * template variable; rendering the reason without it leaks the raw
 * placeholder to the screen.
 */
export function moduleReasonEnv(report: ModuleStatusReport, modules: readonly ModuleDefinition[]): string {
  return modules.find((module) => module.id === report.id)?.health?.urlEnv ?? "";
}

export type ActivityFeedState =
  | "loading"
  | "offline"
  | "module-unreported"
  | "invalid-summary"
  | "summary-unreported"
  | "field-unreported"
  | "empty"
  | "reported";

/**
 * Classifies activity data without collapsing distinct operator-facing states.
 * In particular, a missing canonical summary or missing field is never treated
 * as an empty list, and malformed summaries are never rendered as activity.
 */
export function activityFeedState({ connection, hasOverview, report, fieldReported, empty }: {
  connection: Connection;
  hasOverview: boolean;
  report: ModuleStatusReport | undefined;
  fieldReported: boolean;
  empty: boolean;
}): ActivityFeedState {
  if (connection === "connecting" && !hasOverview) return "loading";
  if (connection === "disconnected" || !hasOverview) return "offline";
  if (!report) return "module-unreported";

  const integration = readModuleIntegration(report);
  if (integration.invalid.includes("summary")) return "invalid-summary";
  if (!integration.summary) return "summary-unreported";
  if (!fieldReported) return "field-unreported";
  return empty ? "empty" : "reported";
}
