import type { NavSection } from "@devmoter/contracts";
import type { IconName } from "@devmoter/ui";
import type { MessageKey } from "../../i18n/messages.ts";

export interface QuickAction {
  id: string;
  label: MessageKey;
  detail: MessageKey;
  icon: IconName;
  /** Module the shortcut relates to. */
  moduleId: string;
  /** Existing HOME screen that shows the related module or feature state. */
  target: NavSection;
  destinationLabel: MessageKey;
}

export const QUICK_ACTIONS: readonly QuickAction[] = [
  {
    id: "new-project",
    label: "actions.newProject",
    detail: "actions.detail.newProject",
    icon: "plus",
    moduleId: "fast",
    target: "development",
    destinationLabel: "nav.development"
  },
  {
    id: "ai-session",
    label: "actions.aiSession",
    detail: "actions.detail.aiSession",
    icon: "sparkle",
    moduleId: "fast",
    target: "development",
    destinationLabel: "nav.development"
  },
  {
    id: "launch-agent",
    label: "actions.agent",
    detail: "actions.detail.agent",
    icon: "play",
    moduleId: "devagent",
    target: "agent",
    destinationLabel: "nav.agent"
  },
  {
    id: "manage-databases",
    label: "actions.database",
    detail: "actions.detail.database",
    icon: "database",
    moduleId: "base",
    target: "database",
    destinationLabel: "nav.database"
  },
  {
    id: "create-document",
    label: "actions.document",
    detail: "actions.detail.document",
    icon: "document",
    moduleId: "office",
    target: "office",
    destinationLabel: "nav.office"
  },
  {
    id: "calculator",
    label: "actions.math",
    detail: "actions.detail.math",
    icon: "sigma",
    moduleId: "math-engine",
    target: "mathematics",
    destinationLabel: "nav.mathematics"
  },
  {
    id: "security-audit",
    label: "actions.audit",
    detail: "actions.detail.audit",
    icon: "radar",
    moduleId: "security-agent",
    target: "security",
    destinationLabel: "nav.security"
  },
  {
    id: "backup-recovery",
    label: "actions.backup",
    detail: "actions.detail.backup",
    icon: "archive",
    moduleId: "security-agent",
    target: "security",
    destinationLabel: "nav.security"
  }
];
