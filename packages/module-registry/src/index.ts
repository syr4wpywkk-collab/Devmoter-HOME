export type { HealthProbe, ModuleCapability, ModuleDefinition, ModuleIconName, VersionSource } from "./types.ts";
export { createModuleRegistry, ModuleRegistryError, validateDefinition, type ModuleRegistry } from "./registry.ts";
export {
  assertValidModuleDependencyGraph,
  dependencyOrder,
  validateDependencyVersions,
  validateModuleDependencyGraph,
  type DependencyIssueCode,
  type ModuleDependencyIssue
} from "./dependencies.ts";
export { validateDefinitionManifestConsistency, type ModuleConsistencyIssue, type ModuleConsistencyIssueCode } from "./consistency.ts";
export { builtinModules, catalogModules, wrapperModule } from "./modules.ts";
export { summarizeModules, type ModuleSummary } from "./summary.ts";
