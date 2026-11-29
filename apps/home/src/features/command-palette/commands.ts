import type { NavSection } from "@devmoter/contracts";
import type { IconName } from "@devmoter/ui";

export type CommandGroup = "navigation" | "modules" | "actions" | "preferences";

export interface Command {
  id: string;
  group: CommandGroup;
  label: string;
  /** Extra words matched by search (e.g. module description). */
  keywords?: string;
  icon: IconName;
  disabled?: boolean;
  hint?: string;
  run?: () => void;
  section?: NavSection;
}

const normalize = (value: string) => value.normalize("NFKC").toLowerCase();

/** Case- and width-insensitive match on every whitespace-separated term. */
export function filterCommands(commands: readonly Command[], query: string): Command[] {
  const terms = normalize(query).split(/\s+/).filter(Boolean);
  if (terms.length === 0) return [...commands];
  return commands.filter((command) => {
    const haystack = normalize(`${command.label} ${command.keywords ?? ""}`);
    return terms.every((term) => haystack.includes(term));
  });
}
