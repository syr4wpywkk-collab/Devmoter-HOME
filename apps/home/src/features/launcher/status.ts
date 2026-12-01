import type { ModuleState, ModuleStatusReport } from "@devmoter/contracts";
import type { StatusTone } from "@devmoter/ui";
import type { MessageKey } from "../../i18n/messages.ts";
import type { Connection } from "../../hooks/useOverview.ts";

export const STATE_TONE: Record<ModuleState | "unknown", StatusTone> = {
  running: "success",
  stopped: "neutral",
  unavailable: "muted",
  error: "danger",
  "not-integrated": "muted",
  unknown: "muted"
};

export function stateLabelKey(report: ModuleStatusReport | undefined, connection?: Connection): MessageKey {
  if (report) return `state.${report.state}` as MessageKey;
  return connection === "connecting" ? "state.checking" : "state.unknown";
}

export function reasonKey(report: ModuleStatusReport | undefined, connection?: Connection): MessageKey {
  if (report) return `reason.${report.reason}` as MessageKey;
  return connection === "connecting" ? "reason.checking" : "reason.unknown";
}
