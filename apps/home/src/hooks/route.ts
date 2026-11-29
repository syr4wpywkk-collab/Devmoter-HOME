import type { NavSection } from "@devmoter/contracts";

export const NAV_SECTIONS: readonly NavSection[] = [
  "home",
  "development",
  "agent",
  "database",
  "office",
  "mathematics",
  "security",
  "projects",
  "activity",
  "settings"
];

export function parseRoute(hash: string): NavSection {
  const name = hash.replace(/^#\/?/, "").split(/[/?]/)[0] ?? "";
  return (NAV_SECTIONS as readonly string[]).includes(name) ? (name as NavSection) : "home";
}

export const routeHref = (section: NavSection) => `#/${section}`;
