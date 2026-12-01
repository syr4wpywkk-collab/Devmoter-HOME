import { isVersionRequirement, satisfiesVersionRequirement, type ModuleDependency, type DeclaredCapabilityStatus } from "@devmoter/contracts";
import type { ModuleDefinition } from "./types.ts";

// Dependency validation accepts both HOME registry entries and canonical manifest
// declarations. A not-integrated capability is known but unavailable.
type DependencyDefinition = Pick<ModuleDefinition, "id" | "dependencies"> & {
  capabilities: readonly { id: string; status: DeclaredCapabilityStatus }[];
};

export type DependencyIssueCode =
  | "self-dependency"
  | "duplicate-dependency"
  | "unknown-module"
  | "unknown-capability"
  | "unavailable-capability"
  | "duplicate-capability"
  | "duplicate-module"
  | "invalid-version-range"
  | "dependency-cycle"
  | "missing-version"
  | "unsatisfied-version";

export interface ModuleDependencyIssue {
  code: DependencyIssueCode;
  module: string;
  dependency?: string;
  /** True when the finding concerns an optional dependency. Consumers decide whether it blocks readiness. */
  optional?: boolean;
  message: string;
}

function issue(code: DependencyIssueCode, module: string, dependency: string | undefined, message: string, optional?: boolean): ModuleDependencyIssue {
  return { code, module, dependency, ...(optional === undefined ? {} : { optional }), message };
}

/** Validates cross-module references and detects cycles in the declared graph. */
export function validateModuleDependencyGraph(definitions: readonly DependencyDefinition[]): ModuleDependencyIssue[] {
  const issues: ModuleDependencyIssue[] = [];
  const ids = new Set<string>();
  const byId = new Map<string, DependencyDefinition>();
  for (const definition of definitions) {
    if (ids.has(definition.id)) issues.push(issue("duplicate-module", definition.id, undefined, "module id is registered more than once"));
    ids.add(definition.id);
    byId.set(definition.id, definition);
  }
  const edges = new Map<string, string[]>();
  for (const definition of definitions) {
    const seen = new Set<string>();
    const targets: string[] = [];
    for (const dependency of definition.dependencies ?? []) {
      if (!isVersionRequirement(dependency.version)) {
        issues.push(issue("invalid-version-range", definition.id, dependency.module, `unsupported dependency range ${String(dependency.version)}`));
      }
      if (dependency.module === definition.id) issues.push(issue("self-dependency", definition.id, dependency.module, "a module cannot depend on itself"));
      if (seen.has(dependency.module)) issues.push(issue("duplicate-dependency", definition.id, dependency.module, "dependency declared more than once"));
      seen.add(dependency.module);
      if (!ids.has(dependency.module)) issues.push(issue("unknown-module", definition.id, dependency.module, "dependency is not registered", dependency.optional));
      else {
        const target = byId.get(dependency.module);
        const capabilities = new Map((target?.capabilities ?? []).map((capability) => [capability.id, capability]));
        const seenCapabilities = new Set<string>();
        for (const capability of dependency.capabilities ?? []) {
          if (seenCapabilities.has(capability)) issues.push(issue("duplicate-capability", definition.id, dependency.module, `dependency capability ${capability} is declared more than once`, dependency.optional));
          seenCapabilities.add(capability);
          const declared = capabilities.get(capability);
          if (!declared) issues.push(issue("unknown-capability", definition.id, dependency.module, `dependency capability ${capability} is not declared by ${dependency.module}`, dependency.optional));
          else if (declared.status !== "available") issues.push(issue("unavailable-capability", definition.id, dependency.module, `dependency capability ${capability} is ${declared.status} in ${dependency.module}`, dependency.optional));
        }
      }
      targets.push(dependency.module);
    }
    edges.set(definition.id, targets);
  }

  const state = new Map<string, "visiting" | "done">();
  const reportCycle = (start: string, stack: string[]) => {
    const at = stack.indexOf(start);
    const cycle = [...stack.slice(at), start];
    issues.push(issue("dependency-cycle", cycle[0] ?? start, start, `dependency cycle: ${cycle.join(" -> ")}`));
  };
  const visit = (id: string, stack: string[]) => {
    if (state.get(id) === "done") return;
    if (state.get(id) === "visiting") {
      reportCycle(id, stack);
      return;
    }
    state.set(id, "visiting");
    for (const target of edges.get(id) ?? []) if (edges.has(target)) visit(target, [...stack, id]);
    state.set(id, "done");
  };
  for (const definition of definitions) visit(definition.id, []);
  return issues;
}

/** Throws the first graph problem; used before a registry accepts definitions. */
export function assertValidModuleDependencyGraph(definitions: readonly ModuleDefinition[]): void {
  const [first] = validateModuleDependencyGraph(definitions);
  if (first) throw new Error(`${first.module}: ${first.message}`);
}

/** Deterministic dependency-first order. Every declared edge, including optional ones, is ordered. */
export function dependencyOrder(definitions: readonly ModuleDefinition[]): string[] {
  const [first] = validateModuleDependencyGraph(definitions);
  if (first) throw new Error(`${first.module}: ${first.message}`);
  const ids = new Set(definitions.map((definition) => definition.id));
  const result: string[] = [];
  const done = new Set<string>();
  const visit = (definition: ModuleDefinition) => {
    if (done.has(definition.id)) return;
    for (const dependency of definition.dependencies ?? []) {
      if (!ids.has(dependency.module)) continue;
      const target = definitions.find((candidate) => candidate.id === dependency.module);
      if (target) visit(target);
    }
    done.add(definition.id);
    result.push(definition.id);
  };
  for (const definition of [...definitions].sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))) visit(definition);
  return result;
}

/**
 * Compares declared ranges with observed semantic versions. A missing observed
 * version is reported as missing-version; optional status does not suppress the
 * report because consumers need to distinguish absent and incompatible input.
 */
export function validateDependencyVersions(
  definitions: readonly DependencyDefinition[],
  versions: Readonly<Record<string, string | undefined>>
): ModuleDependencyIssue[] {
  const issues: ModuleDependencyIssue[] = [];
  for (const definition of definitions) {
    for (const dependency of definition.dependencies ?? []) {
      const observed = versions[dependency.module];
      if (!observed) {
        issues.push(issue("missing-version", definition.id, dependency.module, `no observed version for ${dependency.module}`, dependency.optional));
      } else if (!satisfiesVersionRequirement(observed, dependency.version)) {
        issues.push(issue("unsatisfied-version", definition.id, dependency.module, `${dependency.module}@${observed} does not satisfy ${dependency.version}`, dependency.optional));
      }
    }
  }
  return issues;
}
