import type { ModuleState, ModuleStatusReport } from "@devmoter/contracts";

export interface ModuleSummary {
  total: number;
  running: number;
  byState: Record<ModuleState, number>;
}

export function summarizeModules(reports: readonly ModuleStatusReport[]): ModuleSummary {
  const byState: Record<ModuleState, number> = { running: 0, stopped: 0, unavailable: 0, error: 0, "not-integrated": 0 };
  for (const report of reports) byState[report.state] += 1;
  return { total: reports.length, running: byState.running, byState };
}
