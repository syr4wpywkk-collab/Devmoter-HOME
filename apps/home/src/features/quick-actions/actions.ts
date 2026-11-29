import type { IconName } from "@devmoter/ui";
import type { MessageKey } from "../../i18n/messages.ts";

export interface QuickAction {
  id: string;
  label: MessageKey;
  icon: IconName;
  /** Module the action will delegate to once integrated. */
  moduleId: string;
  /** No action is wired up yet; each stays disabled until its integration lands. */
  status: "planned";
}

export const QUICK_ACTIONS: readonly QuickAction[] = [
  { id: "new-project", label: "actions.newProject", icon: "plus", moduleId: "fast", status: "planned" },
  { id: "ai-session", label: "actions.aiSession", icon: "sparkle", moduleId: "fast", status: "planned" },
  { id: "launch-agent", label: "actions.agent", icon: "play", moduleId: "devagent", status: "planned" },
  { id: "manage-databases", label: "actions.database", icon: "database", moduleId: "base", status: "planned" },
  { id: "create-document", label: "actions.document", icon: "document", moduleId: "office", status: "planned" },
  { id: "calculator", label: "actions.math", icon: "sigma", moduleId: "math-engine", status: "planned" },
  { id: "security-audit", label: "actions.audit", icon: "radar", moduleId: "security-agent", status: "planned" },
  { id: "backup-recovery", label: "actions.backup", icon: "archive", moduleId: "security-agent", status: "planned" }
];
