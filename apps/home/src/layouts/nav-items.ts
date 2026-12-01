import type { NavSection } from "@devmoter/contracts";
import type { IconName } from "@devmoter/ui";
import type { MessageKey } from "../i18n/messages.ts";

export const NAV_ITEMS: readonly { section: NavSection; icon: IconName; label: MessageKey }[] = [
  { section: "home", icon: "home", label: "nav.home" },
  { section: "development", icon: "code", label: "nav.development" },
  { section: "agent", icon: "agent", label: "nav.agent" },
  { section: "database", icon: "database", label: "nav.database" },
  { section: "office", icon: "document", label: "nav.office" },
  { section: "mathematics", icon: "sigma", label: "nav.mathematics" },
  { section: "security", icon: "shield", label: "nav.security" },
  { section: "vault", icon: "shield", label: "nav.vault" },
  { section: "projects", icon: "folder", label: "nav.projects" },
  { section: "activity", icon: "activity", label: "nav.activity" },
  { section: "settings", icon: "settings", label: "nav.settings" }
];

/** Primary destinations for the mobile bottom bar; the rest live in the drawer. */
export const MOBILE_PRIMARY: readonly NavSection[] = ["home", "development", "security", "activity"];
