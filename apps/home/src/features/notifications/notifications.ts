import type { HomeOverview } from "@devmoter/contracts";
import type { ModuleDefinition } from "@devmoter/module-registry";
import type { MessageKey } from "../../i18n/messages.ts";
import type { Connection } from "../../hooks/useOverview.ts";

export interface Notice {
  id: string;
  tone: "warning" | "danger" | "info";
  key: MessageKey;
  vars?: Record<string, string>;
}

/** Derived from the overview only; nothing here comes from free-form upstream text. */
export function deriveNotices(connection: Connection, data: HomeOverview | null, modules: readonly ModuleDefinition[]): Notice[] {
  if (connection === "disconnected") return [{ id: "api-offline", tone: "danger", key: "notifications.apiOffline" }];
  if (!data) return [];
  const notices: Notice[] = [];
  for (const report of data.modules) {
    if (report.state === "error") {
      const name = modules.find((m) => m.id === report.id)?.name ?? report.id;
      notices.push({ id: `module-error-${report.id}`, tone: "danger", key: "notifications.moduleError", vars: { name } });
    }
  }
  if (data.security.agent !== "connected") notices.push({ id: "agent-missing", tone: "warning", key: "notifications.agentMissing" });
  return notices;
}
