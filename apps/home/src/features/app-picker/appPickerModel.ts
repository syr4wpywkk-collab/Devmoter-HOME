import type { ModuleStatusReport, NavSection } from "@devmoter/contracts";
import type { ModuleDefinition } from "@devmoter/module-registry";
import type { IconName } from "@devmoter/ui";
import type { Connection } from "../../hooks/useOverview.ts";
import type { MessageKey } from "../../i18n/messages.ts";
import { STATE_TONE, stateLabelKey } from "../launcher/status.ts";

export type AppPickerId =
  | "home"
  | "fast"
  | "devagent"
  | "base"
  | "office"
  | "math-engine"
  | "security-agent"
  | "wrapper";

export interface AppPickerDefinition {
  readonly id: AppPickerId;
  readonly name: string;
  readonly shortName: string;
  readonly icon: IconName;
  readonly route: NavSection;
  readonly moduleId: string | null;
  readonly roleKey: MessageKey;
}

export const APP_PICKER_ITEMS: readonly AppPickerDefinition[] = [
  { id: "home", name: "DevMoter HOME", shortName: "HOME", icon: "home", route: "home", moduleId: null, roleKey: "picker.role.home" },
  { id: "fast", name: "FAST", shortName: "FAST", icon: "code", route: "development", moduleId: "fast", roleKey: "picker.role.fast" },
  { id: "devagent", name: "Agent", shortName: "Agent", icon: "agent", route: "agent", moduleId: "devagent", roleKey: "picker.role.agent" },
  { id: "base", name: "BASE", shortName: "BASE", icon: "database", route: "database", moduleId: "base", roleKey: "picker.role.base" },
  { id: "office", name: "Office", shortName: "Office", icon: "document", route: "office", moduleId: "office", roleKey: "picker.role.office" },
  { id: "math-engine", name: "Math Engine", shortName: "Math Engine", icon: "sigma", route: "mathematics", moduleId: "math-engine", roleKey: "picker.role.math" },
  { id: "security-agent", name: "Security", shortName: "Security", icon: "shield", route: "security", moduleId: "security-agent", roleKey: "picker.role.security" },
  { id: "wrapper", name: "Wrapper", shortName: "Wrapper", icon: "layers", route: "projects", moduleId: "wrapper", roleKey: "picker.role.wrapper" }
];

export interface ResolvedAppPickerItem extends AppPickerDefinition {
  readonly selected: boolean;
  readonly statusTone: "success" | "neutral" | "warning" | "danger" | "muted";
  readonly statusLabelKey: MessageKey;
}

export function resolveAppPickerItems(
  route: NavSection,
  modules: readonly ModuleDefinition[],
  reports: readonly ModuleStatusReport[] | undefined,
  connection: Connection
): ResolvedAppPickerItem[] {
  return APP_PICKER_ITEMS.map((item) => {
    const selected = item.route === route;
    if (!item.moduleId) {
      return {
        ...item,
        selected,
        statusTone: connection === "disconnected" ? "danger" : "success",
        statusLabelKey: connection === "disconnected" ? "state.unavailable" : "picker.status.ready"
      };
    }
    const mod = modules.find((m) => m.id === item.moduleId);
    const report = reports?.find((r) => r.id === item.moduleId);
    const statusLabelKey: MessageKey = mod?.kind === "library" && report?.reason === "no-runtime"
      ? "state.library"
      : stateLabelKey(report, connection);
    const statusTone = STATE_TONE[report?.state ?? "unknown"];
    return {
      ...item,
      selected,
      statusTone,
      statusLabelKey
    };
  });
}

export function activeAppPickerItem(route: NavSection, items: readonly ResolvedAppPickerItem[]): ResolvedAppPickerItem {
  return items.find((item) => item.route === route) ?? items[0]!;
}
