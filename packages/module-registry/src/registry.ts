import { isApiPath, isCapabilityId, isVersionRequirement, type ModuleId, type NavSection } from "@devmoter/contracts";
import { assertValidModuleDependencyGraph } from "./dependencies.ts";
import type { ModuleDefinition } from "./types.ts";

const ID_PATTERN = /^[a-z][a-z0-9-]{1,31}$/;
const DIRECTORY_PATTERN = /^(modules|apps)\/[a-z0-9][a-z0-9-]*$/;
const ENV_PATTERN = /^DEVMOTER_HOME_[A-Z0-9_]+_URL$/;
const VERSION_FIELD_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

export class ModuleRegistryError extends Error {}

function deepFreeze<T>(value: T): T {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value);
}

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
  if (!Number.isInteger(definition.order) || definition.order < 0 || definition.order > 10000) fail("order must be an integer between 0 and 10000");
  if (!DIRECTORY_PATTERN.test(definition.directory)) fail("directory must be a single segment under modules/ or apps/");
  if (definition.versionSource && (definition.versionSource.file.includes("..") || definition.versionSource.file.startsWith("/"))) {
    fail("versionSource must stay inside the module directory");
  }
  if (definition.health) {
    if (definition.kind !== "service") fail("only service modules can declare a health probe");
    if (!ENV_PATTERN.test(definition.health.urlEnv)) fail("health.urlEnv must match DEVMOTER_HOME_*_URL");
    if (!isApiPath(definition.health.path)) fail("health.path must be a safe absolute path");
    if (definition.health.openPath !== undefined && !isApiPath(definition.health.openPath)) fail("health.openPath must be a safe absolute path");
    if (definition.health.versionField !== undefined && !VERSION_FIELD_PATTERN.test(definition.health.versionField)) fail("health.versionField must be a simple JSON field name");
    const timeout = definition.health.timeoutMs;
    if (timeout !== undefined && (!Number.isInteger(timeout) || timeout < 100 || timeout > 4000)) fail("health.timeoutMs must be 100-4000");
  }
  const capabilityIds = new Set<string>();
  for (const capability of definition.capabilities) {
    if (!isCapabilityId(capability.id)) fail(`invalid capability id ${capability.id}`);
    if (capabilityIds.has(capability.id)) fail(`duplicate capability ${capability.id}`);
    if (capability.status !== "available" && capability.status !== "planned") fail(`invalid status for capability ${capability.id}`);
    capabilityIds.add(capability.id);
  }
  const dependencyIds = new Set<string>();
  for (const dependency of definition.dependencies ?? []) {
    if (!ID_PATTERN.test(dependency.module)) fail(`invalid dependency module id ${dependency.module}`);
    if (dependency.module === definition.id) fail("module cannot depend on itself");
    if (dependencyIds.has(dependency.module)) fail(`duplicate dependency ${dependency.module}`);
    dependencyIds.add(dependency.module);
    if (!isVersionRequirement(dependency.version)) fail(`unsupported dependency version range ${dependency.version}`);
    const dependencyCapabilities = new Set<string>();
    for (const capability of dependency.capabilities ?? []) {
      if (!isCapabilityId(capability)) fail(`invalid dependency capability id ${capability}`);
      if (dependencyCapabilities.has(capability)) fail(`duplicate dependency capability ${capability}`);
      dependencyCapabilities.add(capability);
    }
  }
}

export function createModuleRegistry(initial: readonly ModuleDefinition[] = []): ModuleRegistry {
  const modules = new Map<ModuleId, ModuleDefinition>();
  const add = (definition: ModuleDefinition, validateGraph: boolean) => {
    validateDefinition(definition);
    if (modules.has(definition.id)) throw new ModuleRegistryError(`${definition.id}: already registered`);
    for (const existing of modules.values()) {
      if (existing.directory === definition.directory) throw new ModuleRegistryError(`${definition.id}: directory already used by ${existing.id}`);
      if (existing.nav === definition.nav) throw new ModuleRegistryError(`${definition.id}: navigation section already used by ${existing.id}`);
    }
    modules.set(definition.id, deepFreeze(structuredClone(definition)));
    if (validateGraph) {
      try {
        assertValidModuleDependencyGraph([...modules.values()]);
      } catch (error) {
        modules.delete(definition.id);
        throw new ModuleRegistryError(error instanceof Error ? error.message : String(error));
      }
    }
  };
  const registry: ModuleRegistry = {
    register: (definition) => add(definition, true),
    get: (id) => modules.get(id),
    list: () => [...modules.values()].sort((a, b) => a.order - b.order || a.id.localeCompare(b.id)),
    byNav: (nav) => [...modules.values()].find((module) => module.nav === nav)
  };
  for (const definition of initial) add(definition, false);
  try {
    assertValidModuleDependencyGraph([...modules.values()]);
  } catch (error) {
    throw new ModuleRegistryError(error instanceof Error ? error.message : String(error));
  }
  return registry;
}
