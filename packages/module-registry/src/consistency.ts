import { validateModuleIntegrationManifest, type ModuleIntegrationManifest } from "@devmoter/contracts";
import type { ModuleDefinition } from "./types.ts";

export type ModuleConsistencyIssueCode =
  | "invalid-manifest"
  | "id-mismatch"
  | "kind-mismatch"
  | "capability-missing"
  | "capability-status-mismatch"
  | "dependency-missing"
  | "dependency-version-mismatch"
  | "dependency-optionality-mismatch"
  | "dependency-capability-missing";

export interface ModuleConsistencyIssue {
  code: ModuleConsistencyIssueCode;
  path: string;
  message: string;
}

function issue(code: ModuleConsistencyIssueCode, path: string, message: string): ModuleConsistencyIssue {
  return { code, path, message };
}

/**
 * Compares HOME's static registry definition with a module-owned integration
 * manifest. Extra manifest capabilities are allowed; registry facts must be a
 * truthful subset. This is the drift check module owners can run before asking
 * HOME/runtime integration to consume the manifest.
 */
export function validateDefinitionManifestConsistency(
  definition: ModuleDefinition,
  manifestValue: unknown
): ModuleConsistencyIssue[] {
  const issues: ModuleConsistencyIssue[] = [];
  const manifestIssues = validateModuleIntegrationManifest(manifestValue);
  if (manifestIssues.length > 0) {
    return [issue("invalid-manifest", manifestIssues[0]?.path ?? "", `manifest is invalid: ${manifestIssues[0]?.message ?? "unknown error"}`)];
  }
  const manifest = manifestValue as ModuleIntegrationManifest;
  if (definition.id !== manifest.id) issues.push(issue("id-mismatch", "id", `registry id ${definition.id} does not match manifest id ${manifest.id}`));
  if (definition.kind !== manifest.kind) issues.push(issue("kind-mismatch", "kind", `registry kind ${definition.kind} does not match manifest kind ${manifest.kind}`));

  const manifestCapabilities = new Map(manifest.capabilities.map((capability) => [capability.id, capability]));
  for (const capability of definition.capabilities) {
    const found = manifestCapabilities.get(capability.id);
    if (!found) issues.push(issue("capability-missing", `capabilities.${capability.id}`, `registry capability ${capability.id} is not declared in the manifest`));
    else if (found.status !== capability.status && !(capability.status === "planned" && found.status === "not-integrated")) {
      issues.push(issue("capability-status-mismatch", `capabilities.${capability.id}.status`, `registry says ${capability.status}, manifest says ${found.status}`));
    }
  }

  const manifestDependencies = new Map(manifest.dependencies.map((dependency) => [dependency.module, dependency]));
  for (const dependency of definition.dependencies ?? []) {
    const found = manifestDependencies.get(dependency.module);
    if (!found) {
      issues.push(issue("dependency-missing", `dependencies.${dependency.module}`, `registry dependency ${dependency.module} is not declared in the manifest`));
      continue;
    }
    if (found.version !== dependency.version) issues.push(issue("dependency-version-mismatch", `dependencies.${dependency.module}.version`, `registry range ${dependency.version}, manifest range ${found.version}`));
    if ((found.optional ?? false) !== (dependency.optional ?? false)) issues.push(issue("dependency-optionality-mismatch", `dependencies.${dependency.module}.optional`, "registry and manifest disagree about whether the dependency is optional"));
    const declared = new Set(found.capabilities ?? []);
    for (const capability of dependency.capabilities ?? []) {
      if (!declared.has(capability)) issues.push(issue("dependency-capability-missing", `dependencies.${dependency.module}.capabilities`, `manifest omits required capability ${capability}`));
    }
  }
  return issues;
}
