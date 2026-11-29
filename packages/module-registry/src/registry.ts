import type { ModuleId, NavSection } from "@devmoter/contracts";
import type { ModuleDefinition } from "./types.ts";

const ID_PATTERN = /^[a-z][a-z0-9-]{1,31}$/;
const DIRECTORY_PATTERN = /^(modules|apps)\/[a-z0-9][a-z0-9-]*$/;
const ENV_PATTERN = /^DEVMOTER_HOME_[A-Z0-9_]+_URL$/;

export class ModuleRegistryError extends Error {}

export interface ModuleRegistry {
  register(definition: ModuleDefinition): void;
  get(id: ModuleId): ModuleDefinition | undefined;
  list(): ModuleDefinition[];
  byNav(nav: NavSection): ModuleDefinition | undefined;
}

export function validateDefinition(definition: ModuleDefinition): void {
  const fail = (message: string): never => {
    throw new ModuleRegistryError(`${definition.id || "<unnamed>"}: ${message}`);
  };
  if (!ID_PATTERN.test(definition.id)) fail("id must be lowercase kebab-case");
  if (!DIRECTORY_PATTERN.test(definition.directory)) fail("directory must be a single segment under modules/ or apps/");
  if (definition.versionSource && (definition.versionSource.file.includes("..") || definition.versionSource.file.startsWith("/"))) {
    fail("versionSource must stay inside the module directory");
  }
  if (definition.health) {
    if (definition.kind !== "service") fail("only service modules can declare a health probe");
    if (!ENV_PATTERN.test(definition.health.urlEnv)) fail("health.urlEnv must match DEVMOTER_HOME_*_URL");
    if (!definition.health.path.startsWith("/") || definition.health.path.includes("..")) fail("health.path must be an absolute path");
    const timeout = definition.health.timeoutMs;
    if (timeout !== undefined && (!Number.isInteger(timeout) || timeout < 100 || timeout > 4000)) fail("health.timeoutMs must be 100-4000");
  }
  const capabilityIds = new Set<string>();
  for (const capability of definition.capabilities) {
    if (capabilityIds.has(capability.id)) fail(`duplicate capability ${capability.id}`);
    capabilityIds.add(capability.id);
  }
}

export function createModuleRegistry(initial: readonly ModuleDefinition[] = []): ModuleRegistry {
  const modules = new Map<ModuleId, ModuleDefinition>();
  const registry: ModuleRegistry = {
    register(definition) {
      validateDefinition(definition);
      if (modules.has(definition.id)) throw new ModuleRegistryError(`${definition.id}: already registered`);
      for (const existing of modules.values()) {
        if (existing.directory === definition.directory) throw new ModuleRegistryError(`${definition.id}: directory already used by ${existing.id}`);
        if (existing.nav === definition.nav) throw new ModuleRegistryError(`${definition.id}: navigation section already used by ${existing.id}`);
      }
      modules.set(definition.id, Object.freeze({ ...definition }));
    },
    get: (id) => modules.get(id),
    list: () => [...modules.values()].sort((a, b) => a.order - b.order || a.id.localeCompare(b.id)),
    byNav: (nav) => [...modules.values()].find((module) => module.nav === nav)
  };
  for (const definition of initial) registry.register(definition);
  return registry;
}
