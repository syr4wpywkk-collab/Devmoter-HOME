import type { ModuleState, ModuleStatusReport } from "@devmoter/contracts";
import type { StatusTone } from "@devmoter/ui";
import type { MessageKey } from "../../i18n/messages.ts";

export const STATE_TONE: Record<ModuleState | "unknown", StatusTone> = {
  running: "success",
  stopped: "neutral",
  unavailable: "muted",
  error: "danger",
  "not-integrated": "muted",
  unknown: "muted"
};

export function stateLabelKey(report: ModuleStatusReport | undefined): MessageKey {
  return report ? (`state.${report.state}` as MessageKey) : "state.unknown";
}

export function reasonKey(report: ModuleStatusReport | undefined): MessageKey {
  return report ? (`reason.${report.reason}` as MessageKey) : "reason.unknown";
}
