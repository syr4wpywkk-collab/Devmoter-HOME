import type { LocalizedText, ModuleDependency, ModuleId, ModuleKind, NavSection } from "@devmoter/contracts";

export type ModuleIconName = "code" | "agent" | "database" | "document" | "sigma" | "shield" | "archive";

/** Where HOME reads a module's version from, relative to the module directory. */
export type VersionSource =
  | { type: "package-json"; file: string }
  | { type: "cargo-workspace"; file: string };

export interface HealthProbe {
  /** Environment variable holding the module's loopback base URL, e.g. DEVMOTER_HOME_FAST_URL. */
  urlEnv: string;
  /** Path appended to the base URL; GET only, no credentials are sent. */
  path: string;
  /** Top-level JSON field carrying the version, if the endpoint reports one. */
  versionField?: string;
  /** Path of the module's own UI, if it has one; without it HOME shows no Open button. */
  openPath?: string;
  /** Probe deadline in ms (100-4000, default 1500) for modules whose health check waits on their own backends. */
  timeoutMs?: number;
}

export interface ModuleCapability {
  id: string;
  label: LocalizedText;
  /** "available" only when the module ships it today; HOME integration is tracked separately. */
  status: "available" | "planned";
}

export interface ModuleDefinition {
  id: ModuleId;
  name: string;
  nav: NavSection;
  icon: ModuleIconName;
  description: LocalizedText;
  /** Directory under the repository root, e.g. "modules/fast". */
  directory: string;
  kind: ModuleKind;
  versionSource?: VersionSource;
  health?: HealthProbe;
  /** How to start the module by hand, shown as guidance only. HOME never runs it. */
  startHint?: { cwd: string; command: string };
  capabilities: readonly ModuleCapability[];
  /** Runtime dependencies on other registered modules. Build-time/vendored upstream code is not a runtime dependency. */
  dependencies?: readonly ModuleDependency[];
  order: number;
}
