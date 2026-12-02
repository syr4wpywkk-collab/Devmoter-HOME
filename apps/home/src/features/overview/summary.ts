import type { HomeOverview, ModuleStatusReport } from "@devmoter/contracts";
import type { ModuleDefinition } from "@devmoter/module-registry";
import { fastOperations, readModuleIntegration } from "../integration/model.ts";

export interface CompactStatusSummary {
  sessions:
    | { state: "reported"; active: number; total: number }
    | { state: "unreported" };
  tasks:
    | { state: "reported"; active: number; total: number }
    | { state: "unreported" };
  apps:
    | { state: "reported"; running: number; total: number; error: number }
    | { state: "unreported" };
}

/**
 * Aggregates existing session, task, and app states into a single compact summary,
 * explicitly distinguishing reported counts from unreported/disconnected states.
 */
export function buildCompactStatusSummary(
  data: HomeOverview | null,
  modules: readonly ModuleDefinition[]
): CompactStatusSummary {
  if (!data) {
    return {
      sessions: { state: "unreported" },
      tasks: { state: "unreported" },
      apps: { state: "unreported" }
    };
  }

  const fastReport = data.modules.find((report) => report.id === "fast");
  const fast = fastReport ? fastOperations(readModuleIntegration(fastReport).summary) : null;
  const sessions: CompactStatusSummary["sessions"] =
    fast && fast.sessionsReported && fast.sessionsActive !== null && fast.sessionsTotal !== null
      ? { state: "reported", active: fast.sessionsActive, total: fast.sessionsTotal }
      : { state: "unreported" };

  const kindOf = (report: ModuleStatusReport) => modules.find((m) => m.id === report.id)?.kind;
  const serviceReports = data.modules.filter((report) => kindOf(report) === "service");
  const running = serviceReports.filter((report) => report.state === "running").length;
  const error = serviceReports.filter((report) => report.state === "error").length;

  return {
    sessions,
    tasks: { state: "unreported" },
    apps: {
      state: "reported",
      running,
      total: serviceReports.length,
      error
    }
  };
}
